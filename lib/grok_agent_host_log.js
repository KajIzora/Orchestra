'use strict';

/*
 * grok_agent_host_log.js — reads the agent-host daemon logs of Grok's unified channel (Grok CLI 2.0.9 runs
 * Cursor's agent host). Each daemon writes <grok home>/agent-host/daemon-logs/daemon-<pid>-<hex>.log; several
 * daemons may run at once (two parallel roots ran in two daemons in the 2026-12-03 capture). A session's daemon is
 * named by <grok home>/agent-host/session-leases/<session id>.lock, whose lines are the daemon pid, the daemon
 * socket path (<grok home>/agent-host/daemon-<pid>.sock), a second pid and a millisecond time (the last two are
 * kept as written; their meaning is unproven). Sub-agent sessions hold no lease: they run in their root's daemon.
 *
 * The session store shows a waiting tool call only as an in-progress call (root 4, no result) and nothing in it
 * changes while a permission or question waits, so this log is the only native source that says one is waiting.
 * Lines come in two shapes:
 *   <scope>: <message> {json}[ <tail>]                   e.g. chat-inference/tool-call: nal.tool_call.start {...}
 *   HH:MM:SS.mmm LEVEL <message>[ ctx=<path>][ meta={js}][ <tail>]   the meta is JavaScript-ish (bare keys, undefined)
 * Many lines carry no clock; the clock lines carry no date. Events keep file byte-offset order. Inside a background
 * wake turn every line is a clock line (capture of 2026-12-05 UTC, a wake turn whose Write was denied), and a clock
 * line can carry the scope shape's tail after its meta (an error's text: ` error=Error: Edit rejected: ...` on the
 * Write's nal.tool_call.failure and on the edit error), typed exactly as the scope line it mirrors. Privacy mode can
 * replace a free-text field with a classification object ({__classification, __fieldName, __isRedacted,
 * __privacyMode}): seen on the wake turn's "Cancel action received" reason, typed as a cancel whose reason is unknown
 * (null).
 * Line clocks: clockDaemonLogEvents (below) — the read's file time, or a catch-up read's printed clock.
 *
 * Exact message texts seen in the capture (run01, run02; Grok 2.0.9):
 *   nal.tool_call.start / nal.tool_call.success {harnessToolName, toolCallId, toolName, durationMs}
 *   nal.tool_call.unexpected_error_not_user_visible {...} error=cancel_action   (the cancelled tool's end)
 *   Shell stream: approval gate reached / Background shell: approval gate reached {toolCallId}
 *   Shell permissions: requesting shell approval {toolCallId, approvalMode, approvalReasonTypes}
 *   Shell stream: approval gate allowed command / Background shell: approval gate allowed command {toolCallId}
 *   Cancel action received {reason}   (no conversation id: it is never attributed by itself)
 *   Selected Agent Host turn runtime {conversationId, generationUUID, actionCase}
 *   Subagent model resolved {parentRequestId, rootParentRequestId, subagentRequestId, parentAgentToolCallId}
 *   Using client-side subagent execution {toolCallId} / Client-side subagent completed successfully {toolCallId, agentId}
 *   agent.background_shell_started {conversation_id, tool_call_id, shell_id} / agent.background_shell_exited (meta)
 *   agent.background_wakeup_enqueue {conversation_id, task_id} / agent.background_wakeup_flush meta={session_id, turn_id}
 *   ctx=agent_host.background_wakeup.idle/agent_host.<conversationId>.<requestId>/...
 * Under auto-allowed shell rules a gate is "reached" then "allowed" at once with no "requesting" line; a prompt the
 * user must answer always logged "requesting shell approval" (5 of 5). The sub-agent start prompt logged no line at
 * all (the Task call simply waited before its child was seeded): not detectable here. No Shell denial was captured,
 * so GROK_APPROVAL_DENIED_PATTERNS below are unobserved guesses, named as such.
 *
 * The Write tool's prompt (write-gate probe, 2026-12-04, Grok 2.0.9 over ACP; three held Writes: a new file denied, an
 * existing file overwritten after allow, a new file whose turn was cancelled while it waited) logs no request line. Its
 * executor waits for the user's decision inside handleBlockReason, which it wraps in a 3 s watchdog, so 3.0-3.1 s
 * into every held wait (3 of 3, new file and overwrite alike) it logged exactly once
 *   warn LocalWriteExecutor: [watchdog, LocalWriteExecutor] handleBlockReason still not completed after 3000ms
 *        {..., toolName: "WRITE", toolId}            toolId = the Write call's own toolCallId
 * and the call's end closed the wait:
 *   allowed    nal.tool_call.success {..., toolCallId, durationMs}       (nothing is logged at the answer itself)
 *   denied     nal.tool_call.failure {..., errorClassification: "user_rejected", toolCallId} (level warn), after
 *              "Cancel action received {reason: The approval was rejected: ...}": on 2.0.9 a denial cancels the turn
 *   cancelled  "Cancel action received {reason: cancelled from grok TUI}", then
 *              nal.tool_call.aborted {..., errorClassification: "aborted", toolCallId} (level warn)
 * The watchdog line is typed as the call's approval_requested (variant block_reason_watchdog, duration_ms = the wait
 * so far as it states it), so every consumer of a shown prompt picks the Write gate up by the call's id; failure and
 * aborted are typed as the call's tool_call_error. Known limits: a Write prompt is seen 3 s late (served Blocked starts
 * ~3 s after the prompt; one answered within 3 s is never Blocked); an Edit (StrReplace) prompt is asked before the
 * write executor runs (no watchdog, no line), so it stays invisible, like the sub-agent start prompt. The watchdog
 * fires for any handleBlockReason still pending at 3 s; only its needsApproval branch awaits anything but a quick file
 * check (the user's decision), so the line is decided by its own text and toolId, never by tool name or build.
 * For a sub-agent's background shell, agent.background_wakeup_enqueue named the ROOT conversation while the flush
 * and the woken turn named the sub-agent: wake-ups are attributed through the ctx path / flush only.
 *
 * Attribution is by identifiers only, never by time or line proximity: tool_call_id -> conversation_id comes from
 * lines that carry both (the Smart Mode shell lines, the background shell lines); a child's parent tool call from
 * "subagent completed" {toolCallId, agentId} or from a child turn-routing line logged inside the parent's Task
 * context (toolName TASK, toolId). pendingGates is a pure function over parsed events plus the session's own tool
 * call ids from the store (lib/grok_unified_store.js: committed and in-progress tool calls, and which have results).
 */

