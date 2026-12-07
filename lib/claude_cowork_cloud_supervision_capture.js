'use strict';

// A scoped native AX witness for a finite Cowork Monitor task stopped with
// TaskStop. This does not establish a served feed, stdout bytes, or general
// supervision of arbitrary background work.
const crypto = require('node:crypto');

const SCENARIO = 'native-monitor-supervision-stop';
const POLICY = 'hold_monitor_until_matching_native_task_stop';
const MODEL = 'Sonnet 5 Low';
const SHA = /^[a-f0-9]{64}$/;
const SESSION = /^cse_[A-Za-z0-9]{1,160}$/;
const TASK = /^[A-Za-z0-9]{3,64}$/;
const hash = value => crypto.createHash('sha256').update(String(value)).digest('hex');
const fail = reason => { throw new Error(`Cloud Cowork supervision capture refusal: ${reason}`); };
const shape = (value, keys) => value && typeof value === 'object'
  && !Array.isArray(value) && Object.keys(value).sort().join('|') === keys.slice().sort().join('|');
const count = (rows, role, field, value) => rows.filter(row => row?.role === role
  && row[field] === value).length;
const value = row => String(row?.value_preview || '');

function nativeMonitor(body, options) {
  const card = body.findIndex(row => row?.role === 'AXButton'
    && row.title === 'Monitor');
  if (card < 0) return false;
  const nextCard = body.findIndex((row, index) => index > card
    && row?.role === 'AXButton' && row.title === 'Stopping task');
  const segment = body.slice(card, nextCard < 0 ? undefined : nextCard);
  const request = segment.findIndex(row => row?.role === 'AXStaticText'
    && value(row) === 'Request');
  const response = segment.findIndex((row, index) => index > request
    && row?.role === 'AXStaticText' && value(row) === 'Response');
  if (request < 0 || response < 0) return false;
  const requestRows = segment.slice(request + 1, response);
  const responseText = segment.slice(response + 1).map(value).join('');
  if (count(requestRows, 'AXStaticText', 'value_preview', 'command') !== 1
    || count(requestRows, 'AXStaticText', 'value_preview', `"${options.command}"`) !== 1
    || count(requestRows, 'AXStaticText', 'value_preview', 'timeout_ms') !== 1
    || count(requestRows, 'AXStaticText', 'value_preview', '55000') !== 1
    || !responseText.includes(`Monitor started (task ${options.taskId}, expires in 55s`))
    fail('native Monitor request/response does not bind finite task');
  return true;
}

function nativeStop(body, options) {
  const card = body.findIndex(row => row?.role === 'AXButton'
    && row.title === 'Stopping task');
  if (card < 0) return false;
  if (body.filter(row => row?.role === 'AXButton'
    && row.title === 'Stopping task').length !== 1) fail('ambiguous TaskStop card');
  const tail = body.slice(card + 1);
  const request = tail.findIndex(row => row?.role === 'AXStaticText'
    && value(row) === 'Request');
  const response = tail.findIndex((row, index) => index > request
    && row?.role === 'AXStaticText' && value(row) === 'Response');
  if (request < 0 || response < 0) return false;
  const requestRows = tail.slice(request + 1, response);
  const responseRows = tail.slice(response + 1);
  const quotedId = `"${options.taskId}"`;
  const command = `"${options.command}"`;
  const stopped = `"Successfully stopped task: ${options.taskId} (${options.command})"`;
  if (count(requestRows, 'AXStaticText', 'value_preview', 'task_id') !== 1
    || count(requestRows, 'AXStaticText', 'value_preview', quotedId) !== 1
    || count(responseRows, 'AXStaticText', 'value_preview', 'task_id') !== 1
    || count(responseRows, 'AXStaticText', 'value_preview', quotedId) !== 1
    || count(responseRows, 'AXStaticText', 'value_preview', 'task_type') !== 1
    || count(responseRows, 'AXStaticText', 'value_preview', '"local_bash"') !== 1
    || count(responseRows, 'AXStaticText', 'value_preview', stopped) !== 1
    || count(responseRows, 'AXStaticText', 'value_preview', command) !== 1)
    fail('native TaskStop request/response does not bind Monitor task');
  return true;
}

