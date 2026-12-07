'use strict';
// The browser-claude row's prompt, notes, final text and retained history from the conversation's own chat tree
// (lib/browser_claude_chat_tree.js; Chat Watch's read, extensions/chat-watch/claude-chat-tree-main.js): one ring turn per turn of
// the record's selected branch, in branch order, each opened by its human message's prompt row, with its reply's text blocks in
// order as its note and, once the reply states the finished stop_reason (end_turn, lib/browser_chat_native_ground_truth.js
// DONE_STOP_REASONS), its stop row: the row's final text at Done, as the earlier /completion body adapter served it
// (lib/browser_stream_adapter.js). Rows carry the record's own message clocks (the human message's created_at, the reply's end:
// the later of its created_at and its blocks' stops) and identities (browser_turn_id claude-tree:<human uuid>, the message uuids,
// the read that served them). Content only: the row's state stays the DOM's (history_only, lifecycle_available false).
//   - The first read serves the branch's turns the projection holds (the newest twelve) as retained history; later reads add only
//     what is new: a reply to the newest turn (its note may grow in place until its stop), and newer turns.
//   - A row is never put on another turn: a reply arrives only on its own, current ring turn, and so do its tool calls (Chat Watch
//     0.9.62, the projection's tools): a tool_start per call (its name, its input as the /completion route served it as the detail,
//     at the call's own start), and a tool_end once the record states the call's result (ok: not the result's is_error, where it
//     states one; no detail: the result's content is not projected), at the result's own clock, each once, before the reply's note.
//     The served tool count is these rows of the current ring turn (lib/live_feed_service.js); an earlier turn's calls stay on its
//     own turn.
//   - The current arm's turn (the fix of live BT1, 2026-11-11). The record lags the page: it states a turn only once its reply is
//     persisted, so the DOM's working edge and often its done come before the read that holds the new turn (live BT1: Done served
//     0.46 s before that read, with the previous turn's final text, its note and its elapsed). So a re-arm of the watch (a follow-up,
//     a retry or an edit: linked_at moves past the link epoch, lib/browser_chat_link.js) whose newest served turn is older than that
//     arm opens the arm's own ring turn at once (ring.beginTurn at linked_at): the board serves the arm working and done as fast as
//     before, with no final text, note or tools until the record holds the arm's turn, which then opens its own turn as usual. Older
//     means the record stated that turn's reply settled (a stop_reason) in a read the page made before the arm (one clock: the page's
//     and the server's; the first such read the store accepted, lib/browser_claude_chat_tree.js settled_read_at, not the newest read a
//     poll happens to see), or that reply ended more than the one native clock tolerance before the arm; a turn the record states no
//     reply of is never older (a retry in flight reopens its turn with its earlier human message). A link that has not re-armed
//     serves the record's newest turn as the conversation's latest, as before.
//   - That arm's turn is provisional (review of 0.9.62, 2026-11-11). A re-arm can come without a turn of its own: a late or spurious
//     generating:true (a stopped or finished turn's trailing edge when no worker latch holds it: a worker restart drops that in-memory
//     latch, an extension before 0.9.60, a page that states no user turn), so the record never holds a newer turn and the arm's empty
//     turn would hide the newest turn for good. The record states a turn's reply by the DOM's done (live BC3 and BT1: the read the
//     DOM's turn end asked for held the whole turn), so once the arm's own turn ended at the page (its Done, or the Stop's cancel, at or
//     after the arm) and the page read the record after that end (its read_started_at, one clock), a record that still states no turn
//     newer than the newest served one, on the same branch, shows the arm had none: that turn is served again as the current turn (its
//     rows withdrawn from the turn they were on and served on a ring turn of their own, as a branch the page left and came back to),
//     and an arm whose turn already ended that way opens no turn. Before that read (live BT1: the Done before the read that held the
//     new turn) the arm's turn stays empty. Not covered: a record that lags past the read the DOM's done asked for (no live evidence of
//     one) serves the earlier turn again until a read holds the new turn, as before 0.9.62.
//   - Withdrawn (rows cleared, as every content adapter withdraws) when the watch, its link, tab or consent changes, the store
//     holds no current tree (consent off, a new page document, the chat bound to a workspace session) or another producer's
//     content owns the lane (the /completion stream bodies, if they reappear, or their tool rows while live). A /completion tool
//     row its own adapter withdrew (lib/browser_claude_tool_feed_adapter.js clearBody: claude_tool_content false, detail gone; it
//     carries no stream binding and no browser_stream_revoked) is retained history of an earlier turn, never a live producer.
//   - The board mirrors the page's branch (Kaj, 2026-11-11: "Mirror the page"). An edit, a retry or a branch switch on the page
//     makes the record's branch (the leaf chain from current_leaf_message_uuid) no longer hold some turn this link served: that
//     turn and every later one are withdrawn (their rows cleared, as every content adapter withdraws), and the branch's own turns
//     from there are served as new turns (branchChange, withdrawTurns). Turns before it stay as they were. A turn below the
//     projection's window cannot be compared, so when the branch differs at the window's first turn every served turn is
//     withdrawn and the window is served. A retried reply withdraws its whole turn, which opens again with the same human message
//     and the new reply. The row's lifecycle is unaffected.
const { clamp, clampBlock, CAPS } = require('./live_turn_normalizer');
const { browserChatLinkEpoch } = require('./browser_chat_link');
const signals = require('../extensions/chat-watch/claude-chat-tree-signals');

