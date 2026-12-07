'use strict';

/*
 * live_feed_grok_child.js — SubagentFeedParity Lane 1 (Stage B2) grok per-child serving.
 *
 * grok has no hook tap; the parent feed is served by the session-tail adapter (grok_live_adapter).
 * A supervised grok child is a FULL sibling ACP session (its own events.jsonl / updates.jsonl),
 * discovered via the parent's `subagent_spawned` bookend `child_session_id` (grokChildSessionDir).
 *
 * TWO layers, mirroring cursor:
 *   1. BOOKEND LIFECYCLE (admit) — from the recording's `grok_updates_stream`
 *      (subagent_spawned → spawn, subagent_finished → done). Header facts subagent_type/model come
 *      from the spawn entry (Lane-0 recorder now carries them; COMPACTED away in the pre-recapture
 *      bank → absent-honest there, fixture-proven). This is the offline/bank-provable path.
 *   2. SESSION CONTENT (live) — a per-child session-dir tail that re-uses the SAME grok parsers as
 *      the parent adapter (parseGrokSessionEvents / parseGrokUpdatesRecords), stamping agent_id =
 *      child_session_id so the rows land in the child's own lane. N08 retained native child files
 *      also witness the final message plus its completed-turn envelope. Core-child subagents/<sid>/meta.json
 *      linkage is NOT depended on (Lane 4 canary verifies it) — absence is tolerated.
 */

const os = require('os');
const fsp = require('fs/promises');
const { constants: FS_CONSTANTS } = require('fs');
const path = require('path');

const {
  grokChildSessionDir, parseGrokSessionEvents, parseGrokUpdatesRecords, grokEventsPath, grokUpdatesPath,
  grokUpdatesRecordMs, assertAllowedGrokSessionDir, stripUserQueryEnvelope,
  enrichGrokToolDetails, normalizeGrokSummary, grokToolDetailRecordWasAccepted, GROK_TURN_START_CLOCK_TOLERANCE_MS,
} = require('./grok_session_tracker');
const { readChildRolloutForward } = require('./live_feed_codex_notes');
const { wrapNonOverlapping } = require('./poll_guard');
const { clampBlock, CAPS } = require('./live_turn_normalizer');
const { grokLiveBindingKey, grokLiveSessionDir, GROK_REMOTE_MAX_BYTES, grokCursorNeedsReset, grokSiblingBinding,
  withoutServedGrokTools } = require('./grok_live_adapter');
const { projectGrokSignals, grokStatsFromSignals, MAX_SIGNALS_BYTES } = require('./live_feed_stats/grok');

const str = (v) => (typeof v === 'string' ? v.trim() : '');
const num = (v) => (Number.isFinite(v) ? v : (Number.isFinite(Number(v)) ? Number(v) : undefined));

/**
 * Pure: collapse a `grok_updates_stream` into per-child bookend lifecycle facts.
 * @returns {Array<{id, spawn_ms, finish_ms, subagent_type, model, description}>}
 */
function grokChildBookendsFromUpdates(updatesStream) {
  const spawns = new Map();
  const finishes = new Map();
  for (const u of Array.isArray(updatesStream) ? updatesStream : []) {
    const su = str(u && (u.su || u.sessionUpdate));
    const id = str(u && (u.child_session_id || u.subagent_id || u.id));
    if (!id) continue;
    if (su === 'subagent_spawned') {
      if (!spawns.has(id)) {
        spawns.set(id, {
          id, spawn_ms: num(u.t_ms),
          subagent_type: str(u.subagent_type), model: str(u.model), description: str(u.description),
        });
      }
    } else if (su === 'subagent_finished') {
      if (!finishes.has(id)) finishes.set(id, num(u.t_ms));
    }
  }
  const out = [];
  for (const [id, sp] of spawns) out.push({ ...sp, finish_ms: finishes.get(id) });
  return out;
}

/**
 * ADMIT-mode bookend lifecycle adapter (offline/bank). One row per subagent_spawned; done on the
 * matching subagent_finished. Header: subagent_type → name/type, model → meta (absent-honest when the
 * bank compacted them). Runs once per task inside buildTaskFeed's tailAdapters loop.
 */
function createGrokChildBookendAdapter({ updatesStream, ring } = {}) {
  const bookends = grokChildBookendsFromUpdates(updatesStream);
  const injected = new Set();
  return {
    pump(taskId) {
      if (!ring || injected.has(taskId) || !bookends.length) return null;
      injected.add(taskId);
      for (const b of bookends) {
        // admit: spawn → working (name/type from subagent_type when carried).
        ring.observeSubagent(taskId, {
          id: b.id, name: b.subagent_type || '', type: b.subagent_type || '',
          abs_ms: b.spawn_ms, state: 'working', ...(Number.isFinite(b.spawn_ms) ? { native_spawn_ms: b.spawn_ms } : {}),
        });
        if (b.model) ring.append(taskId, [{ abs_ms: b.spawn_ms, kind: 'meta', agent_id: b.id, model: b.model }]);
        if (Number.isFinite(b.finish_ms)) {
          const hasStop = ring.snapshot(taskId, null).events.some((e) => e.agent_id === b.id && e.kind === 'stop');
          ring.observeSubagent(taskId, { id: b.id, abs_ms: b.finish_ms, state: 'done' });
          if (!hasStop) ring.append(taskId, [{ abs_ms: b.finish_ms, kind: 'stop', text: '', agent_id: b.id }]);
        }
      }
      return null;
    },
  };
}

/**
 * Read a grok CHILD session dir once (events.jsonl + updates.jsonl) and return child LiveTurnEvents
 * stamped with agent_id = childSessionId — the live analog, re-using the production grok parsers (no
 * fork). Never throws; a missing/foreign dir yields []. `readFile` is injectable for tests.
 */
async function grokChildEventsFromSessionDir(childSessionId, sessionDir, { readFile } = {}) {
  const read = typeof readFile === 'function' ? readFile : ((p) => fsp.readFile(p, 'utf8'));
  const out = [];
  const parseLines = (text) => String(text || '').split('\n').map((l) => l.trim()).filter(Boolean)
    .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  let sessionEvents = [];
  try {
    const recs = parseLines(await read(grokEventsPath(sessionDir)));
    if (recs.length) ({ events: sessionEvents } = parseGrokSessionEvents(recs, {}, {}));
  } catch { sessionEvents = []; }
  let narrative = [];
  try {
    const recs = parseLines(await read(grokUpdatesPath(sessionDir))).filter((r) => grokRecordAuthoredBySession(r, childSessionId));
    if (recs.length) ({ events: narrative } = parseGrokUpdatesRecords(recs, {}));
  } catch { narrative = []; }
  for (const ev of sessionEvents.concat(narrative)) {
    if (!ev || !ev.kind) continue;
    // primary prompt rows do not belong to a child lane; keep notes/tools/gates/stop.
    if (ev.kind === 'prompt') continue;
    out.push({ ...ev, agent_id: childSessionId });
  }
  out.sort((a, b) => (a.abs_ms || 0) - (b.abs_ms || 0));
  return out;
}

/**
 * LIVE per-child session-dir adapter. For each observed grok child (bookend-admitted into the ring),
 * resolve its sibling session dir (grokChildSessionDir) and incrementally append complete new records
 * with separate offsets/parser carry for events and updates, stamped with the child id.
 * SSH uses only the explicitly supplied remote reader; local reads never substitute for it.
 */
function grokWatchKey(wt) {
  return grokLiveBindingKey(wt);
}

function grokRecordMatchesSession(record, sessionId) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
  for (const obj of [record, record.params]) {
    if (!obj || typeof obj !== 'object') continue;
    for (const key of ['session_id', 'sessionId']) {
      if (Object.hasOwn(obj, key) && obj[key] !== sessionId) return false;
    }
  }
  return true;
}

// Grok 1.0.62 spawn_subagent resume_from starts a NEW child session whose updates.jsonl first
// replays the source child's transcript under the new sessionId: those copies keep the source's
// eventId (`<source session>-<n>`) and agent clock. They are the source child's history, not this
// child's work, so its lane never serves them (r07: the source's notes appeared in the resumed lane
// and moved its clock before its own spawn). Records without an eventId keep the session check only.
function grokRecordAuthoredBySession(record, sessionId) {
  const eventId = record?.params?._meta?.eventId;
  return typeof eventId !== 'string' || eventId.startsWith(sessionId + '-');
}

