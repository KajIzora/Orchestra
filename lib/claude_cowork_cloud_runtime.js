'use strict';

const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { cloudCoworkAxSnapshot, cloudCoworkCurrentActiveSnapshot } = require('./claude_cloud_cowork_ax');

const EXACT_IDENTITY_SOURCE = 'exact_cse_ax_message_ordinal';
const EXACT_IDENTITY_SOURCES = new Set([EXACT_IDENTITY_SOURCE,
  'verified_fresh_context_exact_cse_stop_prompt']);
function cloudCoworkTurnIdentity(observation, sessionId) {
  const prefix = `ax-cowork:${sessionId}:`;
  const id = String(observation?.native_turn_id || '');
  const ordinalText = id.startsWith(prefix) ? id.slice(prefix.length) : '';
  if (!/^[1-9][0-9]*$/.test(ordinalText) || Number(ordinalText) % 2 !== 1
    || !EXACT_IDENTITY_SOURCES.has(observation?.native_identity_source)
    || !/^[1-9][0-9]*$/.test(String(observation?.native_turn_sequence || ''))
    || !/^[1-9][0-9]*$/.test(String(observation?.native_sequence || ''))) {
    throw new Error('cloud Cowork runtime refusal: native_turn_identity_missing_or_invalid');
  }
  const ordinal = Number(ordinalText), turnSequence = Number(observation.native_turn_sequence);
  const nativeSequence = Number(observation.native_sequence);
  if (turnSequence !== (ordinal + 1) / 2 || nativeSequence < ordinal || nativeSequence > ordinal + 1) {
    throw new Error('cloud Cowork runtime refusal: native_turn_sequence_mismatch');
  }
  return { native_turn_id: id, native_turn_sequence: String(turnSequence),
    native_sequence: String(nativeSequence), native_identity_source: observation.native_identity_source };
}

function createCloudCoworkAxRuntime(sessionId) {
  if (!/^cse_[A-Za-z0-9]{1,160}$/.test(sessionId || '')) throw new Error('exact cloud Cowork session id required');
  let state = 'unknown', prompts = 0, activePrompts = 0, responses = 0, cancelled = false;
  let boundTurn = null, lastTurnSequence = 0, lastNativeSequence = 0, identitySeen = false;
  let pendingQuestion = '';
  const signals = [], states = [];
  const emit = (type, label, t_ms, identity) => signals.push({ type, label, t_ms, ...identity });
  const move = (next, label, t_ms, identity) => { state = next; states.push({ state: next, label, t_ms, ...identity }); };
  function ingest(observation) {
    if (!observation || observation.session_id !== sessionId || observation.source_available !== true
      || observation.execution_mode !== 'cloud' || !Number.isFinite(observation.t_ms)) {
      return { ok: false, error: 'unavailable_or_mismatched_observation' };
    }
    const identity = cloudCoworkTurnIdentity(observation, sessionId);
    const turnSequence = Number(identity.native_turn_sequence), nativeSequence = Number(identity.native_sequence);
    if (identitySeen && (turnSequence < lastTurnSequence || nativeSequence < lastNativeSequence
      || turnSequence > lastTurnSequence + 1)) {
      return { ok: false, error: 'native_turn_identity_regressed_or_skipped' };
    }
    identitySeen = true;
    lastTurnSequence = Math.max(lastTurnSequence, turnSequence);
    lastNativeSequence = Math.max(lastNativeSequence, nativeSequence);
    const nextPrompts = Number(observation.prompt_observed_count) || 0;
    const nextResponses = Number(observation.response_observed_count) || 0;
    if (nextPrompts < prompts || nextResponses < responses) return { ok: false, error: 'lifecycle_count_regressed' };

    // A prompt becomes production-active only when native AX independently shows the Stop control.
    // Prompt text alone never starts a turn.
    const gate = observation.pending_gates?.[0];
    const question = observation.needs_input === true && observation.native_state === 'needs_input';
    if (question && (observation.pending_gates?.length !== 1 || gate?.kind !== 'question'
      || !/^ax-cowork-question:[a-f0-9]{32}$/.test(String(gate.request_id || ''))
      || gate.native_turn_id !== identity.native_turn_id
      || observation.native_gate_source !== 'spatial_ax_question_card_controls'
      || observation.generating || observation.done || nextResponses !== responses)) {
      return { ok: false, error: 'native_question_identity_invalid' };
    }
    if ((observation.generating === true || question) && nextPrompts > activePrompts) {
      if (boundTurn && boundTurn.native_turn_id === identity.native_turn_id) {
        return { ok: false, error: 'native_turn_identity_reused_for_new_prompt' };
      }
      boundTurn = identity;
      if (state === 'cancelled') emit('done_to_working', 'done_to_working', observation.t_ms, identity);
      move(state === 'cancelled' ? 'working' : 'generating',
        state === 'cancelled' ? 'follow_up_prompt_sent' : 'prompt_sent', observation.t_ms, identity);
      emit('prompt', state === 'working' ? 'follow_up_prompt_sent' : 'prompt_sent', observation.t_ms, identity);
      activePrompts = nextPrompts;
    }
    prompts = nextPrompts;

    if (question) {
      if (!boundTurn || boundTurn.native_turn_id !== identity.native_turn_id
        || (pendingQuestion && pendingQuestion !== gate.request_id)) {
        return { ok: false, error: 'native_question_turn_mismatch' };
      }
      if (!pendingQuestion) {
        pendingQuestion = gate.request_id;
        move('needs_input', 'agent_question', observation.t_ms, identity);
        emit('needs_input', 'agent_question', observation.t_ms, identity);
      }
    } else if (pendingQuestion) {
      if (!boundTurn || boundTurn.native_turn_id !== identity.native_turn_id
        || nextPrompts !== activePrompts
        || nextResponses !== responses + (observation.done ? 1 : 0)
        || (!observation.generating && !observation.done)) {
        return { ok: false, error: 'native_question_clear_ambiguous' };
      }
      pendingQuestion = '';
      move('working', 'question_answered', observation.t_ms, identity);
      emit('continue', 'question_answered', observation.t_ms, identity);
    }

    // Sticky cancel prose is harmless: only a false→true edge while production was active clears.
    if (observation.cancel_observed === true && !cancelled && ['generating', 'working'].includes(state)) {
      if (!boundTurn || boundTurn.native_turn_id !== identity.native_turn_id) {
        return { ok: false, error: 'cancel_native_turn_identity_mismatch' };
      }
      cancelled = true;
      move('cancelled', 'cancelled', observation.t_ms, identity);
      emit('cancel', 'cancelled', observation.t_ms, identity);
    }

    // A response marker clears only after production observed the corresponding active turn.
    if (observation.done === true && nextResponses > responses && ['generating', 'working'].includes(state)) {
      if (!boundTurn || boundTurn.native_turn_id !== identity.native_turn_id) {
        return { ok: false, error: 'terminal_native_turn_identity_mismatch' };
      }
      move('done', 'done', observation.t_ms, identity);
      emit('done', 'done', observation.t_ms, identity);
    }
    responses = nextResponses;
    return { ok: true, snapshot: { state, prompt_count: prompts, response_count: responses,
      cancelled, pending_question: Boolean(pendingQuestion), signals: [...signals], state_changes: [...states] } };
  }
  return { ingest, snapshot: () => ({ state, prompt_count: prompts, response_count: responses,
    cancelled, pending_question: Boolean(pendingQuestion), signals: [...signals], state_changes: [...states] }) };
}

