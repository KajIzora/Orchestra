'use strict';

/*
 * agy_summaries.js — resolve a human chat TITLE for a Gemini "agy" (Antigravity) conversation by
 * reading Antigravity's on-disk summary stores. Two local sources, both keyed by conversation UUID:
 *
 *   agy-app  ~/.gemini/antigravity/agyhub_summaries_proto.pb
 *            A protobuf "hub" file (~1MB, rewritten live). No .proto schema is shipped, so we do a
 *            tolerant STRUCTURAL walk of the protobuf wire format. Every relevant field is
 *            length-delimited (wire type 2). The observed framing is:
 *              Hub     { repeated Entry entries = 1 }     // top level: repeated tag 0x0a
 *              Entry   { string conversation_id = 1;      //   tag 0x0a  → a 36-char UUID
 *                        Summary summary = 2 }            //   tag 0x12  → nested message
 *              Summary { string title = 1; ... }          //   first nested field, tag 0x0a
 *            We read ONLY Entry.field#1 (the UUID) and Summary.field#1 (the title). Protobuf
 *            serializes fields in ascending field-number order, so when a title is present it is the
 *            first byte of the Summary sub-message (tag 0x0a); an empty/omitted title simply leaves
 *            us with ''. Every other field is skipped by its declared length, so unknown or
 *            reordered fields never derail the walk. Corrupt/truncated runs abort that entry and we
 *            resync on the next top-level 0x0a tag.
 *
 *   agy-cli  ~/.gemini/antigravity-cli/conversation_summaries.db
 *            sqlite: table conversation_summaries(conversation_id TEXT PK, title TEXT NOT NULL, ...).
 *            Read by shelling out to the sqlite3 binary read-only (same approach as
 *            lib/cursor_chat_db.js). May legitimately be EMPTY (0 rows) — handled as "no titles".
 *
 * titleForConversation(conversationId, homeDir?, { surface }?) → the title, or '' when unknown. A non-empty title
 * from EITHER source wins; the proto hub (agy-app) is preferred over the cli db when both have one. An agy-cli
 * conversation (surface 'cli') is titled from the cli db alone: the app's hub indexes CLI conversations too, with the
 * prompt's first 200 characters as their summary title (H26 cli-22, 2026-10-26), which is not the CLI's own title.
 * The convId→title map is cached and only rebuilt when a source file's mtime/size changes (and at
 * most once per refresh window), so the hot poll path is a plain Map lookup, not a 1MB re-parse.
 * NEVER throws — any read/parse error yields '' / an empty map.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { agyDbReadTarget, agyDbWriteSignature } = require('./agy_db_sidecars');

const SQLITE_BIN = '/usr/bin/sqlite3';
const HUB_PARTS = ['.gemini', 'antigravity', 'agyhub_summaries_proto.pb'];
const CLI_DB_PARTS = ['.gemini', 'antigravity-cli', 'conversation_summaries.db'];

// Even when a source file is being rewritten live (the hub is), don't re-stat + re-parse more than
// this often. A title that appears a second late in the picker is invisible; a 1MB re-parse on every
// poll tick is not worth it.
const MIN_REFRESH_MS = 1500;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// -- protobuf helpers --------------------------------------------------------------------------

// Read a base-128 varint at offset `i`. Returns { value, next }. `value` is -1 on a truncated run
// (caller must bail). Uses multiplication rather than `<<` so a length past 2^31 can't wrap; all
// lengths here are far below 2^53.
function readVarint(buf, i) {
  let value = 0;
  let mul = 1;
  let n = 0;
  while (i + n < buf.length) {
    const byte = buf[i + n];
    value += (byte & 0x7f) * mul;
    n += 1;
    if ((byte & 0x80) === 0) return { value, next: i + n };
    mul *= 128;
    if (mul > Number.MAX_SAFE_INTEGER) break;
  }
  return { value: -1, next: i + n };
}

// Advance past one field whose tag starts at `j` and whose wire type is `wire`. Returns the offset
// after the field, or -1 if it can't be skipped safely (truncation / group wire types 3-4).
function skipField(buf, j, end, wire) {
  if (wire === 0) {
    const lv = readVarint(buf, j + 1);
    return lv.value < 0 ? -1 : lv.next;
  }
  if (wire === 1) return j + 1 + 8 <= end ? j + 1 + 8 : -1; // 64-bit
  if (wire === 5) return j + 1 + 4 <= end ? j + 1 + 4 : -1; // 32-bit
  if (wire === 2) {
    const lv = readVarint(buf, j + 1);
    if (lv.value < 0) return -1;
    const fend = lv.next + lv.value;
    return fend <= end ? fend : -1;
  }
  return -1; // groups / unknown wire type → bail
}

// Read the first field of a Summary sub-message [start,end) IF it is field #1, wire type 2 (the
// title). Returns the trimmed title, or '' when the first field isn't the title (empty/omitted) or
// the read is truncated.
function summaryTitle(buf, start, end) {
  if (start >= end || buf[start] !== 0x0a) return ''; // 0x0a = field 1, wire type 2
  const lv = readVarint(buf, start + 1);
  if (lv.value < 0) return '';
  const tstart = lv.next;
  const tend = tstart + lv.value;
  if (tend > end) return '';
  return buf.toString('utf8', tstart, tend).trim();
}

// Parse one Entry [start,end) and, if it yields a UUID conversation_id + non-empty title, record it.
function parseHubEntry(buf, start, end, map) {
  let convId = '';
  let title = '';
  let j = start;
  while (j < end) {
    const tag = buf[j];
    const wire = tag & 0x07;
    const field = tag >> 3;
    if (wire !== 2) {
      const nxt = skipField(buf, j, end, wire);
      if (nxt < 0) return;
      j = nxt;
      continue;
    }
    const lv = readVarint(buf, j + 1);
    if (lv.value < 0) return;
    const fstart = lv.next;
    const fend = fstart + lv.value;
    if (fend > end) return;
    if (field === 1 && !convId) {
      convId = buf.toString('utf8', fstart, fend).trim();
    } else if (field === 2 && !title) {
      title = summaryTitle(buf, fstart, fend);
    }
    j = fend;
  }
  if (convId && title && UUID_RE.test(convId)) {
    map.set(convId.toLowerCase(), title);
  }
}

// Tolerant structural walk of the agy hub .pb → Map<lowercased convId, title>. Never throws.
function parseHubProto(buf) {
  const map = new Map();
  if (!Buffer.isBuffer(buf) || buf.length === 0) return map;
  const n = buf.length;
  let i = 0;
  while (i < n) {
    // Top level: we only care about field #1, wire type 2 (tag 0x0a) = one Entry. Any other byte is
    // a resync point (skip it and keep scanning).
    if (buf[i] !== 0x0a) {
      i += 1;
      continue;
    }
    const lv = readVarint(buf, i + 1);
    if (lv.value < 0) break;
    const start = lv.next;
    const end = start + lv.value;
    if (lv.value < 2 || end > n) {
      i += 1;
      continue;
    }
    parseHubEntry(buf, start, end, map);
    i = end;
  }
  return map;
}

// -- sqlite (agy-cli) --------------------------------------------------------------------------

// Read conversation_summaries → { map: Map<lowercased convId, title>, unavailable }. Read-only (won't
// lock/checkpoint a live db). A missing db or an empty table is a definite empty map. Every read failure
// of an existing db (busy or locked, SQLITE_CANTOPEN, SQLITE_PROTOCOL, a -wal without a -shm, which is
// not opened at all, or unparseable output) is `unavailable: true`: its titles are unknown right now,
// not "no titles", and ensureMap keeps the previous ones without caching (W48, R24-9). The open is
// `file:…?mode=ro&readonly_shm=1` (lib/agy_db_sidecars.js: it never creates or writes the -shm). Never throws.
function readCliDb(dbPath) {
  const map = new Map();
  try {
    if (!fs.statSync(dbPath).isFile()) return { map, unavailable: false };
  } catch {
    return { map, unavailable: false }; // no cli summaries db: no titles
  }
  let target;
  try {
    // A checkpointed WAL-mode store with no sidecars (the CLI's summaries DB whenever no CLI runs) is read lock-free with
    // immutable=1; the read-only URI fails SQLITE_CANTOPEN there (H26 2026-10-26: every CLI title read empty).
    target = agyDbReadTarget(dbPath, { immutable: true });
  } catch {
    return { map, unavailable: true };
  }
  let out;
  try {
    out = execFileSync(
      SQLITE_BIN,
      [
        '-readonly',
        '-json',
        target,
        "SELECT conversation_id, title FROM conversation_summaries WHERE title <> '';",
      ],
      { maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }
    );
  } catch {
    return { map, unavailable: true }; // locked/busy, CANTOPEN, PROTOCOL, no such table, or sqlite3 absent
  }
  const text = String(out || '').trim();
  if (!text) return { map, unavailable: false };
  let rows;
  try {
    rows = JSON.parse(text);
  } catch {
    return { map, unavailable: true };
  }
  if (!Array.isArray(rows)) return { map, unavailable: true };
  for (const row of rows) {
    const id = row && typeof row.conversation_id === 'string' ? row.conversation_id.trim() : '';
    const title = row && typeof row.title === 'string' ? row.title.trim() : '';
    if (id && title) map.set(id.toLowerCase(), title);
  }
  return { map, unavailable: false };
}

// The cli summaries map alone (an unreadable DB reads as empty here; ensureMap keeps the previous titles).
function parseCliDb(dbPath) {
  return readCliDb(dbPath).map;
}

// -- cached map --------------------------------------------------------------------------------

function statSig(p) {
  try {
    const st = fs.statSync(p);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return ''; // missing file → empty signature (still a valid, stable key)
  }
}

// Build the merged convId→title map for a home dir. The cli db is applied first, then the proto hub
// overrides it, so a title present in BOTH sources resolves to the hub's (agy-app preferred). Both
// helpers only ever contribute non-empty titles, so a missing entry in one source never blanks the
// other. Never throws.
function buildMapParts(homeDir, previousCli = null) {
  const map = new Map();
  let cli = new Map();
  let hub = new Map();
  let cliUnavailable = false;
  try {
    const read = readCliDb(path.join(homeDir, ...CLI_DB_PARTS));
    cliUnavailable = read.unavailable;
    // W48/R24-1, R24-9: a cli DB not readable now keeps the titles it last gave (never an emptied map).
    cli = cliUnavailable && previousCli ? previousCli : read.map;
    for (const [k, v] of cli) map.set(k, v);
  } catch {
    /* best-effort */
  }
  try {
    const buf = fs.readFileSync(path.join(homeDir, ...HUB_PARTS));
    hub = parseHubProto(buf);
    for (const [k, v] of hub) map.set(k, v);
  } catch {
    /* best-effort */
  }
  return { map, cli, hub, cliUnavailable };
}