// One small file of a child's own session dir, read without following links and only while its
// identity, size and mtime stay put. Throws when absent; null when oversized, replaced or not a file.
async function readLocalChildFile(dir, homeDir, name, maxBytes) {
  const file = path.join(dir, name), stat = await fsp.lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maxBytes) return null;
  const realDir = await fsp.realpath(dir);
  assertAllowedGrokSessionDir(realDir, await fsp.realpath(homeDir));
  if (path.basename(realDir) !== path.basename(dir)) return null;
  const handle = await fsp.open(path.join(realDir, name), FS_CONSTANTS.O_RDONLY | FS_CONSTANTS.O_NOFOLLOW);
  try {
    const opened = await handle.stat();
    if (stat.dev !== opened.dev || stat.ino !== opened.ino || stat.size !== opened.size || stat.mtimeMs !== opened.mtimeMs) return null;
    const buffer = Buffer.alloc(stat.size), read = await handle.read(buffer, 0, buffer.length, 0);
    const after = await handle.stat(), current = await fsp.lstat(file);
    if (read.bytesRead !== stat.size || stat.dev !== current.dev || stat.ino !== current.ino
      || stat.size !== after.size || stat.mtimeMs !== after.mtimeMs || stat.size !== current.size
      || stat.mtimeMs !== current.mtimeMs) return null;
    return { text: buffer.toString('utf8'), mtimeMs: stat.mtimeMs };
  } finally { await handle.close(); }
}

// This is the child's own native selected-level snapshot, dated by last_active_at. It is
// accepted only beside the same native generation/model, never inherited from the parent.
// The local file also states its own agent id and session kind; they ride along (native_*) so the
// own-folder projection can refuse a summary that contradicts its child.
async function readLocalChildSummary(dir, homeDir) {
  const read = await readLocalChildFile(dir, homeDir, 'summary.json', 64 * 1024);
  if (!read) return null;
  const raw = JSON.parse(read.text);
  if (raw.host || raw.remote_host || raw.source && raw.source !== 'local') return null;
  return { ...normalizeGrokSummary(raw), ...(Object.hasOwn(raw, 'agent_id') ? { native_agent_id: raw.agent_id } : {}),
    ...(Object.hasOwn(raw, 'session_kind') ? { native_session_kind: raw.session_kind } : {}) };
}

// The child's own signals.json, projected to its two context numbers and the file time (the parent's
// own reading, lib/live_feed_stats/grok.js projectGrokSignals). null when it states neither.
async function readLocalChildSignals(dir, homeDir) {
  const read = await readLocalChildFile(dir, homeDir, 'signals.json', MAX_SIGNALS_BYTES);
  return read ? projectGrokSignals(JSON.parse(read.text), read.mtimeMs) : null;
}

/* ------------------------------------- a child lane's OWN folder, context reading and turn interval */
// Displayed claims child_location_context / child_duration (2026-10-26), served through the shared
// own-child-metadata contract: lib/live_feed_service.js applyChildOwnMetadata (platform 'grok-cli' ->
// GROK_CHILD_METADATA_SOURCE) serves a lane only rows of this tag naming that lane, and the board shows
// the Folder line only for the record 'summary.json'. A grok 1.0.62 child is its own session (its own
// dir under ~/.grok/sessions) and states:
//   folder    summary.json info.cwd (info.id = the child), rewritten through the run, dated by its own
//             last_active_at;
//   context   signals.json contextTokensUsed / contextWindowTokens, written 23-45 ms after the child's
//             own turn_completed (19/19 retained children), dated by the file mtime and tagged like the
//             parent's own reading;
//   interval  its own updates stream's turn_completed {prompt_id, stop_reason:'end_turn', elapsed_ms}.
// The own turn is the child's own prompt id: it opens at the child's own user_message_chunk (its
// promptIndex; _meta.eventId '<child>-<n>'), its own records state _meta.promptId and its turn_completed
// names it. A resumed child (session_kind subagent_resume) first replays its source's transcript under
// its own sessionId but with the SOURCE's eventIds, the source's turn_completed included: never its own.
// Every row names its own turn. A snapshot file (summary.json, signals.json) is bound to the own turn in
// effect at its own clock, and only once the own stream has been read through that clock (an own record
// at least GROK_TURN_START_CLOCK_TOLERANCE_MS later, or the whole own updates file read with no growth
// since the snapshot); signals.json only within OWN_TURN_END_WINDOW_MS after an own turn ended (a resumed
// child's fork-time copy, 0 tokens, precedes its own turn). Own records before the lane's spawn record
// state nothing. The parent's subagent_finished.duration_ms (the attempt's spawn to finish, 114-291 ms
// longer than the child's own turn on 19/19) and the parent's folder, context and clock never stand in. Over SSH
// the remote snapshot carries the child's summary and updates (the same folder and interval rows) and, for a
// declared child, its own signals.json projection with the file clock (lib/remote_grok_tracker.js), bound the
// same way.
const GROK_CHILD_METADATA_SOURCE = 'grok-native-own-child-session';
// The tag of the parent's own grok context reading (lib/live_feed_stats/grok.js), taken from that reader.
const GROK_CHILD_CONTEXT_SOURCE = grokStatsFromSignals({ contextTokensUsed: 1 }).usage.source;
const GROK_OWN_TURN_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const GROK_OWN_EVENT_SEQ = /^\d{1,20}$/;
const MAX_CHILD_REPORTED_TURN_MS = 7 * 86400000;
// elapsed_ms minus (own turn_completed - own user chunk) measured -8..+21 ms on the 19 retained children.
const OWN_TURN_FIT_TOLERANCE_MS = 1000;
// signals.json lands 23-45 ms and the last summary.json 12-22 ms after the own turn_completed (19/19).
const OWN_TURN_END_WINDOW_MS = 2000;
// A child's summary.json is created 76 ms before to 27 ms after the parent's spawn record (21/21).
const OWN_SPAWN_TOLERANCE_MS = 1000;
const OWN_TURNS_KEPT = 16;
const ownChildPath = (v) => (typeof v === 'string' && v.startsWith('/') && Buffer.byteLength(v) <= 4096
  && !/[\x00-\x1f\x7f]/.test(v) ? v : '');
const ownIso = (ms) => new Date(ms).toISOString();

function ownChildMetadataState(state) {
  const own = state && typeof state === 'object' ? state : {};
  if (!Array.isArray(own.turns)) Object.assign(own, { turns: [], dropped: false, watermark: 0, lastSeq: -1n, emitted: new Set() });
  return own;
}

function ownChildRow(childId, sourceWatch, atMs, record, turn, extra) {
  return { kind: 'meta', abs_ms: atMs, agent_id: childId, child_own_thread_id: childId,
    child_own_metadata_source: GROK_CHILD_METADATA_SOURCE, child_own_metadata_record: record, child_own_turn: turn,
    child_own_metadata_stated_at: ownIso(atMs), ...extra,
    ...(sourceWatch && sourceWatch.source === 'ssh' ? { remote_host: sourceWatch.host } : {}) };
}

/**
 * Pure: fold this child's own updates records (in file order) into its own turns; returns the
 * reported-interval row of each own turn that completed (see above). `state` (one per followed child)
 * carries the turns across incremental reads; `floorMs` is the lane's own spawn clock.
 */
function grokChildOwnTurnRows(records, { state, childId, sourceWatch = {}, floorMs } = {}) {
  const rows = [];
  if (typeof childId !== 'string' || !childId || !Number.isFinite(floorMs)) return rows;
  const own = ownChildMetadataState(state);
  for (const record of Array.isArray(records) ? records : []) {
    const params = record && record.params, meta = params && params._meta, update = params && params.update;
    if (!params || params.sessionId !== childId || !meta || !update || typeof update.sessionUpdate !== 'string') continue;
    const eventId = meta.eventId;
    if (typeof eventId !== 'string' || !eventId.startsWith(childId + '-') || !GROK_OWN_EVENT_SEQ.test(eventId.slice(childId.length + 1))) continue;
    if (!childGateRecordSourceMatches(record, sourceWatch)) continue; // a stated host/source of another route
    const at = meta.agentTimestampMs;
    if (!Number.isFinite(at) || at <= 0) continue;
    // The child's own event sequence only grows; a repeated or earlier one (a re-read) states nothing new.
    const seq = BigInt(eventId.slice(childId.length + 1));
    if (seq <= own.lastSeq) continue;
    own.lastSeq = seq;
    own.watermark = Math.max(own.watermark, at);
    if (at < floorMs - OWN_SPAWN_TOLERANCE_MS) continue; // before this lane's own spawn: not its turn
    const turn = own.turns.at(-1);
    if (update.sessionUpdate === 'user_message_chunk') {
      // An own query opens a turn; a further chunk (or a steer) inside an open turn belongs to it.
      if (turn && turn.endedAt == null) continue;
      const index = update._meta && update._meta.promptIndex;
      if (!Number.isSafeInteger(index) || index < 0) continue;
      own.turns.push({ startMs: at, index, promptId: '', conflict: false, endedAt: null });
      if (own.turns.length > OWN_TURNS_KEPT) { own.turns.shift(); own.dropped = true; }
      continue;
    }
    if (!turn || turn.endedAt != null || at < turn.startMs) continue;
    if (Object.hasOwn(meta, 'promptId')) {
      const stated = meta.promptId;
      if (typeof stated !== 'string' || !GROK_OWN_TURN_ID.test(stated) || turn.promptId && turn.promptId !== stated) turn.conflict = true;
      else turn.promptId = stated;
    }
    if (update.sessionUpdate !== 'turn_completed') continue;
    turn.endedAt = at;
    const promptId = update.prompt_id, elapsed = update.elapsed_ms;
    if (promptId == null) continue; // names no turn: no interval
    if (typeof promptId !== 'string' || !GROK_OWN_TURN_ID.test(promptId) || turn.promptId && turn.promptId !== promptId) { turn.conflict = true; continue; }
    turn.promptId = promptId;
    if (turn.conflict || update.stop_reason !== 'end_turn' || !Number.isSafeInteger(elapsed) || elapsed < 0
      || elapsed > MAX_CHILD_REPORTED_TURN_MS || elapsed > at - turn.startMs + OWN_TURN_FIT_TOLERANCE_MS) continue;
    rows.push(ownChildRow(childId, sourceWatch, at, 'turn_completed', promptId, {
      reported_turn_duration_ms: elapsed,
      reported_turn_duration_source: 'native-own-child-reported-turn-duration',
      reported_turn_duration_semantics: 'native-reported-turn-interval',
      reported_turn_duration_provenance: { source: GROK_CHILD_METADATA_SOURCE, native_record: 'turn_completed',
        child_thread_id: childId, child_turn_id: promptId, native_event_id: eventId, prompt_index: turn.index,
        turn_started_at: ownIso(turn.startMs), completed_at: ownIso(at) },
    }));
  }
  return rows;
}

