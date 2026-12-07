'use strict';

/*
 * grok_unified_records.js — stage 2 of the Grok unified-channel source (Grok CLI 2.0.9 runs Cursor's agent
 * host; stage 1 is lib/grok_unified_store.js + lib/grok_agent_host_log.js). Pure: decoded store snapshots and
 * the typed daemon-log events bound to them in, records in the legacy Grok vocabulary out, so the existing
 * folds in lib/grok_session_tracker.js (grokTurnCompletedSince, grokWatchActiveGenerationSince, the picker
 * classifier) serve a unified session unchanged:
 *
 *   events  (events.jsonl vocabulary, ISO `ts`): turn_started {session_id, turn_number, model_id, request_id}
 *           / tool_started / tool_completed {tool_name, tool_call_id, outcome} / permission_requested /
 *           permission_resolved {tool_name, tool_call_id, wait_ms} / turn_ended {outcome completed|cancelled}.
 *           AskQuestion is written as tool_name `ask_user_question`, the name the fold reads as the question.
 *   updates (updates.jsonl bookends, `_meta.agentTimestampMs`): subagent_spawned / subagent_finished
 *           {child_session_id}, task_backgrounded {task_id} / task_completed {task_snapshot.task_id}.
 *
 * Where each record comes from (field numbers: lib/grok_unified_store.js):
 *   turn_started    turn 17.3, else root 52.3 for the current generation (both via the decoder), else the user
 *                   node's ms (25). turn_ended: done = turn 17.4; cancelled = turn 1000.5.9 with its reason, or
 *                   17.4 with none for a turn with no 1000 block (a wake or sub-agent turn: the decoder's rule).
 *                   A running turn has no end; an unrecognized status (decoder 'unknown') has none either, and
 *                   such a turn is never served as a state: when it is the latest turn of the watched conversation
 *                   or of a sub-agent still in flight, `unknown` lists it and the tracker serves the reading Unknown
 *                   (docs/MAINTENANCE.md "Seen but unreadable"), never Working, Done or Cancelled.
 *   tool rows       finished steps: step 59 / 60 and the tool result's status. A call still running is in root 4
 *                   (an AskQuestion also has its step, written with a start and no end when the question is shown;
 *                   a step without its end is never a finished call): its tool_started carries root 4's own stated
 *                   start (pendingToolCallStartedAtMs, via the decoder: `ts_source: 'stated'`), else its unfinished
 *                   step's start, else the store's last write (meta.updatedAtMs,
 *                   `ts_source: 'store-last-write'`). A root-4 call left over from an earlier turn (the decoder's
 *                   stale guard) or one the daemon log ended with the user's cancel (error=cancel_action) is never
 *                   part of the running turn: no running row, no gate.
 *   gates           Shell permission: a shown prompt ("requesting shell approval") for a tool call of the
 *                   conversation's running turn (exact: the store's own call id, or a line that names the
 *                   conversation) with no allow/deny line, no tool end and no stored result. "approval gate
 *                   reached" alone is not a gate: an auto-allowed command logs it and "allowed" at once with no
 *                   request (every prompt a user answered logged the request, 5 of 5), so a read between the two
 *                   lines must not flash Blocked; the feed (lib/grok_unified_live_adapter.js) applies the same rule.
 *                   Write permission: the same gate, opened by the write executor's handleBlockReason watchdog line,
 *                   which names the call only by its toolId (no conversation id), so it binds only to the store's
 *                   own call of the running turn (root 4); closed by the call's end line (success; failure when
 *                   denied; aborted when the turn is cancelled), its stored result, or the turn's end or cancel in
 *                   the store, never by a timer. The line is written 3 s into the wait, so served Blocked starts
 *                   ~3 s after the prompt (accepted) while the gate keeps its call's stated start; a Write answered
 *                   within 3 s is never Blocked, and an Edit (StrReplace) prompt logs nothing at all (known limits,
 *                   lib/grok_agent_host_log.js).
 *                   Question:
 *                   the AskQuestion call in root 4 with no result and no step end (2.0.9 writes its step when the
 *                   question is shown and states the step's end, 60, when it is answered: live capture 2026-12-04,
 *                   a5-question; the store alone binds it exactly; the log adds the answered state, before the
 *                   step's end lands). An AskQuestion start the store does not name binds only when exactly one
 *                   conversation of that daemon has an open turn and the daemon names no conversation outside
 *                   the view; otherwise it is reported in `unattributed` and not served.
 *                   Clocks: nothing is written while a gate waits, so a pending gate opens at its call's stated
 *                   start (root 4), else its unfinished step's start, else the store's last write (all stable
 *                   across restarts; the feed's question wait starts at the same stated clock). A resolved gate of
 *                   the running turn is served as a requested/resolved pair (the resume edge): opened at the call's
 *                   step 59, else its stated start, else the turn's own clock; resolved at the daemon-log clock of
 *                   the first allow/deny/end line (`ts_source:
 *                   'log-observed'`: the log file's mtime at the read that first saw it, capped at that read),
 *                   else step 60, else the store's last write. Gates of a finished turn are not served.
 *   sub-agents      a Task call (static Task, or CallDynamicTool naming Task) of any turn linked to a child session
 *                   (the child's first user message id `subagent-task-<toolCallId>`; links are found by the caller:
 *                   every latest-turn Task call, and an earlier turn's while its child still has open work or ran
 *                   after the watched session's latest turn began): spawned at the child's meta.createdAtMs;
 *                   finished once the Task call has its result and neither the child nor any sub-agent it linked
 *                   is in flight (childInFlight), at the latest of step 60, root 16's recorded ms, the child's last
 *                   turn end and its descendants' last turn ends. A sub-agent woken after it handed back is in
 *                   flight again until that turn ends, at any depth. A child spawned before the watched session's
 *                   latest turn began that is in flight in that turn (or ran in it) is announced again at its own
 *                   latest turn's start, never before that latest turn's start (the native wire's re-announce of a
 *                   woken child: attempt_id = the woken turn's request id, effective_context_source "resumed"), so
 *                   the tracker, which counts a sub-agent's bookends from the latest turn's start, counts it.
 *   background      a Shell result with isBackground (started at its step 60, the hand-off) and root 1000
 *                   (finished at 1000.2.5). Ids are the shell id (the id the wake prompt names), else the call id.
 *                   The watched session's updates also carry its in-view descendants' jobs ("whichever agent
 *                   started it", hold policy), prefixed `<child id>:`.
 * A child conversation's events also carry the gates of its own in-flight descendants (the tracker reads direct
 * children only), so a gate at any depth surfaces on the watched root as Blocked ("Which state wins").
 * The one exception to "Gates of a finished turn are not served" is a finished latest turn's: a sub-agent's keeps its
 * resolved gates as pairs (never pending) while the log is read, and a child carries a finished descendant's pairs
 * opened in its own latest turn. The tracker's resume proof for a watch paused at a sub-agent's gate reads that
 * sub-agent's answered pair (lib/grok_session_tracker.js grokChildGateResolution, the resumeOnly read of a child that
 * finished after the pause, as the 1.x child events.jsonl keeps it): a sub-agent whose turn ended within a poll of its
 * last answer otherwise lost the pair, and the row stayed Blocked until the root's turn ended (live capture
 * 2026-12-04, c1-basic-sub-agent and c2-sequential-sub-agent). The watched root's own finished latest turn keeps its
 * pairs the same way: a watch paused at the root's permission whose answer, tool result and turn end all land between
 * two polls resumes on the answered pair (the tracker's paused read), instead of staying Blocked until the turn's
 * completion is released (live capture 2026-12-04, d1-background-task: Blocked 17.8 s after the curl gate's answer
 * while the hold-v2 stop hold held the completion). Every pair comes before every waiting gate in a
 * conversation's events: the fold reads them in order and a resolve closes whatever gate is open. Within a turn the
 * pairs and finished calls are served in the order they closed (each kept whole), as events.jsonl writes them: the
 * fold's resume edge is the last resolve it reads (conversationEvents).
 * A routed turn: the 2.0.9 store can write a short turn only once it has ended (live captures 2026-12-04: a 2.1 s wake
 * turn in d2-supervised-short and a 2.2 s one in c5 sub-agent-parent-early-done, each first written at its end), but the
 * daemon logs its `turn_routing` line when the turn starts, naming the turn by its generation id, which is the store
 * turn's own request id (exact, every turn of batch D and c5). While the log is read, a conversation's latest routed
 * turn that no store turn names, observed after its latest store turn ended (or with none), is a running turn from the
 * line's observed clock: its turn_started (`ts_source: 'log-observed'`) closes that conversation's events, until the
 * store writes that turn. Bounded: a routed turn the store has not written within ROUTED_TURN_BOUND_MS of the line is
 * no longer served (a long turn is written while it runs, within ~2 s: d3-checkin). It holds for the watched session
 * and for every sub-agent in the view (one the caller linked): a sub-agent with a routed turn is in flight
 * (childInFlight), re-announced from the line and named as woken from it (rootUpdates `wakes`). Live capture
 * 2026-12-04, d5 background-sub-agent: the sub-agent's own job ended at 60.27 s and woke it for a 1.7 s turn (routed
 * at 60.28 s, first written at its end, 62.31 s); with the watched session idle and Done, no read saw it running, so the
 * row never returned to Working for it.
 * A routed turn is read only from a line whose clock dates it: a line the reader caught up on (its first read of a log
 * that was already there, as after an Orchestra restart) is clocked at its printed time when it has one (a wake turn's
 * routing line does: every line of a wake turn is a clock line), and a clockless one is marked catch_up and never
 * starts a routed turn (lib/grok_agent_host_log.js clockDaemonLogEvents). Before this, every caught-up line took the
 * log's latest write time, so after a restart an old routing line whose turn the store never wrote read as a turn
 * started a moment ago and turned a Done row back to Working for up to ROUTED_TURN_BOUND_MS.
 *
 * Never invented: no `_meta.eventId` / promptIndex joins (the 1.x feed enrichers stay off), no record without a
 * stated or observed clock, no gate from a line that cannot be bound to a conversation by identifiers.
 */

