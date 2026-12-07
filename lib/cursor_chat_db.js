'use strict';

/*
 * cursor_chat_db.js — read the cursor-agent chat store.db for a real-time "pending AskQuestion"
 * (needs-input) signal.
 *
 * Why this exists: cursor-cli emits NO hook and NO transcript marker when the agent asks a question
 * while it is paused. The transcript `AskQuestion` tool_use is only written AFTER the user answers,
 * so it can't drive a needs-input gate. The chat store.db, however, holds the pending question the
 * instant the gate renders (see the signal session deep-dive): the conversation head blob carries an
 * AskQuestion tool-call plus a message-level `providerOptions.cursor.pendingToolCallStartedAtMs`
 * marker, with no tool-result yet. That is the earliest, most reliable question signal we have.
 *
 * Storage shape: store.db is a content-addressed blob store —
 *   blobs(id TEXT PRIMARY KEY, data BLOB)   // id = content hash; immutable, append-only
 *   meta(key TEXT, value TEXT)              // one row; value is hex-encoded JSON holding
 *                                           //   { latestRootBlobId, ... } — the conversation head
 * New conversation state = new blobs appended + latestRootBlobId advancing. The blob `data` is a
 * binary frame with embedded JSON (the frame format is undocumented and version-dependent), so we
 * extract JSON objects by scanning for balanced `{ … }` runs rather than decoding the frame.
 *
 * Read safety (WAL): the live store.db is WAL-mode; while the agent is generating, the real content
 * lives in store.db-wal. A separate read-only connection to a db with an ACTIVE writer reads only
 * the checkpointed main file (misses the WAL) — but a pending question only exists while the gate is
 * HELD, at which point the agent is paused and the db is quiescent. For that quiescent case we copy
 * store.db + -wal + -shm to a temp file and read the COPY read-only (applies the WAL, never locks or
 * checkpoints the agent's live db). When there is no -wal (checkpointed/idle) we read the main file
 * with immutable=1. We validate that the head blob actually resolves, and NEVER cache a torn read,
 * so a db that quiesces right after its final write is re-read until it reads consistently.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
// The binary-frame JSON scanner lives in the generic sqlite delta probe (the capture/tail side);
// importing it here keeps the production reader and the probe from drifting on the cursor store.db
// blob format. cursor-SPECIFIC semantics (pending AskQuestion) stay in this file.
const { extractJsonObjectsFromBuffer } = require('./sqlite_delta_probe');

const SQLITE_BIN = '/usr/bin/sqlite3';
const CHATS_ROOT_PARTS = ['.cursor', 'chats'];

// Native parent and child stores name their OWN conversation in agentId.
// Older stores may omit it; a stated foreign or malformed owner is never a
// missing/torn read that may reuse the previous conversation's cached payload.
function cursorNativeMetadataOwnerConflict(meta, conversationId) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return true;
  if (!Object.hasOwn(meta, 'agentId')) return false;
  return typeof meta.agentId !== 'string' || !meta.agentId.trim()
    || (conversationId != null && meta.agentId !== conversationId);
}

function readCursorNativeMetadata(dbArg, sqliteOpts, conversationId) {
  const rows = runSqliteJson(dbArg, 'SELECT value FROM meta LIMIT 1;', sqliteOpts);
  const hex = rows && rows[0] && rows[0].value;
  if (!hex) throw new Error('Missing Cursor metadata');
  const meta = JSON.parse(Buffer.from(String(hex), 'hex').toString('utf8'));
  if (cursorNativeMetadataOwnerConflict(meta, conversationId)) {
    const error = new Error('Conflicting native Cursor database owner');
    error.code = 'CURSOR_NATIVE_OWNER_CONFLICT';
    throw error;
  }
  return meta;
}

const questionAcquisitions = new WeakMap();
function cursorQuestionAcquisition(value) { return questionAcquisitions.get(value) || null; }

// -- cursor-specific decoders ------------------------------------------------------------------

// The `pendingToolCallStartedAtMs` of an UNANSWERED AskQuestion in a decoded blob, or null. A
// message qualifies when it has the message-level `providerOptions.cursor.pendingToolCallStartedAtMs`
// marker AND an AskQuestion tool-call block. That marker is the needs-input signal; once answered the
// head advances to a message without it. Returns the epoch-ms timestamp so callers can gate on
// linked_at (only treat a question asked AFTER the watch was linked as a fresh gate).
function pendingAskQuestionStartedAtMs(jsonObjects) {
  for (const obj of Array.isArray(jsonObjects) ? jsonObjects : []) {
    const opts = obj && obj.providerOptions && obj.providerOptions.cursor;
    const startedAtMs = opts && opts.pendingToolCallStartedAtMs;
    if (typeof startedAtMs !== 'number') continue;
    const content = Array.isArray(obj.content) ? obj.content : [];
    if (content.some((b) => b && b.type === 'tool-call' && b.toolName === 'AskQuestion')) return startedAtMs;
  }
  return null;
}

// True when a decoded blob carries an unanswered AskQuestion (no linked_at gating). Used by the
// capture-everything session channel + recording builder, where every pending blob is recorded.
function blobHasPendingAskQuestion(jsonObjects) {
  return pendingAskQuestionStartedAtMs(jsonObjects) != null;
}

// The unanswered AskQuestion tool-call of a decoded blob as { startedAtMs, args } (or null). Same
// pending-marker discipline as pendingAskQuestionStartedAtMs, but ALSO returns the tool-call `args`
// ({ title, questions[] }) — the store.db head carries the full question payload WHILE the gate is
// held (verified in signal-lab/cursor-cli/2026-07-11T02-53-53-347Z), so the live-feed question
// adapter can surface the structured payload pre-answer, not only from the delayed transcript row.
function pendingAskQuestionPayload(jsonObjects) {
  for (const obj of Array.isArray(jsonObjects) ? jsonObjects : []) {
    const opts = obj && obj.providerOptions && obj.providerOptions.cursor;
    const startedAtMs = opts && opts.pendingToolCallStartedAtMs;
    if (typeof startedAtMs !== 'number') continue;
    const content = Array.isArray(obj.content) ? obj.content : [];
    for (const b of content) {
      if (b && b.type === 'tool-call' && b.toolName === 'AskQuestion') {
        return { startedAtMs, args: b.args && typeof b.args === 'object' ? b.args : null };
      }
    }
  }
  return null;
}

// The concatenated text of an assistant message among decoded blob objects, or '' when none carries
// text. Used by the live-feed POST-DONE step: cursor's stop hook carries NO text (raw-verified), but
// the FINAL assistant message DOES exist in the store.db as a `role:'assistant'` blob whose `content`
// holds `{type:'text', text}` blocks (verified live: a finished conversation's newest assistant blob
// is the closing handoff). Returns the LAST assistant message found in the passed objects, so the
// caller can scan blobs newest-first and stop at the first hit. Never throws.
function assistantTextFromBlobObjects(jsonObjects) {
  let text = '';
  for (const obj of Array.isArray(jsonObjects) ? jsonObjects : []) {
    if (!obj || obj.role !== 'assistant') continue;
    const content = Array.isArray(obj.content) ? obj.content : [];
    const parts = [];
    for (const b of content) {
      if (b && b.type === 'text' && typeof b.text === 'string' && b.text.trim()) parts.push(b.text);
    }
    if (parts.length) text = parts.join('\n'); // last assistant-with-text object in this batch wins
  }
  return text;
}

// -- low-level store.db reads ------------------------------------------------------------------

function runSqliteJson(dbArg, sql, { readonly = false } = {}) {
  const args = readonly ? ['-readonly', '-json', dbArg, sql] : ['-json', dbArg, sql];
  const out = execFileSync(SQLITE_BIN, args, { maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  const text = String(out || '').trim();
  return text ? JSON.parse(text) : [];
}

// Decode meta → latestRootBlobId from a readable db handle (path or file: URI). meta.value is
// hex-encoded JSON TEXT, so decode once.
function readRootBlobId(dbArg, sqliteOpts) {
  try {
    const meta = readCursorNativeMetadata(dbArg, sqliteOpts, sqliteOpts?.conversationId);
    return String(meta.latestRootBlobId || '');
  } catch (error) {
    if (error.code === 'CURSOR_NATIVE_OWNER_CONFLICT') throw error;
    return '';
  }
}

// Decode meta → name (the human chat title Cursor shows in its tab). Same hex-encoded JSON blob
// as readRootBlobId, different field. Returns '' if absent/undecodable.
function readChatName(dbArg, sqliteOpts) {
  try {
    const meta = readCursorNativeMetadata(dbArg, sqliteOpts, sqliteOpts?.conversationId);
    return String(meta.name || '').trim();
  } catch {
    return '';
  }
}

// Whether the head (latest root) blob is a pending AskQuestion. Returns { ok, pending, startedAtMs }:
//   ok=false  → the read was torn/inconsistent (head blob missing or undecodable); caller must NOT
//               cache it and should retry next tick.
//   ok=true   → authoritative for this db state. startedAtMs is the pending marker's epoch-ms (or
//               null) so callers can gate on linked_at.
function readHeadPendingFromDb(dbArg, sqliteOpts) {
  const rootId = readRootBlobId(dbArg, sqliteOpts);
  if (!rootId) return { ok: false, pending: false, startedAtMs: null };
  // blobs(data) is a real BLOB → hex() then decode once. A torn snapshot can name a head blob the
  // blobs table doesn't have yet → treat as not-ok.
  const escaped = rootId.replace(/'/g, "''");
  const rows = runSqliteJson(dbArg, `SELECT hex(data) AS data FROM blobs WHERE id='${escaped}';`, sqliteOpts);
  const dataHex = rows && rows[0] && rows[0].data;
  if (!dataHex) return { ok: false, pending: false, startedAtMs: null };
  const raw = Buffer.from(String(dataHex), 'hex');
  const payload = pendingAskQuestionPayload(extractJsonObjectsFromBuffer(raw));
  // `args` is additive — existing callers (createCursorChatDbReader, remote path) read only
  // ok/pending/startedAtMs; the live-feed question adapter reads args for the gate_open payload.
  return payload
    ? { ok: true, pending: true, startedAtMs: payload.startedAtMs, args: payload.args }
    : { ok: true, pending: false, startedAtMs: null, args: null };
}

function statSig(p) {
  try {
    const st = fs.statSync(p);
    return `${st.dev}:${st.ino}:${st.ctimeMs}:${st.mtimeMs}:${st.size}`;
  } catch {
    return '';
  }
}

// Locate ~/.cursor/chats/<workspaceHash>/<conversationId>/ (the hash dir is not derivable, so scan).
function cursorProviderHome(homeDir) {
  return homeDir || ((process.env.ORCHESTRA_TEST_MODE === '1'
    && String(process.env.ORCHESTRA_TEST_PROVIDER_ROOT || '').trim()) || os.homedir());
}

function findChatDbDir(conversationId, homeDir) {
  homeDir = cursorProviderHome(homeDir);
  const conv = String(conversationId || '').trim();
  if (!conv) return '';
  const root = path.join(homeDir, ...CHATS_ROOT_PARTS);
  let hashes;
  try {
    hashes = fs.readdirSync(root);
  } catch {
    return '';
  }
  for (const hash of hashes) {
    const candidate = path.join(root, hash, conv);
    try {
      if (fs.statSync(candidate).isDirectory()) return candidate;
    } catch { /* not this hash */ }
  }
  return '';
}

