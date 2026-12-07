'use strict';

/*
 * browser_code_feed_adapter.js — live-feed adapter for Claude Code in the browser (surface 'code').
 *
 * The chat-watch extension posts the session's complete durable native history (structural facts
 * only) to /api/browser-chats/code-events, and, when the user's explicit body opt-in is on, a
 * per-event content record beside it. This tailAdapters-seam adapter translates that retained
 * history into live-feed rows for the linked task:
 *
 *   client user query            -> prompt (text only with opt-in), then one meta {model}
 *   assistant text               -> note (opt-in only; native messages are whole, so notes are
 *                                   message-granular, never token deltas)
 *   assistant tool_use           -> tool_start {name, detail (opt-in)}
 *   worker tool_result           -> tool_end {name, ok, detail (opt-in)}
 *   can_use_tool control_request -> gate_open {gate_kind, command (opt-in)}; its answer -> gate_answered
 *   parent result                -> stop {text (opt-in)}
 *
 * Messages whose parent_tool_use_id names an Agent/Task tool_use are a CHILD lane: they carry
 * agent_id = that tool_use id, the child is disclosed through ring.observeSubagent, and the parent
 * lane's tool_result for that tool_use closes the child (stop row + done). A cancelled query
 * cancels its still-open children. Children therefore never come from a guess: every lane is an
 * exact native tool_use identity.
 *
 * Every emitted row is stamped with code_session / code_seq / code_event_id so a process restart
 * (ring hydrated from the archive, adapter scratch empty) resumes after the highest retained native
 * sequence instead of duplicating rows, so late content (opt-in enabled mid-turn) can be attached
 * exactly once, and so a body withdrawn from the current turn (a source loss, an expired source, a
 * consent revision) returns to its own row when the page re-sends it. Earlier turns stay withdrawn:
 * the ring changes only current-turn rows in place. Lifecycle never depends on this adapter: the watch state comes from the
 * structural reducer in lib/browser_code.js; a failing pump degrades to lifecycle-only.
 */

const { CAPS, clamp, clampBlock } = require('./live_turn_normalizer');
const { isBrowserCode, AGENT_TOOL_NAMES, codeChildResultMatches } = require('./browser_code');
const { reduceCodeBrowserBackgroundTasks } = require('./claude_code_browser_background_tasks');
const { codeBrowserBackgroundCensus, hasOpenBackgroundTask } = require('./browser_code_background_census');
const { codeBrowserScheduledWakes } = require('./browser_code_scheduled_wakes');
const { HOLD_V2, subagentHold } = require('./browser_code_hold_policy');
const { codeChildReport } = require('./browser_code_child_report');
// A root result that made no model request: success with no terminal reason and a null stop reason (lib/claude_web_recording.js
// NO_REQUEST_SETTLE, the same shape on the browser Cowork route).
const noRequestSettle = p => p?.subtype === 'success' && p.is_error === false && (p.terminal_reason === undefined || p.terminal_reason === null)
  && p.stop_reason === null;
const { childLaneFields } = require('./browser_code_displayed_items');
const { projectQuestions, projectQuestionAnswers } = require('../extensions/chat-watch/code-watch-signals');
const { createHash } = require('node:crypto');
const CHILD_MODEL_SOURCE = 'code-native-child-assistant-model';
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:@[\]+-]{0,95}$/;

function envOff() {
  return /^(0|false|no|off)$/i.test(String(process.env.ORCHESTRA_LIVEFEED_BROWSER_CODE || ''));
}

const big = value => { try { return BigInt(String(value)); } catch { return null; } };

