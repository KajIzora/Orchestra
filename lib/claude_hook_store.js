const crypto = require('crypto');
const { claudeBackgroundStopPolicy, createClaudeMonitorLaunchTracker, HOLD_POLICY, claudeWakeupHoldDropped } = require('./claude_background_tasks');
const { subagentIdentityFromBody } = require('./live_turn_normalizer');
const { observeClaudeToolUse, permissionToolUseId, matchesClaudeToolDecision, inputHash, bindNativePermissionHistory, nativePermissionHistory } = require('./claude_tool_decision');
const { truncateCleanHumanPromptPreview } = require('./human_prompt_preview');
const { isUserRequestInterruptedPreview } = require('./request_interrupted_preview');
// Rows are bound to ONE machine (local or a named ssh host); see the backward-compat rule there.
const { hostScopeOf, scopedKey, rowsForBinding } = require('./hook_host_scope');
// Shared with the capture-side done_detection state machine (predicate parity): a Stop whose
// session_crons carry a near-future ONE-SHOT wakeup cron (ScheduleWakeup) holds "working" until
// max(fire, stop) + grace instead of the crons-only debounce, and the busy-hold window is TIERED
// by the session's current todo state (TodoWrite or TaskCreate/TaskUpdate;
// todoStateFromTodos/resolveBusyHoldMs). done_detection has no hook-store
// dependency, so this import cannot cycle.
const {
  cronWakeupHoldDeadlineMs,
  todoStateFromTodos,
  resolveBusyHoldMs,
  isTaskNotification,
  classifyClaudePromptOrigin,
  isClaudeTaskNotificationBody,
  claudeTaskNotification,
  DEFAULT_TODO_DONE_HOLD_MS,
  DEFAULT_NO_TODO_HOLD_MS,
} = require('./done_detection');

const VALID_EVENTS = new Set([
  'UserPromptSubmit',
  'SessionStart',
  'Stop',
  'PermissionRequest',
  'ToolDecision', // authenticated native OTel permission acknowledgment, joined to PreToolUse
  'Notification',
  // PostToolUse and PostToolUseFailure are both authoritative closes of their matching permission
  // lifecycle: in either case the user answered the gate and Claude attempted the tool. Once the
  // final outstanding lifecycle closes they provide gate-precise resume activity. Neither fakes done.
  'PostToolUse',
  // PreToolUse / MessageDisplay / PostToolUseFailure are the Phase-2b LIVE-FEED profile adds
  // (lib/signal_registry.js claude hookCatalog.captured). Their real payloads are consumed off the
  // raw hook_event_log tap by lib/live_turn_normalizer.js (tool_start / note / tool_end ok:false);
  // in THIS store the first two advance updated_at while preserving completion/gate state; a
  // PostToolUseFailure closes the attempted tool's gate just like PostToolUse. In particular, a
  // gated tool's PreToolUse and Notification repaint must not look like resume activity while its
  // permission lifecycle is still owned.
  'PreToolUse',
  'MessageDisplay',
  'PostToolUseFailure',
]);
const SNAPSHOT_TTL_MS = 60 * 60 * 1000;
// A "busy" Stop (running background tasks or pending scheduled crons) is held this long
// before flipping the watch to done. If a resume (any UserPromptSubmit — a
// <task-notification>, a cron-fired prompt, or a human message) arrives within the window
// the pending completion is cancelled and the watch stays tracking (no flicker). If it
// arrives after, "done" was already shown and tracking re-arms = a (tolerated) flicker.
// Ordinary idle Stops and needs-input gates ignore this debounce. Known child callbacks
// use the separate short settlement below; no native running/delivery fact is invented.
const DEFAULT_STOP_DEBOUNCE_MS = 15_000;
// Chosen UI callback-settle cap, not a guaranteed native delivery/completion duration.
// Only known child notifications not yet consumed can delay an otherwise idle Stop.
const CHILD_NOTIFICATION_SETTLE_MS = 1000;
function childCallbackSettlePending(snap, nowMs) {
  const at = Date.parse(snap?.completion_callback_at || '');
  return !!snap?.completion_hint && !isPermissionAttentionReason(snap.attention_reason) && !!snap.completion_callback_pending
    && Number.isFinite(at) && nowMs < at + CHILD_NOTIFICATION_SETTLE_MS;
}
// Bounded busy-hold for a Stop that leaves claude-managed background tasks (shells) RUNNING.
// Claude re-invokes the session when such a task finishes, so the agent usually is not really
// done — the task-exit notification is the real completion signal, and the hold exists to keep
// the watch "working" until it arrives. The cap is NOT the clearing mechanism: it is the CRASH /
// ETERNAL-TASK BACKSTOP for the cases where that notification will never come (a dev server that
// never exits, or claude quitting/crashing mid-task — neither surface delivers a bail-out signal
// Orchestra ingests). 30 minutes covers effectively all finite background work (waiter gaps
// observed 50s–96s and 214s/232s; multi-minute builds/tests hold correctly with zero flicker),
// while bounding the stuck-"working" damage of the no-signal cases. Raised from 120s on
// 2026-07-06 (maintainer decision: long finite tools are the common case, eternal servers the
// rare one). Tunable via CLAUDE_BACKGROUND_TASK_HOLD_MS (server.js). Resolution telemetry
// (resumed-vs-cap-expired) is emitted via options.onBusyHoldEvent so the prior can be re-checked
// against production data.
// Running SUB-AGENTS are a different case: they hold indefinitely (completion_subagent_pending) —
// their true final Stop always reports them gone. Crons-only busy Stops keep the short debounce
// (a scheduled future wake-up is not running work) — EXCEPT a near-future ONE-SHOT wakeup cron
// (ScheduleWakeup), which holds until fire + grace via cronWakeupHoldDeadlineMs (2026-07-06
// wakeup-hybrid decision, mirroring codex's heartbeat hold; see done_detection.js).
//
// TIERED since 2026-07-07 by the session's TodoWrite state (the agent's stated remaining work —
// see the rationale + backtest in done_detection.js): unfinished todos keep this full backstop;
// a completed list holds DEFAULT_TODO_DONE_HOLD_MS; no list holds DEFAULT_NO_TODO_HOLD_MS.
// Tunable via CLAUDE_TODO_DONE_HOLD_MS / CLAUDE_NO_TODO_HOLD_MS (server.js).
const DEFAULT_BACKGROUND_TASK_HOLD_MS = 1_800_000;

function normalizeSessionId(id) {
  if (typeof id !== 'string') return '';
  return id.trim();
}

function normalizeTranscriptPath(value) {
  if (typeof value !== 'string') return '';
  return value.trim();
}

function carriedTaskTodos(row) {
  if (!Array.isArray(row?.task_todos)) return [];
  return row.task_todos
    .filter((task) => task && typeof task === 'object' && String(task.id || '').trim())
    .map((task) => ({
      id: String(task.id).trim(),
      status: String(task.status || 'pending').trim().toLowerCase() || 'pending',
    }));
}

function hookMatchesParentTranscript(body, row) {
  const incomingTranscript = normalizeTranscriptPath(body.transcript_path || body.transcriptPath);
  const rowTranscript = normalizeTranscriptPath(row?.transcript_path || '');
  return !incomingTranscript || !rowTranscript || incomingTranscript === rowTranscript;
}

function updatedTaskTodos(previous, toolName, body) {
  const prior = Array.isArray(previous) ? previous : [];
  const tasks = prior.map((task) => ({ ...task }));
  const toolInput = body?.tool_input && typeof body.tool_input === 'object' ? body.tool_input : {};
  const toolResponse = body?.tool_response && typeof body.tool_response === 'object' ? body.tool_response : {};
  if (toolResponse.success === false) return prior;

  let id = '';
  let status = '';
  if (toolName === 'TaskCreate') {
    id = String(toolResponse?.task?.id || toolInput.taskId || toolInput.id || '').trim();
    status = String(toolResponse?.task?.status || toolInput.status || 'pending').trim().toLowerCase();
  } else if (toolName === 'TaskUpdate') {
    id = String(toolInput.taskId || toolInput.id || toolResponse.taskId || '').trim();
    status = String(toolInput.status || toolResponse?.statusChange?.to || toolResponse.status || '').trim().toLowerCase();
  }
  if (!id) return prior;

  const index = tasks.findIndex((task) => task.id === id);
  // TaskUpdate reports deletion as successful data, not PostToolUseFailure.
  // Unseen/repeated deletion changes no captured list or prior TodoWrite state.
  if (toolName === 'TaskUpdate' && toolResponse.success === true
    && toolResponse.statusChange?.to === 'deleted') {
    if (index < 0) return prior;
    tasks.splice(index, 1);
    return tasks;
  }
  if (index < 0) {
    // A TaskUpdate without a captured TaskCreate still proves that one structured task exists.
    // Unknown/missing status stays unfinished rather than manufacturing a completed list.
    tasks.push({ id, status: status || 'pending' });
  } else if (status) {
    tasks[index].status = status;
  }
  return tasks;
}

function normalizePromptPreview(input) {
  return truncateCleanHumanPromptPreview(input, 10);
}

/** Canonical hook event name from Claude Code JSON (mixed key/casing styles). */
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