const FINISHED = new Set(['end_turn']);
const PRIMARY = new Set(['prompt', 'note', 'stop', 'tool_start', 'tool_end']);
// A follow-up re-arm keeps the link epoch (lib/browser_chat_link.js): earlier turns stay served, a new one opens.
const bindingOf = wt => JSON.stringify(['claude-chat-tree', wt?.kind, wt?.conversation_id, wt?.tab_id, wt?.url, browserChatLinkEpoch(wt)]);
// Every binding this adapter writes starts so: a row of an earlier binding (another tab, link epoch or conversation, restored after
// a restart) is this adapter's own, never another producer's.
const OWN_BINDING = JSON.stringify(['claude-chat-tree']).slice(0, -1) + ',';
const replyText = assistant => assistant.text_blocks.map(b => b.text).join('');
const ms = value => { const t = Date.parse(value || ''); return Number.isFinite(t) ? t : null; };
// The one native clock tolerance (lib/claude_web_recording.js; read lazily: that module loads lib/browser_chat.js).
const tolerance = () => require('./claude_web_recording').NATIVE_CLOCK_TOLERANCE_MS;

/**
 * Whether the watch's current arm is a re-arm newer than `served` (header): a follow-up, retry or edit re-arm (linked_at past the link
 * epoch) after the record stated that turn's reply settled in a read made before it (served.settledReadAt: the first such read the
 * store accepted), or after that reply's native end (the later of its created_at and its blocks' stops) less the native clock
 * tolerance. A turn the record states no reply of is never older: a retry in flight reopens its turn with the same, earlier human
 * message (the arm's own turn), and an unanswered message supplies no final text, note or tool. Older opens a provisional turn only
 * (settleArm): a late re-arm with no turn of its own serves that turn again.
 */
function olderThanArm(wt, served, turn) {
  const arm = ms(wt?.linked_at), epoch = ms(browserChatLinkEpoch(wt));
  if (!served || arm == null || epoch == null || arm <= epoch) return false;
  if (Number.isFinite(served.settledReadAt) && served.settledReadAt <= arm) return true;
  const end = turn?.assistant ? ms(turn.assistant.end_at) : null;
  return end != null && end < arm - tolerance();
}

/**
 * When the watch's current arm's own turn ended at the page, by the server's clock: the Done that completed it (task.watch_finished.at,
 * this watch completed) or the Stop's cancel (clear_cancelled_at), at or after the arm; else null (still working, or no task stated).
 */