// Placeholder titles Cursor uses before a chat is auto-named — treated as "no title yet".
const CURSOR_DEFAULT_NAMES = new Set(['', 'New Agent', 'New Composer', 'New Chat', 'New conversation']);

// Current Cursor stores IDE chat (composer) titles in the GLOBAL state.vscdb — table cursorDiskKV,
// key `composerData:<composerId>`, whose JSON `.name` is the human title. The composerId equals the
// conversation_id Orchestra tracks. This is the live source; ~/.cursor/chats/store.db is legacy.
const CURSOR_GLOBAL_DB_PARTS = [
  'Library',
  'Application Support',
  'Cursor',
  'User',
  'globalStorage',
  'state.vscdb',
];

function cursorComposerTitle(conversationId, homeDir) {
  homeDir = cursorProviderHome(homeDir);
  const conv = String(conversationId || '').trim();
  if (!conv) return '';
  const dbPath = path.join(homeDir, ...CURSOR_GLOBAL_DB_PARTS);
  try {
    if (!fs.statSync(dbPath).isFile()) return '';
  } catch {
    return '';
  }
  const key = `composerData:${conv}`.replace(/'/g, "''");
  const sql = `SELECT json_extract(value,'$.name') AS name FROM cursorDiskKV WHERE key='${key}' LIMIT 1;`;
  // The DB is live (Cursor holds it in WAL mode); try a WAL-respecting read-only connection first,
  // then an immutable read of the main file. Never throw.
  for (const uri of [`file:${dbPath}?mode=ro`, `file:${dbPath}?immutable=1`]) {
    try {
      const rows = runSqliteJson(uri, sql, { readonly: true });
      const name = rows && rows[0] ? rows[0].name : null;
      if (typeof name !== 'string') return '';
      const trimmed = name.trim();
      return CURSOR_DEFAULT_NAMES.has(trimmed) ? '' : trimmed;
    } catch {
      /* try the next connection strategy */
    }
  }
  return '';
}

// Best-effort human chat title for a LOCAL Cursor conversation. Tries the current global-storage
// composer title first, then the legacy per-chat store.db (meta.name). '' when unavailable or the
// chat is still the unnamed default. Remote/ssh chats live on the remote and aren't read here.
function chatNameForConversation(conversationId, homeDir) {
  homeDir = cursorProviderHome(homeDir);
  const conv = String(conversationId || '').trim();
  if (!conv) return '';
  const composerTitle = cursorComposerTitle(conv, homeDir);
  if (composerTitle) return composerTitle;

  // Legacy fallback: ~/.cursor/chats/<hash>/<id>/store.db meta.name.
  const dir = findChatDbDir(conv, homeDir);
  if (!dir) return '';
  const dbPath = path.join(dir, 'store.db');
  const walPath = `${dbPath}-wal`;
  let walSt;
  try {
    walSt = fs.statSync(walPath);
  } catch {
    walSt = null;
  }
  let name = '';
  try {
    if (!walSt || walSt.size === 0) {
      name = readChatName(`file:${dbPath}?immutable=1`, { readonly: false, conversationId: conv });
    } else {
      name = readChatName(dbPath, { readonly: true, conversationId: conv });
    }
  } catch {
    return '';
  }
  return CURSOR_DEFAULT_NAMES.has(String(name).trim()) ? '' : name;
}

// Read head-pending for a chat-db dir, choosing the safe strategy for the db's current WAL state.
// Returns { ok, pending, startedAtMs } (see readHeadPendingFromDb).
function readChatDbDirHeadPending(dir, { conversationId } = {}) {
  const dbPath = path.join(dir, 'store.db');
  const walPath = `${dbPath}-wal`;
  let walSt;
  try { walSt = fs.statSync(walPath); } catch { walSt = null; }

  if (!walSt || walSt.size === 0) {
    // Checkpointed / idle: the main file is self-consistent. immutable=1 reads it without WAL/SHM
    // and without any locking.
    try {
      return readHeadPendingFromDb(`file:${dbPath}?immutable=1`, { readonly: false, conversationId });
    } catch (error) {
      return { ok: false, pending: false, startedAtMs: null,
        ...(error.code === 'CURSOR_NATIVE_OWNER_CONFLICT' ? { ownerConflict: true } : {}) };
    }
  }

  // Active WAL present. A read-only connection to the LIVE file with a concurrent writer misses the
  // WAL, so copy db+wal+shm to a temp snapshot and read the copy. When the gate is held the db is
  // quiescent and the copy is consistent; mid-write the copy may be torn → readHeadPendingFromDb
  // returns ok=false and the caller retries.
  let tmpDir = '';
  try {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-chatdb-ro-'));
    const tmpDb = path.join(tmpDir, 'store.db');
    fs.copyFileSync(dbPath, tmpDb);
    for (const suffix of ['-wal', '-shm']) {
      try { fs.copyFileSync(`${dbPath}${suffix}`, `${tmpDb}${suffix}`); } catch { /* shm/wal may vanish on checkpoint */ }
    }
    return readHeadPendingFromDb(tmpDb, { readonly: true, conversationId });
  } catch (error) {
    return { ok: false, pending: false, startedAtMs: null,
      ...(error.code === 'CURSOR_NATIVE_OWNER_CONFLICT' ? { ownerConflict: true } : {}) };
  } finally {
    if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* best-effort */ } }
  }
}