function notificationType(body) {
  const t =
    (typeof body.notification_type === 'string' && body.notification_type.trim()) ||
    (typeof body.notificationType === 'string' && body.notificationType.trim()) ||
    '';
  return t.toLowerCase();
}

function isPermissionPromptNotification(body) {
  return notificationType(body) === 'permission_prompt';
}

function isPermissionCompletionEvent(eventName, body) {
  if (eventName === 'PermissionRequest') return true;
  if (eventName === 'Notification') return isPermissionPromptNotification(body);
  return false;
}

// The attention_reason values a permission/question gate hint carries (set by attentionReasonFromEvent).
function isPermissionAttentionReason(reason) {
  return reason === 'permission_request' || reason === 'permission_prompt';
}

function permissionGateIdentity(body, fallback = 'notification') {
  const agentId = String(body?.agent_id || '').trim();
  const toolName = String(body?.tool_name || '').trim();
  if (agentId || toolName) return `${agentId || 'parent'}:${toolName || 'unknown'}`;
  return fallback;
}

function carriedPermissionGates(row) {
  return Array.isArray(row?.permission_gates)
    ? row.permission_gates.filter((gate) => gate && typeof gate === 'object').map((gate) => ({ ...gate }))
    : [];
}

function permissionGateRequiresPostToolUse(gate) {
  // Unknown/older structured rows fail closed. Only a gate explicitly classified as legacy may
  // use the transcript/new-prompt/Stop compatibility path.
  return gate?.requires_post_tool_use !== false;
}

function pendingSessionCrons(body) {
  return Array.isArray(body?.session_crons) ? body.session_crons.filter(Boolean) : [];
}

function hasPendingSessionCrons(body) {
  return pendingSessionCrons(body).length > 0;
}

function runningBackgroundTasks(body) {
  if (!Array.isArray(body?.background_tasks)) return [];
  return body.background_tasks.filter((t) => t && String(t.status || '').toLowerCase() === 'running');
}

// A backgrounded Task/Agent shows up in the Stop body's background_tasks as {type:'subagent',
// status:'running'}. This is the RELIABLE cascade signal — unlike the SubagentStart/SubagentStop
// hooks, which fire asymmetrically (orphan Stops with no matching Start, Stop counts often 2x
// Start counts), so counting them can't tell when the cascade is truly quiet. The Stop body is
// authoritative: the true final Stop always reports no running sub-agent.
// K10's promptSuggestions forks first appear AFTER this Stop and propose tools the SDK never
// executes. Do not invent a pending roster from late child IDs or hold every idle Stop for them.
// A raw PreToolUse alone cannot identify that fork; retrospective suggestion proof belongs to
// false_clear.js, while this store preserves the native Stop's actual running-task declaration.
function isSubagentTask(task) {
  return !!task && String(task.type || '').toLowerCase() === 'subagent';
}

function runningSubagentTasks(body) {
  return runningBackgroundTasks(body).filter(isSubagentTask);
}

function stopHasRunningSubagent(body) {
  return runningSubagentTasks(body).length > 0;
}

// Running claude-managed tasks that are NOT sub-agents (background shells): these get the BOUNDED
// busy-hold (DEFAULT_BACKGROUND_TASK_HOLD_MS), unlike sub-agents (indefinite hold) and unlike
// crons-only busy Stops (short debounce).
function stopHasRunningShellTask(body) {
  return runningBackgroundTasks(body).some((t) => !isSubagentTask(t));
}

function normalizeBackgroundTask(task) {
  return {
    id: typeof task.id === 'string' ? task.id : '',
    type: typeof task.type === 'string' ? task.type : '',
    status: typeof task.status === 'string' ? task.status : '',
    description: typeof task.description === 'string' ? task.description : '',
    command: typeof task.command === 'string' ? task.command : '',
  };
}

function normalizeSessionCron(cron) {
  return {
    id: typeof cron.id === 'string' ? cron.id : '',
    schedule: typeof cron.schedule === 'string' ? cron.schedule : '',
    recurring: typeof cron.recurring === 'boolean' ? cron.recurring : null,
    prompt: typeof cron.prompt === 'string' ? cron.prompt : '',
  };
}

/**
 * A Stop is "idle" (clears to done immediately) only when nothing could resume the agent:
 * no running background tasks and no pending scheduled crons. Otherwise it is "busy" and the
 * completion is held for the debounce window before flipping to done.
 */
function stopIsIdle(body) {
  return runningBackgroundTasks(body).length === 0 && !hasPendingSessionCrons(body);
}

function completionHintFromStop(body) {
  const stopReason = typeof body.stop_reason === 'string' ? body.stop_reason.trim().toLowerCase() : '';
  const finalStatus = typeof body.final_status === 'string' ? body.final_status.trim().toLowerCase() : '';
  if (!stopReason && !finalStatus) return true;
  if (finalStatus && finalStatus !== 'completed') return false;
  return stopReason !== 'error' && stopReason !== 'cancelled';
}

function shouldSetCompletionHint(eventName, body, completeOnPermission) {
  if (eventName === 'Stop') return completionHintFromStop(body);
  if (eventName === 'PermissionRequest') return !!completeOnPermission;
  if (eventName === 'Notification') return !!completeOnPermission && isPermissionPromptNotification(body);
  return false;
}

function attentionReasonFromEvent(eventName, body) {
  if (eventName === 'Stop') return 'stop';
  if (eventName === 'PermissionRequest') return 'permission_request';
  if (eventName === 'Notification' && isPermissionPromptNotification(body)) return 'permission_prompt';
  return '';
}

function readCompleteOnPermissionFromEnv() {
  const v = String(process.env.CLAUDE_HOOK_COMPLETE_ON_PERMISSION || '').trim().toLowerCase();
  if (v === '0' || v === 'false' || v === 'no') return false;
  return true;
}

