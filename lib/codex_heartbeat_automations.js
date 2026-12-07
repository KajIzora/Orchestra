'use strict';

// ChatGPT Work local (chatgpt-work) and Codex Desktop (codex-desktop) scheduled wake-ups (displayed item
// native_schedules): the Codex app's heartbeat automations bound to the watch's own thread. Measured on ChatGPT.app
// 26.1016.62342 (21477), 2026-10-24, from the app bundle, the local store and GF-W22 (gfw22-one-time-wake, created
// and deleted by its own thread); no value is recorded here.
//
// CODEX DESKTOP (2026-10-26, same app build). A Codex-mode thread of the same app (rollout originator "Codex
// Desktop", source vscode) calls the same app tool and gets the same two records, with target_thread_id = its own
// thread: the test Mac's store holds three such heartbeats (D15, D17, D31 of the 2026-10-14 Codex Desktop proof, core
// 0.162.0-alpha.17.2), each naming a Codex Desktop rollout's session_meta id, and the app's scheduler woke those
// threads (task_started turn_trigger automation_heartbeat_scheduled, then a <heartbeat><automation_id> user
// message). The scheduler is the app's (main bundle: readThread(targetThreadId), "Heartbeat automation skipped:
// thread missing", "... blocked by renderer state" re-defers next_run_at while the thread is busy), so the same
// definition-plus-row reading serves both routes. Codex CLI watches are not served: the CLI cannot create one (its
// 0.162.1 binary has no automation_update, target_thread_id or automation_heartbeat_scheduled; the C20 tool census
// found none), and SSH Desktop threads run a remote core without the app tool (native absence on that route).
//
// HOW A THREAD SCHEDULES ITSELF. The agent calls the app tool mcp__codex_app__automation_update({ mode: 'create',
// kind: 'heartbeat', destination: 'thread', name, prompt, rrule, status }) (code-mode exec cell in the rollout; its
// output names { automationId, mode, status }). The app stores the automation twice:
//   ~/.codex/automations/<id>/automation.toml   the definition, written atomically by the app (tmp + rename):
//                                               version, id, kind 'heartbeat', name, prompt, status (ACTIVE |
//                                               PAUSED), rrule, target_thread_id (= the calling thread: the rollout
//                                               session_meta id), created_at, updated_at (epoch ms)
//   ~/.codex/sqlite/codex.db automations        the scheduler row joined by id: the same definition columns plus
//   (earlier: codex-dev.db)                     next_run_at / last_run_at (epoch ms), next_run_nominal_at and, once
//                                               migrated, account_id / user_id / installation_id
// The app's own list (its Scheduled view) is the TOML definition joined with that row; the scheduler wakes
// target_thread_id at next_run_at and then records last_run_at and the following next_run_at. Deleting removes
// both. Nothing here writes either store.
//
// WHICH STORE (2026-11-11). ChatGPT.app 26.1027 created ~/.codex/sqlite/codex.db (2026-11-02) and stopped writing
// codex-dev.db (last write 2026-10-30); on both test Macs codex.db holds the same automations columns (plus
// remote_host) and the current rows, while codex-dev.db keeps its last state. The store is chosen by its record shape,
// not by the app version: every store file present whose automations table has the selected columns is read (a store
// without that table or a column is not this kind of store and is passed over), and a row is served only when the
// app's TOML agrees with it. When agreeing copies of one automation are in two stores, the one whose scheduler state is
// furthest along (last_run_at, then next_run_at; the scheduler only moves them forward) is served; a DELETED copy in
// any store serves nothing for that id. A store of the expected shape that cannot be read fails the whole reading
// closed (it may hold the current state), as any failed query does.
//
// BINDING (fail closed). Served only for an exact Work-local watch (lib/watch_attribution.js isChatGptWorkWatch),
// for its own thread id (lib/live_feed_work_rollout.js workParentId), or an exact local Codex Desktop root watch
// (surface 'desktop', not ssh, no host, local execution, not a spawned worker) whose session id names the same
// thread as its rollout file name (desktopThreadId). The row query is keyed by that id (kind
// 'heartbeat', target_thread_id = id), and each automation needs its TOML at the computed path to agree with the
// row: same id, kind, target_thread_id, status, name, rrule and updated_at, a regular file (no symlink), version 1.
// A disagreement (mid-write, edited, foreign) serves nothing for that automation; DELETED rows are skipped. The
// account binding is the row's own owner (account and user, served only as a hash) when stated, otherwise
// 'local-unowned' (the app treats owner-less rows as this installation's).
//
// STATE. PAUSED is 'paused'; ACTIVE with a recorded next run is 'active' (pending) with next_run_at; ACTIVE with no
// next run recorded is 'unknown' (no_next_run). The rrule is served verbatim: the app's scheduler computes runs from
// it (a COUNT=1 heartbeat keeps a next run while it stays ACTIVE, so no one-shot claim is made here). A rule that
// states its own recurrence (a FREQ with no COUNT, or a COUNT above 1: rruleRepeats) is served one_shot false, the
// row's "repeating" mark.
//
// FRESHNESS. observed_at is the record's own newest clock (updated_at or last_run_at: when the app last wrote its
// state). The store is read off the feed path: the row query (/usr/bin/sqlite3 under the no-write open rule of
// lib/agy_db_sidecars.js) and the TOML reads run in the background at most once per refreshMs per thread; a reading
// older than maxReadAgeMs, a failed query or an unreadable store serves nothing, so the board never shows a schedule
// from a store it can no longer read.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { isChatGptWorkWatch } = require('./watch_attribution');
const { agyDbReadTarget } = require('./agy_db_sidecars');
const { MAX_TASKS, MAX_TITLE, MAX_SCHEDULE, oldestObservedAt } = require('./native_schedules');

