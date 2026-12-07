'use strict';

// ChatGPT server conversations (desktop Chat and Work in the cloud) live feed: the bound conversation's
// turn-end values, read from the app's HTTP cache once the turn ended (lib/chatgpt_server_conversation_cache.js
// through lib/chatgpt_server_conversation_tracker.js turnEnd). Delivery is TURN-END ONLY: nothing is served
// while the turn runs, and no mid-turn value is claimed; a turn waiting on a card (Needs input) serves its values up to
// the card at the card. For the binding's current turn this adapter appends, at the messages' own server times:
//   meta       the model slug and thinking effort the turn's own message metadata states (model_slug, e.g.
//              'gpt-6-thinking', not the app's UI label; thinking_effort as written, e.g. 'extended',
//              'standard'), model_source MODEL_SOURCE
//   note       each reasoning summary (thoughts summary/content), reasoning title, preamble narration and
//              reasoning recap of the turn
//   tool_start / tool_end  each tool call of the turn (its recipient as the name, a container command as
//              the detail; tool_end once its reply states a result), so the served tool count is these rows
//   stop       the turn's final assistant text, only for a Done turn, at the binding's native completion
//              time (so the served turn clock does not move when the text arrives)
// The prompt is not a row (a prompt row would open another ring turn mid-native-turn): it rides the binding as
// last_user_preview (lib/chatgpt_server_conversation_watch.js).
//
// Model catalog (lib/chatgpt_server_conversation_models.js, joined only for the turn's own slug and token): the meta row
// then serves the catalog title as the model (model_source MODEL_TITLE_SOURCE) with the slug as model_slug (and a Chat
// category as model_category), the effort token as stated with the composer pill's wording as effort_label when exactly
// one catalog preset names that (model, effort) pair, and the catalog's max_tokens for the slug as the task's
// context_window_tokens (lib/live_feed_stats.js recordTaskStats, source CONTEXT_SOURCE, stated at the catalog's own
// Date). Without catalog facts the meta row is exactly the turn's slug and token, as before.
// THE CONTEXT WINDOW IS ITS TURN'S. The task stats are kept per task and conversation, not per turn, so the figure is cleared
// here when the binding moves to another turn (clearTaskContextUsage: this adapter's own figure only; account limits are read
// as the row is built and the title rides the binding, so neither is touched), and it comes back only from that turn's own
// turn-end values. A Chat follow-up's values are missing when it ends (the app does not reload the conversation; with the
// Settings tab's ChatGPT box ticked the tracker reads them from chatgpt.com then, lib/chatgpt_server_conversation_tracker.js
// LIVE FOLLOW-UP READ, so they are missing only with the box off or when that read fails), so until
// 2026-11-29 its row went on showing the earlier turn's window, wrong whenever the follow-up used another model. Cleared rather
// than stored with its turn: this adapter is the figure's only writer and already knows the turn, while a turn key would have
// to be added to the stats store and checked on the serving path every platform shares.
//
// Questions, answers and children (lib/chatgpt_server_conversation_cache.js; never a guess):
//   gate_open      a Work-cloud request_user_input card of a Needs input turn (its questions and options as the card
//                  widget states them, question_status / question_blocking / question_expires_at as its metadata states
//                  them at the read), once, at the card's own time; a Chat question widget of a Done turn (non-blocking:
//                  async_question, open until the next user turn starts a new turn), at the final reply's time
//   gate_answered  the card's answer opening its continuation turn (the answers by question id), at the answer's time
//   child lanes    each Work-cloud sub-agent the turn's activity records name: identity = its agentThreadId (lane id)
//                  and agentPath (lane name), a lane marker at its started time and a stop at its completed time
//                  (state Done); a child with no completed record is served Unknown, never Done because time passed,
//                  except while the sub-agent status fetch holds the row for it (lib/chatgpt_server_conversation_tracker.js,
//                  THE HOLD WHILE THE STATUS FETCH ANSWERS): then its lane reads Working, and the parent turn's values are
//                  served while the row waits (servedState). With the fetch off such a child does not keep the row Working.
//                  Its prompt, model, effort and tools are not in the parent entry (and 26.1016.62342
//                  shows none of them for a Work-cloud child: its detail is Status and Final response only).
//   late child end a completed record read only after the turn's rows were appended (a later copy of the parent entry; the
//                  tracker keeps looking at the entry while a child of the served turn has none): that child's stop row is
//                  appended to the lane the turn's rows opened, at the record's own time, once, and the lane reads Done.
//                  Only that child-lane row is added: no parent row, so no new ring turn and nothing about the row's state.
//                  The copy must still be admitted for the turn (lib/chatgpt_server_conversation_cache.js selectTurnEnd): a
//                  record stamped more than END_SKEW_MS after the parent's completion puts the turn outside that selection,
//                  and then nothing is added and nothing served changes. Not seen natively for a child that outlived its
//                  parent's turn (the tracker's note), so that bound was left as it is.
//   live child end a child that outlived its parent's turn (a started record, never a completed one) whose own turn the
//                  tracker read from the server after the parent's turn ended (lib/chatgpt_subagent_turns_live.js;
//                  lib/chatgpt_server_conversation_cache.js selectChildFinal, live child end): the served value then carries
//                  that turn's completion time and `end_source`, so the child's stop row is appended by the late child end
//                  path above, at the turn's own completion time, with child_end_source CHILD_END_LIVE_SOURCE and the
//                  child final fields below when the turn states a final response; the lane reads Done and its elapsed is
//                  the interval from its started record to that completion. With the fetch off the row's own state and
//                  rows do not change; with it on, that end is what releases the held row (tracker, THE HOLD).
//                  After a restart that read is gone until the server is asked again, while the restored ring still holds
//                  the stop row: the first serve keeps the lane Done from that row (apply), and the re-read adds nothing.
//   child final    a completed child's final response, from its own cached turns entry once the owner opened the child in
//                  the app's Subagents panel (lib/chatgpt_server_conversation_cache.js selectChildFinal): the text of that
//                  child's completed stop row (so the lane's stop_text) with child_final_source CHILD_FINAL_SOURCE,
//                  child_final_observed_at (the entry's Date), child_final_turn_id (the child turn's own id) and
//                  child_final_duration_ms (the record's durationMs, only when it agrees with its own start and completion).
//                  The row keeps the completed record's time. A final read after the turn's rows were appended (the usual
//                  case: the panel is opened after the turn) is patched onto that same row (ring.updateEvent), once:
//                  never a second stop, never a moved lane clock. lib/live_feed_service.js serves child_final_duration_ms
//                  as the lane's reported_turn_duration_ms beside its elapsed. Precedence: the lane's elapsed stays the
//                  parent spawn-record interval (native-parent-spawn-record); the child's own durationMs is the separate
//                  reported duration; neither replaces the other. No entry (the child never opened) adds nothing.
//
// Only an exact ChatGPT server binding is read (isChatGptServerTracking), and only the turn the binding itself
// serves: a reading for another conversation or for a newer turn the watch poller has not adopted yet appends
// nothing, and the values are appended only after the binding itself holds that turn as Done, Cancelled or Needs input.
// As the Codex Cloud notes feed (lib/codex_desktop_cloud_feed.js), the adapter opens each turn itself at the
// native turn start (ring.beginTurn) on the first reading that names it, so the served turn id is stable from
// Working through the turn-end rows and a previous turn's rows are never served for the next one. A turn's
// values are appended once; a later re-read of the same turn adds nothing (a row after the stop would open
// another ring turn), except a child final response patched onto its child's existing stop row and a late child end
// (above), which is a child-lane row. A ring restored from its
// archive (a restart) keeps that turn's child stop rows: a recomputed stop of the same child and time is not appended
// again. pump() is synchronous and never throws.

