const { isCodexQuestionGateEvent, codexHookHintFloorMs } = require('./codex_hook_store');
const { isCodexDesktopCloudBinding } = require('./codex_desktop_cloud_watch');
const { bindingAcceptsEvidence } = require('./hook_host_scope');
const { rememberCodexAnsweredGate, stampCodexDoneTurn } = require('./watch_tracker');
const { isCodexHoldV2 } = require('./codex_tracker');

function normalizeSessionId(id) {
  if (typeof id !== 'string') return '';
  return id.trim();
}

function normalizeTranscriptPath(value) {
  if (typeof value !== 'string') return '';
  return value.trim();
}

// The snapshot's machine for push matching: remote_host (host as a fallback for older shapes).
// Codex's own `source` field is its session origin, never a machine, so it is not consulted.
function snapshotHostEvidence(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return {};
  const remoteHost =
    (typeof snapshot.remote_host === 'string' && snapshot.remote_host.trim()) ||
    (typeof snapshot.host === 'string' && snapshot.host.trim()) ||
    '';
  return { remote_host: remoteHost };
}

function codexWatchMatchesSnapshot(watchTracking, snapshot) {
  if (!watchTracking || watchTracking.kind !== 'ide_agent' || watchTracking.provider !== 'codex') {
    return false;
  }
  // A Codex Desktop Cloud thread runs on a remote host: a local/SSH hook with the same id is not it.
  if (isCodexDesktopCloudBinding(watchTracking)) return false;
  // Same machine only. This used to reject only when BOTH sides named a host, so a local watch
  // accepted an ssh host's Stop (and an ssh watch an unstamped one) whenever the ids were equal.
  if (!bindingAcceptsEvidence(watchTracking, snapshotHostEvidence(snapshot))) return false;

  const targetTranscript = normalizeTranscriptPath(snapshot.transcript_path);
  const targetSessionId = normalizeSessionId(snapshot.session_id);
  const watchTranscript = normalizeTranscriptPath(watchTracking.transcript_path);
  const watchSessionId = normalizeSessionId(watchTracking.session_id);
  const transcriptMatch = targetTranscript && watchTranscript && targetTranscript === watchTranscript;
  const sessionMatch = targetSessionId && watchSessionId && targetSessionId === watchSessionId;
  return !!(transcriptMatch || sessionMatch);
}

// THE ONE RULE for which hook moves a paused Codex gate back to Working. Both the live push path
// (shouldResumePausedCodexWatch below, every Codex route: CLI and Desktop, local and SSH, root and
// sub-agent gates all post to the one hook endpoint) and replay's model of that path
// (lib/signal_replay.js getCodexHookActivityHint) ask this, so the grade and the product cannot
// disagree about it again. The caller checks the binding (codexWatchMatchesSnapshot) and that the
// hook came after the pause.
//
// Resumes on:
//   - PostToolUse: a tool returned, the gated tool after its approval or a question's answer landing;
//   - a PreToolUse naming a DIFFERENT call than the gate, on a pause that knows the gate's call in the
//     hooks' own id namespace. Only a PermissionRequest-driven pause does: its id is forward-filled
//     from the gated call's own PreToolUse. Chained gates (concurrent sub-agents gating in turn)
//     resume on the next gate's own PreToolUse and re-pause on its PermissionRequest.
// Never on:
//   - the gate's OWN PreToolUse. A transcript-first pause (the poller read the escalated call in the
//     rollout before the hooks arrived) names the gate by its ROLLOUT id, which need not be the id the
//     hooks carry (codex CLI 0.150.1, and CLI and Desktop 0.169: `call_<hex>` in the rollout,
//     `exec-<uuid>` on the hooks), so it cannot tell the gated call's own PreToolUse from another
//     call's: every PreToolUse waits for the tool to return, the approval-answer row or the rollout's
//     own progress. om-perm-desk-01 (Codex Desktop 26.1111.21308, core 0.169.0-alpha.11.1,
//     2026-11-16) is the shape: the gated command's own PreToolUse landed 1.05 s after a
//     transcript-first pause and served Working for about 7 s, until its PermissionRequest re-paused
//     the row, inside an open gate (hold-v2: Blocked while any agent waits on the user);
//   - any other hook through THIS rule. SubagentStart and SubagentStop say nothing about the gated call.
//     A new turn still resumes: UserPromptSubmit and SessionStart re-arm the gate pause's completed copy
//     of the watch through applyCodexHookResume (as on the base), and the poller's rollout read is the
//     backstop (lane review, 2026-11-17).
function codexHookResumesPausedGate(watchTracking, snapshot) {
  if (!watchTracking || !snapshot || snapshot.generating !== true || snapshot.completion_hint) return false;
  if (snapshot.event_name === 'PostToolUse') return true;
  if (snapshot.event_name !== 'PreToolUse' || watchTracking.clear_event_name !== 'PermissionRequest') return false;
  return !!watchTracking.clear_tool_use_id && !!snapshot.tool_use_id
    && snapshot.tool_use_id !== watchTracking.clear_tool_use_id;
}