const { stripUserQueryEnvelope, parseGrokUpdatesRecords, GROK_QUESTION_TOOL } = require('./grok_session_tracker');
const { toolCallConversations } = require('./grok_agent_host_log');

const MAX_TURNS = 500;
const MAX_DEPTH = 8;
// A routed turn (see the header) is served for at most this long after its log line without the store writing it.
const ROUTED_TURN_BOUND_MS = 30_000;

const finite = (v) => typeof v === 'number' && Number.isFinite(v);
const iso = (ms) => new Date(ms).toISOString();

function isTaskSpawnCall(call) {
  return !!call && (call.tool_name === 'Task' || (call.tool_name === 'CallDynamicTool' && call.dynamic_tool_name === 'Task'));
}

function isQuestionCall(call, logState) {
  return (!!call && call.tool_name === 'AskQuestion') || (!!logState && logState.harness === 'AskQuestion');
}

/** The tool name a record carries: the dynamic tool's own name, AskQuestion as the fold's question tool. */
function recordToolName(call, logState) {
  if (isQuestionCall(call, logState)) return GROK_QUESTION_TOOL;
  return (call && (call.dynamic_tool_name || call.tool_name)) || (logState && logState.harness) || 'unknown';
}

function turnOwnMs(turn) {
  const ms = Math.max(finite(turn && turn.started_ms) ? turn.started_ms : 0, finite(turn && turn.user_message_ms) ? turn.user_message_ms : 0);
  return ms > 0 ? ms : null;
}

function turnStartMs(turn) {
  if (finite(turn.started_ms)) return turn.started_ms;
  return finite(turn.user_message_ms) ? turn.user_message_ms : null;
}

function latestTurnOf(decoded) {
  return decoded && Array.isArray(decoded.turns) && decoded.turns.length ? decoded.turns[decoded.turns.length - 1] : null;
}

/** A conversation's latest turn start (its own clock, else its user message's), null with no turn or no clock. */
function latestTurnStartMs(decoded) {
  const last = latestTurnOf(decoded);
  return last ? turnStartMs(last) : null;
}

function runningTurn(decoded) {
  const last = latestTurnOf(decoded);
  return last && last.status === 'running' ? last : null;
}

function storeLastWriteMs(decoded) {
  return decoded && finite(decoded.updated_ms) ? decoded.updated_ms : null;
}

/**
 * The conversation's routed turn (see the header): the latest `turn_routing` line naming it whose generation id is
 * no store turn's request id, observed at or after its latest store turn's end (a store turn still running, or of an
 * unknown status, has none), at most ROUTED_TURN_BOUND_MS before `nowMs` and not after it, and not a caught-up line of
 * unknown time (catch_up); as { started_ms, request_id } (started_ms: the line's observed clock), else null.
 */
function routedTurnOf(convId, decoded, logEvents, nowMs) {
  if (!finite(nowMs) || !Array.isArray(logEvents)) return null;
  const latest = latestTurnOf(decoded);
  if (latest && !(latest.status === 'done' || latest.status === 'cancelled')) return null;
  const floor = latest ? (finite(latest.ended_ms) ? latest.ended_ms : null) : -Infinity;
  if (floor === null) return null;
  const known = new Set((decoded.turns || []).map((t) => t.request_id).filter(Boolean));
  let hit = null;
  for (const e of logEvents) {
    if (!e || e.kind !== 'turn_routing' || e.catch_up === true || e.conversation_id !== convId || typeof e.generation_uuid !== 'string' || !e.generation_uuid) continue;
    if (known.has(e.generation_uuid) || !finite(e.clock_ms) || e.clock_ms < floor || e.clock_ms > nowMs) continue;
    if (nowMs - e.clock_ms > ROUTED_TURN_BOUND_MS) continue;
    if (!hit || e.clock_ms >= hit.clock_ms) hit = e;
  }
  return hit ? { started_ms: hit.clock_ms, request_id: hit.generation_uuid } : null;
}

/**
 * Per tool call, what the daemon log says (events in file order, each with `clock_ms`, the read's log clock).
 * Conversation attribution comes only from lines carrying both ids (lib/grok_agent_host_log.js).
 */