// The own turn in effect at a snapshot's own clock: { key, phase }, or null when it cannot be told (a
// turn whose prompt ids contradict, a turn no longer tracked, or written after the window that follows
// the lane's newest own turn).
function grokChildOwnTurnAt(state, atMs) {
  const own = ownChildMetadataState(state);
  const turn = own.turns.findLast(t => t.startMs <= atMs);
  if (!turn) return own.dropped ? null : { key: '', phase: 'before' };
  if (turn.conflict) return null;
  if (turn.endedAt == null || atMs < turn.endedAt) return { key: turn.promptId, phase: 'turn' };
  return atMs - turn.endedAt <= OWN_TURN_END_WINDOW_MS ? { key: turn.promptId, phase: 'ended' } : null;
}

/**
 * Pure: the folder / context rows a child's own snapshot files state (see above), each once per own
 * turn and phase. `summary` is the normalized summary.json (lib/grok_session_tracker.js
 * normalizeGrokSummary, plus native_agent_id / native_session_kind when the local file states them);
 * `signals` the projected signals.json; `streamCurrent` that the own updates file was read whole and had
 * not grown once both snapshots had been taken.
 */
function grokChildOwnSnapshotRows({ state, childId, sourceWatch = {}, floorMs, summary = null, signals = null, streamCurrent = false } = {}) {
  const rows = [];
  if (typeof childId !== 'string' || !childId || !Number.isFinite(floorMs)) return rows;
  const own = ownChildMetadataState(state);
  const readThrough = at => streamCurrent === true || at + GROK_TURN_START_CLOCK_TOLERANCE_MS <= own.watermark;
  const emit = (key, row) => { if (!own.emitted.has(key)) { own.emitted.add(key); rows.push(row); } };
  const cwd = ownChildPath(summary && summary.cwd);
  const summaryAt = Date.parse(summary && summary.updated_at || '');
  if (summary && summary.session_id === childId && cwd && Number.isFinite(summaryAt) && summaryAt > 0
    && (!Object.hasOwn(summary, 'native_agent_id') || summary.native_agent_id === childId)
    && (!Object.hasOwn(summary, 'native_session_kind') || typeof summary.native_session_kind === 'string' && /^subagent/.test(summary.native_session_kind))
    && summaryAt >= floorMs - OWN_SPAWN_TOLERANCE_MS && readThrough(summaryAt)) {
    const bound = grokChildOwnTurnAt(own, summaryAt);
    if (bound) emit(JSON.stringify(['summary.json', bound.key, bound.phase, cwd]),
      ownChildRow(childId, sourceWatch, summaryAt, 'summary.json', bound.key, { child_own_cwd: cwd }));
  }
  const signalsAt = signals && Number.isFinite(signals.mtime_ms) ? Math.floor(signals.mtime_ms) : NaN;
  const usage = {};
  if (signals && Number.isSafeInteger(signals.contextTokensUsed) && signals.contextTokensUsed > 0) usage.context_used_tokens = signals.contextTokensUsed;
  if (signals && Number.isSafeInteger(signals.contextWindowTokens) && signals.contextWindowTokens > 0) usage.context_window_tokens = signals.contextWindowTokens;
  if (Object.keys(usage).length && signalsAt > 0 && signalsAt >= floorMs - OWN_SPAWN_TOLERANCE_MS && readThrough(signalsAt)) {
    const bound = grokChildOwnTurnAt(own, signalsAt);
    if (bound && bound.phase === 'ended') emit(JSON.stringify(['signals.json', bound.key, usage, signalsAt]),
      ownChildRow(childId, sourceWatch, signalsAt, 'signals.json', bound.key,
        { child_own_usage: { ...usage, source: GROK_CHILD_CONTEXT_SOURCE, stated_at: ownIso(signalsAt) } }));
  }
  return rows;
}

function childEffortMetadata(child, summary, childId, sourceWatch, finish) {
  const native = child.nativeMetadata;
  if (!native || !Number.isFinite(native.startMs) || !native.model) return null;
  const statedAt = Date.parse(summary?.updated_at || '');
  const finishMs = finish?.absMs;
  const valid = summary?.session_id === childId && summary.model === native.model
    && (!summary.host || summary.host === sourceWatch.host) && (!summary.remote_host || summary.remote_host === sourceWatch.host)
    && (!summary.source || summary.source === (sourceWatch.source === 'ssh' ? 'ssh' : 'local'))
    && Number.isFinite(statedAt) && statedAt >= native.startMs
    && (!Number.isFinite(finishMs) || statedAt <= finishMs)
    && (!child.effortStatedMs || statedAt >= child.effortStatedMs);
  const level = valid && /^(low|medium|high|xhigh|none)$/.test(summary.effort || '') ? summary.effort : '';
  const key = JSON.stringify([native.startMs, native.model, level, level ? summary.updated_at : null]);
  if (key === child.effortMetadataKey) return null;
  child.effortMetadataKey = key;
  if (level) child.effortStatedMs = statedAt;
  return { abs_ms: level ? statedAt : Math.max(native.startMs, child.effortStatedMs || 0), kind: 'meta', agent_id: childId,
    model: native.model, ...(sourceWatch.source === 'ssh' ? { remote_host: sourceWatch.host } : {}),
    ...(level ? { effort: level } : { effort_cleared: true }), effort_source: 'grok-child-summary',
    effort_stated_at: level ? summary.updated_at : null,
    effort_scope: 'own-current-native-generation-selected-level-snapshot' };
}

// Retain only bounded native own-user candidates while the other file's generation header
// catches up. No parent text or timestamp fallback can become a child's query.
function collectOwnChildPrompts(records, child, childId, watch) {
  const pending = child.promptCandidates || (child.promptCandidates = new Map());
  for (const record of records) {
    const params = record?.params, update = params?.update, meta = params?._meta;
    const index = update?._meta?.promptIndex, at = meta?.agentTimestampMs;
    if (params?.sessionId !== childId || update?.sessionUpdate !== 'user_message_chunk'
      || !Number.isSafeInteger(index) || index < 0 || !Number.isFinite(at) || at <= 0
      || typeof meta?.eventId !== 'string' || !meta.eventId.startsWith(childId + '-')) continue;
    const seq = meta.eventId.slice(childId.length + 1);
    if (!/^\d{1,20}$/.test(seq)) continue;
    const foreign = [record, params, meta, update._meta].some(value => value &&
      (value.host && value.host !== watch.host || value.remote_host && value.remote_host !== watch.host
        || value.source && value.source !== (watch.source === 'ssh' ? 'ssh' : 'local')));
    if (foreign) continue;
    const parsed = parseGrokUpdatesRecords([record], {}).events.find(event => event.kind === 'prompt');
    if (!parsed?.text) continue;
    pending.set(meta.eventId, { ...parsed, abs_ms: at, index, seq: BigInt(seq), eventId: meta.eventId });
    while (pending.size > 16) pending.delete(pending.keys().next().value);
  }
}