function observe(frame, options) {
  if (!Number.isSafeInteger(frame?.poll_index) || !Number.isSafeInteger(frame?.t_ms)
    || !Array.isArray(frame.rows)) fail('indexed native AX frame required');
  const base = { poll_index: frame.poll_index, t_ms: frame.t_ms,
    turn_key: options.turnKey, ax_sha256: hash(JSON.stringify(frame.rows)) };
  const unknown = () => ({ ...base, source_available: false,
    monitor_visible: false, parent_settled: false, line_count: 0,
    stop_requested: false, stop_reported: false, native_stop_verified: false,
    line_three_output: false, orchestra_state: 'unknown' });
  const pages = frame.rows.filter(row => row?.role === 'AXWebArea'
    && /^https:\/\/claude\.ai\/cowork\//.test(String(row.url || '')));
  if (!pages.length) return unknown();
  if (pages.length !== 1 || pages[0].url !== `https://claude.ai/cowork/${options.sessionId}`)
    fail('foreign or ambiguous Cowork page');
  if (count(frame.rows, 'AXPopUpButton', 'title', 'Manual') !== 1
    || count(frame.rows, 'AXPopUpButton', 'description', `Model: ${MODEL}`) !== 1)
    fail('Manual/Sonnet 5 Low route drift');
  const user = frame.rows.filter(row => row?.role === 'AXHeading'
    && String(row.title || '').startsWith('You said: ')
    && row.title.includes(options.promptMarker));
  if (!user.length) return unknown();
  if (user.length !== 1) fail('ambiguous owned user turn');
  const start = frame.rows.indexOf(user[0]);
  if (frame.rows.slice(start + 1).some(row => row?.role === 'AXHeading'
    && String(row.title || '').startsWith('You said: ')))
    fail('newer user turn appeared');
  const end = frame.rows.findIndex((row, index) => index > start
    && row?.role === 'AXTextArea' && row.description === 'Write your prompt to Claude');
  const body = frame.rows.slice(start + 1, end < 0 ? undefined : end);
  const monitorVisible = count(body, 'AXStaticText', 'value_preview', 'Using Monitor…') === 1
    && count(body, 'AXButton', 'title', 'Monitor') === 1;
  const parent = count(body, 'AXStaticText', 'value_preview', options.parentLine) === 1;
  const lines = options.lines.slice(0, 2);
  const lineCount = lines.reduce((n, line, i) => n === i
    && count(body, 'AXStaticText', 'value_preview', line) === 1 ? n + 1 : n, 0);
  if (lines.some((line, i) => i >= lineCount
    && count(body, 'AXStaticText', 'value_preview', line)) || lineCount && !parent)
    fail('Monitor line order or parent identity drift');
  const stopRequested = body.some(row => row?.role === 'AXButton'
    && row.title === 'Stopping task')
    || body.some(row => row?.role === 'AXStaticText'
      && /^(?:TaskStop|TaskStop )$/.test(value(row)));
  const stopReported = body.some(row => row?.role === 'AXStaticText'
    && value(row).startsWith(options.stopReportPrefix));
  const nativeStopVerified = nativeStop(body, options);
  const lineThreeOutput = count(body, 'AXStaticText', 'value_preview', options.lines[2]) > 0;
  if (lineThreeOutput || stopRequested && lineCount < 2
    || nativeStopVerified && !stopReported
    || count(body, 'AXButton', 'title', 'Run command')
    || count(body, 'AXButton', 'title', 'Approve command'))
    fail(`premature stop, third-line output, or foreign command card at poll ${frame.poll_index}`);
  const settled = count(frame.rows, 'AXStaticText', 'value_preview',
    'Claude finished the response') === 1
    && count(frame.rows, 'AXGroup', 'description', 'Message 9 of 9') === 1
    && count(frame.rows, 'AXGroup', 'description', 'Currently streaming message') === 0
    && count(frame.rows, 'AXButton', 'description', 'Stop response') === 0;
  const done = nativeStopVerified && settled;
  return { ...base, source_available: true, monitor_visible: monitorVisible,
    parent_settled: parent && settled, line_count: lineCount,
    stop_requested: stopRequested, stop_reported: stopReported,
    native_stop_verified: nativeStopVerified, line_three_output: lineThreeOutput,
    orchestra_state: done ? 'done' : 'working' };
}

function reduce(trace, turnKey) {
  if (!Array.isArray(trace) || trace.length < 40 || !SHA.test(turnKey || ''))
    fail('continuous native supervision lifecycle missing');
  let previousIndex = null, previousTime = -1;
  let monitor = false, parent = false, lineCount = 0, requested = false;
  let reported = false, stopped = false, finalAt = null;
  const events = [];
  for (const row of trace) {
    if (!shape(row, ['poll_index', 't_ms', 'turn_key', 'ax_sha256',
      'source_available', 'monitor_visible', 'parent_settled', 'line_count',
      'stop_requested', 'stop_reported', 'native_stop_verified',
      'line_three_output', 'orchestra_state'])
      || !Number.isSafeInteger(row.poll_index)
      || previousIndex !== null && row.poll_index !== previousIndex + 1
      || !Number.isSafeInteger(row.t_ms) || row.t_ms <= previousTime
      || row.turn_key !== turnKey || !SHA.test(row.ax_sha256 || '')
      || ['source_available', 'monitor_visible', 'parent_settled',
        'stop_requested', 'stop_reported', 'native_stop_verified',
        'line_three_output'].some(key => typeof row[key] !== 'boolean')
      || !Number.isInteger(row.line_count) || row.line_count < 0
      || row.line_count > 2 || row.line_three_output)
      fail('indexed exact-turn AX trace malformed');
    previousIndex = row.poll_index; previousTime = row.t_ms;
    if (!row.source_available) {
      if (row.orchestra_state !== 'unknown' || row.monitor_visible
        || row.parent_settled || row.line_count || row.stop_requested
        || row.stop_reported || row.native_stop_verified)
        fail('source loss cannot clear task');
      continue;
    }
    if (row.orchestra_state !== (row.native_stop_verified
      && row.parent_settled ? 'done' : 'working'))
      fail('premature supervision clear');
    if (row.monitor_visible && !monitor) {
      if (parent || row.line_count) fail('Monitor start arrived late');
      monitor = true;
      events.push({ type: 'monitor_started', t_ms: row.t_ms, turn_key: turnKey });
    }
    if (row.parent_settled && !parent) {
      if (!monitor || row.line_count || row.stop_requested)
        fail('parent settle lacks Monitor provenance');
      parent = true;
      events.push({ type: 'parent_settled_with_monitor', t_ms: row.t_ms,
        turn_key: turnKey });
    }
    if (row.line_count < lineCount || row.line_count > lineCount + 1
      || row.line_count && !parent) fail('Monitor line sequence broken');
    if (row.line_count > lineCount) {
      lineCount = row.line_count;
      events.push({ type: 'monitor_line', line: lineCount, t_ms: row.t_ms,
        turn_key: turnKey });
    }
    if (row.stop_requested && !requested) {
      if (lineCount !== 2) fail('TaskStop requested before second line');
      requested = true;
      events.push({ type: 'task_stop_requested', t_ms: row.t_ms,
        turn_key: turnKey });
    }
    if (row.stop_reported && !reported) {
      if (!requested) fail('TaskStop report lacks request');
      reported = true;
    }
    if (row.native_stop_verified && !stopped) {
      if (!reported || !row.parent_settled) fail('native TaskStop lacks settled report');
      stopped = true;
      finalAt = row.t_ms;
      events.push({ type: 'native_task_stopped', t_ms: row.t_ms,
        turn_key: turnKey });
    }
    if (stopped && row.orchestra_state !== 'done'
      && row.parent_settled) fail('TaskStop done state regressed');
  }
  if (!monitor || !parent || lineCount !== 2 || !requested || !reported
    || !stopped || events.length !== 6
    || previousTime - events.find(row => row.type === 'monitor_line'
      && row.line === 2).t_ms < 30000
    || previousTime - finalAt < 30000)
    fail('finite post-stop observation window incomplete');
  return { events, hold_policy: POLICY, final_state: 'done',
    post_stop_observation_ms: previousTime - finalAt };
}

function replayCloudCoworkSupervisionCapture(recording) {
  try {
    if (!shape(recording, ['version', 'capture_contract', 'provider', 'bank_provider',
      'source', 'execution_mode', 'scenario', 'run_id', 'recorded_at', 'privacy',
      'model', 'model_source', 'watch_link', 'raw_trace_sha256',
      'expanded_stop_ax_sha256', 'ax_lifecycle', 'poll_count', 'runtime_events',
      'hold_policy', 'served_feed_verified', 'observation_time_semantics',
      'latency_claim', 'cua_send', 'expected'])
      || recording.version !== 1 || recording.capture_contract !== 1
      || recording.provider !== 'claude_cloud_cowork'
      || recording.bank_provider !== 'claude-cloud-cowork'
      || recording.source !== 'local' || recording.execution_mode !== 'cloud'
      || recording.scenario !== SCENARIO
      || !/^cowork-supervision-[a-f0-9]{16}$/.test(recording.run_id || '')
      || !['private_compact', 'sanitized_compact'].includes(recording.privacy)
      || recording.model !== MODEL || recording.model_source !== 'native_ax_popup'
      || !SHA.test(recording.raw_trace_sha256 || '')
      || !SHA.test(recording.expanded_stop_ax_sha256 || '')
      || recording.hold_policy !== POLICY || recording.served_feed_verified !== false
      || recording.observation_time_semantics !== 'native_ax_poll_read'
      || recording.latency_claim !== 'none'
      || !shape(recording.expected, ['clears', 'outcome', 'max_signal_latency_ms'])
      || recording.expected.clears !== true || recording.expected.outcome !== 'done'
      || recording.expected.max_signal_latency_ms !== null)
      fail('recording contract malformed');
    const date = recording.recorded_at;
    if (recording.privacy === 'private_compact'
      ? !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(date || '')
        || new Date(date).toISOString() !== date
      : !/^\d{4}-\d\d-\d\d$/.test(date || '')
        || new Date(`${date}T00:00:00.000Z`).toISOString().slice(0, 10) !== date)
      fail('capture date malformed');
    const link = recording.watch_link;
    if (!shape(link, ['kind', 'provider', 'surface', 'source',
      'execution_mode', 'session_id', 'native_turn_id', 'turn_key'])
      || link.kind !== 'ide_agent' || link.provider !== recording.provider
      || link.surface !== 'cowork' || link.source !== 'local'
      || link.execution_mode !== 'cloud' || !SESSION.test(link.session_id || '')
      || link.native_turn_id !== `ax-cowork:${link.session_id}:8`
      || !SHA.test(link.turn_key || '')) fail('exact Cowork watch link malformed');
    if (!shape(recording.cua_send, ['source', 'semantics', 't_ms', 'session_id'])
      || recording.cua_send.source !== 'native_cua'
      || recording.cua_send.semantics !== 'native_send_click'
      || recording.cua_send.session_id !== link.session_id
      || !Number.isSafeInteger(recording.cua_send.t_ms)
      || !Array.isArray(recording.ax_lifecycle)
      || recording.poll_count !== recording.ax_lifecycle.length
      || recording.cua_send.t_ms >= recording.ax_lifecycle[0]?.t_ms
      || recording.ax_lifecycle[0].t_ms - recording.cua_send.t_ms > 10000
      || recording.privacy === 'sanitized_compact'
        && (recording.cua_send.t_ms !== 0
          || recording.ax_lifecycle[0]?.poll_index !== 0
          || !/^cse_[a-f0-9]{24}$/.test(link.session_id)
          || new Set(recording.ax_lifecycle.map(row => row.ax_sha256)).size
            !== recording.ax_lifecycle.length))
      fail('send or sanitized poll bound malformed');
    const result = reduce(recording.ax_lifecycle, link.turn_key);
    if (JSON.stringify(recording.runtime_events) !== JSON.stringify(result.events))
      fail('stored events differ from AX replay');
    return { pass: true, failures: [], scenario: SCENARIO, outcome: 'done',
      cleared: true, events: result.events, hold_policy: POLICY,
      post_stop_observation_ms: result.post_stop_observation_ms,
      limits: { served_feed: false, raw_stdout: false, raw_exit_status: false,
        latency: 'unmeasured', finite_stop_only: true } };
  } catch (error) {
    return { pass: false, failures: [String(error.message || error)],
      scenario: recording?.scenario, outcome: 'unknown', cleared: false, events: [] };
  }
}

function buildCloudCoworkSupervisionCapture({ frames, expandedStopRows, options,
  rawTraceSha256, recordedAt, sendAtMs } = {}) {
  if (!Array.isArray(frames) || !Array.isArray(expandedStopRows)
    || !SESSION.test(options?.sessionId || '') || !TASK.test(options?.taskId || '')
    || typeof options.promptMarker !== 'string' || !options.promptMarker
    || typeof options.parentLine !== 'string' || !options.parentLine
    || typeof options.stopReportPrefix !== 'string' || !options.stopReportPrefix
    || !Array.isArray(options.lines) || options.lines.length !== 3
    || options.lines.some(line => typeof line !== 'string' || !line)
    || typeof options.command !== 'string' || !options.command
    || !SHA.test(rawTraceSha256 || '') || !Number.isSafeInteger(sendAtMs))
    fail('exact native supervision context missing');
  const turnKey = hash(`${options.sessionId}:8:${options.promptMarker}:${options.taskId}`);
  const opts = { ...options, turnKey };
  const expanded = observe({ poll_index: 0, t_ms: sendAtMs + 1,
    rows: expandedStopRows }, opts);
  const expandedUser = expandedStopRows.findIndex(row => row?.role === 'AXHeading'
    && String(row.title || '').startsWith('You said: ')
    && row.title.includes(options.promptMarker));
  if (expandedUser < 0 || !nativeMonitor(expandedStopRows.slice(expandedUser + 1), opts))
    fail('expanded native Monitor witness missing');
  if (!expanded.native_stop_verified || expanded.orchestra_state !== 'done')
    fail('expanded native TaskStop witness missing');
  const trace = frames.map(frame => observe(frame, opts));
  const result = reduce(trace, turnKey);
  const recording = { version: 1, capture_contract: 1,
    provider: 'claude_cloud_cowork', bank_provider: 'claude-cloud-cowork',
    source: 'local', execution_mode: 'cloud', scenario: SCENARIO,
    run_id: `cowork-supervision-${turnKey.slice(0, 16)}`,
    recorded_at: recordedAt, privacy: 'private_compact', model: MODEL,
    model_source: 'native_ax_popup',
    watch_link: { kind: 'ide_agent', provider: 'claude_cloud_cowork',
      surface: 'cowork', source: 'local', execution_mode: 'cloud',
      session_id: options.sessionId,
      native_turn_id: `ax-cowork:${options.sessionId}:8`, turn_key: turnKey },
    raw_trace_sha256: rawTraceSha256,
    expanded_stop_ax_sha256: hash(JSON.stringify(expandedStopRows)),
    ax_lifecycle: trace, poll_count: trace.length, runtime_events: result.events,
    hold_policy: POLICY, served_feed_verified: false,
    observation_time_semantics: 'native_ax_poll_read', latency_claim: 'none',
    cua_send: { source: 'native_cua', semantics: 'native_send_click',
      t_ms: sendAtMs, session_id: options.sessionId },
    expected: { clears: true, outcome: 'done', max_signal_latency_ms: null } };
  const verdict = replayCloudCoworkSupervisionCapture(recording);
  if (!verdict.pass) fail(verdict.failures.join('; '));
  return recording;
}

function sanitizeCloudCoworkSupervisionCapture(input) {
  if (input?.privacy !== 'private_compact'
    || !replayCloudCoworkSupervisionCapture(input).pass)
    fail('cannot sanitize invalid private capture');
  const secret = crypto.randomBytes(32);
  const alias = (namespace, value) => crypto.createHmac('sha256', secret)
    .update(`${namespace}:${value}`).digest('hex');
  const session = `cse_${alias('session', input.watch_link.session_id).slice(0, 24)}`;
  const turnKey = alias('turn', input.watch_link.turn_key);
  const sendAt = input.cua_send.t_ms;
  const firstIndex = input.ax_lifecycle[0].poll_index;
  const trace = input.ax_lifecycle.map((row, index) => ({
    ...row, poll_index: row.poll_index - firstIndex, t_ms: row.t_ms - sendAt,
    turn_key: turnKey, ax_sha256: alias('ax', `${index}:${row.ax_sha256}`) }));
  const output = { ...input, privacy: 'sanitized_compact',
    run_id: `cowork-supervision-${alias('run', input.run_id).slice(0, 16)}`,
    recorded_at: input.recorded_at.slice(0, 10),
    watch_link: { ...input.watch_link, session_id: session,
      native_turn_id: `ax-cowork:${session}:8`, turn_key: turnKey },
    raw_trace_sha256: alias('source', input.raw_trace_sha256),
    expanded_stop_ax_sha256: alias('expanded', input.expanded_stop_ax_sha256),
    ax_lifecycle: trace, runtime_events: reduce(trace, turnKey).events,
    cua_send: { ...input.cua_send, t_ms: 0, session_id: session } };
  const publicText = JSON.stringify(output);
  if (!replayCloudCoworkSupervisionCapture(output).pass
    || [input.watch_link.session_id, input.watch_link.turn_key,
      input.run_id, input.raw_trace_sha256, input.expanded_stop_ax_sha256,
      input.recorded_at, String(input.cua_send.t_ms)].some(privateValue =>
      publicText.includes(privateValue)))
    fail('sanitized replay or redaction failed');
  return output;
}

module.exports = { buildCloudCoworkSupervisionCapture,
  sanitizeCloudCoworkSupervisionCapture,
  replayCloudCoworkSupervisionCapture };
