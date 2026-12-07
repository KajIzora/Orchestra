'use strict';

/*
 * Shared recording-assembly helpers for platform adapters.
 *
 * Platform `buildRecording` implementations stay per-adapter (transcript assembly and
 * ground-truth derivation are intrinsically platform-specific — see the Phase 0 findings),
 * but the genuinely-common pieces live here so Codex, Claude Code, and the rest share one
 * implementation:
 *   - extraSignalsFromEvents: the attributable, replay-ignored `extra_signals` channel
 *     (the "capture everything attributable" principle, applied uniformly);
 *   - liveFeedRowsFromEvents / attachLiveFeedRows: the `live_feed_rows` top-level channel — the
 *     served rows the live served-row lane polled off the REAL /live-feed endpoint during the run
 *     (recorder events of type 'live_feed_row'; see orchestra_live_poller.startLiveFeedPoller);
 *   - checkpointMap / firstEventMs: event helpers.
 *
 * DOUBLE-STORE DECISION (live_feed_rows vs extra_signals): live_feed_row events flow into BOTH.
 * extra_signals is the guaranteed capture path — every platform buildRecording already calls
 * extraSignalsFromEvents, and excludeTypes is CALLER-supplied (each platform passes its own replay
 * inputs), so the new type lands there with zero per-session changes and gets the sanitizer's
 * redaction on promote (kind 'live_feed'). Excluding it centrally would break the excludeTypes
 * contract ("exclude = the types replay consumes") and ORPHAN the capture in every session that
 * assembles its recording by hand without the top-level channel. live_feed_rows is the structured
 * consumer surface (the served-row grader) attached centrally in defaultBuildRecording (legacy
 * sessions adopt with one attachLiveFeedRows call). Volume is bounded by the poller's
 * emit-on-change policy + per-poll caps + the service's own ring caps (≤300 events/turn, clamped
 * text), so the duplication is small next to the transcripts recordings already embed — same
 * precedent as the browser stream_signals capture-everything addition (no capture-contract bump:
 * neither channel is a replay-consumed production input).
 */

/** kind label for an attributable raw event, by recorder event type. */
function kindForEvent(type) {
  switch (type) {
    case 'db_changed':
    case 'db_stat':
    // Codex approval submissions read back out of ~/.codex/logs_2.sqlite (lib/codex_approval_log):
    // the "the user answered the gate" instant, which no hook reports. A db read, so kind 'db'.
    case 'codex_approval_submission':
      return 'db';
    case 'chat_db_blob':
    case 'chat_db_head':
      return 'chat_db';
    case 'log_append':
      return 'log';
    case 'file_stat':
      return 'checkpoint';
    case 'gate':
    case 'permission_accepted':
    case 'question_answered':
    case 'gate_cleared':
      return 'gate';
    case 'checkpoint':
      return 'checkpoint';
    case 'transcript_append':
    case 'transcript_appended':
    case 'subagent_transcript_append':
    case 'subagent_transcript_appended':
    case 'subagent_transcript_created':
    case 'transcript_line':
      return 'transcript';
    case 'live_feed_row':
      return 'live_feed';
    case 'subagent_sentinel':
      // Per-child sentinel filesystem channel (SubagentGrading Lane 3) — an attributable raw signal
      // the sub-agent GT deriver reads back as the supreme per-child GT.
      return 'subagent_sentinel';
    default:
      return 'log';
  }
}

/**
 * Build the sanitizable `extra_signals` channel: every recorder event that replay does NOT
 * consume, kept because it is attributable to this run (db/log/gate/checkpoint evidence for
 * future signal mining). `excludeTypes` are the event types a platform feeds into replay
 * (hooks + its transcript source) and therefore must NOT duplicate here.
 */
function extraSignalsFromEvents(events, promptSentMs, { excludeTypes = ['hook', 'transcript_line'] } = {}) {
  const exclude = new Set(excludeTypes);
  const rel = (ms) => ms - promptSentMs;
  return (events || [])
    .filter((e) => !exclude.has(e.type))
    .map((e) => {
      const kind = kindForEvent(e.type);
      const { t_ms: _tMs, t_s: _tS, trailing: _trailing, ...body } = e;
      void _tMs;
      void _tS;
      void _trailing;
      return {
        t_ms: rel(e.t_ms || promptSentMs),
        kind,
        source_id: e.path || e.source || e.type,
        attribution: kind === 'gate' ? 'run_id' : 'session_id',
        body,
      };
    });
}

