'use strict';

// Body-only enrichment. The independently reduced native task owns all state and clocks.
// On the claude.ai browser Cowork route (a history of the browser store, which states no source_kind) the records decide,
// never the build (owner decision 2026-11-06; until Chat Watch 0.9.35 this source was read on SDK 2.1.284 inits only):
//   - any init whose identity states a build of the worker-build grammar (the build is recorded on the final as a fact);
//   - the child's report by the one rule both browser routes read it by (lib/browser_code_child_report.js): its own
//     completed SubagentHandback message, else the structured Agent result's text. A handback result (2.1.317 on) holds
//     only the SDK's pointer to the report, never the report, so its text is never served;
//   - the turn's query may be a bound /chat page's send naming no session at all (the joins' own rule,
//     lib/cowork_content_feed.js); one naming another session still refuses. Until 0.9.35 such a query served neither
//     final nor model, because no checkpoint plan witnessed them; lib/claude_cowork_browser_checkpoint_plan.js now does.
// A history from an app cache must also name its query's session.
const { completedHandbacks, handbackMessage } = require('./browser_code_child_report');
const { coworkChildReportRunId } = require('../extensions/chat-watch/cowork-watch-signals');
const { cleanCoworkAgentFinalIdentity } = require('../extensions/chat-watch/code-watch-signals');
const { agreedFinalIdentity } = require('./cowork_content_feed');
const browserHistory = history => history?.source_kind == null;
// A record's Agent-final source (the projection's typed identity of one native record of the child's graph) is this child's own:
// the record itself, in the task's SDK, naming this conversation, query, tool, task and parent as the kind states them.
function ownSource(item, kind, history, task) {
  const s = item?.source, e = item?.event, query = history.native_turn_id;
  if (!s || s.refused || s.kind !== kind || e.source !== 'worker' || e.payload?.invalid_attribution
    || s.event_id !== e.event_id || s.sequence !== String(e.sequence_num) || s.stated_at !== e.created_at
    || s.sdk !== task.session_id || e.payload.session_id !== task.session_id || e.payload.uuid !== e.event_id) return false;
  const expected = { sdk: task.session_id, query, conversation: history.session_id, event: e.event_id,
    tool: kind === 'init' ? null : task.tool_id,
    agent: ['start','notification','result','child_user'].includes(kind) ? task.task_id : null,
    parent: kind === 'child_user' ? task.tool_id : null };
  return s.aliases.every(([group, value]) => value === expected[group]);
}
function coworkBrowserChildFinal(history, native, task) {
  if (task?.is_backgrounded === true) return coworkBrowserBackgroundChildFinal(history, native, task);
  const query = history.native_turn_id;
  if (!history.content_optin || history.source_available !== true || native?.source_gap
    || native.current_query !== query || task?.query_id !== query || task.state !== 'done'
    || task.native_status !== 'completed' || task.task_type !== 'local_agent' || task.parent_id !== null
    || task.generation !== 1 || task.is_backgrounded !== false || task.tool_name !== 'Agent') return null;
  // The query must name its own session, as the progress reader requires (lib/cowork_browser_child_progress.js). The task
  // joins also admit a root row naming no session (a bound /chat page's send, lib/cowork_content_feed.js), but this source
  // was qualified only under queries naming theirs: such a turn's lane is served without this body or its resolved model.
  const queryRow = (history.events || []).find(event => event.event_id === query), browser = browserHistory(history);
  const sessionless = browser && !Object.hasOwn(queryRow?.payload || {}, 'session_id');
  if (!queryRow || String(queryRow.sequence_num) !== String(history.native_turn_sequence) || queryRow.source !== 'client'
    || queryRow.payload?.type !== 'user' || !sessionless && queryRow.payload.session_id !== history.session_id) return null;
  const entries = (history.events || []).map(event => ({ event, source: history.content?.[event.event_id]?.cowork_agent_final_source }));
  const own = (item, kind) => ownSource(item, kind, history, task);
  const all = kind => entries.filter(item => item.source?.kind === kind
    && (kind === 'init' ? item.source.sdk === task.session_id : item.source.tool === task.tool_id));
  const exactly = kind => { const matches = all(kind); return matches.length === 1 && own(matches[0], kind) ? matches[0] : null; };
  const call = exactly('call'), start = exactly('start'), user = exactly('child_user'), notification = exactly('notification'), result = exactly('result');
  if (!call || !start || !user || !notification || !result) return null;
  const typeOmitted = call.source.agent_type_omitted === true || call.event.cowork_agent_final_identity?.agent_type_omitted === true;
  if (typeOmitted && (!browser || call.source.agent_type_omitted !== true)) return null;
  // Refused/missing identity projections for another occurrence of this tool
  // must not be hidden by the successful sidecar above.
  const resultEvents = entries.filter(({ event }) => event.payload.type === 'user'
    && event.payload.message?.content?.some(b => b.type === 'tool_result' && b.tool_use_id === task.tool_id));
  const callEvents = entries.filter(({ event }) => event.payload.type === 'assistant'
    && event.payload.message?.content?.some(b => b.type === 'tool_use' && b.id === task.tool_id));
  if (resultEvents.length !== 1 || resultEvents[0].event !== result.event || callEvents.length !== 1
    || callEvents[0].event !== call.event) return null;
  const seq = item => Number(item.event.sequence_num);
  const querySequence = Number(history.native_turn_sequence);
  const init = all('init').filter(item => seq(item) > querySequence && seq(item) < seq(call)).at(-1);
  // A child record that states a build states its own session's (the init's); another build is a contradiction.
  if (init && [call, start, user, notification, result].some(item => Object.hasOwn(item.source, 'version') && item.source.version !== init.source.version)) return null;
  if (!init || !own(init, 'init') || !init.source.version
    || !(querySequence < seq(call) && seq(call) < seq(start) && seq(start) < seq(user)
      && seq(user) < seq(notification) && seq(notification) < seq(result))
    || seq(start) !== task.started_sequence
    // The task's own terminal is its typed notification, or (newer builds) a completed task_updated just before it.
    || (browser ? !Number.isSafeInteger(task.terminal_sequence) || task.terminal_sequence > seq(notification) : seq(notification) !== task.terminal_sequence)
    || notification.event.payload.subtype !== 'task_notification' || notification.event.payload.status !== 'completed'
    || start.event.payload.task_id !== task.task_id || notification.event.payload.task_id !== task.task_id
    || result.source.agent !== task.task_id || start.source.agent !== task.task_id || notification.source.agent !== task.task_id
    || user.event.payload.parent_tool_use_id !== task.tool_id
    || call.event.payload.parent_tool_use_id != null || result.event.payload.parent_tool_use_id != null
    || Date.parse(result.event.created_at) < Date.parse(notification.event.created_at)
    || Date.parse(start.event.created_at) < Date.parse(call.event.created_at)
    || Date.parse(user.event.created_at) < Date.parse(start.event.created_at)) return null;
  const prompt = call.source.prompt;
  if (!prompt?.trim() || [start, user, result].some(item => item.source.prompt !== prompt)) return null;
  // An omitted call type has no type evidence of its own. Only admit an
  // exact graph whose sidecars match the browser's independent structural
  // projections of the typed task start, child prompt and completed result.
  // The result's model claim is the metadata switch's (lib/cowork_content_feed.js agreedFinalIdentity): after a switch
  // change the retained event can state it while the sidecar does not, or the reverse. That is the same statement, so the
  // final stays; two different claims still refuse, and the model is attributed only where both state the same one
  // (coworkBrowserChildResolvedModel). Until 2026-12-06 a one-sided claim hid this sub-agent's final reply.
  if (typeOmitted && [init, call, start, user, notification, result].some(({ event, source }) => {
    const identity = cleanCoworkAgentFinalIdentity(event.cowork_agent_final_identity);
    return !identity || identity.refused || !agreedFinalIdentity(identity, cleanCoworkAgentFinalIdentity(source));
  })) return null;
  let text, form = 'structured-agent-tool-use-result';
  if (browser) {
    // The lane's span from its call to its result is whole in the history, so a handback call cannot be missed.
    const span = (history.events || []).filter(e => seq({ event: e }) >= seq(call) && seq({ event: e }) <= seq(result));
    if (span.length !== seq(result) - seq(call) + 1 || new Set(span.map(e => Number(e.sequence_num))).size !== span.length) return null;
    const handback = completedHandbacks(history.events, task.tool_id, { after: seq(call), through: seq(result), sdk: task.session_id }).at(-1);
    if (handback) {
      if (typeOmitted) return null;
      text = handbackMessage(history.content?.[handback.event.event_id], handback.id); form = 'subagent-handback';
    }
    else if (result.event.cowork_agent_final_identity?.handback === true || result.source.handback === true) return null;
    else text = result.source.text?.trim();
    if (!text || text.length > 8000 || !handback && history.content[result.event.event_id]?.results?.[task.tool_id]?.child_final !== text) return null;
  } else {
    text = result.source.text?.trim();
    if (!text || text.length > 8000 || history.content[result.event.event_id]?.results?.[task.tool_id]?.child_final !== text) return null;
  }
  return { text, cowork_native_child_final: true, cowork_native_child_final_source: form,
    cowork_native_child_final_event_id: result.event.event_id, cowork_native_child_final_sequence: String(result.event.sequence_num),
    cowork_native_child_final_stated_at: result.event.created_at, cowork_native_child_final_sdk_version: init.source.version };
}
// A completed report belongs to the same background Agent only when every
// native record joins the Agent's task, tool, SDK and run. This structural
// check also runs on sanitized recordings, which carry none of the report body.
function coworkBackgroundNotificationReport(events, task) {
  if (!Array.isArray(events) || task?.is_backgrounded !== true || task.tool_name !== 'Agent'
    || task.task_type !== 'local_agent' || task.parent_id !== null || task.generation !== 1
    || task.native_status !== 'completed' || !Number.isSafeInteger(task.started_sequence)
    || !Number.isSafeInteger(task.terminal_sequence)) return null;

  const seq = event => Number(event?.sequence_num);
  const owns = event => event?.source === 'worker' && event.payload?.invalid_attribution !== true
    && event.payload?.session_id === task.session_id && event.payload?.uuid === event.event_id;
  const start = events.find(event => seq(event) === task.started_sequence);
  const runId = start?.payload?.run_id;
  if (!owns(start) || start.payload.type !== 'system' || start.payload.subtype !== 'task_started'
    || start.payload.task_type !== 'local_agent' || start.payload.is_backgrounded !== true
    || start.payload.task_id !== task.task_id || start.payload.tool_use_id !== task.tool_id
    || !coworkChildReportRunId(runId)) return null;

  const taskRecords = events.filter(event => {
    const payload = event.payload;
    return seq(event) > task.started_sequence && payload?.type === 'system'
      && ['task_updated', 'task_notification'].includes(payload.subtype)
      && (payload.task_id === task.task_id || payload.run_id === runId);
  });
  const updates = taskRecords.filter(event => event.payload.subtype === 'task_updated'
    && event.payload.status === 'completed');
  const notices = taskRecords.filter(event => event.payload.subtype === 'task_notification');
  if (updates.length !== 1 || notices.length !== 1) return null;
  const [update] = updates, [event] = notices;
  if (taskRecords.some(row => !owns(row) || row.payload.task_id !== task.task_id
    || row.payload.run_id !== runId || (row.payload.tool_use_id != null && row.payload.tool_use_id !== task.tool_id))
    || seq(event) !== task.terminal_sequence || seq(event) <= seq(update)
    || event.payload.tool_use_id !== task.tool_id || event.payload.status !== 'completed'
    || event.payload.summary_is_report !== true) return null;

  const settles = events.filter(row => row.payload?.type === 'result' && row.payload.terminal_origin_run_id === runId);
  if (settles.length !== 1) return null;
  const [settle] = settles;
  if (!owns(settle) || settle.payload.parent_tool_use_id != null || settle.payload.subtype !== 'success'
    || settle.payload.is_error !== false || settle.payload.terminal_origin !== 'task-notification'
    || settle.payload.terminal_origin_producer !== 'session-task' || seq(settle) <= seq(event)) return null;

  const span = events.filter(row => seq(row) >= seq(start) && seq(row) <= seq(settle));
  if (span.length !== seq(settle) - seq(start) + 1 || new Set(span.map(seq)).size !== span.length) return null;
  const childEnds = span.filter(row => row.payload?.cowork_child_end_task_id != null
    && (row.payload.cowork_child_end_task_id === task.task_id || row.payload.parent_tool_use_id === task.tool_id));
  if (childEnds.length !== 1) return null;
  const [child] = childEnds;
  if (!owns(child) || child.payload.type !== 'assistant' || child.payload.parent_tool_use_id !== task.tool_id
    || child.payload.cowork_child_end_task_id !== task.task_id || seq(child) <= seq(start) || seq(child) >= seq(update)
    || span.some(row => row.payload?.parent_tool_use_id === task.tool_id && row.payload?.message?.content?.some(
      block => block.type === 'tool_use' && block.name === 'SubagentHandback'))) return null;

  return { event, child, settle, start, run_id: runId };
}

