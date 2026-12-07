'use strict';

/*
 * grok_unified_store.js — reads the session store of Grok's "unified" channel (Grok CLI 2.0.9 runs Cursor's
 * agent host). One session lives at <grok home>/agent-host/sessions/<session uuid>/:
 *
 *   meta.json        {schemaVersion, sessionId, origin, createdAtMs, updatedAtMs?, title?, isArchived,
 *                     workspacePaths[], latestRootBlobIdHex}. A brand-new session names the empty root
 *                     (sha256 of zero bytes); sub-agent sessions carry no title and no side files.
 *   session.sqlite   WAL-mode SQLite. ItemTable: agentHost:sessionManifest, agentHost:owningClientInstanceId,
 *                    agentHost:turnModel {modelId, parameters[{id, value}]}, agentHost:listingProjection
 *                    {title, updatedAtMs}, backgroundReplay:sequence. cursorDiskKV: agentKv:blob:<sha256 hex> ->
 *                    the bytes whose sha256 is that hex (raw protobuf nodes, or JSON chat messages), plus
 *                    backgroundReplay:event:<16 digits> rows (not decoded here; reported).
 *   side files       usage.json, grok-last-turn-summary, grok-session-tally, grok-session-model,
 *                    grok-session-effort ("<model>\n<effort>"), grok-last-active-at,
 *                    grok-task-ends/<toolCallId>.json. A toolCallId contains a newline, so each task-end entry
 *                    is ONE FILE whose name holds a "\n" (a listing that splits on newlines makes it look like
 *                    a directory and a file); its body is {tool_calls, turns, duration_ms}.
 *
 * Layout measured on the private discovery captures of 2026-12-03 (run01, run02: 260 store snapshots of 9
 * sessions with permission gates, a question, to-dos, sub-agents including a nested one, background shells that
 * woke their session, two parallel roots and a cancelled turn). Field numbers, protobuf wire layout:
 *
 *   root      1 message refs (JSON), 3 to-do refs, 4 the in-progress assistant message (JSON text: present only
 *             while a message streams, later committed to root 1 with the same id and tool calls; after a cancel
 *             it stays uncommitted; its providerOptions.cursor.pendingToolCallStartedAtMs is the pending call's
 *             stated start, pendingToolExecutionContracts is recognized by shape and not served), 5 context {1 used,
 *             2 max, 3 breakdown}, 8 turn refs, 9 workspace URI,
 *             16 children [{1 child session id, 2 {2 ms, 3 ms, 4 {..}, 5 model}}], 27 time zone, 38 user message
 *             ids (one per turn), 52 current generation {1 request id, 2 status, 3 start ms, 4 end ms},
 *             1000 finished background tasks [{1 tool call id, 2 {1 ?, 2 ?, 4 duration ms, 5 ms, 6 us}}].
 *             Seen but not understood (reported): 10, 18, 22, 26, 34, 39, 46, 52.5. Recognized, not served: 52.6 (set
 *             while root 52 names a turn the client stopped, as 17.6).
 *   turn      {1 {1 user node ref, 2 step refs, 3 request id, 9 tool names, 10 user message id,
 *             17 {1 request id, 2 status, 3 start ms, 4 end ms}, 1000 {1 user message id, 2 model,
 *             3 tokens {1 input, 2 output, 3 cache read, 4 cache write, 5 reasoning, 6 ms},
 *             5 {1 request id, 2 status, 3 reason, 9 end ms}, 6 params [{1 id, 2 value}]}}}.
 *             Seen but not understood (reported): 5, 8, 19, 17.5, 1000.4. Recognized (the cancel shape, gate 0
 *             of 2026-12-03): 17.6 (1 on a turn the client stopped: an ACP session/cancel, a rejected permission
 *             prompt, a client that went away; it decides only a turn with no 1000 block, see the status rule) and,
 *             not served, 1000.5.5 (1 on every cancelled turn, TUI or ACP) and 1000.5.1003 (the token counts at
 *             the cancel {1 input, 2 output, 3 cache read, 5 reasoning}, equal to the ACP turn_completed usage of
 *             the cancelled prompt). A wake turn (a background job's end woke the session) and a sub-agent's turn
 *             carry no 1000 block at all. A turn the vendor stopped (live capture d3r4 of 2026-12-04: the Cursor
 *             route answered Grok 4.6 with resource_exhausted; the ACP prompt failed "Rate limited") ends on a
 *             1000.5 of status 3 whose reason is "[<error code>] <words>" ("[resource_exhausted] Error"), no 5 and
 *             no 1003, and an error detail 4 {1 error kind ("RetriableError"), 2 title ("High Load"), 3 message (the
 *             vendor's words: high demand, try again shortly), 5 the RPC status code (8, resource exhausted), 7 a
 *             trace id, 8 the vendor's own copy of the error (its title and message again, with its own codes)}.
 *             Seen but not understood (reported): 1000.5.4.4 (1 in d3r4). Served from it: only stop_reason (rules).
 *             A detail 4 that does not decode is reported (turn.1000.5.4.undecodable).
 *   user node {1 the user's own text (without the <timestamp>/<user_query> wrapper the JSON message adds),
 *             2 user message id, 25 ms}. Others reported.
 *   step      exactly one of 1 assistant text {1 text, 2 start, 3 end}, 3 thinking {1 text, 2 duration ms,
 *             3 start, 4 end}, 2 tool call {<payload field>, 57 tool call id, 59 start ms, 60 end ms}. Steps are
 *             written when they finish, so a running tool call is visible only in root 4, except AskQuestion: its
 *             step is written when the question is shown (59, no 60) and gets 60 when it is answered (a5-question,
 *             2.0.9). A tool step without 60 is a call still running, never a finished one.
 *   to-do     {1 id, 2 content, 3 status 1..4 (pending/in_progress/completed/cancelled), 4 created ms,
 *             5 updated ms} (4 and 5 equal the createdAt/updatedAt the TodoWrite result reports).
 *
 * Where the 2026-12-03 lane notes differ from the evidence:
 *   - root 16 entry field 2.2 (= 2.3 in all five samples) equals the parent's Task step end (step 60) to the
 *     millisecond, and the entry is written only when the Task finishes: it is not the child's start. It is
 *     served as recorded_ms. While a child runs, its link to the parent is its own first user message id,
 *     "subagent-task-<parent Task toolCallId>" (root 38 / turn 10, all five children), matched against the
 *     parent's in-progress tool calls (root 4).
 *   - root 1000 entry field 1 is the launching tool call id (not a description), and the entry is written when
 *     the background task finishes: 2.5 equals the wake-up time and 2.4 the command's run time (its own
 *     duration to the second in both captures). 2.1 and 2.2 were 1 and 0 for both observed tasks (both exited 0); their meaning is
 *     unproven, so they are served as written (state_fields) and reported. A still-running background task is
 *     visible through its tool result (isBackground, shellId) with no root 1000 entry. The same result states the
 *     shell's own process id (pid: the shell process the agent host spawned, Grok 2.0.9 runtime bundle), served as
 *     the call's `pid` when it is a positive integer (the /loop driver kills an armed loop's shell by it).
 *   - root 26 is not meta.createdAtMs (it sits at the first turn's start); reported, not served.
 *
 * Rules (docs/MAINTENANCE.md): a version is never a gate. The reader decides by record shape, field types and
 * sanity checks (meta shape, content-address checks of every blob it uses, enum values); a field or record it
 * does not recognize is left unset and listed in `unrecognized`. Turn status: done = turn 17 with status 2 and an
 * end; cancelled = a 1000.5 carrying a status, a reason (served verbatim) and an end, with no 17 (a TUI Ctrl+C) or
 * with a 17 of status 4 (an ACP session/cancel: gate 0 of 2026-12-03 saw 17 status 4 beside the same 1000.5 the TUI
 * writes); on a turn with no 1000 block, which can hold no 1000.5, cancelled = a 17 of status 4 with its end and
 * 17.6 = 1 (no reason or terminal code is written, none is served; it ends at 17.4: live captures of 2026-12-04 and
 * 2026-12-05, a wake turn cancelled by a rejected Write prompt and one cut off when its client went away); running =
 * neither, on the latest turn only. Any other 17 status stays unknown and is reported. A cancelled turn's stop_reason
 * is the reason the vendor stated, a fixed code (lib/live_feed_turn_outcome.js TURN_STOP_REASONS) decided by the cancel
 * record's own fields: a record of status 3 whose reason is coded [resource_exhausted] and whose detail's title is
 * "High Load" is high_demand (d3r4). A [resource_exhausted] record that is not that (another status, another title, no
 * title or no readable detail) states none and is reported (turn.1000.5.status-unrecognized,
 * turn.1000.5.4.title-unrecognized): no captured record shows another stop. A user's cancel (status 2, "cancelled from
 * grok TUI"), a bare cancel and any other code state none (null). Root 52 is served as written and never decides
 * running (it stays at status 1 after a TUI cancel). A torn read (the root meta.json names is missing or does not hash
 * to its id) is reported and never cached.
 *
 * The native SQLite store is opened only through lib/agy_db_sidecars.js agyDbReadTarget with /usr/bin/sqlite3
 * (read-only main file and -shm, or immutable=1 on a quiescent DB): node:sqlite would create a -wal in the
 * provider's folder. Paths: only <grok home>/agent-host/sessions/<uuid>/ (no symlinks); GROK_HOME is honored
 * through lib/grok_session_tracker.js getGrokHome; ~/.grok/auth.json is never read.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { agyDbReadTarget } = require('./agy_db_sidecars');
const { getGrokHome } = require('./grok_session_tracker');
const { TURN_STOP_HIGH_DEMAND } = require('./live_feed_turn_outcome');

const SQLITE_BIN = '/usr/bin/sqlite3';
const BLOB_PREFIX = 'agentKv:blob:';
const MAX_META_BYTES = 64 * 1024;
const MAX_BLOB_BYTES = 2 * 1024 * 1024;
// A session's blobs in total. Measured on synthetic stores (this Mac, 2026-12-03) with the incremental read: a store
// change at 64 MiB costs ~17 ms to read and ~30 ms per decode (the tracker's and the feed's, plus ~27 ms of feed
// extras), below what one change cost at the old 32 MiB cap when each reader re-read every blob (~250 ms); the first
// read of a session is ~300 ms, in bounded chunks. A store past the cap is served Unknown, never frozen.
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_FIELDS = 20000;
const MAX_REFS = 20000;
const MAX_TEXT = 256 * 1024;
const MAX_ID = 512;
const MAX_SIDE_BYTES = 1024 * 1024;
const MAX_TASK_END_FILES = 1000;
const MAX_LIST_SESSIONS = 500;
const MAX_SCAN_SESSIONS = 20000; // meta.json files one listing reads at most (reported past it)
// The snapshot cache (shared by the tracker's source and the feed): sessions and blob bytes held at most.
const CACHE_MAX_SESSIONS = 256;
const CACHE_MAX_BYTES = 256 * 1024 * 1024;
// A fetch of blob values by key: at most this many keys, or this many bytes (unless one blob is larger), per statement.
const FETCH_CHUNK_KEYS = 256;
const FETCH_CHUNK_BYTES = 8 * 1024 * 1024;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const TODO_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const TODO_STATUSES = Object.freeze(['', 'pending', 'in_progress', 'completed', 'cancelled']);
const SUBAGENT_LINK_PREFIX = 'subagent-task-';
const SIDE_TEXT_FILES = Object.freeze(['grok-last-turn-summary', 'grok-session-tally', 'grok-session-model',
  'grok-session-effort', 'grok-last-active-at']);
// Session-folder entries seen on 2.0.9 that this reader deliberately does not decode (not reported).
const KNOWN_UNREAD_ENTRIES = Object.freeze(['meta.json', 'session.sqlite', 'session.sqlite-wal', 'session.sqlite-shm',
  'usage.json', 'grok-task-ends', 'subagents', 'grok-asked-model', 'grok-picked-mode', 'grok-started-run',
  'grok-sandbox-profile', 'grok-system-prompt', 'grok-title-refresh', 'memory-notice', ...SIDE_TEXT_FILES]);

const UTF8 = new TextDecoder('utf-8', { fatal: true });
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

// ---------------------------------------------------------------------------------------------- paths

function unifiedSessionsRoot(grokHome = getGrokHome()) {
  return path.join(grokHome, 'agent-host', 'sessions');
}

/** Path guard: a unified session dir must be exactly <grok home>/agent-host/sessions/<uuid>, a real directory. */
function assertUnifiedSessionDir(sessionDir, grokHome = getGrokHome()) {
  const raw = typeof sessionDir === 'string' ? sessionDir.trim() : '';
  if (!raw) throw new Error('Grok unified session dir is required');
  const resolved = path.resolve(raw);
  const rel = path.relative(path.resolve(unifiedSessionsRoot(grokHome)), resolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.includes(path.sep) || !UUID_RE.test(rel)) {
    throw new Error('Grok unified session dir must be <grok home>/agent-host/sessions/<session uuid>');
  }
  let st;
  try { st = fs.lstatSync(resolved); } catch { throw new Error('Grok unified session dir does not exist'); }
  if (!st.isDirectory()) throw new Error('Grok unified session dir must be a real directory');
  return resolved;
}