function shouldResumePausedCodexWatch(task, watchTracking, snapshot) {
  if (!task || (task.status !== 'todo' && task.status !== 'done') || !task.watch_finished?.needs_input) return false;
  // Resume either gate kind: a permission gate or a question (request_user_input) gate. The OFF edge
  // for a question is the PostToolUse landing (generating=true), the same resume signal as permission.
  if (!watchTracking || (watchTracking.clear_gate !== 'permission' && watchTracking.clear_gate !== 'question')) return false;
  if (!codexHookResumesPausedGate(watchTracking, snapshot)) return false;
  if (!codexWatchMatchesSnapshot(watchTracking, snapshot)) return false;

  const pausedAtMs = Date.parse(task.watch_finished.paused_at || watchTracking.clear_signal_at || '') || 0;
  const snapMs = Date.parse(snapshot.updated_at || '') || 0;
  return !!snapMs && (!pausedAtMs || snapMs > pausedAtMs);
}

/**
 * Clear waiting Codex ide_agent watches when a hook snapshot has completion_hint
 * (Stop or PermissionRequest).
 * Mirrors getCompletionHintForTracking matching rules (session/transcript, linked_at, host).
 */
function applyCodexHookCompletion(getState, onEachTask, snapshot, options = {}) {
  if (!snapshot) return 0;
  // The hint's own instant: a Stop carried onto a later event (SubagentStop, a reopen echo) must
  // not settle a watch linked after that Stop.
  const hintMs = Date.parse(snapshot.completion_hint_at || snapshot.updated_at || '') || 0;
  let completedCount = 0;
  for (const project of getState().projects || []) {
    for (const task of project.tasks || []) {
      // 'done' = checked: a paused needs-input watch resumes on a checked task too.
      if ((task.status === 'todo' || task.status === 'done') && task.watch_finished?.needs_input && task.paused_watch_tracking) {
        const wt = task.paused_watch_tracking;
        if (shouldResumePausedCodexWatch(task, wt, snapshot)) {
          if (typeof options.resumeTask === 'function') {
            // Bank the gate this hook-pushed resume moves past, exactly like the poller's own resume
            // does (watch_tracker rememberCodexAnsweredGate). The answered tool's PostToolUse reaches
            // the server before the rollout writes the gate's *_output, so without the bank the next
            // poll re-read the stale rollout as the same open gate and re-paused the working watch
            // (local capture D04c: blocked again after gate_answered, then a false Done before the Stop).
            rememberCodexAnsweredGate(wt);
            options.resumeTask(task, wt);
            completedCount += 1;
          }
          continue;
        }
      }
      if (!snapshot.completion_hint) continue;
      if (task.status !== 'waiting' && task.status !== 'done') continue; // done = checked; its live watch keeps running
      const wt = task.watch_tracking;
      if (!wt) continue;
      const linkedAtMs = codexHookHintFloorMs(wt); // linked_at, or an SSH re-arm's local hint floor
      if (linkedAtMs && hintMs && hintMs <= linkedAtMs) continue;
      if (!codexWatchMatchesSnapshot(wt, snapshot)) continue;
      // PermissionRequest = stopped on a permission gate; a request_user_input PreToolUse = stopped on
      // a question gate; Stop = finished. Tag the watcher so it flips to "needs input" (with the gate
      // kind) vs "done". (The event_name guard in isCodexQuestionGateEvent keeps a later Stop — which
      // carries the request_user_input tool_name forward on the row — from being mistaken for a gate.)
      if (snapshot.event_name === 'PermissionRequest') {
        wt.clear_gate = 'permission';
        wt.clear_reason = 'permission_pending';
        // Record the gate's IDENTITY, not merely that a gate is open. The snapshot carries the gated
        // tool's id (forward-filled from the opening PreToolUse), and that id is byte-identical to
        // the approval row the codex core logs when the user ANSWERS — the only signal that fires at
        // the click rather than at the approved command's finish. Without it the approval-answer
        // resume has nothing to match on and every gate waits for PostToolUse.
        //
        // Parity-restoring on its own merits: replay's resume ALREADY assumes a hook-driven pause
        // carries clear_tool_use_id (it uses it to tell a chained gate's PreToolUse from the paused
        // gate's own), and until now only the POLLER pause path set it — the live push path, which
        // is the one that actually fires first, set nothing.
        if (snapshot.tool_use_id) wt.clear_tool_use_id = snapshot.tool_use_id;
        if (snapshot.session_id) wt.clear_session_id = snapshot.session_id;
        wt.clear_event_name = 'PermissionRequest';
      } else if (isCodexQuestionGateEvent(snapshot.event_name, snapshot.tool_name, snapshot.agent_id)) {
        wt.clear_gate = 'question';
        wt.clear_reason = 'question_pending';
      } else if (typeof options.holdDoneForSubagents === 'function' && options.holdDoneForSubagents(snapshot)) {
        // A done-clear (parent Stop) while a sub-agent of this session is still working: defer to
        // the watch poller, which releases at the sub-agent's completion notification (or the quiet
        // backstop). Gate clears above are never held — a sub-agent's gate must surface immediately.
        continue;
      } else if (typeof options.holdDoneForHeartbeat === 'function' && options.holdDoneForHeartbeat(snapshot)) {
        // A done-clear while an ACTIVE near-future self-scheduled heartbeat is pending: the agent
        // yielded to its own wakeup, it did not finish. Defer to the watch poller — the wake's
        // UserPromptSubmit consumes the heartbeat (and re-arms via applyCodexHookResume if a
        // clear slipped through), and the DTSTART + grace bound releases if the wake never comes.
        continue;
      } else if (typeof options.holdDoneForBackground === 'function' && options.holdDoneForBackground(snapshot, task, wt)) {
        // hold-v2 P2: background jobs of this thread still run at the Stop — defer to the watch poller,
        // which holds Working for the settle window from this Stop, then serves Done beside the census
        // (watch_tracker codexBackgroundStopHoldActive).
        continue;
      }
      // A pushed Done names its own finished turn for the SSH completed-watch re-arm (final delta
      // review NEW-1); a gate pause names none.
      if (!wt.clear_gate) stampCodexDoneTurn(wt, snapshot.turn_id);
      onEachTask(task);
      completedCount += 1;
    }
  }
  return completedCount;
}

