const crypto = require('crypto');
const {
  codexPromptPreviewFromText,
  isCodexAutomationToolName,
  codexHeartbeatScheduleFromRrule,
  codexHeartbeatHoldsDone,
  isCodexHoldV2,
} = require('./codex_tracker');
// Rows (and their sub-agent / heartbeat side maps) are bound to ONE machine; see the
// backward-compat rule there. Codex's own `source` field is its session origin, never a host.
const { hostScopeOf, scopedKey, rowsForBinding } = require('./hook_host_scope');

const VALID_EVENTS = new Set([
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PermissionRequest',
  'PostToolUse',
  'Stop',
  // Worker lifecycle (current Codex engines POST these for spawn_agent workers). They are neutral
  // to the parent session row's generating/completion state; their job is opening/closing the
  // worker in the sub-agent hold (SubagentStop = a hook-native worker end signal).
  'SubagentStart',
  'SubagentStop',
]);

const GENERATING_EVENTS = new Set([
  'UserPromptSubmit',
  'PreToolUse',
  'PermissionRequest',
  'PostToolUse',
]);

// Codex's "question" gate is the request_user_input tool: codex emits NO PermissionRequest for it
// (that hook is only for exec/patch approvals), so the gate shows up as a PreToolUse for this tool.
// Its matching PostToolUse is the answer landing. We treat the PreToolUse as a needs-input gate (like
// PermissionRequest) so Orchestra surfaces "question" instead of sailing past it as routine tool work.
const CODEX_QUESTION_TOOL = 'request_user_input';

// Sub-agent hooks carry the sub-agent's id in the body (agent_id) but the PARENT's session_id, and
// sub-agent turns emit NO Stop hook. A parent Stop while a sub-agent is still working must therefore
// hold the done-clear (the subagent-outlives-parent false clear). "Still working", from hooks alone:
//   - a tool call in flight (PreToolUse without its PostToolUse), unless it has been silent so long
//     it reads as a stuck/daemon command (INFLIGHT_STUCK), or
//   - any hook activity within the quiet window (covers think-time gaps between tool calls; observed
//     gaps run up to ~20s on slow models, so 30s with margin).
// The precise release is the parent transcript's <subagent_notification> (checked by the watch
// poller); this hooks-only view is the push-path hold and the quiet backstop when no notification
// ever arrives.
// Under hold-v2 (codex_tracker CODEX_HOLD_POLICY, P1) neither window releases: a worker stays open
// until its own end (SubagentStop here; the notification and the worker rollout's terminal in the
// watch poller), however long it is quiet or a call stays in flight. The windows remain the legacy
// policy, which recordings captured before hold-v2 replay under.
const CODEX_SUBAGENT_QUIET_MS = 30_000;
const CODEX_SUBAGENT_INFLIGHT_STUCK_MS = 120_000;

function codexSubagentIsOpen(agent, nowMs, policy) {
  if (!agent) return false;
  if (agent.stopped_ms) return false; // SubagentStop = hook-native worker end
  if (isCodexHoldV2(policy)) return true;
  const lastMs = Number(agent.last_ms) || 0;
  const age = (Number.isFinite(nowMs) ? nowMs : Date.now()) - lastMs;
  const openCalls = Number(agent.open_call_count ?? (agent.open_calls ? agent.open_calls.size : 0)) || 0;
  if (openCalls > 0 && age < CODEX_SUBAGENT_INFLIGHT_STUCK_MS) return true;
  return age < CODEX_SUBAGENT_QUIET_MS;
}

function isCodexQuestionGateEvent(eventName, toolName, agentId = '') {
  // Current Codex exposes request_user_input only at the root. A child call still
  // emits PreToolUse with agent_id, but the product rejects the control and the
  // child relays its question to the parent. Treating that child-only hook as a
  // visible gate produces a false pause before the parent raises the real gate.
  const childId = typeof agentId === 'string' ? agentId.trim() : '';
  return eventName === 'PreToolUse' && toolName === CODEX_QUESTION_TOOL && !childId;
}

const MAX_VALUE_CHARS = 4000;

function normalizeSessionId(id) {
  if (typeof id !== 'string') return '';
  return id.trim();
}

function normalizeTranscriptPath(value) {
  if (typeof value !== 'string') return '';
  return value.trim();
}

function normalizePromptPreview(input, maxWords = 10) {
  if (typeof input !== 'string') return '';
  return codexPromptPreviewFromText(input, maxWords);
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
  if (raw[0] === raw[0].toLowerCase()) return raw.charAt(0).toUpperCase() + raw.slice(1);
  return raw;
}