const crypto = require('node:crypto');
const { CAPS, clamp, clampBlock } = require('./live_turn_normalizer');
const { isChatGptServerTracking } = require('./chatgpt_server_conversation_watch');
const { MODEL_SOURCE: MODEL_TITLE_SOURCE, EFFORT_LABEL_SOURCE, CONTEXT_SOURCE } = require('./chatgpt_server_conversation_models');

const MAX_TASKS = 500;
const MODEL_SOURCE = 'chatgpt-conversation-message-metadata';
// A Needs input turn's rows (its content up to the card, and the card) are appended at the card.
const SERVED_STATES = new Set(['done', 'cancelled', 'needs_input']);
const CARD_SOURCE = 'chatgpt-work-cloud-request-user-input';
const WIDGET_SOURCE = 'chatgpt-chat-dil-widget';
const CHILD_SOURCE = 'chatgpt-work-cloud-sub-agent-activity';
const CHILD_FINAL_SOURCE = 'chatgpt-work-cloud-subagent-turns';
// The stamp of a stop row whose time is the child's own turn's completion, read live (header, live child end).
const { CHILD_END_LIVE_SOURCE } = require('./chatgpt_server_conversation_cache');
const iso = ms => (Number.isSafeInteger(ms) && ms > 0 ? new Date(ms).toISOString() : null);
// The fields a child's admitted final response puts on its completed stop row (header), or null when there is none.
function childFinalFields(final) {
  const text = final && typeof final.text === 'string' ? clampBlock(final.text, CAPS.stopText) : '';
  const observed = iso(final?.observed_ms);
  if (!text || !observed) return null;
  return { text, child_final_source: CHILD_FINAL_SOURCE, child_final_observed_at: observed,
    ...(typeof final.turn_id === 'string' && final.turn_id ? { child_final_turn_id: clamp(final.turn_id, CAPS.detail) } : {}),
    ...(Number.isSafeInteger(final.duration_ms) && final.duration_ms >= 0 ? { child_final_duration_ms: final.duration_ms } : {}) };
}
// A stable gate identity for one card or widget of one conversation (no raw request id on the wire).
const gateId = (sessionId, kind, key) => `${kind}:${crypto.createHash('sha256').update(`${sessionId}\n${kind}\n${key}`).digest('hex').slice(0, 24)}`;
const questionRows = questions => (Array.isArray(questions) ? questions : []).map(question => {
  const row = { question: clamp(question.question, CAPS.questionText) };
  if (question.id) row.id = question.id;
  if (typeof question.multi === 'boolean') row.multi = question.multi;
  const options = (question.options || []).map(option => clamp(option, CAPS.optionLabel)).filter(Boolean).map(label => ({ label }));
  if (options.length) row.options = options;
  return row;
}).filter(row => row.question);

