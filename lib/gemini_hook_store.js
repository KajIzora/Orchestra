const crypto = require('crypto');
const {
  AGY_HOOK_EVENTS,
  normalizeAgyHookBody,
  isAgyStopDone,
  isAgyStopCancel,
  isAgyStopPartialIdle,
  isPermissionGatedPreToolUse,
  isAskQuestionPreToolUse,
  isSubagentInvocationToolCall,
  agyScheduleWakeupAtMs,
  isAntigravityTranscriptPath,
} = require('./antigravity_hook_signals');
const { resolveAgyFrontend, agyKindFromSurface, agyDataRootFromPath } = require('./agy_frontend');
const { admitHookProducer, receiptMatchesWatch } = require('./agy_hook_producer');
const {
  evaluateAgyTranscriptIdleCompletion,
  DEFAULT_QUIESCENCE_MS,
  DEFAULT_TREE_INFLIGHT_GRACE_MS,
  DEFAULT_INFLIGHT_MAX_MS,
  AGY_STOP_HOLD_MS,
  isAgyHoldV2,
} = require('./antigravity_transcript_idle');
// Rows are bound to ONE machine (local or a named ssh host); see the backward-compat rule there.
const { hostScopeOf, isUnknownRemoteScope, scopedKey, rowsForBinding } = require('./hook_host_scope');
// The stuck-step cap's progress instant, shared with the expected-hold registry (W67, review R39-1). The module loads
// only node built-ins and ./agy_db_sidecars, so no cycle.
const { agyBlockingProgressMs, AGY_DB_STATUS_STABILITY_MS } = require('./antigravity_db_status');

const VALID_EVENTS = new Set([
  'BeforeAgent',
  'BeforeModel',
  'AfterModel',
  'AfterAgent',
  'BeforeTool',
  'SessionStart',
  'SessionEnd',
  'Notification',
  ...AGY_HOOK_EVENTS,
]);

const SNAPSHOT_TTL_MS = 15 * 60 * 1000;

// Cancel confirmation window: an agy USER_CANCELED Stop is surfaced as a cancel only after it
// has survived this long without a fresh generation start under the same conversation. The
// antigravity app implements its wakeup/scheduling pause by TERMINATING the current turn with
// USER_CANCELED and resuming ~93–500ms later (background-checkin false-cancel, 2026-07-06,
// load-correlated) — that suspend/reschedule must not read as a terminal user cancel. A real
// cancel has no instant self-resume, so the only cost is ~1.5s of cancel-report latency.
const AGY_CANCEL_CONFIRM_MS = 1500;

// The live done->working re-arm stamps the watch's linked_at while handling the hook that re-armed it
// (resumeWatchTracking, a few ms after that hook's ingest); a generation that header opened is still
// "opened at the re-arm instant" within this bound (R11-4).
const AGY_REARM_LINK_SKEW_MS = 250;

// The blocking step count of one conversation-DB snapshot (lib/antigravity_db_status.js); 0 when absent.
function agyDbBlockingCount(dbSig) {
  if (!dbSig || !dbSig.present) return 0;
  return Number.isFinite(dbSig.blockingNonTerminalCount) ? dbSig.blockingNonTerminalCount : Number(dbSig.nonTerminalCount) || 0;
}

// Steps at status 2 RUNNING in one DB snapshot: the replay tracker's runningCount, else the live trackers' idx:status
// vector; a snapshot with neither counts every blocking step (no per-status evidence).
function agyDbRunningCount(dbSig) {
  if (!dbSig || !dbSig.present) return 0;
  if (Number.isFinite(dbSig.runningCount)) return dbSig.runningCount;
  if (typeof dbSig.vector === 'string' && dbSig.vector) {
    return dbSig.vector.split(',').filter((pair) => pair.split(':')[1] === '2').length;
  }
  return agyDbBlockingCount(dbSig);
}

// hold-v2 (lib/antigravity_transcript_idle.js AGY_HOLD_POLICY_V2): the conversation's own turn has stopped — its
// latest Stop (partial or fully idle) with no fresh generation (PreInvocation / PreToolUse) and no open model
// generation since — so what it started that still runs is background work (P2), not a foreground tool of an
// unfinished turn. The IDE's browser_subagent tool is a sub-agent run inside one parent step (lib/agy_browser_subagent_gate.js):
// while it is the in-flight tool the turn is waiting on a sub-agent (P1), never stopped.
function agyTurnStoppedForHold(sig) {
  if (!sig || !sig.present || !(sig.lastStopMs > 0)) return false;
  if ((sig.lastFreshGenMs || 0) > sig.lastStopMs || sig.openGenerationSinceMs > 0) return false;
  return !(sig.inflightToolCall && sig.lastToolName === 'browser_subagent');
}

// hold-v2 P2/P3 stop hold of the watched conversation: its turn stopped (agyTurnStoppedForHold) and something it
// started is still running — a RUNNING DB step (a background command, daemon or awaited, or a `schedule` timer; a
// GENERATING or WAITING row left behind at the Stop is not work it started), an in-flight tool call begun before the
// Stop, or its own scheduled wake-up. Held AGY_STOP_HOLD_MS from the Stop; null when the turn has not stopped or
// nothing is pending (then the ordinary rules decide).
function agyStopPending(sig, dbSig, nowMs) {
  if (!agyTurnStoppedForHold(sig)) return null;
  const dbRunning = agyDbRunningCount(dbSig);
  const wakeupPending = sig.scheduledWakeupMs > nowMs;
  if (!(dbRunning > 0 || sig.inflightToolCall || wakeupPending)) return null;
  const holdUntilMs = sig.lastStopMs + AGY_STOP_HOLD_MS;
  return { stop_ms: sig.lastStopMs, hold_until_ms: holdUntilMs, holding: nowMs < holdUntilMs,
    db_running: dbRunning, inflight_tool: !!sig.inflightToolCall, wakeup_pending: wakeupPending };
}

function normalizeSessionId(id) {
  if (typeof id !== 'string') return '';
  return id.trim();
}

function normalizeTranscriptPath(value) {
  if (typeof value !== 'string') return '';
  return value.trim();
}

function normalizeHost(value) {
  return typeof value === 'string' ? value.trim() : '';
}

// Same machine only. This used to reject only when BOTH sides named a host, so a local watch
// read an ssh host's row (and an ssh watch an unstamped one) whenever the ids were equal. A legacy
// ssh tracking with no host binds nothing here (normalizeWatchTracking drops such watches).
function snapshotHostMatchesTracking(snap, ideTracking) {
  const want = hostScopeOf(ideTracking);
  if (isUnknownRemoteScope(want)) return false;
  return hostScopeOf({ remote_host: normalizeHost(snap?.remote_host || snap?.host) }) === want;
}

function normalizePromptPreview(input) {
  if (typeof input !== 'string') return '';
  let one = input;
  const userRequestMatches = [...one.matchAll(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/gi)];
  if (userRequestMatches.length) {
    one = userRequestMatches
      .map((m) => (typeof m[1] === 'string' ? m[1] : ''))
      .join(' ')
      .trim();
  }
  one = one.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, ' ');
  one = one.replace(/<[^>]+>/g, ' ');
  one = one.replace(/\s+/g, ' ').trim();
  if (!one) return '';
  const words = one.split(' ');
  return words.length <= 10 ? one : `${words.slice(0, 10).join(' ')}…`;
}

function isStubPreview(preview) {
  if (typeof preview !== 'string') return false;
  const trimmed = preview.trim();
  if (!trimmed) return false;
  return /^[a-f0-9-]{8,36}$/i.test(trimmed);
}

function pickCanonicalSessionId(existingSid, incomingSid) {
  const a = typeof existingSid === 'string' ? existingSid.trim() : '';
  const b = typeof incomingSid === 'string' ? incomingSid.trim() : '';
  if (!a) return b;
  if (!b) return a;
  if (a === b) return b;
  if (a.startsWith(b) && a.length > b.length) return a;
  if (b.startsWith(a) && b.length > a.length) return b;
  return b;
}

function normalizeEventName(body) {
  const raw =
    (typeof body.event_name === 'string' && body.event_name.trim()) ||
    (typeof body.hook_event_name === 'string' && body.hook_event_name.trim()) ||
    (typeof body.hookEventName === 'string' && body.hookEventName.trim()) ||
    '';
  if (!raw) return '';
  if (raw.includes('_')) {
    return raw
      .split('_')
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
      .join('');
  }
  if (raw[0] === raw[0].toLowerCase()) {
    return raw.charAt(0).toUpperCase() + raw.slice(1);
  }
  return raw;
}

function isLegacyGeneratingEvent(eventName) {
  return (
    eventName === 'BeforeAgent' ||
    eventName === 'BeforeModel' ||
    eventName === 'AfterModel' ||
    eventName === 'BeforeTool'
  );
}

function isLegacyCompletionEvent(eventName) {
  return eventName === 'AfterAgent' || eventName === 'SessionEnd';
}

function isAgyGeneratingEvent(eventName) {
  return (
    eventName === 'PreInvocation' ||
    eventName === 'PostInvocation' ||
    eventName === 'PreToolUse' ||
    eventName === 'PostToolUse'
  );
}

function shouldStartGeneratingFromPreInvocation(agy, row) {
  if (agy.invocationNum !== 0) return true;
  if (!row) return true;
  // A user-cancelled turn ends like a fully-idle one, but only a NEW turn may start after it.
  if (row.cancel_hint === true) return isAgyFreshTurnAfterCancel(agy, row);
  if (row.generating === true && !row.agy_last_fully_idle_at) return true;
  if (row.agy_last_fully_idle_at) return true;
  return false;
}

// Highest native step index this conversation's envelopes have named: a GENUINE invocation header's
// `initialNumSteps` (a PreInvocation that passes isAgyGenerationStart, W24's genuine-header rule) or a
// tool envelope's step index. Step indices only grow, so it is a running max kept on the row
// (agy_step_high_water); null until an envelope names one.
// R11-2: only those two. agy-cli also labels copies of a header body as Post* (signal-bank
// agy-cli/sequential-sub-agent/05-18-r2: a PostToolUse carrying invocation 0, initialNumSteps 1 at
// t=62290, before the genuine PreInvocation; also 05-22-r3), and a mislabelled copy's count must not
// raise the mark the genuine header is then compared with. A tool step index names a step that exists,
// whatever envelope carries it.
// R11-1: a DB-read cancel also raises the mark to the step COUNT its read saw (newest step index + 1,
// ingestEvent), which covers the steps of a turn whose own hooks the store never saw. The mark is only
// ever compared with a header's initialNumSteps (isAgyFreshTurnAfterCancel: a fresh turn must exceed it),
// so mixing indices and that count stays conservative.
function maxSafeInteger(...values) {
  const ints = values.filter(Number.isSafeInteger);
  return ints.length ? Math.max(...ints) : null;
}
function agyEnvelopeStepMark(eventName, agy) {
  const headerCount = eventName === 'PreInvocation' && isAgyGenerationStart(agy) ? agy?.initialNumSteps : null;
  return maxSafeInteger(headerCount, agy?.toolStepIdx);
}

// R9 (live ide-canceled-01/-03, local agy-cli canceled): a cancel Stop sets neither
// `generating` nor `agy_last_fully_idle_at`, so the follow-up turn's opening PreInvocation
// (invocation 0) never started a generation and the watch stayed Cancelled until the turn's first
// PreToolUse (+7.0 s / +7.5 s live; a toolless follow-up never re-armed). After a cancel the
// opening header of the user's next turn starts the generation, like after a fully-idle end, when
// it is a genuine invocation header (isAgyGenerationStart) that names a step past everything the
// conversation had reached. A new user turn always does: its USER_INPUT step is appended after
// every step of the cancelled turn, so its initialNumSteps exceeds them all (ide-canceled-03: 21
// after step 19; agy-cli canceled: 4 after step 2). A duplicate or late copy of a header from the
// cancelled turn names a step the conversation already reached and is refused, as is a header
// with no step count or a conversation whose steps were never seen (it then re-arms at its first
// PreToolUse, as before). "Already reached" is what the store knows: hook-named steps, and the step
// count a DB-read cancel carries (R11-1). When the user stops a new turn before its header arrives,
// only the DB facts cover that turn's USER_INPUT; a cancel read from the CLI or app language-server
// log carries none, so there a late header of a turn whose hooks were never seen is still accepted.
function isAgyFreshTurnAfterCancel(agy, row) {
  if (!isAgyGenerationStart(agy)) return false;
  const highWater = row?.agy_step_high_water;
  return Number.isSafeInteger(agy.initialNumSteps) && Number.isSafeInteger(highWater) && agy.initialNumSteps > highWater;
}

// Some agy/model variants (seen with Gemini 3.5 Flash medium) deliver the terminal idle marker —
// fullyIdle=true + terminationReason=NO_TOOL_CALL with no actual tool call — on a PreToolUse,
// PostToolUse, or PostInvocation envelope instead of a Stop. Semantically that is still "the agent
// stopped, fully idle, nothing more to do". Detect it so the caller can treat it as a Stop;
// otherwise the tool-use branch reads it as the agent resuming work (generating=true) and even
// marks an in-flight tool, which both hides the primary done and jams the idle backup. A genuine
// tool-use envelope carries a tool call and is not NO_TOOL_CALL, so this never fires for real tool
// activity.
// The PostInvocation shape is how a sub-agent that never emits a final Stop declares completion:
// its terminal invocation-close carries the same fullyIdle+NO_TOOL_CALL payload (mid-run closes
// carry neither — zero counterexamples across every stored recording). Without this, the child's
// dangling envelope holds the cascade's in-flight grace and the clear lands ~grace+quiet (~21s)
// late; with it, the child settles at the close and the cascade clears at parent Stop + quiet.
// PreInvocation joins the set for the same reason (observed live 2026-07-03: a child's ONLY
// terminal declaration was `PreInvocation fi=true NO_TOOL_CALL` — a no-op terminal bracket; the
// missing declaration kept the child's trailing-envelope grace holding the parent's clear +20s).
// Mid-run PreInvocations never carry the idle payload: zero counterexamples across 143 recordings.
function isAgyTerminalIdleMarker(eventName, agy) {
  if (
    eventName !== 'PreToolUse' &&
    eventName !== 'PostToolUse' &&
    eventName !== 'PostInvocation' &&
    eventName !== 'PreInvocation'
  ) return false;
  if (!agy || !isAgyStopDone(agy.payload)) return false;
  const name = agy.toolCall && typeof agy.toolCall === 'object' ? agy.toolCall.name : agy.toolCall;
  return !name;
}

