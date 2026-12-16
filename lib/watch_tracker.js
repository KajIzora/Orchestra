const { isClaudeCoworkHookTracking, SOURCE: COWORK_HOOK_SOURCE } = require('./claude_cowork_hook_tracker');
const { isClaudeHubTracking, SOURCE: CLAUDE_HUB_SOURCE } = require('./claude_hub_tracker');
const { isDeepStrictEqual } = require('node:util');
const { agyDataRootKindFromPath } = require('./agy_frontend');
const { isBrowserCode, SOURCE_FRESH_MS: CODE_SOURCE_FRESH_MS } = require('./browser_code');
const { assertValidRemoteSource } = require('./remote_cursor_tracker');
const DEFAULT_POLL_MS = 2_000;
const {
  isLocalPidAlive,
  readLocalDockerLogs,
  assertValidDockerContainerName,
  normalizeLogContainsPatterns,
  dockerLogsMatchAnyPattern,
} = require('./process_tracker');
const {
  defaultNotificationTracking,
  normalizeNotificationTracking,
  findMatchingProviderNotification,
} = require('./notification_center');
const { normalizeBrowserChatTracking, shouldCompleteBrowserChatWatch } = require('./browser_chat');
const { keepBrowserChatLink } = require('./browser_chat_link');
const { isBrowserCowork, isCoworkSessionId } = require('./browser_cowork');
const { isBrowserDesign, parseDesignIdentity } = require('./browser_design');
// Codex Desktop Cloud (P26): its own log+AX reader; every Codex hook/rollout path below refuses it.
const {
  isCodexDesktopCloudBinding,
} = require('./codex_desktop_cloud_watch');
const { isChatGptServerBinding, chatGptServerReadOptions, applyChatGptServerSnapshot } = require('./chatgpt_server_conversation_watch');
const { applyGrokNativeIdentity, isGrokIdentityBinding } = require('./grok_native_identity');
const { GROK_PRODUCER_GONE_SOURCE } = require('./grok_producer_liveness');
const { createPausedTranscriptWatcher } = require('./paused_transcript_watch');
const { desktopCancellationWatch, desktopChildHandbacks, desktopCompletionNeedsCancellationRead,
  desktopChildStopCancellation } = require('./claude_desktop_cancellation');
const {
  isCodexQuestionGateEvent,
  codexSubagentIsOpen,
  codexGateIdentityEvidenceOf,
  codexHookHintFloorMs,
} = require('./codex_hook_store');
// Codex-family hold policy (hold-v2 vs legacy) and the stop settle; codex_hook_store already loads it.
const { isCodexHoldV2, CODEX_STOP_SETTLE_MS } = require('./codex_tracker');
const { codexGateJoinToolUseId, codexGateIdentityUpgrade } = require('./codex_gate_identity');
const { pickCodexWorkChildGate, codexWorkChildGateResumeVerdict } = require('./codex_work_child_gate');
const { isCodexCompletedRearmWatch, codexRearmAnchorMs, codexRearmHintFloorMs } = require('./codex_completed_watch_generation');
let autoContextObserver = null;
function setAutoContextObserver(observer) {
  autoContextObserver = typeof observer === 'function' ? observer : null;
}
function notifyAutoContext(event, task) {
  if (!autoContextObserver) return;
  try { autoContextObserver(event, task); } catch { /* tracking remains authoritative */ }
}

function defaultProcessTracking(pid, processMeta = {}) {
  const iso = new Date().toISOString();
  let completion = null;
  if (processMeta.completion && typeof processMeta.completion === 'object') {
    const mode = processMeta.completion.mode === 'log_contains' ? 'log_contains' : '';
    if (mode === 'log_contains') {
      const patterns = normalizeLogContainsPatterns(processMeta.completion);
      let dockerContainer = '';
      try {
        dockerContainer = assertValidDockerContainerName(processMeta.completion.docker_container);
      } catch {
        dockerContainer = '';
      }
      if (dockerContainer) {
        completion = {
          mode: 'log_contains',
          patterns,
          docker_container: dockerContainer,
        };
      }
    }
  }
  return {
    kind: 'process',
    source: 'local',
    pid,
    pgid: processMeta.pgid || null,
    command: processMeta.command || '',
    cwd: processMeta.cwd || '',
    tty: processMeta.tty || '',
    linked_at: iso,
    // The process's REAL start time (epoch ms, read from ps at link) and the moment the watch saw
    // it gone — the two ends of the pill timer. Distinct from linked_at, which says when Orchestra
    // started looking: a process linked an hour into its life must still show its true age.
    // Null when ps could not be read; the pill then shows no timer rather than a made-up one.
    started_at_ms: Number.isFinite(processMeta.started_at_ms) ? processMeta.started_at_ms : null,
    process_start_token: typeof processMeta.process_start_token === 'string' && processMeta.process_start_token.trim()
      ? processMeta.process_start_token.trim().replace(/\s+/g, ' ') : null,
    ended_at_ms: null,
    last_seen_at: null,
    last_error: null,
    completion,
  };
}

function defaultRemoteProcessTracking(pid, processMeta = {}, remote) {
  const cfg = assertValidRemoteSource(remote);
  return {
    ...defaultProcessTracking(pid, processMeta),
    source: 'ssh',
    host: cfg.host,
    projects_root: cfg.projects_root,
  };
}

function isLocalAgyCliChecklistWatch(wt) {
  return wt?.kind === 'ide_agent' && wt.source === 'local' && !wt.host && !wt.remote_host
    && ['gemini', 'gemini_cli'].includes(wt.provider) && ['cli', 'agy-cli'].includes(wt.surface)
    && agyDataRootKindFromPath(wt.transcript_path) === 'cli';
}

function normalizeWatchTracking(watchTracking, options) {
  if (watchTracking && typeof watchTracking === 'object') {
    if (watchTracking.kind === 'process') {
      // SSH tracking was removed (2026-11-18): a saved remote process watch is dropped, never read locally.
      if (watchTracking.source === 'ssh') return null;
      let completion = null;
      if (watchTracking.completion && typeof watchTracking.completion === 'object') {
        if (watchTracking.completion.mode === 'log_contains') {
          try {
            const dockerContainer = assertValidDockerContainerName(watchTracking.completion.docker_container);
            const patterns = normalizeLogContainsPatterns(watchTracking.completion);
            completion = {
              mode: 'log_contains',
              patterns,
              docker_container: dockerContainer,
            };
          } catch {
            completion = null;
          }
        }
      }
      return {
        ...watchTracking,
        kind: 'process',
        source: watchTracking.source === 'ssh' ? 'ssh' : 'local',
        last_error: watchTracking.last_error || null,
        completion,
      };
    }
    if (watchTracking.kind === 'notification') {
      return normalizeNotificationTracking(watchTracking);
    }
    if (watchTracking.kind === 'browser_chat') {
      return normalizeBrowserChatTracking(watchTracking);
    }
    if (watchTracking.kind === 'ide_agent') {
      if (watchTracking.source_kind === COWORK_HOOK_SOURCE && !isClaudeCoworkHookTracking(watchTracking)) return null;
      if (watchTracking.source_kind === CLAUDE_HUB_SOURCE && !isClaudeHubTracking(watchTracking)) return null;
      if (watchTracking.source_kind === 'claude-code-cloud-native-cache') return null;
      const rawProvider = ['claude', 'claude_cowork', 'codex', 'gemini', 'gemini_cli', 'grok', 'chatgpt_desktop'].includes(watchTracking.provider)
        ? watchTracking.provider
        : '';
      const provider = rawProvider === 'gemini_cli' ? 'gemini' : rawProvider;
      if (!provider) return null;
      const source = watchTracking.source === 'ssh' ? 'ssh' : 'local';
      if (provider === 'claude_cowork' && source === 'ssh') return null;
      // SSH tracking of Antigravity and Grok was removed (2026-11-18): a saved SSH watch is dropped, never read locally.
      if ((provider === 'gemini' || provider === 'grok') && source === 'ssh') return null;
      const session_id = typeof watchTracking.session_id === 'string' ? watchTracking.session_id.trim() : '';
      const transcript_path =
        typeof watchTracking.transcript_path === 'string' ? watchTracking.transcript_path.trim() : '';
      const audit_path = typeof watchTracking.audit_path === 'string' ? watchTracking.audit_path.trim() : '';
      const session_dir = typeof watchTracking.session_dir === 'string' ? watchTracking.session_dir.trim() : '';
      if (!session_id && !transcript_path && !audit_path && !session_dir) return null;
      let remote = null;
      if (source === 'ssh') {
        try {
          remote = assertValidRemoteSource({
            host: watchTracking.host,
            projects_root: watchTracking.projects_root,
          });
        } catch {
          return null;
        }
      }
      const normalized = {
        ...watchTracking,
        kind: 'ide_agent',
        provider,
        source,
        host: remote?.host || null,
        projects_root: remote?.projects_root || null,
        session_id,
        transcript_path,
        audit_path,
        session_dir,
        title: typeof watchTracking.title === 'string' ? watchTracking.title : '',
        workspace_path: typeof watchTracking.workspace_path === 'string' ? watchTracking.workspace_path : '',
        model: typeof watchTracking.model === 'string' ? watchTracking.model : '',
        last_user_preview: typeof watchTracking.last_user_preview === 'string' ? watchTracking.last_user_preview : '',
        state_location: typeof watchTracking.state_location === 'string' ? watchTracking.state_location : '',
        log_path: typeof watchTracking.log_path === 'string' ? watchTracking.log_path : '',
        log_request_id: typeof watchTracking.log_request_id === 'string' ? watchTracking.log_request_id : '',
        log_started_at: typeof watchTracking.log_started_at === 'string' ? watchTracking.log_started_at : '',
        log_done_at: typeof watchTracking.log_done_at === 'string' ? watchTracking.log_done_at : '',
        linked_at: watchTracking.linked_at || new Date().toISOString(),
        completion_hint_at: watchTracking.completion_hint_at || null,
        last_seen_at: watchTracking.last_seen_at || null,
        last_error: watchTracking.last_error || null,
      };
      if (options?.keepCanonicalAgyCli && isLocalAgyCliChecklistWatch(normalized))
        return keepCanonicalWatch(watchTracking, normalized);
      return normalized;
    }
  }
  return null;
}

// Claude hook attention reasons that mean "stopped, waiting on you" vs a plain finish.
function isPermissionAttentionReason(reason) {
  return reason === 'permission_request' || reason === 'permission_prompt';
}

// CROSS-CHANNEL ANSWER LEDGER (codex) — the rollout is the LAST channel to learn a gate was
// answered. The hook (PostToolUse) and the codex approval log both fire at the click, while the
// rollout only records the gated `custom_tool_call`'s matching `custom_tool_call_output` when the
// approved command FINISHES — measured ~2.5 s later on
// signal-lab/codex/2026-09-05T04-11-12-856Z/lab/row_2 gate 3. In that gap the transcript scan still
// reads "gated" and re-paused an already-answered gate, so the row flickered
// needs_input -> working -> needs_input -> working and the replay recorded a whole PHANTOM gate
// (two of that run's eight failures: an extra needs-input at 418067 ms and an extra continue at
// 425829 ms, neither with any ground-truth counterpart).
//
// codex_tracker.js already fixes this class for the case where the output is present in the SAME
// snapshot (the wb-v7 oscillation, its comment on the *_output branch). This is the same idea for
// the case where the answer arrived on ANOTHER channel and the rollout has not caught up: remember
// the ROLLOUT-namespace id of each gate this watch has already been resumed past, and refuse to
// re-open it. The ledger is bounded, and an id is only ever added once its gate has been answered,
// so a gate still opens the FIRST time on exactly the evidence it always did.
const CODEX_ANSWERED_GATE_LEDGER_MAX = 8;

function rememberCodexAnsweredGate(watchTracking) {
  if (!watchTracking) return;
  const scanId = typeof watchTracking.codex_gate_scan_call_id === 'string'
    ? watchTracking.codex_gate_scan_call_id.trim()
    : '';
  watchTracking.codex_gate_scan_call_id = '';
  if (!scanId) return;
  const prev = Array.isArray(watchTracking.codex_answered_gate_call_ids)
    ? watchTracking.codex_answered_gate_call_ids.filter((id) => typeof id === 'string' && id && id !== scanId)
    : [];
  prev.push(scanId);
  watchTracking.codex_answered_gate_call_ids = prev.slice(-CODEX_ANSWERED_GATE_LEDGER_MAX);
}

// How many codex gates are open on the SAME session right now. The hook store forward-fills ONE
// tool id per session, so with two gates open on it that id cannot be attributed to either — the
// late re-stamp then declines (ambiguity is silence, the same rule the scan's own reportGateCallId
// applies). Counted over the live board rather than assumed, because two tasks really can be bound
// to one codex session.
function countOpenCodexGatesForSession(state, pwt) {
  const session = typeof pwt?.session_id === 'string' ? pwt.session_id.trim() : '';
  const transcript = typeof pwt?.transcript_path === 'string' ? pwt.transcript_path.trim() : '';
  if (!session && !transcript) return 1;
  let count = 0;
  for (const project of state?.projects || []) {
    for (const t of project?.tasks || []) {
      const other = t && t.paused_watch_tracking;
      if (!other || other.provider !== 'codex' || !other.clear_gate) continue;
      const otherSession = typeof other.session_id === 'string' ? other.session_id.trim() : '';
      const otherTranscript = typeof other.transcript_path === 'string' ? other.transcript_path.trim() : '';
      if ((session && otherSession && session === otherSession)
        || (transcript && otherTranscript && transcript === otherTranscript)) count += 1;
    }
  }
  return count || 1;
}

function isCodexGateAlreadyAnswered(watchTracking, scanCallId) {
  const id = typeof scanCallId === 'string' ? scanCallId.trim() : '';
  if (!id || !watchTracking) return false;
  const ledger = watchTracking.codex_answered_gate_call_ids;
  return Array.isArray(ledger) && ledger.includes(id);
}

// WORK SUB-AGENT GATE HANDOFF (GF-W20, 2026-10-23). The child gate this watch is paused on has been
// answered, but another child's escalation was already waiting when that answer landed
// (codexWorkChildGatesFromText `waiting_at_answer`, measured on the rollouts' own record clocks).
// The task never stopped needing input, so resuming here flipped the board to Working for one poll
// before the completion branch paused on the sibling (GF-W20 live: Working at +79032 ms, Needs input
// again at +81068 ms, while the feed listed the sibling blocked). Instead, the pause moves to that
// sibling exactly as the completion branch would have paused on it, and the answered gate's rollout
// id goes into the ledger as a resume would put it. A sibling that opened after the answer is not
// listed, so a later gate still resumes and re-pauses. Returns whether the pause moved.
function handOffCodexWorkChildGate(watchTracking, gates, nowIso) {
  const waiting = Array.isArray(gates?.waiting_at_answer) ? gates.waiting_at_answer : [];
  const next = pickCodexWorkChildGate({ open: waiting }, (id) => isCodexGateAlreadyAnswered(watchTracking, id));
  if (!next || !next.call_id) return false;
  rememberCodexAnsweredGate(watchTracking);
  watchTracking.codex_gate_scan_call_id = next.call_id;
  watchTracking.codex_child_gate_agent_id = next.agent_id;
  markHumanGateWatchClear(watchTracking, 'permission', { tool_use_id: next.call_id }, nowIso);
  return true;
}

function markHumanGateWatchClear(watchTracking, gate, hint, nowIso) {
  if (!watchTracking || !gate) return;
  watchTracking.clear_reason = gate === 'question' ? 'question_pending' : 'permission_pending';
  watchTracking.clear_gate = gate;
  watchTracking.clear_signal_at = hint?.updated_at || nowIso;
  watchTracking.clear_event_name = hint?.event_name || '';
  // Bind the pause to the exact conversation that owns the gate. A sibling child can resolve while
  // the parent (or another child) remains pending; its resolution must not resume this pause.
  watchTracking.clear_session_id = typeof hint?.session_id === 'string' ? hint.session_id : '';
  // The gated tool's id (hook-driven pauses only). Lets a later PreToolUse for a DIFFERENT tool
  // count as post-pause work (chained gates from concurrent sub-agents) without the gate's own
  // PreToolUse ever reading as a resume.
  watchTracking.clear_tool_use_id = hint?.tool_use_id || '';
}

// agy-cli, overlapping gates (child-originated-permission run-02, 2026-11-24): the pause's own gate was answered while
// another agent of the tree still waits on the user. The row stays Blocked (hold policy) and the pause moves to the gate
// actually pending (the oldest, deps.getAgyCliHeldGateHandOff), so the row shows that gate's kind (a question card,
// not the answered permission) and that gate's own close resumes it. paused_at is kept (the row has been Blocked since
// then). Shared by the hook push path (server.js applyGeminiHookCompletion) and the paused-watch poll. Returns true
// when the pause moved.
function handOffAgyCliHeldGate(task, pwt, deps = {}, pausedAtMs = 0) {
  if (!task || !pwt || typeof deps.getAgyCliHeldGateHandOff !== 'function') return false;
  let next = null;
  try { next = deps.getAgyCliHeldGateHandOff(pwt, { pausedAtMs }); } catch { return false; }
  if (!next || !['permission', 'question'].includes(next.gate) || !next.snap) return false;
  markHumanGateWatchClear(pwt, next.gate, next.snap, new Date().toISOString());
  if (task.watch_finished?.needs_input) task.watch_finished = { ...task.watch_finished, gate_kind: reportedGateKind(pwt) };
  return true;
}

// agy-cli, the parent's cancel while a sub-agent of its tree still waits on the user (child-originated-permission run-02,
// 2026-11-24, CLI 1.5.14: after the Escape the child's gated step stayed WAITING in its own database and its prompt stayed
// answerable; /exit later wrote CANCELED to that database only). Hold policy: Blocked while any agent waits, then the real
// end. While a gate of the tree is pending and its step still WAITING (deps.getAgyCliTreeCancelGate), the cancel does not
// end the row: the row stays Blocked on that gate (the moving-pause rule: its kind, its card; paused_at kept) and the
// cancel is remembered on the pause (agy_tree_cancel_at). Once that step has left WAITING: the gate's own close after the
// cancel (a grant, a denial, an answer) lets the resolution resume the row (Working: the child works on); otherwise (the
// CLI cancelled the step, or the child ended) the remembered cancel ends the row Cancelled. Shared by the paused-watch
// poll (finishPausedGeminiWatchIfTerminal) and the hook push path (server.js applyGeminiHookCompletion). Returns
// { hold, changed }: hold = do not cancel now; changed = the pause moved or the cancel was remembered.
function holdAgyCliTreeCancel(task, pwt, cancelHint, deps = {}) {
  const none = { hold: false, changed: false };
  if (!task || !pwt || !cancelHint || typeof deps.getAgyCliTreeCancelGate !== 'function') return none;
  const cancelAt = cancelHint.cancel_hint_at || cancelHint.updated_at || '';
  const held = !!cancelAt && pwt.agy_tree_cancel_at === cancelAt;
  let read = null;
  try { read = deps.getAgyCliTreeCancelGate(pwt, cancelHint, { held }); } catch { return held ? { hold: true, changed: false } : none; }
  if (!read) return none;
  const next = read.waiting;
  if (next) {
    let changed = false;
    if (!held) { pwt.agy_tree_cancel_at = cancelAt; changed = true; }
    // The held gate's conversation and steps: the child's database decides once the hook store has forgotten it.
    const steps = [next.snap?.agy_pending_pre_tool_step, next.snap?.agy_permission_request_step, next.snap?.agy_inflight_tool_step]
      .filter((v) => Number.isSafeInteger(v) && v >= 0);
    const gate = { session_id: String(next.snap?.session_id || '').trim().toLowerCase(), steps: [...new Set(steps)], gate: next.gate };
    if (!next.forgotten && gate.session_id && JSON.stringify(pwt.agy_tree_cancel_gate) !== JSON.stringify(gate)) { pwt.agy_tree_cancel_gate = gate; changed = true; }
    const sid = (v) => String(v || '').trim().toLowerCase();
    if (['permission', 'question'].includes(next.gate) && next.snap
      && !(pwt.clear_gate === next.gate && sid(pwt.clear_session_id) === sid(next.snap.session_id))) {
      markHumanGateWatchClear(pwt, next.gate, next.snap, new Date().toISOString());
      if (task.watch_finished?.needs_input) task.watch_finished = { ...task.watch_finished, gate_kind: reportedGateKind(pwt) };
      changed = true;
    }
    return { hold: true, changed };
  }
  if (held && read.resolved) return { hold: true, changed: false };
  return none;
}

// agy-cli: a gate resolution whose own conversation's record carries a cancel (the Escape that closed the prompt, or an
// answer the user cancelled before Orchestra saw it) is not a resume: the cancel decides the row. Without this the
// resume moved the link time past the cancel and the row stayed Working (an Escape at the parent's own permission prompt,
// on the push path and the poll path, since 2026-08-13). A cancel the conversation itself withdraws (a fresh generation
// clears cancel_hint) lets the resolution resume as before.
function isAgyCliWatch(wt) {
  return wt?.provider === 'gemini_cli' || /(?:^|[\\/])antigravity-cli(?:[\\/])/.test(String(wt?.transcript_path || ''));
}
function agyCliResolutionUnderCancel(wt, snap) {
  return isAgyCliWatch(wt) && snap?.cancel_hint === true;
}

// agy-cli: the hook store copies permission_resolved_at / question_resolved_at onto every later row of a conversation and
// never clears them, so every later snapshot of a conversation that once answered a gate reads as a gate resolution. The
// push path skipped those as resolutions: a fully idle Stop after the parent's own answered gates waited for the poller's
// 6 s quiet window (child-originated-permission runs 03-06, Done 6.8-8.2 s after the Stop). A snapshot's resolution is
// its own only when its stamp is this event's instant; otherwise it is carried over.
function agyCliCarriedResolution(wt, snap) {
  if (!isAgyCliWatch(wt) || !snap) return false;
  const atMs = Date.parse(snap.updated_at || '');
  if (!Number.isFinite(atMs)) return false;
  return !['permission_resolved_at', 'question_resolved_at'].some((f) => Date.parse(snap[f] || '') === atMs);
}

function holdAgyCliWorkingTreeCancel(wt, hint, deps = {}) {
  const none = { hold: false, changed: false };
  const at = hint?.cancel_hint_at || hint?.updated_at || '';
  if (!at || typeof deps.getAgyCliCancelTreeActivity !== 'function') return none;
  const activity = deps.getAgyCliCancelTreeActivity(wt, hint);
  if (!activity || activity.state === 'ended') return none;
  const changed = wt.agy_tree_cancel_at !== at
    || JSON.stringify(wt.agy_tree_cancel_children) !== JSON.stringify(activity.children)
    || (wt.agy_child_source_state === 'unavailable') !== (activity.state === 'unknown');
  wt.agy_tree_cancel_at = at;
  wt.agy_tree_cancel_children = activity.children;
  if (activity.state === 'unknown') wt.agy_child_source_state = 'unavailable';
  else delete wt.agy_child_source_state;
  return { hold: true, changed };
}

// agy-cli: a watch the gate's close resumed past a parent cancel it held (holdAgyCliTreeCancel) ends Cancelled, not Done,
// unless the parent took a turn of its own after that cancel (hold policy, Cancellation: a sub-agent the app keeps
// running after the Stop holds Working until it ends, then Cancelled; one that hands back into a new parent turn keeps
// Working during that turn, then Done). Called at each Done of the active agy watch; the mark is used once.
function forgetAgyCliTreeCancel(wt) {
  delete wt.agy_tree_cancel_at;
  delete wt.agy_tree_cancel_gate;
  delete wt.agy_tree_cancel_children;
  delete wt.agy_child_source_state;
}

function settleAgyCliTreeCancel(wt, deps = {}) {
  const at = wt?.agy_tree_cancel_at;
  if (!at) return;
  forgetAgyCliTreeCancel(wt);
  let turned = true;
  try { if (typeof deps.agyCliParentTurnSince === 'function') turned = deps.agyCliParentTurnSince(wt, at) !== false; } catch { turned = true; }
  if (!turned) markCancelledWatchClear(wt);
}

// A grok producer-gone release (lib/grok_producer_liveness.js): the cancel names its source and the
// last events.jsonl record it saw, so the completed-watch pass can re-arm the binding on ANY later
// record (a restarted `grok -r`, or a holder the checks missed). The D20 fresh-start re-arm and the
// sub-agent 30-min stale cancel (which carries no source) are unchanged.
function markGrokProducerGoneClear(watchTracking, producerGone) {
  if (!watchTracking || !producerGone || watchTracking.provider !== 'grok') return;
  watchTracking.clear_cancel_source = GROK_PRODUCER_GONE_SOURCE;
  watchTracking.producer_gone = { kind: producerGone.kind || '', checks: producerGone.checks || 0,
    first_check_at: Number.isFinite(producerGone.first_check_ms) ? new Date(producerGone.first_check_ms).toISOString() : '',
    last_check_at: Number.isFinite(producerGone.last_check_ms) ? new Date(producerGone.last_check_ms).toISOString() : '',
    last_record_at: producerGone.last_record_at || '' };
}

// The agent's turn was cancelled/aborted/interrupted (not a real finish). The watch
// clears straight back to "monitor" — no green "done", no amber "needs input".
// `clearedAtIso` stamps WHEN the cancel was cleared, because the hookless file-poll re-arm (D20)
// needs an anchor to compare a later generation start against: only a start strictly after this
// instant is a fresh turn rather than the cancelled turn's own trailing state. Callers that run
// under an injected clock MUST pass their own `nowIso` — a replay drives virtual time, and a stamp
// taken from the real wall clock could never be compared against it.
function markCancelledWatchClear(watchTracking, clearedAtIso) {
  if (!watchTracking) return;
  watchTracking.clear_cancelled = true;
  watchTracking.clear_cancelled_at = clearedAtIso || new Date().toISOString();
  watchTracking.clear_reason = 'cancelled';
  watchTracking.clear_gate = null;
}

// A "permission" gate is honest ONLY when the provider cannot fold a question into the same
// permission-shaped signal. Cowork records AskUserQuestion and tool-permission BOTH under the
// `permission_request` audit subtype, but the record's `tool_name` distinguishes them, and the
// tracker now classifies by it (claude_cowork_tracker.coworkPermissionRequestGateKind →
// coworkTurnCompletedSince → clear_gate 'question'|'permission'). So a cowork "permission" clear is
// now a REAL tool-permission (an AskUserQuestion clears as 'question') and is trusted — cowork is
// dropped from this fold (Lane D un-fold; gate-distinguishability-matrix.json cowork ⇒
// distinguishable). Browser/terminal still have NO gate content, so their "permission" can't be
// trusted → `unknown`. A "question" clear is always trustworthy (only ever set on positive
// question evidence).
function gateKindReportUntrustworthy(watchTracking) {
  const wt = watchTracking || {};
  if (wt.kind !== 'browser_chat') return false;
  return true;
}

// Classify a claude completion hint/snapshot into the internal gate kind. The gated tool's name
// is the discriminator: AskUserQuestion is a question gate (a questions[] payload), everything
// else is a permission gate; attention_reason stays 'permission_request' for BOTH so all
// gate-detection/re-arm logic is untouched — only the reported kind splits.
// SINGLE source of truth for BOTH claude gate-detection paths: the watch poll
// (shouldCompleteIdeAgentWatch below) and the hook-ingest push path (server.js
// applyClaudeHookCompletion). The push path used to hardcode 'permission' and — firing first, at
// PermissionRequest ingest — latched the wrong kind for AskUserQuestion, so
// /api/state watch_finished.gate_kind said 'permission' while the feed said 'question'
// (Phase-3 claude-code findings1 F2, reproduced over ssh).
function claudeGateKindFromHint(hint) {
  return hint && hint.gate_tool_name === 'AskUserQuestion' ? 'question' : 'permission';
}

// Map the internal gate (`wt.clear_gate`) to the gate kind Orchestra REPORTS on watch_finished:
//   'permission' | 'question' | 'unknown' | '' (no gate). Single source of truth shared by
// finishedMarker (the served value) and the lab's Orchestra-state readers (signal_replay /
// orchestra_live_poller) so "what Orchestra reports" is defined in exactly one place.
function reportedGateKind(watchTracking) {
  const gate = watchTracking && watchTracking.clear_gate;
  if (gate === 'question') return 'question';
  if (gate === 'permission') return gateKindReportUntrustworthy(watchTracking) ? 'unknown' : 'permission';
  return '';
}

// Marker left on a task when an auto-watch completes, so the UI can show the
// green "done" state until the user acknowledges it (clicks the task or the ×).
function finishedMarker(watchTracking, nowMs) {
  const wt = watchTracking || {};
  const needsInput = !!wt.clear_gate;
  // One transition has one observation time, even across a wall-clock millisecond boundary.
  const at = new Date(nowMs === undefined ? Date.now() : nowMs).toISOString();
  return {
    at,
    kind: wt.kind || '',
    provider: wt.provider || '',
    source: wt.source || '',
    host: wt.host || '',
    // True when the agent stopped blocked on you (a question or permission prompt)
    // rather than truly finishing — drives the coral "needs input" pill.
    needs_input: needsInput,
    // Which KIND of needs-input, when we can honestly tell them apart: 'permission' | 'question' |
    // 'unknown'. Additive — a client that ignores it sees today's generic needs-input pill; '' when
    // this is a plain done. See reportedGateKind for the per-provider honesty policy.
    gate_kind: needsInput ? reportedGateKind(wt) : '',
    // The SITE a permission gate is about, when one is known (Claude in Chrome's site card, P14:
    // "Allow Claude to use <host>"). CONDITIONAL on purpose — the key is absent unless there is a
    // site — so every payload that never had one is byte-identical to what it was, including every
    // banked recording replay grades.
    ...(needsInput && wt.native_gate_site ? { gate_site: wt.native_gate_site } : {}),
    // When it paused, used as the loop-guard cutoff for resume detection.
    paused_at: needsInput ? at : '',
  };
}

// Record a completed watch on a task. "Done" (no gate) discards the watcher;
// "needs input" (gate set) retains it in paused_watch_tracking so the resume poll
// can re-arm tracking once the agent starts generating again.
function recordWatchFinished(task, wt, nowMs) {
  const acknowledgeQuestionPause = prepareCodexQuestionRecordingPause(task, wt);
  // Cancelled turn → straight back to "monitor": no done marker, no paused watcher. The
  // tracking BINDING is retained (completed_watch_tracking, marked clear_cancelled) so a fresh
  // generation under the same conversation can re-arm cancelled→working — without it a cancel
  // that turns out to be an agy suspend/reschedule (or a user resuming a cancelled thread) is
  // structurally impossible to re-track (the 2026-07-06 background-checkin false-cancel proof).
  // WHO performs that cancelled→working re-arm: for claude/codex/cursor/gemini it is the HOOK push
  // paths (server.js applyClaude/Codex/Cursor/GeminiHookResume read completed_watch_tracking
  // regardless of clear_cancelled), and for the hookless claude_cowork/grok it is the guarded
  // file-poll pass below, which re-arms only on a generation start strictly after the cancel's own
  // clear_cancelled_at stamp. The stamp rides along here because the cancel branch retains the
  // whole binding. This supersedes the CancelledState campaign's Night-2 disposition (the two
  // hookless providers used to have no auto re-arm at all): owner decision D20, 2026-09-04 —
  // docs/Rules/grading-decisions.md D20, docs/DesignDecisions.md 2026-09-04, and the superseded
  // text in docs/Campaigns/Archive/CancelledState/StateContract.md.
  if (wt && wt.clear_cancelled) {
    task.watch_finished = null;
    task.paused_watch_tracking = null;
    task.completed_watch_tracking = { ...wt };
    notifyAutoContext('cancelled', task);
    return;
  }
  task.watch_finished = finishedMarker(wt, nowMs);
  task.paused_watch_tracking = wt && wt.clear_gate ? wt : null;
  // The local CLI's completed watch still owns the same native USER and checklist.
  const retainsAgyCliWatch = isLocalAgyCliChecklistWatch(wt) && !wt.clear_gate;
  task.completed_watch_tracking = retainsAgyCliWatch ? wt : wt ? { ...wt } : null;
  require('./claude_cli310_child_metadata').carryQuestionResume(task, wt, task.completed_watch_tracking, 'completed');
  if (acknowledgeQuestionPause) acknowledgeQuestionPause(task.watch_finished, task.completed_watch_tracking);
  notifyAutoContext('finished', task);
}