function logCallStates(events) {
  const states = new Map();
  const conv = toolCallConversations(events || []).map;
  const get = (id) => {
    if (!states.has(id)) states.set(id, { harness: null, started: false, reached: false, requested: false, gate: null,
      allowed: false, denied: false, ended: false, cancelled: false, gate_clock_ms: null, resolved_clock_ms: null, conversation_id: null });
    return states.get(id);
  };
  for (const e of events || []) {
    if (!e || !e.tool_call_id) continue;
    const s = get(e.tool_call_id);
    const clock = finite(e.clock_ms) ? e.clock_ms : null;
    switch (e.kind) {
      case 'tool_call_start':
        s.started = true;
        if (e.harness_tool_name) s.harness = e.harness_tool_name;
        break;
      case 'approval_gate_reached':
      case 'approval_requested':
        if (e.kind === 'approval_gate_reached') { s.reached = true; s.gate = e.gate || s.gate; } else s.requested = true;
        if (s.gate_clock_ms === null) s.gate_clock_ms = clock;
        break;
      case 'approval_allowed':
      case 'approval_denied':
      case 'tool_call_success':
      case 'tool_call_error':
        if (e.kind === 'approval_allowed') s.allowed = true;
        else if (e.kind === 'approval_denied') s.denied = true;
        else { s.ended = true; if (e.harness_tool_name && !s.harness) s.harness = e.harness_tool_name; }
        // The user's cancel ends a call with error=cancel_action (lib/grok_agent_host_log.js): its turn was cancelled.
        if (e.kind === 'tool_call_error' && e.error === 'cancel_action') s.cancelled = true;
        if (s.resolved_clock_ms === null) s.resolved_clock_ms = clock;
        break;
      default:
        break;
    }
  }
  for (const [id, c] of conv) get(id).conversation_id = c;
  return states;
}

/** Conversation ids the daemon log names (routing, attribution, background lines). */
function logConversationIds(events) {
  const ids = new Set();
  for (const e of events || []) {
    for (const key of ['conversation_id', 'child_conversation_id']) if (e && typeof e[key] === 'string') ids.add(e[key]);
  }
  return ids;
}

function stepOf(decoded, toolCallId) {
  for (const t of decoded.turns || []) {
    for (const s of t.tool_steps || []) if (s.tool_call_id === toolCallId) return s;
  }
  return null;
}

/**
 * Gate binding, pure. conversations: Map<id, decoded>; subagents: the conversation ids whose finished latest turn
 * keeps its resolved gates (grokUnifiedRecords passes every conversation, the root included; see the header). Returns { byConversation: Map<id, {pending,
 * resolved}>, unattributed: [...], cancelled: Set<tool call id> } where each gate is { conversation_id, tool_call_id,
 * kind, tool_name, pending, open_ms, open_source, resolved_ms?, resolved_source?, gate }; `cancelled` names the calls
 * the log ended with the user's cancel.
 */
function bindUnifiedGates({ conversations, logEvents = [], logAvailable = false, subagents = null } = {}) {
  const states = logCallStates(logAvailable ? logEvents : []);
  const cancelled = new Set([...states].filter(([, s]) => s.cancelled).map(([id]) => id));
  const byConversation = new Map();
  const known = new Set();
  for (const d of conversations.values()) for (const c of d.tool_calls || []) known.add(c.tool_call_id);
  const add = (convId, gate) => {
    if (!byConversation.has(convId)) byConversation.set(convId, { pending: [], resolved: [] });
    byConversation.get(convId)[gate.pending ? 'pending' : 'resolved'].push(gate);
  };
  const resolvedClock = (d, call, s, step) => {
    if (s && finite(s.resolved_clock_ms)) return { ms: s.resolved_clock_ms, source: 'log-observed' };
    if (step && finite(step.ended_ms)) return { ms: step.ended_ms, source: 'stated' };
    const w = storeLastWriteMs(d);
    return w === null ? null : { ms: w, source: 'store-last-write' };
  };
  for (const [convId, d] of conversations) {
    const running = runningTurn(d);
    // A finished latest turn keeps its resolved gates (pairs only, never pending; see the header).
    const latest = latestTurnOf(d);
    const turn = running || (subagents && subagents.has(convId) && latest && (latest.status === 'done' || latest.status === 'cancelled')
      ? latest : null);
    if (!turn) continue;
    const own = turnOwnMs(turn);
    const lastWrite = storeLastWriteMs(d) ?? own;
    for (const call of d.tool_calls || []) {
      // A call of another turn (a left-over root-4 call has no turn), or one the user's cancel ended, is never a gate
      // of this turn: a stale AskQuestion must not read as a pending question.
      if (call.request_id !== turn.request_id || cancelled.has(call.tool_call_id)) continue;
      const s = states.get(call.tool_call_id) || null;
      const step = stepOf(d, call.tool_call_id);
      // A step is finished once it states its end (60). Most steps are written when their call ends, but AskQuestion's
      // is written when the question is shown (59 only) and gets its end when answered: a step alone is no answer.
      const finished = step && finite(step.ended_ms) ? step : null;
      const name = recordToolName(call, s);
      // Running: a call of the running turn with no result and no finished step (in root 4 while it runs, on 2.0.9).
      const live = !!running && !call.result_present && !finished;
      // The pending call's own stated start (root 4), else its step's start, else the store's last write.
      const opened = finite(call.started_ms) ? { ms: call.started_ms, source: 'stated' }
        : step && finite(step.started_ms) ? { ms: step.started_ms, source: 'stated' }
          : lastWrite !== null ? { ms: lastWrite, source: 'store-last-write' } : null;
      if (isQuestionCall(call, s)) {
        // The AskQuestion call waits for the user's answer for its whole life: exact by the store's own id.
        const answered = call.result_present || (s && s.ended) || !!finished;
        if (!answered && live && opened) {
          add(convId, { conversation_id: convId, tool_call_id: call.tool_call_id, kind: 'question', tool_name: name, pending: true,
            open_ms: opened.ms, open_source: opened.source, gate: null });
        } else if (answered && !finished) {
          // Answered, its step not finished yet: the pair carries the answer edge until the step's end lands.
          const r = resolvedClock(d, call, s, step);
          const start = finite(call.started_ms) ? call.started_ms : step && finite(step.started_ms) ? step.started_ms : own;
          if (r && start !== null) add(convId, { conversation_id: convId, tool_call_id: call.tool_call_id, kind: 'question', tool_name: name,
            pending: false, open_ms: Math.min(start, r.ms), open_source: 'stated', resolved_ms: r.ms, resolved_source: r.source, gate: null });
        }
        continue;
      }
      // Only a shown prompt is a gate (see the header): "reached" alone is the auto-allow check.
      if (!s || !s.requested) continue;
      const resolved = s.allowed || s.denied || s.ended || call.result_present;
      if (!resolved && live && opened) {
        add(convId, { conversation_id: convId, tool_call_id: call.tool_call_id, kind: 'permission', tool_name: name, pending: true,
          open_ms: opened.ms, open_source: opened.source, gate: s.gate, prompt_shown: s.requested });
      } else if (resolved) {
        const open = step && finite(step.started_ms) ? step.started_ms : finite(call.started_ms) ? call.started_ms : own;
        const r = resolvedClock(d, call, s, step);
        if (open !== null && r) add(convId, { conversation_id: convId, tool_call_id: call.tool_call_id, kind: 'permission', tool_name: name,
          pending: false, open_ms: open, open_source: 'stated', resolved_ms: Math.max(open, r.ms), resolved_source: r.source, gate: s.gate });
      }
    }
  }
  // Log lines for calls no decoded store names yet: a Shell gate bound by the line's own conversation id; an
  // AskQuestion start (no conversation id on 2.0.9) only under the one-open-conversation rule.
  const unattributed = [];
  const orphanQuestions = [];
  for (const [id, s] of states) {
    if (known.has(id) || s.allowed || s.denied || s.ended) continue;
    if (s.requested) {
      const d = s.conversation_id ? conversations.get(s.conversation_id) : null;
      const turn = d ? runningTurn(d) : null;
      const at = d ? storeLastWriteMs(d) ?? turnOwnMs(turn) : null;
      if (turn && at !== null) {
        add(s.conversation_id, { conversation_id: s.conversation_id, tool_call_id: id, kind: 'permission', tool_name: s.harness || 'Shell',
          pending: true, open_ms: at, open_source: 'store-last-write', gate: s.gate, prompt_shown: s.requested, bound_by: 'log-conversation' });
      } else unattributed.push({ tool_call_id: id, kind: 'permission', reason: s.conversation_id ? 'conversation-not-open-in-view' : 'no-conversation' });
    } else if (s.started && s.harness === 'AskQuestion') orphanQuestions.push(id);
  }
  if (orphanQuestions.length) {
    const open = [...conversations].filter(([, d]) => runningTurn(d)).map(([id]) => id);
    const outside = [...logConversationIds(logEvents)].some((id) => !conversations.has(id));
    for (const id of orphanQuestions) {
      if (open.length === 1 && !outside) {
        const d = conversations.get(open[0]);
        const at = storeLastWriteMs(d) ?? turnOwnMs(runningTurn(d));
        if (at !== null) {
          add(open[0], { conversation_id: open[0], tool_call_id: id, kind: 'question', tool_name: GROK_QUESTION_TOOL, pending: true,
            open_ms: at, open_source: 'store-last-write', gate: null, bound_by: 'single-open-conversation' });
          continue;
        }
      }
      unattributed.push({ tool_call_id: id, kind: 'question', reason: open.length === 1 ? 'daemon-names-other-conversations' : `${open.length}-open-conversations` });
    }
  }
  return { byConversation, unattributed, cancelled };
}