function unifiedSessionDirForId(sessionId, grokHome = getGrokHome()) {
  return typeof sessionId === 'string' && UUID_RE.test(sessionId) ? path.join(unifiedSessionsRoot(grokHome), sessionId) : '';
}

function lstatKind(p) {
  try {
    const st = fs.lstatSync(p);
    return st.isFile() ? 'file' : st.isDirectory() ? 'dir' : 'other';
  } catch {
    return null;
  }
}

/** A regular file (never a symlink), at most maxBytes: { ok, bytes } or { ok: false, reason }. */
function readRegularFile(file, maxBytes) {
  let st;
  try { st = fs.lstatSync(file); } catch { return { ok: false, reason: 'missing' }; }
  if (!st.isFile()) return { ok: false, reason: 'not-a-file' };
  if (st.size > maxBytes) return { ok: false, reason: 'too-large' };
  try {
    const bytes = fs.readFileSync(file);
    return bytes.length > maxBytes ? { ok: false, reason: 'too-large' } : { ok: true, bytes };
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
}

function readTextFile(file, maxBytes) {
  const r = readRegularFile(file, maxBytes);
  if (!r.ok) return r;
  try { return { ok: true, text: UTF8.decode(r.bytes) }; } catch { return { ok: false, reason: 'not-utf8' }; }
}

function parseJsonText(text) {
  try { return { ok: true, value: JSON.parse(text) }; } catch { return { ok: false }; }
}

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const finiteNumber = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const boundedString = (v, max = MAX_TEXT) => (typeof v === 'string' && v.length <= max ? v : undefined);

function metaShapeOk(meta, name) {
  return isPlainObject(meta)
    && typeof meta.schemaVersion === 'number' && Number.isFinite(meta.schemaVersion)
    && typeof meta.sessionId === 'string' && meta.sessionId === name
    && typeof meta.latestRootBlobIdHex === 'string' && HEX64_RE.test(meta.latestRootBlobIdHex);
}

/**
 * Shape detection, never a version check: true only when <dir>/meta.json parses with a numeric schemaVersion, a
 * string sessionId equal to the folder name and a 64-hex latestRootBlobIdHex, and <dir>/session.sqlite exists.
 */
function isUnifiedSessionDir(dir) {
  return readUnifiedMeta(dir) !== null;
}

/** The meta.json of a dir that passes the shape check, or null. */
function readUnifiedMeta(dir) {
  try {
    const resolved = path.resolve(String(dir));
    const meta = readTextFile(path.join(resolved, 'meta.json'), MAX_META_BYTES);
    if (!meta.ok) return null;
    const parsed = parseJsonText(meta.text);
    return parsed.ok && metaShapeOk(parsed.value, path.basename(resolved))
      && lstatKind(path.join(resolved, 'session.sqlite')) === 'file' ? parsed.value : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------- native read

function fileSignature(p) {
  try {
    const st = fs.lstatSync(p);
    return `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  } catch {
    return '-';
  }
}

function sqlQuote(text) {
  return `'${String(text).replace(/'/g, "''")}'`;
}

// Blobs are content-addressed (the key is sha256 of the bytes) and immutable: a Buffer is hashed once, and a cached
// verified blob is never read from the DB again.
const blobIds = new WeakMap();
function blobIdOf(bytes) {
  let id = blobIds.get(bytes);
  if (id === undefined) { id = sha256(bytes); blobIds.set(bytes, id); }
  return id;
}
/** True when `bytes` hashes to `id` (memoized per Buffer). */
function blobMatches(bytes, id) {
  return bytes instanceof Uint8Array && bytes.byteLength <= MAX_BLOB_BYTES && blobIdOf(bytes) === id;
}

/** One read-only statement through /usr/bin/sqlite3: { ok, rows } or { ok: false, reason, transient }. */
function runStoreSql(target, sql, { sqliteBin = SQLITE_BIN, maxBuffer }) {
  let out;
  try {
    out = execFileSync(sqliteBin, ['-readonly', '-json', target, sql], {
      timeout: 5000, maxBuffer, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
    });
  } catch (err) {
    if (err && err.code === 'ENOBUFS') return { ok: false, reason: 'too-large', transient: false };
    const stderr = String((err && (err.stderr || err.message)) || '');
    return { ok: false, reason: /no such table/i.test(stderr) ? 'no-tables' : 'sqlite-read-failed', transient: true };
  }
  let rows;
  try { rows = String(out || '').trim() ? JSON.parse(out) : []; } catch { return { ok: false, reason: 'sqlite-output-unparsable', transient: true }; }
  return Array.isArray(rows) ? { ok: true, rows } : { ok: false, reason: 'sqlite-output-unparsable', transient: true };
}

/**
 * Rows of ItemTable and cursorDiskKV, values as hex. Only agentKv:blob values are read from cursorDiskKV (other keys
 * are listed by name); a value over maxBlobBytes is listed as oversize instead of read, and a store whose blobs total
 * more than maxTotalBytes is refused (too-large) before any value is read.
 *
 * Incremental: the first statement (one read transaction) lists every key with its size and, when `known` blobs are
 * given (a previous whole read's, all verified), returns the values of rows newer than `afterRowid` only. A blob key
 * listed with no value in it and not in `known` (a cold read, a reused rowid) is then fetched by key in bounded
 * chunks. Content addressing makes the split safe: a key's bytes never change, and a key deleted between the two
 * statements is simply missing from this read (the decoder reports it; a missing root is a torn read).
 * `keys` limits the cursorDiskKV rows to those exact keys (one statement, values included).
 */
function readStoreRows(dbPath, { maxBlobBytes = MAX_BLOB_BYTES, maxTotalBytes = MAX_TOTAL_BYTES, sqliteBin = SQLITE_BIN,
  keys = null, withItems = true, known = null, afterRowid = null } = {}) {
  let target;
  try {
    target = agyDbReadTarget(dbPath, { immutable: true });
  } catch (err) {
    return { ok: false, reason: err && err.reason ? err.reason : 'unreadable', transient: !!(err && err.transient) };
  }
  const cap = Math.max(0, Math.floor(maxBlobBytes));
  const size = 'length(CAST(value AS BLOB))';
  const isBlobKey = `substr(key, 1, ${BLOB_PREFIX.length}) = ${sqlQuote(BLOB_PREFIX)}`;
  const targeted = Array.isArray(keys);
  const warm = !targeted && isPlainObject(known) && Number.isSafeInteger(afterRowid);
  // Values in the first statement: every listed blob (targeted keys), rows newer than the last read (warm), or none.
  const valueWhen = targeted ? '1' : warm ? `rowid > ${afterRowid}` : '0';
  const kvWhere = targeted ? ` WHERE key IN (${keys.map(sqlQuote).join(',') || "''"})` : '';
  const parts = [];
  if (withItems) parts.push(`SELECT 'i' AS t, NULL AS r, key AS k, typeof(value) AS y, ${size} AS n, CASE WHEN ${size} <= ${cap} THEN hex(value) END AS h FROM ItemTable`);
  parts.push(`SELECT 'k' AS t, rowid AS r, key AS k, typeof(value) AS y, ${size} AS n, CASE WHEN ${isBlobKey} AND ${size} <= ${cap} AND ${valueWhen} THEN hex(value) END AS h FROM cursorDiskKV${kvWhere}`);
  const maxBuffer = Math.floor(maxTotalBytes) * 2 + 4 * 1024 * 1024;
  const listed = runStoreSql(target, `${parts.join(' UNION ALL ')};`, { sqliteBin, maxBuffer });
  if (!listed.ok) return listed;
  const items = {};
  const blobs = {};
  const kvKeys = [];
  const oversize = [];
  const missing = [];
  let total = 0;
  let maxRowid = Number.isSafeInteger(afterRowid) ? afterRowid : 0;
  for (const row of listed.rows) {
    if (!row || typeof row.k !== 'string') continue;
    if (row.t === 'i') {
      if (row.y === 'null') continue;
      if (typeof row.h !== 'string') { oversize.push(`item:${row.k}`); continue; }
      try { items[row.k] = UTF8.decode(Buffer.from(row.h, 'hex')); } catch { oversize.push(`item:${row.k}`); }
      continue;
    }
    if (Number.isSafeInteger(row.r) && row.r > maxRowid) maxRowid = row.r;
    if (!row.k.startsWith(BLOB_PREFIX)) { kvKeys.push(row.k); continue; }
    const id = row.k.slice(BLOB_PREFIX.length);
    if (!HEX64_RE.test(id) || row.y === 'null') { kvKeys.push(row.k); continue; }
    const n = Number.isSafeInteger(row.n) ? row.n : Infinity;
    if (n > cap) { oversize.push(row.k); continue; }
    total += n;
    if (total > maxTotalBytes) return { ok: false, reason: 'too-large', transient: false };
    if (typeof row.h === 'string') blobs[id] = Buffer.from(row.h, 'hex');
    else if (known && known[id] instanceof Uint8Array) blobs[id] = known[id];
    else missing.push({ id, n });
  }
  // The values the first statement did not carry and no earlier read holds, by key, in chunks of bounded size.
  for (let i = 0; i < missing.length;) {
    const chunk = [];
    let bytes = 0;
    while (i < missing.length && chunk.length < FETCH_CHUNK_KEYS && (!chunk.length || bytes + missing[i].n <= FETCH_CHUNK_BYTES)) {
      bytes += missing[i].n;
      chunk.push(missing[i++].id);
    }
    const fetched = runStoreSql(target, `SELECT key AS k, hex(value) AS h FROM cursorDiskKV WHERE key IN (${chunk.map((id) => sqlQuote(BLOB_PREFIX + id)).join(',')});`,
      { sqliteBin, maxBuffer: bytes * 2 + 4 * 1024 * 1024 });
    if (!fetched.ok) return fetched;
    for (const row of fetched.rows) {
      if (row && typeof row.k === 'string' && typeof row.h === 'string' && row.k.startsWith(BLOB_PREFIX)) blobs[row.k.slice(BLOB_PREFIX.length)] = Buffer.from(row.h, 'hex');
    }
  }
  return { ok: true, items, blobs, kv_keys: kvKeys, oversize, max_rowid: maxRowid, total_bytes: total };
}

/** The process-wide snapshot cache the tracker's source and the feed share by default (bounded in cacheSet). */
const SHARED_SNAPSHOT_CACHE = new Map();
function sharedSnapshotCache() {
  return SHARED_SNAPSHOT_CACHE;
}

/** Least-recently-used by session folder, bounded by session count and by the blob bytes held. */
function cacheSet(cache, key, entry, { maxSessions = CACHE_MAX_SESSIONS, maxBytes = CACHE_MAX_BYTES } = {}) {
  cache.delete(key);
  cache.set(key, entry);
  let bytes = 0;
  for (const e of cache.values()) bytes += (e && e.bytes) || 0;
  for (const [k, e] of cache) {
    if (cache.size <= maxSessions && bytes <= maxBytes) break;
    if (k === key) continue;
    cache.delete(k);
    bytes -= (e && e.bytes) || 0;
  }
}

function readSideFiles(dir) {
  const side = {};
  const usage = readTextFile(path.join(dir, 'usage.json'), MAX_SIDE_BYTES);
  if (usage.ok) side['usage.json'] = usage.text;
  for (const name of SIDE_TEXT_FILES) {
    const r = readTextFile(path.join(dir, name), MAX_SIDE_BYTES);
    if (r.ok) side[name] = r.text;
  }
  const endsDir = path.join(dir, 'grok-task-ends');
  if (lstatKind(endsDir) === 'dir') {
    const ends = {};
    let names = [];
    try { names = fs.readdirSync(endsDir); } catch { names = []; }
    for (const name of names.slice(0, MAX_TASK_END_FILES)) {
      const p = path.join(endsDir, name);
      const kind = lstatKind(p);
      if (kind !== 'file') { ends[name] = { kind: kind || 'missing' }; continue; }
      const r = readTextFile(p, 64 * 1024);
      ends[name] = r.ok ? r.text : { kind: 'unreadable' };
    }
    side.task_ends = ends;
  }
  let entries = [];
  try { entries = fs.readdirSync(dir).sort(); } catch { entries = []; }
  return { side, entries };
}

/**
 * Read one session into a plain snapshot { session_id, meta, items, blobs: {hex: Buffer}, kv_keys, oversize,
 * side, side_entries } (decodeUnifiedSnapshot takes it, or the same shape from a recording). Returns { ok: true,
 * snapshot } or { ok: false, reason, transient }. options.cache (a Map: the caller's, or sharedSnapshotCache())
 * keeps the DB part of a verified read until meta.json, session.sqlite or its -wal changes, and its verified blobs
 * for the next read, which then reads only rows it does not hold (readStoreRows); a torn or failed read is never
 * cached. The cache is bounded (cacheSet; options.cacheMaxSessions / cacheMaxBytes).
 */
function readUnifiedSessionSnapshot(sessionDir, options = {}) {
  const grokHome = options.grokHome || getGrokHome();
  let dir;
  try { dir = assertUnifiedSessionDir(sessionDir, grokHome); } catch (err) { return { ok: false, reason: 'path-refused', detail: err.message, transient: false }; }
  const sessionId = path.basename(dir);
  const dbPath = path.join(dir, 'session.sqlite');
  const signature = [path.join(dir, 'meta.json'), dbPath, `${dbPath}-wal`].map(fileSignature).join('|');
  const metaRead = readTextFile(path.join(dir, 'meta.json'), MAX_META_BYTES);
  const metaParsed = metaRead.ok ? parseJsonText(metaRead.text) : { ok: false };
  if (!metaParsed.ok || !metaShapeOk(metaParsed.value, sessionId) || lstatKind(dbPath) !== 'file') {
    return { ok: false, reason: 'not-unified-session', transient: metaRead.ok && !metaParsed.ok };
  }
  const meta = metaParsed.value;
  const cache = options.cache instanceof Map ? options.cache : null;
  const entry = cache ? cache.get(dir) : null;
  let db = entry && entry.signature === signature ? entry.db : null;
  if (db) { cache.delete(dir); cache.set(dir, entry); } // most recently used
  if (!db) {
    const rows = readStoreRows(dbPath, { ...options, keys: null, withItems: true,
      known: entry ? entry.verified : null, afterRowid: entry ? entry.max_rowid : null });
    if (!rows.ok) return { ok: false, reason: rows.reason, transient: rows.transient };
    db = { meta, items: rows.items, blobs: rows.blobs, kv_keys: rows.kv_keys, oversize: rows.oversize };
    const root = db.blobs[meta.latestRootBlobIdHex];
    if (!root) return { ok: false, reason: 'root-missing', torn: true, transient: true };
    if (!blobMatches(root, meta.latestRootBlobIdHex)) return { ok: false, reason: 'torn-root', torn: true, transient: true };
    if (cache) {
      // Only blobs that hash to their key are kept for later reads (a mismatch is read again, and reported again).
      let verified = db.blobs;
      let bytes = 0;
      for (const [id, b] of Object.entries(db.blobs)) {
        if (blobMatches(b, id)) bytes += b.byteLength;
        else if (verified === db.blobs) verified = Object.fromEntries(Object.entries(db.blobs).filter(([k, v]) => blobMatches(v, k)));
      }
      cacheSet(cache, dir, { signature, db, verified, max_rowid: rows.max_rowid, bytes },
        { maxSessions: options.cacheMaxSessions, maxBytes: options.cacheMaxBytes });
    }
  }
  const { side, entries } = readSideFiles(dir);
  return { ok: true, snapshot: { session_id: sessionId, ...db, side, side_entries: entries } };
}

// ---------------------------------------------------------------------------------------------- protobuf

/** Bounded protobuf wire decoder (the archived Cursor decoder's rules): Map field -> [{ type, value }]. */
function wire(input) {
  if (!(input instanceof Uint8Array) || input.byteLength > MAX_BLOB_BYTES) throw new Error('Invalid bounded native blob');
  const b = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  const out = new Map();
  let p = 0;
  let count = 0;
  const vint = () => {
    let n = 0n;
    for (let i = 0; i < 10; i++) {
      if (p >= b.length) throw new Error('Truncated varint');
      const x = b[p++];
      if (i === 9 && x > 1) throw new Error('Varint overflow');
      n |= BigInt(x & 127) << BigInt(7 * i);
      if (!(x & 128)) return n;
    }
    throw new Error('Varint overflow');
  };
  while (p < b.length) {
    if (++count > MAX_FIELDS) throw new Error('Too many fields');
    const tag = vint();
    const no = Number(tag >> 3n);
    const type = Number(tag & 7n);
    if (no < 1 || no > 0x1fffffff) throw new Error('Invalid field');
    let value;
    if (type === 0) value = vint();
    else if (type === 1 || type === 2 || type === 5) {
      const size = type === 2 ? Number(vint()) : type === 1 ? 8 : 4;
      if (!Number.isSafeInteger(size) || size < 0 || p + size > b.length) throw new Error('Truncated field');
      value = b.subarray(p, p + size);
      p += size;
    } else throw new Error('Unknown wire type');
    const rows = out.get(no) || [];
    rows.push({ type, value });
    out.set(no, rows);
  }
  return out;
}

function tryWire(bytes) {
  try { return wire(bytes); } catch { return null; }
}

function one(m, n, type) {
  const rows = m && m.get(n);
  return rows && rows.length === 1 && rows[0].type === type ? rows[0].value : undefined;
}

function num(m, n) {
  const v = one(m, n, 0);
  return typeof v === 'bigint' && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : undefined;
}

function decodeText(bytes, max = MAX_TEXT) {
  if (!(bytes instanceof Uint8Array) || bytes.length > max) return undefined;
  try { return UTF8.decode(bytes); } catch { return undefined; }
}

function str(m, n, max = MAX_TEXT) {
  return decodeText(one(m, n, 2), max);
}

function strs(m, n, max = MAX_TEXT) {
  return ((m && m.get(n)) || []).filter((r) => r.type === 2).map((r) => decodeText(r.value, max)).filter((s) => s !== undefined);
}

function sub(m, n) {
  const v = one(m, n, 2);
  return v === undefined ? undefined : tryWire(v) || undefined;
}

function subs(m, n) {
  return ((m && m.get(n)) || []).filter((r) => r.type === 2).map((r) => tryWire(r.value)).filter(Boolean);
}

const isToolCallId = (s) => typeof s === 'string' && s.length > 0 && s.length <= MAX_ID && !/[\0\r]/.test(s);

// ---------------------------------------------------------------------------------------------- decode

const KNOWN = Object.freeze({
  root: new Set([1, 3, 4, 5, 8, 9, 16, 27, 38, 52, 1000]),
  'root.5': new Set([1, 2, 3]),
  'root.52': new Set([1, 2, 3, 4, 6, 1000, 1001]),
  'root.16': new Set([1, 2]),
  'root.16.2': new Set([2, 5]),
  'root.1000': new Set([1, 2]),
  'root.1000.2': new Set([4, 5, 6]),
  turn: new Set([1, 2, 3, 9, 10, 17, 1000]),
  'turn.outer': new Set([1]),
  'turn.17': new Set([1, 2, 3, 4, 6, 1000, 1001]),
  'turn.1000': new Set([1, 2, 3, 5, 6]),
  'turn.1000.3': new Set([1, 2, 3, 4, 5, 6]),
  'turn.1000.5': new Set([1, 2, 3, 4, 5, 9, 1003]),
  'turn.1000.5.4': new Set([1, 2, 3, 5, 7, 8]),
  'turn.1000.6': new Set([1, 2]),
  usernode: new Set([1, 2, 25, 1003]),
  step: new Set([1, 2, 3]),
  'step.text': new Set([1, 2, 3, 1000, 1001]),
  'step.thinking': new Set([1, 2, 3, 4, 1000, 1001]),
  todo: new Set([1, 2, 3, 4, 5]),
});
const STEP_TOOL_FIXED = new Set([57, 59, 60, 1005, 1006]);
const MESSAGE_ROLES = new Set(['system', 'user', 'assistant', 'tool']);
const MESSAGE_PARTS = new Set(['text', 'reasoning', 'tool-call', 'tool-result']);
const USAGE_TOKEN_KEYS = Object.freeze(['inputTokens', 'outputTokens', 'cachedReadTokens', 'cacheCreationTokens',
  'reasoningTokens', 'totalTokens', 'modelCalls', 'turnCount']);

function createContext(snapshot) {
  const unrecognized = new Set();
  const verified = new Map();
  const blobs = isPlainObject(snapshot.blobs) ? snapshot.blobs : {};
  return {
    note(what) { unrecognized.add(what); },
    unknownFields(kind, m) {
      if (!m) return;
      for (const k of m.keys()) if (!KNOWN[kind].has(k)) unrecognized.add(`${kind}.${k}`);
    },
    // A blob is used only when present and content-addressed correctly (sha256(bytes) === its id).
    blob(id) {
      if (!HEX64_RE.test(id || '')) return null;
      if (verified.has(id)) return verified.get(id);
      const bytes = blobs[id];
      let ok = null;
      if (bytes instanceof Uint8Array && bytes.byteLength <= MAX_BLOB_BYTES) {
        if (blobIdOf(bytes) === id) ok = bytes;
        else unrecognized.add('blob.sha-mismatch');
      }
      verified.set(id, ok);
      return ok;
    },
    refs(m, n, kind) {
      const rows = (m && m.get(n)) || [];
      if (rows.length > MAX_REFS) { unrecognized.add(`${kind}.too-many-refs`); return []; }
      const out = [];
      for (const r of rows) {
        if (r.type === 2 && r.value.length === 32) out.push(r.value.toString('hex'));
        else unrecognized.add(`${kind}.bad-ref`);
      }
      return out;
    },
    list() { return [...unrecognized].sort(); },
  };
}

function parseJsonBlob(ctx, bytes, kind) {
  const text = decodeText(bytes, MAX_BLOB_BYTES);
  if (text === undefined || text[0] !== '{') { ctx.note(`${kind}.not-json`); return null; }
  try {
    const v = JSON.parse(text);
    if (isPlainObject(v)) return v;
  } catch { /* reported below */ }
  ctx.note(`${kind}.not-json`);
  return null;
}

function textOfParts(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return undefined;
  const texts = content.filter((c) => isPlainObject(c) && c.type === 'text' && typeof c.text === 'string').map((c) => c.text);
  return texts.length ? texts.join('') : undefined;
}

function toolResultStatus(ctx, message) {
  const high = message && message.providerOptions && message.providerOptions.cursor
    && message.providerOptions.cursor.highLevelToolCallResult;
  if (!isPlainObject(high)) { ctx.note('tool-result.no-high-level-result'); return { status: null }; }
  // Read results carry `output`, every other observed tool `outputDigest`; both hold { success: ... }.
  const digest = isPlainObject(high.outputDigest) ? high.outputDigest : isPlainObject(high.output) ? high.output : null;
  const success = digest && Object.prototype.hasOwnProperty.call(digest, 'success');
  let status = null;
  if (high.isError === true) status = 'error';
  else if (high.isError === false && success) status = 'success';
  else ctx.note(`tool-result.status:${digest ? Object.keys(digest).sort().join(',') : 'none'}`);
  const out = { status };
  if (digest && digest.isBackground === true) out.is_background = true;
  if (digest && isPlainObject(digest.success) && Number.isSafeInteger(digest.success.shellId)) out.shell_id = digest.success.shellId;
  if (digest && isPlainObject(digest.success) && Number.isSafeInteger(digest.success.pid) && digest.success.pid > 0) out.pid = digest.success.pid;
  return out;
}

function toolCallFromPart(part, extra) {
  if (!isToolCallId(part.toolCallId) || typeof part.toolName !== 'string') return null;
  const call = { tool_call_id: part.toolCallId, tool_name: part.toolName, args: isPlainObject(part.args) ? part.args : null, ...extra };
  if (call.args && typeof call.args.toolName === 'string' && typeof call.args.namespace === 'string') call.dynamic_tool_name = call.args.toolName;
  return call;
}

function decodeMessages(ctx, root) {
  const messages = [];
  for (const id of ctx.refs(root, 1, 'root.1')) {
    const bytes = ctx.blob(id);
    if (!bytes) { ctx.note('root.1.missing-blob'); messages.push(null); continue; }
    messages.push(parseJsonBlob(ctx, bytes, 'message'));
  }
  const calls = [];
  const byId = new Map();
  const results = new Map();
  messages.forEach((m, index) => {
    if (!m) return;
    if (!MESSAGE_ROLES.has(m.role)) ctx.note(`message.role:${String(m.role).slice(0, 40)}`);
    if (!Array.isArray(m.content)) return;
    for (const part of m.content) {
      if (!isPlainObject(part)) continue;
      if (!MESSAGE_PARTS.has(part.type)) ctx.note(`message.part:${String(part.type).slice(0, 40)}`);
      if (m.role === 'assistant' && part.type === 'tool-call') {
        const call = toolCallFromPart(part, { message_index: index });
        if (!call) { ctx.note('message.tool-call.invalid'); continue; }
        if (byId.has(call.tool_call_id)) { ctx.note('message.tool-call.duplicate-id'); continue; }
        byId.set(call.tool_call_id, call);
        calls.push(call);
      } else if (m.role === 'tool' && part.type === 'tool-result') {
        if (!isToolCallId(part.toolCallId)) { ctx.note('message.tool-result.invalid'); continue; }
        results.set(part.toolCallId, toolResultStatus(ctx, m));
      }
    }
  });
  return { messages, calls, byId, results };
}

// Root 4's providerOptions.cursor keys this reader recognizes but does not serve: the message id again, and the
// per-call execution contracts (keyed by each pending call's id, the value naming the same toolCallId: checked by
// shape, its contents unused).
const ROOT4_CURSOR_KNOWN_UNUSED = Object.freeze(['modelProviderMessageId', 'pendingToolExecutionContracts']);
const isEpochMs = (v) => Number.isSafeInteger(v) && v >= 1e12 && v < 1e13; // 13 digits

function decodeInProgress(ctx, root) {
  const text = str(root, 4, MAX_BLOB_BYTES);
  if (text === undefined) {
    if (root.has(4)) ctx.note('root.4.invalid');
    return null;
  }
  let m;
  try { m = JSON.parse(text); } catch { m = null; }
  if (!isPlainObject(m)) { ctx.note('root.4.not-json'); return null; }
  const calls = [];
  if (Array.isArray(m.content)) {
    for (const part of m.content) {
      if (isPlainObject(part) && part.type === 'tool-call') {
        const call = toolCallFromPart(part, { in_progress: true });
        if (call) calls.push(call);
        else ctx.note('root.4.tool-call.invalid');
      }
    }
  }
  // The pending call's own clock: providerOptions.cursor.pendingToolCallStartedAtMs (13-digit ms). In all 72 captured
  // snapshots that had root 4 it was present and 1.1 to 16.7 s after its turn's start, with the store's last write 1-2
  // ms after it: root 4 is written when the call starts.
  let pendingStartedMs = null;
  const po = isPlainObject(m.providerOptions) ? m.providerOptions : null;
  if (m.providerOptions !== undefined && !po) ctx.note('root.4.providerOptions.shape');
  for (const key of po ? Object.keys(po) : []) if (key !== 'cursor') ctx.note(`root.4.providerOptions.${key.slice(0, 40)}`);
  const cursor = po && isPlainObject(po.cursor) ? po.cursor : null;
  if (po && po.cursor !== undefined && !cursor) ctx.note('root.4.cursor.shape');
  for (const [key, value] of cursor ? Object.entries(cursor) : []) {
    if (key === 'pendingToolCallStartedAtMs') {
      if (isEpochMs(value)) pendingStartedMs = value;
      else ctx.note('root.4.cursor.pendingToolCallStartedAtMs.invalid');
    } else if (key === 'pendingToolExecutionContracts') {
      const ids = new Set(calls.map((c) => c.tool_call_id));
      const ok = isPlainObject(value) && Object.entries(value).every(([id, c]) => isToolCallId(id) && ids.has(id)
        && isPlainObject(c) && c.toolCallId === id);
      if (!ok) ctx.note('root.4.cursor.pendingToolExecutionContracts.shape');
    } else if (!ROOT4_CURSOR_KNOWN_UNUSED.includes(key)) ctx.note(`root.4.cursor.${key.slice(0, 40)}`);
  }
  return { role: typeof m.role === 'string' ? m.role : null, message_id: typeof m.id === 'string' ? m.id : null,
    text: textOfParts(m.content) ?? null, tool_calls: calls, pending_started_ms: pendingStartedMs };
}

function decodeTodo(ctx, bytes) {
  const m = tryWire(bytes);
  if (!m) { ctx.note('todo.undecodable'); return null; }
  ctx.unknownFields('todo', m);
  const id = str(m, 1, 200);
  const content = str(m, 2, 4000);
  const status = num(m, 3);
  if (!TODO_ID_RE.test(id || '') || typeof content !== 'string' || ![1, 2, 3, 4].includes(status)) {
    ctx.note(`todo.invalid${status !== undefined && ![1, 2, 3, 4].includes(status) ? `:status=${status}` : ''}`);
    return null;
  }
  const todo = { id, content, status: TODO_STATUSES[status] };
  if (num(m, 4) !== undefined) todo.created_ms = num(m, 4);
  if (num(m, 5) !== undefined) todo.updated_ms = num(m, 5);
  return todo;
}

function decodeStep(ctx, bytes, acc) {
  const m = tryWire(bytes);
  if (!m) { ctx.note('step.undecodable'); acc.other++; return; }
  ctx.unknownFields('step', m);
  const kinds = [1, 2, 3].filter((k) => m.has(k));
  if (kinds.length !== 1) { ctx.note('step.ambiguous'); acc.other++; return; }
  const body = sub(m, kinds[0]);
  if (!body) { ctx.note('step.body-undecodable'); acc.other++; return; }
  if (kinds[0] === 1) {
    ctx.unknownFields('step.text', body);
    acc.text++;
    const text = str(body, 1);
    if (typeof text === 'string') acc.texts.push(text);
  } else if (kinds[0] === 3) {
    ctx.unknownFields('step.thinking', body);
    acc.thinking++;
    const text = str(body, 1);
    if (typeof text === 'string') acc.reasoning.push({ text, ...(num(body, 2) !== undefined ? { duration_ms: num(body, 2) } : {}) });
  } else {
    acc.tool_calls++;
    const id = str(body, 57, MAX_ID);
    const payload = [...body.keys()].filter((k) => !STEP_TOOL_FIXED.has(k));
    if (!isToolCallId(id)) { ctx.note('step.tool.no-id'); return; }
    acc.tool_call_ids.push(id);
    acc.tool_steps.push({ tool_call_id: id, started_ms: num(body, 59) ?? null, ended_ms: num(body, 60) ?? null,
      payload_field: payload.length === 1 ? payload[0] : null });
    if (payload.length !== 1) ctx.note('step.tool.payload-ambiguous');
  }
}

function paramsOf(list) {
  const params = {};
  for (const p of list) {
    const id = str(p, 1, 200);
    const value = str(p, 2, 200);
    if (typeof id === 'string' && typeof value === 'string') params[id] = value;
  }
  return params;
}

// A cancel record's reason opens with the vendor's error code in brackets ("[resource_exhausted] Error", d3r4).
const STOP_REASON_CODE_RE = /^\[([a-z_]{1,64})\]/;
// The cancel record's status on a turn the vendor stopped (d3r4); a user's cancel writes 2.
const VENDOR_STOP_STATUS = 3;

/**
 * The reason a vendor stated for stopping a turn (see the header), from the cancel record's own fields: its status, its
 * reason's error code and the error detail's title. Null for a user's cancel ("cancelled from grok TUI", status 2) and
 * any other code. A resource_exhausted record that is not the known stop (status 3, title "High Load") states none and
 * is reported: a code is served only for a stop a captured record shows.
 */
function stopReasonOf(ctx, status, reason, detail) {
  const code = typeof reason === 'string' ? STOP_REASON_CODE_RE.exec(reason) : null;
  if (!code || code[1] !== 'resource_exhausted') return null;
  if (status !== VENDOR_STOP_STATUS) { ctx.note('turn.1000.5.status-unrecognized'); return null; }
  const title = detail ? str(detail, 2, 200) : undefined;
  if (typeof title === 'string' && title.trim().toLowerCase() === 'high load') return TURN_STOP_HIGH_DEMAND;
  ctx.note('turn.1000.5.4.title-unrecognized');
  return null;
}

/** The same keys as a decoded turn, all unset: its blob is missing or does not decode. */
function unreadableTurn() {
  return { request_id: null, user_message_id: null, status: 'unknown', started_ms: null, ended_ms: null, model: null, effort: null,
    prompt: null, prompt_source: null, steps: { thinking: 0, text: 0, tool_calls: 0, other: 0, tool_call_ids: [] }, tool_steps: [],
    assistant_texts: [], reasoning: [], final_text: null, unreadable: true };
}

function decodeTurn(ctx, id, { isLatest, generation, messagesByRequest }) {
  const bytes = ctx.blob(id);
  if (!bytes) { ctx.note('turn.missing-blob'); return unreadableTurn(); }
  const outer = tryWire(bytes);
  const inner = outer && sub(outer, 1);
  if (!inner) { ctx.note('turn.undecodable'); return unreadableTurn(); }
  ctx.unknownFields('turn.outer', outer);
  ctx.unknownFields('turn', inner);
  const requestId = str(inner, 3, MAX_ID) ?? null;
  const t17 = sub(inner, 17);
  const md = sub(inner, 1000);
  const t5 = md ? sub(md, 5) : undefined;
  const t5Detail = t5 ? sub(t5, 4) : undefined;
  if (t17) ctx.unknownFields('turn.17', t17);
  if (md) ctx.unknownFields('turn.1000', md);
  if (t5) ctx.unknownFields('turn.1000.5', t5);
  if (t5Detail) ctx.unknownFields('turn.1000.5.4', t5Detail);
  if (inner.has(17) && !t17) ctx.note('turn.17.undecodable');
  if (t5 && t5.has(4) && !t5Detail) ctx.note('turn.1000.5.4.undecodable');

  // Status (see the header): 17 status 2 decides done; a complete 1000.5 cancel record (status, reason, end) decides
  // cancelled, with no 17 (TUI) or beside a 17 of status 4 (ACP session/cancel). A turn with no 1000 block (a wake turn
  // or a sub-agent's turn) can hold no 1000.5: there a 17 of status 4 with its end and 17.6 = 1 decides cancelled.
  const status17 = t17 ? num(t17, 2) : undefined;
  const end17 = t17 ? num(t17, 4) : undefined;
  const reason = t5 ? str(t5, 3, 4096) : undefined;
  const t5Status = t5 ? num(t5, 2) : undefined;
  const t5End = t5 ? num(t5, 9) : undefined;
  const cancelRecord = typeof reason === 'string' && reason.length > 0 && t5Status !== undefined && t5End !== undefined;
  const bareCancel = !inner.has(1000) && status17 === 4 && end17 !== undefined && num(t17, 6) === 1;
  let status = 'unknown';
  if (t17) {
    if (status17 === 2 && end17 !== undefined && !reason) status = 'done';
    else if (status17 === 2 && end17 !== undefined) ctx.note('turn.17-with-1000.5-reason');
    else if (status17 === 4 && (cancelRecord || bareCancel)) status = 'cancelled';
    else ctx.note(`turn.17.status=${status17 === undefined ? 'none' : status17}${end17 === undefined ? '-no-end' : ''}`);
  } else if (t5) {
    if (cancelRecord) status = 'cancelled';
    else ctx.note('turn.1000.5-without-17-or-reason');
  } else if (isLatest) {
    status = 'running';
  }

  const turn = { request_id: requestId, user_message_id: str(inner, 10, MAX_ID) ?? null, status };
  if (status === 'cancelled') {
    // A bare cancel (no 1000 block) writes no reason and no terminal code: none is served.
    turn.reason = cancelRecord ? reason : null;
    turn.terminal_status_code = cancelRecord ? t5Status : null;
    turn.stop_reason = cancelRecord ? stopReasonOf(ctx, t5Status, reason, t5Detail) : null;
  }
  const genMatches = generation && generation.request_id && generation.request_id === requestId;
  turn.started_ms = (t17 && num(t17, 3)) ?? (genMatches ? generation.started_ms : undefined) ?? null;
  turn.ended_ms = status === 'done' ? end17 : status === 'cancelled' ? (cancelRecord ? t5End : end17) : null;
  if (md) {
    turn.model = str(md, 2, 200) ?? null;
    const params = paramsOf(subs(md, 6));
    turn.effort = params.effort ?? null;
    for (const p of subs(md, 6)) ctx.unknownFields('turn.1000.6', p);
    const tk = sub(md, 3);
    if (tk) {
      ctx.unknownFields('turn.1000.3', tk);
      turn.tokens = { input: num(tk, 1) ?? null, output: num(tk, 2) ?? null, cache_read: num(tk, 3) ?? null,
        cache_write: num(tk, 4) ?? null, reasoning: num(tk, 5) ?? null };
    }
  } else {
    turn.model = null;
    turn.effort = null;
  }

  // The user's own text: user node field 1; else the JSON user message that names this request id.
  const userRefs = ctx.refs(inner, 1, 'turn.1');
  const userNode = userRefs.length === 1 ? tryWire(ctx.blob(userRefs[0]) || Buffer.alloc(0)) : null;
  if (userRefs.length === 1 && !ctx.blob(userRefs[0])) ctx.note('turn.user-node-missing');
  if (userNode && userNode.size) {
    ctx.unknownFields('usernode', userNode);
    const text = str(userNode, 1);
    if (typeof text === 'string') { turn.prompt = text; turn.prompt_source = 'user-node'; }
    if (num(userNode, 25) !== undefined) turn.user_message_ms = num(userNode, 25);
    const nodeMessageId = str(userNode, 2, MAX_ID);
    if (nodeMessageId && turn.user_message_id && nodeMessageId !== turn.user_message_id) ctx.note('usernode.message-id-differs');
  }
  if (turn.prompt === undefined && requestId && messagesByRequest.has(requestId)) {
    const text = textOfParts(messagesByRequest.get(requestId).content);
    if (typeof text === 'string') { turn.prompt = text; turn.prompt_source = 'message'; }
  }
  if (turn.prompt === undefined) { turn.prompt = null; turn.prompt_source = null; }

  const acc = { thinking: 0, text: 0, tool_calls: 0, other: 0, tool_call_ids: [], tool_steps: [], texts: [], reasoning: [] };
  for (const stepId of ctx.refs(inner, 2, 'turn.2')) {
    const stepBytes = ctx.blob(stepId);
    if (!stepBytes) { ctx.note('turn.step-missing'); acc.other++; continue; }
    decodeStep(ctx, stepBytes, acc);
  }
  turn.steps = { thinking: acc.thinking, text: acc.text, tool_calls: acc.tool_calls, other: acc.other, tool_call_ids: acc.tool_call_ids };
  turn.tool_steps = acc.tool_steps;
  turn.assistant_texts = acc.texts;
  turn.reasoning = acc.reasoning;
  turn.final_text = acc.texts.length ? acc.texts[acc.texts.length - 1] : null;
  return turn;
}

function decodeUsage(ctx, text, sessionId) {
  const parsed = parseJsonText(text);
  if (!parsed.ok || !isPlainObject(parsed.value)) { ctx.note('side:usage.json.unparsable'); return null; }
  const u = parsed.value;
  if (u.sessionId !== sessionId) { ctx.note('side:usage.json.session-mismatch'); return null; }
  for (const k of Object.keys(u)) if (!['sessionId', 'updatedAt', 'session', 'turns'].includes(k)) ctx.note(`side:usage.json.${k}`);
  const tokens = (o) => {
    const out = {};
    for (const k of USAGE_TOKEN_KEYS) if (finiteNumber(o[k]) !== undefined) out[k] = o[k];
    if (typeof o.primaryModelId === 'string') out.primaryModelId = o.primaryModelId;
    return out;
  };
  const turns = [];
  for (const t of Array.isArray(u.turns) ? u.turns : []) {
    if (!isPlainObject(t) || typeof t.turnId !== 'string') { ctx.note('side:usage.json.turn-invalid'); continue; }
    const row = { turn_number: finiteNumber(t.turnNumber) ?? null, turn_id: t.turnId, ended_at: boundedString(t.endedAt, 64) ?? null, ...tokens(t) };
    // Sub-agent usage rolled into the parent: turnId "usage:<child session id>:<n>:<n>:<ms>".
    const child = /^usage:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):/.exec(t.turnId);
    if (child) row.child_session_id = child[1];
    turns.push(row);
  }
  return { updated_at: boundedString(u.updatedAt, 64) ?? null, session: isPlainObject(u.session) ? tokens(u.session) : null, turns };
}

function decodeSide(ctx, snapshot, sessionId) {
  const side = isPlainObject(snapshot.side) ? snapshot.side : {};
  const out = { usage: null, task_ends: [], tally: null, last_turn_summary: null, session_model: null, session_effort: null, last_active_ms: null };
  if (typeof side['usage.json'] === 'string') out.usage = decodeUsage(ctx, side['usage.json'], sessionId);
  if (typeof side['grok-session-tally'] === 'string') {
    const t = parseJsonText(side['grok-session-tally']);
    if (t.ok && isPlainObject(t.value)) {
      out.tally = {};
      for (const [k, v] of Object.entries(t.value)) {
        if ((k === 'toolCalls' || k === 'compactions') && finiteNumber(v) !== undefined) out.tally[k] = v;
        else ctx.note(`side:grok-session-tally.${k}`);
      }
    } else ctx.note('side:grok-session-tally.unparsable');
  }
  if (typeof side['grok-last-turn-summary'] === 'string') out.last_turn_summary = side['grok-last-turn-summary'].slice(0, 4096);
  if (typeof side['grok-session-model'] === 'string') out.session_model = side['grok-session-model'].trim() || null;
  if (typeof side['grok-session-effort'] === 'string') {
    const lines = side['grok-session-effort'].split('\n').map((s) => s.trim()).filter(Boolean);
    if (lines.length === 2) out.session_effort = { model: lines[0], effort: lines[1] };
    else ctx.note('side:grok-session-effort.shape');
  }
  if (typeof side['grok-last-active-at'] === 'string') {
    const ms = Date.parse(side['grok-last-active-at'].trim());
    if (Number.isFinite(ms)) out.last_active_ms = ms;
    else ctx.note('side:grok-last-active-at.unparsable');
  }
  if (isPlainObject(side.task_ends)) {
    for (const [name, body] of Object.entries(side.task_ends)) {
      if (typeof body !== 'string' || !name.endsWith('.json')) { ctx.note('side:grok-task-ends.entry-shape'); continue; }
      const toolCallId = name.slice(0, -5);
      const parsed = parseJsonText(body);
      if (!isToolCallId(toolCallId) || !parsed.ok || !isPlainObject(parsed.value)) { ctx.note('side:grok-task-ends.unparsable'); continue; }
      const end = { tool_call_id: toolCallId };
      for (const [k, v] of Object.entries(parsed.value)) {
        if (['tool_calls', 'turns', 'duration_ms'].includes(k) && finiteNumber(v) !== undefined) end[k] = v;
        else ctx.note(`side:grok-task-ends.${k}`);
      }
      out.task_ends.push(end);
    }
    out.task_ends.sort((a, b) => (a.tool_call_id < b.tool_call_id ? -1 : 1));
  }
  for (const name of Array.isArray(snapshot.side_entries) ? snapshot.side_entries : []) {
    if (typeof name !== 'string' || KNOWN_UNREAD_ENTRIES.includes(name) || name.endsWith('.lock') || /\.tmp$/.test(name)) continue;
    ctx.note(`side-entry:${name.slice(0, 80)}`);
  }
  return out;
}

function parseItemJson(ctx, items, key) {
  if (typeof items[key] !== 'string') return null;
  const parsed = parseJsonText(items[key]);
  if (parsed.ok && isPlainObject(parsed.value)) return parsed.value;
  ctx.note(`item:${key}.unparsable`);
  return null;
}

/**
 * Pure decode of a snapshot (readUnifiedSessionSnapshot output, or recorded bytes in the same shape). No I/O.
 * Returns { ok: false, reason, torn? } when the root is missing or does not hash to meta's latestRootBlobIdHex;
 * otherwise { ok: true, session_id, ..., unrecognized: [...] } (see the header for field meanings).
 */
function decodeUnifiedSnapshot(snapshot) {
  if (!isPlainObject(snapshot)) return { ok: false, reason: 'no-snapshot' };
  const meta = snapshot.meta;
  const sessionId = typeof snapshot.session_id === 'string' ? snapshot.session_id : meta && meta.sessionId;
  if (!metaShapeOk(meta, sessionId)) return { ok: false, reason: 'bad-meta' };
  const rootId = meta.latestRootBlobIdHex;
  const rawRoot = isPlainObject(snapshot.blobs) ? snapshot.blobs[rootId] : undefined;
  if (!(rawRoot instanceof Uint8Array)) return { ok: false, reason: 'root-missing', torn: true };
  if (blobIdOf(rawRoot) !== rootId) return { ok: false, reason: 'torn-root', torn: true };
  const root = tryWire(rawRoot);
  if (!root) return { ok: false, reason: 'root-undecodable' };
  const ctx = createContext(snapshot);
  ctx.unknownFields('root', root);
  const items = isPlainObject(snapshot.items) ? snapshot.items : {};

  // Session facts from meta.json and ItemTable.
  const listing = parseItemJson(ctx, items, 'agentHost:listingProjection');
  const turnModel = parseItemJson(ctx, items, 'agentHost:turnModel');
  const manifest = parseItemJson(ctx, items, 'agentHost:sessionManifest');
  for (const key of Object.keys(items)) {
    if (!['agentHost:sessionManifest', 'agentHost:owningClientInstanceId', 'agentHost:turnModel', 'agentHost:listingProjection'].includes(key)) {
      ctx.note(`item:${key.replace(/:[^:]*$/, ':*')}`);
    }
  }
  for (const key of Array.isArray(snapshot.kv_keys) ? snapshot.kv_keys : []) {
    if (typeof key === 'string') ctx.note(`kv:${key.replace(/:[^:]*$/, ':*')}`);
  }
  if (Array.isArray(snapshot.oversize) && snapshot.oversize.length) ctx.note('blob.oversize-not-read');
  const out = {
    ok: true,
    session_id: sessionId,
    root_blob_id: rootId,
    manifest_root_matches: manifest ? manifest.latestRootBlobIdHex === rootId : null,
    cwd: Array.isArray(meta.workspacePaths) && typeof meta.workspacePaths[0] === 'string' ? meta.workspacePaths[0] : null,
    title: boundedString(meta.title, 4096) ?? (listing && boundedString(listing.title, 4096)) ?? null,
    created_ms: finiteNumber(meta.createdAtMs) ?? null,
    updated_ms: finiteNumber(meta.updatedAtMs) ?? (listing && finiteNumber(listing.updatedAtMs)) ?? null,
    is_archived: typeof meta.isArchived === 'boolean' ? meta.isArchived : null,
    model: turnModel && typeof turnModel.modelId === 'string' ? turnModel.modelId : null,
    effort: null,
  };
  if (turnModel && Array.isArray(turnModel.parameters)) {
    const effort = turnModel.parameters.find((p) => isPlainObject(p) && p.id === 'effort' && typeof p.value === 'string');
    if (effort) out.effort = effort.value;
  }
  out.timezone = str(root, 27, 200) ?? null;
  out.workspace_uri = str(root, 9, 8192) ?? null;

  const r5 = sub(root, 5);
  if (r5) ctx.unknownFields('root.5', r5);
  const used = r5 ? num(r5, 1) : undefined;
  const max = r5 ? num(r5, 2) : undefined;
  out.context = used !== undefined && max !== undefined && max > 0 ? { used, max } : null;

  const r52 = sub(root, 52);
  if (r52) ctx.unknownFields('root.52', r52);
  const generation = r52 ? { request_id: str(r52, 1, MAX_ID) ?? null, status_code: num(r52, 2) ?? null,
    started_ms: num(r52, 3) ?? null, ended_ms: num(r52, 4) ?? null } : null;
  out.current_generation = generation;

  // Messages, then turns (steps attribute tool calls to turns by tool call id, never by time).
  const msg = decodeMessages(ctx, root);
  const messagesByRequest = new Map();
  for (const m of msg.messages) {
    const rid = m && m.role === 'user' && m.providerOptions && m.providerOptions.cursor && m.providerOptions.cursor.requestId;
    if (typeof rid === 'string' && !messagesByRequest.has(rid)) messagesByRequest.set(rid, m);
  }
  const turnIds = ctx.refs(root, 8, 'root.8');
  out.turns = turnIds.map((id, i) => decodeTurn(ctx, id, { isLatest: i === turnIds.length - 1, generation, messagesByRequest }));
  const turnOfCall = new Map();
  for (const t of out.turns) for (const id of (t.steps && t.steps.tool_call_ids) || []) turnOfCall.set(id, t.request_id);

  const inProgress = decodeInProgress(ctx, root);
  // A pending call that started before the latest turn did is left over from an earlier turn: after a cancel root 4
  // keeps the cancelled call uncommitted (run01), and root 52 moves to the next turn when it starts. Such a call never
  // joins the current turn (no running row, never a pending question). The left-over shape itself is not captured yet;
  // every captured pending start was after its own turn's start.
  const latestTurn = out.turns[out.turns.length - 1];
  const latestStart = latestTurn ? finiteNumber(latestTurn.started_ms) ?? finiteNumber(latestTurn.user_message_ms) ?? null : null;
  const pendingStartedMs = inProgress ? inProgress.pending_started_ms : null;
  const staleInProgress = pendingStartedMs !== null && latestStart !== null && pendingStartedMs < latestStart;
  if (staleInProgress) ctx.note('root.4.stale-pending-call');
  out.in_progress_message = inProgress
    ? { role: inProgress.role, message_id: inProgress.message_id, text: inProgress.text, tool_call_ids: inProgress.tool_calls.map((c) => c.tool_call_id),
      ...(pendingStartedMs !== null ? { pending_started_ms: pendingStartedMs } : {}), ...(staleInProgress ? { stale: true } : {}) }
    : null;
  const toolCalls = msg.calls.map((c) => ({ ...c }));
  if (inProgress) {
    for (const c of inProgress.tool_calls) {
      if (!msg.byId.has(c.tool_call_id)) { toolCalls.push(c); msg.byId.set(c.tool_call_id, c); }
    }
  }
  for (const c of toolCalls) {
    const r = msg.results.get(c.tool_call_id);
    c.result_present = !!r;
    c.result_status = r ? r.status : null;
    if (r && r.is_background) c.is_background = true;
    if (r && r.shell_id !== undefined) c.shell_id = r.shell_id;
    if (r && r.pid !== undefined) c.pid = r.pid;
    // A step names its own turn; an in-progress call belongs to the generation the root says is current, unless it
    // started before the latest turn (left over, above).
    c.request_id = turnOfCall.get(c.tool_call_id) ?? (c.in_progress && generation && !staleInProgress ? generation.request_id : null);
    // The stated start of a call still pending (root 4's own clock); a call with a result is served from its step.
    if (c.in_progress && !c.result_present && pendingStartedMs !== null) c.started_ms = pendingStartedMs;
    if (c.in_progress && staleInProgress) c.stale = true;
    delete c.message_index;
  }
  out.tool_calls = toolCalls;

  // To-dos.
  out.todos = [];
  const seenTodo = new Set();
  for (const id of ctx.refs(root, 3, 'root.3')) {
    const bytes = ctx.blob(id);
    if (!bytes) { ctx.note('root.3.missing-blob'); continue; }
    const todo = decodeTodo(ctx, bytes);
    if (!todo) continue;
    if (seenTodo.has(todo.id)) { ctx.note('todo.duplicate-id'); continue; }
    seenTodo.add(todo.id);
    out.todos.push(todo);
  }

  // Children (root 16, written when the parent's Task finishes) and this session's own parent link.
  out.children = [];
  for (const e of subs(root, 16)) {
    ctx.unknownFields('root.16', e);
    const child = str(e, 1, 64);
    const d = sub(e, 2);
    if (d) ctx.unknownFields('root.16.2', d);
    if (!UUID_RE.test(child || '')) { ctx.note('root.16.invalid'); continue; }
    out.children.push({ session_id: child, model: (d && str(d, 5, 200)) ?? null, recorded_ms: (d && num(d, 2)) ?? null });
  }
  const userMessageIds = strs(root, 38, MAX_ID);
  const firstUserMessageId = userMessageIds[0] ?? (out.turns[0] && out.turns[0].user_message_id) ?? '';
  out.subagent_parent_tool_call_id = typeof firstUserMessageId === 'string' && firstUserMessageId.startsWith(SUBAGENT_LINK_PREFIX)
    && isToolCallId(firstUserMessageId.slice(SUBAGENT_LINK_PREFIX.length)) ? firstUserMessageId.slice(SUBAGENT_LINK_PREFIX.length) : null;

  // Background tasks: finished ones from root 1000; started ones from their tool result (isBackground).
  const background = new Map();
  for (const e of subs(root, 1000)) {
    ctx.unknownFields('root.1000', e);
    const id = str(e, 1, MAX_ID);
    const d = sub(e, 2);
    if (!isToolCallId(id) || !d) { ctx.note('root.1000.invalid'); continue; }
    ctx.unknownFields('root.1000.2', d);
    const completed = num(d, 5);
    const duration = num(d, 4);
    background.set(id, {
      tool_call_id: id,
      completion: {
        completed_ms: completed ?? null,
        duration_ms: duration ?? null,
        // Derived: the end minus the run time (equals the shell's background hand-off in the evidence).
        started_ms: completed !== undefined && duration !== undefined ? completed - duration : null,
        // 2.1 / 2.2 as written; observed 1 / 0 for two tasks that exited 0. Meaning unproven.
        state_fields: { field_1: num(d, 1) ?? null, field_2: num(d, 2) ?? null },
      },
    });
  }
  const bgOrder = [];
  for (const c of toolCalls) {
    if (c.is_background || background.has(c.tool_call_id)) bgOrder.push(c.tool_call_id);
  }
  for (const id of background.keys()) if (!bgOrder.includes(id)) bgOrder.push(id);
  const callById = new Map(toolCalls.map((c) => [c.tool_call_id, c]));
  out.background_tasks = bgOrder.map((id) => {
    const call = callById.get(id);
    const entry = background.get(id) || { tool_call_id: id, completion: null };
    return { tool_call_id: id, description: call && call.args && typeof call.args.description === 'string' ? call.args.description : null,
      shell_id: call && call.shell_id !== undefined ? call.shell_id : null, completion: entry.completion };
  });

  const side = decodeSide(ctx, snapshot, sessionId);
  Object.assign(out, side);
  out.unrecognized = ctx.list();
  return out;
}

// ---------------------------------------------------------------------------------------------- recording projection

const finiteOrNull = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * The text-free part of a decode a signal recording keeps (lib/grok_unified_recording.js grok_unified_snapshot):
 * exactly the fields the stage-2 reader (lib/grok_unified_records.js) and its I/O half (lib/grok_unified_io.js
 * loadView) read, plus the structural counts the plan names (turn tokens, AskQuestion question counts, to-do
 * statuses, context). No text survives: no prompt, title, workspace path, note, final text, tool arguments, task
 * description or to-do content. lib/grok_unified_replay.js decodedFromProjection turns it back into the decoded
 * shape, and tests/grok_unified_recording.test.js proves the records built from it equal those built from the full
 * decode. Pure; `decoded` is decodeUnifiedSnapshot output with ok: true (anything else throws).
 */
function projectUnifiedForRecording(decoded) {
  if (!isPlainObject(decoded) || decoded.ok !== true || typeof decoded.session_id !== 'string') {
    throw new Error('projectUnifiedForRecording needs a successful decodeUnifiedSnapshot result');
  }
  const turns = (Array.isArray(decoded.turns) ? decoded.turns : []).map((t) => {
    const out = { request_id: t.request_id ?? null, status: t.status, started_ms: finiteOrNull(t.started_ms),
      ended_ms: finiteOrNull(t.ended_ms), model: t.model ?? null, effort: t.effort ?? null };
    if (finiteOrNull(t.user_message_ms) !== null) out.user_message_ms = t.user_message_ms;
    if (t.status === 'cancelled') {
      out.reason = typeof t.reason === 'string' ? t.reason : null;
      out.terminal_status_code = finiteOrNull(t.terminal_status_code);
      // A fixed code, never text (the feed serves it on the turn's prompt row).
      if (typeof t.stop_reason === 'string') out.stop_reason = t.stop_reason;
    }
    if (isPlainObject(t.tokens)) {
      out.tokens = {};
      for (const k of ['input', 'output', 'cache_read', 'cache_write', 'reasoning']) out.tokens[k] = finiteOrNull(t.tokens[k]);
    }
    if (t.unreadable === true) out.unreadable = true;
    out.tool_steps = (Array.isArray(t.tool_steps) ? t.tool_steps : []).map((s) => ({ tool_call_id: s.tool_call_id,
      started_ms: finiteOrNull(s.started_ms), ended_ms: finiteOrNull(s.ended_ms) }));
    return out;
  });
  const toolCalls = (Array.isArray(decoded.tool_calls) ? decoded.tool_calls : []).map((c) => {
    const out = { tool_call_id: c.tool_call_id, tool_name: c.tool_name, request_id: c.request_id ?? null,
      result_present: c.result_present === true, result_status: c.result_status ?? null };
    if (typeof c.dynamic_tool_name === 'string') out.dynamic_tool_name = c.dynamic_tool_name;
    if (c.in_progress === true) out.in_progress = true;
    if (c.is_background === true) out.is_background = true;
    if (c.shell_id !== undefined) out.shell_id = c.shell_id;
    if (finiteOrNull(c.started_ms) !== null) out.started_ms = c.started_ms;
    if (c.stale === true) out.stale = true;
    // The question count of an AskQuestion call (its arguments are text and are not kept).
    if ((c.tool_name === 'AskQuestion' || c.dynamic_tool_name === 'AskQuestion') && isPlainObject(c.args) && Array.isArray(c.args.questions)) {
      out.question_count = c.args.questions.length;
    }
    return out;
  });
  const ip = isPlainObject(decoded.in_progress_message) ? decoded.in_progress_message : null;
  return {
    session_id: decoded.session_id,
    created_ms: finiteOrNull(decoded.created_ms),
    updated_ms: finiteOrNull(decoded.updated_ms),
    model: decoded.model ?? null,
    effort: decoded.effort ?? null,
    context: isPlainObject(decoded.context) ? { used: decoded.context.used, max: decoded.context.max } : null,
    subagent_parent_tool_call_id: decoded.subagent_parent_tool_call_id ?? null,
    turns,
    tool_calls: toolCalls,
    in_progress_message: ip ? { tool_call_ids: Array.isArray(ip.tool_call_ids) ? ip.tool_call_ids.slice() : [],
      ...(finiteOrNull(ip.pending_started_ms) !== null ? { pending_started_ms: ip.pending_started_ms } : {}),
      ...(ip.stale === true ? { stale: true } : {}) } : null,
    children: (Array.isArray(decoded.children) ? decoded.children : []).map((c) => ({ session_id: c.session_id,
      model: c.model ?? null, recorded_ms: finiteOrNull(c.recorded_ms) })),
    background_tasks: (Array.isArray(decoded.background_tasks) ? decoded.background_tasks : []).map((b) => ({
      tool_call_id: b.tool_call_id, shell_id: b.shell_id ?? null,
      completion: isPlainObject(b.completion) ? { completed_ms: finiteOrNull(b.completion.completed_ms),
        duration_ms: finiteOrNull(b.completion.duration_ms), started_ms: finiteOrNull(b.completion.started_ms),
        state_fields: { field_1: finiteOrNull(b.completion.state_fields && b.completion.state_fields.field_1),
          field_2: finiteOrNull(b.completion.state_fields && b.completion.state_fields.field_2) } } : null })),
    todos: (Array.isArray(decoded.todos) ? decoded.todos : []).map((t) => ({ id: t.id, status: t.status,
      ...(finiteOrNull(t.created_ms) !== null ? { created_ms: t.created_ms } : {}),
      ...(finiteOrNull(t.updated_ms) !== null ? { updated_ms: t.updated_ms } : {}) })),
    unrecognized: Array.isArray(decoded.unrecognized) ? decoded.unrecognized.slice() : [],
  };
}

/** Read and decode one session: the decode, or { ok: false, reason, transient } when the read failed. */
function readUnifiedSession(sessionDir, options = {}) {
  const read = readUnifiedSessionSnapshot(sessionDir, options);
  return read.ok ? decodeUnifiedSnapshot(read.snapshot) : read;
}

// ---------------------------------------------------------------------------------------------- listing

function readRootOnly(dir, meta, options) {
  const rows = readStoreRows(path.join(dir, 'session.sqlite'), { ...options, keys: [`${BLOB_PREFIX}${meta.latestRootBlobIdHex}`], withItems: false });
  if (!rows.ok) return null;
  const bytes = rows.blobs[meta.latestRootBlobIdHex];
  if (!blobMatches(bytes, meta.latestRootBlobIdHex)) return null;
  return tryWire(bytes);
}

/**
 * Sessions under <grok home>/agent-host/sessions that pass the shape check, with their meta fields, plus a
 * child -> parent map: from each parent's root 16 (written when its Task finishes) and, for a child still running,
 * from the child's own "subagent-task-<toolCallId>" link matched against a parent's in-progress tool calls
 * (root 4). Identifiers only; a child claimed by two parents is left out and reported.
 */
function listUnifiedSessions(grokHome = getGrokHome(), options = {}) {
  const root = unifiedSessionsRoot(grokHome);
  const unrecognized = new Set();
  let entries = [];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return { sessions: [], parent_of: {}, unrecognized: [] }; }
  // Session ids are random (v4), so a cap over name order would drop a random subset, possibly the newest session or a
  // running sub-agent (each is its own session). Every meta.json is read (up to MAX_SCAN_SESSIONS), the list is
  // ordered newest first by its last write (updatedAtMs, then createdAtMs, then id), and only then capped.
  let sessions = [];
  for (const e of entries) {
    if (!e.isDirectory() || !UUID_RE.test(e.name)) continue;
    if (sessions.length >= MAX_SCAN_SESSIONS) { unrecognized.add('sessions.scan-cap'); break; }
    const dir = path.join(root, e.name);
    const meta = readUnifiedMeta(dir);
    if (!meta) continue;
    sessions.push({
      session_id: e.name, dir,
      schema_version: meta.schemaVersion,
      origin: typeof meta.origin === 'string' ? meta.origin : null,
      created_ms: finiteNumber(meta.createdAtMs) ?? null,
      updated_ms: finiteNumber(meta.updatedAtMs) ?? null,
      title: boundedString(meta.title, 4096) ?? null,
      cwd: Array.isArray(meta.workspacePaths) && typeof meta.workspacePaths[0] === 'string' ? meta.workspacePaths[0] : null,
      is_archived: typeof meta.isArchived === 'boolean' ? meta.isArchived : null,
      latest_root_blob_id: meta.latestRootBlobIdHex,
      _meta: meta,
    });
  }
  const newest = (a, b) => (b.updated_ms ?? -Infinity) - (a.updated_ms ?? -Infinity) || (b.created_ms ?? -Infinity) - (a.created_ms ?? -Infinity)
    || (a.session_id < b.session_id ? -1 : a.session_id > b.session_id ? 1 : 0);
  sessions.sort(newest);
  const cap = options.maxSessions || MAX_LIST_SESSIONS;
  if (sessions.length > cap) { unrecognized.add('sessions.over-cap'); sessions = sessions.slice(0, cap); }
  const parentOf = {};
  if (options.links !== false) {
    const claims = new Map();
    const links = new Map();
    const inProgressCalls = new Map();
    for (const s of sessions) {
      const r = readRootOnly(s.dir, s._meta, options);
      if (!r) { unrecognized.add('sessions.root-unreadable'); continue; }
      for (const e of subs(r, 16)) {
        const child = str(e, 1, 64);
        if (!UUID_RE.test(child || '')) continue;
        if (!claims.has(child)) claims.set(child, new Set());
        claims.get(child).add(s.session_id);
      }
      const first = strs(r, 38, MAX_ID)[0];
      if (typeof first === 'string' && first.startsWith(SUBAGENT_LINK_PREFIX)) links.set(s.session_id, first.slice(SUBAGENT_LINK_PREFIX.length));
      const text = str(r, 4, MAX_BLOB_BYTES);
      if (text !== undefined) {
        let m = null;
        try { m = JSON.parse(text); } catch { m = null; }
        for (const part of (m && Array.isArray(m.content) ? m.content : [])) {
          if (isPlainObject(part) && part.type === 'tool-call' && isToolCallId(part.toolCallId)) inProgressCalls.set(part.toolCallId, s.session_id);
        }
      }
    }
    for (const [child, parents] of claims) {
      if (parents.size === 1) parentOf[child] = [...parents][0];
      else unrecognized.add('sessions.child-claimed-twice');
    }
    for (const [child, toolCallId] of links) {
      if (parentOf[child]) continue;
      const parent = inProgressCalls.get(toolCallId);
      if (parent && parent !== child) parentOf[child] = parent;
    }
  }
  for (const s of sessions) delete s._meta;
  return { sessions, parent_of: parentOf, unrecognized: [...unrecognized].sort() };
}

module.exports = {
  MAX_BLOB_BYTES,
  MAX_TOTAL_BYTES,
  SUBAGENT_LINK_PREFIX,
  sharedSnapshotCache,
  blobMatches,
  unifiedSessionsRoot,
  unifiedSessionDirForId,
  assertUnifiedSessionDir,
  isUnifiedSessionDir,
  readUnifiedSessionSnapshot,
  decodeUnifiedSnapshot,
  projectUnifiedForRecording,
  readUnifiedSession,
  listUnifiedSessions,
  wire,
};