// hold-v2 (docs/MAINTENANCE.md "Hold policy"): a worker's SubagentStop carries the parent's earlier Stop hint
// (codex_hook_store completionHintFromEvent), so the push path would serve Done at the worker's end. Under hold-v2 the
// watch poller owns that release: it counts the 15 s background settle from the last sub-agent's end and serves
// Cancelled when a stop ended the sub-agents the row was waiting on (watch_tracker codexHeldSubagentsEnd). A fresh Stop
// is still settled on the push path. The live server passes this beside holdDoneForSubagents.
function codexCarriedSubagentEndDeferred(snapshot, holdPolicy) {
  return isCodexHoldV2(holdPolicy) && !!snapshot && snapshot.event_name === 'SubagentStop';
}

function applyCodexHookResume(getState, onResumeTask, snapshot) {
  if (!snapshot || !snapshot.generating) return 0;
  let resumedCount = 0;
  for (const project of getState().projects || []) {
    for (const task of project.tasks || []) {
      if (task.status === 'waiting') continue;
      const wt = task.completed_watch_tracking;
      if (!wt || wt.kind !== 'ide_agent' || wt.provider !== 'codex') continue;
      if (!codexWatchMatchesSnapshot(wt, snapshot)) continue;
      onResumeTask(task, wt);
      resumedCount += 1;
    }
  }
  return resumedCount;
}

module.exports = {
  applyCodexHookCompletion,
  codexCarriedSubagentEndDeferred,
  codexHookResumesPausedGate,
  shouldResumePausedCodexWatch,
  applyCodexHookResume,
  codexWatchMatchesSnapshot,
};