function gateRecords(gate, extra = {}) {
  const base = { tool_name: gate.tool_name, tool_call_id: gate.tool_call_id, ...extra };
  if (gate.kind === 'question') {
    const out = [{ type: 'tool_started', ts: iso(gate.open_ms), ...base, ts_source: gate.open_source }];
    if (!gate.pending) out.push({ type: 'tool_completed', ts: iso(gate.resolved_ms), ...base, outcome: 'completed', ts_source: gate.resolved_source });
    return out;
  }
  const out = [{ type: 'permission_requested', ts: iso(gate.open_ms), ...base, ts_source: gate.open_source }];
  if (!gate.pending) {
    out.push({ type: 'permission_resolved', ts: iso(gate.resolved_ms), ...base, wait_ms: Math.max(0, gate.resolved_ms - gate.open_ms),
      ts_source: gate.resolved_source });
  }
  return out;
}

/** When a linked child handed back: its Task call's step end, else root 16's recorded ms for it; null when neither is stated. */
function handBackMs(parent, call, childId) {
  const step = stepOf(parent, call.tool_call_id);
  if (step && finite(step.ended_ms)) return step.ended_ms;
  const entry = (parent.children || []).find((c) => c.session_id === childId);
  return entry && finite(entry.recorded_ms) ? entry.recorded_ms : null;
}

/**
 * Hold policy ("at every depth"): a sub-agent is in flight from its start until it hands its result back, and again
 * while a turn after its hand-back runs. A linked child is in flight while its Task call has no result, its latest turn
 * runs, or a sub-agent it linked (any linked Task call, recursively) is in flight: e.g. a grandchild woken by its own
 * background job after it and its parent handed back. A latest turn in a state the decoder does not recognize may be
 * running, so it counts too, unless it is the turn that handed back: it started at or before the hand-back (the Task
 * step end, else root 16) or, with neither clock, it is the child's only turn.
 *
 * Which Task calls are linked is the caller's (lib/grok_unified_io.js childLinks): every Task call of a conversation's
 * latest turn, and an earlier turn's while its child (or a sub-agent it linked) has open work (a running or unreadable
 * latest turn, a background job with no finish entry) or ran after the watched session's latest turn began. A
 * background child that outlives its parent's turn, and its own jobs, so stay counted after the parent's next (wake)
 * turn begins. A watch served Done re-arms when a sub-agent in flight at any depth started a later turn (its second or
 * later, running in its store or routed) after the Done, whichever turn of the watched session it was spawned in: each
 * in-flight child of the watched session is named from the newest such start in its subtree (`wakes` below,
 * childWakeMs; the generation read's subagent_wake). The re-armed watch then follows the woken sub-agent until it ends:
 * Working, and Blocked while it waits on a gate (a gate already open at the re-arm is read, and served, one read later).
 *
 * Known limits (see docs/MAINTENANCE.md hold policy):
 *   - A sub-agent that survived a Stop into a later parent turn is not linked from that turn (its Task call was in the
 *     cancelled turn's root 4, which the next turn rewrites, and root 16 lists it only once the call ends), and the
 *     shared fold has no cancel hold for a surviving sub-agent on any Grok route; the row is Working while the later
 *     turn runs, then Done or Cancelled from the parent alone.
 *   - An earlier-turn sub-agent's re-announce is never dated before the watched session's latest turn start (the
 *     tracker counts sub-agent bookends from there), so a gate it opened before that start and still holds reads as
 *     Working, not Blocked, until it is answered; a gate it opens after reads Blocked.
 *   - A sub-agent that wakes and ends between two reads of a watch already served Done is not seen (the re-arm reads a
 *     sub-agent in flight: a running store turn, or a routed one the store has not written yet).
 *   - The background stop hold runs from the watched session's own last turn end: a job a sub-agent starts in a turn
 *     after that end is listed but holds no Working of its own once that sub-agent ends.
 */
function childInFlight(parent, call, child, walk = { linksOf: new Map(), conversations: new Map(), depth: 1, seen: new Set(), routed: null }) {
  if (!call.result_present) return true;
  // A turn the log routed for it that its store has not written yet (routedTurnOf; see the header) runs.
  if (child && walk.routed && walk.routed.has(child.session_id)) return true;
  const last = latestTurnOf(child);
  if (!last) return false;
  if (last.status === 'running') return true;
  if (last.status === 'unknown') {
    const handedBack = handBackMs(parent, call, child.session_id);
    const start = turnStartMs(last);
    if (handedBack !== null && start !== null ? start > handedBack : child.turns.length > 1) return true;
  }
  return subtreeInFlight(child, walk);
}

/** Whether any sub-agent a conversation linked (any linked Task call: see childInFlight) is in flight, recursively. */
function subtreeInFlight(conv, { linksOf, conversations, depth, seen, routed = null }) {
  const id = conv && conv.session_id;
  const links = id ? linksOf.get(id) : null;
  if (!links || depth > MAX_DEPTH || seen.has(id)) return false;
  const next = { linksOf, conversations, depth: depth + 1, seen: new Set([...seen, id]), routed };
  for (const call of conv.tool_calls || []) {
    if (!isTaskSpawnCall(call)) continue;
    const childId = links.get(call.tool_call_id);
    if (childId && childInFlight(conv, call, conversations.get(childId), next)) return true;
  }
  return false;
}