function armEnd(wt, task) {
  const arm = ms(wt?.linked_at);
  if (arm == null) return null;
  const end = wt.clear_cancelled === true ? ms(wt.clear_cancelled_at)
    : task?.watch_finished && task.completed_watch_tracking === wt && task.watch_finished.needs_input !== true ? ms(task.watch_finished.at) : null;
  return end != null && end >= arm ? end : null;
}
/** Whether the page made this read after the arm's own turn ended (header: the record then holds that turn's reply, if it had one). */
const readAfter = (source, end) => end != null && Number.isSafeInteger(source?.read_started_at) && source.read_started_at > end;

// Another producer's live row on the lane (pump): never interleave two sources. A withdrawn row is none (header), and neither is a
// /completion tool row its own adapter withdrew (claude_tool_content false), which states no stream binding or revocation.
const foreignLive = e => !e.agent_id && PRIMARY.has(e.kind) && e.browser_stream_revoked !== true
  && !(Object.hasOwn(e, 'claude_tool_id') && e.claude_tool_content === false)
  && !String(e.browser_stream_binding || '').startsWith(OWN_BINDING);

function eligible(wt) {
  return wt?.kind === 'browser_chat' && wt.provider === 'claude' && (!wt.surface || wt.surface === 'chat') && wt.stream_optin === true
    && signals.UUID.test(wt.conversation_id || '') && signals.pageChat(wt.url) === wt.conversation_id
    && !wt.host && !wt.remote_host && wt.source !== 'ssh' && Number.isInteger(wt.tab_id) && wt.tab_id > 0;
}

// The one place a branch change is decided (header): null while the record's branch still holds every turn this link served, else
// { from, reason }: the first served turn's branch position the record no longer holds (from -1: every served turn, the change
// being at or below the projection's window) and why. A reply the served turn did not have yet is no change (it arrives late).
function branchChange(owner, tree) {
  const first = tree.turns[0].index;
  for (const served of owner.turns) {
    const turn = served.index < tree.turn_count ? tree.turns.find(t => t.index === served.index) : null;
    let reason = '';
    if (served.index >= tree.turn_count) reason = 'the record\'s branch is shorter than the turns served';
    else if (!turn) continue; // older than the projection's window: nothing to compare
    else if (turn.human.uuid !== served.human) reason = 'another human message at a served turn';
    else if (served.assistant && (!turn.assistant || turn.assistant.uuid !== served.assistant)) reason = 'another reply at a served turn';
    else continue;
    return { from: served.index <= first ? -1 : served.index, reason };
  }
  return null;
}

