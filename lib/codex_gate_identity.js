'use strict';

/*
 * WHICH TOOL CALL DID THIS GATE STOP? — gate identity for the codex GUI surfaces.
 *
 * Codex ships no answer. The `PermissionRequest` hook body carries neither `call_id` nor
 * `tool_use_id` (measured 2026-08-28 on a codex-plugin capture; T3's L11 measured the same on the
 * CLI), and `recordGate()` — the one place a codex gate is stamped with an app-server `call_id` —
 * is called 19 times in the CLI driver and ZERO times in either GUI driver. So a gate detected from
 * the AX rising edge reaches the grader anonymous.
 *
 * That is not cosmetic. The inner-shape checkpoints — `inner_checkin_lifecycle` and
 * `inner_monitor_gt_order_nonterm`, the "inner-shape GT ledger" the A5 certification requires —
 * join the gate to its exec BY IDENTITY, never by clock (lib/gauntlet_grader.js, A6:
 * `permissionGates(events).find(g => g.call_id === span.callId)`). With an empty gate side that
 * join cannot close on any codex GUI capture.
 *
 * THE RULE IS NOT INVENTED HERE. It is the forward-fill Orchestra already performs in production:
 * a hook arriving without a `tool_use_id` inherits the session row's most recent one
 * (`lib/codex_hook_store.js:382`, `body.tool_use_id ?? row.tool_use_id`). Reusing it in the recorder
 * keeps the capture and the live watch agreeing about which call a gate belongs to, and
 * `toolSpans` keys its spans on that same id (`lib/gauntlet_grader.js:497`), so the reconstructed
 * value lands in the namespace the join already speaks.
 *
 * Two guards, both load-bearing:
 *   - a PreToolUse AFTER the gate can never claim it: the call a gate stopped was already in
 *     flight when the gate opened, so taking a later one would be arrival order dressed as
 *     identity — the exact mistake A6 exists to forbid;
 *   - AMBIGUITY IS SILENCE: with no candidate this returns '' and the gate is appended without a
 *     `call_id`, leaving the grader's pre-existing behaviour untouched. T3's L15 cost a banked slot
 *     by reporting an id that was not honestly single; a guess here would do the same.
 */

/**
 * @param {Array<object>} events recorder events so far (absolute `t_ms`)
 * @param {number} tMs the instant the gate was observed
 * @returns {string} the gated call's id, or '' when there is no honest candidate
 */
function gateCallIdFromRecentPreToolUse(events, tMs) {
  let best = null;
  for (const event of Array.isArray(events) ? events : []) {
    if (!event || event.type !== 'hook' || event.hook_event_name !== 'PreToolUse') continue;
    const id = event.body && typeof event.body.tool_use_id === 'string' ? event.body.tool_use_id : '';
    if (!id) continue;
    const t = Number(event.t_ms);
    if (!Number.isFinite(t) || t > tMs) continue;
    if (!best || t >= best.t) best = { t, id };
  }
  return best ? best.id : '';
}

/*
 * WHICH NAMESPACE DOES THIS BUILD JOIN ON? — T5 / RT-B.
 *
 * The same codex tool call carries an id in TWO channels, and whether they agree is a property of
 * the codex BUILD, not of the surface (the rule lib/signal_recording.js already states for the
 * sanitizer: "the shape tracks the codex BUILD ... which is why every consumer here tests the
 * shape and never the surface"):
 *
 *   codex desktop core 0.147.x   rollout `custom_tool_call.call_id` == hook `tool_use_id`  (exec-<uuid>)
 *   codex CLI 0.150.1            rollout `call_<22>`                 != hook `exec-<uuid>`
 *
 * Measured on the official run signal-lab/codex/2026-09-03T07-48-16-614Z/lab/permission, gate 2:
 * the app-server gate event, the PreToolUse/PostToolUse hooks and the approval log all carry
 * `exec-<uuid>`, while the rollout carries `call_<22 characters>`. Three channels
 * agree; the rollout is the odd one out. Every consumer of the published gate identity joins
 * EXACTLY and without fallback on the first three, so a rollout-namespace id can never close.
 *
 * `codexToolIdNamespace` reads the id's own prefix family rather than testing for a literal
 * `exec-`, so a future build that mints a third shape is classified rather than mis-classified.
 */