function ownChildPromptEvent(child, childId, admitted, finish) {
  const parser = child.events.parser, start = parser.currentTurnStartedMs, end = parser.currentTurnEndedMs;
  const index = parser.currentTurnNumber;
  if (!admitted || !Number.isFinite(start) || !Number.isSafeInteger(index) || index < 0) return null;
  const spawn = Number.isFinite(finish?.spawnMs) ? finish.spawnMs : admitted.first_ms;
  if (Number.isFinite(spawn) && start < spawn) return null;
  const key = `${start}:${index}`;
  if (child.promptEmittedKey === key) return null;
  const finishMs = finish?.absMs;
  // A parent's own native finish bounds the existing child query even if the child file
  // has not yet supplied turn_ended. A later native turn header is a separate own query.
  const parentQueryEnd = Number.isFinite(finishMs) && start <= finishMs ? finishMs : null;
  const candidates = [...(child.promptCandidates?.values() || [])].filter(candidate => candidate.index === index
    && candidate.abs_ms >= start && (!Number.isFinite(end) || candidate.abs_ms <= end)
    && (!Number.isFinite(parentQueryEnd) || candidate.abs_ms <= parentQueryEnd));
  candidates.sort((a, b) => a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0);
  const own = candidates[0];
  if (!own) return null;
  child.promptEmittedKey = key;
  const { index: _index, seq, eventId, ...event } = own;
  return { ...event, agent_id: childId, prompt_origin: 'child', native_child_query: true,
    grok_native_query_index: index, grok_native_query_start_ms: start, grok_native_user_event_id: eventId };
}

// Permission rows have no call ID until the native events writer completes the tool.
// Keep the ordered own episode, then bind its explicit completion ID to the ACP
// current-query call. Until then the existing kind/dwell rows remain unchanged.
function collectChildGateEpisodes(records, child, childId) {
  const state = child.gates || (child.gates = { episodes: [], active: null });
  for (const record of records) {
    const at = Date.parse(record.ts || '');
    if (!Number.isFinite(at)) continue;
    if (record.type === 'turn_started') {
      state.episodes = []; state.active = null;
      state.start = record.session_id === childId ? at : null;
      state.number = record.turn_number;
    } else if (record.type === 'tool_started') {
      if (state.active) { state.active = { ambiguous: true }; continue; }
      state.active = { name: record.tool_name, start: at, generation: state.start, number: state.number };
    } else if (record.type === 'permission_requested') {
      const active = state.active;
      if (!active || active.ambiguous || active.name !== record.tool_name || active.open) {
        if (active) active.ambiguous = true;
      } else active.open = at;
    } else if (record.type === 'permission_resolved') {
      const active = state.active;
      if (!active || active.name !== record.tool_name || !active.open || active.release || at < active.open) {
        if (active) active.ambiguous = true;
      } else active.release = at;
    } else if (record.type === 'tool_completed') {
      const active = state.active; state.active = null;
      if (!active || active.ambiguous || active.name !== record.tool_name || !active.open
        || !active.release || at < active.release || !/^[A-Za-z0-9_.:-]{1,200}$/.test(record.tool_call_id || '')) continue;
      state.episodes.push({ ...active, id: record.tool_call_id, end: at });
      if (state.episodes.length > 128) state.episodes.shift();
    } else if (record.type === 'turn_ended') state.active = null;
  }
}

function collectChildGateCommands(records, parser, childId) {
  for (const record of records) {
    if (!grokToolDetailRecordWasAccepted(parser,record)) continue;
    const params = record.params, meta = params?._meta, update = params?.update;
    const tool = parser.toolDetails?.get(update?.toolCallId);
    const command = update?.rawInput?.command;
    if (!tool || tool.conflict || params.sessionId !== childId || typeof command !== 'string'
      || !['tool_call', 'tool_call_update'].includes(update.sessionUpdate)
      || meta?.promptId !== tool.promptId || meta?.updateParams?.toolCallId !== tool.id
      || update._meta?.['x.ai/tool']?.name !== tool.name
      // 1.0.62 stamps turnStartMs before turn_started; the user-chunk sequence below anchors the generation.
      || meta.turnStartMs < tool.generationStartMs - GROK_TURN_START_CLOCK_TOLERANCE_MS || meta.agentTimestampMs < tool.startMs
      || !meta.eventId?.startsWith(childId + '-')) continue;
    const sequence = meta.eventId.slice(childId.length + 1);
    if (!/^\d{1,20}$/.test(sequence) || BigInt(sequence) <= parser.toolUserSequence
      || BigInt(sequence) > tool.lastSequence) continue;
    const bounded = clampBlock(command, CAPS.detail);
    const digest = require('node:crypto').createHash('sha256').update(command).digest('hex');
    if (tool.childGateCommandDigest && tool.childGateCommandDigest !== digest) tool.childGateCommandConflict = true;
    else { tool.childGateCommand = bounded; tool.childGateCommandDigest = digest;
      tool.childGateCommandAt = meta.agentTimestampMs; }
  }
}

function childGateRecordSourceMatches(record, watch) {
  const source = watch.source === 'ssh' ? 'ssh' : 'local';
  const host = source === 'ssh' ? watch.host : '';
  return [record,record.params,record.params?._meta,record.params?.update?._meta].every(layer => {
    if (!layer || typeof layer !== 'object') return true;
    for (const key of ['host','remote_host']) {
      if (Object.hasOwn(layer,key) && layer[key] !== host) return false;
    }
    return !Object.hasOwn(layer,'source') || layer.source === source;
  });
}

function enrichChildPermissionGates(ring, taskId, events, child, childId, sourceKey, sourceWatch, current) {
  const parser = child.updates.parser, state = child.gates;
  if (!state || !child.gateCompleteReads || child.gateForeignSource) return events;
  const generation = child.events.parser.currentTurnStartedMs;
  if (state.start !== generation || state.number !== child.events.parser.currentTurnNumber
    || parser.toolGenerationStartMs !== generation || parser.toolSourceKey !== sourceKey) return events;
  const tools = [...(parser.toolDetails?.values() || [])];
  const episodes = state.episodes.filter(episode => episode.generation === generation
    && episode.number === parser.toolGenerationNumber
    && state.episodes.filter(other => other.id === episode.id).length === 1);
  const entry = ring.ensure(taskId), turnId = entry.turn_id;
  const retained = ring.threadSnapshot(taskId).events.filter(event=>event.turn_id===turnId);
  const replaced = new Set(retained.map(event => event.replaces_seq).filter(Number.isFinite));
  const own = event => event.agent_id === childId && event.grok_child_gate_source_key === sourceKey
    && event.grok_generation_start_ms === generation;
  const all = [...retained.filter(event => !replaced.has(event.seq) && own(event)).map(event => ({ ...event,
    abs_ms: entry.event_abs_ms.get(event.seq) ?? entry.t0_abs_ms + event.t })), ...events.filter(own)];
  const patchFor = event => {
    if (!own(event) || !['gate_open', 'gate_answered'].includes(event.kind)
      || event.kind === 'gate_open' && event.gate_kind !== 'permission') return null;
    const matches = episodes.filter(episode => (event.kind === 'gate_open' ? episode.open : episode.release) === event.abs_ms);
    if (matches.length !== 1) return null;
    const episode = matches[0];
    if (all.filter(other => other.kind === 'gate_open' && other.gate_kind === 'permission'
      && other.abs_ms === episode.open).length !== 1) return null;
    const matchesTools = tools.filter(tool => !tool.conflict && tool.id === episode.id
      && tool.sessionId === childId && tool.generationStartMs === generation && tool.name === episode.name
      && tool.startMs >= episode.start && tool.startMs <= episode.open && tool.endMs === episode.end);
    if (matchesTools.length !== 1 || all.filter(other => other.kind === event.kind && other.abs_ms === event.abs_ms).length !== 1) return null;
    const tool = matchesTools[0];
    if (!tool.childGateCommand || tool.childGateCommandConflict
      || !Number.isFinite(tool.childGateCommandAt) || tool.childGateCommandAt < tool.startMs
      || tool.childGateCommandAt > tool.endMs
      || !tool.promptId || tool.promptId !== parser.toolPromptId) return null;
    return { command: tool.childGateCommand, grok_tool_call_id: tool.id, grok_tool_prompt_id: tool.promptId,
      grok_child_gate_source_key: sourceKey, grok_generation_start_ms: generation,
      grok_child_gate_payload_source: 'own-native-permission-episode-completion-id',
      ...(sourceWatch.source === 'ssh' ? { remote_host: sourceWatch.host } : {}) };
  };
  const out = events.map(event => { const patch = patchFor(event); return patch ? { ...event, ...patch } : event; });
  for (const event of all.filter(event => Number.isFinite(event.seq))) {
    const patch = patchFor(event);
    if (patch && event.grok_tool_call_id !== patch.grok_tool_call_id) {
      const {grok_child_gate_source_key,grok_generation_start_ms,...payload} = patch;
      ring.patchGrokChildGateEvent(taskId,event.seq,{ringEntry:entry,turnId,agent_id:childId,
        grok_child_gate_source_key,grok_generation_start_ms,abs_ms:event.abs_ms,current,
        fallback_command:tools.find(tool=>tool.id===payload.grok_tool_call_id)?.name,
        ...(sourceWatch.source==='ssh'?{remote_host:sourceWatch.host}:{})},payload);
    }
  }
  return out;
}

