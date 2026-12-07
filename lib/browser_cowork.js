'use strict';

// The page projector's level rule (U10/U11), so the server re-checks a posted `stats` object with
// exactly the rule that produced it, and reads a raw cached event the same way.
const { projectEventStats, cleanLevel, sessionIdentity, cleanResponseWitness, eventEndpoint, rootTerminalState, questionContinuationContext, notificationContinuationContext, projectEvent, invalidAttribution, taskLifecycleFields, resumeTaskFields, cleanSessionTitle, titleOwner, nativeQueryId, pageChatId, cleanChatBinding, cleanChatTitle, nativeClockOrder, CHAT_TITLE_KIND, historyLoss, packetResearch, researchEnd, agentEffortFields, researchSupersedes, RESEARCH_STARTED, RESEARCH_UNREADABLE } = require('../extensions/chat-watch/cowork-watch-signals');
const { cleanCoworkContentRecord, boundedCoworkContent, MAX_CONTENT_EVENTS, matchesDesktopCoworkChildTool, richerFinalSource } = require('./cowork_content_feed');
const coworkItems = require('./browser_cowork_displayed_items');

// Claude Cowork's browser task is an opaque, case-sensitive cse identity. Worker
// session UUIDs and chat UUIDs are different identities and never replace it.
const MAX_EVENTS = 5000;
const MAX_BATCH = 500;
// A bound page's history loss (cowork-watch-signals.js historyLoss) as its row states it.
const HISTORY_LOSS_ERRORS = Object.freeze({
  history_ceiling: 'Native Cowork history is beyond the 5,000-record read ceiling',
  history_inconsistent: 'Native Cowork history pages do not join into one contiguous history',
  history_request_cap: 'Native Cowork history needs more than ten page requests to read whole',
});
// The page's own loss statement for a post's metadata (cowork-chat-main.js: no records, no level, title or content; the
// page, its binding and its consent as the post stated them), which the store handles exactly as the page's.
const LOSS_STATEMENT_KEYS = ['tab_id', 'provider', 'session_id', 'url', 'title', 'history', 'chat_binding', 'body_consent', 'body_source_epoch',
  'stream_optin', 'extension_version'];
const lossStatement = (metadata, code) => ({ ...Object.fromEntries(LOSS_STATEMENT_KEYS.filter(key => Object.hasOwn(metadata, key))
  .map(key => [key, metadata[key]])), source_available: false, source_error: code });
const id = value => typeof value === 'string' && value.length <= 200 ? value.trim() : '';
const attributionId = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(value) ? value : '';
const isCoworkSessionId = value => /^cse_[A-Za-z0-9]{1,160}$/.test(id(value));
function coworkSessionFromUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.hostname !== 'claude.ai') return '';
    const match = url.pathname.match(/^\/cowork\/(cse_[A-Za-z0-9]+)\/?$/);
    return match && isCoworkSessionId(match[1]) ? match[1] : '';
  } catch { return ''; }
}
// The workspace session a Cowork page shows: its own /cowork/<cse> route, or (merged transport, 2026-11-04) a
// /chat/<uuid> page bound to <cse> by the extension's page-observed binding (cowork-watch-signals.js
// cleanChatBinding: the page's own session read, conversation list or /cowork redirect). '' otherwise.
function coworkPageSession(url, binding) {
  const own = coworkSessionFromUrl(url);
  if (own) return own;
  const clean = cleanChatBinding(binding), chat = pageChatId(url);
  return clean && chat && clean.chat_id === chat && isCoworkSessionId(clean.session_id) ? clean.session_id : '';
}
// A bound watch's page: a /chat/<uuid> page that is not the Cowork route itself.
function boundChatUrl(url, conversationId, chatId) {
  const chat = pageChatId(url);
  return !!chat && isCoworkSessionId(conversationId) && typeof chatId === 'string' && chatId.toLowerCase() === chat;
}
function isBrowserCowork(value) {
  return value?.surface !== 'code' && (!value?.kind || value.kind === 'browser_chat') && value?.provider === 'claude'
    && isCoworkSessionId(value.conversation_id || value.session_id);
}

// Retain structural facts only, including when an authenticated caller sends a
// full envelope. Neither provider prose nor tool inputs belong in this store: of a call's input it keeps only a
// SendMessage's resumed task (resume_task_id) and an Agent call's own stated effort level (effort, or effort_refused when
// the stated value is no level word; cowork-watch-signals.js agentEffortFields), the child lane's child_effort source.
function structuralEvent(event, { coworkNotificationReport = false } = {}) {
  if (!event || !['client', 'worker'].includes(event.source)) return null;
  const sequence = String(event.sequence_num ?? '');
  if (!/^\d{1,20}$/.test(sequence) || !id(event.event_id)) return null;
  const p = event.payload;
  if (!p || typeof p !== 'object' || !id(p.type)) return null;
  const payload = { type: id(p.type), ...sessionIdentity(p, event.source === 'client' && p.type === 'user' && p.shouldQuery !== false) };
  if (invalidAttribution(p)) payload.invalid_attribution = true;
  const task = taskLifecycleFields(p);
  if (task) Object.assign(payload, task);
  const sharedKeys = task ? ['uuid', 'parent_tool_use_id', 'user_message_uuid']
    : ['uuid', 'parent_tool_use_id', 'user_message_uuid', 'subtype', 'terminal_reason', 'stop_reason', 'request_id'];
  for (const key of sharedKeys) {
    if (p[key] === null) payload[key] = null;
    else {
      const value = ['uuid', 'parent_tool_use_id', 'user_message_uuid', 'request_id'].includes(key)
        ? attributionId(p[key]) : id(p[key]);
      if (value) payload[key] = value;
    }
  }
  for (const key of task ? [] : ['shouldQuery', 'is_error']) {
    if (typeof p[key] === 'boolean') payload[key] = p[key];
  }
  if (p.type === 'result' && Object.hasOwn(p, 'terminal_origin')) {
    const value = attributionId(p.terminal_origin);
    if (value) payload.terminal_origin = value;
    else payload.invalid_attribution = true;
  }
  if (p.type === 'result' && Object.hasOwn(p, 'origin')) {
    const value = attributionId(p.origin?.kind);
    if (!value || payload.terminal_origin && payload.terminal_origin !== value) payload.invalid_attribution = true;
    else payload.terminal_origin = value;
  }
  if (Array.isArray(p.user_message_uuids)) payload.user_message_uuids = p.user_message_uuids.slice(0, 100).map(attributionId).filter(Boolean);
  const notificationProjection = projectEvent(event, { coworkNotificationReport });
  const finalIdentity = notificationProjection?.cowork_agent_final_identity;
  const progressIdentity = notificationProjection?.cowork_native_child_progress_identity;
  const rootProgressIdentity = notificationProjection?.cowork_native_progress_root_identity;
  if (p.type === 'queued_notification') {
    if (notificationProjection?.payload.notification) payload.notification = notificationProjection.payload.notification;
    else payload.invalid_attribution = true;
  }
  for (const field of ['terminal_origin_producer', 'terminal_origin_run_id', 'run_id', 'summary_is_report', 'cowork_child_end_task_id']) {
    if (Object.hasOwn(notificationProjection?.payload || {}, field)) payload[field] = notificationProjection.payload[field];
  }
  if (notificationProjection?.payload.invalid_attribution) payload.invalid_attribution = true;
  if (task) return { event_id: id(event.event_id), sequence_num: sequence,
    event_type: id(event.event_type), source: event.source, payload,
    ...(finalIdentity ? { cowork_agent_final_identity: finalIdentity } : {}),
    ...(progressIdentity ? { cowork_native_child_progress_identity: progressIdentity } : {}),
    ...(rootProgressIdentity ? { cowork_native_progress_root_identity: rootProgressIdentity } : {}),
    created_at: Number.isFinite(Date.parse(event.created_at)) ? event.created_at : '' };
  if (Array.isArray(p.message?.content)) {
    payload.message = { content: p.message.content.slice(0, 100).filter(b =>
      b && ['tool_use', 'tool_result'].includes(b.type)).map(b => ({
      type: b.type, ...(attributionId(b.id) ? { id: attributionId(b.id) } : {}),
      ...(id(b.name) ? { name: id(b.name) } : {}),
      ...(resumeTaskFields(b).resume_task_id ? { resume_task_id: resumeTaskFields(b).resume_task_id } : {}),
      ...agentEffortFields(b),
      ...(attributionId(b.tool_use_id) ? { tool_use_id: attributionId(b.tool_use_id) } : {}),
      ...(typeof b.is_error === 'boolean' ? { is_error: b.is_error } : {}),
      ...(notificationProjection?.payload.message?.content.find(x => x.type === 'tool_result' && x.tool_use_id === b.tool_use_id)?.notification_receipt
        ? { notification_receipt: notificationProjection.payload.message.content.find(x => x.type === 'tool_result' && x.tool_use_id === b.tool_use_id).notification_receipt } : {}),
    })) };
  }
  if (p.request && typeof p.request === 'object') {
    payload.request = {};
    for (const key of ['subtype', 'tool_name', 'tool_use_id']) {
      const value = key === 'tool_use_id' ? attributionId(p.request[key]) : id(p.request[key]);
      if (value) payload.request[key] = value;
    }
    if (typeof p.request.requires_user_interaction === 'boolean') {
      payload.request.requires_user_interaction = p.request.requires_user_interaction;
    }
    // A merged-transport turn handoff keeps the projector's identities (relayed message, its session, the chat).
    const handoff = notificationProjection?.payload.request;
    if (payload.request.subtype === 'turn_handoff' && handoff) for (const key of ['handoff_user_uuid', 'handoff_session_id', 'handoff_conversation_uuid'])
      if (typeof handoff[key] === 'string') payload.request[key] = handoff[key];
  }
  if (p.response && typeof p.response === 'object') {
    payload.response = { subtype: id(p.response.subtype),
      ...(attributionId(p.response.request_id) ? { request_id: p.response.request_id } : {}) };
    if (p.response.response && typeof p.response.response === 'object') {
      payload.response.response = { behavior: id(p.response.response.behavior),
        ...(attributionId(p.response.response.toolUseID) ? { toolUseID: p.response.response.toolUseID } : {}),
        tool_name: id(p.response.response.tool_name) };
    }
  }
  return { event_id: id(event.event_id), sequence_num: sequence,
    event_type: id(event.event_type), source: event.source, payload,
    ...(finalIdentity ? { cowork_agent_final_identity: finalIdentity } : {}),
    ...(progressIdentity ? { cowork_native_child_progress_identity: progressIdentity } : {}),
    ...(rootProgressIdentity ? { cowork_native_progress_root_identity: rootProgressIdentity } : {}),
    created_at: Number.isFinite(Date.parse(event.created_at)) ? event.created_at : '' };
}

