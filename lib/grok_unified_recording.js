'use strict';

/*
 * grok_unified_recording.js — the signal-recording format of a Grok CLI 2.0.9 ("unified" channel) capture, in one
 * place: the three record types a capture appends to its transcript phases, the builders the capture calls, the
 * structural sanitizer lib/signal_recording.js applies to them, the usable predicate its declared-signal check uses,
 * and the clock shift the replay applies (lib/grok_unified_replay.js reads them back).
 *
 * A unified recording is stamped `grok_source: "unified-store"` (top level). Its transcript phases keep the legacy
 * shape (each phase's text holds every record observed up to that phase, one JSON object per line), but the lines
 * are these records instead of events.jsonl / updates.jsonl lines:
 *
 *   grok_unified_snapshot  { type, conversation_id, projection }
 *       one store change of one conversation (the watched root or a sub-agent it links): projection is
 *       lib/grok_unified_store.js projectUnifiedForRecording(decoded), text-free. The replay serves each
 *       conversation's LAST snapshot in the phase.
 *   grok_unified_log       { type, daemon_pid, log, clock_ms, event }
 *       one parsed daemon-log line (lib/grok_agent_host_log.js typed event, allowlisted keys) with its clock, as the
 *       production source clocks it (lib/grok_agent_host_log.js clockDaemonLogRead): the log file's mtime after the read
 *       that first saw the line, capped at that read; in a catch-up read (the capture's first read of a log that was
 *       already there) a clock line's printed time instead, and any other line's event carries catch_up: true. `log`
 *       (the file's basename) is kept in the raw recording only.
 *   grok_unified_lease     { type, session_id, ok, pid, host_pid } | { type, session_id, ok: false, reason }
 *       the session lease that names the daemon (lines 1 and 3 of <grok home>/agent-host/session-leases/<sid>.lock).
 *
 * Epoch clocks are milliseconds in keys named in EPOCH_MS_KEYS; durations (duration_ms) are never epoch clocks. No
 * record carries a path, a prompt, a title, a tool argument, note text or a log line: the builders keep only the
 * allowlisted keys, and the sanitizer keeps only allowlisted keys again (ids through the recording-wide pseudonym
 * mapper so joins survive; enums, tool names, model ids, effort, counts and clocks kept; free text never: a turn's
 * cancel reason and a log line's reason are redacted, decoder notes keep only their own grammar, the daemon log's
 * file name is dropped; a lease's reason and a cancelled turn's stop_reason are the reader's own enums and stay).
 *
 * Phases are cumulative: each phase holds every record of the phase before it (replay order), in the same order,
 * then its own new ones. A capture never compacts a phase (grokUnifiedPhaseCompaction; the replay refuses one).
 */

const GROK_UNIFIED_SOURCE = 'unified-store';
const GROK_UNIFIED_SNAPSHOT = 'grok_unified_snapshot';
const GROK_UNIFIED_LOG = 'grok_unified_log';
const GROK_UNIFIED_LEASE = 'grok_unified_lease';
const GROK_UNIFIED_RECORD_TYPES = Object.freeze([GROK_UNIFIED_SNAPSHOT, GROK_UNIFIED_LOG, GROK_UNIFIED_LEASE]);
const RECORD_TYPES = new Set(GROK_UNIFIED_RECORD_TYPES);

// Epoch-millisecond clocks (shifted by the replay). Every other *_ms key is a duration and is never shifted.
const EPOCH_MS_KEYS = Object.freeze(['created_ms', 'updated_ms', 'started_ms', 'ended_ms', 'user_message_ms',
  'pending_started_ms', 'recorded_ms', 'completed_ms', 'clock_ms']);
const EPOCH_KEYS = new Set(EPOCH_MS_KEYS);
const DURATION_MS_KEYS = Object.freeze(['duration_ms']);

