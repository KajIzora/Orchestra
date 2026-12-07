'use strict';

const crypto = require('node:crypto');
const { cloudCoworkTurnIdentity } = require('./claude_cowork_cloud_runtime');

const SESSION = /^cse_[A-Za-z0-9]{1,160}$/;
const CHILD = /^ax-cowork-child:[a-f0-9]{32}$/;
const LATENCY_MS = 10000;
const TYPES = ['parent_working', 'child_running', 'child_done', 'parent_done'];
const CUA_MARKERS = ['native_cua_send_click', 'named_incomplete_card_visible',
  'same_card_done_visible', 'numbered_assistant_settled'];
const CHILD_IDENTITY = 'exact_cse_user_ordinal_unique_ax_card_title_digest';
const CHILD_STATES = Object.freeze({
  running: 'current_streaming_card_incomplete_control',
  done: 'current_streaming_card_done_control',
});
const fail = reason => { throw new Error(`cloud Cowork child recording refusal: ${reason}`); };
const digest = value => crypto.createHash('sha256').update(String(value)).digest('hex');

function compactObservation(row, sessionId) {
  if (!row || row.source_available !== true || row.session_id !== sessionId
    || row.execution_mode !== 'cloud' || row.surface !== 'cowork'
    || row.model_observation_exact !== true || row.manual_mode !== true
    || typeof row.model !== 'string' || !row.model) fail('unavailable or drifting native context');
  let identity;
  try { identity = cloudCoworkTurnIdentity(row, sessionId); }
  catch { fail('invalid numbered native turn identity'); }
  const children = row.children == null ? [] : row.children;
  if (!Array.isArray(children) || children.length > 1) fail('ambiguous child inventory');
  const child = children[0];
  if (child && (!CHILD.test(String(child.id || ''))
    || child.identity_source !== CHILD_IDENTITY
    || child.parent_native_turn_id !== identity.native_turn_id
    || CHILD_STATES[child.state] !== child.state_source)) fail('invalid local child card identity');
  return { t_ms: row.t_ms, source_available: true, session_id: sessionId,
    execution_mode: 'cloud', surface: 'cowork', model: row.model,
    model_observation_exact: true, manual_mode: true,
    native_state: row.native_state, generating: row.generating === true,
    done: row.done === true, ...identity,
    children: child ? [{ id: child.id, state: child.state,
      parent_native_turn_id: child.parent_native_turn_id,
      identity_source: child.identity_source, state_source: child.state_source }] : [] };
}

