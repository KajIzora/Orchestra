'use strict';

// Native Cowork AX proof of one finite Monitor task. A settled numbered message
// is held while the same task may append later notifications. This is capture
// evidence only; no served live-feed, stdout or edge-latency claim follows.
const crypto = require('node:crypto');

const PROVIDER = 'claude_cloud_cowork';
const SURFACE = 'claude-cloud-cowork';
const MODEL = 'Sonnet 5 Low';
const SHA = /^[a-f0-9]{64}$/;
const SESSION = /^cse_[A-Za-z0-9]{1,160}$/;
const TASK = /^[A-Za-z0-9]{3,64}$/;
// These are scoped native witnesses. They do not certify the broader canonical
// background-task/server or long-monitor scenario requirements.
const SCENARIOS = ['native-monitor-parent-background', 'native-monitor-stream'];
const POLICY = 'hold_same_turn_through_monitor_completion';
const hash = value => crypto.createHash('sha256').update(String(value)).digest('hex');
const fail = reason => { throw new Error(`Cloud Cowork Monitor capture refusal: ${reason}`); };
const keys = (value, expected) => value && typeof value === 'object'
  && !Array.isArray(value) && Object.keys(value).sort().join('|') === expected.slice().sort().join('|');
const exact = (rows, role, field, text) => rows.filter(row => row?.role === role
  && row[field] === text).length;