/**
 * A conversation's own wake start: its routed turn's (routedTurnOf), else its running latest turn's, when that turn is
 * its second or later (its first turn is its spawn, never a wake); else null.
 */
function ownWakeMs(conv, routed) {
  const turns = (conv && conv.turns) || [];
  const r = routed && conv ? routed.get(conv.session_id) : null;
  if (r) return turns.length >= 1 && finite(r.started_ms) ? r.started_ms : null;
  const last = latestTurnOf(conv);
  if (!last || last.status !== 'running' || turns.length < 2) return null;
  const start = turnStartMs(last);
  return finite(start) ? start : null;
}

/**
 * The newest wake start in a linked child's in-flight subtree: null unless childInFlight admits the child; else the
 * latest ownWakeMs of the child and of every sub-agent below it that childInFlight admits (the same walk as
 * subtreeInFlight), or null when none of them is in a wake turn (e.g. a first turn still running). A grandchild woken by
 * its own job after everything handed back is thus named through the child it hangs under (rootUpdates `wakes`).
 */
function childWakeMs(parent, call, child, walk) {
  if (!child || !childInFlight(parent, call, child, walk)) return null;
  let newest = ownWakeMs(child, walk.routed);
  const id = child.session_id;
  const links = id ? walk.linksOf.get(id) : null;
  if (!links || walk.depth > MAX_DEPTH || walk.seen.has(id)) return newest;
  const next = { ...walk, depth: walk.depth + 1, seen: new Set([...walk.seen, id]) };
  for (const c of child.tool_calls || []) {
    if (!isTaskSpawnCall(c)) continue;
    const kidId = links.get(c.tool_call_id);
    const ms = kidId ? childWakeMs(child, c, walk.conversations.get(kidId), next) : null;
    if (finite(ms) && !(finite(newest) && newest >= ms)) newest = ms;
  }
  return newest;
}

/**
 * Whether a conversation itself still has open work or did something after `horizonMs` (the watched session's latest
 * turn start): its latest turn runs or cannot be told, a background job of its own has no finish entry (root 1000; a
 * killed job has one), or its last turn end or a job's end is after the horizon. The caller keeps an earlier turn's
 * sub-agent linked while this holds for it or for a sub-agent it linked (lib/grok_unified_io.js childLinks).
 */
function ownWorkOpenSince(decoded, horizonMs) {
  const last = latestTurnOf(decoded);
  if (last && (last.status === 'running' || last.status === 'unknown')) return true;
  if (last && finite(last.ended_ms) && last.ended_ms > horizonMs) return true;
  for (const b of (decoded && decoded.background_tasks) || []) {
    const end = b.completion && finite(b.completion.completed_ms) ? b.completion.completed_ms : null;
    if (end === null || end > horizonMs) return true;
  }
  return false;
}

/** The latest turn end of every sub-agent a conversation linked, recursively (a woken descendant ends after its parent). */
function subtreeEndMs(conv, linksOf, conversations, depth = 1, seen = new Set()) {
  const id = conv && conv.session_id;
  const links = id ? linksOf.get(id) : null;
  if (!links || depth > MAX_DEPTH || seen.has(id)) return null;
  let end = null;
  for (const childId of links.values()) {
    const child = conversations.get(childId);
    const own = latestTurnOf(child);
    for (const ms of [own && own.ended_ms, subtreeEndMs(child, linksOf, conversations, depth + 1, new Set([...seen, id]))]) {
      if (finite(ms) && (end === null || ms > end)) end = ms;
    }
  }
  return end;
}

/**
 * In-flight children of a conversation: the children of its linked Task calls that childInFlight admits. routed: the
 * view's routed turns by conversation id (routedTurnOf), else none.
 */
function inFlightChildren(decoded, links, conversations, linksOf = new Map(), routed = null) {
  const out = [];
  if (!latestTurnOf(decoded)) return out;
  const walk = { linksOf, conversations, depth: 1, seen: new Set([decoded.session_id]), routed };
  for (const call of decoded.tool_calls || []) {
    if (!isTaskSpawnCall(call)) continue;
    const childId = links.get(call.tool_call_id);
    if (childId && childInFlight(decoded, call, conversations.get(childId), walk)) out.push(childId);
  }
  return out;
}

function descendantsOf(rootId, linksOf, conversations, inFlightOnly, routed = null) {
  const out = [];
  const seen = new Set([rootId]);
  const walk = (id, depth) => {
    if (depth > MAX_DEPTH) return;
    const d = conversations.get(id);
    if (!d) return;
    const links = linksOf.get(id) || new Map();
    const kids = inFlightOnly ? inFlightChildren(d, links, conversations, linksOf, routed) : [...links.values()];
    for (const kid of kids) {
      if (seen.has(kid)) continue;
      seen.add(kid);
      out.push(kid);
      walk(kid, depth + 1);
    }
  };
  walk(rootId, 1);
  return out;
}

/**
 * Conversations whose current state the reader cannot tell (lib/grok_unified_store.js turn status 'unknown': a terminal
 * shape it does not recognize, or a turn blob missing or undecodable): the watched conversation's latest turn, or the
 * latest turn of a sub-agent still in flight at any depth. [{ conversation_id, reason }]; the tracker serves the reading
 * Unknown, never a definite state.
 */
function unknownStates(rootId, conversations, linksOf, routed = null) {
  const reasonOf = (d) => {
    const last = latestTurnOf(d);
    return last && last.status === 'unknown' ? (last.unreadable ? 'turn-unreadable' : 'turn-status-unknown') : null;
  };
  const out = [];
  for (const id of [rootId, ...descendantsOf(rootId, linksOf, conversations, true, routed)]) {
    const reason = reasonOf(conversations.get(id));
    if (reason) out.push({ conversation_id: id, reason });
  }
  return out;
}

/**
 * One conversation's events. foldedGates: its in-flight descendants' gates; foldedEnded: its finished descendants'
 * pairs. The fold reads records in order and a resolve closes whatever gate is open, so every pair comes before every
 * waiting gate (a pair after a waiting gate would hide it). A turn's settled units (a finished call's start and end
 * rows, an answered gate's pair) are served whole, in the order they closed: the fold's resume edge is its last
 * resolve, so a question answered after earlier permission answers of the same turn must come after their pairs
 * (live capture 2026-12-04, e2-todo: the answered question's step came before two earlier Write answers, the resume
 * edge read the second Write's answer, before the question was shown, and the row stayed Blocked on the answered
 * question). A unit is never split: the child's resume proof pairs each opening with the next close of its tool
 * name (lib/grok_session_tracker.js grokChildGateResolution).
 */