// The state the turn's values are served for (pure): the binding's own state, or, while a Work-cloud row is held at Working
// after its parent's turn ended (lib/chatgpt_server_conversation_tracker.js, THE HOLD WHILE THE STATUS FETCH ANSWERS), the
// parent turn's own end state, so the parent's prompt, notes, tools, reply and sub-agent lanes are served while the row waits.
const HELD_PARENT_STATES = new Set(['done', 'cancelled']);
function servedState(wt) {
  return wt?.native_state === 'working' && HELD_PARENT_STATES.has(wt.chatgpt_held_parent_state) ? wt.chatgpt_held_parent_state : wt?.native_state;
}
// A sub-agent lane's state from its child value (pure): Done at a completed record or a live end, Cancelled at a live
// interrupted end, Working while the status fetch holds the row for it ('pending' or 'running') and the row itself is held
// (`rowHeld`), else Unknown (a lane never reads Working under a finished row).
function childLaneState(child, rowHeld = true) {
  if (child.completed_ms > 0) return child.interrupted === true ? 'cancelled' : 'done';
  return rowHeld && (child.live === 'running' || child.live === 'pending') ? 'working' : 'unknown';
}
// Whether the binding's row is held at Working for its ended parent turn (servedState).
const rowHeldOf = wt => wt?.native_state === 'working' && HELD_PARENT_STATES.has(wt.chatgpt_held_parent_state);

/** Whether a reading names the binding's own current turn (pure). */
function readingOwnsTurn(reading, wt) {
  const started = Number(wt?.native_turn_started_ms) || 0;
  return isChatGptServerTracking(wt) && !!reading && typeof reading === 'object' && reading.session_id === wt.session_id
    && !!started && !!wt.native_turn_id && reading.native_turn_id === wt.native_turn_id && reading.native_turn_started_ms === started;
}

/**
 * The turn-end rows for the binding's current turn (pure): null when the reading is not that turn's, [] while
 * the binding's turn is not terminal or no values were admitted for it.
 */