function buildMap(homeDir) {
  return buildMapParts(homeDir).map;
}

// Single-slot cache: the production hot path uses exactly one home dir. Rebuilds only when a source
// file changes, and at most once per MIN_REFRESH_MS even while the hub is rewritten live. A different home dir
// (tests / verification) simply forces a rebuild.
// The cli db's key is its write signature (main file + -wal, lib/agy_db_sidecars.js): CLI 1.5.14 writes a new title
// into conversation_summaries.db-wal only, and a key on the main file's mtime/size never saw it (parallel-root-
// attribution run-05, 2026-11-24: a title written before the link served empty 20 times over 5 s). A change of the
// cli db alone re-reads the cli db alone: the app's hub (about 1 MB) is re-read only when the hub itself changed.
let cache = { homeDir: null, hubSig: null, cliSig: null, cliUnavailable: false, map: new Map(), cli: new Map(), hub: new Map(),
  builtAtMs: 0, cliCheckedAtMs: 0 };
// A cli lookup that misses rechecks the cli db's write signature at most once per this floor (two lstats), and
// re-reads the cli db only when it was written since: a burst of lookups for untitled rows costs one check, and a
// live writer at most one cli read per floor.
const CLI_RECHECK_FLOOR_MS = 500;

function mergedMap(cli, hub) {
  const map = new Map(cli);
  for (const [k, v] of hub) map.set(k, v);
  return map;
}