// True when an active-generation result represents a *new* burst of generation that
// started after the watch paused (the loop-guard against re-detecting the stale signal).
/**
 * A Codex parent binding the completed-watch reader re-arms: local CLI/Desktop/plugin/ChatGPT for
 * Chrome (surface '' defers to the rollout header), or SSH CLI/Desktop/plugin (read through the
 * server's background remote read). The reader's own predicate, so the poller never asks it about a
 * binding it would refuse, and a surface added there is re-armed here with no second list to update.
 */
function codexCompletedRearmBinding(wt) {
  return isCodexCompletedRearmWatch(wt);
}

// A Grok generation read that is waiting on the user (inactive 'awaiting_user_input') in a turn that started strictly
// after `afterMs` (the newest turn_started on its own clock, lib/grok_session_tracker.js last_turn_started_at).
function grokTurnAwaitingUserAfter(gen, afterMs) {
  if (!gen || gen.generating !== false || gen.inactive_reason !== 'awaiting_user_input' || !(afterMs > 0)) return false;
  return (Date.parse(gen.last_turn_started_at || '') || 0) > afterMs;
}

function generatedAfter(gen, pausedAtMs) {
  if (!gen || gen.generating !== true) return false;
  const ts =
    Date.parse(gen.start_signal_at || gen.last_activity_at || gen.updated_at || '') || 0;
  return ts > pausedAtMs;
}

// The same question asked of a CANCELLED binding, and deliberately stricter: an EXPLICIT generation
// start is the only evidence accepted. generatedAfter's last_activity_at / updated_at fallbacks are
// honest after a done or a pause (the turn really is over), but after a cancel the file's trailing
// writes are the cancelled turn's OWN tail — falling back to them would re-arm the watch on the
// very turn the user just stopped, which is the false-rearm scar. See the completed-watch pass.
function freshStartAfter(gen, anchorMs) {
  if (!gen || gen.generating !== true) return false;
  return (Date.parse(gen.start_signal_at || '') || 0) > anchorMs;
}

// The producer-gone release's own re-arm (markGrokProducerGoneClear): the session's events.jsonl has
// a record strictly newer than the last record the release saw, unless those records only end that
// turn as cancelled (`grok -r` writes turn_ended "interrupted" for the killed turn: still Cancelled).
// Only a binding that carries that release's source and anchor qualifies; any other cancel keeps
// freshStartAfter alone.
function grokProducerGoneRecordsAfter(wt, gen) {
  if (!wt || wt.provider !== 'grok' || wt.clear_cancel_source !== GROK_PRODUCER_GONE_SOURCE || !gen) return false;
  if (gen.generating !== true && gen.inactive_reason === 'cancelled') return false;
  const anchorMs = Date.parse(wt.producer_gone?.last_record_at || '') || 0;
  return anchorMs > 0 && (Date.parse(gen.last_activity_at || '') || 0) > anchorMs;
}

// Anchor a codex completion check at a fresh native turn's own start, when that start is strictly
// after `afterMs`, so the earlier turn's records are out of scope — the *TurnCompletedSince scans
// (codexTranscriptShouldClearWatch among them) drop ts < linked_at. The completed/cancelled-watch
// re-arm anchors this way, and so does the ChatGPT Work done hold when the parent starts a new turn
// under a held watch (codexWorkChildDoneHoldActive). Returns whether linked_at moved.
// The turn whose end made an SSH Codex watch Done (the Stop hint's turn_id, or the transcript clear's
// terminal turn). The completed-watch re-arm admits its early rounding only when the copy holds that
// very turn's end record (codex_completed_watch_generation codexRearmAnchorMs; delta review N1). Set
// or cleared at every Done, so an id never outlives the Done it describes. Local watches carry it too
// since 2026-10-26 (H25): the native-order re-arm below (codexStartFollowsDoneTurn) needs the finished
// turn on every route, because a goal continuation starts before a Done stamped from the rollout.
function stampCodexDoneTurn(wt, turnId) {
  if (!wt) return;
  const turn = typeof turnId === 'string' ? turnId.trim() : '';
  if (turn) wt.codex_done_turn_id = turn;
  else delete wt.codex_done_turn_id;
}

// The hook-hint floor of an SSH Codex re-arm, or of a native-order re-arm on any route
// (codex_hook_store codexHookHintFloorMs); null = none.
// Never below the re-arm instant itself (delta review N10): an old Stop ingested late, between the
// converted start and the re-arm, is out of scope too.
function setCodexHookHintFloor(wt, floorMs, rearmAtMs = 0) {
  if (Number.isFinite(floorMs) && floorMs > 0) {
    wt.hook_hint_floor_at = new Date(Math.max(floorMs, Number.isFinite(rearmAtMs) ? rearmAtMs : 0)).toISOString();
  } else delete wt.hook_hint_floor_at;
}

// The floor a completed-watch Done re-arm hands setCodexHookHintFloor. An SSH generation: its local floor
// (codexRearmHintFloorMs, HIGH-2). A NATIVE-ORDER re-arm (codexStartFollowsDoneTurn), local too: the Done
// instant, which setCodexHookHintFloor raises to the re-arm instant. Such a re-arm anchors linked_at at the new
// turn's start, BEFORE the Done, while the hook store stamps its hints with this Mac's arrival clock and the
// completion filters take any hint strictly after the floor. Every hint the store took between that start and
// the re-arm belongs to the turn that ended:
//  - the Stop server.js onIdeAgentWatchComplete synthesizes right after recording this very Done. Live H25-C02
//    (codex-cli 0.162.1, hooks at a closed port): stamped 2 ms after a rollout-stamped Done, it ended the
//    re-armed goal continuation 4 s later, with no turn id, about 21 s before its own task_complete;
//  - the finished turn's own Stop, delivered after the new turn started.
// The new turn's end before the re-arm is read from the rollout instead: the transcript scan is anchored
// strictly after the finished turn's end record and names the turn it saw end. A hook that reaches the server
// after the re-arm ends it as usual. A clock-fresh local re-arm keeps linked_at (its start, after the Done).
function codexDoneRearmHintFloorMs(gen, doneAtMs, byNativeOrder) {
  const remoteFloorMs = codexRearmHintFloorMs(gen, doneAtMs);
  if (remoteFloorMs != null) return remoteFloorMs;
  return byNativeOrder ? doneAtMs : null;
}
// The poller's clock (a replay's virtual clock; production passes none: real now).
function rearmNowMs(deps) {
  return typeof deps?.now === 'function' ? deps.now() : Date.now();
}

function anchorWatchAtTurnStart(wt, startSignalAt, afterMs) {
  const startMs = Date.parse(startSignalAt || '') || 0;
  if (!(startMs > afterMs)) return false;
  wt.linked_at = new Date(startMs).toISOString();
  return true;
}

// Anchor a Grok ended-turn re-arm (lib/grok_session_tracker.js ended_turn_wake) at that turn's start, strictly after the
// previous turn's end record, so the completion scan reads that turn's own end as the re-armed watch's finish and never
// the previous one's. The turn may have begun before the Done (c5), so the Done instant is no floor here: a link at the
// re-arm instant would put the turn's end out of scope and leave the row Working.
function anchorGrokEndedTurn(wt, wake) {
  const anchorMs = Math.max(Number(wake?.started_at_ms) || 0, (Number(wake?.previous_end_ms) || 0) + 1);
  if (!(anchorMs > 1)) return false;
  wt.linked_at = new Date(anchorMs).toISOString();
  return true;
}

// The completed-watch re-arm by NATIVE ORDER (codex_completed_watch_generation started_after_done_turn_end): the
// latest parent start is another turn than the one whose end made this Done, written after that turn's own end
// record. It is a new turn even when it started before the Done instant, which a rollout-stamped Done can be: an
// automatic goal continuation starts 0-10 ms after the previous task_complete (H25-C01: a continuation stayed Done for
// its whole turn). An SSH copy must still have been read at or after the Done (as codexRearmAnchorMs requires), so a
// copy older than the Done never re-arms a turn that may have ended since.
function codexStartFollowsDoneTurn(gen, doneAtMs) {
  if (!gen || gen.generating !== true || gen.started_after_done_turn_end !== true) return false;
  if (!Object.hasOwn(gen, 'remote_clock')) return true;
  const clock = gen.remote_clock;
  return !!clock && Number.isFinite(clock.localBeforeMs) && Number.isFinite(doneAtMs) && clock.localBeforeMs >= doneAtMs;
}

// Anchor a native-order re-arm: at the new turn's start, and strictly after the finished turn's own end record, so
// the completion scans (which keep records at or after linked_at) never read that end as the new turn's finish, even
// when both carry the same millisecond. Both instants are the rollout's own clock (an SSH copy's remote clock, as
// anchorWatchAtTurnStart's start is).
function anchorWatchAfterDoneTurnEnd(wt, gen) {
  const startMs = Date.parse(gen?.start_signal_at || '') || 0;
  const endMs = Number(gen?.done_turn_end_ms) || 0;
  const anchorMs = Math.max(startMs, endMs ? endMs + 1 : 0);
  if (!(anchorMs > 0)) return false;
  wt.linked_at = new Date(anchorMs).toISOString();
  return true;
}

// Resume detection for a paused (needs-input) coding-agent watch.
async function shouldResumeIdeAgentWatch(watchTracking, deps = {}, pausedAtMs = 0) {
  if (isCodexDesktopCloudBinding(watchTracking)) return false;
  if (watchTracking?.provider === 'claude_cowork' && watchTracking.execution_mode === 'cloud') return false;
  if (watchTracking?.provider === 'claude' && watchTracking.surface === 'claude-code-desktop-cloud') return false;
  if (!watchTracking || watchTracking.kind !== 'ide_agent') return false;
  if (watchTracking.provider === 'gemini' || watchTracking.provider === 'gemini_cli') {
    if (
      (watchTracking.clear_gate === 'permission' || watchTracking.clear_gate === 'question') &&
      typeof deps.getGeminiGateResolutionHint === 'function'
    ) {
      const resolved = deps.getGeminiGateResolutionHint(watchTracking, {
        gate: watchTracking.clear_gate,
        pausedAtMs,
        gateSessionId: watchTracking.clear_session_id || '',
      });
      if (resolved) return true;
    }
    const hint =
      typeof deps.getGeminiActiveGenerationHint === 'function'
        ? deps.getGeminiActiveGenerationHint(watchTracking)
        : null;
    // A database close can carry generating=true while the CLI's Escape is still being
    // confirmed. Resuming here would advance linked_at past the cancellation.
    if (agyCliResolutionUnderCancel(watchTracking, hint)) return false;
    // A paused watch represents the cascade's generic needs-input state, not just one child gate.
    // The shared Gemini deps suppress a pause-bound resolution while any owned sibling gate remains
    // unresolved and mark that projected fallback explicitly. Hold across either gate kind.
    if (hint && hint.gate_pending) return false;
    // For a gate pause, never resume on stale "generating" while the gate is STILL pending — the
    // in-flight tool that triggered the gate reads as active-after-pause and would otherwise flip the
    // watch needs-input -> working -> needs-input repeatedly during the wait. The gate-resolution
    // hint above is the normal resume path; this active-generation fallback (the safety net for a
    // missed resolution signal) only applies once the gate is no longer pending.
    if (watchTracking.clear_gate === 'permission' && hint && hint.permission_pending) return false;
    if (watchTracking.clear_gate === 'question' && hint && hint.question_pending) return false;
    return generatedAfter(hint, pausedAtMs);
  }
  if (watchTracking.provider === 'claude') {
    // Gate-pause resume is HOOK-driven and gate-precise: the gated tool's PostToolUse (now captured)
    // fires when the permission/question prompt is answered, re-arming the watch at the answer. A fresh
    // UserPromptSubmit (a new prompt) also re-arms.
    if (typeof deps.getClaudeHookActivityHint === 'function') {
      const hookHint = deps.getClaudeHookActivityHint(watchTracking, { pausedAtMs });
      if (generatedAfter(hookHint, pausedAtMs)) return true;
    }
    // Compatibility for historical recordings whose captured hook profile omitted the gate's
    // PostToolUse. The hook store marks only those lifecycles non-authoritative; the same stale-hint
    // predicate used by the active-watch path then permits their recorded transcript advance to
    // resume. Current explicit owners remain fail-closed in that predicate.
    if (
      typeof deps.getClaudeCompletionHint === 'function'
      && typeof deps.isClaudePermissionCompletionHintStale === 'function'
    ) {
      const hint = deps.getClaudeCompletionHint(watchTracking);
      if (hint && await deps.isClaudePermissionCompletionHintStale(watchTracking, hint)) return true;
    }
    // GATE-PAUSE GUARD (closes the former KNOWN GAP): do NOT fall through to the transcript
    // active-generation resume while a gate is open. The in-flight tool that triggered the gate reads
    // as "generating", which used to resume the watch every tick before the answer (the
    // needs-input<->working bounce that collapsed later gates in a multi-gate run). Claude pauses ONLY
    // on gates, so the PostToolUse hook above is the re-arm; otherwise hold needs-input until that hook
    // or the terminal Stop (done) clears it. See docs/internal/gate-scenarios-tracking.md.
    if (watchTracking.clear_gate === 'permission' || watchTracking.clear_gate === 'question') return false;
  }
  // WORK SUB-AGENT GATE (Megalist C15). A pause taken on a ChatGPT Work child's escalation (see the
  // codex completion branch) is answered in the CHILD's rollout, which the parent's generation read
  // below never sees — the parent sits in `wait_agent` the whole time. So ask the child: its
  // escalation's output has landed (or its turn ended) = answered; still waiting = hold needs-input.
  // A child that could not be read this tick ('unknown') leaves every ordinary path below in charge.
  // Answered while another child's escalation was already waiting: the task never stopped needing
  // input, so the pause moves to that gate instead of resuming (handOffCodexWorkChildGate).
  if (
    watchTracking.provider === 'codex'
    && watchTracking.codex_child_gate_agent_id
    && typeof deps.getCodexWorkChildGates === 'function'
  ) {
    let gates = null;
    try {
      gates = await deps.getCodexWorkChildGates(watchTracking);
    } catch {
      gates = null;
    }
    const verdict = codexWorkChildGateResumeVerdict(watchTracking, gates);
    if (verdict === 'answered') {
      return !handOffCodexWorkChildGate(watchTracking, gates, new Date(rearmNowMs(deps)).toISOString());
    }
    if (verdict === 'open') return false;
  }
  // APPROVAL-ANSWER RESUME — the only signal that fires when the user ANSWERS the gate rather than
  // when the approved command finishes. The codex hook lifecycle is
  // PreToolUse → PermissionRequest (opens) → [click: NOTHING FIRES] → PostToolUse (command ends),
  // so every other resume below lands one command-duration late. On the gauntlet's canonical ~100s
  // gated run that is ~96 seconds of a row reading "waiting for you" after the user already answered.
  //
  // The answer IS recorded, outside the hook path: the codex core logs the approval Submission
  // (lib/codex_approval_log). It is matched to THIS gate by IDENTITY — the approval row's id is
  // byte-identical to the tool_use_id on the PreToolUse that opened the gate — never by clock.
  //
  // Runs BEFORE the hook hint so the earlier, truer edge wins when both exist. An absent dep, or no
  // matching row, is the previous behaviour exactly: a surface with no approval log — or a gate
  // inside the log's known startup blind spot — degrades to the late-but-correct PostToolUse resume.
  //
  // That per-gate degrade is still correct here (this is the LIVE poller: a gate can be unanswered
  // right now). What is no longer allowed is a whole DECLARED channel being empty: on the replay side
  // that is refused up front by signal_replay's assertDeclaredReplayChannels (T4), so a destroyed
  // approval_log can no longer reach this line disguised as an unanswered gate.
  if (watchTracking.provider === 'codex' && typeof deps.getCodexApprovalAnswer === 'function') {
    const answered = await deps.getCodexApprovalAnswer(watchTracking, { pausedAtMs });
    if (generatedAfter(answered, pausedAtMs)) return true;
  }
  if (watchTracking.provider === 'codex' && typeof deps.getCodexHookActivityHint === 'function') {
    // Hook-driven resume: a generating codex hook (post-gate PostToolUse) after the pause flips the
    // watch back to working — mirrors the live server's applyCodexHookCompletion/shouldResumePausedCodexWatch.
    // Provided only by the replay deps (the live server resumes via its own hook POST path), so this is
    // a no-op for live. Codex is gate-safe here (unlike the claude note above): its PermissionRequest is
    // the latest snapshot while a gate is pending, so no stale generating leaks in before the answer.
    const hookHint = deps.getCodexHookActivityHint(watchTracking, { pausedAtMs });
    if (generatedAfter(hookHint, pausedAtMs)) return true;
  }
  let fn = null;
  if (watchTracking.provider === 'codex') fn = deps.shouldResumeCodexWatch;
  else if (watchTracking.provider === 'claude') fn = deps.shouldResumeClaudeWatch;
  else if (watchTracking.provider === 'claude_cowork') fn = deps.shouldResumeClaudeCoworkWatch;
  else if (watchTracking.provider === 'grok') fn = deps.shouldResumeGrokWatch;
  if (typeof fn !== 'function') return false;
  const gen = watchTracking.provider === 'grok'
    ? await readGrokGeneration(watchTracking, fn, { pausedAtMs, gateKind: watchTracking.clear_gate })
    : await fn(watchTracking);
  const after = generatedAfter(gen, pausedAtMs);
  // The resume keeps the watch's link (lib/grok_session_tracker.js keep_link); the paused pass reads this once.
  if (after && watchTracking.provider === 'grok' && gen && gen.keep_link === true) grokResumeKeepsLink.add(watchTracking);
  return after;
}

// Paused Grok reads whose resume keeps the watch's link (shouldResumeIdeAgentWatch -> the paused pass; one read each).
const grokResumeKeepsLink = new WeakSet();

async function readGrokGeneration(wt, fn, options) {
  return fn(wt, options);
}

// hold-v2 grok source loss: 'unknown' from grokTurnCompletedSince marks the watch until a later read
// sees a newer record (detail.last_record_ms) or a non-empty result. Returns true while it stands.
// A state the source could not tell (detail.source_unknown: e.g. a Grok 2.0.9 latest turn the store
// decoder does not recognize) is read afresh every tick, so it lifts at the first read that can tell;
// the producer-gone release is consumed by its own read, so that one waits for a newer record.
function applyGrokSourceLoss(wt, result, detail, nowIso) {
  const lastRecordMs = Number(detail?.last_record_ms) || 0;
  if (result === 'unknown') {
    wt.grok_source_lost = { at: nowIso, last_record_ms: lastRecordMs,
      ...(detail?.producer_gone ? { producer_gone: detail.producer_gone } : {}),
      ...(detail?.source_unknown ? { unreadable: String(detail.source_unknown.reason || 'unknown') } : {}) };
  } else if (wt.grok_source_lost && (result || wt.grok_source_lost.unreadable
    || lastRecordMs > (Number(wt.grok_source_lost.last_record_ms) || 0))) {
    delete wt.grok_source_lost;
    delete wt.native_source_state;
    return false;
  }
  if (!wt.grok_source_lost) return false;
  wt.native_source_state = 'unavailable';
  wt.last_error = wt.grok_source_lost.unreadable
    ? `Grok session state cannot be read (${wt.grok_source_lost.unreadable})`
    : 'Grok producer is gone while a sub-agent was open';
  return true;
}

async function readGrokCompletion(wt, fn, detail) {
  return fn(wt, detail);
}

function hintIsAfterPaused(hint, pausedAtMs) {
  if (!hint || !pausedAtMs) return !!hint;
  const hintMs = Date.parse(hint.updated_at || hint.completion_hint_at || '') || 0;
  return hintMs > pausedAtMs;
}

async function finishPausedClaudeWatchIfTerminal(task, watchTracking, deps = {}, pausedAtMs = 0) {
  if (!watchTracking || watchTracking.kind !== 'ide_agent') return false;
  if (watchTracking.provider !== 'claude') return false;
  // Both gate kinds (a permission prompt AND an AskUserQuestion) can turn out to be a cancel while
  // paused — the claude tracker now marks AskUserQuestion as 'question', so accept both here (was
  // permission-only) or a question gate would lose its cancel detection.
  if (watchTracking.clear_gate !== 'permission' && watchTracking.clear_gate !== 'question') return false;

  const pausedAtIso =
    pausedAtMs > 0
      ? new Date(pausedAtMs).toISOString()
      : typeof watchTracking.clear_signal_at === 'string'
        ? watchTracking.clear_signal_at.trim()
        : '';
  if (!pausedAtIso) return false;

  if (desktopCancellationWatch(watchTracking) && deps.readClaudeDesktopCompletion) {
    const candidate = { ...watchTracking };
    const observed = {};
    const marker = task.watch_finished;
    const result = await readClaudeDesktopCancellation(candidate, deps, rearmNowMs(deps), observed);
    if (task.paused_watch_tracking !== watchTracking || !task.watch_finished?.needs_input
      || task.watch_finished !== marker || watchTracking.linked_at !== candidate.linked_at
      || deps.getState && !deps.getState().projects?.some(project => project.tasks?.includes(task))) return false;
    const denial = observed.deniedPermission;
    const denialSettled = denial && Date.parse(denial.native_at) > Date.parse(watchTracking.linked_at)
      && deps.settleClaudeDesktopPermissionDenial?.(watchTracking, denial);
    if (candidate.claude_desktop_cancel) {
      watchTracking.claude_desktop_cancel = candidate.claude_desktop_cancel;
      const gate = deps.getClaudePermissionHint?.(watchTracking) || deps.getClaudeCompletionHint?.(watchTracking);
      if (isPermissionAttentionReason(desktopCancellationGateHint(gate, candidate.claude_desktop_cancel)?.attention_reason)) return false;
      if (result === 'cancelled') {
        markCancelledWatchClear(candidate, new Date(rearmNowMs(deps)).toISOString());
        task.last_watch_clear = null;
        recordWatchFinished(task, candidate);
      } else if (denialSettled || candidate.claude_desktop_cancel.stopped_children) {
        resumeWatchTracking(task, candidate, deps.applyTaskStatusChange, {
          preserveLinkedAt: true, preserveClaudeDesktopCancel: true,
        });
      } else return false;
      return true;
    }
  }

  // A gate-resolving PostToolUse normally re-arms the watch before the final Stop. The two hooks
  // and the 1s watch poll are independent, though, so a short final turn can land its idle Stop
  // before the poll consumes the resume activity. In that ordering the task is still represented
  // by paused_watch_tracking and the hook-ingest completion path cannot see it (that path only
  // owns active `status: waiting` watches). Recover from the terminal Stop directly, matching the
  // Gemini/Codex paused-terminal paths. Be deliberately Stop-only and reject a carried permission
  // attention reason: a fresh gate-open hint must remain needs-input.
  const completionHint =
    typeof deps.getClaudeCompletionHint === 'function'
      ? deps.getClaudeCompletionHint(watchTracking)
      : null;
  if (
    completionHint?.event_name === 'Stop'
    && !isPermissionAttentionReason(completionHint.attention_reason)
    && hintIsAfterPaused(completionHint, pausedAtMs)
  ) {
    const wt = {
      ...watchTracking,
      clear_gate: null,
      clear_reason: null,
      clear_signal_at: null,
      clear_event_name: '',
      completion_hint_at: completionHint.updated_at || new Date().toISOString(),
    };
    task.last_watch_clear = null;
    recordWatchFinished(task, wt);
    return true;
  }

  const fn = deps.shouldClaudePausedWatchCancel;
  if (desktopCancellationWatch(watchTracking) && deps.readClaudeDesktopCompletion) return false;
  if (typeof fn !== 'function') return false;
  const cancelled = await fn(watchTracking, pausedAtIso);
  if (!cancelled) return false;

  const wt = { ...watchTracking };
  markCancelledWatchClear(wt);
  task.last_watch_clear = null;
  recordWatchFinished(task, wt);
  return true;
}

function finishPausedGeminiWatchIfTerminal(task, watchTracking, deps = {}, pausedAtMs = 0) {
  if (!watchTracking || watchTracking.kind !== 'ide_agent') return false;
  if (watchTracking.provider !== 'gemini' && watchTracking.provider !== 'gemini_cli') return false;

  const completionHint =
    typeof deps.getGeminiCompletionHint === 'function'
      ? deps.getGeminiCompletionHint(watchTracking)
      : null;
  if (hintIsAfterPaused(completionHint, pausedAtMs)) {
    const wt = {
      ...watchTracking,
      clear_gate: null,
      clear_reason: null,
      clear_signal_at: null,
      clear_event_name: '',
      completion_hint_at: completionHint.updated_at || new Date().toISOString(),
      // The paused gate ended on the conversation's own fullyIdle:true Stop, exactly like the active
      // path's completion hint (lib/agy_done_basis.js; hold-v2's stop hold names its own basis).
      agy_done_basis: completionHint.agy_done_basis || 'fully-idle-stop',
    };
    task.last_watch_clear = null;
    recordWatchFinished(task, wt);
    return true;
  }

  let cancelHint =
    typeof deps.getGeminiCancelHint === 'function' ? deps.getGeminiCancelHint(watchTracking) : null;
  // agy-cli: a held parent cancel outlives the hook store's record of it (forgotten 15 min after its last record), unless
  // the parent has started a turn of its own since.
  if (!hintIsAfterPaused(cancelHint, pausedAtMs) && watchTracking.agy_tree_cancel_at
    && !(typeof deps.agyCliParentTurnSince === 'function' && deps.agyCliParentTurnSince(watchTracking, watchTracking.agy_tree_cancel_at))) {
    const at = watchTracking.agy_tree_cancel_at;
    cancelHint = { session_id: watchTracking.session_id, cancel_hint: true, cancel_hint_at: at, updated_at: at };
  }
  if (hintIsAfterPaused(cancelHint, pausedAtMs)) {
    // agy-cli: a parent cancel while a sub-agent of the tree still waits on a gate keeps the row Blocked on that gate.
    const tree = holdAgyCliTreeCancel(task, watchTracking, cancelHint, deps);
    if (tree.hold) return tree.changed;
    const wt = { ...watchTracking };
    if (Object.hasOwn(wt, 'agy_tree_cancel_at')) delete wt.agy_tree_cancel_at;
    if (Object.hasOwn(wt, 'agy_tree_cancel_gate')) delete wt.agy_tree_cancel_gate;
    markCancelledWatchClear(wt);
    task.last_watch_clear = null;
    recordWatchFinished(task, wt);
    return true;
  }

  return false;
}

// Sub-agent hold for a codex DONE clear: hooks know which sub-agents of this session are (or may
// still be) working (lib/codex_hook_store getSubagentActivity); the parent transcript knows which
// ones have completed (<subagent_notification> — deps.getCodexSubagentNotifiedIds). Hold the done
// while any hook-seen sub-agent is neither notified-complete nor quiet-closed. Sub-agent turns emit
// no Stop hook, so without this the parent's Stop clears the watch while the sub-agent works on
// (the subagent-outlives-parent false clear). Gates and cancel are never held.
//
// deps.codexHoldPolicy CODEX_HOLD_POLICY (hold-v2, live serving; a replay passes its recording's
// stamp): no quiet or in-flight window releases a worker. It holds until SubagentStop, its
// notification or its own rollout's terminal. A held worker whose state no source can read (no
// rollout found and no lifecycle hooks from its engine) still holds, and the watch is marked
// codex_child_source_state 'unavailable' so the parent is served Unknown (lib/live_feed_service.js
// liveStateForTask), never Done because time passed.
// hold-v2 also remembers which workers held this tick (codex_subagent_held_ids), so the tick that
// releases can tell how they ended (codexHeldSubagentsEnd: a stop or a hand-back); a caller that
// decides Done or Cancelled passes `release` and reads release.stopped from the same call. `turn` names
// the parent turn whose end this call holds or releases (codexHintTurn, codexScanTurn), so a stop decision
// stays with the turn that was stopped or replied.
async function codexSubagentDoneHoldActive(watchTracking, deps = {}, release = null, turn = null) {
  const v2 = isCodexHoldV2(deps.codexHoldPolicy);
  const settleChildSource = (unreadable) => {
    if (!v2 || !watchTracking) return;
    if (unreadable) watchTracking.codex_child_source_state = 'unavailable';
    else delete watchTracking.codex_child_source_state;
  };
  if (typeof deps.getCodexSubagentActivity !== 'function') return false;
  let agents;
  try {
    agents = deps.getCodexSubagentActivity(watchTracking)?.agents || [];
  } catch {
    return false;
  }
  // hold-v2: a sub-agent is in flight from its start. The parent's own rollout states the start before the worker's
  // SubagentStart hook lands (live-rob-cli-01: spawn 02:29:38.6, hook 02:29:43.6, Done served at 02:29:42.5), so a
  // worker it shows started and not handed back (deps.getCodexSubagentInFlightIds, codexTranscriptSubagentState
  // in_flight) is held like a hook-seen one, by its own rollout's terminal or its hand-back in the parent rollout.
  if (v2 && typeof deps.getCodexSubagentInFlightIds === 'function') {
    let inFlight = null;
    try {
      inFlight = await deps.getCodexSubagentInFlightIds(watchTracking);
    } catch {
      inFlight = null;
    }
    const seen = new Set(agents.map((agent) => agent.agent_id));
    const started = [...(inFlight || [])].filter((id) => typeof id === 'string' && id && !seen.has(id))
      .map((agent_id) => ({ agent_id, parent_rollout_start: true }));
    if (started.length) agents = [...agents, ...started];
  }
  if (!agents.length) {
    settleChildSource(false);
    if (v2) await codexHeldSubagentsEnd(watchTracking, deps, [], release, turn);
    return false;
  }
  let notified = null;
  if (typeof deps.getCodexSubagentNotifiedIds === 'function') {
    try {
      notified = await deps.getCodexSubagentNotifiedIds(watchTracking);
    } catch {
      notified = null;
    }
  }
  const nowMs = typeof deps.now === 'function' ? deps.now() : Date.now();
  let held = false;
  let unreadable = false;
  const heldIds = [];
  for (const agent of agents) {
    if (notified && notified.has(agent.agent_id)) continue;
    if (agent.stopped_ms) continue; // SubagentStop hook = hook-native worker end
    // Worker-rollout liveness (getCodexSubagentRolloutStatus → codexAgentRolloutFacts): the worker's
    // own rollout is the only live channel for a HOOKLESS worker (desktop spawn_agent workers fire
    // no hooks, even for tool calls). Its task_complete/turn_aborted closes the worker outright —
    // more precise than hook quiet; recent records / an in-flight call hold it open using the same
    // quiet/in-flight windows the hooks-only view uses (legacy; hold-v2 holds to the terminal).
    let rollout = null;
    if (typeof deps.getCodexSubagentRolloutStatus === 'function') {
      try {
        rollout = await deps.getCodexSubagentRolloutStatus(watchTracking, agent.agent_id);
      } catch {
        rollout = null;
      }
    }
    if (rollout?.found) {
      if (rollout.terminal_ms) continue; // worker finished — closed regardless of hook recency
      if (
        codexSubagentIsOpen(
          { last_ms: rollout.last_record_ms, open_call_count: rollout.open_call ? 1 : 0 },
          nowMs,
          deps.codexHoldPolicy
        )
      ) {
        if (!v2) return true;
        held = true;
        heldIds.push(agent.agent_id);
      }
      continue; // legacy: rollout exists but is stale with no terminal — treat as abandoned, don't hold
    }
    if (codexSubagentIsOpen(agent, nowMs, deps.codexHoldPolicy)) {
      if (!v2) return true;
      held = true;
      heldIds.push(agent.agent_id);
      // Only a SubagentStop can end it now; an engine that sends none leaves it unreadable. A worker known only from
      // the parent rollout's start is unreadable when its own rollout is definitely not found (served Unknown, never
      // Working on no source); with no reading yet (a cold SSH worker cache) it holds Working until one lands.
      if (agent.parent_rollout_start ? rollout?.found === false : !agent.lifecycle_hooks) unreadable = true;
    }
  }
  settleChildSource(held && unreadable);
  if (v2) await codexHeldSubagentsEnd(watchTracking, deps, heldIds, release, turn);
  return held;
}