const fs = require('fs');
const path = require('path');
const { getGrokHome } = require('./grok_session_tracker');

const DAEMON_LOG_RE = /^daemon-(\d{1,10})-([0-9a-f]{4,64})\.log$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CLOCK_LINE_RE = /^(\d{2}:\d{2}:\d{2}\.\d{3}) ([A-Z]+)\s+(.*?)(?: ctx=(\S+))?(?: meta=(\{.*\}))?$/;
// A clock line whose meta={...} is followed by more text: after its head, the message, its ctx, and the meta on (the
// meta's end is found by parsing it, never by the last brace of the line).
const CLOCK_HEAD_RE = /^\d{2}:\d{2}:\d{2}\.\d{3} [A-Z]+\s+/;
const CLOCK_META_TAIL_RE = /^(.*?)(?: ctx=(\S+))? meta=(\{.*)$/;
const SCOPE_LINE_RE = /^(?:(debug|info|warn|error) )?(\S+): (.+?) (\{.*\})(?: (.*))?$/;
const WAKEUP_CTX_RE = /^agent_host\.background_wakeup\.([a-z_]+)\/agent_host\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/|$)/;
const MAX_READ_BYTES = 8 * 1024 * 1024;
const MAX_LINE_BYTES = 1024 * 1024;
const MAX_LEASE_BYTES = 4096;
const MAX_ID = 512;
const MAX_META_DEPTH = 32;

const MSG = Object.freeze({
  toolStart: 'nal.tool_call.start',
  toolSuccess: 'nal.tool_call.success',
  shellGateReached: 'Shell stream: approval gate reached',
  backgroundGateReached: 'Background shell: approval gate reached',
  shellGateAllowed: 'Shell stream: approval gate allowed command',
  backgroundGateAllowed: 'Background shell: approval gate allowed command',
  approvalRequested: 'Shell permissions: requesting shell approval',
  cancelReceived: 'Cancel action received',
  turnRouting: 'Selected Agent Host turn runtime',
  subagentResolved: 'Subagent model resolved',
  subagentStarted: 'Using client-side subagent execution',
  subagentCompleted: 'Client-side subagent completed successfully',
  backgroundShellStarted: 'agent.background_shell_started',
  backgroundShellExited: 'agent.background_shell_exited',
  backgroundWakeupEnqueue: 'agent.background_wakeup_enqueue',
  backgroundWakeupFlush: 'agent.background_wakeup_flush',
  backgroundTaskCompletion: 'agent.background_task_completion',
});
// A tool call's error end. Seen: nal.tool_call.unexpected_error_not_user_visible (tail "error=cancel_action"), and for
// a held Write nal.tool_call.failure (denied: errorClassification user_rejected) and nal.tool_call.aborted (cancelled).
const TOOL_ERROR_RE = /^nal\.tool_call\.(?:[a-z_]*error[a-z_]*|failure|aborted)$/;
// The Write executor's approval wait, logged once 3 s into it (see the header); the line's toolId is the call's id.
const BLOCK_REASON_WATCHDOG_RE = /^\[watchdog, [A-Za-z][A-Za-z0-9]{0,63}\] handleBlockReason still not completed after (\d{1,9})ms$/;
// UNOBSERVED: no permission denial was captured on 2.0.9. These guesses follow the observed "allowed" texts and
// stay unproven until a capture shows the real wording; a denial they miss leaves the gate pending until the tool
// call ends (tool_call_error / a store result), which resolves it by tool call id.
const GROK_APPROVAL_DENIED_PATTERNS = Object.freeze([
  /^(?:Shell stream|Background shell): approval gate (?:denied|rejected|blocked)\b/i,
  /^Shell permissions: (?:shell approval )?(?:denied|rejected)\b/i,
  /^Shell permissions: user (?:denied|rejected)\b/i,
]);
const SUBAGENT_KEYS = Object.freeze({
  subagentRequestId: 'subagent_request_id', parentRequestId: 'parent_request_id', rootParentRequestId: 'root_parent_request_id',
  parentAgentToolCallId: 'parent_agent_tool_call_id', agentId: 'agent_id',
});