// JR39 (T3 IdentityJoins) — a duplicate checkpoint label is DISCLOSED, never silently overwritten.
//
// This was `out[ev.label] = ev.t_ms`, i.e. last-wins with no warning and no count. A scenario that
// stamps one label twice (a retried permission_request_1, a re-sent prompt) silently kept only the
// LATER stamp, and the earlier — usually the correct — instant was lost before any grading saw it.
// A silent collapse at recording-BUILD time is invisible to every downstream judge and to
// judge_diff, which is exactly what makes it worth removing. Keep the FIRST instant (the event
// actually happening) and list the collapsed labels on the map so the artifact carries the fact.
//
// Build-time only — banked recordings are already built, so this changes future captures only.
function checkpointMap(events) {
  const out = {};
  const duplicates = [];
  for (const ev of events || []) {
    if (ev.type !== 'checkpoint') continue;
    if (Object.prototype.hasOwnProperty.call(out, ev.label)) {
      if (!duplicates.includes(ev.label)) duplicates.push(ev.label);
      continue;
    }
    out[ev.label] = ev.t_ms;
  }
  if (duplicates.length) out.duplicate_checkpoint_labels = duplicates;
  return out;
}

function firstEventMs(events, pred) {
  const ev = (events || []).find(pred);
  return ev ? ev.t_ms : null;
}

/**
 * Build the `live_feed_rows` top-level channel from the recorder's captured
 * {type:'live_feed_row'} events (the live served-row lane): one entry per polled snapshot that
 * changed, t_ms PROMPT-RELATIVE like every other channel. Replay ignores this channel entirely
 * (proven by the byte-identity check in tests/livefeed_served_channel.test.js); its consumer is
 * lib/signal_session/livefeed_served_asserts.gradeServedRows.
 *
 * Entry shape: { t_ms, row: {task_id, session_key, provider, surface, tier, state, gate_kind,
 * turn_id, base_seq, head_seq, reset, lifecycle{...}}, new_events: [{seq, t, kind, ...}],
 * new_events_dropped?, rebased? }.
 */
function liveFeedRowsFromEvents(events, promptSentMs) {
  const base = Number.isFinite(promptSentMs) ? promptSentMs : 0;
  return (events || [])
    .filter((e) => e && e.type === 'live_feed_row' && e.row && typeof e.row === 'object')
    .map((e) => ({
      t_ms: (Number.isFinite(e.t_ms) ? e.t_ms : base) - base,
      row: e.row,
      new_events: Array.isArray(e.new_events) ? e.new_events : [],
      ...(e.new_events_dropped ? { new_events_dropped: e.new_events_dropped } : {}),
      ...(e.rebased ? { rebased: true } : {}),
    }));
}

/**
 * Attach the live_feed_rows channel to an assembled recording (additive; no-op when the recorder
 * captured no live_feed_row events or the recording already carries the channel). promptSentMs
 * defaults to the recorder's prompt_sent checkpoint (falling back to the first event, matching
 * the extra_signals base every platform uses). Exported so legacy hand-assembled buildRecording
 * implementations can adopt with one call; the pack/labgen path gets it automatically via
 * defaultBuildRecording.
 */
// The temporal binding a capture's own checkpoints state (context.temporal_binding, kept by
// scripts/capture_served_checkpoint.js from the checkpoint input): one value for every checkpoint or none.
// NATIVE_CLOCK_ORDER (an order-bound checkpoint plan) makes the capture graded by native-clock order, with no max
// age (lib/served_information_capture.js); checkpoints that state none keep their capture's historical max-age grade.
function checkpointTemporalBinding(events) {
  const values = new Set((events || []).filter(e => e?.type === 'served_information_witness').map(e => e.context?.temporal_binding));
  if (values.size > 1) throw new Error('Served checkpoints state different temporal bindings (each checkpoint of one capture states the same one, or none does)');
  const [value] = values;
  if (value !== undefined && value !== require('../served_information_capture').NATIVE_CLOCK_ORDER) throw new Error('Served checkpoint states an unsupported temporal binding');
  return value;
}