const SOURCE = 'codex-heartbeat-automations';
const PLATFORM = 'chatgpt-work';
const DESKTOP_PLATFORM = 'codex-desktop';
const PLATFORMS = Object.freeze([PLATFORM, DESKTOP_PLATFORM]);
const BINDING = 'heartbeat-target-thread';
const ACCOUNT_OWNER = 'automation-owner';
const ACCOUNT_UNOWNED = 'local-unowned';
const DEFAULT_AUTOMATIONS_DIR = () => path.join(os.homedir(), '.codex', 'automations');
// The app's current store first, then the earlier one (WHICH STORE above).
const DEFAULT_DBS = () => ['codex.db', 'codex-dev.db'].map(name => path.join(os.homedir(), '.codex', 'sqlite', name));
const TOML_NAME = 'automation.toml';
const MAX_TOML_BYTES = 64 * 1024;
const MAX_ROWS = 32;
const MAX_THREADS = 64;
const REFRESH_MS = 10 * 1000;
const MAX_READ_AGE_MS = 60 * 1000;
const QUERY_TIMEOUT_MS = 3000;

const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const AUTOMATION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const STATUSES = new Set(['ACTIVE', 'PAUSED', 'DELETED']);
const ROW_COLUMNS = 'id, name, status, rrule, next_run_at, last_run_at, created_at, updated_at, kind, target_thread_id, account_id, user_id';

const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
const iso = ms => new Date(ms).toISOString();
const epochMs = value => Number.isSafeInteger(value) && value > 0 ? value : 0;

/** The Work watch's own thread id (lib/live_feed_work_rollout.js workParentId), or ''. */
function workThreadId(watch) {
  if (!isChatGptWorkWatch(watch)) return '';
  // Required at call time: that module loads the live-feed stats layer, which loads this one.
  const id = require('./live_feed_work_rollout').workParentId(watch);
  return typeof id === 'string' && THREAD_ID.test(id) ? id : '';
}

/** An exact local Codex Desktop root watch (the shape only; desktopThreadId binds its thread). */
function isCodexDesktopHeartbeatWatch(w) {
  if (!object(w) || w.kind !== 'ide_agent' || w.provider !== 'codex' || w.surface !== 'desktop' || isChatGptWorkWatch(w)) return false;
  if ((w.source != null && w.source !== '' && w.source !== 'local') || w.host || w.remote_host || w.remoteHost) return false;
  if (['execution_mode', 'executionMode'].some(key => w[key] != null && w[key] !== 'local')) return false;
  // A stated originator must be a Codex Desktop one (lib/codex_tracker.js normalizeCodexSurface); a contradiction
  // (a Work or CLI originator on a desktop-surfaced watch) binds nothing.
  for (const key of ['codex_originator', 'originator']) {
    if (w[key] == null || w[key] === '') continue;
    if (typeof w[key] !== 'string' || require('./codex_tracker').normalizeCodexSurface(w[key], '') !== 'desktop') return false;
  }
  // A spawned worker's thread is not the watched root (its heartbeat would wake the worker, not this watch).
  if (['thread_source', 'threadSource'].some(key => w[key] != null && !['user', 'root'].includes(w[key]))) return false;
  return !w.parent_thread_id && !w.parentThreadId && !w.is_subagent && !w.isSubagent;
}