// The LAST assistant message text from a db handle: scan blobs NEWEST-first (rowid DESC) and return
// the first blob that decodes to an assistant message carrying text. `blobs` is an append-only rowid
// table (CREATE TABLE blobs(id TEXT PRIMARY KEY, data BLOB) — verified), so the highest-rowid
// assistant-text blob is the conversation's final message; a completed turn's newest such blob is the
// closing handoff. Bounded: scans at most `maxBlobs` newest rows and stops at the first hit (the
// final message pair sits at the top, so this is typically 1-2 decodes). Returns '' when none. A torn
// snapshot simply yields '' (the caller fail-safes to a blank strip). Never throws.
function readChatDbLastAssistantText(dbArg, sqliteOpts, { maxBlobs = 400, conversationId } = {}) {
  const limit = Number.isInteger(maxBlobs) && maxBlobs > 0 ? maxBlobs : 400;
  let rows;
  try {
    if (conversationId != null) readCursorNativeMetadata(dbArg, sqliteOpts, conversationId);
    rows = runSqliteJson(dbArg, `SELECT hex(data) AS data FROM blobs ORDER BY rowid DESC LIMIT ${limit};`, sqliteOpts);
  } catch {
    return '';
  }
  for (const row of Array.isArray(rows) ? rows : []) {
    const dataHex = row && row.data;
    if (!dataHex) continue;
    let text = '';
    try {
      text = assistantTextFromBlobObjects(extractJsonObjectsFromBuffer(Buffer.from(String(dataHex), 'hex')));
    } catch {
      text = '';
    }
    if (text) return text; // newest-first → the first hit is the final assistant message
  }
  return '';
}