function observeFrame(frame, options) {
  const rows = frame?.rows;
  if (!Array.isArray(rows) || !Number.isSafeInteger(frame?.poll_index)
    || !Number.isSafeInteger(frame?.t_ms)) fail('indexed native AX frame required');
  const unknown = () => ({ poll_index: frame.poll_index, t_ms: frame.t_ms,
    source_available: false, turn_key: options.turnKey,
    ax_sha256: hash(JSON.stringify(rows)), tool_visible: false,
    task_id_visible: false, parent_marker_visible: false,
    line_count: 0, settled: false, orchestra_state: 'unknown' });
  const page = rows.filter(row => row?.role === 'AXWebArea'
    && /^https:\/\/claude\.ai\/cowork\//.test(String(row.url || '')));
  if (!page.length) return unknown();
  if (page.length !== 1 || page[0].url !== `https://claude.ai/cowork/${options.sessionId}`)
    fail('foreign or ambiguous exact-cse page');
  if (exact(rows, 'AXPopUpButton', 'title', 'Manual') !== 1
    || exact(rows, 'AXPopUpButton', 'description', `Model: ${MODEL}`) !== 1)
    fail('Manual or Sonnet 5 Low route changed');
  const user = rows.filter(row => row?.role === 'AXHeading'
    && String(row.title || '').startsWith('You said: ')
    && row.title.includes(options.promptMarker));
  if (!user.length) return unknown(); // Current turn virtualized from this exact page.
  if (user.length !== 1 || rows.some(row => row?.role === 'AXHeading'
    && String(row.title || '').startsWith('You said: ')
    && row.title.includes(options.promptMarker) && row !== user[0]))
    fail('owned user heading missing or ambiguous');
  const userIndex = rows.indexOf(user[0]);
  if (rows.slice(userIndex + 1).some(row => row?.role === 'AXHeading'
    && String(row.title || '').startsWith('You said: ')))
    fail('newer user turn appeared');
  const userGroup = rows.findIndex(row => row?.role === 'AXGroup'
    && /^Message 16 of (16|17)$/.test(String(row.description || '')));
  const assistantGroup = rows.findIndex(row => row?.role === 'AXGroup'
    && row.description === 'Message 17 of 17');
  const streamGroup = rows.findIndex((row, index) => index > userGroup
    && row?.role === 'AXGroup' && row.description === 'Currently streaming message');
  const anchor = assistantGroup >= 0 ? assistantGroup : userGroup >= 0 ? streamGroup : -1;
  if (assistantGroup >= 0 && (userGroup < 0 || assistantGroup <= userGroup))
    fail('numbered assistant detached from owned user');
  const end = rows.findIndex((row, index) => index > anchor && row?.role === 'AXTextArea'
    && row.description === 'Write your prompt to Claude');
  const body = anchor < 0 ? [] : rows.slice(anchor + 1, end < 0 ? rows.length : end);
  const active = exact(rows, 'AXGroup', 'description', 'Currently streaming message') === 1
    && exact(rows, 'AXButton', 'description', 'Stop response') === 1
    && exact(rows, 'AXStaticText', 'value_preview', 'Claude finished the response') === 0;
  const settled = assistantGroup >= 0
    && exact(rows, 'AXGroup', 'description', 'Currently streaming message') === 0
    && exact(rows, 'AXButton', 'description', 'Stop response') === 0
    && exact(rows, 'AXStaticText', 'value_preview', 'Claude finished the response') === 1;
  if (active === settled || assistantGroup >= 0 && !settled)
    fail('native streaming or settled polarity ambiguous');
  const tool = exact(body, 'AXButton', 'title', 'Monitor') === 1
    && exact(body, 'AXStaticText', 'value_preview', 'Using Monitor…') === 1;
  const taskId = exact(body, 'AXStaticText', 'value_preview', `Task ID: ${options.taskId}`) === 1
    || exact(body, 'AXStaticText', 'value_preview', 'Task ID: ') === 1
      && exact(body, 'AXStaticText', 'value_preview', options.taskId) === 1;
  const marker = exact(body, 'AXStaticText', 'value_preview', options.parentMarker) === 1;
  const lineCount = options.lines.reduce((count, line, index) =>
    count === index && exact(body, 'AXStaticText', 'value_preview', line) === 1
      ? count + 1 : count, 0);
  if (options.lines.some((line, index) => index >= lineCount
    && exact(body, 'AXStaticText', 'value_preview', line) !== 0)
    || taskId && !marker || lineCount && !taskId
    || exact(body, 'AXButton', 'title', 'Run command')
    || exact(body, 'AXButton', 'title', 'Approve command'))
    fail('foreign command card or Monitor identity drift');
  return { poll_index: frame.poll_index, t_ms: frame.t_ms, source_available: true,
    turn_key: options.turnKey, ax_sha256: hash(JSON.stringify(rows)),
    tool_visible: tool, task_id_visible: taskId, parent_marker_visible: marker,
    line_count: lineCount, settled,
    orchestra_state: lineCount === 3 && settled ? 'done' : 'working' };
}

function reduce(trace, turnKey) {
  if (!Array.isArray(trace) || trace.length < 7 || !SHA.test(turnKey || ''))
    fail('continuous Monitor lifecycle missing');
  let priorIndex = null, priorTime = -1, toolSeen = false, markerSeen = false;
  let lineCount = 0, reopenedAfter = 0, completed = false, unknownSeen = false;
  const events = [];
  for (const row of trace) {
    if (!keys(row, ['poll_index', 't_ms', 'source_available', 'turn_key',
      'ax_sha256', 'tool_visible', 'task_id_visible', 'parent_marker_visible',
      'line_count', 'settled', 'orchestra_state'])
      || !Number.isSafeInteger(row.poll_index)
      || priorIndex !== null && row.poll_index !== priorIndex + 1
      || !Number.isSafeInteger(row.t_ms) || row.t_ms <= priorTime
      || row.turn_key !== turnKey || !SHA.test(row.ax_sha256 || '')
      || typeof row.tool_visible !== 'boolean'
      || typeof row.task_id_visible !== 'boolean'
      || typeof row.parent_marker_visible !== 'boolean'
      || !Number.isInteger(row.line_count) || row.line_count < 0 || row.line_count > 3
      || typeof row.settled !== 'boolean') fail('indexed exact-turn AX trace mismatch');
    priorIndex = row.poll_index; priorTime = row.t_ms;
    if (!row.source_available) {
      if (!toolSeen || completed || row.orchestra_state !== 'unknown'
        || row.tool_visible || row.task_id_visible || row.parent_marker_visible
        || row.line_count || row.settled) fail('source loss cannot clear or create a Monitor event');
      unknownSeen = true;
      continue;
    }
    if (row.orchestra_state !== (row.line_count === 3 && row.settled ? 'done' : 'working')
      || row.line_count < lineCount || row.line_count > lineCount + 1
      || row.line_count && (!row.task_id_visible || !row.parent_marker_visible)
      || row.task_id_visible && !row.parent_marker_visible
      || completed && (row.orchestra_state !== 'done' || row.line_count !== 3))
      fail('Monitor hold or exact task continuity broken');
    if (row.tool_visible && !toolSeen) {
      if (markerSeen || row.line_count) fail('Monitor tool appeared after parent marker');
      events.push({ type: 'monitor_started', t_ms: row.t_ms, turn_key: turnKey });
      toolSeen = true;
    }
    if (row.parent_marker_visible && row.task_id_visible && !markerSeen) {
      if (!toolSeen || row.line_count) fail('parent marker lacks active Monitor provenance');
      events.push({ type: 'parent_marker_with_monitor_task', t_ms: row.t_ms,
        turn_key: turnKey });
      markerSeen = true;
    }
    if (lineCount === 1 && !row.settled && row.line_count === 1) reopenedAfter = 1;
    if (lineCount === 2 && !row.settled && row.line_count === 2) reopenedAfter = 2;
    if (row.line_count > lineCount) {
      if (!markerSeen || !row.settled || lineCount > 0 && reopenedAfter !== lineCount)
        fail('Monitor line did not follow same-task settled/reopen order');
      lineCount = row.line_count;
      events.push({ type: 'monitor_line', line: lineCount, t_ms: row.t_ms,
        turn_key: turnKey });
    }
    if (lineCount === 3 && row.settled && !completed) {
      events.push({ type: 'monitor_completed', t_ms: row.t_ms, turn_key: turnKey });
      completed = true;
    }
  }
  if (!toolSeen || !markerSeen || !completed || lineCount !== 3
    || reopenedAfter !== 2 || events.length !== 6)
    fail('incomplete Monitor notification lifecycle');
  return { events, unknown_seen: unknownSeen,
    hold_policy: POLICY, final_state: 'done' };
}

function replayCloudCoworkMonitorCapture(recording) {
  try {
    if (!keys(recording, ['version', 'capture_contract', 'provider', 'bank_provider',
      'source', 'execution_mode', 'scenario', 'run_id', 'recorded_at', 'privacy',
      'model', 'model_source', 'watch_link', 'raw_trace_sha256', 'ax_lifecycle',
      'poll_count', 'runtime_events', 'hold_policy', 'served_feed_verified',
      'observation_time_semantics', 'latency_claim', 'cua_send', 'expected'])
      || recording.version !== 1 || recording.capture_contract !== 1
      || recording.provider !== PROVIDER || recording.bank_provider !== SURFACE
      || recording.source !== 'local' || recording.execution_mode !== 'cloud'
      || !SCENARIOS.includes(recording.scenario)
      || !/^cowork-monitor-[a-z-]+-[a-f0-9]{16}$/.test(recording.run_id || '')
      || !['private_compact', 'sanitized_compact'].includes(recording.privacy)
      || recording.model !== MODEL || recording.model_source !== 'native_ax_popup'
      || !SHA.test(recording.raw_trace_sha256 || '')
      || recording.hold_policy !== POLICY || recording.served_feed_verified !== false
      || recording.observation_time_semantics !== 'native_ax_poll_read'
      || recording.latency_claim !== 'none'
      || !keys(recording.expected, ['clears', 'outcome', 'max_signal_latency_ms'])
      || recording.expected.clears !== true || recording.expected.outcome !== 'done'
      || recording.expected.max_signal_latency_ms !== null) fail('recording contract malformed');
    if (recording.privacy === 'private_compact') {
      if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(recording.recorded_at || '')
        || !Number.isFinite(Date.parse(recording.recorded_at))
        || new Date(recording.recorded_at).toISOString() !== recording.recorded_at)
        fail('private capture timestamp malformed');
    } else if (!/^\d{4}-\d\d-\d\d$/.test(recording.recorded_at || '')
      || !Number.isFinite(Date.parse(`${recording.recorded_at}T00:00:00.000Z`))
      || new Date(`${recording.recorded_at}T00:00:00.000Z`)
        .toISOString().slice(0, 10) !== recording.recorded_at) {
      fail('sanitized capture must retain date only');
    }
    const link = recording.watch_link;
    if (!keys(link, ['kind', 'provider', 'surface', 'source', 'execution_mode',
      'session_id', 'native_turn_id', 'turn_key'])
      || link.kind !== 'ide_agent' || link.provider !== PROVIDER
      || link.surface !== 'cowork' || link.source !== 'local'
      || link.execution_mode !== 'cloud' || !SESSION.test(link.session_id || '')
      || link.native_turn_id !== `ax-cowork:${link.session_id}:16`
      || !SHA.test(link.turn_key || '')) fail('watch link malformed');
    if (recording.privacy === 'sanitized_compact'
      && (!/^cse_[a-f0-9]{24}$/.test(link.session_id)
        || recording.ax_lifecycle?.[0]?.poll_index !== 0
        || new Set(recording.ax_lifecycle.map(row => row.ax_sha256)).size
          !== recording.ax_lifecycle.length))
      fail('sanitized session alias or relative poll index malformed');
    if (!keys(recording.cua_send, ['source', 'semantics', 't_ms', 'session_id'])
      || recording.cua_send.source !== 'native_cua'
      || recording.cua_send.semantics !== 'native_send_click'
      || recording.cua_send.session_id !== link.session_id
      || !Number.isSafeInteger(recording.cua_send.t_ms)
      || recording.privacy === 'private_compact' && recording.cua_send.t_ms <= 0
      || !Array.isArray(recording.ax_lifecycle)
      || recording.poll_count !== recording.ax_lifecycle.length
      || recording.privacy === 'sanitized_compact' && recording.cua_send.t_ms !== 0
      || recording.cua_send.t_ms >= recording.ax_lifecycle[0]?.t_ms
      || recording.ax_lifecycle[0].t_ms - recording.cua_send.t_ms > 10000)
      fail('native send bound or poll count malformed');
    const result = reduce(recording.ax_lifecycle, link.turn_key);
    if (JSON.stringify(recording.runtime_events) !== JSON.stringify(result.events))
      fail('stored events differ from native AX replay');
    return { pass: true, failures: [], scenario: recording.scenario,
      outcome: 'done', cleared: true, events: result.events,
      hold_policy: result.hold_policy, unknown_seen: result.unknown_seen,
      limits: { served_feed: false, raw_stdout: false, raw_exit_status: false,
        latency: 'unmeasured', supervision: false, delayed_checkin: false } };
  } catch (error) {
    return { pass: false, failures: [String(error.message || error)],
      scenario: recording?.scenario, outcome: 'unknown', cleared: false,
      events: [] };
  }
}