/**
 * The Codex Desktop watch's own thread id, or '': its rollout file name's thread (lib/codex_tracker.js
 * rolloutThreadId), which its session id must name too (the thread id itself, as the Desktop link stamps it, or the
 * rollout's own basename); any stated thread/conversation id must agree. Nothing else names the thread.
 */
function desktopThreadId(watch) {
  if (!isCodexDesktopHeartbeatWatch(watch)) return '';
  const file = typeof watch.transcript_path === 'string' ? watch.transcript_path : '';
  // Required at call time, like workThreadId: the tracker is a large module this stats reader need not load early.
  const thread = file ? require('./codex_tracker').rolloutThreadId(file) : '';
  if (!thread || !THREAD_ID.test(thread)) return '';
  const base = path.basename(file, '.jsonl');
  const sid = typeof watch.session_id === 'string' ? watch.session_id : '';
  if (sid !== thread && sid !== base && sid !== `${base}.jsonl`) return '';
  if (['thread_id', 'threadId', 'conversation_id', 'conversationId'].some(key => watch[key] != null && watch[key] !== thread)) return '';
  return thread;
}

/** The heartbeat route of a watch: { platform, threadId } (threadId '' when unbound), or null when excluded. */
function heartbeatBinding(watch) {
  if (isChatGptWorkWatch(watch)) return { platform: PLATFORM, threadId: workThreadId(watch) };
  if (isCodexDesktopHeartbeatWatch(watch)) return { platform: DESKTOP_PLATFORM, threadId: desktopThreadId(watch) };
  return null;
}

/** The scheduler-row query for one validated thread id (the id is the only interpolated value). */
function heartbeatSql(threadId) {
  if (typeof threadId !== 'string' || !THREAD_ID.test(threadId)) throw new Error('invalid thread id');
  return `SELECT ${ROW_COLUMNS} FROM automations WHERE kind = 'heartbeat' AND target_thread_id = '${threadId}' `
    + `ORDER BY id LIMIT ${MAX_ROWS + 1}`;
}