/*
 * One native record, two projections (batch 9 re-review S3, 2026-11-16). Pages of different Chat Watch versions project the
 * same record differently: a newer projection states a member an older one leaves out (0.9.68 an Agent call's stated effort,
 * agentEffortFields; earlier a SendMessage's resume_task_id, a handback identity's handback). During an extension update a store
 * holding an older page's post of a record receives a newer page's (a tab reloaded without an Orchestra restart, or two tabs or
 * profiles on different builds), and until then refused it ("Conflicting Cowork event sequence"), with every later post whose
 * history overlap held the record, until it forgot the session.
 *
 * `restates(poorer, richer)`: every member the poorer states, the richer states with the same value (objects member by member,
 * arrays element by element at the same length, anything else equal). The store keeps the richer of two projections whichever
 * arrives first, so the retained record is always one some page posted, never a merge of two. Everything else still conflicts:
 * another native record at the sequence (its event id, source, event type, clock, payload type or uuid differs), a member both
 * state with different values, and two projections that each state a member the other leaves out (one reads a call's effort,
 * the other refuses it). A projection change that drops a member or changes a value (a refusal a later version lifts) is no
 * richer statement: its re-posts keep the older record, or conflict, until the store forgets the session (the install order in
 * docs/SignalSessionRunbook/claude-cowork-browser.md).
 */
function restates(poorer, richer) {
  if (poorer === richer) return true;
  if (Array.isArray(poorer)) return Array.isArray(richer) && poorer.length === richer.length && poorer.every((value, i) => restates(value, richer[i]));
  if (!poorer || typeof poorer !== 'object' || !richer || typeof richer !== 'object' || Array.isArray(richer)) return false;
  return Object.keys(poorer).every(key => Object.hasOwn(richer, key) && restates(poorer[key], richer[key]));
}
const NATIVE_RECORD_KEYS = ['event_id', 'sequence_num', 'source', 'event_type', 'created_at'];
function sameNativeRecord(a, b) {
  const pa = a?.payload, pb = b?.payload;
  return !!pa && !!pb && NATIVE_RECORD_KEYS.every(key => Object.hasOwn(a, key) === Object.hasOwn(b, key) && a[key] === b[key])
    && pa.type === pb.type && Object.hasOwn(pa, 'uuid') === Object.hasOwn(pb, 'uuid') && pa.uuid === pb.uuid;
}
/** The structural record the store keeps when `posted` restates the sequence `retained` holds; null when the two conflict. */
function restatedRecord(retained, posted) {
  if (!sameNativeRecord(retained, posted)) return null;
  if (restates(posted, retained)) return retained;
  return restates(retained, posted) ? posted : null;
}

/*
 * The levels one cloud-session event STATES (U10/U11) — effort and model on `system`/`init`, the
 * request's token usage on `assistant`, the per-model usage (with `contextWindow`) on `result` —
 * as a small record kept BESIDE the lifecycle store, never inside a structural event. That is
 * deliberate: the history-consistency and conflict checks compare structural events, so an event
 * posted once without levels (an older extension) and once with them must never read as a
 * conflict. Accepts either a projected envelope (its `stats` re-validated) or a raw native event
 * (the Claude app's cache, read by lib/claude_cloud_cowork_tracker.js). Level words, model-id
 * tokens and finite numbers only; money fields never pass the projector. Null when it states none.
 * lib/live_feed_stats/claude_web.js reads these records.
 */
function statsEnvelope(event) {
  if (!event || typeof event !== 'object' || !['client', 'worker'].includes(event.source)) return null;
  const sequence = String(event.sequence_num ?? '');
  const p = event.payload;
  if (!/^\d{1,20}$/.test(sequence) || !p || typeof p !== 'object' || !id(p.type)) return null;
  let stats = null;
  try {
    stats = projectEventStats(event);
  } catch {
    stats = null;
  }
  if (!stats) return null;
  return { kind: 'session_event', sequence_num: sequence, type: id(p.type), main: !invalidAttribution(p) && !p.parent_tool_use_id,
    created_at: Number.isFinite(Date.parse(event.created_at)) ? event.created_at : '', stats };
}

const bySequence = (a, b) => {
  const x = BigInt(a.sequence_num), y = BigInt(b.sequence_num);
  return x < y ? -1 : x > y ? 1 : 0;
};

/** Merge the posted events' level records into a session's retained list (retained sequences only). */
function mergeLevelRecords(previous, input, retainedSequences) {
  const records = new Map((previous || []).map(record => [record.sequence_num, record]));
  let changed = false;
  for (const raw of Array.isArray(input) ? input : []) {
    const record = statsEnvelope(raw);
    if (!record || !retainedSequences.has(record.sequence_num)) continue;
    const prior = records.get(record.sequence_num);
    if (prior && JSON.stringify(prior) === JSON.stringify(record)) continue;
    records.set(record.sequence_num, Object.freeze(record));
    changed = true;
  }
  for (const sequence of [...records.keys()]) {
    if (!retainedSequences.has(sequence)) { records.delete(sequence); changed = true; }
  }
  if (!changed) return previous || null;
  return records.size ? Object.freeze([...records.values()].sort(bySequence)) : null;
}

// The session's own woken worker turns (browser Cowork only: reduceCoworkEvents `{ browserCowork: true }`, the store
// lib/browser_chat.js serves). After its human turn settled done, the session's worker runs turns no client query opens:
// a root background task's completion notifies it (live 2026-11-07 merged-BG1, a background Bash; merged-BG4, a background
// Agent, whose hand-back runs a turn of its own), and a running Monitor's events wake it between its deliveries (merged-BG3).
// Each such turn is the same native turn resumed, as Code's store reads a root's resume after its background Agent
// (lib/claude_code_browser_background_tasks.js resume_settle, R8). It opens at the woken turn's own record: its root
// system/init naming no query, stated by the worker SDK the query's settle stated. A task's end is not that record: in
// every live wake the woken turn's own init follows the task's terminal within 46-152 ms (merged-BG1 390 -> 394, BG3
// 453 -> 457, BG4 107 -> 110), while a task that ends with no woken turn after it (killed, failed, or torn down with its
// worker) and another SDK's task or turn are no work of this settled turn, so a task terminal alone opens nothing. The
// resume is working until a root result of its own SDK settles it (one naming no query, or naming only the settled
// query). Nothing holds the parent's early reply because a task runs or ended, and a resume opens only after a done
// (never a cancelled) human turn of this session, with no tool or gate open, never after a send whose other owner
// statement names another session (the notification rule's and the task joins' refusal). A scheduled delivery (a client
// queued_notification) is the notification rule's own wake (notificationContinuationContext), so no resume opens after
// one until the next query.
const RESUME_CANCEL_REASONS = new Set(['cancelled', 'canceled', 'aborted', 'interrupted', 'stopped']);
const namesNoQuery = p => !Object.hasOwn(p, 'user_message_uuid') && !Object.hasOwn(p, 'user_message_uuids');
// A record naming exactly this query, in its scalar and its plural set (a woken result may name the settled query).
const namesOnly = (p, query) => {
  const named = [...(Object.hasOwn(p, 'user_message_uuid') ? [p.user_message_uuid] : []),
    ...(Object.hasOwn(p, 'user_message_uuids') ? Array.isArray(p.user_message_uuids) ? p.user_message_uuids : [null] : [])];
  return !!query && named.length > 0 && named.every(value => value === query);
};
const rootRecord = p => !Object.hasOwn(p, 'parent_tool_use_id') || p.parent_tool_use_id === null;
// A sessionless client send whose other owner statement names another session (its root identity refused, 278fb3d4d):
// the same predicate the notification rule applies (cowork-watch-signals.js sessionlessOwnerRefused), read from the
// projected or stored identity, or projected from a raw native event.
function ownerRefusedQuery(event) {
  const p = event?.payload;
  if (event?.source !== 'client' || p?.type !== 'user' || Object.hasOwn(p, 'session_id')) return false;
  try {
    const identity = Object.hasOwn(event, 'cowork_native_progress_root_identity') ? event.cowork_native_progress_root_identity
      : require('../extensions/chat-watch/code-watch-signals').projectCoworkProgressRootIdentity(event);
    return identity?.refused === true;
  } catch { return true; }
}
// A resume's own root result: done on the done shape (or a turn that made no model request: success, no terminal_reason,
// stop_reason null, live merged-BG4 seq 114), cancelled on the shared cancel rule, unknown on anything else. Its origin
// must state why the session woke, and no human result names no query.
function resumeTerminalState(p, resume, interruptAcknowledged) {
  if (p.session_id !== resume.sdk || !attributionId(p.terminal_origin) || p.terminal_origin === 'human') return 'unknown';
  if (p.subtype === 'success' && p.is_error === false
    && (p.terminal_reason === 'completed' && p.stop_reason === 'end_turn'
      || (!Object.hasOwn(p, 'terminal_reason') || p.terminal_reason === null) && p.stop_reason === null)) return 'done';
  if (RESUME_CANCEL_REASONS.has(p.terminal_reason) || p.subtype === 'error_during_execution' && interruptAcknowledged) return 'cancelled';
  return 'unknown';
}

// The notification rule's view of a browser Cowork session (reduceCoworkEvents `browserCowork`): the session's own task records of
// its latest query's background tasks, inside a scheduled wake, are that task's own records, not another actor. The shared rule
// (cowork-watch-signals.js notificationContinuationContext) reads any task record inside a wake as an unattributed actor, so a
// check-in that stops the Monitor its turn launched (R9 on a bound /chat page: the wake's TaskStop, then the Monitor's killed
// task_updated and stopped task_notification, the order the Code page's live R9 states, private run stale-code-R9-checkin-drift
// 73-77) read uncertain and the store served the settled check-in `unknown`, for good. The Code store already reads such a wake
// by its task joins (lib/browser_code.js joinedTaskRecordAsInert, R9c); this is the same rule on this route: the native task joins
// the content projection serves this route's lanes by (lib/claude_code_browser_background_tasks.js with sessionlessQueries and a
// retained window), read from the latest query's own row on, as the capture's families read them (lib/claude_web_recording.js
// capturedQueryTaskFacts), so the served store and a capture's replay of its armed window read one turn alike. Only when those
// joins state no gap is each task record from that query on that names no query passed to the rule as an inert record at its own
// sequence and clock; a gap (a record of a task the query did not launch, an earlier turn's task ending inside the wake, a foreign
// SDK's task) leaves every record as it is, and the wake stays uncertain. Only a window holding a queued notification and a task
// record is read; every other history, and every other caller, reduces exactly as before. The capture tooling names the record a
// refused wake first reads uncertain at through this same view (lib/claude_web_recording.js wakeRuleStates).
const NOTIFICATION_TASK_SUBTYPES = new Set(['task_started', 'task_updated', 'task_notification']);
function notificationRuleView(events, sessionId) {
  const opening = [...events].reverse().find(event => nativeQueryId(event));
  if (!opening || !/^\d{1,20}$/.test(String(opening.sequence_num))) return events;
  const from = BigInt(opening.sequence_num), own = event => BigInt(event.sequence_num) >= from;
  const window = events.filter(own);
  const task = event => event.source === 'worker' && event.payload?.type === 'system' && NOTIFICATION_TASK_SUBTYPES.has(event.payload.subtype);
  if (!window.some(event => event.source === 'client' && event.payload?.type === 'queued_notification') || !window.some(task)) return events;
  const joins = require('./claude_code_browser_background_tasks').reduceCodeBrowserBackgroundTasks(window, { conversationId: sessionId,
    parentState: 'done', historyLimit: 5000, sessionlessQueries: true, retainedWindow: true });
  if (joins.source_gap !== false) return events;
  return events.map(event => !own(event) || !task(event) || Object.hasOwn(event.payload, 'user_message_uuid')
    || Object.hasOwn(event.payload, 'user_message_uuids') ? event
    : { event_id: event.event_id, sequence_num: event.sequence_num, source: event.source, event_type: 'unsupported', created_at: event.created_at,
      payload: { type: 'unsupported', uuid: event.event_id, ...(Object.hasOwn(event.payload, 'session_id') ? { session_id: event.payload.session_id } : {}) } });
}