function buildCloudCoworkMonitorCapture({ frames, options, scenario,
  rawTraceSha256, recordedAt, sendAtMs } = {}) {
  if (!Array.isArray(frames) || !SCENARIOS.includes(scenario)
    || !SESSION.test(options?.sessionId || '') || !TASK.test(options?.taskId || '')
    || !options?.promptMarker || !options?.parentMarker
    || !Array.isArray(options?.lines) || options.lines.length !== 3
    || options.lines.some(line => typeof line !== 'string' || !line)
    || !SHA.test(rawTraceSha256 || '') || !Number.isSafeInteger(sendAtMs))
    fail('exact Monitor capture context missing');
  const turnKey = hash(`${options.sessionId}:16:${options.promptMarker}:${options.taskId}`);
  const opts = { ...options, turnKey };
  const trace = frames.map(frame => observeFrame(frame, opts));
  const derived = reduce(trace, turnKey);
  const recording = { version: 1, capture_contract: 1, provider: PROVIDER,
    bank_provider: SURFACE, source: 'local', execution_mode: 'cloud', scenario,
    run_id: `cowork-monitor-${scenario}-${turnKey.slice(0, 16)}`,
    recorded_at: recordedAt, privacy: 'private_compact', model: MODEL,
    model_source: 'native_ax_popup',
    watch_link: { kind: 'ide_agent', provider: PROVIDER, surface: 'cowork',
      source: 'local', execution_mode: 'cloud', session_id: options.sessionId,
      native_turn_id: `ax-cowork:${options.sessionId}:16`, turn_key: turnKey },
    raw_trace_sha256: rawTraceSha256, ax_lifecycle: trace,
    poll_count: trace.length, runtime_events: derived.events,
    hold_policy: POLICY, served_feed_verified: false,
    observation_time_semantics: 'native_ax_poll_read', latency_claim: 'none',
    cua_send: { source: 'native_cua', semantics: 'native_send_click',
      t_ms: sendAtMs, session_id: options.sessionId },
    expected: { clears: true, outcome: 'done', max_signal_latency_ms: null } };
  const verdict = replayCloudCoworkMonitorCapture(recording);
  if (!verdict.pass) fail(verdict.failures.join('; '));
  return recording;
}

