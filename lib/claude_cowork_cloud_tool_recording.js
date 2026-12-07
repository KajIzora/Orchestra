'use strict';

const crypto = require('node:crypto');
const { cloudCoworkAxSnapshot, cloudCoworkAxStructure } = require('./claude_cloud_cowork_ax');
const { cloudCoworkTurnIdentity } = require('./claude_cowork_cloud_runtime');

const SESSION = /^cse_[A-Za-z0-9]{1,160}$/;
const SHA = /^[a-f0-9]{64}$/;
const LATENCY_MS = 10000;
const EDGES = ['parent_working', 'tool_pending', 'tool_done', 'file_read_done', 'parent_done'];
const CUA = [
  ['parent_working', 'native_cua_send_click'],
  ['tool_pending', 'current_reading_files_control_visible'],
  ['parent_done', 'numbered_assistant_settled'],
];
const fail = reason => { throw new Error(`cloud Cowork file-tool recording refusal: ${reason}`); };
const digest = value => crypto.createHash('sha256').update(String(value)).digest('hex');
const field = row => [row?.title, row?.description, row?.value_preview].filter(v => typeof v === 'string');
const exact = (rows, value) => rows.filter(row => field(row).includes(value)).length;
const heading = row => row?.role === 'AXHeading' &&
  (/^You said:/.test(String(row.title || '')) || /^Claude responded:/.test(String(row.title || '')));

function numberedSlices(rows) {
  const starts = [];
  rows.forEach((row, index) => {
    const match = String(row?.description || '').match(/^Message ([1-9][0-9]*) of ([1-9][0-9]*)$/);
    if (match) starts.push({ index, ordinal: Number(match[1]), total: Number(match[2]) });
  });
  return starts.map((start, index) => ({ ...start,
    rows: rows.slice(start.index + 1, starts[index + 1]?.index ?? rows.length) }));
}

