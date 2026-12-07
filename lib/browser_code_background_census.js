'use strict';

/*
 * Claude Code in the browser: the background-work census served beside the lifecycle
 * (row.lifecycle.background_tasks + background_source_status), the same shape the Claude CLI,
 * Codex, Grok and AGY censuses serve and the board's backgroundTasksModel renders.
 *
 * SOURCE  The session's own native task records in its complete durable history
 *         (`/v1/code/sessions/<id>/events`, re-read by the page observer every few seconds and
 *         posted structurally), already reduced by reduceCodeBrowserBackgroundTasks
 *         (lib/claude_code_browser_background_tasks.js) inside the Code store:
 *   LAUNCH  system/task_started {task_id, tool_use_id, task_type, is_backgrounded:true}, joined to
 *           its own assistant tool_use: Bash -> shell, Monitor -> monitor (both local_bash),
 *           Agent/Task -> agent (local_agent; a SendMessage resume is a later generation of the
 *           same agent task). A child's own background Bash keeps its owning child lane.
 *   END     task_updated / task_notification with a terminal status (completed, failed, killed,
 *           stopped, cancelled). An ended task leaves the list. A launch acknowledgment, a
 *           notification's prose or a root reply never ends one.
 *   CENSUS  'available' only while the page states the session's complete history (the store's
 *           current source: fresh, complete, at most 500 events) and every task record joined;
 *           otherwise 'unavailable', still listing what was last observed (never an empty
 *           "nothing runs" claim).
 * A task is confirmed running only by a current observation at most FRESHNESS_MS old; an older one
 * is served as last observed ('stale'), like every other census.
 * Command and description come only from the body-consented content record of the launching
 * tool_use: a Bash command (as the extension sends it: whitespace collapsed, first 200 characters),
 * a Monitor's own command/description (its input as complete JSON; a cut input states neither), an
 * Agent's own description. Nothing is read without that consent.
 * SCOPE   The census exists only while the retained history states a backgrounded native task that
 *         the reduced records do not show natively ended (running, or not accountable). A session
 *         that never launched background work, or whose every background task has its own native
 *         terminal, gets no census keys at all: its served row is exactly what it was before this
 *         census existed (a retained earlier turn's finished job changes nothing).
 * OUTPUT  A Monitor's streamed output, only where the page itself requested it: while the session's
 *         Background tasks panel shows the running task, the page's get_task_output requests and the
 *         worker's answers (the whole output so far, its byte count and truncation flag), and after the end
 *         its read of the task's own output file (extensions/chat-watch/code-watch-signals.js
 *         taskOutputFrames joins each response to its request by request_id and the request to the task).
 *         The newest such answer of the task's own generation is served as `streamed_output` on its entry:
 *         its native clock (`stated_at`, the response record's created_at), sequence and request, the byte
 *         count and truncation flag, and -- with the same body consent as command and description -- the
 *         newest part of the output text (`output`; `output_cut` when the text was longer). With the panel
 *         closed the history holds no answer and the entry has no `streamed_output`. Orchestra never asks.
 */

const code = require('../extensions/chat-watch/code-watch-signals');

const SOURCE = 'code-native-task-records';
const OUTPUT_SOURCE = 'code-native-task-output';
const FRESHNESS_MS = 30000;
const MAX_TASKS = 128;
const ID = /^[A-Za-z0-9_.:-]{1,200}$/;
const ENDED = new Set(['done', 'failed', 'killed', 'stopped', 'cancelled']);
const text = (value, max) => typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : '';
// A backgrounded start, or a Monitor's own kind (monitor_mcp on the 2.1.320 workers, which states no is_backgrounded:
// lib/claude_code_browser_background_tasks.js MONITOR_TASK_KINDS), whose task runs in the background by its nature.
const { MONITOR_TASK_KINDS } = require('./claude_code_browser_background_tasks');
const backgroundStarts = events => (Array.isArray(events) ? events : []).filter(event => event?.source === 'worker'
  && event.payload?.type === 'system' && event.payload.subtype === 'task_started'
  && (event.payload.is_backgrounded === true || MONITOR_TASK_KINDS.has(event.payload.task_type)));