function createGrokChildSessionAdapter({ ring, homeDir = os.homedir(),
  readForward = readChildRolloutForward, readSummary = readLocalChildSummary, readSignals = readLocalChildSignals,
  maxBytes = 512 * 1024, remoteTracker = null } = {}) {
  const byTask = new Map();
  const localRead = readForward === readChildRolloutForward ? async (file, offset, opts) => {
    const before = await fsp.stat(file);
    const result = await readForward(file, offset, opts);
    const after = await fsp.stat(file);
    if (before.dev !== after.dev || before.ino !== after.ino) throw Error('Child source replaced during read');
    return { ...result, identity: `${after.dev}:${after.ino}` };
  } : readForward;
  const drop = taskId => byTask.delete(String(taskId || ''));
  return {
    async pumpChildrenOnce(taskId, wt, options = {}) {
      const id = String(taskId || '');
      if (!ring || !isReadableGrokWatch(wt, remoteTracker)) { drop(id); return []; }
      const remote = wt.source === 'ssh';
      const sourceWatch = { ...wt };
      let parentDir;
      try {
        parentDir = grokLiveSessionDir(wt, homeDir, remoteTracker);
        if (str(wt.session_id) && path.basename(parentDir) !== str(wt.session_id)) { drop(id); return []; }
      } catch { drop(id); return []; }
      const binding = grokWatchKey(wt), ringEntry = ring.ensure(id);
      let st = byTask.get(id);
      // A sibling rebind (a resumed gate re-stamps only linked_at) reads the same native child files:
      // keep the cursors, parser carries and source key so already-served child rows are not
      // re-read and appended again under a new key (r06: 5 native child tools served as 22).
      if (st && st.binding !== binding && st.ringEntry === ringEntry && st.turnId === ringEntry.turn_id
        && grokSiblingBinding(st.binding, binding)) st.binding = binding;
      if (!st || st.binding !== binding || st.ringEntry !== ringEntry || st.turnId !== ringEntry.turn_id) {
        st = { binding, sourceBinding: binding, ringEntry, turnId: ringEntry.turn_id, children: new Map(), tail: null };
        byTask.set(id, st);
      }
      const sourceBinding = st.sourceBinding;
      const isCurrent = () => byTask.get(id) === st && ring.ensure(id) === ringEntry
        && ringEntry.turn_id === st.turnId && grokWatchKey(wt) === binding && (!options.isCurrent || options.isCurrent());
      // The live parent adapter supplies only child IDs admitted from this binding's native spawn.
      const childIds = options.childIds || ring.subagentSnapshot(id).map(child => child.id);
      if (st.tail) return []; // one pass per binding; never stack reads of the same offsets
      const readPass = async () => {
        const appended = [];
        for (const childId of childIds) {
          if (!isCurrent()) break;
          if (typeof childId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(childId)
            || childId === path.basename(parentDir)) continue;
          let childDir;
          try {
            childDir = remote ? path.posix.join(path.posix.dirname(parentDir), childId)
              : grokChildSessionDir(parentDir, childId, { homeDir });
            if (!childDir) continue; // a just-spawned child's files may not exist yet; retry next pass
            if (!remote) childDir = assertAllowedGrokSessionDir(childDir, homeDir);
            if (path.basename(childDir) !== childId) continue;
          } catch { continue; }
          // A woken child whose deferred stop was forced after repeated unreadable passes serves no
          // later content in this generation: it would land after its stop and reopen the lane.
          if (options.closedChildren?.has(childId)) continue;
          let child = st.children.get(childId);
          if (!child || child.dir !== childDir) {
            child = { dir: childDir, final: {}, events: { offset: 0, parser: {} }, updates: { offset: 0, parser: {} } };
            st.children.set(childId, child);
          }
          const events = [];
          // The lane's own spawn record (the parent's subagent_spawned) bounds its own turns and snapshots;
          // a child this binding never admitted states no own folder, context or interval.
          const admittedLane = ring.subagentSnapshot(id).find(agent => agent.id === childId);
          const ownFloorMs = Number.isFinite(admittedLane?.native_spawn_ms) ? admittedLane.native_spawn_ms : admittedLane?.first_ms;
          let ownUpdatesRead = null;
          const resetChildCursors = () => {
            child.promptCandidates = new Map(); child.promptEmittedKey = null; child.gates = null; child.gateForeignSource = false;
            child.final = {}; child.nativeMetadata = null; child.effortMetadataKey = null; child.effortStatedMs = null;
            child.ownMeta = {}; ownUpdatesRead = null;
            child.events = { offset: 0, parser: {}, identity: null };
            child.updates = { offset: 0, parser: {}, identity: null };
            events.length = 0;
          };
          child.gateCompleteReads = true;
          const offsetsBefore = [child.events.offset, child.updates.offset];
          let channelsAtEnd = 0;
          for (const [channel, file, parse] of [
            ['events', grokEventsPath(childDir), parseGrokSessionEvents],
            ['updates', grokUpdatesPath(childDir), parseGrokUpdatesRecords],
          ]) {
            const cursor = child[channel];
            try {
              const result = remote
                ? await remoteTracker.readForward(sourceWatch, childId, channel, cursor.offset, Math.min(maxBytes, GROK_REMOTE_MAX_BYTES))
                : await localRead(file, cursor.offset, { maxBytes });
              if (!isCurrent()) return [];
              if (cursor.identity && cursor.identity !== result.identity) {
                resetChildCursors();
                break;
              }
              cursor.identity = result.identity;
              if (result.size < cursor.offset) { resetChildCursors(); break; }
              child.gateCompleteReads &&= result.nextOffset === result.size;
              const records = [];
              for (const line of result.lines || []) {
                try {
                  const record = JSON.parse(line);
                  if (grokRecordMatchesSession(record, childId) && grokRecordAuthoredBySession(record, childId)) records.push(record);
                } catch { /* only complete valid source records reach the existing parser */ }
              }
              child.gateForeignSource ||= records.some(record => !childGateRecordSourceMatches(record,sourceWatch));
              if (channel === 'events') collectChildGateEpisodes(records, child, childId);
              if (channel === 'updates') {
                collectOwnChildPrompts(records, child, childId, sourceWatch);
                // The child's own turns and each completed turn's own reported interval.
                events.push(...grokChildOwnTurnRows(records, { state: child.ownMeta ||= {}, childId, sourceWatch, floorMs: ownFloorMs }));
                ownUpdatesRead = { complete: result.nextOffset >= result.size, size: result.size, identity: result.identity,
                  // Over SSH a snapshot entry carries its session's own signals.json projection
                  // (lib/remote_grok_tracker.js readForward `signals`, for the parent and each declared child).
                  signals: remote && result.signals && typeof result.signals === 'object' ? result.signals : null };
              }
              // Completion text requires this child's native generation and ACP terminal
              // envelope. A thought/narrative row or parent's finish alone supplies no final.
              for (const record of records) {
                const final = child.final;
                if (channel === 'events') {
                  const at = Date.parse(record.ts || '');
                  if (record.type === 'turn_started' && record.session_id === childId && Number.isFinite(at)) {
                    child.final = { startMs: at };
                    child.nativeMetadata = { startMs: at, model: str(record.model_id) };
                    child.effortStatedMs = null;
                  } else if (record.type === 'turn_ended' && record.outcome === 'completed'
                    && Number.isFinite(at) && at >= final.startMs) final.endMs = at;
                  else if (record.type === 'turn_ended') { final.endMs = null; final.completed = null; }
                } else if (record.params?.sessionId === childId) {
                  const at = grokUpdatesRecordMs(record), update = record.params.update;
                  if (!Number.isFinite(final.startMs) || at < final.startMs || !update) continue;
                  if (update.sessionUpdate === 'user_message_chunk') {
                    final.message = null; final.completed = null;
                  } else if (update.sessionUpdate === 'agent_message_chunk') {
                    const parsedMessage = {};
                    parseGrokUpdatesRecords([record], parsedMessage);
                    if (parsedMessage.lastAgentText) final.message = { text: parsedMessage.lastAgentText, at,
                      promptId: str(record.params._meta?.promptId) };
                  } else if (update.sessionUpdate === 'turn_completed' && update.stop_reason === 'end_turn') {
                    final.completed = { at, promptId: str(update.prompt_id) };
                  }
                }
              }
              const sourceKey = `${sourceBinding}|${childId}`;
              const parsed = parse(records, cursor.parser, channel === 'events' ? { toolDetails: true, toolSourceKey: sourceKey } : {
                toolDetails: { sessionId: childId, generationStartMs: child.events.parser.currentTurnStartedMs,
                  generationEndMs: child.events.parser.currentTurnEndedMs, generationNumber: child.events.parser.currentTurnNumber,
                  sourceKey, sourceHost: remote ? sourceWatch.host : '' },
              });
              if (channel === 'updates') collectChildGateCommands(records, cursor.parser, childId);
              cursor.offset = result.nextOffset;
              if (result.nextOffset >= result.size) channelsAtEnd += 1;
              events.push(...parsed.events.filter(event => event?.kind && event.kind !== 'prompt')
                .map(event => ({ ...event, agent_id: childId,
                  ...(channel === 'events' && ['gate_open', 'gate_answered'].includes(event.kind)
                    ? { grok_child_gate_source_key: sourceKey, grok_generation_start_ms: child.events.parser.currentTurnStartedMs } : {}),
                  ...(remote && event.kind === 'meta' ? { remote_host: sourceWatch.host } : {}) })));
            } catch (error) {
              child.gateCompleteReads = false;
              if (remote && isCurrent() && grokCursorNeedsReset(error)) { resetChildCursors(); break; }
              // Other missing/error reads keep their cursor and never clear a gate.
            }
          }
          if (!isCurrent()) return [];
          const ownPrompt = ownChildPromptEvent(child, childId, ring.subagentSnapshot(id).find(agent => agent.id === childId), options.finishedChildren?.get(childId));
          if (ownPrompt) events.push(ownPrompt);
          let summary = null;
          try { summary = remote ? await remoteTracker.readSummary(sourceWatch, childId) : await readSummary(childDir, homeDir); }
          catch { /* Missing/unavailable own source clears the formerly stated level. */ }
          if (!isCurrent()) return [];
          const effort = childEffortMetadata(child, summary, childId, sourceWatch, options.finishedChildren?.get(childId));
          if (effort) events.push(effort);
          // The lane's own folder (this summary) and its own context reading (signals.json, read only once an
          // own turn has ended; over SSH only a projection the child's own snapshot entry carries).
          if (Number.isFinite(ownFloorMs) && child.ownMeta) {
            const own = child.ownMeta;
            let signals = null, streamCurrent = false;
            if (Array.isArray(own.turns) && own.turns.some(turn => turn.endedAt != null)) {
              if (remote) signals = ownUpdatesRead?.signals || null;
              else {
                try { signals = await readSignals(childDir, homeDir); } catch { signals = null; }
                if (!isCurrent()) return [];
              }
            }
            // A snapshot newer than the own records read so far binds only if the own updates file was
            // read whole and has not grown since the snapshot was taken (locally its stat, over SSH the
            // same or a newer remote snapshot): then every own record written before it is known.
            const beyond = [Date.parse(summary?.updated_at || ''), signals ? signals.mtime_ms : NaN]
              .some(ms => Number.isFinite(ms) && ms + GROK_TURN_START_CLOCK_TOLERANCE_MS > (own.watermark || 0));
            if (beyond && ownUpdatesRead?.complete && ownUpdatesRead.identity) {
              try {
                const now = remote
                  ? await remoteTracker.readForward(sourceWatch, childId, 'updates', ownUpdatesRead.size, Math.min(maxBytes, GROK_REMOTE_MAX_BYTES))
                  : await fsp.stat(grokUpdatesPath(childDir));
                streamCurrent = (remote ? now.identity : `${now.dev}:${now.ino}`) === ownUpdatesRead.identity && now.size === ownUpdatesRead.size;
              } catch { streamCurrent = false; }
              if (!isCurrent()) return [];
            }
            // A long run can push the lane's folder row out of the generation's bounded window (its
            // summary-dated effort rows alone arrive every few seconds): the next bound snapshot restates it.
            if (own.emitted instanceof Set && !ring.snapshot(id, null).events.some(event => event.agent_id === childId
              && event.child_own_metadata_source === GROK_CHILD_METADATA_SOURCE && event.child_own_metadata_record === 'summary.json'))
              for (const key of own.emitted) if (key.startsWith('["summary.json"')) own.emitted.delete(key);
            events.push(...grokChildOwnSnapshotRows({ state: own, childId, sourceWatch, floorMs: ownFloorMs,
              summary, signals, streamCurrent }));
          }
          // A cold read of this child (a new reader: a restarted server, a dropped or reset one) re-reads its tool records
          // from the start. Rows its own source already serves in this ring turn are not served again: this binding's, or a
          // sibling's that re-stamped only linked_at (the reader kept that sibling's source key for its own rows).
          const ownKey = `${sourceBinding}|${childId}`;
          const unserved = offsetsBefore[0] === 0 ? withoutServedGrokTools(ring, id, events, { agentId: childId, sourceKey: ownKey,
            sameSource: key => key === ownKey || typeof key === 'string' && key.endsWith(`|${childId}`)
              && grokSiblingBinding(key.slice(0, -childId.length - 1), sourceBinding) }) : events;
          const detailedEvents = enrichChildPermissionGates(ring, id,
            enrichGrokToolDetails(ring, id, unserved, child.updates.parser, childId), child, childId,
            ownKey, sourceWatch, isCurrent);
          detailedEvents.sort((a, b) => (a.abs_ms || 0) - (b.abs_ms || 0));
          const carry = wakeCarry({ wakeCarried: options.wakeCarried }, childId);
          const rows = carry.grok_completion_wake_ms ? detailedEvents.map(event => ({ ...event, ...carry })) : detailedEvents;
          if (rows.length) { ring.append(id, rows); appended.push(...rows); }
          // A woken child's deferred stop follows its content only once this pass read both of its
          // own files to the end without error; otherwise later content would follow the stop.
          const pendingStop = options.pendingStops?.get(childId);
          if (pendingStop) {
            pendingStop.attempted = true;
            if (channelsAtEnd === 2) flushPendingStop(ring, id, options.pendingStops, childId);
            else if (child.events.offset <= offsetsBefore[0] && child.updates.offset <= offsetsBefore[1]) pendingStop.misses += 1;
          }
          const final = child.final;
          const finish = options.finishedChildren?.get(childId);
          const stop = [...ring.snapshot(id, null).events].reverse()
            .find(event => event.agent_id === childId && event.kind === 'stop');
          if (isCurrent() && stop && !stop.text && finish?.turnId === st.turnId
            && Number.isFinite(finish.spawnMs) && final.startMs >= finish.spawnMs
            && Number.isFinite(final.endMs) && final.message && final.completed
            && final.message.at <= final.endMs && final.message.at <= final.completed.at
            && final.completed.at <= finish.absMs
            && (!final.message.promptId && !final.completed.promptId
              || final.message.promptId && final.message.promptId === final.completed.promptId)) {
            ring.enrichChildStop(id, childId, clampBlock(final.message.text, CAPS.stopText),
              { ringEntry, turnId: st.turnId, stopSeq: stop.seq });
          }
        }
        return appended;
      };
      st.tail = readPass();
      try { return await st.tail; } finally { st.tail = null; }
    },
    drop,
    _byTask: byTask,
  };
}