function createBrowserCodeFeedAdapter({ ring, store, now = Date.now } = {}) {
  /** taskId -> { session, seq: bigint, contentEmitted: Set<event_id>, toolNames: Map<id, name>, childNames: Map<id, name> } */
  const cursors = new Map();
  const bodyBindings = new Map();
  const modelBindings = new Map();
  const stateBindings = new Map();
  function retireChildStates(taskId, keep = new Set()) {
    const scopes = new Map(stateBindings.get(taskId) || []);
    for (const state of ring?.subagentSnapshot?.(taskId) || []) if (state.code_state_source === 'code-native-sdk-task'
      && /^[a-f0-9]{64}$/.test(state.code_binding || '')) scopes.set(state.code_binding,
        { agent_id: state.id, code_binding: state.code_binding, source: 'code-native-sdk-task' });
    const entry = ring?.ensure?.(taskId), turn = entry?.turn_id;
    for (const [binding, scope] of scopes) if (!keep.has(binding)) {
      ring?.clearCodeChildState?.(taskId, scope, { ringEntry: entry, turnId: turn,
        current: () => ring?.ensure?.(taskId) === entry && entry?.turn_id === turn });
      scopes.delete(binding);
    }
    stateBindings.set(taskId, scopes);
  }
  function retireChildModels(taskId, keep = new Set()) {
    const scopes = new Map(modelBindings.get(taskId) || []);
    const retained = typeof ring?.threadSnapshot === 'function' ? ring.threadSnapshot(taskId).events : [];
    for (const event of retained) if (event.code_child_metadata_source === CHILD_MODEL_SOURCE
      && event.agent_id && /^[a-f0-9]{64}$/.test(event.code_child_metadata_binding || ''))
      scopes.set(event.code_child_metadata_binding, { agent_id: event.agent_id,
        code_child_metadata_binding: event.code_child_metadata_binding, source: CHILD_MODEL_SOURCE });
    const entry = ring?.ensure?.(taskId), turn = entry?.turn_id;
    for (const [binding, scope] of scopes) if (!keep.has(binding)) {
      ring?.clearCodeChildMetadata?.(taskId, scope, { ringEntry: entry, turnId: turn,
        current: () => ring?.ensure?.(taskId) === entry && entry?.turn_id === turn });
      scopes.delete(binding);
    }
    modelBindings.set(taskId, scopes);
  }

  // The ring counts every withdrawal of browser body content from a task (browser_content_epoch, the
  // same counter auto_context.js keys its generated summaries on). contentEmitted is only a record of
  // which native events already carry their content in the ring, so a cursor built before such a
  // withdrawal is rebuilt from the ring as it is now.
  const contentEpoch = taskId => ring?.ensure?.(taskId)?.browser_content_epoch || 0;
  function reconcile(taskId, session) {
    const cursor = { session, seq: -1n, contentEmitted: new Set(), toolNames: new Map(), childNames: new Map(), promptSeqs: new Set(), childTerminals: new Set(),
      contentEpoch: contentEpoch(taskId) };
    const archived = typeof ring.threadSnapshot === 'function' ? ring.threadSnapshot(taskId).events : [];
    for (const event of archived) {
      if (!event || event.code_session !== session) continue;
      const seq = big(event.code_seq);
      if (seq != null && seq > cursor.seq) cursor.seq = seq;
      if (event.code_content === true && event.code_event_id) cursor.contentEmitted.add(event.code_event_id);
      if (event.questions?.length && event.code_event_id) cursor.contentEmitted.add(`questions:${event.code_event_id}`);
      if (event.kind === 'todo' && event.code_event_id && event.code_todo_tool_id)
        cursor.contentEmitted.add(`todo:${event.code_event_id}:${event.code_todo_tool_id}`);
      if (event.kind === 'tool_start' && event.code_tool_id && event.name) cursor.toolNames.set(event.code_tool_id, event.name);
      if ((event.kind === 'prompt' || event.code_queued === true) && !event.agent_id && event.code_seq) cursor.promptSeqs.add(String(event.code_seq));
      if (event.agent_id && event.agent_name) cursor.childNames.set(event.agent_id, event.agent_name);
      if (event.agent_id && event.kind === 'stop' && event.code_task_generation_start)
        cursor.childTerminals.add(`${event.agent_id}:${event.code_task_generation_start}`);
    }
    cursors.set(taskId, cursor);
    return cursor;
  }

  function absMs(event, fallback) {
    const at = Date.parse(event.created_at || '');
    return Number.isFinite(at) ? at : fallback;
  }

  function pump(taskId, wt, nowMs) {
    try {
      if (envOff() || !ring || !store || !taskId || !isBrowserCode(wt) || wt?.source === 'ssh' || wt?.host || wt?.remote_host) {
        retireChildModels(taskId);
        retireChildStates(taskId);
        const previous = bodyBindings.get(taskId);
        if (previous) ring?.clearCodeSourceContent?.(taskId, { conversation_id: previous.cid, tab_id: previous.tab, binding: previous.key });
        bodyBindings.delete(taskId); cursors.delete(taskId); return 0;
      }
      if (typeof store.codeHistory !== 'function') return 0;
      const history = store.codeHistory(wt.conversation_id, wt.tab_id);
      if (!history || !Array.isArray(history.events) || !history.events.length) {
        retireChildModels(taskId);
        retireChildStates(taskId);
        const previous = bodyBindings.get(taskId);
        ring.clearCodeSourceContent?.(taskId, previous ? { conversation_id: previous.cid, tab_id: previous.tab, binding: previous.key }
          : { conversation_id: wt.conversation_id, tab_id: wt.tab_id });
        bodyBindings.delete(taskId); cursors.delete(taskId); return 0;
      }
      const at = Number.isFinite(nowMs) ? nowMs : now();
      // Whether this pump already told readers to re-read the turn (a withdrawal or a prompt restore).
      const resetBefore = ring.ensure?.(taskId)?.content_reset_seq;
      let cursor = cursors.get(taskId);
      if (!cursor || cursor.session !== wt.conversation_id) cursor = reconcile(taskId, wt.conversation_id);
      let consent = null;
      try { consent = store.sourceConsent?.('claude', wt.conversation_id, wt.tab_id); } catch { consent = { allowed: false }; }
      const snapshot = store.findSnapshot?.('claude', wt.conversation_id, wt.tab_id);
      const exactSnapshot = !snapshot || snapshot.provider === 'claude' && snapshot.surface === 'code'
        && snapshot.conversation_id === wt.conversation_id && snapshot.url === wt.url;
      const bodyAllowed = exactSnapshot && wt.stream_optin !== false && (typeof store.sourceConsent !== 'function'
        || wt.stream_optin === true && consent?.allowed === true);
      const bodyKey = JSON.stringify([wt.conversation_id, wt.tab_id, wt.url, wt.linked_at,
        snapshot?.source_epoch, consent?.source_key, consent?.epoch]);
      const previousBody = bodyBindings.get(taskId);
      let archivedBodyCleared = false;
      if (!previousBody && bodyAllowed && consent?.epoch != null) {
        const staleBindings = new Set((ring.threadSnapshot?.(taskId)?.events || []).filter(e =>
          e.code_session === wt.conversation_id && e.code_content === true
          && (!Number.isInteger(wt.tab_id) || !Number.isInteger(e.code_tab_id) || e.code_tab_id === wt.tab_id)
          && e.code_binding !== bodyKey).map(e => e.code_binding));
        for (const oldBinding of staleBindings) {
          ring.clearCodeSourceContent?.(taskId, { conversation_id: wt.conversation_id, tab_id: wt.tab_id, binding: oldBinding,
            ...(oldBinding ? {} : { except_epoch: consent.epoch }) });
          archivedBodyCleared = true;
        }
      }
      if (!bodyAllowed || snapshot?.source_available === false || previousBody && previousBody.key !== bodyKey) {
        cursor.childNames.clear();
        ring.clearCodeSourceContent?.(taskId, previousBody
          ? { conversation_id: previousBody.cid, tab_id: previousBody.tab, binding: previousBody.key }
          : { conversation_id: wt.conversation_id, tab_id: wt.tab_id });
      }
      // Cold scratch was built before source revocation. Rebuild from the cleared archive:
      // removed TODO/question/body signatures cannot suppress a fresh authorized native replay.
      // The same holds for a withdrawal under an unchanged binding (a source loss, an expired source,
      // auto-context's consent check): the rows it blanked are no longer emitted content.
      if (archivedBodyCleared || previousBody && previousBody.key !== bodyKey
        || cursor.contentEpoch !== contentEpoch(taskId)) cursor = reconcile(taskId, wt.conversation_id);
      bodyBindings.set(taskId, { key: bodyKey, cid: wt.conversation_id, tab: wt.tab_id });
      while (bodyBindings.size > 200) bodyBindings.delete(bodyBindings.keys().next().value);
      const content = bodyAllowed && snapshot?.source_available !== false ? history.content || {} : {};
      const currentAuthorized = expectedQuery => {
        if (!bodyAllowed || snapshot?.source_available === false) return false;
        let activeConsent = consent, activeSnapshot = snapshot;
        try { activeConsent = store.sourceConsent?.('claude', wt.conversation_id, wt.tab_id) || consent;
          activeSnapshot = store.findSnapshot?.('claude', wt.conversation_id, wt.tab_id) || snapshot; } catch { return false; }
        if (typeof store.sourceConsent === 'function' && (!activeConsent?.allowed || typeof activeConsent.source_key !== 'string' || !activeConsent.source_key
          || !/^[A-Za-z0-9_-]{8,100}:(0|[1-9]\d{0,15})$/.test(activeConsent.epoch || '')
          || activeConsent.epoch !== consent?.epoch || activeConsent.source_key !== consent?.source_key)) return false;
        if (activeSnapshot && (activeSnapshot.provider !== 'claude' || activeSnapshot.surface !== 'code'
          || activeSnapshot.conversation_id !== wt.conversation_id || activeSnapshot.url !== wt.url
          || Object.hasOwn(activeSnapshot, 'tab_id') && activeSnapshot.tab_id !== wt.tab_id
          || activeSnapshot.host || activeSnapshot.remote_host || activeSnapshot.source === 'ssh')) return false;
        const activeKey = JSON.stringify([wt.conversation_id, wt.tab_id, wt.url, wt.linked_at,
          activeSnapshot?.source_epoch, activeConsent?.source_key, activeConsent?.epoch]);
        // The store names the latest native turn it reduced, which inside the ring's current generation
        // can be a query the person sent while it ran or a check-in wake, not the generation's own query.
        return activeKey === bodyKey && activeSnapshot?.source_available !== false
          && (!activeSnapshot?.native_turn_id || activeSnapshot.native_turn_id === expectedQuery
            || expectedQuery === finalGeneration.query && generationTurns.has(activeSnapshot.native_turn_id));
      };
      // The current turn's rows of one exact native event, in one lane.
      const eventRows = (event, kind, lane, toolId, name) => ring.snapshot(taskId, null).events.filter(row => row.kind === kind
        && row.code_session === wt.conversation_id && row.code_event_id === event.event_id
        && String(row.code_seq) === String(event.sequence_num) && (row.agent_id || null) === (lane || null)
        && (!toolId || row.code_tool_id === toolId) && (!name || row.name === name));
      // A row changed in place is not re-served by the ring's delta cursor; the pump announces it once
      // (content_reset_seq, below), so a client that already read the blank row reads it again.
      let restoredSeq = null;
      const rewrite = (existing, lane, payload) => {
        const agentName = lane && cursor.childNames.get(lane);
        const ok = ring.updateEvent(taskId, existing.seq, { ...payload, ...(agentName ? { agent_name: agentName, code_agent_name_content: true } : {}),
          code_content: true, code_revoked: false,
          code_binding: bodyKey, code_tab_id: wt.tab_id, code_query_id: query,
          code_body_epoch: consent?.epoch || snapshot?.source_epoch || null });
        if (ok) restoredSeq = existing.seq;
        return ok;
      };
      // Enrich an existing exact native row, never emit another tool/count/terminal.
      const restoreRow = (event, kind, lane, toolId, name, payload) => {
        if (!currentAuthorized(query) || typeof ring.updateEvent !== 'function') return false;
        const matches = eventRows(event, kind, lane, toolId, name);
        if (matches.length !== 1) return false;
        const existing = matches[0];
        if (existing.code_content === true && existing.code_revoked !== true) return false;
        return rewrite(existing, lane, payload);
      };
      // Give a row whose body was withdrawn (code_revoked) its body back in place. Only a row that
      // carried a body before: a row disclosed without one stays as it was disclosed.
      const restoreRevoked = (event, kind, lane, payload) => {
        if (!currentAuthorized(query) || typeof ring.updateEvent !== 'function') return false;
        const revoked = eventRows(event, kind, lane).filter(row => row.code_revoked === true);
        return revoked.length === 1 && rewrite(revoked[0], lane, payload);
      };
      // Whether an event's restore is done with: its row has its body back, or the current turn's served
      // window holds no withdrawn row of it (a row disclosed without a body, one of an earlier turn, one
      // the ring moved out of the window). A restore refused while the source or native turn was not
      // current is not done, so a later pump tries it again.
      const restoreSettled = (restored, event, kind, lane) => restored
        || !eventRows(event, kind, lane).some(row => row.code_revoked === true);
      // Whether the ring's current turn holds a row of this exact native event, served or not.
      let turnRows = null;
      const turnHasRow = (event, kind, lane) => {
        if (!turnRows) {
          const turn = ring.ensure?.(taskId)?.turn_id;
          turnRows = new Set((typeof ring.threadSnapshot === 'function' ? ring.threadSnapshot(taskId).events : [])
            .filter(row => row.turn_id === turn && row.code_session === wt.conversation_id)
            .map(row => JSON.stringify([row.kind, row.code_event_id, String(row.code_seq), row.agent_id || null])));
        }
        return turnRows.has(JSON.stringify([kind, event.event_id, String(event.sequence_num), lane || null]));
      };
      const childById = new Map((history.children || []).map(child => [child.id, child]));
      const sourceKey = JSON.stringify([wt.conversation_id, wt.tab_id, wt.url, wt.linked_at,
        snapshot?.source_epoch, snapshot?.source_observed_at, snapshot?.observation_sequence]);
      const sourceCurrent = () => {
        if (envOff() || wt.source === 'ssh' || wt.host || wt.remote_host) return false;
        const active = store.findSnapshot?.('claude', wt.conversation_id, wt.tab_id);
        return active?.source_available === true && active.provider === 'claude' && active.surface === 'code'
          && active.conversation_id === wt.conversation_id && active.tab_id === wt.tab_id && active.url === wt.url
          && active.source !== 'ssh' && !active.host && !active.remote_host
          && JSON.stringify([wt.conversation_id, wt.tab_id, wt.url, wt.linked_at,
            active.source_epoch, active.source_observed_at, active.observation_sequence]) === sourceKey;
      };
      // A permission callback may precede its assistant publication. Complete
      // durable history can prove its exact owner; an unbound ID is never root.
      const declaredTools = new Map();
      let declaredQuery = '';
      for (const event of history.events) {
        const p = event.payload;
        if (p.invalid_attribution) continue;
        if (event.source === 'client' && p.type === 'user' && p.shouldQuery !== false) declaredQuery = p.uuid;
        if (event.source !== 'worker' || p.type !== 'assistant') continue;
        const parent = p.parent_tool_use_id || null, child = parent && childById.get(parent);
        if (parent && (!child || (child.sdk_session_id ? p.session_id !== child.sdk_session_id : Object.hasOwn(p, 'session_id')))) continue;
        for (const block of p.message?.content || []) if (block.type === 'tool_use' && block.id && block.name) {
          const value = { parent, name: block.name, query: p.user_message_uuid || child?.query || declaredQuery,
            sdk: p.session_id || '', event };
          if (declaredTools.has(block.id)) declaredTools.set(block.id, null);
          else declaredTools.set(block.id, value);
        }
      }
      // Retire only an old source-owned false Stop now independently proved to
      // be this exact native async launch ACK. Never remove an arbitrary Stop.
      let retiredLaunch = false;
      for (const event of history.events) {
        const p = event.payload, proof = p.code_agent_result, child = childById.get(proof?.tool_use_id);
        const launch = declaredTools.get(proof?.tool_use_id);
        const task = (history.task_lifecycle?.task_generations || []).find(t => t.task_type === 'local_agent'
          && t.task_id === proof?.native_agent_id && t.child_id === child?.id && t.original_tool_id === proof?.tool_use_id
          && t.session_id === p.session_id && t.query_id === launch?.query);
        if (!sourceCurrent() || p.invalid_attribution || proof?.status !== 'async_launched' || !child || !launch
          || !task
          || !AGENT_TOOL_NAMES.has(launch.name) || launch.parent !== null || p.parent_tool_use_id
          || p.session_id !== child.sdk_session_id || p.session_id !== launch.sdk
          || p.user_message_uuid && p.user_message_uuid !== launch.query) continue;
        const entry = ring.ensure(taskId), turn = entry.turn_id;
        retiredLaunch = !!ring.clearCodeChildLaunchStop?.(taskId, { agent_id: child.id,
          code_session: wt.conversation_id, code_tab_id: wt.tab_id, code_event_id: event.event_id,
          code_seq: String(event.sequence_num), code_query_id: launch.query, source: 'code-native-async-launch-result',
          native_async_launch: true, native_status: 'async_launched' }, {
          ringEntry: entry, turnId: turn, current: () => ring.ensure(taskId) === entry && entry.turn_id === turn && sourceCurrent()
        }) || retiredLaunch;
      }
      if (retiredLaunch) cursor = reconcile(taskId, wt.conversation_id);
      // The child's report (lib/browser_code_child_report.js): its own completed SubagentHandback
      // message in this generation, else its exact completed Agent result content, else (a background
      // agent's generation, whose Agent call's own result was the launch acknowledgement) the generation's
      // own final text. Each generation's stop row carries its own, so the lane's final text is its last
      // generation's (Kaj, 2026-11-09: the final hand-back's).
      const finalForTask = task => {
        if (task.native_status !== 'completed') return null;
        const matches = history.events.filter(event => event.source === 'worker' && event.payload.type === 'user'
          && event.payload.code_agent_result?.status === 'completed'
          && event.payload.code_agent_result.tool_use_id === task.tool_id
          && event.payload.code_agent_result.native_agent_id === task.task_id
          && event.payload.session_id === task.session_id && !event.payload.parent_tool_use_id
          && (!event.payload.user_message_uuid || event.payload.user_message_uuid === task.query_id)
          && Number(event.sequence_num) >= task.terminal_sequence && !event.payload.invalid_attribution);
        const close = matches.length === 1 ? matches[0] : null;
        const report = codeChildReport(history.events, id => content[id], task.child_id, {
          after: task.started_sequence, through: close ? Number(close.sequence_num) : task.terminal_sequence, sdk: task.session_id,
          agentResult: close ? { text: content[close.event_id]?.results?.[task.tool_id]?.child_final || '', event: close } : null,
          ownFinal: task.is_backgrounded === true });
        return report?.text ? { text: report.text, event: report.event } : null;
      };
      const rows = [];
      const observations = [];
      const childModels = new Map();
      const typedStates = new Map();
      // A native launch reply is not task finality. Compute each root reply's
      // eligibility from its complete prefix; a later terminal cannot bless an
      // earlier stop row. Anonymous post-task replies borrow only the exact
      // same-SDK tasks this prefix has authoritatively settled.
      const taskReplies = new Map();
      if (history.task_lifecycle) history.events.forEach((event, i) => {
        const p = event.payload;
        if (event.source !== 'worker' || p.type !== 'result' || p.parent_tool_use_id) return;
        const facts = reduceCodeBrowserBackgroundTasks(history.events.slice(0, i + 1), {
          conversationId: wt.conversation_id, parentState: p.terminal_reason === 'cancelled' ? 'cancelled' : 'done' });
        const named = [p.user_message_uuid, ...(Array.isArray(p.user_message_uuids) ? p.user_message_uuids : [])].filter(Boolean);
        // A root background Agent generation this prefix settled (resume_settle) names its query too: the
        // root's resume after the agent's terminal is that query's own reply and gets its own stop row.
        const settled = [...facts.tasks.filter(t => t.requires_parent_settle && t.parent_settled && t.session_id === p.session_id),
          ...(facts.task_generations || []).filter(t => t.resume_settle && t.parent_settled === true && t.session_id === p.session_id)];
        // The hold this reply settles under is the store's served policy (lib/browser_code_hold_policy.js): under the current
        // one only a running sub-agent (or its hand-back) keeps a reply from closing its generation, since a root settle with
        // background work running is served done 15 s later; under the legacy one a root shell's hold does too. The sub-agent
        // hold reads the same prefix of records (the ends those records state).
        const held = history.hold_policy === HOLD_V2 ? subagentHold(facts, history.events.slice(0, i + 1)).held : facts.hold_parent;
        // Under hold-v2 a reply no sub-agent holds also settles the generation a sub-agent's hold kept open before and that lapsed
        // without a hand-back (its worker replaced), as a hand-back settle does.
        const lapsed = history.hold_policy === HOLD_V2 && !held ? (facts.task_generations || []).filter(t => t.task_type === 'local_agent'
          && (t.state === 'running' || t.resume_settle && t.parent_settled === false)).map(t => t.query_id) : [];
        taskReplies.set(event.event_id, { eligible: !facts.source_gap && (!held || facts.state === 'cancelled'),
          queries: [...new Set([...named, ...settled.map(t => t.query_id), ...lapsed])] });
      });
      // Notification wakes the store's lifecycle recognized (lib/browser_code.js notificationWakes). A wake
      // that starts after the current generation closed (a scheduled self-wakeup after a settled reply) is
      // a native turn of its own: it opens its own generation at its queued notification and the root
      // result that settled it closes that generation with its own stop row, so the served turn, final
      // text and elapsed are the wake's. A wake inside a generation still open (a check-in while a root
      // background task holds the human turn) stays in that generation.
      const wakes = Array.isArray(history.notification_wakes) ? history.notification_wakes : [];
      const queuedRecord = wake => history.events.find(e => e.source === 'client' && e.payload?.type === 'queued_notification'
        && e.event_id === wake.id && String(e.sequence_num) === String(wake.queued_sequence) && !e.payload.invalid_attribution) || null;
      const wakeOpenings = new Map(wakes.filter(queuedRecord).map(wake => [String(wake.opened_sequence), wake]));
      const wakeTerminals = new Map(wakes.filter(wake => wake.terminal_event_id).map(wake => [wake.terminal_event_id, wake.id]));
      const resultQueries = event => {
        const queries = new Set(taskReplies.get(event.event_id)?.queries
          || [event.payload.user_message_uuid, ...(event.payload.user_message_uuids || [])].filter(Boolean));
        if (wakeTerminals.has(event.event_id)) queries.add(wakeTerminals.get(event.event_id));
        return queries;
      };
      const resultEligible = event => !event.payload.invalid_attribution
        && (!taskReplies.has(event.event_id) || taskReplies.get(event.event_id).eligible);
      const stamp = (event, row, lane) => {
        const out = { abs_ms: absMs(event, at), code_session: wt.conversation_id, code_seq: String(event.sequence_num),
          code_event_id: event.event_id, code_query_id: query, code_binding: bodyKey, code_tab_id: wt.tab_id,
          code_body_epoch: consent?.epoch || snapshot?.source_epoch || null, ...row };
        if (lane) {
          out.agent_id = lane; out.agent_type = 'Agent';
          const name = cursor.childNames.get(lane);
          if (name) { out.agent_name = name; out.code_agent_name_content = true; }
        }
        return out;
      };
      // Generation bookkeeping. `query` is the query whose rows the ring is currently collecting;
      // a queued query (sent while the previous one is still open) is held until the previous
      // query's terminal lands so the earlier query's tail cannot spill into the new generation.
      let query = '', queryOpen = false, generationSeq = -1n;
      const heldPrompts = [];
      // The ring's current generation is the LAST query released by the loop below; late content
      // (opt-in enabled after disclosure) may only attach inside it, never into an earlier turn.
      const finalGeneration = (() => {
        let gen = -1n, open = false, current = ''; const held = [];
        for (const event of history.events) {
          const p = event.payload, seq = big(event.sequence_num);
          if (seq == null) continue;
          if (event.source === 'client' && p.type === 'user' && p.shouldQuery !== false && p.uuid) {
            if (open) held.push({ seq, uuid: p.uuid }); else { gen = seq; current = p.uuid; open = true; }
            continue;
          }
          const wake = !p.invalid_attribution && wakeOpenings.get(String(event.sequence_num));
          if (wake && current && !open && !held.length) { gen = big(wake.queued_sequence); current = wake.id; open = true; }
          if (!current || event.source !== 'worker' || p.type !== 'result' || p.parent_tool_use_id) continue;
          if (!resultEligible(event)) continue;
          const queries = resultQueries(event);
          if (!queries.has(current)) continue;
          open = false;
          const remaining = held.filter(h => !queries.has(h.uuid)); held.length = 0; held.push(...remaining);
          while (held.length) { const next = held.shift(); gen = next.seq; current = next.uuid; open = true; }
        }
        return { seq: gen, query: current };
      })();
      const finalGenerationSeq = finalGeneration.seq;
      // The native turns of that generation: its own query (or wake), each query the person sent while it
      // was open (still queued, or consumed by its result) and each notification delivered inside it.
      const generationTurns = new Set();
      if (finalGeneration.query) {
        generationTurns.add(finalGeneration.query);
        for (const event of history.events) {
          const p = event.payload, seq = big(event.sequence_num);
          if (seq == null || seq < finalGenerationSeq || event.source !== 'client' || p.invalid_attribution) continue;
          if (p.type === 'user' && p.shouldQuery !== false && p.uuid) generationTurns.add(p.uuid);
          else if (p.type === 'queued_notification' && event.event_id) generationTurns.add(event.event_id);
        }
      }
      const gateOpenedAt = new Map();
      const toolLane = new Map();
      const toolClaims = new Map();
      const taskLists = new Map();
      const model = typeof history.qualification?.model === 'string' ? history.qualification.model : '';
      const promptRows = (event, p, record) => {
        const out = [];
        const text = record?.text ? clamp(record.text, CAPS.promptText) : '';
        out.push(stamp(event, { kind: 'prompt', text: text || 'Claude Code turn',
          full_prompt: record?.text ? String(record.text).slice(0, 4000) : null,
          prompt_origin: record?.text ? 'human' : 'adapter_placeholder', code_query_id: p.uuid,
          ...(record?.text ? { code_content: true } : {}) }));
        if (record?.text) cursor.contentEmitted.add(event.event_id);
        if (model) out.push(stamp(event, { kind: 'meta', model, code_turn: p.uuid }));
        return out;
      };
      const emitPrompt = (event, p, record) => {
        if (cursor.promptSeqs.has(String(event.sequence_num))) {
          // A revoked or structural placeholder prompt may recover only from its current native
          // user row and fresh document authority; it cannot create another generation.
          if (record?.text && big(event.sequence_num) === finalGenerationSeq && typeof ring.restoreCodeSourcePrompt === 'function') {
            const row = ring.snapshot(taskId, null).events.find(e => e.kind === 'prompt' && !e.agent_id
              && e.code_session === wt.conversation_id && e.code_event_id === event.event_id && String(e.code_seq) === String(event.sequence_num));
            const entry = ring.ensure(taskId), turn = entry.turn_id;
            if (row && ring.restoreCodeSourcePrompt(taskId, row.seq, stamp(event, {
              text: clamp(record.text, CAPS.promptText), full_prompt: String(record.text).slice(0, 4000),
              prompt_origin: 'human', code_query_id: p.uuid, code_content: true }, null), {
              ringEntry: entry, turnId: turn, current: () => currentAuthorized(p.uuid), expectedQueryId: p.uuid, binding: bodyKey }))
              cursor.contentEmitted.add(event.event_id);
          }
          return;
        }
        rows.push(...promptRows(event, p, record));
        cursor.promptSeqs.add(String(event.sequence_num));
      };
      const releaseHeld = () => {
        while (heldPrompts.length) {
          const held = heldPrompts.shift();
          query = held.p.uuid; queryOpen = true; generationSeq = held.seq;
          emitPrompt(held.event, held.p, held.record);
        }
      };
      // A result naming queued queries consumed them inside the current generation: they are
      // disclosed as queued messages (text only with the opt-in) and never open a generation.
      const consumeHeld = (event, queries) => {
        for (const held of heldPrompts.filter(h => queries.has(h.p.uuid))) {
          const text = held.record?.text ? clamp('Queued: ' + held.record.text, CAPS.promptText + 8) : '';
          if (!cursor.promptSeqs.has(String(held.event.sequence_num))) {
            if (text) { rows.push(stamp(held.event, { kind: 'note', text, code_content: true, code_queued: true })); cursor.contentEmitted.add(held.event.event_id); }
            else rows.push(stamp(held.event, { kind: 'note', text: 'Queued prompt', code_queued: true }));
            cursor.promptSeqs.add(String(held.event.sequence_num));
          } else if (text && !cursor.contentEmitted.has(held.event.event_id)
            // A queued message's withdrawn text returns to its own row (current turn only).
            && restoreSettled(restoreRevoked(held.event, 'note', null, { text }), held.event, 'note', null)) {
            cursor.contentEmitted.add(held.event.event_id);
          }
        }
        const remaining = heldPrompts.filter(h => !queries.has(h.p.uuid)); heldPrompts.length = 0; heldPrompts.push(...remaining);
      };
      for (const event of history.events) {
        const seq = big(event.sequence_num);
        if (seq == null) continue;
        const p = event.payload;
        if (p.invalid_attribution) continue;
        const record = content[event.event_id] || null;
        const fresh = seq > cursor.seq;
        if (event.source === 'client' && p.type === 'user' && p.shouldQuery !== false && p.uuid) {
          if (queryOpen) { heldPrompts.push({ event, p, record, seq }); continue; }
          query = p.uuid; queryOpen = true; generationSeq = seq;
          emitPrompt(event, p, record);
          continue;
        }
        const wake = wakeOpenings.get(String(event.sequence_num));
        if (wake && query && !queryOpen && !heldPrompts.length) {
          // The wake's own generation, opened at its queued notification: a native system prompt (the page
          // sent it, not the person), its scheduled text only when consented content states one.
          const queued = queuedRecord(wake), text = content[queued.event_id]?.text || '';
          query = wake.id; queryOpen = true; generationSeq = big(queued.sequence_num);
          if (!cursor.promptSeqs.has(String(queued.sequence_num))) {
            rows.push(stamp(queued, { kind: 'prompt', text: text ? clamp(text, CAPS.promptText) : 'Scheduled wake', full_prompt: null,
              prompt_origin: 'native_system', code_query_id: wake.id, ...(text ? { code_content: true } : {}) }));
            if (text) cursor.contentEmitted.add(queued.event_id);
            cursor.promptSeqs.add(String(queued.sequence_num));
          }
        }
        if (!query) continue;
        // Late content (opt-in enabled after disclosure) attaches only inside the current generation.
        const late = !fresh && seq >= finalGenerationSeq;
        const declared = p.type === 'control_request' ? declaredTools.get(p.request?.tool_use_id) : null;
        const lane = p.parent_tool_use_id && childById.has(p.parent_tool_use_id) ? p.parent_tool_use_id
          : declared ? declared.parent : null;
        // A foreign child or an explicitly different query cannot fall back to the root lane.
        if (p.parent_tool_use_id && (!childById.has(p.parent_tool_use_id) || childById.get(p.parent_tool_use_id).query !== query
          || (childById.get(p.parent_tool_use_id).sdk_session_id
            ? p.session_id !== childById.get(p.parent_tool_use_id).sdk_session_id : Object.hasOwn(p, 'session_id')))) continue;
        if (p.user_message_uuid && p.user_message_uuid !== query && p.type !== 'result') continue;
        if (p.type === 'control_request' && event.source === 'worker' && p.request?.subtype === 'can_use_tool'
          && p.request.requires_user_interaction !== false && p.request.tool_use_id && p.request_id) {
          if (!declared || declared.query !== query || declared.name !== p.request.tool_name
            || Object.hasOwn(p, 'parent_tool_use_id') && (p.parent_tool_use_id || null) !== declared.parent
            || Object.hasOwn(p, 'session_id') && p.session_id !== declared.sdk) continue;
          const claim = toolClaims.get(p.request.tool_use_id);
          if (claim && (claim.name !== p.request.tool_name || claim.query !== query
            || (Object.hasOwn(p, 'parent_tool_use_id') && claim.parent !== (p.parent_tool_use_id || null)))) continue;
          // Native callbacks may precede the assistant tool row; only an unambiguous
          // current query and exact admitted child may own such a callback.
          if (!claim && (!queryOpen || heldPrompts.length)) continue;
          gateOpenedAt.set(p.request_id, { at: absMs(event, at), lane, tool: p.request.tool_use_id,
            name: p.request.tool_name, query, event, record, fresh,
            questions: projectQuestions(record?.tools?.[p.request.tool_use_id]?.questions) });
          const kind = p.request.tool_name === 'AskUserQuestion' ? 'question' : 'permission';
          const detail = record?.tools?.[p.request.tool_use_id]?.detail || '';
          const questions = kind === 'question' && history.question_content_optin && wt.stream_optin !== false
            ? projectQuestions(record?.tools?.[p.request.tool_use_id]?.questions) : [];
          if (!fresh) {
            // A gate row whose body was withdrawn gets its command and questions back in place.
            if (late && (detail || questions.length) && !cursor.contentEmitted.has(event.event_id)) {
              const restored = restoreRevoked(event, 'gate_open', lane, { ...(detail ? { command: clamp(detail, CAPS.command) } : {}),
                ...(questions.length ? { questions } : {}) });
              if (restored && questions.length) cursor.contentEmitted.add(`questions:${event.event_id}`);
              if (restoreSettled(restored, event, 'gate_open', lane)) cursor.contentEmitted.add(event.event_id);
            }
            continue;
          }
          rows.push(stamp(event, { kind: 'gate_open', gate_kind: kind, tool_name: p.request.tool_name || '',
            ...(detail ? { command: clamp(detail, CAPS.command), code_content: true } : {}),
            ...(questions.length ? { questions, code_content: true } : {}) }, lane));
          if (detail || questions.length) cursor.contentEmitted.add(event.event_id);
          if (questions.length) cursor.contentEmitted.add(`questions:${event.event_id}`);
          continue;
        }
        if (p.type === 'control_response' && p.response?.subtype === 'success' && gateOpenedAt.has(p.response.request_id)) {
          const opened = gateOpenedAt.get(p.response.request_id), answer = p.response.response;
          if (opened.query !== query || p.user_message_uuid && p.user_message_uuid !== opened.query || answer?.toolUseID !== opened.tool || answer?.tool_name !== opened.name
            || (Object.hasOwn(p, 'parent_tool_use_id') && (p.parent_tool_use_id || null) !== opened.lane)) continue;
          gateOpenedAt.delete(p.response.request_id);
          const selected = opened.name === 'AskUserQuestion' && history.question_content_optin && wt.stream_optin !== false
            && record?.question_answers?.tool_use_id === opened.tool
            ? projectQuestionAnswers(record.question_answers.answers, opened.questions) : null;
          if (!fresh) {
            // A withdrawn answer row gets its selected answers back in place.
            if (late && selected && !cursor.contentEmitted.has(event.event_id)
              && restoreSettled(restoreRevoked(event, 'gate_answered', opened.lane, { answers: selected }), event, 'gate_answered', opened.lane))
              cursor.contentEmitted.add(event.event_id);
            continue;
          }
          rows.push(stamp(event, { kind: 'gate_answered', permission_behavior: answer?.behavior, waited_ms: Math.max(0, absMs(event, at) - opened.at),
            ...(selected ? { answers: selected, code_content: true } : opened.name !== 'AskUserQuestion' && answer?.behavior ? { answers: [answer.behavior] } : {}) }, opened.lane));
          if (selected) cursor.contentEmitted.add(event.event_id);
          continue;
        }
        if (event.source !== 'worker') continue;
        if (p.type === 'system' && ['task_started','task_updated','task_notification'].includes(p.subtype)) {
          const resumed = history.task_lifecycle?.task_generations?.find(t => t.task_type === 'local_agent'
            && t.generation > 1 && t.started_sequence === Number(event.sequence_num));
          const resumedPrompt = resumed && record?.tools?.[resumed.tool_id]?.prompt;
          if (fresh && resumed && childById.has(resumed.child_id)) rows.push(stamp(event, {
            kind: 'prompt', text: resumedPrompt ? clamp(resumedPrompt, CAPS.promptText) : 'Resumed sub-agent', full_prompt: null,
            prompt_origin: resumedPrompt ? 'child' : 'adapter_placeholder',
            // The generation's own native start (the task joins' generation > 1): the lane is in flight again until that
            // generation's own stop row (lib/live_feed_service.js agentStateFromEvents), whatever an earlier generation's stop said.
            code_task_generation_start: String(resumed.started_sequence),
            ...(resumedPrompt ? { code_content: true } : {}) }, resumed.child_id));
          else if (late && resumed && resumedPrompt) restoreRow(event, 'prompt', resumed.child_id, null, null, {
            text: clamp(resumedPrompt, CAPS.promptText), prompt_origin:'child' });
          const terminal = history.task_lifecycle?.task_generations?.find(t => t.task_type === 'local_agent'
            && t.state !== 'unknown' && t.state !== 'running' && t.terminal_sequence === Number(event.sequence_num));
          if (terminal && childById.has(terminal.child_id)
            && (fresh || terminal.query_id === snapshot?.native_turn_id && sourceCurrent())) {
            const key = `${terminal.child_id}:${terminal.started_sequence}`;
            const final = finalForTask(terminal);
            if (!fresh && final) restoreRow(event, 'stop', terminal.child_id, null, null, {
              text: clampBlock(final.text, CAPS.stopText), code_child_final_event_id: final.event.event_id });
            if (!cursor.childTerminals.has(key)) {
              rows.push(stamp(event, { kind: 'stop', text: final ? clampBlock(final.text, CAPS.stopText) : '',
                ...(final ? { code_content: true, code_child_final_event_id: final.event.event_id } : {}),
                code_task_generation_start: String(terminal.started_sequence) }, terminal.child_id));
              cursor.childTerminals.add(key);
            }
          }
          continue;
        }
        if (p.type === 'assistant') {
          const statement = history.child_models?.find(m => m.event_id === event.event_id && m.agent_id === lane);
          if (lane && childById.get(lane)?.sdk_session_id === p.session_id && p.session_id
            && statement && (statement.model === null || MODEL.test(statement.model) && !/@[^@]*\./.test(statement.model))
            && Number.isFinite(Date.parse(event.created_at))) childModels.set(lane, { event, model: statement.model, query });
          const blocks = p.message?.content || [];
          if (fresh) {
            if (record?.text) {
              rows.push(stamp(event, { kind: 'note', text: clampBlock(record.text, CAPS.noteText), code_content: true }, lane));
              cursor.contentEmitted.add(event.event_id);
            }
          } else if (late && record?.text && currentAuthorized(query) && !cursor.contentEmitted.has(event.event_id)) {
            const text = clampBlock(record.text, CAPS.noteText);
            // A note withdrawn with its source (a loss, an expired source, a consent revision) gets its
            // text back in its own row. A message disclosed before the opt-in has no note row: attach
            // its text once, late. A message that has a row in this turn is never given a second one
            // (a row the ring has moved out of the served window stays as it is).
            if (!restoreRevoked(event, 'note', lane, { text }) && !turnHasRow(event, 'note', lane))
              rows.push(stamp(event, { kind: 'note', text, code_content: true, code_late: true }, lane));
            cursor.contentEmitted.add(event.event_id);
          }
          for (const block of blocks) {
            if (block.type !== 'tool_use' || !block.id || !block.name) continue;
            cursor.toolNames.set(block.id, block.name);
            toolLane.set(block.id, lane);
            if (!toolClaims.has(block.id)) toolClaims.set(block.id, { name: block.name, query, parent: lane, open: true,
              taskInput: record?.tools?.[block.id]?.task_input });
            const tool = record?.tools?.[block.id] || null;
            if (AGENT_TOOL_NAMES.has(block.name) && childById.has(block.id)) {
              const child = childById.get(block.id);
              if (tool?.name) cursor.childNames.set(block.id, clamp(tool.name, 120));
              observations.push({ id: block.id, name: cursor.childNames.get(block.id) || '', type: 'Agent',
                state: child.state === 'blocked' ? 'working' : child.state, abs_ms: absMs(event, at) });
            }
            if (!fresh) {
              if (late && tool?.detail) restoreRow(event, 'tool_start', lane, block.id, block.name, { detail: clamp(tool.detail, CAPS.detail) });
              if (late && AGENT_TOOL_NAMES.has(block.name) && childById.has(block.id) && tool?.prompt)
                restoreRow(event, 'prompt', block.id, null, null, { text: clamp(tool.prompt, CAPS.promptText), prompt_origin: 'child' });
              continue;
            }
            rows.push(stamp(event, { kind: 'tool_start', name: block.name,
              ...(tool?.detail ? { detail: clamp(tool.detail, CAPS.detail), code_content: true } : { detail: '' }), code_tool_id: block.id }, lane));
            if (AGENT_TOOL_NAMES.has(block.name) && childById.has(block.id)) {
              rows.push(stamp(event, { kind: 'prompt', text: tool?.prompt ? clamp(tool.prompt, CAPS.promptText) : 'Sub-agent',
                full_prompt: String(tool?.prompt || '').slice(0, 4000),
                prompt_origin: 'child',
                ...(tool?.prompt ? { code_content: true } : {}) }, block.id));
            }
          }
          continue;
        }
        if (p.type === 'user') {
          for (const block of p.message?.content || []) {
            if (block.type !== 'tool_result' || !block.tool_use_id) continue;
            const name = cursor.toolNames.get(block.tool_use_id) || '';
            const result = record?.results?.[block.tool_use_id] || null;
            const claim = toolClaims.get(block.tool_use_id);
            if (claim?.open && claim.query === query && claim.parent === (p.parent_tool_use_id || null)) {
              claim.open = false;
              if (block.is_error !== true && history.question_content_optin && wt.stream_optin !== false
                && ['TaskCreate', 'TaskUpdate'].includes(claim.name)) {
                const laneKey = `${query}:${claim.parent || 'root'}`;
                if (!taskLists.has(laneKey)) taskLists.set(laneKey, {});
                const todo = require('./cowork_content_feed').sdkTaskTodoEvent(taskLists.get(laneKey), absMs(event, at),
                  claim.name, claim.taskInput, result?.task_result);
                const signature = `todo:${event.event_id}:${block.tool_use_id}`;
                if (todo && (fresh || late && currentAuthorized(query)) && !cursor.contentEmitted.has(signature)) {
                  rows.push(stamp(event, { ...todo, code_content: true, code_todo_tool_id: block.tool_use_id }, claim.parent));
                  cursor.contentEmitted.add(signature);
                }
              }
            }
            if (late && result?.text) restoreRow(event, 'tool_end', lane, block.tool_use_id, name,
              { detail: clamp(result.text, CAPS.detail) });
            if (fresh) {
              rows.push(stamp(event, { kind: 'tool_end', name, ok: block.is_error !== true, code_tool_id: block.tool_use_id,
                ...(result?.text ? { detail: clamp(result.text, CAPS.detail), code_content: true } : { detail: '' }) }, lane));
            }
            if (childById.has(block.tool_use_id) && lane === null && p.code_agent_result?.status !== 'async_launched'
              && codeChildResultMatches(p, childById.get(block.tool_use_id), declaredTools.get(block.tool_use_id))
              && (!(history.task_lifecycle?.task_generations || history.task_lifecycle?.tasks)?.some(t => t.task_type === 'local_agent' && t.tool_id === block.tool_use_id
                && Number(event.sequence_num) >= t.started_sequence))) {
              const child = childById.get(block.tool_use_id);
              if (block.is_error === true && child.state === 'unknown') {
                observations.push({ id: child.id, name: cursor.childNames.get(child.id) || '', type: 'Agent',
                  state: 'unknown', abs_ms: absMs(event, at) });
                continue;
              }
              // The child's report: its own completed SubagentHandback message, else the Agent result.
              const finalText = codeChildReport(history.events, id => content[id], block.tool_use_id, {
                after: Number(child.spawn_sequence), through: Number(event.sequence_num), sdk: child.sdk_session_id,
                agentResult: { text: p.code_agent_result?.status === 'completed' ? result?.child_final || '' : result?.text || '', event } })?.text || '';
              if (late && finalText) restoreRow(event, 'stop', block.tool_use_id, block.tool_use_id, null,
                { text: clampBlock(finalText, CAPS.stopText) });
              if (fresh) {
                rows.push(stamp(event, { kind: 'stop', text: finalText ? clampBlock(finalText, CAPS.stopText) : '', code_tool_id: block.tool_use_id,
                  ...(finalText ? { code_content: true } : {}) }, block.tool_use_id));
              }
              observations.push({ id: block.tool_use_id, name: cursor.childNames.get(block.tool_use_id) || '', type: 'Agent',
                state: child.state === 'cancelled' ? 'cancelled' : 'done', abs_ms: absMs(event, at) });
            }
          }
          continue;
        }
        if (p.type === 'result' && !p.parent_tool_use_id) {
          if (!resultEligible(event)) continue;
          // A settle that made no model request (success, no terminal reason, stop_reason null: live 2026-11-09 R8v3 seq 163, the
          // worker woken by a sub-agent's Monitor end it had nothing to say about) after the generation's reply already closed it
          // wrote no reply of its own: it closes nothing more, so the turn's final text stays its last reply's.
          if (!queryOpen && noRequestSettle(p)) continue;
          const queries = resultQueries(event);
          if (!queries.has(query)) continue;
          consumeHeld(event, queries);
          if (fresh) {
            rows.push(stamp(event, { kind: 'stop', text: record?.result ? clampBlock(record.result, CAPS.stopText) : '',
              ...(record?.result ? { code_content: true } : {}) }));
            if (record?.result) cursor.contentEmitted.add(event.event_id);
          } else if (late && record?.result && !cursor.contentEmitted.has(event.event_id)) {
            const snap = ring.snapshot(taskId, null);
            const stopRow = [...snap.events].reverse().find(row => row.kind === 'stop' && row.code_event_id === event.event_id);
            if (stopRow && typeof ring.updateEvent === 'function'
              && currentAuthorized(query) && rewrite(stopRow, null, { text: clampBlock(record.result, CAPS.stopText) })) {
              cursor.contentEmitted.add(event.event_id);
            }
          }
          // The query closed natively: queued prompts it consumed stayed in this generation; the
          // rest now begin their own generation.
          queryOpen = false;
          releaseHeld();
        }
      }
      // An opt-in enabled while a gate is still open can attach its payload once.
      // An answered gate or an older generation can never be reopened by late bodies.
      for (const opened of gateOpenedAt.values()) {
        if (opened.fresh || opened.query !== query || !queryOpen || !history.question_content_optin || wt.stream_optin === false
          || opened.name !== 'AskUserQuestion' || cursor.contentEmitted.has(`questions:${opened.event.event_id}`)) continue;
        const questions = projectQuestions(opened.record?.tools?.[opened.tool]?.questions);
        if (!questions.length) continue;
        // A gate row that carried its questions before a withdrawal is restored in place, never repeated.
        if (eventRows(opened.event, 'gate_open', opened.lane).some(row => row.code_revoked === true)) continue;
        rows.push(stamp(opened.event, { kind: 'gate_open', gate_kind: 'question', tool_name: opened.name,
          questions, code_content: true, code_late: true }, opened.lane));
        cursor.contentEmitted.add(`questions:${opened.event.event_id}`);
      }
      // Native Agent task terminals close the child independently of the
      // parent's launch acknowledgement. This also refreshes active children.
      for (const task of history.task_lifecycle?.task_generations || history.task_lifecycle?.tasks || []) {
        if (task.task_type !== 'local_agent') continue;
        const child = childById.get(task.child_id || task.tool_id);
        if (!child) continue;
        const nativeEvent = task.terminal_sequence
          ? history.events.find(e => Number(e.sequence_num) === task.terminal_sequence)
          : history.events.findLast(e => Number(e.sequence_num) >= task.started_sequence
            && !e.payload.invalid_attribution && (Number(e.sequence_num) === task.started_sequence
              || e.payload.parent_tool_use_id === child.id && e.payload.session_id === task.session_id
              && (!e.payload.user_message_uuid || e.payload.user_message_uuid === task.query_id)));
        const nativeClock = Date.parse(nativeEvent?.created_at || '');
        const started = history.events.find(e => Number(e.sequence_num) === task.started_sequence);
        const startedClock = Date.parse(started?.created_at || '');
        const launch = declaredTools.get(task.original_tool_id || task.tool_id);
        if (!Number.isSafeInteger(nativeClock) || !Number.isSafeInteger(startedClock) || startedClock <= 0
          || nativeClock < startedClock || !launch || task.query_id !== child.query || !sourceCurrent()
          || task.query_id !== query || launch.sdk !== task.session_id) continue;
        const binding = createHash('sha256').update(JSON.stringify([wt.conversation_id, wt.tab_id, wt.url,
          wt.linked_at, snapshot.source_epoch, task.query_id, task.session_id, child.id, task.task_id, startedClock])).digest('hex');
        typedStates.set(child.id, { agent_id: child.id, code_session: history.qualification?.page_session_id,
          code_tab_id: wt.tab_id, code_query_id: task.query_id, code_binding: binding,
          code_task_id: task.task_id, code_task_generation_start: startedClock, code_state_source:'code-native-sdk-task',
          state: child.state, abs_ms: nativeClock, launch_event_id: launch.event.event_id,
          launch_seq: String(launch.event.sequence_num) });
      }
      // Children whose query was cancelled: disclose the cancellation even without a closing tool_result.
      for (const child of history.children || []) {
        if (child.state === 'cancelled' && !observations.some(o => o.id === child.id && o.state === 'cancelled')) {
          observations.push({ id: child.id, name: cursor.childNames.get(child.id) || '', type: 'Agent', state: 'cancelled', abs_ms: at });
        }
      }
      // Metadata has its own document consent and current query authority; body
      // consent cannot authorize a model, and parent model is never a fallback.
      const metadataOwner = store.codeMetadataOwner?.(wt.conversation_id, wt.tab_id);
      const metadataConsent = store.metadataSourceConsent?.('claude', wt.conversation_id, wt.tab_id);
      const metadataKey = JSON.stringify([wt.conversation_id, wt.tab_id, wt.url, wt.linked_at,
        snapshot?.source_epoch, snapshot?.metadata_source_epoch, metadataOwner?.query_id, metadataOwner?.sdk_session_id]);
      const metadataCurrent = () => {
        if (envOff() || !isBrowserCode(wt) || wt.source === 'ssh' || wt.host || wt.remote_host) return false;
        const active = store.findSnapshot?.('claude', wt.conversation_id, wt.tab_id);
        const owner = store.codeMetadataOwner?.(wt.conversation_id, wt.tab_id);
        const permission = store.metadataSourceConsent?.('claude', wt.conversation_id, wt.tab_id);
        return active?.source_available === true && active.provider === 'claude' && active.surface === 'code'
          && active.conversation_id === wt.conversation_id && active.tab_id === wt.tab_id && active.url === wt.url
          && active.source !== 'ssh' && !active.host && !active.remote_host
          && active.metadata_consent === true && owner?.query_id === query
          && permission?.allowed === true && permission.epoch === metadataConsent?.epoch
          && JSON.stringify([wt.conversation_id, wt.tab_id, wt.url, wt.linked_at,
            active.source_epoch, active.metadata_source_epoch, owner.query_id, owner.sdk_session_id]) === metadataKey;
      };
      const admittedModels = [];
      if (typeof ring.clearCodeChildMetadata === 'function' && metadataOwner?.query_id === query
        && snapshot?.metadata_consent === true && metadataConsent?.allowed === true && metadataCurrent())
        for (const [agent, value] of childModels) {
          if (value.query !== query || childById.get(agent)?.query !== query
            || !MODEL.test(value.model || '') || metadataOwner.sdk_session_id !== value.event.payload.session_id) continue;
          const binding = createHash('sha256').update(JSON.stringify([metadataKey, agent])).digest('hex');
          admittedModels.push({ binding, scope: { agent_id: agent, code_child_metadata_binding: binding, source: CHILD_MODEL_SOURCE }, value });
        }
      retireChildModels(taskId, new Set(admittedModels.map(m => m.binding)));
      for (const model of admittedModels) {
        const existing = ring.snapshot(taskId, null).events.findLast(e => e.agent_id === model.scope.agent_id
          && e.code_child_metadata_binding === model.binding && e.model === model.value.model && e.model_cleared !== true);
        if (existing || !metadataCurrent()) continue;
        rows.push(stamp(model.value.event, { kind: 'meta', model: model.value.model,
          model_source: 'native_sdk_assistant_model', model_observed_at: model.value.event.created_at,
          metadata_time_basis: 'native-sdk-event', code_child_metadata_source: CHILD_MODEL_SOURCE,
          code_child_metadata_binding: model.binding }, model.scope.agent_id));
        modelBindings.get(taskId).set(model.binding, model.scope);
      }
      let appended = 0;
      if (rows.length) appended = ring.append(taskId, rows);
      // Rows given their body back in place keep their sequence, so a reader whose cursor is past them
      // would keep its blank copies: reset the delivered content once, as the ring does when it changes
      // rows in place itself (a reader re-reads the turn), unless this pump already did.
      const resetEntry = restoredSeq != null ? ring.ensure?.(taskId) : null;
      if (resetEntry && resetEntry.content_reset_seq === resetBefore && Number.isSafeInteger(resetEntry.next_seq)) {
        resetEntry.content_reset_seq = resetEntry.next_seq++;
        ring.updateEvent(taskId, restoredSeq, {}); // persists the reset with the restored rows
      }
      retireChildStates(taskId, new Set([...typedStates.values()].map(p => p.code_binding)));
      for (const projection of typedStates.values()) {
        const entry = ring.ensure(taskId), turn = entry.turn_id;
        if (ring.observeCodeChildState?.(taskId, projection, { ringEntry: entry, turnId: turn,
          current: () => ring.ensure(taskId) === entry && entry.turn_id === turn && sourceCurrent() }))
          stateBindings.get(taskId).set(projection.code_binding, { agent_id: projection.agent_id,
            code_binding: projection.code_binding, source:'code-native-sdk-task' });
      }
      for (const observation of observations) {
        // Only disclose children of the ring's current generation: the ring wipes children on each
        // primary prompt, and a previous turn's child must not reappear under the new turn.
        const child = childById.get(observation.id);
        if (child && child.query && child.query !== query) continue;
        if (typedStates.has(observation.id)) continue;
        const previous = ring.subagentSnapshot?.(taskId)?.find(agent => agent.id === observation.id);
        if (previous?.current_independent_observation === true && previous.last_ms > observation.abs_ms) continue;
        ring.observeSubagent(taskId, observation);
      }
      const last = history.events[history.events.length - 1];
      const lastSeq = big(last?.sequence_num);
      if (lastSeq != null && lastSeq > cursor.seq) cursor.seq = lastSeq;
      return appended;
    } catch {
      return 0; // fail safe: never break a task's feed
    }
  }

  // The linked session's background-work census (lib/browser_code_background_census.js), read from the
  // same store view the pump reduced. Null for any other watch and for a session with no open background
  // task (none launched, or every launch natively ended), so such a row is served exactly as before.
  // Command and description need the same current body consent as every other Code body field.
  function codeBrowserBackground(taskId, wt, nowMs) {
    try {
      if (envOff() || !store || !taskId || !isBrowserCode(wt) || wt?.source === 'ssh' || wt?.host || wt?.remote_host
        || typeof store.codeHistory !== 'function') return null;
      const history = store.codeHistory(wt.conversation_id, wt.tab_id);
      if (!history || !Array.isArray(history.events) || !history.events.length) return null;
      const found = store.findSnapshot?.('claude', wt.conversation_id, wt.tab_id) || null;
      const snapshot = found && found.provider === 'claude' && found.surface === 'code'
        && found.conversation_id === wt.conversation_id && found.url === wt.url
        && (!Number.isInteger(wt.tab_id) || found.tab_id === wt.tab_id)
        && found.source !== 'ssh' && !found.host && !found.remote_host ? found : null;
      // Consent is read only for a current source, so this read never itself withdraws a consent.
      const live = snapshot?.source_available === true;
      let consent = null;
      if (live && wt.stream_optin === true && typeof store.sourceConsent === 'function')
        try { consent = store.sourceConsent('claude', wt.conversation_id, wt.tab_id); } catch { consent = { allowed: false }; }
      const bodyAllowed = live && wt.stream_optin !== false
        && (typeof store.sourceConsent !== 'function' || wt.stream_optin === true && consent?.allowed === true);
      return backgroundJobsOnly(codeBrowserBackgroundCensus(history, { snapshot, bodyAllowed, nowMs: Number.isFinite(nowMs) ? nowMs : now() }), history);
    } catch {
      return null; // an unreadable census is never served as an empty one
    }
  }

  // "N running" counts background jobs, the processes that are not agents (Kaj, 2026-11-10): a background sub-agent is in flight,
  // served as its own lane with the row working, never a job of the census. A census whose only open launches are sub-agents is no
  // census (no keys), as for a session that launched no background work.
  function backgroundJobsOnly(census, history) {
    if (!census) return null;
    const tasks = census.tasks.filter(task => task.kind !== 'agent');
    const jobLaunches = history.events.filter(event => !(event?.source === 'worker' && event.payload?.type === 'system'
      && event.payload.subtype === 'task_started' && event.payload.task_type === 'local_agent'));
    if (!tasks.length && !hasOpenBackgroundTask(jobLaunches, history.task_lifecycle)) return null;
    return { ...census, tasks };
  }

  // The linked session's own self-scheduled wakes (lib/browser_code_scheduled_wakes.js), served as native_schedules while its
  // source is current: the "wakes at" a settled turn is served done beside (lib/browser_code_hold_policy.js WAKE-UPS). The
  // receipt's fire time is body content, read only under the same current body consent as every other Code body field.
  function codeBrowserScheduledWakesFor(taskId, wt) {
    try {
      if (envOff() || !store || !taskId || !isBrowserCode(wt) || wt?.source === 'ssh' || wt?.host || wt?.remote_host
        || typeof store.codeHistory !== 'function') return null;
      const found = store.findSnapshot?.('claude', wt.conversation_id, wt.tab_id) || null;
      if (!found || found.provider !== 'claude' || found.surface !== 'code' || found.conversation_id !== wt.conversation_id
        || found.url !== wt.url || (Number.isInteger(wt.tab_id) && found.tab_id !== wt.tab_id) || found.source_available !== true
        || found.source === 'ssh' || found.host || found.remote_host) return null;
      const history = store.codeHistory(wt.conversation_id, wt.tab_id);
      if (!history || !Array.isArray(history.events) || !history.events.length) return null;
      let consent = null;
      if (wt.stream_optin === true && typeof store.sourceConsent === 'function')
        try { consent = store.sourceConsent('claude', wt.conversation_id, wt.tab_id); } catch { consent = { allowed: false }; }
      const bodyAllowed = wt.stream_optin !== false && (typeof store.sourceConsent !== 'function' || wt.stream_optin === true && consent?.allowed === true);
      return codeBrowserScheduledWakes({ events: history.events, content: bodyAllowed ? history.content : {} });
    } catch {
      return null; // an unreadable reading is never served
    }
  }

  // Each current child lane's own native metadata (lib/browser_code_displayed_items.js): its newest own context
  // reading and, once done, its completed Agent result's own interval, read at serve time from the store's
  // current-query metadata owner, like the census above. A Map child id -> lifecycle fields, or null (no live
  // source, no current metadata consent or owner): nothing is held in the ring, so a withdrawn consent serves none.
  function codeBrowserChildMetadata(taskId, wt) {
    try {
      if (envOff() || !store || !taskId || !isBrowserCode(wt) || wt?.source === 'ssh' || wt?.host || wt?.remote_host
        || typeof store.codeHistory !== 'function' || typeof store.codeMetadataOwner !== 'function') return null;
      const snapshot = store.findSnapshot?.('claude', wt.conversation_id, wt.tab_id) || null;
      const owner = store.codeMetadataOwner(wt.conversation_id, wt.tab_id);
      const permission = store.metadataSourceConsent?.('claude', wt.conversation_id, wt.tab_id);
      if (!snapshot || snapshot.provider !== 'claude' || snapshot.surface !== 'code' || snapshot.conversation_id !== wt.conversation_id
        || snapshot.url !== wt.url || (Number.isInteger(wt.tab_id) && snapshot.tab_id !== wt.tab_id) || snapshot.source_available !== true
        || snapshot.metadata_consent !== true || !owner || permission?.allowed !== true) return null;
      const history = store.codeHistory(wt.conversation_id, wt.tab_id);
      if (!history || !Array.isArray(history.children)) return null;
      const current = history.children.filter(child => child.query === owner.query_id);
      const own = new Set(current.map(child => child.id));
      const fields = childLaneFields({ usage: (history.child_usage || []).filter(s => own.has(s.agent_id)),
        durations: (history.child_durations || []).filter(s => own.has(s.agent_id)) },
      { doneLanes: new Set(current.filter(child => child.state === 'done').map(child => child.id)) });
      return fields.size ? fields : null;
    } catch {
      return null; // an unreadable statement is never served
    }
  }

  // The page's own organization usage reply's extra usage (displayed items extra_usage, financial_amounts), read at serve
  // time from the store's usage scope under its own consent and five-minute lease (lib/browser_code_usage.js): account
  // money is never kept in a task's recorded stats (lib/live_feed_stats.js recordTaskStats).
  function codeBrowserExtraUsage(taskId, wt) {
    try {
      if (envOff() || !store || !taskId || !isBrowserCode(wt) || wt?.source === 'ssh' || wt?.host || wt?.remote_host
        || typeof store.codeUsage !== 'function') return null;
      return store.codeUsage(wt.conversation_id, wt.tab_id, wt)?.extra_usage || null;
    } catch {
      return null;
    }
  }

  return { pump, codeBrowserBackground, codeBrowserScheduledWakes: codeBrowserScheduledWakesFor, codeBrowserChildMetadata, codeBrowserExtraUsage,
    _cursors: cursors };
}

module.exports = { createBrowserCodeFeedAdapter };