/** True when the retained history itself states a backgrounded native task launch. */
function statesBackgroundTask(events) { return backgroundStarts(events).length > 0; }

/**
 * True when some stated background launch is not shown natively ended by the reduced task records:
 * still running, or a launch the reducer could not account for (unknown, refused, missing).
 */
function hasOpenBackgroundTask(events, lifecycle) {
  const latest = new Map((Array.isArray(lifecycle?.tasks) ? lifecycle.tasks : []).map(task => [task?.task_id, task]));
  return backgroundStarts(events).some(event => {
    const task = ID.test(event.payload.task_id || '') ? latest.get(event.payload.task_id) : null;
    // A launch after the latest recorded terminal of its task id (a refused resume) is unaccounted.
    return !task || !ENDED.has(task.state) || !(Number(event.sequence_num) <= task.terminal_sequence);
  });
}

function kindOf(task) {
  return task.task_type === 'local_agent' ? 'agent' : task.tool_name === 'Monitor' ? 'monitor' : 'shell';
}

/** The content record of the one assistant row that published this tool_use, or null. */
function launchInput(history, toolId) {
  if (!ID.test(toolId || '')) return null;
  const rows = history.events.filter(event => event?.source === 'worker' && event.payload?.type === 'assistant'
    && !event.payload.invalid_attribution
    && (event.payload.message?.content || []).some(block => block?.type === 'tool_use' && block.id === toolId));
  if (rows.length !== 1) return null;
  const record = history.content?.[rows[0].event_id]?.tools?.[toolId];
  return record && typeof record === 'object' && !Array.isArray(record) ? record : null;
}

function describe(history, task) {
  const kind = kindOf(task);
  if (kind === 'agent') return { description: text(launchInput(history, task.original_tool_id || task.tool_id)?.name, 120) };
  const detail = launchInput(history, task.tool_id)?.detail;
  if (kind === 'shell') return { command: text(detail, 200) };
  let input = null;
  try { input = typeof detail === 'string' ? JSON.parse(detail) : null; } catch { input = null; }
  return input && typeof input === 'object' && !Array.isArray(input)
    ? { command: text(input.command, 200), description: text(input.description, 200) } : {};
}

/**
 * The newest task-output answer the history joins to this Monitor task's own generation (see OUTPUT), or
 * null. A frame is the structural `code_task_output` of the store's history: on the client request (its
 * kind and the task it names) and on the worker's successful response with the same request_id.
 */
function streamedOutput(history, task, bodyAllowed) {
  if (kindOf(task) !== 'monitor') return null;
  const requests = new Map();
  let latest = null;
  for (const event of history.events) {
    const p = event?.payload, frame = p?.code_task_output;
    if (!frame || frame.task_id !== task.task_id || p.invalid_attribution) continue;
    const sequence = Number(event.sequence_num);
    if (!Number.isSafeInteger(sequence) || sequence <= task.started_sequence) continue;
    if (event.source === 'client' && p.type === 'control_request' && frame.role === 'request' && frame.kind === p.request?.subtype
      && ID.test(p.request_id || '')) requests.set(p.request_id, frame.kind);
    else if (event.source === 'worker' && p.type === 'control_response' && frame.role === 'response'
      && p.response?.subtype === 'success' && requests.get(p.response.request_id) === frame.kind) latest = event;
  }
  if (!latest) return null;
  const frame = latest.payload.code_task_output;
  const content = bodyAllowed ? code.cleanTaskOutput(history.content?.[latest.event_id]?.task_output) : null;
  return {
    source: OUTPUT_SOURCE, kind: frame.kind, request_id: latest.payload.response.request_id, event_id: latest.event_id,
    native_sequence: String(latest.sequence_num), ...(Number.isFinite(Date.parse(latest.created_at || '')) ? { stated_at: latest.created_at } : {}),
    ...(frame.kind === 'get_task_output' ? { total_bytes: frame.total_bytes, truncated: frame.truncated } : { lossy: frame.lossy }),
    ...(content ? { output: content.output, ...(content.output_length > content.output.length ? { output_cut: true } : {}) } : {}),
  };
}