function codexToolIdNamespace(id) {
  const s = typeof id === 'string' ? id.trim() : '';
  if (!s) return '';
  const m = s.match(/^([A-Za-z]+)[-_]/);
  return m ? m[1].toLowerCase() : 'bare';
}

/**
 * NAMESPACE REPAIR for a transcript-first codex gate.
 *
 * The rollout scan (lib/codex_tracker.js reportGateCallId) names the gate with the id IT can see.
 * That is the right answer whenever the build's two channels agree, and the wrong one when they do
 * not. This decides between them from EVIDENCE, never from the surface:
 *
 *   - no scan id at all (a batch, or the no-id sentinel) → '' unchanged. AMBIGUITY IS SILENCE: the
 *     scan already refused to name the gate and nothing here may name it for it.
 *   - no hook evidence for this watch → the scan's id, UNCHANGED. Absence of evidence that the two
 *     channels disagree is not evidence that they do; blanking here would delete the per-gate
 *     discriminator the replay's re-detection key reads (gateRecordKey) on every build whose
 *     channels DO agree, and it was measured not to help on the build where they do not.
 *   - hook evidence in the SAME namespace → the scan's id, UNCHANGED (0.147.x: the two are the
 *     same string, and where they are not, the scan's is the one the gate actually opened on).
 *   - hook evidence in a DIFFERENT namespace → the HOOK id. This is the only case that changes
 *     anything, and it is the case where the premise "the rollout id is byte-identical to the
 *     approval_id" is provably false for the build in front of us.
 *
 * The hook candidate must be honest on its own terms — the same three guards
 * `gateCallIdFromRecentPreToolUse` applies above:
 *   - it is the session's most recent PreToolUse `tool_use_id` (the hook store forward-fills it);
 *   - the session's latest hook is still that call's OPENING event (PreToolUse / PermissionRequest).
 *     A PostToolUse means the tool it names has already RETURNED, so it cannot be the call this
 *     gate is blocked on — taking it would be arrival order dressed as identity;
 *   - it was first seen at or before the gate instant and at or after this watch's linked_at, so a
 *     later call, or a previous turn's call, can never claim the gate.
 *
 * @param {string} scanCallId the id the rollout scan reported (`detail.gate_call_id`)
 * @param {{tool_use_id?:string, tool_use_id_at_ms?:number, event_name?:string}|null} hookEvidence
 * @param {{nowMs?:number, linkedAtMs?:number}} [opts]
 * @returns {string} the id to publish as the gate's identity
 */
function codexGateJoinToolUseId(scanCallId, hookEvidence, opts = {}) {
  const scanId = typeof scanCallId === 'string' ? scanCallId.trim() : '';
  if (!scanId) return '';
  const hookId = typeof hookEvidence?.tool_use_id === 'string' ? hookEvidence.tool_use_id.trim() : '';
  if (!hookId) return scanId;
  const eventName = hookEvidence.event_name || '';
  if (eventName !== 'PreToolUse' && eventName !== 'PermissionRequest') return scanId;
  const atMs = Number(hookEvidence.tool_use_id_at_ms);
  if (!Number.isFinite(atMs) || atMs <= 0) return scanId;
  const nowMs = Number(opts.nowMs);
  if (Number.isFinite(nowMs) && atMs > nowMs) return scanId;
  const linkedAtMs = Number(opts.linkedAtMs);
  if (Number.isFinite(linkedAtMs) && linkedAtMs > 0 && atMs < linkedAtMs) return scanId;
  if (codexToolIdNamespace(hookId) === codexToolIdNamespace(scanId)) return scanId;
  return hookId;
}