function rebuildCli(homeDir, cliSig, now) {
  let read;
  try { read = readCliDb(path.join(homeDir, ...CLI_DB_PARTS)); } catch { read = { map: new Map(), unavailable: true }; }
  // W48/R24-1, R24-9: a cli DB not readable now keeps the titles it last gave (never an emptied map), and is not cached
  // against its signature (the next refresh window reads it again).
  const cli = read.unavailable ? cache.cli : read.map;
  cache = { ...cache, cli, map: mergedMap(cli, cache.hub), cliSig: read.unavailable ? null : cliSig,
    cliUnavailable: !!read.unavailable, cliCheckedAtMs: now }; // builtAtMs is the refresh window's (hub included)
}

// The cached parts for a home dir (the merged map, and the cli db's own titles).
function ensureParts(homeDir, wantedCliId = '') {
  ensureMap(homeDir);
  const now = Date.now();
  if (wantedCliId && !cache.cli.has(wantedCliId) && cache.homeDir === homeDir && cache.cliSig !== null
    && now - cache.cliCheckedAtMs >= CLI_RECHECK_FLOOR_MS) {
    cache.cliCheckedAtMs = now;
    const cliSig = agyDbWriteSignature(path.join(homeDir, ...CLI_DB_PARTS));
    if (cliSig !== cache.cliSig) rebuildCli(homeDir, cliSig, now);
  }
  return cache;
}

