'use strict';

/*
 * grok_unified_live_adapter.js — the Monitor live feed of a Grok CLI 2.0.9 ("unified" channel) session.
 *
 * Grok 2.0.9 runs Cursor's agent host and keeps a session in <grok home>/agent-host/sessions/<uuid>/ (meta.json and
 * session.sqlite, read and decoded by lib/grok_unified_store.js) instead of the 1.x events.jsonl/updates.jsonl pair. The
 * 1.x tail adapter (lib/grok_live_adapter.js) and child tail (lib/live_feed_grok_child.js) refuse such a folder by their
 * path guard, so this sibling serves the same card from the unified store, in the same row vocabulary, through the same
 * seam: { prime, pump, drop, size } appending LiveTurnEvents to the shared live_turn_ring.
 *
 *   card field           row served (legacy shape)                    unified source (decoded store unless noted)
 *   prompt               prompt {text, full_prompt, prompt_origin}    turn user node: the user's own text (a JSON user
 *                                                                     message is unwrapped of <user_query>; a reminder-only
 *                                                                     wake prompt naming this session's own finished
 *                                                                     background shell is native_system, as on 1.x, and
 *                                                                     so is a wake turn's whole <system_notification>
 *                                                                     the store vouches for: grok_unified_records.js
 *                                                                     unifiedWakePrompt). A sub-agent's prompts are its
 *                                                                     parent's ('child', native_child_query), except the
 *                                                                     same two wake forms vouched by that sub-agent's own
 *                                                                     store: native_system, still a new query of its lane
 *   model / effort / cwd meta {model, effort, cwd} after each prompt  turn 1000.2 / 1000.6 effort, else the level the
 *                                                                     previous turn stated, else ItemTable turnModel;
 *                                                                     meta.json workspacePaths[0]
 *   notes                note {text}                                  finished thinking and text steps (turn field 2), at
 *                                                                     each step's own end clock
 *   tools, tool count    tool_start / tool_end {name, detail, ok}     tool steps (57 id, 59 start, 60 end) joined to the
 *                                                                     message tool call (name, args) and result; a call
 *                                                                     still running is only in root 4: its start is root
 *                                                                     4's stated pendingToolCallStartedAtMs, else the
 *                                                                     observed time (grok_clock_source 'observed'); a
 *                                                                     root-4 call left over from an earlier turn joins none.
 *                                                                     Calls one message started together serve their
 *                                                                     tool_starts in the message's own order, their
 *                                                                     tool_ends as they ended (steps are written at the end)
 *   question + answer    gate_open {gate_kind question, questions},   AskQuestion args; the answer is the AskQuestion tool
 *                        gate_answered {waited_ms, answers}           result (questionId -> selected option labels). Its
 *                                                                     step is written when it is shown (59, no 60) and
 *                                                                     ends when answered; the gate opens at root 4's
 *                                                                     stated start while the call is pending there, else
 *                                                                     the call's start, and waited_ms runs from that open
 *                                                                     to the step's end (60)
 *   permission gate      gate_open {gate_kind permission, command},   daemon log only (lib/grok_agent_host_log.js
 *                        gate_answered {waited_ms}                    pendingGates, prompt shown): nothing in the store
 *                                                                     changes while a permission waits; observed clocks.
 *                                                                     A Shell prompt shows at its request line; a held
 *                                                                     Write at its watchdog line, ~3 s into the wait
 *                                                                     (its gate_open is that late; waited_ms is short
 *                                                                     by those 3 s); an Edit prompt never shows
 *   final text           stop {text}                                  a done turn (17 status 2): its last text step
 *   cancelled turn       turn_outcome on the turn's prompt row        the decoder's cancelled turn: a 1000.5 reason with no 17
 *                                                                     (TUI) or beside 17 status 4 (ACP), or on a turn with no
 *                                                                     1000 block (a wake turn) 17 status 4 with its end and
 *                                                                     17.6 = 1 (live_feed_turn_outcome)
 *   vendor's stop reason turn_outcome_reason on that prompt row        the decoder's stop_reason: the cancel record's error
 *                                                                     code and detail (d3r4: resource_exhausted, "High Load")
 *   native to-do         todo {total, done, active, native_todo_*}    each successful TodoWrite result (the full list it
 *                                                                     restates), at its step end; root 3 corrects a list
 *                                                                     the last result does not match
 *   context, tokens      task stats usage (recordTaskStats)           root 5 {used, max}; the newest served done turn's
 *                                                                     1000.3, else usage.json's row for that turn (a wake
 *                                                                     turn has no 1000 block)
 *   lane folder, context own-child meta rows (child_own_*; lib/live_feed_service.js applyChildOwnMetadata): the
 *   duration, parent     child's meta.json workspacePaths[0]; its root 5 when its turn ends; the parent's grok-task-ends
 *                        duration_ms for its Task call; a nested lane's link to the lane whose Task call spawned it
 *   sub-agent lanes      observeSubagent + rows with agent_id         each Task call's child session: from the Task result
 *                                                                     agentId, root 16, the daemon's TASK-context routing,
 *                                                                     or (running) a child whose own first user message id
 *                                                                     is "subagent-task-<that Task call id>"; every child
 *                                                                     is accepted only when its own link names one of this
 *                                                                     session's Task calls. Its prompt, model, notes,
 *                                                                     tools, question and permission gates and final text
 *                                                                     come from its own store, nested children likewise
 *   background indicator grokBackgroundTasks / ...SourceStatus       Shell results {isBackground, shellId, pid}; root 1000
 *                                                                     ends a job, and so does the daemon's
 *                                                                     background_shell_exited line for its call and shell
 *                                                                     id (at its first read: root 1000 can come only at
 *                                                                     the turn's end); running is confirmed only while the
 *                                                                     job's own pid lives and started inside its launch;
 *                                                                     its pid gone with no end stated: historical
 * The card title and prompt preview are the watch tracker's (lib/grok_native_identity.js reads a unified session through
 * lib/grok_unified_io.js), not this feed's. The same reads and row builder serve a watch's retained history from the
 * native store (history(), createGrokUnifiedHistoryReader; lib/live_feed_provider_history_loader.js), as the 1.x session
 * files serve the 1.x history.
 *
 * Rules (docs/MAINTENANCE.md): a version is never a gate — the decoder decides by record shape, and so does this file;
 * a value the store does not state stays unset; another conversation's content is never served (the parent's decoded
 * session id must be the watch's, a child's own link must name one of the parent's Task calls, daemon lines bind only
 * by identifiers); a torn or failed read serves nothing new that tick (the decoder refuses a root that does not hash
 * to its id; a missing turn or step blob stops serving at that point, so rows are always a prefix in native order).
 * Every row carries `grok_unified_key` (session + record identity: turn request id, step blob id, tool call id), so a
 * re-read, a re-arm or a restarted server over a retained ring never appends a row twice; a cold read starts at the
 * ring's current turn (or the last COLD_TURNS turns of a fresh ring), so earlier turns never land in the current one.
 */

const os = require('os');
const path = require('path');
const crypto = require('crypto');
const store = require('./grok_unified_store');
const hostLog = require('./grok_agent_host_log');
const { getGrokHome } = require('./grok_session_tracker');
const { wrapShortTtlMemo } = require('./poll_guard');
const { clamp, clampBlock, CAPS, summarizeToolInput, normalizeQuestions, normalizeAnswers } = require('./live_turn_normalizer');
const { cleanHumanPromptPreview, compactWhitespace } = require('./human_prompt_preview');
const { unifiedWakePrompt } = require('./grok_unified_records');
const { recordTaskStats } = require('./live_feed_stats');
const { markCancelledTurn } = require('./live_feed_turn_outcome');
const { SOURCE: GROK_TODO_SOURCE } = require('./grok_native_todo');
const { SOURCE: GROK_BACKGROUND_SOURCE, FRESHNESS_MS: BACKGROUND_FRESHNESS_MS, snapshotGrokBackgroundTasks,
  processStartTimes } = require('./grok_background_tasks');

const SOURCE = 'grok-unified-store';
const KEY_FIELD = 'grok_unified_key';
const CANCEL_SOURCE = 'grok-unified-turn-cancelled';
const CONTEXT_SOURCE = 'grok-unified-session-context';
// A sub-agent lane's own folder, context and reported duration, and a nested lane's parent link, ride on the shared
// own-child-metadata contract under the Grok tag (lib/live_feed_service.js CHILD_OWN_METADATA_SOURCES 'grok-cli').
const CHILD_OWN_SOURCE = 'grok-native-own-child-session';
// A Task's grok-task-ends duration_ms fits inside the parent's own Task step: 424-634 ms shorter on the five foreground
// Tasks of the captures of 2026-12-04 (c1, c2 x2, c3, c4); never served longer than the step plus this.
const TASK_END_FIT_MS = 1000;
const DEFAULT_POLL_DEBOUNCE_MS = 750; // one live-feed poll, as the 1.x adapter
const COLD_TURNS = 24; // a fresh ring gets the last turns only (the 1.x cold read is tail-bounded the same way)
const LIVE_TURNS = 64; // turns rebuilt per poll; an older turn is finished and served
const MAX_SERVED_KEYS = 50000;
const CHILD_MAX_DEPTH = 3;
const CHILD_SCAN_MS = 1500;
const CHILD_SCAN_CANDIDATES = 6;
const CHILD_SCAN_CREATED_SLACK_MS = 2000;
const CHILD_UNREADABLE_POLLS = 10;
const MAX_VIEWS = 64; // decoded sessions kept per watch: the live tree, least recently used beyond that
const MAX_CHILD_LINKS = 4096;
const MAX_DAEMON_EVENTS = 5000;
const MAX_LOGGED_EXITS = 1000;
const PRODUCER_CHECK_MS = 5000;
// ps states a process start to the second; the job's process starts between its Shell call's start and hand-off.
const LAUNCH_WINDOW_SLACK_MS = 2000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// The decoder's notes for a blob a root names but the read did not hold.
const MISSING_BLOB_NOTES = new Set(['root.1.missing-blob', 'root.3.missing-blob', 'turn.missing-blob', 'turn.step-missing',
  'turn.user-node-missing', 'blob.sha-mismatch', 'blob.oversize-not-read']);
const MAX_ID = 512;
const MAX_TEXT = 256 * 1024;
// TodoWrite results state Cursor's enum names; its arguments state the plain words. Anything else is unrecognized.
const TODO_STATUS = Object.freeze({
  TODO_STATUS_PENDING: 'pending', TODO_STATUS_IN_PROGRESS: 'in_progress', TODO_STATUS_COMPLETED: 'completed',
  TODO_STATUS_CANCELLED: 'cancelled', pending: 'pending', in_progress: 'in_progress', completed: 'completed', cancelled: 'cancelled',
});