// Read the LAST assistant message text for a chat-db dir, choosing the WAL-safe strategy for the db's
// current state (mirrors readChatDbDirHeadPending). This fires POST-DONE, when the agent has finished
// and the db is quiescent, so the checkpointed/immutable read is the common path. Returns '' on any
// failure — the caller keeps the blank done strip (fail-safe).
function readChatDbDirLastAssistantText(dir, opts = {}) {
  const dbPath = path.join(dir, 'store.db');
  const walPath = `${dbPath}-wal`;
  let walSt;
  try { walSt = fs.statSync(walPath); } catch { walSt = null; }

  if (!walSt || walSt.size === 0) {
    try {
      return readChatDbLastAssistantText(`file:${dbPath}?immutable=1`, { readonly: false }, opts);
    } catch {
      return '';
    }
  }

  // Active WAL: copy db+wal+shm to a temp snapshot and read the copy (same discipline as the head
  // reader — never lock or checkpoint the agent's live db).
  let tmpDir = '';
  try {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-chatdb-laa-'));
    const tmpDb = path.join(tmpDir, 'store.db');
    fs.copyFileSync(dbPath, tmpDb);
    for (const suffix of ['-wal', '-shm']) {
      try { fs.copyFileSync(`${dbPath}${suffix}`, `${tmpDb}${suffix}`); } catch { /* shm/wal may vanish on checkpoint */ }
    }
    return readChatDbLastAssistantText(tmpDb, { readonly: true }, opts);
  } catch {
    return '';
  } finally {
    if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* best-effort */ } }
  }
}