function reduceCloudCoworkAxLifecycle(sessionId, observations) {
  const runtime = createCloudCoworkAxRuntime(sessionId);
  for (const observation of observations || []) {
    const result = runtime.ingest(observation);
    if (!result.ok) throw new Error(`cloud Cowork runtime refusal: ${result.error}`);
  }
  return runtime.snapshot();
}

function readCurrentCloudCoworkAxSnapshot(sessionId, options = {}) {
  if (!/^cse_[A-Za-z0-9]{1,160}$/.test(sessionId || '')) {
    return { source_available: false, source_error: 'invalid_cloud_session_id', session_id: '' };
  }
  const run = options.run || ((args) => spawnSync('swift', args, {
    encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  }));
  const source = require('./native_ax_dump_source').nativeAxDumpSource();
  const result = run([source, '--app', 'Claude', '--app-scope', '--all-roles', '--max-depth', '40',
    '--json', '--value-preview-max', '4096']);
  if (result.status !== 0) return { source_available: false, source_error: 'native_ax_unavailable', session_id: sessionId };
  let rows;
  try { rows = JSON.parse(result.stdout); }
  catch { return { source_available: false, source_error: 'native_ax_invalid', session_id: sessionId }; }
  let snapshot = cloudCoworkAxSnapshot(rows, { sessionId });
  if (!snapshot.source_available && ['native_message_inventory_virtualized',
    'native_message_heading_ambiguous'].includes(snapshot.source_error)) {
    const active = cloudCoworkCurrentActiveSnapshot(rows, { sessionId });
    if (active.source_available) snapshot = active;
  }
  if (!snapshot.source_available) return snapshot;
  return { ...snapshot, kind: 'ide_agent', provider: 'claude_cowork', source: 'local',
    environment_kind: 'anthropic_cloud', source_scope: 'native_ax_current_task',
    account_scope_verified: false };
}

module.exports = { EXACT_IDENTITY_SOURCE, cloudCoworkTurnIdentity, createCloudCoworkAxRuntime, readCurrentCloudCoworkAxSnapshot,
  reduceCloudCoworkAxLifecycle };