function ensureMap(homeDir) {
  const now = Date.now();
  if (cache.homeDir === homeDir && cache.hubSig !== null && now - cache.builtAtMs < MIN_REFRESH_MS) {
    return cache.map;
  }
  const hubSig = statSig(path.join(homeDir, ...HUB_PARTS));
  const cliSig = agyDbWriteSignature(path.join(homeDir, ...CLI_DB_PARTS));
  if (cache.homeDir === homeDir && cache.hubSig === hubSig) {
    if (cache.cliSig === cliSig && !cache.cliUnavailable) {
      cache.builtAtMs = now; // unchanged files → keep the map, refresh the throttle window
      return cache.map;
    }
    rebuildCli(homeDir, cliSig, now); // the cli db alone changed (or was unreadable): re-read it alone
    cache.builtAtMs = now;
    return cache.map;
  }
  let parts;
  try {
    parts = buildMapParts(homeDir, cache.homeDir === homeDir ? cache.cli : null);
  } catch {
    parts = { map: new Map(), cli: new Map(), hub: new Map(), cliUnavailable: false };
  }
  cache = { homeDir, hubSig, cliSig: parts.cliUnavailable ? null : cliSig, cliUnavailable: !!parts.cliUnavailable,
    map: parts.map, cli: parts.cli, hub: parts.hub || new Map(), builtAtMs: now, cliCheckedAtMs: now };
  return parts.map;
}

/**
 * titleForConversation(conversationId, homeDir?) → the human chat title for an agy conversation, or
 * '' if unknown. Backed by a cached convId→title map (invalidated by the .pb/.db mtime). Never throws.
 */
function titleForConversation(conversationId, homeDir = os.homedir(), options = {}) {
  try {
    const id = String(conversationId || '').trim().toLowerCase();
    if (!id) return '';
    const surface = String(options?.surface || '').trim().toLowerCase();
    if (surface === 'cli' || surface === 'agy-cli') return ensureParts(homeDir || os.homedir(), id).cli.get(id) || '';
    return ensureMap(homeDir || os.homedir()).get(id) || '';
  } catch {
    return '';
  }
}

// Drop the cache (tests / long-lived processes that want to force a re-read).
function clearCache() {
  cache = { homeDir: null, hubSig: null, cliSig: null, cliUnavailable: false, map: new Map(), cli: new Map(), hub: new Map(),
    builtAtMs: 0, cliCheckedAtMs: 0 };
}

module.exports = {
  titleForConversation,
  parseHubProto,
  parseCliDb,
  buildMap,
  clearCache,
  SQLITE_BIN,
};