const REDACTED = '[redacted]';
const TURN_STATUSES = new Set(['done', 'cancelled', 'running', 'unknown']);
const { TURN_STOP_REASONS } = require('./live_feed_turn_outcome');
const RESULT_STATUSES = new Set(['success', 'error']);
const TODO_STATUSES = new Set(['pending', 'in_progress', 'completed', 'cancelled']);
// Vendor identifiers: tool names, enums, kinds. A value outside the pattern is replaced, never kept.
const SAFE_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.:-]{0,127}$/;
// Model ids in the shape vendors write them (grok-code-fast-1, grok-4.1-fast, x-ai/grok-4, provider:model): letters,
// digits and . _ - / : only, so an e-mail address is never a model id.
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const EFFORT_RE = /^[a-z][a-z0-9_-]{0,31}$/;
// A tool call's error code (the daemon line's "error=<code>" tail; the reader keys on "cancel_action"): lowercase
// words only, so a token the vendor printed there never survives.
const ERROR_CODE_RE = /^[a-z][a-z_]{0,63}$/;
const CLOCK_RE = /^\d{2}:\d{2}:\d{2}\.\d{3}$/;

// Decoder notes (lib/grok_unified_store.js decodeUnifiedSnapshot `unrecognized`). Diagnostics only: no replay reads
// them. A note is kept only in the decoder's own grammar: its fixed notes, protobuf field numbers under its known
// kinds, ref kinds, numeric statuses. A slot the decoder fills from the store (a vendor JSON key, a message role or
// part type, an ItemTable / key-value key's namespace) is kept only as a plain identifier with no hex run of 8 or more
// (so no UUID, hash or long number) and no extension, else reduced to "*"; a side entry's file name always reduces.
// Anything else is dropped.
const DECODER_NOTES = new Set([
  'blob.sha-mismatch', 'blob.oversize-not-read', 'message.not-json', 'message.tool-call.invalid',
  'message.tool-call.duplicate-id', 'message.tool-result.invalid', 'tool-result.no-high-level-result',
  'root.4.invalid', 'root.4.not-json', 'root.4.tool-call.invalid', 'root.4.providerOptions.shape', 'root.4.cursor.shape',
  'root.4.cursor.pendingToolCallStartedAtMs.invalid', 'root.4.cursor.pendingToolExecutionContracts.shape',
  'root.4.stale-pending-call', 'root.16.invalid', 'root.1000.invalid',
  'todo.undecodable', 'todo.invalid', 'todo.duplicate-id',
  'step.undecodable', 'step.ambiguous', 'step.body-undecodable', 'step.tool.no-id', 'step.tool.payload-ambiguous',
  'turn.missing-blob', 'turn.undecodable', 'turn.17.undecodable', 'turn.17-with-1000.5-reason',
  'turn.1000.5-without-17-or-reason', 'turn.1000.5.status-unrecognized', 'turn.1000.5.4.undecodable',
  'turn.1000.5.4.title-unrecognized', 'turn.user-node-missing', 'turn.step-missing', 'usernode.message-id-differs',
  'side:usage.json.unparsable', 'side:usage.json.session-mismatch', 'side:usage.json.turn-invalid',
  'side:grok-session-tally.unparsable', 'side:grok-session-effort.shape', 'side:grok-last-active-at.unparsable',
  'side:grok-task-ends.entry-shape', 'side:grok-task-ends.unparsable',
  'item:agentHost:sessionManifest.unparsable', 'item:agentHost:turnModel.unparsable', 'item:agentHost:listingProjection.unparsable',
  'sessions.scan-cap', 'sessions.over-cap', 'sessions.root-unreadable', 'sessions.child-claimed-twice',
]);
const NOTE_FIELD_RE = /^(?:root|turn|usernode|step|todo)(?:\.(?:\d{1,9}|outer|text|thinking))*\.\d{1,9}$/;
const NOTE_REF_RE = /^(?:root|turn)\.\d{1,9}\.(?:bad-ref|too-many-refs|missing-blob|not-json)$/;
const NOTE_STATUS_RE = /^(?:todo\.invalid:status=-?\d{1,20}|turn\.17\.status=(?:-?\d{1,20}|none)(?:-no-end)?)$/;
const HEX_RUN_RE = /[0-9a-f]{8}/i;
const noteKey = (s) => /^[A-Za-z_][A-Za-z0-9_]{0,39}$/.test(s) && !HEX_RUN_RE.test(s);
const noteEnum = (s) => /^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(s) && !HEX_RUN_RE.test(s);
// [prefix pattern, whether the slot after it is kept]; the first matching prefix decides.
const NOTE_SLOTS = Object.freeze([
  [/^tool-result\.status:/, (v) => v === 'none' || v.split(',').every(noteKey)],
  [/^message\.(?:role|part):/, noteEnum],
  [/^root\.4\.(?:providerOptions|cursor)\./, noteKey],
  [/^side:(?:usage\.json|grok-session-tally|grok-task-ends)\./, noteKey],
  // The decoder writes an ItemTable / key-value key with its last ":"-segment as "*" (backgroundReplay:*).
  [/^(?:item|kv):/, (v) => v.replace(/:\*$/, '').split(':').every(noteKey)],
  [/^side-entry:/, () => false],
]);