function observeCloudCoworkFileToolFrame(rows, options) {
  if (!Array.isArray(rows) || !Number.isFinite(options?.t_ms)
    || !SESSION.test(options.session_id || '') || !options.model || !options.folder
    || !options.prompt_marker || !options.done_marker || !options.file_name) {
    fail('missing raw AX frame context');
  }
  const native = { sessionId: options.session_id, expectedFolder: options.folder };
  const structure = cloudCoworkAxStructure(rows, native);
  if (!structure.session_match || structure.session_id !== options.session_id
    || structure.manual_mode !== true || structure.model_count !== 1
    || structure.model !== options.model
    || structure.folder_count + structure.context_folder_rows.filter(v => v === options.folder).length !== 1
    || structure.context_folder_rows.some(v => v !== options.folder)) fail('native context drift');
  const slices = numberedSlices(rows);
  if (slices.length < 6 || slices.length > 8
    || slices.some((slice, i) => slice.ordinal !== i + 1 || slice.total !== slices[0].total)) {
    fail('numbered message inventory ambiguous');
  }
  const head = slices.map(slice => slice.rows.filter(heading));
  if (head.some((group, i) => group.length !== 1
    || !String(group[0].title).startsWith(i % 2 ? 'Claude responded:' : 'You said:'))) {
    fail('numbered message roles ambiguous');
  }
  const historyDigest = digest(JSON.stringify(head.slice(0, 6).map(group => group[0].title)));
  const terminal = structure.stop_count === 0;
  if (terminal) {
    const source = cloudCoworkAxSnapshot(rows, native);
    if (!source.source_available || source.native_state !== 'done' || source.done !== true
      || source.generating === true || source.model_observation_exact !== true
      || source.manual_mode !== true || slices.length !== 8 || slices[0].total !== 8
      || source.native_turn_id !== `ax-cowork:${options.session_id}:7`
      || !slices[6].rows.some(row => field(row).some(v => v.includes(options.prompt_marker)))
      || slices.slice(0, 6).some(slice => slice.rows.some(row =>
        field(row).some(v => v.includes(options.prompt_marker))))
      || slices[7].rows.some(row => field(row).some(v => v.includes(options.prompt_marker)))
      || exact(slices[7].rows, options.done_marker) !== 1) fail('missing exact numbered parent terminal');
    const terminalButtons = slices[7].rows.filter(row => row?.role === 'AXButton').map(row => row.title);
    if (!terminalButtons.includes('Loaded tools, read a file, used a tool')
      || !terminalButtons.includes('Read files on your computer')
      || !terminalButtons.includes(`Read ${options.file_name}`)) {
      fail('numbered terminal lost file-tool provenance');
    }
    return { t_ms: options.t_ms, source_available: true, session_id: options.session_id, model: options.model,
      execution_mode: 'cloud', surface: 'cowork', model_observation_exact: true, manual_mode: true,
      native_state: 'done', generating: false, done: true, native_turn_id: source.native_turn_id,
      native_turn_sequence: source.native_turn_sequence, native_sequence: source.native_sequence,
      native_identity_source: source.native_identity_source, history_sha256: historyDigest,
      prompt_sha256: digest(options.prompt_marker), file_sha256: digest(options.file_name),
      folder_sha256: digest(options.folder), tool_state: 'read_done',
      tool_state_source: 'numbered_assistant_terminal' };
  }
  if (structure.stop_count !== 1 || slices.length !== 7 || slices[0].total !== 8
    || !slices[6].rows.some(row => field(row).some(v => v.includes(options.prompt_marker)))
    || slices.slice(0, 6).some(slice => slice.rows.some(row => field(row).some(v => v.includes(options.prompt_marker))))
    || rows.slice(slices[6].index + 1).filter(row => row?.role === 'AXGroup'
      && row?.description === 'Currently streaming message').length !== 1
    || exact(rows, 'Claude finished the response') !== 0) fail('current active parent not attributable');
  const streamIndex = rows.findIndex((row, i) => i > slices[6].index
    && row?.role === 'AXGroup' && row?.description === 'Currently streaming message');
  const composerIndex = rows.findIndex((row, i) => i > streamIndex
    && row?.role === 'AXTextArea' && row?.description === 'Write your prompt to Claude');
  if (composerIndex <= streamIndex) fail('current streaming card boundary missing');
  const stream = rows.slice(streamIndex + 1, composerIndex);
  if (stream.some(row => field(row).some(v => v.includes(options.prompt_marker)))) {
    fail('prompt marker copied into current tool card');
  }
  if (rows.slice(composerIndex).some(row => field(row).some(v => v.includes(options.prompt_marker)))) {
    fail('prompt marker copied outside numbered user message');
  }
  const buttons = stream.filter(row => row?.role === 'AXButton');
  const titles = buttons.map(row => row.title);
  const summary = titles.filter(v => /^Loaded tools(?:, read a file)?,? ?(?:used a tool)?$/.test(v || ''));
  const allowed = new Set(['Loaded tools', 'Loaded tools, used a tool',
    'Loaded tools, read a file, used a tool', 'Reading files on your computer',
    'Read files on your computer', `Read ${options.file_name}`]);
  if (summary.length !== 2 || !titles.every(v => allowed.has(v))) {
    fail('ambiguous current tool card controls');
  }
  const topSummary = summary.find(v => v !== 'Loaded tools') || 'Loaded tools';
  if (titles[0] !== topSummary || titles[1] !== 'Loaded tools') {
    fail('tool summary is not current card');
  }
  if (stream.filter(row => row?.role === 'AXStaticText'
    && row.value_preview === topSummary).length !== 1) fail('tool summary text missing');
  let state;
  if (topSummary === 'Loaded tools' && titles.length === 2) state = 'before_tool';
  else if (topSummary === 'Loaded tools' && titles.length === 3
    && titles[2] === 'Reading files on your computer') state = 'pending';
  else if (topSummary === 'Loaded tools, used a tool' && titles.length === 3
    && titles[2] === 'Read files on your computer') state = 'tool_done';
  else if (topSummary === 'Loaded tools, read a file, used a tool' && titles.length === 4
    && titles[2] === 'Read files on your computer' && titles[3] === `Read ${options.file_name}`) {
    state = 'read_done';
  } else fail('tool pending-to-terminal controls incomplete');
  const control = buttons[2]?.frame;
  const anchor = control && ['x', 'y', 'w', 'h'].every(k => Number.isFinite(control[k]))
    ? { x: control.x, y: control.y, w: control.w, h: control.h } : null;
  if (state !== 'before_tool' && (!anchor || anchor.w <= 0 || anchor.h <= 0)) {
    fail('tool control geometry missing');
  }
  return { t_ms: options.t_ms, source_available: true, session_id: options.session_id, model: options.model,
    execution_mode: 'cloud', surface: 'cowork', model_observation_exact: true, manual_mode: true,
    native_state: 'working', generating: true, done: false,
    native_turn_id: `ax-cowork:${options.session_id}:7`, native_turn_sequence: '4',
    native_sequence: '7', native_identity_source: 'exact_cse_ax_message_ordinal',
    history_sha256: historyDigest, prompt_sha256: digest(options.prompt_marker),
    file_sha256: digest(options.file_name), folder_sha256: digest(options.folder),
    tool_state: state, tool_state_source: 'current_streaming_card_controls',
    ...(anchor ? { tool_anchor: anchor } : {}) };
}