function createClaudeHookStore(options = {}) {
  const token = options.token || crypto.randomBytes(24).toString('hex');
  const ttlMs = Number.isInteger(options.ttlMs) && options.ttlMs > 0 ? options.ttlMs : SNAPSHOT_TTL_MS;
  const completeOnPermission =
    typeof options.completeOnPermission === 'boolean'
      ? options.completeOnPermission
      : readCompleteOnPermissionFromEnv();
  // Retained for caller compatibility, but crons no longer block completion — a Stop with
  // pending crons is "busy" and clears to done after the debounce (crons are surfaced as
  // backend state for a future "scheduled" view).
  const requireEmptySessionCronsForStop = !!options.requireEmptySessionCronsForStop;
  void requireEmptySessionCronsForStop;
  const stopDebounceMs =
    Number.isInteger(options.stopDebounceMs) && options.stopDebounceMs >= 0
      ? options.stopDebounceMs
      : DEFAULT_STOP_DEBOUNCE_MS;
  const backgroundTaskHoldMs =
    Number.isInteger(options.backgroundTaskHoldMs) && options.backgroundTaskHoldMs >= 0
      ? options.backgroundTaskHoldMs
      : DEFAULT_BACKGROUND_TASK_HOLD_MS;
  const todoDoneHoldMs =
    Number.isInteger(options.todoDoneHoldMs) && options.todoDoneHoldMs >= 0
      ? options.todoDoneHoldMs
      : DEFAULT_TODO_DONE_HOLD_MS;
  const noTodoHoldMs =
    Number.isInteger(options.noTodoHoldMs) && options.noTodoHoldMs >= 0
      ? options.noTodoHoldMs
      : DEFAULT_NO_TODO_HOLD_MS;
  // One-shot wakeup-cron hold overrides (tests); defaults live in done_detection so the
  // production store and the capture-side machine share one implementation. cronFireResolver
  // lets signal_replay supply recording-stamped fire times (claude_cron_fires) instead of
  // wall-clock cron parsing, which is meaningless on the replay's virtual clock.
  const cronWakeupOpts = {
    horizonMs:
      Number.isInteger(options.cronWakeupHorizonMs) && options.cronWakeupHorizonMs >= 0
        ? options.cronWakeupHorizonMs
        : undefined,
    graceMs:
      Number.isInteger(options.cronWakeupGraceMs) && options.cronWakeupGraceMs >= 0
        ? options.cronWakeupGraceMs
        : undefined,
    fireResolver: typeof options.cronFireResolver === 'function' ? options.cronFireResolver : undefined,
  };
  // Hold policy v2 (claude_background_tasks HOLD_POLICY): every non-agent background Stop settles
  // on the ordinary debounce (P2), a parent held for a running sub-agent is never retired by the
  // row TTL (P1), and a watch whose row serves native_schedules gets no wake-up hold (P3; other
  // watches, and reads with no watch, keep it). Other policies keep their original holds so
  // recordings captured under them replay unchanged.
  const holdV2 = options.backgroundPolicy === HOLD_POLICY;
  // Replay passes the recording's own P3 decision (wakeupHoldDropped boolean) in place of the watch test.
  const pluginScheduleStops = new WeakMap();
  function wakeupDropped(snap, watch, nowMs) {
    if (typeof options.wakeupHoldDropped === 'boolean') return holdV2 && options.wakeupHoldDropped;
    if (!holdV2 || watch?.surface !== 'plugin') return claudeWakeupHoldDropped(options.backgroundPolicy, watch);
    const stop = pluginScheduleStops.get(snap);
    try { return !!stop && options.pluginScheduleForStop?.(watch, stop, nowMs) === true; }
    catch { return false; }
  }
  const wakeupHoldDeadlineMs = (snap, hintAtMs, watch, nowMs) => wakeupDropped(snap, watch, nowMs) ? 0
    : cronWakeupHoldDeadlineMs(snap.session_crons, hintAtMs, cronWakeupOptsFor(snap));
  function cronWakeupOptsFor(snap) {
    return cronWakeupOpts;
  }
  // Telemetry hook: called with {resolution:'resumed'|'cap_expired', session_id, elapsed_ms,
  // hold_ms} each time a pending busy-hold resolves. Lets production log how holds actually
  // resolve so the 30-min cap can be tuned against real usage instead of priors.
  const onBusyHoldEvent = typeof options.onBusyHoldEvent === 'function' ? options.onBusyHoldEvent : null;
  const emitBusyHoldEvent = (resolution, snap, nowMs) => {
    if (!onBusyHoldEvent) return;
    const heldSinceMs = Date.parse(snap?.completion_hint_at || snap?.updated_at || '') || 0;
    try {
      onBusyHoldEvent({
        resolution,
        session_id: snap?.session_id || '',
        elapsed_ms: heldSinceMs ? Math.max(0, nowMs - heldSinceMs) : null,
        hold_ms: snap?.completion_busy_hold_ms || backgroundTaskHoldMs,
        todo_state: snap?.todo_state || 'none',
      });
    } catch { /* telemetry must never break tracking */ }
  };
  // Keyed by scopedKey(machine, session_id || transcript_path): equal native ids from two
  // machines are two rows, never one row overwritten by the other.
  const bySessionId = new Map();
  const desktopChildCallbacks = new WeakMap();
  const watchedDesktopCallbacks = new WeakSet();
  const desktop = require('./claude_desktop_cancellation');
  const lastHumanSubmissions = new WeakMap();
  // Native invocation index per machine, so one host's PostToolUse cannot close (or make
  // ambiguous) another host's same-id call.
  const toolUsesByScope = new Map();
  const invocationOrigins=new WeakMap(),closedPermissions=new Map(),historicalResults=new WeakMap();
  const queryOf=b=>{const a=b?.prompt_id,z=b?.promptId;return typeof(a??z)==='string'&&(a??z)&&(!(a&&z)||a===z)?a??z:'';};
  const rootQuery=row=>row?.prompt_origin_query||row?.last_human_prompt_id||'';
  const closedKey=(scope,sid,id)=>JSON.stringify([scope,sid,id]);
  function closedCurrent(r,at){const row=bySessionId.get(r.rowKey);return closedPermissions.get(r.key)===r&&row&&rootQuery(row)===r.rootQuery
    &&row.transcript_path===r.transcript&&row.workspace_path===r.cwd&&r.call.closed&&!r.call.ambiguous
    &&toolUsesFor(r.scope).includes(r.call)&&at>=r.closedAt&&at-r.closedAt<=ttlMs;}
  // Private counterpart evidence; hashes and source owners are never published.
  const rootQuestionOwners = new Map();
  const rootQuestionKey = (scope,sid,id) => JSON.stringify([scope,sid,id]);
  const toolUsesFor = (scope) => {
    let calls = toolUsesByScope.get(scope);
    if (!calls) {
      calls = [];
      toolUsesByScope.set(scope, calls);
    }
    return calls;
  };

  function verifyToken(req) {
    const header = typeof req.get === 'function' ? req.get('x-claude-hook-token') : null;
    const bodyToken = req.body && typeof req.body === 'object' ? req.body.token : undefined;
    const queryToken = req.query && typeof req.query === 'object' ? req.query.token : undefined;
    const t = header || bodyToken || queryToken;
    return typeof t === 'string' && t === token;
  }

  function prune(nowMs = Date.now()) {
    for (const [key, value] of bySessionId.entries()) {
      const ts = Date.parse(value.updated_at || '') || 0;
      // P1 (hold-v2): a Stop still reporting a running sub-agent is a live hold, not a stale row.
      // Hook silence (a child in one long tool call) must not retire it and so release the
      // parent; only a later native Stop, prompt or gate replaces it.
      if (holdV2 && value.completion_hint && value.completion_subagent_pending) continue;
      if (watchedDesktopCallbacks.has(value)) continue;
      if (!ts || nowMs - ts > ttlMs) {
        bySessionId.delete(key);
        for(const [k,r]of closedPermissions)if(r.rowKey===key)closedPermissions.delete(k);
        // The source row was actually retired. Release only its private
        // counterpart records; a still-live outstanding gate keeps its guard.
        for (const [ownerKey,owner] of rootQuestionOwners)
          if (owner.rowKey === key) rootQuestionOwners.delete(ownerKey);
      }
    }
  }

  const monitorLaunches = createClaudeMonitorLaunchTracker({ ttlMs });

  function ingestEvent(body = {}, opts = {}) {
    const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
    const eventName = normalizeEventName(body);
    if (!eventName || !VALID_EVENTS.has(eventName)) {
      return {
        ok: false,
        error:
          'event_name must be one of UserPromptSubmit, SessionStart, Stop, PermissionRequest, Notification, PostToolUse, PreToolUse, MessageDisplay, or PostToolUseFailure',
      };
    }
    if (eventName === 'ToolDecision') {
      prune(nowMs);
      // OTel carries the root SID and invocation ID, not a child ID. Recover the owner only
      // from the unique currently open native gate; unrelated/stale telemetry does nothing.
      // OTel names no machine (a remote export rides the same tunnel), so the gate must be unique
      // across EVERY machine's row for that SID; the same open gate on two hosts is ambiguous.
      const decisionSession = normalizeSessionId(body.session_id);
      const namedScope = Object.hasOwn(body, 'remote_host')||Object.hasOwn(body,'host') ? hostScopeOf(body) : null;
      if(Object.hasOwn(body,'sessionId')&&normalizeSessionId(body.sessionId)!==decisionSession
        ||Object.hasOwn(body,'toolUseId')&&body.toolUseId!==body.tool_use_id
        ||Object.hasOwn(body,'toolName')&&body.toolName!==body.tool_name
        ||Object.hasOwn(body,'remote_host')&&Object.hasOwn(body,'host')&&body.remote_host!==body.host)
        return{ok:true,ignored:'unmatched-tool-decision'};
      const candidates = [];
      for (const row of bySessionId.values()) {
        if (!decisionSession || normalizeSessionId(row.session_id) !== decisionSession) continue;
        if (namedScope !== null && hostScopeOf(row) !== namedScope) continue;
        for (const gate of carriedPermissionGates(row)) {
          if (gate.tool_use_id === body.tool_use_id && gate.tool_name === body.tool_name) {
            candidates.push({ gate, row });
          }
        }
      }
      for(const r of closedPermissions.values())if(r.gate.session_id===decisionSession
        &&(namedScope===null||namedScope===r.scope)&&r.gate.tool_use_id===body.tool_use_id&&r.gate.tool_name===body.tool_name
        &&closedCurrent(r,nowMs))candidates.push({gate:r.gate,row:bySessionId.get(r.rowKey),closed:r});
      const gate = candidates.length === 1 ? candidates[0].gate : null;
      const current = candidates.length === 1 ? candidates[0].row : null;
      const decisionMs = Date.parse(body.decision_at || '');
      const joined = gate && { ...body, ...(gate.agent_id ? { agent_id: gate.agent_id } : {}) };
      if (!gate || ['agent_id', 'agentId', 'subagent_id', 'subagentId'].some(key =>
          Object.hasOwn(body, key) && body[key] !== gate.agent_id)
        || !matchesClaudeToolDecision(gate, joined)
        || !Number.isFinite(decisionMs) || decisionMs < Date.parse(gate.opened_at)
        || decisionMs > nowMs) return { ok: true, ignored: 'unmatched-tool-decision' };
      const closed=candidates[0].closed;
      if(closed&&(closed.accepted||decisionMs>closed.closedAt||new Date(decisionMs).toISOString()!==body.decision_at
        ||(Object.hasOwn(body,'prompt_id')||Object.hasOwn(body,'promptId'))&&queryOf(body)!==closed.query))return{ok:true,ignored:'unmatched-tool-decision'};
      body = { event_name: 'ToolDecision', signal_source: 'claude_code_otel',
        session_id: gate.session_id, tool_use_id: gate.tool_use_id, tool_name: gate.tool_name,
        ...(gate.agent_id ? { agent_id: gate.agent_id } : {}),
        decision: 'accept', source: body.source, decision_at: body.decision_at,
        transcript_path: gate.transcript_path || current.transcript_path || '',
        workspace_path: current.workspace_path || '', remote_host: current.remote_host || '' };
      if(closed){
        body.permission_history_only=true;
        const result={ok:true,snapshot:current,event_body:body,history_only:true},view=JSON.stringify(body);
        const proof=bindNativePermissionHistory(closed.call,body,nowMs,()=>closedCurrent(closed,Date.now())&&JSON.stringify(body)===view);
        if(!proof)return{ok:true,ignored:'unmatched-tool-decision'};closed.accepted=true;historicalResults.set(result,proof);
        return result; // Native history only: no lifecycle, attention or activity is replayed.
      }
    }
    // The machine this event came from. Every row lookup below stays inside it, so a byte-equal
    // session id or transcript path from another host can neither join nor overwrite this row.
    const scope = hostScopeOf(body);
    const toolUses = toolUsesFor(scope);
    let sessionId = normalizeSessionId(body.session_id || body.sessionId);
    let transcriptPath = normalizeTranscriptPath(body.transcript_path || body.transcriptPath);
    const key0 = scopedKey(scope, sessionId || transcriptPath);
    if (!sessionId && !transcriptPath) {
      return { ok: false, error: 'session_id or transcript_path is required' };
    }
    let existing = bySessionId.get(key0) || null;
    if (!existing && transcriptPath) {
      for (const snap of bySessionId.values()) {
        if (hostScopeOf(snap) !== scope) continue;
        if (normalizeTranscriptPath(snap.transcript_path) === transcriptPath) {
          existing = snap;
          break;
        }
      }
    }
    if (!existing && sessionId) {
      for (const snap of bySessionId.values()) {
        if (hostScopeOf(snap) !== scope) continue;
        if (normalizeSessionId(snap.session_id) === sessionId) {
          existing = snap;
          break;
        }
      }
    }
    if (!sessionId && existing?.session_id) sessionId = normalizeSessionId(existing.session_id);
    if (!transcriptPath && existing?.transcript_path) transcriptPath = normalizeTranscriptPath(existing.transcript_path);
    if (!sessionId && !transcriptPath) {
      return { ok: false, error: 'session_id or transcript_path is required' };
    }
    const key = scopedKey(scope, sessionId || transcriptPath);
    if (key !== key0) {
      existing = bySessionId.get(key) || existing;
    }
    const row = bySessionId.get(key) || existing;
    const rootAsk = scope === '' && !subagentIdentityFromBody(body) && body.tool_name === 'AskUserQuestion';
    const askKey = rootQuestionKey(scope,row?.session_id || sessionId,body.tool_use_id);
    const questionOwner = rootAsk && rootQuestionOwners.get(askKey);
    if (questionOwner && ['PostToolUse','PostToolUseFailure'].includes(eventName)) {
      const input = body.tool_input, query = body.prompt_id || body.promptId || '';
      if (sessionId !== row.session_id || transcriptPath !== questionOwner.transcript || (body.cwd || body.workspace_path || questionOwner.cwd) !== questionOwner.cwd
        || query && questionOwner.query && query !== questionOwner.query
        || input != null && (typeof input !== 'object' || Array.isArray(input)
          || Object.hasOwn(input,'questions') && inputHash({questions:input.questions})!==questionOwner.questionsHash))
        return {ok:true,ignored:'contradictory-question-outcome'};
    }
    const pendingRootAsk = scope === '' && !subagentIdentityFromBody(body)
      && carriedPermissionGates(row).some(g=>g.tool_name==='AskUserQuestion'&&!g.agent_id);
    if (eventName === 'Stop' && pendingRootAsk) {
      const query=body.prompt_id || body.promptId || '', cwd=body.cwd || body.workspace_path || '';
      if (sessionId!==row.session_id || transcriptPath!==row.transcript_path || cwd && row.workspace_path && cwd!==row.workspace_path
        || query && row.prompt_origin_query && query!==row.prompt_origin_query)
        return {ok:true,ignored:'foreign-question-stop'};
    }
    const oldCall=toolUses.find(c=>c.session_id===sessionId&&c.tool_use_id===body.tool_use_id);
    if(eventName==='PreToolUse'&&oldCall?.closed)oldCall.ambiguous=true;
    observeClaudeToolUse(toolUses, body, eventName);
    if(eventName==='SessionStart'||eventName==='UserPromptSubmit'&&!subagentIdentityFromBody(body)&&queryOf(body)!==rootQuery(row))
      for(const [k,r]of closedPermissions)if(r.rowKey===key)closedPermissions.delete(k);
    if(eventName==='PreToolUse'){
      const call=toolUses.find(c=>c.session_id===sessionId&&c.tool_use_id===body.tool_use_id),query=queryOf(body);
      if(call&&!call.closed&&!call.ambiguous&&query&&transcriptPath&&(body.cwd||body.workspace_path))
        invocationOrigins.set(call,{query,rootQuery:rootQuery(row),transcript:transcriptPath,cwd:body.cwd||body.workspace_path,at:nowMs});
    }
    const rawPromptText =
      body.prompt_preview || body.prompt || body.message || (typeof body.title === 'string' ? body.title : '');
    const preview = normalizePromptPreview(rawPromptText);
    // A `<task-notification>` UserPromptSubmit is the harness resuming the agent after a background
    // task/sub-agent finished — not a human prompt. Like the interrupt case, it must NOT overwrite
    // the picker label (else the row title becomes the raw `<task-notification> <task-id>…` envelope).
    const taskNotification = eventName === 'UserPromptSubmit' ? claudeTaskNotification(body) : null;
    const isTaskNotificationResume = isTaskNotification(rawPromptText) || isClaudeTaskNotificationBody(body);
    const originBinding = JSON.stringify([sessionId, transcriptPath, body.remote_host || body.host || '']);
    const originChild = !!subagentIdentityFromBody(body);
    let ownedDesktopCallbacks = desktopChildCallbacks.get(row);
    if (!originChild && scope === '' && sessionId && transcriptPath && (body.cwd || body.workspace_path)
      && (eventName === 'PostToolUse' || taskNotification && ownedDesktopCallbacks?.has(taskNotification.id))) {
      const source = { kind: 'ide_agent', provider: 'claude', surface: 'desktop', source: 'local',
        session_id: sessionId, transcript_path: transcriptPath, workspace_path: body.cwd || body.workspace_path };
      const launch = eventName === 'PostToolUse' && desktop.desktopCancellationWatch(source)
        && desktop.desktopCancellationHookOwns(source, body) && desktop.desktopAsyncChildLaunch(body);
      if (launch && desktop.desktopNativeChildOutputFile(source, launch.id, body.tool_response.outputFile)
        && body.prompt_id && (!body.promptId || body.promptId === body.prompt_id)
        && row?.prompt_origin_binding === originBinding && row.prompt_origin_query === body.prompt_id
        && !ownedDesktopCallbacks?.has(launch.id)) {
        ownedDesktopCallbacks = new Map(ownedDesktopCallbacks);
        ownedDesktopCallbacks.set(launch.id, body);
      }
      if (taskNotification) {
        const handback = desktop.desktopHandbackIdentity(source, body);
        const owner = ownedDesktopCallbacks?.get(taskNotification.id);
        const sameLaunch = handback && owner?.tool_use_id === handback.toolUseId
          && owner.tool_response.outputFile === handback.outputFile;
        const prompt = String(body.prompt || '');
        const legacyOutput = body.task_notification?.output_file
          || /<output-file>([^<>]+)<\/output-file>/u.exec(prompt)?.[1];
        const namesOutput = !!legacyOutput || prompt.includes('<output-file>');
        // Older child notifications can omit the invocation and output-file
        // fields. Keep the established distinct-query owned handback path.
        const legacyHandback = !handback && owner && owner.prompt_id !== body.prompt_id
          && !body.task_notification?.tool_use_id && !prompt.includes('<tool-use-id>')
          && (!namesOutput || legacyOutput === owner.tool_response.outputFile)
          && desktop.desktopChildHandbackNotice(source, body)?.id === taskNotification.id;
        const killed = !handback && owner && !namesOutput && desktop.desktopKilledChildNotice(body);
        if (owner && desktop.desktopCancellationHookOwns(source, owner) && (sameLaunch || legacyHandback
          || killed?.id === taskNotification.id && killed.tool_use_id === owner.tool_use_id)) {
          ownedDesktopCallbacks = new Map(ownedDesktopCallbacks);
          ownedDesktopCallbacks.delete(taskNotification.id);
        }
      }
    }
    monitorLaunches.observe(eventName, body, nowMs);
    const originCrons = row?.prompt_origin_binding === originBinding ? row.prompt_origin_crons || [] : [];
    const promptOrigin = !originChild && eventName === 'UserPromptSubmit' && !isTaskNotificationResume
      && !isUserRequestInterruptedPreview(preview) ? classifyClaudePromptOrigin(body, originCrons) : null;
    const permissionEvent = isPermissionCompletionEvent(eventName, body);
    const updatedAt = new Date(nowMs).toISOString();
    let permissionGates = carriedPermissionGates(row);
    // A legacy capture can carry a gate open without the matching PostToolUse event that current
    // Claude emits. A new prompt, terminal Stop, or next PermissionRequest proves that legacy
    // episode was crossed. Drop only explicitly legacy rows at that boundary; current explicit
    // owners remain fail-closed until their matching PostToolUse.
    const crossesLegacyGateBoundary =
      eventName === 'UserPromptSubmit' || eventName === 'Stop' || eventName === 'PermissionRequest';
    const legacyGateCountBefore = permissionGates.filter((gate) =>
      !permissionGateRequiresPostToolUse(gate)).length;
    if (crossesLegacyGateBoundary && legacyGateCountBefore) {
      permissionGates = permissionGates.filter(permissionGateRequiresPostToolUse);
    }
    // The parent's Stop ends its turn, so none of ITS tools can still be waiting on a prompt. A
    // gate can close with no PostToolUse and no accepted ToolDecision: Claude's own safety check
    // may refuse the command after the prompt opened (seen 2026-10-12). Without this, that gate
    // held the watch on needs-input through every later answered gate and the final Stop.
    // Sub-agent gates stay: a background sub-agent can still be waiting after the parent stops.
    if (eventName === 'Stop') permissionGates = permissionGates.filter((gate) => gate.agent_id);
    const clearedPermissionGateAtBoundary = permissionGates.length < carriedPermissionGates(row).length;
    const permissionGatesBefore = permissionGates.map((gate) => ({ ...gate }));
    if (eventName === 'PermissionRequest') {
      const toolUseId = permissionToolUseId(toolUses, body);
      const identity = toolUseId ? `${permissionGateIdentity(body)}:${toolUseId}` : permissionGateIdentity(body);
      if (rootAsk && toolUseId) {
        const ownerKey=rootQuestionKey(scope,sessionId,toolUseId);
        if (!rootQuestionOwners.has(ownerKey)) {
          // Never evict an outstanding source guard to admit another question.
          if (rootQuestionOwners.size>=512) return {ok:true,ignored:'question-capacity'};
          rootQuestionOwners.set(ownerKey,{rowKey:key,transcript:transcriptPath,cwd:body.cwd || body.workspace_path || row?.workspace_path || '',
            query:row?.prompt_origin_query || body.prompt_id || body.promptId || '',questionsHash:inputHash({questions:body.tool_input?.questions})});
        }
      }
      if (!permissionGates.some((gate) => gate.identity === identity)) {
        const toolName = String(body.tool_name || '').trim();
        const agentId = String(body.agent_id || '').trim();
        const ownerExplicit = !!(toolName || agentId);
        permissionGates.push({
          identity,
          ...(toolUseId ? { tool_use_id: toolUseId, session_id: sessionId,
            transcript_path: normalizeTranscriptPath(body.transcript_path || body.transcriptPath) } : {}),
          tool_name: toolName,
          agent_id: agentId,
          owner_explicit: ownerExplicit,
          requires_post_tool_use:
            ownerExplicit && opts.permissionLifecycleAuthoritative !== false,
          attention_reason: 'permission_request',
          opened_at: updatedAt,
        });
      }
      const call=toolUses.find(c=>c.session_id===sessionId&&c.tool_use_id===toolUseId),origin=call&&invocationOrigins.get(call),gate=permissionGates.find(g=>g.identity===identity);
      if(origin&&gate?.tool_name!=='AskUserQuestion'&&origin.query===queryOf(body)&&origin.rootQuery&&origin.rootQuery===rootQuery(row)
        &&origin.transcript===transcriptPath&&origin.cwd===(body.cwd||body.workspace_path)&&call.input_hash===inputHash(body.tool_input)&&!origin.request)
        origin.request={gate:{...gate},at:nowMs};
    } else if (eventName === 'Notification' && isPermissionPromptNotification(body)) {
      // Claude normally emits this after PermissionRequest for the SAME gate. It is an attention
      // repaint, not another logical onset. Retain it as a fallback only when no request is open.
      if (!permissionGates.length) {
        const toolName = String(body.tool_name || '').trim();
        const agentId = String(body.agent_id || '').trim();
        const ownerExplicit = !!(toolName || agentId);
        permissionGates.push({
          identity: permissionGateIdentity(body),
          tool_name: toolName,
          agent_id: agentId,
          owner_explicit: ownerExplicit,
          requires_post_tool_use:
            ownerExplicit && opts.permissionLifecycleAuthoritative !== false,
          attention_reason: 'permission_prompt',
          opened_at: updatedAt,
        });
      }
    } else if (eventName === 'ToolDecision') {
      permissionGates = permissionGates.filter(gate => !matchesClaudeToolDecision(gate, body));
    } else if ((eventName === 'PostToolUse' || eventName === 'PostToolUseFailure') && permissionGates.length) {
      const agentId = String(body.agent_id || '').trim();
      const toolName = String(body.tool_name || '').trim();
      let resolvedIndex = permissionGates.findIndex((gate) =>
        (!gate.tool_use_id || (gate.tool_use_id === body.tool_use_id && gate.agent_id === agentId))
        && (!agentId || !gate.agent_id || gate.agent_id === agentId)
        && (!toolName || !gate.tool_name || gate.tool_name === toolName));
      // An accepted sibling may finish while another gate is still open. Once native invocation
      // identity is known, that completion cannot fall back to clearing the remaining sibling.
      if (resolvedIndex < 0 && permissionGates.length === 1 && !permissionGates[0].tool_use_id) resolvedIndex = 0;
      if (resolvedIndex >= 0 && permissionGates[resolvedIndex].tool_name === 'AskUserQuestion'
        && !permissionGates[resolvedIndex].tool_use_id && toolUses.some(c=>!c.closed&&!c.ambiguous
          && c.session_id===sessionId&&c.agent_id===agentId&&c.tool_name==='AskUserQuestion')) resolvedIndex=-1;
      if (resolvedIndex >= 0) {
        const removed=permissionGates.splice(resolvedIndex, 1)[0];
        const call=toolUses.find(c=>c.session_id===sessionId&&c.tool_use_id===removed.tool_use_id),origin=call&&invocationOrigins.get(call);
        if(origin?.request&&origin.request.gate.identity===removed.identity&&call.closed&&!call.ambiguous&&origin.query===queryOf(body)
          &&call.agent_id===String(body.agent_id||'')&&call.tool_name===body.tool_name
          &&origin.rootQuery===rootQuery(row)&&origin.transcript===transcriptPath&&origin.cwd===(body.cwd||body.workspace_path)
          &&(!Object.hasOwn(body,'tool_input')||inputHash(body.tool_input)===call.input_hash)){
          const k=closedKey(scope,sessionId,removed.tool_use_id);closedPermissions.set(k,{key:k,rowKey:key,scope,call,
            ...origin,gate:origin.request.gate,closedAt:nowMs,accepted:false});
          while(closedPermissions.size>512)closedPermissions.delete(closedPermissions.keys().next().value);
        }
        if (!removed.agent_id && removed.tool_name==='AskUserQuestion')
          rootQuestionOwners.delete(rootQuestionKey(scope,sessionId,removed.tool_use_id));
      }
    }
    const opensPermissionGate =
      completeOnPermission && permissionGatesBefore.length === 0 && permissionGates.length > 0;
    const clearsPermissionGate =
      (eventName === 'PostToolUse' || eventName === 'PostToolUseFailure' || eventName === 'ToolDecision')
      && permissionGatesBefore.length > 0
      && permissionGates.length === 0;
    const hinted = eventName === 'Stop'
      ? shouldSetCompletionHint(eventName, body, completeOnPermission)
      : opensPermissionGate;
    // The session's latest todo state ('none' | 'unfinished' | 'all_done') — the agent's stated
    // remaining work, which tiers the busy-hold window at the next Stop. Current Claude emits
    // TaskCreate/TaskUpdate incrementally; legacy Claude emits a complete TodoWrite list.
    // Sub-agents run their own lists: their PostToolUse
    // keeps the parent session_id but points at the CHILD transcript_path, so an event whose raw
    // transcript path disagrees with the row's never updates the parent's state.
    let todo_state = row?.todo_state || 'none';
    let task_todos = carriedTaskTodos(row);
    if (eventName === 'PostToolUse' && hookMatchesParentTranscript(body, row)) {
      const toolName = String(body.tool_name || '');
      if (toolName === 'TodoWrite') {
        const todos = body.tool_input && typeof body.tool_input === 'object' ? body.tool_input.todos : undefined;
        if (Array.isArray(todos)) todo_state = todoStateFromTodos(todos);
      } else if (toolName === 'TaskCreate' || toolName === 'TaskUpdate') {
        const updated = updatedTaskTodos(task_todos, toolName, body);
        if (updated !== task_todos) {
          task_todos = updated;
          // Last-item deletion is an observed empty list, while a refused or
          // unconfirmed update must not erase a prior TodoWrite observation.
          todo_state = todoStateFromTodos(task_todos);
        }
      }
    }
    // Backend state (stored for a future "scheduled / running" view; does not change the
    // tracking flip). Refreshed on Stop; carried otherwise.
    const background_tasks =
      eventName === 'Stop' ? runningBackgroundTasks(body).map(normalizeBackgroundTask) : (row?.background_tasks || []);
    const originQuery = body.prompt_id || body.promptId || '';
    // Native running work and unconsumed parent callbacks are distinct facts. Remember only
    // exact child IDs announced by this source, never phantom SubagentStop/count evidence.
    const callbackOwnsSource = row?.child_notification_binding === originBinding;
    const pendingChildNotifications = new Set(callbackOwnsSource || originChild
      ? row?.pending_child_notifications || [] : []);
    let callbackQuery = callbackOwnsSource ? row.child_notification_query || '' : '';
    const callbackAt = Date.parse(row?.completion_callback_at || '');
    if (!originChild && callbackOwnsSource && row.completion_callback_pending
      && Number.isFinite(callbackAt) && nowMs >= callbackAt + CHILD_NOTIFICATION_SETTLE_MS) {
      pendingChildNotifications.clear();
    }
    if (!originChild && eventName === 'UserPromptSubmit') {
      if (promptOrigin?.origin === 'human' && !isTaskNotificationResume
        && !isUserRequestInterruptedPreview(preview)) pendingChildNotifications.clear();
      if (taskNotification) pendingChildNotifications.delete(taskNotification.id);
      callbackQuery = originQuery;
    }
    const staleCallbackStop = !!originQuery && !!callbackQuery && originQuery !== callbackQuery;
    if (!originChild && eventName === 'Stop' && !staleCallbackStop) {
      for (const child of runningSubagentTasks(body)) if (typeof child.id === 'string' && child.id.trim()) {
        pendingChildNotifications.add(child.id.trim());
      }
    }
    const completionCallbackPending = originChild ? !!row?.completion_callback_pending
      : eventName === 'Stop'
      ? !originChild && !staleCallbackStop && stopIsIdle(body) && pendingChildNotifications.size > 0
      : eventName === 'UserPromptSubmit' || permissionEvent || clearsPermissionGate
        ? false : !!row?.completion_callback_pending;

    const staleOriginStop = originQuery && row?.prompt_origin_binding === originBinding
      && row.prompt_origin_query && originQuery !== row.prompt_origin_query;
    const session_crons = eventName === 'Stop'
      ? pendingSessionCrons(body).map(normalizeSessionCron) : (row?.session_crons || []);
    let promptOriginCrons = originChild ? row?.prompt_origin_crons || []
      : eventName === 'Stop' && !staleOriginStop ? session_crons : originCrons;
    if (promptOrigin?.cronId) promptOriginCrons = promptOriginCrons.filter(c => c.id !== promptOrigin.cronId || c.recurring !== false);
    else if (promptOrigin?.origin === 'human' && (originQuery
      ? originQuery !== row?.last_human_prompt_id : preview && preview !== row?.last_user_preview)) promptOriginCrons = [];
    // A gate resolves only when its matching PostToolUse removes the LAST outstanding permission
    // lifecycle. PreToolUse and Notification repaints keep the pause; overlapping child gates stay
    // continuously needs-input until every owned lifecycle resolves.
    let completion_hint;
    let completion_idle;
    let completion_hint_at;
    // True when the latest Stop reports a still-running sub-agent: the parent turn Stopped but a
    // backgrounded Task/Agent is still working. Held (never cleared) until a later Stop reports no
    // running sub-agent, eliminating the sub-agent-early-clear flicker without any latency penalty.
    let completion_subagent_pending;
    // True when the latest Stop left a running claude-managed background SHELL task: the
    // completion is held for the BOUNDED busy-hold window instead of the short debounce, so
    // sleep-and-check-back patterns never false-flip to done. The window itself is stamped at the
    // Stop (completion_busy_hold_ms) — TIERED by the session's todo state at that moment
    // (resolveBusyHoldMs): unfinished todos keep the full backstop, a completed list / no list
    // settle at the short tiers. The checklist selects a tier only when the Stop reports a
    // running shell task; checklist incompleteness alone is not in-flight work. Capped so a
    // long-lived task (dev server) settles to done.
    let completion_busy_hold;
    let completion_busy_hold_ms;
    if (eventName === 'UserPromptSubmit' && !permissionGates.length) {
      // Any resume (task-notification, cron-fired prompt, or human message) cancels a pending
      // completion and re-arms tracking — the agent is generating again.
      if (row?.completion_hint && row?.completion_busy_hold) emitBusyHoldEvent('resumed', row, nowMs);
      completion_hint = false;
      completion_idle = false;
      completion_hint_at = '';
      completion_subagent_pending = false;
      completion_busy_hold = false;
      completion_busy_hold_ms = 0;
    } else if (clearsPermissionGate) {
      completion_hint = false;
      completion_idle = false;
      completion_hint_at = '';
      completion_subagent_pending = false;
      completion_busy_hold = false;
      completion_busy_hold_ms = 0;
    } else if (permissionEvent && !completeOnPermission) {
      completion_hint = !!row?.completion_hint;
      completion_idle = !!row?.completion_idle;
      completion_hint_at = row?.completion_hint_at || '';
      completion_subagent_pending = !!row?.completion_subagent_pending;
      completion_busy_hold = !!row?.completion_busy_hold;
      completion_busy_hold_ms = row?.completion_busy_hold_ms || 0;
    } else if (hinted) {
      completion_hint = true;
      // Needs-input gates and idle Stops clear immediately; a busy Stop (running background
      // tasks or pending crons) is HELD. This flag only records busy-vs-idle — which hold a busy
      // Stop gets is decided by the sibling flags below and applied in getCompletionHintForTracking:
      // running sub-agent → indefinite, running shell task → the tiered busy-hold, crons-only →
      // the 15s debounce. Do not read "busy" as "debounced": only the crons-only case is.
      completion_idle = eventName === 'Stop' ? stopIsIdle(body) : true;
      completion_hint_at = updatedAt;
      // A Stop recomputes the cascade state from its own body; other hinted events (permission)
      // don't touch it.
      completion_subagent_pending = eventName === 'Stop' ? stopHasRunningSubagent(body) : false;
      completion_busy_hold = eventName === 'Stop'
        ? stopHasRunningShellTask(body)
        : false;
      completion_busy_hold_ms = completion_busy_hold
        ? (claudeBackgroundStopPolicy(body, options.backgroundPolicy || 'legacy', monitorLaunches.forStop(body, nowMs)).short_hold
          ? stopDebounceMs
          : resolveBusyHoldMs(todo_state, { busyHoldMs: backgroundTaskHoldMs, todoDoneHoldMs, noTodoHoldMs }))
        : 0;
    } else {
      completion_hint = !!row?.completion_hint;
      completion_idle = !!row?.completion_idle;
      completion_hint_at = row?.completion_hint_at || '';
      completion_subagent_pending = !!row?.completion_subagent_pending;
      completion_busy_hold = !!row?.completion_busy_hold;
      completion_busy_hold_ms = row?.completion_busy_hold_ms || 0;
    }
    // Resolve only that invocation; the remaining oldest native onset owns waiting.
    if (completeOnPermission && permissionGates.length && permissionGates.every(g=>g.tool_name==='AskUserQuestion'&&!g.agent_id) && ['PostToolUse','PostToolUseFailure','ToolDecision'].includes(eventName)
      && completion_hint && row?.attention_reason) completion_hint_at = permissionGates[0].opened_at;
    const activePermissionGate = permissionGates[0] || null;
    const attention_reason = activePermissionGate?.attention_reason
      || attentionReasonFromEvent(eventName, body);
    // The gated tool's name on the oldest still-open lifecycle classifies question vs permission.
    const gate_tool_name = activePermissionGate?.tool_name || '';
    // The row records the SAME machine its key was filed under (hostScopeOf above), so a body that
    // names its host only as `host` cannot be filed remote yet read back as a local row.
    const incomingRemoteHost = scope.startsWith('ssh:') ? scope.slice('ssh:'.length) : '';
    let generating;
    if (eventName === 'UserPromptSubmit') {
      generating = permissionGates.length
        ? false
        : !isUserRequestInterruptedPreview(preview);
    } else if (eventName === 'ToolDecision' && clearsPermissionGate) generating = true;
    else if (eventName === 'Stop') generating = false;
    else generating = !!row?.generating;
    const snapshot = {
      provider: 'claude',
      event_name: eventName,
      session_id: sessionId || row?.session_id || '',
      transcript_path: transcriptPath || row?.transcript_path || '',
      workspace_path:
        typeof body.workspace_path === 'string'
          ? body.workspace_path
          : typeof body.cwd === 'string'
            ? body.cwd
            : row?.workspace_path || '',
      title: typeof body.title === 'string' ? body.title : row?.title || '',
      last_user_preview: isUserRequestInterruptedPreview(preview) || isTaskNotificationResume
        || originChild || promptOrigin && promptOrigin.origin !== 'human'
        ? row?.last_user_preview || ''
        : preview || row?.last_user_preview || '',
      prompt_origin_binding: originChild ? row?.prompt_origin_binding || '' : originBinding,
      prompt_origin_crons: promptOriginCrons,
      prompt_origin_query: originChild ? row?.prompt_origin_query || ''
        : promptOrigin || eventName === 'UserPromptSubmit' && isTaskNotificationResume ? originQuery
        : row?.prompt_origin_binding === originBinding ? row.prompt_origin_query || '' : '',
      last_human_prompt_id: promptOrigin?.origin === 'human' ? originQuery : row?.last_human_prompt_id || '',
      remote_host: incomingRemoteHost || row?.remote_host || '',
      generating,
      completion_hint,
      completion_idle,
      completion_hint_at: originChild && row?.completion_callback_pending && !permissionEvent && !clearsPermissionGate
        ? row.completion_hint_at || '' : completion_hint_at,
      completion_subagent_pending,
      completion_callback_pending: completionCallbackPending,
      completion_callback_at: completionCallbackPending
        ? row?.completion_callback_pending && (originChild || row?.child_notification_binding === originBinding)
          ? row.completion_callback_at || updatedAt : updatedAt
        : '',
      child_notification_binding: originChild ? row?.child_notification_binding || '' : originBinding,
      child_notification_query: originChild ? row?.child_notification_query || '' : callbackQuery,
      pending_child_notifications: [...pendingChildNotifications],
      completion_busy_hold,
      completion_busy_hold_ms,
      todo_state,
      task_todos,
      background_tasks,
      session_crons,
      // A PostToolUse that resolves a permission gate clears the attention so the pause side stops
      // re-asserting needs-input; otherwise keep the event's reason, else carry the row's.
      attention_reason: permissionGates.length
        ? (attention_reason || row?.attention_reason || '')
        : ((clearsPermissionGate || clearedPermissionGateAtBoundary)
            ? ''
            : (attention_reason || row?.attention_reason || '')),
      // Carried on the same lifecycle as attention_reason so the gate hint knows the gate KIND.
      gate_tool_name: permissionGates.length
        ? (gate_tool_name || row?.gate_tool_name || '')
        : ((clearsPermissionGate || clearedPermissionGateAtBoundary)
            ? ''
            : (gate_tool_name || row?.gate_tool_name || '')),
      permission_gates: permissionGates,
      resume_activity_at:
        (eventName === 'UserPromptSubmit' && !permissionGates.length) || clearsPermissionGate
          ? updatedAt
          : (row?.resume_activity_at || ''),
      resume_activity_event_name:
        (eventName === 'UserPromptSubmit' && !permissionGates.length) || clearsPermissionGate
          ? eventName
          : (row?.resume_activity_event_name || ''),
      updated_at: updatedAt,
    };
    Object.defineProperty(snapshot, 'root_prompt_origin', {
      value: !originChild && eventName === 'UserPromptSubmit'
        ? (isTaskNotificationResume ? 'task_notification' : promptOrigin?.origin || '')
        : (row?.prompt_origin_binding === originBinding ? row.root_prompt_origin || '' : ''),
    });
    if (promptOrigin?.origin === 'human' && originQuery) {
      lastHumanSubmissions.set(snapshot, { query: originQuery, at: updatedAt });
    } else if (lastHumanSubmissions.has(row)) {
      lastHumanSubmissions.set(snapshot, lastHumanSubmissions.get(row));
    }
    if (typeof options.pluginScheduleForStop === 'function' && snapshot.completion_hint && snapshot.session_crons.length) {
      const stop = eventName === 'Stop' && hinted && !originChild ? body
        : snapshot.completion_hint_at === row?.completion_hint_at && pluginScheduleStops.get(row);
      if (stop) pluginScheduleStops.set(snapshot, stop);
    }
    if (ownedDesktopCallbacks?.size) {
      desktopChildCallbacks.set(snapshot, ownedDesktopCallbacks);
      if (watchedDesktopCallbacks.has(row)) watchedDesktopCallbacks.add(snapshot);
    }
    bySessionId.set(key, snapshot);
    prune(nowMs);
    return { ok: true, snapshot, ...(eventName === 'ToolDecision' ? { event_body: body } : {}) };
  }

  function prepareSdk300BackgroundReconciliation(token,task,watch){
    const facts=require('./claude_sdk300_background_source').reconciliationFacts(token,task,watch);
    if(!facts)return null;
    const key=scopedKey('',watch.session_id),row=bySessionId.get(key);
    if(!row||row.prompt_origin_query!==facts.peer_query||row.last_human_prompt_id!==facts.peer_query
      ||row.session_id!==watch.session_id||row.transcript_path!==watch.transcript_path
      ||row.event_name!=='Stop'||row.generating)return null;
    const original=JSON.stringify(row);
    const current=()=>bySessionId.get(key)===row&&JSON.stringify(row)===original
      &&!!require('./claude_sdk300_background_source').reconciliationFacts(token,task,watch);
    let staged=false,published=false;
    const apply=()=>{if(staged||published||!current())return false;row.last_human_prompt_id=facts.human_query;
      row.last_user_preview=normalizePromptPreview(facts.human.body.prompt);staged=true;return true;};
    apply.rollback=()=>{if(!staged||published)return false;const prior=JSON.parse(original);
      if(bySessionId.get(key)===row){
        if(row.last_human_prompt_id===facts.human_query)row.last_human_prompt_id=prior.last_human_prompt_id;
        if(row.last_user_preview===normalizePromptPreview(facts.human.body.prompt))row.last_user_preview=prior.last_user_preview;
      }
      staged=false;return true;};
    apply.publish=()=>{published=true;};
    apply.current=current;return apply;
  }

  function listSnapshots() {
    prune();
    return [...bySessionId.values()].sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || ''));
  }

  function snapshotMatchesTracking(snap, ideTracking) {
    const wantedSession = normalizeSessionId(ideTracking.session_id);
    const wantedTranscript = normalizeTranscriptPath(ideTracking.transcript_path);
    if (wantedSession && snap.session_id && wantedSession === normalizeSessionId(snap.session_id)) return true;
    if (
      wantedTranscript &&
      snap.transcript_path &&
      wantedTranscript === normalizeTranscriptPath(snap.transcript_path)
    ) {
      return true;
    }
    return false;
  }

  // The rows a watch may read: native id match AND the watch's own machine. An ssh watch no
  // longer accepts an unstamped (local) row, and a local watch never a remote one (hook_host_scope
  // backward-compat rule).
  function rowsForTracking(ideTracking) {
    const idMatched = [...bySessionId.values()].filter((snap) => snapshotMatchesTracking(snap, ideTracking));
    const rows = rowsForBinding(idMatched, ideTracking);
    for (const snap of rows) rememberWatchedDesktopCallbacks(snap, ideTracking);
    return rows;
  }

  // A completion settles only a watch bound BEFORE it happened. Compare the hint's own instant,
  // not updated_at: a later non-hint event (a PreToolUse, an idle_prompt Notification ~60s after
  // the Stop) re-stamps updated_at while carrying the old Stop's hint, which used to settle a watch
  // re-linked to the session after that Stop.
  function completionPredatesLink(snap, linkedAtMs) {
    return !!linkedAtMs && (Date.parse(snap.completion_hint_at || snap.updated_at || '') || 0) <= linkedAtMs;
  }

  function rememberWatchedDesktopCallbacks(snap, watch) {
    const pending = desktopChildCallbacks.get(snap);
    if (!pending || !desktop.desktopCancellationWatch(watch)
      || ![...pending.values()].some(body => desktop.desktopCancellationHookOwns(watch, body))) return false;
    watchedDesktopCallbacks.add(snap);
    return true;
  }

  function desktopCallbackHeld(snap, watch) {
    return !isPermissionAttentionReason(snap.attention_reason) && rememberWatchedDesktopCallbacks(snap, watch);
  }

  function getCompletionHintForTracking(ideTracking, options = {}) {
    if (!ideTracking || ideTracking.provider !== 'claude') return null;
    prune();
    const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
    const debounceMs =
      Number.isInteger(options.debounceMs) && options.debounceMs >= 0 ? options.debounceMs : stopDebounceMs;
    const linkedAtMs = Date.parse(ideTracking.linked_at || '') || 0;
    for (const snap of rowsForTracking(ideTracking)) {
      if (!snap.completion_hint) continue;
      if (completionPredatesLink(snap, linkedAtMs)) continue;
      // A Stop that still reports a running sub-agent HOLDS indefinitely (no flicker): the parent
      // turn Stopped but a backgrounded sub-agent is still working. It clears only once a later
      // Stop reports no running sub-agent (or a resume re-arms and the true final idle Stop lands).
      if (snap.completion_subagent_pending || desktopCallbackHeld(snap, ideTracking) || childCallbackSettlePending(snap, nowMs)) continue;
      // Busy (non-idle) Stop completions settle before flipping to done: running background SHELL
      // tasks get the BOUNDED busy-hold (they normally re-invoke the agent on completion; capped
      // so a long-lived task like a dev server still settles), crons-only busy Stops keep the
      // short debounce (a scheduled future wake-up is not running work) — unless a near-future
      // ONE-SHOT wakeup cron (ScheduleWakeup) holds until its fire + grace: the agent yielded to
      // its own scheduler, and the cron prompt's UserPromptSubmit resumes with no flicker.
      if (!snap.completion_idle) {
        const hintAtMs = Date.parse(snap.completion_hint_at || snap.updated_at || '') || 0;
        const windowMs = snap.completion_busy_hold
          ? snap.completion_busy_hold_ms || backgroundTaskHoldMs
          : debounceMs;
        if (windowMs > 0 && hintAtMs && nowMs - hintAtMs < windowMs) continue;
        if (hintAtMs && nowMs < wakeupHoldDeadlineMs(snap, hintAtMs, ideTracking, nowMs)) {
          continue;
        }
        // A busy-hold that reaches here cleared by CAP EXPIRY (the no-signal backstop fired) —
        // mark the snapshot so the watch can stamp it, and emit telemetry once per hold.
        if (snap.completion_busy_hold && !snap.busy_hold_expired) {
          snap.busy_hold_expired = true;
          emitBusyHoldEvent('cap_expired', snap, nowMs);
        }
      }
      return snap;
    }
    return null;
  }

  /**
   * True when the watched session is sitting in a "busy" Stop whose debounce window has not
   * yet elapsed — used by the poller to keep tracking (and skip the transcript-completion
   * fallback) while the agent might still resume from a background task or cron.
   */
  function isStopDebouncePending(ideTracking, options = {}) {
    if (!ideTracking || ideTracking.provider !== 'claude') return false;
    prune();
    const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
    const debounceMs =
      Number.isInteger(options.debounceMs) && options.debounceMs >= 0 ? options.debounceMs : stopDebounceMs;
    const linkedAtMs = Date.parse(ideTracking.linked_at || '') || 0;
    for (const snap of rowsForTracking(ideTracking)) {
      if (!snap.completion_hint) continue;
      if (completionPredatesLink(snap, linkedAtMs)) continue;
      if (desktopCallbackHeld(snap, ideTracking) || childCallbackSettlePending(snap, nowMs)) return true;
      if (snap.completion_idle) continue;
      // A running sub-agent holds the watch open indefinitely, independent of the time debounce.
      if (snap.completion_subagent_pending) return true;
      // Running shell tasks: bounded busy-hold window (todo-tiered, stamped at the Stop);
      // crons-only: short debounce — extended to fire + grace for a near-future ONE-SHOT wakeup
      // cron (ScheduleWakeup hold).
      const hintAtMs = Date.parse(snap.completion_hint_at || snap.updated_at || '') || 0;
      const windowMs = snap.completion_busy_hold
        ? snap.completion_busy_hold_ms || backgroundTaskHoldMs
        : debounceMs;
      if (windowMs > 0 && hintAtMs && nowMs - hintAtMs < windowMs) return true;
      if (hintAtMs && nowMs < wakeupHoldDeadlineMs(snap, hintAtMs, ideTracking, nowMs)) {
        return true;
      }
    }
    return false;
  }

  /** Backend state (running background tasks + scheduled crons) for the watched session. */
  function getBackendStateForTracking(ideTracking) {
    if (!ideTracking || ideTracking.provider !== 'claude') return null;
    prune();
    for (const snap of rowsForTracking(ideTracking)) {
      return {
        background_tasks: snap.background_tasks || [],
        session_crons: snap.session_crons || [],
        updated_at: snap.updated_at || '',
      };
    }
    return null;
  }

  // A background child keeps completion held. The outstanding gates remain
  // independently readable while cancellation waits for that child.
  function getPermissionHintForTracking(ideTracking) {
    if (!ideTracking || ideTracking.provider !== 'claude') return null;
    prune();
    const linkedAt = Date.parse(ideTracking.linked_at || '') || 0;
    for (const snap of rowsForTracking(ideTracking)) {
      const gates = snap.permission_gates?.filter(gate => Date.parse(gate.opened_at) >= linkedAt);
      if (!gates?.length) continue;
      const [gate] = gates;
      return { ...snap, completion_hint: true, permission_gates: gates,
        attention_reason: gate.attention_reason, gate_tool_name: gate.tool_name, completion_hint_at: gate.opened_at };
    }
    return null;
  }

  function settleDesktopPermissionDenial(watch, proof) {
    const { desktopCancellationWatch } = require('./claude_desktop_cancellation');
    if (!desktopCancellationWatch(watch)
      || !require('./claude_tracker').readClaudeDesktopPermissionDenial(proof, watch)) return false;
    const scope = '';
    const key = scopedKey(scope, watch.session_id);
    const row = bySessionId.get(key);
    const gate = row?.permission_gates?.find(item => item.tool_use_id === proof.tool_use_id && !item.agent_id);
    const call = toolUsesFor(scope).find(item => item.session_id === watch.session_id && item.tool_use_id === proof.tool_use_id);
    const origin = call && invocationOrigins.get(call);
    if (!gate || !origin?.request || origin.request.gate.identity !== gate.identity || call.closed || call.ambiguous
      || row.transcript_path !== watch.transcript_path || row.workspace_path !== watch.workspace_path
      || origin.transcript !== watch.transcript_path || origin.cwd !== watch.workspace_path
      || origin.query !== proof.query || origin.rootQuery !== proof.query
      || call.tool_name !== proof.tool_name || call.input_hash !== proof.input_hash
      || gate.session_id !== watch.session_id || gate.transcript_path !== watch.transcript_path
      || !(Date.parse(gate.opened_at) >= Date.parse(watch.linked_at))) return false;
    call.closed = true;
    const remaining = row.permission_gates.filter(item => item !== gate);
    const next = remaining[0];
    const snapshot = { ...row, permission_gates: remaining, attention_reason: next?.attention_reason || '',
      gate_tool_name: next?.tool_name || '' };
    Object.defineProperty(snapshot, 'root_prompt_origin', { value: row.root_prompt_origin });
    const human = lastHumanSubmissions.get(row);
    if (human) lastHumanSubmissions.set(snapshot, human);
    if (!next && row.event_name !== 'Stop') {
      snapshot.completion_hint = false;
      snapshot.completion_hint_at = '';
    }
    if (!next && proof.followingHuman && human?.query === proof.followingHuman
      && rootQuery(row) === human.query && row.event_name !== 'Stop') {
      snapshot.resume_activity_at = human.at;
      snapshot.resume_activity_event_name = 'UserPromptSubmit';
      snapshot.generating = true;
    }
    bySessionId.set(key, snapshot);
    return true;
  }

  /** A gate-resolution PostToolUse or fresh prompt after a needs-input pause → active again. */
  function getHookActivityHintForTracking(ideTracking, options = {}) {
    if (!ideTracking || ideTracking.provider !== 'claude') return null;
    prune();
    const pausedAtMs = Number.isFinite(options.pausedAtMs)
      ? options.pausedAtMs
      : Date.parse(options.pausedAt || options.pausedAtIso || '') || 0;
    if (!pausedAtMs) return null;
    for (const snap of rowsForTracking(ideTracking)) {
      const activityMs = Date.parse(snap.resume_activity_at || '') || 0;
      if (!activityMs || activityMs <= pausedAtMs) continue;
      return {
        generating: true,
        start_signal_at: snap.resume_activity_at,
        last_activity_at: snap.resume_activity_at,
        updated_at: snap.resume_activity_at,
        event_name: snap.resume_activity_event_name || '',
      };
    }
    return null;
  }

  /**
   * The newest hook this watch's OWN machine delivered for its session ({ updated_at }), or null.
   * Hook-feed staleness (tunnel-drop surfacing) reads it: another host's same-id traffic must not
   * make a silent tunnel look alive, and a missing row is "no hook seen", never activity.
   */
  function getLatestHookForTracking(ideTracking) {
    if (!ideTracking || ideTracking.provider !== 'claude') return null;
    prune();
    let latest = null;
    for (const snap of rowsForTracking(ideTracking)) {
      if (!latest || (snap.updated_at || '') > (latest.updated_at || '')) latest = snap;
    }
    return latest ? { updated_at: latest.updated_at || '', event_name: latest.event_name || '' } : null;
  }

  /**
   * True when THIS snapshot is in a state where the watch would still be HELD (not done):
   * a running sub-agent, or a busy (non-idle) Stop still inside its bounded busy-hold / debounce /
   * one-shot-wakeup window. Mirrors the exact done-gate in getCompletionHintForTracking so the
   * picker keeps a held run visible for precisely as long as the watch holds it — no over- or
   * under-visibility. Standalone (no tracking match): used to stamp `held` on picker rows.
   */
  function snapshotHeld(snap, options = {}) {
    if (!snap || !snap.completion_hint) return false;
    // A running sub-agent holds indefinitely, independent of the time windows.
    if (snap.completion_subagent_pending) return true;
    if (desktopCallbackHeld(snap, options.watch)) return true;
    const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
    if (childCallbackSettlePending(snap, nowMs)) return true;
    // Ordinary idle Stops and idle Stops after all known callbacks remain immediate.
    if (snap.completion_idle) return false;
    const debounceMs =
      Number.isInteger(options.debounceMs) && options.debounceMs >= 0 ? options.debounceMs : stopDebounceMs;
    const hintAtMs = Date.parse(snap.completion_hint_at || snap.updated_at || '') || 0;
    const windowMs = snap.completion_busy_hold
      ? snap.completion_busy_hold_ms || backgroundTaskHoldMs
      : debounceMs;
    if (windowMs > 0 && hintAtMs && nowMs - hintAtMs < windowMs) return true;
    if (hintAtMs && nowMs < wakeupHoldDeadlineMs(snap, hintAtMs, options.watch, nowMs)) {
      return true;
    }
    return false;
  }

  return {
    getToken: () => token,
    verifyToken,
    ingestEvent,
    historicalPermissionProof:result=>historicalResults.get(result)||null,
    listSnapshots,
    prepareSdk300BackgroundReconciliation,
    getCompletionHintForTracking,
    isStopDebouncePending,
    snapshotHeld,
    getBackendStateForTracking,
    getHookActivityHintForTracking,
    getPermissionHintForTracking,
    settleDesktopPermissionDenial,
    getLatestHookForTracking,
    prune,
  };
}

module.exports = {
  nativePermissionHistory,
  createClaudeHookStore,
  normalizeSessionId,
  normalizeEventName,
  DEFAULT_BACKGROUND_TASK_HOLD_MS,
};