// The typed daemon-log event keys a recording keeps (lib/grok_agent_host_log.js typeDaemonLogLine), by treatment.
const LOG_ID_KEYS = Object.freeze({ tool_call_id: 'tool', conversation_id: 'sess', child_conversation_id: 'sess',
  conversation_id_as_written: 'sess', generation_uuid: 'id', context_tool_id: 'tool', request_id: 'turn', task_id: 'task' });
// error_classification: a tool error end's own class (user_rejected: a denied Write's failure; aborted: a cancelled one).
const LOG_NAME_KEYS = new Set(['kind', 'level', 'harness_tool_name', 'tool_name', 'variant', 'error_name', 'error_classification', 'gate',
  'approval_mode', 'effective_policy_type', 'action', 'context_tool_name', 'subagent_type', 'completion_status', 'outcome', 'wake']);
const LOG_NUMBER_KEYS = new Set(['offset', 'duration_ms', 'shell_id', 'exit_code']);
// catch_up: a line read in a catch-up read whose own time is unknown (lib/grok_agent_host_log.js clockDaemonLogEvents).
const LOG_BOOL_KEYS = new Set(['dynamic', 'skip_approval', 'observed', 'aborted', 'joined_queued_turn', 'catch_up']);
const LOG_SUBAGENT_KEYS = Object.freeze({ subagent_request_id: 'turn', parent_request_id: 'turn', root_parent_request_id: 'turn',
  parent_agent_tool_call_id: 'tool', agent_id: 'sess' });
const LOG_EVENT_KEYS = new Set([...Object.keys(LOG_ID_KEYS), ...LOG_NAME_KEYS, ...LOG_NUMBER_KEYS, ...LOG_BOOL_KEYS,
  'error', 'model_id', 'clock', 'reason', 'reason_types', 'task_ids', 'subagent']);

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const finite = (v) => typeof v === 'number' && Number.isFinite(v);
const nonEmpty = (v) => typeof v === 'string' && v.length > 0;
const arr = (v) => (Array.isArray(v) ? v : []);

/** Whether a recording is a unified-store capture (its own top-level stamp; never guessed from its content). */
function isGrokUnifiedRecording(rec) {
  return !!rec && typeof rec === 'object' && rec.grok_source === GROK_UNIFIED_SOURCE;
}

/** Whether one parsed transcript line is a unified record (by its type alone: no other recording writes these). */
function isGrokUnifiedRecord(obj) {
  return isPlainObject(obj) && RECORD_TYPES.has(obj.type);
}