function reduce(observations, sessionId, model) {
  if (!SESSION.test(sessionId || '') || !model || !Array.isArray(observations)
    || observations.length < 5) fail('missing file-tool lifecycle');
  let prior = -1, phase = -1, history = '', prompt = '', folder = '', file = '', turn = '';
  let anchor = null;
  const events = [], rows = [];
  for (const row of observations) {
    if (!Number.isFinite(row?.t_ms) || row.t_ms <= prior) fail('non-monotonic AX observations');
    prior = row.t_ms;
    if (row.source_available !== true || row.session_id !== sessionId
      || row.execution_mode !== 'cloud' || row.surface !== 'cowork'
      || row.model !== model || row.model_observation_exact !== true || row.manual_mode !== true
      || !SHA.test(row.history_sha256 || '') || !SHA.test(row.prompt_sha256 || '')
      || !SHA.test(row.folder_sha256 || '') || !SHA.test(row.file_sha256 || '')) {
      fail('native source context drift');
    }
    let identity;
    try { identity = cloudCoworkTurnIdentity(row, sessionId); }
    catch { fail('invalid numbered native turn identity'); }
    if (!history) {
      history = row.history_sha256; prompt = row.prompt_sha256;
      folder = row.folder_sha256; file = row.file_sha256;
      turn = `ax-cowork:${sessionId}:7`;
    } else if (history !== row.history_sha256 || prompt !== row.prompt_sha256
      || folder !== row.folder_sha256 || file !== row.file_sha256) fail('source continuity drift');
    const states = ['before_tool', 'pending', 'tool_done', 'read_done', 'read_done'];
    const expectedState = states[rows.length];
    if (!expectedState || row.tool_state !== expectedState
      || row.tool_state_source !== (rows.length === 4
        ? 'numbered_assistant_terminal' : 'current_streaming_card_controls')
      || row.native_turn_id !== turn || row.native_turn_sequence !== '4'
      || row.native_identity_source !== 'exact_cse_ax_message_ordinal'
      || (rows.length < 4 && (row.native_sequence !== '7'
        || row.native_state !== 'working' || !row.generating || row.done))
      || (rows.length === 4 && (row.native_sequence !== '8'
        || row.native_state !== 'done' || row.generating || !row.done))) {
      fail('tool or parent lifecycle order changed');
    }
    if (rows.length >= 1 && rows.length <= 3) {
      const a = row.tool_anchor;
      if (!a || !['x', 'y', 'w', 'h'].every(k => Number.isFinite(a[k]))
        || a.w <= 0 || a.h <= 0) fail('native tool control missing');
      if (!anchor) anchor = a;
      else if (a.x !== anchor.x || a.w !== anchor.w || a.h !== anchor.h
        || Math.abs(a.y - anchor.y) > 12) fail('tool card identity drift');
    }
    if (rows.length === 0 && row.tool_anchor || rows.length === 4 && row.tool_anchor) {
      fail('unexpected tool control');
    }
    const type = EDGES[rows.length];
    events.push({ type, t_ms: row.t_ms, native_turn_id: turn,
      ...(rows.length >= 1 && rows.length <= 3 ? { tool_id: `ax-cowork-tool:${digest(`${sessionId}:7:files-on-computer`).slice(0, 32)}` } : {}) });
    rows.push(row);
    phase += 1;
  }
  if (phase !== 4) fail('incomplete file-tool lifecycle');
  return { rows, events, turn };
}