/* --------------------------------------------------------------- LIVE bookend admission + wiring */

const GROK_CHILD_TAIL_FLAG_ENV = 'ORCHESTRA_LIVEFEED_GROK_CHILD_TAIL';
const DEFAULT_UPDATES_MAX_BYTES = 512 * 1024; // bounded forward read of the parent updates.jsonl

/** A local grok session watch with a session_dir (the parent's own session dir). */
function isLocalGrokSessionWatch(wt) {
  return !!(
    wt && typeof wt === 'object' && wt.kind === 'ide_agent' && wt.provider === 'grok' &&
    wt.source !== 'ssh' && typeof wt.session_dir === 'string' && wt.session_dir.trim()
  );
}

function isReadableGrokWatch(wt, remoteTracker) {
  return isLocalGrokSessionWatch(wt) || !!(remoteTracker && wt?.source === 'ssh'
    && wt.kind === 'ide_agent' && wt.provider === 'grok' && str(wt.session_dir));
}

/**
 * Unwrap the parent's RAW updates.jsonl ACP records ({params:{update:{sessionUpdate,child_session_id,
 * subagent_type?,model?,description?}}, _meta/timestamp}) into per-child bookend lifecycle facts —
 * the LIVE analog of grokChildBookendsFromUpdates over the compacted offline stream. Reuses the SAME
 * collapse (spawn→working, finish→done) and the production timestamp reader (grokUpdatesRecordMs).
 * subagent_type/model are absent-honest when the raw update does not carry them. Never throws.
 */
function grokBookendUpdatesFromParent(lines, sessionId = '') {
  const out = [];
  for (const line of Array.isArray(lines) ? lines : []) {
    const t = typeof line === 'string' ? line.trim() : '';
    if (!t) continue;
    let obj; try { obj = JSON.parse(t); } catch { continue; }
    if (sessionId && !grokRecordMatchesSession(obj, sessionId)) continue;
    const update = obj && obj.params && obj.params.update && typeof obj.params.update === 'object' ? obj.params.update : null;
    if (!update || typeof update.sessionUpdate !== 'string') continue;
    const su = update.sessionUpdate;
    if (su !== 'subagent_spawned' && su !== 'subagent_finished') continue;
    out.push({
      su,
      id: str(update.child_session_id || update.subagent_id || update.id),
      subagent_type: str(update.subagent_type),
      model: str(update.model),
      description: str(update.description),
      t_ms: grokUpdatesRecordMs(obj),
    });
  }
  return out;
}