// ---------------------------------------------------------------------------------------------- line parsing

/**
 * The JavaScript-ish object literal of a clock line's meta={...}; null when it does not parse. With `prefix`, the text
 * may go on after the object: { value, end } (end: the index just past its closing brace), or null.
 */
function parseJsLikeObject(text, { prefix = false } = {}) {
  if (typeof text !== 'string' || text[0] !== '{') return null;
  let i = 0;
  const fail = () => { throw new Error('meta'); };
  const ws = () => { while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i++; };
  const stringToken = () => {
    let j = i + 1;
    while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
    if (j >= text.length) fail();
    const raw = text.slice(i, j + 1);
    i = j + 1;
    return JSON.parse(raw);
  };
  const value = (depth) => {
    if (depth > MAX_META_DEPTH) fail();
    ws();
    const c = text[i];
    if (c === '{') return object(depth + 1);
    if (c === '[') return array(depth + 1);
    if (c === '"') return stringToken();
    const m = /^(?:-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|undefined)/.exec(text.slice(i, i + 40));
    if (!m) fail();
    i += m[0].length;
    if (m[0] === 'true') return true;
    if (m[0] === 'false') return false;
    if (m[0] === 'null') return null;
    if (m[0] === 'undefined') return undefined;
    return Number(m[0]);
  };
  const key = () => {
    ws();
    if (text[i] === '"') return stringToken();
    const m = /^[A-Za-z_$][\w$]*/.exec(text.slice(i, i + 200));
    if (!m) fail();
    i += m[0].length;
    return m[0];
  };
  const object = (depth) => {
    i++;
    const o = {};
    ws();
    if (text[i] === '}') { i++; return o; }
    for (;;) {
      const k = key();
      ws();
      if (text[i] !== ':') fail();
      i++;
      const v = value(depth);
      if (k !== '__proto__') o[k] = v;
      ws();
      if (text[i] === ',') { i++; continue; }
      if (text[i] === '}') { i++; return o; }
      fail();
    }
  };
  const array = (depth) => {
    i++;
    const a = [];
    ws();
    if (text[i] === ']') { i++; return a; }
    for (;;) {
      a.push(value(depth));
      ws();
      if (text[i] === ',') { i++; continue; }
      if (text[i] === ']') { i++; return a; }
      fail();
    }
  };
  try {
    const v = value(0);
    const isObject = !!v && typeof v === 'object' && !Array.isArray(v);
    if (prefix) return isObject ? { value: v, end: i } : null;
    ws();
    return i === text.length && isObject ? v : null;
  } catch {
    return null;
  }
}

/** Split one log line into { format, message, scope?, level?, clock?, ctx?, data, tail? }; null when neither shape. */
function splitDaemonLogLine(line) {
  if (typeof line !== 'string' || !line) return null;
  let m = CLOCK_LINE_RE.exec(line);
  if (m) {
    const out = { format: 'clock', clock: m[1], level: m[2].toLowerCase(), message: m[3], ctx: m[4] || null,
      data: m[5] ? parseJsLikeObject(m[5]) : null, meta_present: !!m[5] };
    // Text after the meta (see the header): the meta is the object that parses there, the rest after one space its tail.
    // Only a line whose meta did not parse as the whole rest of the line is read so; any other line is unchanged.
    const t = out.data === null ? CLOCK_META_TAIL_RE.exec(line.slice(CLOCK_HEAD_RE.exec(line)[0].length)) : null;
    const meta = t ? parseJsLikeObject(t[3], { prefix: true }) : null;
    if (meta && t[3][meta.end] === ' ' && t[3].length > meta.end + 1) {
      Object.assign(out, { message: t[1], ctx: t[2] || null, data: meta.value, meta_present: true, tail: t[3].slice(meta.end + 1) });
    }
    return out;
  }
  m = SCOPE_LINE_RE.exec(line);
  if (m) {
    let data = null;
    try { data = JSON.parse(m[4]); } catch { data = null; }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    return { format: 'scope', level: m[1] || null, scope: m[2], message: m[3], data, tail: m[5] || null };
  }
  return null;
}

const idOf = (v) => (typeof v === 'string' && v.length > 0 && v.length <= MAX_ID && !/[\0\r]/.test(v) ? v : undefined);
const uuidOf = (v) => (typeof v === 'string' && UUID_RE.test(v) ? v : undefined);
const strOf = (v, max = 200) => (typeof v === 'string' && v.length <= max ? v : undefined);
const numOf = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

