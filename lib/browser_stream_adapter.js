'use strict';
const { browserModelForSnapshot } = require('./browser_model_snapshot');

/*
 * browser_stream_adapter.js — live-feed browser assistant-text adapter (FollowUps §3.3).
 *
 * Browser rows are tier-0 by default: Orchestra never reads browser conversations. When the user
 * turns on the extension's explicit body-streaming opt-in, the chat-watch extension posts the
 * assistant's message text to POST /api/browser-chats/stream-body, which the browser chat store
 * keeps as ONE evolving message per retained turn (lib/browser_chat.js ingestStreamBody). This
 * adapter maps those ordered turn entries into live-feed events for the opted-in task:
 *
 *   - a `prompt` row at the start of each turn (paired body prompt, with watch-preview fallback),
 *     which resets the ring turn;
 *   - ONE `note` that is UPDATED IN PLACE as the reply streams (never a second note — a long reply
 *     must not flood the 300-event ring; the in-place technique mirrors live_agy_tail_adapter.js);
 *   - a `stop` row carrying the final message when the store entry flips `final`.
 *
 * It is a tailAdapters-seam adapter: `pump(taskId, wt, nowMs)` is called synchronously each poll
 * (live_feed_service.js). Unlike the disk-tail adapters, the read here is a synchronous in-memory
 * store lookup — no background scheduling — so the events land in the SAME poll's snapshot.
 *
 * SAFETY: no-ops unless the watch is a stream-opted-in browser_chat (wt.stream_optin); every path is
 * try/catch fail-safe (an adapter can never break a task's feed); env off-switch
 * ORCHESTRA_LIVEFEED_BROWSER_STREAM=0 forces zero reads.
 *
 * KNOWN RESIDUAL (documented, mirrors live_agy_tail_adapter.js:437-442): the note is UPDATED IN
 * PLACE, so a full snapshot (a fresh poller, or the browser cell which full-snapshots — surface
 * 'browser' has no delta client holding the row across the stream) always sees the latest text, but
 * a hypothetical delta client already holding the row would not re-receive the mutated `text` until
 * the next turn reset. The final message lands as a NEW `stop` event, so the done strip is always
 * delivered to delta clients regardless.
 */

const { CAPS, clamp, clampBlock } = require('./live_turn_normalizer');

function envOff() {
  return /^(0|false|no|off)$/i.test(String(process.env.ORCHESTRA_LIVEFEED_BROWSER_STREAM || ''));
}

/**
 * Factory for the live_feed_service tailAdapters array.
 * @param {object} opts
 * @param {object} opts.ring   the service's live turn ring (append/ensure/snapshot)
 * @param {object} opts.store  browserChatStore (latestStreamBody)
 * @param {Function} [opts.now]
 */
const { claudeRequestAssociation } = require('./claude_browser_request_association');
const { browserChatLinkEpoch } = require('./browser_chat_link');

// chatgpt.com deep research (live TR, 2026-11-09): the page serializes the composer's Deep research chip into the user message
// as a leading "[$deep-research](app://connector_openai_deep_research) " before the typed text; the stream's input echo and the
// page's own record both state it (the record's system_hints name the plugin, its serialization_metadata render_format
// markdown), and the page shows it as the chip, never as that link. It is the chip, not typed text: a ChatGPT prompt row
// serves the typed prompt (TR's served row was the raw link, its prompt cut short by the 200-character preview). Exactly that
// leading token and one space are left out, only before typed text; the history adapter serves the record's prompt the same
// way, and the lane's native record projection does too (lib/browser_chat_native_record.js chatGptTypedPrompt).
const CHATGPT_RESEARCH_CHIP = /^\[\$deep-research\]\(app:\/\/[^\s()]+\) (?=\S)/;
function chatgptTypedPrompt(text) {
  return typeof text === 'string' ? text.replace(CHATGPT_RESEARCH_CHIP, '') : text;
}
// A turn the research chip opened (its own prompt, the stream's input echo, leads with the chip's mention) is a deep research's turn
// (live TR, TR2 2026-11-09). Its stream final is the research's intro, which ends seconds after the send: the turn's reply note, never its
// stop. The turn ends at its research's end (hold-v2) and its final text is the research's report, which the page's own record states
// (lib/browser_chatgpt_history_adapter.js finalText); so nothing stops it before, and its Done's elapsed is the observed research end.
// The research's narration (the call_mcp widget tee, spoofer.js, posted as turn 'dr') is a note of that turn: it opened a turn of its own
// with a "Browser chat" placeholder prompt, which took the board's prompt over and left the record no turn to take over after a reload
// (live TR2). Its first note goes on the research turn only while that turn is the ring's current one; without such a turn (no stream
// body of the research turn, a research no chip opened) it keeps its own turn as before.
const CHATGPT_RESEARCH_REQUEST = /^\[\$deep-research\]\(app:\/\/[^\s()]+\)(?:\s|$)/;
const CHATGPT_NARRATION_TURN = 'dr';
const chatgptResearchRequest = entry => typeof entry?.prompt === 'string' && CHATGPT_RESEARCH_REQUEST.test(entry.prompt.trim());