/** The sanitized value of a recording's grok_source stamp; any value but "unified-store" is a capture bug. */
function grokSourceStamp(value) {
  if (value !== GROK_UNIFIED_SOURCE) throw new Error(`grok_source must be "${GROK_UNIFIED_SOURCE}" (got ${JSON.stringify(value)})`);
  return GROK_UNIFIED_SOURCE;
}

// ---------------------------------------------------------------------------------------------- builders (capture)

/**
 * grok_unified_snapshot for one decoded conversation (lib/grok_unified_store.js decodeUnifiedSnapshot /
 * readUnifiedSession / a source's loadView conversations; ok: true). Throws on a failed decode.
 */
function grokUnifiedSnapshotRecord(decoded) {
  const projection = require('./grok_unified_store').projectUnifiedForRecording(decoded);
  return { type: GROK_UNIFIED_SNAPSHOT, conversation_id: projection.session_id, projection };
}

/**
 * grok_unified_log for one parsed daemon-log line: `event` is a typed event (lib/grok_agent_host_log.js
 * parseDaemonLogChunk / readDaemonLogIncrement, or a source's readDaemonLogs row, which already carries clock_ms and
 * the log's basename). pid is the daemon's (the log's name and the lease's line 1); clockMs defaults to the event's
 * clock_ms. Only the allowlisted keys are kept.
 */
function grokUnifiedLogRecord(event, { pid, clockMs, log } = {}) {
  if (!isPlainObject(event) || !nonEmpty(event.kind)) throw new Error('grokUnifiedLogRecord needs a typed daemon-log event');
  const clock = finite(clockMs) ? clockMs : event.clock_ms;
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('grokUnifiedLogRecord needs the daemon pid');
  if (!finite(clock)) throw new Error('grokUnifiedLogRecord needs the line clock (clock_ms)');
  const kept = {};
  for (const [k, v] of Object.entries(event)) if (LOG_EVENT_KEYS.has(k) && v !== undefined) kept[k] = v;
  const name = typeof log === 'string' ? log : event.log;
  return { type: GROK_UNIFIED_LOG, daemon_pid: pid, ...(typeof name === 'string' && name ? { log: name } : {}), clock_ms: clock, event: kept };
}

/**
 * grok_unified_lease for one session's lease read: lib/grok_agent_host_log.js readSessionLease's result (or the
 * source's leaseInfo, which adds host_pid). The socket path and the lease's other lines are not kept.
 */
function grokUnifiedLeaseRecord(sessionId, lease) {
  if (!nonEmpty(sessionId) || !isPlainObject(lease)) throw new Error('grokUnifiedLeaseRecord needs a session id and a lease read');
  if (lease.ok !== true) return { type: GROK_UNIFIED_LEASE, session_id: sessionId, ok: false, reason: typeof lease.reason === 'string' ? lease.reason : 'unreadable' };
  const fromLines = Array.isArray(lease.extra_lines) && /^\d{1,10}$/.test(lease.extra_lines[0] || '') ? Number(lease.extra_lines[0]) : null;
  const host = Number.isSafeInteger(lease.host_pid) ? lease.host_pid : fromLines;
  return { type: GROK_UNIFIED_LEASE, session_id: sessionId, ok: true, pid: lease.pid, host_pid: host };
}

// ---------------------------------------------------------------------------------------------- reading

/** The unified records of one transcript text (JSONL), in line order; other or unparseable lines are skipped. */
function parseGrokUnifiedRecords(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const t = line.trim();
    if (!t) continue;
    let obj;
    try { obj = JSON.parse(t); } catch { continue; }
    if (isGrokUnifiedRecord(obj)) out.push(obj);
  }
  return out;
}

/** Every parsed line of a recording's transcripts (sorted refs, line order): the row space the sanitize check aligns on. */
function recordingTranscriptRows(rec) {
  const rows = [];
  const transcripts = isPlainObject(rec && rec.transcripts) ? rec.transcripts : {};
  for (const ref of Object.keys(transcripts).sort()) {
    for (const line of String(transcripts[ref] || '').split('\n')) {
      const t = line.trim();
      if (!t) continue;
      try { rows.push(JSON.parse(t)); } catch { /* the transcript sanitizer drops it too */ }
    }
  }
  return rows;
}