// The partial-idle twin of isAgyTerminalIdleMarker: a Stop-shaped body (terminationReason
// NO_TOOL_CALL, fullyIdle:false, executionNum, no tool call) delivered on a PreInvocation envelope
// (signal-bank agy-app/background-sub-agent-robust t=55674/222952, agy-cli
// sequential-sub-agent/05-22-r1 t=95582). It is the agent's partial Stop, not a generation start:
// read as a PreInvocation it opened a generation that held Working until the 5-minute cap.
// Scoped to PreInvocation, the only envelope that opens a generation.
function isAgyPartialIdleMarker(eventName, agy) {
  if (eventName !== 'PreInvocation' || !agy) return false;
  const p = agy.payload && typeof agy.payload === 'object' ? agy.payload : {};
  const reason = String(p.terminationReason || p.termination_reason || '').toUpperCase();
  if (reason !== 'NO_TOOL_CALL' || !isAgyStopPartialIdle(p)) return false;
  const name = agy.toolCall && typeof agy.toolCall === 'object' ? agy.toolCall.name : agy.toolCall;
  return !name;
}

// Does this PreInvocation start a model generation? Only a genuine invocation header does: an
// integer invocationNum and no Stop or tool body. The bank also holds PreInvocation-labelled
// envelopes that carry a tool call or step (agy-cli background-task-supervised t=14302, the IDE
// wake-up capture t=106305 and ~15 sub-agent rows) or a Stop body; none of them opens a generation.
function isAgyGenerationStart(agy) {
  if (!agy || !Number.isInteger(agy.invocationNum)) return false;
  if (agy.terminationReason) return false;
  if (agy.toolCall) return false;
  if (Number.isFinite(agy.toolStepIdx)) return false;
  return true;
}

function agyToolCallName(agy) {
  const tc = agy?.toolCall;
  const name = tc && typeof tc === 'object' ? tc.name : tc;
  return typeof name === 'string' ? name : '';
}

// The conversation step an AGY permission body names: an explicit step field (the DB/log channel
// bodies carry their reader's native step as agy_permission_step_index, agy_app_signal_channel.js), or
// the step of a step-basis episode id (`step:<conversation>:<step>:<revision>`, antigravity_cli_tracker
// agyPermissionEpisodeId). null when the body names none (a reader event with no step, e.g. a WAL blob).
function agyPermissionBodyStep(body) {
  if (!body || typeof body.agy_permission_pending !== 'boolean') return null;
  for (const value of [body.agy_permission_step_index, body.step_index]) {
    if (Number.isSafeInteger(value) && value >= 0) return value;
  }
  const match = /^step:[^:]+:(\d+):/.exec(String(body.agy_permission_episode_id || ''));
  return match ? Number(match[1]) : null;
}

// The steps that identify the permission gate a row holds open: the opening request's step-basis
// episode when it has one (the app/IDE readers), else every step the native evidence names for it —
// the gated PreToolUse anchor (agy_pending_pre_tool_step) and the newest request's own step
// (agy_permission_request_step, the agy-cli DB/log channel). null when no step is known.
function agyOpenPermissionGateSteps(row) {
  if (row?.permission_pending !== true) return null;
  const match = /^step:[^:]+:(\d+):/.exec(String(row.agy_permission_episode_id || ''));
  if (match) return [Number(match[1])];
  const steps = [row.agy_pending_pre_tool_step, row.agy_permission_request_step]
    .filter((value) => Number.isSafeInteger(value) && value >= 0);
  return steps.length ? [...new Set(steps)] : null;
}

// A permission close (agy_permission_pending:false) for a DIFFERENT gate than the open one: the open
// gate's steps and the close's step are known and the close names none of them. It must not resolve
// the open gate (live 2026-10-20 agy 1.4.2 SSH: the watch served Working ~1 s after a write_file gate
// opened while the native prompt stayed up ~170 s; live 2026-10-26 local agy-cli 1.3.4, C1 attempt
// sub-agent-permission-02: a child's step-2 approval line, read in the same poll after the DB showed
// its step 3 WAITING, resumed the step-3 pause and the parent served Working for the 7-minute gate).
// A close naming no step keeps the legacy clear-on-any behaviour: holding a step-less close for the
// tool's own PostToolUse instead changed 13 banked AGY replays (agy-cli/gauntlet failed, resumes up
// to ~350 s late).
function isForeignAgyPermissionClose(body, row) {
  if (body?.agy_permission_pending !== false) return false;
  const gateSteps = agyOpenPermissionGateSteps(row);
  const bodyStep = agyPermissionBodyStep(body);
  if (!gateSteps || bodyStep == null) return false;
  return !gateSteps.includes(bodyStep);
}

function deriveAgySnapshotFlags(eventName, agy, row, nowMs = Date.now()) {
  const payload = agy.payload || {};
  const nowIso = () => new Date(nowMs).toISOString();
  const flags = {
    generating: row?.generating,
    completion_hint: !!row?.completion_hint,
    cancel_hint: !!row?.cancel_hint,
    // When the cancel Stop landed — drives the suspend/reschedule confirmation window
    // (getCancelHintForTracking): a cancel is only surfaced once it has aged past the window
    // without a fresh generation clearing it.
    cancel_hint_at: row?.cancel_hint_at || '',
    permission_pending: !!row?.permission_pending,
    question_pending: !!row?.question_pending,
    agy_last_fully_idle_at: row?.agy_last_fully_idle_at || '',
    agy_last_partial_stop_at: row?.agy_last_partial_stop_at || '',
    agy_last_hook_activity_at: row?.agy_last_hook_activity_at || '',
    // When the conversation last GENUINELY (re)started work — a fresh generation (PreInvocation
    // that starts generating, or a PreToolUse). Distinct from agy_last_hook_activity_at, which any
    // hook bumps INCLUDING the trailing PostInvocation/PostToolUse wrapper agy emits AFTER a
    // terminal fullyIdle Stop. Lets conversationBusyUntil tell a real resume (fresh generation
    // past the fullyIdle) from that neutral trailing close, so the close cannot re-open the grace.
    agy_last_fresh_generation_at: row?.agy_last_fresh_generation_at || '',
    // When the conversation's CURRENT turn opened: its first fresh generation after its latest
    // fully-idle Stop (or ever, before the first one). R11-4: a held sub-agent generation's effect on
    // the Done basis is judged against the turn it could have held (getAgyTranscriptIdleCompletionHintForTracking).
    agy_turn_opened_at: row?.agy_turn_opened_at || '',
    agy_scheduled_wakeup_at: row?.agy_scheduled_wakeup_at || '',
    agy_pending_pre_tool_step: row?.agy_pending_pre_tool_step ?? null,
    agy_pending_pre_tool_at: row?.agy_pending_pre_tool_at || '',
    // Latest tool call the agent invoked that has not returned a PostToolUse yet. Used to tell
    // "agent is blocked waiting on a background command" apart from "agent is done". null = the
    // most recent tool call already completed (or there is none).
    agy_inflight_tool_step: row?.agy_inflight_tool_step ?? null,
    agy_inflight_tool_at: row?.agy_inflight_tool_at || '',
    // The model generation the agent opened with a fresh PreInvocation that has not produced a
    // tool call (PreToolUse) or closed (PostInvocation, any Stop) yet. The model emits NO hooks and
    // writes NO step row while it thinks (IDE 2.5.5 background-wakeup: a 30.1s silent planner
    // generation after a post-wake-up PreInvocation; its planner step row only appeared, status 8,
    // at the end), so the hook-silence grace alone read that thinking as idle and the partial-Stop
    // quiet window served a premature Done. conversationBusyUntil holds the watched conversation's
    // open generation busy, bounded by the in-flight cap measured from THIS generation's start.
    // Once it emits a tool call the existing in-flight tool marker (and its DB release) takes over.
    agy_open_generation_at: row?.agy_open_generation_at || '',
    agy_open_generation_num: row?.agy_open_generation_num ?? null,
    // The open generation began after this conversation's latest tool call was send_message: a
    // sub-agent reporting back to its parent. Recorded agy-cli sub-agents end on exactly that
    // dangling PreInvocation (basic-sub-agent/06-21-pretooluse-done, sequential-sub-agent/05-18-r2),
    // so a cascade child's generation of this shape is not held (conversationBusyUntil).
    agy_open_generation_after_report: !!row?.agy_open_generation_after_report,
    // Name of the latest tool call this conversation's hooks carried (any envelope).
    agy_last_tool_name: row?.agy_last_tool_name || '',
    // When this conversation last handed a result back to its parent (a send_message PreToolUse or
    // PostToolUse, the later of the two). On agy-cli 1.5.14 that hand-back is what wakes the parent for
    // another turn (the parent's PreInvocation follows the PostToolUse within ~0.5 s in every capture);
    // the tree-end rule (agyTreeNativelyFinished) holds while a hand-back has not reached a parent turn.
    agy_last_report_at: row?.agy_last_report_at || '',
    // When this conversation's latest turn began: its latest invocation-0 generation start (a prompt, a wake by a
    // hand-back, a job's end or a timer; later invocations of one turn count up from 0). A hand-back counts for the
    // tree-end rule only inside that turn.
    agy_last_wake_at: row?.agy_last_wake_at || '',
    // Highest step index any envelope of this conversation named (agyEnvelopeStepMark): what a
    // new turn after a cancel must exceed (isAgyFreshTurnAfterCancel).
    agy_step_high_water: maxSafeInteger(row?.agy_step_high_water, agyEnvelopeStepMark(eventName, agy)),
    notification_type: row?.notification_type || '',
  };
  const noteFreshGeneration = () => {
    flags.agy_last_fresh_generation_at = nowIso();
    const openedMs = Date.parse(flags.agy_turn_opened_at || '') || 0;
    const fullyIdleMs = Date.parse(row?.agy_last_fully_idle_at || '') || 0;
    if (!openedMs || openedMs <= fullyIdleMs) flags.agy_turn_opened_at = nowIso();
  };
  const closeGeneration = () => {
    flags.agy_open_generation_at = '';
    flags.agy_open_generation_num = null;
    flags.agy_open_generation_after_report = false;
  };
  const toolName = agyToolCallName(agy);
  if (toolName) flags.agy_last_tool_name = toolName;
  if (toolName === 'send_message' && (eventName === 'PreToolUse' || eventName === 'PostToolUse')) {
    flags.agy_last_report_at = nowIso();
  }

  if (isAgyGeneratingEvent(eventName)) {
    flags.agy_last_hook_activity_at = nowIso();
  }

  if (eventName === 'PreInvocation') {
    if (shouldStartGeneratingFromPreInvocation(agy, row)) {
      flags.generating = true;
      flags.completion_hint = false;
      // A fresh generation actually started (not a no-op terminal bracket) — record it so a resume
      // past a prior fullyIdle is distinguishable from a trailing invocation-wrapper close.
      noteFreshGeneration();
      if (isAgyGenerationStart(agy)) {
        if (agy.invocationNum === 0) flags.agy_last_wake_at = nowIso();
        flags.agy_open_generation_at = nowIso();
        flags.agy_open_generation_num = agy.invocationNum;
        flags.agy_open_generation_after_report = flags.agy_last_tool_name === 'send_message';
      }
      // The suspend/reschedule self-resume: a fresh generation start inside the cancel
      // confirmation window evaporates the pending cancel (it was a wakeup suspend, not a
      // user cancel).
      flags.cancel_hint = false;
      flags.cancel_hint_at = '';
    } else {
      // A refused invocation-0 header after a cancel (a stale or duplicated envelope of the cancelled
      // turn) must not resurrect it: a trailing Post* close may have left `generating` true, and a
      // generating PreInvocation re-arms a finished watch (applyGeminiHookResume).
      flags.generating = row?.cancel_hint === true ? false : row?.generating === true;
    }
    // A PreInvocation-labelled tool body (a tool call or step on the envelope) neither opens nor
    // closes a generation (R10-1). These bodies are mislabelled copies of the tool's PostToolUse, and
    // a correctly labelled PostToolUse closes nothing. In 5 of 9 recorded IDE schedule wake-ups the
    // copy of the schedule tool's PostToolUse lands 94-313 ms AFTER the genuine post-wake-up
    // PreInvocation (mech/ide-monitor-01 t=218519/240056/262096, ide-background-wakeup-02 t=239615,
    // ide-monitor-02 t=156913; bank agy-cli/background-task-supervised t=14302,
    // agy-app/background-sub-agent t=16071, agy-cli/background-wakeup-ssh t=56793): closing on it
    // released the silent thinking hold, and a 30 s longer think served Done 17.85 s early.
    // NOTE (do NOT add an invocation-supersede release here): agy opens LATER invocations while
    // an EARLIER invocation's blocking tool is still running silently (verified: releasing the
    // in-flight marker on a newer PreInvocation false-cleared three sub-agent captures whose
    // 20-25s silent tool gaps were bridged only by the marker). An unmatched PreToolUse whose
    // PostToolUse never arrives (e.g. a background launch losing its Post) is therefore
    // indistinguishable from a silent blocking tool — the marker holds until its exact-match
    // PostToolUse or the DEFAULT_INFLIGHT_MAX_MS cap. Documented as an agy-cli knownGap residual.
    return flags;
  }

  if (eventName === 'PostInvocation' || eventName === 'PostToolUse') {
    flags.generating = true;
    flags.completion_hint = false;
    if (eventName === 'PostInvocation') {
      // The invocation closed. A replayed/duplicated close of an OLDER invocation (lower number)
      // must not close a newer one; numbering restarts at 0 on each re-invocation, which a fresh
      // PreInvocation re-opens anyway.
      const openNum = flags.agy_open_generation_num;
      if (!Number.isInteger(openNum) || !Number.isInteger(agy.invocationNum) || agy.invocationNum >= openNum) {
        closeGeneration();
      }
    }
    if (eventName === 'PostToolUse') {
      // Only the GATED tool's own PostToolUse resolves a pending permission. A mid-gate
      // PostToolUse from an EARLIER, already-approved tool step must NOT clear the gate —
      // it briefly flipped the watch needs-input→working before the gate re-asserted (the
      // per-gate double-fire observed on every agy-app permission gate). Steps are compared
      // only when both sides carry one: a step-less PostToolUse (e.g. the agy-app DB
      // channel's synthetic permission_granted body) keeps the legacy clear-on-any behavior.
      const pendingStep = flags.agy_pending_pre_tool_step;
      const stepsComparable = Number.isFinite(agy.toolStepIdx) && Number.isFinite(pendingStep);
      const resolvesGate = !stepsComparable || agy.toolStepIdx === pendingStep;
      if (flags.permission_pending && !resolvesGate) {
        // Foreign tool step finishing mid-gate: keep the gate pending (and its step anchor).
      } else {
        if (flags.permission_pending) flags.permission_pending = false;
        flags.agy_pending_pre_tool_step = null;
        flags.agy_pending_pre_tool_at = '';
      }
      // The latest in-flight tool call returned → no longer waiting on it. Only clear on an
      // exact step match so a stale PostToolUse for an earlier (already-superseded) tool does
      // not clear a newer in-flight one. A LATER step's PostToolUse must NOT clear it either:
      // agy completes tool steps out of order, so a later step finishing does not prove the
      // marked tool did (verified: the 08-05 sub-agent capture false-clears −78s under a
      // later-step-supersedes rule).
      if (
        Number.isFinite(agy.toolStepIdx) &&
        agy.toolStepIdx === flags.agy_inflight_tool_step
      ) {
        flags.agy_inflight_tool_step = null;
        flags.agy_inflight_tool_at = '';
      }
      if (flags.question_pending) {
        flags.question_pending = false;
      }
    }
    return flags;
  }

  if (eventName === 'PreToolUse') {
    flags.generating = true;
    flags.completion_hint = false;
    // A PreToolUse is the agent picking up work (a tool call, or delegating) — a genuine fresh
    // generation, unlike the trailing PostInvocation/PostToolUse close of an already-idle turn.
    noteFreshGeneration();
    // The open generation produced a tool call: from here the in-flight tool marker holds.
    closeGeneration();
    // Antigravity also resumes a temporarily suspended parent directly at PreToolUse (without a
    // preceding PreInvocation) after entering and returning from a child conversation. The parent
    // emits USER_CANCELED for that UI handoff, so this exact fresh-generation edge must evaporate
    // the pending cancel just like PreInvocation above. Otherwise the stale marker confirms on the
    // resumed tool step and falsely terminates a parent that is visibly continuing.
    flags.cancel_hint = false;
    flags.cancel_hint_at = '';
    // This is now the agent's most recent tool call; mark it in-flight until its PostToolUse.
    // Overwrites any prior in-flight step — once the agent moves on to a newer tool, an older
    // fire-and-forget background command no longer represents what the agent is waiting on.
    if (isSubagentInvocationToolCall(agy.toolCall)) {
      // `invoke_subagent` is DELEGATION, not a tool the parent blocks on: its spawn PreToolUse
      // frequently has no matching PostToolUse (the sub-agent's own Stop is the completion). So
      // (a) don't mark it in-flight — that marker would never clear and would jam the idle backup
      // for the full inflight cap; and (b) clear any prior in-flight step — like every newer tool,
      // the delegation supersedes it, and the parent is now waiting on the sub-agent (tracked by
      // cascade-wide quiescence), not on a tool of its own.
      flags.agy_inflight_tool_step = null;
      flags.agy_inflight_tool_at = '';
    } else if (Number.isFinite(agy.toolStepIdx)) {
      flags.agy_inflight_tool_step = agy.toolStepIdx;
      flags.agy_inflight_tool_at = nowIso();
    }
    if (isAskQuestionPreToolUse(agy.toolCall)) {
      flags.question_pending = true;
      flags.permission_pending = false;
      flags.agy_pending_pre_tool_step = null;
      flags.agy_pending_pre_tool_at = '';
    } else if (isPermissionGatedPreToolUse(agy.toolCall, payload)) {
      flags.agy_pending_pre_tool_step = agy.toolStepIdx;
      flags.agy_pending_pre_tool_at = nowIso();
    }
    const scheduleWakeMs = agyScheduleWakeupAtMs(agy.toolCall);
    if (scheduleWakeMs) flags.agy_scheduled_wakeup_at = new Date(scheduleWakeMs).toISOString();
    return flags;
  }

  if (eventName === 'Stop') {
    // Every Stop (terminal, partial, cancel, error) ends the agent loop's current generation.
    closeGeneration();
    if (isAgyStopCancel(payload)) {
      flags.generating = false;
      flags.completion_hint = false;
      flags.cancel_hint = true;
      flags.cancel_hint_at = nowIso();
      flags.permission_pending = false;
      flags.question_pending = false;
      flags.agy_pending_pre_tool_step = null;
      flags.agy_pending_pre_tool_at = '';
      flags.agy_inflight_tool_step = null;
      flags.agy_inflight_tool_at = '';
      flags.agy_last_partial_stop_at = '';
      flags.agy_scheduled_wakeup_at = '';
      return flags;
    }
    if (isAgyStopDone(payload)) {
      flags.generating = false;
      flags.completion_hint = true;
      flags.cancel_hint = false;
      flags.cancel_hint_at = '';
      flags.permission_pending = false;
      flags.question_pending = false;
      flags.agy_pending_pre_tool_step = null;
      flags.agy_pending_pre_tool_at = '';
      flags.agy_inflight_tool_step = null;
      flags.agy_inflight_tool_at = '';
      flags.agy_last_fully_idle_at = nowIso();
      flags.agy_last_partial_stop_at = '';
      flags.agy_scheduled_wakeup_at = '';
      return flags;
    }
    const reason = String(payload.terminationReason || payload.termination_reason || '').toUpperCase();
    const fullyIdle = payload.fullyIdle === true || payload.fully_idle === true;
    if (reason === 'ERROR' && fullyIdle) {
      flags.generating = false;
      flags.completion_hint = true;
      flags.cancel_hint = false;
      flags.cancel_hint_at = '';
      flags.permission_pending = false;
      flags.question_pending = false;
      flags.agy_pending_pre_tool_step = null;
      flags.agy_pending_pre_tool_at = '';
      flags.agy_inflight_tool_step = null;
      flags.agy_inflight_tool_at = '';
      flags.agy_last_fully_idle_at = nowIso();
      flags.agy_last_partial_stop_at = '';
      flags.agy_scheduled_wakeup_at = '';
      return flags;
    }
    if (isAgyStopPartialIdle(payload)) {
      flags.generating = true;
      flags.completion_hint = false;
      if (reason === 'NO_TOOL_CALL') {
        flags.agy_last_partial_stop_at = nowIso();
      }
      return flags;
    }
    flags.generating = row?.generating === true;
    return flags;
  }

  return flags;
}

