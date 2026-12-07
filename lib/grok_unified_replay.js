'use strict';

/*
 * grok_unified_replay.js — replays a Grok CLI 2.0.9 unified-store signal recording (lib/grok_unified_recording.js,
 * stamped grok_source "unified-store") through the production reader.
 *
 * The recording holds, per transcript phase, text-free store snapshots, parsed daemon-log lines with their clocks and
 * the session lease. createUnifiedReplayReader turns one phase's records into the native-read seam of
 * lib/grok_unified_io.js createGrokUnifiedSource ({decode, listSessions, readLease, listLeases, readDaemonLogs,
 * pidAlive, assertSessionDir}): each conversation's LAST snapshot in the phase becomes its decoded session again
 * (decodedFromProjection), the log lines are served for their daemon's pid, the lease names that pid. Everything after
 * the seam is production code: loadView (child links, gate binding, stage-2 records), grokUnifiedIo and the tracker's
 * grokTurnCompletedSince / grokWatchActiveGenerationSince (lib/signal_replay.js buildGrokDeps).
 *
 * Nothing here reads a disk: the replay's grok home is virtual (virtualGrokHome) and never created, so a replay does
 * not depend on the replaying machine's ~/.grok or GROK_HOME.
 *
 * Ids. The production reader requires conversation ids shaped like UUIDs (session folder names). A sanitized
 * recording carries pseudonyms instead (sess_<hex>, id_<hex>: one recording-wide mapper, so every join holds), so the
 * replay maps every conversation id it serves through replayConversationId: a UUID stays itself, anything else maps
 * to a stable UUID-shaped id derived from it. The same mapping applies to the watch's own session id, so a raw and a
 * sanitized replay read the same tree.
 *
 * Clocks. lib/signal_replay.js aligns each phase onto its virtual clock as it does a legacy grok phase: the phase's
 * latest native epoch ms (grokUnifiedLatestMs) lands at the phase's virtual time, and every epoch clock of the phase
 * moves by that shift (shiftUnifiedRecord); durations never move.
 */

const os = require('os');
const path = require('path');
const crypto = require('crypto');
const fmt = require('./grok_unified_recording');
const { TURN_STOP_REASONS } = require('./live_feed_turn_outcome');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_DEPTH = 8;

const finite = (v) => typeof v === 'number' && Number.isFinite(v);
const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** The grok home a replay serves its sessions under. Virtual: never created, never read. */
function virtualGrokHome() {
  return path.join(os.tmpdir(), 'orchestra-grok-unified-replay', 'virtual-grok-home');
}