// -- production reader (instance with a per-conversation cache) ---------------------------------

/*
 * createCursorChatDbReader — one instance per server (like cursorCliPermissionTracker). Exposes
 * pendingAskQuestion(conversationId, { sinceMs }): boolean. mtime/size-gated so an unchanged db is
 * not re-read, and a torn read is never cached (so a db that quiesces right after writing its pending
 * blob is re-read until it reads consistently, then the result sticks until the next change).
 *
 * sinceMs (the watch's linked_at, epoch-ms) gates on the pending marker's own timestamp: a question
 * asked BEFORE the watch was linked (a stale head left over from a prior turn) is ignored, mirroring
 * the transcript path's cursorRecordAfterLinkedAt check. The CACHE stores the raw startedAtMs so the
 * same cached read can be re-evaluated against different sinceMs without re-reading the db.
 */
function createCursorChatDbReader({ homeDir = cursorProviderHome() } = {}) {
  const cache = new Map(); // conversationId -> { sig, startedAtMs, args }

  // Read (mtime/size-gated) the current head-pending entry for a conversation. Shared by
  // pendingAskQuestion (boolean) and headPendingQuestion (payload) so the live-feed adapter and the
  // watch poller hit the SAME cached read on a given tick instead of two store.db reads.
  function readCached(conv) {
    const dir = findChatDbDir(conv, homeDir);
    if (!dir) return { sourceUnknown: true };
    const dbPath = path.join(dir, 'store.db');
    const sig = `${statSig(dbPath)}|${statSig(`${dbPath}-wal`)}`;
    let entry = cache.get(conv);
    if (!entry || entry.sig !== sig) {
      const res = readChatDbDirHeadPending(dir, { conversationId: conv });
      if (res.ownerConflict) {
        cache.delete(conv);
        lastAssistantCache.delete(conv);
        return { sourceUnknown: true, ownerConflict: true };
      }
      if (res.ok) {
        entry = { sig, dir, startedAtMs: res.pending ? res.startedAtMs : null, args: res.pending ? res.args || null : null };
        cache.set(conv, entry);
      } else {
        return { sourceUnknown: true, previous: entry || null };
      }
      // Torn read (res.ok false): keep the prior entry (or none) and evaluate that below.
    }
    return entry || null;
  }

  function pendingAskQuestion(conversationId, { sinceMs = 0 } = {}) {
    const conv = String(conversationId || '').trim();
    if (!conv) return false;
    const entry = readCached(conv);
    if (entry?.sourceUnknown) return !entry.ownerConflict && entry.previous?.startedAtMs != null
      && (!sinceMs || entry.previous.startedAtMs >= sinceMs);
    if (!entry || entry.startedAtMs == null) return false;
    return sinceMs ? entry.startedAtMs >= sinceMs : true;
  }

  // Payload variant for the live feed: the head-pending question's { pending, startedAtMs, args }
  // ({ title, questions[] }), gated on sinceMs exactly like pendingAskQuestion. Never throws.
  function headPendingQuestion(conversationId, { sinceMs = 0 } = {}) {
    const conv = String(conversationId || '').trim();
    if (!conv) return { pending: false, startedAtMs: null, args: null };
    const entry = readCached(conv);
    if (entry?.sourceUnknown) return { pending: false, startedAtMs: null, args: null,
      sourceUnknown: true, ...(entry.ownerConflict ? { ownerConflict: true } : {}) };
    if (!entry || entry.startedAtMs == null) return { pending: false, startedAtMs: null, args: null };
    if (sinceMs && entry.startedAtMs < sinceMs) return { pending: false, startedAtMs: entry.startedAtMs, args: null };
    const value = { pending: true, startedAtMs: entry.startedAtMs, args: entry.args || null };
    questionAcquisitions.set(value, Object.freeze({ conversationId: conv, startedAtMs: entry.startedAtMs,
      args_sha256: require('crypto').createHash('sha256').update(JSON.stringify(value.args)).digest('hex'),
      source: 'local', host: '', source_identity: entry.sig, current: () => {
        const source = path.join(entry.dir, 'store.db');
        return cache.get(conv) === entry && findChatDbDir(conv, homeDir) === entry.dir
          && `${statSig(source)}|${statSig(`${source}-wal`)}` === entry.sig;
      } }));
    return value;
  }

  // POST-DONE final message (live-feed stop text): the conversation's LAST assistant message text, or
  // '' when unavailable. Cursor's stop hook carries NO text; this ONE bounded store.db read (blobs
  // newest-first, stop at the first assistant-text blob) recovers the closing handoff a beat after
  // done. A SEPARATE db-signature cache from the head-pending cache (different query), so the two
  // reads never clobber each other; an unchanged db is not re-scanned. Never throws.
  const lastAssistantCache = new Map(); // conversationId -> { sig, text }
  function lastAssistantText(conversationId) {
    const conv = String(conversationId || '').trim();
    if (!conv) return '';
    const dir = findChatDbDir(conv, homeDir);
    if (!dir) return '';
    const dbPath = path.join(dir, 'store.db');
    const sig = `${statSig(dbPath)}|${statSig(`${dbPath}-wal`)}`;
    const prev = lastAssistantCache.get(conv);
    if (prev && prev.sig === sig) return prev.text;
    let text = '';
    try {
      text = readChatDbDirLastAssistantText(dir, { conversationId: conv });
    } catch {
      text = '';
    }
    lastAssistantCache.set(conv, { sig, text });
    return text;
  }

  return { pendingAskQuestion, headPendingQuestion, lastAssistantText, _cache: cache };
}