function chatGptServerTurnEndEvents(reading, wt) {
  if (!readingOwnsTurn(reading, wt)) return null;
  const end = reading.turn_end;
  const state = servedState(wt);
  if (!end || end.thread_id !== wt.session_id || end.turn_id !== wt.native_turn_id || !SERVED_STATES.has(state)
    || end.state !== state) return [];
  const events = [];
  const at = value => (Number.isSafeInteger(value) && value > 0 ? value : 0);
  const first = at(end.user_ms) || Number(wt.native_turn_started_ms);
  if (end.model || end.effort) {
    // The catalog title for the turn's own slug, the slug kept as detail; else the slug as stated (header).
    const title = end.model && typeof end.model_title === 'string' && end.model_title.trim() ? end.model_title : '';
    const model = !end.model ? {} : title
      ? { model: clamp(title, CAPS.detail), model_source: MODEL_TITLE_SOURCE, model_slug: clamp(end.model, CAPS.detail),
        ...(end.model_category ? { model_category: clamp(end.model_category, CAPS.detail) } : {}),
        ...(iso(end.models_observed_ms) ? { model_catalog_observed_at: iso(end.models_observed_ms) } : {}) }
      : { model: clamp(end.model, CAPS.detail), model_source: MODEL_SOURCE };
    const effort = !end.effort ? {} : { effort: clamp(end.effort, CAPS.detail),
      ...(title && typeof end.effort_label === 'string' && end.effort_label.trim()
        ? { effort_label: clamp(end.effort_label, CAPS.detail), effort_label_source: EFFORT_LABEL_SOURCE } : {}) };
    events.push({ kind: 'meta', ...model, ...effort, abs_ms: first });
  }
  for (const note of Array.isArray(end.notes) ? end.notes : []) {
    if (note && typeof note.text === 'string' && note.text.trim()) events.push({ kind: 'note', text: clampBlock(note.text, CAPS.noteText), abs_ms: at(note.at) || first });
  }
  for (const tool of Array.isArray(end.tools) ? end.tools : []) {
    if (!tool || typeof tool.name !== 'string' || !tool.name.trim()) continue;
    const detail = clamp(tool.detail || '', CAPS.detail);
    const row = { name: clamp(tool.name, CAPS.detail), ...(detail ? { detail } : {}), abs_ms: at(tool.at) || first };
    events.push({ kind: 'tool_start', ...row });
    if (tool.status && tool.status !== 'pending') events.push({ kind: 'tool_end', ...row, ok: tool.status !== 'failed' });
  }
  // The card a Needs input turn waits on (the decision named it), with its state as the read states it.
  const card = state === 'needs_input' && end.card && typeof end.card.request_id === 'string' ? end.card : null;
  const cardQuestions = card ? questionRows(card.questions) : [];
  if (card && cardQuestions.length) {
    events.push({ kind: 'gate_open', gate_kind: 'question', questions: cardQuestions, gate_id: gateId(wt.session_id, 'card', card.request_id),
      question_source: CARD_SOURCE, ...(card.status ? { question_status: card.status } : {}),
      ...(typeof card.is_blocking === 'boolean' ? { question_blocking: card.is_blocking } : {}),
      ...(iso(card.expires_ms) ? { question_expires_at: iso(card.expires_ms) } : {}), abs_ms: at(card.at) || first });
  }
  // The answer that opened this continuation turn.
  const answer = end.answer && typeof end.answer.request_id === 'string' ? end.answer : null;
  if (answer) {
    const answers = Object.fromEntries(Object.entries(answer.answers || {}).map(([id, list]) => [id,
      (Array.isArray(list) ? list : []).map(value => clamp(value, CAPS.answerValue)).filter(Boolean)]).filter(([, list]) => list.length));
    events.push({ kind: 'gate_answered', gate_id: gateId(wt.session_id, 'card', answer.request_id), question_source: CARD_SOURCE,
      ...(Object.keys(answers).length ? { answers } : {}), abs_ms: at(answer.at) || first });
  }
  // A Chat question widget in a Done turn's final reply (non-blocking; open until the next user turn).
  const widget = state === 'done' && end.widget ? questionRows(end.widget.questions) : [];
  if (widget.length) {
    events.push({ kind: 'gate_open', gate_kind: 'question', questions: widget, async_question: true,
      gate_id: gateId(wt.session_id, 'widget', `${end.turn_id}\n${end.widget.at || 0}`), question_source: WIDGET_SOURCE,
      question_blocking: false, abs_ms: at(end.widget.at) || at(end.final_ms) || first });
  }
  // Work-cloud sub-agents: a lane marker at the child's start, a stop at its completion carrying the child's final response
  // when its own turns entry admitted one (header).
  for (const child of Array.isArray(end.children) ? end.children : []) {
    if (!child || typeof child.thread_id !== 'string' || !child.thread_id) continue;
    const name = clamp(child.path || '', CAPS.detail);
    const started = at(child.started_ms);
    const completed = at(child.completed_ms);
    if (!started && !completed) continue;
    events.push({ kind: 'meta', agent_id: child.thread_id, ...(name ? { agent_name: name } : {}), child_source: CHILD_SOURCE,
      child_activity: 'started', abs_ms: started || completed });
    if (completed) events.push({ kind: 'stop', agent_id: child.thread_id, child_source: CHILD_SOURCE,
      child_activity: child.interrupted === true ? 'interrupted' : 'completed',
      ...(child.end_source === CHILD_END_LIVE_SOURCE ? { child_end_source: CHILD_END_LIVE_SOURCE } : {}),
      ...(childFinalFields(child.final) || {}), abs_ms: completed });
  }
  events.sort((a, b) => a.abs_ms - b.abs_ms);
  // A held row's parent turn keeps its own completion time (the snapshot's native_held_parent_completed_ms), the same time
  // its stop row has once released, so a restored ring never takes the recomputed stop as a second one.
  const completed = Number(wt.native_completed_ms) || (rowHeldOf(wt) ? Number(wt.chatgpt_held_parent_completed_ms) || 0 : 0);
  if (state === 'done' && typeof end.final_text === 'string' && end.final_text.trim()) {
    // The stop never precedes one of the parent's own rows. A child-lane row does not move it: a child's completed record
    // can be read later, and stamped later, than the parent's completion (header, late child end), and the recomputed stop
    // must stay the row already served (a ring restored after a restart would otherwise take it as a second stop).
    const last = events.reduce((max, event) => (event.agent_id ? max : Math.max(max, event.abs_ms)), 0);
    events.push({ kind: 'stop', text: clampBlock(end.final_text, CAPS.stopText),
      abs_ms: Math.max(completed >= Number(wt.native_turn_started_ms) ? completed : at(end.final_ms) || first, last) });
  }
  return events;
}