// hold-v2 cancellation (docs/MAINTENANCE.md "Cancellation", Kaj 2026-11-11): a Stop after the parent has replied
// that ends the sub-agents the row was waiting on is a cancel, Cancelled and not Done, also when a stopped sub-agent's
// end arrives later with nothing from the parent in between. A hold-v2 tick that holds records the workers it held
// (codex_subagent_held_ids); the call that no longer holds reads each of them once more: a worker whose own rollout's
// latest end is a turn_aborted (the core's record of a stopped or killed turn) ended by a stop, and that call reports
// release.stopped to its caller, the poller's Done-or-Cancelled decision (shouldCompleteIdeAgentWatch). Any other end
// is the worker's hand-back: its task_complete, or a SubagentStop or notification whose rollout states no abort or
// cannot be read (no end kind is invented). The decision belongs to the releasing call alone; nothing of it persists.
// The held workers belong to the parent turn whose end they held (codex_subagent_held_turn, codexRecordHeldTurn).
// A call that releases them at another turn's end means the parent acted in between (it ran a later turn, which
// ended): no stop decision of the earlier turn is read, and the later end follows its own rules. Where neither
// call names its turn, the decision is the releasing call's, as before.
const CODEX_HELD_IDS_MAX = 64;
async function codexHeldSubagentsEnd(watchTracking, deps, heldIds, release, turn = null) {
  if (!watchTracking) return;
  if (heldIds.length) {
    watchTracking.codex_subagent_held_ids = heldIds.slice(0, CODEX_HELD_IDS_MAX);
    codexRecordHeldTurn(watchTracking, turn);
    return;
  }
  const awaited = Array.isArray(watchTracking.codex_subagent_held_ids) ? watchTracking.codex_subagent_held_ids : [];
  const heldTurn = codexTurnIdentity(watchTracking.codex_subagent_held_turn);
  delete watchTracking.codex_subagent_held_ids;
  delete watchTracking.codex_subagent_held_turn;
  if (!release || !awaited.length || typeof deps.getCodexSubagentRolloutStatus !== 'function') return;
  if (codexSameParentTurn(heldTurn, codexTurnIdentity(turn)) === false) return;
  for (const id of awaited) {
    let facts = null;
    try {
      facts = await deps.getCodexSubagentRolloutStatus(watchTracking, id);
    } catch {
      facts = null;
    }
    if (facts?.found && facts.terminal_ms && facts.terminal_kind === 'aborted') {
      release.stopped = true;
      return;
    }
  }
}

// The parent turn a codex hold call is about: its id, and on the hook path its Stop's own instant (completion_hint_at,
// which the hook store carries onto the later events of that row). Only the Stop row itself names the Stop's turn: a
// worker's SubagentStart / SubagentStop names the worker's own turn and becomes the row, carrying the hint
// (lib/codex_hook_store.js), so its turn_id is never read as the parent's.
function codexHintTurn(hint) {
  if (!hint || typeof hint !== 'object') return null;
  const own = hint.event_name === 'Stop' && !hint.agent_id;
  const raw = hint.raw_payload && typeof hint.raw_payload === 'object' ? hint.raw_payload : null;
  return codexTurnIdentity({ turn_id: own ? (raw ? raw.turn_id : hint.turn_id) : '',
    stop_at: hint.completion_hint_at || hint.updated_at || '' });
}
// The turn whose end the transcript scan reports (codexTranscriptShouldClearWatch detail.terminal_turn_id).
function codexScanTurn(detail) {
  return codexTurnIdentity({ turn_id: detail ? detail.terminal_turn_id : '' });
}
function codexTurnIdentity(turn) {
  if (!turn || typeof turn !== 'object') return null;
  const turnId = typeof turn.turn_id === 'string' ? turn.turn_id.trim() : '';
  const stopAt = typeof turn.stop_at === 'string' ? turn.stop_at.trim() : '';
  if (!turnId && !stopAt) return null;
  return { ...(turnId ? { turn_id: turnId } : {}), ...(stopAt ? { stop_at: stopAt } : {}) };
}
// true: the same parent turn; false: another turn; null: the two identities cannot tell.
function codexSameParentTurn(a, b) {
  if (!a || !b) return null;
  if (a.turn_id && b.turn_id) return a.turn_id === b.turn_id;
  if (a.stop_at && b.stop_at) return a.stop_at === b.stop_at;
  return null;
}
// A holding call records the turn it holds for. The same turn read on the other path adds what that path knows (the
// scan its id, the hook path its Stop's instant); another turn replaces it; a call that names no turn keeps it.
function codexRecordHeldTurn(watchTracking, turn) {
  const next = codexTurnIdentity(turn);
  if (!next) return;
  const prev = codexTurnIdentity(watchTracking.codex_subagent_held_turn);
  watchTracking.codex_subagent_held_turn = prev && codexSameParentTurn(prev, next) !== false ? { ...prev, ...next } : next;
}

// The hold bookkeeping a finished codex watch drops (Done or Cancelled).
function clearCodexHoldMarks(watchTracking) {
  for (const key of ['codex_subagent_held_at', 'codex_heartbeat_held_at', 'codex_background_held_at', 'codex_background_held_turn_id',
    'codex_child_source_state', 'codex_subagent_held_ids', 'codex_subagent_held_turn']) delete watchTracking[key];
}

// hold-v2 (docs/MAINTENANCE.md "Hold policy": Working while the parent's turn or any sub-agent is in flight). A hold
// that keeps a codex watch past the parent's turn end (a sub-agent the row waits on, a sub-agent that survived the
// user's Stop, the background settle, the wake-up settle) belongs to that turn. When the parent starts a later turn
// under the held watch, the transcript scan still reports the earlier end and, after it, the later turn's start
// (detail.later_turn_started_at). The parent is in flight again, so that hold ends and the watch follows the later
// turn, as a re-arm would leave it (the ChatGPT Work hold does the same, codexWorkChildDoneHoldActive):
//   - linked_at moves to the later turn's start, strictly past the earlier end record (both the rollout's clock), so
//     the scan no longer reads that end as this turn's;
//   - the hook filters (codex_hook_store codexHookHintFloorMs) keep this Mac's clock: a local watch's floor is that
//     new linked_at (an earlier re-arm's floor belonged to the old one), an SSH watch's (its rollout runs on the
//     remote clock) this tick. This tick read no hint in scope, so no hint of the later turn is left out;
//   - the earlier turn's hold marks and held sub-agent ids go, so no later release reads its stop decision.
// The later turn then follows its own rules: Working while it runs, and its own end held by any sub-agent still in
// flight, like any turn's. An end that nothing holds is still served (the completed-watch re-arm takes the turn).
function codexLaterParentTurn(detail) {
  const startedMs = Date.parse((detail && detail.later_turn_started_at) || '') || 0;
  if (!(startedMs > 0)) return null;
  return { started_ms: startedMs, end_ms: Date.parse(detail.terminal_at || '') || 0 };
}
// The wake-up settle (codex_heartbeat_held_at) counts: a wake that fires inside it starts the later turn under the held
// watch, and its first hook replaces the Stop hint, so the scan reports the earlier end with the wake turn's start (the
// scan arms no heartbeat from Codex Desktop 0.169's code-mode records). Following the wake turn keeps the row Working
// into it instead of serving that stale end as Done (om-bwk-desk-03: the wake turn's first PreToolUse came 14.5 s after
// the Stop).
function codexHeldPastTurnEnd(watchTracking) {
  return (Array.isArray(watchTracking.codex_subagent_held_ids) && watchTracking.codex_subagent_held_ids.length > 0)
    || !!watchTracking.codex_subagent_held_at || !!watchTracking.codex_background_held_at || !!watchTracking.codex_heartbeat_held_at;
}
function codexFollowLaterParentTurn(watchTracking, later, nowIso) {
  const anchorMs = Math.max(later.started_ms, later.end_ms ? later.end_ms + 1 : 0);
  const moved = anchorMs > (Date.parse(watchTracking.linked_at || '') || 0);
  // The same link follows its later turn: keep the link's own instant first, as a re-arm does (lib/watch_link_epoch.js).
  if (moved) require('./watch_link_epoch').keepWatchFirstLink(watchTracking);
  if (moved) watchTracking.linked_at = new Date(anchorMs).toISOString();
  if (watchTracking.source === 'ssh') {
    const nowMs = Date.parse(nowIso) || 0;
    setCodexHookHintFloor(watchTracking, Math.max(nowMs, Date.parse(watchTracking.hook_hint_floor_at || '') || 0), nowMs);
  } else if (moved && Object.hasOwn(watchTracking, 'hook_hint_floor_at')) delete watchTracking.hook_hint_floor_at;
  clearCodexHoldMarks(watchTracking);
  return false;
}

// hold-v2 P2 (background work): a codex Stop while the thread's background-job census
// (lib/codex_background_tasks.js, deps.getCodexBackgroundRunning: confirmed-running jobs of the
// watch's task) still shows jobs running holds Working for CODEX_STOP_SETTLE_MS from the Stop
// (`stopMs`, the hook's own instant; a transcript done anchors at the first tick that saw it,
// codex_background_held_at). Jobs that end inside the window, or a resumed turn, behave as normal;
// after it the row is Done beside the census's running indicator. Inert for the legacy policy and
// for a binding the census does not cover (the dep answers 0).
// The transcript anchor belongs to one finished turn (`turnId`, the scan's terminal_turn_id,
// codex_background_held_turn_id): a later turn's stop re-anchors, so a turn that resumed inside the
// window and stopped again gets its own 15 s. A rollout without turn ids clears the anchor when the
// scan reads the turn running again (shouldCompleteIdeAgentWatch's transcript branch).
async function codexBackgroundStopHoldActive(watchTracking, deps = {}, context = {}, stopMs = 0, turnId = '') {
  if (!isCodexHoldV2(deps.codexHoldPolicy) || typeof deps.getCodexBackgroundRunning !== 'function') return false;
  const nowMs = typeof deps.now === 'function' ? deps.now() : Date.now();
  const turn = typeof turnId === 'string' ? turnId.trim() : '';
  if (!stopMs && watchTracking.codex_background_held_at && turn
    && (watchTracking.codex_background_held_turn_id || '') !== turn) {
    delete watchTracking.codex_background_held_at;
    delete watchTracking.codex_background_held_turn_id;
  }
  const anchor = stopMs || Date.parse(watchTracking.codex_background_held_at || '') || nowMs;
  if (nowMs >= anchor + CODEX_STOP_SETTLE_MS) return false;
  let running = 0;
  try {
    running = Number(await deps.getCodexBackgroundRunning(watchTracking, context?.task_id)) || 0;
  } catch {
    running = 0;
  }
  if (running <= 0) return false;
  if (!watchTracking.codex_background_held_at) {
    watchTracking.codex_background_held_at = new Date(anchor).toISOString();
    if (turn && !stopMs) watchTracking.codex_background_held_turn_id = turn;
    else delete watchTracking.codex_background_held_turn_id;
  }
  return true;
}

// ChatGPT Work sub-agent hold for a transcript DONE (Megalist C15, sub-agent-parent-early-done).
// Work has no hooks, so the hold above never sees its children, and its parent rollout carries
// neither the spawn output's agent_id nor a <subagent_notification>, so the parent scan's own hold
// is silent too. The dep answers from each child's own rollout (lib/codex_work_child_gate.js
// codexWorkChildDoneHoldFromText, bounded by the same stale windows as the hold above) and is null
// for every binding that is not a local surface-less Work parent, so this is inert everywhere else.
// It also holds while the parent has started a NEW turn under the held watch (parent_turn_open):
// the scan still reports the earlier task_complete, and a done stamped after the new turn's start
// could never be re-armed by it. That new turn is then anchored exactly as the completed-watch
// re-arm anchors one (anchorWatchAtTurnStart): linked_at moves to its own task_started, so from the
// next tick the scan no longer reports the earlier turn's done, and the new turn's child gates
// (read only when the scan reports nothing), its done and its own hold behave as after a re-arm.
async function codexWorkChildDoneHoldActive(watchTracking, deps = {}) {
  if (typeof deps.getCodexWorkChildDoneHold !== 'function') return false;
  let hold = null;
  try {
    hold = await deps.getCodexWorkChildDoneHold(watchTracking);
  } catch {
    hold = null;
  }
  if (!hold) return false;
  if (hold.parent_turn_open === true) {
    const linkedMs = Date.parse(watchTracking.linked_at || '') || 0;
    // The same link follows its new turn: keep the link's own instant first when linked_at moves, as a re-arm does
    // (lib/watch_link_epoch.js, Megalist O47).
    if ((Date.parse(hold.parent_turn_started_at || '') || 0) > linkedMs) require('./watch_link_epoch').keepWatchFirstLink(watchTracking);
    anchorWatchAtTurnStart(watchTracking, hold.parent_turn_started_at, linkedMs);
    return true;
  }
  const running = Array.isArray(hold.running) ? hold.running : [];
  // hold-v2: a running child no source can read serves the parent Unknown (see codexSubagentDoneHoldActive).
  if (isCodexHoldV2(deps.codexHoldPolicy)) {
    const unknown = new Set(Array.isArray(hold.unknown) ? hold.unknown : []);
    if (running.some((id) => unknown.has(id))) watchTracking.codex_child_source_state = 'unavailable';
    else delete watchTracking.codex_child_source_state;
  }
  return running.length > 0;
}

// A paused codex gate whose agent then finished (a terminal Stop, not the next gate's open edge)
// clears straight to done — needed when the agent stops right after answering the last gate, so there
// is no intervening "working" generation for the resume path to latch onto. Mirrors
// finishPausedGeminiWatchIfTerminal; the gate-open guard keeps the *next* gate on the resume path
// rather than mis-finishing it as done.
async function finishPausedCodexWatchIfTerminal(task, watchTracking, deps = {}, pausedAtMs = 0) {
  if (!watchTracking || watchTracking.kind !== 'ide_agent') return false;
  if (watchTracking.provider !== 'codex') return false;

  const hint =
    typeof deps.getCodexCompletionHint === 'function' ? deps.getCodexCompletionHint(watchTracking) : null;
  // A gate-OPEN completion hint is NOT a terminal. Both codex gate kinds carry a completion_hint so the
  // push path (applyCodexHookCompletion) can open the gate: a PermissionRequest opens a permission gate,
  // and a PreToolUse for request_user_input opens the QUESTION gate. Excluding only PermissionRequest
  // let a question gate's OWN PreToolUse — arriving just after a transcript-detected pause (Channel B
  // leading the Channel A hook) — pass this guard and mis-finish the still-open question as done. That is
  // the intermittent base-codex complex-question false clear: −8s early done clear, a missing continue,
  // and a trailing PostToolUse counted as post-clear activity. Keep any gate-open hint on the resume path.
  const hintIsGateOpen =
    !!hint &&
    (hint.event_name === 'PermissionRequest' ||
      isCodexQuestionGateEvent(hint.event_name, hint.tool_name));
  if (hint && !hintIsGateOpen && hintIsAfterPaused(hint, pausedAtMs)) {
    const nowIso = new Date(typeof deps.now === 'function' ? deps.now() : Date.now()).toISOString();
    if (await codexSubagentDoneHoldActive(watchTracking, deps, null, codexHintTurn(hint))) {
      if (!watchTracking.codex_subagent_held_at) watchTracking.codex_subagent_held_at = nowIso;
      return false;
    }
    const wt = {
      ...watchTracking,
      clear_gate: null,
      clear_reason: null,
      clear_signal_at: null,
      clear_event_name: '',
      // Held-then-released: stamp the release moment, not the stale hint arrival.
      completion_hint_at: watchTracking.codex_subagent_held_at
        ? nowIso
        : hint.updated_at || new Date().toISOString(),
    };
    delete wt.codex_subagent_held_at;
    stampCodexDoneTurn(wt, hint.turn_id);
    task.last_watch_clear = null;
    recordWatchFinished(task, wt);
    return true;
  }
  return false;
}

// A paused HOOKLESS codex gate whose own rollout shows the gated turn moved past the gate and ended.
// The resume path below only fires on an active generation sampled after the pause; a synchronous
// request_user_input / approval answered and finished between two polls (answer -> task_complete in
// ~1 s, live o2-s03 on remote Codex over SSH) is never seen generating, and with no Stop hook to reach
// finishPausedCodexWatchIfTerminal the watch stayed needs-input forever. Evidence is IDENTITY, never
// clock: the pause stamped the gate's rollout call_id (codex_gate_scan_call_id) while it was pending,
// so that id being settled (its *_output landed, or the turn aborted on it) is necessarily after the
// pause, and an SSH rollout's remote clock never meets this Mac's pause instant. Successful hooked
// finishes retain their hook path. A hooked root question has only the stricter, explicit native
// abort exception below; permissions and Work child gates keep their existing paths.
// Returns { finished, generation }:
// the generation read is handed to the resume check so the tick still costs one rollout read.
async function finishPausedCodexWatchFromRollout(task, watchTracking, deps = {}) {
  const none = { finished: false, generation: undefined };
  if (!watchTracking || watchTracking.kind !== 'ide_agent' || watchTracking.provider !== 'codex') return none;
  if (watchTracking.clear_gate !== 'question' && watchTracking.clear_gate !== 'permission') return none;
  if (isCodexDesktopCloudBinding(watchTracking) || watchTracking.codex_child_gate_agent_id) return none;
  if (typeof deps.shouldResumeCodexWatch !== 'function') return none;
  const hint = typeof deps.getCodexCompletionHint === 'function' ? deps.getCodexCompletionHint(watchTracking) : null;
  // Only a still-owned question-opening hook admits the explicit rollout abort
  // exception. Successful finishes, permissions and child gates retain their
  // existing hook/hold paths. Never use an IPC empty census or idle as a cancel.
  const hookQuestion = !!hint && watchTracking.clear_gate === 'question'
    && isCodexQuestionGateEvent(hint.event_name, hint.tool_name, hint.agent_id)
    && typeof watchTracking.transcript_path === 'string' && watchTracking.transcript_path.length > 0
    && hint.transcript_path === watchTracking.transcript_path && hint.session_id === watchTracking.session_id
    && require('./codex_hook_completion').codexWatchMatchesSnapshot(watchTracking, hint);
  if (hint && !hookQuestion) return none;
  const gateCallId = hookQuestion ? hint.tool_use_id
    : typeof watchTracking.codex_gate_scan_call_id === 'string' ? watchTracking.codex_gate_scan_call_id.trim() : '';
  if (!gateCallId) return none;
  const taskId = task.id, birth = task.created_at, status = task.status;
  const marker = task.watch_finished, markerBinding = JSON.stringify(marker), binding = JSON.stringify(watchTracking);
  const hintBinding = hookQuestion ? JSON.stringify(hint) : '';
  const current = () => {
    const state = typeof deps.getState === 'function' ? deps.getState() : null;
    return (!hookQuestion || (state?.projects || []).some(p => (p.tasks || []).includes(task)))
      && task.id === taskId && task.created_at === birth && task.status === status
      && task.paused_watch_tracking === watchTracking && task.watch_finished === marker && JSON.stringify(marker) === markerBinding
      && JSON.stringify(watchTracking) === binding && (!hookQuestion || JSON.stringify(hint) === hintBinding);
  };
  let generation;
  try {
    generation = await deps.shouldResumeCodexWatch(watchTracking);
  } catch {
    return none; // A failed read changes nothing: the resume check reads (and reports) as before.
  }
  const read = { finished: false, generation };
  if (hookQuestion) {
    if (!current() || !generation || generation.generating === true || generation.inactive_reason !== 'aborted') return read;
    const cancelled = generation.aborted_question;
    const paused = Date.parse(marker?.paused_at || watchTracking.clear_signal_at || '') || 0;
    const opened = Date.parse(hint.updated_at || '') || 0;
    const linked = codexHookHintFloorMs(watchTracking);
    if (watchTracking.clear_tool_use_id && watchTracking.clear_tool_use_id !== gateCallId
      || watchTracking.codex_gate_scan_call_id && watchTracking.codex_gate_scan_call_id !== gateCallId) return read;
    if (!cancelled || cancelled.session_id !== hint.session_id || cancelled.turn_id !== hint.turn_id
      || cancelled.call_id !== gateCallId || generation.terminal_turn_id !== hint.turn_id
      || !Array.isArray(generation.settled_gate_call_ids) || !generation.settled_gate_call_ids.includes(gateCallId)
      || !(linked > 0 && paused > 0 && opened > linked && cancelled.opened_at_ms >= linked
        && cancelled.opened_at_ms <= opened && cancelled.aborted_at_ms >= Math.max(opened, paused))) return read;
    const nowMs = typeof deps.now === 'function' ? deps.now() : Date.now();
    if (!Number.isFinite(nowMs) || cancelled.aborted_at_ms > nowMs || !current()) return read;
    // Re-read only the existing hook store, never a native source: a newer hook
    // received during the rollout await cannot be replaced by this older join.
    if (JSON.stringify(deps.getCodexCompletionHint(watchTracking)) !== hintBinding || !current()) return read;
    const wt = { ...watchTracking };
    markCancelledWatchClear(wt, new Date(nowMs).toISOString());
    task.last_watch_clear = null;
    recordWatchFinished(task, wt);
    return { finished: true, generation };
  }
  if (!generation || generation.generating === true) return read;
  const reason = generation.inactive_reason;
  if (reason !== 'completion_signal' && reason !== 'aborted') return read;
  if (!Array.isArray(generation.settled_gate_call_ids) || !generation.settled_gate_call_ids.includes(gateCallId)) {
    return read;
  }
  const nowIso = new Date(typeof deps.now === 'function' ? deps.now() : Date.now()).toISOString();
  if (reason === 'aborted') {
    const wt = { ...watchTracking };
    markCancelledWatchClear(wt, nowIso);
    task.last_watch_clear = null;
    recordWatchFinished(task, wt);
    return { finished: true, generation };
  }
  // The same done holds the active transcript completion applies to a 'done' scan.
  if (await codexSubagentDoneHoldActive(watchTracking, deps)) return read;
  if (await codexWorkChildDoneHoldActive(watchTracking, deps)) return read;
  const wt = {
    ...watchTracking,
    clear_gate: null,
    clear_reason: null,
    clear_signal_at: null,
    clear_event_name: '',
  };
  stampCodexDoneTurn(wt, generation.terminal_turn_id);
  task.last_watch_clear = null;
  recordWatchFinished(task, wt);
  return { finished: true, generation };
}

// Re-arm a paused watch as active tracking: restore the watcher, clear the gate, and
// advance linked_at so the completion check restarts from the resume point (no flip-flop).
const agyPausedQuestionResumes = new WeakMap();
const agyQuestionBindingKeys = ['kind','provider','surface','source','host','remote_host',
  'session_id','sessionId','conversation_id','conversationId','transcript_path','transcriptPath','transcript_full_path',
  'artifactDirectoryPath','artifact_directory_path','projects_root','workspace_path','state_location','linked_at'];
function agyQuestionBinding(wt) {
  return Object.freeze(Object.fromEntries(agyQuestionBindingKeys
    .filter(key => Object.hasOwn(wt || {},key) && wt[key] !== undefined).map(key => [key,wt[key]])));
}
// W78 (review R40): a normalization pass (the poller each tick, server.js normalizeTaskShape on every GET /api/state)
// keeps the watch OBJECT when its normalized copy is deep-equal. State keyed by the watch's identity (the AGY CLI
// native TODO adapter's scope and WeakMap, link-time owners, source leases, the paused-question resume proof) then
// survives the app's polling; a normalization that changes the content still replaces the watch and withdraws them.
function keepCanonicalWatch(original, normalized) {
  return original && typeof original === 'object' && isDeepStrictEqual(original, normalized) ? original : normalized;
}
function getAgyPausedQuestionResume(task, tracking) {
  const proof = task && agyPausedQuestionResumes.get(task);
  if (!proof || proof.taskId !== task.id || task.watch_tracking !== proof.watch
    || task.paused_watch_tracking || task.watch_finished
    || ['unavailable','unknown'].includes(tracking?.native_source_state)
    || JSON.stringify(agyQuestionBinding(task.watch_tracking)) !== JSON.stringify(proof.after)
    || JSON.stringify(agyQuestionBinding(tracking)) !== JSON.stringify(proof.after)) return null;
  return proof;
}
// The proof is bound to the resumed watch OBJECT. A normalization pass replaces that object with an equal copy: the
// poller (normalizeWatchTracking, every tick) and server.js normalizeTaskShape (every GET /api/state, which the app
// polls). The pass that replaces it carries the SAME proof (same token) to the copy while the copy's binding is still
// the proof's `after`, and drops it otherwise (W69, live app-picker-si-B04: GET /api/state replaced the resumed watch
// about 0.4 s after the resume, the proof was refused at the next live-feed poll and the child's answer was never
// restored).
function carryAgyPausedQuestionResume(task, priorWatch) {
  // Shared canonical normalization boundary; CLI continuity still needs its own private source-born receipt.
  require('./claude_cli310_child_metadata').carryQuestionResume(task, priorWatch, task.watch_tracking, 'active');
  const proof = task && agyPausedQuestionResumes.get(task);
  if (!proof) return;
  if (priorWatch === proof.watch && task.watch_tracking
    && JSON.stringify(agyQuestionBinding(task.watch_tracking)) === JSON.stringify(proof.after)) {
    agyPausedQuestionResumes.set(task, Object.freeze({...proof,watch:task.watch_tracking}));
  } else agyPausedQuestionResumes.delete(task);
}
// The paused-question resume proof serves admitted AGY child continuity (lib/agy_child_question_
// continuity.js): a local watch, or an SSH agy-cli watch on its one host. A local watch's frontend is
// resolved (lib/agy_frontend.js), never read from its display surface: the production picker stamps the
// app 'desktop'; the SSH frontend is the host's agy-cli data root.
function resumeWatchTracking(task, wt, applyTaskStatusChange, options = {}) {
  const titleBeforeBinding = require('./claude_native_title').titleTarget(wt)?.binding;
  const cliQuestionResume = require('./claude_cli310_child_metadata').prepareQuestionResume(task, wt);
  // hold-v2 child wake: only the child whose SubagentStart re-arms the finished Watch (server.js), read
  // before linked_at moves. Any other re-arm names no child and creates no wake role.
  const cliWakeResume = require('./claude_cli310_child_metadata').prepareWakeResume(task, wt, options.claudeChildWake);
  const before = task.paused_watch_tracking === wt && task.watch_finished?.needs_input === true
    && task.watch_finished.gate_kind === 'question' && wt.clear_gate === 'question'
    && wt.kind === 'ide_agent' && wt.provider === 'gemini'
    && ((wt.source || 'local') === 'local' ? !wt.host && !wt.remote_host
      : wt.source === 'ssh' && !!wt.host && (!wt.remote_host || wt.remote_host === wt.host))
    && !['unavailable','unknown'].includes(wt.native_source_state) && !wt.clear_cancelled
    && require('./agy_child_question_continuity').agyChildQuestionContinuityFrontendAllowed(wt)
    ? agyQuestionBinding(wt) : null;
  agyPausedQuestionResumes.delete(task);
  // claude.ai /chat on the merged transport: a re-arm of a watch the page's own Stop cancelled, made before the record stated the stopped
  // turn and with no worker latch on that Stop, keeps that Stop for the record's check (lib/browser_claude_chat_tree_terminal.js
  // carriedStop: the stopped turn's trailing generating:true re-armed such a watch, live BC6c). Read before the cancel is reset below.
  const claudeChatStop = wt.kind === 'browser_chat' && wt.provider === 'claude'
    ? require('./browser_claude_chat_tree_terminal').carriedStop(wt) : null;
  // Back to work drops the user's deep flag — also after the done pill was dismissed, when no
  // finished marker is left. Only a needs-input → working resume keeps it.
  if (!task.watch_finished?.needs_input) task.deep = false;
  task.on_hold_since = null; // a held chat (Waiting over done) is working again
  wt.clear_gate = null;
  wt.clear_reason = null;
  wt.clear_signal_at = null;
  wt.clear_event_name = null;
  wt.clear_tool_use_id = null;
  wt.clear_session_id = null;
  // The Work child-gate owner belongs to the pause being left (Megalist C15).
  if (wt.codex_child_gate_agent_id) delete wt.codex_child_gate_agent_id;
  // A re-armed watch must not carry a stale cancel marker: recordWatchFinished routes a
  // clear_cancelled tracking through the cancel branch, which would wrongly swallow this
  // watch's NEXT legitimate finish. The cancel's anchor stamp goes with it — a live watch has no
  // cancel to be strictly-after, and leaving it would let a LATER cancel be judged against the
  // previous one's instant.
  wt.clear_cancelled = false;
  wt.clear_cancelled_at = null;
  if (!options.preserveClaudeDesktopCancel) delete wt.claude_desktop_cancel;
  // A grok producer-gone cancel's source and record anchor belong to that cancel only.
  if (Object.hasOwn(wt, 'clear_cancel_source')) delete wt.clear_cancel_source;
  // So does the user turn a claude.ai /chat worker latched its Stop to (Chat Watch 0.9.60); a kept Stop is set again below.
  if (Object.hasOwn(wt, 'clear_cancel_user_turn')) delete wt.clear_cancel_user_turn;
  if (Object.hasOwn(wt, 'claude_tree_stop')) delete wt.claude_tree_stop;
  if (Object.hasOwn(wt, 'producer_gone')) delete wt.producer_gone;
  wt.ask_question_hint = false;
  wt.ask_question_hint_at = null;
  wt.hook_completion_hint = false;
  wt.hook_completion_hint_at = null;
  wt.completion_hint_at = null;
  // The previous Done's basis (lib/agy_done_basis.js) never describes the re-armed run.
  if (Object.hasOwn(wt, 'agy_done_basis')) delete wt.agy_done_basis;
  if (Object.hasOwn(wt, 'agy_native_idle')) delete wt.agy_native_idle;
  // The previous Done's finished-turn id (stampCodexDoneTurn) never describes the re-armed run: a
  // later Done that does not stamp its own turn must round late, never reuse the old turn (final
  // delta review NEW-1).
  if (Object.hasOwn(wt, 'codex_done_turn_id')) delete wt.codex_done_turn_id;
  // Outstanding-work tool-activity re-arm PRESERVES the hint scope: advancing linked_at past the
  // just-fired stop would strand the re-armed watch (getCompletionHintForTracking drops the stop as
  // pre-linked → no hint → it would demand a FRESH stop that never comes — the gemini trailing-close
  // hang, findings). Keeping linked_at lets the existing poll gate re-evaluate that same stop and
  // re-clear once the outstanding work (open pair / sub-agent) closes — no fresh stop required.
  if (!options.preserveLinkedAt) {
    // An ordinary browser chat follow-up re-arms the same link: its content adapters keep keying on the link's
    // own instant (lib/browser_chat_link.js), while linked_at moves to the new turn's scope.
    if (wt.kind === 'browser_chat' && (!wt.surface || wt.surface === 'chat') && !isBrowserCowork(wt) && !isBrowserCode(wt)
      && !isBrowserDesign(wt)) keepBrowserChatLink(wt);
    // A grok re-arm keeps the watch's own link too: hold-v2 counts the background commands an earlier turn of
    // this watch launched (lib/grok_session_tracker.js grokWatchWorkSince).
    require('./grok_session_tracker').keepGrokWatchFirstLink(wt);
    // An AGY re-arm keeps its link too: the background-job census of the conversation survives it (lib/agy_background_tasks.js).
    require('./agy_background_tasks').keepAgyWatchFirstLink(wt);
    // Every other watch keeps its link as well (Megalist O47): Auto TODO's ownership check reads it, so a permission
    // answered while a first TODO waits is the same watch (lib/watch_link_epoch.js). After the owners' keepers above.
    require('./watch_link_epoch').keepWatchFirstLink(wt);
    wt.linked_at = new Date().toISOString();
    if (claudeChatStop) wt.claude_tree_stop = claudeChatStop;
    require('./claude_native_title').noteClaudeTitleResume(task, wt, titleBeforeBinding);
    // A new link: the previous re-arm's local hook-hint floor belongs to the old linked_at.
    if (Object.hasOwn(wt, 'hook_hint_floor_at')) delete wt.hook_hint_floor_at;
  }
  const cliQuestionResumeLinkedAt = wt.linked_at; // canonical value before any status callback
  // A checked task stays checked; the live watch is independent of its checkbox.
  if (task.status !== 'done') applyTaskStatusChange(task, 'waiting');
  // Canonical resume owns completion cleanup even when its status callback only
  // changes status. Retire the old completion before installing the active watch.
  task.completed_watch_tracking = null;
  task.last_watch_clear = null;
  task.watch_tracking = wt;
  task.cursor_tracking = null;
  task.paused_watch_tracking = null;
  task.watch_finished = null;
  if (before && !options.preserveLinkedAt && Date.parse(wt.linked_at) > Date.parse(before.linked_at)) {
    const after = agyQuestionBinding(wt), withoutLink = value => JSON.stringify({...value,linked_at:null});
    if (withoutLink(before) === withoutLink(after)) agyPausedQuestionResumes.set(task,
      Object.freeze({kind:'agy-paused-parent-resume',needs_input:true,taskId:task.id,watch:wt,before,after,
        token:Object.freeze({})}));
  }
  require('./claude_cli310_child_metadata').commitQuestionResume(cliQuestionResume, task, wt, cliQuestionResumeLinkedAt);
  require('./claude_cli310_child_metadata').commitPermissionResumeAtCanonicalBoundary(task, wt, cliQuestionResumeLinkedAt);
  require('./claude_cli310_child_metadata').commitWakeResume(cliWakeResume, task, wt, cliQuestionResumeLinkedAt);
  notifyAutoContext('rearmed', task);
}

