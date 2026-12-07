'use strict';

// Native task metadata only. Tool results are launch acknowledgments; roster
// snapshots and notification prose cannot terminate a task. A root Bash/Monitor
// also awaits a same-SDK root settlement after its native task terminal.
const { invalidAttribution, taskLifecycleFields } = require('../extensions/chat-watch/cowork-watch-signals');
const { identity } = require('../extensions/chat-watch/code-watch-signals');
const ID = /^[A-Za-z0-9_.:-]{1,200}$/;
const SUBTYPES = Object.freeze(['task_started', 'task_updated', 'task_notification']);
const STATUSES = Object.freeze(['running', 'completed', 'failed', 'killed', 'stopped', 'cancelled']);
const TERMINALS = new Set(STATUSES.filter(s => s !== 'running'));
const LAUNCH_TOOLS = new Set(['Bash', 'Monitor', 'Agent', 'Task', 'SendMessage']);
const AGENTS = new Set(['Agent', 'Task']);
// An agent's natural ends: the ones after which the worker may start the same task again on its own (a woken generation).
const NATURAL_ENDS = new Set(['completed', 'failed']);
// The Monitor tool's own task kind on the claude.ai worker builds of 2026-11-08 (2.1.320-ccs; live merged-CI1 349 and merged-MS1
// 379 on bound chat B, task ids ms8ihtqcy and mqgcuog0h, whose `m` is that build family's task-id prefix of monitor_mcp; on
// 2026-11-07, 2.1.319, the same tool's task was local_bash). Its start states no is_backgrounded (the SDK sets that flag on
// local_agent and local_bash starts only) and joins its own Monitor tool_use. A Monitor runs in the background by its nature, so
// it joins as the backgrounded Monitor task it is: recorded local_bash with its native kind kept (native_task_type), every
// reader of the joins (the served census, the hold policy, a capture's facts) reads it as that Monitor, and a terminal or patch
// stating a kind must state its native one. Until 2026-11-08 the joins refused it by name (task_start_join_missing_or_ambiguous),
// so a session holding one read as a source gap.
const MONITOR_TASK_KINDS = new Set(['monitor_mcp']);
const nativeKind = task => task.native_task_type || task.task_type;
const token = value => typeof value === 'string' && ID.test(value);
const has = (value, key) => Object.prototype.hasOwnProperty.call(value || {}, key);
const queryIds = value => Array.isArray(value) && value.length <= 100 && value.every(token);
const queryAttributionMatches = (payload, queryId) =>
  (!has(payload, 'user_message_uuid') || payload.user_message_uuid === null
    || token(payload.user_message_uuid) && payload.user_message_uuid === queryId)
  && (!has(payload, 'user_message_uuids') || queryIds(payload.user_message_uuids)
    && payload.user_message_uuids.every(id => id === queryId));

/** Proposed safe system-task projection. A refusal survives as a content-free
 * marker. Recognized patch joins/status are flattened; no prose or output survives.
 * Common parent/query attribution fields are retained when explicitly stated. */
function projectCodeBackgroundTaskEvent(raw) {
  const p = raw?.payload;
  if (p?.type !== 'system' || !SUBTYPES.includes(p.subtype)) return null;
  if (!token(raw.event_id) || !/^\d{1,20}$/.test(String(raw.sequence_num ?? ''))
    || !['client', 'worker'].includes(raw.source)) return null;
  const out = { type: 'system', ...taskLifecycleFields(p) };
  if (raw.source !== 'worker' || invalidAttribution(p) || invalidAttribution(out)
    || !token(out.uuid) || out.uuid !== raw.event_id || !token(out.session_id) || !token(out.task_id))
    out.invalid_attribution = true;
  return { event_id: raw.event_id, sequence_num: String(raw.sequence_num), source: raw.source, payload: out };
}