const UTF8 = new TextDecoder('utf-8', { fatal: true });
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const finite = (v) => typeof v === 'number' && Number.isFinite(v);
const isToolCallId = (s) => typeof s === 'string' && s.length > 0 && s.length <= MAX_ID && !/[\0\r]/.test(s);
const iso = (ms) => new Date(ms).toISOString();
// The first turn the feed still rebuilds rows for (older turns are served and finished).
const liveFloor = (st, turns) => Math.max(st.turnFloor || 0, turns.length - LIVE_TURNS);
// A turn's earliest stated clock (its start or its user message), or null.
const turnAtMs = (t) => {
  const clocks = [t && t.started_ms, t && t.user_message_ms].filter(finite);
  return clocks.length ? Math.min(...clocks) : null;
};

// ---------------------------------------------------------------------------------------------- watch + paths

/** The unified session dir a watch names, or '' (not a local grok watch of <grok home>/agent-host/sessions/<id>). */
function unifiedWatchDir(wt, grokHome) {
  if (!wt || typeof wt !== 'object' || wt.kind !== 'ide_agent' || wt.provider !== 'grok') return '';
  const source = wt.source == null || wt.source === '' ? 'local' : wt.source;
  // watch-link writes host:null for a local watch; any named host is another machine's session.
  if (source !== 'local' || (wt.host != null && wt.host !== '') || (wt.remote_host != null && wt.remote_host !== '')) return '';
  if (typeof wt.session_id !== 'string' || !UUID_RE.test(wt.session_id) || typeof wt.session_dir !== 'string') return '';
  try {
    const dir = store.assertUnifiedSessionDir(wt.session_dir, grokHome);
    return path.basename(dir) === wt.session_id ? dir : '';
  } catch {
    return '';
  }
}

/** True for a local grok watch bound to a unified (2.0.9) session folder. Path shape only; the read checks content. */
function isGrokUnifiedWatch(wt, options = {}) {
  return !!unifiedWatchDir(wt, options.grokHome || getGrokHome(options.homeDir));
}

const BINDING_FIELDS = ['kind', 'provider', 'source', 'host', 'session_id', 'session_dir', 'remote_host', 'linked_at'];
const bindingKey = (wt) => JSON.stringify(BINDING_FIELDS.map((key) => (wt && wt[key]) || ''));

// ---------------------------------------------------------------------------------------------- store extras
// The decoder (decodeUnifiedSnapshot) is the source of truth for turn status, prompts, tool calls, to-dos, children,
// background tasks and context. The feed also needs what it does not expose: each turn's steps in native order with
// their own clocks, and the structured tool results (question answers, TodoWrite lists, Task child ids, background
// pids). Both come from the same content-addressed blobs, re-verified here (sha256(bytes) === id).

function tryWire(bytes) {
  if (!(bytes instanceof Uint8Array)) return null;
  try { return store.wire(bytes); } catch { return null; }
}
function one(m, n, type) {
  const rows = m && m.get(n);
  return rows && rows.length === 1 && rows[0].type === type ? rows[0].value : undefined;
}
function num(m, n) {
  const v = one(m, n, 0);
  return typeof v === 'bigint' && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : undefined;
}
function str(m, n, max = MAX_TEXT) {
  const v = one(m, n, 2);
  if (!(v instanceof Uint8Array) || v.length > max) return undefined;
  try { return UTF8.decode(v); } catch { return undefined; }
}
/** Blob refs of field n in order. The decoder skips a malformed ref; so does this (turns stay index-aligned with it). */
function refList(m, n) {
  return ((m && m.get(n)) || []).filter((r) => r.type === 2 && r.value.length === 32).map((r) => Buffer.from(r.value).toString('hex'));
}
/** Step refs: a malformed ref is null, so the turn's steps stop there (served rows stay a prefix). */
function stepRefList(m, n) {
  return ((m && m.get(n)) || []).map((r) => (r.type === 2 && r.value.length === 32 ? Buffer.from(r.value).toString('hex') : null));
}

function verifiedBlobs(snapshot) {
  const blobs = isPlainObject(snapshot && snapshot.blobs) ? snapshot.blobs : {};
  // store.blobMatches hashes each Buffer once (a cached blob is not hashed again on the next poll).
  return (id) => (typeof id === 'string' && store.blobMatches(blobs[id], id) ? blobs[id] : null);
}

function textOf(value) {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return null;
  const texts = value.filter((p) => isPlainObject(p) && p.type === 'text' && typeof p.text === 'string').map((p) => p.text);
  return texts.length ? texts.join('') : null;
}

function todoItems(list, total) {
  if (!Array.isArray(list) || list.length > 500 || (total !== undefined && total !== list.length)) return null;
  const seen = new Set();
  const items = [];
  for (const item of list) {
    const status = isPlainObject(item) && Object.prototype.hasOwnProperty.call(TODO_STATUS, item.status) ? TODO_STATUS[item.status] : null;
    if (!status || typeof item.id !== 'string' || !item.id || item.id.length > 200 || seen.has(item.id)
      || typeof item.content !== 'string' || !item.content.trim() || item.content.length > 4000) return null;
    seen.add(item.id);
    items.push({ id: item.id, content: item.content, status });
  }
  return items;
}

function answerList(list) {
  if (!Array.isArray(list) || list.length > 32) return null;
  const out = [];
  for (const a of list) {
    if (!isPlainObject(a) || typeof a.questionId !== 'string' || !a.questionId || a.questionId.length > 200
      || !Array.isArray(a.selectedOptionIds) || a.selectedOptionIds.length > 64
      || a.selectedOptionIds.some((id) => typeof id !== 'string' || !id || id.length > 200)) return null;
    out.push({ question_id: a.questionId, option_ids: a.selectedOptionIds.slice() });
  }
  return out;
}

/** The facts one tool-result message states, per tool call id (structured fields only when it holds one result). */
function toolResultFacts(message, out) {
  const parts = (Array.isArray(message.content) ? message.content : [])
    .filter((p) => isPlainObject(p) && p.type === 'tool-result' && isToolCallId(p.toolCallId));
  const high = message.providerOptions && message.providerOptions.cursor && message.providerOptions.cursor.highLevelToolCallResult;
  const digest = parts.length === 1 && isPlainObject(high)
    ? (isPlainObject(high.outputDigest) ? high.outputDigest : isPlainObject(high.output) ? high.output : null) : null;
  const success = digest && isPlainObject(digest.success) ? digest.success : null;
  for (const part of parts) {
    if (out.has(part.toolCallId)) continue;
    const facts = { result_text: typeof part.result === 'string' ? part.result : textOf(part.result) };
    if (success) {
      const answers = answerList(success.answers);
      if (answers) facts.answers = answers;
      const items = todoItems(success.todos, finite(success.totalCount) ? success.totalCount : undefined);
      if (items) facts.todos = items;
      if (typeof success.agentId === 'string' && UUID_RE.test(success.agentId)) facts.agent_id = success.agentId;
      if (Number.isSafeInteger(success.pid) && success.pid > 0) facts.pid = success.pid;
      if (typeof success.workingDirectory === 'string' && success.workingDirectory.length <= 4096) facts.cwd = success.workingDirectory;
    }
    out.set(part.toolCallId, facts);
  }
}

/**
 * Pure: the feed extras of a decoded snapshot. { turns: [{ request_id, steps, complete } | null], results: Map, batches: Map }.
 * A turn is null when its blob is missing or malformed; `complete` is false when a step is (steps stop there). `batches`
 * names, per tool call id, the assistant message that holds the call (its root 1 position, or 'live' for root 4, the
 * message being written): the calls of one message are the ones Grok started together.
 */
function unifiedFeedExtras(snapshot, decoded) {
  const blob = verifiedBlobs(snapshot);
  const root = tryWire(blob(decoded && decoded.root_blob_id));
  const turns = [];
  const results = new Map();
  const batches = new Map();
  if (!root) return { turns, results, batches };
  for (const id of refList(root, 8)) {
    const outer = tryWire(blob(id));
    const inner = outer && tryWire(one(outer, 1, 2));
    if (!inner) { turns.push(null); continue; }
    const steps = [];
    let complete = true;
    for (const stepId of stepRefList(inner, 2)) {
      const m = tryWire(blob(stepId));
      const kinds = m ? [1, 2, 3].filter((k) => m.has(k)) : [];
      const body = kinds.length === 1 ? tryWire(one(m, kinds[0], 2)) : null;
      if (!body) { complete = false; break; }
      if (kinds[0] === 1) steps.push({ kind: 'text', id: stepId, text: str(body, 1) ?? null, start: num(body, 2) ?? null, end: num(body, 3) ?? null });
      else if (kinds[0] === 3) steps.push({ kind: 'thinking', id: stepId, text: str(body, 1) ?? null, start: num(body, 3) ?? null, end: num(body, 4) ?? null });
      else {
        const callId = str(body, 57, MAX_ID);
        if (!isToolCallId(callId)) { complete = false; break; }
        steps.push({ kind: 'tool', id: stepId, tool_call_id: callId, start: num(body, 59) ?? null, end: num(body, 60) ?? null });
      }
    }
    turns.push({ request_id: str(inner, 3, MAX_ID) ?? null, steps, complete });
  }
  refList(root, 1).forEach((id, index) => {
    const bytes = blob(id);
    if (!bytes || bytes[0] !== 0x7b) return;
    let message;
    try { message = JSON.parse(UTF8.decode(bytes)); } catch { return; }
    if (!isPlainObject(message)) return;
    if (message.role === 'tool') toolResultFacts(message, results);
    else if (message.role === 'assistant' && Array.isArray(message.content)) {
      for (const part of message.content) {
        if (isPlainObject(part) && part.type === 'tool-call' && isToolCallId(part.toolCallId) && !batches.has(part.toolCallId)) batches.set(part.toolCallId, index);
      }
    }
  });
  const live = decoded.in_progress_message && Array.isArray(decoded.in_progress_message.tool_call_ids) ? decoded.in_progress_message.tool_call_ids : [];
  for (const id of live) if (!batches.has(id)) batches.set(id, 'live');
  return { turns, results, batches };
}

// ---------------------------------------------------------------------------------------------- tool calls

const toolInput = (call) => (call.tool_name === 'CallDynamicTool' ? (call.args && isPlainObject(call.args.arguments) ? call.args.arguments : null) : call.args);
const toolDisplayName = (call) => clamp(call.tool_name === 'CallDynamicTool' && typeof call.dynamic_tool_name === 'string' && call.dynamic_tool_name
  ? call.dynamic_tool_name : call.tool_name, 120);
const isDynamic = (call, name) => (call.tool_name === 'CallDynamicTool' && call.dynamic_tool_name === name) || call.tool_name === name;
const isTaskCall = (call) => isDynamic(call, 'Task');
const isTodoWriteCall = (call) => isDynamic(call, 'TodoWrite');
const isQuestionCall = (call) => call.tool_name === 'AskQuestion';

/** AskQuestion args → the shared question shape (question, id, options[{label}], multi) or null. */
function questionsOf(call) {
  const input = toolInput(call);
  return input && Array.isArray(input.questions) ? normalizeQuestions(input.questions) : null;
}