/**
 * The parent's current generation boundary for child admission: the ring's retained primary prompt
 * (its native clock and text, exactly as the parent adapter served it), or null when the ring holds
 * none (then every bookend admits, as before).
 */
function currentGenerationPrompt(ring, taskId) {
  if (!ring || typeof ring.ensure !== 'function') return null;
  const entry = ring.ensure(taskId), prompt = entry.turn_prompt;
  const absMs = prompt && !prompt.agent_id ? entry.event_abs_ms.get(prompt.seq) : null;
  return Number.isFinite(absMs) && absMs > 0 && typeof prompt.text === 'string' && prompt.text
    ? { absMs, text: prompt.text, origin: prompt.prompt_origin || 'human' } : null;
}
/** Does this parent updates line carry that generation's own prompt (same parser, same clock and text)? */
function isGenerationPromptLine(line, sessionId, boundary) {
  let obj; try { obj = JSON.parse(String(line || '')); } catch { return false; }
  if (obj?.params?.update?.sessionUpdate !== 'user_message_chunk' || sessionId && !grokRecordMatchesSession(obj, sessionId)) return false;
  const prompt = parseGrokUpdatesRecords([obj], {}).events.find((e) => e.kind === 'prompt');
  return !!prompt && prompt.abs_ms === boundary.absMs && prompt.text === boundary.text;
}

const GROK_SUBAGENT_WAKE_HEADER = /^<system-reminder>\s*While you were idle, \d+ background subagents? completed:/;
/**
 * The child ids whose completion woke this generation, or null. grok 1.0.62 opens a sub-agent
 * completion-wake turn with an automatic `While you were idle, N background subagent(s) completed:`
 * prompt listing one `=== Task <id> ===` per finished child. The ring's own prompt must already be
 * automatic, and the production origin rule must vouch for this exact line again from this session's
 * own subagent_finished records that precede it in the same file (grok_session_tracker
 * parseGrokUpdatesRecords); a reminder-shaped prompt without them stays human and wakes nobody.
 */
function grokSubagentWakeIds(promptLine, finishRecords, boundary) {
  if (boundary.origin !== 'native_system') return null;
  let obj; try { obj = JSON.parse(String(promptLine || '')); } catch { return null; }
  const prompt = parseGrokUpdatesRecords([...finishRecords, obj], {}).events.find((e) => e.kind === 'prompt');
  if (!prompt || prompt.prompt_origin !== 'native_system' || prompt.abs_ms !== boundary.absMs) return null;
  const content = obj.params.update.content;
  const raw = typeof content === 'string' ? content : Array.isArray(content)
    ? content.map((b) => (typeof b?.text === 'string' ? b.text : '')).join(' ') : String(content?.text || '');
  const text = stripUserQueryEnvelope(raw);
  if (!GROK_SUBAGENT_WAKE_HEADER.test(text)) return null;
  const ids = new Set([...text.matchAll(/=== Task ([^\s=]+) ===/g)].map((m) => m[1]));
  return ids.size ? ids : null;
}

/** (Re)start the search for the current generation's own prompt in the parent updates.jsonl. */
function resetGenerationSeek(st, ring, taskId) {
  st.seeking = currentGenerationPrompt(ring, taskId);
  st.pre = st.seeking ? [] : null; st.preFinish = st.seeking ? [] : null;
  st.boundaryAt = null; st.wakeIds = null; st.wakeCarried = new Map(); st.pendingStops = new Map(); st.closedChildren = new Set();
}
// Passes without a complete read or any progress (a failed, missing or replaced source) before a
// woken child's deferred stop is forced. Its lane then closes for this generation.
const GROK_WAKE_STOP_MAX_DEFERRED_PASSES = 5;
function flushPendingStop(ring, taskId, pendingStops, childId) {
  const stop = pendingStops?.get(childId)?.stop;
  if (!stop) return;
  pendingStops.delete(childId);
  if (!ring.snapshot(taskId, null).events.some((e) => e.agent_id === childId && e.kind === 'stop')) ring.append(taskId, [stop]);
}
/**
 * The ring dedupes rows thread-wide by native clock + payload, and a woken child's rows were already
 * appended (partly) in the generation that spawned it, so a plain re-read would serve the ghost lane
 * 27ef13309 removed. Rows carried into the wake generation name it by its own prompt's native clock:
 * a distinct key from the earlier generation's copies, stable across re-reads within this generation.
 */
function wakeCarry(st, childId) {
  const wakeMs = st.wakeCarried?.get(childId);
  return Number.isFinite(wakeMs) ? { grok_completion_wake_ms: wakeMs } : {};
}

/** Pure whole-stream collapse → per-child bookend facts (for the offline/one-shot shape + tests). */
function grokChildBookendsFromParentUpdates(lines) {
  return grokChildBookendsFromUpdates(grokBookendUpdatesFromParent(lines).map((u) => ({
    su: u.su, child_session_id: u.id, subagent_type: u.subagent_type, model: u.model, description: u.description, t_ms: u.t_ms,
  })));
}

/**
 * LIVE grok per-child tail (the tailAdapters seam entry). Two layers, mirroring the offline replay:
 *   1) BOOKEND ADMISSION — offset-incremental forward read of the PARENT updates.jsonl, unwrapped into
 *      per-child bookends → observeSubagent (spawn→working, finish→done) so grok children (grok fires
 *      no child hooks) get a live lane; and
 *   2) SESSION CONTENT — the ready createGrokChildSessionAdapter tails each admitted child's own
 *      session dir (re-using the production grok parsers), stamping the child id.
 * Local or explicit SSH reader, debounced, fail-safe, off-switch
 * ORCHESTRA_LIVEFEED_GROK_CHILD_TAIL=0. `pump(taskId, wt, nowMs)` is sync + non-blocking.
 */
