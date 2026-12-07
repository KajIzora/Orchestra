'use strict';

// ChatGPT server conversations: ChatGPT project names, read only, from the ChatGPT app's own state
// file ~/.codex/.codex-global-state.json (26.1013, 2026-10-21):
//   electron-persisted-atom-state["chatgpt-sidebar-state-v2"][<account id>].projects[] = { id: "g-p-<32 hex>", name, … }
// This is the list the app's ChatGPT sidebar renders, and its `name` is the text of the project chip
// the conversation header shows (live WC-A: "OrchestraTestEnv" for g-p-e653…). The lowercase slug in
// a /g/<id>-<slug>/c/ route is display text derived from it and is never used as the name.
//
// Only an exact id is ever resolved, and only when every account's entry for that id agrees on one
// name; a missing, unreadable, oversized or malformed file yields no names (served location then
// falls back to the run-location wording; see lib/chatgpt_server_conversation_watch.js).
//
// The same file also carries each conversation's latest client-sent turn (26.1016, gap-fill GF-CH1,
// 2026-10-22): electron-persisted-atom-state["chatgpt-conversation-resume-tokens-v1"] is keyed by
// JSON [JSON [<user id>, <workspace id>], <conversation id>] and holds { promptMessageId, turnTraceId,
// expiresAtMs, token } for the turn's response stream. The app rewrites it when a turn is sent — a first
// turn (21:18:16.828, 0.14 s after the route line) and a Chat FOLLOW-UP (21:20:28.879, ~1 s after the
// send; new turnTraceId, the token's iat = the send second) — and prunes expired entries. A server-side
// scheduled wake-up writes none (CH-I). Only the conversation id, the account hash (sha256 of
// 'chatgpt:<workspace>:<user>', the catalog's own host_id form), a hash of the turnTraceId and the
// token's iat are kept; the token itself is never stored or returned.
//
// WHICH STORE (26.1120.50957, 2026-11-29): the app stopped writing the JSON file
// and keeps these atoms in ~/.codex/.codex-global-state.sqlite instead: table settings (scope, key, value), scope
// "electron-owner-atoms:<owner hash>", key "chatgpt-conversation-resume-tokens-v1" / "chatgpt-sidebar-state-v2", value
// the same JSON the file's electron-persisted-atom-state held. The database is read first (read only, sqlite3
// -readonly, only those two keys); the JSON file when the database is absent or holds neither key. A database read
// that fails (no sqlite3, timeout, busy, malformed value) is never cached and falls back to the JSON file only when
// that file is newer than the database and its WAL; otherwise the reader reports project_state_db_unreadable. Reading
// the stale file made every Chat and Work-cloud follow-up turn invisible (live r2-chat-can-01, 2026-11-29).
// Owner scopes merge deterministically: per resume-token key the entry with the latest iat; sidebar projects of one
// account are pooled so a name the scopes disagree on is dropped (chatGptProjectNames' agreement rule).
// Known limit: the JSON file is consulted only when the database is absent, empty or failing; a later build that went
// back to writing the JSON while the database keeps old atoms would need the two merged by token iat.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { execFile } = require('node:child_process');

const DEFAULT_PATH = path.join(os.homedir(), '.codex', '.codex-global-state.json');
const DEFAULT_DB_PATH = path.join(os.homedir(), '.codex', '.codex-global-state.sqlite');
const ATOM_KEYS = ['chatgpt-conversation-resume-tokens-v1', 'chatgpt-sidebar-state-v2'];
const DB_SQL = `SELECT scope, key, value FROM settings WHERE scope LIKE 'electron-owner-atoms:%' AND key IN (${ATOM_KEYS.map(key => `'${key}'`).join(',')})`;
const MAX_BYTES = 32 * 1024 * 1024;
const PROJECT_ID = /^g-p-[0-9a-f]{32}$/;
const MAX_NAME = 200;
const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ACCOUNT_PART = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_TOKENS = 500;
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');