function truncateString(value, max = MAX_VALUE_CHARS) {
  const text = String(value || '');
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…[truncated ${text.length - max} chars]`;
}

function truncateDeep(value, depth = 0) {
  if (value == null) return value;
  if (typeof value === 'string') return truncateString(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth >= 4) return truncateString(JSON.stringify(value));
  if (Array.isArray(value)) return value.slice(0, 30).map((item) => truncateDeep(item, depth + 1));
  if (typeof value !== 'object') return truncateString(String(value));
  const out = {};
  for (const [key, item] of Object.entries(value).slice(0, 80)) {
    out[key] = truncateDeep(item, depth + 1);
  }
  return out;
}

function generatingFromEvent(eventName, row, toolName, agentId = '') {
  if (eventName === 'Stop' || eventName === 'PermissionRequest') return false;
  // The question gate's open edge means the agent stopped to ask you — NOT generating (mirrors
  // PermissionRequest). The matching PostToolUse stays a normal tool-complete (generating=true),
  // which is exactly what resumes the paused watch once you answer.
  if (isCodexQuestionGateEvent(eventName, toolName, agentId)) return false;
  if (GENERATING_EVENTS.has(eventName)) return true;
  return !!row?.generating;
}

function samePromptPreview(existing, nextPreview) {
  const prev =
    (typeof existing?.last_user_preview === 'string' && existing.last_user_preview.trim()) ||
    (typeof existing?.prompt_preview === 'string' && existing.prompt_preview.trim()) ||
    '';
  const next = typeof nextPreview === 'string' ? nextPreview.trim() : '';
  return !!prev && !!next && prev === next;
}

// True when this prompt hook names a DIFFERENT turn than the prompt it would be folded into.
//
// The same-words fold below treats a repeated prompt after a Stop as a reopened session re-sending
// its finished prompt. It came from the Cursor hook store (1e789ed89) into Codex (227b5252f) with a
// test that has no turn ids, and no Codex capture has ever shown such a re-send. What the captures
// do show is that every Codex prompt hook carries a turn_id (585 counted in review, 2026-09-24; 160
// of 160 in signal-bank). So this ASSUMES a re-send would keep its turn's id, and lets a new turn id
// win over matching words. If a real reopen echo ever arrived with a NEW turn id, a finished watch
// would re-arm on it and wait for a Stop that never comes; the fix then belongs here.
//
// Why words alone were not enough: two real turns can share their first ten words (a person types
// "continue" twice; before the preview strip, every ChatGPT for Chrome prompt began with the same
// "# Chrome tabs:" block). Folding such a turn left the previous Stop's hint standing, so the board
// marked the re-armed task finished when its prompt arrived or at the next poll, while the turn
// kept running (P15 first live check, 2026-09-24). With no turn id on either side, the words are
// all there is to go on.
function namesNewTurn(row, turnId) {
  const next = typeof turnId === 'string' ? turnId.trim() : '';
  const prev = typeof row?.last_user_turn_id === 'string' ? row.last_user_turn_id.trim() : '';
  return !!next && !!prev && next !== prev;
}

/** Whether this session row should carry a Stop-style completion hint for watch clearing. */
function completionHintFromEvent(eventName, row, promptPreview, toolName, agentId = '', turnId = '') {
  if (eventName === 'Stop' || eventName === 'PermissionRequest') return true;
  // The question gate's open edge is a stopping point (waiting on you), so it must carry a completion
  // hint like PermissionRequest — otherwise applyCodexHookCompletion skips it and the gate is lost.
  if (isCodexQuestionGateEvent(eventName, toolName, agentId)) return true;
  if (eventName === 'SessionStart' || eventName === 'UserPromptSubmit') {
    if (row?.completion_hint && samePromptPreview(row, promptPreview) && !namesNewTurn(row, turnId)) return true;
    return false;
  }
  if (GENERATING_EVENTS.has(eventName)) return false;
  return !!row?.completion_hint;
}

// GATE-IDENTITY EVIDENCE (T5 / RT-B) — the key the codex hook store hands the watch poller this
// session's current tool-call identity under. Symbol.for so two module instances agree on it.
// Read by lib/watch_tracker.js's codex clear path; never written to disk (Symbols are invisible to
// JSON.stringify and to object spread), so no saved state and no recording changes shape.
const CODEX_GATE_IDENTITY_EVIDENCE = Symbol.for('orchestra.codex.gateIdentityEvidence');

function attachCodexGateIdentityEvidence(ideTracking, evidence) {
  if (!ideTracking || typeof ideTracking !== 'object') return;
  try {
    Object.defineProperty(ideTracking, CODEX_GATE_IDENTITY_EVIDENCE, {
      value: evidence || null,
      writable: true,
      enumerable: false,
      configurable: true,
    });
  } catch {
    // A frozen tracking record simply gets no evidence: the poller then keeps the rollout scan's
    // own id, which is the pre-existing behaviour.
  }
}

function codexGateIdentityEvidenceOf(ideTracking) {
  return (ideTracking && ideTracking[CODEX_GATE_IDENTITY_EVIDENCE]) || null;
}

/**
 * The instant a hook row must be strictly after to belong to this binding, on THIS Mac's clock (the
 * store stamps every row with it). Normally `linked_at`. An SSH Codex re-arm anchors `linked_at` at
 * the remote start (the transcript scans' clock) and records `hook_hint_floor_at`, the same start in
 * this Mac's clock rounded late (lib/codex_completed_watch_generation.js codexRearmHintFloorMs); the
 * hook filters use that floor instead, so an old Stop never reads as the follow-up's (HIGH-2).
 */
function codexHookHintFloorMs(tracking) {
  const floorMs = Date.parse((tracking && tracking.hook_hint_floor_at) || '') || 0;
  if (floorMs > 0) return floorMs;
  return Date.parse((tracking && tracking.linked_at) || '') || 0;
}

function createCodexHookStore(options = {}) {
  const token = options.token || crypto.randomBytes(24).toString('hex');
  // The hold policy the sub-agent and heartbeat holds apply (codex_tracker CODEX_HOLD_POLICY for live
  // serving; a replay passes the recording's own stamp). Default legacy.
  const holdPolicy = typeof options.holdPolicy === 'string' ? options.holdPolicy : '';
  // Replay only: the offset from the caller's clock to the recording's wall clock. A DTSTART-less heartbeat rule names
  // a machine-local time of day, so its first fire is derived on the wall clock and mapped back (live: 0).
  const heartbeatWallOffsetMs = Number.isFinite(options.heartbeatWallOffsetMs) ? Number(options.heartbeatWallOffsetMs) : 0;
  // Heartbeat schedule fields.
  function heartbeatSchedule(rrule, createdMs) {
    const schedule = codexHeartbeatScheduleFromRrule(rrule, createdMs + heartbeatWallOffsetMs);
    const unwall = (ms) => (ms && !/DTSTART/.test(rrule) ? ms - heartbeatWallOffsetMs : ms);
    return {
      fire_at_ms: unwall(schedule.fire_at_ms),
      period_ms: schedule.period_ms,
    };
  }
  /** @type {Map<string, object>} */
  const bySessionId = new Map();
  /** @type {Map<string, Map<string, {agent_id: string, first_ms: number, last_ms: number, open_calls: Set<string>}>>} */
  const subagentsByKey = new Map();
  // Per-session pending self-scheduled heartbeat (see the automation handling in ingestEvent).
  const heartbeatByKey = new Map();
  // Per-session parent turns in which the parent itself called spawn_agent (stopTurnSpawned).
  const spawnTurnsByKey = new Map();
  let seq = 0;

  function verifyToken(req) {
    const header = typeof req.get === 'function' ? req.get('x-codex-hook-token') : null;
    const bodyToken = req.body && typeof req.body === 'object' ? req.body.token : undefined;
    const queryToken = req.query && typeof req.query === 'object' ? req.query.token : undefined;
    const t = header || bodyToken || queryToken;
    return typeof t === 'string' && t === token;
  }

  function ingestEvent(body = {}, opts = {}) {
    const eventName = normalizeEventName(body);
    if (!eventName || !VALID_EVENTS.has(eventName)) {
      return {
        ok: false,
        error: `event_name must be one of: ${[...VALID_EVENTS].join(', ')}`,
      };
    }

    let sessionId = normalizeSessionId(body.session_id || body.sessionId);
    let transcriptPath = normalizeTranscriptPath(body.transcript_path || body.transcriptPath);
    const turnId = typeof body.turn_id === 'string' ? body.turn_id.trim() : '';
    if (!(sessionId || transcriptPath || turnId)) {
      return { ok: false, error: 'session_id, transcript_path, or turn_id is required' };
    }
    // The machine this event came from. Every row lookup stays inside it, and the key (which also
    // keys the sub-agent and heartbeat side maps) carries it, so another host's byte-equal session
    // id or rollout path can neither join, overwrite, hold nor release this host's row.
    const scope = hostScopeOf({ remote_host: body.remote_host });
    const key0 = scopedKey(scope, sessionId || transcriptPath || turnId);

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
    if (!transcriptPath && existing?.transcript_path) {
      transcriptPath = normalizeTranscriptPath(existing.transcript_path);
    }
    const key = scopedKey(scope, sessionId || transcriptPath || turnId);
    if (key !== key0) {
      existing = bySessionId.get(key) || existing;
    }
    const row = bySessionId.get(key) || existing;

    const toolInput = body.tool_input && typeof body.tool_input === 'object' ? body.tool_input : null;
    const toolResponse = body.tool_response && typeof body.tool_response === 'object' ? body.tool_response : null;
    const promptPreview = normalizePromptPreview(body.prompt || body.prompt_preview || '');
    // Honor an injected clock (opts.nowMs) so signal_replay can stamp updated_at on its virtual clock;
    // without it every replayed hook is stamped at the rapid real ingest time and clusters at ~now,
    // collapsing the spacing the completion-hint vs linked_at comparison relies on (multi-gate runs
    // then detect only the first gate). Live callers pass no opts → real wall-clock, unchanged.
    const nowMsVal = Number.isFinite(opts.nowMs) ? Number(opts.nowMs) : Date.now();
    const now = new Date(nowMsVal).toISOString();
    seq += 1;

    // Sub-agent activity (body.agent_id): track per-agent last activity and in-flight tool calls
    // under the session key so a parent Stop can be held while a sub-agent is still working.
    const trackSubagent = (id) => {
      let agents = subagentsByKey.get(key);
      if (!agents) {
        agents = new Map();
        subagentsByKey.set(key, agents);
      }
      let agent = agents.get(id);
      if (!agent) {
        agent = { agent_id: id, first_ms: nowMsVal, last_ms: nowMsVal, open_calls: new Set() };
        agents.set(id, agent);
      }
      agent.last_ms = nowMsVal;
      return agent;
    };
    const agentId =
      (typeof body.agent_id === 'string' && body.agent_id.trim()) ||
      (typeof body.agentId === 'string' && body.agentId.trim()) ||
      '';
    // A worker hook carries the PARENT session_id but the CHILD rollout transcript_path. Keep
    // using the event to drive the parent's generating/gate state, but never let that child path
    // replace a parent picker identity we already observed. When Orchestra starts mid-worker and
    // has not seen the parent yet, retain the snapshot for lifecycle matching but mark it out of
    // the picker; local disk discovery supplies the real root row, and a later parent hook clears
    // the marker for both local and remote sessions.
    const hasParentPickerIdentity = !!row && row.picker_excluded !== true;
    const pickerExcluded = agentId ? !hasParentPickerIdentity : false;
    const pickerTranscriptPath =
      agentId && hasParentPickerIdentity
        ? normalizeTranscriptPath(row.transcript_path)
        : transcriptPath || row?.transcript_path || '';
    if (agentId) {
      const agent = trackSubagent(agentId);
      const toolUseId = typeof body.tool_use_id === 'string' ? body.tool_use_id.trim() : '';
      if (toolUseId) {
        if (eventName === 'PreToolUse') agent.open_calls.add(toolUseId);
        else if (eventName === 'PostToolUse') agent.open_calls.delete(toolUseId);
      }
      if (eventName === 'SubagentStop') {
        agent.stopped_ms = nowMsVal;
        agent.open_calls.clear();
      } else if (eventName === 'SubagentStart') {
        // A re-started worker id (rare) re-opens.
        agent.stopped_ms = 0;
        // This engine reports the worker's lifecycle, so its SubagentStop is the readable end.
        agent.lifecycle_hooks = true;
      }
    }
    // Self-scheduled wakeup (heartbeat) automation: a Stop that lands while an ACTIVE near-future
    // heartbeat is pending must hold done — the agent yielded to its own scheduler, it did not
    // finish (codex-desktop background-wakeup false-clear). tool_input carries the same fields
    // the rollout arguments do; the wake (or any new user turn — UserPromptSubmit) consumes it,
    // and a delete/pause/update from the model releases it.
    const automationToolName = typeof body.tool_name === 'string' ? body.tool_name.trim() : '';
    if ((eventName === 'PreToolUse' || eventName === 'PostToolUse') && isCodexAutomationToolName(automationToolName) && toolInput) {
      const mode = String(toolInput.mode || '').toLowerCase();
      const kind = String(toolInput.kind || '').toLowerCase();
      if (mode === 'create' && kind === 'heartbeat') {
        const rrule = String(toolInput.rrule || '');
        const callId = typeof body.tool_use_id === 'string' ? body.tool_use_id.trim() : '';
        // The PostToolUse of the create call whose PreToolUse opened this entry (same tool_use_id): the app created the
        // automation during the call and counted its first fire from then. When the PreToolUse reading's first fire falls
        // inside the call, keep that reading: counted from the PostToolUse it would be the next day's (om-bci-desk-01,
        // Desktop 0.169: PreToolUse 14:10:53.3, app creation 14:10:58.4, next_run_at 14:11:00, PostToolUse 14:11:00.5; the
        // app ran that fire at the turn's end), which skips the wake-up settle. Otherwise the PostToolUse re-reads as before.
        const prior = heartbeatByKey.get(key);
        const fireInCall = eventName === 'PostToolUse' && !!callId && !!prior && prior.call_id === callId && !prior.consumed_ms
          && prior.fire_at_ms >= prior.created_ms && prior.fire_at_ms < nowMsVal;
        if (!fireInCall) {
          heartbeatByKey.set(key, {
            created_ms: nowMsVal,
            ...heartbeatSchedule(rrule, nowMsVal),
            id: String(toolInput.id || '').trim(),
            name: String(toolInput.name || '').trim(),
            ...(callId ? { call_id: callId } : {}),
          });
        }
      } else if (mode && mode !== 'create') {
        // delete/pause/update of a PENDING heartbeat = the model changed its plan mid-turn —
        // release the hold. During the WAKE turn (consumed) the same op is just cleanup of the
        // fired automation: the wake-active marker must survive until the wake turn's Stop, or
        // a stale transcript snapshot clears the watch seconds before the real finish.
        const hb = heartbeatByKey.get(key);
        if (hb && !hb.consumed_ms) heartbeatByKey.delete(key);
      }
    }
    if (eventName === 'UserPromptSubmit' && heartbeatByKey.has(key)) {
      // The heartbeat-fired wake (or a fresh human turn) landed — the new turn governs tracking.
      // Keep the entry, marked consumed: while the wake turn runs, a STALE transcript snapshot
      // (frozen at the pre-wake task_complete — the desktop capture-shape residual) must not
      // clear the watch through the transcript fallback (isCodexHeartbeatWakeActive).
      const hb = heartbeatByKey.get(key);
      if (!hb.consumed_ms) heartbeatByKey.set(key, { ...hb, consumed_ms: nowMsVal });
    }
    if (eventName === 'Stop' && heartbeatByKey.has(key)) {
      const hb = heartbeatByKey.get(key);
      if (hb.consumed_ms) {
        // The wake turn ended — its own Stop is the session's real terminal; drop the marker.
        heartbeatByKey.delete(key);
      } else if (!hb.hold_started_ms) {
        // The YIELD: the hold window is anchored here (codex defers the heartbeat's delivery
        // until the turn ends, so the wake lag is measured from this Stop — a heartbeat created
        // early in a long turn must not have its window pre-expired by the working time).
        heartbeatByKey.set(key, { ...hb, hold_started_ms: nowMsVal });
      }
    }

    // A spawn_agent PostToolUse registers the spawned worker itself (tool_response carries its
    // agent_id). A HOOKLESS worker — one that never calls a tool — otherwise emits no hooks at all,
    // so this registration is the only reason the parent's Stop is held while it works. last_ms =
    // spawn time; the worker stays "open" through the quiet window unless its notification (poller
    // path) or its own hooks close it.
    const spawnToolName = typeof body.tool_name === 'string' ? body.tool_name.trim() : '';
    if (eventName === 'PostToolUse' && spawnToolName === 'spawn_agent') {
      let response = body.tool_response;
      if (typeof response === 'string') {
        try { response = JSON.parse(response); } catch { response = null; }
      }
      const spawnedId =
        (response && typeof response === 'object' &&
          ((typeof response.agent_id === 'string' && response.agent_id.trim()) ||
            (typeof response.agentId === 'string' && response.agentId.trim()))) ||
        '';
      if (spawnedId) trackSubagent(spawnedId);
    }
    // hold-v2: the parent's own spawn (any namespace: codex-cli 0.167.1 names it collaborationspawn_agent, and its
    // response names only the task, no agent id) marks the parent turn. The worker's SubagentStart can land seconds
    // after the parent's Stop (live-rob-cli-01: 5 s after its spawn), so a Stop of a marked turn is left to the poller,
    // which reads the parent rollout's in-flight sub-agents (watch_tracker codexSubagentDoneHoldActive).
    if (!agentId && turnId && (eventName === 'PreToolUse' || eventName === 'PostToolUse') && /spawn_agent$/.test(spawnToolName)) {
      let turns = spawnTurnsByKey.get(key);
      if (!turns) {
        turns = new Set();
        spawnTurnsByKey.set(key, turns);
      }
      turns.delete(turnId);
      turns.add(turnId);
      while (turns.size > 16) turns.delete(turns.values().next().value);
    }

    // THIS event's tool (not the carried-over row's) — drives question-gate detection below.
    const eventToolName = typeof body.tool_name === 'string' ? body.tool_name.trim() : '';
    let generating = generatingFromEvent(eventName, row, eventToolName, agentId);
    const completion_hint = completionHintFromEvent(eventName, row, promptPreview, eventToolName, agentId, turnId);
    // WHEN this hint happened: stamped by the event that raised it (Stop, PermissionRequest, the
    // question gate's open edge) and carried while later events (SubagentStop, a reopen echo) only
    // carry the hint forward. The linked_at guards compare this, not updated_at, so a carried old
    // Stop cannot settle a watch re-linked to the session after that Stop.
    const freshHint = eventName === 'Stop' || eventName === 'PermissionRequest'
      || isCodexQuestionGateEvent(eventName, eventToolName, agentId);
    const completion_hint_at = !completion_hint ? '' : freshHint ? now : (row?.completion_hint_at || '');
    if (
      completion_hint &&
      (eventName === 'UserPromptSubmit' || eventName === 'SessionStart') &&
      row?.completion_hint &&
      samePromptPreview(row, promptPreview)
    ) {
      generating = false;
    }

    const snapshot = {
      provider: 'codex',
      event_id: `${Date.now()}-${seq}`,
      event_name: eventName,
      agent_id: agentId,
      session_id: sessionId || row?.session_id || '',
      turn_id: turnId || row?.turn_id || '',
      transcript_path: pickerTranscriptPath,
      picker_excluded: pickerExcluded,
      workspace_path:
        typeof body.workspace_path === 'string'
          ? body.workspace_path
          : typeof body.cwd === 'string'
            ? body.cwd
            : row?.workspace_path || '',
      model: typeof body.model === 'string' ? body.model : row?.model || '',
      permission_mode:
        typeof body.permission_mode === 'string' ? body.permission_mode : row?.permission_mode || '',
      source: typeof body.source === 'string' ? body.source : row?.source || '',
      remote_host:
        typeof body.remote_host === 'string'
          ? body.remote_host.trim()
          : row?.remote_host || '',
      prompt_preview: promptPreview || row?.prompt_preview || '',
      last_user_preview:
        eventName === 'UserPromptSubmit' && promptPreview
          ? promptPreview
          : row?.last_user_preview || promptPreview || '',
      // The turn that prompt belongs to, so a later prompt with the same words can be told apart
      // from a re-send of this one (namesNewTurn). '' when the prompt hook named no turn.
      last_user_turn_id:
        eventName === 'UserPromptSubmit' && promptPreview ? turnId : row?.last_user_turn_id || '',
      tool_name: typeof body.tool_name === 'string' ? body.tool_name : row?.tool_name || '',
      tool_use_id: typeof body.tool_use_id === 'string' ? body.tool_use_id : row?.tool_use_id || '',
      // WHEN the forward-filled tool id above was first observed. The id itself is carried forward
      // from the last hook that named one (`body.tool_use_id ?? row.tool_use_id`), so `updated_at`
      // says nothing about how old it is — and "at or before the gate instant, never a later one"
      // (lib/codex_gate_identity.js) is a question about the id's OWN time. Purely additive: a row
      // that never named a tool id keeps ''.
      tool_use_id_at:
        typeof body.tool_use_id === 'string' && body.tool_use_id ? now : row?.tool_use_id_at || '',
      tool_input: toolInput != null ? truncateDeep(toolInput) : row?.tool_input ?? null,
      tool_response: toolResponse != null ? truncateDeep(toolResponse) : row?.tool_response ?? null,
      stop_hook_active:
        typeof body.stop_hook_active === 'boolean' ? body.stop_hook_active : row?.stop_hook_active ?? null,
      last_assistant_message:
        typeof body.last_assistant_message === 'string'
          ? truncateString(body.last_assistant_message)
          : row?.last_assistant_message || '',
      generating,
      completion_hint,
      completion_hint_at,
      updated_at: now,
      raw_payload: truncateDeep(body),
    };

    bySessionId.set(key, snapshot);
    return { ok: true, snapshot };
  }

  function listSnapshots() {
    return [...bySessionId.values()].sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || ''));
  }

  // The store's row for this watch, WITHOUT the completion-hint filter — "which call is this
  // session's hook stream on right now?", which is a different question from "has it finished or
  // gated?". Same matching rules as getCompletionHintForTracking (session id, transcript-path
  // fallback, nothing at or before linked_at) so the two can never disagree about whose row it is.
  function snapshotMatchesTrackingIds(snap, tracking) {
    const wantedSession = normalizeSessionId(tracking?.session_id);
    const wantedTranscript = normalizeTranscriptPath(tracking?.transcript_path);
    if (wantedSession && snap.session_id && wantedSession === normalizeSessionId(snap.session_id)) return true;
    return !!(
      wantedTranscript &&
      snap.transcript_path &&
      wantedTranscript === normalizeTranscriptPath(snap.transcript_path)
    );
  }

  // [key, row] pairs a watch / picker row / snapshot may read: native id match AND its own
  // machine (hook_host_scope). Keys come along because the sub-agent and heartbeat maps share them.
  function entriesForTracking(tracking) {
    const keyOf = new Map();
    for (const [key, snap] of bySessionId.entries()) {
      if (snapshotMatchesTrackingIds(snap, tracking)) keyOf.set(snap, key);
    }
    return rowsForBinding([...keyOf.keys()], tracking).map((snap) => [keyOf.get(snap), snap]);
  }

  function identityRowForTracking(ideTracking) {
    const linkedAtMs = codexHookHintFloorMs(ideTracking);
    for (const [, snap] of entriesForTracking(ideTracking)) {
      if (linkedAtMs && (Date.parse(snap.updated_at || '') || 0) <= linkedAtMs) continue;
      return snap;
    }
    return null;
  }

  // The forward-filled tool id + WHEN it was first seen + which hook the row is currently on —
  // everything lib/codex_gate_identity.js needs to decide whether it is an honest candidate for a
  // gate's identity. Returns null when the session has never named a tool id.
  function attachGateIdentityEvidence(ideTracking) {
    attachCodexGateIdentityEvidence(ideTracking, getGateIdentityEvidence(ideTracking));
  }

  function getGateIdentityEvidence(ideTracking) {
    if (!ideTracking || ideTracking.provider !== 'codex') return null;
    const snap = identityRowForTracking(ideTracking);
    if (!snap || !snap.tool_use_id) return null;
    return {
      tool_use_id: snap.tool_use_id,
      tool_use_id_at_ms: Date.parse(snap.tool_use_id_at || '') || 0,
      event_name: snap.event_name || '',
    };
  }

  function getCompletionHintForTracking(ideTracking) {
    if (!ideTracking || ideTracking.provider !== 'codex') return null;
    // T5 / RT-B — hand the poller this session's gate-identity evidence on the SAME tick it asks
    // about this tracking. It is needed exactly when this function returns null: a gate the ROLLOUT
    // reported before the PermissionRequest hook landed (measured 226 ms of window on codex CLI
    // 0.150.1), where the rollout's `call_<22>` is not the `exec-<uuid>` the app-server gate, the
    // hooks and the approval log all join on.
    //
    // WHY IT RIDES ON THE TRACKING OBJECT and not on a dep of its own: this is the ONE dep both
    // production wirings already bind to this store — server.js:6269 and lib/signal_replay.js:1233
    // — and the latter sits inside buildCodexDeps, which is JUDGE-FENCED, so a new dep name would
    // reach the live server and NOT the replay. A Symbol keyed property never serializes into saved
    // state or a recording, never survives a `{...watchTracking}` clone, and cannot collide.
    attachGateIdentityEvidence(ideTracking);
    const linkedAtMs = codexHookHintFloorMs(ideTracking);
    for (const [, snap] of entriesForTracking(ideTracking)) {
      if (!snap.completion_hint) continue;
      if (linkedAtMs && (Date.parse(snap.completion_hint_at || snap.updated_at || '') || 0) <= linkedAtMs) continue;
      return snap;
    }
    return null;
  }

  // Side-map entry (sub-agents / heartbeat) for a watch/snapshot: the session's own-machine key
  // first, else any id-matching own-machine row that holds one.
  function sideEntryForTracking(sideMap, tracking) {
    const entries = entriesForTracking(tracking);
    const wantedSession = normalizeSessionId(tracking?.session_id);
    const ownKey = wantedSession ? scopedKey(hostScopeOf(tracking), wantedSession) : '';
    if (ownKey && sideMap.has(ownKey) && entries.some(([key]) => key === ownKey)) return sideMap.get(ownKey);
    for (const [key] of entries) {
      if (sideMap.has(key)) return sideMap.get(key);
    }
    return null;
  }

  // Sub-agent activity for a watch/snapshot (matched by session_id, transcript_path fallback, on
  // the tracking's own machine). Returns { agents: [{ agent_id, first_ms, last_ms, open_call_count }] }
  // — [] when none seen.
  function getSubagentActivity(tracking) {
    const agents = sideEntryForTracking(subagentsByKey, tracking);
    if (!agents || !agents.size) return { agents: [] };
    return {
      agents: [...agents.values()].map((a) => ({
        agent_id: a.agent_id,
        first_ms: a.first_ms,
        last_ms: a.last_ms,
        open_call_count: a.open_calls.size,
        stopped_ms: a.stopped_ms || 0,
        ...(a.lifecycle_hooks ? { lifecycle_hooks: true } : {}),
      })),
    };
  }

  // Hooks-only view for the push-path hold: is ANY sub-agent of this session still working
  // (in-flight call or activity inside the quiet window)? Notifications (transcript) are not
  // visible here — the watch poller applies them; this only defers the instant Stop-clear.
  // hold-v2: every worker without a SubagentStop defers the push-path clear to the poller, which
  // releases on the worker's notification or rollout terminal. `display` (picker "held" stamps and
  // the held-link anchor, never a clear decision) keeps the legacy windows for a worker whose engine
  // reports no lifecycle hooks, so an old engine's long-finished worker is not shown held forever.
  function hasOpenSubagentWork(tracking, opts = {}) {
    const nowMs = Number.isFinite(opts.nowMs) ? Number(opts.nowMs) : Date.now();
    return getSubagentActivity(tracking).agents.some((a) =>
      codexSubagentIsOpen(a, nowMs, opts.display && !a.lifecycle_hooks ? '' : holdPolicy));
  }

  // hold-v2 push path: is this the parent's Stop of a turn in which the parent spawned a sub-agent? The live server
  // then defers the instant Done to the poller, like a hook-seen open worker (see the spawn marks in ingestEvent).
  function stopTurnSpawned(snapshot) {
    if (!isCodexHoldV2(holdPolicy) || !snapshot || snapshot.event_name !== 'Stop' || snapshot.agent_id) return false;
    const turn = typeof snapshot.turn_id === 'string' ? snapshot.turn_id.trim() : '';
    const turns = turn ? sideEntryForTracking(spawnTurnsByKey, snapshot) : null;
    return !!turns && turns.has(turn);
  }

  function heartbeatForTracking(tracking) {
    return sideEntryForTracking(heartbeatByKey, tracking);
  }

  // Hooks-only view of the heartbeat hold (the push-path analog of hasOpenSubagentWork): is a
  // near-future self-scheduled heartbeat still pending for this session? Held until the wake's
  // UserPromptSubmit consumes it or its DTSTART + grace lapses (bounded — an app quit can't
  // hold forever).
  // opts.holdPolicy overrides the store's policy for one watch (codex_tracker codexWakeupHoldPolicy: the
  // hold-v2 settle only where the row serves the native-schedule indicator).
  function hasPendingHeartbeat(tracking, opts = {}) {
    const nowMs = Number.isFinite(opts.nowMs) ? Number(opts.nowMs) : Date.now();
    const policy = typeof opts.holdPolicy === 'string' ? opts.holdPolicy : holdPolicy;
    let hb = heartbeatForTracking(tracking);
    if (!hb || hb.consumed_ms) return false;
    // No explicit yield here: the anchor chain inside codexHeartbeatHoldsDone uses the
    // hold_started_ms stamped by the yield Stop's ingest (which runs before this hold is
    // consulted on the push path), falling back to created_ms pre-Stop.
    return codexHeartbeatHoldsDone(hb, 0, nowMs, policy);
  }

  // The heartbeat's WAKE turn is in flight: the wake consumed the pending heartbeat and the
  // session has not Stopped since. While true, a transcript-fallback 'done' is stale evidence
  // (the snapshot predates the wake — the desktop capture-shape residual) and must not clear
  // the watch; the wake turn's own Stop clears via the hint path. Bounded by the hold horizon
  // so a lost wake-Stop can't suppress the fallback forever.
  function isHeartbeatWakeActive(tracking, opts = {}) {
    const nowMs = Number.isFinite(opts.nowMs) ? Number(opts.nowMs) : Date.now();
    const hb = heartbeatForTracking(tracking);
    if (!hb || !hb.consumed_ms) return false;
    return nowMs - hb.consumed_ms < 10 * 60_000;
  }

  return {
    holdPolicy,
    getToken: () => token,
    verifyToken,
    ingestEvent,
    listSnapshots,
    getCompletionHintForTracking,
    getGateIdentityEvidence,
    getSubagentActivity,
    hasOpenSubagentWork,
    stopTurnSpawned,
    hasPendingHeartbeat,
    isHeartbeatWakeActive,
  };
}

module.exports = {
  VALID_EVENTS,
  GENERATING_EVENTS,
  CODEX_QUESTION_TOOL,
  CODEX_SUBAGENT_QUIET_MS,
  CODEX_SUBAGENT_INFLIGHT_STUCK_MS,
  codexSubagentIsOpen,
  isCodexQuestionGateEvent,
  createCodexHookStore,
  codexHookHintFloorMs,
  CODEX_GATE_IDENTITY_EVIDENCE,
  attachCodexGateIdentityEvidence,
  codexGateIdentityEvidenceOf,
  normalizeEventName,
  normalizeSessionId,
  generatingFromEvent,
  completionHintFromEvent,
  samePromptPreview,
};