function createBrowserClaudeChatTreeAdapter({ ring, store } = {}) {
  // taskId -> what one link served; the links whose restored rows (an archive restored after a restart) were already withdrawn.
  const owners = new Map(), withdrawn = new Map();
  function clear(taskId, owner) {
    ring.clearBrowserStreamContent?.(taskId, { binding: owner.binding, provider: 'claude', conversation_id: owner.cid, tab_id: owner.tab });
    withdrawn.delete(taskId); withdrawn.set(taskId, owner.binding);
    while (withdrawn.size > 200) withdrawn.delete(withdrawn.keys().next().value);
  }
  function drop(taskId, owner) { if (owner) clear(taskId, owner); owners.delete(taskId); }
  // Every row this adapter served on the task under any binding (restored after a restart, another tab, link epoch or conversation),
  // withdrawn once per current binding: the link it now has serves none of them.
  const prefixWithdrawn = new Map();
  function clearOwn(taskId, binding) {
    if (prefixWithdrawn.get(taskId) === binding) return;
    ring.clearBrowserStreamContent?.(taskId, { binding_prefix: OWN_BINDING, provider: 'claude' });
    prefixWithdrawn.delete(taskId); prefixWithdrawn.set(taskId, binding);
    while (prefixWithdrawn.size > 200) prefixWithdrawn.delete(prefixWithdrawn.keys().next().value);
  }
  // Withdraw the served turns the page's branch left (branchChange): their prompt, note and stop rows, by their own turn id.
  function withdrawTurns(taskId, owner, change, leaf) {
    const gone = owner.turns.filter(t => change.from < 0 || t.index >= change.from);
    if (!gone.length) return;
    ring.clearBrowserStreamContent?.(taskId, { binding: owner.binding, provider: 'claude', conversation_id: owner.cid, tab_id: owner.tab,
      browser_turn_ids: gone.map(t => 'claude-tree:' + t.human) });
    owner.turns = owner.turns.filter(t => !gone.includes(t));
    owner.branchChanges = { count: (owner.branchChanges?.count || 0) + 1, withdrawn_turns: (owner.branchChanges?.withdrawn_turns || 0) + gone.length,
      last: { reason: change.reason, from: change.from, leaf } };
  }
  const stampOf = (owner, source, turn) => ({ browser_stream_content: true, browser_stream_binding: owner.binding, browser_stream_provider: 'claude',
    browser_stream_conversation_id: owner.cid, browser_stream_tab_id: owner.tab, browser_stream_epoch: source.body_source_epoch,
    browser_turn_id: 'claude-tree:' + turn.human.uuid, claude_tree_human_uuid: turn.human.uuid,
    ...(turn.assistant ? { claude_tree_assistant_uuid: turn.assistant.uuid } : {}), claude_tree_read_id: source.read_id,
    claude_tree_source_epoch: source.source_epoch, history_only: true, lifecycle_available: false, clock_source: 'native-message-clock' });
  const seqOf = (taskId, kind, turnId) => [...ring.snapshot(taskId, null).events].reverse().find(e => e.kind === kind && !e.agent_id && e.browser_turn_id === turnId)?.seq ?? null;

  // The reply's own tool calls (header): a tool_start per call and its tool_end once the record states its result, each once.
  function toolRows(taskId, owner, source, served, turn, end) {
    let appended = 0;
    const stamp = stampOf(owner, source, turn);
    for (const tool of turn.assistant.tools || []) {
      const own = served.tools.get(tool.id) || { name: tool.name, started: false, ended: false };
      if (own.name !== tool.name) continue; // the same call named another tool in a later read: nothing more of it is served
      if (!own.started) {
        const at = ms(tool.start_at) ?? ms(tool.stop_at) ?? end;
        appended += ring.append(taskId, [{ kind: 'tool_start', name: tool.name, detail: tool.detail || '', ...(at != null ? { abs_ms: at } : {}),
          claude_tree_tool_id: tool.id, ...stamp }]);
        own.started = true;
      }
      if (tool.result && !own.ended) {
        const at = ms(tool.result.start_at) ?? ms(tool.result.stop_at) ?? end;
        appended += ring.append(taskId, [{ kind: 'tool_end', name: tool.name, detail: '',
          ...(typeof tool.result.is_error === 'boolean' ? { ok: !tool.result.is_error } : {}), ...(at != null ? { abs_ms: at } : {}),
          claude_tree_tool_id: tool.id, ...stamp }]);
        own.ended = true;
      }
      served.tools.set(tool.id, own);
    }
    return appended;
  }
  // The reply of the newest served turn: its tool calls, its note (in place while it grows) and, once finished, its stop. Only on its
  // own turn.
  function reply(taskId, owner, source, served, turn) {
    const entry = ring.ensure(taskId);
    if (!turn.assistant || entry.turn_prompt?.seq !== served.promptSeq) return 0;
    const text = replyText(turn.assistant), end = ms(turn.assistant.end_at), stamp = stampOf(owner, source, turn);
    const at = end != null ? { abs_ms: end } : {};
    let appended = 0;
    // The first read that states this reply settled (the page's own read clock): olderThanArm's order. The store keeps the first one it
    // accepted (settled_read_at); a poll sees only the newest read.
    if (turn.assistant.stop_reason !== null) {
      const first = [source.settled_read_at?.[turn.assistant.uuid], served.settledReadAt, source.read_at].filter(Number.isSafeInteger);
      if (first.length) served.settledReadAt = Math.min(...first);
    }
    if (!served.stopped) appended += toolRows(taskId, owner, source, served, turn, end);
    if (!served.assistant) {
      served.assistant = turn.assistant.uuid;
      const note = clampBlock(text, CAPS.noteText);
      if (note) { ring.append(taskId, [{ kind: 'note', text: note, ...at, ...stamp }]); served.noteSeq = seqOf(taskId, 'note', stamp.browser_turn_id); served.noteText = note; appended++; }
    } else if (!served.stopped) {
      const note = clampBlock(text, CAPS.noteText);
      if (note && note !== served.noteText) {
        if (served.noteSeq != null && ring.updateEvent?.(taskId, served.noteSeq, { text: note, claude_tree_read_id: source.read_id })) served.noteText = note;
        else if (served.noteSeq == null) { ring.append(taskId, [{ kind: 'note', text: note, ...at, ...stamp }]); served.noteSeq = seqOf(taskId, 'note', stamp.browser_turn_id); served.noteText = note; appended++; }
      }
    }
    if (!served.stopped && FINISHED.has(turn.assistant.stop_reason)) {
      ring.append(taskId, [{ kind: 'stop', text: clampBlock(text, CAPS.stopText), ...at, ...stamp }]);
      served.stopped = true; appended++;
    }
    return appended;
  }
  function open(taskId, owner, source, turn) {
    const full = turn.human.text.trim(), stamp = stampOf(owner, source, { human: turn.human, assistant: null }), at = ms(turn.human.created_at);
    // A human message with no text (an attachment alone) opens its turn with the body adapter's placeholder.
    ring.append(taskId, [{ kind: 'prompt', ...(at != null ? { abs_ms: at } : {}), text: full ? clamp(full, CAPS.promptText) : 'Browser chat',
      full_prompt: full ? full.slice(0, 4000) : null, prompt_origin: full ? 'human' : 'adapter_placeholder',
      prompt_time_basis: 'native-message-created-at', ...stamp }]);
    const served = { index: turn.index, human: turn.human.uuid, assistant: null, promptSeq: seqOf(taskId, 'prompt', stamp.browser_turn_id), noteSeq: null, noteText: '',
      stopped: false, tools: new Map(), settledReadAt: null };
    owner.turns.push(served);
    while (owner.turns.length > 64) owner.turns.shift();
    return 1 + reply(taskId, owner, source, served, turn);
  }

  function pump(taskId, wt, _nowMs, task) {
    try {
      if (!ring || !store || !taskId) return 0;
      const binding = bindingOf(wt), old = owners.get(taskId), ok = eligible(wt);
      if (old && (!ok || old.binding !== binding || old.entry !== ring.ensure(taskId))) drop(taskId, old);
      // A browser chat link this adapter cannot serve (another provider, no stream opt-in): nothing it served stays on the lane.
      if (!ok) { if (wt?.kind === 'browser_chat') clearOwn(taskId, binding); return 0; }
      const source = store.claudeChatTree?.(wt.conversation_id, wt.tab_id, wt);
      let owner = owners.get(taskId);
      // No current tree, or the /completion stream bodies of this conversation (another producer) are back: nothing of ours is served
      // (rows this link served, also ones restored from the archive with no current consent, are withdrawn once).
      if (!source?.tree || (store.streamBodyTurns?.('claude', wt.conversation_id) || []).length) {
        if (owner) drop(taskId, owner);
        else if (withdrawn.get(taskId) !== binding) clear(taskId, { binding, cid: wt.conversation_id, tab: wt.tab_id });
        clearOwn(taskId, binding);
        return 0;
      }
      const document = JSON.stringify([source.source_epoch, source.body_source_epoch]);
      if (owner && owner.document !== document) { drop(taskId, owner); owner = null; }
      if (!owner) {
        // Rows this adapter served before, under this binding or an earlier one (an archive restored after a restart, another tab,
        // link epoch or conversation), carry no consent of the current document: all withdrawn, then served again from the current
        // tree. Another producer's live rows own the lane: never interleave two sources.
        clear(taskId, { binding, cid: wt.conversation_id, tab: wt.tab_id });
        prefixWithdrawn.delete(taskId); clearOwn(taskId, binding);
        if (ring.threadSnapshot(taskId).events.some(foreignLive)) return 0;
        owner = { binding, cid: wt.conversation_id, tab: wt.tab_id, entry: ring.ensure(taskId), document, turns: [], branchChanges: null };
        owners.set(taskId, owner);
        while (owners.size > 100) { const first = owners.keys().next().value; drop(first, owners.get(first)); }
      }
      // The page's branch is what the board shows: the turns it left are withdrawn, its own are served from there (header).
      const change = branchChange(owner, source.tree);
      if (change) withdrawTurns(taskId, owner, change, source.tree.leaf);
      let appended = 0;
      const last = owner.turns.at(-1), newest = last ? last.index : -1;
      if (last) { const turn = source.tree.turns.find(t => t.index === last.index); if (turn) appended += reply(taskId, owner, source, last, turn); }
      for (const turn of source.tree.turns) if (turn.index > newest) appended += open(taskId, owner, source, turn);
      appended += settleArm(taskId, owner, source, wt, task);
      openArm(taskId, owner, source, wt, task);
      return appended;
    } catch (_) { return 0; }
  }
  // The current arm's own ring turn (header): once per arm, while the ring's current turn is still the newest served turn's and that
  // turn is older than the arm. It opens at the arm's own instant (its t0) with no row, as the arm's turn has none in the record yet;
  // the record's own turn of the arm then opens its own ring turn (its prompt row), as every turn does. An arm whose own turn already
  // ended and was read after (readAfter) with no newer turn opens none: it had no turn of its own.
  function openArm(taskId, owner, source, wt, task) {
    const last = owner.turns.at(-1);
    if (!last || owner.arm?.at === wt.linked_at || ring.ensure(taskId).turn_prompt?.seq !== last.promptSeq) return;
    if (!olderThanArm(wt, last, source.tree.turns.find(t => t.index === last.index))) return;
    const opened = !readAfter(source, armEnd(wt, task));
    owner.arm = { at: wt.linked_at, turn: last, opened, outcome: opened ? 'pending' : 'no_turn' };
    if (opened) ring.beginTurn?.(taskId, ms(wt.linked_at));
  }
  // The provisional arm's turn (header), each pump while it is pending: a newer turn or a branch change at the newest served turn
  // means the arm had a turn of its own (opened as every turn is); a read made after the arm's own turn ended that states neither
  // means it had none, and the newest served turn is served again as the current turn.
  function settleArm(taskId, owner, source, wt, task) {
    const arm = owner.arm;
    if (arm?.outcome !== 'pending') return 0;
    if (owner.turns.at(-1) !== arm.turn) { arm.outcome = 'turn'; return 0; }
    const turn = source.tree.turns.find(t => t.index === arm.turn.index);
    if (!turn || !readAfter(source, armEnd(wt, task))) return 0;
    arm.outcome = 'no_turn';
    ring.clearBrowserStreamContent?.(taskId, { binding: owner.binding, provider: 'claude', conversation_id: owner.cid, tab_id: owner.tab,
      browser_turn_ids: ['claude-tree:' + arm.turn.human] });
    owner.turns = owner.turns.filter(t => t !== arm.turn);
    owner.servedAgain = (owner.servedAgain || 0) + 1;
    return open(taskId, owner, source, turn);
  }
  // Maintainers' and tests' view of what one link served (identities only, never text).
  function inspect(taskId) {
    const owner = owners.get(taskId);
    return owner ? { binding: owner.binding, branch_changes: owner.branchChanges, arm_turn: owner.arm?.opened ? owner.arm.at : null,
      arm: owner.arm ? { at: owner.arm.at, opened: owner.arm.opened, outcome: owner.arm.outcome } : null, served_again: owner.servedAgain || 0,
      turns: owner.turns.map(t => ({ index: t.index, human: t.human, assistant: t.assistant, stopped: t.stopped, tools: t.tools.size })) } : null;
  }
  return { pump, inspect };
}

module.exports = { createBrowserClaudeChatTreeAdapter, branchChange, olderThanArm, FINISHED };