/** Map project id → name from a parsed state object (ids with conflicting names are left out). */
function chatGptProjectNames(state) {
  const byAccount = state?.['electron-persisted-atom-state']?.['chatgpt-sidebar-state-v2'];
  const names = new Map();
  const conflicted = new Set();
  if (!byAccount || typeof byAccount !== 'object' || Array.isArray(byAccount)) return names;
  for (const account of Object.values(byAccount)) {
    for (const project of Array.isArray(account?.projects) ? account.projects : []) {
      const id = project?.id;
      const name = typeof project?.name === 'string' ? project.name.replace(/\s+/g, ' ').trim() : '';
      if (!PROJECT_ID.test(id || '') || !name || name.length > MAX_NAME) continue;
      if (names.has(id) && names.get(id) !== name) conflicted.add(id);
      names.set(id, name);
    }
  }
  for (const id of conflicted) names.delete(id);
  return names;
}

/**
 * The latest client-sent turn per conversation from the resume-token map: [{ id, account_sha256,
 * trace_sha256, started_ms }] (started_ms = the token's iat, whole seconds). Malformed entries are left out.
 */
function chatGptTurnTokens(state) {
  const map = state?.['electron-persisted-atom-state']?.['chatgpt-conversation-resume-tokens-v1'];
  const out = [];
  if (!map || typeof map !== 'object' || Array.isArray(map)) return out;
  for (const [key, value] of Object.entries(map)) {
    if (out.length >= MAX_TOKENS) break;
    let account; let id;
    try { [account, id] = JSON.parse(key); } catch { continue; }
    let user; let workspace;
    try { [user, workspace] = JSON.parse(account); } catch { continue; }
    if (!THREAD_ID.test(String(id || '')) || !ACCOUNT_PART.test(String(user || '')) || !ACCOUNT_PART.test(String(workspace || ''))) continue;
    const trace = typeof value?.turnTraceId === 'string' ? value.turnTraceId : '';
    const parts = typeof value?.token === 'string' ? value.token.split('.') : [];
    let iat;
    try { iat = JSON.parse(Buffer.from(parts[1] || '', 'base64url').toString('utf8'))?.iat; } catch { continue; }
    if (!trace || trace.length > 128 || !Number.isInteger(iat) || iat <= 0) continue;
    out.push({ id, account_sha256: sha256(`chatgpt:${workspace}:${user}`), trace_sha256: sha256(trace).slice(0, 32),
      started_ms: iat * 1000 });
  }
  return out;
}

function defaultDbQuery(dbPath, sql) {
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/sqlite3', ['-readonly', '-json', `file:${dbPath}?mode=ro`, sql],
      { encoding: 'utf8', timeout: 3000, maxBuffer: MAX_BYTES }, (err, out) => {
        if (err) return reject(err);
        try { resolve(out.trim() ? JSON.parse(out) : []); } catch (parseErr) { reject(parseErr); }
      });
  });
}

function tokenIat(entry) {
  const parts = typeof entry?.token === 'string' ? entry.token.split('.') : [];
  try { const iat = JSON.parse(Buffer.from(parts[1] || '', 'base64url').toString('utf8'))?.iat; return Number.isInteger(iat) ? iat : -1; } catch { return -1; }
}

/**
 * The state object (electron-persisted-atom-state with the two atoms) from settings rows, merged across owner scopes
 * in scope order: a resume-token key keeps the entry with the latest iat; one account's sidebar projects are pooled.
 * null when no row holds either atom. Throws on a value that is not JSON (a failed read, never cached).
 */
function stateFromSettingsRows(rows) {
  const atoms = {};
  const sorted = (Array.isArray(rows) ? rows : []).filter(row => ATOM_KEYS.includes(row?.key) && typeof row?.value === 'string')
    .sort((a, b) => String(a.scope).localeCompare(String(b.scope)));
  for (const row of sorted) {
    const value = JSON.parse(row.value);
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const into = atoms[row.key] ||= {};
    for (const [key, entry] of Object.entries(value)) {
      if (!(key in into)) into[key] = entry;
      else if (row.key === 'chatgpt-conversation-resume-tokens-v1') { if (tokenIat(entry) > tokenIat(into[key])) into[key] = entry; }
      else {
        const prev = into[key];
        const pool = [...(Array.isArray(prev?.projects) ? prev.projects : []), ...(Array.isArray(entry?.projects) ? entry.projects : [])];
        into[key] = { ...(prev && typeof prev === 'object' ? prev : {}), projects: pool };
      }
    }
  }
  return Object.keys(atoms).length ? { 'electron-persisted-atom-state': atoms } : null;
}

