'use strict';

// What an AGY (Antigravity app/CLI/plugin/IDE) watch's Done decision was based on.
//
// Orchestra reaches Done for an AGY watch on one of these bases (lib/watch_tracker.js gemini branch,
// server.js applyGeminiHookCompletion), recorded on the watch at decision time as `agy_done_basis`
// (copied into completed_watch_tracking by recordWatchFinished, removed on re-arm):
//   fully-idle-stop              the conversation's own fullyIdle:true Stop (primary completion hint)
//   idle-quiescence-db-verified  a partial Stop, then the cascade-wide quiet window, with the
//                                conversation's own step DB read and no blocking (RUNNING/PENDING/…)
//                                step and no unreleased in-flight tool anywhere in the tree: genuine idleness
//                                (hold-v2: with no window once the tree has natively ended, gemini_hook_store
//                                agyTreeNativelyFinished)
//   native-app-summary-idle      a committed App root and child terminal, with the child's native handback
//                                delivered to this root's final turn and no remaining work
//   idle-quiescence-hook-only    the same quiet window without a step DB to confirm it, or with a
//                                sub-agent generation still open after its send_message report (the
//                                recorded dangling end shape, not held; the DB cannot see a thinking model)
//   inflight-cap                 the quiet window fired only because the in-flight cap
//                                (DEFAULT_INFLIGHT_MAX_MS, 5 min) released a blocking step, tool or open
//                                model generation (root or sub-agent) that was still running: an accepted
//                                early Done, the work may still run
//   stop-hold                    hold-v2 (lib/antigravity_transcript_idle.js AGY_HOLD_POLICY_V2): the
//                                conversation's turn stopped with background work (a blocking DB step,
//                                an in-flight tool begun before the Stop) or its own wake-up timer still
//                                pending, and AGY_STOP_HOLD_MS (15 s) passed since that Stop: Done beside
//                                the census / native_schedules, the work may still run
//   transcript-done              the transcript fallback channel
//   manual                       the user chose "Set to done" (server.js manualCompleteWatchTask): no
//                                native evidence of idleness, so never an idle basis, and recorded so
//                                the hook-row fallback below cannot reinterpret it as 'fully-idle-stop'
// A watch recorded before this field existed has no recorded basis; its own hook rows still decide
// 'fully-idle-stop' (the last own Stop received at/before the decision said fullyIdle:true), anything
// else is 'unknown' and earns no basis-dependent treatment.
const AGY_APP_NATIVE_DONE_BASIS = 'native-app-summary-idle';
const AGY_APP_NATIVE_IDLE_TRANSCRIPT_MAX_BYTES = 512 * 1024;
const AGY_APP_NATIVE_SPAWN_SOURCE = 'agy-native-app-spawn-receipt';
const AGY_APP_NATIVE_SPAWN_CLOCK = 'native-spawn-receipt-header';
const BASES = Object.freeze(['fully-idle-stop', 'idle-quiescence-db-verified', 'idle-quiescence-hook-only', AGY_APP_NATIVE_DONE_BASIS,
  'inflight-cap', 'stop-hold', 'transcript-done', 'manual']);
// Bases whose Done asserts the conversation itself was idle (nothing of its own still running).
const IDLE_BASES = Object.freeze(['fully-idle-stop', 'idle-quiescence-db-verified', AGY_APP_NATIVE_DONE_BASIS]);

const ID_KEYS = ['conversationId', 'conversation_id', 'session_id', 'sessionId'];

function eventName(body) {
  return String(body?.hook_event_name || body?.event_name || body?.payload?.hook_event_name || '');
}

/** Basis from the conversation's own hook rows: 'fully-idle-stop' or null. */
function basisFromHookRows(rows, wt, atMs) {
  if (!Array.isArray(rows) || rows.length > 20000 || !wt?.session_id) return null;
  const linkedAt = Date.parse(wt.linked_at || '');
  let last = null;
  for (const row of rows) {
    const body = row?.body;
    if (!body || typeof body !== 'object' || body.source_kind === 'scan' || body.event_source_kind === 'scan') continue;
    const layers = [body, body.payload].filter(v => v && typeof v === 'object');
    if (!layers.some(v => ID_KEYS.some(k => v[k] === wt.session_id))) continue;
    if (!Number.isFinite(row.t_ms) || row.t_ms > atMs || (Number.isFinite(linkedAt) && row.t_ms <= linkedAt)) continue;
    if (eventName(body) !== 'Stop') continue;
    if (!last || row.t_ms >= last.t_ms) last = { t_ms: row.t_ms, idle: layers.some(v => v.fullyIdle === true || v.fully_idle === true) };
  }
  return last && last.idle ? 'fully-idle-stop' : null;
}

/**
 * Orchestra's own terminal Done decision for an AGY task: { at_ms, basis } or null when the task is
 * not Done (working, paused on a gate, cancelled, or without a parseable decision clock).
 * `hookRows` (optional) are raw hook-log rows for the fallback of a watch without a recorded basis.
 */
function agyDoneDecision(task, hookRows) {
  if (!task || typeof task !== 'object' || task.watch_tracking || task.paused_watch_tracking) return null;
  const wf = task.watch_finished, done = task.completed_watch_tracking;
  if (!wf || typeof wf !== 'object' || wf.needs_input || !done || typeof done !== 'object' || done.clear_cancelled === true) return null;
  const at = Date.parse(wf.at || '');
  if (!Number.isFinite(at)) return null;
  const recorded = BASES.includes(done.agy_done_basis) ? done.agy_done_basis : null;
  return { at_ms: at, basis: recorded || basisFromHookRows(hookRows, done, at) || 'unknown' };
}

module.exports = { BASES, IDLE_BASES, AGY_APP_NATIVE_DONE_BASIS, AGY_APP_NATIVE_IDLE_TRANSCRIPT_MAX_BYTES,
  AGY_APP_NATIVE_SPAWN_SOURCE, AGY_APP_NATIVE_SPAWN_CLOCK, agyDoneDecision, basisFromHookRows };