function subagentFields(d) {
  const out = {};
  for (const [k, name] of Object.entries(SUBAGENT_KEYS)) {
    const v = k === 'parentAgentToolCallId' ? idOf(d[k]) : strOf(d[k], MAX_ID);
    if (v !== undefined) out[name] = v;
  }
  return Object.keys(out).length ? out : null;
}

// Privacy mode's stand-in for a free-text field (see the header): its classification object, which holds no text.
const privacyField = (v) => !!v && typeof v === 'object' && !Array.isArray(v) && Object.hasOwn(v, '__privacyMode');

function gateOf(message) {
  return message.startsWith('Background shell:') ? 'background-shell' : 'shell-stream';
}

/**
 * The typed event of one split line (without offset), or { invalid: true } for a known message whose fields do not
 * validate, or null for a line this reader does not type. Lines carrying both a toolCallId and a conversationId that
 * are not otherwise typed become 'tool_call_conversation' (attribution only).
 */
function typeDaemonLogLine(p) {
  if (!p) return null;
  const d = p.data || {};
  const toolCallId = idOf(d.toolCallId) ?? idOf(d.tool_call_id);
  const conversationId = uuidOf(d.conversationId) ?? uuidOf(d.conversation_id);
  const base = {};
  if (p.clock) base.clock = p.clock;
  if (p.level) base.level = p.level;
  const sub = subagentFields(d);
  if (sub) base.subagent = sub;
  const need = (ok, event) => (ok ? { ...base, ...event } : { invalid: true });
  const msg = p.message;
  if (msg === MSG.toolStart) {
    return need(toolCallId, { kind: 'tool_call_start', tool_call_id: toolCallId, harness_tool_name: strOf(d.harnessToolName) ?? null,
      tool_name: strOf(d.toolName) ?? null, dynamic: d.isDynamicToolCall === true });
  }
  if (msg === MSG.toolSuccess) {
    return need(toolCallId, { kind: 'tool_call_success', tool_call_id: toolCallId, harness_tool_name: strOf(d.harnessToolName) ?? null,
      duration_ms: numOf(d.durationMs) ?? null });
  }
  if (TOOL_ERROR_RE.test(msg)) {
    const tail = /(?:^|\s)error=(\S+)/.exec(p.tail || '');
    return need(toolCallId, { kind: 'tool_call_error', tool_call_id: toolCallId, harness_tool_name: strOf(d.harnessToolName) ?? null,
      variant: msg.slice('nal.tool_call.'.length), error: tail ? tail[1] : null, error_name: strOf(d.errorName) ?? null,
      error_classification: strOf(d.errorClassification) ?? null, duration_ms: numOf(d.durationMs) ?? null });
  }
  if (msg === MSG.shellGateReached || msg === MSG.backgroundGateReached) {
    return need(toolCallId, { kind: 'approval_gate_reached', tool_call_id: toolCallId, gate: gateOf(msg), skip_approval: d.skipApproval === true });
  }
  if (msg === MSG.approvalRequested) {
    return need(toolCallId, { kind: 'approval_requested', tool_call_id: toolCallId, approval_mode: strOf(d.approvalMode) ?? null,
      reason_types: Array.isArray(d.approvalReasonTypes) ? d.approvalReasonTypes.filter((x) => typeof x === 'string').slice(0, 20) : [] });
  }
  const watchdog = BLOCK_REASON_WATCHDOG_RE.exec(msg);
  if (watchdog) {
    // A held Write prompt (see the header): the same shown-prompt event as the Shell request, bound by the line's own
    // toolId to the call. duration_ms: how long the wait had lasted when the line was written, as the line states it.
    const toolId = idOf(d.toolId);
    return need(toolId, { kind: 'approval_requested', tool_call_id: toolId, variant: 'block_reason_watchdog', duration_ms: Number(watchdog[1]),
      context_tool_name: strOf(d.toolName) ?? null, approval_mode: null, reason_types: [] });
  }
  if (msg === MSG.shellGateAllowed || msg === MSG.backgroundGateAllowed) {
    return need(toolCallId, { kind: 'approval_allowed', tool_call_id: toolCallId, gate: gateOf(msg),
      effective_policy_type: strOf(d.effectivePolicyType) ?? null });
  }
  if (GROK_APPROVAL_DENIED_PATTERNS.some((re) => re.test(msg))) {
    return need(toolCallId, { kind: 'approval_denied', tool_call_id: toolCallId, gate: gateOf(msg), observed: false });
  }
  if (msg === MSG.cancelReceived) {
    // A privacy-mode classification object in place of the reason (see the header): a cancel whose reason is unknown.
    return need(typeof d.reason === 'string' || privacyField(d.reason), { kind: 'cancel_received', reason: strOf(d.reason, 4096) ?? null });
  }
  if (msg === MSG.turnRouting) {
    const generation = uuidOf(d.generationUUID);
    return need(conversationId && generation, { kind: 'turn_routing', conversation_id: conversationId, generation_uuid: generation,
      action: strOf(d.actionCase) ?? null, model_id: strOf(d.modelId) ?? null,
      // The logger context: inside a sub-agent it is the parent's Task call (toolName TASK, toolId = its toolCallId).
      context_tool_name: strOf(d.toolName) ?? null, context_tool_id: idOf(d.toolId) ?? null });
  }
  if (msg === MSG.subagentResolved) {
    return need(sub && sub.parent_agent_tool_call_id, { kind: 'subagent_resolved', tool_call_id: sub && sub.parent_agent_tool_call_id,
      model_id: strOf(d.modelId) ?? null });
  }
  if (msg === MSG.subagentStarted) {
    return need(toolCallId, { kind: 'subagent_started', tool_call_id: toolCallId, subagent_type: strOf(d.subagentType) ?? null });
  }
  if (msg === MSG.subagentCompleted) {
    const agent = uuidOf(d.agentId);
    return need(toolCallId && agent, { kind: 'subagent_completed', tool_call_id: toolCallId, child_conversation_id: agent,
      duration_ms: numOf(d.durationMs) ?? null });
  }
  if (msg === MSG.backgroundShellStarted || msg === MSG.backgroundShellExited) {
    const started = msg === MSG.backgroundShellStarted;
    const event = { kind: started ? 'background_shell_started' : 'background_shell_exited', conversation_id: conversationId,
      tool_call_id: toolCallId, shell_id: numOf(d.shell_id) ?? null };
    if (!started) Object.assign(event, { exit_code: numOf(d.exit_code) ?? null, aborted: typeof d.aborted === 'boolean' ? d.aborted : null,
      reason: strOf(d.reason) ?? null });
    return need(conversationId && toolCallId, event);
  }
  if (msg === MSG.backgroundWakeupEnqueue) {
    // conversation_id as written: for a sub-agent's shell it named the root conversation (see the header).
    return need(conversationId, { kind: 'background_wakeup_enqueue', conversation_id_as_written: conversationId,
      task_id: strOf(d.task_id) ?? null, completion_status: strOf(d.completion_status) ?? null, outcome: strOf(d.outcome) ?? null });
  }
  if (msg === MSG.backgroundWakeupFlush) {
    const session = uuidOf(d.session_id);
    const turn = uuidOf(d.turn_id);
    return need(session && turn, { kind: 'background_wakeup_flush', conversation_id: session, request_id: turn,
      task_ids: Array.isArray(d.task_ids) ? d.task_ids.filter((x) => typeof x === 'string').slice(0, 100) : [],
      joined_queued_turn: typeof d.joined_queued_turn === 'boolean' ? d.joined_queued_turn : null });
  }
  if (msg === MSG.backgroundTaskCompletion) {
    return { ...base, kind: 'background_task_completion', outcome: strOf(d.outcome) ?? null,
      task_ids: Array.isArray(d.task_ids) ? d.task_ids.filter((x) => typeof x === 'string').slice(0, 100) : [] };
  }
  if (toolCallId && conversationId) return { ...base, kind: 'tool_call_conversation', tool_call_id: toolCallId, conversation_id: conversationId };
  return null;
}