// The same native Cowork state drives push updates, explicit linking and polling.
// Retained bindings keep the exact query identity, so reconnecting to a completed
// turn cannot rearm it, while a new query can finish even between two polls.
function applyBrowserCodeSnapshot(task, snapshot, applyTaskStatusChange, nowMs = Date.now()) {
  const wt = task.watch_tracking || task.paused_watch_tracking || task.completed_watch_tracking;
  if (!isBrowserCode(wt)) return false;
  if (snapshot && (snapshot.surface !== 'code' || snapshot.conversation_id !== wt.conversation_id
    || snapshot.tab_id !== wt.tab_id)) return false;
  const available = snapshot?.surface === 'code' && snapshot.conversation_id === wt.conversation_id
    && snapshot.tab_id === wt.tab_id && snapshot.source_available === true
    && nowMs - Date.parse(snapshot.source_observed_at || '') <= CODE_SOURCE_FRESH_MS;
  const source = !available ? 'unavailable' : snapshot.native_state === 'unknown' ? 'unknown' : 'observed';
  const changed = wt.native_source_state !== source;
  wt.native_source_state = source; wt.last_error = source === 'observed' ? null : 'Claude Code source unobserved';
  if (source !== 'observed') return changed;
  return applyNativeCoworkSnapshot(task, wt, snapshot, applyTaskStatusChange, 'code', wt.conversation_id) || changed;
}

// hold-v2 (lib/browser_cowork_hold_policy.js) serves a settled Cowork turn working by inference from the page's records (a running
// sub-agent, its hand-back, a settle's 15 s): such a hold rests on a page still observing the session, and this route has no
// freshness rule (an idle settled session's retained history is still its source). So an active watch notes the hold its turn was
// served under (native_served_hold). When no page observes the session any more (its tab closed or the server restarted: no snapshot
// of the session; its history lost: the store states its source unavailable), or the policy itself cannot decide a sub-agent (served
// unknown), such a watch states its source unobserved and its row reads unknown (lib/signal_session/orchestra_live_poller.js
// taskLiveState), as the Code route serves a lost page (applyBrowserCodeSnapshot), never working for good. An observed snapshot then
// applies as before; a watch no hold kept working reads every snapshot exactly as before.
//
// Chat Watch 0.9.72 (Kaj's decision 2026-11-16: "when a hidden or frozen tab can't be read while a job or wake-up is still pending,
// the row shows Unknown, not Done"): the store serves a session whose pages stopped reading while its row's own work is pending
// unknown (served_hold page_unread: lib/browser_chat.js), and the watch, active or finished, states its source unknown while it lasts
// (a served-done row too: its job or wake is pending, so nothing shows the work finished). Where no page observes the session any more
// (its tab left the chat or closed: no snapshot), a served-done row whose page last stated a background job running or a one-shot wake
// pending (native_outstanding, noted from each observed snapshot of a page that states its reads) states its source unavailable, as a
// held row does. Done with nothing pending stays done, a cancelled row stays cancelled, and the next observed snapshot clears it.
function applyBrowserCoworkSnapshot(task, snapshot, applyTaskStatusChange) {
  const wt = task.watch_tracking || task.paused_watch_tracking || task.completed_watch_tracking;
  if (!isBrowserCowork(wt) || snapshot && snapshot.conversation_id !== wt.conversation_id) return false;
  const observed = !!snapshot && snapshot.source_available !== false && !!snapshot.native_turn_id && snapshot.native_state !== 'unknown';
  if (!observed) {
    // A sub-agent served unknown: one its records cannot decide, or a research whose source the bound reader lost (Chat Watch 0.9.69).
    const undecided = snapshot?.native_state === 'unknown' && (snapshot.served_hold?.kind === 'sub_agent' && snapshot.served_hold.ambiguous === true
      || snapshot.served_hold?.kind === 'research' && snapshot.served_hold.unreadable === true);
    // The session's pages stopped reading while the row's own work is pending, or no page observes it while its done row's job or wake
    // is pending (Chat Watch 0.9.72, above): active or finished, unless the finished one is a cancel.
    const finished = task.watch_tracking !== wt;
    const unread = !(finished && wt.clear_cancelled) && (snapshot?.native_state === 'unknown' && snapshot.served_hold?.kind === 'page_unread'
      || !snapshot && finished && ['jobs', 'wakes'].includes(wt.native_outstanding));
    if (!unread && (task.watch_tracking !== wt || !(wt.native_served_hold || undecided))) return false;
    const source = snapshot && snapshot.source_available !== false ? 'unknown' : 'unavailable';
    if (wt.native_source_state === source) return false;
    wt.native_source_state = source; wt.last_error = 'Claude Cowork source unobserved';
    return true;
  }
  let changed = false;
  if (Object.hasOwn(wt, 'native_source_state')) { delete wt.native_source_state; wt.last_error = null; changed = true; }
  changed = applyNativeCoworkSnapshot(task, wt, snapshot, applyTaskStatusChange, 'cowork', wt.conversation_id) || changed;
  // The hold the watch now reflects (none once the turn settled, a timed hold released, or the row served without one).
  if (wt.native_turn_id === snapshot.native_turn_id && wt.native_sequence === snapshot.native_sequence && wt.native_state === snapshot.native_state) {
    const hold = snapshot.native_state === 'working' && snapshot.served_hold?.kind && snapshot.served_hold.released !== true ? snapshot.served_hold.kind : '';
    if ((wt.native_served_hold || '') !== hold) { if (hold) wt.native_served_hold = hold; else delete wt.native_served_hold; changed = true; }
  }
  // A served-done row's pending work as its page last stated it (Chat Watch 0.9.72, above), on the watch the task now holds (a finish
  // above made a finished copy of it).
  const current = task.watch_tracking || task.paused_watch_tracking || task.completed_watch_tracking;
  if (isBrowserCowork(current) && current.conversation_id === wt.conversation_id) {
    const pending = snapshot.native_state === 'done' && ['jobs', 'wakes'].includes(snapshot.outstanding_work) ? snapshot.outstanding_work : '';
    if ((current.native_outstanding || '') !== pending) { if (pending) current.native_outstanding = pending; else delete current.native_outstanding; changed = true; }
  }
  return changed;
}

// Design's sequence is observer transport order, scoped to the selected tab and page epoch.
// Its reducer requires a native outer-loop finish; DOM idle and a restored old finish cannot
// clear a watch. Availability is separate from the last proven generation retained below.
function applyBrowserDesignSnapshot(task, snapshot, applyTaskStatusChange, nowMs = Date.now()) {
  const wt = task.watch_tracking || task.paused_watch_tracking || task.completed_watch_tracking;
  if (wt?.kind !== 'browser_chat' || wt.provider !== 'claude' || wt.surface !== 'design') return false;
  if (snapshot && (snapshot.provider !== wt.provider || snapshot.surface !== 'design'
    || snapshot.conversation_id !== wt.conversation_id || snapshot.tab_id !== wt.tab_id)) return false;
  const id = parseDesignIdentity(wt.conversation_id);
  const ordinal = value => typeof value === 'string' && /^\d{1,20}$/.test(value);
  const token = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(value);
  const epoch = snapshot?.source_epoch;
  const sequence = snapshot?.observation_sequence;
  const sameEpoch = wt.source_epoch === epoch;
  const stale = sameEpoch && ordinal(sequence) && ordinal(wt.observation_sequence)
    && BigInt(sequence) < BigInt(wt.observation_sequence);
  const olderGeneration = wt.native_turn_epoch === epoch && ordinal(wt.native_turn_sequence)
    && ordinal(snapshot?.native_turn_sequence)
    && (BigInt(snapshot.native_turn_sequence) < BigInt(wt.native_turn_sequence)
      || (snapshot.native_turn_id !== wt.native_turn_id && BigInt(snapshot.native_turn_sequence) === BigInt(wt.native_turn_sequence)));
  const gates = Array.isArray(snapshot?.pending_gates) ? snapshot.pending_gates : [];
  const gate = gates[0];
  let sourceState = 'observed', error = '';
  if (!id || id.conversation_id !== wt.conversation_id || wt.project_id !== id.project_id
    || wt.chat_id !== id.chat_id || !Number.isInteger(wt.tab_id) || wt.tab_id <= 0) {
    sourceState = 'error'; error = 'Invalid Claude Design selected-tab binding';
  } else if (!snapshot || snapshot.source_available !== true) {
    sourceState = 'unavailable'; error = snapshot?.source_error || 'Selected Claude Design tab unavailable';
  } else if (snapshot.project_id !== id.project_id || snapshot.chat_id !== id.chat_id
    || !token(epoch) || !ordinal(sequence)) {
    sourceState = 'error'; error = 'Claude Design observation identity or order missing';
  } else if (stale || olderGeneration) {
    sourceState = 'unknown'; error = 'Claude Design observation predates the retained selected-tab state';
  } else if (snapshot.native_state === 'error') {
    sourceState = 'error'; error = snapshot.source_error || 'Claude Design generation error';
  } else if (snapshot.native_state === 'unknown' || !token(snapshot.native_turn_id)
    || !['working', 'needs_input', 'done', 'cancelled'].includes(snapshot.native_state)
    || (snapshot.native_state === 'needs_input' && (!gate || gate.kind !== 'question'
      || !token(gate.request_id) || gate.question_id !== gate.request_id))
    || (['done', 'cancelled'].includes(snapshot.native_state) && !token(snapshot.native_assistant_id))
    || (snapshot.native_state !== 'needs_input' && !ordinal(snapshot.native_turn_sequence))) {
    sourceState = 'unknown'; error = snapshot.source_error || 'Claude Design state unknown';
  } else if (snapshot.source_error) {
    sourceState = 'error'; error = snapshot.source_error;
  }
  error = String(error).slice(0, 500);
  let changed = wt.native_source_state !== sourceState || wt.last_error !== (error || null);
  wt.native_source_state = sourceState;
  wt.last_error = error || null;
  wt.last_seen_at = new Date(nowMs).toISOString();
  if (!stale && token(epoch) && ordinal(sequence)) {
    changed ||= wt.source_epoch !== epoch || wt.observation_sequence !== sequence;
    wt.source_epoch = epoch;
    wt.observation_sequence = sequence;
  }
  if (sourceState !== 'observed') return changed;
  const sameGeneration = wt.native_turn_epoch === epoch && wt.native_turn_id === snapshot.native_turn_id
    && wt.native_turn_sequence === snapshot.native_turn_sequence;
  // A terminal generation stays closed unless a later exact question invalidates that same
  // completed assistant's terminal. Cancellation cannot be undone by an outstanding gate.
  if (sameGeneration && !task.watch_tracking && !task.paused_watch_tracking) {
    const correctsQuestion = wt.native_state === 'done' && !wt.clear_cancelled
      && snapshot.native_state === 'needs_input' && token(snapshot.native_terminal_assistant_id)
      && snapshot.native_terminal_assistant_id === (wt.native_terminal_assistant_id || wt.native_assistant_id);
    if (!correctsQuestion) {
      if (snapshot.native_state !== wt.native_state) {
        wt.native_source_state = 'unknown';
        wt.last_error = 'Claude Design observation conflicts with the retained terminal generation';
        return true;
      }
      return changed;
    }
  }
  const unchanged = sameGeneration && wt.native_state === snapshot.native_state
    && (snapshot.native_state !== 'needs_input' || wt.native_request_id === gate.request_id);
  if (unchanged) { wt.native_sequence = sequence; return changed; }
  if (!task.watch_tracking) resumeWatchTracking(task, wt, applyTaskStatusChange, { preserveLinkedAt: true });
  Object.assign(wt, { native_turn_epoch: epoch, native_turn_id: snapshot.native_turn_id,
    native_turn_sequence: snapshot.native_turn_sequence, native_sequence: sequence,
    native_assistant_id: snapshot.native_assistant_id || '', native_state: snapshot.native_state,
    native_terminal_assistant_id: snapshot.native_terminal_assistant_id
      || (['done', 'cancelled'].includes(snapshot.native_state) ? snapshot.native_assistant_id : ''),
    source_kind: 'frontend_observation', native_request_id: '', native_question_id: '', native_gate_turn_id: '',
    native_gate_round: null });
  if (snapshot.native_state === 'working') return true;
  if (snapshot.native_state === 'needs_input') {
    markHumanGateWatchClear(wt, 'question', { session_id: wt.conversation_id, updated_at: snapshot.updated_at },
      new Date(nowMs).toISOString());
    wt.native_request_id = gate.request_id;
    wt.native_question_id = gate.question_id;
    wt.native_gate_turn_id = gate.ask_turn_id || '';
    wt.native_gate_round = gate.round ?? null;
    task.last_watch_clear = watchClearInfo(wt);
  } else if (snapshot.native_state === 'cancelled') {
    markCancelledWatchClear(wt, snapshot.updated_at || new Date(nowMs).toISOString());
  }
  if (task.status === 'waiting') applyTaskStatusChange(task, 'todo');
  else task.waiting_since = null;
  task.watch_tracking = null;
  task.cursor_tracking = null;
  recordWatchFinished(task, wt);
  return true;
}

function applyClaudeHubSnapshot(task, snapshot) {
  const wt = task.watch_tracking || task.paused_watch_tracking || task.completed_watch_tracking;
  if (!isClaudeHubTracking(wt)) return false;
  const available = snapshot?.source_kind === CLAUDE_HUB_SOURCE && snapshot.session_id === wt.session_id
    && snapshot.cache_owner_sha256 === wt.cache_owner_sha256 && snapshot.source_available === true;
  const state = available ? 'unknown' : 'unavailable';
  const error = available ? 'Retained history only; current activity unavailable' : 'Retained hub source unavailable or account owner changed';
  const changed = wt.native_source_state !== state || wt.native_state !== 'unknown' || wt.last_error !== error;
  wt.native_source_state = state; wt.native_state = 'unknown'; wt.last_error = error;
  return changed;
}

function isClaudeCoworkCommandCancelPolicy(value) {
  return value?.mechanism_policy_version===2 && Array.isArray(value.mechanism_features)
    && value.mechanism_features.every(f=>typeof f==='string')
    && ['gates,stable-gate-input,command-cancel-v1','gates,children,stable-gate-input,command-cancel-v1','gates,children,stable-gate-input,command-cancel-v1,fork-child-completion-v1','gates,children,stable-gate-input,command-cancel-v1,fork-child-completion-v1,fork-background-v1','gates,children,stable-gate-input,command-cancel-v1,fork-child-completion-v1,fork-background-v1,monitor-work-v1','gates,children,stable-gate-input,command-cancel-v1,fork-child-completion-v1,fork-background-v1,monitor-work-v1,monitor-stop-cache-v1','gates,children,stable-gate-input,command-cancel-v1,fork-child-completion-v1,fork-background-v1,monitor-work-v1,monitor-stop-cache-v1,one-shot-cron-work-v1','gates,children,stable-gate-input,command-cancel-v1,fork-child-completion-v1,fork-background-v1,monitor-work-v1,monitor-stop-cache-v1,one-shot-cron-work-v1,hold-v2']
      .includes(value.mechanism_features.join(','));
}

function isClaudeCoworkForkBackgroundPolicy(value) {
  return value?.mechanism_policy_version===2 && Array.isArray(value.mechanism_features)
    && ['gates,children,stable-gate-input,fork-child-completion-v1,fork-background-v1','gates,children,stable-gate-input,fork-child-completion-v1,fork-background-v1,monitor-work-v1','gates,children,stable-gate-input,command-cancel-v1,fork-child-completion-v1,fork-background-v1','gates,children,stable-gate-input,command-cancel-v1,fork-child-completion-v1,fork-background-v1,monitor-work-v1','gates,children,stable-gate-input,command-cancel-v1,fork-child-completion-v1,fork-background-v1,monitor-work-v1,monitor-stop-cache-v1','gates,children,stable-gate-input,command-cancel-v1,fork-child-completion-v1,fork-background-v1,monitor-work-v1,monitor-stop-cache-v1,one-shot-cron-work-v1','gates,children,stable-gate-input,command-cancel-v1,fork-child-completion-v1,fork-background-v1,monitor-work-v1,monitor-stop-cache-v1,one-shot-cron-work-v1,hold-v2'].includes(value.mechanism_features.join(','));
}

function isClaudeCoworkMonitorWorkPolicy(value) {
  return isClaudeCoworkForkBackgroundPolicy(value) && value.mechanism_features.includes('monitor-work-v1');
}

function isClaudeCoworkOneShotCronPolicy(value) {
  return value?.mechanism_policy_version === 2 && Array.isArray(value.mechanism_features)
    && value.mechanism_features.every(f => typeof f === 'string')
    && value.mechanism_features.join(',') .replace(/,hold-v2$/,'') === 'gates,children,stable-gate-input,command-cancel-v1,fork-child-completion-v1,fork-background-v1,monitor-work-v1,monitor-stop-cache-v1,one-shot-cron-work-v1';
}
function projectClaudeCoworkHookScheduledTasks(value) {
  if (!isClaudeCoworkOneShotCronPolicy(value)) return null;
  const rows=value.native_scheduled_tasks,count=value.pending_schedule_count;
  const seq=v=>typeof v==='string'&&/^[1-9][0-9]{0,19}$/.test(v);
  const id=v=>typeof v==='string'&&/^[A-Za-z0-9_.:-]{1,200}$/.test(v);
  const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(v);
  const date=v=>typeof v==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(Date.parse(v)).toISOString()===v;
  const keys=['task_id','kind','launch_tool_use_id','prompt_id','launch_sequence','native_sequence','native_state','source_available','lifecycle_available','ownership','started_at','updated_at','completed_at','schedule','recurring','execution_prompt_id','terminal_kind'];
  if(!Array.isArray(rows)||rows.length>1||Reflect.ownKeys(rows).length!==rows.length+1||![0,1].includes(count)||!seq(value.native_sequence)||!seq(value.native_turn_sequence)||BigInt(value.native_turn_sequence)>BigInt(value.native_sequence)||!uuid(value.native_turn_id)
    ||typeof value.source_epoch!=='string'||!/^[a-f0-9]{64}$/.test(value.source_epoch))return null;
  const projected=[];
  for(const row of rows){
    if(!row||typeof row!=='object'||Array.isArray(row)||Reflect.ownKeys(row).length!==keys.length||!keys.every(k=>{const d=Object.getOwnPropertyDescriptor(row,k);return d&&Object.hasOwn(d,'value')&&d.enumerable;})
      ||!id(row.task_id)||!id(row.launch_tool_use_id)||row.kind!=='one_shot_cron'||!uuid(row.prompt_id)
      ||!seq(row.launch_sequence)||!seq(row.native_sequence)||BigInt(row.launch_sequence)>=BigInt(row.native_sequence)||BigInt(row.native_sequence)>BigInt(value.native_sequence)
      ||row.prompt_id!==value.native_turn_id&&BigInt(row.launch_sequence)>=BigInt(value.native_turn_sequence)
      ||!['working','unknown','done'].includes(row.native_state)||typeof row.source_available!=='boolean'||typeof row.lifecycle_available!=='boolean'
      ||row.ownership!=='exact_cron_create_result_id'||!date(row.started_at)||!date(row.updated_at)||Date.parse(row.updated_at)<Date.parse(row.started_at)
      ||typeof row.schedule!=='string'||row.schedule.length>100||!/^(?:[0-9*/,\-]+ +){4}[0-9*/,\-]+$/.test(row.schedule)||row.recurring!==false
      ||row.execution_prompt_id!==''&&!uuid(row.execution_prompt_id))return null;
    const complete=row.completed_at!=='';
    if(complete?(!date(row.completed_at)||row.completed_at!==row.updated_at||Date.parse(row.completed_at)<Date.parse(row.started_at)
      ||row.terminal_kind!=='observed_matching_prompt_completed'||!uuid(row.execution_prompt_id)||row.execution_prompt_id!==value.native_turn_id||row.native_state==='working'||count!==0)
      :row.native_state==='done'||row.terminal_kind!==''||count!==1)return null;
    const available=value.source_available===true&&value.lifecycle_available===true&&row.source_available&&row.lifecycle_available;
    projected.push({...row,native_state:available?row.native_state:'unknown',source_available:available,lifecycle_available:available});
  }
  return {native_scheduled_tasks:projected,pending_schedule_count:count};
}

function projectClaudeCoworkHookBackgroundTasks(value) {
  if (!isClaudeCoworkMonitorWorkPolicy(value)) return null;
  const rows = value.native_background_tasks, count = value.pending_background_task_count;
  const seq = v => typeof v === 'string' && /^\d{1,20}$/.test(v);
  const id = v => typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(v);
  const uuid = v => typeof v === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(v);
  const date = v => typeof v === 'string' && v.length <= 30 && Number.isFinite(Date.parse(v));
  const keys = ['task_id','kind','launch_tool_use_id','prompt_id','launch_sequence','native_sequence','native_state',
    'stop_requested','source_available','lifecycle_available','ownership','started_at','updated_at'];
  const terminal = value.mechanism_features.includes('monitor-stop-cache-v1');
  const retainedTerminal = row => isClaudeCoworkOneShotCronPolicy(value) && row.native_state==='unknown'
    && row.source_available===false && row.lifecycle_available===false && row.completed_at!=='';
  if (terminal) keys.push('completed_at','terminal_kind');
  if (!Array.isArray(rows) || rows.length > 32 || !Number.isInteger(count) || count < 0 || count > 32
    || !seq(value.native_sequence) || !seq(value.native_turn_sequence)) return null;
  const seen = new Set(), projected = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Object.keys(row).length !== keys.length || !keys.every(k => Object.hasOwn(row,k))
      || !id(row.task_id) || !id(row.launch_tool_use_id) || row.kind !== 'monitor' || !uuid(row.prompt_id)
      || !seq(row.launch_sequence) || !seq(row.native_sequence) || BigInt(row.launch_sequence) <= 0n
      || BigInt(row.launch_sequence) >= BigInt(row.native_sequence) || BigInt(row.native_sequence) > BigInt(value.native_sequence)
      || row.prompt_id !== value.native_turn_id && BigInt(row.launch_sequence) >= BigInt(value.native_turn_sequence)
      || !['working','unknown',...(terminal?['done']:[])].includes(row.native_state) || typeof row.stop_requested !== 'boolean'
      || typeof row.source_available !== 'boolean' || typeof row.lifecycle_available !== 'boolean'
      || row.ownership !== 'exact_monitor_result_task_id' || !date(row.started_at) || !date(row.updated_at)
      || Date.parse(row.updated_at) < Date.parse(row.started_at) || seen.has(row.task_id)) return null;
    if (terminal && (row.native_state === 'done' || retainedTerminal(row) ? row.stop_requested !== true || !date(row.completed_at)
      || Date.parse(row.completed_at) < Date.parse(row.started_at) || row.terminal_kind !== 'native_task_registry_stopped'
      : row.completed_at !== '' || row.terminal_kind !== '')) return null;
    if (isClaudeCoworkOneShotCronPolicy(value) && row.completed_at!=='' && row.completed_at!==row.updated_at) return null;
    seen.add(row.task_id);
    const available = value.source_available === true && value.lifecycle_available === true
      && row.source_available && row.lifecycle_available;
    projected.push({...row,native_state:available ? row.native_state : 'unknown',source_available:available,lifecycle_available:available});
  }
  if (count < rows.filter(row => row.native_state !== 'done' && !retainedTerminal(row)).length) return null;
  return {native_background_tasks:projected,pending_background_task_count:count};
}

// Children are an explicitly selected source capability, never inferred from a
// generic agent list. Return only bounded native identity/lifecycle metadata.
function projectClaudeCoworkHookChildren(value) {
  const features = value?.mechanism_features;
  if (value?.mechanism_policy_version !== 2 || !Array.isArray(features)
    || !features.every(f => typeof f === 'string')
    || !['gates,children', 'gates,children,stable-gate-input','gates,children,stable-gate-input,command-cancel-v1','gates,children,stable-gate-input,fork-child-completion-v1','gates,children,stable-gate-input,command-cancel-v1,fork-child-completion-v1','gates,children,stable-gate-input,fork-child-completion-v1,fork-background-v1','gates,children,stable-gate-input,fork-child-completion-v1,fork-background-v1,monitor-work-v1','gates,children,stable-gate-input,command-cancel-v1,fork-child-completion-v1,fork-background-v1','gates,children,stable-gate-input,command-cancel-v1,fork-child-completion-v1,fork-background-v1,monitor-work-v1','gates,children,stable-gate-input,command-cancel-v1,fork-child-completion-v1,fork-background-v1,monitor-work-v1,monitor-stop-cache-v1','gates,children,stable-gate-input,command-cancel-v1,fork-child-completion-v1,fork-background-v1,monitor-work-v1,monitor-stop-cache-v1,one-shot-cron-work-v1','gates,children,stable-gate-input,command-cancel-v1,fork-child-completion-v1,fork-background-v1,monitor-work-v1,monitor-stop-cache-v1,one-shot-cron-work-v1,hold-v2'].includes(features.join(','))) return null;
  const children = value.native_children, count = value.pending_child_count;
  const seq = v => typeof v === 'string' && /^\d{1,20}$/.test(v);
  const id = v => typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(v);
  const date = v => typeof v === 'string' && v.length <= 30 && Number.isFinite(Date.parse(v));
  if (!Array.isArray(children) || children.length > 64 || !Number.isInteger(count) || count < 0 || count > 64
    || !seq(value.native_sequence)) return null;
  const workSet = isClaudeCoworkForkBackgroundPolicy(value);
  const owner = c => c.prompt_id === value.native_turn_id || workSet && typeof c.prompt_id === 'string'
    && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(c.prompt_id) && seq(c.launch_sequence)
    && seq(value.native_turn_sequence) && BigInt(c.launch_sequence) < BigInt(value.native_turn_sequence);
  const rows = [], identities = new Set();
  for (const c of children) {
    if (!c || !id(c.agent_id) || !id(c.launch_tool_use_id) || !owner(c)
      || !seq(c.round_sequence) || !seq(c.launch_sequence) || !seq(c.native_sequence)
      || BigInt(c.launch_sequence) <= 0n || BigInt(c.launch_sequence) >= BigInt(c.round_sequence) || BigInt(c.round_sequence) > BigInt(c.native_sequence)
      || BigInt(c.native_sequence) > BigInt(value.native_sequence)
      || !['working','needs_input','done','unknown'].includes(c.native_state)
      || typeof c.source_available !== 'boolean' || typeof c.lifecycle_available !== 'boolean'
      || !['unique_pending_foreground_launch','explicit_parent_tool_use_id'].includes(c.ownership)
      || !date(c.started_at) || !date(c.updated_at) || c.completed_at !== '' && !date(c.completed_at)) return null;
    if (isClaudeCoworkOneShotCronPolicy(value) && (c.completed_at!==''
      ? c.completed_at!==c.updated_at||Date.parse(c.completed_at)<Date.parse(c.started_at)
        ||c.native_state!=='done'&&!(c.native_state==='unknown'&&c.source_available===false&&c.lifecycle_available===false)
      : c.native_state==='done')) return null;
    const key = c.agent_id + ':' + c.round_sequence;
    if (identities.has(key)) return null;
    identities.add(key);
    const available = value.source_available === true && value.lifecycle_available === true
      && c.source_available && c.lifecycle_available;
    rows.push({agent_id:c.agent_id,launch_tool_use_id:c.launch_tool_use_id,prompt_id:c.prompt_id,
      round_sequence:c.round_sequence,launch_sequence:c.launch_sequence,native_sequence:c.native_sequence,
      native_state:available ? c.native_state : 'unknown',source_available:available,lifecycle_available:available,
      ownership:c.ownership,started_at:c.started_at,updated_at:c.updated_at,completed_at:c.completed_at});
  }
  if (value.source_available === true && value.lifecycle_available === true
    && count < children.filter(c => ['working','needs_input'].includes(c.native_state)).length) return null;
  return {mechanism_features:[...features],pending_child_count:count,native_children:rows};
}