/**
 * The census for one linked Code session, or null when its history states no background task that is
 * still open (see SCOPE). history: the store's codeHistory() view (events, content, task_lifecycle); snapshot: the store's
 * current view of the linked tab (source_available, source_observed_at); bodyAllowed: the watch's
 * current body consent for this exact source.
 */
// `source`: the route's own census source (Cowork browser: COWORK_SOURCE, its own session's task records, read the same way).
const COWORK_SOURCE = 'cowork-native-task-records';
function codeBrowserBackgroundCensus(history, { snapshot = null, bodyAllowed = false, nowMs = Date.now(), source = SOURCE } = {}) {
  if (!history || !Array.isArray(history.events)) return null;
  const lifecycle = history.task_lifecycle && typeof history.task_lifecycle === 'object' ? history.task_lifecycle : null;
  if (!hasOpenBackgroundTask(history.events, lifecycle)) return null;
  const observedMs = Date.parse(snapshot?.source_observed_at || '');
  const current = snapshot?.source_available === true && Number.isFinite(observedMs);
  const complete = !!lifecycle && lifecycle.source_gap === false && Array.isArray(lifecycle.tasks);
  const available = current && complete;
  const fresh = available && Number.isFinite(nowMs) && nowMs >= observedMs && nowMs - observedMs <= FRESHNESS_MS;
  const bySequence = new Map(history.events.map(event => [String(event?.sequence_num), event]));
  const tasks = (Array.isArray(lifecycle?.tasks) ? lifecycle.tasks : [])
    .filter(task => task && task.is_backgrounded === true && ID.test(task.task_id || '')
      && (task.state === 'running' || task.state === 'unknown'))
    .sort((a, b) => a.started_sequence - b.started_sequence || String(a.task_id).localeCompare(String(b.task_id)))
    .slice(0, MAX_TASKS)
    .map(task => {
      const confirmed = fresh && task.state === 'running';
      const startedAt = bySequence.get(String(task.started_sequence))?.created_at;
      const startedMs = Date.parse(startedAt || '');
      const kind = kindOf(task);
      const body = bodyAllowed ? describe(history, task) : {};
      const output = streamedOutput(history, task, bodyAllowed);
      return {
        id: task.task_id, kind, task_type: task.native_task_type || task.task_type, tool_name: task.tool_name, tool_use_id: task.tool_id,
        query_id: task.query_id, sdk_session_id: task.session_id,
        ...(task.task_type === 'local_agent' ? { child_id: task.child_id, generation: task.generation }
          : task.parent_id ? { owning_child_id: task.parent_id } : {}),
        state: task.state === 'running' ? 'running' : 'unknown', native_status: task.native_status,
        started_sequence: String(task.started_sequence),
        ...(Number.isFinite(startedMs) ? { started_at: startedAt, started_ms: startedMs } : {}),
        observed_ms: Number.isFinite(observedMs) ? observedMs : null,
        confirmed_ms: confirmed ? observedMs : null,
        confirmed_running: confirmed,
        observation_state: confirmed ? 'confirmed_running' : 'last_observed',
        source,
        source_status: confirmed ? 'available' : available ? 'stale' : 'unavailable',
        ...(body.description ? { description: body.description } : {}),
        ...(body.command ? { command: body.command } : {}),
        ...(output ? { streamed_output: output } : {}),
      };
    });
  return { source, status: available ? 'available' : 'unavailable', tasks };
}

module.exports = { SOURCE, COWORK_SOURCE, OUTPUT_SOURCE, FRESHNESS_MS, MAX_TASKS, statesBackgroundTask, hasOpenBackgroundTask, streamedOutput, codeBrowserBackgroundCensus };