function attachServedInformation(recording, events, base) {
  const headers = events.filter(e => e?.type === 'served_header_row').map(e => ({ t_ms: e.t_ms - base, source: e.source, row: e.row }));
  if (headers.length && recording.served_header_rows === undefined) recording.served_header_rows = headers;
  const checkpoints = events.filter(e => e?.type === 'served_information_witness');
  if (checkpoints.length && recording.served_information_capture === undefined) {
    const { createServedInformationCapture, SERVED_INFORMATION_BINDING_KEYS, servedInformationSlotKey } = require('../served_information_capture');
    const { isDeepStrictEqual } = require('node:util');
    const temporalBinding = checkpointTemporalBinding(checkpoints);
    recording.served_information_capture = createServedInformationCapture({ capturedAt: new Date(Math.max(...checkpoints.map(e => e.t_ms))).toISOString(),
      witnesses: checkpoints.map(e => e.witness), ...(temporalBinding === undefined ? {} : { temporalBinding }) });
    // The recording's binding is the witnessed turn's: a link-phase checkpoint may sit on the link turn instead
    // (served_information_capture.js bindingInScope), so the base comes from a non-link checkpoint when there is one.
    const context = (checkpoints.find(e => e.witness?.native?.phase !== 'link') || checkpoints[0]).context || {};
    // R15-5/W37: witnesses planned from a candidate route (agy_app_recording_qualification.js --proposed-route)
    // keep that provenance in the capture: the candidate file's SHA-256 and, per planned field, the SHA-256
    // of its planning projection (served_information_planning.js), so grading and promotion can tell them
    // from committed-ledger witnesses and count each field only against a committed row with the same
    // projection. Every checkpoint must agree (checked below), and every witnessed field must be planned.
    if (context.planned_from !== undefined) {
      const planning = require('./served_information_planning');
      const problem = planning.plannedFromProblem(context.planned_from);
      if (problem) throw new Error(`Served checkpoint planned_from must be { kind: "proposed-route", sha256, projection: "${planning.PLANNING_PROJECTION}", fields: { <field>: <planning SHA-256> } } (${problem})`);
      const unplanned = checkpoints.find(e => typeof e.witness?.field_id !== 'string' || !Object.hasOwn(context.planned_from.fields, e.witness.field_id));
      if (unplanned) throw new Error(`Served checkpoint planned_from has no planning projection for the witnessed field ${JSON.stringify(unplanned.witness?.field_id)}`);
      recording.served_information_capture.planned_from = planning.normalizePlannedFrom(context.planned_from);
    }
    const binding = Object.fromEntries(SERVED_INFORMATION_BINDING_KEYS.map(key => [key, context.binding?.[key]]));
    const fieldBindings = Object.create(null);
    for (const checkpoint of checkpoints) {
      const own = checkpoint.context || {};
      if (['route', 'frontend', 'execution_route', 'shared_route', 'conditions', 'exercises', 'optional_exercise', 'planned_from', 'temporal_binding'].some(key => !isDeepStrictEqual(own[key], context[key]))
        || SERVED_INFORMATION_BINDING_KEYS.some(key => own.binding?.[key] !== binding[key] && !(key === 'turn_id'
          && checkpoint.witness?.native?.phase === 'link' && checkpoint.witness?.served?.phase === 'link'))
        || !isDeepStrictEqual(own.binding, checkpoint.witness?.native?.binding)
        || !isDeepStrictEqual(own.binding, checkpoint.witness?.served?.binding)) throw new Error('Served checkpoints need one route/parent turn and exact field ownership');
      const values = fieldBindings[servedInformationSlotKey(checkpoint.witness)] ||= [];
      if (!values.some(value => isDeepStrictEqual(value, own.binding))) values.push(JSON.parse(JSON.stringify(own.binding)));
    }
    recording.served_information_route = context.route;
    recording.served_information_frontend = context.frontend;
    recording.served_information_execution_route = context.execution_route;
    recording.served_information_shared_route = context.shared_route === true;
    recording.served_information_binding = binding;
    recording.served_information_field_bindings = fieldBindings;
    recording.served_information_conditions = context.conditions;
    recording.served_information_exercises = context.exercises;
  }
  return recording;
}

function attachLiveFeedRows(recording, recorderEvents, promptSentMs) {
  if (!recording || typeof recording !== 'object' || Array.isArray(recording)) return recording;
  const events = Array.isArray(recorderEvents) ? recorderEvents : [];
  const base = Number.isFinite(promptSentMs)
    ? promptSentMs
    : (checkpointMap(events).prompt_sent ?? firstEventMs(events, () => true) ?? 0);
  const rows = liveFeedRowsFromEvents(events, base);
  if (rows.length && recording.live_feed_rows === undefined) recording.live_feed_rows = rows;
  return attachServedInformation(recording, events, base);
}

function defaultBuildRecording({ adapter, recorder, scenario, runId, extra = {} }) {
  if (adapter && typeof adapter.buildRecording === 'function') {
    const result = adapter.buildRecording({ recorder, scenario, runId, ...extra });
    const events = recorder && Array.isArray(recorder.events) ? recorder.events : [];
    // Additive: served-row channel rides every adapter-built recording (async-adapter safe).
    const finish = rec => {
      // Date newly assembled recordings; never retrofit an imported bank file.
      // Actual recorder timestamps are wall-clock milliseconds.
      if (rec && rec.recorded_at === undefined) {
        const first = firstEventMs(events, () => true);
        rec.recorded_at = new Date(Number.isFinite(first) && first > Date.UTC(2020, 0, 1) ? first : Date.now()).toISOString();
      }
      return attachLiveFeedRows(rec, events);
    };
    if (result && typeof result.then === 'function') return result.then(finish);
    return finish(result);
  }
  throw new Error(`adapter ${adapter?.provider || '(unknown)'} does not implement buildRecording`);
}

module.exports = {
  kindForEvent,
  extraSignalsFromEvents,
  liveFeedRowsFromEvents,
  attachLiveFeedRows,
  attachServedInformation,
  checkpointTemporalBinding,
  checkpointMap,
  firstEventMs,
  defaultBuildRecording,
};