/** The children a reading's turn states, as ring subagent observations (identity and state only; header). */
function chatGptServerChildObservations(reading, wt) {
  const state = servedState(wt);
  if (!readingOwnsTurn(reading, wt) || !SERVED_STATES.has(state)) return [];
  const end = reading.turn_end;
  if (!end || end.thread_id !== wt.session_id || end.turn_id !== wt.native_turn_id || end.state !== state) return [];
  return (Array.isArray(end.children) ? end.children : []).filter(child => child && typeof child.thread_id === 'string' && child.thread_id
    && (child.started_ms > 0 || child.completed_ms > 0)).map(child => ({ id: child.thread_id, name: clamp(child.path || '', CAPS.detail),
    state: childLaneState(child, rowHeldOf(wt)), abs_ms: child.completed_ms > 0 ? child.completed_ms : child.started_ms,
    ...(child.started_ms > 0 ? { native_spawn_ms: child.started_ms } : {}) }));
}

/** The context window the reading's catalog join states for the turn's model, as task stats, or null (header). */
function chatGptServerContextStats(reading, wt) {
  const state = servedState(wt);
  if (!readingOwnsTurn(reading, wt) || !SERVED_STATES.has(state)) return null;
  const end = reading.turn_end;
  if (!end || end.thread_id !== wt.session_id || end.turn_id !== wt.native_turn_id || end.state !== state) return null;
  const tokens = Number(end.context_window_tokens);
  if (!Number.isSafeInteger(tokens) || tokens <= 0 || !end.model_title) return null;
  return { usage: { context_window_tokens: tokens, source: CONTEXT_SOURCE, ...(iso(end.models_observed_ms) ? { stated_at: iso(end.models_observed_ms) } : {}) } };
}