// Resolve only the selected composers in one SQLite snapshot. The original
// descriptor/chunk/body values remain untouched; damaged native recovery is not authority.
function cursorNativeComposerCte(ids,{chunked=false}={}) {
 if(!Array.isArray(ids)||!ids.length||ids.length>128||ids.some(x=>typeof x!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(x)))throw Error('Exact Cursor composer keys required');
 const root="json_extract(c.value,'$.composerId')",log="json_extract(c.value,'$.headerLog')",count="json_extract(c.value,'$.headerLog.count')",chunks="json_extract(c.value,'$.headerLog.chunkCount')",prefix="('composerConvHeaders:'||"+root+"||':')",upper="('composerConvHeaders:'||"+root+"||';')";
 // A correlated GLOB cannot use SQLite's prefix optimization. This exact BINARY
 // range uses the key index and still includes every malformed own-prefix key,
 // including Unicode/NUL suffixes, for the unchanged count/shape refusals below.
 const selected='(ch.key COLLATE BINARY >= '+prefix+' AND ch.key COLLATE BINARY < '+upper+')',index='CAST(substr(ch.key,length('+prefix+')+1) AS INTEGER)',array="CASE WHEN json_valid(ch.value) THEN ch.value ELSE '[]' END";
 const each='cursorDiskKV ch, json_each('+array+') h WHERE '+selected;
 const good=chunked?`json_type(c.value,'$._v')='integer' AND json_extract(c.value,'$._v')=18
  AND json_type(c.value,'$.isNAL')='true' AND c.key='composerData:'||${root}
  AND json_type(c.value,'$.composerId')='text' AND length(${root})=36 AND length(replace(${root},'-',''))=32 AND lower(replace(${root},'-','')) NOT GLOB '*[^0-9a-f]*' AND substr(${root},9,1)='-' AND substr(${root},14,1)='-' AND substr(${root},19,1)='-' AND substr(${root},24,1)='-'
  AND json_type(c.value,'$.fullConversationHeadersOnly')='array' AND json_array_length(json_extract(c.value,'$.fullConversationHeadersOnly'))=0
  AND json_type(c.value,'$.headerLog')='object' AND (SELECT count(*) FROM json_each(${log}))=4
  AND json_type(${log},'$.chunkSize')='integer' AND json_extract(${log},'$.chunkSize')=256
  AND json_type(${log},'$.count')='integer' AND ${count} BETWEEN 1 AND 500
  AND json_type(${log},'$.chunkCount')='integer' AND ${chunks}=(${count}+255)/256
  AND json_type(${log},'$.generation')='text' AND length(json_extract(${log},'$.generation'))=36 AND length(replace(json_extract(${log},'$.generation'),'-',''))=32 AND lower(replace(json_extract(${log},'$.generation'),'-','')) NOT GLOB '*[^0-9a-f]*' AND substr(json_extract(${log},'$.generation'),9,1)='-' AND substr(json_extract(${log},'$.generation'),14,1)='-' AND substr(json_extract(${log},'$.generation'),19,1)='-' AND substr(json_extract(${log},'$.generation'),24,1)='-'
  AND (SELECT count(*) FROM cursorDiskKV ch WHERE ${selected})=${chunks}
  AND NOT EXISTS(SELECT 1 FROM cursorDiskKV ch WHERE ${selected} AND
   (ch.key!=${prefix}||printf('%06d',${index}) OR ${index}<0 OR ${index}>=${chunks}
    OR CASE WHEN json_valid(ch.value) THEN json_type(ch.value)!='array' OR json_array_length(ch.value)!=min(256,${count}-${index}*256) ELSE 1 END))
  AND (SELECT coalesce(sum(length(CAST(ch.value AS BLOB))),0) FROM cursorDiskKV ch WHERE ${selected})<=2097152
  AND NOT EXISTS(SELECT 1 FROM ${each} AND CASE WHEN h.type='object' THEN json_type(h.value,'$.bubbleId') IS NOT 'text' OR length(json_extract(h.value,'$.bubbleId')) NOT BETWEEN 1 AND 600 OR json_type(h.value,'$.type') IS NOT 'integer' OR json_extract(h.value,'$.type') NOT IN (1,2) ELSE 1 END)
  AND (SELECT count(DISTINCT json_extract(h.value,'$.bubbleId')) FROM ${each})=${count}`:'0';
 return `WITH cursor_native_composer_candidates AS (SELECT c.key,c.value,CASE
  WHEN json_type(c.value,'$.headerLog') IS NULL THEN json_extract(c.value,'$.fullConversationHeadersOnly')
  WHEN ${good} THEN (SELECT json_group_array(json(header)) FROM (SELECT h.value AS header FROM ${each} ORDER BY ch.key,CAST(h.key AS INTEGER)))
  ELSE NULL END AS conversation_headers FROM cursorDiskKV c WHERE c.key IN (${ids.map(x=>"'composerData:"+x+"'").join(',')})), cursor_native_composers AS (SELECT * FROM cursor_native_composer_candidates WHERE json_type(value,'$.headerLog') IS NULL OR conversation_headers IS NOT NULL) `;
}