// Only the exact enrolled SDK can supply a foreground lifecycle. Receiver health
// and an old terminal are insufficient: absent native evidence stays Unknown.
function applyClaudeCoworkHookSnapshot(task, snapshot, applyTaskStatusChange, nowMs = Date.now()) {
  const wt = task.watch_tracking || task.paused_watch_tracking || task.completed_watch_tracking;
  if (!isClaudeCoworkHookTracking(wt)) return false;
  const identity = snapshot?.source_kind === COWORK_HOOK_SOURCE && snapshot.session_id === wt.session_id
    && snapshot.enrollment_id === wt.enrollment_id;
  const v2 = identity && snapshot.mechanism_policy_version === 2;
  const workSetSelected = isClaudeCoworkForkBackgroundPolicy(wt);
  const workSetDeclared = isClaudeCoworkForkBackgroundPolicy(snapshot);
  const workSetMetadata = !(workSetSelected || workSetDeclared) || workSetSelected && workSetDeclared
    && snapshot.currentness_claim===false && snapshot.scope===(snapshot.native_state==='cancelled' ? 'latest_observed_sdk_tool' : 'observed_sdk_work_set');
  const cancelSelected = isClaudeCoworkCommandCancelPolicy(wt);
  const cancelDeclared = v2 && Array.isArray(snapshot.mechanism_features) && snapshot.mechanism_features.includes('command-cancel-v1');
  const cancelEnabled = v2 && isClaudeCoworkCommandCancelPolicy(snapshot);
  const cancelMetadata = !cancelDeclared || cancelEnabled && snapshot.cancellation_scope==='latest_observed_sdk_tool'
    && snapshot.currentness_claim===false && ['latest_observed_foreground_turn','latest_observed_sdk_tool',...(workSetDeclared?['observed_sdk_work_set']:[])].includes(snapshot.scope)
    && (snapshot.native_state!=='cancelled' || snapshot.scope==='latest_observed_sdk_tool'
      && typeof snapshot.native_terminal_event_id==='string' && /^[A-Za-z0-9_.:-]{1,100}$/.test(snapshot.native_terminal_event_id)
      && typeof snapshot.native_terminal_at==='string' && Number.isFinite(Date.parse(snapshot.native_terminal_at))
      && Date.parse(snapshot.native_terminal_at)<=nowMs && Array.isArray(snapshot.pending_gates) && snapshot.pending_gates.length===0);
  // A fork completion policy is part of the selected binding, not a capability
  // a later snapshot may add or remove while committing a terminal.
  const forkSelected = Array.isArray(wt.mechanism_features) && wt.mechanism_features.includes('fork-child-completion-v1');
  const forkDeclared = v2 && Array.isArray(snapshot.mechanism_features) && snapshot.mechanism_features.includes('fork-child-completion-v1');
  const forkPolicySame = !(forkSelected || forkDeclared) || isDeepStrictEqual(wt.mechanism_features,snapshot.mechanism_features);
  const childrenSelected = Array.isArray(wt.mechanism_features) && wt.mechanism_features.includes('children');
  const childrenEnabled = v2 && Array.isArray(snapshot.mechanism_features) && snapshot.mechanism_features.includes('children');
  const children = childrenEnabled ? projectClaudeCoworkHookChildren(snapshot) : null;
  const monitorSelected = isClaudeCoworkMonitorWorkPolicy(wt), monitorDeclared = isClaudeCoworkMonitorWorkPolicy(snapshot);
  const monitors = monitorDeclared ? projectClaudeCoworkHookBackgroundTasks(snapshot) : null;
  const cronSelected=isClaudeCoworkOneShotCronPolicy(wt),cronDeclared=isClaudeCoworkOneShotCronPolicy(snapshot);
  const schedules=cronDeclared?projectClaudeCoworkHookScheduledTasks(snapshot):null;
  const cronEpochSame=!cronSelected||!wt.source_epoch||snapshot?.source_epoch===wt.source_epoch;
  const laterWorkTurn = !!snapshot && snapshot.source_epoch === wt.source_epoch && snapshot.native_turn_id !== wt.native_turn_id
    && /^\d{1,20}$/.test(snapshot.native_turn_sequence) && /^\d{1,20}$/.test(wt.native_turn_sequence)
    && BigInt(snapshot.native_turn_sequence) > BigInt(wt.native_turn_sequence);
  const monitorOwnerSame=(a,b)=>['task_id','prompt_id','launch_tool_use_id','launch_sequence','started_at','ownership'].every(k=>a[k]===b[k]);
  const monitorTerminalSame=(a,b)=>monitorOwnerSame(a,b)&&['completed_at','terminal_kind','stop_requested','native_sequence','updated_at'].every(k=>a[k]===b[k]);
  const monitorReceipts=cronSelected&&Array.isArray(wt.verified_background_task_terminals)?wt.verified_background_task_terminals:[];
  const monitorWasVerified=old=>monitorReceipts.some(r=>r.source_epoch===wt.source_epoch&&monitorTerminalSame(r,old));
  const stableMonitorOwners = !monitorSelected || !monitors || monitors.native_background_tasks.every(row => {
    const old = wt.native_background_tasks?.find(item => item.task_id === row.task_id);
    return (!old || (cronSelected ? monitorOwnerSame(old,row)&&BigInt(row.native_sequence)>=BigInt(old.native_sequence)&&Date.parse(row.updated_at)>=Date.parse(old.updated_at)
      : old.prompt_id === row.prompt_id && old.launch_tool_use_id === row.launch_tool_use_id && old.launch_sequence === row.launch_sequence))
      &&(!cronSelected||monitorReceipts.every(r=>r.source_epoch!==wt.source_epoch||r.task_id!==row.task_id||monitorTerminalSame(r,row)));
  }) && (wt.native_background_tasks || []).every(old => monitors.native_background_tasks.some(row => row.task_id === old.task_id)
    || laterWorkTurn && (cronSelected ? monitorWasVerified(old) : old.native_state === 'done' && old.source_available === true && old.lifecycle_available === true
      && old.stop_requested === true && old.terminal_kind === 'native_task_registry_stopped' && Number.isFinite(Date.parse(old.completed_at))));
  const scheduleOwnerSame=(a,b)=>['task_id','prompt_id','launch_tool_use_id','launch_sequence','started_at','schedule','recurring','ownership'].every(k=>a[k]===b[k]);
  const scheduleTerminalSame=(a,b)=>scheduleOwnerSame(a,b)&&a.completed_at===b.completed_at&&a.terminal_kind===b.terminal_kind&&a.execution_prompt_id===b.execution_prompt_id;
  const receipt=wt.verified_scheduled_task_terminal;
  const terminalWasVerified=old=>receipt?.source_epoch===wt.source_epoch&&scheduleTerminalSame(receipt,old);
  const stableScheduleOwners=!cronSelected||!schedules||schedules.native_scheduled_tasks.every(row=>{
    const old=wt.native_scheduled_tasks?.find(item=>item.task_id===row.task_id);
    return (!old||scheduleOwnerSame(old,row)&&BigInt(row.native_sequence)>=BigInt(old.native_sequence)&&Date.parse(row.updated_at)>=Date.parse(old.updated_at)
      &&(!old.execution_prompt_id||old.execution_prompt_id===row.execution_prompt_id))
      &&(!receipt||receipt.source_epoch!==wt.source_epoch||receipt.task_id!==row.task_id||scheduleTerminalSame(receipt,row));
  })&&(wt.native_scheduled_tasks||[]).every(old=>schedules.native_scheduled_tasks.some(row=>row.task_id===old.task_id)
    ||laterWorkTurn&&terminalWasVerified(old));
  const childOwnerSame=(a,b)=>['agent_id','round_sequence','prompt_id','launch_tool_use_id','launch_sequence','started_at','ownership'].every(k=>a[k]===b[k]);
  const childTerminalSame=(a,b)=>childOwnerSame(a,b)&&['completed_at','native_sequence','updated_at'].every(k=>a[k]===b[k]);
  const childReceipts=cronSelected&&Array.isArray(wt.verified_child_terminals)?wt.verified_child_terminals:[];
  const childWasVerified=old=>childReceipts.some(r=>r.source_epoch===wt.source_epoch&&childTerminalSame(r,old));
  const stableChildOwners = !workSetSelected || !children || children.native_children.every(c => {
    const old=wt.native_children?.find(o=>o.agent_id===c.agent_id && o.round_sequence===c.round_sequence);
    return (!old || (cronSelected ? childOwnerSame(old,c)&&BigInt(c.native_sequence)>=BigInt(old.native_sequence)&&Date.parse(c.updated_at)>=Date.parse(old.updated_at)
      : old.prompt_id===c.prompt_id && old.launch_tool_use_id===c.launch_tool_use_id && old.launch_sequence===c.launch_sequence))
      &&(!cronSelected||childReceipts.every(r=>r.source_epoch!==wt.source_epoch||r.agent_id!==c.agent_id||r.round_sequence!==c.round_sequence||childTerminalSame(r,c)));
  }) && (wt.native_children || []).every(old => children.native_children.some(c => c.agent_id === old.agent_id && c.round_sequence === old.round_sequence)
    || laterWorkTurn && (cronSelected ? childWasVerified(old) : old.native_state === 'done' && old.source_available === true && old.lifecycle_available === true
      && Number.isFinite(Date.parse(old.completed_at))));
  const orderedChildren = !(childrenEnabled || cancelEnabled || cancelSelected) || ((!/^\d{1,20}$/.test(wt.native_sequence)
    || /^\d{1,20}$/.test(snapshot.native_sequence) && BigInt(snapshot.native_sequence) >= BigInt(wt.native_sequence))
    && (!wt.native_turn_id || wt.native_turn_id === snapshot.native_turn_id || !/^\d{1,20}$/.test(wt.native_turn_sequence)
      || /^\d{1,20}$/.test(snapshot.native_turn_sequence) && BigInt(snapshot.native_turn_sequence) > BigInt(wt.native_turn_sequence)));
  const retainedCancellation = cancelSelected && !task.watch_tracking && !task.paused_watch_tracking
    && wt.clear_cancelled===true && wt.native_turn_id===snapshot?.native_turn_id;
  const retainsTerminal = !retainedCancellation || snapshot.native_state==='cancelled'
    && wt.native_terminal_event_id===snapshot.native_terminal_event_id;
  const valid = (!cronSelected||[...(monitors?.native_background_tasks||[]),...(children?.native_children||[])].every(row=>Date.parse(row.updated_at)<=nowMs))
    && identity && forkPolicySame && workSetMetadata && stableChildOwners && stableMonitorOwners && stableScheduleOwners && cronEpochSame
    && (!(cronSelected||cronDeclared)||cronSelected&&cronDeclared&&schedules
      &&schedules.native_scheduled_tasks.every(row=>Date.parse(row.updated_at)<=nowMs)
      && !(['done','cancelled'].includes(snapshot.native_state)&&(schedules.pending_schedule_count>0
        ||schedules.native_scheduled_tasks.some(row=>row.native_state!=='done'||!row.source_available||!row.lifecycle_available))))
    && (!(monitorSelected || monitorDeclared) || monitorSelected && monitorDeclared && monitors
      // Hold policy v2 (P2): a settled Done may leave its Monitor work running beside it.
      && !((snapshot.native_state==='cancelled' || snapshot.native_state==='done'
        && !(Array.isArray(snapshot.mechanism_features) && snapshot.mechanism_features.includes('hold-v2'))) && (monitors.pending_background_task_count > 0
        || monitors.native_background_tasks.some(job => job.native_state !== 'done' || !job.source_available || !job.lifecycle_available))))
    && cancelMetadata && retainsTerminal && (!cancelSelected || cancelEnabled)
    && (!(cancelEnabled || cancelSelected) || orderedChildren) && (!childrenSelected || childrenEnabled) && (!childrenEnabled || children && orderedChildren
      && !(['done','cancelled'].includes(snapshot.native_state) && (children.pending_child_count > 0
        || children.native_children.some(c => c.native_state !== 'done' || !c.source_available || !c.lifecycle_available)))) && snapshot.source_available === true && snapshot.lifecycle_available === true
    && (['working', 'done'].includes(snapshot.native_state) || v2 && snapshot.native_state === 'needs_input' || cancelEnabled && snapshot.native_state === 'cancelled') && snapshot.native_turn_id
    && /^\d{1,20}$/.test(snapshot.native_turn_sequence) && /^\d{1,20}$/.test(snapshot.native_sequence)
    && snapshot.lease_expires_at_ms > nowMs && !snapshot.source_error;
  const state = valid ? 'observed' : identity && snapshot.source_available === true ? 'unknown' : 'unavailable';
  const error = valid ? null : String(snapshot?.source_error || 'Cowork hook lifecycle unavailable').slice(0,500);
  let changed = wt.native_source_state !== state || wt.last_error !== error || wt.lifecycle_available !== valid;
  const trackingScope = cancelEnabled && snapshot.native_state==='cancelled' && cancelMetadata
    ? 'latest_observed_sdk_tool' : cancelSelected && !valid && ['latest_observed_sdk_tool','latest_observed_foreground_turn'].includes(wt.tracking_scope)
      ? wt.tracking_scope : workSetSelected ? 'observed_sdk_work_set' : 'latest_observed_foreground_turn';
  if((cancelEnabled || cancelSelected || workSetSelected) && wt.tracking_scope!==trackingScope) changed=true;
  Object.assign(wt, {native_source_state:state, last_error:error, lifecycle_available:valid,
    tracking_scope:trackingScope, last_seen_at:new Date(nowMs).toISOString()});
  if (workSetSelected) Object.assign(wt,{scope:trackingScope,currentness_claim:false});
  if (identity) Object.assign(wt,{...(cronEpochSame?{source_epoch:snapshot.source_epoch}:{}),
    lease_expires_at_ms:snapshot.lease_expires_at_ms});
  if (v2) Object.assign(wt, {mechanism_policy_version:2,
    pending_gates:valid && Array.isArray(snapshot.pending_gates) ? snapshot.pending_gates : []});
  if (cancelEnabled || cancelSelected) {
    if((cancelEnabled && !isDeepStrictEqual(wt.mechanism_features,snapshot.mechanism_features)) || wt.scope!==trackingScope)changed=true;
    Object.assign(wt,{...(cancelEnabled&&forkPolicySame?{mechanism_features:[...snapshot.mechanism_features]}:{}),
      scope:trackingScope,cancellation_scope:'latest_observed_sdk_tool',currentness_claim:false});
  }
  if (childrenEnabled || childrenSelected) {
    const projected = children && orderedChildren && forkPolicySame && stableChildOwners && (!cronSelected||identity&&cronEpochSame) ? {...children, native_children:children.native_children.map(c => valid ? c
      : {...c,native_state:'unknown',source_available:false,lifecycle_available:false})}
      : workSetSelected && (!stableChildOwners||cronSelected&&(!identity||!cronEpochSame||!children||!forkPolicySame))
        ? {mechanism_features:wt.mechanism_features,native_children:(wt.native_children||[]).map(c=>({...c,native_state:'unknown',source_available:false,lifecycle_available:false})),pending_child_count:wt.pending_child_count||0}
        : {mechanism_features:wt.mechanism_features || snapshot.mechanism_features, native_children:[],pending_child_count:0};
    if (!isDeepStrictEqual(wt.native_children, projected.native_children)
      || wt.pending_child_count !== projected.pending_child_count
      || !isDeepStrictEqual(wt.mechanism_features, projected.mechanism_features)) changed = true;
    Object.assign(wt, projected);
  }
  if (monitorSelected || monitorDeclared) {
    const original = monitors && stableMonitorOwners && orderedChildren && forkPolicySame && (!cronSelected||identity&&cronEpochSame) ? monitors
      : {native_background_tasks:wt.native_background_tasks || [],pending_background_task_count:wt.pending_background_task_count || 0};
    const projected = {...original,native_background_tasks:original.native_background_tasks.map(row => valid ? row
      : {...row,native_state:'unknown',source_available:false,lifecycle_available:false})};
    if (!isDeepStrictEqual(wt.native_background_tasks,projected.native_background_tasks)
      || wt.pending_background_task_count !== projected.pending_background_task_count) changed = true;
    Object.assign(wt,projected);
  }
  if(cronSelected&&valid){
    const verifiedMonitors=wt.native_background_tasks.filter(row=>row.native_state==='done'&&row.source_available&&row.lifecycle_available)
      .map(row=>({source_epoch:wt.source_epoch,...row}));
    const verifiedChildren=wt.native_children.filter(row=>row.native_state==='done'&&row.source_available&&row.lifecycle_available&&Number.isFinite(Date.parse(row.completed_at)))
      .map(row=>({source_epoch:wt.source_epoch,...row}));
    if(!isDeepStrictEqual(wt.verified_background_task_terminals,verifiedMonitors)||!isDeepStrictEqual(wt.verified_child_terminals,verifiedChildren))changed=true;
    wt.verified_background_task_terminals=verifiedMonitors;wt.verified_child_terminals=verifiedChildren;
  }
  if(cronSelected||cronDeclared){
    const original=identity&&cronEpochSame&&schedules&&stableScheduleOwners&&orderedChildren&&forkPolicySame?schedules
      :{native_scheduled_tasks:wt.native_scheduled_tasks||[],pending_schedule_count:wt.pending_schedule_count||0};
    const projected={...original,native_scheduled_tasks:original.native_scheduled_tasks.map(row=>valid?row
      :{...row,native_state:'unknown',source_available:false,lifecycle_available:false})};
    if(!isDeepStrictEqual(wt.native_scheduled_tasks,projected.native_scheduled_tasks)||wt.pending_schedule_count!==projected.pending_schedule_count)changed=true;
    Object.assign(wt,projected);
    if(valid){const terminal=projected.native_scheduled_tasks.find(row=>row.native_state==='done'&&row.source_available&&row.lifecycle_available);
      const verified=terminal?{source_epoch:wt.source_epoch,...terminal}:null;
      if(!isDeepStrictEqual(wt.verified_scheduled_task_terminal,verified))changed=true;
      wt.verified_scheduled_task_terminal=verified;
    }
  }
  if (!valid) {
    if (identity) {
      wt.native_state = 'unknown';
      if (orderedChildren) Object.assign(wt,{native_turn_id:snapshot.native_turn_id || '',
        native_turn_sequence:snapshot.native_turn_sequence || '0',native_sequence:snapshot.native_sequence || '0'});
    }
    return changed;
  }
  if(retainedCancellation && valid){
    if(wt.native_state!=='cancelled')changed=true;
    wt.native_state='cancelled';return changed;
  }
  if (!task.watch_tracking && !task.paused_watch_tracking && wt.native_turn_id === snapshot.native_turn_id
    && snapshot.native_state === 'done') { wt.native_state = 'done'; return changed; }
  return applyNativeCoworkSnapshot(task, wt, snapshot, applyTaskStatusChange, 'desktop', wt.session_id) || changed;
}

function isClaudeCloudCoworkTracking(wt) {
  return wt?.kind === 'ide_agent' && wt.provider === 'claude_cowork'
    && wt.execution_mode === 'cloud' && wt.source === 'local' && wt.surface === 'desktop'
    && isCoworkSessionId(wt.session_id) && wt.session_id === wt.session_id.trim();
}

function applyClaudeCloudCoworkSnapshot(task, snapshot, applyTaskStatusChange, nowMs = Date.now()) {
  const wt = task.watch_tracking || task.paused_watch_tracking || task.completed_watch_tracking;
  if (!wt || wt.kind !== 'ide_agent' || wt.provider !== 'claude_cowork' || wt.execution_mode !== 'cloud') return false;
  let sourceState = 'observed', error = '';
  if (!isClaudeCloudCoworkTracking(wt)) {
    sourceState = 'error'; error = 'Invalid Claude desktop cloud binding';
  } else if (snapshot?.session_id && snapshot.session_id !== wt.session_id) {
    sourceState = 'error'; error = 'Claude desktop cloud snapshot session mismatch';
  } else if (!snapshot || snapshot.source_available !== true) {
    sourceState = 'unavailable'; error = snapshot?.source_error || 'Claude desktop cloud source unavailable';
  } else if (snapshot.session_id !== wt.session_id) {
    sourceState = 'error'; error = 'Claude desktop cloud snapshot identity missing';
  } else if (!snapshot.native_turn_id || !['working', 'needs_input', 'done', 'cancelled'].includes(snapshot.native_state)) {
    sourceState = 'unknown'; error = snapshot.source_error || 'Claude desktop cloud state unknown';
  } else if (snapshot.source_error) {
    sourceState = 'error'; error = snapshot.source_error;
  } else if ((/^\d{1,20}$/.test(wt.native_sequence) && /^\d{1,20}$/.test(snapshot.native_sequence)
    && BigInt(snapshot.native_sequence) < BigInt(wt.native_sequence))
    || (wt.native_turn_id && wt.native_turn_id !== snapshot.native_turn_id
      && /^\d{1,20}$/.test(wt.native_turn_sequence) && /^\d{1,20}$/.test(snapshot.native_turn_sequence)
      && BigInt(snapshot.native_turn_sequence) <= BigInt(wt.native_turn_sequence))) {
    sourceState = 'unknown'; error = 'Claude desktop cloud snapshot predates the retained native turn';
  }
  error = String(error).slice(0, 500);
  const changed = wt.native_source_state !== sourceState || wt.last_error !== (error || null);
  wt.native_source_state = sourceState;
  wt.last_error = error || null;
  wt.last_seen_at = new Date(nowMs).toISOString();
  // Cache gaps, read errors and foreign identities cannot use a local audit fallback or erase
  // the last proven native state. Availability is reported separately from the task lifecycle.
  if (sourceState !== 'observed') return changed;
  const desktop = wt.source_kind === 'claude-desktop-cowork-chrome';
  const origin = desktop && (wt.native_client_platform || null) !== (snapshot.native_client_platform || null);
  if (origin) wt.native_client_platform = snapshot.native_client_platform || null;
  const count = Number.isSafeInteger(snapshot.native_parent_tool_count) && snapshot.native_parent_tool_count >= 0
    ? snapshot.native_parent_tool_count : null;
  const toolsChanged = desktop && (wt.native_parent_tool_count ?? null) !== count;
  if (toolsChanged) wt.native_parent_tool_count = count;
  return applyNativeCoworkSnapshot(task, wt, snapshot, applyTaskStatusChange, 'desktop', wt.session_id)
    || changed || origin || toolsChanged;
}

function applyNativeCoworkSnapshot(task, wt, snapshot, applyTaskStatusChange, surface, sessionId) {
  const sameTurn = wt.native_turn_id === snapshot.native_turn_id;
  if (wt.native_turn_id && !sameTurn && /^\d{1,20}$/.test(wt.native_turn_sequence)
    && /^\d{1,20}$/.test(snapshot.native_turn_sequence)
    && BigInt(snapshot.native_turn_sequence) <= BigInt(wt.native_turn_sequence)) return false;
  if (/^\d{1,20}$/.test(wt.native_sequence) && /^\d{1,20}$/.test(snapshot.native_sequence)
    && BigInt(snapshot.native_sequence) < BigInt(wt.native_sequence)) return false;
  const gates = snapshot.pending_gates || [];
  if (sameTurn && !task.watch_tracking && !task.paused_watch_tracking) {
    const workerHandback = surface === 'code' || surface === 'cowork' || wt.source_kind === 'claude-desktop-cowork-chrome';
    // History can arrive after a live result: retaining that exact terminal and
    // discovering its still-open tools/gates invalidates the earlier done. A
    // partial history without the terminal is not evidence to rearm, and a
    // cancelled query never resumes merely because its interrupted tools remain.
    // A Code root that replied early is resumed in the same native turn when its background Agent ends: the
    // store states that hold (task_resume_hold, lib/browser_code.js) from the agent's terminal until the root's
    // own settle, so the served row is working through the resume, not only while one of its tools is open.
    // A Cowork worker resumes the same way after its settled turn (lib/browser_cowork.js resumes: the woken
    // turn's own root init naming no query, in the SDK the settle stated, opens it; a root result of that SDK settles it).
    const correctsCompletion = wt.native_state === 'done' && !wt.clear_cancelled
      && wt.native_terminal_event_id && snapshot.native_terminal_event_id === wt.native_terminal_event_id
      && ['working', 'needs_input'].includes(snapshot.native_state)
      && (snapshot.open_tool_count > 0 || gates.length > 0
        || workerHandback && snapshot.native_state === 'working' && snapshot.task_resume_hold === true);
    // After the user's Stop, a sub-agent that survived it ends and the parent takes its hand-back in a turn of its own (Kaj,
    // 2026-11-10, "Working, then Done"; lib/browser_code_hold_policy.js CANCELLED, lib/browser_cowork_hold_policy.js CANCELLATION): the browser
    // Code and Cowork stores state it (stop_hand_back) on that turn and on every state served from its settle, so a watch the Stop
    // cleared as cancelled re-arms on that turn, and its cancel becomes the turn's own end when the watch first sees it settled.
    const handBackAfterStop = workerHandback && wt.native_state === 'cancelled' && wt.clear_cancelled === true
      && wt.native_terminal_event_id && snapshot.native_terminal_event_id === wt.native_terminal_event_id
      && snapshot.stop_hand_back === true && ['working', 'needs_input', 'done'].includes(snapshot.native_state);
    // The user's Stop after the parent's reply ended the sub-agents that held the row (Kaj, 2026-11-11; lib/browser_code_hold_policy.js
    // LATE STOP, lib/browser_cowork_hold_policy.js CANCELLATION): the stores serve it cancelled once the worker's acknowledgement and every
    // such agent's end are read (stop_after_reply). A read that carried an agent's end before the acknowledgement served the row done, so
    // a watch that cleared that same turn as done takes the cancel.
    const doneBeforeLateStop = workerHandback && wt.native_state === 'done' && !wt.clear_cancelled
      && wt.native_terminal_event_id && snapshot.native_terminal_event_id === wt.native_terminal_event_id
      && snapshot.native_state === 'cancelled' && !!snapshot.stop_after_reply && typeof snapshot.stop_after_reply === 'object';
    if (!correctsCompletion && !handBackAfterStop && !doneBeforeLateStop) return false;
  }
  const gate = gates[0];
  const unchanged = sameTurn && wt.native_sequence === snapshot.native_sequence
    && wt.native_state === snapshot.native_state
    && (snapshot.native_state !== 'needs_input' || wt.native_request_id === gate?.request_id);
  if (unchanged) return false;
  if (!task.watch_tracking) {
    resumeWatchTracking(task, wt, applyTaskStatusChange, { preserveLinkedAt: true });
  }
  if (wt.source_kind === 'claude-desktop-cowork-chrome') {
    const prior = wt.desktop_cowork_turn_ordinal;
    const ordinal = Number.isSafeInteger(prior) && prior >= 0 ? prior : 0;
    wt.desktop_cowork_turn_ordinal = wt.native_turn_id && !sameTurn ? ordinal + 1 : ordinal;
  }
  Object.assign(wt, { surface, native_turn_id: snapshot.native_turn_id,
    native_turn_sequence: snapshot.native_turn_sequence, native_sequence: snapshot.native_sequence,
    native_state: snapshot.native_state, native_request_id: '',
    native_terminal_event_id: snapshot.native_terminal_event_id || '' });
  if (snapshot.native_state === 'working') return true;
  if (snapshot.native_state === 'needs_input' && gate) {
    markHumanGateWatchClear(wt, gate.kind, {
      session_id: sessionId, tool_use_id: gate.tool_use_id,
      updated_at: gate.at,
    }, snapshot.updated_at);
    wt.native_request_id = gate.request_id;
    task.last_watch_clear = watchClearInfo(wt);
  } else if (snapshot.native_state === 'cancelled') {
    markCancelledWatchClear(wt, snapshot.native_terminal_at || snapshot.updated_at);
  } else if (snapshot.native_state !== 'done') return true;
  if (task.status === 'waiting') applyTaskStatusChange(task, 'todo');
  else task.waiting_since = null;
  task.watch_tracking = null;
  task.cursor_tracking = null;
  recordWatchFinished(task, wt);
  return true;
}

function watchClearInfo(watchTracking) {
  if (!watchTracking?.clear_gate) return null;
  return {
    kind: watchTracking.kind || '',
    provider: watchTracking.provider || '',
    source: watchTracking.source || '',
    host: watchTracking.host || '',
    session_id: watchTracking.session_id || watchTracking.conversation_id || watchTracking.run_id || '',
    transcript_path: watchTracking.transcript_path || '',
    reason: watchTracking.clear_reason || '',
    gate: watchTracking.clear_gate || '',
    event_name: watchTracking.clear_event_name || '',
    signal_at: watchTracking.clear_signal_at || '',
    cleared_at: new Date().toISOString(),
  };
}

async function shouldCompleteProcessWatch(watchTracking, deps = {}) {
  if (!watchTracking || watchTracking.kind !== 'process') return false;
  const pid = Number.isInteger(watchTracking.pid) ? watchTracking.pid : Number.parseInt(watchTracking.pid, 10);
  if (!Number.isInteger(pid) || pid <= 0) {
    watchTracking.last_error = 'Invalid PID';
    return false;
  }
  let alive = false;
  if (watchTracking.source === 'ssh') {
    // SSH tracking was removed (2026-11-18): a remote process watch is never probed, here or on this Mac.
    return false;
  } else {
    if (watchTracking.process_start_token) {
      const readProof = deps.readLocalProcessProof || require('./live_terminal_adapter').readLocalTerminalProcessProof;
      const proof = await readProof(pid, { timeoutMs: 1000 });
      if (!proof || proof.pid !== pid || typeof proof.start_token !== 'string') {
        let status = 'unknown';
        if (deps.probeLocalProcessExistence) status = (await deps.probeLocalProcessExistence(pid))?.status;
        else {
          try { process.kill(pid, 0); status = 'alive'; }
          catch (error) { status = error.code === 'ESRCH' ? 'dead' : 'unknown'; }
        }
        if (status !== 'dead') {
          watchTracking.last_error = 'Native process birth check inconclusive';
          return false;
        }
        alive = false;
      } else {
        // Reusing a PID cannot keep the original linked process alive.
        alive = proof.start_token === watchTracking.process_start_token;
      }
    } else {
      const localPidAlive = deps.isLocalPidAlive || isLocalPidAlive;
      alive = await localPidAlive(pid);
    }
  }
  const completion = watchTracking.completion;
  if (completion && completion.mode === 'log_contains') {
    try {
      const readLocalLogs = deps.readLocalDockerLogs || readLocalDockerLogs;
      const logs = await readLocalLogs(completion.docker_container);
      if (dockerLogsMatchAnyPattern(logs, completion.patterns || normalizeLogContainsPatterns(null))) {
        watchTracking.last_seen_at = new Date().toISOString();
        watchTracking.last_error = null;
        return stampProcessWatchEnd(watchTracking);
      }
    } catch (err) {
      watchTracking.last_error = err.message || String(err);
    }
  }
  watchTracking.last_seen_at = new Date().toISOString();
  if (!watchTracking.last_error) watchTracking.last_error = null;
  return alive ? false : stampProcessWatchEnd(watchTracking);
}

/**
 * Freeze the pill timer at the end of the watch. This is the poll that OBSERVED the exit, so it is
 * accurate to the poll interval, not to the instant the process died — the only end time a liveness
 * probe can honestly report. Stamped once: a later pass must not stretch a frozen duration.
 * Returns true so the two exit paths above read as one statement.
 */
function stampProcessWatchEnd(watchTracking) {
  if (!Number.isFinite(watchTracking.ended_at_ms)) watchTracking.ended_at_ms = Date.now();
  return true;
}

async function inspectNotificationWatch(watchTracking) {
  if (!watchTracking || watchTracking.kind !== 'notification') {
    return { completed: false, consumedRecId: null };
  }
  const result = await findMatchingProviderNotification({
    provider: watchTracking.provider,
    sinceRecId: watchTracking.since_rec_id,
  });
  watchTracking.last_checked_at = new Date().toISOString();
  if (result.error) {
    watchTracking.last_error = result.error;
    return { completed: false, consumedRecId: null };
  }
  watchTracking.last_error = null;
  watchTracking.last_seen_rec_id = result.latestRecId;
  if (!result.matchedEvent) {
    watchTracking.since_rec_id = result.latestRecId;
    return { completed: false, consumedRecId: null };
  }
  return { completed: true, consumedRecId: result.matchedEvent.rec_id };
}