// ---------------------------------------------------------------------------------------------- incremental parse

/**
 * A reader's state for one daemon log. caught_up (clockDaemonLogRead): false until the reader has read the file to its
 * end once, unless the reader saw the file appear (caughtUp: createDaemonLogSightings); a reset read (the file replaced
 * or truncated) starts over from a fresh state, and so from a fresh catch-up.
 */
function createDaemonLogState({ caughtUp = false } = {}) {
  return { offset: 0, discarding: false, seen_wakeups: new Set(), skipped: 0, invalid: 0, caught_up: !!caughtUp };
}

function parseLineInto(state, line, offset, events) {
  const p = splitDaemonLogLine(line);
  if (p && p.ctx) {
    const w = WAKEUP_CTX_RE.exec(p.ctx);
    const key = w && `${w[2]}.${w[3]}`;
    if (w && !state.seen_wakeups.has(key)) {
      state.seen_wakeups.add(key);
      events.push({ kind: 'background_wakeup', offset, ...(p.clock ? { clock: p.clock } : {}), wake: w[1], conversation_id: w[2], request_id: w[3] });
    }
  }
  const typed = typeDaemonLogLine(p);
  if (!typed) { state.skipped++; return; }
  if (typed.invalid) { state.invalid++; return; }
  events.push({ offset, ...typed });
}

/**
 * Parse the bytes of a daemon log that start at byte offset `chunkStart` (normally state.offset). Only complete
 * lines are consumed; a partial last line waits for the next call (state.offset stops at its first byte).
 * Returns { events, next_offset, skipped, invalid } (skipped/invalid count this call's lines).
 */