/** Pure complete-history reducer. The caller supplies qualified conversation
 * identity and its authoritative parent state. A running Agent task never holds the
 * parent: its native task state remains an independent child fact, and a parent that
 * ended its own turn early stays done. A root-launched background Agent task's native
 * terminal notifies the root, which resumes in the same native turn (no client
 * query) and settles with a same-SDK root result: from that terminal until such a
 * result the parent is held (resume_settle), exactly as a root shell's terminal awaits
 * its settle. No timer is added.
 * `sessionlessQueries` (browser Cowork histories only, lib/cowork_content_feed.js): a root client user row that
 * names no session at all -- a bound /chat page's PerformAction send (merged transport), read from that session's own
 * /v1/code/sessions/<cse>/events -- is the conversation's query through the page's binding, the identity the Cowork
 * store and its question continuation already give it (cowork-watch-signals.js nativeQueryId, questionContinuationContext;
 * code-watch-signals.js projectCoworkProgressRootIdentity states no owner for it). An empty, null or malformed session_id
 * still refuses, as does a sessionless row whose other owner statement names another session (its projected root identity
 * refused), and Code histories (no option) keep requiring the row's own session.
 * `retainedWindow` (a capture's replay of a browser Cowork history only, lib/claude_web_recording.js coworkChildLanes): the
 * history is the contiguous tail an armed native-source log restates, which begins at the page's first post after the arm.
 * A page's reads publish the session's whole history once, then only what is new with a short overlap (cowork-chat-main.js
 * OVERLAP), so an arm on an existing session first sees a window that opens after sequence 1 (live 2026-11-06 merged-C7c:
 * 53..74 for a send at 74), where the served store retains the page's first, whole read. Without the option such a
 * history refuses as incomplete. With it the history may open at any sequence and must be contiguous from there; nothing
 * before its first record is known, so a record whose query, launch or task start precedes the window joins nothing (the
 * refusals below name it) and no owner is inferred for it. A task whose query, launch and records all lie in the window
 * joins exactly as it does in the whole history, except that the window cannot show an identity reused from records it
 * does not hold (which the whole history refuses). Every other caller passes no option: history from sequence 1.
 * Besides the history-wide `problems` (any one is a source gap), the result states each refused record (`refusals`: its problem,
 * sequence and the identities it states) and the latest query's own sequence (`current_query_sequence`), so a reader can decide
 * per task (lib/browser_cowork_hold_policy.js: a gap in unrelated tasks drops no sub-agent's hold) and scope a hold to the current
 * root turn (lib/browser_code_hold_policy.js). Neither changes any state the joins state. */