async function readClaudeDesktopCancellation(watch, deps, nowMs, observed = null) {
  const previous = watch.claude_desktop_cancel;
  const source = previous && !previous.stopped_children ? null : await deps.readClaudeDesktopCompletion(watch);
  if (observed && source?.deniedPermission) observed.deniedPermission = source.deniedPermission;
  const hooks = deps.getClaudeDesktopCancellationHooks?.(watch) || [];
  const childStop = desktopChildStopCancellation(watch, hooks, nowMs, source?.stoppedChildren, previous);
  const cancel = previous || source?.interruption || childStop;
  if (!cancel) return source?.completion || '';

  const children = cancel.stopped_children
    ? childStop?.children || desktopChildHandbacks(watch, cancel.query, hooks, cancel.children)
    : desktopChildHandbacks(watch, cancel.query, hooks, previous?.children);
  const stoppedChildren = childStop?.query === cancel.query ? childStop.stopped_children : cancel.stopped_children;
  const pendingIds = Object.keys(children).filter(id => !children[id]);
  const available = !pendingIds.length || !deps.canReadClaudeDesktopCancellationChildren
    || await deps.canReadClaudeDesktopCancellationChildren(watch, pendingIds);
  watch.claude_desktop_cancel = {
    query: cancel.query, native_at: cancel.native_at,
    observed_at: previous?.observed_at || new Date(nowMs).toISOString(),
    children, source_unavailable: !available, ...(stoppedChildren ? { stopped_children: stoppedChildren } : {}),
  };
  return pendingIds.length ? '' : 'cancelled';
}

function desktopCancellationGateHint(hint, cancellation) {
  if (!isPermissionAttentionReason(hint?.attention_reason) || !cancellation?.stopped_children
    || !hint.permission_gates?.length) return hint;
  const remaining = hint.permission_gates.filter(gate => !Object.hasOwn(cancellation.stopped_children, gate.agent_id));
  if (!remaining.length) return null;
  const [owner] = remaining;
  return { ...hint, permission_gates: remaining, gate_tool_name: owner.tool_name,
    completion_hint_at: owner.opened_at || hint.completion_hint_at };
}

async function shouldCompleteIdeAgentWatch(watchTracking, deps = {}, context = {}) {
  if (isCodexDesktopCloudBinding(watchTracking)) return false;
  if (watchTracking?.provider === 'claude_cowork' && watchTracking.execution_mode === 'cloud') return false;
  if (watchTracking?.provider === 'claude' && watchTracking.surface === 'claude-code-desktop-cloud') return false;
  if (!watchTracking || watchTracking.kind !== 'ide_agent') return false;
  // Honor an injected clock (deps.now) so the replay stamps clear_signal_at / last_seen_at on its
  // virtual clock. This matters for gates detected WITHOUT a hook hint (codex questions, cowork): their
  // clear_signal_at falls back to nowIso, and under the real wall-clock every gate in a fast replay
  // lands in the same millisecond — collapsing the per-gate identity the re-detection guard keys on.
  // Live callers pass no deps.now → real wall-clock, unchanged.
  const nowMs = rearmNowMs(deps);
  const nowIso = new Date(nowMs).toISOString();
  if (watchTracking.provider === 'claude') {
    // Primary: Claude Code hook store (Stop, and permission prompts when enabled).
    // Fallback: session JSONL — same as legacy except we skip assistant `end_turn` and
    // `tool_use` so early end_turn lines do not clear the watch before the Stop hook.
    let hint =
      typeof deps.getClaudeCompletionHint === 'function' ? deps.getClaudeCompletionHint(watchTracking) : null;
    const desktopRead = desktopCancellationWatch(watchTracking) && deps.readClaudeDesktopCompletion;
    let desktopResult;
    if (desktopRead && (!hint || desktopCompletionNeedsCancellationRead(watchTracking, hint))) {
      desktopResult = await readClaudeDesktopCancellation(watchTracking, deps, nowMs);
    }
    if (watchTracking.claude_desktop_cancel?.stopped_children) {
      hint = desktopCancellationGateHint(deps.getClaudePermissionHint?.(watchTracking) || hint,
        watchTracking.claude_desktop_cancel);
    }
    if (hint && (!watchTracking.claude_desktop_cancel || isPermissionAttentionReason(hint.attention_reason))) {
      const permissionStale =
        typeof deps.isClaudePermissionCompletionHintStale === 'function'
          ? await deps.isClaudePermissionCompletionHintStale(watchTracking, hint)
          : false;
      if (!permissionStale) {
        watchTracking.completion_hint_at = hint.updated_at || nowIso;
        watchTracking.last_seen_at = nowIso;
        watchTracking.last_error = null;
        // Instrumentation: this done came from the busy-hold CAP expiring (no task-exit
        // notification ever arrived — eternal task or dead session), not from a completion
        // signal. Persisted on the tracking so production data can tune the cap.
        if (hint.busy_hold_expired) watchTracking.busy_hold_cap_cleared_at = nowIso;
        // Claude stopped because it needs you (permission prompt / AskUserQuestion), vs a plain
        // Stop = finished. claudeGateKindFromHint splits the kind by the gated tool name — shared
        // with the server.js push path so both report the same kind (findings1 F2).
        if (isPermissionAttentionReason(hint.attention_reason)) {
          markHumanGateWatchClear(watchTracking, claudeGateKindFromHint(hint), hint, nowIso);
        }
        return true;
      }
    }
    if (watchTracking.claude_desktop_cancel) {
      watchTracking.last_seen_at = nowIso;
      watchTracking.last_error = null;
      if (desktopResult !== 'cancelled') return false;
      markCancelledWatchClear(watchTracking, nowIso);
      return true;
    }
    // A "busy" Stop (running background tasks / pending crons) is held before flipping to done —
    // for whichever window its busy-reason earns (running sub-agent → indefinite; running shell
    // task → the tiered busy-hold; crons-only → the 15s debounce). isClaudeStopDebouncePending
    // owns that choice; the name predates the tiering and covers all three. While pending, keep
    // tracking and skip the transcript-completion fallback so it can't clear early.
    if (typeof deps.isClaudeStopDebouncePending === 'function' && deps.isClaudeStopDebouncePending(watchTracking)) {
      watchTracking.last_seen_at = nowIso;
      watchTracking.last_error = null;
      return false;
    }
    const claudeFn =
      watchTracking.source === 'ssh'
        ? null
        : deps.shouldCompleteClaudeWatch;
    if (desktopRead) {
      watchTracking.last_seen_at = nowIso;
      watchTracking.last_error = null;
      return !!desktopResult;
    }
    if (typeof claudeFn === 'function') {
      // Transcript fallback returns a reason: 'cancelled' (interrupted) or 'done'.
      // Legacy mocks may return a bare boolean (treated as done).
      const result = await claudeFn(watchTracking);
      watchTracking.last_seen_at = nowIso;
      watchTracking.last_error = null;
      if (result === 'cancelled') {
        markCancelledWatchClear(watchTracking, nowIso);
      }
      return !!result;
    }
    watchTracking.last_seen_at = nowIso;
    watchTracking.last_error = null;
    return false;
  }
  if (watchTracking.provider === 'claude_cowork') {
    const coworkFn = deps.shouldCompleteClaudeCoworkWatch;
    if (typeof coworkFn === 'function') {
      // Reason: 'permission' (tool permission / AskUserQuestion) = needs you; '' / 'done' otherwise.
      const result = await coworkFn(watchTracking);
      watchTracking.last_seen_at = nowIso;
      watchTracking.last_error = null;
      if (result === 'permission' || result === 'question') {
        markHumanGateWatchClear(watchTracking, result, null, nowIso);
      } else if (result === 'cancelled') {
        // nowIso, not the real clock: this stamp is the D20 re-arm anchor, and the bank replay
        // drives this whole pass on deps.now's virtual time.
        markCancelledWatchClear(watchTracking, nowIso);
      }
      return !!result;
    }
    watchTracking.last_seen_at = nowIso;
    watchTracking.last_error = null;
    return false;
  }
  if (watchTracking.provider === 'grok') {
    // Same file-based shape as cowork: grok has no hook tap, so the session's LIVE events.jsonl
    // is the whole channel. deps.shouldCompleteGrokWatch = lib/grok_session_tracker.
    // grokTurnCompletedSince → '' | 'done' | 'cancelled' | 'permission' | 'question'
    // ('question' = pending ask_user_question; 'permission' = requested-without-resolved on a
    // non-question tool — the instant always-approve pairs never read as gates).
    const grokFn = deps.shouldCompleteGrokWatch;
    if (typeof grokFn === 'function') {
      // `detail` names the task (the producer-liveness check is per task) and receives a
      // producer-gone release (lib/grok_producer_liveness.js) so its cancel can re-arm on new records.
      const detail = { task_id: typeof context?.task_id === 'string' ? context.task_id : '' };
      // SSH tracking was removed: an SSH Grok watch handed straight to the poller is never read or completed.
      if (watchTracking.source === 'ssh') return false;
      const result = await readGrokCompletion(watchTracking, grokFn, detail);
      watchTracking.last_seen_at = nowIso;
      watchTracking.last_error = null;
      // Hold policy v2 (P1): a sub-agent hold whose producer is gone is a source loss, served Unknown
      // (lib/signal_session/orchestra_live_poller.js taskLiveState) until the session writes a newer
      // record or reaches its own terminal; never Done or Cancelled because time passed.
      if (applyGrokSourceLoss(watchTracking, result, detail, nowIso)) return false;
      if (result === 'permission' || result === 'question') {
        markHumanGateWatchClear(watchTracking, result, null, nowIso);
      } else if (result === 'cancelled') {
        // nowIso, not the real clock: this stamp is the D20 re-arm anchor, and the bank replay
        // drives this whole pass on deps.now's virtual time.
        markCancelledWatchClear(watchTracking, nowIso);
        markGrokProducerGoneClear(watchTracking, detail.producer_gone);
      }
      return !!result;
    }
    watchTracking.last_seen_at = nowIso;
    watchTracking.last_error = null;
    return false;
  }
  if (watchTracking.provider === 'codex') {
    const hint =
      typeof deps.getCodexCompletionHint === 'function' ? deps.getCodexCompletionHint(watchTracking) : null;
    if (hint) {
      // Codex Stop = finished; PermissionRequest = stopped on a permission gate; a request_user_input
      // PreToolUse = stopped on a question gate (codex fires no PermissionRequest for it).
      if (hint.event_name === 'PermissionRequest') {
        // Phantom-guard (Gauntlet 2026-07-20): do NOT re-open a permission gate the transcript has
        // already RESUMED past. Codex clears a permission gate on the gated tool's PostToolUse, which
        // for a LONG interactive escalated command (e.g. a gauntlet inner run — minutes) lands far
        // after the approval; meanwhile the still-latest PermissionRequest hint would re-open the gate
        // on EVERY tick, so the user's board shows a multi-minute "needs input" during an
        // already-approved, executing command (a phantom — the exact Gauntlet attempt-3 replay defect).
        // Once the escalated exec's output has landed, active-generation resumes AFTER this gate's hint
        // time → the gate was ANSWERED and the command is running → skip the re-open and stay working.
        // An UNANSWERED gate keeps its escalated call pending (generating=false → generatedAfter is
        // false) so it STILL opens — genuine holds are preserved; and non-escalated gates (file_change)
        // generate BEFORE their own hint (not after), so they also still open.
        const hintMs = Date.parse(hint.updated_at || '') || 0;
        const activeGen = typeof deps.shouldResumeCodexWatch === 'function'
          ? await deps.shouldResumeCodexWatch(watchTracking)
          : null;
        if (hintMs && generatedAfter(activeGen, hintMs)) {
          watchTracking.last_seen_at = nowIso;
          watchTracking.last_error = null;
          return false;
        }
        // SAME EVIDENCE, OTHER SIDE OF THE SAME DECISION. The transcript test above is this guard's
        // original proof that a gate was answered, but it only works when the transcript SPEAKS
        // during the approved command. On the GUI surfaces a long escalated command is silent from
        // the gate until its output lands at the very end, so activeGen is never after the hint, the
        // guard does not fire, and the still-latest PermissionRequest re-opens the gate on EVERY
        // tick — which silently undoes the approval-answer resume in shouldResumeIdeAgentWatch and
        // pins the row at needs-input for the command's whole duration. Measured: fixing only the
        // resume moved nothing, because this re-opened the gate on the very next tick.
        //
        // An approval row for THIS gate's tool id is direct evidence the user answered it, so the
        // gate must not re-open. Matched by identity, like the resume. Absent dep or no matching row
        // leaves the guard exactly as it was — per-gate, which is right for a live poller. A declared
        // channel that is empty in its ENTIRETY is refused at replay setup instead (T4, see
        // signal_replay's assertDeclaredReplayChannels), so it cannot arrive here as a quiet no-match.
        if (hintMs && typeof deps.getCodexApprovalAnswer === 'function') {
          const answered = await deps.getCodexApprovalAnswer(
            { ...watchTracking, clear_tool_use_id: hint.tool_use_id || watchTracking.clear_tool_use_id || '' },
            { pausedAtMs: hintMs }
          );
          // hintMs - 1: the approval can land in the same millisecond the gate's hint is stamped.
          if (generatedAfter(answered, hintMs - 1)) {
            watchTracking.last_seen_at = nowIso;
            watchTracking.last_error = null;
            return false;
          }
        }
        watchTracking.completion_hint_at = hint.updated_at || nowIso;
        watchTracking.last_seen_at = nowIso;
        watchTracking.last_error = null;
        markHumanGateWatchClear(watchTracking, 'permission', hint, nowIso);
        return true;
      }
      if (isCodexQuestionGateEvent(hint.event_name, hint.tool_name)) {
        watchTracking.completion_hint_at = hint.updated_at || nowIso;
        watchTracking.last_seen_at = nowIso;
        watchTracking.last_error = null;
        markHumanGateWatchClear(watchTracking, 'question', hint, nowIso);
        return true;
      }
      // A done hint (Stop) is held while a self-scheduled near-future heartbeat is pending — the
      // agent yielded to its own wakeup, it did not finish. The wake's UserPromptSubmit consumes
      // the heartbeat (hook store) and the DTSTART + grace bound releases if it never comes.
      if (typeof deps.isCodexHeartbeatDoneHoldActive === 'function' && deps.isCodexHeartbeatDoneHoldActive(watchTracking)) {
        if (!watchTracking.codex_heartbeat_held_at) watchTracking.codex_heartbeat_held_at = nowIso;
        watchTracking.last_seen_at = nowIso;
        watchTracking.last_error = null;
        return false;
      }
      // A done hint (Stop) is held while a sub-agent of this session is still working — release
      // comes from the sub-agent's completion notification or the quiet backstop.
      const subagentRelease = {};
      if (!(await codexSubagentDoneHoldActive(watchTracking, deps, subagentRelease, codexHintTurn(hint)))) {
        // hold-v2 cancellation: the parent had replied and a stop ended the sub-agents the row was waiting on
        // (codexHeldSubagentsEnd): Cancelled, not Done. Background work left behind shows only in the indicator.
        if (subagentRelease.stopped === true) {
          clearCodexHoldMarks(watchTracking);
          watchTracking.last_seen_at = nowIso;
          watchTracking.last_error = null;
          markCancelledWatchClear(watchTracking, nowIso);
          return true;
        }
        // hold-v2 P2: background jobs still running hold Working for the settle window, counted from the moment no
        // agent is in flight any more: the parent's Stop, or the end of the last sub-agent that held it past the Stop.
        const settleFromMs = watchTracking.codex_subagent_held_at ? 0 : Date.parse(hint.updated_at || '') || 0;
        if (await codexBackgroundStopHoldActive(watchTracking, deps, context, settleFromMs)) {
          watchTracking.last_seen_at = nowIso;
          watchTracking.last_error = null;
          return false;
        }
        // Held-then-released: the DONE moment is the release (the last sub-agent's finish), not the
        // parent Stop's arrival — the stale hint time would report a done minutes early.
        watchTracking.completion_hint_at = (watchTracking.codex_subagent_held_at || watchTracking.codex_heartbeat_held_at
          || watchTracking.codex_background_held_at)
          ? nowIso
          : hint.updated_at || nowIso;
        stampCodexDoneTurn(watchTracking, hint.turn_id);
        clearCodexHoldMarks(watchTracking);
        watchTracking.last_seen_at = nowIso;
        watchTracking.last_error = null;
        return true;
      }
      if (!watchTracking.codex_subagent_held_at) watchTracking.codex_subagent_held_at = nowIso;
      watchTracking.last_seen_at = nowIso;
      watchTracking.last_error = null;
      return false;
    }
    // A heartbeat wake turn is in flight (the wake consumed the pending heartbeat, no Stop
    // since): a transcript-fallback 'done' would be STALE evidence — the snapshot predates the
    // wake. Skip the fallback this tick; the wake turn's own Stop clears via the hint path.
    if (typeof deps.isCodexHeartbeatWakeActive === 'function' && deps.isCodexHeartbeatWakeActive(watchTracking)) {
      watchTracking.last_seen_at = nowIso;
      watchTracking.last_error = null;
      return false;
    }
    // SSH tracking was removed: an SSH Codex watch is never completed and never read locally.
    const codexFn =
      watchTracking.source === 'ssh'
        ? null
        : deps.shouldCompleteCodexWatch;
    if (typeof codexFn !== 'function') {
      watchTracking.last_seen_at = nowIso;
      watchTracking.last_error = null;
      return false;
    }
    // Transcript fallback returns a reason: 'permission' / 'question' (needs you) or
    // 'done' (task_complete / turn_aborted). Legacy mocks may return a bare boolean.
    //
    // L9 — the gate's IDENTITY comes back on `detail`. The transcript scan already knows which
    // call_id is gated (codexTranscriptShouldClearWatch), and that id is byte-identical to the
    // approval row the core logs at the answer, so it is the key the replay's exact identity join
    // reads. This used to pass a hardcoded `null` hint, which recorded clear_tool_use_id = '' and
    // left every transcript-first gate unidentified while hook-first gates were stamped — the two
    // detectors race, so identity coverage was decided by which one won. Second arg, so every
    // existing dep and mock (they take `(watchTracking)` only) is unaffected and simply leaves
    // `detail` empty, which degrades to exactly the previous behaviour.
    const detail = {};
    // How a hold-v2 sub-agent hold this tick releases (codexHeldSubagentsEnd): a stop, or a hand-back.
    const subagentRelease = {};
    const result = await codexFn(watchTracking, detail);
    watchTracking.last_seen_at = nowIso;
    watchTracking.last_error = null;
    // hold-v2 P2: the scan reads the turn running again — a P2 anchor no turn id keys belongs to the
    // stop it resumed from, never to the next one (codexBackgroundStopHoldActive).
    if (!result && watchTracking.codex_background_held_at && !watchTracking.codex_background_held_turn_id) {
      delete watchTracking.codex_background_held_at;
    }
    // PHANTOM RE-OPEN GUARD — this exact gate was already answered on the hook / approval-log
    // channel and only the rollout is stale (its `custom_tool_call_output` has not landed yet).
    // Re-pausing here is the needs_input -> working -> needs_input flicker measured on row_2's
    // gate 3. Identity, never clock: the scan's own rollout-namespace id has to be one this watch
    // has already been resumed past. Ambiguity is silence — with two gates open the scan reports no
    // id at all (reportGateCallId), so nothing is suppressed and the pre-existing behaviour stands.
    // A question gate (request_user_input) has the same lag: its answer's PostToolUse arrives before
    // the rollout's function_call_output, and the scan reports the question's own call_id the same way.
    if (
      (result === 'permission' || result === 'question')
      && isCodexGateAlreadyAnswered(watchTracking, typeof detail.gate_call_id === 'string' ? detail.gate_call_id : '')
    ) {
      return false;
    }
    // WORK SUB-AGENT GATE (Megalist C15). The parent scan found nothing to report, but on ChatGPT
    // Work a child's permission request lives only in the child's own rollout (Work has no hooks, so
    // no PermissionRequest carries it here the way it does on Codex CLI/Desktop). The dep answers
    // only for a Work parent (lib/codex_work_child_gate.js) and is null for every other binding, so
    // this is inert everywhere else. The child's rollout id is the gate's identity, and it goes into
    // codex_gate_scan_call_id so the answered ledger refuses to re-open it once resumed past.
    if (!result && typeof deps.getCodexWorkChildGates === 'function') {
      let gates = null;
      try {
        gates = await deps.getCodexWorkChildGates(watchTracking);
      } catch {
        gates = null;
      }
      const childGate = pickCodexWorkChildGate(gates, (id) => isCodexGateAlreadyAnswered(watchTracking, id));
      if (childGate) {
        watchTracking.codex_gate_scan_call_id = childGate.call_id;
        watchTracking.codex_child_gate_agent_id = childGate.agent_id;
        markHumanGateWatchClear(
          watchTracking, 'permission', childGate.call_id ? { tool_use_id: childGate.call_id } : null, nowIso);
        return true;
      }
    }
    // hold-v2: the scan reports an earlier turn's end while the parent runs a later turn. An end this watch was held
    // past ends its hold here, whatever the held work does now, and so does a hold that would start at it: the watch
    // follows the later turn (codexFollowLaterParentTurn). An end nothing holds is served below, as before.
    const laterTurn = (result === 'done' || result === 'cancelled') && isCodexHoldV2(deps.codexHoldPolicy)
      ? codexLaterParentTurn(detail) : null;
    if (laterTurn && codexHeldPastTurnEnd(watchTracking)) return codexFollowLaterParentTurn(watchTracking, laterTurn, nowIso);
    const heldOrFollowed = () => (laterTurn ? codexFollowLaterParentTurn(watchTracking, laterTurn, nowIso) : false);
    const scanTurn = codexScanTurn(detail);
    if (result === 'permission' || result === 'question') {
      // A parent gate: never carry a previous child pause's owner into it.
      if (watchTracking.codex_child_gate_agent_id) delete watchTracking.codex_child_gate_agent_id;
      // tool_use_id ONLY. Deliberately not an event_name: the paused-gate resume rule (live push
      // path and replay alike, codex_hook_completion codexHookResumesPausedGate) admits another
      // call's PreToolUse only on clear_event_name === 'PermissionRequest', and that empty
      // event_name is now the only thing separating a transcript-first pause from a hook-driven
      // one — claiming the hook here would let the gate's OWN PreToolUse read as a post-pause
      // resume and flicker the row working→needs_input.
      //
      // T5 / RT-B — AND IN THE NAMESPACE THE BUILD ACTUALLY JOINS ON. The scan can only report the
      // id the ROLLOUT carries, and on codex CLI 0.150.1 that is a different namespace from the one
      // the app-server gate, the hooks and the approval log all use for the same call
      // (`call_<22>` vs `exec-<uuid>`; measured on the official permission run
      // signal-lab/codex/2026-09-03T07-48-16-614Z). Every consumer of this field joins EXACTLY and
      // without fallback, so a rollout-namespace id can never close the join — the gate reads as
      // "missing in Orchestra" even when the two rows are 257 ms apart.
      //
      // The scan CANNOT fix this itself: the gated call's `exec-…` id appears nowhere in the
      // rollout (searched the whole capture — it is in hook bodies, the app-server gate events and
      // the approval log only), and codexTranscriptShouldClearWatch is a pure function of the
      // rollout text. So the correlation is made here, the one place both channels are visible: the
      // hook store stamped this session's forward-filled tool id onto `watchTracking` when
      // deps.getCodexCompletionHint asked about it at the top of this same tick.
      //
      // codexGateJoinToolUseId is conservative BY MEASUREMENT: it substitutes only when the hook
      // evidence is honest AND in a different namespace, and otherwise returns the scan's own id
      // unchanged. Blanking the id instead was measured on the red run and did NOT help (the
      // identity join still reports "missing"), while it would delete the per-gate discriminator
      // the replay's re-detection key reads on every build whose two channels DO agree.
      const gateCallId = codexGateJoinToolUseId(
        typeof detail.gate_call_id === 'string' ? detail.gate_call_id : '',
        codexGateIdentityEvidenceOf(watchTracking),
        { nowMs: Date.parse(nowIso) || 0, linkedAtMs: codexHookHintFloorMs(watchTracking) },
      );
      // The gate's ROLLOUT-namespace id, kept beside the published identity: it is the id the
      // transcript scan keeps reporting until the `*_output` lands, so it is the key the
      // cross-channel answer ledger above matches on. Never published as the gate's identity.
      watchTracking.codex_gate_scan_call_id =
        typeof detail.gate_call_id === 'string' ? detail.gate_call_id.trim() : '';
      markHumanGateWatchClear(watchTracking, result, gateCallId ? { tool_use_id: gateCallId } : null, nowIso);
    } else if (result === 'cancelled') {
      // hold-v2 cancellation: a sub-agent the app keeps running after the user stopped the turn stays in flight, so
      // the row is Working until it ends (its own end, as for any held sub-agent), then Cancelled. Legacy: at once.
      // The hold is the stopped turn's: a later parent turn takes the watch over (laterTurn above).
      if (isCodexHoldV2(deps.codexHoldPolicy)) {
        if (await codexSubagentDoneHoldActive(watchTracking, deps, null, scanTurn)) return heldOrFollowed();
        clearCodexHoldMarks(watchTracking);
      }
      // Stamp on the poller's clock: the completed-watch re-arm compares a later native turn start
      // against this instant, and a replay's clock is virtual (production passes no clock: real now).
      markCancelledWatchClear(watchTracking, nowIso);
    } else if (result && (await codexSubagentDoneHoldActive(watchTracking, deps, subagentRelease, scanTurn))) {
      // Transcript says done but hook-seen sub-agents (e.g. grandchildren the parent transcript
      // never notifies about) are still active — keep waiting.
      return heldOrFollowed();
    } else if (result === 'done' && subagentRelease.stopped === true) {
      // hold-v2 cancellation: the parent had replied and a stop ended the sub-agents the row was waiting on
      // (codexHeldSubagentsEnd): Cancelled, not Done.
      clearCodexHoldMarks(watchTracking);
      markCancelledWatchClear(watchTracking, nowIso);
      return true;
    } else if (result === 'done' && (await codexWorkChildDoneHoldActive(watchTracking, deps))) {
      // A ChatGPT Work parent finished its turn while a child it spawned is still working in its
      // own rollout — keep waiting; the tick after the child's own end (or its stale window) clears.
      return false;
    } else if (result === 'done'
      && (await codexBackgroundStopHoldActive(watchTracking, deps, context, 0, detail.terminal_turn_id))) {
      // hold-v2 P2: the turn ended with background jobs running — Working for the settle window.
      return heldOrFollowed();
    }
    if (result === 'done') {
      delete watchTracking.codex_background_held_at;
      delete watchTracking.codex_background_held_turn_id;
      delete watchTracking.codex_child_source_state;
      delete watchTracking.codex_subagent_held_ids;
      delete watchTracking.codex_subagent_held_turn;
    }
    if (result === 'done') stampCodexDoneTurn(watchTracking, detail.terminal_turn_id);
    return !!result;
  }
  if (watchTracking.provider === 'gemini' || watchTracking.provider === 'gemini_cli') {
    if (watchTracking.agy_tree_cancel_at && deps.agyCliParentTurnSince?.(watchTracking, watchTracking.agy_tree_cancel_at)) {
      forgetAgyCliTreeCancel(watchTracking);
    }
    const parentCancel = typeof deps.getAgyCliParentCancelHint === 'function' ? deps.getAgyCliParentCancelHint(watchTracking) : null;
    if (parentCancel) {
      const childCancel = deps.getGeminiCancelHint?.(watchTracking, { childOnly: true });
      if (!childCancel && holdAgyCliWorkingTreeCancel(watchTracking, parentCancel, deps).hold) {
        const pending = typeof deps.getGeminiPermissionPendingHint === 'function' && deps.getGeminiPermissionPendingHint(watchTracking);
        const question = typeof deps.getGeminiQuestionPendingHint === 'function' && deps.getGeminiQuestionPendingHint(watchTracking);
        if (!pending && !question) return false;
        markHumanGateWatchClear(watchTracking, pending ? 'permission' : 'question', pending || question, nowIso);
        return true;
      }
      forgetAgyCliTreeCancel(watchTracking);
      watchTracking.completion_hint_at = (childCancel || parentCancel).updated_at || nowIso;
      watchTracking.last_seen_at = nowIso;
      watchTracking.last_error = null;
      markCancelledWatchClear(watchTracking, nowIso);
      return true;
    }
    const hint =
      typeof deps.getGeminiCompletionHint === 'function' ? deps.getGeminiCompletionHint(watchTracking) : null;
    if (hint) {
      watchTracking.completion_hint_at = hint.updated_at || nowIso;
      // The Done basis rides on the watch into completed_watch_tracking (lib/agy_done_basis.js); a hold-v2
      // stop hold released this one (gemini_poller_deps getGeminiCompletionHint) names its own.
      watchTracking.agy_done_basis = hint.agy_done_basis || 'fully-idle-stop';
      watchTracking.last_seen_at = nowIso;
      watchTracking.last_error = null;
      settleAgyCliTreeCancel(watchTracking, deps);
      return true;
    }
    const transcriptCancelFn =
      watchTracking.source === 'ssh'
        ? null
        : deps.shouldCompleteGeminiTranscriptCancelWatch;
    if (typeof transcriptCancelFn === 'function' && watchTracking.transcript_path) {
      const done = await transcriptCancelFn(watchTracking);
      watchTracking.last_seen_at = nowIso;
      watchTracking.last_error = null;
      if (done) {
        watchTracking.completion_hint_at = nowIso;
        markCancelledWatchClear(watchTracking);
        return true;
      }
    }
    const permissionPendingHint =
      typeof deps.getGeminiPermissionPendingHint === 'function'
        ? deps.getGeminiPermissionPendingHint(watchTracking)
        : null;
    if (permissionPendingHint) {
      watchTracking.completion_hint_at = permissionPendingHint.updated_at || nowIso;
      watchTracking.last_seen_at = nowIso;
      watchTracking.last_error = null;
      markHumanGateWatchClear(watchTracking, 'permission', permissionPendingHint, nowIso);
      return true;
    }
    const questionPendingHint =
      typeof deps.getGeminiQuestionPendingHint === 'function'
        ? deps.getGeminiQuestionPendingHint(watchTracking)
        : null;
    if (questionPendingHint) {
      watchTracking.completion_hint_at = questionPendingHint.updated_at || nowIso;
      watchTracking.last_seen_at = nowIso;
      watchTracking.last_error = null;
      markHumanGateWatchClear(watchTracking, 'question', questionPendingHint, nowIso);
      return true;
    }
    const cancelHint =
      typeof deps.getGeminiCancelHint === 'function' ? deps.getGeminiCancelHint(watchTracking) : null;
    if (cancelHint) {
      watchTracking.completion_hint_at = cancelHint.updated_at || nowIso;
      watchTracking.last_seen_at = nowIso;
      watchTracking.last_error = null;
      markCancelledWatchClear(watchTracking);
      return true;
    }
    // agy-cli: the tree of a parent cancelled while its sub-agent waited (holdAgyCliTreeCancel) has ended with no parent turn.
    if (watchTracking.agy_tree_cancel_at && typeof deps.agyCliTreeCancelEnded === 'function' && deps.agyCliTreeCancelEnded(watchTracking)) {
      delete watchTracking.agy_tree_cancel_at;
      delete watchTracking.agy_tree_cancel_gate;
      watchTracking.completion_hint_at = nowIso;
      watchTracking.last_seen_at = nowIso;
      watchTracking.last_error = null;
      markCancelledWatchClear(watchTracking);
      return true;
    }
    const agyTranscriptIdleHint =
      typeof deps.getGeminiAgyTranscriptIdleCompletionHint === 'function'
        ? await deps.getGeminiAgyTranscriptIdleCompletionHint(watchTracking, context)
        : null;
    if (agyTranscriptIdleHint) {
      watchTracking.completion_hint_at = agyTranscriptIdleHint.updated_at || nowIso;
      watchTracking.agy_done_basis = agyTranscriptIdleHint.agy_done_basis || 'idle-quiescence-hook-only';
      if (agyTranscriptIdleHint.agy_native_idle) watchTracking.agy_native_idle = agyTranscriptIdleHint.agy_native_idle;
      watchTracking.last_seen_at = nowIso;
      watchTracking.last_error = null;
      settleAgyCliTreeCancel(watchTracking, deps);
      return true;
    }
    const activeHint =
      typeof deps.getGeminiActiveGenerationHint === 'function'
        ? deps.getGeminiActiveGenerationHint(watchTracking)
        : null;
    if (activeHint?.generating === true) {
      watchTracking.last_seen_at = nowIso;
      watchTracking.last_error = null;
      return false;
    }
    const geminiFn =
      watchTracking.source === 'ssh'
        ? null
        : deps.shouldCompleteGeminiWatch;
    if (typeof geminiFn === 'function') {
      const done = await geminiFn(watchTracking);
      watchTracking.last_seen_at = nowIso;
      watchTracking.last_error = null;
      if (done) {
        watchTracking.completion_hint_at = nowIso;
        watchTracking.agy_done_basis = 'transcript-done';
        settleAgyCliTreeCancel(watchTracking, deps);
        return true;
      }
    }
    watchTracking.last_seen_at = nowIso;
    watchTracking.last_error = null;
    return false;
  }
  watchTracking.last_error = 'Unknown ide_agent provider';
  return false;
}