function reduceChildObservations(input, sessionId, model) {
  if (!SESSION.test(sessionId || '') || !model || !Array.isArray(input) || input.length < 5) {
    fail('missing child lifecycle source');
  }
  let priorTime = -1, phase = 'baseline', baseline = null, turn = '', childId = '';
  const rows = [], events = [];
  const emit = (type, row, id = '') => events.push({ type, t_ms: row.t_ms,
    native_turn_id: row.native_turn_id, ...(id ? { child_id: id } : {}) });
  for (const raw of input) {
    if (!Number.isFinite(raw?.t_ms) || raw.t_ms <= priorTime) fail('non-monotonic native observation time');
    priorTime = raw.t_ms;
    if (raw.source_available !== true) {
      if (phase !== 'baseline' || !baseline
        || !['native_message_heading_ambiguous', 'native_message_inventory_virtualized'].includes(raw.source_error)) {
        fail('source gap during child lifecycle');
      }
      rows.push({ t_ms: raw.t_ms, source_available: false, source_error: raw.source_error });
      continue;
    }
    const row = compactObservation(raw, sessionId);
    if (row.model !== model) fail('native model drift');
    const ordinal = Number(row.native_turn_id.split(':').at(-1));
    const sequence = Number(row.native_sequence);
    const child = row.children[0];
    if (phase === 'baseline') {
      if (!baseline) {
        if (row.native_state !== 'done' || !row.done || row.generating || child
          || sequence !== ordinal + 1) fail('missing strict settled baseline');
        baseline = row;
      } else if (row.native_turn_id === baseline.native_turn_id) {
        if (row.native_state !== 'done' || !row.done || row.generating || child
          || sequence !== Number(baseline.native_sequence)) fail('baseline drift');
      } else {
        const nextOrdinal = Number(baseline.native_turn_id.split(':').at(-1)) + 2;
        if (ordinal !== nextOrdinal || sequence !== ordinal
          || row.native_state !== 'working' || !row.generating || row.done || child) {
          fail('current active parent identity missing');
        }
        turn = row.native_turn_id;
        phase = 'parent_working';
        emit('parent_working', row);
      }
    } else {
      if (row.native_turn_id !== turn) fail('native parent turn drift');
      if (row.native_state === 'done') {
        if (!['child_done', 'parent_done'].includes(phase) || !row.done || row.generating || child
          || sequence !== ordinal + 1) fail('parent completed before child terminal');
        if (phase === 'child_done') {
          phase = 'parent_done';
          emit('parent_done', row);
        }
      } else if (row.native_state === 'working') {
        if (phase === 'parent_done' || !row.generating || row.done || sequence !== ordinal) {
          fail('parent work regressed or falsely cleared');
        }
        if (phase === 'parent_working') {
          if (child) {
            if (child.state !== 'running') fail('child terminal without prior running card');
            childId = child.id;
            phase = 'child_running';
            emit('child_running', row, childId);
          }
        } else if (!child || child.id !== childId) fail('child card disappeared or changed identity');
        else if (phase === 'child_running' && child.state === 'done') {
          phase = 'child_done';
          emit('child_done', row, childId);
        } else if ((phase === 'child_running' && child.state !== 'running')
          || (phase === 'child_done' && child.state !== 'done')) fail('child status regressed');
      } else fail('unknown native parent state');
    }
    rows.push(row);
  }
  if (phase !== 'parent_done' || events.length !== 4 || !childId) fail('incomplete child lifecycle');
  return { rows, events, childId, turn, sourceGapCount: rows.filter(row => !row.source_available).length };
}

function validateGroundTruth(ground, derived) {
  if (ground?.source !== 'native_cua' || !Array.isArray(ground.signals)
    || ground.signals.length !== TYPES.length) fail('missing independent native CUA ground truth');
  const baselineAt = derived.rows.find(row => row.source_available)?.t_ms;
  let prior = -1;
  return ground.signals.map((signal, index) => {
    if (!signal || signal.source !== 'native_cua' || signal.type !== TYPES[index]
      || signal.marker_semantics !== CUA_MARKERS[index]
      || !Number.isFinite(signal.t_ms) || signal.t_ms <= prior
      || (index === 0 && signal.t_ms <= baselineAt)
      || signal.native_turn_id !== derived.turn
      || (index === 1 || index === 2 ? signal.child_id !== derived.childId : signal.child_id != null)) {
      fail('invalid independent native CUA edge');
    }
    prior = signal.t_ms;
    return { type: signal.type, t_ms: signal.t_ms, source: 'native_cua',
      marker_semantics: signal.marker_semantics,
      native_turn_id: signal.native_turn_id,
      ...(signal.child_id ? { child_id: signal.child_id } : {}) };
  });
}