// IDs here identify stored message entries, never actors, sessions or queries.
function cursorNativeAssistantEntryId(b,bs,checkedChunked=false,typedCallbackSlot=false){
 const UUID=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
 if(UUID.test(b?.id||''))return true;
 if(b?.type!==2||typeof b.id!=='string'||b.id!==b.header_id||!Array.isArray(bs))return false;
 const user=bs.find(u=>u?.type===1&&UUID.test(u.id||'')&&(checkedChunked&&typedCallbackSlot
  ||!u.is_simulated_msg&&!u.header_is_simulated_msg&&!u.simulated_msg_reason&&!u.header_simulated_msg_reason)
  &&[u.id,u.server_bubble_id].includes(b.id.slice(0,36)));
 return !!user&&cursorChunkedAssistantSlotMatches(b.id,user.id,user.server_bubble_id,b.tool_id,b.header_tool_id);
}

function cursorChunkedAssistantSlotMatches(id,userId,serverId,toolId,headerToolId){
 if(typeof id!=='string'||id.length>600||id[36]!=='/')return false;
 const base=id.slice(0,36),slot=id.slice(37);
 if(!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(base)||base!==userId&&base!==serverId)return false;
 if(/^s:(0|[1-9][0-9]{0,2})$/.test(slot))return Number(slot.slice(2))<500&&toolId==null&&headerToolId==null;
 return slot.startsWith('t:')&&typeof toolId==='string'&&toolId.length>0&&toolId.length<=512&&!/[\r\0]/.test(toolId)
  &&toolId===headerToolId&&slot.slice(2)===toolId;
}

