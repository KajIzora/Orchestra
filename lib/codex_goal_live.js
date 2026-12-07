'use strict';

/*
 * Live goal turns for a hooked LOCAL Codex parent watch (codex-cli, Codex Desktop, the editor plugin).
 *
 * Measured (H25, 2026-10-26: codex-cli 0.162.1 h25-c01, Codex Desktop 26.1016.62342 / core 0.163.0-alpha.11.2 h25-d01).
 * The user's goal and every goal turn's start reach Orchestra through NO hook:
 *   - no UserPromptSubmit fires for `/goal` or for any goal turn;
 *   - the user's goal is only in the rollout: a `user.goal` envelope message (CLI) and/or `thread_goal_updated`
 *     (Desktop has only the latter), written just before the goal turn's task_started;
 *   - each goal turn opens with task_started (turn_trigger "goal") and the core's `goal.internal_context` input;
 *   - an automatic continuation starts 6-8 ms after the previous task_complete.
 * The parent hooks that do follow (PreToolUse / PostToolUse / Stop, carrying the goal turn's id) were appended to the
 * previous generation. The served row then showed no prompt for the user's goal, kept the earlier turn's elapsed clock
 * (61-208 s for 3-38 s turns) and grouped every goal turn under the turn before it.
 *
 * This reader is the rollout counterpart the cold-open parser already has (lib/live_feed_provider_backfill.js
 * createCodexRolloutParser, the goal rule): one bounded synchronous read of the bound rollout's NEW bytes, from the end
 * of the file at the binding's first read. It turns the goal records into ring operations with the rollout's own
 * clocks:
 *   prompt    the user's goal (the objective, a human prompt row) at its own record time, when the goal turn starts;
 *   boundary  a promptless generation at a goal turn's own task_started, for a goal turn that opens with the core's
 *             goal input and no prompt of its own (every automatic continuation, a resumed goal).
 * Nothing else is emitted. A composer turn (user.text), an async-question reply turn (no goal input) and a heartbeat
 * wake keep their existing rows. The service drains these operations IN TIME ORDER with what it appends (hook rows at
 * fill time, the rollout tail's notes), so a goal turn's prompt or boundary always lands before that turn's rows.
 *
 * SSH (H44, 2026-10-27: codex-cli 0.162.1 codex-tui over `ssh -tt <host>`, and Codex Desktop 26.1016.62342 on an SSH
 * host, both cores 0.162.1 on that host). The same goal records reach Orchestra through no hook over SSH either, and with
 * this reader local-only the served row kept the composer turn for both goal generations and read Done while they ran
 * (CLI 15 polls; Desktop 7 and 24 polls). An SSH binding has no local file: the remote rollout tail that already reads
 * the watch's rollout over ssh (lib/live_feed_codex_notes.js remoteTailOnce) FEEDS this reader the same lines (`feed`),
 * with the same goal machine. Its first read is the window before the link (the cold open serves it), so it opens no
 * operation, as the local reader starts at the end of the file. Because those lines arrive after the hooks, the
 * service holds a parent hook row of a turn no hook opened (no UserPromptSubmit: a goal turn) until a tail read that
 * started after the row's arrival has fed its records (`remoteCoverage`), bounded; see live_feed_service.js.
 */
const fs = require('node:fs');
const os = require('node:os');
const {
  assertAllowedCodexTranscriptPath, isCodexGoalContinuationInput, codexUserGoalMessage, codexThreadGoalObjective,
  isCodexInjectedUserContextText,
} = require('./codex_tracker');
const { isChatGptWorkWatch } = require('./watch_attribution');
const { clamp, CAPS } = require('./live_turn_normalizer');

const MAX_READ_BYTES = 4 * 1024 * 1024;
const MAX_TASKS = 200;
// SSH bindings: the native turns whose start the tail has read, and the operations not yet applied.
const MAX_KNOWN_TURNS = 500;
const MAX_QUEUED_OPS = 500;
const LOCAL_PARENT_SURFACES = new Set(['cli', 'desktop', 'plugin']);