function conversationEvents(convId, d, gates, notes, foldedGates = [], cancelledCalls = new Set(), foldedEnded = [], routed = null) {
  const events = [];
  const carried = (g) => gateRecords(g, { agent_session_id: g.conversation_id });
  const foldedPairs = foldedGates.filter((g) => !g.pending);
  const foldedWaiting = foldedGates.filter((g) => g.pending);
  const turns = (d.turns || []).slice(-MAX_TURNS);
  const offset = (d.turns || []).length - turns.length;
  const callById = new Map((d.tool_calls || []).map((c) => [c.tool_call_id, c]));
  const running = runningTurn(d);
  const pendingIds = new Set(gates.pending.map((g) => g.tool_call_id));
  turns.forEach((t, k) => {
    const start = turnStartMs(t);
    if (start !== null) {
      events.push({ type: 'turn_started', ts: iso(start), session_id: convId, turn_number: offset + k, model_id: t.model || null,
        request_id: t.request_id });
    } else notes.add('turn.unclocked');
    const settled = []; // { at: the unit's close, records }
    const stepped = new Set();
    for (const s of t.tool_steps || []) {
      // A step of the running turn with a start and no end is a call still running (AskQuestion's step is written when
      // the question is shown): its gate or running row below, its tool rows once the step states its end.
      if (t === running && finite(s.started_ms) && !finite(s.ended_ms)) continue;
      stepped.add(s.tool_call_id);
      if (!finite(s.started_ms) || !finite(s.ended_ms)) { notes.add('step.unclocked'); continue; }
      const call = callById.get(s.tool_call_id) || null;
      const name = recordToolName(call, null);
      settled.push({ at: s.ended_ms, records: [
        { type: 'tool_started', ts: iso(s.started_ms), tool_name: name, tool_call_id: s.tool_call_id },
        { type: 'tool_completed', ts: iso(s.ended_ms), tool_name: name, tool_call_id: s.tool_call_id,
          outcome: call && call.result_status === 'error' ? 'error' : 'completed' }] });
    }
    const pairs = (list, recordsOf) => { for (const g of list) settled.push({ at: g.resolved_ms, records: recordsOf(g) }); };
    if (running && t === running) {
      pairs(gates.resolved, (g) => gateRecords(g));
      pairs([...foldedPairs, ...foldedEnded], carried);
    } else if (!running && k === turns.length - 1) {
      // A finished latest turn (a sub-agent's, or the watched root's own): the pairs bindUnifiedGates kept for it and its finished descendants' pairs
      // (see the header), before its end, so the end still decides its own fold.
      pairs(gates.resolved, (g) => gateRecords(g));
      pairs(foldedEnded, carried);
    }
    // Stable: units that closed in the same millisecond keep their place (steps, then answered gates, then carried).
    settled.sort((a, b) => a.at - b.at);
    for (const unit of settled) events.push(...unit.records);
    if (running && t === running) {
      const lastWrite = storeLastWriteMs(d);
      for (const call of d.tool_calls || []) {
        if (call.request_id !== t.request_id || stepped.has(call.tool_call_id) || call.result_present) continue;
        if (pendingIds.has(call.tool_call_id)) continue; // the gate's own records below
        if (cancelledCalls.has(call.tool_call_id)) continue; // ended by the user's cancel: not of this turn
        // A question enters the records only through its gate binding (pending, or its answer pair): a running
        // ask_user_question start would read as a fresh question to the fold.
        if (isQuestionCall(call, null)) continue;
        // Root 4's stated start of the pending call, else its unfinished step's start, else the store's last write.
        const step = (t.tool_steps || []).find((s) => s.tool_call_id === call.tool_call_id && finite(s.started_ms));
        const at = finite(call.started_ms) ? { ms: call.started_ms, source: 'stated' } : step ? { ms: step.started_ms, source: 'stated' }
          : lastWrite !== null ? { ms: lastWrite, source: 'store-last-write' } : null;
        if (at) {
          events.push({ type: 'tool_started', ts: iso(at.ms), tool_name: recordToolName(call, null), tool_call_id: call.tool_call_id,
            ts_source: at.source });
        }
      }
      for (const g of gates.pending) {
        if (g.kind === 'permission') {
          events.push({ type: 'tool_started', ts: iso(g.open_ms), tool_name: g.tool_name, tool_call_id: g.tool_call_id, ts_source: g.open_source });
        }
        events.push(...gateRecords(g));
      }
      for (const g of foldedWaiting) events.push(...carried(g));
    }
    if (t.status === 'done' && finite(t.ended_ms)) events.push({ type: 'turn_ended', ts: iso(t.ended_ms), outcome: 'completed' });
    else if (t.status === 'cancelled' && finite(t.ended_ms)) {
      events.push({ type: 'turn_ended', ts: iso(t.ended_ms), outcome: 'cancelled', cancellation_reason: t.reason || '' });
    } else if (t.status === 'unknown' && k === turns.length - 1) notes.add('turn.status-unknown');
  });
  // A conversation that handed back while a sub-agent it linked is still in flight (woken after its own hand-back)
  // carries that sub-agent's gates after its last turn, so the tracker's read of this child still surfaces them.
  if (!running && foldedGates.length) for (const g of [...foldedPairs, ...foldedWaiting]) events.push(...carried(g));
  // The routed turn the store has not written yet (routedTurnOf): running from its log line.
  if (routed) {
    events.push({ type: 'turn_started', ts: iso(routed.started_ms), session_id: convId, turn_number: (d.turns || []).length, model_id: null,
      request_id: routed.request_id, ts_source: 'log-observed' });
  }
  return events;
}

function bookend(rootId, ms, update) {
  return { timestamp: Math.floor(ms / 1000), method: '_x.ai/session/update',
    params: { sessionId: rootId, update, _meta: { agentTimestampMs: ms } } };
}

function backgroundBookends(rootId, d, prefix, out) {
  const lastWrite = storeLastWriteMs(d);
  for (const b of d.background_tasks || []) {
    const id = `${prefix}${b.shell_id !== null && b.shell_id !== undefined ? String(b.shell_id) : b.tool_call_id}`;
    const step = stepOf(d, b.tool_call_id);
    const started = step && finite(step.ended_ms) ? step.ended_ms
      : b.completion && finite(b.completion.started_ms) ? b.completion.started_ms : lastWrite;
    if (!finite(started)) continue;
    out.push(bookend(rootId, started, { sessionUpdate: 'task_backgrounded', task_id: id }));
    if (b.completion && finite(b.completion.completed_ms)) {
      out.push(bookend(rootId, Math.max(started, b.completion.completed_ms), { sessionUpdate: 'task_completed', task_snapshot: { task_id: id } }));
    }
  }
}

/**
 * The watched session's updates: each linked sub-agent's bookends, then every job of the session and of its linked
 * descendants. `wakes` receives each sub-agent in flight now, { conversation_id, started_ms }: the newest wake start in
 * its in-flight subtree (childWakeMs: its own second-or-later turn, or a woken descendant's, running in its store or
 * routed), else the instant its bookends say it (last) started. routed: the view's routed turns by conversation id
 * (routedTurnOf); a sub-agent's routed turn is its latest start (its re-announce, and its wake).
 */