/** The AskQuestion result's selections as {question id: [option labels]} (an id the args do not name is served as written). */
function answersOf(call, facts) {
  if (!facts || !facts.answers) return null;
  const input = toolInput(call);
  const raw = input && Array.isArray(input.questions) ? input.questions : [];
  const map = {};
  for (const a of facts.answers) {
    const q = raw.find((x) => isPlainObject(x) && x.id === a.question_id);
    const options = q && Array.isArray(q.options) ? q.options : [];
    map[a.question_id] = a.option_ids.map((id) => {
      const option = options.find((o) => isPlainObject(o) && o.id === id);
      return option && typeof option.label === 'string' && option.label ? option.label : id;
    });
  }
  return Object.keys(map).length ? normalizeAnswers(map) : null;
}

// ---------------------------------------------------------------------------------------------- prompt rows

/** A wake turn: a reminder-only prompt naming one of this session's own background shells that already finished. */
function vouchedWakePrompt(raw, decoded, atMs) {
  if (!/^\s*<system-reminder>/.test(raw)) return false;
  return (decoded.background_tasks || []).some((b) => b.completion && Number.isSafeInteger(b.shell_id)
    && new RegExp(`(^|\\D)${b.shell_id}(\\D|$)`).test(raw)
    && (!finite(b.completion.completed_ms) || !finite(atMs) || b.completion.completed_ms <= atMs));
}

function promptRow(turn, decoded, agentId, atMs) {
  const raw = typeof turn.prompt === 'string' ? turn.prompt : '';
  if (!raw.trim()) return null;
  const human = cleanHumanPromptPreview(raw);
  const text = human || compactWhitespace(raw);
  const row = { abs_ms: atMs, kind: 'prompt', ...(agentId ? { agent_id: agentId } : {}) };
  if (!finite(atMs)) delete row.abs_ms;
  // A wake turn's notification (lib/grok_unified_records.js unifiedWakePrompt) or a reminder-only wake (vouchedWakePrompt):
  // Grok's own prompt, served whole as the System prompt, as the 1.x wake rule serves its reminder and as the
  // served-information grade reads the user node (one line, 200 characters). Its <user_query> is Grok's instruction, never
  // the user's words. Both rules read only this conversation's own store, so in a sub-agent's lane only that sub-agent's
  // own finished shell (or task) vouches; the row stays a new query of that lane (native_child_query: lib/live_feed_service.js
  // isNewChildQuery), so the woken sub-agent is in flight again. Every other sub-agent prompt is its parent's, 'child'.
  // Seen in a sub-agent's lane on 2.0.9: the reminder form only (d5, d5r: its own background shell finished); the
  // notification form there is unobserved and gets the same rule, untested.
  if (unifiedWakePrompt(raw, decoded, atMs) || (!human && vouchedWakePrompt(raw, decoded, atMs))) {
    return { ...row, text: clamp(compactWhitespace(raw), CAPS.promptText), full_prompt: null, prompt_origin: 'native_system',
      prompt_origin_source: 'native-system-hint', ...(agentId ? { native_child_query: true } : {}) };
  }
  if (agentId) return { ...row, text: clamp(text, CAPS.promptText), full_prompt: text.slice(0, 4000), prompt_origin: 'child', native_child_query: true };
  return { ...row, text: clamp(text, CAPS.promptText), full_prompt: text.slice(0, 4000), prompt_origin: 'human' };
}

// ---------------------------------------------------------------------------------------------- to-do rows

function todoRow(items, { sid, rid, userMessageId, writerId, atMs, sourceKey, reader }) {
  const active = items.find((item) => item.status === 'in_progress');
  return {
    kind: 'todo', total: items.length, done: items.filter((item) => item.status === 'completed').length,
    ...(active ? { active: active.content.replace(/\s+/g, ' ').trim().slice(0, 200) } : {}),
    abs_ms: atMs, native_todo_source: GROK_TODO_SOURCE, native_todo_query_id: `${sid}:${rid}`, native_todo_cid: sid,
    ...(writerId ? { native_todo_writer_tool_id: writerId } : {}),
    native_todo_content_sha256: sha256(JSON.stringify(items)), native_todo_stated_at: iso(atMs),
    ...(typeof userMessageId === 'string' && userMessageId ? { native_todo_user_event_id: userMessageId } : {}),
    native_todo_source_key: sourceKey, native_todo_reader: reader,
  };
}

// ---------------------------------------------------------------------------------------------- the adapter

/**
 * Build the unified session-tail adapter. `ring` is the shared live_turn_ring. Seam: { prime, pump, drop, size } plus
 * the background census methods { grokBackgroundTasks, grokBackgroundSourceStatus } and `claims(wt)`.
 * I/O seams (tests, replays): readSnapshot(dir, {grokHome, cache}), listSessions(grokHome),
 * daemonLogs(grokHome, sessionId), readDaemonIncrement(file, state), readStartTimes(pids), now().
 */