function reduceCoworkEvents(events, options = {}) {
  const browserCowork = options?.browserCowork === true;
  const continuation = questionContinuationContext(events);
  // The bound page's turn handoff at a wake's opening is bookkeeping on this route (`turnHandoffs`; live 2026-11-07 merged-W1),
  // and only when it names the session reduced: `sessionId`, the cse_ id the store keys these records by (createBrowserCoworkStore
  // passes its own). Without one the handoff stays uncertain (independent batch review, 2026-11-08: any one workspace session the
  // history's handoffs shared was taken for it). The session's own task records inside a wake are read by its task joins
  // (notificationRuleView above).
  const notifications = notificationContinuationContext(browserCowork ? notificationRuleView(events, options.sessionId) : events, browserCowork
    ? { sessionlessQueries: true, turnHandoffs: isCoworkSessionId(options.sessionId) ? options.sessionId : '' } : {});
  let query = '', querySequence = '', startedAt = '', state = 'unknown', terminal = null;
  const tools = new Map(), gates = new Map();
  const desktopCowork = options?.desktopToolCount === true;
  const parentToolStarts = desktopCowork ? new Map() : null;
  const desktopChildGateTools = new Map();
  let parentToolCountKnown = false;
  const activeQueries = new Set(), interrupts = new Map(), acknowledgedInterruptQueries = new Set();
  let lastSequence = '', updatedAt = '';
  // Browser Cowork resumes: the current query's own, the root calls a background task can join, the SDK the turn's last
  // settle stated, whether a scheduled delivery is pending and whether the query's send names another owner.
  const resumes = [], launches = new Map(), backgroundTasks = new Set();
  // A root background Agent's own lane (its records name its call as parent_tool_use_id): its tools are the child's
  // work, independent of the root's finality (Code: claude_code_browser_background_tasks.js, lib/browser_code.js
  // withoutClosedChildTools), so they never hold the root; its interactive gates still do. The lane is the Agent call a
  // root record of one SDK published and the first backgrounded task_started of that SDK naming it joined (one per task).
  const backgroundAgents = new Set(), childTools = new Map();
  const backgroundChild = p => browserCowork && !!p.parent_tool_use_id && backgroundAgents.has(p.parent_tool_use_id);
  let resume = null, settledSdk = '', queued = false, queryRefused = false;
  function observeResume(event, p) {
    if (!query) return;
    if (event.source === 'client' && p.type === 'queued_notification') { queued = true; return; }
    if (event.source !== 'worker') return;
    const sdk = attributionId(p.session_id), valid = !p.invalid_attribution && p.uuid === event.event_id;
    if (valid && rootRecord(p) && p.type === 'assistant' && sdk)
      for (const block of p.message?.content || []) if (block.type === 'tool_use' && block.id && !launches.has(block.id)) launches.set(block.id, sdk);
    if (valid && rootRecord(p) && p.type === 'system' && p.subtype === 'task_started' && p.is_backgrounded === true
      && p.task_id && sdk && launches.get(p.tool_use_id) === sdk && !backgroundTasks.has(p.task_id)) {
      backgroundTasks.add(p.task_id);
      if (p.task_type === 'local_agent') backgroundAgents.add(p.tool_use_id);
    }
    const init = valid && rootRecord(p) && namesNoQuery(p) && p.type === 'system' && p.subtype === 'init';
    if (resume?.open) {
      // Its own init (a second one before its settle is another turn), its SDK, and its own root result.
      if (init) { if (resume.init) resume.uncertain = true; else resume.init = true; }
      // The turn's own records state its worker SDK (a bookkeeping system record may state the cse instead, live chat B's
      // turn_handoff_available): another SDK on one of them is not this resume's.
      if (rootRecord(p) && namesNoQuery(p) && Object.hasOwn(p, 'session_id') && p.session_id !== resume.sdk
        && (['assistant', 'user', 'result'].includes(p.type) || p.type === 'system' && p.subtype === 'init')) resume.uncertain = true;
      // Any root result of its SDK ends the woken turn, as Code's resume settles on a same-SDK root result: one naming no
      // query or only the settled query (a woken result may name it) settles by its shape; one naming another query is
      // not readable as this turn's settle (unknown). Either way the hold ends there.
      if (p.type === 'result' && rootRecord(p) && (namesNoQuery(p) || p.session_id === resume.sdk)) {
        if (p.invalid_attribution || p.uuid !== event.event_id) resume.uncertain = true;
        else {
          resume.open = false;
          resume.state = namesNoQuery(p) || namesOnly(p, query) ? resumeTerminalState(p, resume, acknowledgedInterruptQueries.has(query)) : 'unknown';
          resume.terminal = { event_id: event.event_id, sequence: event.sequence_num, at: event.created_at };
        }
      }
      return;
    }
    if (!init || !settledSdk || sdk !== settledSdk || queued || queryRefused
      || state !== 'done' || terminal?.state !== 'done' || tools.size || gates.size) return;
    resume = { open: true, opened_sequence: event.sequence_num, opened_event_id: event.event_id,
      opened_by: 'init', sdk: settledSdk, started_at: event.created_at, init: true,
      state: 'working', terminal: null, uncertain: false };
    resumes.push(resume); interrupts.clear(); acknowledgedInterruptQueries.clear();
  }
  // A resume's state over the ordinary one: unknown when uncertain, working (or needs input) while open, its own
  // settle once it settled; a done resume leaves the ordinary state (tools or gates opened after it hold it).
  const resumeState = base => resume.uncertain ? 'unknown' : resume.open ? (gates.size ? 'needs_input' : 'working')
    : resume.state !== 'done' ? resume.state : base;
  function closeGate(requestId) {
    gates.delete(requestId);
    desktopChildGateTools.delete(requestId);
  }
  function step(event, p) {
    // A client user row, or a merged-transport turn handoff (its control request is the turn's query).
    const queryId = nativeQueryId(event);
    if (queryId) {
      if (activeQueries.has(queryId)) return;
      // A queued user message is not proof that earlier work closed. Keep its
      // exact tools and gates until their native closures; completed/cancelled
      // groups, in contrast, cannot leak outstanding state into a new turn.
      if (!query || state === 'done' || state === 'cancelled') {
        tools.clear(); gates.clear(); desktopChildGateTools.clear(); activeQueries.clear(); interrupts.clear(); acknowledgedInterruptQueries.clear();
      }
      activeQueries.add(queryId);
      query = queryId; querySequence = event.sequence_num; startedAt = event.created_at;
      if (parentToolStarts) {
        parentToolStarts.clear();
        parentToolCountKnown = !ownerRefusedQuery(event);
      }
      state = gates.size ? 'needs_input' : 'working'; terminal = null;
      if (browserCowork) { resume = null; resumes.length = 0; settledSdk = ''; queued = false; queryRefused = ownerRefusedQuery(event); }
      return;
    }
    if (!query) return;
    if (event.source === 'client' && p.type === 'control_request'
      && p.request?.subtype === 'interrupt' && p.request_id) {
      interrupts.set(p.request_id, query);
      return;
    }
    if (p.type === 'control_response') {
      const response = p.response, answer = response?.response;
      if (event.source === 'worker' && response?.subtype === 'success'
        && interrupts.has(response.request_id)) acknowledgedInterruptQueries.add(interrupts.get(response.request_id));
      const gate = gates.get(response?.request_id);
      const child = desktopChildGateTools.get(response?.request_id);
      if (response?.subtype === 'success' && gate && answer?.toolUseID === gate.tool_use_id
        && answer.tool_name === gate.tool_name && ['allow', 'deny'].includes(answer.behavior)
        && (!child || matchesDesktopCoworkChildTool(p, child))) {
        closeGate(response.request_id);
        if (answer.behavior === 'deny') tools.delete(gate.tool_use_id);
        state = gates.size ? 'needs_input' : terminal && tools.size === 0 ? terminal.state : 'working';
      }
      return;
    }
    if (event.source !== 'worker') return;
    const explicitQuery = p.user_message_uuid;
    // A parent result can declare several consumed queries. Its scalar UUID may
    // name the first while the plural set also authoritatively covers the latest.
    if (p.type !== 'result' && explicitQuery && !activeQueries.has(explicitQuery)) return;
    if (p.type === 'assistant') {
      for (const block of p.message?.content || []) {
        if (block.type === 'tool_use' && block.id && block.name) {
          const tool = { name: block.name, parent: p.parent_tool_use_id || null, query: explicitQuery || query,
            ...(desktopCowork ? { sdk: p.session_id } : {}) };
          const isBackgroundChild = backgroundChild(p);
          if (desktopCowork && tool.parent) {
            if (childTools.has(block.id)) continue;
            childTools.set(block.id, tool);
          } else if (isBackgroundChild) childTools.set(block.id, tool);
          if (isBackgroundChild) continue;
          tools.set(block.id, tool);
          if (parentToolStarts && rootRecord(p)) {
            // Anonymous starts only identify the current parent with one active query.
            if (namesOnly(p, query) || namesNoQuery(p) && activeQueries.size === 1) {
              const prior = parentToolStarts.get(block.id);
              if (prior && prior !== block.name) parentToolCountKnown = false;
              else parentToolStarts.set(block.id, block.name);
            } else if (!explicitQuery || explicitQuery === query) parentToolCountKnown = false;
          }
        }
      }
    } else if (p.type === 'user') {
      for (const block of p.message?.content || []) {
        if (block.type !== 'tool_result' || !block.tool_use_id) continue;
        const tool = tools.get(block.tool_use_id);
        const childTool = desktopCowork ? childTools.get(block.tool_use_id) : null;
        if (childTool && p.parent_tool_use_id === childTool.parent
          && p.session_id === childTool.sdk && matchesDesktopCoworkChildTool(p, childTool)) childTool.closed = true;
        if (tool && (!explicitQuery || tool.query === explicitQuery)
          && tool.parent === (p.parent_tool_use_id || null) && (!childTool || childTool.closed)) tools.delete(block.tool_use_id);
        for (const [requestId, gate] of gates) {
          const child = desktopChildGateTools.get(requestId);
          if (gate.tool_use_id === block.tool_use_id && (!explicitQuery || gate.native_turn_id === explicitQuery)
            && gate.parent === (p.parent_tool_use_id || null)
            && (!child || p.session_id === child.sdk && matchesDesktopCoworkChildTool(p, child))) {
            closeGate(requestId);
          }
        }
      }
    } else if (p.type === 'control_request' && p.request_id
      // Native Artifact upload permissions omit this flag; the explicit request/tool identity
      // still represents the visible permission gate. An explicit false remains non-interactive.
      && p.request?.subtype === 'can_use_tool' && p.request.requires_user_interaction !== false
      && p.request.tool_use_id && p.request.tool_name) {
      const gateTool = tools.get(p.request.tool_use_id);
      const childTool = childTools.get(p.request.tool_use_id);
      const knownTool = desktopCowork ? childTool || gateTool : gateTool || childTool;
      if (desktopCowork && (knownTool?.parent || p.parent_tool_use_id)) {
        if (!matchesDesktopCoworkChildTool(p, knownTool) || knownTool.closed || knownTool.name !== p.request.tool_name
          || !activeQueries.has(knownTool.query) || gates.has(p.request_id)) return;
        desktopChildGateTools.set(p.request_id, knownTool);
      } else if (desktopChildGateTools.has(p.request_id)) return;
      gates.set(p.request_id, { request_id: p.request_id, tool_use_id: p.request.tool_use_id,
        tool_name: p.request.tool_name,
        native_turn_id: (desktopCowork ? knownTool : gateTool)?.query || explicitQuery || query,
        kind: p.request.tool_name === 'AskUserQuestion' ? 'question' : 'permission',
        parent: Object.hasOwn(p, 'parent_tool_use_id') ? p.parent_tool_use_id : knownTool?.parent || null,
        at: event.created_at });
    } else if (desktopCowork && p.type === 'control_cancel_request') {
      const child = desktopChildGateTools.get(p.request_id);
      if (matchesDesktopCoworkChildTool(p, child) && activeQueries.has(child.query)) closeGate(p.request_id);
    } else if (p.type === 'result' && !p.parent_tool_use_id) {
      // A turn its own tool ended (browser Cowork): the claude.ai Research launcher's result states claude/endTurn, and the
      // turn's root result then settles completed with stop_reason tool_use (live 2026-11-06, merged chat B seq 83), the
      // same attribution as an end_turn settle. Its tools and gates must still be closed (the tail below). The research it
      // launched runs outside the session's records, as a background task does after the parent's early reply.
      const toolEnded = browserCowork && p.subtype === 'success' && p.terminal_reason === 'completed' && p.stop_reason === 'tool_use'
        && p.is_error === false;
      const state = rootTerminalState(toolEnded ? { ...event, payload: { ...p, stop_reason: 'end_turn' } } : event, query,
        acknowledgedInterruptQueries.has(query), continuation);
      if (state) {
        terminal = { state, event_id: event.event_id, at: event.created_at };
        if (browserCowork) settledSdk = state === 'done' ? attributionId(p.session_id) : '';
      }
    }
    if (terminal?.state === 'cancelled') state = 'cancelled';
    else if (gates.size) state = 'needs_input';
    else if (terminal && tools.size === 0) state = terminal.state;
    else state = 'working';
  }
  for (const event of events) {
    const p = event.payload;
    lastSequence = event.sequence_num;
    updatedAt = event.created_at || updatedAt;
    if (browserCowork) observeResume(event, p);
    if (!p.invalid_attribution) step(event, p);
    else if (parentToolStarts && event.source === 'worker' && p.type === 'assistant' && rootRecord(p)
      && (!p.user_message_uuid || p.user_message_uuid === query)
      && p.message?.content.some(block => block.type === 'tool_use')) parentToolCountKnown = false;
    if (browserCowork && resume) state = resumeState(state);
  }
  const wake = notifications.states.get(lastSequence);
  if (wake) return { surface: 'cowork', native_turn_kind: 'notification', native_turn_id: wake.id, native_turn_sequence: wake.sequence,
    native_state: wake.state, native_sequence: lastSequence, native_started_at: wake.startedAt, native_updated_at: updatedAt,
    native_terminal_event_id: wake.terminal?.event_id || '', native_terminal_at: wake.terminal?.at || '', open_tool_count: wake.openTools,
    pending_gates: [], generating: wake.state === 'working', needs_input: false, completion_signal: wake.state === 'done', cancel_signal: false };
  // The query's own terminal stays its native_terminal_event_id through its resumes (as Code's resume keeps it), so the
  // watch re-arms that same turn on a resume (task_resume_hold, lib/watch_tracker.js applyNativeCoworkSnapshot); each
  // resume names its own opening and settle (native_resumes) for the feed's rows. A resume that settled anything but done
  // (cancelled, or unknown) serves its own result's time, the time the watch stamps on a cancel (clear_cancelled_at).
  const ownSettle = resume && !resume.open && resume.terminal && (resume.uncertain || resume.state !== 'done') ? resume.terminal : null;
  return { surface: 'cowork', native_turn_id: query, native_turn_sequence: querySequence,
    native_state: state, native_sequence: lastSequence, native_started_at: startedAt,
    native_updated_at: updatedAt, native_terminal_event_id: terminal?.event_id || '',
    native_terminal_at: ownSettle ? ownSettle.at || '' : terminal?.at || '', open_tool_count: tools.size,
    ...(parentToolStarts && parentToolCountKnown ? { native_parent_tool_count: parentToolStarts.size } : {}),
    pending_gates: [...gates.values()], generating: state === 'working', needs_input: state === 'needs_input',
    completion_signal: state === 'done', cancel_signal: state === 'cancelled',
    ...(resumes.length ? { native_resumes: resumes.map(r => ({ opened_sequence: r.opened_sequence, opened_event_id: r.opened_event_id,
      opened_by: r.opened_by, sdk_session_id: r.sdk, started_at: r.started_at,
      state: r.uncertain ? 'unknown' : r.open ? 'working' : r.state, terminal_event_id: r.terminal?.event_id || '',
      terminal_sequence: r.terminal?.sequence || '', terminal_at: r.terminal?.at || '' })),
      ...(resume?.open && !resume.uncertain && ['working', 'needs_input'].includes(state) ? { task_resume_hold: true } : {}) } : {}) };
}