function rootUpdates(rootId, conversations, linksOf, notes, wakes = [], routed = null) {
  const d = conversations.get(rootId);
  const out = [];
  const links = linksOf.get(rootId) || new Map();
  const root16 = new Map((d.children || []).map((c) => [c.session_id, c]));
  // The tracker counts sub-agent bookends from the watched session's latest turn start on (lib/grok_session_tracker.js
  // grokOutstandingWorkFromText, the current native turn's children).
  const rootLatest = latestTurnOf(d);
  const rootStart = rootLatest ? turnStartMs(rootLatest) : null;
  for (const call of d.tool_calls || []) {
    if (!isTaskSpawnCall(call)) continue;
    const childId = links.get(call.tool_call_id);
    if (!childId) continue;
    const child = conversations.get(childId) || null;
    const spawned = child && finite(child.created_ms) ? child.created_ms : null;
    if (spawned === null) { notes.add('subagent.unclocked'); continue; }
    out.push(bookend(rootId, spawned, { sessionUpdate: 'subagent_spawned', child_session_id: childId, subagent_id: childId, parent_session_id: rootId }));
    const inFlight = childInFlight(d, call, child, { linksOf, conversations, depth: 1, seen: new Set([rootId]), routed });
    const childLast = latestTurnOf(child);
    const childEnd = childLast ? childLast.ended_ms : null;
    const treeEnd = subtreeEndMs(child, linksOf, conversations);
    // Its routed turn, which its store has not written yet (routedTurnOf): its latest turn, started at the line.
    const woken = routed && routed.get(childId) ? routed.get(childId) : null;
    // Spawned before the latest turn began, and in flight in it (or ran in it): announced again at its own latest
    // turn's start, never before the latest turn's start (see the header). It stays once announced, so the episode's
    // finish (and a resume proof of a gate in it) has its start.
    let episode = null;
    if (finite(rootStart) && spawned < rootStart && (inFlight || [childEnd, treeEnd].some((ms) => finite(ms) && ms > rootStart))) {
      const own = woken ? woken.started_ms : childLast ? turnStartMs(childLast) : null;
      const attempt = woken ? woken.request_id : childLast && childLast.request_id;
      episode = Math.max(rootStart, finite(own) ? own : spawned);
      out.push(bookend(rootId, episode, { sessionUpdate: 'subagent_spawned', child_session_id: childId, subagent_id: childId, parent_session_id: rootId,
        ...(typeof attempt === 'string' && attempt ? { attempt_id: attempt } : {}),
        effective_context_source: 'resumed' }));
    }
    if (inFlight) {
      // Named from the newest wake start in its in-flight subtree (childWakeMs: its own second-or-later turn running or
      // routed, or a woken descendant's), never earlier than its re-announce, its routed start or its spawn.
      const base = episode !== null ? episode : woken && woken.started_ms > spawned ? woken.started_ms : spawned;
      const newest = childWakeMs(d, call, child, { linksOf, conversations, depth: 1, seen: new Set([rootId]), routed });
      wakes.push({ conversation_id: childId, started_ms: finite(newest) && newest > base ? newest : base });
      continue;
    }
    const step = stepOf(d, call.tool_call_id);
    // Finished when the last of it ended: the hand-back, the child's own last turn, or a descendant woken after both.
    const candidates = [step && step.ended_ms, root16.get(childId) && root16.get(childId).recorded_ms, childEnd, treeEnd].filter(finite);
    const finished = candidates.length ? Math.max(...candidates) : storeLastWriteMs(d);
    if (!finite(finished)) { notes.add('subagent.finish-unclocked'); continue; }
    out.push(bookend(rootId, Math.max(spawned, episode !== null ? episode : spawned, finished), { sessionUpdate: 'subagent_finished',
      child_session_id: childId, subagent_id: childId, will_wake: false }));
  }
  backgroundBookends(rootId, d, '', out);
  for (const kid of descendantsOf(rootId, linksOf, conversations, false)) {
    const cd = conversations.get(kid);
    if (cd) backgroundBookends(rootId, cd, `${kid}:`, out);
  }
  return out.map((r, i) => [r, i]).sort((a, b) => a[0].params._meta.agentTimestampMs - b[0].params._meta.agentTimestampMs || a[1] - b[1])
    .map(([r]) => r);
}

/** normalizeGrokSummary's shape, from the decoded store. */
function unifiedSummary(decoded) {
  return {
    session_id: decoded.session_id,
    cwd: decoded.cwd || '',
    model: decoded.model || '',
    effort: decoded.effort || '',
    branch: '',
    session_summary: typeof decoded.title === 'string' ? decoded.title.trim() : '',
    updated_at: finite(decoded.updated_ms) ? iso(decoded.updated_ms) : '',
  };
}

/**
 * A wake turn's notification prompt (Grok 2.0.9, live captures 2026-12-04). Grok opens a turn by itself when a
 * background task it told the session about changes, and stores that turn's user node as a notification, never as
 * typed text (a typed prompt is stored as typed; Grok wraps it in its own <user_query> only on the wire):
 *   <timestamp>{date}</timestamp>\n<system_notification>\nThe following task has finished|notified. If you were already
 *   aware, ignore this notification and do not restate prior responses.\n\n<task>\nkind: subagent|shell\nstatus: {word}\n
 *   task_id: {id}\n{title, tool_call_id, detail, output_path lines}\n</task>\n</system_notification>\n
 *   <user_query>{Grok's instruction}</user_query>
 * c5r and d5: a background sub-agent finished ("Perform any necessary follow-up actions in response to the subagent
 * completion above. ..."); d2r: a background shell's output matched its notify pattern while it still ran ("Briefly
 * inform the user about the task result ..."). The <user_query> is Grok's instruction, not the user's words.
 * Recognised only whole (anchored at both ends, both header sentences exact, the three leading task lines in order) and
 * only when the session's own store vouches for the task it names; anything else stays a typed prompt:
 *   subagent, finished  root 16 lists the child (task_id), handed back no later than the prompt, and the block names one
 *                       of this session's own Task calls as its tool_call_id;
 *   shell, notified     a background shell of this session has that id (task_id `<shell id>` or
 *                       `<shell id>:task_progress:<n>`), the block names that shell's own call as its tool_call_id, and
 *                       the call handed the shell off no later than the prompt (it still runs: the launch vouches, as the
 *                       1.x monitor-event rule);
 *   shell, finished     the same, with the shell's own finish record (root 1000) no later than the prompt.
 * The `<system-reminder>` "Background task ... completed" wake keeps its own rule (lib/grok_unified_live_adapter.js
 * vouchedWakePrompt, and the updates parser below). Returns { kind, status, task_id, event } or null.
 */
const WAKE_NOTIFICATION_RE = new RegExp('^<timestamp>[^<>\\n]{1,128}</timestamp>\\n<system_notification>\\n'
  + 'The following task has (finished|notified)\\. If you were already aware, ignore this notification and do not restate prior responses\\.\\n\\n'
  + '<task>\\nkind: (subagent|shell)\\nstatus: ([a-z_]{1,32})\\ntask_id: ([^\\n<>]{1,200})\\n([\\s\\S]*)\\n</task>\\n</system_notification>\\n'
  + '<user_query>([^<>]{1,2000})</user_query>$');

function unifiedWakePrompt(raw, decoded, atMs) {
  if (typeof raw !== 'string' || !raw.startsWith('<timestamp>') || !decoded) return null;
  const m = WAKE_NOTIFICATION_RE.exec(raw);
  if (!m) return null;
  const [, event, kind, status, taskId, rest] = m;
  const names = (callId) => typeof callId === 'string' && !!callId && `\n${rest}\n`.includes(`\ntool_call_id: ${callId}\n`);
  const noLater = (ms) => !finite(ms) || !finite(atMs) || ms <= atMs;
  let vouched = false;
  if (kind === 'subagent' && event === 'finished') {
    const child = (decoded.children || []).find((c) => c && c.session_id === taskId);
    vouched = !!child && noLater(child.recorded_ms) && (decoded.tool_calls || []).some((c) => isTaskSpawnCall(c) && names(c.tool_call_id));
  } else if (kind === 'shell') {
    const shell = /^(\d{1,15})(?::task_progress:\d{1,9})?$/.exec(taskId);
    const job = shell ? (decoded.background_tasks || []).find((b) => b && b.shell_id !== null && b.shell_id !== undefined
      && String(b.shell_id) === shell[1]) : null;
    if (job && names(job.tool_call_id)) {
      const launch = stepOf(decoded, job.tool_call_id);
      vouched = event === 'notified' ? noLater(launch && launch.ended_ms)
        : !!job.completion && noLater(job.completion.completed_ms);
    }
  }
  return vouched ? { kind, status, task_id: taskId, event } : null;
}