function createChatGptServerFeedAdapter({ ring, readTurnEnd = null, maxTasks = MAX_TASKS } = {}) {
  if (!ring || typeof ring.append !== 'function') throw new Error('createChatGptServerFeedAdapter requires a ring with append()');
  let reader = typeof readTurnEnd === 'function' ? { read: readTurnEnd } : null;
  // taskId → { binding, served }: which binding turn was opened and whether its values were appended.
  const appended = new Map();

  /** One app owns the reader; a replacement or close detaches the previous owner. */
  function configure(read) {
    const configured = typeof read === 'function' ? { read } : null;
    reader = configured;
    return Object.freeze({ close() { if (reader === configured) reader = null; } });
  }

  // This turn's child stop rows already in the ring's current window, by child and time (header).
  function heldChildStops(id) {
    const entry = typeof ring.ensure === 'function' ? ring.ensure(id) : null;
    const held = new Map();
    for (const event of Array.isArray(entry?.events) ? entry.events : []) {
      if (event?.kind !== 'stop' || !event.agent_id || event.child_source !== CHILD_SOURCE
        || (event.child_activity !== 'completed' && event.child_activity !== 'interrupted')) continue;
      held.set(`${event.agent_id}\n${entry.event_abs_ms?.get?.(event.seq)}`, event);
    }
    return held;
  }

  // A child final response admitted after the turn's rows were appended: patched onto that child's own completed stop row,
  // once (a row that already carries a final, or any text, is left as it is). Returns the rows patched.
  function patchChildFinals(id, events) {
    if (typeof ring.updateEvent !== 'function') return 0;
    const finals = events.filter(event => event.kind === 'stop' && event.agent_id && event.child_final_source === CHILD_FINAL_SOURCE);
    if (!finals.length) return 0;
    const held = heldChildStops(id);
    let patched = 0;
    for (const final of finals) {
      const row = held.get(`${final.agent_id}\n${final.abs_ms}`);
      if (!row || row.child_final_source || row.text) continue;
      const fields = Object.fromEntries(Object.entries(final).filter(([key]) => key === 'text' || key.startsWith('child_final_')));
      if (ring.updateEvent(id, row.seq, fields)) patched += 1;
    }
    return patched;
  }

  // A child's completed record read only after the turn's rows were appended (header, late child end): its stop row joins
  // the lane this turn's rows opened, once (a lane that already holds a stop gets no second one), and the lane's state
  // follows the record. Returns the rows appended.
  function appendLateChildEnds(id, wt, reading, events) {
    const rows = typeof ring.ensure === 'function' ? ring.ensure(id)?.events : null;
    if (!Array.isArray(rows)) return 0;
    const own = event => !!event?.agent_id && event.child_source === CHILD_SOURCE;
    const opened = new Set(rows.filter(event => own(event) && event.kind === 'meta').map(event => event.agent_id));
    const ended = new Set(rows.filter(event => own(event) && event.kind === 'stop').map(event => event.agent_id));
    const late = events.filter(event => own(event) && event.kind === 'stop' && opened.has(event.agent_id) && !ended.has(event.agent_id));
    if (!late.length) return 0;
    const count = ring.append(id, late) || 0;
    if (count && typeof ring.observeSubagent === 'function') {
      const lanes = new Set(late.map(event => event.agent_id));
      for (const child of chatGptServerChildObservations(reading, wt)) if (lanes.has(child.id)) ring.observeSubagent(id, child);
    }
    return count;
  }

  function apply(taskId, wt, reading) {
    const events = chatGptServerTurnEndEvents(reading, wt);
    if (!events) return 0;
    const id = String(taskId);
    const started = Number(wt.native_turn_started_ms);
    const binding = `${wt.session_id}:${wt.linked_at || ''}:${wt.native_turn_id}`;
    let state = appended.get(id);
    if (!state || state.binding !== binding) {
      state = { binding, served: false, lanes: new Map() };
      // Another turn of this task than the one a kept context window was read for (header, THE CONTEXT WINDOW IS ITS TURN'S).
      try { require('./live_feed_stats').clearTaskContextUsage(ring, id, wt, CONTEXT_SOURCE); } catch { /* additive */ }
    }
    appended.delete(id);
    appended.set(id, state);
    while (appended.size > maxTasks) appended.delete(appended.keys().next().value);
    let count = 0;
    try {
      const t0 = Number(ring.ensure?.(id)?.t0_abs_ms) || 0;
      // A ring opened after this turn (a restored later one) is left alone.
      if (t0 > started) return 0;
      // Open this turn at its native start on the first reading that names it (Working included), so the
      // served turn id does not change when the turn-end rows arrive (GF-R2, lib/codex_desktop_cloud_feed.js).
      if (t0 < started && typeof ring.beginTurn === 'function') {
        // beginTurn also consumes a promptless boundary armed by the previous turn's stop (lib/live_turn_ring.js).
        ring.beginTurn(id, started);
        state.served = false;
      }
      if (!events.length) return 0;
      if (!state.served) {
        state.served = true;
        // A restored archive's child stop rows stand (header): their finals, if any, are patched below instead.
        const held = heldChildStops(id);
        count = ring.append(id, held.size ? events.filter(event => !(event.kind === 'stop' && event.agent_id
          && event.child_source === CHILD_SOURCE && held.has(`${event.agent_id}\n${event.abs_ms}`))) : events) || 0;
        // The turn's children (identity, state, start) and the catalog's window for its model, with the rows.
        if (typeof ring.observeSubagent === 'function') {
          // A lane whose completed stop row the ring already holds has ended (header, live child end): the read that
          // stated a live child end lives in memory only, so the first reading after a restart names that child without
          // its completion. The lane keeps the end its own row states, at that row's time, and is not Unknown again.
          const endedAt = new Map([...held].map(([key, row]) => [key.split('\n')[0], { at: Number(key.split('\n')[1]),
            state: row.child_activity === 'interrupted' ? 'cancelled' : 'done' }]));
          for (const child of chatGptServerChildObservations(reading, wt)) {
            const ended = child.state === 'unknown' || child.state === 'working' ? endedAt.get(child.id) : null;
            const observed = ended && ended.at > 0 ? { ...child, state: ended.state, abs_ms: ended.at } : child;
            ring.observeSubagent(id, observed);
            state.lanes.set(child.id, observed.state);
          }
        }
        const stats = chatGptServerContextStats(reading, wt);
        if (stats) require('./live_feed_stats').recordTaskStats(ring, id, wt, stats);
      } else {
        count += appendLateChildEnds(id, wt, reading, events);
        // A lane whose live verdict changed after the turn's rows were served (Working while the status fetch held the row,
        // Unknown once it stopped answering): its state follows, once per change. A lane the ring already holds as ended
        // stays ended.
        if (typeof ring.observeSubagent === 'function') {
          const ended = new Set([...heldChildStops(id).keys()].map(key => key.split('\n')[0]));
          for (const child of chatGptServerChildObservations(reading, wt)) {
            if (state.lanes.get(child.id) === child.state || (ended.has(child.id) && (child.state === 'unknown' || child.state === 'working'))) continue;
            if (child.state === 'done' || child.state === 'cancelled') { state.lanes.set(child.id, child.state); continue; }
            ring.observeSubagent(id, child);
            state.lanes.set(child.id, child.state);
          }
        }
      }
      count += patchChildFinals(id, events);
    } catch { /* additive */ }
    return count;
  }

  function pump(taskId, wt) {
    try {
      if (!isChatGptServerTracking(wt) || !reader) return;
      const value = reader.read(wt.session_id);
      if (value && typeof value.then === 'function') value.then(reading => apply(taskId, wt, reading)).catch(() => {});
      else apply(taskId, wt, value);
    } catch {
      /* an adapter never breaks a task's feed */
    }
  }

  function drop(taskId) { appended.delete(String(taskId || '')); }

  return { pump, drop, configure, apply, size: () => appended.size };
}

module.exports = { createChatGptServerFeedAdapter, chatGptServerTurnEndEvents, chatGptServerChildObservations, chatGptServerContextStats,
  servedState, childLaneState,
  MODEL_SOURCE, MODEL_TITLE_SOURCE, CARD_SOURCE, WIDGET_SOURCE, CHILD_SOURCE, CHILD_FINAL_SOURCE };