function createGrokUnifiedSessionTailAdapter(opts = {}) {
  const ring = opts.ring;
  if (!ring || typeof ring.append !== 'function') throw new Error('createGrokUnifiedSessionTailAdapter requires a ring with append()');
  const grokHome = typeof opts.grokHome === 'string' && opts.grokHome ? opts.grokHome
    : getGrokHome(typeof opts.homeDir === 'string' && opts.homeDir ? opts.homeDir : os.homedir());
  const debounceMs = finite(opts.debounceMs) ? opts.debounceMs : DEFAULT_POLL_DEBOUNCE_MS;
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const readSnapshot = typeof opts.readSnapshot === 'function' ? opts.readSnapshot : store.readUnifiedSessionSnapshot;
  // The raw store reads share the tracker source's bounded snapshot cache (lib/grok_unified_store.js), so a store
  // change is read once, and only its new blobs.
  const snapshotCache = opts.snapshotCache instanceof Map ? opts.snapshotCache : store.sharedSnapshotCache();
  const listSessions = typeof opts.listSessions === 'function' ? opts.listSessions
    : (home) => store.listUnifiedSessions(home, { links: false }).sessions;
  const daemonLogs = typeof opts.daemonLogs === 'function' ? opts.daemonLogs : (home, sid) => hostLog.daemonLogsForSession(home, sid);
  const readDaemonIncrement = typeof opts.readDaemonIncrement === 'function' ? opts.readDaemonIncrement : hostLog.readDaemonLogIncrement;
  const readStartTimes = typeof opts.readStartTimes === 'function' ? opts.readStartTimes : processStartTimes;
  // The production trace (lib/production_recording.js observer): each census refresh that changed what it read is
  // recorded as a text-free background-native-source row (source_kind grok-unified-store). Recording only: a failing
  // observer never changes the feed or the census.
  const recordingObserver = typeof opts.recordingObserver === 'function' ? opts.recordingObserver : null;
  const coldTurns = Number.isSafeInteger(opts.coldTurns) && opts.coldTurns > 0 ? opts.coldTurns : COLD_TURNS;
  const enabled = () => (typeof opts.enabled === 'function' ? opts.enabled() : opts.enabled !== false)
    && !/^(?:0|false|off|no)$/i.test(process.env.ORCHESTRA_LIVEFEED_GROK || '')
    && !/^(?:0|false|off|no)$/i.test(process.env.ORCHESTRA_LIVEFEED_GROK_UNIFIED || '');
  // Question bodies follow the 1.x consent rule (stream_optin false withholds them).
  const contentAllowed = (wt) => wt && wt.stream_optin !== false
    && (typeof opts.contentAllowed === 'function' ? opts.contentAllowed(wt) === true : opts.contentAllowed !== false);

  /** @type {Map<string, object>} taskId -> per-binding state */
  const byTask = new Map();

  function freshState(id, wt, dir, ringEntry) {
    return {
      id, wt, dir, sid: wt.session_id, binding: bindingKey(wt), ringEntry, views: new Map(), childLinks: new Map(),
      served: new Set(), cold: true, turnFloor: 0, observed: new Map(), gateOpenMs: new Map(), permissionOpen: new Map(),
      childByCall: new Map(), childFailures: new Map(), childTurn: new Map(), childLane: new Map(), scanAt: new Map(), scanned: new Map(),
      logs: new Map(), daemonEvents: [], statsKey: '', finished: false, finishedAtMs: null, read: null,
      census: { identity: { session_id: wt.session_id, source_host: '' }, tasks: [], ended: [], status: 'pending', statusAt: null,
        probeAt: -Infinity, probe: new Map(), exits: new Map() },
    };
  }

  // The first time Orchestra saw a record the store gives no clock for (a running call, a waiting permission). Stable
  // across polls until its row is served; a served row's op is never built again, so nothing is kept for it.
  const observedAt = (st, key) => {
    if (st.served.has(key)) return st.observed.get(key) ?? now();
    if (!st.observed.has(key)) st.observed.set(key, now());
    return st.observed.get(key);
  };

  // ------------------------------------------------------------------ reads

  /** One session's decoded view, cached by its root blob id; null on a failed/torn read or a wrong session. */
  function readView(st, sessionId) {
    const dir = store.unifiedSessionDirForId(sessionId, grokHome);
    if (!dir) return { ok: false, transient: false };
    let read;
    try { read = readSnapshot(dir, { grokHome, cache: snapshotCache }); } catch { read = { ok: false, transient: true }; }
    if (!read || !read.ok || !read.snapshot) return { ok: false, transient: !read || read.transient !== false };
    const decoded = store.decodeUnifiedSnapshot(read.snapshot);
    // Never another conversation's store: the decode names its own session, which must be the one asked for.
    if (!decoded.ok) return { ok: false, transient: !!decoded.torn };
    if (decoded.session_id !== sessionId) return { ok: false, transient: false, refused: true };
    // Its own link to a parent Task call, once it has one, never changes: remembered so an out-of-window child is not
    // read again only to learn it.
    if (decoded.subagent_parent_tool_call_id && !st.childLinks.has(sessionId)) {
      st.childLinks.set(sessionId, decoded.subagent_parent_tool_call_id);
      while (st.childLinks.size > MAX_CHILD_LINKS) st.childLinks.delete(st.childLinks.keys().next().value);
    }
    const cached = st.views.get(sessionId);
    if (cached && cached.decoded.root_blob_id === decoded.root_blob_id) {
      st.views.delete(sessionId);
      st.views.set(sessionId, cached); // most recently used
      return { ok: true, view: cached };
    }
    const view = { sid: sessionId, decoded, extras: unifiedFeedExtras(read.snapshot, decoded) };
    // Only a whole read is kept: a blob missing under the same root (a read racing the writer) is read again next poll.
    const whole = view.extras.turns.every((t) => t && t.complete) && !(decoded.unrecognized || []).some((u) => MISSING_BLOB_NOTES.has(u));
    view.whole = whole;
    if (whole) st.views.set(sessionId, view);
    else st.views.delete(sessionId);
    return { ok: true, view };
  }

  function readDaemon(st) {
    let located;
    try { located = daemonLogs(grokHome, st.sid); } catch { located = null; }
    if (!located || !located.ok || !Array.isArray(located.logs)) return;
    const live = new Set(located.logs);
    for (const file of [...st.logs.keys()]) if (!live.has(file)) st.logs.delete(file);
    for (const file of located.logs) {
      let entry = st.logs.get(file);
      if (!entry) { entry = { state: hostLog.createDaemonLogState(), events: [] }; st.logs.set(file, entry); }
      let inc;
      try { inc = readDaemonIncrement(file, entry.state); } catch { inc = null; }
      if (!inc || !inc.ok) continue;
      if (inc.reset) entry.events = [];
      if (inc.events.length) {
        entry.events.push(...inc.events);
        if (entry.events.length > MAX_DAEMON_EVENTS) entry.events.splice(0, entry.events.length - MAX_DAEMON_EVENTS);
      }
    }
    st.daemonEvents = [...st.logs.values()].flatMap((entry) => entry.events);
  }

  /** Permission gates the daemon log shows waiting on the user, for one conversation, keyed by tool call id. */
  function pendingPermissions(st, view) {
    if (!st.daemonEvents.length) return new Map();
    const calls = view.decoded.tool_calls || [];
    const gates = hostLog.pendingGates(st.daemonEvents, { conversationId: view.sid, toolCallIds: calls.map((c) => c.tool_call_id),
      resultToolCallIds: calls.filter((c) => c.result_present).map((c) => c.tool_call_id) });
    // Auto-allowed shell rules log "reached" then "allowed" at once, with no request: only a shown prompt is a gate.
    return new Map(gates.filter((g) => g.kind === 'permission' && g.prompt_shown).map((g) => [g.tool_call_id, g]));
  }

  /** Child session ids the daemon links to Task calls (TASK-context routing, "subagent completed"). */
  function daemonChildLinks(st) {
    const out = new Map();
    for (const link of hostLog.subagentLinks(st.daemonEvents)) out.set(link.parent_tool_call_id, link.child_conversation_id);
    return out;
  }

  /**
   * The children of one session view, by Task call id: { view } | { unreadable } entries. A child is accepted only when
   * its own store's link ("subagent-task-<call id>") names that Task call of this session.
   */
  function readChildren(st, parent, depth, ctx) {
    const children = new Map();
    if (depth >= CHILD_MAX_DEPTH) return children;
    // The watched session follows only the Task calls of the turns this feed still builds rows for (liveFloor): an
    // older turn's rows were served, so its sub-agents are not read again. That bounds each poll's reads and the
    // views kept (pruneViews).
    const turns = parent.decoded.turns || [];
    const window = depth === 0 ? turns.slice(liveFloor(st, turns)) : null;
    const windowRids = window ? new Set(window.map((t) => t.request_id)) : null;
    const windowStart = window && window.length ? turnAtMs(window[0]) : null;
    const tasks = (parent.decoded.tool_calls || []).filter((c) => isTaskCall(c) && (!windowRids || windowRids.has(c.request_id)));
    if (!tasks.length) return children;
    const taskIds = new Set(tasks.map((c) => c.tool_call_id));
    const daemonLinks = ctx.daemonLinks || (ctx.daemonLinks = daemonChildLinks(st));
    // child id -> the Task call this session itself names for it (its result's agentId, an earlier accepted link, the
    // daemon's TASK-context routing), or null (root 16 lists it; its own link says which call).
    const expected = new Map();
    for (const call of tasks) {
      const facts = parent.extras.results.get(call.tool_call_id);
      for (const id of [facts && facts.agent_id, st.childByCall.get(call.tool_call_id), daemonLinks.get(call.tool_call_id)]) {
        if (typeof id === 'string' && UUID_RE.test(id) && !expected.has(id)) expected.set(id, call.tool_call_id);
      }
    }
    for (const child of parent.decoded.children || []) {
      // Root 16 is written when a Task ends, inside its own turn: an entry from before the window is an older turn's.
      if (finite(windowStart) && finite(child.recorded_ms) && child.recorded_ms < windowStart) continue;
      if (!expected.has(child.session_id)) expected.set(child.session_id, null);
    }
    for (const [childId, callId] of expected) {
      if (childId === parent.sid || childId === st.sid) continue;
      // A child whose own link is already known to name another session's (or an older) Task call is not read again.
      const knownLink = st.childLinks.get(childId);
      if (callId === null && knownLink !== undefined && !taskIds.has(knownLink)) continue;
      const read = readView(st, childId);
      if (!read.ok) {
        // A child that stays unreadable is served Unknown after a bound of polls, never Done because time passed.
        // A missing folder or a store that is not a session is unreadable for good once its Task call has ended; a torn
        // or busy read, or a child whose Task is still starting, is retried.
        const failures = (st.childFailures.get(childId) || 0) + 1;
        st.childFailures.set(childId, failures);
        (ctx.failing || (ctx.failing = new Set())).add(childId);
        const call = callId ? tasks.find((c) => c.tool_call_id === callId) : null;
        const transient = !read.refused && failures < CHILD_UNREADABLE_POLLS && (read.transient !== false || !!(call && !call.result_present));
        if (callId && !children.has(callId)) children.set(callId, { unreadable: true, transient, childId });
        else if (transient) ctx.torn = true;
        continue;
      }
      st.childFailures.delete(childId);
      const link = read.view.decoded.subagent_parent_tool_call_id;
      if (!link || !taskIds.has(link) || (callId && link !== callId)) continue; // not a child of this session's Task call
      st.childByCall.set(link, childId);
      children.set(link, { view: read.view, childId });
    }
    // A Task still running has no result and no root 16 entry yet: find its child by the child's own first user
    // message id, among sessions created since that turn began (bounded, rate-limited per parent; the link alone
    // decides). Each scanned session's own link is remembered, so a session read for one parent (a nested child
    // found early) is claimed by its own parent without another read.
    const unresolved = tasks.filter((c) => !children.has(c.tool_call_id) && !c.result_present);
    const claim = (childId) => {
      const read = readView(st, childId);
      const link = read.ok ? read.view.decoded.subagent_parent_tool_call_id : null;
      if (link && taskIds.has(link) && !children.has(link)) { st.childByCall.set(link, childId); children.set(link, { view: read.view, childId }); }
    };
    for (const [childId, link] of st.scanned) if (link && unresolved.some((c) => c.tool_call_id === link)) claim(childId);
    const pending = unresolved.filter((c) => !children.has(c.tool_call_id));
    if (pending.length && now() - (st.scanAt.get(parent.sid) ?? -Infinity) >= CHILD_SCAN_MS) {
      st.scanAt.set(parent.sid, now());
      const turnStart = Math.min(...pending.map((c) => {
        const turn = (parent.decoded.turns || []).find((t) => t.request_id === c.request_id);
        return turn && finite(turn.started_ms) ? turn.started_ms : -Infinity;
      }));
      let sessions = [];
      try { sessions = listSessions(grokHome) || []; } catch { sessions = []; }
      const known = new Set([st.sid, parent.sid, ...st.childByCall.values()]);
      const picks = sessions.filter((s) => s && UUID_RE.test(s.session_id || '') && !known.has(s.session_id) && !st.scanned.has(s.session_id)
        && s.title == null && (!finite(s.created_ms) || s.created_ms >= turnStart - CHILD_SCAN_CREATED_SLACK_MS))
        .sort((a, b) => (b.created_ms || 0) - (a.created_ms || 0)).slice(0, CHILD_SCAN_CANDIDATES);
      for (const s of picks) {
        const read = readView(st, s.session_id);
        if (!read.ok) continue;
        const link = read.view.decoded.subagent_parent_tool_call_id;
        // No link yet and no turn written: a session still being seeded, read again next scan. Otherwise its link (or
        // its lack of one) is permanent.
        if (!link && !(read.view.decoded.turns || []).length) continue;
        st.scanned.set(s.session_id, link || null);
        if (link) claim(s.session_id);
      }
      while (st.scanned.size > 512) st.scanned.delete(st.scanned.keys().next().value);
    }
    for (const entry of children.values()) {
      if (entry.view) entry.view.children = readChildren(st, entry.view, depth + 1, ctx);
    }
    return children;
  }

  /**
   * Keep only what this watch still reads: the watched session and the sub-agents this poll's tree reached (scan
   * candidates and sessions that left the tree are dropped), least recently used beyond MAX_VIEWS; the per-session
   * scan clocks, failure counts and lane turns likewise.
   */
  function pruneViews(st, rootView, ctx) {
    const reached = new Set([st.sid]);
    const failing = ctx.failing || new Set(); // every child whose read failed this poll keeps its count
    const walk = (children, depth) => {
      if (depth > CHILD_MAX_DEPTH) return;
      for (const entry of children.values()) if (entry.view) { reached.add(entry.childId); walk(entry.view.children || new Map(), depth + 1); }
    };
    walk(rootView.children || new Map(), 1);
    for (const id of [...st.views.keys()]) if (!reached.has(id)) st.views.delete(id);
    while (st.views.size > MAX_VIEWS) st.views.delete(st.views.keys().next().value);
    for (const id of [...st.scanAt.keys()]) if (!reached.has(id)) st.scanAt.delete(id);
    for (const id of [...st.childFailures.keys()]) if (!failing.has(id)) st.childFailures.delete(id);
    for (const id of [...st.childTurn.keys()]) if (!reached.has(id)) st.childTurn.delete(id);
    for (const id of [...st.childLane.keys()]) if (!reached.has(id)) st.childLane.delete(id);
  }

  // ------------------------------------------------------------------ ops (rows + lane observations, in native order)

  /**
   * Ops for one session's turns: { ops, gap }. Root ops carry `turn` (their own turn index); a child's carry the parent
   * turn its Task call sits in. A missing turn or step blob ends the list (gap): rows stay a prefix in native order.
   */
  function sessionOps(st, view, scope) {
    const { decoded, extras } = view;
    const agentId = scope.agentId || null;
    const prefix = agentId ? `${st.sid}:${agentId}:` : `${st.sid}:`;
    const ops = [];
    const calls = new Map((decoded.tool_calls || []).map((c) => [c.tool_call_id, c]));
    // Grok's own call order: the decoder lists tool_calls by root 1's messages and their tool-call parts, then root 4's.
    const callOrder = new Map((decoded.tool_calls || []).map((c, k) => [c.tool_call_id, k]));
    const stepped = new Set();
    for (const t of extras.turns) if (t) for (const s of t.steps) if (s.kind === 'tool') stepped.add(s.tool_call_id);
    const permissions = scope.permissions || new Map();
    const allowQuestions = contentAllowed(st.wt);
    const turns = decoded.turns || [];
    const first = agentId ? 0 : liveFloor(st, turns);
    let carry = { model: null, effort: null };
    for (let i = 0; i < first; i++) carry = levelOf(turns[i], carry);
    let gap = false;
    let lastTodo = null;
    const row = (key, payload, turn) => ops.push({ kind: 'row', key: prefix + key, turn, row: { ...payload, ...(agentId ? { agent_id: agentId } : {}),
      [KEY_FIELD]: prefix + key } });
    const observe = (key, observation, turn) => ops.push({ kind: 'observe', key: prefix + key, turn, observation: { id: agentId, ...observation } });

    function levelOf(turn, previous) {
      const model = turn && typeof turn.model === 'string' && turn.model ? turn.model : null;
      const effort = turn && typeof turn.effort === 'string' && turn.effort ? turn.effort : null;
      return model || effort ? { model: model || previous.model, effort: effort || (model && model !== previous.model ? null : previous.effort) } : previous;
    }

    // When a call started: its step's own start; a call still pending states it in root 4 (the decoder's started_ms); only
    // a pending call without either gets the time Orchestra first saw it.
    function callStart(call, step, live) {
      const stated = step && finite(step.start) ? step.start : finite(call.started_ms) ? call.started_ms : null;
      return { stated, started: stated !== null ? stated : live ? observedAt(st, prefix + 'ts:' + call.tool_call_id) : null };
    }

    // When a question started waiting: root 4's stated start while the call is pending there (Grok's own clock for the
    // pending call, which 2.0.9 writes after the step's start), else the call's start above. The served wait runs from
    // this clock, the one lib/grok_served_information_assembly.js firstStatedStart checks it against.
    function questionOpenMs(call, step, live) {
      if (call.in_progress && !call.result_present && finite(call.started_ms)) return call.started_ms;
      return callStart(call, step, live).started;
    }

    // A call's start rows: its tool_start, a question's gate, a Task's child lane and a permission prompt still waiting.
    function toolStartOps(call, step, turnIndex, live) {
      const id = call.tool_call_id;
      const name = toolDisplayName(call);
      const { stated, started } = callStart(call, step, live);
      const startRow = { abs_ms: started, kind: 'tool_start', name, detail: summarizeToolInput(toolInput(call)), grok_unified_tool_call_id: id,
        ...(stated !== null ? {} : { grok_clock_source: 'observed' }) };
      if (!finite(started)) delete startRow.abs_ms;
      row('ts:' + id, startRow, turnIndex);
      if (isQuestionCall(call)) {
        const questions = allowQuestions ? questionsOf(call) : null;
        const openKey = prefix + 'qo:' + id;
        const openMs = st.gateOpenMs.get(openKey) ?? questionOpenMs(call, step, live);
        row('qo:' + id, { abs_ms: openMs, kind: 'gate_open', gate_kind: 'question', ...(questions ? { questions } : {}), grok_unified_tool_call_id: id,
          ...(stated !== null ? {} : { grok_clock_source: 'observed' }) }, turnIndex);
        ops[ops.length - 1].gateOpen = openKey;
      }
      if (isTaskCall(call) && scope.children) {
        const child = scope.children.get(id);
        if (child) childOps(child, call, step, turnIndex, started);
      }
      const permission = live ? permissions.get(id) : null;
      if (permission) {
        const command = summarizeToolInput(toolInput(call)) || name;
        const openMs = observedAt(st, prefix + 'po:' + id);
        row('po:' + id, { abs_ms: openMs, kind: 'gate_open', gate_kind: 'permission', command, tool_name: name, grok_unified_tool_call_id: id,
          grok_clock_source: 'observed' }, turnIndex);
        ops[ops.length - 1].permissionOpen = { key: `${agentId || st.sid}:${id}`, openMs };
      }
    }

    // A call's end rows: a permission prompt answered, a question's answer, its tool_end and a TodoWrite's list.
    function toolEndOps(call, step, turnIndex, rid, live) {
      const id = call.tool_call_id;
      const name = toolDisplayName(call);
      const facts = extras.results.get(id);
      const permissionKey = `${agentId || st.sid}:${id}`;
      if (!(live && permissions.get(id)) && st.permissionOpen.has(permissionKey) && (live || step)) {
        // The prompt was answered (allowed, denied, or the call ended): its close is the time Orchestra saw it go.
        const at = observedAt(st, prefix + 'pa:' + id);
        row('pa:' + id, { abs_ms: at, kind: 'gate_answered', waited_ms: Math.max(0, at - st.permissionOpen.get(permissionKey)),
          grok_unified_tool_call_id: id, grok_clock_source: 'observed' }, turnIndex);
        ops[ops.length - 1].permissionClose = permissionKey;
      }
      if (!step || !finite(step.end)) return;
      if (isQuestionCall(call) && facts) {
        const openMs = st.gateOpenMs.get(prefix + 'qo:' + id) ?? questionOpenMs(call, step, live);
        const answers = allowQuestions ? answersOf(call, facts) : null;
        row('qa:' + id, { abs_ms: step.end, kind: 'gate_answered', waited_ms: finite(openMs) ? Math.max(0, step.end - openMs) : 0,
          ...(answers ? { answers } : {}), grok_unified_tool_call_id: id }, turnIndex);
      }
      const endRow = { abs_ms: step.end, kind: 'tool_end', name, detail: facts && typeof facts.result_text === 'string' ? clamp(facts.result_text, CAPS.detail) : '',
        grok_unified_tool_call_id: id };
      if (call.result_status === 'success') endRow.ok = true;
      else if (call.result_status === 'error') endRow.ok = false;
      row('te:' + id, endRow, turnIndex);
      if (!agentId && isTodoWriteCall(call) && call.result_status === 'success' && facts && facts.todos) {
        const turn = turns[turnIndex];
        if (facts.todos.length) {
          row('t:' + id, todoRow(facts.todos, { sid: st.sid, rid, userMessageId: turn && turn.user_message_id, writerId: id, atMs: step.end,
            sourceKey: st.binding, reader: 'grok-unified-todowrite-result' }), turnIndex);
          lastTodo = { items: facts.todos, rid, queryId: `${st.sid}:${rid}`, turnIndex };
        } else if (lastTodo && lastTodo.turnIndex === turnIndex) {
          row('tc:' + id, { abs_ms: step.end, kind: 'meta', native_todo_cleared: true, native_todo_source: GROK_TODO_SOURCE,
            native_todo_query_id: lastTodo.queryId }, turnIndex);
          lastTodo = null;
        }
      }
    }

    /**
     * One batch: the calls of one assistant message, which Grok started together (root 4 states one pending start for
     * them all). Its tool steps are contiguous but in the order the calls ended: Grok writes a step when its call ends,
     * and the next message only after all of them. Each call's start rows come in Grok's own order, the message's
     * tool-call parts (callOrder), then each call's end rows in the order the calls ended (the steps; calls still
     * running last). A lone call is its start rows, then its end rows. So calls started in the same millisecond keep
     * Grok's order whether a read saw them running (root 4) or only after their steps landed.
     */
    function batchOps(batch, turnIndex, rid) {
      const byStart = batch.length > 1 ? [...batch].sort((a, b) => callOrder.get(a.call.tool_call_id) - callOrder.get(b.call.tool_call_id)) : batch;
      for (const b of byStart) toolStartOps(b.call, b.step, turnIndex, b.live);
      for (const b of batch) toolEndOps(b.call, b.step, turnIndex, rid, b.live);
    }

    function childOps(child, call, step, turnIndex, taskStartMs) {
      const input = toolInput(call) || {};
      const type = typeof input.subagent_type === 'string' ? clamp(input.subagent_type, 120) : '';
      if (child.unreadable) {
        // Unreadable for good (missing, not a session, or failing past the bound): Unknown, never Done because time passed.
        if (!child.transient) {
          ops.push({ kind: 'observe', key: `${st.sid}:${child.childId}:ou`, turn: turnIndex,
            observation: { id: child.childId, name: type, type, abs_ms: finite(taskStartMs) ? taskStartMs : observedAt(st, `${st.sid}:${child.childId}:ou`),
              state: 'unknown' } });
        }
        return;
      }
      // The lane's name and type (its Task call's subagent_type), for a lane observed again in a later ring turn (execute).
      if (type) st.childLane.set(child.childId, { name: type, type });
      // This session's own record of the Task's run: its grok-task-ends side file, written when a foreground Task returns
      // (a background Task gets none, and a sub-agent's own session keeps no side files, so a nested lane has none).
      // Grok's duration_ms is the lane's reported duration, interval 'Task-invocation' (the run from its spawn: 210-457 ms
      // longer than the child's own turn in the captures), once the Task step has ended and only if it fits inside it.
      const end = (decoded.task_ends || []).find((e) => e.tool_call_id === call.tool_call_id);
      const taskEnd = end && step && finite(step.start) && finite(step.end) && Number.isSafeInteger(end.duration_ms) && end.duration_ms >= 0
        && end.duration_ms <= step.end - step.start + TASK_END_FIT_MS && Number.isSafeInteger(end.turns) && end.turns >= 1
        ? { duration_ms: end.duration_ms, turns: end.turns, at_ms: step.end } : null;
      // parentLaneId: the lane whose Task call spawned this one (null for a lane of the watched root).
      const sub = sessionOps(st, child.view, { agentId: child.childId, turnIndex, type, permissions: child.permissions,
        children: child.view.children, parentLaneId: agentId, taskEnd });
      for (const op of sub.ops) ops.push({ ...op, turn: turnIndex });
    }

    // A lane's own metadata row (lib/live_feed_service.js applyChildOwnMetadata): its own native record, the own turn it
    // belongs to (a reported duration stands only while that turn is the lane's newest) and its native clock. `row` adds
    // the lane's agent_id; the values ride under child_own_* keys only, so no other reader folds them.
    const ownRow = (record, turnRid, atMs, extra) => ({ abs_ms: atMs, kind: 'meta', child_own_thread_id: agentId,
      child_own_metadata_source: CHILD_OWN_SOURCE, child_own_metadata_record: record, child_own_turn: turnRid,
      child_own_metadata_stated_at: iso(atMs), ...extra });

    // A lane's own rows at the end of one of its own turns: the context reading of its own root 5 while that turn is its
    // newest (dated at the session's own write, meta.json updatedAtMs; a changed reading adds a row), and the Task's
    // reported duration on the own turn the Task's run ended in (task-end `turns`: 1 in every capture).
    function ownEndRows(turn, i, turnIndex) {
      const rid = turn.request_id;
      const ctx = decoded.context;
      if (ctx && i === turns.length - 1) {
        const at = finite(decoded.updated_ms) && decoded.updated_ms >= turn.ended_ms ? decoded.updated_ms : turn.ended_ms;
        row(`cx:${rid}:${ctx.used}:${ctx.max}`, ownRow('root.5', rid, at, { child_own_usage: { context_used_tokens: ctx.used,
          context_window_tokens: ctx.max, source: CONTEXT_SOURCE, stated_at: iso(at) } }), turnIndex);
      }
      const end = scope.taskEnd;
      if (end && turn.status === 'done' && i === end.turns - 1) {
        row('rd:' + rid, ownRow('grok-task-ends', rid, end.at_ms, { reported_turn_duration_ms: end.duration_ms,
          reported_turn_duration_source: 'native-own-child-reported-turn-duration',
          reported_turn_duration_semantics: 'native-reported-turn-interval',
          reported_turn_duration_provenance: { source: CHILD_OWN_SOURCE, native_record: 'grok-task-ends', interval: 'Task-invocation',
            child_thread_id: agentId, child_turn_id: rid, stated_at: iso(end.at_ms) } }), turnIndex);
      }
    }

    for (let i = first; i < turns.length; i++) {
      const turn = turns[i];
      const walk = extras.turns[i];
      const turnIndex = agentId ? scope.turnIndex : i;
      if (turn.unreadable || !turn.request_id || !walk || walk.request_id !== turn.request_id) { gap = true; break; }
      const rid = turn.request_id;
      const atMs = finite(turn.user_message_ms) ? turn.user_message_ms : finite(turn.started_ms) ? turn.started_ms : null;
      carry = levelOf(turn, carry);
      // A lane's own records are dated at its own turn's start, else its session's creation.
      const ownAt = finite(atMs) ? atMs : finite(decoded.created_ms) ? decoded.created_ms : null;
      if (agentId && i === 0) {
        observe('ow:' + rid, { name: scope.type || '', type: scope.type || '', abs_ms: atMs ?? decoded.created_ms ?? now(), state: 'working',
          ...(finite(decoded.created_ms) ? { native_spawn_ms: decoded.created_ms } : {}) }, turnIndex);
      }
      const prompt = promptRow(turn, decoded, agentId, atMs);
      if (prompt) row('p:' + rid, prompt, turnIndex);
      else if (!agentId) ops.push({ kind: 'boundary', key: prefix + 'b:' + rid, turn: turnIndex, abs_ms: atMs ?? 0 });
      const level = carry.model || carry.effort ? carry : { model: decoded.model, effort: decoded.effort };
      const meta = { abs_ms: atMs, kind: 'meta' };
      if (level.model) meta.model = level.model;
      if (level.effort && (!agentId || turn.effort)) meta.effort = level.effort;
      if (!agentId && decoded.cwd) meta.cwd = decoded.cwd;
      if (!finite(atMs)) delete meta.abs_ms;
      if (meta.model || meta.effort || meta.cwd) row('m:' + rid, meta, turnIndex);
      if (agentId && finite(ownAt)) {
        // A nested lane's own link to the lane that spawned it: its first user message id "subagent-task-<that lane's Task
        // call id>" (root 38, the decoder's subagent_parent_tool_call_id; readChildren admits it only for that call).
        if (i === 0 && scope.parentLaneId) {
          row('pl:' + rid, ownRow('subagent-task-link', rid, ownAt, { child_own_parent_thread_id: scope.parentLaneId }), turnIndex);
        }
        // A lane's own folder: its own meta.json workspacePaths[0], stated for each own turn.
        if (typeof decoded.cwd === 'string' && decoded.cwd.startsWith('/')) {
          row('cw:' + rid, ownRow('meta.json', rid, ownAt, { child_own_cwd: decoded.cwd }), turnIndex);
        }
      }
      // Tool calls are served by batch (batchOps): the calls of one assistant message. A batch is served once its message
      // can have no other call in the read: at the next text or thinking step, or at the end of the turn's steps.
      let batch = [];
      let batchKey = null;
      const keyOf = (call) => (extras.batches.has(call.tool_call_id) ? extras.batches.get(call.tool_call_id) : `call:${call.tool_call_id}`);
      const add = (call, step, live) => {
        const key = keyOf(call);
        if (batch.length && key !== batchKey) { batchOps(batch, turnIndex, rid); batch = []; }
        batchKey = key;
        batch.push({ call, step, live });
      };
      let stepGap = false;
      for (const step of walk.steps) {
        if (step.kind === 'tool') {
          const call = calls.get(step.tool_call_id);
          // A step whose message a partial read did not hold stops here; on a whole read the store names no such call.
          if (!call && !view.whole) { stepGap = true; break; }
          // A step without its end is a call still running (AskQuestion's step is written when the question is shown):
          // read like the running calls below (its permission prompt live), at its own place in the turn.
          if (call) add(call, step, !finite(step.end));
          continue;
        }
        if (batch.length) { batchOps(batch, turnIndex, rid); batch = []; }
        const text = typeof step.text === 'string' ? clampBlock(step.text, CAPS.noteText) : '';
        const at = finite(step.end) ? step.end : finite(step.start) ? step.start : atMs;
        if (text) row('n:' + step.id, { ...(finite(at) ? { abs_ms: at } : {}), kind: 'note', text }, turnIndex);
      }
      // A gap also withholds the batch it cut: a call the read did not hold may come before the others in Grok's order.
      if (stepGap || !walk.complete) { gap = true; break; }
      // Running calls: written to the turn only when they end; until then only the message being written (root 4) or a
      // committed call without its step names them. They join the batch of their message's calls that ended.
      const running = i === turns.length - 1 && turn.status === 'running'
        ? (decoded.tool_calls || []).filter((call) => !stepped.has(call.tool_call_id) && call.request_id === rid) : [];
      // A retained-history read (history() below) leaves the turn's running calls to the live read (they may have only an
      // observed start, and their gates are read live), and with them their batch: a running call may have started before
      // the calls of its message that ended.
      if (!scope.history) for (const call of running) add(call, null, true);
      else if (batch.length && running.some((call) => keyOf(call) === batchKey)) batch = [];
      if (batch.length) batchOps(batch, turnIndex, rid);
      if (turn.status === 'done' && finite(turn.ended_ms)) {
        row('s:' + rid, { abs_ms: turn.ended_ms, kind: 'stop', text: clampBlock(turn.final_text || '', CAPS.stopText) }, turnIndex);
        if (agentId) observe('od:' + rid, { abs_ms: turn.ended_ms, state: 'done' }, turnIndex);
      } else if (turn.status === 'cancelled' && finite(turn.ended_ms)) {
        if (agentId) observe('oc:' + rid, { abs_ms: turn.ended_ms, state: 'cancelled' }, turnIndex);
        else ops.push({ kind: 'cancel', key: prefix + 'c:' + rid, turn: turnIndex, at_ms: turn.ended_ms,
          ...(turn.stop_reason ? { reason: turn.stop_reason } : {}) });
      }
      if (agentId && (turn.status === 'done' || turn.status === 'cancelled') && finite(turn.ended_ms)) ownEndRows(turn, i, turnIndex);
    }
    // Root 3 is the current list. When the session's newest successful TodoWrite result does not state it, root 3
    // does, at its own clock, in the turn it was changed in (only the latest turn: an older change was served then).
    if (!agentId && !gap && view.whole && turns.length) {
      const todos = Array.isArray(decoded.todos) ? decoded.todos.map((t) => ({ id: t.id, content: t.content, status: t.status })) : [];
      const updated = (decoded.todos || []).map((t) => t.updated_ms).filter(finite);
      let newest = null;
      for (const t of extras.turns) for (const s of (t && t.steps) || []) {
        const call = s.kind === 'tool' ? calls.get(s.tool_call_id) : null;
        const facts = call && isTodoWriteCall(call) && call.result_status === 'success' ? extras.results.get(call.tool_call_id) : null;
        if (facts && facts.todos) newest = facts.todos;
      }
      const hash = todos.length ? sha256(JSON.stringify(todos)) : '';
      const same = (a, b) => JSON.stringify([...a].sort((x, y) => (x.id < y.id ? -1 : 1))) === JSON.stringify([...b].sort((x, y) => (x.id < y.id ? -1 : 1)));
      const last = turns.length - 1;
      const lastStart = finite(turns[last].user_message_ms) ? turns[last].user_message_ms : turns[last].started_ms;
      if (todos.length && updated.length && (!newest || !same(newest, todos))
        && (!finite(lastStart) || Math.max(...updated) >= lastStart)) {
        row('t3:' + hash, todoRow(todos, { sid: st.sid, rid: turns[last].request_id, userMessageId: turns[last].user_message_id, writerId: null,
          atMs: Math.max(...updated), sourceKey: st.binding, reader: 'grok-unified-root-todos' }), last);
      }
    }
    return { ops, gap };
  }

  // ------------------------------------------------------------------ apply

  function seedFromRing(st) {
    try {
      const clocks = ring.ensure(st.id).event_abs_ms;
      for (const row of ring.threadSnapshot(st.id).events) {
        const key = row && row[KEY_FIELD];
        if (typeof key === 'string' && key.startsWith(`${st.sid}:`)) st.served.add(key);
        // A question gate the ring already holds (retained history, a restarted reader) keeps the open it was served
        // with (the ring keeps each row's clock by its seq): its answer's wait runs from there.
        const openMs = typeof key === 'string' && key.startsWith(`${st.sid}:`) && row.kind === 'gate_open' && row.gate_kind === 'question'
          && clocks ? clocks.get(row.seq) : undefined;
        if (finite(openMs)) st.gateOpenMs.set(key, openMs);
      }
    } catch { /* an unreadable ring seeds nothing */ }
  }

  /** The turn index a cold read starts at: the ring's current turn, or the last coldTurns turns of a fresh ring. */
  function coldStart(st, turns) {
    const entry = ring.ensure(st.id);
    const prompt = entry.turn_prompt && !entry.turn_prompt.agent_id ? entry.turn_prompt : null;
    if (!prompt) return Math.max(0, turns.length - coldTurns);
    const key = prompt[KEY_FIELD];
    const own = typeof key === 'string' && key.startsWith(`${st.sid}:p:`) ? turns.findIndex((t) => `${st.sid}:p:${t.request_id}` === key) : -1;
    if (own >= 0) return own;
    // Another source's (or a rewritten session's) current prompt: never serve an earlier turn into it.
    const atMs = entry.event_abs_ms && entry.event_abs_ms.get(prompt.seq);
    if (!finite(atMs)) return turns.length;
    const next = turns.findIndex((t) => (finite(t.user_message_ms) ? t.user_message_ms : t.started_ms) >= atMs);
    return next < 0 ? turns.length : next;
  }

  function markServed(st, key) {
    st.served.add(key);
    st.observed.delete(key); // an observed clock only matters until its row is served
    if (st.served.size > MAX_SERVED_KEYS) st.served.delete(st.served.values().next().value);
  }

  function execute(st, ops) {
    const id = st.id;
    let batch = [];
    let appended = 0;
    const flush = () => {
      if (!batch.length) return;
      try { appended += ring.append(id, batch) || 0; } catch { /* the ring keeps what it took */ }
      batch = [];
    };
    for (const op of ops) {
      if (op.kind === 'row') {
        const r = op.row;
        if (r.kind === 'prompt' && !r.agent_id) { flush(); batch.push(r); flush(); }
        else {
          // A lane appended in a later ring turn than its last observation (a child outliving its parent turn) is
          // observed again in this turn before its rows, as the ring resets lanes at each primary prompt. It keeps the
          // name and type it was first served with (a reset lane observed without them read "Subagent 1": live capture
          // 2026-12-04, d5 background-sub-agent, the helper's wake turn after the root's own wake turn began).
          if (r.agent_id && st.childTurn.has(r.agent_id) && st.childTurn.get(r.agent_id) !== ring.ensure(id).turn_id) {
            flush();
            const lane = st.childLane.get(r.agent_id);
            ring.observeSubagent(id, { id: r.agent_id, ...(lane ? { name: lane.name, type: lane.type } : {}), state: 'working',
              ...(finite(r.abs_ms) ? { abs_ms: r.abs_ms } : {}) });
            st.childTurn.set(r.agent_id, ring.ensure(id).turn_id);
          }
          batch.push(r);
        }
        if (op.gateOpen && finite(r.abs_ms)) st.gateOpenMs.set(op.gateOpen, r.abs_ms);
        if (op.permissionOpen) st.permissionOpen.set(op.permissionOpen.key, op.permissionOpen.openMs);
        if (op.permissionClose) st.permissionOpen.delete(op.permissionClose);
      } else if (op.kind === 'observe') {
        flush();
        try {
          // A lane the ring already holds with a newer observation (a restarted reader re-reading this turn) is not
          // taken back to an older state.
          const lane = typeof ring.subagentSnapshot === 'function' ? ring.subagentSnapshot(id).find((l) => l.id === op.observation.id) : null;
          const stale = lane && finite(op.observation.abs_ms) && finite(lane.last_ms) && lane.last_ms > op.observation.abs_ms;
          if (!stale) ring.observeSubagent(id, op.observation);
        } catch { /* fail safe */ }
        st.childTurn.set(op.observation.id, ring.ensure(id).turn_id);
      } else if (op.kind === 'boundary') {
        flush();
        try { if (typeof ring.beginTurn === 'function') ring.beginTurn(id, op.abs_ms); } catch { /* fail safe */ }
      } else if (op.kind === 'cancel') {
        flush();
        markCancelledTurn(ring, id, { at_ms: op.at_ms, source: CANCEL_SOURCE, reason: op.reason });
      }
      markServed(st, op.key);
    }
    flush();
    return appended;
  }

  // ------------------------------------------------------------------ usage + background census

  // The latest turn's counts are one turn's own: the newest root turn whose Done this feed has served (its stop row, so a
  // turn still running or held for a re-arm never lends its counts to the turn on the card). Its 1000.3 block states them;
  // a turn Grok writes no 1000 block for (a background wake turn: Grok writes one only for a typed turn) states them in
  // usage.json, in the row whose turnId is the turn's request id (the 38 turns of the captures of 2026-12-04 that state
  // both agree). Dated at that turn's own end. A served turn that states neither yet serves no counts, never an older
  // turn's (advanceUsage drops the group with the next context reading).
  function recordUsage(st, wt, decoded) {
    const usage = {};
    if (decoded.context) {
      usage.context_used_tokens = decoded.context.used;
      usage.context_window_tokens = decoded.context.max;
    }
    const done = [...(decoded.turns || [])].reverse().find((t) => t.status === 'done' && finite(t.ended_ms)
      && st.served.has(`${st.sid}:s:${t.request_id}`));
    const row = done && !done.tokens ? ((decoded.usage && decoded.usage.turns) || []).find((u) => u.turn_id === done.request_id) : null;
    const counts = done && done.tokens ? { input: done.tokens.input, output: done.tokens.output, cache_read: done.tokens.cache_read }
      : row ? { input: row.inputTokens, output: row.outputTokens, cache_read: row.cachedReadTokens } : null;
    if (counts) {
      if (Number.isSafeInteger(counts.input)) usage.input_tokens = counts.input;
      if (Number.isSafeInteger(counts.output)) usage.output_tokens = counts.output;
      if (Number.isSafeInteger(counts.cache_read)) usage.cache_read_input_tokens = counts.cache_read;
      if (usage.input_tokens != null || usage.output_tokens != null) usage.turn_tokens_stated_at = iso(done.ended_ms);
    }
    if (!Object.keys(usage).length) return;
    usage.source = CONTEXT_SOURCE;
    if (finite(decoded.updated_ms)) usage.stated_at = iso(decoded.updated_ms);
    const key = JSON.stringify(usage);
    if (key === st.statsKey) return;
    try { if (recordTaskStats(ring, st.id, wt, { usage })) st.statsKey = key; } catch { /* a usage reading never breaks the feed */ }
  }

  function backgroundJobs(view, ownerChildId, out) {
    const steps = new Map();
    for (const t of view.extras.turns) if (t) for (const s of t.steps) if (s.kind === 'tool') steps.set(s.tool_call_id, s);
    const calls = new Map((view.decoded.tool_calls || []).map((c) => [c.tool_call_id, c]));
    for (const b of view.decoded.background_tasks || []) {
      const call = calls.get(b.tool_call_id);
      const input = call ? toolInput(call) || {} : {};
      const step = steps.get(b.tool_call_id);
      const facts = view.extras.results.get(b.tool_call_id) || {};
      out.push({ id: Number.isSafeInteger(b.shell_id) ? String(b.shell_id) : b.tool_call_id, call_id: b.tool_call_id,
        shell_id: Number.isSafeInteger(b.shell_id) ? b.shell_id : null, conversation_id: view.sid,
        command: typeof input.command === 'string' ? input.command : '', description: b.description || '', cwd: facts.cwd || '',
        started_ms: step && finite(step.start) ? step.start : b.completion && finite(b.completion.started_ms) ? b.completion.started_ms : null,
        handoff_ms: step && finite(step.end) ? step.end : null, ended_ms: b.completion && finite(b.completion.completed_ms) ? b.completion.completed_ms : null,
        pid: facts.pid || null, owning_child_id: ownerChildId });
    }
    for (const entry of (view.children || new Map()).values()) if (entry.view) backgroundJobs(entry.view, entry.childId, out);
  }

  /**
   * Jobs the daemon logged as exited (agent.background_shell_exited {conversation_id, tool_call_id, shell_id, exit_code}),
   * keyed by the conversation, launch call and shell id the line names, each with the instant Orchestra first read its
   * line (the line carries no date, often no clock). Kept once read, as the event window drops old lines: a job whose
   * exit was read never reopens.
   */
  const exitKey = (conversationId, callId, shellId) => JSON.stringify([conversationId, callId, shellId]);
  function noteLoggedExits(st) {
    const exits = st.census.exits;
    for (const e of st.daemonEvents) {
      if (!e || e.kind !== 'background_shell_exited' || typeof e.conversation_id !== 'string' || typeof e.tool_call_id !== 'string'
        || !e.tool_call_id || !Number.isSafeInteger(e.shell_id)) continue;
      const key = exitKey(e.conversation_id, e.tool_call_id, e.shell_id);
      if (exits.has(key)) continue;
      exits.set(key, { exit_code: Number.isInteger(e.exit_code) ? e.exit_code : null, observed_ms: now() });
      while (exits.size > MAX_LOGGED_EXITS) exits.delete(exits.keys().next().value);
    }
  }

  async function updateCensus(st, rootView, isCurrent) {
    const jobs = [];
    backgroundJobs(rootView, null, jobs);
    const at = now();
    const census = st.census;
    // A job's own exit line (same launch call and shell id, naming its own conversation or the watched root; which one a
    // sub-agent's line names is unmeasured) ends it at that line's first read. Root 1000 can be written only when the
    // turn ends (live capture 2026-12-04, d4-monitor: the job exited at 90.9 s, its entry was written at 111.7 s and the
    // job was served running until then); once written, its completedMs stays the job's exact end.
    noteLoggedExits(st);
    for (const job of jobs) {
      if (job.shell_id === null) continue;
      const exit = census.exits.get(exitKey(job.conversation_id, job.call_id, job.shell_id)) || census.exits.get(exitKey(st.sid, job.call_id, job.shell_id));
      if (exit) job.exit = exit;
    }
    const open = jobs.filter((j) => j.ended_ms == null && !j.exit);
    if (open.length && (at - census.probeAt >= PRODUCER_CHECK_MS || at < census.probeAt || open.some((j) => !census.probe.has(j.call_id)))) {
      census.probeAt = at;
      const pids = [...new Set(open.map((j) => j.pid).filter(Boolean))];
      let starts = new Map();
      if (pids.length) { try { starts = await readStartTimes(pids); } catch { starts = null; } }
      if (!isCurrent()) return;
      for (const job of open) {
        const key = job.call_id;
        if (!job.pid) { census.probe.set(key, { status: 'unavailable', at }); continue; }
        if (!starts) { census.probe.set(key, { status: 'unavailable', at }); continue; }
        const start = starts.get(job.pid);
        const inWindow = finite(start) && finite(job.started_ms) && finite(job.handoff_ms)
          && start >= job.started_ms - LAUNCH_WINDOW_SLACK_MS && start <= job.handoff_ms + LAUNCH_WINDOW_SLACK_MS;
        // Alive inside its launch window: its own process runs. Gone, or a reused pid: the job's process ended.
        census.probe.set(key, inWindow ? { status: 'available', at, confirmed: true } : { status: 'historical', at });
      }
    }
    const tasks = [];
    const ended = [];
    for (const job of jobs) {
      const base = { id: job.id, kind: 'shell', command: job.command, description: job.description, cwd: job.cwd, ...census.identity,
        ...(job.owning_child_id ? { owning_child_id: job.owning_child_id } : {}), source: GROK_BACKGROUND_SOURCE, native_source: SOURCE,
        launch_call_id: job.call_id, launch_sha256: sha256(job.call_id) };
      if (job.ended_ms != null) { ended.push({ ...base, started_ms: job.started_ms, ended_ms: job.ended_ms, status: 'ended', ended_by: 'store' }); continue; }
      if (job.exit) {
        ended.push({ ...base, started_ms: job.started_ms, ended_ms: job.exit.observed_ms, status: 'ended', ended_by: 'exit', exit_code: job.exit.exit_code });
        continue;
      }
      const probe = census.probe.get(job.call_id);
      const confirmed = !!(probe && probe.confirmed);
      tasks.push({ ...base, started_ms: finite(job.started_ms) ? job.started_ms : observedAt(st, `${st.sid}:bg:${job.call_id}`), observed_ms: at,
        confirmed_ms: confirmed ? probe.at : null, roster_status: 'running', source_status: probe ? probe.status : 'unavailable',
        observation_state: confirmed ? 'confirmed_running' : 'last_observed', confirmed_running: confirmed, producer_confirmed: confirmed });
    }
    for (const key of [...census.probe.keys()]) if (!open.some((j) => j.call_id === key)) census.probe.delete(key);
    census.tasks = tasks;
    census.ended = ended.slice(-1000);
    census.status = tasks.every((t) => t.confirmed_running || t.source_status === 'historical') ? 'available' : 'unavailable';
    census.statusAt = at;
    recordCensusInputs(st, jobs, at);
  }

  // What one census refresh read, for the production trace: per job its launch call (hashed), shell id, owner, the
  // store's own clocks (step start, the isBackground hand-off, the root 1000 end), whether its result named a pid and
  // the last pid-start probe; plus the census status. No command, description, folder or pid. Only on change.
  function recordCensusInputs(st, jobs, at) {
    if (!recordingObserver) return;
    const census = st.census;
    const inputs = {
      session_id: st.sid,
      status: census.status,
      jobs: jobs.map((j) => {
        const probe = census.probe.get(j.call_id);
        return { id: j.id, launch_sha256: sha256(j.call_id), ...(j.owning_child_id ? { owning_child_id: j.owning_child_id } : {}),
          started_ms: finite(j.started_ms) ? j.started_ms : null, handoff_ms: finite(j.handoff_ms) ? j.handoff_ms : null,
          ended_ms: finite(j.ended_ms) ? j.ended_ms : null, ...(j.exit ? { exit_observed_ms: j.exit.observed_ms } : {}), pid_stated: !!j.pid,
          probe: probe ? { status: probe.status, confirmed: probe.confirmed === true, at_ms: probe.at } : null };
      }),
    };
    const key = JSON.stringify(inputs);
    if (key === census.recordedKey) return;
    census.recordedKey = key;
    try {
      recordingObserver('background-native-source', { task_id: st.id, source_kind: SOURCE, observed_at_ms: at, ...inputs });
    } catch { /* recording never changes the feed */ }
  }

  // ------------------------------------------------------------------ one poll

  async function readAndAppend(st) {
    const wt = { ...st.wt };
    const isCurrent = () => enabled() && byTask.get(st.id) === st && bindingKey(st.wt) === st.binding
      && ring.ensure(st.id) === st.ringEntry;
    if (!isCurrent()) return null;
    const root = readView(st, st.sid);
    if (!root.ok) {
      // The census keeps its last jobs, stated as unconfirmed: the source did not answer this tick.
      st.census.status = 'unavailable';
      st.census.statusAt = now();
      return { appended: 0, read: root.refused ? 'refused' : 'unavailable' };
    }
    const view = root.view;
    readDaemon(st);
    const ctx = {};
    view.children = readChildren(st, view, 0, ctx);
    pruneViews(st, view, ctx);
    // Permission gates per conversation (the root and every child), from the daemon log.
    view.permissions = pendingPermissions(st, view);
    const attach = (children) => {
      for (const entry of children.values()) {
        if (!entry.view) continue;
        entry.permissions = pendingPermissions(st, entry.view);
        attach(entry.view.children || new Map());
      }
    };
    attach(view.children);
    // A cold read needs the whole tree readable: a torn child serves nothing new this tick.
    const torn = (children) => [...children.values()].some((e) => (e.unreadable && e.transient) || (e.view && torn(e.view.children || new Map())));
    if (st.cold && (ctx.torn || torn(view.children))) return { appended: 0, read: 'child-unavailable' };
    if (!isCurrent()) return null;

    const turns = view.decoded.turns || [];
    if (st.cold) {
      seedFromRing(st);
      st.turnFloor = coldStart(st, turns);
    }
    let { ops } = sessionOps(st, view, { permissions: view.permissions, children: view.children });
    ops = ops.filter((op) => op.turn >= st.turnFloor && !st.served.has(op.key));
    // While the feed serves a finished binding, a newer native turn waits until the watch re-arms on it (the 1.x rule:
    // otherwise the new turn would be served with the previous turn's Done); earlier rows still land.
    // A newer turn the store states ended no later than the Done the binding finished at is that Done's own turn and
    // is served: the 2.0.9 store writes a short turn only at its end, so the tracker can read it ended (and serve its
    // Done) before the feed's next read, and no re-arm follows a Done that already covers it (live capture
    // 2026-12-04, c5r sub-agent-parent-early-done: the root's 2.5 s wake turn after its background sub-agent was never
    // served and the feed stayed on turn 1). A running turn, or one that ended after the Done, still waits.
    if (st.finished) {
      const entry = ring.ensure(st.id);
      const current = entry.turn_prompt && !entry.turn_prompt.agent_id ? entry.event_abs_ms.get(entry.turn_prompt.seq) : null;
      if (finite(current) && current > 0) {
        const at = (op) => (op.kind === 'boundary' ? op.abs_ms : op.row.abs_ms);
        const covered = (op) => {
          const turn = turns[op.turn];
          return finite(st.finishedAtMs) && !!turn && (turn.status === 'done' || turn.status === 'cancelled')
            && finite(turn.ended_ms) && turn.ended_ms <= st.finishedAtMs;
        };
        const next = ops.findIndex((op) => (op.kind === 'boundary' || (op.kind === 'row' && op.row.kind === 'prompt' && !op.row.agent_id))
          && finite(at(op)) && at(op) > current && !covered(op));
        if (next >= 0) ops = ops.slice(0, next);
      }
    }
    const appended = ops.length ? execute(st, ops) : 0;
    st.cold = false;
    recordUsage(st, wt, view.decoded);
    await updateCensus(st, view, isCurrent);
    return { appended };
  }

  // ------------------------------------------------------------------ seam

  function stateFor(taskId, wt) {
    const st = byTask.get(String(taskId || ''));
    return st && wt && st.sid === wt.session_id && st.dir === unifiedWatchDir(wt, grokHome) ? st : null;
  }

  /** Poll-guarded read for one task; resolves null for a watch this adapter does not claim. */
  function prime(taskId, wt, task = null) {
    const id = String(taskId || '');
    const dir = enabled() ? unifiedWatchDir(wt, grokHome) : '';
    if (!dir) { drop(id); return Promise.resolve(null); }
    const ringEntry = ring.ensure(id);
    let st = byTask.get(id);
    // The same native session in the same ring entry keeps its state across re-stamped bindings (a gate resume or a
    // re-arm changes linked_at only); anything else starts a cold read that seeds from the ring.
    if (!st || st.sid !== wt.session_id || st.dir !== dir || st.ringEntry !== ringEntry) {
      st = freshState(id, wt, dir, ringEntry);
      st.read = wrapShortTtlMemo(() => readAndAppend(st), debounceMs);
      byTask.set(id, st);
    }
    st.wt = wt;
    st.binding = bindingKey(wt);
    st.finished = !!task && typeof task === 'object' && wt === task.completed_watch_tracking;
    // The Done the finished binding was served at (a paused gate or a cancel states none here): the newest turn end it
    // covers (readAndAppend).
    const finish = st.finished && task.watch_finished && typeof task.watch_finished === 'object' && task.watch_finished.needs_input !== true
      ? Date.parse(task.watch_finished.at) : NaN;
    st.finishedAtMs = finite(finish) ? finish : null;
    return st.read().catch(() => null);
  }

  /** Generic tailAdapters seam entry: sync fire-and-forget, never throws. */
  function pump(taskId, wt, nowMs, task) {
    try { prime(taskId, wt, task); } catch { /* an adapter can never break a task's feed */ }
  }

  /**
   * The retained history of a watch this adapter claims, for lib/live_feed_provider_history_loader.js: the rows this
   * feed builds for the watched session's own turns, by the live read's own builder (sessionOps) over one read of its
   * store, from the turn a cold read of a fresh ring starts at (the last coldTurns turns), in native order and with no
   * ring: [{ kind: 'row', row } | { kind: 'boundary', abs_ms } (a turn whose prompt cannot be read) | { kind: 'cancel',
   * at_ms, source, reason? } (a turn the store ended cancelled, with the vendor's stop reason when it states one)].
   * The live read keeps what it alone can state: the running calls of a turn still running (an observed start, gates
   * read live) with the calls their message started beside them, and the sub-agent rows with their lane observations.
   * Every row carries its grok_unified_key, so the live read never serves a row of the history twice. `complete` is
   * false when a blob the read did not hold ended the rows early (a prefix in native order, as the live read serves).
   * null when the watch is not claimed, the feed is off, or the store cannot be read.
   */
  function history(wt) {
    const dir = enabled() ? unifiedWatchDir(wt, grokHome) : '';
    if (!dir) return null;
    const st = freshState('', wt, dir, null);
    const root = readView(st, st.sid);
    if (!root.ok) return null;
    st.turnFloor = Math.max(0, (root.view.decoded.turns || []).length - coldTurns);
    const { ops, gap } = sessionOps(st, root.view, { history: true });
    const out = [];
    for (const op of ops) {
      if (op.kind === 'row') out.push({ kind: 'row', row: op.row });
      else if (op.kind === 'boundary') out.push({ kind: 'boundary', abs_ms: op.abs_ms });
      else if (op.kind === 'cancel') {
        out.push({ kind: 'cancel', at_ms: op.at_ms, source: CANCEL_SOURCE, ...(op.reason ? { reason: op.reason } : {}) });
      }
    }
    return { ops: out, complete: !gap && root.view.whole === true };
  }

  function drop(taskId) { byTask.delete(String(taskId || '')); }

  /** Background jobs of a claimed watch, in the census shape lib/grok_background_tasks.js serves (source grok-updates). */
  function grokBackgroundTasks(taskId, wt) {
    const st = stateFor(taskId, wt);
    return st ? snapshotGrokBackgroundTasks({ identity: st.census.identity, tasks: st.census.tasks, ended: st.census.ended }, now()) : [];
  }

  function grokBackgroundSourceStatus(taskId, wt) {
    const st = stateFor(taskId, wt);
    if (!st) return 'unavailable';
    if (st.census.status === 'pending') return 'pending';
    const at = now();
    return finite(st.census.statusAt) && at >= st.census.statusAt && at - st.census.statusAt <= BACKGROUND_FRESHNESS_MS ? st.census.status : 'unavailable';
  }

  return { prime, pump, drop, size: () => byTask.size, claims: (wt) => !!unifiedWatchDir(wt, grokHome), history,
    grokBackgroundTasks, grokBackgroundSourceStatus, _byTask: byTask };
}

// The history reader appends nothing: history() never reaches the ring.
const NO_RING = Object.freeze({ append() { throw new Error('the Grok unified history reader has no ring'); } });

/**
 * The retained-history reader of unified watches (lib/live_feed_provider_history_loader.js): the feed adapter's own
 * path guard, store read and row builder, with no ring. { claims(wt), history(wt) }; options as the adapter's
 * (grokHome or homeDir, readSnapshot, snapshotCache, enabled, contentAllowed).
 */
function createGrokUnifiedHistoryReader(opts = {}) {
  const adapter = createGrokUnifiedSessionTailAdapter({ ...opts, ring: NO_RING });
  return { claims: adapter.claims, history: adapter.history };
}

module.exports = {
  SOURCE,
  KEY_FIELD,
  CANCEL_SOURCE,
  CONTEXT_SOURCE,
  DEFAULT_POLL_DEBOUNCE_MS,
  COLD_TURNS,
  isGrokUnifiedWatch,
  unifiedFeedExtras,
  vouchedWakePrompt,
  createGrokUnifiedSessionTailAdapter,
  createGrokUnifiedHistoryReader,
};