// The state object from the JSON file: up to 26.1016 the atoms sit under electron-persisted-atom-state; 26.1106 (the file's
// last writer before the database) keeps them under top-level electron-owner-atoms:<owner hash> keys. Both layouts go
// through the same scope merge as the database rows.
function stateFromFile(parsed) {
  const rows = [];
  const add = (scope, atoms) => {
    if (!atoms || typeof atoms !== 'object' || Array.isArray(atoms)) return;
    for (const key of ATOM_KEYS) if (atoms[key] !== undefined) rows.push({ scope, key, value: JSON.stringify(atoms[key]) });
  };
  add('electron-persisted-atom-state', parsed?.['electron-persisted-atom-state']);
  for (const [scope, atoms] of Object.entries(parsed && typeof parsed === 'object' ? parsed : {})) {
    if (scope.startsWith('electron-owner-atoms:')) add(scope, atoms);
  }
  return stateFromSettingsRows(rows) || {};
}

function createChatGptProjectReader(options = {}) {
  const file = options.path || DEFAULT_PATH;
  // The database path is used only by default or when given: a reader pointed at a JSON file (tests, replay) reads it alone.
  const dbPath = options.dbPath || (options.path ? null : DEFAULT_DB_PATH);
  const dbQuery = options.dbQuery || defaultDbQuery;
  const fsp = (options.fs || fs).promises;
  let last = null;
  let lastDb = null;
  const dbUnreadable = { status: { available: false, error: 'project_state_db_unreadable' }, names: new Map(), turns: [] };

  // { kind: 'absent' } no database; { kind: 'empty' } read, neither atom; { kind: 'ok', out }; { kind: 'error', newest }.
  // Only absent/empty/ok results are cached (by the db and -wal stat); a failed read is retried next time.
  async function readDb() {
    if (!dbPath) return { kind: 'absent' };
    const stats = await Promise.all([dbPath, `${dbPath}-wal`].map(item => fsp.stat(item).then(st => st, () => null)));
    if (!stats[0]) return { kind: 'absent' };
    const key = stats.map(st => (st ? `${st.ino}:${st.size}:${st.mtimeMs}` : '-')).join('|');
    if (lastDb && lastDb.key === key) return lastDb.result;
    const newest = Math.max(...stats.map(st => (st ? st.mtimeMs : 0)));
    let result;
    try {
      const state = stateFromSettingsRows(await dbQuery(dbPath, DB_SQL));
      result = state ? { kind: 'ok', out: { status: { available: true, error: '' }, names: chatGptProjectNames(state), turns: chatGptTurnTokens(state) } }
        : { kind: 'empty' };
    } catch (err) {
      // A database without the settings table (an empty file, another schema) holds neither atom: cached as empty.
      if (/no such (table|column)/i.test(String(err?.message || ''))) result = { kind: 'empty' };
      else return { kind: 'error', newest };
    }
    lastDb = { key, result };
    return result;
  }

  async function readFile() {
    let stat;
    try { stat = await fsp.stat(file); } catch { return { stat: null, out: { status: { available: false, error: 'project_state_missing' }, names: new Map(), turns: [] } }; }
    const key = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    if (last && last.key === key) return { stat, out: last.out };
    let out;
    if (stat.size > MAX_BYTES) out = { status: { available: false, error: 'project_state_oversized' }, names: new Map(), turns: [] };
    else {
      try {
        const state = stateFromFile(JSON.parse(await fsp.readFile(file, 'utf8')));
        out = { status: { available: true, error: '' }, names: chatGptProjectNames(state), turns: chatGptTurnTokens(state) };
      } catch { out = { status: { available: false, error: 'project_state_unreadable' }, names: new Map(), turns: [] }; }
    }
    last = { key, out };
    return { stat, out };
  }

  /** `{ status: { available, error }, names: Map, turns: [] }`, re-parsed only when the store changed. */
  async function read() {
    const db = await readDb();
    if (db.kind === 'ok') return db.out;
    const fromFile = await readFile();
    if (db.kind === 'error' && !(fromFile.stat && fromFile.stat.mtimeMs > db.newest)) {
      // One object while the failure repeats, so the tracker does not re-ingest an empty read every poll.
      return dbUnreadable;
    }
    return fromFile.out;
  }

  return { read };
}

module.exports = { createChatGptProjectReader, chatGptProjectNames, chatGptTurnTokens, stateFromSettingsRows, stateFromFile, DEFAULT_PATH, DEFAULT_DB_PATH };