function reduceCodeBrowserBackgroundTasks(events, { conversationId, parentState, sourceAvailable = true, historyLimit = 500, sessionlessQueries = false, retainedWindow = false } = {}) {
  const problems = new Set(), queries = new Map(), tools = new Map(), tasks = new Map();
  const generations = [], startedTools = new Set();
  // A relayed message's uuid -> its turn_handoff query's (sessionlessQueries only): attribution reads either as that query.
  const aliases = new Map();
  const canonical = id => aliases.get(id) ?? id;
  const attributed = (p, queryId) => queryAttributionMatches(!aliases.size ? p : { ...p,
    ...(has(p, 'user_message_uuid') ? { user_message_uuid: p.user_message_uuid == null ? p.user_message_uuid : canonical(p.user_message_uuid) } : {}),
    ...(Array.isArray(p.user_message_uuids) ? { user_message_uuids: p.user_message_uuids.map(canonical) } : {}) }, queryId);
  let currentQuery = null;
  // Each refused record, content-free, so a reader can decide per task rather than per history (lib/browser_cowork_hold_policy.js):
  // the problem, the record's sequence and the identities the record itself states (tokens only: its task, the tool and lane it
  // names, its stated kind and status, a launch's own tool id and name). A problem of the whole history names no record.
  const refusals = [];
  const issue = (value, event = null, extra = {}) => {
    problems.add(value);
    const p = event?.payload || {}, stated = v => token(v) ? v : undefined;
    refusals.push(Object.fromEntries(Object.entries({ problem: value,
      sequence: event && /^\d{1,20}$/.test(String(event.sequence_num ?? '')) ? Number(event.sequence_num) : undefined,
      subtype: stated(p.subtype), task_id: stated(p.task_id), tool_use_id: stated(p.tool_use_id), task_type: stated(p.task_type),
      status: stated(p.status), parent_tool_use_id: stated(p.parent_tool_use_id), ...extra }).filter(([, v]) => v !== undefined)));
  };
  // Every generation of a resume_settle Agent task awaits its own settle: a SendMessage
  // resume (a later generation) cannot absorb the earlier generation's pending one.
  const awaitingResume = () => generations.some(t => t.resume_settle && TERMINALS.has(t.native_status) && t.parent_settled === false);
  const result = () => {
    const values = [...tasks.values()].map(t => ({ ...t }));
    const roots = values.filter(t => t.task_type === 'local_bash' && t.parent_id === null);
    const resumeAwaited = awaitingResume();
    const holdParent = roots.some(t => t.state === 'running' || t.state === 'unknown' || !t.parent_settled) || resumeAwaited;
    const awaiting = roots.some(t => TERMINALS.has(t.native_status) && !t.parent_settled) || resumeAwaited;
    const children = [...new Set(values.flatMap(t => t.child_id ? [t.child_id] : []))].map(childId => {
      const agent = values.filter(t => t.task_type === 'local_agent' && t.child_id === childId);
      const background = values.filter(t => t.task_type === 'local_bash' && t.parent_id === childId);
      return { child_id: childId,
        agent_state: agent.length === 1 ? agent[0].state : 'unknown',
        background_state: background.length ? background.some(t => t.state === 'unknown') ? 'unknown'
          : background.some(t => t.state === 'running') ? 'running' : 'done' : null };
    });
    const taskState = problems.size ? 'unknown' : values.some(t => t.state === 'running') ? 'running' : 'done';
    // A same-SDK result settles the task's response obligation, but does not
    // prove another queued/current human turn ended. Parent lifecycle belongs
    // to the caller; without that authority never manufacture a parent Done.
    const base = parentState || 'unknown';
    const state = !sourceAvailable ? 'unknown' : ['needs_input', 'working', 'cancelled', 'error'].includes(base) ? base
      : problems.size ? 'unknown' : holdParent ? 'working' : base;
    return { current_query: currentQuery?.id || null, current_query_sequence: currentQuery?.sequence ?? null, tasks: values,
      task_generations: generations.map(task => ({ ...task })), children, task_state: taskState,
      state, hold_parent: holdParent, awaiting_parent_settle: awaiting,
      // The parent is held only by a background Agent's resume (its terminal awaits the root's settle).
      ...(resumeAwaited ? { resume_hold: true } : {}),
      source_gap: problems.size > 0 || !sourceAvailable, problems: [...problems], refusals: refusals.map(r => ({ ...r })),
      stream_source_gap: values.some(t => t.tool_name === 'Monitor'), stdout_claim: false,
      task_progress_payload_claim: false, timer_policy: 'none' };
  };
  if (!/^cse_[A-Za-z0-9]{1,160}$/.test(conversationId || '') || !Array.isArray(events) || !Number.isInteger(historyLimit) || historyLimit < 1 || historyLimit > 5000 || events.length > historyLimit
    || parentState !== undefined && !['working', 'needs_input', 'done', 'cancelled', 'unknown', 'error'].includes(parentState)) {
    issue('invalid_scope_or_history'); return result();
  }
  // Direct callers may supply native task_updated patches. Apply the same
  // attribution whitelist/conflict checks as page and server projection before
  // interpreting a terminal, rather than silently discarding patch identities.
  events = events.map(event => projectCodeBackgroundTaskEvent(event) || event);
  // The history's first sequence: 1, or a retained window's own first record (checked below like every other).
  const first = retainedWindow === true && events.length ? Number(events[0]?.sequence_num) : 1;
  let previous = Number.isSafeInteger(first) && first >= 1 ? first - 1 : 0;
  const eventIds = new Set();
  for (const event of events) {
    const sequence = Number(event?.sequence_num);
    if (!Number.isSafeInteger(sequence) || sequence !== previous + 1 || !token(event?.event_id)
      || eventIds.has(event.event_id) || !['client', 'worker'].includes(event.source) || !event.payload) {
      issue('incomplete_or_ambiguous_history', event); return result();
    }
    previous = sequence; eventIds.add(event.event_id);
    const p = event.payload;
    if (event.source === 'client' && p.type === 'user' && p.shouldQuery !== false) {
      // A sessionless row stating another owner (its root identity refused, 8b3c33975) is no query of this session.
      const sessionless = sessionlessQueries === true && !has(p, 'session_id') && event.cowork_native_progress_root_identity?.refused !== true;
      if (invalidAttribution(p) || p.uuid !== event.event_id || !sessionless && identity(p.session_id)?.session_id !== conversationId
        || p.parent_tool_use_id != null || queries.has(p.uuid)) { issue('query_attribution_refused', event); continue; }
      currentQuery = { id: p.uuid, sequence, sdk: null }; queries.set(p.uuid, currentQuery);
    }
    // A bound /chat conversation's first tool turn (browser Cowork only): the client's turn_handoff relays the human
    // message into the session (live 2026-11-05 merged-C1d seq 16: no session_id, request.handoff_session_id the session,
    // request.handoff_user_uuid the relayed message). It is that turn's query, as browser_cowork.js and the Cowork store
    // already read it; the turn's own records name either identity (its result: user_message_uuid the handoff's uuid,
    // user_message_uuids both), so the relayed message's uuid joins as an alias of the same query. Without this, every
    // session begun by an upgrade read as a source gap from its first turn on, and its later children were never joined.
    if (sessionlessQueries === true && event.source === 'client' && p.type === 'control_request' && p.request?.subtype === 'turn_handoff') {
      const relayed = p.request.handoff_user_uuid;
      if (invalidAttribution(p) || p.uuid !== event.event_id || has(p, 'session_id') || p.request.handoff_session_id !== conversationId
        || !token(relayed) || relayed === p.uuid || queries.has(p.uuid) || queries.has(relayed)) { issue('query_attribution_refused', event); continue; }
      currentQuery = { id: p.uuid, sequence, sdk: null }; queries.set(p.uuid, currentQuery); queries.set(relayed, currentQuery);
      aliases.set(relayed, p.uuid);
    }
    if (event.source !== 'worker' || p.type !== 'assistant') continue;
    for (const block of p.message?.content || []) {
      if (block.type !== 'tool_use' || !LAUNCH_TOOLS.has(block.name)) continue;
      if (invalidAttribution(p) || p.uuid !== event.event_id || !token(p.session_id) || !token(block.id)
        || has(block, 'resume_task_id') && (block.name !== 'SendMessage' || !token(block.resume_task_id))) {
        issue('tool_attribution_refused', event, { launch_tool_id: token(block.id) ? block.id : undefined, launch_tool_name: block.name }); continue;
      }
      const parent = p.parent_tool_use_id ?? null, owner = parent && tools.get(parent);
      const query = p.user_message_uuid != null ? queries.get(p.user_message_uuid) : owner ? queries.get(owner.query_id) : currentQuery;
      if (!query || !attributed(p, query.id)
        || parent && (!owner || !AGENTS.has(owner.tool_name) || owner.session_id !== p.session_id
        || owner.query_id !== query.id) || query.sdk && query.sdk !== p.session_id) {
        issue('tool_query_or_owner_missing', event, { launch_tool_id: block.id, launch_tool_name: block.name }); continue;
      }
      query.sdk = p.session_id;
      if (tools.has(block.id)) { issue('ambiguous_tool_identity', event, { launch_tool_id: block.id, launch_tool_name: block.name }); tools.set(block.id, null); continue; }
      tools.set(block.id, { tool_id: block.id, tool_name: block.name, query_id: query.id,
        query_sequence: query.sequence, parent_id: parent, session_id: p.session_id, sequence,
        ...(has(block, 'resume_task_id') ? { resume_task_id: block.resume_task_id } : {}) });
    }
  }
  // Second pass joins task metadata even when a native task-start row precedes
  // its assistant tool publication. A task must still follow its owning query.
  for (const event of events) {
    const p = event.payload, sequence = Number(event.sequence_num);
    if (event.source === 'worker' && p.type === 'result' && p.parent_tool_use_id == null
      && p.subtype === 'success' && p.terminal_reason === 'completed' && p.stop_reason === 'end_turn' && p.is_error === false) {
      if (invalidAttribution(p) || p.uuid !== event.event_id || !token(p.session_id)) {
        issue('root_settlement_attribution_refused', event); continue;
      }
      const named = p.user_message_uuid != null ? queries.get(p.user_message_uuid) : null;
      // A no-tool root reply can still settle this SDK globally. Its explicit
      // known user identity establishes SDK ownership; anonymous replies require
      // an SDK already established by a native launch/known root.
      if (named && named.sdk === null && token(p.session_id)) named.sdk = p.session_id;
      const knownSdk = [...queries.values()].filter(q => q.sdk === p.session_id && q.sequence < sequence);
      if (!knownSdk.length && p.user_message_uuid == null) continue;
      if (!knownSdk.length
        || p.user_message_uuid != null && (!named || named.sdk !== p.session_id)
        || has(p, 'user_message_uuids') && (!Array.isArray(p.user_message_uuids)
          || p.user_message_uuids.some(id => !queries.has(id) || queries.get(id).sdk !== p.session_id))) {
        issue('root_settlement_attribution_refused', event); continue;
      }
      for (const task of tasks.values()) if (task.session_id === p.session_id && task.parent_id === null
        && task.task_type === 'local_bash' && task.terminal_sequence !== null && sequence > task.terminal_sequence) task.parent_settled = true;
      // A root background Agent generation settles the same way: a same-SDK root result after its terminal.
      for (const task of generations) if (task.resume_settle && task.session_id === p.session_id
        && task.terminal_sequence !== null && sequence > task.terminal_sequence) task.parent_settled = true;
    }
    if (p.type !== 'system' || !SUBTYPES.includes(p.subtype)) continue;
    if (event.source !== 'worker' || invalidAttribution(p) || p.uuid !== event.event_id
      || !token(p.task_id) || !token(p.session_id)) { issue('task_attribution_refused', event); continue; }
    if (p.subtype === 'task_started') {
      const tool = tools.get(p.tool_use_id);
      const prior = tasks.get(p.task_id);
      // Only a new native SendMessage targeting a settled Agent task can start
      // another generation. Task-ID reuse alone is never a resume. Its child
      // lane stays the original Agent CID, including still-running inner Bash.
      const resume = tool?.tool_name === 'SendMessage' && prior?.task_type === 'local_agent'
        && p.task_type === 'local_agent' && tool.resume_task_id === p.task_id
        && prior.state !== 'unknown' && TERMINALS.has(prior.native_status)
        && prior.terminal_sequence !== null && prior.terminal_sequence < tool.sequence
        && tool.sequence < sequence && tool.tool_id !== prior.tool_id
        && prior.session_id === tool.session_id && prior.query_id === tool.query_id
        && prior.parent_id === tool.parent_id && prior.is_backgrounded === p.is_backgrounded;
      // A woken generation (live 2026-11-09, private runs code-R8v2-childbg and code-R8v3-childbg, Claude Code 2.1.319): a
      // background Agent that launched its own background work and ended its turn naturally is started again by the worker when
      // that work ends, with no SendMessage: a task_started of the same task and the same Agent call after its natural terminal,
      // with a terminal of one of the agent's own background tasks (a local_bash or Monitor in the agent's lane) after the previous
      // generation started as its waking event. The worker delivers that end once the agent is idle, so it may fall while the
      // previous generation still ran (R8v3: a Monitor ended during the third generation and started the fourth). Anything else
      // reusing the task id stays refused.
      const woken = !resume && !!tool && prior?.task_type === 'local_agent' && p.task_type === 'local_agent' && AGENTS.has(tool.tool_name)
        && tool.tool_id === prior.tool_id && prior.state !== 'unknown' && NATURAL_ENDS.has(prior.native_status)
        && prior.terminal_sequence !== null && prior.terminal_sequence < sequence && prior.session_id === p.session_id
        // Its latest end record is its own notification (the pair's second record): a start before it would take a late notification
        // of the earlier generation as its own end (independent review SF-1, 2026-11-09).
        && events[prior.terminal_sequence - first]?.payload?.subtype === 'task_notification'
        && prior.is_backgrounded === p.is_backgrounded && generations.some(g => g.task_type === 'local_bash' && g.parent_id === prior.child_id
          && g.terminal_sequence !== null && g.terminal_sequence > prior.started_sequence && g.terminal_sequence < sequence)
        && !generations.some(g => g.task_id === p.task_id && g.task_type === 'local_agent' && g.state === 'running');
      const again = resume || woken;
      const monitorKind = MONITOR_TASK_KINDS.has(p.task_type);
      const kind = monitorKind ? 'local_bash' : p.task_type;
      if (!tool || sequence <= tool.query_sequence || p.session_id !== tool.session_id
        || !attributed(p, tool.query_id)
        || p.parent_tool_use_id != null && p.parent_tool_use_id !== tool.parent_id
        || (monitorKind ? p.is_backgrounded !== undefined && p.is_backgrounded !== true || tool.tool_name !== 'Monitor' || prior
          : typeof p.is_backgrounded !== 'boolean')
        || !['local_bash', 'local_agent'].includes(kind)
        || (kind === 'local_bash' ? !['Monitor', 'Bash'].includes(tool.tool_name)
          : prior ? !again : !AGENTS.has(tool.tool_name))
        || p.status !== undefined && p.status !== 'running' || prior && !again
        || kind === 'local_agent' && startedTools.has(tool.tool_id) && !woken) { issue('task_start_join_missing_or_ambiguous', event); continue; }
      const backgrounded = monitorKind ? true : p.is_backgrounded;
      const task = { task_id: p.task_id, tool_id: tool.tool_id, tool_name: tool.tool_name,
        query_id: tool.query_id, parent_id: tool.parent_id,
        child_id: kind === 'local_agent' ? again ? prior.child_id : tool.tool_id : tool.parent_id,
        ...(kind === 'local_agent' ? { generation: again ? prior.generation + 1 : 1,
          original_tool_id: again ? prior.original_tool_id : tool.tool_id, ...(woken ? { woken_by_own_task: true } : {}) } : {}),
        session_id: tool.session_id, task_type: kind, ...(monitorKind ? { native_task_type: p.task_type } : {}), is_backgrounded: backgrounded,
        native_status: 'running', state: 'running', started_sequence: sequence, terminal_sequence: null,
        requires_parent_settle: kind === 'local_bash' && tool.parent_id === null,
        // Never while it runs (parent-early-done stays done): only from its terminal to that settle.
        ...(kind === 'local_agent' && backgrounded === true && tool.parent_id === null ? { resume_settle: true } : {}),
        parent_settled: kind === 'local_bash' && tool.parent_id === null ? false : null };
      tasks.set(p.task_id, task); generations.push(task);
      if (kind === 'local_agent') startedTools.add(tool.tool_id);
      continue;
    }
    const task = tasks.get(p.task_id);
    if (!task || p.session_id !== task.session_id || p.tool_use_id !== undefined && p.tool_use_id !== task.tool_id
      || p.task_type !== undefined && p.task_type !== nativeKind(task)
      || p.is_backgrounded !== undefined && p.is_backgrounded !== task.is_backgrounded
      || !attributed(p, task.query_id)
      || p.parent_tool_use_id != null && p.parent_tool_use_id !== task.parent_id
      || p.subtype === 'task_notification' && p.tool_use_id === undefined
      || p.status !== undefined && !STATUSES.includes(p.status)) { issue('task_terminal_join_missing_or_foreign', event); continue; }
    if (p.status === undefined) continue; // No status patch is not a terminal.
    // A reused Agent task ID alone cannot identify which generation emitted a
    // delayed terminal patch. Wait for the current generation's explicit tool
    // join; the native notification supplies it without any output/prose read.
    if (task.task_type === 'local_agent' && task.generation > 1
      && p.tool_use_id === undefined && TERMINALS.has(p.status)) continue;
    const priorTerminal = task.terminal_sequence === null ? null : events[task.terminal_sequence - first]?.payload;
    // Observed native producers use killed in the task update and stopped in
    // its matching notification. Admit only that ordered pair after all task,
    // SDK/query/owner joins above; other terminal changes remain ambiguous.
    const matchingStoppedNotification = task.state === 'killed' && task.native_status === 'killed'
      && priorTerminal?.subtype === 'task_updated' && priorTerminal.status === 'killed'
      && priorTerminal.task_id === task.task_id && p.subtype === 'task_notification'
      && p.status === 'stopped' && p.tool_use_id === task.tool_id;
    if (task.terminal_sequence !== null && p.status !== task.native_status && !matchingStoppedNotification) {
      issue('native_task_terminal_regression', event, { task_id: task.task_id, tool_use_id: task.tool_id }); task.state = 'unknown'; continue;
    }
    if (TERMINALS.has(p.status)) {
      task.native_status = p.status; task.state = p.status === 'completed' ? 'done' : p.status;
      // The matching native notification can itself trigger another SDK reply.
      // Await settlement after the latest terminal publication, with no timer.
      task.terminal_sequence = sequence;
      if (task.requires_parent_settle || task.resume_settle) task.parent_settled = false;
    }
  }
  return result();
}
module.exports = { SUBTYPES, STATUSES, MONITOR_TASK_KINDS, projectCodeBackgroundTaskEvent, reduceCodeBrowserBackgroundTasks };