function maxEpochMs(value, acc = { max: 0 }) {
  if (Array.isArray(value)) { for (const v of value) maxEpochMs(v, acc); return acc; }
  if (!isPlainObject(value)) return acc;
  for (const [k, v] of Object.entries(value)) {
    if (EPOCH_KEYS.has(k) && finite(v)) { if (v > acc.max) acc.max = v; } else if (v && typeof v === 'object') maxEpochMs(v, acc);
  }
  return acc;
}

/** The latest native epoch ms the records state (0 when none): the instant a phase's records are aligned on. */
function grokUnifiedLatestMs(records) {
  let max = 0;
  for (const r of arr(records)) {
    if (!isGrokUnifiedRecord(r) || r.type === GROK_UNIFIED_LEASE) continue;
    const m = maxEpochMs(r).max;
    if (m > max) max = m;
  }
  return max;
}

function shiftEpoch(value, shiftMs) {
  if (Array.isArray(value)) return value.map((v) => shiftEpoch(v, shiftMs));
  if (!isPlainObject(value)) return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = EPOCH_KEYS.has(k) && finite(v) ? v + shiftMs : v && typeof v === 'object' ? shiftEpoch(v, shiftMs) : v;
  }
  return out;
}

/** A copy of one unified record with every epoch clock (EPOCH_MS_KEYS) moved by shiftMs; durations never move. */
function shiftUnifiedRecord(rec, shiftMs) {
  if (!isGrokUnifiedRecord(rec)) return rec;
  return shiftEpoch(rec, finite(shiftMs) ? shiftMs : 0);
}

/**
 * Where a unified recording's phases stop being cumulative, or null when they never do. In replay order (t_ms, then
 * recorded order; lib/signal_replay.js steps phases that way) every phase must hold every record of the phase before
 * it, in the same order, before its own new ones. A compacted phase (only the latest snapshot per conversation) reads
 * the same through the recorded reader, but the false-clear check (lib/false_clear.js) reads a phase text longer than
 * the terminal phase's as activity after the clear, so compaction could hide that activity or invent it.
 * Returns { phase, previous, previous_records, records, at } (at: the first record index that differs).
 */
function grokUnifiedPhaseCompaction(rec) {
  const transcripts = isPlainObject(rec && rec.transcripts) ? rec.transcripts : {};
  const phases = arr(rec && rec.transcript_phases).filter((p) => isPlainObject(p) && typeof p.transcript_ref === 'string')
    .map((p, i) => ({ p, i })).sort((a, b) => (Number(a.p.t_ms) || 0) - (Number(b.p.t_ms) || 0) || a.i - b.i);
  let previous = null;
  for (const { p } of phases) {
    const lines = parseGrokUnifiedRecords(transcripts[p.transcript_ref]).map((r) => JSON.stringify(r));
    if (previous) {
      const at = previous.lines.findIndex((line, k) => line !== lines[k]);
      if (at !== -1) return { phase: p.transcript_ref, previous: previous.ref, previous_records: previous.lines.length, records: lines.length, at };
    }
    previous = { ref: p.transcript_ref, lines };
  }
  return null;
}

// ---------------------------------------------------------------------------------------------- sanitizer