/** A conversation id as the replay serves it: a UUID stays itself; a pseudonym maps to a stable UUID-shaped id. */
function replayConversationId(id) {
  const s = String(id == null ? '' : id);
  if (UUID_RE.test(s)) return s;
  const h = crypto.createHash('sha256').update(`grok-unified-replay\0${s}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** The watched session's folder under a (virtual) grok home. */
function replaySessionDir(grokHome, sessionId) {
  return path.join(require('./grok_unified_store').unifiedSessionsRoot(grokHome), replayConversationId(sessionId));
}

/**
 * A recorded projection (lib/grok_unified_store.js projectUnifiedForRecording) back in the decoded shape
 * decodeUnifiedSnapshot returns. What the projection does not keep (text, paths, arguments, side files) is unset;
 * every field the stage-2 reader and the source read is as decoded.
 */
function decodedFromProjection(p) {
  const turns = (Array.isArray(p.turns) ? p.turns : []).map((t) => {
    const steps = (Array.isArray(t.tool_steps) ? t.tool_steps : []).map((s) => ({ tool_call_id: s.tool_call_id,
      started_ms: finite(s.started_ms) ? s.started_ms : null, ended_ms: finite(s.ended_ms) ? s.ended_ms : null, payload_field: null }));
    const out = { request_id: t.request_id ?? null, user_message_id: null, status: t.status };
    if (t.status === 'cancelled') {
      out.reason = typeof t.reason === 'string' ? t.reason : null;
      out.terminal_status_code = finite(t.terminal_status_code) ? t.terminal_status_code : null;
      // A recording made before the stop reason was kept has none: such a turn reads as a plain cancel, as it did.
      out.stop_reason = TURN_STOP_REASONS.includes(t.stop_reason) ? t.stop_reason : null;
    }
    out.started_ms = finite(t.started_ms) ? t.started_ms : null;
    out.ended_ms = finite(t.ended_ms) ? t.ended_ms : null;
    out.model = t.model ?? null;
    out.effort = t.effort ?? null;
    if (isPlainObject(t.tokens)) out.tokens = { ...t.tokens };
    if (finite(t.user_message_ms)) out.user_message_ms = t.user_message_ms;
    out.prompt = null;
    out.prompt_source = null;
    out.steps = { thinking: 0, text: 0, tool_calls: steps.length, other: 0, tool_call_ids: steps.map((s) => s.tool_call_id) };
    out.tool_steps = steps;
    out.assistant_texts = [];
    out.reasoning = [];
    out.final_text = null;
    if (t.unreadable === true) out.unreadable = true;
    return out;
  });
  const toolCalls = (Array.isArray(p.tool_calls) ? p.tool_calls : []).map((c) => {
    const out = { tool_call_id: c.tool_call_id, tool_name: c.tool_name, args: null };
    if (typeof c.dynamic_tool_name === 'string') out.dynamic_tool_name = c.dynamic_tool_name;
    if (c.in_progress === true) out.in_progress = true;
    out.result_present = c.result_present === true;
    out.result_status = c.result_status ?? null;
    if (c.is_background === true) out.is_background = true;
    if (c.shell_id !== undefined && c.shell_id !== null) out.shell_id = c.shell_id;
    out.request_id = c.request_id ?? null;
    if (finite(c.started_ms)) out.started_ms = c.started_ms;
    if (c.stale === true) out.stale = true;
    return out;
  });
  const ip = isPlainObject(p.in_progress_message) ? p.in_progress_message : null;
  return {
    ok: true,
    session_id: p.session_id,
    root_blob_id: null,
    manifest_root_matches: null,
    cwd: null,
    title: null,
    created_ms: finite(p.created_ms) ? p.created_ms : null,
    updated_ms: finite(p.updated_ms) ? p.updated_ms : null,
    is_archived: null,
    model: p.model ?? null,
    effort: p.effort ?? null,
    timezone: null,
    workspace_uri: null,
    context: isPlainObject(p.context) ? { ...p.context } : null,
    current_generation: null,
    turns,
    in_progress_message: ip ? { role: null, message_id: null, text: null, tool_call_ids: (ip.tool_call_ids || []).slice(),
      ...(finite(ip.pending_started_ms) ? { pending_started_ms: ip.pending_started_ms } : {}), ...(ip.stale === true ? { stale: true } : {}) } : null,
    tool_calls: toolCalls,
    todos: (Array.isArray(p.todos) ? p.todos : []).map((t) => ({ id: t.id, content: '', status: t.status,
      ...(finite(t.created_ms) ? { created_ms: t.created_ms } : {}), ...(finite(t.updated_ms) ? { updated_ms: t.updated_ms } : {}) })),
    children: (Array.isArray(p.children) ? p.children : []).map((c) => ({ session_id: c.session_id, model: c.model ?? null,
      recorded_ms: finite(c.recorded_ms) ? c.recorded_ms : null })),
    subagent_parent_tool_call_id: p.subagent_parent_tool_call_id ?? null,
    background_tasks: (Array.isArray(p.background_tasks) ? p.background_tasks : []).map((b) => ({ tool_call_id: b.tool_call_id,
      description: null, shell_id: b.shell_id ?? null, completion: isPlainObject(b.completion) ? { ...b.completion,
        state_fields: { ...(b.completion.state_fields || {}) } } : null })),
    usage: null,
    task_ends: [],
    tally: null,
    last_turn_summary: null,
    session_model: null,
    session_effort: null,
    last_active_ms: null,
    unrecognized: Array.isArray(p.unrecognized) ? p.unrecognized.slice() : [],
  };
}

/**
 * The native-read seam for one phase's records (lib/grok_unified_io.js createGrokUnifiedSource options.reader). Records
 * that are not usable (lib/grok_unified_recording.js grokUnifiedRecordUsable) are ignored; the epoch clocks of the
 * rest move by shiftMs.
 */
function createUnifiedReplayReader(records, { shiftMs = 0, grokHome = virtualGrokHome() } = {}) {
  const store = require('./grok_unified_store');
  const { grokUnifiedUnreadable } = require('./grok_unified_io');
  const sessionsRoot = store.unifiedSessionsRoot(grokHome);
  const projections = new Map();
  const logs = new Map();
  const leases = new Map();
  for (const raw of Array.isArray(records) ? records : []) {
    if (!fmt.grokUnifiedRecordUsable(raw)) continue;
    const r = fmt.shiftUnifiedRecord(raw, shiftMs);
    if (r.type === fmt.GROK_UNIFIED_SNAPSHOT) {
      const id = replayConversationId(r.conversation_id);
      projections.set(id, { ...r.projection, session_id: id,
        children: (Array.isArray(r.projection.children) ? r.projection.children : [])
          .map((c) => ({ ...c, session_id: typeof c.session_id === 'string' && c.session_id ? replayConversationId(c.session_id) : c.session_id })) });
    } else if (r.type === fmt.GROK_UNIFIED_LOG) {
      const e = { ...r.event, clock_ms: r.clock_ms, ...(r.log ? { log: r.log } : {}) };
      for (const k of ['conversation_id', 'child_conversation_id', 'conversation_id_as_written']) {
        if (typeof e[k] === 'string' && e[k]) e[k] = replayConversationId(e[k]);
      }
      if (!logs.has(r.daemon_pid)) logs.set(r.daemon_pid, []);
      logs.get(r.daemon_pid).push(e);
    } else {
      const id = replayConversationId(r.session_id);
      leases.delete(id); // newest last
      leases.set(id, r);
    }
  }
  const livePids = new Set([...leases.values()].filter((l) => l.ok && Number.isSafeInteger(l.pid)).map((l) => l.pid));
  const decoded = new Map();
  const idOf = (dir) => path.basename(String(dir || ''));
  return {
    decode(dir) {
      const id = idOf(dir);
      if (!projections.has(id)) throw grokUnifiedUnreadable('not-recorded', true, id);
      if (!decoded.has(id)) decoded.set(id, decodedFromProjection(projections.get(id)));
      return decoded.get(id);
    },
    listSessions() {
      return new Map([...projections].map(([id, p]) => [id, { id, dir: path.join(sessionsRoot, id), created_ms: finite(p.created_ms) ? p.created_ms : null,
        updated_ms: finite(p.updated_ms) ? p.updated_ms : null, title: null }]));
    },
    readLease(_grokHome, sessionId) {
      const l = leases.get(sessionId);
      if (!l) return { ok: false, reason: 'no-lease' };
      if (!l.ok) return { ok: false, reason: l.reason || 'unrecognized-lease' };
      return { ok: true, pid: l.pid, socket_path: null, extra_lines: Number.isSafeInteger(l.host_pid) ? [String(l.host_pid)] : [] };
    },
    listLeases() {
      return [...leases].filter(([, l]) => l.ok).map(([id]) => id).reverse();
    },
    readDaemonLogs(_grokHome, pid) {
      if (logs.has(pid)) return logs.get(pid).map((e) => ({ ...e }));
      return livePids.has(pid) ? [] : null;
    },
    pidAlive: (pid) => livePids.has(pid),
    assertSessionDir(dir) {
      if (!projections.has(idOf(dir))) throw new Error('Grok unified replay: no recorded snapshot for this session at this phase');
      return dir;
    },
    conversationIds: () => [...projections.keys()],
  };
}

/**
 * One transcript phase as the replay serves it: the records, the phase's latest native instant, the shift that lands
 * it at virtualNowMs (0 when the phase states no clock), and a production source over the shifted records.
 */
function unifiedReplayPhase(text, { virtualNowMs, grokHome = virtualGrokHome() } = {}) {
  const records = fmt.parseGrokUnifiedRecords(text);
  const latestMs = fmt.grokUnifiedLatestMs(records);
  const shiftMs = latestMs && finite(virtualNowMs) ? virtualNowMs - latestMs : 0;
  const reader = createUnifiedReplayReader(records, { shiftMs, grokHome });
  const { createGrokUnifiedSource } = require('./grok_unified_io');
  return { records, latestMs, shiftMs, reader,
    source: createGrokUnifiedSource({ reader, now: () => (finite(virtualNowMs) ? virtualNowMs : Date.now()) }) };
}

/** The text of a recording's last transcript phase (by t_ms, then order): every conversation's final snapshot. */
function finalPhaseText(rec) {
  const phases = (Array.isArray(rec && rec.transcript_phases) ? rec.transcript_phases : [])
    .map((p, i) => ({ p, i })).filter(({ p }) => p && typeof p.transcript_ref === 'string');
  if (!phases.length) return '';
  phases.sort((a, b) => (Number(a.p.t_ms) || 0) - (Number(b.p.t_ms) || 0) || a.i - b.i);
  const ref = phases[phases.length - 1].p.transcript_ref;
  return rec.transcripts && typeof rec.transcripts[ref] === 'string' ? rec.transcripts[ref] : '';
}

/** Each conversation's last usable snapshot projection in a phase's records, by recorded conversation id. */
function latestProjections(records) {
  const out = new Map();
  for (const r of records) if (r.type === fmt.GROK_UNIFIED_SNAPSHOT && fmt.grokUnifiedRecordUsable(r)) out.set(r.conversation_id, r.projection);
  return out;
}

/** The recording's transcript phases in time order (then recorded order), with their text. */
function orderedPhaseTexts(rec) {
  return (Array.isArray(rec && rec.transcript_phases) ? rec.transcript_phases : [])
    .map((p, i) => ({ p, i })).filter(({ p }) => p && typeof p.transcript_ref === 'string')
    .sort((a, b) => (Number(a.p.t_ms) || 0) - (Number(b.p.t_ms) || 0) || a.i - b.i)
    .map(({ p }) => (rec.transcripts && typeof rec.transcripts[p.transcript_ref] === 'string' ? rec.transcripts[p.transcript_ref] : ''));
}

/**
 * The sub-agent lanes' inputs for lib/signal_session/subagent_replay.js, through the production reader on the
 * recording's own clocks: the root's bookends (the stage-2 reader's subagent_spawned / subagent_finished, as a
 * grok_updates_stream-shaped array in the recording-relative frame) and each linked descendant's own records (the
 * events.jsonl vocabulary the child transcript adapter parses). The reader links the latest turn's Task calls and an
 * earlier turn's only while that child has open work, so every phase is read and each bookend and child keeps its
 * latest sighting: a child an earlier turn spawned stays (as the legacy stream keeps every turn's bookends). A child's
 * announcement again (a later root turn it runs in) is kept beside its first, never in its place. null when the
 * recording is not a unified one or no phase reads.
 */
function grokUnifiedSubagentInputs(rec) {
  if (!fmt.isGrokUnifiedRecording(rec)) return null;
  const linkedMs = Date.parse((rec.watch_link && rec.watch_link.linked_at) || '');
  const sessionId = rec.watch_link && rec.watch_link.session_id;
  if (!Number.isFinite(linkedMs) || !sessionId) return null;
  const grokHome = virtualGrokHome();
  const { createGrokUnifiedSource } = require('./grok_unified_io');
  const { recordsToJsonl } = require('./grok_unified_records');
  const { classifyGrokOutstandingUpdate } = require('./grok_session_tracker');
  const bookends = new Map();
  const transcripts = {};
  let rootId = null;
  for (const text of orderedPhaseTexts(rec)) {
    const records = fmt.parseGrokUnifiedRecords(text);
    const src = createGrokUnifiedSource({ reader: createUnifiedReplayReader(records, { grokHome }) });
    let view;
    try {
      view = src.loadView(replaySessionDir(grokHome, sessionId), { grokHome, nowMs: Math.max(fmt.grokUnifiedLatestMs(records), linkedMs) });
    } catch {
      continue; // a phase before the root's store exists, or one that cannot be read: the others still count
    }
    rootId = view.rootId;
    for (const u of view.records.updates) {
      const update = u.params.update;
      const entry = { t_ms: u.params._meta.agentTimestampMs - linkedMs, su: update.sessionUpdate, session_id: view.rootId };
      if (typeof update.child_session_id === 'string') entry.child_session_id = update.child_session_id;
      const row = classifyGrokOutstandingUpdate(update);
      if (row) Object.assign(entry, { kind: row.kind, work: row.work, id: row.id });
      // A child announced again when it runs in a later root turn (effective_context_source 'resumed') keeps its own
      // key: it never replaces the child's first announcement, so the lane starts at the child's start.
      const again = update.sessionUpdate === 'subagent_spawned' && update.effective_context_source === 'resumed' ? '\0resumed' : '';
      bookends.set(`${entry.su}\0${entry.child_session_id || entry.id || entry.t_ms}${again}`, entry);
    }
    for (const [id, conv] of view.records.byConversation) if (id !== view.rootId) transcripts[id] = recordsToJsonl(conv.events);
  }
  if (rootId === null) return null;
  const updatesStream = [...bookends.values()].map((e, i) => [e, i]).sort((a, b) => a[0].t_ms - b[0].t_ms || a[1] - b[1]).map(([e]) => e);
  return { rootId, updatesStream, transcripts };
}

/**
 * What a unified recording's own channels state, for the live-feed grader's evidence method
 * (lib/signal_session/livefeed_asserts.js) and its dated effort / usage rows (lib/recording_stat_fields.js). A 1.x
 * recording's transcripts are the session files, where text markers find each kind; a unified one's are text-free
 * store projections, so this reads them through production code instead. Every phase is read as
 * grokUnifiedSubagentInputs reads it (the production source over the phase's recorded reader). The stage-2 records of
 * the watched session and each sub-agent the reader links (the events.jsonl vocabulary the tracker reads) go through
 * the production events parser, lib/grok_session_tracker.js parseGrokSessionEvents: tool rows, question gates,
 * permission gates (an instant always-approve pair is folded away there), meta rows, and the completed turn end it
 * holds as the stop. The decoded store adds what no record carries: a turn's user node (user_message_ms), and the
 * watched session's to-do list (root 3), effort and context (root 5), the fields the live adapter
 * (lib/grok_unified_live_adapter.js) serves them from. A gate answer has the kind of the gate it closes: the parser
 * emits a question's answer just before the ask_user_question tool_end at the same instant, and a permission's answer
 * only for a gate it opened. A phase restates the session so far, so a fact with an identity counts once by it (a turn
 * by its request id, a tool row by its call id, a to-do by its id); gates and stops, which the parser's rows name by
 * no id, count the phases that served them. null when the recording is not a unified one or no phase reads. Memoized
 * per recording object.
 */
const channelEvidenceMemo = new WeakMap();
function grokUnifiedChannelEvidence(rec) {
  if (!rec || typeof rec !== 'object' || !fmt.isGrokUnifiedRecording(rec)) return null;
  if (channelEvidenceMemo.has(rec)) return channelEvidenceMemo.get(rec);
  const out = readUnifiedChannelEvidence(rec);
  channelEvidenceMemo.set(rec, out);
  return out;
}

function readUnifiedChannelEvidence(rec) {
  const linkedMs = Date.parse((rec.watch_link && rec.watch_link.linked_at) || '');
  const sessionId = rec.watch_link && rec.watch_link.session_id;
  if (!Number.isFinite(linkedMs) || !sessionId) return null;
  const grokHome = virtualGrokHome();
  const { createGrokUnifiedSource } = require('./grok_unified_io');
  const { parseGrokSessionEvents, GROK_QUESTION_TOOL } = require('./grok_session_tracker');
  const ids = { prompts: new Set(), tool_start: new Set(), tool_end: new Set(), todos: new Set() };
  const phaseCounts = { question_open: 0, question_answered: 0, permission_open: 0, permission_answered: 0, stop: 0 };
  const models = new Set();
  const stats = { effort: new Map(), context_used: new Map(), context_window: new Map() };
  const stat = (key, value, where) => { if (!stats[key].has(`${value}\0${where}`)) stats[key].set(`${value}\0${where}`, { value, where }); };
  let phases = 0;
  for (const text of orderedPhaseTexts(rec)) {
    const records = fmt.parseGrokUnifiedRecords(text);
    const src = createGrokUnifiedSource({ reader: createUnifiedReplayReader(records, { grokHome }) });
    let view;
    try {
      view = src.loadView(replaySessionDir(grokHome, sessionId), { grokHome, nowMs: Math.max(fmt.grokUnifiedLatestMs(records), linkedMs) });
    } catch {
      continue; // a phase before the root's store exists, or one that cannot be read: the others still count
    }
    phases += 1;
    const served = new Set();
    for (const [convId, conv] of view.records.byConversation) {
      const state = {};
      const rows = parseGrokSessionEvents(conv.events, state, { summary: conv.summary, toolDetails: true }).events;
      rows.forEach((row, i) => {
        if (row.kind === 'tool_start' || row.kind === 'tool_end') ids[row.kind].add(row.grok_tool_call_id || `${convId}\0${row.name}\0${row.abs_ms}`);
        else if (row.kind === 'gate_open') served.add(row.gate_kind === 'question' ? 'question_open' : 'permission_open');
        else if (row.kind === 'gate_answered') {
          const next = rows[i + 1];
          served.add(next && next.kind === 'tool_end' && next.name === GROK_QUESTION_TOOL && next.abs_ms === row.abs_ms
            ? 'question_answered' : 'permission_answered');
        } else if (row.kind === 'meta' && row.model) models.add(row.model);
      });
      if (state.pendingStop) served.add('stop');
    }
    for (const key of served) phaseCounts[key] += 1;
    for (const [convId, d] of view.conversations) {
      (d.turns || []).forEach((t, k) => { if (finite(t.user_message_ms)) ids.prompts.add(`${convId}\0${t.request_id || k}`); });
    }
    const root = view.conversations.get(view.rootId);
    for (const t of root.todos || []) ids.todos.add(t.id);
    for (const t of root.turns || []) if (typeof t.effort === 'string' && t.effort) stat('effort', t.effort, 'grok unified store turn effort');
    if (typeof root.effort === 'string' && root.effort) stat('effort', root.effort, 'grok unified store session effort');
    if (root.context && finite(root.context.used)) stat('context_used', root.context.used, 'grok unified store context.used');
    if (root.context && finite(root.context.max)) stat('context_window', root.context.max, 'grok unified store context.max');
  }
  if (!phases) return null;
  return {
    phases,
    prompts: ids.prompts.size,
    tool_starts: ids.tool_start.size,
    tool_ends: ids.tool_end.size,
    todos: ids.todos.size,
    phases_serving: phaseCounts,
    models: [...models],
    effort: [...stats.effort.values()],
    context_used: [...stats.context_used.values()],
    context_window: [...stats.context_window.values()],
  };
}

/**
 * hold-v2 stop-hold evidence (lib/signal_session/expected_hold_registry.js grokHoldV2Work) of a unified recording, from
 * its final phase's native facts, not from the reader's output: a background job starts at the hand-off of its Shell
 * call (the call's isBackground result, at its step end) and ends at its root 1000 entry; a sub-agent is busy only while
 * one of its turns runs: from its session's creation to the later of its Task call's step end (the hand-back) and its
 * first turn's end (open while the Task call has no result or that turn runs), then each later turn (a wake: its own
 * job's exit woke it) from that turn's start to its end. Between its turns a woken child is idle, its job counting as
 * background, as the 1.x stream counts a child's job (task_backgrounded .. task_completed) apart from the child's own
 * spawn .. hand-back (signal-bank grok-cli/background-sub-agent/grok-cli-1-0-92). A child is the conversation whose own
 * recorded parent link (subagent_parent_tool_call_id, its seed message "subagent-task-<id>") names one of the parent's
 * tool calls: no code under test (the stage-2 reader's Task predicate) decides it. Jobs and sub-agents of every linked
 * descendant count ("whichever agent started it"). Times are recording-relative (watch_link.linked_at = 0).
 */
function grokUnifiedHoldV2Work(rec) {
  if (!fmt.isGrokUnifiedRecording(rec)) return [];
  const linkedMs = Date.parse((rec.watch_link && rec.watch_link.linked_at) || '');
  const rootId = rec.watch_link && rec.watch_link.session_id;
  if (!Number.isFinite(linkedMs) || !rootId) return [];
  const projections = latestProjections(fmt.parseGrokUnifiedRecords(finalPhaseText(rec)));
  const root = projections.get(rootId);
  if (!root) return [];
  const rel = (ms) => ms - linkedMs;
  const stepOf = (p, id) => {
    for (const t of p.turns || []) for (const s of t.tool_steps || []) if (s.tool_call_id === id) return s;
    return null;
  };
  const work = [];
  const visit = (conv, prefix, depth, seen) => {
    for (const b of conv.background_tasks || []) {
      const step = stepOf(conv, b.tool_call_id);
      const start = step && finite(step.ended_ms) ? step.ended_ms : b.completion && finite(b.completion.started_ms) ? b.completion.started_ms : null;
      if (start === null) continue;
      const end = b.completion && finite(b.completion.completed_ms) ? Math.max(start, b.completion.completed_ms) : null;
      work.push({ kind: 'background', id: `${prefix}${b.shell_id !== null && b.shell_id !== undefined ? b.shell_id : b.tool_call_id}`,
        start_t_ms: rel(start), end_t_ms: end === null ? null : rel(end), basis: 'grok-unified-store' });
    }
    if (depth >= MAX_DEPTH) return;
    for (const call of conv.tool_calls || []) {
      if (typeof call.tool_call_id !== 'string' || !call.tool_call_id) continue;
      const [childId, child] = [...projections].find(([id, p]) => p.subagent_parent_tool_call_id === call.tool_call_id && id !== conv.session_id) || [];
      if (!child || seen.has(childId) || !finite(child.created_ms)) continue;
      const step = stepOf(conv, call.tool_call_id);
      const turns = Array.isArray(child.turns) ? child.turns : [];
      const first = turns.length ? turns[0] : null;
      const open = !call.result_present || !step || !finite(step.ended_ms) || !first || first.status === 'running';
      const end = open ? null : Math.max(step.ended_ms, finite(first.ended_ms) ? first.ended_ms : 0, child.created_ms);
      work.push({ kind: 'subagent', id: childId, start_t_ms: rel(child.created_ms), end_t_ms: end === null ? null : rel(end), basis: 'grok-unified-store' });
      // A later turn of a handed-back child (its own job's exit or a message woke it) is busy only while it runs:
      // from its start to its end; the latest one with no end runs (production's childInFlight); an earlier one with
      // no end stopped by the next one's start. Between its turns the child is idle (its job counts as background).
      if (!open) {
        for (let k = 1; k < turns.length; k += 1) {
          const t = turns[k];
          const start = finite(t.started_ms) ? t.started_ms : finite(t.user_message_ms) ? t.user_message_ms : null;
          if (start === null) continue;
          const nextStart = k + 1 < turns.length && finite(turns[k + 1].started_ms) ? turns[k + 1].started_ms : null;
          const stop = t.status !== 'running' && finite(t.ended_ms) ? Math.max(start, t.ended_ms)
            : k + 1 < turns.length && nextStart !== null ? Math.max(start, nextStart) : null;
          work.push({ kind: 'subagent', id: `${childId}#${k + 1}`, start_t_ms: rel(start), end_t_ms: stop === null ? null : rel(stop), basis: 'grok-unified-store' });
        }
      }
      visit(child, `${childId}:`, depth + 1, new Set([...seen, childId]));
    }
  };
  visit(root, '', 1, new Set([rootId]));
  return work;
}

module.exports = {
  virtualGrokHome,
  replayConversationId,
  replaySessionDir,
  decodedFromProjection,
  createUnifiedReplayReader,
  unifiedReplayPhase,
  finalPhaseText,
  grokUnifiedSubagentInputs,
  grokUnifiedChannelEvidence,
  grokUnifiedHoldV2Work,
  shiftUnifiedRecord: fmt.shiftUnifiedRecord,
};