function createBrowserCoworkStore(options={}) {
  const titleNow=typeof options.now==='function'?options.now:Date.now;
  // The browser Cowork route's own reduction (lib/browser_chat.js): bound /chat sessionless queries and the bound page's
  // turn handoff in the notification rule, and the session's resumes (reduceCoworkEvents `browserCowork`). Code, Claude in
  // Chrome and the app caches reuse this store without it and reduce exactly as before. Each reduction names the session the
  // store keys the records by, the one session whose turn handoff is bookkeeping (reduceCoworkEvents `sessionId`).
  const reduction={browserCowork:options.browserCowork===true,desktopToolCount:options.desktopToolCount===true};
  const reduceSession=(sessionId,events)=>reduceCoworkEvents(events,{...reduction,sessionId});
  // The browser Cowork route's served hold policy (lib/browser_cowork_hold_policy.js, lib/hold_policy_version.js), a required
  // argument: hold-v2 live (lib/browser_chat.js), the policy a recording was banked under in a capture's replay (legacy: none held).
  // Code and the app caches hold nothing here and take none.
  const holdPolicy=reduction.browserCowork?require('./browser_cowork_hold_policy').normalizePolicy(options.holdPolicy):null;
  const holdV2=holdPolicy===require('./hold_policy_version').HOLD_V2;
  // sessionId -> the anchor of its latest root settle's timed hold, fixed once first seen (the store's own clock).
  const holdAnchors=new Map();
  // sessionId -> the bound /chat page's statements of the researches the session's turns launched (Kaj's decision 2026-11-12: the row
  // stays Working until the research's report; Chat Watch 0.9.66, cowork-watch-signals.js packetResearch): research task id -> the
  // newest statement of it by the page's own answer clock ({ task_id, tool_use_id, chat_id, status, observed_at, tab_id: the tab whose post
  // stated it }). A research's terminal status stands (no research runs again), and a statement joining the task to another launcher call
  // than the one first stated is no statement of it. The page's statement of a launch (status started, from the session's own launcher
  // result, before the post that carries the turn's settle: the batch 9 review's M1) is the research's first fact: it replaces nothing, and
  // a status read replaces it whatever their clocks (researchSupersedes). The page's `unreadable` (Chat Watch 0.9.69: its reader lost the
  // research's source mid-run) replaces only a statement still running that its own tab stated (the batch 9 fix review S1: another tab's
  // page may still read it running and posts a status only when it changes) and alone holds nothing; an end, or a running word no older
  // than it, replaces it. A bounded handful per session; structural ids, the tab and the status word only.
  // Beside it, each tab's own newest statement of the research (researchByTab, the same rule within one tab), which the row is served by
  // (servedResearch, Chat Watch 0.9.72: the batch 9 fix review's N2 and the S1 gap; browser Cowork only, the route that states researches).
  // While the held statement is running and its own tab still reads the session, it decides, as before. Otherwise a running statement of a
  // tab still reading the session decides: N2, where the newest poster's own reads failed (its unreadable replaced its own statement)
  // while another tab still reads the research running and, its status unchanged, posts nothing new of it, which until 0.9.72 served
  // the row unknown while that tab read it running. A launch statement (started) of such a tab stands only over another launch (it
  // replaces no status read). Where no tab still reading the session states it running, the research's source is lost: served
  // unreadable (unknown), nothing showing it ended (the S1 gap: the only tab that could read it closed or stopped reading while a tab
  // whose reads fail stayed, which until 0.9.72 left the row working on the gone tab's statement). Which tabs still read the session is
  // the browser-chat store's word (options.researchReaderLive: lib/browser_chat.js coworkTabReading, a page still showing the session and
  // reading it); without one every tab reads. An end stands whichever tab stated it.
  const researchBySession=new Map(),researchByTab=new Map(),RESEARCH_PER_SESSION=20;
  const researchReaderLive=typeof options.researchReaderLive==='function'?options.researchReaderLive:null;
  const statementOf=next=>Object.freeze({task_id:next.task_id,tool_use_id:next.tool_use_id,chat_id:next.chat_id,
    status:next.status,observed_at:next.observed_at,tab_id:next.tab_id});
  function noteResearch(sessionId,statement,tab){
    const held=researchBySession.get(sessionId)||new Map(),prior=held.get(statement.task_id);
    const next={...statement,tab_id:Number.isInteger(tab)&&tab>0?tab:null};
    if(next.tab_id!==null){
      const byTask=researchByTab.get(sessionId)||new Map(),byTab=byTask.get(statement.task_id)||new Map();
      if(researchSupersedes(byTab.get(next.tab_id),next)){byTab.delete(next.tab_id);byTab.set(next.tab_id,statementOf(next));while(byTab.size>8)byTab.delete(byTab.keys().next().value);}
      byTask.delete(statement.task_id);if(byTab.size)byTask.set(statement.task_id,byTab);
      while(byTask.size>RESEARCH_PER_SESSION)byTask.delete(byTask.keys().next().value);
      researchByTab.set(sessionId,byTask);
    }
    if(!researchSupersedes(prior,next))return;
    held.delete(statement.task_id);
    held.set(statement.task_id,statementOf(next));
    while(held.size>RESEARCH_PER_SESSION)held.delete(held.keys().next().value);
    researchBySession.set(sessionId,held);
  }
  // The statement each held research is served by (above): its end; its held running statement while its own tab reads the session; a
  // running statement of a tab still reading it; else its loss (unreadable).
  function servedResearch(sessionId){
    const held=[...(researchBySession.get(sessionId)?.values()||[])];
    const byTask=researchByTab.get(sessionId),reading=tab=>tab===null||!researchReaderLive||researchReaderLive(sessionId,tab)!==false;
    return held.map(statement=>{
      const end=researchEnd(statement.status);
      if(end!=='running'&&end!=='unreadable')return statement;
      if(end==='running'&&reading(statement.tab_id))return statement;
      const running=[...(byTask?.get(statement.task_id)?.values()||[])].filter(s=>s.tool_use_id===statement.tool_use_id&&researchEnd(s.status)==='running'
        &&(statement.status===RESEARCH_STARTED||s.status!==RESEARCH_STARTED)&&reading(s.tab_id));
      // A status read before a launch, then the newest.
      const newest=running.sort((a,b)=>(a.status===RESEARCH_STARTED)-(b.status===RESEARCH_STARTED)||(a.observed_at<b.observed_at?1:a.observed_at>b.observed_at?-1:0))[0];
      if(newest)return newest;
      return end==='unreadable'?statement:Object.freeze({...statement,status:RESEARCH_UNREADABLE});
    });
  }
  function servedHold(sessionId,events,lifecycle,wakeContent){
    const {servedCoworkState}=require('./browser_cowork_hold_policy');
    const {settleAnchor}=require('./browser_code_hold_policy');
    // The latest query's own window, the reading the route's lanes and notification rule use (notificationRuleView).
    const opening=[...events].reverse().find(event=>nativeQueryId(event));
    const window=opening?events.filter(event=>BigInt(event.sequence_num)>=BigInt(opening.sequence_num)):[];
    const task=event=>event.source==='worker'&&event.payload?.type==='system'&&NOTIFICATION_TASK_SUBTYPES.has(event.payload.subtype);
    const taskOptions={conversationId:sessionId,parentState:'done',historyLimit:5000,sessionlessQueries:true,retainedWindow:true};
    const facts=window.some(task)?options.desktopToolCount===true
      ?require('./claude_desktop_cowork_stop').reduceDesktopCoworkTaskFacts(window,taskOptions,lifecycle)
      :require('./claude_code_browser_background_tasks').reduceCodeBrowserBackgroundTasks(window,taskOptions):null;
    // A pending wake is held its ordinary settle only where the row serves its next fire: its own receipt in the bodies this session's
    // body opt-in disclosed (lib/browser_cowork_hold_policy.js WAKE-UPS), over the retained history; without them it holds nothing. The
    // same bodies bind the worker's update_trigger and delete_trigger calls to the wake they change (lib/browser_code_scheduled_wakes.js).
    const {scheduledWakes,wakesWithServedFireAt}=require('./browser_code_scheduled_wakes');
    const consented=wakeContent??(contentOptins.has(sessionId)?Object.fromEntries(contentBySession.get(sessionId)||[]):{}),wakes=scheduledWakes(events,consented);
    // The bound page's statements of the researches the session launched (noteResearch): the window's own launches are read by them.
    return servedCoworkState({base:lifecycle,facts,events:window,history:events,research:servedResearch(sessionId),
      requireJoinedSubagents:options.requireJoinedSubagents===true,
      wakesHeldAt:at=>wakesWithServedFireAt(wakes,at,consented),anchor:settle=>{
      const prior=holdAnchors.get(sessionId);
      if(prior?.event_id===settle.event_id)return prior;
      const value=settleAnchor(settle,titleNow());
      if(value)holdAnchors.set(sessionId,value);
      return value;}});
  }
  function withServedHold(sessionId,events,lifecycle,wakeContent){
    if(!holdV2)return lifecycle;
    const held=servedHold(sessionId,events,lifecycle,wakeContent);
    if(held.state===lifecycle.native_state&&!held.hold&&!held.after_stop)return lifecycle;
    const {task_resume_hold,...rest}=lifecycle;
    // A timed hold already run out at this post (its settle first seen late) is served released at once.
    return require('./browser_cowork_hold_policy').releaseCoworkHold({...rest,native_state:held.state,generating:held.state==='working',
      needs_input:held.state==='needs_input',completion_signal:held.state==='done',cancel_signal:held.state==='cancelled',
      ...((held.resume_hold||task_resume_hold)&&held.state==='working'?{task_resume_hold:true}:{}),...(held.hold?{served_hold:held.hold}:{}),
      // After a Stop, the parent's hand-back turn and every state served from its settle (lib/browser_cowork_hold_policy.js
      // CANCELLATION, Kaj 2026-11-10; after a Stop of the parent's reply too, Kaj 2026-11-11, where the reducer's own state may be the
      // one served): the watch re-arms, or corrects, a clear the Stop left cancelled on it.
      ...(held.after_stop?{stop_hand_back:true}:{}),
      // The Stop after the parent's reply (Kaj 2026-11-11): cancelled at the record its cancel rests on, whose time is the cancel's own
      // (the time the watch stamps on it); the watch corrects a done clear an earlier read of that Stop left (stop_after_reply).
      ...(held.late_stop?{stop_after_reply:held.late_stop,native_terminal_at:held.late_stop.at||rest.native_terminal_at}:{})},titleNow());
  }
  const sessions = new Map();
  const contentBySession = new Map(), contentOptins = new Set();
  const notificationReportOwners = new Map();
  const titles = new Map(), progressReads = new Map();
  // sessionId -> the history loss a bound page stated for it (historyLoss): its row is served unknown, its source
  // unavailable, until a later bound read admits records of the session again (a /cowork page's own posts never clear it).
  // A continuing part (history_continues) keeps it: only a read's last part moves the served state.
  const historyLosses = new Map();
  // sessionId -> the retained history as it stood before a bound page's multi-part read began (its first continuing part),
  // served for every continuing part of that read; the read's last part (or any other post of the session) drops it.
  const readBases = new Map();
  // sessionId -> the newest sequence through which a bound /chat page's history reads hold the session's history (BigInt).
  // The page (cowork-chat-main.js) publishes one contiguous history: a whole read from the session's first record, then each
  // later read's new records with a 20-record overlap below its published top, a long read in parts, oldest first. A bound
  // page's history post whose records open above that top + 1 does not join: a part or post of it never reached the store
  // (the extension worker gave up on it after its one retry, or the tab had left the chat by the time it posted), while the
  // page had already moved its published top, so no later read's overlap refills it. It is that page's stated loss
  // (history_inconsistent, lossStatement): none of its records are admitted, so every later post of the page states the loss
  // again until the page's next whole read joins. The answer to such a post says so (`history_reset`), and the page makes
  // that next read a whole one (cowork-chat-main.js). Before 2026-11-08 the store merged it by sequence and served the holed
  // history as if it were whole. A store holding no bound read of the session (a restarted server, a capture's replay of its
  // armed log) joins any first post. A /cowork page's own posts of the session (its stream, its own history window) are no
  // bound read: they are never refused for where they open, never move this top and never clear a loss, so they hide no
  // lost part.
  const boundTops = new Map();
  const boundRead = (sessionId, metadata) => metadata.history === true && !coworkSessionFromUrl(metadata.url)
    && coworkPageSession(metadata.url, metadata.chat_binding) === sessionId;
  const progressReadOwner=require('node:crypto').randomUUID();let progressReadSequence=0;
  const progressFamily=(event,metadata)=>event?.payload?.subtype==='task_progress'
    ||Object.hasOwn(event||{},'cowork_native_child_progress_identity')
    ||Object.hasOwn(metadata.content?.[event?.event_id]||{},'cowork_native_child_progress_source');
  // The packet's current query: a root client user row naming this session, or (merged transport) naming none at all, a
  // bound /chat page's PerformAction send read from this session's own events (the identity nativeQueryId gives it). Until
  // 2026-11-06 a sessionless query never moved the progress window, so a bound page's packet held an earlier turn's
  // progress records as if they were its current query's (a /cowork page's started at its query).
  // A sessionless row whose other owner statement names another session (its root identity refused, 278fb3d4d) is no query
  // of this session, as the task joins and the question continuation hold: it moves no window, from the packet or from the
  // session's retained history. A posted row is read as the store projects it (structuralEvent), so a raw post's owner
  // statement counts as an extension's projected refusal does.
  const sessionlessOwnerRefused=e=>{try{return structuralEvent(e)?.cowork_native_progress_root_identity?.refused===true;}catch{return true;}};
  const storedOwnerRefused=e=>e.source==='client'&&e.payload.type==='user'&&!Object.hasOwn(e.payload,'session_id')
    &&e.cowork_native_progress_root_identity?.refused===true;
  function currentProgressSequence(sessionId,input) {
    const old=reduceCoworkEvents([...(sessions.get(sessionId)?.values()||[])].filter(e=>!storedOwnerRefused(e)));let qn=BigInt(old.native_turn_sequence||'0');
    if(Array.isArray(input))for(const e of input.slice(0,MAX_BATCH))if(e?.source==='client'&&e.payload?.type==='user'
      &&(e.payload.session_id===sessionId||!Object.hasOwn(e.payload,'session_id')&&!sessionlessOwnerRefused(e))&&e.payload.parent_tool_use_id==null&&e.payload.shouldQuery!==false
      &&/^\d{1,20}$/.test(String(e.sequence_num))&&BigInt(e.sequence_num)>qn)qn=BigInt(e.sequence_num);
    return qn;
  }
  function progressAcquisition(sessionId,input,metadata) {
    if(Array.isArray(input)){
      const qn=currentProgressSequence(sessionId,input);
      return input.slice(0,MAX_BATCH).some(e=>progressFamily(e,metadata)
        &&(!/^\d{1,20}$/.test(String(e.sequence_num))||BigInt(e.sequence_num)>qn))
        ||input.length>0&&metadata.history===true&&(Object.hasOwn(metadata,'event_source')||Object.hasOwn(metadata,'response_witness'))
          &&input.some(e=>e?.source==='client'&&e.payload?.type==='user'&&e.payload.parent_tool_use_id==null);
    }
    return (Object.hasOwn(metadata,'event_source')||Object.hasOwn(metadata,'response_witness'))&&metadata.history===true;
  }
  function progressBoundary(input) {
    if(!Array.isArray(input))return null;let through=0n;
    for(const e of input){if(!['string','number'].includes(typeof e?.sequence_num)||!/^\d{1,20}$/.test(String(e.sequence_num)))return null;
      const n=BigInt(e.sequence_num);if(n>through)through=n;}
    return through;
  }
  // Independently retained identity and header survive a missing body sidecar.
  // Store their content-free digest separately from the consented prose digest.
  const structuralProgressDigest=e=>e?require('node:crypto').createHash('sha256').update(JSON.stringify(e)).digest('hex'):null;
  function progressAcquisitionMalformed(sessionId,input,metadata={}) {
    if(!progressAcquisition(sessionId,input,metadata))return false;
    try {
      const endpoint=eventEndpoint(metadata.event_source),witness=cleanResponseWitness(metadata.response_witness),through=progressBoundary(input);
      if(!titleOwner(metadata,sessionId)
        ||Object.hasOwn(metadata,'event_source')&&(!endpoint||endpoint.provisional||endpoint.session_id!==sessionId||endpoint.history!==metadata.history)
        ||!Array.isArray(input)||input.length>MAX_BATCH||through===null
        ||Object.hasOwn(metadata,'response_witness')&&(!witness||witness.invalid_queries||witness.through_sequence===null||BigInt(witness.through_sequence)<through))return true;
      const projected=input.map(structuralEvent).filter(Boolean),roots=projected.filter(e=>e.source==='client'&&e.payload.type==='user'&&e.payload.parent_tool_use_id==null&&e.payload.shouldQuery!==false);
      const root=roots.at(-1),query=root?.event_id||reduceCoworkEvents([...(sessions.get(sessionId)?.values()||[])]).native_turn_id;
      if(root?.cowork_native_progress_root_identity&&(root.cowork_native_progress_root_identity.refused||root.cowork_native_progress_root_identity.conversation!==sessionId))return true;
      const qn=currentProgressSequence(sessionId,input),progress=[];
      for(const raw of input)if(progressFamily(raw,metadata)&&BigInt(raw.sequence_num)>qn){
        const e=projected.find(e=>e.event_id===raw.event_id),clean=cleanCoworkContentRecord(metadata.content?.[raw.event_id],e)?.cowork_native_child_progress_source;
        if(!clean){if(Object.hasOwn(metadata.content?.[raw.event_id]||{},'cowork_native_child_progress_source'))return true;continue;}progress.push(clean);
      }
      if(root?.cowork_native_progress_root_identity?.aliases.some(a=>a[0]==='sdk'&&progress.some(p=>p.sdk!==a[2])))return true;
      // Header query/SDK aliases cannot escape before registering a new tab's
      // body consent. Partial valid streams without a full graph stay eligible
      // for ordinary structural ingress; the final progress join still decides.
      const header={...metadata};for(const k of ['events','content','native_title','level'])delete header[k];
      const proof=require('../extensions/chat-watch/code-watch-signals').projectCoworkProgressRootIdentity({event_id:query||'unbound-progress-query',sequence_num:'0',source:'client',created_at:new Date(0).toISOString(),
        payload:{type:'user',uuid:query||'unbound-progress-query',session_id:sessionId,parent_tool_use_id:null,owner:header}});
      if(!proof||proof.refused)return true;
      if(progress.length && proof.aliases.some(a=>a[0]==='sdk'&&progress.some(p=>p.sdk!==a[2])))return true;
      return false;
    }catch{return true;}
  }
  // Failure retires only the receipt of the current internal body owner. A
  // foreign/stale source, or an unrelated valid worker/metadata packet, cannot
  // invalidate another source's historical progress observation. The owner's page is its /cowork/<cse> route or a /chat
  // page bound to <cse> (coworkPageSession); until 2026-11-06 only the first counted, so a bound page's failed acquisition
  // never retired the receipt its own earlier post had minted.
  function invalidateProgressAcquisition(sessionId,input,metadata={},bodyAuthority=null,failedIngest=false) {
    const prior=progressReads.get(sessionId),at=titleNow();
    if(!prior||!progressAcquisition(sessionId,input,metadata)||bodyAuthority?.allowed!==true
      ||metadata.provider!=='claude'||metadata.session_id!==sessionId||!Number.isInteger(metadata.tab_id)||metadata.tab_id<=0
      ||coworkPageSession(metadata.url,metadata.chat_binding)!==sessionId||metadata.body_source_epoch!==bodyAuthority.epoch
      ||prior.body_source_epoch!==bodyAuthority.epoch||prior.body_source_key!==bodyAuthority.source_key
      ||!Number.isSafeInteger(at)||at<Date.parse(prior.source_observed_at))return false;
    // Bare valid legacy history is not a native-acquisition declaration. It
    // cannot renew a receipt or authorize changed/new progress facts either.
    if(!failedIngest&&!Object.hasOwn(metadata,'event_source')&&!progressAcquisitionMalformed(sessionId,input,metadata)) {
      const qn=currentProgressSequence(sessionId,input),changed=(Array.isArray(input)?input:[]).some(raw=>{
        if(!progressFamily(raw,metadata)||!/^\d{1,20}$/.test(String(raw.sequence_num))||BigInt(raw.sequence_num)<=qn)return false;
        const e=structuralEvent(raw),clean=cleanCoworkContentRecord(metadata.content?.[raw.event_id],e)?.cowork_native_child_progress_source;
        return !e || prior.progress_structural_digests?.[raw.event_id]!==structuralProgressDigest(e)
          ||clean&&prior.progress_fact_digests?.[raw.event_id]!==require('node:crypto').createHash('sha256').update(JSON.stringify(clean)).digest('hex');
      });
      if(!changed)return false;
    }
    const through=progressBoundary(input);
    if(through!==null&&prior.through_sequence!==undefined&&through<BigInt(prior.through_sequence))return false;
    progressReads.delete(sessionId);return true;
  }
  function clearTitle(sessionId,tabId=null) { for(const [key,row] of titles) if(row.session_id===sessionId && (tabId===null || row.tab_id===tabId)) titles.delete(key); }
  // sessionId -> frozen list of statsEnvelope records for the retained events (U10/U11).
  const levels = new Map();
  // Session-object statements arrive asynchronously beside an unchanged structural batch.
  // Ordinary event posts do not replace them; an explicit fresh null clears them. The shared
  // stats reader applies the effort only while its stated model matches the newest init.
  const sessionLevels = new Map(), combinedLevels = new Map();
  // sessionId -> a bound /chat page's metadata items (lib/browser_cowork_displayed_items.js, the turn's tokens and its SDK
  // session's cost): { costs: sequence -> the cost statement a result's consented post stated, turn: the current turn's
  // result record or null, through: the history's newest sequence when it was derived }. Only a bound page's history read
  // that states the page's metadata consent (cowork-chat-main.js, Chat Watch 0.9.65) keeps costs and derives the turn,
  // from the whole retained history (its own records, their stats and those costs), at the read's last part; a bound
  // page's post stating the consent off, or a stated history loss, drops them all; a bound read that states none (an older
  // sender, or one the worker could not confirm) derives nothing and serves none. A held turn stands only while the
  // session's history is the one it was derived from: another page's post that moves the history withholds it until the
  // bound page's next read. The Code route's turn results have the same gate (lib/browser_code.js metadata consent).
  const metadataItems = new Map();
  function updateMetadataItems(sessionId, { boundPage, input, metadata, ordered, kept, continues, lost }) {
    const prior = metadataItems.get(sessionId), top = ordered.at(-1)?.sequence_num || null;
    if (lost || boundPage && metadata.metadata_consent === false) { metadataItems.delete(sessionId); return; }
    const consentedRead = boundPage && metadata.history === true && metadata.metadata_consent === true;
    if (!consentedRead) {
      if (prior?.turn && (prior.through !== top || boundPage && metadata.history === true))
        metadataItems.set(sessionId, Object.freeze({ ...prior, turn: null }));
      return;
    }
    const retained = new Set(ordered.map(e => e.sequence_num));
    const costs = new Map([...(prior?.costs || [])].filter(([sequence]) => retained.has(sequence)));
    for (const raw of Array.isArray(input) ? input : []) {
      const sequence = String(raw?.sequence_num ?? ''), cost = coworkItems.servedCost(raw?.payload?.cowork_result_cost);
      if (cost && retained.has(sequence)) costs.set(sequence, Object.freeze({ ...cost, models: Object.freeze(cost.models) }));
    }
    // A part of a read that continues extends the costs; the turn moves at the read's last part, as the row does.
    if (continues) { metadataItems.set(sessionId, Object.freeze({ costs, turn: prior?.turn || null, through: prior?.through ?? null })); return; }
    const stats = new Map((kept || []).map(record => [record.sequence_num, record.stats]));
    const events = ordered.map(e => ({ ...e, ...(stats.has(e.sequence_num) ? { stats: stats.get(e.sequence_num) } : {}),
      ...(costs.has(e.sequence_num) ? { payload: { ...e.payload, cowork_result_cost: costs.get(e.sequence_num) } } : {}) }));
    const turn = coworkItems.turnResultLevel(events, { chatId: cleanChatBinding(metadata.chat_binding)?.chat_id, nativeSessionId: sessionId });
    // The same record object while nothing it states changed, so a reader memoized on the list keeps its reading.
    const same = prior?.turn && turn && JSON.stringify(prior.turn) === JSON.stringify(turn);
    metadataItems.set(sessionId, Object.freeze({ costs, turn: same ? prior.turn : turn, through: top }));
  }
  function ingest(sessionId, input, metadata = {}, bodyAuthority = null) {
    const refuse=error=>{invalidateProgressAcquisition(sessionId,input,metadata,bodyAuthority,true);return {ok:false,error};};
    if (!isCoworkSessionId(sessionId)) return refuse('Exact Cowork session_id required');
    if (!Array.isArray(input) || input.length > MAX_BATCH) return refuse(`events must contain at most ${MAX_BATCH} envelopes`);
    const previous = sessions.get(sessionId) || new Map();
    let next = new Map(previous);
    const sequencesById = new Map([...next.values()].map(e => [e.event_id, e.sequence_num]));
    let admittedRecords = 0, lowest = null, highest = null;
    for (const raw of input) {
      const event = structuralEvent(raw, { coworkNotificationReport: options.browserCowork === true });
      if (!event) continue; // ephemeral/non-durable data cannot establish lifecycle
      admittedRecords++;
      const n = BigInt(event.sequence_num);
      if (lowest === null || n < lowest) lowest = n;
      if (highest === null || n > highest) highest = n;
      if (event.source === 'client' && event.payload.type === 'user'
        && isCoworkSessionId(event.payload.session_id) && event.payload.session_id !== sessionId) {
        return refuse('Foreign Cowork query session');
      }
      if (event.source === 'client' && event.payload.request?.subtype === 'turn_handoff'
        && event.payload.request.handoff_session_id && event.payload.request.handoff_session_id !== sessionId) {
        return refuse('Foreign Cowork query session');
      }
      if (sequencesById.has(event.event_id) && sequencesById.get(event.event_id) !== event.sequence_num) {
        return refuse('Conflicting Cowork event identity');
      }
      // A re-posted sequence keeps the richer of the two projections of its record (restatedRecord).
      const prior = next.get(event.sequence_num);
      const kept = prior && JSON.stringify(prior) !== JSON.stringify(event) ? restatedRecord(prior, event) : event;
      if (!kept) return refuse('Conflicting Cowork event sequence');
      next.set(event.sequence_num, kept);
      sequencesById.set(event.event_id, event.sequence_num);
    }
    // A bound page's history post that does not join the history its reads hold (boundTops) is that page's stated loss, and
    // the answer to that post says so (`history_reset`): the page restates its whole history on its next read
    // (cowork-chat-main.js, told by the worker and the relay), so the loss lasts until that read, not until a reload.
    let unjoined = false;
    if (admittedRecords > 0 && boundRead(sessionId, metadata)) {
      const top = boundTops.get(sessionId);
      if (top !== undefined && lowest > top + 1n) {
        next = new Map(previous); admittedRecords = 0; input = []; metadata = lossStatement(metadata, 'history_inconsistent'); unjoined = true;
      } else if (top === undefined || highest > top) boundTops.set(sessionId, highest);
    }
    const ordered = [...next.values()].sort((a, b) => {
      const x = BigInt(a.sequence_num), y = BigInt(b.sequence_num);
      return x < y ? -1 : x > y ? 1 : 0;
    }).slice(-MAX_EVENTS);
    // A truncated window with no retained query remains unknown. We never infer
    // completion merely because reconnect history starts at an old result.
    sessions.set(sessionId, new Map(ordered.map(e => [e.sequence_num, e])));
    // A title is a page's: a /cowork page's session title, or (merged transport) a bound /chat page's own. A bound page
    // is named by its chat's own record (native-chat-name: the page's own chat_conversations_v2 item or chat record GET),
    // one name replacing another only by that record's native updated_at, never by arrival; one clock naming the chat
    // twice names it not at all. Its session's title (for an upgraded chat, the site's fixed placeholder) is never its
    // title, except on an alias page (cowork-route-redirect: its chat has no record), and never over a chat name. A tab's
    // /cowork title is never carried to a /chat page it moves to.
    const chatBinding=coworkSessionFromUrl(metadata.url)?null:cleanChatBinding(metadata.chat_binding);
    const pageChat=chatBinding && pageChatId(metadata.url)===chatBinding.chat_id?chatBinding.chat_id:'';
    // A bound /chat page's statement of one research's status (researchBySession): only that chat's own page, of this session.
    const researchStatement=chatBinding&&chatBinding.session_id===sessionId?packetResearch(metadata,chatBinding):null;
    if(researchStatement)noteResearch(sessionId,researchStatement,metadata.tab_id);
    const titleKey=JSON.stringify([sessionId,metadata.tab_id,pageChat]);
    const titleAllowed=titleOwner(metadata,sessionId) && Number.isInteger(metadata.tab_id) && metadata.tab_id>0 && coworkPageSession(metadata.url,metadata.chat_binding)===sessionId
      && metadata.body_consent===true && metadata.source_available!==false
      && /^[A-Za-z0-9_-]{8,100}:(0|[1-9]\d{0,15})$/.test(metadata.body_source_epoch || '');
    let title=titles.get(titleKey);
    if(!titleAllowed || title && title.body_source_epoch!==metadata.body_source_epoch) { titles.delete(titleKey);title=null; }
    const titleClock=Date.parse(metadata.title_observed_at || '');
    if(Object.hasOwn(metadata,'native_title') && Number.isFinite(titleClock) && titleClock<=titleNow()) {
      const fenced=titleAllowed && metadata.stream_optin===true && metadata.title_body_source_epoch===metadata.body_source_epoch;
      const heldName=title?.source_kind===CHAT_TITLE_KIND?title:null;
      if(pageChat && metadata.native_title?.source_kind===CHAT_TITLE_KIND) {
        const next=fenced && cleanChatTitle(metadata.native_title,sessionId,pageChat);
        const order=next && next.observed_at===metadata.title_observed_at ? (heldName ? nativeClockOrder(next.updated_at,heldName.updated_at) : 1) : null;
        if(order===1) {title={...next,tab_id:metadata.tab_id,body_source_epoch:metadata.body_source_epoch};titles.set(titleKey,Object.freeze(title));}
        else if(order===0 && next.text!==heldName.text) {title={...heldName,text:'',withdrawn:true};titles.set(titleKey,Object.freeze(title));}
      } else if(!heldName && (!title || titleClock>=Date.parse(title.observed_at))) {
        const next=fenced && (!pageChat || chatBinding.basis==='cowork-route-redirect') && cleanSessionTitle(metadata.native_title,sessionId);
        if(next && next.observed_at===metadata.title_observed_at && (!title || next.observed_at>title.observed_at)) {title={...next,tab_id:metadata.tab_id,body_source_epoch:metadata.body_source_epoch};titles.set(titleKey,Object.freeze(title));}
        else if(!next) {title={session_id:sessionId,tab_id:metadata.tab_id,body_source_epoch:metadata.body_source_epoch,observed_at:metadata.title_observed_at,withdrawn:true};titles.set(titleKey,Object.freeze(title));}
      }
    }
    while(titles.size>100) titles.delete(titles.keys().next().value);
    // Content is a separate, explicit-consent sidecar. Raw bodies never alter
    // structural fingerprints or native lifecycle decisions.
    if (metadata.stream_optin === false || metadata.source_available === false) {
      clearContent(sessionId);
    } else if (metadata.stream_optin === true) {
      contentOptins.add(sessionId);
      const retained = new Map(contentBySession.get(sessionId) || []);
      const allowed = new Map(ordered.map(e => [e.event_id, e]));
      const endpoint = eventEndpoint(metadata.event_source);
      const epoch = /^[A-Za-z0-9_-]{8,100}:(0|[1-9]\d{0,15})$/.exec(metadata.body_source_epoch || '');
      // Only the in-process recording reader can enable replay. Live packets
      // need the current consent receipt and their own native event read.
      const reportReplay = options.coworkNotificationReportReplay === true;
      const reportAuthority = bodyAuthority?.allowed === true && metadata.body_consent === true && epoch
        && Number.isSafeInteger(Number(epoch[1])) && bodyAuthority.epoch === metadata.body_source_epoch
        && bodyAuthority.source_key === JSON.stringify(['claude', sessionId, metadata.tab_id, bodyAuthority.epoch.split(':')[0]])
        && coworkPageSession(metadata.url, metadata.chat_binding) === sessionId;
      const reportOwner = reportReplay ? 'armed-replay'
        : reportAuthority ? JSON.stringify([bodyAuthority.source_key, bodyAuthority.epoch]) : '';
      const reportPacket = reportReplay || (reportAuthority && endpoint && !endpoint.provisional
        && endpoint.session_id === sessionId && endpoint.history === metadata.history);
      if (notificationReportOwners.get(sessionId) !== reportOwner) {
        for (const [key, body] of retained) {
          if (Object.hasOwn(body, 'cowork_child_task_report') || body.cowork_child_task_report_refused) {
            const { cowork_child_task_report, cowork_child_task_report_refused, ...otherContent } = body;
            retained.set(key, otherContent);
          }
        }
        if (reportOwner) notificationReportOwners.set(sessionId, reportOwner);
        else notificationReportOwners.delete(sessionId);
      }
      const packetSequences = reportPacket ? new Map(input.map(event => [event.event_id, String(event.sequence_num)])) : null;
      for (const key of [...retained.keys()]) if (!allowed.has(key)) retained.delete(key);
      if (metadata.content && typeof metadata.content === 'object' && !Array.isArray(metadata.content)) {
        for (const [key, raw] of Object.entries(metadata.content).slice(0, MAX_CONTENT_EVENTS)) {
          const event = allowed.get(key);
          const clean = cleanCoworkContentRecord(raw, event,
            { coworkNotificationReport: !!event && packetSequences?.get(key) === event.sequence_num });
          if (clean) {
            const priorFinal = retained.get(key)?.cowork_agent_final_source, nextFinal = clean.cowork_agent_final_source;
            // Same durable event cannot silently change its original Agent
            // prompt/final body. Retire only this body proof until consent/source
            // reacquisition; ordinary Cowork and Code content stays independent.
            // A metadata switch change is no such change: two statements that differ
            // by a model claim alone keep the richer one (richerFinalSource).
            if (priorFinal && (priorFinal.refused || nextFinal && JSON.stringify(priorFinal) !== JSON.stringify(nextFinal))) {
              const richer = richerFinalSource(priorFinal, nextFinal);
              if (richer) clean.cowork_agent_final_source = richer;
              else {
                clean.cowork_agent_final_source = { refused: true };
                for (const result of Object.values(clean.results || {})) delete result.child_final;
              }
            }
            const previous = retained.get(key);
            if (previous?.cowork_child_task_report_refused || previous?.cowork_child_task_report !== undefined
              && clean.cowork_child_task_report !== undefined && clean.cowork_child_task_report !== previous.cowork_child_task_report) {
              delete clean.cowork_child_task_report;
              clean.cowork_child_task_report_refused = true;
            }
            retained.set(key, clean);
          }
        }
      }
      const bounded = boundedCoworkContent(retained);
      if (bounded.size) contentBySession.set(sessionId, bounded); else contentBySession.delete(sessionId);
    }
    // The internal consent argument is derived after BrowserChat admission; no
    // posted receipt, title/DOM clock or generic updated_at can authorize this.
    let progressQualified=false;
    if(bodyAuthority?.allowed===true && metadata.stream_optin===true && metadata.source_available!==false
      && bodyAuthority.epoch===metadata.body_source_epoch && /^[A-Za-z0-9_-]{8,100}:(0|[1-9]\d{0,15})$/.test(bodyAuthority.epoch||'')
      && bodyAuthority.source_key===JSON.stringify(['claude',sessionId,metadata.tab_id,bodyAuthority.epoch.split(':')[0]])) {
      const endpoint=eventEndpoint(metadata.event_source),witness=cleanResponseWitness(metadata.response_witness),at=titleNow();
      const packetProgress=input.map(raw=>{
        const e=ordered.find(e=>e.event_id===raw.event_id),clean=cleanCoworkContentRecord(metadata.content?.[raw.event_id],e);
        return clean?.cowork_native_child_progress_source;
      }).filter(Boolean);
      const through=input.reduce((n,e)=>/^\d{1,20}$/.test(String(e.sequence_num))&&BigInt(e.sequence_num)>n?BigInt(e.sequence_num):n,0n);
      const witnessed=!Object.hasOwn(metadata,'response_witness') || witness && !witness.invalid_queries && witness.through_sequence!==null && BigInt(witness.through_sequence)>=through;
      if(!progressAcquisitionMalformed(sessionId,input,metadata) && endpoint && !endpoint.provisional && endpoint.session_id===sessionId && endpoint.history===metadata.history
        && witnessed && packetProgress.length && Number.isSafeInteger(at)) {
        const candidate={...metadata,session_id:sessionId,events:ordered,...reduceSession(sessionId,ordered),
          source_available:true,content_optin:contentOptins.has(sessionId),content:Object.fromEntries(contentBySession.get(sessionId)||[])};
        const reports=require('./cowork_browser_child_progress').projectCoworkBrowserChildProgress(candidate,{observedAtMs:at});
        const qualified=packetProgress.filter(p=>reports.some(r=>r.progress_event_id===p.event_id && r.description_sha256===p.description_sha256));
        const qn=BigInt(candidate.native_turn_sequence||'0');
        const expected=input.filter(e=>progressFamily(e,metadata)&&/^\d{1,20}$/.test(String(e.sequence_num))&&BigInt(e.sequence_num)>qn);
        if(qualified.length && expected.length && expected.every(e=>qualified.some(p=>p.event_id===e.event_id))) {
          progressQualified=true;
          const digest=require('node:crypto').createHash('sha256').update(JSON.stringify([bodyAuthority.epoch,bodyAuthority.source_key,
            metadata.event_source,metadata.history,input.map(e=>[e.event_id,String(e.sequence_num)]),qualified])).digest('hex');
          const prior=progressReads.get(sessionId);
          if(!prior || prior.digest!==digest)progressReads.set(sessionId,Object.freeze({digest,through_sequence:through.toString(),
            progress_fact_digests:{...Object.fromEntries(Object.entries(prior?.progress_fact_digests||{}).filter(([id])=>reports.some(r=>r.progress_event_id===id))),...Object.fromEntries(qualified.map(p=>[p.event_id,require('node:crypto').createHash('sha256').update(JSON.stringify(p)).digest('hex')]))},
            progress_structural_digests:{...Object.fromEntries(Object.entries(prior?.progress_structural_digests||{}).filter(([id])=>reports.some(r=>r.progress_event_id===id))),...Object.fromEntries(qualified.map(p=>[p.event_id,structuralProgressDigest(ordered.find(e=>e.event_id===p.event_id))]))},source_observed_at:new Date(at).toISOString(),
            body_source_epoch:bodyAuthority.epoch,body_source_key:bodyAuthority.source_key,
            source_read_epoch:`cowork-progress:${progressReadOwner}:${++progressReadSequence}`}));
        }
      }
    }
    if(!progressQualified)invalidateProgressAcquisition(sessionId,input,metadata,bodyAuthority);
    const kept = mergeLevelRecords(levels.get(sessionId), input, new Set(ordered.map(e => e.sequence_num)));
    if (kept) levels.set(sessionId, kept); else levels.delete(sessionId);
    if (Object.prototype.hasOwnProperty.call(metadata, 'level')) {
      const level = cleanLevel(metadata.level), prior = sessionLevels.get(sessionId);
      const packetThrough = input.reduce((max, raw) => {
        const e = structuralEvent(raw);
        return e && BigInt(e.sequence_num) > BigInt(max) ? e.sequence_num : max;
      }, '0');
      const witness = cleanResponseWitness(metadata.response_witness);
      const source = eventEndpoint(metadata.event_source);
      const qualified = source && !source.provisional && source.session_id === sessionId
        && source.history === metadata.history;
      const witnessed = witness && !witness.invalid_queries && witness.through_sequence !== null
        && qualified && BigInt(witness.through_sequence) >= BigInt(packetThrough);
      const through = witnessed ? witness.through_sequence : packetThrough;
      const newest = ordered.at(-1)?.sequence_num || '0';
      // A delayed earlier batch/read cannot clear a newer generation or replace a fresh level.
      // Old recordings have no read clock; their native sequence still supplies the boundary.
      const fresh = (!Object.prototype.hasOwnProperty.call(metadata, 'response_witness') || witnessed)
        && (metadata.event_source === undefined || qualified)
        && BigInt(through) >= BigInt(newest)
        && (!prior?.through_sequence || BigInt(through) >= BigInt(prior.through_sequence))
        && (!prior?.observed_at || (level?.observed_at && level.observed_at > prior.observed_at));
      if (fresh && (level || metadata.level === null)) {
        const model = level?.model || prior?.model || [...(kept || [])].reverse().find(e => e.stats?.model)?.stats.model;
        const clears = { ...prior?.effort_clears };
        if (!level?.effort) clears[model || ''] = through;
        // Retain each model's boundary while its events remain, so later metadata cannot revive
        // an erased event level. Bound this map by the retained event models plus this reading.
        const retainedModels = new Set((kept || []).map(e => e.stats?.model).filter(Boolean));
        for (const key of Object.keys(clears)) if (key && key !== model && !retainedModels.has(key)) delete clears[key];
        const nextLevel = level?.effort ? { ...level } : {
          effort_cleared: true, ...(model ? { model } : {}),
          ...(level?.observed_at ? { observed_at: level.observed_at } : {}),
        };
        const record = { kind: 'session_metadata', ...nextLevel, through_sequence: through,
          ...(Object.keys(clears).length ? { effort_clears: Object.freeze(clears) } : {}) };
        if (JSON.stringify(prior) !== JSON.stringify(record)) sessionLevels.set(sessionId, Object.freeze(record));
      }
    }
    // A bound page's history read (cowork-chat-main.js): its loss statement, or one of its parts. A part that states the
    // read continues extends the retained history, but the row keeps stating the history as it stood before the read (and
    // a loss stays stated) until the read's last part, the one that reaches its newest records, arrives. Only a bound read
    // ends a loss: every loss is a bound read's (the page's own statement, or its post the store found unjoined), and a
    // /cowork page's own posts of the session (its stream, its own latest window) state nothing of the history below them,
    // so they never clear it (independent batch review, 2026-11-08: one arriving after the store's own loss statement
    // cleared it, and the row and the linked task were served from the holed history until the bound page's next post).
    const continues = metadata.history_continues === true && metadata.history === true;
    const loss = historyLoss({ source_available: metadata.source_available, source_error: metadata.source_error, events: input });
    if (loss) historyLosses.set(sessionId, loss);
    else if (!continues && admittedRecords > 0 && boundRead(sessionId, metadata)) historyLosses.delete(sessionId);
    updateMetadataItems(sessionId, { boundPage: !coworkSessionFromUrl(metadata.url) && coworkPageSession(metadata.url, metadata.chat_binding) === sessionId,
      input, metadata, ordered, kept, continues, lost: historyLosses.get(sessionId) || '' });
    if (sessions.size > 100) {
      const oldest = sessions.keys().next().value;
      sessions.delete(oldest);
      levels.delete(oldest);
      sessionLevels.delete(oldest);
      combinedLevels.delete(oldest);
      metadataItems.delete(oldest);
      clearContent(oldest);historyLosses.delete(oldest);readBases.delete(oldest);
      boundTops.delete(oldest); holdAnchors.delete(oldest); researchBySession.delete(oldest); researchByTab.delete(oldest);
    }
    // WHETHER THE NATIVE PAGE SOURCE WAS ACTUALLY OBSERVED, stated the same way the Code, Design
    // and Claude-in-Chrome surfaces state it, so one consumer (validateOwnedSnapshot) can trust one
    // field across all four. The evidence here is the retained structural set itself: an envelope
    // only reaches this store through the cowork-events route, which already proves the exact tab,
    // the exact page URL and the exact `cse_` identity agree, and the page only projects these rows
    // while the Stream signals / Stream body opt-in has the response observer running. So a session
    // holding at least one retained structural envelope HAS an observed native source.
    //
    // Nothing else counts. A tab discovered with no structural rows — including the legacy DOM
    // snapshot path, which enters as an empty batch — keeps `source_available:false` beside the
    // `unknown` lifecycle reduceCoworkEvents already returns for it, so "discovered" is never
    // reported as "observed". There is deliberately NO freshness decay (the Code surface's
    // SOURCE_FRESH_MS): this route has no heartbeat, a Cowork page posts only when the native
    // channel produces an event, and an idle settled session's retained history is still its source.
    // The one exception is a bound page's stated history loss (historyLosses): the page could not read its session's
    // history whole, so the row states no lifecycle (unknown, no turn) and its source unavailable, never the last state.
    if (continues && !readBases.has(sessionId)) readBases.set(sessionId, [...previous.values()]);
    else if (!continues) readBases.delete(sessionId);
    const served = continues ? readBases.get(sessionId) : ordered;
    const lost = historyLosses.get(sessionId) || '';
    const observed = served.length > 0 && !lost;
    if(title?.withdrawn)title=null;
    // The row states the lifecycle and a resume's hold; each resume's own identities stay with the history the feed reads.
    const { native_resumes: resumesForFeed, ...reduced } = reduceSession(sessionId, lost ? [] : served);
    void resumesForFeed;
    // hold-v2 (the live default on this route): a running sub-agent, up to a settle's 15 s while its background work still runs.
    const lifecycle = lost ? reduced : withServedHold(sessionId, served, reduced);
    return { ok: true, ...(unjoined ? { history_reset: true } : {}), snapshot: { ...lifecycle, title:title?.text || '', native_title_available:!!title,
      ...(title ? {title_source:title.source_kind,title_observed_at:title.observed_at,title_native_updated_at:title.updated_at,title_body_source_epoch:title.body_source_epoch,
        ...(title.source_kind===CHAT_TITLE_KIND?{title_chat_id:title.chat_id}:{})} : {}), source_available: observed,
      source_error: lost ? HISTORY_LOSS_ERRORS[lost] : observed ? '' : 'Native Cowork page source unobserved' } };
  }
  /**
   * The session's retained level records (U10/U11), oldest first, after the session object's statement and before a bound
   * page's current turn result (updateMetadataItems); the same array until one of them changes.
   */
  function stats(sessionId) {
    const events = levels.get(sessionId) || null, meta = sessionLevels.get(sessionId) || null, turn = metadataItems.get(sessionId)?.turn || null;
    if (!meta && !turn) { combinedLevels.delete(sessionId); return events; }
    const cached = combinedLevels.get(sessionId);
    if (cached && cached.meta === meta && cached.events === events && cached.turn === turn) return cached.list;
    const list = Object.freeze([...(meta ? [meta] : []), ...(events || []), ...(turn ? [turn] : [])]);
    combinedLevels.set(sessionId, { meta, events, turn, list });
    return list;
  }
  /**
   * The page stated that its metadata switch is off (lib/browser_chat.js: an OFF statement on the Cowork permission or quota
   * route, which the worker checked against the page's current metadata source): the session's model, effort and token
   * records go, so stats() serves none and the card shows none (lib/claude_web_stats_adapter.js; Megalist O50). Posts made
   * with the switch off carry none; a post made with it on again brings them back. The structural history, its content and a
   * finished sub-agent's own statements stay.
   */
  function withdrawMetadata(sessionId) {
    levels.delete(sessionId); sessionLevels.delete(sessionId); combinedLevels.delete(sessionId); metadataItems.delete(sessionId);
  }
  function history(sessionId) {
    const events = [...(sessions.get(sessionId)?.values() || [])].sort(bySequence);
    if (!events.length) return null;
    return { session_id: sessionId, events, ...reduceSession(sessionId, events), hold_policy: holdPolicy, source_available: true,
      content_optin: contentOptins.has(sessionId), content: Object.fromEntries(contentBySession.get(sessionId) || []),
      research_statuses: [...(researchBySession.get(sessionId)?.values() || [])],
      ...Object.fromEntries(Object.entries(progressReads.get(sessionId)||{}).filter(([k])=>['source_observed_at','body_source_epoch','body_source_key','source_read_epoch'].includes(k))) };
  }
  function clearContent(sessionId) {
    contentBySession.delete(sessionId); contentOptins.delete(sessionId);progressReads.delete(sessionId);notificationReportOwners.delete(sessionId);
  }
  // The Desktop tracker separately binds body records to its exact watch
  // grant. Use those records for wake holds without retaining them in this store.
  function withDesktopWakeHold(sessionId, snapshot, content) {
    const events = options.desktopToolCount === true && sessions.get(sessionId);
    if (!events?.size || snapshot.native_state !== 'done') return snapshot;
    return withServedHold(sessionId, [...events.values()], snapshot, content);
  }
  return { ingest, stats, withdrawMetadata, history, withDesktopWakeHold, clearContent, clearTitle, invalidateProgressAcquisition, progressAcquisitionMalformed, hasContent: sessionId => (contentBySession.get(sessionId)?.size || 0) > 0 };
}

module.exports = { isCoworkSessionId, coworkSessionFromUrl, coworkPageSession, boundChatUrl, isBrowserCowork,
  structuralEvent, restatedRecord, statsEnvelope, mergeLevelRecords, reduceCoworkEvents, notificationRuleView, resumeTerminalState, createBrowserCoworkStore,
  MAX_BATCH, MAX_EVENTS };