function createGrokChildLiveTail(options = {}) {
  const ring = options.ring || null;
  const homeDir = options.homeDir || os.homedir();
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs >= 0 ? options.ttlMs : 1000;
  const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : DEFAULT_UPDATES_MAX_BYTES;
  const enabledOpt = options.enabled;
  const remoteTracker = options.remoteTracker || null;
  const sessionAdapter = createGrokChildSessionAdapter({ ring, homeDir,
    readForward: options.readChildForward || readChildRolloutForward, readSummary: options.readChildSummary || readLocalChildSummary,
    readSignals: options.readChildSignals || readLocalChildSignals, maxBytes, remoteTracker });
  const readForward = typeof options.readForward === 'function' ? options.readForward : readChildRolloutForward;

  function enabled() {
    if (typeof enabledOpt === 'function') return !!enabledOpt();
    if (typeof enabledOpt === 'boolean') return enabledOpt;
    return !/^(0|false|no|off)$/i.test(String(process.env[GROK_CHILD_TAIL_FLAG_ENV] || '').trim());
  }

  const byTask = new Map(); // taskId → { updOffset, metaEmitted:Set, lastReadAt, tail, wt }

  async function admitAndTail(taskId) {
    const st = byTask.get(taskId);
    if (!st || !ring || !st.wt) return 0;
    const sourceWatch = { ...st.wt };
    const remote = sourceWatch.source === 'ssh';
    const isCurrent = () => enabled() && byTask.get(taskId) === st
      && ring.ensure(taskId) === st.ringEntry && st.ringEntry.turn_id === st.turnId && grokWatchKey(st.wt) === st.binding;
    if (!isCurrent()) return 0;
    let parentDir;
    try {
      parentDir = grokLiveSessionDir(sourceWatch, homeDir, remoteTracker);
      if (str(st.wt.session_id) && path.basename(parentDir) !== str(st.wt.session_id)) return 0;
    } catch { return 0; }
    // 1) bookend admission from NEW parent-updates records — processed PER RECORD (offset-incremental)
    // so a spawn (poll N) and its finish (poll N+k) each apply exactly once (the whole-stream collapse
    // is spawn-gated and would drop a finish-only batch). meta once per child; stop hasStop-guarded.
    try {
      const res = remote
        ? await remoteTracker.readForward(sourceWatch, sourceWatch.session_id, 'updates', st.updOffset ?? 0, Math.min(maxBytes, GROK_REMOTE_MAX_BYTES))
        : await readForward(grokUpdatesPath(parentDir), st.updOffset == null ? 0 : st.updOffset, { maxBytes });
      if (!isCurrent()) return 0;
      if (remote && st.identity && st.identity !== res.identity) {
        st.identity = res.identity;
        st.updOffset = 0;
        st.childIds.clear();
        st.spawnTimes.clear();
        st.finishedChildren.clear();
        st.metaEmitted.clear();
        resetGenerationSeek(st, ring, taskId);
        sessionAdapter.drop(taskId);
        return 0;
      }
      st.identity = res.identity;
      st.updOffset = res.nextOffset;
      const parentId = path.basename(parentDir);
      // Child lanes belong to the parent generation that ran them (live_turn_ring resetTurn). A new
      // ring turn re-reads the parent bookends from byte 0; a child whose subagent_finished precedes
      // this generation's own prompt in the file finished in an earlier generation and is NOT
      // re-admitted (r08/r10, grok 1.0.62: completed children re-appeared in every wake turn with
      // their deduped rows missing, no stop and a clock running from now). A child spawned earlier
      // and still open at that prompt is carried into this generation; later bookends apply as read.
      // Exception (Kaj, 2026-10-17, the Cursor CLI completion-callback analog c647d7267): a sub-agent
      // completion-wake generation carries the complete lane of each child whose completion woke it
      // (named in its vouched automatic prompt, spawned and finished before it in this file): spawn
      // clock, model, content and Done with its own native finish. Other finished children stay out.
      const ordered = [];
      for (const line of res.lines || []) {
        if (st.seeking) {
          if (isGenerationPromptLine(line, parentId, st.seeking)) {
            st.boundaryAt = st.pre.length;
            st.wakeIds = grokSubagentWakeIds(line, st.preFinish, st.seeking);
          }
          for (const u of grokBookendUpdatesFromParent([line], parentId)) {
            st.pre.push(u);
            if (u.su !== 'subagent_finished') continue;
            const obj = JSON.parse(line), alias = str(obj.params.update.subagent_id);
            if (alias && alias !== u.id) u.alias = alias;
            st.preFinish.push(obj);
            if (st.preFinish.length > 256) st.preFinish.shift();
          }
        } else ordered.push(...grokBookendUpdatesFromParent([line], parentId));
      }
      if (st.seeking && res.nextOffset >= res.size) {
        // The prompt is in this file (the ring served it from here); without an exact match every
        // bookend applies in order, exactly as before.
        const pre = st.pre, at = st.boundaryAt, boundary = st.seeking, wakeIds = st.wakeIds;
        st.seeking = null; st.pre = null; st.preFinish = null; st.wakeIds = null;
        if (at == null) ordered.unshift(...pre);
        else {
          const open = new Map(), woke = new Map();
          for (const u of pre.slice(0, at)) {
            if (u.su === 'subagent_spawned') { if (!open.has(u.id)) open.set(u.id, u); }
            else if (u.su === 'subagent_finished') {
              const spawn = open.get(u.id);
              open.delete(u.id);
              if (spawn && wakeIds && (wakeIds.has(u.id) || u.alias && wakeIds.has(u.alias))) woke.set(u.id, [spawn, u]);
              else woke.delete(u.id);
            }
          }
          for (const id of woke.keys()) st.wakeCarried.set(id, boundary.absMs);
          ordered.unshift(...open.values(), ...[...woke.values()].flat(), ...pre.slice(at));
        }
      }
      for (const u of ordered) {
        if (!u.id || !/^[A-Za-z0-9_-]+$/.test(u.id) || u.id === parentId) continue;
        const absMs = Number.isFinite(u.t_ms) && u.t_ms > 0 ? u.t_ms : undefined;
        if (u.su === 'subagent_spawned') {
          st.childIds.add(u.id);
          if (!st.spawnTimes.has(u.id)) st.spawnTimes.set(u.id, absMs);
          ring.observeSubagent(taskId, { id: u.id, name: u.subagent_type || '', type: u.subagent_type || '', abs_ms: absMs, state: 'working',
            ...(Number.isFinite(absMs) ? { native_spawn_ms: absMs } : {}) });
          if (u.model && !st.metaEmitted.has(u.id)) {
            ring.append(taskId, [{ abs_ms: absMs, kind: 'meta', agent_id: u.id, model: u.model,
              ...(remote ? { remote_host: sourceWatch.host } : {}), ...wakeCarry(st, u.id) }]);
            st.metaEmitted.add(u.id);
          }
        } else if (u.su === 'subagent_finished') {
          if (!st.childIds.has(u.id)) continue; // a finish-only/foreign ID cannot admit a child
          st.finishedChildren.set(u.id, { absMs, spawnMs: st.spawnTimes.get(u.id), turnId: st.turnId });
          const hasStop = ring.snapshot(taskId, null).events.some((e) => e.agent_id === u.id && e.kind === 'stop');
          ring.observeSubagent(taskId, { id: u.id, abs_ms: absMs, state: 'done' });
          const stop = { abs_ms: absMs, kind: 'stop', text: '', agent_id: u.id, ...wakeCarry(st, u.id) };
          // A woken child's content is re-read after this row is decided; its stop follows that
          // content (the wake prompt's clock can be a rounded second after the finish, and an own
          // child query served after the stop would reopen the lane).
          if (stop.grok_completion_wake_ms) st.pendingStops.set(u.id, { stop, misses: 0, attempted: false });
          else if (!hasStop) ring.append(taskId, [stop]);
        }
      }
    } catch (error) {
      if (remote && isCurrent() && grokCursorNeedsReset(error)) {
        st.updOffset = 0;
        st.childIds.clear();
        st.spawnTimes.clear();
        st.finishedChildren.clear();
        st.metaEmitted.clear();
        resetGenerationSeek(st, ring, taskId);
        sessionAdapter.drop(taskId);
      }
      // Fail-safe: no admission from a failed read.
    }
    // 2) Per-child session content from the same explicit local/remote source.
    if (!isCurrent()) return 0;
    try { await sessionAdapter.pumpChildrenOnce(taskId, st.wt, { childIds: st.childIds, finishedChildren: st.finishedChildren, wakeCarried: st.wakeCarried, pendingStops: st.pendingStops, closedChildren: st.closedChildren, isCurrent }); } catch { /* fail-safe */ }
    // A woken child whose own files stay unreadable still gets its finish, after a bounded number of
    // passes without a complete read or progress; it then serves no later content in this generation.
    if (isCurrent()) for (const [id, pending] of [...st.pendingStops]) {
      if (!pending.attempted) pending.misses += 1;
      pending.attempted = false;
      if (pending.misses < GROK_WAKE_STOP_MAX_DEFERRED_PASSES) continue;
      st.closedChildren.add(id);
      flushPendingStop(ring, taskId, st.pendingStops, id);
    }
    return 0;
  }

  function pump(taskId, wt, nowMs) {
    try {
      taskId = String(taskId || '');
      if (!enabled() || !ring || !isReadableGrokWatch(wt, remoteTracker)) { drop(taskId); return null; }
      const binding = grokWatchKey(wt), ringEntry = ring.ensure(taskId);
      let st = byTask.get(taskId);
      // Sibling rebind: same native parent source, so bookend offsets and admitted children carry.
      if (st && st.binding !== binding && st.ringEntry === ringEntry && st.turnId === ringEntry.turn_id
        && grokSiblingBinding(st.binding, binding)) { st.binding = binding; st.wt = wt; }
      if (!st || st.binding !== binding || st.ringEntry !== ringEntry || st.turnId !== ringEntry.turn_id) {
        sessionAdapter.drop(taskId);
        st = { updOffset: null, metaEmitted: new Set(), childIds: new Set(), spawnTimes: new Map(), finishedChildren: new Map(), turnId: ringEntry.turn_id, lastReadAt: -Infinity,
          binding, ringEntry, tail: null, wt };
        resetGenerationSeek(st, ring, taskId);
        st.tail = wrapNonOverlapping(() => admitAndTail(taskId));
        byTask.set(taskId, st);
      }
      st.wt = wt;
      const t = Number.isFinite(nowMs) ? nowMs : now();
      if (t - st.lastReadAt < ttlMs) return null;
      st.lastReadAt = t;
      return st.tail();
    } catch {
      return null;
    }
  }

  function drop(taskId) {
    byTask.delete(String(taskId || ''));
    sessionAdapter.drop(taskId);
  }

  return {
    pump,
    enabled,
    drop,
    _byTask: byTask,
    _sessionAdapter: sessionAdapter,
    _admitAndTail: admitAndTail,
  };
}

module.exports = {
  grokRecordAuthoredBySession,
  grokChildBookendsFromUpdates,
  createGrokChildBookendAdapter,
  grokChildEventsFromSessionDir,
  createGrokChildSessionAdapter,
  // LIVE wiring (Item 2d)
  grokBookendUpdatesFromParent,
  grokChildBookendsFromParentUpdates,
  createGrokChildLiveTail,
  isLocalGrokSessionWatch,
  GROK_CHILD_TAIL_FLAG_ENV,
  // A lane's own folder, context reading and reported turn interval
  grokChildOwnTurnRows,
  grokChildOwnSnapshotRows,
  grokChildOwnTurnAt,
  readLocalChildSummary,
  readLocalChildSignals,
  GROK_CHILD_METADATA_SOURCE,
  GROK_CHILD_CONTEXT_SOURCE,
};