/*
 * LATE RE-STAMP — the gate's OWN opening hook can land AFTER the pause.
 *
 * codexGateJoinToolUseId decides the gate's identity ONCE, on the tick the rollout scan reports the
 * pause. That is the right moment whenever the hook has already arrived — but codex writes the
 * rollout record BEFORE the app-server raises the gate and before the hook fires, so on the official
 * gauntlet capture signal-lab/codex/2026-09-05T04-11-12-856Z/lab/row_2 three of ten gates saw their
 * own PreToolUse land 48-147 ms AFTER the pause (session-events.jsonl:54/55, :204/205, :486/487).
 * For those three the published identity stayed in the rollout `call_<22>` namespace while ground
 * truth, the hooks and the approval log all stamped `exec-<uuid>`, and every consumer joins EXACTLY
 * and without fallback — so the gate reported as missing from BOTH sides (six of that run's eight
 * replay failures).
 *
 * This is the SAME decision, taken again while the gate is still open. It is NOT a relaxation:
 * naively admitting a PostToolUse at the pause was measured on that capture and made things WORSE
 * (8 -> 12 failures, with 145 s mis-pairings), so every guard codexGateJoinToolUseId applies is
 * applied here too, plus three that only make sense for a late decision:
 *
 *   - THE GATE MUST ALREADY BE NAMED. An unnamed gate ('' — a batch, or the no-id sentinel) stays
 *     unnamed: the scan refused to name it and a late hook may not name it for it. Ambiguity is
 *     silence, still.
 *   - EXACTLY ONE OPEN GATE (opts.openGateCount). The hook store forward-fills ONE tool id per
 *     session; with two gates open it cannot say which of them the id belongs to, and naming the
 *     wrong one is the mis-pairing the exact join exists to prevent.
 *   - AT OR AFTER THE PAUSE, AND WITHIN A BOUNDED LAG (opts.pausedAtMs / opts.maxLagMs). A hook
 *     first seen BEFORE the pause was already weighed by the pause-time decision; re-weighing it
 *     here could only overturn that judgement with no new evidence. A hook arriving long after the
 *     pause is some other call (a concurrent sub-agent's), not this gate's, so the window is
 *     bounded rather than open-ended.
 *
 * Upgrading is idempotent by construction: once the published id is in the hook's namespace the
 * namespace test below returns it unchanged, so a gate is re-stamped at most once.
 *
 * @param {string} publishedId the identity currently published for the open gate
 * @param {{tool_use_id?:string, tool_use_id_at_ms?:number, event_name?:string}|null} hookEvidence
 * @param {{nowMs?:number, linkedAtMs?:number, pausedAtMs?:number, openGateCount?:number, maxLagMs?:number}} [opts]
 * @returns {string} the id to publish as the gate's identity (the input id when nothing changes)
 */
const CODEX_GATE_IDENTITY_UPGRADE_MAX_LAG_MS = 5000;

function codexGateIdentityUpgrade(publishedId, hookEvidence, opts = {}) {
  const published = typeof publishedId === 'string' ? publishedId.trim() : '';
  if (!published) return published;
  if (opts.openGateCount !== undefined && Number(opts.openGateCount) !== 1) return published;
  const hookId = typeof hookEvidence?.tool_use_id === 'string' ? hookEvidence.tool_use_id.trim() : '';
  if (!hookId) return published;
  const eventName = hookEvidence.event_name || '';
  if (eventName !== 'PreToolUse' && eventName !== 'PermissionRequest') return published;
  const atMs = Number(hookEvidence.tool_use_id_at_ms);
  if (!Number.isFinite(atMs) || atMs <= 0) return published;
  const nowMs = Number(opts.nowMs);
  if (Number.isFinite(nowMs) && nowMs > 0 && atMs > nowMs) return published;
  const linkedAtMs = Number(opts.linkedAtMs);
  if (Number.isFinite(linkedAtMs) && linkedAtMs > 0 && atMs < linkedAtMs) return published;
  const pausedAtMs = Number(opts.pausedAtMs);
  if (!Number.isFinite(pausedAtMs) || pausedAtMs <= 0) return published;
  if (atMs < pausedAtMs) return published;
  const maxLagMs = Number.isFinite(Number(opts.maxLagMs)) && Number(opts.maxLagMs) > 0
    ? Number(opts.maxLagMs)
    : CODEX_GATE_IDENTITY_UPGRADE_MAX_LAG_MS;
  if (atMs - pausedAtMs > maxLagMs) return published;
  if (codexToolIdNamespace(hookId) === codexToolIdNamespace(published)) return published;
  return hookId;
}

module.exports = {
  gateCallIdFromRecentPreToolUse,
  codexToolIdNamespace,
  codexGateJoinToolUseId,
  codexGateIdentityUpgrade,
  CODEX_GATE_IDENTITY_UPGRADE_MAX_LAG_MS,
};