function groundTruth(ground, derived) {
  if (ground?.source !== 'native_cua' || !Array.isArray(ground.signals)
    || ground.signals.length !== 3) fail('missing native CUA boundary observations');
  let prior = -1;
  return ground.signals.map((signal, i) => {
    const [type, marker] = CUA[i];
    if (!signal || signal.type !== type || signal.source !== 'native_cua'
      || signal.marker_semantics !== marker || signal.native_turn_id !== derived.turn
      || !Number.isFinite(signal.t_ms) || signal.t_ms <= prior
      || (i === 0 && signal.t_ms > derived.events[0].t_ms)
      || (i === 1 && (signal.t_ms <= ground.signals[0].t_ms
        || signal.t_ms >= derived.events[2].t_ms))
      || (i === 2 && signal.t_ms < derived.events[3].t_ms)) {
      fail('invalid independent CUA edge');
    }
    prior = signal.t_ms;
    return { type, t_ms: signal.t_ms, source: 'native_cua',
      marker_semantics: marker, native_turn_id: derived.turn };
  });
}

function replayCloudCoworkFileToolRecording(recording) {
  const failures = [];
  if (recording?.capture_contract !== 1 || recording?.provider !== 'claude_cloud_cowork'
    || recording?.scenario !== 'happy-path' || recording?.source !== 'local'
    || recording?.execution_mode !== 'cloud' || recording?.expected?.max_signal_latency_ms !== LATENCY_MS
    || recording?.expected?.outcome !== 'done' || recording?.expected?.clears !== true
    || recording?.tool_identity_kind !== 'local_ax_cse_turn_file_card'
    || recording?.tool_completion_source !== 'current_native_ax_terminal_controls'
    || recording?.served_feed_verified !== false) failures.push('wrong file-tool recording contract');
  let derived, ground;
  try {
    if (recording?.watch_link?.provider !== 'claude_cloud_cowork'
      || recording?.watch_link?.execution_mode !== 'cloud') fail('wrong watch identity');
    derived = reduce(recording?.ax_lifecycle, recording.watch_link.session_id, recording.model);
    ground = groundTruth({ source: 'native_cua', signals: recording?.user_signals }, derived);
    if (JSON.stringify(recording?.runtime_events) !== JSON.stringify(derived.events)) {
      fail('stored AX events differ from replay');
    }
  } catch (error) { failures.push(String(error.message || error)); }
  const byType = new Map(derived?.events.map(event => [event.type, event]) || []);
  const deltas = ground ? ground.map(signal => {
    const actual = byType.get(signal.type);
    const delta_ms = actual.t_ms - signal.t_ms;
    if (Math.abs(delta_ms) > LATENCY_MS) failures.push(`${signal.type} latency exceeded ${LATENCY_MS}ms`);
    return { type: signal.type, user_t_ms: signal.t_ms, orchestra_t_ms: actual.t_ms,
      delta_ms, status: Math.abs(delta_ms) <= LATENCY_MS ? 'ok' : 'fail' };
  }) : [];
  const cleared = derived?.events.at(-1)?.type === 'parent_done';
  return { provider: 'claude_cloud_cowork', scenario: 'happy-path', mode: 'ax',
    cleared, outcome: cleared ? 'done' : 'unknown', pass: failures.length === 0,
    false_clear: failures.length ? null : false, failures,
    orchestra_signals: derived?.events || [], signal_deltas: deltas };
}