// A background agent on the browser Cowork route (task.is_backgrounded true; live 2026-11-07 merged-BG4, a bound /chat page): its root
// tool_result is the launch acknowledgement (status async_launched), never its report, and the projection states no Agent-final
// identity for its call, start or acknowledgement (code-watch-signals.js projectCoworkAgentFinalSource refuses run_in_background,
// is_backgrounded and async_launched). Its report is the one rule's hand-back form (lib/browser_code_child_report.js): its own last
// completed SubagentHandback inside its own lane, after its native task_started and no later than its native terminal, in its SDK,
// read from that call's own body-consented content. The identities are the native task joins' (the task's call, start and
// terminal) and the lane's own records; the span from the call to the terminal must be whole, and the turn's init before the call
// must state the build, as for a foreground agent. Until 2026-11-08 a background agent's lane was served with a blank final.
function coworkBrowserBackgroundChildFinal(history, native, task) {
  const query = history.native_turn_id;
  if (!browserHistory(history) || !history.content_optin || history.source_available !== true || native?.source_gap
    || native.current_query !== query || task?.query_id !== query || task.state !== 'done' || task.native_status !== 'completed'
    || task.task_type !== 'local_agent' || task.parent_id !== null || task.generation !== 1 || task.is_backgrounded !== true
    || task.tool_name !== 'Agent' || !Number.isSafeInteger(task.started_sequence) || !Number.isSafeInteger(task.terminal_sequence)) return null;
  const events = history.events || [], seq = event => Number(event.sequence_num);
  const queryRow = events.find(event => event.event_id === query);
  if (!queryRow || String(queryRow.sequence_num) !== String(history.native_turn_sequence) || queryRow.source !== 'client'
    || queryRow.payload?.type !== 'user' || Object.hasOwn(queryRow.payload, 'session_id') && queryRow.payload.session_id !== history.session_id) return null;
  // The call: the one record of the task's tool_use, a root assistant of the task's SDK between the query and the task's start.
  const calls = events.filter(e => (e.payload?.message?.content || []).some(b => b?.type === 'tool_use' && b.id === task.tool_id));
  const call = calls[0];
  if (calls.length !== 1 || call.source !== 'worker' || call.payload.type !== 'assistant' || call.payload.parent_tool_use_id != null
    || call.payload.invalid_attribution || call.payload.session_id !== task.session_id || call.payload.uuid !== call.event_id
    || !(seq(queryRow) < seq(call) && seq(call) < task.started_sequence)) return null;
  const init = events.filter(e => seq(e) > seq(queryRow) && seq(e) < seq(call))
    .map(event => ({ event, source: history.content?.[event.event_id]?.cowork_agent_final_source }))
    .filter(item => item.source?.kind === 'init' && item.source.sdk === task.session_id).at(-1);
  if (!init || !ownSource(init, 'init', history, task) || !init.source.version) return null;
  // The lane's span from its call to its terminal is whole, so a later hand-back cannot be missed.
  const span = events.filter(e => seq(e) >= seq(call) && seq(e) <= task.terminal_sequence);
  if (span.length !== task.terminal_sequence - seq(call) + 1 || new Set(span.map(seq)).size !== span.length) return null;
  const handback = completedHandbacks(events, task.tool_id, { after: task.started_sequence, through: task.terminal_sequence, sdk: task.session_id }).at(-1);
  if (handback) {
    const { event } = handback;
    if (event.payload.uuid !== event.event_id) return null;
    const text = handbackMessage(history.content?.[event.event_id], handback.id);
    if (!text || text.length > 8000) return null;
    return { text, cowork_native_child_final: true, cowork_native_child_final_source: 'subagent-handback',
      cowork_native_child_final_event_id: event.event_id, cowork_native_child_final_sequence: String(event.sequence_num),
      cowork_native_child_final_stated_at: event.created_at, cowork_native_child_final_sdk_version: init.source.version };
  }
  const report = coworkBackgroundNotificationReport(events, task);
  if (!report) return null;
  const { event, child } = report;
  const text = history.content?.[event.event_id]?.cowork_child_task_report;
  if (typeof text !== 'string' || !text.trim() || text.length > 8000
    || text !== history.content?.[child.event_id]?.text) return null;
  return { text, cowork_native_child_final: true, cowork_native_child_final_source: 'task-notification-report',
    cowork_native_child_final_event_id: event.event_id, cowork_native_child_final_sequence: String(event.sequence_num),
    cowork_native_child_final_stated_at: event.created_at, cowork_native_child_final_sdk_version: init.source.version };
}
// This first source qualification intentionally shares the body-consented full
// prompt graph above. It is a dated native report, not a parent/default model. A background agent states none here: its model is
// on its launch acknowledgement, which no reader qualifies.
function coworkBrowserChildResolvedModel(history, native, task) {
  if (task?.is_backgrounded === true) return null;
  const final = coworkBrowserChildFinal(history, native, task);
  if (!final) return null;
  const source = history.content?.[final.cowork_native_child_final_event_id]?.cowork_agent_final_source;
  const event = history.events.find(e => e.event_id === final.cowork_native_child_final_event_id);
  const identity = event?.cowork_agent_final_identity;
  if (!source || source.resolved_model_refused || !identity || identity.resolved_model_refused
    || typeof source.resolved_model !== 'string' || source.resolved_model !== identity.resolved_model
    || !/^[A-Za-z0-9][A-Za-z0-9._:@[\]+-]{0,95}$/.test(source.resolved_model) || /@[^@]*\./.test(source.resolved_model)) return null;
  return { model: source.resolved_model, model_source: 'native-agent-result-resolved-model',
    model_label: 'Native reported resolved child model', model_semantics: 'native-reported-resolved-child-model',
    cowork_browser_native_child_resolved_model: true,
    model_provenance: { source: 'structured-agent-tool-use-result', semantics: 'native-reported-resolved-child-model',
      consent_scope: 'body-consented-full-prompt-join', native_session_id: history.session_id,
      query_id: history.native_turn_id, sdk_session_id: task.session_id, sdk_version: final.cowork_native_child_final_sdk_version,
      native_task_id: task.task_id, tool_id: task.tool_id, started_sequence: String(task.started_sequence),
      result_event_id: final.cowork_native_child_final_event_id, result_sequence: final.cowork_native_child_final_sequence,
      stated_at: final.cowork_native_child_final_stated_at, model: source.resolved_model } };
}
module.exports = { coworkBackgroundNotificationReport, coworkBrowserChildFinal, coworkBrowserChildResolvedModel };