/** The bindings this reader serves: a local Codex CLI/Desktop/plugin parent (not Work, Chrome, Cloud or SSH). */
function isCodexGoalLiveWatch(wt) {
  return !!wt && typeof wt === 'object' && wt.kind === 'ide_agent' && wt.provider === 'codex' && wt.source !== 'ssh'
    && !wt.host && !wt.remote_host && LOCAL_PARENT_SURFACES.has(wt.surface || '') && !isChatGptWorkWatch(wt)
    && typeof wt.transcript_path === 'string' && wt.transcript_path.trim() !== '' && wt.execution_mode !== 'cloud';
}

const turnIdOf = (payload) => (typeof payload.turn_id === 'string' ? payload.turn_id : payload.turn_attribution?.turn_id || '');

// The row text the cold-open parser gives the same objective (clamp(objective, CAPS.promptText)).
const clampPrompt = (text) => clamp(text, CAPS.promptText);

function userText(payload) {
  const content = payload && payload.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((block) => (typeof block === 'string' ? block : block && typeof block.text === 'string' ? block.text : ''))
    .filter(Boolean).join('\n');
}

function isModelOutput(record, payload) {
  const t = payload && payload.type;
  if (record.type === 'response_item') {
    return t === 'reasoning' || t === 'function_call' || t === 'custom_tool_call'
      || (t === 'message' && payload.role === 'assistant');
  }
  return record.type === 'event_msg' && t === 'agent_message';
}

/**
 * The per-binding goal state machine over rollout records (the same decisions as the cold-open parser's goal rule).
 * `push(record)` returns the operations the record completes.
 */
function createGoalTurnMachine() {
  let pendingGoal = null; // { objective, at }
  let lastGoalObjective = '';
  let lastTurnEndMs = 0;
  let turn = null; // { id, startMs, opened, output }
  function push(record) {
    const out = [];
    if (!record || typeof record !== 'object') return out;
    const payload = record.payload && typeof record.payload === 'object' ? record.payload : {};
    const at = Date.parse(record.timestamp || '') || 0;
    if (record.type === 'event_msg' && payload.type === 'thread_goal_updated') {
      const objective = codexThreadGoalObjective(payload);
      if (objective && objective !== lastGoalObjective && pendingGoal?.objective !== objective) pendingGoal = { objective, at };
      if (objective) lastGoalObjective = objective;
      return out;
    }
    if (record.type === 'response_item' && payload.type === 'message' && payload.role === 'user') {
      const kinds = payload.internal_chat_message_metadata_passthrough?.content_item_kinds;
      const text = userText(payload);
      if (isCodexGoalContinuationInput(text, kinds)) {
        if (turn && !turn.opened && !turn.output) {
          turn.opened = true;
          out.push({ op: 'boundary', at: turn.startMs, turn_id: turn.id });
        }
        return out;
      }
      const goal = codexUserGoalMessage(text, kinds);
      if (goal) {
        if (goal.kind === 'cleared') lastGoalObjective = '';
        if (goal.kind === 'set') {
          if (pendingGoal?.objective !== goal.objective) pendingGoal = { objective: goal.objective, at };
          lastGoalObjective = goal.objective;
        }
        return out;
      }
      // Any other request in the turn is the turn's own (its prompt comes from its UserPromptSubmit hook, or it is an
      // async-question reply); injected context is not a request.
      const injected = (Array.isArray(kinds) && kinds.length === 1 && kinds[0] === 'environments.environment_context')
        || isCodexInjectedUserContextText(text);
      if (turn && !injected && text.trim()) turn.opened = true;
      return out;
    }
    if (record.type === 'event_msg' && payload.type === 'task_started') {
      const id = typeof payload.turn_id === 'string' ? payload.turn_id : payload.turn_attribution?.turn_id || null;
      turn = { id, startMs: at, opened: false, output: false };
      if (pendingGoal) {
        // A goal set while an earlier turn was still running opens its goal turn at that turn's own start.
        const promptAt = lastTurnEndMs && pendingGoal.at < lastTurnEndMs ? at : pendingGoal.at;
        out.push({ op: 'prompt', at: promptAt, turn_id: id, event: { abs_ms: promptAt, kind: 'prompt',
          text: clampPrompt(pendingGoal.objective), full_prompt: pendingGoal.objective.slice(0, 4000), prompt_origin: 'human' } });
        pendingGoal = null;
        turn.opened = true;
      }
      return out;
    }
    if (isModelOutput(record, payload)) {
      if (turn) turn.output = true;
      return out;
    }
    if (record.type === 'event_msg' && (payload.type === 'task_complete' || payload.type === 'turn_aborted')) {
      // The end of a turn this machine opened: the service stops serving that generation as a running goal turn.
      if (turn && turn.opened) out.push({ op: 'end', at, turn_id: turn.id });
      turn = null;
      lastTurnEndMs = at || lastTurnEndMs;
    }
    return out;
  }
  return { push };
}