// Grok's native reads can outlive a link, pause or dismissal. Snapshot only the binding and task
// lifecycle; diagnostics are read into a private copy and committed after this guard succeeds.
function captureGrokWatchRead(task, project, field, getState) {
  const wt = task[field];
  if (wt?.provider !== 'grok') return null;
  const fields = ['kind', 'provider', 'source', 'host', 'projects_root', 'session_id', 'session_dir',
    'transcript_path', 'audit_path', 'linked_at', 'grok_first_linked_at', 'clear_gate', 'clear_signal_at', 'clear_cancelled_at'];
  const binding = fields.map(key => [key, wt[key]]);
  const status = task.status;
  const pointers = ['watch_tracking', 'paused_watch_tracking', 'completed_watch_tracking', 'watch_finished']
    .map(key => [key, task[key]]);
  const marker = JSON.stringify(task.watch_finished || null);
  return readWatch => {
    let current;
    try { current = getState(); } catch { return false; }
    if (task[field] !== wt || task.status !== status || !pointers.every(([key, value]) => task[key] === value)
      || JSON.stringify(task.watch_finished || null) !== marker
      || !binding.every(([key, value]) => wt[key] === value)
      || !(current?.projects || []).includes(project) || !(project.tasks || []).includes(task)) return false;
    Object.assign(wt, readWatch);
    return true;
  };
}

// An owned hook/question scope is context only. It cannot supply native
// interruption authority; only the actual IPC factory's one-use consumer can.
const codexPluginQuestionScopes = new WeakMap(), codexPluginQuestionByWatch = new WeakMap(), codexPluginQuestionGuardInputs = new WeakMap();
function takeCodexPluginQuestionGuardInput(token){const input=codexPluginQuestionGuardInputs.get(token);codexPluginQuestionGuardInputs.delete(token);return input||null;}
// Recording custody only: issued from the caller's already-read actual state.
// It supplies neither a hook/question scope nor interruption authority.
const codexQuestionAcquisitionScopes=new WeakMap(),codexQuestionAcquisitionByWatch=new WeakMap();
// This closure is reachable only from the actual synchronous pause writer. It
// preserves recording custody; it cannot supply a native question or consumer.
const codexQuestionAcquisitionPauseWriters=new WeakMap();
function prepareCodexQuestionRecordingPause(task,watch) {
  const scope=codexQuestionAcquisitionByWatch.get(watch);
  const prepare=scope&&codexQuestionAcquisitionPauseWriters.get(scope);
  return prepare?prepare(task):null;
}
function captureCodexPluginQuestionAcquisitionScope(task,watch,state) {
  const {types}=require('node:util'),own=(o,k)=>o&&typeof o==='object'&&!types.isProxy(o)?Object.getOwnPropertyDescriptor(o,k)?.value:undefined;
  // The hook store's nonpersisted gate sidecar is irrelevant to recording
  // custody/JSON watch keys. Only this selected watch may carry its exact shape.
  const gate=require('./codex_hook_store').CODEX_GATE_IDENTITY_EVIDENCE;
  const sidecar=require('./codex_plugin_question_source_recording').isQuestionRecordingGateSidecar;
  const plain=(o,selectedWatch=false)=>o&&typeof o==='object'&&!types.isProxy(o)&&[Object.prototype,null].includes(Object.getPrototypeOf(o))
    &&Reflect.ownKeys(o).every(k=>selectedWatch&&k===gate?sidecar(Object.getOwnPropertyDescriptor(o,k)):typeof k==='string'&&Object.hasOwn(Object.getOwnPropertyDescriptor(o,k),'value'));
  const values=(a,max=512)=>{if(!Array.isArray(a)||types.isProxy(a)||a.length>max)return null;const out=[];
    for(let i=0;i<a.length;i++){const d=Object.getOwnPropertyDescriptor(a,String(i));if(!d)continue;if(!Object.hasOwn(d,'value'))return null;out.push(d.value);}return out;};
  if(!plain(task)||!plain(watch,true)||!plain(state)||watch.stream_optin!==true||watch.kind!=='ide_agent'||watch.provider!=='codex'||watch.surface!=='plugin'
    ||(watch.source||'local')!=='local'||task.watch_tracking!==watch||task.paused_watch_tracking!=null||watch.clear_cancelled
    ||!['waiting','todo','done'].includes(task.status))return null;
  const projects=own(state,'projects'),ps=values(projects,128);if(!ps||ps.some(p=>!plain(p)))return null;
  const lists=ps.map(p=>({p,a:own(p,'tasks')}));if(lists.some(x=>!values(x.a)))return null;
  const owners=lists.filter(x=>values(x.a).includes(task)),matches=lists.flatMap(x=>values(x.a)).filter(t=>own(t,'id')===task.id);
  const birth=Date.parse(task.created_at||''),linked=Date.parse(watch.linked_at||'');
  if(owners.length!==1||matches.length!==1||matches[0]!==task||!task.id||!(birth>0&&linked>=birth))return null;
  const project=owners[0].p,tasks=owners[0].a,q=require('./codex_plugin_question_interruption'),key=q.watchKey(watch),id=task.id,created=task.created_at,status=task.status;
  const keys=['kind','provider','source','surface','host','remote_host','remoteHost','session_id','sessionId','thread_id','threadId','conversation_id','conversationId','transcript_path','transcriptPath','linked_at','stream_optin','workspace_path','workspacePath','execution_mode','executionMode'];
  if(keys.some(k=>own(watch,k)!=null&&!['string','number','boolean'].includes(typeof own(watch,k))))return null;
  const pointers=['completed_watch_tracking','cursor_tracking'].map(k=>[k,own(task,k)]),originalMarker=own(task,'watch_finished');
  let pauseTransition=null,pauseAttempted=false;
  const ownedKey=()=>JSON.stringify(keys.map(k=>own(watch,k)??null));
  const sameOwner=()=>plain(task)&&plain(watch,true)&&own(state,'projects')===projects&&own(project,'tasks')===tasks
    &&values(projects)?.length===ps.length&&values(projects).every(p=>ps.includes(p))&&values(tasks)?.includes(task)
    &&lists.every(x=>own(x.p,'tasks')===x.a&&values(x.a))
    &&lists.flatMap(x=>values(x.a)).filter(t=>own(t,'id')===id).length===1
    &&own(task,'id')===id&&own(task,'created_at')===created&&own(watch,'stream_optin')===true&&ownedKey()===key;
  const shape=o=>plain(o)?Reflect.ownKeys(o).map(k=>[k,own(o,k)]):null;
  const sameShape=(o,entries)=>plain(o)&&Reflect.ownKeys(o).length===entries.length
    &&entries.every(([k,v],i)=>Reflect.ownKeys(o)[i]===k&&own(o,k)===v);
  const originalPointers=()=>pointers.every(([k,v])=>own(task,k)===v);
  const transitionCurrent=()=>pauseTransition&&sameOwner()&&own(task,'status')===pauseTransition.after.status
    &&own(task,'watch_tracking')==null&&own(task,'paused_watch_tracking')===watch
    &&own(task,'cursor_tracking')===pauseTransition.before.cursor_tracking
    &&own(task,'watch_finished')===pauseTransition.after.marker
    &&own(task,'completed_watch_tracking')===pauseTransition.after.completed_watch_tracking
    &&sameShape(pauseTransition.after.marker,pauseTransition.marker_shape)
    &&sameShape(pauseTransition.after.completed_watch_tracking,pauseTransition.completed_shape)
    &&pauseTransition.gate_values.every(([k,v])=>own(watch,k)===v);
  const current=()=>{
    if(!plain(task)||!plain(watch,true)||own(state,'projects')!==projects||own(project,'tasks')!==tasks||!values(projects)?.includes(project)||values(projects).length!==ps.length||!values(projects).every(p=>ps.includes(p))||!values(tasks)?.includes(task)
      ||lists.some(x=>own(x.p,'tasks')!==x.a||!values(x.a))||lists.flatMap(x=>values(x.a)).filter(t=>own(t,'id')===id).length!==1
      ||task.id!==id||task.created_at!==created||watch.stream_optin!==true||q.watchKey(watch)!==key)return false;
    if(task.watch_tracking===watch)return !pauseAttempted&&originalPointers()&&task.status===status&&task.paused_watch_tracking==null;
    // Historical unchanged-pointer pauses keep their original computational scope.
    // Only a changed completed reference requires this writer's private acknowledgement.
    if(!pauseAttempted&&originalPointers())return task.watch_tracking==null&&task.paused_watch_tracking===watch&&['todo','done'].includes(task.status)
      &&own(task.watch_finished,'needs_input')===true&&watch.clear_gate==='question';
    return !!transitionCurrent();
  };
  const preparePause=actualTask=>{
    if(pauseAttempted||pauseTransition||actualTask!==task||!sameOwner()||!originalPointers()
      ||own(task,'watch_finished')!==originalMarker||own(task,'watch_tracking')!=null||own(task,'paused_watch_tracking')!=null
      ||!['todo','done'].includes(own(task,'status'))||own(watch,'clear_cancelled')||own(watch,'clear_gate')!=='question')return null;
    pauseAttempted=true;
    const before=Object.freeze({completed_watch_tracking:own(task,'completed_watch_tracking'),cursor_tracking:own(task,'cursor_tracking'),
      marker:originalMarker,watch_tracking:own(task,'watch_tracking'),paused_watch_tracking:own(task,'paused_watch_tracking'),status:own(task,'status'),acquisition_status:status});
    const gateValues=['clear_gate','clear_reason','clear_signal_at','clear_event_name','clear_tool_use_id','clear_session_id'].map(k=>[k,own(watch,k)]);
    return (marker,completed)=>{
      if(pauseTransition||!sameOwner()||own(task,'status')!==before.status||own(task,'watch_tracking')!=null
        ||own(task,'paused_watch_tracking')!==watch||own(task,'cursor_tracking')!==before.cursor_tracking
        ||own(task,'watch_finished')!==marker||own(task,'completed_watch_tracking')!==completed
        ||!plain(marker)||!plain(completed)||marker===before.marker||completed===before.completed_watch_tracking
        ||own(marker,'needs_input')!==true||own(marker,'gate_kind')!=='question'
        ||!gateValues.every(([k,v])=>own(watch,k)===v))return;
      const at=Date.parse(own(marker,'at')||'');
      if(!(at>=linked&&own(marker,'paused_at')===own(marker,'at')))return;
      pauseTransition=Object.freeze({kind:'codex-active-recording-owned-question-pause-v1',task,watch,state,project,
        before,after:Object.freeze({marker,completed_watch_tracking:completed,watch_tracking:own(task,'watch_tracking'),paused_watch_tracking:own(task,'paused_watch_tracking'),cursor_tracking:own(task,'cursor_tracking'),status:before.status}),
        marker_shape:Object.freeze(shape(marker).map(Object.freeze)),completed_shape:Object.freeze(shape(completed).map(Object.freeze)),
        gate_values:Object.freeze(gateValues.map(Object.freeze)),writer_at_ms:at});
    };
  };
  const old=codexQuestionAcquisitionByWatch.get(watch),b=old&&codexQuestionAcquisitionScopes.get(old);
  if(b&&b.task===task&&b.state===state&&b.current())return old;
  const scope=Object.freeze({}),bound=Object.freeze({task,watch,state,project,id,created,current,recordingPauseTransition:()=>pauseTransition,inputs:Object.freeze({task,watch,state,project,marker:undefined,hint:null}),
    snapshot:Object.freeze({task_id:id,created_at:created,status,watch:Object.freeze(Object.fromEntries(keys.map(k=>[k,own(watch,k)??null]))),birth_at_ms:birth,linked_at_ms:linked})});
  codexQuestionAcquisitionScopes.set(scope,bound);codexQuestionAcquisitionByWatch.set(watch,scope);codexQuestionAcquisitionPauseWriters.set(scope,preparePause);return current()?scope:null;
}
function codexPluginQuestionAcquisitionContext(scope){const b=codexQuestionAcquisitionScopes.get(scope);return b&&b.current()?b:null;}

function captureCodexPluginQuestionScope(task, watch, deps) {
  const q = require('./codex_plugin_question_interruption');
  if (!task || !watch || watch.kind !== 'ide_agent' || watch.provider !== 'codex' || watch.surface !== 'plugin'
    || (watch.source || 'local') !== 'local' || watch.stream_optin === false || watch.clear_cancelled
    || !['todo','done'].includes(task.status) || task.watch_tracking != null || task.paused_watch_tracking !== watch
    || task.watch_finished?.needs_input !== true || watch.clear_gate !== 'question'
    || typeof deps.getState !== 'function' || typeof deps.getCodexCompletionHint !== 'function') return null;
  const state = deps.getState(), owners = (state?.projects || []).filter(p => (p.tasks || []).includes(task));
  const matches = (state?.projects || []).flatMap(p => p.tasks || []).filter(t => t.id === task.id);
  const hint = deps.getCodexCompletionHint(watch), linked = codexHookHintFloorMs(watch), birth = Date.parse(task.created_at || '');
  if (owners.length !== 1 || matches.length !== 1 || matches[0] !== task || !task.id || !(birth > 0 && linked >= birth)
    || !hint || !isCodexQuestionGateEvent(hint.event_name, hint.tool_name, hint.agent_id)
    || hint.transcript_path !== watch.transcript_path || !require('./codex_hook_completion').codexWatchMatchesSnapshot(watch,hint)
    || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(hint.turn_id || '')
    || !/^call_[A-Za-z0-9_-]{1,200}$/.test(hint.tool_use_id || '') || !q.hookQuestions(hint.tool_input?.questions)) return null;
  const project = owners[0], marker = task.watch_finished, markerKey = JSON.stringify(marker), hintKey = JSON.stringify(hint);
  const wKey = q.watchKey(watch), id = task.id, created = task.created_at, status = task.status;
  const pointers = ['watch_tracking','completed_watch_tracking','cursor_tracking'].map(k=>[k,task[k]]);
  const opened = Date.parse(hint.updated_at || ''), paused = Date.parse(marker.paused_at || watch.clear_signal_at || '');
  if (!(opened > linked && paused >= opened)) return null;
  const current = (recordingContext = 'other') => {
    const latest = deps.getState(), latestHint = deps.getCodexCompletionHint(watch);
    const result = (latest?.projects || []).includes(project) && (project.tasks || []).includes(task)
      && (latest.projects || []).flatMap(p => p.tasks || []).filter(t => t.id === id).length === 1
      && task.id === id && task.created_at === created && task.status === status && task.paused_watch_tracking === watch
      && pointers.every(([k,value])=>task[k]===value)
      && task.watch_finished === marker && JSON.stringify(marker) === markerKey && q.watchKey(watch) === wKey
      && JSON.stringify(latestHint) === hintKey;
    const capture=require('./codex_plugin_question_source_recording');
    if(capture.interested(scope)){const token=Object.freeze({});codexPluginQuestionGuardInputs.set(token,{scope,state:latest,hint:latestHint,result,recordingContext,bound:{task,watch,project,marker}});capture.guardInput(token);}
    return result;
  };
  const previous = codexPluginQuestionByWatch.get(watch), old = previous && codexPluginQuestionScopes.get(previous);
  if (old && old.task === task && old.current()) return previous;
  const scope = Object.freeze({});
  codexPluginQuestionScopes.set(scope, { task, watch, project, marker, markerKey, pointers, id, created, status, wKey, deps, hint: structuredClone(hint), state, linked, birth, opened, paused, current });
  codexPluginQuestionByWatch.set(watch,scope);
  return current() ? scope : null;
}
// Recording reads only already-bound own data properties. No state/hook/source getter.
function codexPluginQuestionRecordingContext(scope) {
  const b=codexPluginQuestionScopes.get(scope);if(!b)return null;
  const {types}=require('node:util'),value=(o,k)=>o&&typeof o==='object'&&!types.isProxy(o)?Object.getOwnPropertyDescriptor(o,k)?.value:undefined;
  const keys=['kind','provider','source','surface','host','remote_host','remoteHost','session_id','sessionId','thread_id','threadId','conversation_id','conversationId','transcript_path','transcriptPath','linked_at','stream_optin','workspace_path','workspacePath','execution_mode','executionMode'];
  const watchKey=()=>{const v=keys.map(k=>value(b.watch,k)??null);return v.some(x=>!['string','number','boolean'].includes(typeof x)&&x!==null)?null:JSON.stringify(v);};
  const current=()=>{const tasks=value(b.project,'tasks');return !types.isProxy(tasks)&&Array.isArray(tasks)
    &&Object.entries(Object.getOwnPropertyDescriptors(tasks)).some(([key,d])=>/^(?:0|[1-9][0-9]*)$/.test(key)
      &&Number(key)<value(tasks,'length')&&Number(key)<4294967295&&Object.hasOwn(d,'value')&&d.value===b.task)
    &&value(b.task,'id')===b.id&&value(b.task,'created_at')===b.created&&value(b.task,'status')===b.status
    &&value(b.task,'paused_watch_tracking')===b.watch&&b.pointers.every(([k,v])=>value(b.task,k)===v)
    &&value(b.task,'watch_finished')===b.marker&&watchKey()===b.wKey&&value(b.watch,'stream_optin')===true;};
  if(!current())return null;
  return {task_id:b.id,watch:b.watch,current,inputs:{task:b.task,watch:b.watch,project:b.project,marker:b.marker,state:b.state,hint:b.hint},snapshot:{task_id:b.id,created_at:b.created,status:b.status,
    watch:Object.fromEntries(keys.map(k=>[k,value(b.watch,k)??null])),hook:Object.fromEntries(['session_id','turn_id','transcript_path','event_name','tool_name','tool_use_id','updated_at','remote_host','agent_id'].map(k=>[k,value(b.hint,k)??null])),
    hook_questions:require('./codex_plugin_question_interruption').hookQuestions(b.hint.tool_input.questions),hook_projection:'selected-stored-hint-v1',
    linked_at_ms:b.linked,birth_at_ms:b.birth,opened_at_ms:b.opened,paused_at_ms:b.paused}};
}
function applyCodexPluginQuestionInterruption(scope, receipt, consume) {
  const bound = codexPluginQuestionScopes.get(scope);
  if (!bound || typeof consume !== 'function' || !bound.current('apply-pre')) return false;
  const q = require('./codex_plugin_question_interruption');
  return consume(receipt,scope,(fact,sourceCurrent) => {
    const {task,watch,hint,deps} = bound;
    const host = '';
    if (!fact || fact.session_id !== hint.session_id || fact.turn_id !== hint.turn_id || fact.call_id !== hint.tool_use_id
      || fact.path !== watch.transcript_path || fact.source_host !== host || !Number.isSafeInteger(fact.request_id) || fact.request_id < 0
      || !Number.isSafeInteger(fact.history_generation) || fact.history_generation < 0
      || fact.questions_sha256 !== require('node:crypto').createHash('sha256').update(JSON.stringify(q.hookQuestions(hint.tool_input.questions))).digest('hex')
      || !(fact.pending_observed_at_ms >= Math.max(bound.linked,bound.birth,bound.opened,bound.paused)
        && fact.interrupted_observed_at_ms >= fact.pending_observed_at_ms)) return false;
    const at = typeof deps.now === 'function' ? deps.now() : Date.now();
    require('./codex_plugin_question_source_recording').reducer(scope,'reducer-now',at);
    if (!Number.isFinite(at) || at < fact.interrupted_observed_at_ms || !bound.current('apply-final') || !sourceCurrent()) return false;
    // Known synchronous reducer only; no idle/answer/Done inference and no await.
    const wt = {...watch}; markCancelledWatchClear(wt,new Date(at).toISOString());
    task.last_watch_clear = null; recordWatchFinished(task,wt);
    const capture=require('./codex_plugin_question_source_recording');if(capture.interested(scope)){const token=Object.freeze({});codexPluginQuestionGuardInputs.set(token,{scope,kind:'reducer-output',task});capture.guardInput(token);}
    codexPluginQuestionScopes.delete(scope); codexPluginQuestionByWatch.delete(watch);
    return true;
  }) === true;
}