function parseDaemonLogChunk(state, chunk, chunkStart = state.offset) {
  const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk || '');
  const events = [];
  const before = { skipped: state.skipped, invalid: state.invalid };
  let pos = 0;
  if (state.discarding) {
    // The tail of a line longer than MAX_LINE_BYTES: drop it through its newline.
    const nl = bytes.indexOf(0x0a);
    if (nl === -1) {
      state.offset = chunkStart + bytes.length;
      return { events, next_offset: state.offset, skipped: 0, invalid: 0 };
    }
    pos = nl + 1;
    state.discarding = false;
  }
  for (;;) {
    const nl = bytes.indexOf(0x0a, pos);
    if (nl === -1) break;
    if (nl - pos > MAX_LINE_BYTES) state.skipped++;
    else {
      let line = bytes.toString('utf8', pos, nl);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line) parseLineInto(state, line, chunkStart + pos, events);
    }
    pos = nl + 1;
  }
  if (bytes.length - pos > MAX_LINE_BYTES) {
    state.skipped++;
    state.discarding = true;
    pos = bytes.length;
  }
  state.offset = chunkStart + pos;
  return { events, next_offset: state.offset, skipped: state.skipped - before.skipped, invalid: state.invalid - before.invalid };
}

/**
 * Read what a daemon log gained since state.offset (at most maxBytes) and parse it. A file shorter than the offset
 * (replaced or truncated) restarts from 0 with a fresh state (`reset: true`).
 */
function readDaemonLogIncrement(filePath, state, { maxBytes = MAX_READ_BYTES } = {}) {
  let st;
  try { st = fs.lstatSync(filePath); } catch { return { ok: false, reason: 'missing', events: [] }; }
  if (!st.isFile() || !DAEMON_LOG_RE.test(path.basename(filePath))) return { ok: false, reason: 'not-a-daemon-log', events: [] };
  let reset = false;
  if (st.size < state.offset) {
    Object.assign(state, createDaemonLogState());
    reset = true;
  }
  // At least one maximal line per read, so a long line can never stall the reader (it is then skipped whole).
  const length = Math.min(st.size - state.offset, Math.max(maxBytes, MAX_LINE_BYTES + 1));
  if (length <= 0) return { ok: true, events: [], next_offset: state.offset, skipped: 0, invalid: 0, reset };
  const buf = Buffer.alloc(length);
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const n = fs.readSync(fd, buf, 0, length, state.offset);
    return { ok: true, ...parseDaemonLogChunk(state, buf.subarray(0, n), state.offset), reset };
  } catch {
    return { ok: false, reason: 'unreadable', events: [] };
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* closed */ }
  }
}

// ---------------------------------------------------------------------------------------------- line clocks

// Lines carry no date, and most no clock. A clock line's printed time is the UTC time of day it was logged at: in the
// 2.0.9 bank, 87 of 87 clock lines printed 0.2-190 ms before the recorded read that first saw them (never local time).
const DAY_MS = 86_400_000;
// A file's time can be coarser than the printed clock: a line may print up to this much after its file's mtime.
const CLOCK_BOUND_SLACK_MS = 2_000;
// Lines reach the file in order, but each is stamped before it is written: a line may print up to this much after the next.
const CLOCK_ORDER_SLACK_MS = 1_000;
const CLOCK_TEXT_RE = /^(\d{2}):(\d{2}):(\d{2})\.(\d{3})$/;

/** The milliseconds into its UTC day that a printed clock (HH:MM:SS.mmm) names; null when it is not one. */
function clockOfDayMs(text) {
  const m = typeof text === 'string' ? CLOCK_TEXT_RE.exec(text) : null;
  if (!m) return null;
  const [h, min, sec, ms] = m.slice(1).map(Number);
  return h < 24 && min < 60 && sec < 60 ? ((h * 60 + min) * 60 + sec) * 1000 + ms : null;
}

/**
 * Clock the typed events of one read of a daemon log (file order). boundMs: the read's upper bound for every line in it
 * (the file's mtime after the read, capped at the read's clock). A reader that keeps up with the file (catchUp false)
 * clocks every event at boundMs: each line reached the file after the reader's previous read. A catch-up read (catchUp:
 * the reader's first read of a file that was already there, as after an Orchestra restart, until it reaches the file's
 * end) holds lines of any age under that one bound, so there:
 *   - a clock line is clocked at its printed time: the latest instant with that UTC time of day at or before the bound,
 *     and at or before the next clock line's instant (a log crossing midnight reads in order); an old line reads old;
 *   - any other line keeps boundMs and is marked catch_up: true. Its own time is unknown, so it never starts a running
 *     turn (lib/grok_unified_records.js routedTurnOf).
 * Known limit: a clock line more than a day older than the next clock line (or than the bound, with only clockless
 * lines after it) reads whole days too new. Returns new event objects; the input is not changed.
 */
function clockDaemonLogEvents(events, { boundMs, catchUp = false } = {}) {
  const list = Array.isArray(events) ? events : [];
  if (!catchUp || !Number.isFinite(boundMs)) return list.map((e) => ({ ...e, clock_ms: boundMs }));
  const out = new Array(list.length);
  let limit = boundMs + CLOCK_BOUND_SLACK_MS;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const e = list[i];
    const ofDay = clockOfDayMs(e && e.clock);
    if (ofDay === null) { out[i] = { ...e, clock_ms: boundMs, catch_up: true }; continue; }
    let at = Math.floor(limit / DAY_MS) * DAY_MS + ofDay;
    if (at > limit) at -= DAY_MS;
    out[i] = { ...e, clock_ms: Math.min(at, boundMs) };
    limit = at + CLOCK_ORDER_SLACK_MS;
  }
  return out;
}