function buildCloudCoworkFileToolRecording(receipt) {
  if (receipt?.capture_contract !== 1 || receipt?.provider !== 'claude_cloud_cowork'
    || receipt?.scenario !== 'happy-path' || receipt?.source !== 'local'
    || receipt?.execution_mode !== 'cloud' || !SESSION.test(receipt?.session_id || '')
    || !receipt.created_at || !receipt.model || !receipt.folder
    || !receipt.prompt_marker || !receipt.done_marker || !receipt.file_name
    || !Array.isArray(receipt.frames) || receipt.frames.length !== 5) {
    fail('wrong file-tool capture contract');
  }
  const observations = receipt.frames.map(frame => observeCloudCoworkFileToolFrame(frame.rows, {
    t_ms: frame.t_ms, session_id: receipt.session_id, model: receipt.model,
    folder: receipt.folder, prompt_marker: receipt.prompt_marker,
    done_marker: receipt.done_marker, file_name: receipt.file_name }));
  const derived = reduce(observations, receipt.session_id, receipt.model);
  const userSignals = groundTruth(receipt.ground_truth, derived);
  const recording = { version: 1, capture_contract: 1, provider: 'claude_cloud_cowork',
    bank_provider: 'claude-cloud-cowork', source: 'local', execution_mode: 'cloud',
    scenario: 'happy-path',
    run_id: `cloud-cowork-tool-${digest(`${receipt.session_id}:${receipt.created_at}`).slice(0, 16)}`,
    recorded_at: receipt.created_at, watch_link: { kind: 'ide_agent', provider: 'claude_cloud_cowork',
      source: 'local', surface: 'cowork', execution_mode: 'cloud', session_id: receipt.session_id,
      linked_at: receipt.created_at }, model: receipt.model, model_source: 'native_ax_popup',
    ax_lifecycle: derived.rows, runtime_events: derived.events, user_signals: userSignals,
    expected: { clears: true, outcome: 'done', max_signal_latency_ms: LATENCY_MS },
    tool_identity_kind: 'local_ax_cse_turn_file_card',
    tool_completion_source: 'current_native_ax_terminal_controls',
    served_feed_verified: false };
  const verdict = replayCloudCoworkFileToolRecording(recording);
  if (!verdict.pass) fail(verdict.failures.join('; '));
  return recording;
}

// This projection is deliberately separate from the generic Cloud Cowork lifecycle sanitizer:
// the latter has no vocabulary for a current file-tool card and would erase its proof fields.
function sanitizeCloudCoworkFileToolRecording(recording) {
  const original = replayCloudCoworkFileToolRecording(recording);
  if (!original.pass) fail(`cannot sanitize invalid original: ${original.failures.join('; ')}`);
  const session = recording.watch_link.session_id;
  const pseudoSession = `cse_${digest(`bank-cloud-cowork-file-tool:${session}`).slice(0, 12)}`;
  const pseudoTurn = `ax-cowork:${pseudoSession}:7`;
  const remapDigest = value => digest(`bank-cloud-cowork-file-tool:${value}`);
  const rows = recording.ax_lifecycle.map(row => ({ ...row, session_id: pseudoSession,
    native_turn_id: pseudoTurn, history_sha256: remapDigest(row.history_sha256),
    prompt_sha256: remapDigest(row.prompt_sha256),
    folder_sha256: remapDigest(row.folder_sha256), file_sha256: remapDigest(row.file_sha256),
    ...(row.tool_anchor ? { tool_anchor: { ...row.tool_anchor } } : {}) }));
  const derived = reduce(rows, pseudoSession, recording.model);
  const out = { ...recording, run_id: `cloud-cowork-tool-${digest(recording.run_id).slice(0, 16)}`,
    watch_link: { ...recording.watch_link, session_id: pseudoSession },
    ax_lifecycle: rows, runtime_events: derived.events,
    user_signals: recording.user_signals.map(signal => ({ ...signal, native_turn_id: pseudoTurn })) };
  const verdict = replayCloudCoworkFileToolRecording(out);
  if (!verdict.pass) fail(`sanitized replay failed: ${verdict.failures.join('; ')}`);
  return out;
}

function cloudCoworkFileToolEvidenceFacts(recording) {
  const result = replayCloudCoworkFileToolRecording(recording);
  return { independent_ground_truth: result.pass && Array.isArray(recording?.user_signals)
    && recording.user_signals.length === 3,
  raw_production_evidence: result.pass && Array.isArray(recording?.ax_lifecycle)
    && recording.ax_lifecycle.length === 5,
  native_tool_terminal: result.pass && result.orchestra_signals.some(v => v.type === 'file_read_done'),
  served_feed_verified: false };
}

module.exports = { observeCloudCoworkFileToolFrame, buildCloudCoworkFileToolRecording,
  replayCloudCoworkFileToolRecording, sanitizeCloudCoworkFileToolRecording,
  cloudCoworkFileToolEvidenceFacts };