// The body rows' watch binding. A follow-up re-arm keeps the link epoch (lib/browser_chat_link.js): the earlier turns' bodies stay
// served. The ChatGPT history adapter names it too, to take over its own turn's stream prompt from the page's record.
function browserStreamBinding(wt) {
  return JSON.stringify([wt?.kind, wt?.provider, wt?.conversation_id, wt?.source || 'local',
    wt?.host || '', wt?.remote_host || '', wt?.tab_id ?? '', wt?.organization_id || '', wt?.execution_mode || '', browserChatLinkEpoch(wt)]);
}

function createBrowserStreamAdapter({ ring, store, now = Date.now } = {}) {
  // taskId -> Map<native turn key, { promptEmitted, noteSeq, appliedText, finalEmitted }>.
  // Keeping per-turn state is essential when two fast generations arrive before the first poll.
  const stateByTask = new Map();
  const bindings = new Map();
  const bindingFor = browserStreamBinding;
  const turnKey = entry => {
    const association = claudeRequestAssociation(entry, entry?.conversation_id);
    const key = association ? 'claude-request:' + JSON.stringify([entry.conversation_id, association.claude_tool_source_epoch,
      association.claude_tool_request_id, association.claude_tool_request_started_at]) : String(entry?.turn_id || `seq:${entry?.turn_seq || 1}`);
    return entry?.body_source_epoch ? key + ':consent:' + entry.body_source_epoch : key;
  };
  function revoke(taskId, state, preserveConsent = null) {
    if (!state) return;
    // Quarantine cached bodies even if opt-out happened before the first pump.
    for (const body of store.streamBodyTurns?.(state.provider, state.conversation) || []) {
      if (!preserveConsent || body.body_source_epoch !== preserveConsent.epoch) state.revoked.add(turnKey(body));
    }
    for (const key of state.seen) state.revoked.add(key);
    for (const event of ring.threadSnapshot?.(taskId)?.events || []) {
      if (event.browser_turn_id && (!event.browser_stream_binding || event.browser_stream_binding === state.binding)) state.revoked.add(
        event.browser_turn_id + (event.browser_stream_epoch ? ':consent:' + event.browser_stream_epoch : ''));
    }
    while (state.revoked.size > 512) state.revoked.delete(state.revoked.values().next().value);
    ring.clearBrowserStreamContent?.(taskId, { binding: state.binding, provider: state.provider, conversation_id: state.conversation, tab_id: state.tab,
      ...(preserveConsent ? { except_epoch: preserveConsent.epoch } : {}) });
    if (!preserveConsent) store.clearStreamBodies?.(state.provider, state.conversation, state.tab);
    stateByTask.delete(taskId);
  }

  // Browser chat composers state effort without reply streaming. Reconcile the current snapshot on
  // every poll: a revoked consent, vanished control or route change must clear an older level,
  // including one restored from the bounded thread after a server restart.
  function pumpBrowserComposerEffort(taskId, wt, at) {
    if (wt?.kind !== 'browser_chat' || !['chatgpt', 'claude', 'gemini', 'grok'].includes(wt.provider) || !ring || !store) return 0;
    const matching = typeof store.listByProvider === 'function'
      ? store.listByProvider(wt.provider).filter(snap => snap.conversation_id === wt.conversation_id
        && (!Number.isInteger(wt.tab_id) || snap.tab_id === wt.tab_id)) : [];
    const model = matching.length === 1 ? browserModelForSnapshot(matching[0], wt.conversation_id) : null;
    const effort = ['chatgpt', 'claude'].includes(wt.provider) && matching.length === 1 && typeof matching[0].effort === 'string'
      ? matching[0].effort : '';
    const stated = events => [...events].reverse().find(event => event.kind === 'meta'
      && (event.effort || event.effort_cleared === true || event.model || event.model_cleared === true));
    const current = stated(ring.snapshot(taskId, null).events);
    const prior = current || stated(ring.threadSnapshot(taskId).events);
    const currentEffort = current?.effort || '';
    const currentModel = current?.model || '';
    const sameModel = model ? currentModel === model.model && current?.model_source === model.model_source
      && current?.model_label === model.model_label : !prior || prior.model_cleared === true;
    const sameEffort = effort ? currentEffort === effort : !prior || prior.effort_cleared === true;
    if (sameModel && sameEffort) return 0;
    ring.append(taskId, [{ kind: 'meta', abs_ms: at,
      ...(model || { model_cleared: true }),
      ...(effort ? { effort } : { effort_cleared: true }) }]);
    return 1;
  }

  function ensureState(taskId, entry, association) {
    let turns = stateByTask.get(taskId);
    if (!turns) {
      turns = new Map();
      stateByTask.set(taskId, turns);
    }
    const key = turnKey(entry);
    const nativeTurnId = association ? 'claude-request:' + JSON.stringify([entry.conversation_id, association.claude_tool_source_epoch, association.claude_tool_request_id, association.claude_tool_request_started_at])
      : String(entry.turn_id || `seq:${entry.turn_seq || 1}`);
    let state = turns.get(key);
    if (state) return state;

    // A process restart rebuilds adapter scratch but hydrates the ring archive. Reconcile using the
    // provider's structural turn id so a redelivered latest body cannot duplicate a generation.
    const archived = typeof ring.threadSnapshot === 'function'
      ? ring.threadSnapshot(taskId).events.filter(
        (event) => event && event.browser_turn_id === nativeTurnId && !event.browser_stream_revoked
          && (event.browser_stream_epoch || '') === (entry.body_source_epoch || '')
      )
      : [];
    const archivedPrompt = [...archived].reverse().find((event) => event.kind === 'prompt');
    const archivedNote = [...archived].reverse().find((event) => event.kind === 'note');
    state = {
      nativeTurnId,
      promptEmitted: !!archivedPrompt,
      promptSeq: archivedPrompt ? archivedPrompt.seq : null,
      promptHasOwn: !!archivedPrompt && archivedPrompt.prompt_origin === 'human',
      noteSeq: archivedNote ? archivedNote.seq : null,
      appliedText: archivedNote && typeof archivedNote.text === 'string' ? archivedNote.text : '',
      finalEmitted: archived.some((event) => event.kind === 'stop'),
      // A ChatGPT research narration served as its research turn's note names that turn (header).
      narrationOf: archivedNote && typeof archivedNote.browser_narration_of === 'string' ? archivedNote.browser_narration_of : null,
    };
    turns.set(key, state);
    while (turns.size > 64) turns.delete(turns.keys().next().value);
    return state;
  }

  // The research turn a ChatGPT narration entry belongs to (header): the conversation's latest stream turn before it from the same
  // source (tab and body epoch), when that turn is a research request and is still served.
  function chatgptNarrationHost(entries, index, owned) {
    const own = entries[index];
    for (let k = index - 1; k >= 0; k -= 1) {
      const candidate = entries[k];
      if (!candidate || candidate.turn_id === CHATGPT_NARRATION_TURN) continue;
      if (candidate.tab_id !== own.tab_id || (candidate.body_source_epoch || '') !== (own.body_source_epoch || '')) return null;
      return chatgptResearchRequest(candidate) && !owned.revoked.has(turnKey(candidate)) ? candidate : null;
    }
    return null;
  }

  function pump(taskId, wt, nowMs) {
    try {
      if (!ring || !store || !taskId) return 0;
      const at = Number.isFinite(nowMs) ? nowMs : now();
      // A Cowork session is dedicated whether its page is /cowork/<cse> or a bound /chat/<uuid> (merged transport).
      const dedicated = ['code','design'].includes(wt?.surface) || /\/cowork\//.test(wt?.url || '')
        || wt?.provider === 'claude' && /^cse_[A-Za-z0-9]{1,160}$/.test(String(wt?.conversation_id || ''));
      if (dedicated) {
        const old = bindings.get(taskId); if (old) { revoke(taskId,old); bindings.delete(taskId); }
        return 0;
      }
      const binding = bindingFor(wt), old = bindings.get(taskId);
      if (old && (old.binding !== binding || old.entry !== ring.ensure(taskId))) {
        revoke(taskId, old); bindings.delete(taskId);
      }
      let owned = bindings.get(taskId);
      if (!owned && wt?.kind === 'browser_chat') {
        owned = { binding, entry: ring.ensure(taskId), provider: wt.provider, conversation: wt.conversation_id, tab: wt.tab_id, seen: new Set(), revoked: new Set() };
        for (const event of ring.threadSnapshot?.(taskId)?.events || []) if (event.browser_stream_revoked && event.browser_turn_id) owned.revoked.add(
          event.browser_turn_id + (event.browser_stream_epoch ? ':consent:' + event.browser_stream_epoch : ''));
        bindings.set(taskId, owned);
      }
      // LRU bounds include fences, so a closed task cannot retain private adapter scratch forever.
      if (owned) { bindings.delete(taskId); bindings.set(taskId, owned); }
      while (bindings.size > 100) { const first = bindings.keys().next().value; revoke(first, bindings.get(first)); bindings.delete(first); }
      let effortRows = pumpBrowserComposerEffort(taskId, wt, at);
      if (envOff() || !wt || wt.kind !== 'browser_chat' || wt.stream_optin !== true) { revoke(taskId, owned); return effortRows; }
      const authoritative = typeof store.sourceConsent === 'function';
      const consent = authoritative ? store.sourceConsent(wt.provider, wt.conversation_id, wt.tab_id) : null;
      if (authoritative && (!consent || consent.allowed !== true || !['string','number'].includes(typeof consent.epoch)
        || consent.epoch === '' || typeof consent.source_key !== 'string' || !consent.source_key)) { revoke(taskId, owned); return effortRows; }
      const consentKey = authoritative ? JSON.stringify([consent.source_key, consent.epoch]) : '';
      if (owned.consentKey != null && owned.consentKey !== consentKey) revoke(taskId, owned, consent);
      owned.consentKey = consentKey;
      if (typeof store.latestStreamBody !== 'function') { revoke(taskId, owned); return effortRows; }
      if(wt.provider==='gemini' && store.geminiHistory?.(wt.conversation_id,wt.tab_id,wt))return effortRows;
      if(wt.provider==='chatgpt' && store.chatgptHistory?.(wt.conversation_id,wt.tab_id,wt))return effortRows;
      const retained = typeof store.streamBodyTurns === 'function'
        ? store.streamBodyTurns(wt.provider, wt.conversation_id)
        : [];
      const latest = store.latestStreamBody(wt.provider, wt.conversation_id);
      const entries = retained.length ? retained : latest ? [latest] : [];
      if (!entries.length) { revoke(taskId, owned); return effortRows; }

      let appended = 0;
      for (let entryIndex = 0; entryIndex < entries.length; entryIndex += 1) {
        const entry = entries[entryIndex];
        if (!entry || entry.provider && entry.provider !== wt.provider || entry.conversation_id && entry.conversation_id !== wt.conversation_id
          || entry.stream_optin === false || entry.source_available === false
          || authoritative && entry.body_source_epoch !== consent.epoch
          || authoritative && entry.body_source_key !== consent.source_key
          || Number.isInteger(wt.tab_id) && (authoritative || Object.hasOwn(entry,'tab_id')) && entry.tab_id !== wt.tab_id) { revoke(taskId, owned); return effortRows; }
        const nativeKey = turnKey(entry);
        if (owned.revoked.has(nativeKey)) continue;
        owned.seen.add(nativeKey);
        while (owned.seen.size > 512) owned.seen.delete(owned.seen.values().next().value);
        const sourceStamp = { browser_stream_content: true, browser_stream_binding: binding,
          browser_stream_provider: wt.provider, browser_stream_conversation_id: wt.conversation_id,
          browser_stream_epoch: entry.body_source_epoch || '', browser_stream_tab_id: wt.tab_id,
          ...(wt.provider === 'gemini' && entry.gemini_dom_query_id ? { gemini_dom_query_id: entry.gemini_dom_query_id,
            ...(entry.gemini_dom_response_id ? { gemini_dom_response_id: entry.gemini_dom_response_id } : {}) } : {}) };
        const text = typeof entry.text === 'string' ? entry.text : '';
        const association = wt.provider === 'claude' ? claudeRequestAssociation(entry, wt.conversation_id) : null;
        const state = ensureState(taskId, entry, association);

        // 0) A ChatGPT research's narration: a note of its research turn (header), never a prompt row or a stop of its own.
        const host = wt.provider === 'chatgpt' && entry.turn_id === CHATGPT_NARRATION_TURN && !state.narrationOf
          ? chatgptNarrationHost(entries, entryIndex, owned) : null;
        if (host || state.narrationOf) {
          const narration = clampBlock(text, CAPS.noteText);
          if (!narration) continue;
          if (state.noteSeq == null) {
            if (!host) continue;
            const hostState = ensureState(taskId, host, null);
            if (hostState.promptSeq == null || ring.ensure(taskId).turn_prompt?.seq !== hostState.promptSeq) continue;
            ring.append(taskId, [{ abs_ms: at, kind: 'note', text: narration, browser_turn_id: state.nativeTurnId,
              browser_narration_of: hostState.nativeTurnId, ...sourceStamp }]);
            state.noteSeq = [...ring.snapshot(taskId, null).events].reverse().find(event => event.kind === 'note' && event.browser_turn_id === state.nativeTurnId)?.seq ?? null;
            state.narrationOf = hostState.nativeTurnId;
            state.appliedText = narration;
            appended += 1;
          } else if (narration !== state.appliedText && ring.updateEvent?.(taskId, state.noteSeq, { text: narration })) state.appliedText = narration;
          continue;
        }

        // 1) Prompt row (turn start). Resets the ring turn and seeds t0. Prefer the prompt captured
        //    alongside THIS opted-in body; the watch preview remains a legacy/link-time fallback. A ChatGPT
        //    prompt is its typed text (the research chip's leading mention left out, chatgptTypedPrompt).
        const ownPrompt = typeof entry.prompt === 'string' && wt.provider === 'chatgpt' ? chatgptTypedPrompt(entry.prompt.trim()) : entry.prompt;
        if (!state.promptEmitted) {
          const promptText = clamp(
            String(ownPrompt || wt.last_user_preview || '').trim() || 'Browser chat',
            CAPS.promptText
          );
          ring.append(taskId, [{
            abs_ms: at,
            kind: 'prompt',
            text: promptText,
            full_prompt: typeof ownPrompt === 'string' && ownPrompt.trim()
              ? ownPrompt.trim().slice(0, 4000) : null,
            prompt_origin: typeof ownPrompt === 'string' && ownPrompt.trim()
              ? 'human' : 'adapter_placeholder',
            browser_turn_id: state.nativeTurnId,
            ...sourceStamp,
            ...(association || {}),
            // This is when the adapter saw the body, not when the user sent the prompt.
            prompt_time_basis: 'ingestion',
          }]);
          state.promptEmitted = true;
          state.promptHasOwn = typeof ownPrompt === 'string' && !!ownPrompt.trim();
          state.promptSeq = [...ring.snapshot(taskId, null).events].reverse().find(event => event.kind === 'prompt' && event.browser_turn_id === state.nativeTurnId)?.seq ?? null;
          appended += 1;
        } else if (association && !state.promptHasOwn && state.promptSeq != null
          && typeof ownPrompt === 'string' && ownPrompt.trim()) {
          // The same native HTTP request's bounded decoding may finish after text.
          // Upgrade its own placeholder in place; keep turn, sequence and clock.
          if (ring.updatePrimaryPrompt?.(taskId, state.promptSeq, {
            browser_turn_id: state.nativeTurnId,
            ...association,
            text: clamp(ownPrompt.trim(), CAPS.promptText),
            full_prompt: ownPrompt.trim().slice(0, 4000),
            prompt_origin: 'human',
          })) state.promptHasOwn = true;
        }

        // 2) ONE evolving note (updated in place). Append it once, then mutate its text on later polls.
        const noteText = clampBlock(text, CAPS.noteText);
        if (noteText) {
          if (state.noteSeq == null) {
            ring.append(taskId, [{
              abs_ms: at,
              kind: 'note',
              text: noteText,
              browser_turn_id: state.nativeTurnId,
              ...sourceStamp,
            ...(association || {}),
            }]);
            const snap = ring.snapshot(taskId, null);
            const noteEv = [...snap.events].reverse().find(
              (event) => event.kind === 'note' && event.browser_turn_id === state.nativeTurnId
            );
            state.noteSeq = noteEv ? noteEv.seq : null;
            state.appliedText = noteText;
            appended += 1;
          } else {
            if (noteText !== state.appliedText) {
              const updated = typeof ring.updateEvent === 'function'
                ? ring.updateEvent(taskId, state.noteSeq, { text: noteText })
                : false;
              if (updated) {
                state.appliedText = noteText;
              } else if (entryIndex === entries.length - 1) {
                // The current turn's note was evicted from the bounded current ring. Re-append it;
                // never re-append an older turn into a newer generation.
                ring.append(taskId, [{
                  abs_ms: at,
                  kind: 'note',
                  text: noteText,
                  browser_turn_id: state.nativeTurnId,
                  ...sourceStamp,
            ...(association || {}),
                }]);
                const snap = ring.snapshot(taskId, null);
                const noteEv = [...snap.events].reverse().find(
                  (event) => event.kind === 'note' && event.browser_turn_id === state.nativeTurnId
                );
                state.noteSeq = noteEv ? noteEv.seq : null;
                state.appliedText = noteText;
                appended += 1;
              }
            }
          }
        }

        // 3) Final message → a NEW stop event (delivered to delta clients too). Once per turn. A ChatGPT research turn's stream final
        //    is its research's intro (header): its note above, never its stop.
        if (entry.final === true && !state.finalEmitted && wt.provider === 'chatgpt' && chatgptResearchRequest(entry)) state.finalEmitted = true;
        if (entry.final === true && !state.finalEmitted) {
          if (sourceStamp.gemini_dom_response_id && state.promptSeq != null) {
            const current = ring.ensure(taskId).turn_prompt;
            if (current?.seq === state.promptSeq && current.browser_turn_id === state.nativeTurnId
              && current.browser_stream_binding === binding && current.browser_stream_epoch === entry.body_source_epoch
              && current.gemini_dom_query_id === entry.gemini_dom_query_id && !current.gemini_dom_response_id) {
              ring.updateEvent(taskId, state.promptSeq, { gemini_dom_response_id: entry.gemini_dom_response_id });
            }
          }
          const stopText = clampBlock(text, CAPS.stopText);
          ring.append(taskId, [{
            abs_ms: at,
            kind: 'stop',
            text: stopText,
            browser_turn_id: state.nativeTurnId,
            ...sourceStamp,
            ...(association || {}),
          }]);
          state.finalEmitted = true;
          appended += 1;
        }
      }

      effortRows += pumpBrowserComposerEffort(taskId, wt, at);
      return appended + effortRows;
    } catch {
      return 0; // fail safe: never break a task's feed
    }
  }

  return { pump, _stateByTask: stateByTask };
}

module.exports = {
  createBrowserStreamAdapter,
  browserStreamBinding,
  chatgptTypedPrompt,
  claudeRequestAssociation,
};
