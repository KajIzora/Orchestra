'use strict';

/*
 * A turn's terminal outcome in the retained thread (eight-surface finish, 2026-10-26).
 *
 * A Done turn ends on its own Stop row. A cancelled turn ends without one: the row's served state says
 * `cancelled` only while that turn is current, so once a follow-up turn starts, or after a restart over
 * the archive, the history kept nothing saying the earlier turn was cancelled (Codex Desktop E8C01: turn 1
 * interrupted during `sleep 120`, turn 2 a completed follow-up). The native record does say it: Codex writes
 * `event_msg` `turn_aborted` into the rollout when a turn is interrupted (a turn ends at exactly one of
 * `task_complete` or `turn_aborted`). The outcome rides on that turn's own primary prompt row
 * (`turn_outcome: 'cancelled'`, its source and the native clock; live_turn_ring markTurnOutcome), so the
 * thread, the archive and a cold rebuild all keep it, and the board ends that generation on its CANCELLED
 * marker (public/live_feed_ui.js). Grok CLI states the same in its session events (turn_ended outcome
 * 'cancelled' or 'interrupted'). The producers share the rule below: the live tails (Codex rollout notes,
 * lib/live_feed_codex_notes.js; Grok session events, lib/grok_live_adapter.js), the cold-open rebuilds
 * (lib/live_feed_provider_backfill.js), and the cold open that keeps an archive written before this existed
 * (lib/live_feed_service.js backfillProviderHistory: the native rebuild's outcome is adopted onto the
 * retained turn).
 *
 * A turn the agent's own service ended for a reason it stated (not the user's cancel) carries that reason too:
 * `turn_outcome_reason`, one fixed code of TURN_STOP_REASONS, so the board says why in plain words instead of a
 * bare Cancelled (public/live_feed_ui.js turnStopReasonText). Only a producer that reads the reason from the native
 * record sets it: Grok CLI 2.0.9's unified store, whose cancel record names the vendor's error code (live capture
 * d3r4 of 2026-12-04: the Cursor route answered Grok 4.6 with resource_exhausted, "High Load";
 * lib/grok_unified_store.js stop_reason). A row with no reason reads as before.
 */

const TURN_OUTCOME_CANCELLED = 'cancelled';
const CODEX_TURN_ABORTED_SOURCE = 'codex-rollout-turn-aborted';
// Grok CLI: events.jsonl turn_ended with outcome 'cancelled', or 'interrupted' (grok -r resuming a session whose
// process died mid-turn; lib/grok_session_tracker.js reads both as a cancel).
const GROK_TURN_ENDED_SOURCE = 'grok-session-turn-ended';
const GROK_CANCELLED_OUTCOMES = Object.freeze(['cancelled', 'interrupted']);
// Why the agent's own service ended a turn, when its native record says so: high_demand (the service refused for its
// own load: the d3r4 record's "High Load" detail). A code is added only for a stop a captured record states; any other
// refusal is not recognized and reads as a plain cancel.
const TURN_STOP_HIGH_DEMAND = 'high_demand';
const TURN_STOP_REASONS = Object.freeze([TURN_STOP_HIGH_DEMAND]);

/** A parsed Codex rollout record's native abort clock (epoch ms), or null when it is not a turn abort. */
function codexTurnAbortedAt(record) {
  if (!record || typeof record !== 'object' || record.type !== 'event_msg' || !record.payload
    || record.payload.type !== 'turn_aborted') return null;
  const at = Date.parse(record.timestamp || '');
  return Number.isFinite(at) && at > 0 ? at : null;
}

/**
 * The retained primary prompt row of the turn a native abort at `atMs` ended: the newest primary prompt at
 * or before the abort, whose own turn served no primary Stop before it (a completed turn is not the aborted
 * one). `entry` is a live_turn_ring entry (thread_events, event_abs_ms). Null when there is none.
 */
function cancelledTurnPrompt(entry, atMs) {
  if (!entry || !Array.isArray(entry.thread_events) || !Number.isFinite(atMs)) return null;
  const abs = (event) => {
    const value = entry.event_abs_ms && entry.event_abs_ms.get(event.seq);
    return Number.isFinite(value) ? value : null;
  };
  const prompts = entry.thread_events.filter((event) => event && event.kind === 'prompt' && !event.agent_id
    && event.prompt_origin !== 'history_preview' && event.manual !== true && event.source !== 'manual'
    && abs(event) != null && abs(event) <= atMs);
  const prompt = prompts.at(-1);
  // A turn already stated cancelled by another abort keeps that statement.
  if (!prompt || prompt.turn_outcome && prompt.turn_outcome_ms !== atMs) return null;
  const promptMs = abs(prompt);
  const stopped = entry.thread_events.some((event) => event && event.kind === 'stop' && !event.agent_id
    && event.turn_id === prompt.turn_id && abs(event) != null && abs(event) >= promptMs && abs(event) <= atMs);
  return stopped ? null : prompt;
}

/**
 * Mark the turn a native abort at `atMs` ended cancelled, with the stop reason its native record states (`reason`, one
 * of TURN_STOP_REASONS; anything else is not served). Returns whether a row changed. Never throws.
 */
function markCancelledTurn(ring, taskId, { at_ms: atMs, source, reason } = {}) {
  try {
    if (!ring || typeof ring.markTurnOutcome !== 'function' || typeof ring.ensure !== 'function'
      || !Number.isFinite(atMs) || typeof source !== 'string' || !source) return false;
    const prompt = cancelledTurnPrompt(ring.ensure(String(taskId || '')), atMs);
    if (!prompt) return false;
    return ring.markTurnOutcome(String(taskId || ''), prompt.seq,
      { turn_outcome: TURN_OUTCOME_CANCELLED, turn_outcome_source: source, turn_outcome_ms: atMs,
        ...(TURN_STOP_REASONS.includes(reason) ? { turn_outcome_reason: reason } : {}) });
  } catch {
    return false;
  }
}

module.exports = { TURN_OUTCOME_CANCELLED, CODEX_TURN_ABORTED_SOURCE, GROK_TURN_ENDED_SOURCE, GROK_CANCELLED_OUTCOMES,
  TURN_STOP_HIGH_DEMAND, TURN_STOP_REASONS, codexTurnAbortedAt, cancelledTurnPrompt, markCancelledTurn };