/**
 * The service-side reader: per task, a cursor on the bound rollout (started at the file's end on the binding's first
 * read: the cold open already served everything before it), the goal machine and the operations not yet applied.
 * `sync(taskId, wt)` reads the new bytes (bounded, synchronous) and queues their operations; `drain(taskId, untilMs)`
 * returns the queued operations at or before `untilMs`, oldest first, and removes them.
 */
function createCodexGoalLiveReader({ homeDir = os.homedir() } = {}) {
  const states = new Map();
  function stateFor(taskId, wt) {
    const key = String(taskId || '');
    const binding = `${wt.transcript_path}\u0000${wt.session_id || ''}`;
    let s = states.get(key);
    if (s && s.binding !== binding) { states.delete(key); s = null; }
    if (!s) {
      let resolved;
      try { resolved = assertAllowedCodexTranscriptPath(wt.transcript_path, homeDir); } catch { return null; }
      let size = 0;
      try { size = fs.statSync(resolved).size; } catch { size = 0; }
      s = { binding, path: resolved, offset: size, carry: '', machine: createGoalTurnMachine(), queue: [] };
      states.set(key, s);
      while (states.size > MAX_TASKS) states.delete(states.keys().next().value);
    }
    return s;
  }
  function sync(taskId, wt) {
    if (!isCodexGoalLiveWatch(wt)) return 0;
    const s = stateFor(taskId, wt);
    if (!s) return 0;
    let fd;
    try {
      fd = fs.openSync(s.path, 'r');
      const size = fs.fstatSync(fd).size;
      if (size < s.offset) { s.offset = size; s.carry = ''; return 0; } // replaced: nothing of the old content carries
      if (size === s.offset) return 0;
      const length = Math.min(size - s.offset, MAX_READ_BYTES);
      const buf = Buffer.alloc(length);
      const read = fs.readSync(fd, buf, 0, length, s.offset);
      s.offset += read;
      const text = s.carry + buf.subarray(0, read).toString('utf8');
      const nl = text.lastIndexOf('\n');
      s.carry = nl < 0 ? text : text.slice(nl + 1);
      if (s.carry.length > MAX_READ_BYTES) s.carry = '';
      let queued = 0;
      for (const line of nl < 0 ? [] : text.slice(0, nl).split('\n')) {
        if (!line.trim()) continue;
        let record;
        try { record = JSON.parse(line); } catch { continue; }
        for (const op of s.machine.push(record)) { s.queue.push(op); queued += 1; }
      }
      return queued;
    } catch {
      return 0; // unreadable: no goal operations, the feed behaves as before
    } finally {
      if (fd !== undefined) try { fs.closeSync(fd); } catch { /* closed */ }
    }
  }
  // `throughTurnId`: also everything up to and including the operation that opens that native turn, whatever its clock
  // (a hook row of that turn is about to land; an SSH rollout's clock is the remote host's).
  function drain(taskId, untilMs = Infinity, throughTurnId = '') {
    const key = String(taskId || '');
    const s = states.get(key);
    if (!s || !s.queue.length) return [];
    const last = throughTurnId
      ? s.queue.findIndex((op) => (op.op === 'prompt' || op.op === 'boundary') && op.turn_id === throughTurnId) : -1;
    const out = [];
    while (s.queue.length && (out.length <= last || !(s.queue[0].at > untilMs))) out.push(s.queue.shift());
    return out;
  }
  function drop(taskId) {
    states.delete(String(taskId || ''));
  }
  return { sync, drain, drop, _states: states };
}

module.exports = { createCodexGoalLiveReader, createGoalTurnMachine, isCodexGoalLiveWatch };