/**
 * Clock one read of a daemon log (readDaemonLogIncrement's result `read`, on the reader's `state` for that file) and
 * advance the reader's catch-up (clockDaemonLogEvents): a state starts in a catch-up (a reset read is a fresh state)
 * unless the reader saw its file appear, and a read that leaves no complete line unread ends it. The one clock of the
 * readers whose lines feed the board or a recording: the production source (lib/grok_unified_io.js) and the capture
 * (lib/grok_unified_capture.js), so a recording holds the clocks the board serves. boundMs: the file's mtime after the
 * read, capped at the read's clock; prevOffset: state.offset before the read; sizeAfter: the file's size after the read
 * (null when it could not be read). Returns the clocked events.
 */
function clockDaemonLogRead(state, read, { boundMs, prevOffset, sizeAfter = null } = {}) {
  const events = clockDaemonLogEvents(read && read.events, { boundMs, catchUp: !state.caught_up });
  const reset = !!(read && read.reset);
  if (Number.isFinite(sizeAfter) && (state.offset >= sizeAfter || (!reset && state.offset === prevOffset))) state.caught_up = true;
  return events;
}

/**
 * The logs of each daemon pid a reader saw at its last read of that pid (the newest `max` pids). appeared(key, paths)
 * records this read's paths and returns those that were not there at that last read: every line of such a log is newer
 * than that read, so the reader's first read of it is no catch-up read (createDaemonLogState({ caughtUp: true })). A pid
 * the reader never read (or forgot) has none: its logs may be of any age.
 */
function createDaemonLogSightings(max = 64) {
  const byKey = new Map();
  return {
    appeared(key, paths) {
      const list = Array.isArray(paths) ? paths : [];
      const before = byKey.get(key);
      byKey.delete(key);
      byKey.set(key, new Set(list));
      while (byKey.size > max) byKey.delete(byKey.keys().next().value);
      return new Set(before ? list.filter((p) => !before.has(p)) : []);
    },
  };
}

// ---------------------------------------------------------------------------------------------- files, leases

function daemonLogsDir(grokHome = getGrokHome()) {
  return path.join(grokHome, 'agent-host', 'daemon-logs');
}

function parseDaemonLogName(name) {
  const m = DAEMON_LOG_RE.exec(String(name || ''));
  return m ? { pid: Number(m[1]), id: m[2] } : null;
}

/** Daemon log files of one pid (daemon-<pid>-<hex>.log, regular files only), sorted by name. */
function daemonLogsForPid(grokHome, pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return [];
  const dir = daemonLogsDir(grokHome);
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names.filter((n) => { const p = parseDaemonLogName(n); return p && p.pid === pid; })
    .map((n) => path.join(dir, n))
    .filter((p) => { try { return fs.lstatSync(p).isFile(); } catch { return false; } })
    .sort();
}

/**
 * <grok home>/agent-host/session-leases/<session id>.lock: { ok, pid, socket_path, extra_lines } or { ok: false, reason }.
 * The first line must be a pid; when the second names a daemon socket it must be that pid's (a sanity check).
 */
function readSessionLease(grokHome, sessionId) {
  if (!UUID_RE.test(String(sessionId || ''))) return { ok: false, reason: 'bad-session-id' };
  const file = path.join(grokHome, 'agent-host', 'session-leases', `${sessionId}.lock`);
  let st;
  try { st = fs.lstatSync(file); } catch { return { ok: false, reason: 'no-lease' }; }
  if (!st.isFile() || st.size > MAX_LEASE_BYTES) return { ok: false, reason: 'unrecognized-lease' };
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return { ok: false, reason: 'unreadable' }; }
  const lines = text.split('\n').map((s) => s.trim());
  if (!/^\d{1,10}$/.test(lines[0] || '')) return { ok: false, reason: 'unrecognized-lease' };
  const pid = Number(lines[0]);
  const socket = lines[1] || '';
  const sock = /(?:^|\/)daemon-(\d{1,10})\.sock$/.exec(socket);
  if (socket && (!sock || Number(sock[1]) !== pid)) return { ok: false, reason: 'lease-socket-mismatch' };
  return { ok: true, pid, socket_path: socket || null, extra_lines: lines.slice(2).filter(Boolean) };
}

/**
 * The daemon logs that hold a session's lines: through its own lease, or (a sub-agent has none) its nearest
 * ancestor's, following parentOf (child -> parent, e.g. listUnifiedSessions().parent_of).
 */