function makeSafe(pseudo) {
  const id = (kind) => (v) => (nonEmpty(v) ? pseudo(v, kind) : null);
  return {
    sess: id('sess'), tool: id('tool'), turn: id('turn'), plain: id('id'), task: id('task'),
    num: (v) => (finite(v) ? v : null),
    name: (v) => (typeof v === 'string' ? (SAFE_NAME_RE.test(v) ? v : REDACTED) : null),
    model: (v) => (typeof v === 'string' ? (MODEL_ID_RE.test(v) ? v : REDACTED) : null),
    effort: (v) => (typeof v === 'string' ? (EFFORT_RE.test(v) ? v : REDACTED) : null),
    // A reason (a turn's cancel reason, a daemon line's cancel or shell-exit reason) is free text the vendor or the
    // user wrote; nothing grades it (the tracker reads a turn's status and end, never its reason): always redacted.
    reason: (v) => (typeof v === 'string' ? REDACTED : null),
  };
}

/** One decoder note as a sanitized recording keeps it (see DECODER_NOTES above), or null when it is dropped. */
function sanitizeDecoderNote(note) {
  if (typeof note !== 'string') return null;
  if (DECODER_NOTES.has(note) || NOTE_FIELD_RE.test(note) || NOTE_REF_RE.test(note) || NOTE_STATUS_RE.test(note)) return note;
  for (const [prefixRe, keep] of NOTE_SLOTS) {
    const m = prefixRe.exec(note);
    if (m) return keep(note.slice(m[0].length)) ? note : `${m[0]}*`;
  }
  return null;
}

function sanitizeDecoderNotes(notes) {
  const out = [];
  for (const n of arr(notes)) {
    const kept = sanitizeDecoderNote(n);
    if (kept !== null && !out.includes(kept)) out.push(kept);
  }
  return out;
}

function sanitizeProjection(p, pseudo) {
  if (!isPlainObject(p)) return null;
  const s = makeSafe(pseudo);
  const stepOut = (st) => ({ tool_call_id: s.tool(st && st.tool_call_id), started_ms: s.num(st && st.started_ms), ended_ms: s.num(st && st.ended_ms) });
  const turns = arr(p.turns).filter(isPlainObject).map((t) => {
    const out = { request_id: s.turn(t.request_id), status: TURN_STATUSES.has(t.status) ? t.status : 'unknown',
      started_ms: s.num(t.started_ms), ended_ms: s.num(t.ended_ms), model: s.model(t.model), effort: s.effort(t.effort) };
    if (finite(t.user_message_ms)) out.user_message_ms = t.user_message_ms;
    if (out.status === 'cancelled') {
      out.reason = s.reason(t.reason);
      out.terminal_status_code = s.num(t.terminal_status_code);
      // The decoder's own fixed code for a vendor's stop (lib/grok_unified_store.js stop_reason), never text.
      if (TURN_STOP_REASONS.includes(t.stop_reason)) out.stop_reason = t.stop_reason;
    }
    if (isPlainObject(t.tokens)) {
      out.tokens = {};
      for (const k of ['input', 'output', 'cache_read', 'cache_write', 'reasoning']) out.tokens[k] = s.num(t.tokens[k]);
    }
    if (t.unreadable === true) out.unreadable = true;
    out.tool_steps = arr(t.tool_steps).filter(isPlainObject).map(stepOut);
    return out;
  });
  const toolCalls = arr(p.tool_calls).filter(isPlainObject).map((c) => {
    const out = { tool_call_id: s.tool(c.tool_call_id), tool_name: s.name(c.tool_name), request_id: s.turn(c.request_id),
      result_present: c.result_present === true, result_status: RESULT_STATUSES.has(c.result_status) ? c.result_status : null };
    if (typeof c.dynamic_tool_name === 'string') out.dynamic_tool_name = s.name(c.dynamic_tool_name);
    if (c.in_progress === true) out.in_progress = true;
    if (c.is_background === true) out.is_background = true;
    if (Number.isSafeInteger(c.shell_id)) out.shell_id = c.shell_id;
    if (finite(c.started_ms)) out.started_ms = c.started_ms;
    if (c.stale === true) out.stale = true;
    if (Number.isSafeInteger(c.question_count) && c.question_count >= 0) out.question_count = c.question_count;
    return out;
  });
  const ip = isPlainObject(p.in_progress_message) ? p.in_progress_message : null;
  return {
    session_id: s.sess(p.session_id),
    created_ms: s.num(p.created_ms),
    updated_ms: s.num(p.updated_ms),
    model: s.model(p.model),
    effort: s.effort(p.effort),
    context: isPlainObject(p.context) ? { used: s.num(p.context.used), max: s.num(p.context.max) } : null,
    subagent_parent_tool_call_id: s.tool(p.subagent_parent_tool_call_id),
    turns,
    tool_calls: toolCalls,
    in_progress_message: ip ? { tool_call_ids: arr(ip.tool_call_ids).filter(nonEmpty).map(s.tool),
      ...(finite(ip.pending_started_ms) ? { pending_started_ms: ip.pending_started_ms } : {}),
      ...(ip.stale === true ? { stale: true } : {}) } : null,
    children: arr(p.children).filter(isPlainObject).map((c) => ({ session_id: s.sess(c.session_id), model: s.model(c.model),
      recorded_ms: s.num(c.recorded_ms) })),
    background_tasks: arr(p.background_tasks).filter(isPlainObject).map((b) => ({ tool_call_id: s.tool(b.tool_call_id),
      shell_id: Number.isSafeInteger(b.shell_id) ? b.shell_id : null,
      completion: isPlainObject(b.completion) ? { completed_ms: s.num(b.completion.completed_ms), duration_ms: s.num(b.completion.duration_ms),
        started_ms: s.num(b.completion.started_ms), state_fields: { field_1: s.num(b.completion.state_fields && b.completion.state_fields.field_1),
          field_2: s.num(b.completion.state_fields && b.completion.state_fields.field_2) } } : null })),
    todos: arr(p.todos).filter(isPlainObject).map((t) => ({ id: s.plain(t.id), status: TODO_STATUSES.has(t.status) ? t.status : REDACTED,
      ...(finite(t.created_ms) ? { created_ms: t.created_ms } : {}), ...(finite(t.updated_ms) ? { updated_ms: t.updated_ms } : {}) })),
    unrecognized: sanitizeDecoderNotes(p.unrecognized),
  };
}

