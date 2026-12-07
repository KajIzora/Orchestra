'use strict';

const { reduceCodeBrowserBackgroundTasks } = require('./claude_code_browser_background_tasks');

const seq = event => Number(event.sequence_num);
const agrees = (payload, key, value) => !Object.hasOwn(payload, key) || payload[key] === value;
const ownsQuery = (payload, query) => agrees(payload, 'user_message_uuid', query)
  && (!Object.hasOwn(payload, 'user_message_uuids') || Array.isArray(payload.user_message_uuids)
    && payload.user_message_uuids.length === 1 && payload.user_message_uuids[0] === query);
const isNative = event => !event.payload.invalid_attribution && event.payload.uuid === event.event_id;

// The worker's Stop teardown can patch an already completed Agent to killed
// while stopping the Agent's still-running Bash job. Keep the Agent's own
// proved terminal and the job's separate stop. The recording stays unchanged.
function reduceDesktopCoworkTaskFacts(events, options, snapshot) {
  const facts = reduceCodeBrowserBackgroundTasks(events, options);
  const [refusal] = facts.refusals;
  if (facts.refusals.length !== 1 || refusal.problem !== 'native_task_terminal_regression') return facts;
  const query = snapshot?.native_turn_id;
  const stop = events.find(event => event.event_id === snapshot?.native_terminal_event_id);
  const cancel = stop?.payload;
  if (!query || !stop || stop.source !== 'worker' || !isNative(stop) || cancel.parent_tool_use_id != null
    || cancel.type !== 'result' || cancel.subtype !== 'error_during_execution' || cancel.is_error !== true
    || cancel.terminal_reason !== 'aborted_tools' || cancel.terminal_origin !== 'human'
    || cancel.user_message_uuid !== query || !ownsQuery(cancel, query) || !cancel.session_id) return facts;
  const sdk = cancel.session_id;
  const ownedRoot = event => isNative(event) && event.payload.parent_tool_use_id == null
    && agrees(event.payload, 'session_id', sdk) && ownsQuery(event.payload, query);
  const teardown = events.find(event => seq(event) === refusal.sequence);
  if (!teardown || teardown.source !== 'worker' || !ownedRoot(teardown) || teardown.payload.session_id !== sdk
    || teardown.payload.subtype !== 'task_updated' || teardown.payload.status !== 'killed' || seq(teardown) >= seq(stop)) return facts;
  const agents = facts.task_generations.filter(task => task.task_id === teardown.payload.task_id);
  if (agents.length !== 1) return facts;
  const [agent] = agents;
  if (agent.task_type !== 'local_agent' || agent.session_id !== sdk || agent.query_id !== query || agent.parent_id !== null
    || agent.native_status !== 'completed' || !agrees(teardown.payload, 'tool_use_id', agent.tool_id)) return facts;
  const completed = events.filter(event => event.source === 'worker' && ownedRoot(event) && event.payload.session_id === sdk
    && event.payload.subtype === 'task_notification' && event.payload.task_id === agent.task_id
    && event.payload.tool_use_id === agent.tool_id && event.payload.status === 'completed');
  if (completed.length !== 1 || seq(completed[0]) !== agent.terminal_sequence) return facts;
  const interrupts = events.filter(event => event.source === 'client' && ownedRoot(event) && event.payload.type === 'control_request'
    && event.payload.request?.subtype === 'interrupt' && event.payload.request_id
    && seq(event) > seq(completed[0]) && seq(event) < seq(teardown));
  if (interrupts.length !== 1) return facts;
  const [interrupt] = interrupts;
  const acks = events.filter(event => event.source === 'worker' && ownedRoot(event) && event.payload.type === 'control_response'
    && event.payload.response?.subtype === 'success' && event.payload.response.request_id === interrupt.payload.request_id
    && seq(event) > seq(teardown) && seq(event) < seq(stop));
  if (acks.length !== 1) return facts;
  const stoppedJobs = facts.task_generations.filter(task => task.task_type === 'local_bash' && task.tool_name === 'Bash'
    && task.parent_id === agent.child_id && task.query_id === query && task.session_id === sdk && task.is_backgrounded === true
    && task.state === 'stopped' && task.started_sequence < seq(interrupt)
    && task.terminal_sequence > seq(teardown) && task.terminal_sequence < seq(acks[0]));
  if (stoppedJobs.length !== 1 || facts.tasks.some(task => task.state === 'running')) return facts;
  const [job] = stoppedJobs;
  const jobStopped = events.find(event => seq(event) === job.terminal_sequence);
  if (!jobStopped || !ownedRoot(jobStopped) || jobStopped.payload.subtype !== 'task_notification'
    || jobStopped.payload.tool_use_id !== job.tool_id) return facts;
  const jobKilled = events.find(event => ownedRoot(event) && event.source === 'worker' && event.payload.session_id === sdk
    && event.payload.subtype === 'task_updated' && event.payload.task_id === job.task_id && event.payload.status === 'killed'
    && seq(event) > seq(teardown) && seq(event) < seq(jobStopped));
  if (!jobKilled) return facts;

  // Keep the sequence contiguous for the SDK reducer. Only this redundant
  // task-status patch is inert in the task-lifecycle view.
  const lifecycleEvents = events.map(event => event === teardown
    ? { ...event, event_type: 'unsupported', payload: { type: 'unsupported', uuid: event.event_id } } : event);
  const joined = reduceCodeBrowserBackgroundTasks(lifecycleEvents, options);
  return joined.source_gap ? facts : { ...joined, desktop_stop_teardown: { stop_sequence: seq(stop), sdk } };
}

// A bare same-SDK notification after exact teardown is not an Agent handback.
// A new send, tool, gate, or other native episode takes the ordinary path.
function hasOnlyDesktopCoworkStopCleanup(events, teardown) {
  if (!teardown) return false;
  let opened = false, ended = false;
  for (const event of events) {
    if (seq(event) <= teardown.stop_sequence) continue;
    const p = event.payload;
    if (ended || !isNative(event) || event.source !== 'worker' || p.parent_tool_use_id != null
      || p.session_id !== teardown.sdk || ['user_message_uuid', 'user_message_uuids', 'task_id', 'run_id',
        'terminal_origin_run_id', 'tool_use_id'].some(key => Object.hasOwn(p, key))) return false;
    if (!opened && p.type === 'system' && p.subtype === 'init') opened = true;
    else if (!opened) return false;
    else if (p.type === 'result' && p.subtype === 'success' && p.is_error === false && p.terminal_reason === 'completed'
      && p.stop_reason === 'end_turn' && p.terminal_origin === 'task-notification'
      && p.terminal_origin_producer === 'session-task') ended = true;
    else if (p.type !== 'assistant' || p.message?.content?.some(block => block.type === 'tool_use')) return false;
  }
  return true;
}

module.exports = { reduceDesktopCoworkTaskFacts, hasOnlyDesktopCoworkStopCleanup };