function grade(recording) {
  const failures = [];
  if (recording?.capture_contract !== 1 || recording?.provider !== 'claude_cloud_cowork'
    || recording?.scenario !== 'basic-sub-agent' || recording?.source !== 'local'
    || recording?.execution_mode !== 'cloud' || recording?.expected?.max_signal_latency_ms !== LATENCY_MS
    || recording?.expected?.clears !== true || recording?.expected?.outcome !== 'done'
    || recording?.model_source !== 'native_ax_popup'
    || recording?.child_identity_kind !== 'local_ax_card_title_digest'
    || recording?.child_start_semantics !== 'first_observed_named_incomplete_card') {
    failures.push('wrong child recording contract');
  }
  let derived, ground;
  try {
    const session = recording?.watch_link?.session_id;
    if (recording?.watch_link?.provider !== 'claude_cloud_cowork'
      || recording?.watch_link?.execution_mode !== 'cloud') fail('wrong watch identity');
    derived = reduceChildObservations(recording?.ax_lifecycle, session, recording?.model);
    ground = validateGroundTruth({ source: 'native_cua', signals: recording?.user_signals }, derived);
    if (recording?.source_gap_count !== derived.sourceGapCount) fail('source gap accounting changed');
    if (JSON.stringify(recording?.runtime_events) !== JSON.stringify(derived.events)) {
      fail('stored production child events differ from replay');
    }
  } catch (error) { failures.push(String(error.message || error)); }
  const deltas = derived && ground ? ground.map((signal, index) => {
    const actual = derived.events[index], delta_ms = actual.t_ms - signal.t_ms;
    if (Math.abs(delta_ms) > LATENCY_MS) failures.push(`${signal.type} latency exceeded ${LATENCY_MS}ms`);
    return { type: signal.type, user_t_ms: signal.t_ms, orchestra_t_ms: actual.t_ms,
      delta_ms, status: Math.abs(delta_ms) <= LATENCY_MS ? 'ok' : 'fail' };
  }) : [];
  const cleared = derived?.events.at(-1)?.type === 'parent_done';
  return { provider: 'claude_cloud_cowork', scenario: 'basic-sub-agent', mode: 'ax',
    cleared, outcome: cleared ? 'done' : 'unknown',
    false_clear: failures.length === 0 ? false : null, pass: failures.length === 0,
    failures, orchestra_signals: derived?.events || [], signal_deltas: deltas };
}

function buildCloudCoworkChildRecording(receipt) {
  if (receipt?.capture_contract !== 1 || receipt?.provider !== 'claude_cloud_cowork'
    || receipt?.scenario !== 'basic-sub-agent' || receipt?.source !== 'local'
    || receipt?.execution_mode !== 'cloud' || !SESSION.test(receipt?.session_id || '')
    || !receipt?.created_at || !receipt?.model) fail('wrong child capture contract');
  const derived = reduceChildObservations(receipt.observations, receipt.session_id, receipt.model);
  const ground = validateGroundTruth(receipt.ground_truth, derived);
  const recording = { version: 1, capture_contract: 1, provider: 'claude_cloud_cowork',
    bank_provider: 'claude-cloud-cowork', source: 'local', execution_mode: 'cloud',
    scenario: 'basic-sub-agent', run_id: `cloud-cowork-child-${digest(`${receipt.session_id}:${receipt.created_at}`).slice(0, 16)}`,
    recorded_at: receipt.created_at, watch_link: { kind: 'ide_agent',
      provider: 'claude_cloud_cowork', source: 'local', surface: 'cowork', execution_mode: 'cloud',
      session_id: receipt.session_id, linked_at: receipt.created_at },
    model: receipt.model, model_source: 'native_ax_popup',
    ax_lifecycle: derived.rows, source_gap_count: derived.sourceGapCount,
    runtime_events: derived.events, user_signals: ground,
    expected: { clears: true, outcome: 'done', max_signal_latency_ms: LATENCY_MS },
    child_identity_kind: 'local_ax_card_title_digest',
    child_start_semantics: 'first_observed_named_incomplete_card',
  };
  const result = grade(recording);
  if (!result.pass) fail(result.failures.join('; '));
  return recording;
}

function cloudCoworkChildEvidenceFacts(recording) {
  let derived;
  try {
    derived = reduceChildObservations(recording?.ax_lifecycle,
      recording?.watch_link?.session_id, recording?.model);
  } catch { return { independent_ground_truth: false, raw_production_evidence: false }; }
  try {
    validateGroundTruth({ source: 'native_cua', signals: recording?.user_signals }, derived);
    return { independent_ground_truth: true, raw_production_evidence: true };
  } catch { return { independent_ground_truth: false, raw_production_evidence: true }; }
}

module.exports = { buildCloudCoworkChildRecording, replayCloudCoworkChildRecording: grade,
  reduceChildObservations, cloudCoworkChildEvidenceFacts };