// The store is opened by the no-write rule every native SQLite reader uses (lib/agy_db_sidecars.js, "any provider's
// DB"): mode=ro&readonly_shm=1 beside sidecars, immutable=1 with none, never at all for a -wal without a -shm, so a
// read can neither create nor rewrite the app's -shm, also while the app is not running.
function defaultQuery(dbPath, sql) {
  return new Promise((resolve, reject) => {
    let target;
    try { target = agyDbReadTarget(dbPath, { immutable: true }); } catch (error) { reject(error); return; }
    execFile('/usr/bin/sqlite3', ['-readonly', '-cmd', '.timeout 100', '-json', target, sql],
      { encoding: 'utf8', timeout: QUERY_TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (err, out) => {
        if (err) return reject(err);
        try { resolve(out.trim() ? JSON.parse(out) : []); } catch (parseErr) { reject(parseErr); }
      });
  });
}

/** Did the query fail because the store has no automations table or no selected column (not this kind of store)? */
function storeShapeMismatch(error) {
  return /\bno such (table|column)\b/i.test(String(error?.message || ''));
}

/** Is row `a`'s scheduler state further along than row `b`'s (the scheduler only moves them forward)? */
function schedulerAhead(a, b) {
  return a.last_ms !== b.last_ms ? a.last_ms > b.last_ms : a.next_ms > b.next_ms;
}

/** A TOML basic string exactly as the app writes it ("…" with \\ \n \r \t \" escapes only), or null. */
function tomlString(value) {
  if (!/^"(?:[^"\\\n\r]|\\[\\nrt"])*"$/.test(value)) return null;
  return value.slice(1, -1).replace(/\\([\\nrt"])/g, (_, c) => ({ '\\': '\\', n: '\n', r: '\r', t: '\t', '"': '"' })[c]);
}

/**
 * The app's own automation.toml (one `key = value` per line: basic strings, integers, booleans), or null. Arrays and
 * inline tables belong to cron automations only and are refused here, as is any other syntax.
 */
function parseAutomationToml(text) {
  if (typeof text !== 'string' || !text || text.length > MAX_TOML_BYTES) return null;
  const out = {};
  for (const line of text.split('\n')) {
    if (!line) continue;
    // Keys are lower-case words with digits after the first letter (ChatGPT.app 26.1106 adds model_prompt_sha256).
    const match = /^([a-z_][a-z0-9_]{0,63}) = (.+)$/.exec(line);
    if (!match || Object.hasOwn(out, match[1])) return null;
    const [, key, value] = match;
    let parsed;
    if (value.startsWith('"')) parsed = tomlString(value);
    else if (/^-?\d{1,16}$/.test(value)) parsed = Number(value);
    else if (value === 'true' || value === 'false') parsed = value === 'true';
    else parsed = null;
    if (parsed === null || (typeof parsed === 'number' && !Number.isSafeInteger(parsed))) return null;
    out[key] = parsed;
  }
  return out;
}

const rruleBody = value => typeof value === 'string' ? value.trim().replace(/^RRULE:/i, '') : '';

/**
 * Does the rule itself state a recurrence (pure, record shape)? Its RRULE part (the whole value, or the line after a
 * DTSTART) names a FREQ and no COUNT, or a COUNT above 1. A COUNT=1 rule, or one this cannot read, makes no claim.
 */
function rruleRepeats(rrule) {
  if (typeof rrule !== 'string') return false;
  const line = rrule.split(/\r?\n/).map(part => part.trim()).find(part => /^RRULE:/i.test(part) || /(^|;)FREQ=/i.test(part)) || '';
  const fields = {};
  for (const pair of line.replace(/^RRULE:/i, '').split(';')) {
    const match = /^([A-Za-z]+)=(.+)$/.exec(pair.trim());
    if (match) fields[match[1].toUpperCase()] = match[2].trim();
  }
  if (!/^(SECONDLY|MINUTELY|HOURLY|DAILY|WEEKLY|MONTHLY|YEARLY)$/i.test(fields.FREQ || '')) return false;
  if (fields.COUNT === undefined) return true;
  return /^\d{1,9}$/.test(fields.COUNT) && Number(fields.COUNT) > 1;
}

/** One scheduler row (pure): the validated fields, or null. */
function heartbeatRow(raw, threadId) {
  if (!object(raw) || typeof raw.id !== 'string' || !AUTOMATION_ID.test(raw.id) || raw.id === '.' || raw.id === '..') return null;
  if (raw.kind !== 'heartbeat' || raw.target_thread_id !== threadId || !STATUSES.has(raw.status)) return null;
  if (typeof raw.name !== 'string' || !raw.name.trim() || raw.name.length > 1000) return null;
  if (typeof raw.rrule !== 'string' || !rruleBody(raw.rrule) || raw.rrule.length > 1000) return null;
  const createdMs = epochMs(raw.created_at);
  const updatedMs = epochMs(raw.updated_at);
  if (!createdMs || !updatedMs) return null;
  for (const key of ['next_run_at', 'last_run_at']) if (raw[key] != null && !epochMs(raw[key])) return null;
  for (const key of ['account_id', 'user_id']) if (raw[key] != null && (typeof raw[key] !== 'string' || !raw[key] || raw[key].length > 256)) return null;
  return { id: raw.id, name: raw.name.trim(), status: raw.status, rrule: raw.rrule.trim(), next_ms: epochMs(raw.next_run_at),
    last_ms: epochMs(raw.last_run_at), created_ms: createdMs, updated_ms: updatedMs,
    account_id: raw.account_id ?? null, user_id: raw.user_id ?? null };
}

/** Does the app's TOML definition agree with its scheduler row (pure)? */
function tomlAgrees(toml, row, threadId) {
  return object(toml) && (toml.version === undefined || toml.version === 1) && toml.id === row.id && toml.kind === 'heartbeat'
    && toml.target_thread_id === threadId && toml.status === row.status && typeof toml.name === 'string'
    && toml.name.trim() === row.name && rruleBody(toml.rrule) === rruleBody(row.rrule)
    && toml.created_at === row.created_ms && toml.updated_at === row.updated_ms;
}

/** The served task of one agreeing automation (pure). */
function heartbeatTask(row, tomlBytes) {
  const state = row.status === 'PAUSED' ? 'paused' : row.next_ms ? 'active' : 'unknown';
  const task = { task_id: row.id, title: row.name.slice(0, MAX_TITLE).trim(), native_state: state };
  if (state === 'unknown') task.state_reason = 'no_next_run';
  task.schedule = row.rrule.slice(0, MAX_SCHEDULE).trim();
  // A rule that states its own recurrence is served one_shot false, so the row's detail marks the wake-up repeating
  // (MAINTENANCE.md "How the indicators display"). A COUNT=1 rule stays without the field: no one-shot claim (STATE).
  if (rruleRepeats(row.rrule)) task.one_shot = false;
  if (state === 'active') task.next_run_at = iso(row.next_ms);
  if (row.last_ms) task.last_run_at = iso(row.last_ms);
  const rowText = JSON.stringify([row.id, row.name, row.status, row.rrule, row.next_ms, row.last_ms, row.created_ms, row.updated_ms]);
  Object.assign(task, { updated_at: iso(row.updated_ms), observed_at: iso(Math.max(row.updated_ms, row.last_ms)),
    executor: 'local', thread_mode: 'heartbeat', generation_sha256: sha256(Buffer.concat([tomlBytes, Buffer.from(`\0${rowText}`)])) });
  return task;
}

/**
 * The served value of one completed store reading (pure): `{ stats, reason }`. `automations` are
 * `{ row, tomlBytes }` pairs that already agree; `platform` is the watch's route (Work local by default).
 */
function heartbeatStats(threadId, automations, platform = PLATFORM) {
  if (!PLATFORMS.includes(platform)) return { stats: null, reason: 'heartbeat_platform_excluded' };
  const tasks = [];
  const owners = new Set();
  for (const { row, tomlBytes } of automations) {
    if (row.status === 'DELETED') continue;
    tasks.push(heartbeatTask(row, tomlBytes));
    owners.add(row.account_id && row.user_id ? sha256(`chatgpt:${row.account_id}:${row.user_id}`) : '');
  }
  if (!tasks.length) return { stats: null, reason: 'heartbeat_none_bound' };
  // One stated owner for every automation of the thread, or none stated at all.
  if (owners.size > 1) return { stats: null, reason: 'heartbeat_owner_ambiguous' };
  const owner = [...owners][0];
  const rank = { active: 0, unknown: 1, paused: 2 };
  tasks.sort((a, b) => rank[a.native_state] - rank[b.native_state]
    || (a.native_state === 'active' ? Date.parse(a.next_run_at) - Date.parse(b.next_run_at) : 0)
    || Date.parse(b.updated_at) - Date.parse(a.updated_at) || a.task_id.localeCompare(b.task_id));
  const listed = tasks.slice(0, MAX_TASKS);
  const value = { source: SOURCE, platform, binding: BINDING, account_binding: owner ? ACCOUNT_OWNER : ACCOUNT_UNOWNED };
  if (owner) value.account_id_sha256 = owner;
  Object.assign(value, { pending_count: tasks.filter(task => task.native_state === 'active').length,
    observed_at: oldestObservedAt(listed), tasks: listed });
  if (tasks.length > listed.length) value.tasks_truncated = true;
  return { stats: { native_schedules: value }, reason: '' };
}

const sourceEnabled = (env = process.env) => !/^(0|false|off|no)$/i.test(String(env.ORCHESTRA_LIVEFEED_CODEX_HEARTBEATS || ''));

/**
 * The live reader: `read(watch)` → `{ stats, reason }` (never throws, never blocks on the store). `refresh(threadId,
 * platform)` reads the store for one thread of one route (the background read; tests await it). Readings are kept
 * per route and thread, so a value is only ever served with the route it was read for.
 */
function createCodexHeartbeatReader(options = {}) {
  const automationsDir = options.automationsDir || DEFAULT_AUTOMATIONS_DIR();
  const dbPaths = Array.isArray(options.dbPaths) && options.dbPaths.length ? options.dbPaths.slice()
    : options.dbPath ? [options.dbPath] : DEFAULT_DBS();
  // An injected query answers for one store (tests, replays); otherwise each store file present is queried.
  const stores = options.query ? [{ query: options.query, present: () => true }]
    : dbPaths.map(dbPath => ({ query: sql => defaultQuery(dbPath, sql), present: () => fs.existsSync(dbPath) }));
  const fsx = options.fs || fs;
  const fsp = fsx.promises || fs.promises;
  const now = options.now || Date.now;
  const refreshMs = options.refreshMs ?? REFRESH_MS;
  const maxReadAgeMs = Math.min(options.maxReadAgeMs ?? MAX_READ_AGE_MS, MAX_READ_AGE_MS);
  const env = options.env || process.env;
  const readings = new Map();

  async function readToml(id) {
    const file = path.join(automationsDir, id, TOML_NAME);
    let handle;
    try {
      handle = await fsp.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      const st = await handle.stat();
      if (!st.isFile() || st.size > MAX_TOML_BYTES) return null;
      const buffer = Buffer.alloc(st.size);
      const { bytesRead } = await handle.read(buffer, 0, st.size, 0);
      return buffer.subarray(0, bytesRead);
    } catch {
      return null;
    } finally {
      if (handle) await handle.close().catch(() => {});
    }
  }

  async function refresh(threadId, platform = PLATFORM) {
    if (typeof threadId !== 'string' || !THREAD_ID.test(threadId) || !PLATFORMS.includes(platform)) return null;
    // The reading's clock is when the read began: nothing it returns is newer than that.
    const startedAt = now();
    let result;
    try {
      const sql = heartbeatSql(threadId);
      const readingsOfStores = [];
      for (const store of stores) {
        if (!store.present()) continue;
        try {
          readingsOfStores.push(await store.query(sql));
        } catch (error) {
          if (!storeShapeMismatch(error)) throw error;
        }
      }
      if (!readingsOfStores.length) result = { stats: null, reason: 'heartbeat_store_unreadable' };
      const chosen = new Map();
      const deleted = new Set();
      const tomls = new Map();
      for (const rows of result ? [] : readingsOfStores) {
        if (!Array.isArray(rows) || rows.length > MAX_ROWS) { result = { stats: null, reason: 'heartbeat_store_malformed' }; break; }
        for (const raw of rows) {
          const row = heartbeatRow(raw, threadId);
          if (!row) { result = { stats: null, reason: 'heartbeat_store_malformed' }; break; }
          if (row.status === 'DELETED') { deleted.add(row.id); continue; }
          if (!tomls.has(row.id)) tomls.set(row.id, await readToml(row.id));
          const bytes = tomls.get(row.id);
          const toml = bytes ? parseAutomationToml(bytes.toString('utf8')) : null;
          // An automation whose definition and scheduler row disagree is not served (mid-write, edited, foreign).
          if (!bytes || !tomlAgrees(toml, row, threadId)) continue;
          const prior = chosen.get(row.id);
          if (!prior || schedulerAhead(row, prior.row)) chosen.set(row.id, { row, tomlBytes: bytes });
        }
        if (result) break;
      }
      result ||= heartbeatStats(threadId, [...chosen.values()].filter(({ row }) => !deleted.has(row.id)), platform);
    } catch {
      result = { stats: null, reason: 'heartbeat_store_unreadable' };
    }
    const key = `${platform}:${threadId}`;
    const reading = readings.get(key) || {};
    Object.assign(reading, { at: startedAt, result, inflight: null });
    readings.delete(key);
    readings.set(key, reading);
    while (readings.size > MAX_THREADS) readings.delete(readings.keys().next().value);
    return result;
  }

  function read(watch) {
    try {
      if (!sourceEnabled(env)) return { stats: null, reason: 'heartbeat_disabled' };
      const binding = heartbeatBinding(watch);
      if (!binding) return { stats: null, reason: 'heartbeat_platform_excluded' };
      const { platform, threadId } = binding;
      if (!threadId) return { stats: null, reason: 'heartbeat_thread_unbound' };
      const t = now();
      const key = `${platform}:${threadId}`;
      let reading = readings.get(key);
      if (!reading) {
        reading = { at: -Infinity, result: null, inflight: null };
        readings.set(key, reading);
      }
      if (!reading.inflight && (t < reading.at || t - reading.at >= refreshMs)) reading.inflight = refresh(threadId, platform).catch(() => null);
      if (!reading.result) return { stats: null, reason: 'heartbeat_reading_pending' };
      if (t - reading.at > maxReadAgeMs) return { stats: null, reason: 'heartbeat_reading_stale' };
      return reading.result;
    } catch {
      return { stats: null, reason: 'heartbeat_unavailable' };
    }
  }

  return { read, refresh, automationsDir: () => automationsDir, dbPath: () => dbPaths[0], dbPaths: () => dbPaths.slice() };
}

module.exports = {
  SOURCE, PLATFORM, DESKTOP_PLATFORM, PLATFORMS, BINDING, ACCOUNT_OWNER, ACCOUNT_UNOWNED, TOML_NAME, MAX_TOML_BYTES, MAX_ROWS,
  REFRESH_MS, MAX_READ_AGE_MS, DEFAULT_DBS, workThreadId, desktopThreadId, isCodexDesktopHeartbeatWatch, heartbeatBinding, heartbeatSql,
  parseAutomationToml, heartbeatRow, tomlAgrees, heartbeatTask, heartbeatStats, rruleRepeats,
  createCodexHeartbeatReader, sourceEnabled,
};