/**
 * grokPromptsFromSources' shape, from the turns' own prompts (the user node text, as typed). `last` is the latest
 * prompt that is not a wake turn's notification (unifiedWakePrompt): its <user_query> is Grok's instruction, which
 * the picker's preview would otherwise show as what the user last asked.
 */
function unifiedPrompts(decoded) {
  const turns = (decoded.turns || []).filter((t) => typeof t.prompt === 'string' && t.prompt.trim());
  const raw = turns.map((t) => t.prompt);
  const prompts = raw.map(stripUserQueryEnvelope).filter(Boolean);
  const typed = turns.filter((t) => !unifiedWakePrompt(t.prompt, decoded, finite(t.user_message_ms) ? t.user_message_ms : turnStartMs(t)))
    .map((t) => stripUserQueryEnvelope(t.prompt)).filter(Boolean);
  return { first: prompts[0] || '', last: typed[typed.length - 1] || '', first_raw: raw[0] || '', found: prompts.length > 0 };
}

/**
 * The latest HUMAN prompt, by the production updates parser: each turn's prompt as a user_message_chunk, after
 * the session's own background finishes (task_completed with the shell id the wake prompt names), so an
 * automatic "Background task ... completed" turn never replaces the preview. A wake turn's notification prompt
 * (unifiedWakePrompt) is not a prompt the user wrote either, and is left out.
 */
function unifiedHumanPromptPreview(decoded) {
  const rows = [];
  (decoded.turns || []).forEach((t, i) => {
    const ms = finite(t.user_message_ms) ? t.user_message_ms : turnStartMs(t);
    if (typeof t.prompt === 'string' && t.prompt.trim() && finite(ms) && !unifiedWakePrompt(t.prompt, decoded, ms)) {
      rows.push([ms, 1, { timestamp: ms / 1000, method: 'session/update', params: { sessionId: decoded.session_id,
        update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: t.prompt }, _meta: { promptIndex: i } } } }]);
    }
  });
  for (const b of decoded.background_tasks || []) {
    if (!b.completion || !finite(b.completion.completed_ms)) continue;
    const id = b.shell_id !== null && b.shell_id !== undefined ? String(b.shell_id) : b.tool_call_id;
    rows.push([b.completion.completed_ms, 0, { timestamp: b.completion.completed_ms / 1000, method: '_x.ai/session/update',
      params: { sessionId: decoded.session_id, update: { sessionUpdate: 'task_completed', task_snapshot: { task_id: id } } } }]);
  }
  rows.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let preview = '';
  for (const e of parseGrokUpdatesRecords(rows.map((r) => r[2]), {}).events) {
    if (e.kind === 'prompt' && (!e.prompt_origin || e.prompt_origin === 'human') && e.text) preview = e.text;
  }
  return preview;
}

/**
 * Stage 2. rootId: the watched conversation; conversations: Map<id, decoded> (the root and the descendants the
 * caller found); linksOf: Map<conversation id, Map<Task toolCallId, child id>>; log: { available, events } with
 * each event's `clock_ms`; nowMs: the read's clock (bounds a routed turn; none without it). Returns { byConversation: Map<id, { events, summary }>, updates (the root's),
 * gates: { pending, resolved }, unattributed, unknown (unknownStates: non-empty = the reading is Unknown),
 * wakes (the root's sub-agents in flight now, each with the instant its bookends say it last started), notes }.
 */
function grokUnifiedRecords({ rootId, conversations, linksOf = new Map(), log = null, nowMs = null } = {}) {
  if (!(conversations instanceof Map) || !conversations.has(rootId)) throw new Error('grokUnifiedRecords needs the root conversation');
  const notes = new Set();
  // Every conversation's finished latest turn keeps its resolved pairs: each sub-agent's, and the watched root's own (a
  // watch paused at the root's gate whose answer, result and turn end all land between two reads resumes on that pair;
  // see the header).
  const finishedPairs = new Set(conversations.keys());
  const bound = bindUnifiedGates({ conversations, logEvents: log && log.available ? log.events : [], logAvailable: !!(log && log.available),
    subagents: finishedPairs });
  if ((!log || !log.available) && [...conversations.values()].some((d) => runningTurn(d))) notes.add('log.unavailable');
  const empty = { pending: [], resolved: [] };
  // Each conversation's routed turn while the log is read (see the header): the watched session's, and a sub-agent's
  // woken turn (its own job's end wakes it, and the store writes a short turn only at its end).
  const routedOf = new Map();
  if (log && log.available) {
    for (const [convId, d] of conversations) {
      const routed = routedTurnOf(convId, d, log.events, nowMs);
      if (routed) routedOf.set(convId, routed);
    }
  }
  const byConversation = new Map();
  for (const [convId, d] of conversations) {
    const gates = bound.byConversation.get(convId) || empty;
    // A child conversation also carries its descendants' gates (the tracker reads direct children only): an in-flight
    // one's, and a finished one's pairs opened in this child's latest turn (the turn the child's resume proof reads).
    const folded = [];
    const foldedEnded = [];
    if (convId !== rootId) {
      const inFlight = descendantsOf(convId, linksOf, conversations, true, routedOf);
      for (const kid of inFlight) {
        const g = bound.byConversation.get(kid);
        if (g) folded.push(...g.resolved, ...g.pending);
      }
      const since = latestTurnOf(d) ? turnStartMs(latestTurnOf(d)) : null;
      for (const kid of since === null ? [] : descendantsOf(convId, linksOf, conversations, false)) {
        const g = inFlight.includes(kid) ? null : bound.byConversation.get(kid);
        if (g) foldedEnded.push(...g.resolved.filter((x) => x.open_ms >= since));
      }
    }
    byConversation.set(convId, { events: conversationEvents(convId, d, gates, notes, folded, bound.cancelled, foldedEnded,
      routedOf.get(convId) || null), summary: unifiedSummary(d) });
  }
  const all = [...bound.byConversation.values()];
  const wakes = [];
  const updates = rootUpdates(rootId, conversations, linksOf, notes, wakes, routedOf);
  return {
    byConversation,
    updates,
    gates: { pending: all.flatMap((g) => g.pending), resolved: all.flatMap((g) => g.resolved) },
    unattributed: bound.unattributed,
    unknown: unknownStates(rootId, conversations, linksOf, routedOf),
    wakes,
    notes: [...notes].sort(),
  };
}

function recordsToJsonl(records) {
  return records.length ? `${records.map((r) => JSON.stringify(r)).join('\n')}\n` : '';
}

module.exports = {
  MAX_DEPTH,
  isTaskSpawnCall,
  latestTurnStartMs,
  ownWorkOpenSince,
  logCallStates,
  bindUnifiedGates,
  inFlightChildren,
  unknownStates,
  grokUnifiedRecords,
  unifiedSummary,
  unifiedPrompts,
  unifiedWakePrompt,
  unifiedHumanPromptPreview,
  recordsToJsonl,
};