function sanitizeCloudCoworkMonitorCapture(input) {
  if (input?.privacy !== 'private_compact'
    || !replayCloudCoworkMonitorCapture(input).pass)
    fail('cannot sanitize invalid private capture');
  // The secret never crosses into the bank receipt. Fresh HMAC namespaces make
  // two sanitizations of even the same native run unlinkable by alias equality.
  const secret = crypto.randomBytes(32);
  const alias = (namespace, value) => crypto.createHmac('sha256', secret)
    .update(`${namespace}:${value}`).digest('hex');
  const session = `cse_${alias('session', input.watch_link.session_id).slice(0, 24)}`;
  const turnKey = alias('turn', input.watch_link.turn_key);
  const scenario = input.scenario;
  const sendAt = input.cua_send.t_ms;
  const firstIndex = input.ax_lifecycle[0].poll_index;
  const trace = input.ax_lifecycle.map((row, index) => ({
    poll_index: row.poll_index - firstIndex, t_ms: row.t_ms - sendAt,
    source_available: row.source_available, turn_key: turnKey,
    ax_sha256: alias('ax', `${index}:${row.ax_sha256}`), tool_visible: row.tool_visible,
    task_id_visible: row.task_id_visible,
    parent_marker_visible: row.parent_marker_visible,
    line_count: row.line_count, settled: row.settled,
    orchestra_state: row.orchestra_state }));
  const events = reduce(trace, turnKey).events;
  const output = { version: 1, capture_contract: 1, provider: PROVIDER,
    bank_provider: SURFACE, source: 'local', execution_mode: 'cloud', scenario,
    run_id: `cowork-monitor-${scenario}-${alias('run', input.run_id).slice(0, 16)}`,
    recorded_at: input.recorded_at.slice(0, 10), privacy: 'sanitized_compact', model: MODEL,
    model_source: 'native_ax_popup',
    watch_link: { kind: 'ide_agent', provider: PROVIDER, surface: 'cowork',
      source: 'local', execution_mode: 'cloud', session_id: session,
      native_turn_id: `ax-cowork:${session}:16`, turn_key: turnKey },
    raw_trace_sha256: alias('source', input.raw_trace_sha256), ax_lifecycle: trace,
    poll_count: trace.length, runtime_events: events, hold_policy: POLICY,
    served_feed_verified: false,
    observation_time_semantics: 'native_ax_poll_read', latency_claim: 'none',
    cua_send: { source: 'native_cua', semantics: 'native_send_click',
      t_ms: 0, session_id: session },
    expected: { clears: true, outcome: 'done', max_signal_latency_ms: null } };
  const publicText = JSON.stringify(output);
  if (!replayCloudCoworkMonitorCapture(output).pass
    || publicText.includes(input.watch_link.session_id)
    || publicText.includes(input.watch_link.turn_key)
    || publicText.includes(input.run_id)
    || publicText.includes(input.raw_trace_sha256)
    || publicText.includes(input.recorded_at)
    || input.cua_send.t_ms >= 1e12
      && publicText.includes(String(input.cua_send.t_ms)))
    fail('sanitized replay or session redaction failed');
  return output;
}

module.exports = { observeCloudCoworkMonitorFrame: observeFrame,
  buildCloudCoworkMonitorCapture, sanitizeCloudCoworkMonitorCapture,
  replayCloudCoworkMonitorCapture };