function createGeminiHookStore(options = {}) {
  const token = options.token || crypto.randomBytes(24).toString('hex');
  const ttlMs = Number.isInteger(options.ttlMs) && options.ttlMs > 0 ? options.ttlMs : SNAPSHOT_TTL_MS;
  const homeDir = options.homeDir;
  // AGY frontend attribution (lib/agy_frontend.js): data root + read-only conversation-DB source,
  // with forwarded hook hints as corroboration only. Injectable for tests/replay.
  const resolveFrontend =
    typeof options.resolveAgyFrontend === 'function' ? options.resolveAgyFrontend : resolveAgyFrontend;
  const cancelConfirmMs =
    Number.isInteger(options.cancelConfirmMs) && options.cancelConfirmMs >= 0
      ? options.cancelConfirmMs
      : AGY_CANCEL_CONFIRM_MS;
  const bySessionId = new Map();
  const pluginProducers = new Map();
  const nativeTodoHeaders = require('./agy_cli_native_hook_header').createAgyCliNativeHookHeaderRegistry();

  function verifyToken(req) {
    const header = typeof req.get === 'function' ? req.get('x-gemini-hook-token') : null;
    const bodyToken = req.body && typeof req.body === 'object' ? req.body.token : undefined;
    const queryToken = req.query && typeof req.query === 'object' ? req.query.token : undefined;
    const t = header || bodyToken || queryToken;
    return typeof t === 'string' && t === token;
  }

  function prune(nowMs = Date.now()) {
    for (const [key, value] of bySessionId.entries()) {
      const ts = Date.parse(value.updated_at || '') || 0;
      if (!ts || nowMs - ts > ttlMs) bySessionId.delete(key);
    }
  }

  // Local/dedicated-root frontend stamps are retained. A remote shared root needs
  // its exact host/workspace native identity; neither a prior hint nor another
  // host's same CID can bootstrap that authority.
  function resolveSnapshotAgyKind({ agy, row, sessionId, transcriptPath, remote, sourceHost }) {
    const rowKind = agyKindFromSurface(row?.agy_agent_kind);
    const nativePath = agy?.artifactDirectoryPath || agy?.transcriptPath || transcriptPath;
    if (rowKind && !(remote && agyDataRootFromPath(nativePath).rootKind === 'shared')) return rowKind;
    let resolved = null;
    try {
      resolved = resolveFrontend({
        path: nativePath,
        conversationId: agy?.conversationId || sessionId,
        homeDir,
        hints: agy?.hints || null,
        remote,
        sourceHost: sourceHost || '',
        workspacePath: agy?.workspacePath || row?.workspace_path || '',
      });
    } catch {
      resolved = null;
    }
    return agyKindFromSurface(resolved?.kind);
  }

  // AGY CLI 1.5.14 pending-approvals queue (lib/agy_cli_approval_queue.js): a queued child step opens a permission only
  // once the child's own PreToolUse at that step names a tool other than ask_question; a question's queue line, read
  // before or after its own hook or answer, opens nothing. Bodies without agy_permission_awaits_own_tool are unchanged.
  const approvalQueue = require('./agy_cli_approval_queue').createAgyApprovalQueue();
  const onQueuedApprovalOpened = typeof options.onAgyQueuedApprovalOpened === 'function' ? options.onAgyQueuedApprovalOpened : null;
  function ingestEvent(body = {}, ingestOpts = {}) {
    if (body && typeof body === 'object' && body.agy_permission_awaits_own_tool === true) {
      const decision = approvalQueue.request(body);
      if (decision.action !== 'open') return { ok: true, agy_queued_approval: decision.action };
      return ingestEventCore(decision.body, ingestOpts);
    }
    const result = ingestEventCore(body, ingestOpts);
    if (!result?.ok || !body || typeof body !== 'object') return result;
    const eventName = result.snapshot?.event_name || normalizeEventName(body);
    const meta = eventName === 'PreToolUse' || eventName === 'PostToolUse' ? normalizeAgyHookBody(body, homeDir) : null;
    const released = approvalQueue.observe({ eventName, cid: meta?.conversationId || body.conversationId || body.session_id,
      remoteHost: typeof body.remote_host === 'string' ? body.remote_host : '',
      toolName: meta?.agy_tool_call && typeof meta.agy_tool_call === 'object' ? meta.agy_tool_call.name : meta?.agy_tool_call,
      toolStep: Number.isSafeInteger(meta?.agy_tool_step_idx) ? meta.agy_tool_step_idx : null,
      permissionClosedStep: body.agy_permission_pending === false ? agyPermissionBodyStep(body) : null });
    if (!released) return result;
    const opened = ingestEventCore(released, ingestOpts);
    if (opened?.ok && onQueuedApprovalOpened) onQueuedApprovalOpened(released);
    return opened?.ok ? opened : result;
  }

  /** The cli log's own queue close lines (approval_queue_closed signals): close the held entry of that child step. */
  function closeAgyQueuedApproval(signal) {
    approvalQueue.close(signal);
  }

  function ingestEventCore(body = {}, ingestOpts = {}) {
    // nowMs lets the signal replay drive a virtual clock so time-based hints (the agy
    // idle-completion quiescence) can fire during recorded silent gaps. Live ingests omit
    // it and stamp with the real clock, so server behavior is unchanged.
    const nowMs = Number.isFinite(ingestOpts.nowMs) ? ingestOpts.nowMs : Date.now();
    let eventName = normalizeEventName(body);
    if (!eventName || !VALID_EVENTS.has(eventName)) {
      return {
        ok: false,
        error: `Invalid event_name: ${eventName}. Must be one of: ${[...VALID_EVENTS].join(', ')}`,
      };
    }

    const agyMeta = AGY_HOOK_EVENTS.has(eventName) ? normalizeAgyHookBody(body, homeDir) : null;
    const agy = agyMeta
      ? {
          conversationId: agyMeta.conversationId,
          transcriptPath: agyMeta.transcriptPath,
          workspacePath: agyMeta.workspacePath,
          agentKind: agyMeta.agy_agent_kind,
          artifactDirectoryPath: agyMeta.artifactDirectoryPath,
          hints: agyMeta.agy_frontend_hints &&
            (agyMeta.agy_frontend_hints.hostBundleId || agyMeta.agy_frontend_hints.vscodeHost ||
              agyMeta.agy_frontend_hints.hub)
            ? agyMeta.agy_frontend_hints
            : null,
          invocationNum: agyMeta.agy_invocation_num,
          initialNumSteps: agyMeta.agy_initial_num_steps,
          terminationReason: agyMeta.agy_termination_reason,
          fullyIdle: agyMeta.agy_fully_idle,
          toolCall: agyMeta.agy_tool_call,
          toolStepIdx: agyMeta.agy_tool_step_idx,
          payload: agyMeta.agy_payload,
        }
      : null;

    // Normalize a terminal idle marker delivered on a tool-use envelope to a Stop, so the done
    // handling and every event_name==='Stop' gate downstream treat it consistently (see
    // isAgyTerminalIdleMarker). Done after agy is parsed; agy events stay agy events.
    if (isAgyTerminalIdleMarker(eventName, agy) || isAgyPartialIdleMarker(eventName, agy)) {
      eventName = 'Stop';
    }

    let sessionId = normalizeSessionId(
      body.session_id || body.sessionId || agy?.conversationId || ''
    );
    let transcriptPath = normalizeTranscriptPath(
      body.transcript_path || body.transcriptPath || agy?.transcriptPath || ''
    );
    if (!(sessionId || transcriptPath)) {
      return { ok: false, error: 'session_id or transcript_path is required' };
    }
    // Only a currently live native hook can create this private receipt. Ordinary scan/replay
    // bodies and receipts copied into user watch JSON never select an account owner.
    if (agy && !body.remote_host && body.source_kind !== 'scan' && body.agy_hook_producer) {
      const receipt = admitHookProducer(body, { ...options.producerValidation, home: homeDir || undefined, nowMs });
      if (receipt && receipt.conversation_id === sessionId.toLowerCase()) {
        pluginProducers.delete(receipt.conversation_id);pluginProducers.set(receipt.conversation_id, receipt);
        while (pluginProducers.size > 128) pluginProducers.delete(pluginProducers.keys().next().value);
      } else {
        // A byte-equal late debug replay cannot revoke custody merely because its hook exited.
        // A different supplied proof that fails live admission cannot leave an older hub selected.
        const old = pluginProducers.get(sessionId.toLowerCase());
        if (old && JSON.stringify(old) !== JSON.stringify(body.agy_hook_producer)) pluginProducers.delete(sessionId.toLowerCase());
      }
    }
    // The machine this event came from. Lookups stay inside it and the key carries it, so another
    // host's byte-equal conversation id or transcript path can neither join this row nor (via the
    // re-key delete below) replace it.
    const scope = hostScopeOf({ remote_host: body.remote_host });
    const sameMachine = (snap) => hostScopeOf({ remote_host: snap?.remote_host }) === scope;
    const key0 = scopedKey(scope, sessionId || transcriptPath);

    let existingKey = null;
    let existing = null;
    if (bySessionId.has(key0)) {
      existing = bySessionId.get(key0);
      existingKey = key0;
    }
    if (!existing && transcriptPath) {
      for (const [k, snap] of bySessionId.entries()) {
        if (!sameMachine(snap)) continue;
        if (normalizeTranscriptPath(snap.transcript_path) === transcriptPath) {
          existing = snap;
          existingKey = k;
          break;
        }
      }
    }
    if (!existing && sessionId) {
      for (const [k, snap] of bySessionId.entries()) {
        if (!sameMachine(snap)) continue;
        if (normalizeSessionId(snap.session_id) === sessionId) {
          existing = snap;
          existingKey = k;
          break;
        }
      }
    }

    if (!sessionId && existing?.session_id) sessionId = normalizeSessionId(existing.session_id);
    if (!transcriptPath && existing?.transcript_path)
      transcriptPath = normalizeTranscriptPath(existing.transcript_path);

    if (existing?.session_id) {
      sessionId = pickCanonicalSessionId(existing.session_id, sessionId);
    }

    const key = scopedKey(scope, sessionId || transcriptPath);
    const row = bySessionId.get(key) || existing;

    const incomingPreview = normalizePromptPreview(body.prompt || body.prompt_preview || '');
    const preview =
      incomingPreview && isStubPreview(incomingPreview) && row?.last_user_preview && !isStubPreview(row.last_user_preview)
        ? row.last_user_preview
        : incomingPreview;

    const incomingRemoteHost =
      typeof body.remote_host === 'string' ? body.remote_host.trim() : '';

    const incomingSourceKind = body.source_kind === 'scan' ? 'scan' : 'hook';
    const sourceKind = row?.source_kind === 'hook' ? 'hook' : incomingSourceKind;

    let generating;
    let completionHint = !!row?.completion_hint;
    let cancelHint = !!row?.cancel_hint;
    // When the cancel landed — the confirmation window (getCancelHintForTracking /
    // hasUnconfirmedCancelForTracking / server push path) must age from THIS instant, not from
    // updated_at: over ssh the pre-cancel hook backlog batch-flushes 1-3s AFTER the USER_CANCELED
    // Stop, and each trailing ingest advances updated_at — an updated_at-aged window keeps
    // resetting, so the cancel classification confirms late or never (GAP-AGY-SSH-CANCEL,
    // round 3). deriveAgySnapshotFlags always maintained this field; it was dropped at snapshot
    // assembly, which silently degraded every consumer to the updated_at fallback.
    let cancelHintAt = row?.cancel_hint_at || '';
    let permissionPending = !!row?.permission_pending;
    let questionPending = !!row?.question_pending;
    let permissionResolvedAt = row?.permission_resolved_at || '';
    let agyPermissionBatchId = row?.agy_permission_batch_id || '';
    let agyPermissionEpisodeId = row?.agy_permission_episode_id || '';
    let agyPermissionEpisodeBasis = row?.agy_permission_episode_basis || '';
    let questionResolvedAt = row?.question_resolved_at || '';
    let agyLastFullyIdleAt = row?.agy_last_fully_idle_at || '';
    let agyLastPartialStopAt = row?.agy_last_partial_stop_at || '';
    let agyLastHookActivityAt = row?.agy_last_hook_activity_at || '';
    let agyLastFreshGenerationAt = row?.agy_last_fresh_generation_at || '';
    let agyTurnOpenedAt = row?.agy_turn_opened_at || '';
    let agyScheduledWakeupAt = row?.agy_scheduled_wakeup_at || '';
    let agyPendingPreToolStep = row?.agy_pending_pre_tool_step ?? null;
    let agyPendingPreToolAt = row?.agy_pending_pre_tool_at || '';
    // The step the newest permission REQUEST of the open gate named (agy-cli DB/log channel bodies);
    // with the PreToolUse anchor it identifies that gate for isForeignAgyPermissionClose.
    let agyPermissionRequestStep = Number.isSafeInteger(row?.agy_permission_request_step) ? row.agy_permission_request_step : null;
    let agyInflightToolStep = row?.agy_inflight_tool_step ?? null;
    let agyInflightToolAt = row?.agy_inflight_tool_at || '';
    let agyOpenGenerationAt = row?.agy_open_generation_at || '';
    let agyOpenGenerationNum = row?.agy_open_generation_num ?? null;
    let agyOpenGenerationAfterReport = !!row?.agy_open_generation_after_report;
    let agyLastToolName = row?.agy_last_tool_name || '';
    let agyLastReportAt = row?.agy_last_report_at || '';
    let agyLastWakeAt = row?.agy_last_wake_at || '';
    let agyStepHighWater = Number.isSafeInteger(row?.agy_step_high_water) ? row.agy_step_high_water : null;

    if (agy) {
      const agyFlags = deriveAgySnapshotFlags(eventName, agy, row, nowMs);
      generating = agyFlags.generating;
      completionHint = agyFlags.completion_hint;
      cancelHint = agyFlags.cancel_hint;
      cancelHintAt = agyFlags.cancel_hint_at || '';
      permissionPending = agyFlags.permission_pending;
      questionPending = agyFlags.question_pending;
      agyLastFullyIdleAt = agyFlags.agy_last_fully_idle_at || agyLastFullyIdleAt;
      agyLastPartialStopAt = agyFlags.agy_last_partial_stop_at;
      agyLastHookActivityAt = agyFlags.agy_last_hook_activity_at || agyLastHookActivityAt;
      agyLastFreshGenerationAt = agyFlags.agy_last_fresh_generation_at || agyLastFreshGenerationAt;
      agyTurnOpenedAt = agyFlags.agy_turn_opened_at || agyTurnOpenedAt;
      agyScheduledWakeupAt = agyFlags.agy_scheduled_wakeup_at || '';
      agyPendingPreToolStep = agyFlags.agy_pending_pre_tool_step;
      agyPendingPreToolAt = agyFlags.agy_pending_pre_tool_at || '';
      agyInflightToolStep = agyFlags.agy_inflight_tool_step ?? null;
      agyInflightToolAt = agyFlags.agy_inflight_tool_at || '';
      agyOpenGenerationAt = agyFlags.agy_open_generation_at || '';
      agyOpenGenerationNum = agyOpenGenerationAt ? agyFlags.agy_open_generation_num ?? null : null;
      agyOpenGenerationAfterReport = agyOpenGenerationAt ? !!agyFlags.agy_open_generation_after_report : false;
      agyLastToolName = agyFlags.agy_last_tool_name || '';
      agyLastReportAt = agyFlags.agy_last_report_at || agyLastReportAt;
      agyLastWakeAt = agyFlags.agy_last_wake_at || agyLastWakeAt;
      agyStepHighWater = agyFlags.agy_step_high_water;
    } else if (isLegacyGeneratingEvent(eventName)) {
      generating = true;
      completionHint = false;
    } else if (isLegacyCompletionEvent(eventName)) {
      generating = false;
      completionHint = eventName === 'AfterAgent';
    } else {
      generating = !!row?.generating;
    }

    if (
      isLegacyCompletionEvent(eventName) &&
      incomingSourceKind === 'scan' &&
      row?.source_kind === 'hook' &&
      row?.generating === true
    ) {
      generating = true;
      completionHint = !!row?.completion_hint;
    }

    const notificationType =
      eventName === 'Notification'
        ? (typeof body.notification_type === 'string'
            ? body.notification_type.trim()
            : typeof body.notificationType === 'string'
              ? body.notificationType.trim()
              : '')
        : eventName === 'BeforeTool' && row?.notification_type
          ? ''
          : row?.notification_type || '';

    if (eventName === 'Notification' && notificationType === 'ToolPermission') {
      permissionPending = true;
      generating = true;
      completionHint = false;
    }

    // A close naming another step than the open gate's leaves the open gate, its anchor and its
    // episode receipt exactly as they were. Applied after the AGY flag
    // derivation, whose step-less PostToolUse path would otherwise clear the gate.
    const foreignPermissionClose = isForeignAgyPermissionClose(body, row);
    if (foreignPermissionClose) {
      permissionPending = true;
      agyPendingPreToolStep = row?.agy_pending_pre_tool_step ?? null;
      agyPendingPreToolAt = row?.agy_pending_pre_tool_at || '';
    } else if (typeof body.agy_permission_pending === 'boolean') {
      agyPermissionBatchId = String(body.agy_permission_batch_id || '');
      agyPermissionEpisodeId = String(body.agy_permission_episode_id || '');
      agyPermissionEpisodeBasis = String(body.agy_permission_episode_basis || '');
      permissionPending = body.agy_permission_pending;
      if (permissionPending) {
        generating = true;
        completionHint = false;
        // The newest request names the open gate's step; a request naming none keeps the step of the
        // gate it re-asserts, and opens a gate with no known step.
        const requestStep = agyPermissionBodyStep(body);
        if (requestStep != null) agyPermissionRequestStep = requestStep;
        else if (row?.permission_pending !== true) agyPermissionRequestStep = null;
      } else {
        agyPendingPreToolStep = null;
        agyPendingPreToolAt = '';
      }
    }
    if (typeof body.agy_question_pending === 'boolean') {
      questionPending = body.agy_question_pending;
    }
    if (typeof body.agy_cancel_hint === 'boolean') {
      // Stamp the window anchor only on the false→true edge: a duplicate cancel body (agy emits
      // duplicate terminal Stops ~45-300ms apart) must not keep extending the confirmation window.
      if (body.agy_cancel_hint && (!cancelHint || !cancelHintAt)) {
        cancelHintAt = new Date(nowMs).toISOString();
      }
      cancelHint = body.agy_cancel_hint;
      if (cancelHint) {
        // R11-1: a DB-read cancel names the steps the conversation had reached (agyAppCancelHookBody):
        // the cancelled step and the DB's newest step. The high-water otherwise knows only the steps
        // the hooks named, so when the user stops a new turn before its opening header arrives, that
        // late header (initialNumSteps = its USER_INPUT index + 1, above every hook-named step) was
        // accepted as a new turn after the cancel: Working for up to the in-flight cap, then Done
        // (inflight-cap) instead of Cancelled. The DB held N+1 steps (0..N) at the read, so a header
        // naming at most N+1 steps opened a turn whose USER_INPUT already existed, i.e. the cancelled
        // turn or an earlier one, and is refused. A genuine new turn appends its USER_INPUT after
        // every step the read saw and names at least N+2: the reader emits a step cancel only while
        // no USER_INPUT follows the cancelled step, and a generation cancel only while its request
        // is at or after the latest USER_INPUT.
        const dbStepCount = maxSafeInteger(body.agy_cancel_step_index, body.agy_known_max_step_index);
        if (dbStepCount != null && dbStepCount >= 0) {
          agyStepHighWater = maxSafeInteger(agyStepHighWater, dbStepCount + 1);
        }
        generating = false;
        completionHint = false;
        permissionPending = false;
        questionPending = false;
        agyPendingPreToolStep = null;
        agyPendingPreToolAt = '';
        agyOpenGenerationAt = '';
        agyOpenGenerationNum = null;
        agyOpenGenerationAfterReport = false;
      } else {
        cancelHintAt = '';
      }
    }
    if (typeof body.agy_completion_hint === 'boolean') {
      completionHint = body.agy_completion_hint;
    }
    // A closed gate (any close kind: the channel, the gated tool's own PostToolUse, a Stop, a cancel) names no request step.
    if (!permissionPending) agyPermissionRequestStep = null;

    const updatedAt = new Date(nowMs).toISOString();
    if (
      (!permissionPending && row?.permission_pending === true) ||
      (eventName === 'PostToolUse' && body.agy_permission_pending === false && !foreignPermissionClose)
    ) {
      permissionResolvedAt = updatedAt;
    }
    // W64: a pending permission that clears while a tool is still in flight restarts that tool's
    // in-flight clock at the clear. The tool was blocked on the user, not running: otherwise a prompt
    // held past DEFAULT_INFLIGHT_MAX_MS would leave the resumed tool (an IDE browser_subagent
    // continuing after a site-permission answer) with an already expired hold, and the quiet window
    // could serve Done while it works. This applies on every AGY route (agy-cli local and SSH,
    // agy-app, agy-plugin, agy-ide) to top-level gates and browser gates alike, and to every close
    // the permission channel delivers: approved, denied, and the readers' cancelled, superseded,
    // ended and terminal_without_approval closes. Only a clear under a cancel hint (this body's
    // USER_CANCELED Stop or DB cancel snapshot, or one still in force) leaves the clock as it was.
    // Moving the clock later can only delay a release, never serve Done sooner. Every in-flight
    // consumer reads agy_inflight_tool_at, so all see it.
    if (row?.permission_pending === true && !permissionPending && !cancelHint && agyInflightToolStep != null) {
      agyInflightToolAt = updatedAt;
    }
    if (
      (!questionPending && row?.question_pending === true) ||
      body.agy_question_pending === false
    ) {
      questionResolvedAt = updatedAt;
    }

    const snapshot = {
      provider: 'gemini',
      event_name: eventName,
      session_id: sessionId || row?.session_id || '',
      transcript_path: transcriptPath || row?.transcript_path || '',
      workspace_path:
        agy?.workspacePath ||
        (typeof body.workspace_path === 'string'
          ? body.workspace_path
          : typeof body.cwd === 'string'
            ? body.cwd
            : row?.workspace_path || ''),
      title: typeof body.title === 'string' ? body.title : row?.title || '',
      last_user_preview: preview || row?.last_user_preview || '',
      remote_host: incomingRemoteHost || row?.remote_host || '',
      source_kind: sourceKind,
      event_source_kind: incomingSourceKind,
      generating,
      completion_hint: completionHint,
      cancel_hint: cancelHint,
      cancel_hint_at: cancelHint ? cancelHintAt : '',
      permission_pending: permissionPending,
      question_pending: questionPending,
      permission_resolved_at: permissionResolvedAt,
      agy_permission_batch_id: agyPermissionBatchId,
      agy_permission_episode_id: agyPermissionEpisodeId,
      agy_permission_episode_basis: agyPermissionEpisodeBasis,
      question_resolved_at: questionResolvedAt,
      notification_type: notificationType,
      agy_agent_kind: resolveSnapshotAgyKind({ agy, row, sessionId: sessionId || row?.session_id || '',
        transcriptPath: transcriptPath || row?.transcript_path || '',
        remote: !!(incomingRemoteHost || row?.remote_host), sourceHost: incomingRemoteHost || row?.remote_host || '' }),
      agy_invocation_num: agy?.invocationNum ?? row?.agy_invocation_num ?? null,
      // Native PreInvocation names the user-step index before this invocation.
      // A new invocation without a valid index cannot inherit the prior query.
      agy_initial_num_steps: eventName === 'PreInvocation' ? agy?.initialNumSteps ?? null
        : agy?.initialNumSteps ?? row?.agy_initial_num_steps ?? null,
      agy_termination_reason: agy?.terminationReason || row?.agy_termination_reason || '',
      agy_fully_idle: agy ? agy.fullyIdle : row?.agy_fully_idle,
      agy_last_fully_idle_at: agyLastFullyIdleAt,
      agy_last_partial_stop_at: agyLastPartialStopAt,
      agy_last_hook_activity_at: agyLastHookActivityAt,
      agy_last_fresh_generation_at: agyLastFreshGenerationAt,
      agy_turn_opened_at: agyTurnOpenedAt,
      agy_scheduled_wakeup_at: agyScheduledWakeupAt,
      agy_pending_pre_tool_step: agyPendingPreToolStep,
      agy_pending_pre_tool_at: agyPendingPreToolAt,
      agy_permission_request_step: agyPermissionRequestStep,
      agy_inflight_tool_step: agyInflightToolStep,
      agy_inflight_tool_at: agyInflightToolAt,
      agy_open_generation_at: agyOpenGenerationAt,
      agy_open_generation_num: agyOpenGenerationNum,
      agy_open_generation_after_report: agyOpenGenerationAfterReport,
      agy_last_tool_name: agyLastToolName,
      agy_last_report_at: agyLastReportAt,
      agy_last_wake_at: agyLastWakeAt,
      agy_step_high_water: agyStepHighWater,
      updated_at: updatedAt,
    };

    if (existingKey && existingKey !== key) {
      bySessionId.delete(existingKey);
    }
    nativeTodoHeaders.record(snapshot,body);
    bySessionId.set(key, snapshot);
    prune();
    return { ok: true, snapshot };
  }

  function listSnapshots() {
    prune();
    return [...bySessionId.values()].sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || ''));
  }

  function snapshotsMatchingRun(run) {
    if (!run || typeof run !== 'object') return [];
    prune();
    const wantedSession = normalizeSessionId(run.session_id);
    const wantedTranscript = normalizeTranscriptPath(run.transcript_path);
    const linkedAtMs = Date.parse(run.linked_at || '') || 0;
    const out = [];
    for (const snap of bySessionId.values()) {
      if (linkedAtMs && (Date.parse(snap.updated_at || '') || 0) <= linkedAtMs) continue;
      if (!snapshotHostMatchesTracking(snap, run)) continue;
      if (wantedSession && snap.session_id && wantedSession === normalizeSessionId(snap.session_id)) {
        out.push(snap);
        continue;
      }
      if (
        wantedTranscript &&
        snap.transcript_path &&
        wantedTranscript === normalizeTranscriptPath(snap.transcript_path)
      ) {
        out.push(snap);
      }
    }
    out.sort((a, b) => (Date.parse(b.updated_at || '') || 0) - (Date.parse(a.updated_at || '') || 0));
    return out;
  }

  function getActiveGenerationForTracking(ideTracking) {
    if (!ideTracking || (ideTracking.provider !== 'gemini' && ideTracking.provider !== 'gemini_cli')) return null;
    const matches = snapshotsMatchingRun(ideTracking);
    return matches[0] || null;
  }

  function getPickerGenerationHintForRun(run) {
    const matches = snapshotsMatchingRun(run);
    if (!matches.length) return null;
    return matches.find((snap) => snap.generating === true) || matches[0];
  }

  function snapshotIsCompletionHint(snap) {
    if (!snap || snap.event_source_kind === 'scan' || snap.source_kind === 'scan') return false;
    if (snap.event_name === 'AfterAgent' && snap.generating === false) return true;
    if (snap.event_name === 'Stop' && snap.completion_hint === true && snap.generating === false) return true;
    return false;
  }

  function getCompletionHintForTracking(ideTracking) {
    if (!ideTracking || (ideTracking.provider !== 'gemini' && ideTracking.provider !== 'gemini_cli')) return null;
    prune();
    const wantedSession = normalizeSessionId(ideTracking.session_id);
    const wantedTranscript = normalizeTranscriptPath(ideTracking.transcript_path);
    const linkedAtMs = Date.parse(ideTracking.linked_at || '') || 0;

    for (const snap of bySessionId.values()) {
      if (!snapshotIsCompletionHint(snap)) continue;
      if (linkedAtMs && (Date.parse(snap.updated_at || '') || 0) <= linkedAtMs) continue;
      if (!snapshotHostMatchesTracking(snap, ideTracking)) continue;
      if (wantedSession && snap.session_id && wantedSession === normalizeSessionId(snap.session_id)) return snap;
      if (
        wantedTranscript &&
        snap.transcript_path &&
        wantedTranscript === normalizeTranscriptPath(snap.transcript_path)
      ) {
        return snap;
      }
    }
    return null;
  }

  // Cascade support: the latest signals for one conversation (typically a sub-agent), so the
  // parent's secondary completion can reason about the WHOLE tree's quiescence — last hook
  // activity, a pending question/permission, and a scheduled wakeup. `present` is false when no
  // hooks for that conversation have been seen yet.
  function conversationSignalsFromSnap(snap) {
    if (!snap) return { present: false };
    const lastActivityMs = Math.max(
      Date.parse(snap.updated_at || '') || 0,
      Date.parse(snap.agy_last_hook_activity_at || '') || 0
    );
    const fullyIdleMs = Date.parse(snap.agy_last_fully_idle_at || '') || 0;
    const lastFreshGenMs = Date.parse(snap.agy_last_fresh_generation_at || '') || 0;
    const lastStopMs = Math.max(
      Date.parse(snap.agy_last_partial_stop_at || '') || 0,
      fullyIdleMs
    );
    return {
      present: true,
      lastActivityMs,
      lastStopMs,
      fullyIdleMs,
      // Latest genuine fresh generation (Pre* work start). > fullyIdleMs ⇒ the conversation truly
      // resumed after its terminal declaration; <= fullyIdleMs ⇒ only trailing wrapper noise since.
      lastFreshGenMs,
      // "Working" = the latest hook is AFTER this conversation's last Stop (it resumed and is mid
      // work — a tool call, a model step), or it has been active but never stopped. While working
      // it produces no hooks between steps, so it must not read as "quiet" the instant it pauses.
      working: lastActivityMs > 0 && lastActivityMs > lastStopMs,
      // The conversation's latest tool call has not returned a PostToolUse yet (a blocking
      // sleep/build/test emits NO hooks while it runs — even across the conversation's own partial
      // Stop, which does not clear the in-flight marker). Exposed so the cascade aggregation can
      // hold a busy sub-agent exactly like evaluateAgyTranscriptIdleCompletion holds the parent.
      inflightToolCall: snap.agy_inflight_tool_step != null,
      inflightSinceMs: Date.parse(snap.agy_inflight_tool_at || '') || 0,
      // Name of the latest tool call this conversation's hooks carried (hold-v2: a browser_subagent in flight).
      lastToolName: snap.agy_last_tool_name || '',
      // A generation the agent opened (fresh PreInvocation) that has not emitted a tool call or
      // closed yet: the model is thinking, hook-silent and step-row-silent (deriveAgySnapshotFlags).
      openGenerationSinceMs: Date.parse(snap.agy_open_generation_at || '') || 0,
      openGenerationAfterReport: !!snap.agy_open_generation_after_report,
      questionPending: !!snap.question_pending,
      permissionPending: !!snap.permission_pending,
      cancelledMs: snap.cancel_hint ? Date.parse(snap.cancel_hint_at || '') || 0 : 0,
      // When this conversation's latest permission gate was answered (W64: blocking-step staleness).
      permissionResolvedMs: Date.parse(snap.permission_resolved_at || '') || 0,
      scheduledWakeupMs: Date.parse(snap.agy_scheduled_wakeup_at || '') || 0,
      // When it last handed a result back to its parent (send_message; 0 = never).
      reportMs: Date.parse(snap.agy_last_report_at || '') || 0,
      // When its latest turn began (0 = never seen).
      wakeMs: Date.parse(snap.agy_last_wake_at || '') || 0,
    };
  }

  // `scopeRef` (the watch or row asking) names the machine; omitted = local, so a cascade child
  // with a same-id twin on another host never lends that twin's activity to this tree.
  function getConversationSignals(conversationId, scopeRef = null) {
    const wanted = normalizeSessionId(conversationId);
    if (!wanted) return { present: false };
    const idMatched = [...bySessionId.values()].filter((snap) =>
      snap.session_id && normalizeSessionId(snap.session_id) === wanted);
    const snap = rowsForBinding(idMatched, scopeRef)[0];
    return snap ? conversationSignalsFromSnap(snap) : { present: false };
  }

  // The instant a conversation is considered idle-from: its last Stop fires it immediately (a clean
  // turn end), but a conversation still mid-work is held "busy" for a grace window past its last
  // activity — so its silent between-steps / in-flight-tool gap doesn't read as the run's end,
  // while a conversation that ended mid-work with no final Stop still settles after the grace.
  // A conversation whose LATEST TOOL CALL has not returned (unmatched PreToolUse — a blocking
  // sleep/build/test that emits no hooks while it runs, even across the conversation's own partial
  // Stop) is busy until NOW: this is the same in-flight deferral evaluateAgyTranscriptIdleCompletion
  // applies to the parent, extended to every tree member. Bounded by inflightMaxMs so a
  // never-returning final tool (child crashed mid-tool, PostToolUse lost) cannot hold the watch
  // forever — after the cap the normal activity/grace accounting resumes.
  // dbSig (optional, from lib/antigravity_db_status.js): the conversation's OWN step-status DB,
  // written by the agy process independent of hook delivery. It refines the hook inference in
  // both directions and is ignored when absent:
  //   - any non-terminal step -> busy until NOW (positive; bridges hook-silent tool gaps without
  //     grace guessing);
  //   - all steps terminal -> the conversation settles at lastChange + stability window even if a
  //     dangling envelope or a LOST PostToolUse would have held the hook inference (the 15s grace
  //     / 30-minute in-flight cap). All-terminal is not instant-done: mid-turn between-step
  //     windows read all-terminal for up to ~2.5s (measured) — the consumers' own 6s quiescence
  //     window on top of busy-until is the stability margin.
  // hold-v2 (holdPolicy, lib/antigravity_transcript_idle.js): no signal is time-capped (P1 for a child, the
  // foreground of an unfinished turn for the root), and once the ROOT's own turn has stopped its blocking step and
  // in-flight tool no longer hold here: they are background work, held only by the stop hold (agyStopPending).
  function conversationBusyUntil(sig, graceMs, nowMs = Date.now(), inflightMaxMs = DEFAULT_INFLIGHT_MAX_MS, dbSig = null,
    { isRoot = false, holdPolicy = null } = {}) {
    if (!sig || !sig.present) return 0;
    const holdV2 = isAgyHoldV2(holdPolicy);
    if (holdV2) inflightMaxMs = Infinity;
    const rootBackground = holdV2 && isRoot && agyTurnStoppedForHold(sig);
    // DB non-terminal step accounting. BLOCKING steps (tool executing / streaming / gate) are
    // positively busy — always safe to hold; they bridge hook-silent tool gaps. A status-7
    // DELEGATION marker (blockingNonTerminalCount excludes it) is NOT held at all: the parent's
    // "I handed work to children" bookmark routinely never resolves to terminal even after every
    // child finishes (agy-app round-2 never-clear gap), so holding on its existence — or on a
    // freshness window — only over-holds the clear. The spawn→child-discovery window it was meant
    // to cover is already held by the parent's own working grace (it emits the invoke_subagent
    // PreToolUse and keeps writing while it delegates), by any blocking step, and by the children
    // themselves once discovered (aggregateCascadeSignals maxes across them). Empirically, across
    // the full agy-cli + agy-app run corpus a status-7 marker was NEVER the sole holder before a
    // run's true completion — the only runs where it was load-bearing were AFTER done, where a
    // lingering marker over-held the clear by up to 30s (custom / robust-sub-agent / permission).
    const dbNonTerminal = dbSig && dbSig.present ? Number(dbSig.nonTerminalCount) || 0 : 0;
    const dbBlocking = dbSig && dbSig.present
      ? (Number.isFinite(dbSig.blockingNonTerminalCount) ? dbSig.blockingNonTerminalCount : dbNonTerminal)
      : 0;
    const workingBusyUntil = sig.working ? (sig.lastActivityMs || 0) + graceMs : sig.lastActivityMs || 0;
    // A fully-idle NO_TOOL_CALL Stop is the conversation's own terminal declaration. Trust it
    // before consulting leftover DB rows: Antigravity can retain cancelled/status-6 and delegation
    // rows after the turn has terminally stopped (the app gauntlet does this after child-thread
    // handoffs). The DB-independent terminal rule below was intended to cover exactly this shape,
    // but placing the generic blocking-row hold first made that rule unreachable whenever such a
    // row remained. This does not let an early parent Stop clear an active child: cascade
    // aggregation still evaluates every bound child independently, and a genuine same-conversation
    // resume has lastFreshGenMs > fullyIdleMs so it bypasses this settle and re-holds normally.
    if (sig.fullyIdleMs > 0 && (sig.lastFreshGenMs || 0) <= sig.fullyIdleMs) {
      const dbEffectivelyTerminal = dbSig && dbSig.present && dbBlocking === 0;
      const dbCorroboratedAt = dbEffectivelyTerminal && Number.isFinite(dbSig.lastChangeMs)
        ? dbSig.lastChangeMs
        : 0;
      return Math.min(workingBusyUntil, Math.max(sig.fullyIdleMs, dbCorroboratedAt));
    }
    // An open generation is the model thinking right now: no hooks and no step row, so neither the
    // 15s working grace nor the step DB can see it (a 30.1s post-wake-up generation served a
    // premature Done under the partial-Stop quiet window). Hold it busy until it emits a tool call
    // or closes, bounded by the in-flight cap from THIS generation's own start — each re-invocation
    // restarts the bound, so it never inherits the partial Stop's age. Unlike the tool in-flight
    // marker the DB cannot release it: the vector is all-terminal while the model thinks, which is
    // exactly the shape that false-cleared.
    // Cascade children are held the same way (a silently thinking sub-agent otherwise let the parent
    // be served Done at grace + quiet, W24), EXCEPT a generation the child opened after reporting to
    // its parent with send_message (openGenerationAfterReport): recorded agy-cli sub-agents end on
    // exactly that PreInvocation, which never closes (signal-bank
    // agy-cli/basic-sub-agent/06-21-pretooluse-done and sequential-sub-agent/05-18-r2) — holding it
    // would strand the tree's Done for the full cap. That exempt shape keeps the envelope grace, and
    // a Done decided while it is open is never an idle basis (getAgyTranscriptIdleCompletionHintForTracking).
    if (sig.openGenerationSinceMs > 0 && (isRoot || !sig.openGenerationAfterReport)
      && nowMs - sig.openGenerationSinceMs < inflightMaxMs) return nowMs;
    if (dbBlocking > 0 && !rootBackground) {
      // Blocking-step backstop (mirror of the hook-side in-flight cap): a blocking status-2 whose
      // step vector has not changed for inflightMaxMs (5min since 2026-07-08, was 30min) is the
      // eternal-task shape — a supervised server that never exits (or a dead conversation) would
      // otherwise hold the watch busy FOREVER, parent or child alike (background-task sweep
      // 2026-07-06: single-agent + sub-agent supervised over-holds). The DB cannot distinguish that
      // from a real silent long tool, so past the cap the normal working/grace accounting resumes
      // instead — a designed clear, not a false one; a foreground tool that outlives the cap re-arms
      // to working when it returns (recoverable flicker). A vector that keeps changing (real work
      // progressing) keeps holding. Cap sized by the agy-cli archive backtest — see
      // DEFAULT_INFLIGHT_MAX_MS in antigravity_transcript_idle.js.
      // W64: a cleared permission prompt is progress the step vector cannot show (an IDE browser
      // sub-agent gate lives inside its RUNNING parent row's payload), so staleness counts from the
      // later of the vector's last change and the conversation's last permission clear
      // (permission_resolved_at: stamped on every AGY route when a pending prompt clears, whatever
      // the close, a cancel's included, and by any PostToolUse that reports
      // agy_permission_pending false). A later start can only delay this release.
      const progressMs = agyBlockingProgressMs(dbSig.lastChangeMs, sig.permissionResolvedMs);
      const blockingStale = Number.isFinite(progressMs) && nowMs - progressMs >= inflightMaxMs;
      if (!blockingStale) return nowMs;
    }
    // "Effectively all-terminal" for the two release rules below: no blocking step. A status-7
    // delegation marker (dbNonTerminal > dbBlocking) counts as effectively terminal — it no longer
    // holds busy on its own, and it must not block the lost-Post in-flight release or the
    // terminal-corroborated settle (that is exactly the never-clear shape).
    const dbEffectivelyTerminal = dbSig && dbSig.present && dbBlocking === 0;
    if (sig.inflightToolCall && !rootBackground) {
      const inflightFor = sig.inflightSinceMs ? nowMs - sig.inflightSinceMs : 0;
      const inflightHeld = !sig.inflightSinceMs || inflightFor < inflightMaxMs;
      // DB all-terminal releases ONLY the in-flight hold (the lost-Post disambiguation: the DB is
      // written by the agy process itself, so all-terminal proves the marked tool's step really
      // finished even when its PostToolUse hook was lost). Requires the all-terminal state to be
      // older than the grace so a fresh mid-turn flip can't release a genuinely blocking tool.
      // The conversation then falls back to the normal working/grace accounting — NEVER below it:
      // an all-terminal vector does NOT mean the turn is over (the model's thinking gap between
      // steps leaves the vector all-terminal for arbitrarily long — treating it as a settle
      // false-cleared live runs by -39s/-79s; the framework caught it. See fixes.md 4i).
      const dbReleasesInflight = dbEffectivelyTerminal
        && Number.isFinite(dbSig.lastChangeMs) && nowMs - dbSig.lastChangeMs >= graceMs;
      if (inflightHeld && !dbReleasesInflight) return nowMs;
    }
    // Terminal-trusted settle: the conversation DECLARED fully-idle (its own NO_TOOL_CALL terminal
    // payload) and nothing has GENUINELY resumed since. A real resume is a fresh generation (a Pre*
    // work start, lastFreshGenMs > fullyIdleMs); the invocation-wrapper close agy emits AFTER the
    // terminal Stop (PostInvocation/PostToolUse, generating=true) is bracket noise that bumps
    // lastActivity and re-opens `working` but is NOT new work. So once fully-idle with no fresh
    // generation after it, settle AT the fully-idle moment — the trailing close cannot re-open the
    // 15s grace (observed: trailing noise gated the primary clear +20s). This is DB-INDEPENDENT: it
    // is what lets DB-less / degraded hosts trust the terminal Stop, and across the full agy-cli +
    // agy-app cascade corpus a root fully-idle was never followed by a genuine resume (0/50). When
    // a DB snapshot IS present and co-reads all-terminal, it corroborates and pins the settle no
    // earlier than the DB's last change; a genuine later resume both fails this guard (fresh
    // generation) and re-holds the DB non-terminal, and re-arms the watch (done→working) regardless.
    return workingBusyUntil;
  }

  // Aggregate cascade-wide signals across the watched parent + its sub-agents. Returns the time the
  // WHOLE tree is "busy until" (max of every conversation's busy-until and scheduled wakeup) and
  // whether any conversation is paused on a question/permission.
  function aggregateCascadeSignals(parentSnap, subAgentIds = [], graceMs = DEFAULT_TREE_INFLIGHT_GRACE_MS, options = {}) {
    const nowMs = options.nowMs ?? Date.now();
    const holdPolicy = options.holdPolicy || null;
    // hold-v2 P1: no child (or root foreground) signal is time-capped (conversationBusyUntil).
    const holdV2 = isAgyHoldV2(holdPolicy);
    const inflightMaxMs = holdV2 ? Infinity : options.inflightMaxMs ?? DEFAULT_INFLIGHT_MAX_MS;
    // Optional per-conversation DB step-status snapshots (Map<convId, snapshot>) — see
    // conversationBusyUntil. Threaded from the poller deps' tracker (live: cached sqlite reads;
    // replay: the recording's captured db_status_events).
    const dbStatusByConv = options.dbStatusByConv instanceof Map ? options.dbStatusByConv : null;
    const dbSigFor = (id) => (dbStatusByConv ? dbStatusByConv.get(normalizeSessionId(id)) || null : null);
    const parentSig = conversationSignalsFromSnap(parentSnap);
    const parentDbSig = parentSnap ? dbSigFor(parentSnap.session_id) : null;
    let treeBusyUntilMs = conversationBusyUntil(parentSig, graceMs, nowMs, inflightMaxMs, parentDbSig, { isRoot: true, holdPolicy });
    let scheduledWakeupMs = parentSig.scheduledWakeupMs || 0;
    // The sub-agents' own wake-ups (hold-v2 holds the root's only through its stop hold, agyStopPending).
    let childScheduledWakeupMs = 0;
    let anyPending = !!parentSig.questionPending || !!parentSig.permissionPending;
    // Children are read on the watched tree's own machine.
    const scopeRef = options.scopeRef || parentSnap;
    // A child that emits no hooks (a custom define_subagent type, live agy-cli SSH robust-sub-agent attempt 02)
    // has no snapshot here. Its own native run state holds the tree instead (lib/agy_child_summary_state.js):
    //   - its summaries row, when known (a failed read keeps the last known state and cap clock): not terminal (fully idle
    //     or killed) or a blocking DB step holds, bounded like every other hold
    //     by the in-flight cap from its last native progress (row or DB change); a row still running past the cap stops
    //     holding and the Done is an inflight-cap one (hookless_capped: disclosed, never idle-verified);
    //   - with no readable row, its DB step vector exactly as conversationBusyUntil reads one: a blocking step holds
    //     (stale past the cap), an all-terminal vector holds only through its stability window;
    //   - with neither source it holds nothing (no native fact to hold on).
    // Applied only when the caller supplies the summaries source (the live poller deps); without it a not-yet-observed
    // child is skipped exactly as before.
    // hold-v2 P1 source loss: a hookless child whose native source cannot be read now (its row known once and the
    // read failing, or neither its row nor its DB ever readable) holds the tree and is reported (childSourceUnknown)
    // so the watch serves Unknown, never Working on a stale fact or Done on no fact; a later readable read lifts it.
    const childSummaries = options.childSummaries instanceof Map ? options.childSummaries : null;
    let hooklessHeld = false, hooklessCapped = false, childSourceUnknown = false;
    for (const id of subAgentIds) {
      const sig = getConversationSignals(id, scopeRef);
      if (!sig.present) {
        // Only with the live summaries source (the signal replay records none, so its recorded grades are unchanged).
        if (!childSummaries) continue;
        const summary = childSummaries.get(normalizeSessionId(id)) || null;
        const db = dbSigFor(id);
        const dbPresent = !!db?.present;
        const blocking = dbPresent ? (Number.isFinite(db.blockingNonTerminalCount) ? db.blockingNonTerminalCount : Number(db.nonTerminalCount) || 0) : 0;
        const dbChange = dbPresent && Number.isFinite(db.lastChangeMs) ? db.lastChangeMs : 0;
        // A row known once is used with its LAST KNOWN state across a failed read (stale), its cap clock unchanged.
        if (summary && (summary.available === true || summary.stale === true) && typeof summary.status === 'string') {
          // Terminal: fully idle, or killed (a killed child holds nothing: review fix).
          if ((summary.idle === true || summary.killed === true) && blocking === 0) continue;
          const progressMs = Math.max(dbChange, Number.isFinite(summary.changed_ms) ? summary.changed_ms : 0);
          // hold-v2 P1: a child not natively terminal holds whatever its age; a stale row (its read now failing) is a
          // source loss: held, and Unknown.
          if (holdV2 && summary.available !== true && !dbPresent) { childSourceUnknown = true; hooklessHeld = true; }
          else if (holdV2 || (progressMs > 0 && nowMs - progressMs < inflightMaxMs)) { treeBusyUntilMs = Math.max(treeBusyUntilMs, nowMs); hooklessHeld = true; }
          else hooklessCapped = true;
        } else if (dbPresent) {
          if (blocking > 0 && (holdV2 || (dbChange > 0 && nowMs - dbChange < inflightMaxMs))) { treeBusyUntilMs = Math.max(treeBusyUntilMs, nowMs); hooklessHeld = true; }
          else if (dbChange > 0) treeBusyUntilMs = Math.max(treeBusyUntilMs, dbChange + AGY_DB_STATUS_STABILITY_MS);
        } else if (holdV2) {
          // hold-v2 P1: neither its row nor its DB readable: no native fact either way, so held and Unknown.
          childSourceUnknown = true; hooklessHeld = true;
        }
        continue;
      }
      treeBusyUntilMs = Math.max(treeBusyUntilMs, conversationBusyUntil(sig, graceMs, nowMs, inflightMaxMs, dbSigFor(id), { holdPolicy }));
      scheduledWakeupMs = Math.max(scheduledWakeupMs, sig.scheduledWakeupMs || 0);
      childScheduledWakeupMs = Math.max(childScheduledWakeupMs, sig.scheduledWakeupMs || 0);
      if (sig.questionPending || sig.permissionPending) anyPending = true;
    }
    // hold-v2 P3: the root's own wake-up does not extend the quiet window (its stop hold covers it).
    if (holdV2) scheduledWakeupMs = childScheduledWakeupMs;
    // knownBusyUntilMs: the tree's busy-until from readable sources only (an unreadable child holds through
    // treeBusyUntilMs and decides Unknown only when nothing readable keeps the tree busy).
    const knownBusyUntilMs = treeBusyUntilMs;
    if (childSourceUnknown) treeBusyUntilMs = Math.max(treeBusyUntilMs, nowMs);
    return { treeBusyUntilMs, knownBusyUntilMs, scheduledWakeupMs, anyPending, hooklessHeld, hooklessCapped, childSourceUnknown };
  }

  // True when the watched cascade is NOT yet quiescent (recent/in-flight activity, or a pending
  // gate). Lets the transcript-done channel hold off until the tree settles.
  function cascadeHasRecentActivity(ideTracking, options = {}) {
    return cascadeActivityState(ideTracking, options).active;
  }

  // cascadeHasRecentActivity's decision plus hold-v2's child source loss: childSourceUnknown is true when a
  // hookless child's native source is unreadable (aggregateCascadeSignals) and nothing readable keeps the tree
  // busy, so the held watch is Unknown rather than Working (lib/gemini_poller_deps.js agy_child_source_state).
  function cascadeActivityState(ideTracking, options = {}) {
    const none = { active: false, childSourceUnknown: false };
    if (!ideTracking || (ideTracking.provider !== 'gemini' && ideTracking.provider !== 'gemini_cli')) return none;
    const subAgentIds = Array.isArray(options.subAgentIds) ? options.subAgentIds : [];
    if (!subAgentIds.length) return none; // no cascade → nothing extra to gate on
    const nowMs = options.nowMs ?? Date.now();
    const parentSnap = snapshotsMatchingRun(ideTracking)[0] || null;
    const { treeBusyUntilMs, knownBusyUntilMs, scheduledWakeupMs, anyPending, childSourceUnknown } = aggregateCascadeSignals(
      parentSnap,
      subAgentIds,
      DEFAULT_TREE_INFLIGHT_GRACE_MS,
      { nowMs, inflightMaxMs: options.inflightMaxMs, dbStatusByConv: options.dbStatusByConv, scopeRef: ideTracking,
        childSummaries: options.childSummaries, holdPolicy: options.holdPolicy }
    );
    if (anyPending) return { active: true, childSourceUnknown: false };
    const quiescenceMs = options.quiescenceMs ?? DEFAULT_QUIESCENCE_MS;
    const busy = (untilMs) => { const lastMs = Math.max(untilMs, scheduledWakeupMs); return lastMs > 0 && nowMs - lastMs < quiescenceMs; };
    return { active: busy(treeBusyUntilMs), childSourceUnknown: childSourceUnknown === true && !busy(knownBusyUntilMs) };
  }

  // hold-v2 stop hold of a watch's own conversation (agyStopPending), for the Done paths that do not run through the
  // idle-quiescence hint: the primary fully idle Stop (a daemon background command left RUNNING), the hook push path
  // and the transcript channel. null under any other policy, or when nothing is pending after the turn's Stop.
  function agyStopHoldForTracking(ideTracking, options = {}) {
    if (!isAgyHoldV2(options.holdPolicy)) return null;
    if (!ideTracking || (ideTracking.provider !== 'gemini' && ideTracking.provider !== 'gemini_cli')) return null;
    const snap = snapshotsMatchingRun(ideTracking)[0] || null;
    if (!snap) return null;
    const dbMap = options.dbStatusByConv instanceof Map ? options.dbStatusByConv : null;
    return agyStopPending(conversationSignalsFromSnap(snap), dbMap ? dbMap.get(normalizeSessionId(snap.session_id)) || null : null,
      Number.isFinite(options.nowMs) ? options.nowMs : Date.now());
  }

  // True while a sub-agent that emits no hooks is natively still running (its summaries row or DB step vector,
  // aggregateCascadeSignals): the hook push path's own fully-idle parent Stop must not complete the watch then.
  function hooklessChildrenHold(ideTracking, options = {}) {
    if (!ideTracking || !(options.childSummaries instanceof Map)) return false;
    const subAgentIds = Array.isArray(options.subAgentIds) ? options.subAgentIds : [];
    if (!subAgentIds.length) return false;
    const parentSnap = snapshotsMatchingRun(ideTracking)[0] || null;
    return aggregateCascadeSignals(parentSnap, subAgentIds, DEFAULT_TREE_INFLIGHT_GRACE_MS, { nowMs: options.nowMs ?? Date.now(),
      inflightMaxMs: options.inflightMaxMs, dbStatusByConv: options.dbStatusByConv, scopeRef: ideTracking,
      childSummaries: options.childSummaries, holdPolicy: options.holdPolicy }).hooklessHeld === true;
  }

  function snapshotIsPermissionPending(snap) {
    if (!snap) return false;
    const isLegacyPermission =
      snap.event_name === 'Notification' && snap.notification_type === 'ToolPermission';
    const isPermission = isLegacyPermission || snap.permission_pending === true;
    if (!isPermission) return false;
    // Permission can arrive after a partial Stop (generating=false). Still needs input.
    if (snap.cancel_hint || snap.completion_hint) return false;
    return true;
  }

  function snapshotMatchesTrackingOrSubAgent(snap, ideTracking, options = {}) {
    const wantedSession = normalizeSessionId(ideTracking.session_id);
    const wantedTranscript = normalizeTranscriptPath(ideTracking.transcript_path);
    const snapSession = normalizeSessionId(snap.session_id);
    if (wantedSession && snapSession && wantedSession === snapSession) return true;
    if (
      wantedTranscript &&
      snap.transcript_path &&
      wantedTranscript === normalizeTranscriptPath(snap.transcript_path)
    ) {
      return true;
    }
    const subAgentIds = new Set(
      (Array.isArray(options.subAgentIds) ? options.subAgentIds : [])
        .map((id) => normalizeSessionId(id))
        .filter(Boolean)
    );
    return !!(snapSession && subAgentIds.has(snapSession));
  }

  function getPermissionPendingHintForTracking(ideTracking, options = {}) {
    if (!ideTracking || (ideTracking.provider !== 'gemini' && ideTracking.provider !== 'gemini_cli')) return null;
    prune();
    const linkedAtMs = Date.parse(ideTracking.linked_at || '') || 0;

    for (const snap of bySessionId.values()) {
      if (!snapshotIsPermissionPending(snap)) continue;
      if (linkedAtMs && (Date.parse(snap.updated_at || '') || 0) <= linkedAtMs) continue;
      if (!snapshotHostMatchesTracking(snap, ideTracking)) continue;
      if (snapshotMatchesTrackingOrSubAgent(snap, ideTracking, options)) return snap;
    }
    return null;
  }

  function getQuestionPendingHintForTracking(ideTracking, options = {}) {
    if (!ideTracking || (ideTracking.provider !== 'gemini' && ideTracking.provider !== 'gemini_cli')) return null;
    prune();
    const linkedAtMs = Date.parse(ideTracking.linked_at || '') || 0;

    for (const snap of bySessionId.values()) {
      if (!snap.question_pending) continue;
      if (linkedAtMs && (Date.parse(snap.updated_at || '') || 0) <= linkedAtMs) continue;
      if (!snapshotHostMatchesTracking(snap, ideTracking)) continue;
      if (snapshotMatchesTrackingOrSubAgent(snap, ideTracking, options)) return snap;
    }
    return null;
  }

  // Every gate of the watched tree still waiting on the user (permission or question), oldest first: the same records
  // and link floor as the two pending hints above. A gate's age is its own first native statement (the gated tool's
  // PreToolUse, else the record that opened it). Used to hand a held agy-cli pause to the gate actually pending.
  function pendingGatesForTracking(ideTracking, options = {}) {
    if (!ideTracking || (ideTracking.provider !== 'gemini' && ideTracking.provider !== 'gemini_cli')) return [];
    prune();
    const linkedAtMs = Date.parse(ideTracking.linked_at || '') || 0;
    const out = [];
    for (const snap of bySessionId.values()) {
      const gate = snapshotIsPermissionPending(snap) ? 'permission' : snap.question_pending ? 'question' : '';
      if (!gate) continue;
      if (linkedAtMs && (Date.parse(snap.updated_at || '') || 0) <= linkedAtMs) continue;
      if (!snapshotHostMatchesTracking(snap, ideTracking) || !snapshotMatchesTrackingOrSubAgent(snap, ideTracking, options)) continue;
      const times = [snap.agy_pending_pre_tool_at, snap.agy_inflight_tool_at, snap.updated_at].map((v) => Date.parse(v || '')).filter(Number.isFinite);
      out.push({ gate, snap, opened_ms: Math.min(...times) });
    }
    return out.sort((a, b) => a.opened_ms - b.opened_ms);
  }

  function getGateResolutionHintForTracking(ideTracking, options = {}) {
    if (!ideTracking || (ideTracking.provider !== 'gemini' && ideTracking.provider !== 'gemini_cli')) return null;
    const gate = options.gate === 'question' ? 'question' : options.gate === 'permission' ? 'permission' : '';
    if (!gate) return null;
    prune();
    const linkedAtMs = Date.parse(ideTracking.linked_at || '') || 0;
    const pausedAtMs = Number.isFinite(options.pausedAtMs)
      ? options.pausedAtMs
      : Date.parse(options.pausedAt || '') || 0;
    const field = gate === 'question' ? 'question_resolved_at' : 'permission_resolved_at';
    const pendingField = gate === 'question' ? 'question_pending' : 'permission_pending';
    const gateSessionId = normalizeSessionId(options.gateSessionId || '');

    const matches = [];
    for (const snap of bySessionId.values()) {
      const resolvedMs = Date.parse(snap[field] || '') || 0;
      if (!resolvedMs) continue;
      if (pausedAtMs && resolvedMs <= pausedAtMs) continue;
      if (linkedAtMs && resolvedMs <= linkedAtMs) continue;
      if (snap[pendingField]) continue;
      if (!snapshotHostMatchesTracking(snap, ideTracking)) continue;
      if (!snapshotMatchesTrackingOrSubAgent(snap, ideTracking, options)) continue;
      if (gateSessionId && normalizeSessionId(snap.session_id) !== gateSessionId) continue;
      matches.push({ snap, resolvedMs });
    }
    matches.sort((a, b) => b.resolvedMs - a.resolvedMs);
    return matches[0]?.snap || null;
  }

  // All cancel_hint snapshots matching this tracking (session / transcript / sub-agent), in store
  // order, WITHOUT the confirmation-window age filter — callers split on the age themselves
  // (getCancelHintForTracking = confirmed; hasUnconfirmedCancelForTracking = still in-window).
  function cancelSnapshotsForTracking(ideTracking, options = {}) {
    if (!ideTracking || (ideTracking.provider !== 'gemini' && ideTracking.provider !== 'gemini_cli')) return [];
    prune();
    const wantedSession = normalizeSessionId(ideTracking.session_id);
    const wantedTranscript = normalizeTranscriptPath(ideTracking.transcript_path);
    const linkedAtMs = Date.parse(ideTracking.linked_at || '') || 0;
    // Cancelling a sub-agent tears down the whole run, but the cancel snapshot carries the
    // child's conversationId, not the tracked parent's — so map the parent's spawned children
    // here too (mirrors the permission/question/gate hints, which already thread subAgentIds).
    const subAgentIds = new Set(
      (Array.isArray(options.subAgentIds) ? options.subAgentIds : [])
        .map((id) => normalizeSessionId(id))
        .filter(Boolean)
    );
    const matches = [];
    for (const snap of bySessionId.values()) {
      if (!snap.cancel_hint) continue;
      if (linkedAtMs && (Date.parse(snap.updated_at || '') || 0) <= linkedAtMs) continue;
      if (!snapshotHostMatchesTracking(snap, ideTracking)) continue;
      const sessionMatch =
        wantedSession && snap.session_id && wantedSession === normalizeSessionId(snap.session_id);
      const transcriptMatch =
        wantedTranscript &&
        snap.transcript_path &&
        wantedTranscript === normalizeTranscriptPath(snap.transcript_path);
      const subAgentMatch =
        subAgentIds.size && snap.session_id && subAgentIds.has(normalizeSessionId(snap.session_id));
      if (options.childOnly ? subAgentMatch && !sessionMatch : sessionMatch || transcriptMatch || subAgentMatch) matches.push(snap);
    }
    return matches;
  }

  function getCancelHintForTracking(ideTracking, options = {}) {
    const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
    const requestedConfirmMs = Number(options.cancelConfirmMs);
    // A caller may lengthen (never shorten) the normal confirmation window for a proven UI handoff
    // shape such as entering an exact pending child conversation.
    const effectiveCancelConfirmMs = Number.isFinite(requestedConfirmMs)
      ? Math.max(cancelConfirmMs, requestedConfirmMs)
      : cancelConfirmMs;
    for (const snap of cancelSnapshotsForTracking(ideTracking, options)) {
      // Agy can suspend the PARENT with USER_CANCELED while a known child continues the same
      // cascade. WB-P01 captured the child killing one of its own background tasks: the parent
      // Stop landed first, then the child resumed at PreInvocation/PreToolUse 484ms later and
      // worked for another 64s. The parent has no same-conversation resume hook during that gap,
      // so its cancel marker otherwise survives the normal confirmation window and false-clears.
      //
      // Suppress only a cancel owned by the tracked parent, and only when a known descendant has
      // a genuine fresh-generation timestamp AFTER that cancel on the same host. A child-owned
      // cancel remains actionable (the existing child-cancel path tears down the parent watch),
      // and child activity that predates the parent cancel proves nothing.
      const wantedSession = normalizeSessionId(ideTracking.session_id);
      const snapSession = normalizeSessionId(snap.session_id);
      const cancelAtMs = Date.parse(snap.cancel_hint_at || snap.updated_at || '') || 0;
      const subAgentIds = new Set(
        (Array.isArray(options.subAgentIds) ? options.subAgentIds : [])
          .map((id) => normalizeSessionId(id))
          .filter(Boolean)
      );
      const descendantResumed =
        !!cancelAtMs &&
        !!wantedSession &&
        snapSession === wantedSession &&
        [...bySessionId.values()].some((childSnap) => {
          const childSession = normalizeSessionId(childSnap?.session_id);
          if (!childSession || !subAgentIds.has(childSession)) return false;
          if (!snapshotHostMatchesTracking(childSnap, ideTracking)) return false;
          const freshAtMs = Date.parse(childSnap.agy_last_fresh_generation_at || '') || 0;
          return freshAtMs > cancelAtMs;
        });
      if (descendantResumed) continue;

      // Suspend/reschedule guard (agy-app background-checkin false-cancel, 2026-07-06): the
      // app's wakeup mechanism terminates the CURRENT turn with USER_CANCELED and immediately
      // resumes (fresh PreInvocation observed 93–500ms later). A real user cancel has no
      // instant self-resume, so a cancel is only surfaced once it has survived a short
      // confirmation window; the self-resume clears cancel_hint inside it and the false cancel
      // never exists. Costs real cancels ~1.5s of latency (within every cancel budget).
      if (cancelAtMs && nowMs - cancelAtMs < effectiveCancelConfirmMs) continue;
      return snap;
    }
    return null;
  }

  // True while a matching USER_CANCELED Stop is still INSIDE the confirmation window — the
  // authoritative classification (cancelled vs wakeup-suspend) is pending. The watch's SECONDARY
  // done channels (idle-quiescence backup, transcript-done) consult this so they cannot race a
  // real cancel to a `done` clear: over ssh the Channel-B terminal reads (remote transcript / DB)
  // land ~0.5–1.5s after cancel while the tunneled Stop is still confirming, which graded a real
  // cancel as done (GAP-AGY-SSH-CANCEL, round 3). The PRIMARY done is unaffected — a terminal
  // fullyIdle Stop clears cancel_hint at ingest, so the two can never be pending together.
  function hasUnconfirmedCancelForTracking(ideTracking, options = {}) {
    const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
    for (const snap of cancelSnapshotsForTracking(ideTracking, options)) {
      const cancelAtMs = Date.parse(snap.cancel_hint_at || snap.updated_at || '') || 0;
      if (cancelAtMs && nowMs - cancelAtMs < cancelConfirmMs) return true;
    }
    return false;
  }

  // hold-v2 P1 (a child that has not reached its native terminal holds the parent Working; once it has, nothing
  // holds): true when the watched tree has natively ended although the root's last Stop was partial. On agy-cli
  // 1.5.14 the root's Stop says fullyIdle:false whenever a sub-agent is still running at it (parent-early-done
  // run-03, ordered-or-multi-round-children runs 01/02/04), and the parent is woken for another turn only by a
  // child's send_message hand-back (its PreInvocation follows the PostToolUse; every sub-agent capture of
  // 2026-11-24), never by a child's own fully idle Stop. So the tree has ended, with nothing about to wake the
  // parent, when all of these hold:
  //   - the root's latest Stop is a NO_TOOL_CALL partial and its turn has stopped (no fresh or open generation since);
  //   - the root's own step DB, read after that Stop, has no blocking step;
  //   - every admitted child has a hook snapshot whose latest Stop is fully idle with no fresh generation since, no
  //     open gate or in-flight tool, and its own step DB, read after that Stop, has no blocking step (its native
  //     terminal);
  //   - every child handed back (send_message) in its latest turn (after that turn's invocation-0 start, before its
  //     fully idle Stop; an earlier turn's delivered hand-back does not count), and that hand-back came before the
  //     root's latest fresh generation (it reached a parent turn, so no wake for it is pending);
  //   - some child reached its terminal after the root's partial Stop (what that partial Stop was waiting on).
  // Anything else (a hookless child, an unreadable DB, a child that never handed back, a hand-back not yet taken
  // up) is not decided here: the existing quiet window applies, as before. The root's own background work and
  // wake-up still hold through agyStopPending.
  function agyTreeNativelyFinished(rootSnap, subAgentIds, options = {}) {
    if (!rootSnap || !Array.isArray(subAgentIds) || !subAgentIds.length) return false;
    const root = conversationSignalsFromSnap(rootSnap);
    const partialStopMs = Date.parse(rootSnap.agy_last_partial_stop_at || '') || 0;
    if (!partialStopMs || root.lastStopMs !== partialStopMs || !agyTurnStoppedForHold(root)) return false;
    if (root.questionPending || root.permissionPending) return false;
    const dbMap = options.dbStatusByConv instanceof Map ? options.dbStatusByConv : null;
    // Read with no blocking step, by a read made at or after that conversation's Stop (order on one clock: the live
    // tracker stamps checkedAtMs on each pass; the replay tracker reads the recording at the decision instant).
    const dbClear = (id, stopMs) => {
      const sig = dbMap ? dbMap.get(normalizeSessionId(id)) || null : null;
      if (!sig?.present || sig.stale || agyDbBlockingCount(sig) !== 0) return false;
      return !Number.isFinite(sig.checkedAtMs) || sig.checkedAtMs >= stopMs;
    };
    if (!dbClear(rootSnap.session_id, partialStopMs)) return false;
    let endedAfterPartial = false;
    for (const id of subAgentIds) {
      const sig = getConversationSignals(id, options.scopeRef || rootSnap);
      if (!sig.present || !(sig.fullyIdleMs > 0) || sig.lastStopMs !== sig.fullyIdleMs) return false;
      if ((sig.lastFreshGenMs || 0) > sig.fullyIdleMs || sig.openGenerationSinceMs > 0) return false;
      if (sig.questionPending || sig.permissionPending || sig.inflightToolCall) return false;
      if (!dbClear(id, sig.fullyIdleMs)) return false;
      // The hand-back of its LATEST turn (after that turn began, before its fully idle Stop), taken up by a parent turn.
      if (!(sig.wakeMs > 0) || !(sig.reportMs > sig.wakeMs) || !(sig.reportMs < sig.fullyIdleMs)
        || !(sig.reportMs < (root.lastFreshGenMs || 0))) return false;
      if (sig.fullyIdleMs > partialStopMs) endedAfterPartial = true;
    }
    return endedAfterPartial;
  }

  function getAgyTranscriptIdleCompletionHintForTracking(ideTracking, options = {}) {
    if (!ideTracking || (ideTracking.provider !== 'gemini' && ideTracking.provider !== 'gemini_cli')) return null;
    const transcriptPath = normalizeTranscriptPath(ideTracking.transcript_path);
    if (!isAntigravityTranscriptPath(transcriptPath)) return null;

    const matches = snapshotsMatchingRun(ideTracking);
    const snap = matches[0];
    if (!snap) return null;

    const partialStopAtMs = Date.parse(snap.agy_last_partial_stop_at || '') || 0;
    if (!partialStopAtMs) return null;

    const linkedAtMs = Date.parse(ideTracking.linked_at || '') || 0;
    if (linkedAtMs && partialStopAtMs <= linkedAtMs) return null;

    const inflightToolCall = snap.agy_inflight_tool_step != null;
    const inflightSinceMs = Date.parse(snap.agy_inflight_tool_at || '') || 0;

    // Cascade-wide quiescence: how long the WHOLE tree (parent + every sub-agent) is busy until —
    // last activity, scheduled wakeups, a grace for any sub-agent mid-step, and an in-flight hold
    // for any sub-agent whose latest tool call has not returned — so the clear only fires once
    // everything has gone quiet (not just the parent, which goes quiet while waiting on a
    // sub-agent, and not during a sub-agent's silent in-flight tool gap).
    const subAgentIds = Array.isArray(options.subAgentIds) ? options.subAgentIds : [];
    const holdV2 = isAgyHoldV2(options.holdPolicy);
    const { treeBusyUntilMs, scheduledWakeupMs, anyPending, hooklessCapped } = aggregateCascadeSignals(snap, subAgentIds, DEFAULT_TREE_INFLIGHT_GRACE_MS, {
      scopeRef: ideTracking,
      nowMs: options.nowMs,
      inflightMaxMs: options.inflightMaxMs,
      dbStatusByConv: options.dbStatusByConv,
      childSummaries: options.childSummaries,
      holdPolicy: options.holdPolicy,
    });

    // hold-v2 P1: once the tree has natively ended (agyTreeNativelyFinished) nothing holds, so no quiet window. The wake
    // rule it rests on is the agy-cli's (its own captures); the app and its hub keep the window until theirs show it.
    const cliRoute = ideTracking.provider === 'gemini_cli' || /(?:^|[\\/])antigravity-cli[\\/]/.test(transcriptPath);
    const treeEnded = holdV2 && cliRoute && !anyPending && agyTreeNativelyFinished(snap, subAgentIds, {
      scopeRef: ideTracking, dbStatusByConv: options.dbStatusByConv });
    const hint = evaluateAgyTranscriptIdleCompletion({
      partialStopAtMs,
      treeLastActivityMs: treeBusyUntilMs,
      scheduledWakeupAtMs: scheduledWakeupMs,
      // hold-v2: the root's in-flight tool holds through conversationBusyUntil (uncapped while its turn is
      // unfinished, with the DB's lost-PostToolUse release; background once the turn stopped), never here.
      inflightToolCall: holdV2 ? false : inflightToolCall,
      inflightSinceMs,
      questionPending: anyPending,
      permissionPending: false,
      nowMs: options.nowMs ?? Date.now(),
      quiescenceMs: treeEnded ? 0 : options.quiescenceMs,
      inflightMaxMs: options.inflightMaxMs,
    });
    if (!hint) return null;
    // hold-v2 P2/P3: the turn stopped with background work or its own wake-up pending: Working until
    // AGY_STOP_HOLD_MS after the Stop, then Done (basis stop-hold) beside the census / native_schedules.
    const stopPending = holdV2
      ? agyStopPending(conversationSignalsFromSnap(snap), options.dbStatusByConv instanceof Map
        ? options.dbStatusByConv.get(normalizeSessionId(snap.session_id)) || null : null, options.nowMs ?? Date.now())
      : null;
    if (stopPending?.holding) return null;

    // What this Done rests on (lib/agy_done_basis.js), judged from the same decision-time inputs:
    // a blocking DB step anywhere in the tree, or an in-flight tool the DB did not release, can only
    // have stopped holding because the in-flight cap expired — an accepted early Done while that work
    // may still run. Genuine idleness needs the conversation's own DB read with nothing blocking.
    const dbMap = options.dbStatusByConv instanceof Map ? options.dbStatusByConv : null;
    const blockingOf = (id) => {
      const sig = dbMap ? dbMap.get(normalizeSessionId(id)) || null : null;
      if (!sig || !sig.present) return null;
      return Number.isFinite(sig.blockingNonTerminalCount) ? sig.blockingNonTerminalCount : Number(sig.nonTerminalCount) || 0;
    };
    const parentBlocking = blockingOf(snap.session_id);
    // A generation still open at the decision can only have stopped holding because the in-flight
    // cap expired on it (conversationBusyUntil), whatever the DB says.
    const parentOpenGeneration = !!snap.agy_open_generation_at;
    const childSigs = subAgentIds.map((id) => ({ id, sig: getConversationSignals(id, ideTracking) }));
    // R10-2: a sub-agent generation counts against this Done only if it belongs to the parent's CURRENT
    // turn. A child that ended turn 1 on its dangling after-send_message PreInvocation otherwise labelled
    // turn 2's Done 8 minutes later hook-only (or inflight-cap, for a held shape), with no time limit.
    const decisionMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
    const generationCapMs = Number.isFinite(options.inflightMaxMs) && options.inflightMaxMs > 0
      ? options.inflightMaxMs : DEFAULT_INFLIGHT_MAX_MS;
    const lastFullyIdleMs = Date.parse(snap.agy_last_fully_idle_at || '') || 0;
    const parentTurnStartMs = Math.max(linkedAtMs || 0, lastFullyIdleMs);
    // An unheld (after-report) generation belongs to the turn when it opened at or after the link/re-arm
    // instant and the parent's last fully-idle Stop. "At" includes the generation whose own header re-armed
    // the watch (replay stamps linked_at at that hook's instant; the live re-arm stamps it while handling
    // that hook, AGY_REARM_LINK_SKEW_MS at most later).
    const childGenerationInTurn = (sig) => !!sig.present && sig.openGenerationSinceMs > 0
      && sig.openGenerationSinceMs >= parentTurnStartMs - (linkedAtMs >= lastFullyIdleMs ? AGY_REARM_LINK_SKEW_MS : 0);
    // R11-4: a HELD generation (conversationBusyUntil) stops holding only at its cap, so it is the cap at
    // this Done whenever it could still hold in this turn: its cap expiry (open + cap) is after the
    // turn's start. The strict "opened after the link/re-arm" test dropped the very generation whose
    // header re-armed a cleared watch (R11 childrearm.js: the parent then partial-Stops and the Done at
    // the 5-minute cap read idle-quiescence-db-verified instead of inflight-cap, so final text was served
    // and background jobs were demoted as if idle). The turn starts at the latest of the link/re-arm
    // instant, the parent's last fully-idle Stop and its first fresh generation after that Stop
    // (agy_turn_opened_at), so a turn-1 generation whose cap ran out between turns still does not count.
    const turnOpenedMs = Date.parse(snap.agy_turn_opened_at || '') || 0;
    const heldTurnStartMs = Math.max(parentTurnStartMs, turnOpenedMs > lastFullyIdleMs ? turnOpenedMs : 0);
    const heldGenerationInTurn = (sig) => !!sig.present && sig.openGenerationSinceMs > 0 && !sig.openGenerationAfterReport
      && sig.openGenerationSinceMs + generationCapMs > heldTurnStartMs;
    // A held generation still open at the decision is the cap whatever its age (no time bound here).
    const capped = hooklessCapped || (parentBlocking || 0) > 0 || (inflightToolCall && parentBlocking !== 0) || parentOpenGeneration
      || childSigs.some(({ id, sig }) => {
        const childBlocking = blockingOf(id);
        if ((childBlocking || 0) > 0) return true;
        if (heldGenerationInTurn(sig)) return true;
        return !!sig.present && !!sig.inflightToolCall && childBlocking !== 0;
      });
    // A sub-agent generation still open after its send_message report is not held (the recorded
    // dangling end shape), so it can be open at the decision without the cap: the step DB cannot
    // confirm it (the model writes no step while it thinks), so the Done is not an idle basis. It can
    // still be thinking only while younger than the in-flight cap (R10-2).
    const childUnconfirmedGeneration = childSigs.some(({ sig }) => childGenerationInTurn(sig)
      && decisionMs - sig.openGenerationSinceMs < generationCapMs);
    // hold-v2 caps nothing: what still runs at its Done is the stop hold's background work.
    const agyDoneBasis = holdV2 && stopPending ? 'stop-hold'
      : !holdV2 && capped ? 'inflight-cap'
        : parentBlocking === 0 && !childUnconfirmedGeneration ? 'idle-quiescence-db-verified' : 'idle-quiescence-hook-only';

    return {
      ...hint,
      agy_done_basis: agyDoneBasis,
      session_id: snap.session_id || ideTracking.session_id || '',
      transcript_path: snap.transcript_path || transcriptPath,
      remote_host: snap.remote_host || ideTracking.host || '',
      generating: false,
      completion_hint: true,
    };
  }

  return {
    getToken: () => token,
    getPluginProducerReceiptForTracking: watch => {
      if (!watch || !['gemini','gemini_cli'].includes(watch.provider)) return null;
      const receipt = pluginProducers.get(String(watch.session_id || '').toLowerCase());
      return receiptMatchesWatch(receipt, watch, { home: homeDir || undefined }) ? receipt : null;
    },
    getAgyCliNativeTodoHookHeader: (snapshot,watch) => nativeTodoHeaders.current(snapshot,watch),
    // Historical TODO metadata may be linked after its native hook completed.
    // Actual query/file ownership is re-acquired by the TODO reader, independently
    // of the newer-than-link filter used by lifecycle tracking.
    getAgyCliNativeTodoSnapshotForTracking: watch => {
      prune();
      const matches=[...bySessionId.values()].filter(snapshot => snapshot.session_id===watch?.session_id
        &&snapshotHostMatchesTracking(snapshot,watch)&&nativeTodoHeaders.current(snapshot,watch));
      return matches.length===1?matches[0]:null;
    },
    verifyToken,
    ingestEvent,
    closeAgyQueuedApproval,
    listSnapshots,
    getActiveGenerationForTracking,
    getPickerGenerationHintForRun,
    getCompletionHintForTracking,
    getPermissionPendingHintForTracking,
    getQuestionPendingHintForTracking,
    pendingGatesForTracking,
    getGateResolutionHintForTracking,
    getCancelHintForTracking,
    hasUnconfirmedCancelForTracking,
    getAgyTranscriptIdleCompletionHintForTracking,
    agyStopHoldForTracking,
    hooklessChildrenHold,
    getConversationSignals,
    cascadeHasRecentActivity,
    cascadeActivityState,
    snapshotsMatchingRun,
    prune,
  };
}

// The done→working re-arm trigger set: a fresh generation START under a tracked (or child)
// conversation. Pre* only — agy orders the invocation-wrapper close (PostInvocation, and a
// PostToolUse can trail similarly) AFTER its terminal fullyIdle Stop, and those trailing
// closes also carry generating=true; re-arming on them would flip every correctly-finished
// watch back to working (and, having wiped the completion hint, strand it there). Shared by
// the live server (applyGeminiHookResume) and the signal replay so the two cannot drift.
const GEMINI_FRESH_GENERATION_EVENTS = new Set(['PreInvocation', 'PreToolUse']);
function isGeminiFreshGenerationEvent(eventName) {
  return GEMINI_FRESH_GENERATION_EVENTS.has(String(eventName || '').trim());
}

module.exports = {
  createGeminiHookStore,
  normalizeSessionId,
  normalizeEventName,
  GEMINI_TOOL_PERMISSION_NOTIFICATION_TYPE: 'ToolPermission',
  deriveAgySnapshotFlags,
  isGeminiFreshGenerationEvent,
  AGY_CANCEL_CONFIRM_MS,
};