function sanitizeLogEvent(e, pseudo) {
  if (!isPlainObject(e)) return null;
  const s = makeSafe(pseudo);
  const out = {};
  for (const [k, v] of Object.entries(e)) {
    if (Object.hasOwn(LOG_ID_KEYS, k)) { if (nonEmpty(v)) out[k] = pseudo(v, LOG_ID_KEYS[k]); }
    else if (LOG_NAME_KEYS.has(k)) { if (typeof v === 'string') out[k] = s.name(v); }
    else if (k === 'error') { if (typeof v === 'string') out[k] = ERROR_CODE_RE.test(v) ? v : REDACTED; }
    else if (LOG_NUMBER_KEYS.has(k)) { if (finite(v)) out[k] = v; else if (v === null) out[k] = null; }
    else if (LOG_BOOL_KEYS.has(k)) { if (typeof v === 'boolean' || v === null) out[k] = v; }
    else if (k === 'model_id') { if (typeof v === 'string') out[k] = s.model(v); else if (v === null) out[k] = null; }
    else if (k === 'clock') { if (typeof v === 'string' && CLOCK_RE.test(v)) out[k] = v; }
    else if (k === 'reason') { if (typeof v === 'string') out[k] = s.reason(v); else if (v === null) out[k] = null; }
    else if (k === 'reason_types') { out[k] = arr(v).filter((x) => typeof x === 'string').map(s.name); }
    else if (k === 'task_ids') { out[k] = arr(v).filter(nonEmpty).map((x) => pseudo(x, 'task')); }
    else if (k === 'subagent' && isPlainObject(v)) {
      const sub = {};
      for (const [sk, kind] of Object.entries(LOG_SUBAGENT_KEYS)) if (nonEmpty(v[sk])) sub[sk] = pseudo(v[sk], kind);
      out[k] = sub;
    }
    // anything else: dropped (allowlist)
  }
  return out;
}