function daemonLogsForSession(grokHome, sessionId, { parentOf = {}, maxDepth = 8 } = {}) {
  let id = sessionId;
  for (let depth = 0; depth <= maxDepth && id; depth++) {
    const lease = readSessionLease(grokHome, id);
    if (lease.ok) return { ok: true, lease_session_id: id, pid: lease.pid, logs: daemonLogsForPid(grokHome, lease.pid) };
    if (lease.reason !== 'no-lease') return { ok: false, reason: lease.reason, lease_session_id: id };
    id = parentOf && typeof parentOf[id] === 'string' ? parentOf[id] : null;
  }
  return { ok: false, reason: 'no-lease' };
}

// ---------------------------------------------------------------------------------------------- attribution

/** tool_call_id -> conversation_id from events that carry both; an id claimed by two conversations is dropped. */
function toolCallConversations(events) {
  const map = new Map();
  const conflicts = new Set();
  for (const e of events || []) {
    if (!e || !e.tool_call_id || !e.conversation_id) continue;
    if (conflicts.has(e.tool_call_id)) continue;
    const prior = map.get(e.tool_call_id);
    if (prior && prior !== e.conversation_id) { map.delete(e.tool_call_id); conflicts.add(e.tool_call_id); continue; }
    map.set(e.tool_call_id, e.conversation_id);
  }
  return { map, conflicts: [...conflicts] };
}

/** Child conversation -> parent Task tool call, from "subagent completed" and child turn-routing in a TASK context. */
function subagentLinks(events) {
  const links = new Map();
  for (const e of events || []) {
    if (e.kind === 'subagent_completed' && !links.has(e.child_conversation_id)) {
      links.set(e.child_conversation_id, { child_conversation_id: e.child_conversation_id, parent_tool_call_id: e.tool_call_id, source: 'subagent_completed' });
    } else if (e.kind === 'turn_routing' && e.context_tool_name === 'TASK' && e.context_tool_id && !links.has(e.conversation_id)) {
      links.set(e.conversation_id, { child_conversation_id: e.conversation_id, parent_tool_call_id: e.context_tool_id, source: 'turn_routing_context' });
    }
  }
  return [...links.values()];
}

/**
 * Pending gates of one conversation, pure: a permission gate reached or requested (a Shell request line, or a held
 * Write's watchdog line) with no allowed/denied line, no tool end in the log (success, or an error end such as a
 * denied Write's failure or a cancelled one's aborted) and no result in the store; a question (harness tool
 * AskQuestion) started with no end and no store result. The conversation's tool calls are the store's own ids
 * (committed + in-progress) plus ids the log attributes to this conversation through lines carrying both ids.
 * Never by time.
 *   options: { conversationId, toolCallIds: [...store ids], resultToolCallIds: [...store ids that have a result] }
 * Returns [{ kind: 'permission'|'question', tool_call_id, harness_tool_name, gate, prompt_shown, offset }].
 */
function pendingGates(events, { conversationId, toolCallIds = [], resultToolCallIds = [] } = {}) {
  const own = new Set(toolCallIds);
  if (conversationId) {
    for (const [id, conv] of toolCallConversations(events).map) if (conv === conversationId) own.add(id);
  }
  const results = new Set(resultToolCallIds);
  const byId = new Map();
  for (const e of events || []) {
    if (!e || !e.tool_call_id || !own.has(e.tool_call_id)) continue;
    if (!byId.has(e.tool_call_id)) byId.set(e.tool_call_id, []);
    byId.get(e.tool_call_id).push(e);
  }
  const pending = [];
  for (const [id, list] of byId) {
    if (results.has(id)) continue;
    const has = (kind) => list.some((e) => e.kind === kind);
    const ended = has('tool_call_success') || has('tool_call_error');
    if (ended) continue;
    const start = list.find((e) => e.kind === 'tool_call_start');
    const gate = list.find((e) => e.kind === 'approval_gate_reached' || e.kind === 'approval_requested');
    if (gate && !has('approval_allowed') && !has('approval_denied')) {
      const reached = list.find((e) => e.kind === 'approval_gate_reached');
      pending.push({ kind: 'permission', tool_call_id: id, harness_tool_name: start ? start.harness_tool_name : null,
        gate: reached ? reached.gate : null, prompt_shown: has('approval_requested'), offset: gate.offset });
    } else if (start && start.harness_tool_name === 'AskQuestion') {
      pending.push({ kind: 'question', tool_call_id: id, harness_tool_name: 'AskQuestion', gate: null, prompt_shown: true, offset: start.offset });
    }
  }
  return pending.sort((a, b) => a.offset - b.offset);
}

module.exports = {
  GROK_APPROVAL_DENIED_PATTERNS,
  MAX_LINE_BYTES,
  daemonLogsDir,
  parseDaemonLogName,
  parseJsLikeObject,
  splitDaemonLogLine,
  typeDaemonLogLine,
  createDaemonLogState,
  parseDaemonLogChunk,
  readDaemonLogIncrement,
  clockDaemonLogEvents,
  clockDaemonLogRead,
  createDaemonLogSightings,
  daemonLogsForPid,
  readSessionLease,
  daemonLogsForSession,
  toolCallConversations,
  subagentLinks,
  pendingGates,
};