function createWatchPoller(deps) {
  const pollMs = deps.pollMs ?? DEFAULT_POLL_MS;
  let timer = null;
  let started = false;
  let tickInFlight = false;
  let tickQueued = false;
  let draining=false,tickSettlement=null;const targetedCodeUpdates=[];
  const transcriptWatcher =
    deps.pausedTranscriptWatch === false
      ? null
      : typeof deps.createPausedTranscriptWatcher === 'function'
        ? deps.createPausedTranscriptWatcher({
            onActivity: () => {
              runTick().catch((err) => console.error('[watch_tracker] transcript-triggered tick error:', err));
            },
            debounceMs: deps.pausedTranscriptDebounceMs,
            pollIntervalMs: deps.pausedTranscriptPollMs,
          })
        : createPausedTranscriptWatcher({
            onActivity: () => {
              runTick().catch((err) => console.error('[watch_tracker] transcript-triggered tick error:', err));
            },
            debounceMs: deps.pausedTranscriptDebounceMs,
            pollIntervalMs: deps.pausedTranscriptPollMs,
          });

  // Per-task tick errors: log ONCE per task per distinct message (the 1s poll would otherwise
  // storm the log with the same error every tick — never silent-swallow, never a retry storm).
  // Bounded: cleared wholesale past a small cap (deleted tasks would otherwise pin entries).
  const taskTickErrorLogged = new Map();
  function logTaskTickErrorOnce(task, err) {
    const key = String((task && task.id) || '?');
    const msg = err && err.message ? err.message : String(err);
    if (taskTickErrorLogged.get(key) === msg) return;
    if (taskTickErrorLogged.size > 200) taskTickErrorLogged.clear();
    taskTickErrorLogged.set(key, msg);
    console.error(`[watch_tracker] tick: task ${key} watch check failed (isolated; other tasks continue):`, msg);
  }

  async function tick() {
    let state;
    try {
      state = deps.getState();
    } catch {
      return;
    }
    let changed = false;
    const notificationQueue = [];
    for (const project of state.projects || []) {
      if (draining) break;
      for (const task of project.tasks || []) {
        // A tick is a serial scan. Once shutdown closes admission, finish the
        // current task's read but do not acquire another task or project source.
        if (draining) break;
        try {
          const browserBinding = task.watch_tracking || task.paused_watch_tracking || task.completed_watch_tracking;
          // grok (local or SSH): the link seeded title/preview once; keep them following the
          // session's own native name and latest human prompt (lib/grok_native_identity.js).
          // Additive: the grok completion/re-arm handling below runs unchanged.
          if (isGrokIdentityBinding(browserBinding) && typeof deps.readGrokNativeIdentity === 'function') {
            try {
              const identity = await deps.readGrokNativeIdentity(browserBinding);
              const current = task.watch_tracking || task.paused_watch_tracking || task.completed_watch_tracking;
              if (current === browserBinding && applyGrokNativeIdentity(task, browserBinding, identity)) changed = true;
            } catch { /* a native identity read never breaks the watch */ }
          }
          if (browserBinding?.kind === 'browser_chat' && browserBinding.provider === 'claude'
            && browserBinding.surface === 'design') {
            let snapshot;
            try {
              snapshot = typeof deps.findBrowserChatSnapshot === 'function'
                ? await deps.findBrowserChatSnapshot(browserBinding.provider, browserBinding.conversation_id, browserBinding.tab_id) : null;
            } catch (err) {
              snapshot = { ...browserBinding, source_available: false, source_error: err?.message || String(err) };
            }
            if (applyBrowserDesignSnapshot(task, snapshot, deps.applyTaskStatusChange,
              typeof deps.now === 'function' ? deps.now() : Date.now())) changed = true;
            continue;
          }
          if (isClaudeCoworkHookTracking(browserBinding)) {
            let snapshot = null;
            try { snapshot = await deps.readClaudeCoworkHookSnapshot?.({...browserBinding, task_id:String(task.id)}); } catch { /* unavailable */ }
            if ((task.watch_tracking || task.paused_watch_tracking || task.completed_watch_tracking) === browserBinding
              && applyClaudeCoworkHookSnapshot(task, snapshot, deps.applyTaskStatusChange,
                typeof deps.now === 'function' ? deps.now() : Date.now())) changed = true;
            continue;
          }
          if (isClaudeHubTracking(browserBinding)) {
            // Retained native history does not establish current activity.
            let snapshot = null;
            try { snapshot = await deps.readClaudeHubSnapshot?.(browserBinding); } catch { /* unavailable */ }
            if ((task.watch_tracking || task.paused_watch_tracking || task.completed_watch_tracking) === browserBinding
              && applyClaudeHubSnapshot(task, snapshot)) changed = true;
            continue;
          }
          // ChatGPT server conversations (desktop Chat, Work in the cloud): app log + thread catalog.
          if (isChatGptServerBinding(browserBinding)) {
            let snapshot;
            try {
              snapshot = typeof deps.readChatGptServerSnapshot === 'function'
                ? await deps.readChatGptServerSnapshot(browserBinding.session_id,
                  chatGptServerReadOptions(task, browserBinding)) : null;
            } catch (err) {
              snapshot = { source_available: false, source_error: err?.message || String(err) };
            }
            if (applyChatGptServerSnapshot(task, snapshot, deps.applyTaskStatusChange,
              typeof deps.now === 'function' ? deps.now() : Date.now())) changed = true;
            continue;
          }
          if (browserBinding?.kind === 'ide_agent' && browserBinding.provider === 'claude_cowork'
            && browserBinding.execution_mode === 'cloud') {
            let snapshot;
            try {
              const readSnapshot = require('./claude_desktop_cowork_tracker').isDesktopCoworkChromeWatch(browserBinding)
                ? deps.readDesktopCoworkSnapshot : deps.readClaudeCloudCoworkSnapshot;
              snapshot = isClaudeCloudCoworkTracking(browserBinding) && typeof readSnapshot === 'function'
                ? await readSnapshot(browserBinding.session_id) : null;
            } catch (err) {
              snapshot = { session_id: browserBinding.session_id, source_available: false,
                source_error: err?.message || String(err) };
            }
            if (applyClaudeCloudCoworkSnapshot(task, snapshot, deps.applyTaskStatusChange,
              typeof deps.now === 'function' ? deps.now() : Date.now())) changed = true;
            continue;
          }
          if (isBrowserCode(browserBinding)) {
            const snapshot = deps.findBrowserChatSnapshot?.('claude', browserBinding.conversation_id, browserBinding.tab_id);
            if (applyBrowserCodeSnapshot(task, snapshot, deps.applyTaskStatusChange)) changed = true;
            continue;
          }
          if (isBrowserCowork(browserBinding)) {
            const snapshot = typeof deps.findBrowserChatSnapshot === 'function'
              ? deps.findBrowserChatSnapshot(browserBinding.provider, browserBinding.conversation_id) : null;
            if (applyBrowserCoworkSnapshot(task, snapshot, deps.applyTaskStatusChange)) changed = true;
            continue;
          }
          // Resume pass: a paused "needs input" task whose agent started generating
          // again flips back to active tracking.
          // 'done' = checked: the pill (and its paused watch) lives independently of the tick.
          if ((task.status === 'todo' || task.status === 'done') && task.watch_finished?.needs_input && task.paused_watch_tracking) {
            const originalPausedWatch = task.paused_watch_tracking;
            const normalizedPausedWatch = normalizeWatchTracking(originalPausedWatch, null);
            // Source leases and other identity-keyed state use this watch object. Preserve an
            // already-canonical binding (any kind, W78); genuine normalization changes replace it.
            const pwt = keepCanonicalWatch(originalPausedWatch, normalizedPausedWatch);
            task.paused_watch_tracking = pwt;
            if (pwt) {
              const commitGrokRead = captureGrokWatchRead(task, project, 'paused_watch_tracking', deps.getState);
              const pausedRead = commitGrokRead ? { ...pwt } : pwt;
              const cliContextGate = pwt.kind === 'ide_agent' && pwt.provider === 'claude' && pwt.source === 'local'
                && ['cli', 'terminal', 'claude-code'].includes(pwt.surface) && ['question', 'permission'].includes(pwt.clear_gate)
                && typeof deps.onClaudeCliContextGateTransition === 'function';
              const pluginBefore = cliContextGate ? JSON.stringify(task) : null;
              const pausedAtMs =
                Date.parse(task.watch_finished.paused_at || pwt.clear_signal_at || '') || 0;
              let resumed = false;
              let keepGrokLink = false;
              if (typeof deps.pumpCodexPluginQuestion === 'function') {
                const scope = captureCodexPluginQuestionScope(task,pwt,deps);
                if (scope) {
                  await deps.pumpCodexPluginQuestion(task.id,pwt,scope);
                  if (task.paused_watch_tracking !== pwt || !task.watch_finished?.needs_input) { changed = true; continue; }
                  const bound = codexPluginQuestionScopes.get(scope);
                  if (!bound || !bound.current()) continue;
                }
              }

              if (pwt.kind === 'ide_agent') {
                if (commitGrokRead && pausedAtMs > 0 && typeof deps.shouldCompleteGrokWatch === 'function') {
                  // A terminal native row after this pause can end the gate without a new
                  // generating burst. Keep the existing reader's child/background holds and
                  // never import an older terminal from before the pause.
                  const terminalRead = { ...pausedRead,
                    linked_at: new Date(Math.max(Date.parse(pwt.linked_at || '') || 0, pausedAtMs + 1)).toISOString() };
                  // The detail receives a source's own "cannot tell" (source_unknown) and its newest record; it names no
                  // task, so this read keeps the producer-liveness key it always used.
                  const terminalDetail = {};
                  const terminal = await readGrokCompletion(terminalRead, deps.shouldCompleteGrokWatch, terminalDetail);
                  // Seen but unreadable (hold-v2): a state the source says it cannot tell (only the Grok 2.0.9 unified
                  // store sets detail.source_unknown) is served Unknown on the paused row too, and the first read that
                  // can tell lifts it. The loss fields are mirrored onto the read copy, whose later commit copies it back.
                  const unreadable = terminal === 'unknown' && !!terminalDetail.source_unknown;
                  if (unreadable || pwt.grok_source_lost?.unreadable) {
                    if (!commitGrokRead(pausedRead)) continue;
                    if (pwt.grok_source_lost?.unreadable) pwt.last_error = null; // set again below while it stands
                    applyGrokSourceLoss(pwt, unreadable ? 'unknown' : terminal === 'unknown' ? '' : terminal, terminalDetail,
                      new Date(typeof deps.now === 'function' ? deps.now() : Date.now()).toISOString());
                    for (const key of ['grok_source_lost', 'native_source_state', 'last_error']) {
                      if (Object.hasOwn(pwt, key)) pausedRead[key] = pwt[key];
                      else delete pausedRead[key];
                    }
                    changed = true;
                    if (unreadable) continue;
                  }
                  if (terminal === 'done' || terminal === 'cancelled') {
                    if (!commitGrokRead(pausedRead)) continue;
                    if (terminal === 'cancelled') markCancelledWatchClear(pwt,
                      new Date(typeof deps.now === 'function' ? deps.now() : Date.now()).toISOString());
                    else {
                      delete pwt.clear_gate;
                      delete pwt.clear_reason;
                      delete pwt.clear_cancelled;
                    }
                    delete pwt.clear_signal_at;
                    delete pwt.clear_event_name;
                    task.last_watch_clear = null;
                    task.watch_tracking = null;
                    task.cursor_tracking = null;
                    recordWatchFinished(task, pwt);
                    changed = true;
                    continue;
                  }
                }
                if (finishPausedGeminiWatchIfTerminal(task, pwt, deps, pausedAtMs)) {
                  changed = true;
                  continue;
                }
                if (await finishPausedClaudeWatchIfTerminal(task, pwt, deps, pausedAtMs)) {
                  changed = true;
                  continue;
                }
                if (await finishPausedCodexWatchIfTerminal(task, pwt, deps, pausedAtMs)) {
                  changed = true;
                  continue;
                }
                const codexRollout = await finishPausedCodexWatchFromRollout(task, pwt, deps);
                if (codexRollout.finished) {
                  changed = true;
                  continue;
                }
                // LATE RE-STAMP of an open codex gate's identity. finishPausedCodexWatchIfTerminal
                // has just asked the hook store about this tracking, and the store answers by
                // attaching its forward-filled tool id to it (getCompletionHintForTracking ->
                // attachGateIdentityEvidence) — so THIS is the tick where both channels are visible
                // while the gate is still open. The pause-time decision (codexGateJoinToolUseId, at
                // the poller's codex branch) can only use evidence that had already arrived; when
                // the gate's own PreToolUse lands after the pause it never got a second chance, and
                // the gate stayed named in the rollout namespace no consumer joins on.
                if (pwt.provider === 'codex' && pwt.clear_gate && pwt.clear_tool_use_id) {
                  const upgraded = codexGateIdentityUpgrade(
                    pwt.clear_tool_use_id,
                    codexGateIdentityEvidenceOf(pwt),
                    {
                      nowMs: typeof deps.now === 'function' ? deps.now() : Date.now(),
                      linkedAtMs: codexHookHintFloorMs(pwt),
                      pausedAtMs,
                      openGateCount: countOpenCodexGatesForSession(state, pwt),
                    },
                  );
                  if (upgraded && upgraded !== pwt.clear_tool_use_id) {
                    pwt.clear_tool_use_id = upgraded;
                    changed = true;
                  }
                }
                // Reuse this tick's rollout read (finishPausedCodexWatchFromRollout) rather than a second.
                const resumeDeps = codexRollout.generation === undefined ? deps
                  : Object.create(deps, { shouldResumeCodexWatch: { value: async () => codexRollout.generation } });
                const childGateBefore = pwt.codex_gate_scan_call_id;
                resumed = await shouldResumeIdeAgentWatch(pausedRead, resumeDeps, pausedAtMs);
                keepGrokLink = grokResumeKeepsLink.delete(pausedRead) && !!resumed;
                // A Work child-gate handoff (handOffCodexWorkChildGate) kept the task at needs-input
                // but moved its pause to a sibling's waiting gate: persist the moved pause.
                if (!resumed && pwt.codex_gate_scan_call_id !== childGateBefore) changed = true;
                if (!resumed && handOffAgyCliHeldGate(task, pwt, deps, pausedAtMs)) changed = true;
              }
              if (commitGrokRead) {
                if (!commitGrokRead(pausedRead)) continue;
                changed = true;
              }
              if (resumed) {
                if(pluginBefore!==null && (task.paused_watch_tracking!==pwt || JSON.stringify(task)!==pluginBefore
                  || !(deps.getState()?.projects||[]).includes(project) || !project.tasks?.includes(task)))continue;
                if (pwt.kind === 'ide_agent' && pwt.provider === 'claude' && pwt.surface === 'cli'
                  && pwt.source === 'local' && pwt.clear_gate === 'question'
                  && typeof deps.prepareClaudeCliQuestionResume === 'function'
                  && ![true, 'not-applicable'].includes(deps.prepareClaudeCliQuestionResume(task, pwt, Date.now()))) continue;
                // The gate this watch is resuming past is now ANSWERED — bank its rollout id so a
                // rollout that has not caught up cannot re-open it (see the ledger above).
                rememberCodexAnsweredGate(pwt);
                if(cliContextGate){let ran=false;const once=()=>{if(ran)return;ran=true;resumeWatchTracking(task,pwt,deps.applyTaskStatusChange,{preserveLinkedAt:false});};
                  try{deps.onClaudeCliContextGateTransition('resume',task,pwt,once);}finally{once();}}
                else {
                  resumeWatchTracking(task, pwt, deps.applyTaskStatusChange, {
                    // A Grok 2.0.9 sub-agent's answered gate after the watched session's own turn ended (keep_link):
                    // that session writes nothing more for the sub-agent's turn, so its finished turn stays in scope.
                    preserveLinkedAt: !!pwt.claude_desktop_cancel || keepGrokLink,
                    preserveClaudeDesktopCancel: !!pwt.claude_desktop_cancel,
                  });
                }
                changed = true;
              }
            }
            continue;
          }
          // Completed-watch re-arm for the FILE-BASED ide_agent providers: claude_cowork
          // (audit.jsonl) and grok (session events.jsonl). Neither has hooks, so unlike
          // claude/codex/cursor — whose finished watch is re-armed by a hook POST
          // (applyClaude/Codex/CursorHookResume) the instant a new prompt arrives — a followed-up
          // turn is only observable by polling the session's own file. Both shapes below use the
          // exact active-generation classifier the paused-gate resume already relies on
          // (deps.shouldResumeClaudeCoworkWatch / deps.shouldResumeGrokWatch), and the bank replay
          // drives this same pass, so a replay follows production rather than a second code path.
          //
          // DONE shape (done -> working): a finished, non-gate, non-cancel watch whose file shows a
          // FRESH generation burst started after the done re-arms the SAME watch, and the completion
          // pass then tracks the follow-up turn to its own done. generatedAfter() guards against
          // re-detecting the seed.
          //
          // CANCELLED shape (cancelled -> working): owner decision D20 (2026-09-04,
          // docs/Rules/grading-decisions.md D20 and docs/DesignDecisions.md 2026-09-04), which
          // SUPERSEDES the CancelledState campaign's Night-2 disposition that left these two
          // providers with no cancelled re-arm at all (docs/Campaigns/Archive/CancelledState/
          // StateContract.md, and its Lane2Audit.md Q-1). A cancelled clear leaves watch_finished
          // null and marks the binding clear_cancelled with the instant the cancel was cleared
          // (clear_cancelled_at, markCancelledWatchClear), and that binding re-arms ONLY on an
          // explicit generation start STRICTLY AFTER that instant — freshStartAfter, never
          // generatedAfter's activity fallbacks. That is what keeps the false-rearm scar closed,
          // because on both providers the cancelled turn's own trailing state still reads as
          // "generating": cowork's cancel arrives on Claude's main log while the audit tail still
          // carries the SEED's start (its last human-user line), and grok's stale-sub-agent release
          // leaves the seed's turn_started standing. Both of those are the cancelled turn's own
          // start, never strictly after the stamp — so only a genuinely fresh human-user audit line
          // (cowork) or a fresh turn_started (grok, including a late sub-agent finisher's wake turn,
          // which is now honestly recovered instead of stranded) re-arms.
          // Missing stamp = fail closed: a cancel persisted before this land, or any binding with no
          // clear_cancelled_at, never re-arms and never even reads the file — the pill stays as it
          // is and dismissing or re-linking still works.
          // Codex CLI/Desktop/plugin (local or SSH) and the Chrome side panel: a completed watch
          // re-arms only on a fresh parent task_started in its bound rollout
          // (deps.shouldResumeCompletedCodexWatch reads exactly that). A reply to an async question
          // that starts a new native turn never re-arms through the hook route, so this read is the
          // follow-up's only re-arm path; late tool/output activity alone must never re-arm. For an
          // SSH watch the start is the other Mac's clock and doneAtMs this Mac's: codexRearmAnchorMs
          // converts doneAtMs into the remote clock read in the same ssh exec as the copy
          // (codex_completed_watch_generation), and the comparison and anchor use that instant.
          const completedBinding = task.completed_watch_tracking;
          const completedStatus = task.status;
          const completedMarker = task.watch_finished;
          const codexCompletedRearm = codexCompletedRearmBinding(completedBinding)
            && typeof deps.shouldResumeCompletedCodexWatch === 'function';
          const completedReadStillCurrent = () =>
            task.completed_watch_tracking === completedBinding && task.status === completedStatus
            && task.watch_finished === completedMarker && !task.watch_tracking && !task.paused_watch_tracking
            && (deps.getState().projects || []).includes(project) && (project.tasks || []).includes(task);
          const completedRearmFn =
            task.completed_watch_tracking && task.completed_watch_tracking.kind === 'ide_agent'
              ? codexCompletedRearm
                ? deps.shouldResumeCompletedCodexWatch
                : task.completed_watch_tracking.provider === 'claude_cowork'
                  ? deps.shouldResumeClaudeCoworkWatch
                  : task.completed_watch_tracking.provider === 'grok'
                    ? deps.shouldResumeGrokWatch
                    : null
              : null;
          // 'done' = checked: the pill (and its completed binding) lives independently of the tick.
          const completedRearmEligible =
            (task.status === 'todo' || task.status === 'done')
            && !task.paused_watch_tracking
            && !!task.completed_watch_tracking
            && typeof completedRearmFn === 'function';
          if (
            completedRearmEligible
            && task.watch_finished
            && !task.watch_finished.needs_input
            && !task.completed_watch_tracking.clear_cancelled
          ) {
            const cwt = normalizeWatchTracking(task.completed_watch_tracking, null);
            if (cwt) {
              const commitGrokRead = captureGrokWatchRead(task, project, 'completed_watch_tracking', deps.getState);
              const doneAtMs = Date.parse(task.watch_finished.at || cwt.clear_signal_at || '') || 0;
              if (codexCompletedRearm && !doneAtMs) continue; // no completion instant: nothing to be "after"
              let gen = null;
              try {
                // An SSH Codex read ranks its file by this Done instant (the completed-copy cap keeps the
                // most recently finished per machine; lib/codex_async_remote_attention.js).
                gen = commitGrokRead ? await readGrokGeneration(cwt, completedRearmFn, {
                  finishedAtMs: doneAtMs,
                  sessionId: cwt.session_id,
                  workSinceIso: require('./grok_session_tracker').grokWatchWorkSince(cwt),
                }) : codexCompletedRearm ? await completedRearmFn(cwt, { finishedAtMs: doneAtMs }) : await completedRearmFn(cwt);
              } catch {
                gen = null; // transient file read error: keep the watch finished, retry next tick
              }
              if (commitGrokRead) {
                if (!commitGrokRead(cwt)) continue;
                changed = true;
              }
              if (codexCompletedRearm && !completedReadStillCurrent()) continue; // the task moved under the read
              const rearmAfterMs = codexCompletedRearm ? codexRearmAnchorMs(gen, doneAtMs, { shape: 'done' }) : doneAtMs;
              const freshByClock = codexCompletedRearm && rearmAfterMs != null && freshStartAfter(gen, rearmAfterMs);
              const freshByOrder = codexCompletedRearm && !freshByClock && codexStartFollowsDoneTurn(gen, doneAtMs);
              const monitorHold = commitGrokRead && gen?.monitor_stop_hold;
              const heldMonitorWake = gen?.generating === false && gen.inactive_reason === 'completion_signal'
                && doneAtMs > 0 && monitorHold?.started_at_ms > doneAtMs && monitorHold.until_ms > rearmNowMs(deps);
              const scheduledChild = commitGrokRead && gen?.scheduled_child_wake;
              const scheduledWake = gen?.generating === false && gen.inactive_reason === 'completion_signal'
                && doneAtMs > 0 && scheduledChild?.started_at_ms > doneAtMs && scheduledChild.started_at_ms <= rearmNowMs(deps);
              // A Grok follow-up whose first wait on the user (a question or permission) is already open when this
              // read lands is not generating, but its turn started after the Done: re-arm it so the completion pass
              // serves the gate (Blocked) instead of leaving the row Done for the whole wait.
              const grokGateAfterDone = !!commitGrokRead && grokTurnAwaitingUserAfter(gen, doneAtMs);
              // A Grok 2.0.9 sub-agent woken after the Done by its own job's end (hold-v2: the row returns to Working).
              // The watched session writes nothing for that turn, so the re-armed watch keeps its own link: the
              // session's finished turn stays in scope and the woken sub-agent's outstanding work holds it, until it
              // ends (Done again) or waits on the user (Blocked).
              const grokSubagentWake = commitGrokRead && gen?.subagent_wake;
              const subagentWake = gen?.generating === false && gen.inactive_reason === 'completion_signal'
                && doneAtMs > 0 && grokSubagentWake?.started_at_ms > doneAtMs && grokSubagentWake.started_at_ms <= rearmNowMs(deps);
              // A Grok 2.0.9 turn that ended after the Done and had already ended when this read landed (the store writes a
              // short wake turn only at its end, so a read that missed its log line never saw it running: d2-supervised-short,
              // and c5 sub-agent-parent-early-done, where it began before a Done served while it ran). The source names it
              // (lib/grok_session_tracker.js ended_turn_wake); the watch re-arms at its start and the completion pass serves
              // its own end, so the row shows Working, then Done again, instead of staying on the first Done.
              const grokEndedTurn = commitGrokRead && gen?.ended_turn_wake;
              const endedTurnWake = gen?.generating === false && gen.inactive_reason === 'completion_signal'
                && doneAtMs > 0 && grokEndedTurn?.ended_at_ms > doneAtMs && grokEndedTurn.started_at_ms <= rearmNowMs(deps);
              const ownRearm = heldMonitorWake || scheduledWake || grokGateAfterDone || endedTurnWake || generatedAfter(gen, doneAtMs);
              if (codexCompletedRearm ? freshByClock || freshByOrder : ownRearm || subagentWake) {
                const wt = { ...cwt };
                const keepLink = !codexCompletedRearm && !ownRearm && subagentWake;
                resumeWatchTracking(task, wt, deps.applyTaskStatusChange, keepLink ? { preserveLinkedAt: true } : undefined);
                // Anchor the re-armed completion check at the follow-up's generation start (strictly
                // after the seed's done) so the seed's result is out of scope and the next result the
                // completion pass sees is the follow-up's — the *TurnCompletedSince scans drop
                // ts < linked_at. (rearmAfterMs is doneAtMs in the generation's own clock.)
                if (keepLink) { /* the link stays (above) */ }
                else if (freshByOrder) anchorWatchAfterDoneTurnEnd(wt, gen);
                else if (endedTurnWake && !heldMonitorWake && !scheduledWake) anchorGrokEndedTurn(wt, grokEndedTurn);
                else anchorWatchAtTurnStart(wt, heldMonitorWake || scheduledWake
                  ? new Date((heldMonitorWake ? monitorHold : scheduledChild).started_at_ms).toISOString()
                  : grokGateAfterDone && !generatedAfter(gen, doneAtMs) ? gen.last_turn_started_at : gen.start_signal_at, rearmAfterMs);
                // An SSH start is the remote clock, but the hook store's hints are this Mac's: give its
                // filters their own local floor (rounded late, never before Done), or the finished
                // turn's Stop reads as the follow-up's on the next tick (HIGH-2). A native-order re-arm is
                // anchored before the Done on every route, so its floor is the re-arm instant (H25-C02).
                if (codexCompletedRearm) setCodexHookHintFloor(wt, codexDoneRearmHintFloorMs(gen, doneAtMs, freshByOrder), rearmNowMs(deps));
                changed = true;
              }
            }
            continue;
          }
          if (
            completedRearmEligible
            && !task.watch_finished
            && task.completed_watch_tracking.clear_cancelled === true
          ) {
            const cwt = normalizeWatchTracking(task.completed_watch_tracking, null);
            const anchorMs = cwt ? Date.parse(cwt.clear_cancelled_at || '') || 0 : 0;
            if (cwt && anchorMs > 0) {
              const commitGrokRead = captureGrokWatchRead(task, project, 'completed_watch_tracking', deps.getState);
              let gen = null;
              try {
                gen = commitGrokRead ? await readGrokGeneration(cwt, completedRearmFn)
                  : codexCompletedRearm ? await completedRearmFn(cwt, { finishedAtMs: anchorMs }) : await completedRearmFn(cwt);
              } catch {
                gen = null; // transient file read error: keep the cancel as it is, retry next tick
              }
              if (commitGrokRead) {
                if (!commitGrokRead(cwt)) continue;
                changed = true;
              }
              if (codexCompletedRearm && !completedReadStillCurrent()) continue;
              // An SSH Codex start is the remote clock: compare it with the cancel instant converted
              // late into that clock (codexRearmAnchorMs); every other generation keeps anchorMs.
              const rearmAfterMs = codexCompletedRearm ? codexRearmAnchorMs(gen, anchorMs, { shape: 'cancel' }) : anchorMs;
              const grokGateAfterCancel = !!commitGrokRead && rearmAfterMs != null && !freshStartAfter(gen, rearmAfterMs)
                && grokTurnAwaitingUserAfter(gen, rearmAfterMs);
              if (rearmAfterMs != null && (freshStartAfter(gen, rearmAfterMs) || grokGateAfterCancel)) {
                const wt = { ...cwt };
                resumeWatchTracking(task, wt, deps.applyTaskStatusChange);
                // Same anchoring as the done shape: start the re-armed completion check at the fresh
                // turn's own start so the cancelled turn's records are out of scope (freshStartAfter
                // above already proved that start is strictly after the cancel's anchor).
                anchorWatchAtTurnStart(wt, grokGateAfterCancel ? gen.last_turn_started_at : gen.start_signal_at, rearmAfterMs);
                if (codexCompletedRearm) setCodexHookHintFloor(wt, codexRearmHintFloorMs(gen, anchorMs), rearmNowMs(deps));
                changed = true;
              } else if (grokProducerGoneRecordsAfter(cwt, gen)) {
                // Self-heal of a producer-gone release only: a record newer than the last one the
                // release saw means grok wrote again (resumed, or a missed holder). Re-arm the SAME
                // turn with its original link, so the completion pass re-reads it to its real end.
                const wt = { ...cwt };
                resumeWatchTracking(task, wt, deps.applyTaskStatusChange, { preserveLinkedAt: true });
                changed = true;
              }
            }
            continue;
          }
          if (task.status !== 'waiting' && task.status !== 'done') continue; // done = checked; its live watch keeps running
          const priorWatch = task.watch_tracking;
          task.watch_tracking = keepCanonicalWatch(priorWatch, normalizeWatchTracking(priorWatch));
          carryAgyPausedQuestionResume(task, priorWatch);
          if (!task.watch_tracking) continue;
          const wt = task.watch_tracking;
          if (wt.kind === 'browser_chat') {
            const findSnapshot = deps.findBrowserChatSnapshot;
            const snap =
              typeof findSnapshot === 'function' ? findSnapshot(wt.provider, wt.conversation_id, wt.tab_id) : null;
            // A claude deep-research task in flight suppresses the bare generating:false ack flicker
            // (see shouldCompleteBrowserChatWatch); the flag comes from the task-status stream signals.
            const deepResearchInFlight =
              typeof deps.isBrowserChatDeepResearchInFlight === 'function'
                ? deps.isBrowserChatDeepResearchInFlight(wt.provider, wt.conversation_id)
                : false;
            if (shouldCompleteBrowserChatWatch(wt, snap, { deepResearchInFlight })) {
              // browser-grok terminal-shape cancel: grok has no distinct cancel frame — a completion
              // ends its WS turn with `response_done` (→ /complete), a cancel ends with silence and
              // only the DOM-final (this bare generating:false). So a grok turn clearing here WITHOUT
              // a response_done for its turn is a cancel, not a done. resolveBrowserGrokClear applies
              // the grace window (lib/browser_chat.js GROK_CANCEL_CONFIRM_MS): 'pending' means the
              // DOM-final is too fresh to be sure no response_done is still in flight — HOLD this poll.
              if (wt.provider === 'grok' && typeof deps.resolveBrowserGrokClear === 'function') {
                const verdict = deps.resolveBrowserGrokClear(wt.provider, wt.conversation_id, snap);
                if (verdict === 'pending') { changed = true; continue; }
                if (verdict === 'cancelled') markCancelledWatchClear(wt);
              }
              deps.applyTaskStatusChange(task, 'todo');
              task.watch_tracking = null;
              task.cursor_tracking = null;
              recordWatchFinished(task, wt);
            }
            changed = true;
            continue;
          }
          if (wt.kind === 'process') {
            const identity = JSON.stringify([wt.pid, wt.source, wt.host, wt.linked_at, wt.process_start_token]);
            const reading = { ...wt };
            const done = await shouldCompleteProcessWatch(reading, deps);
            if (task.watch_tracking !== wt
              || JSON.stringify([wt.pid, wt.source, wt.host, wt.linked_at, wt.process_start_token]) !== identity
              || !(deps.getState()?.projects || []).some(p => p.id === project.id && p.tasks?.includes(task))) continue;
            Object.assign(wt, reading);
            if (done) {
              deps.applyTaskStatusChange(task, 'todo');
              task.watch_tracking = null;
              task.cursor_tracking = null;
              recordWatchFinished(task, wt);
            }
            changed = true;
          }
          if (wt.kind === 'notification') {
            notificationQueue.push({ task, wt });
          }
          if (wt.kind === 'ide_agent') {
            // Grok reads native files asynchronously. A relink/dismiss can replace this watch
            // while that read is pending; keep its clear markers private until the exact task
            // and binding are still current. Other providers retain their existing read path.
            const commitGrokRead = captureGrokWatchRead(task, project, 'watch_tracking', deps.getState);
            const cliContextGate = wt.provider === 'claude' && wt.source === 'local'
              && ['cli', 'terminal', 'claude-code'].includes(wt.surface)
              && typeof deps.onClaudeCliContextGateTransition === 'function';
            const pluginSource = wt.provider==='claude' && wt.surface==='cli' && wt.source === 'local'
              ? deps.claudeCli317ChildCompletionSource : null;
            const protectedRead = !!pluginSource || cliContextGate
              || !!deps.readClaudeDesktopCompletion && desktopCancellationWatch(wt)
              || deps.useAgyAppNativeDone?.(wt) === true;
            const beforeRead = protectedRead ? JSON.stringify(task) : null;
            if (pluginSource) await pluginSource.refresh(task,wt);
            const readWatch = commitGrokRead || protectedRead ? { ...wt } : wt;
            let sourceHint = null, pluginReadAt = null;
            const readDeps = pluginSource ? {...deps,now:()=>{const at=typeof deps.now==='function'?deps.now():Date.now();pluginReadAt=at;return at;},getClaudeCompletionHint:tracking => {
              const normal = deps.getClaudeCompletionHint?.(tracking);
              if (normal) return normal;
              sourceHint = pluginSource.completionHint(task,wt,{consumer_read_at_ms:pluginReadAt});
              return sourceHint;
            }} : deps;
            const done = await shouldCompleteIdeAgentWatch(readWatch, readDeps, { task_id: task.id });
            if(protectedRead && (task.watch_tracking!==wt || JSON.stringify(task)!==beforeRead
              || !(deps.getState()?.projects||[]).includes(project) || !project.tasks?.includes(task)))continue;
            if (commitGrokRead && !commitGrokRead(readWatch)) continue;
            if (done) {
              const commit = () => { if(protectedRead)Object.assign(wt,readWatch);
                const clearInfo = watchClearInfo(wt);
                if (clearInfo) task.last_watch_clear = clearInfo;
                deps.applyTaskStatusChange(task, 'todo');task.watch_tracking = null;task.cursor_tracking = null;if(sourceHint){const finishAt=Date.now();recordWatchFinished(task,wt,finishAt);return {consumer_commit_at_ms:finishAt};}recordWatchFinished(task, wt); };
              if(sourceHint) {
                // The source owns the last synchronous check. The async hint above
                // cannot clear a relinked watch or survive renewed native work.
                if (!pluginSource.complete(task,wt,commit,{consumer_read_at_ms:pluginReadAt})) continue;
              } else if (readWatch.agy_native_idle) {
                if (!deps.commitAgyAppNativeDone?.(readWatch, { task_id: task.id }, commit)) continue;
              } else if(cliContextGate && ['question','permission'].includes(readWatch.clear_gate) && readWatch.clear_event_name==='PermissionRequest') {
                let ran=false;const once=()=>{if(ran)return;ran=true;commit();};
                try{deps.onClaudeCliContextGateTransition('pause',task,wt,once);}finally{once();}
              } else commit();
              // A Codex HUMAN-GATE pause is not a finish: the native turn is still running, waiting
              // on you. The server's onIdeAgentWatchComplete synthesizes a Codex Stop into the hook
              // store, and that fake Stop — a fresh non-gate hint stamped just after this pause — is
              // what finishPausedCodexWatchIfTerminal then read as the agent's terminal Stop, so a
              // transcript-detected gate went Done one tick later (local capture D04b link-while-gated,
              // D04c answered-gate re-pause, 2026-10-14). A cancel (clear_cancelled) still ends here.
              const codexGatePause = wt.provider === 'codex' && !wt.clear_cancelled
                && (wt.clear_gate === 'permission' || wt.clear_gate === 'question');
              if (!codexGatePause && typeof deps.onIdeAgentWatchComplete === 'function') {
                try { deps.onIdeAgentWatchComplete(wt); } catch {}
              }
            } else if(protectedRead)Object.assign(wt,readWatch);
            changed = true;
          }
        } catch (err) {
          // Per-task isolation (Phase-4 P4; verify-lane findings1 §2): ONE task whose per-task
          // probe throws (e.g. a disallowed transcript path via shouldCompleteCodexWatch /
          // shouldResumeIdeAgentWatch) used to abort the ENTIRE tick here, stalling every task
          // behind it in the iteration order. Contain it to the task; the next tick retries.
          logTaskTickErrorOnce(task, err);
        }
      }
    }

    if (notificationQueue.length) {
      notificationQueue.sort((a, b) => {
        const aTs = Date.parse(a.wt.linked_at || '') || 0;
        const bTs = Date.parse(b.wt.linked_at || '') || 0;
        return aTs - bTs;
      });
      const consumedByProvider = new Map();
      for (const item of notificationQueue) {
        if (draining) break;
        const { task, wt } = item;
        const result = await inspectNotificationWatch(wt);
        changed = true;
        if (!result.completed || !result.consumedRecId) continue;
        const providerKey = wt.provider || '';
        let consumed = consumedByProvider.get(providerKey);
        if (!consumed) {
          consumed = new Set();
          consumedByProvider.set(providerKey, consumed);
        }
        if (consumed.has(result.consumedRecId)) {
          wt.since_rec_id = result.consumedRecId;
          continue;
        }
        consumed.add(result.consumedRecId);
        deps.applyTaskStatusChange(task, 'todo');
        task.watch_tracking = null;
        task.cursor_tracking = null;
        recordWatchFinished(task, wt);
      }
    }
    if (changed) {
      try {
        deps.save();
      } catch (err) {
        console.error('[watch_tracker] save failed:', err);
      }
    }
    if (started && transcriptWatcher) {
      try {
        transcriptWatcher.sync(state);
      } catch (err) {
        console.error('[watch_tracker] paused transcript watch sync failed:', err);
      }
    }
  }

  async function runTick(targetedOnly=false) {
    if(draining)return;
    if (tickInFlight) {
      if(!targetedOnly)tickQueued = true;
      return;
    }
    tickInFlight = true;
    let settled,failure=null;const settlement=new Promise(resolve=>{settled=resolve;});tickSettlement=settlement;
    try {
      if(!targetedOnly)await tick();
      while(targetedCodeUpdates.length&&!draining){const job=targetedCodeUpdates.shift();try{const result=await job.fn();if(result?.changed)deps.save();job.resolve(result);}catch(error){job.reject(error);}}
    } catch(error){failure=error;throw error;} finally {
      tickInFlight = false;
      if (tickQueued&&!draining) {
        tickQueued = false;
        await runTick();
      }
      settled({complete:!failure,...(failure?{reason:'acquisition-drain-failed'}:{})});
      if(tickSettlement===settlement)tickSettlement=null;
    }
  }

  function start() {
    if (timer) return Promise.resolve();
    started = true;draining=false;
    timer = setInterval(() => {
      runTick().catch((err) => console.error('[watch_tracker] tick error:', err));
    }, pollMs);
    if (typeof timer.unref === 'function') timer.unref();
    return runTick().catch((err) => console.error('[watch_tracker] initial tick error:', err));
  }

  function stop() {
    while(targetedCodeUpdates.length)targetedCodeUpdates.shift().resolve(null);
    started = false;tickQueued=false;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (transcriptWatcher) transcriptWatcher.close();
  }

  function drain({timeoutMs=15000}={}){
    if(!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>30000)throw Error('Invalid watch drain timeout');
    stop();draining=true;const pending=tickSettlement;if(!pending)return Promise.resolve({complete:true});
    return new Promise(resolve=>{let done=false;const finish=value=>{if(done)return;done=true;clearTimeout(timer);resolve(value);},
      timer=setTimeout(()=>finish({complete:false,reason:'acquisition-drain-timeout'}),timeoutMs);pending.then(finish,()=>finish({complete:false,reason:'acquisition-drain-failed'}));});
  }
  return { start, stop, drain, tick: runTick };
}

module.exports = {
  takeCodexPluginQuestionGuardInput,
  codexPluginQuestionRecordingContext,
  captureCodexPluginQuestionScope,
  captureCodexPluginQuestionAcquisitionScope,
  codexPluginQuestionAcquisitionContext,
  applyCodexPluginQuestionInterruption,
  stampCodexDoneTurn,
  keepCanonicalWatch,
  getAgyPausedQuestionResume,
  carryAgyPausedQuestionResume,
  setAutoContextObserver,
  normalizeWatchTracking,
  createWatchPoller,
  finishedMarker,
  reportedGateKind,
  claudeGateKindFromHint,
  gateKindReportUntrustworthy,
  recordWatchFinished,
  shouldResumeIdeAgentWatch,
  finishPausedGeminiWatchIfTerminal,
  finishPausedCodexWatchFromRollout,
  markHumanGateWatchClear,
  handOffAgyCliHeldGate,
  holdAgyCliTreeCancel,
  holdAgyCliWorkingTreeCancel,
  agyCliResolutionUnderCancel,
  agyCliCarriedResolution,
  rememberCodexAnsweredGate,
  isCodexGateAlreadyAnswered,
  markCancelledWatchClear,
  watchClearInfo,
  resumeWatchTracking,
  applyBrowserCoworkSnapshot,
  applyBrowserCodeSnapshot,
  isBrowserDesign,
  applyBrowserDesignSnapshot,
  isClaudeHubTracking,
  applyClaudeHubSnapshot,
  applyClaudeCoworkHookSnapshot,
  projectClaudeCoworkHookChildren,
  isClaudeCoworkCommandCancelPolicy,
  isClaudeCoworkForkBackgroundPolicy,
  isClaudeCoworkMonitorWorkPolicy,
  isClaudeCoworkOneShotCronPolicy,
  projectClaudeCoworkHookScheduledTasks,
  projectClaudeCoworkHookBackgroundTasks,
  isClaudeCloudCoworkTracking,
  applyClaudeCloudCoworkSnapshot,
  isPermissionAttentionReason,
  shouldCompleteProcessWatch,
  shouldCompleteIdeAgentWatch,
  codexSubagentDoneHoldActive,
  codexBackgroundStopHoldActive,
  defaultProcessTracking,
  defaultRemoteProcessTracking,
  defaultNotificationTracking,
};