function cursorNativeToolBubblesMatch(row) {
 const {ordinaryCursorAttribution}=require('./cursor_ide_native_callback_logical_source');
 const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
 const ids=new Set();
 let user=null;
 for(const bubble of row.native_bubbles) {
  if(!bubble||!ordinaryCursorAttribution(bubble)||bubble.header_id!==bubble.bubble_id||ids.has(bubble.bubble_id)
   ||![1,2].includes(bubble.type)||bubble.header_type!==bubble.type||bubble.native_child_scope)return false;
  if(!uuid.test(bubble.bubble_id||'')&&!(row.native_chunked_headers===true&&bubble.type===2
   &&cursorChunkedAssistantSlotMatches(bubble.bubble_id,user?.bubble_id,user?.native_server_user_id,bubble.tool_id,bubble.header_tool_id)))return false;
  ids.add(bubble.bubble_id);
  if(bubble.type===1)user=bubble;
 }
 return true;
}

// The source lease is local frontend storage even for a Remote-SSH execution.
// A caller-selected DB or serialized resource pin cannot enable chunk authority.
function cursorNativeHeaderLogLease(file,options={}) {
 try {
  const home=path.resolve(options.homeDir||((process.env.ORCHESTRA_TEST_MODE==='1'&&process.env.ORCHESTRA_TEST_PROVIDER_ROOT)||os.homedir()));
  if(file!==path.join(home,'Library/Application Support/Cursor/User/globalStorage/state.vscdb'))return null;
  const signature=p=>{try{const s=fs.lstatSync(p);if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1||fs.realpathSync(p)!==p||process.getuid&&s.uid!==process.getuid())return null;return JSON.stringify([s.dev,s.ino,s.size,s.mtimeMs,s.ctimeMs]);}catch(e){return e.code==='ENOENT'?'absent':null;}};
  const dirs=[];for(let p=path.dirname(file);;p=path.dirname(p)){const st=fs.lstatSync(p);if(!st.isDirectory()||st.isSymbolicLink()||fs.realpathSync(p)!==p)return null;dirs.push([p,st.dev,st.ino]);if(p===home)break;if(!p.startsWith(home+path.sep))return null;}
  const before=[signature(file),signature(file+'-wal')];if(!before[0]||before[0]==='absent'||before[1]===null)return null;
  const current=()=>{try{return [signature(file),signature(file+'-wal')].every((v,i)=>v===before[i])&&dirs.every(([p,dev,ino])=>{const s=fs.lstatSync(p);return s.isDirectory()&&!s.isSymbolicLink()&&s.dev===dev&&s.ino===ino&&fs.realpathSync(p)===p;});}catch{return false;}};
  return current()?{current}:null;
 }catch{return null;}
}

module.exports = {
  cursorNativeComposerCte, cursorNativeAssistantEntryId, cursorNativeToolBubblesMatch, cursorNativeHeaderLogLease,
  cursorNativeMetadataOwnerConflict,
  readCursorNativeMetadata,
  cursorQuestionAcquisition,
  extractJsonObjectsFromBuffer,
  blobHasPendingAskQuestion,
  pendingAskQuestionStartedAtMs,
  pendingAskQuestionPayload,
  assistantTextFromBlobObjects,
  readChatDbDirLastAssistantText,
  findChatDbDir,
  readChatName,
  cursorComposerTitle,
  chatNameForConversation,
  readChatDbDirHeadPending,
  createCursorChatDbReader,
  SQLITE_BIN,
};