/**
 * The structural sanitizer of one unified record (lib/signal_recording.js sanitizeTranscriptRecord dispatches here).
 * Allowlisted keys only; ids (conversation, request, tool call, to-do, task, generation) through the recording-wide
 * pseudonym mapper, so a child's `subagent_parent_tool_call_id` still names its parent's Task call and a log line still
 * names its conversation; enums, tool names, model ids, effort, counts and clocks kept. Every reason is redacted, a
 * tool error keeps only a lowercase code, decoder notes keep only their own grammar, and a log line loses its file
 * name (nothing reads it; the daemon pid joins it to its lease).
 */
function sanitizeGrokUnifiedRecord(obj, pseudo) {
  if (!isGrokUnifiedRecord(obj)) return obj;
  const s = makeSafe(pseudo);
  if (obj.type === GROK_UNIFIED_SNAPSHOT) {
    return { type: obj.type, conversation_id: s.sess(obj.conversation_id), projection: sanitizeProjection(obj.projection, pseudo) };
  }
  if (obj.type === GROK_UNIFIED_LOG) {
    return { type: obj.type, daemon_pid: Number.isSafeInteger(obj.daemon_pid) ? obj.daemon_pid : null,
      clock_ms: s.num(obj.clock_ms), event: sanitizeLogEvent(obj.event, pseudo) };
  }
  const out = { type: obj.type, session_id: s.sess(obj.session_id), ok: obj.ok === true };
  if (out.ok) {
    out.pid = Number.isSafeInteger(obj.pid) ? obj.pid : null;
    out.host_pid = Number.isSafeInteger(obj.host_pid) ? obj.host_pid : null;
  } else out.reason = s.name(typeof obj.reason === 'string' ? obj.reason : 'unreadable');
  return out;
}

/**
 * Whether a (sanitized) row is still usable by the replay: the property lib/grok_unified_replay.js reads (a snapshot
 * that names its conversation with turns and tool calls in the decoder's enums; a log line with its daemon, clock and
 * kind; a lease with its session and, when held, its pid).
 */
function grokUnifiedRecordUsable(row) {
  if (!isGrokUnifiedRecord(row)) return false;
  if (row.type === GROK_UNIFIED_SNAPSHOT) {
    const p = row.projection;
    return nonEmpty(row.conversation_id) && isPlainObject(p) && p.session_id === row.conversation_id
      && Array.isArray(p.turns) && Array.isArray(p.tool_calls) && p.turns.every((t) => isPlainObject(t) && TURN_STATUSES.has(t.status));
  }
  if (row.type === GROK_UNIFIED_LOG) {
    return Number.isSafeInteger(row.daemon_pid) && finite(row.clock_ms) && isPlainObject(row.event) && nonEmpty(row.event.kind);
  }
  return nonEmpty(row.session_id) && typeof row.ok === 'boolean' && (!row.ok || Number.isSafeInteger(row.pid));
}

module.exports = {
  GROK_UNIFIED_SOURCE,
  GROK_UNIFIED_SNAPSHOT,
  GROK_UNIFIED_LOG,
  GROK_UNIFIED_LEASE,
  GROK_UNIFIED_RECORD_TYPES,
  EPOCH_MS_KEYS,
  DURATION_MS_KEYS,
  isGrokUnifiedRecording,
  isGrokUnifiedRecord,
  grokSourceStamp,
  grokUnifiedSnapshotRecord,
  grokUnifiedLogRecord,
  grokUnifiedLeaseRecord,
  parseGrokUnifiedRecords,
  recordingTranscriptRows,
  grokUnifiedLatestMs,
  shiftUnifiedRecord,
  grokUnifiedPhaseCompaction,
  sanitizeGrokUnifiedRecord,
  sanitizeDecoderNote,
  grokUnifiedRecordUsable,
};
