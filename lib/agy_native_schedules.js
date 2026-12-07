'use strict';

// Antigravity (agy-app, agy-cli, agy-ide) scheduled wake-ups (displayed item native_schedules): the conversation's own
// `schedule` timers, read from its own conversation DB. Measured 2026-10-26 on the test Mac from the installed binaries and
// the local stores (read-only); no value is recorded here.
//
// THE NATIVE TOOL. Every AGY frontend's language server carries the same `schedule` tool (app LS 2.24.0, IDE LS 2.5.5,
// CLI 1.3.4, hub 1.4.0): "Schedule a one-shot timer (DurationSeconds) or a recurring cron job (CronExpression) that
// notifies you via Prompt. This tool call runs as a background task and returns immediately ... A timer with a
// TimerCondition is cancelled early by a matching message, which is itself your wakeup. Set IsDaemon only for a cron
// ... Use the %s tool to cancel active schedules". A call becomes a GENERIC (132) step of the calling conversation:
//   task_details   1 `<conversation>/task-<step>`, 2 its log URI, 4 "Timer: <duration>, Prompt: <prompt>", 7 the native
//                  description (e.g. "Schedule wakeup timer"), 8 a timestamp
//   metadata       4 the tool call {1 id, 2 'schedule', 3 args JSON {DurationSeconds (number or numeric string), Prompt,
//                  TimerCondition?, toolAction?, toolSummary?}}, 6 started, 20 owner {2 step, 4 conversation},
//                  26 status history (1 created, 2 RUNNING, then 3 DONE when the timer fires or 6 CANCELED)
// and the step stays status 2 RUNNING until the timer fires (DONE ~0.3 s after start + DurationSeconds in the local
// samples) or is cancelled. Local census (2026-10-26): 101 schedule steps in the three roots (app 22, CLI 57, IDE 22),
// every one a DurationSeconds timer (93 DONE, 8 CANCELED, none RUNNING at the time; 6 started no timer task and have no
// task_details); no CronExpression sample exists on this Mac. A timer can end before its deadline: 12 of the 87 DONE
// timer tasks ended 2-277 s early, 6 with a TimerCondition (the awaited sender's message woke the conversation) and 6
// on 2026-06 CLI builds without one, so run_at is the timer's own deadline, never a promise that nothing wakes earlier.
//
// BINDING (fail closed). Served only for an exact local agy-app, agy-cli or agy-ide watch (lib/live_feed_stats.js
// platformIdForWatch, which resolves the shared root by the conversation DB's own trajectory source) whose exact native
// paths lib/agy_background_tasks.js agyBackgroundScope resolves inside that platform's own root. For agy-app and
// agy-cli, the parent's bound transcript also admits direct children using the background census's receipt rule.
// The same verified ancestry as the live lanes supplies deeper owners. We query those exact conversations' databases.
// A RUNNING schedule step is admitted only when both native records name the queried conversation and step
// (metadata owner, task_details id) and agree (the task_details command starts
// with the timer duration that the metadata's DurationSeconds states). A foreign or disagreeing schedule step, an
// oversized record, or a cron job (CronExpression / MaxIterations / IsDaemon: its next run is stated nowhere, and no
// native sample exists) refuses that conversation's reading. Unavailable ownership or timer sources mark the list
// incomplete while keeping timers verified in other scopes. agy-plugin and every SSH watch are not served here.
//
// STATE. A RUNNING timer is 'active' (pending) with run_at = its RUNNING transition + DurationSeconds; once that time
// has passed while the step still reads RUNNING it is 'unknown' (run_due): the record no longer proves it is pending
// (a language server that died leaves a RUNNING row behind). DONE and CANCELED timers are not schedules any more and
// are not listed. A TimerCondition can only end a timer early, so run_at is its latest run. The prompt is never served.
//
// FRESHNESS. observed_at is the step's own RUNNING transition (its newest native clock). The DB is read off the feed
// path under the no-write open rule (lib/agy_db_sidecars.js) at most once per refreshMs per conversation; a reading
// older than maxReadAgeMs, a failed query or an unreadable store serves nothing.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { agyDbReadTarget, agyDbProtoStore, agyDbProtoStoreError } = require('./agy_db_sidecars');
const { decodeAgyTaskDetails, decodeAgyStepMetadata, agyBackgroundScope, agyChildCensusScopes,
  agyWatchReceiptTranscript, MAX_CENSUS_CHILDREN } = require('./agy_background_tasks');
const { MAX_TASKS, MAX_TITLE, oldestObservedAt } = require('./native_schedules');

const SOURCE = 'agy-schedule-steps';
const PLATFORMS = Object.freeze(['agy-app', 'agy-cli', 'agy-ide']);
// Each platform's own native data root (~/.gemini/<root>): the scope must lie inside it.
const ROOT_FOR_PLATFORM = Object.freeze({ 'agy-app': 'antigravity', 'agy-cli': 'antigravity-cli', 'agy-ide': 'antigravity-ide' });
const BINDING = 'schedule-step-conversation';
const ACCOUNT_BINDING = 'conversation-store';
const EXECUTOR = 'local';
const THREAD_MODE = 'timer';
const SCHEDULE_TOOL = 'schedule';
const GENERIC_STEP = 132;
const RUNNING = 2;
const CRON_KEYS = Object.freeze(['CronExpression', 'MaxIterations', 'IsDaemon']);
const MAX_ROWS = 32;
const MAX_TASK_DETAILS_BYTES = 8192;
const MAX_METADATA_BYTES = 131072;
const MAX_DURATION_SECONDS = 30 * 86400;
const MAX_CONVERSATIONS = 64;
const MAX_RECEIPT_BYTES = 16 * 1024 * 1024;
const REFRESH_MS = 2500;
const MAX_READ_AGE_MS = 30 * 1000;
const QUERY_TIMEOUT_MS = 2500;
const QUERY_MAX_BUFFER = 2 * (MAX_ROWS + 1) * (MAX_TASK_DETAILS_BYTES + MAX_METADATA_BYTES + 256);
const CID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

// The one query: RUNNING steps of this conversation whose metadata carries the tool name's bytes. The step type is not
// filtered here, so a RUNNING schedule call of an unexpected step type is seen and refused rather than skipped.
const SCHEDULE_ROWS_SQL = 'SELECT idx, status, step_type, length(task_details) AS td_len,'
  + ` CASE WHEN length(task_details) <= ${MAX_TASK_DETAILS_BYTES} THEN hex(task_details) END AS td,`
  + ` length(metadata) AS md_len, CASE WHEN length(metadata) <= ${MAX_METADATA_BYTES} THEN hex(metadata) END AS md`
  + ` FROM steps WHERE status = ${RUNNING} AND metadata IS NOT NULL AND instr(metadata, CAST('${SCHEDULE_TOOL}' AS BLOB)) > 0`
  + ` ORDER BY idx LIMIT ${MAX_ROWS + 1};`;

const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
const iso = ms => new Date(ms).toISOString();
const text = (value, max) => (typeof value === 'string' && value.trim() && value.trim().length <= max ? value.trim() : '');

/** DurationSeconds as the native tool states it (a number, or a numeric string on older CLI builds), or 0. */
function durationSeconds(value) {
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^\d{1,8}$/.test(value.trim()) ? Number(value.trim()) : NaN;
  return Number.isSafeInteger(n) && n > 0 && n <= MAX_DURATION_SECONDS ? n : 0;
}

/**
 * One queried row (pure): `{ task }` for an admitted timer, `{ skip: true }` for a RUNNING step of another tool whose
 * metadata merely contains the bytes, or `{ refuse: reason }` (the whole reading is then refused).
 */
function agyScheduleRow(row, cid) {
  const malformed = { refuse: 'agy_schedule_store_malformed' };
  if (!object(row) || !Number.isSafeInteger(row.idx) || row.idx < 0 || row.status !== RUNNING) return malformed;
  if (typeof row.md !== 'string' || !row.md) return malformed; // an oversized metadata record is never guessed at
  const md = decodeAgyStepMetadata(Buffer.from(row.md, 'hex'));
  if (!md) return malformed;
  if (md.tool_name !== SCHEDULE_TOOL) return { skip: true };
  if (row.step_type !== GENERIC_STEP) return malformed;
  if (md.owner_conversation !== cid || md.owner_step !== row.idx) return { refuse: 'agy_schedule_owner_foreign' };
  // A schedule call that started no timer task has no task_details at all (6 local samples: a TimerCondition whose
  // sender had already finished, the step DONE within ~0.4 s); it is no pending timer. An oversized one is refused.
  if (row.td_len == null || row.td_len === 0) return { skip: true };
  if (typeof row.td !== 'string' || !row.td) return malformed;
  const td = decodeAgyTaskDetails(Buffer.from(row.td, 'hex'));
  if (!td) return malformed;
  if (td.id !== `${cid}/task-${row.idx}`) return { refuse: 'agy_schedule_owner_foreign' };
  const args = md.args;
  if (!object(args)) return malformed;
  if (CRON_KEYS.some(key => args[key] != null && args[key] !== '' && args[key] !== false)) return { refuse: 'agy_schedule_cron_unsupported' };
  const seconds = durationSeconds(args.DurationSeconds);
  if (!seconds) return malformed;
  if (args.TimerCondition != null && (typeof args.TimerCondition !== 'string' || args.TimerCondition.length > 256)) return malformed;
  // The two native records agree: task_details' own command states the same timer the call's arguments do.
  // Newer stores render a compact duration here (e.g. "1m 15s" for DurationSeconds: 75).
  // Compare only the duration, leaving the native prompt suffix out of the served value.
  const schedule = `Timer: ${seconds}s`;
  const compact = [[Math.floor(seconds / 3600), 'h'], [Math.floor(seconds % 3600 / 60), 'm'], [seconds % 60, 's']]
    .filter(([count]) => count > 0).map(([count, unit]) => `${count}${unit}`).join(' ');
  const [commandTimer] = td.command.split(', ', 1);
  if (commandTimer !== schedule && commandTimer !== `Timer: ${compact}`) return { refuse: 'agy_schedule_records_disagree' };
  // The step is RUNNING now: its newest status transition must be the RUNNING one (when the history is stated).
  const newest = md.transitions.reduce((a, b) => (!a || b.at_ms >= a.at_ms ? b : a), null);
  if (newest && newest.status !== RUNNING) return { refuse: 'agy_schedule_records_disagree' };
  const startedMs = newest ? newest.at_ms : md.started_ms;
  if (!Number.isSafeInteger(startedMs) || startedMs <= 0) return malformed;
  const title = text(td.description, MAX_TITLE) || text(args.toolSummary, MAX_TITLE) || schedule;
  const generation = sha256(Buffer.concat([Buffer.from(row.td, 'hex'), Buffer.from('\0'), Buffer.from(row.md, 'hex'), Buffer.from(`\0${row.status}`)]));
  return { task: { task_id: `task-${row.idx}`, step_index: row.idx, title, schedule, started_ms: startedMs,
    run_ms: startedMs + seconds * 1000, generation_sha256: generation } };
}

/** All rows of one completed query (pure): `{ tasks }` or `{ refuse: reason }`. */
function agyScheduleRows(rows, cid) {
  if (!Array.isArray(rows) || rows.length > MAX_ROWS || !CID.test(cid || '')) return { refuse: 'agy_schedule_store_malformed' };
  const tasks = [];
  for (const raw of rows) {
    const one = agyScheduleRow(raw, cid);
    if (one.refuse) return { refuse: one.refuse };
    if (one.task) tasks.push(one.task);
  }
  return { tasks };
}

/** The served value at `nowMs` of the admitted timers of one reading (pure): `{ stats, reason }`. */
function agyScheduleStats(platform, tasks, nowMs, { incomplete = false, readAtMs = nowMs } = {}) {
  if (!PLATFORMS.includes(platform)) return { stats: null, reason: 'agy_schedule_platform_excluded' };
  if (!Array.isArray(tasks) || (!tasks.length && !incomplete)) return { stats: null, reason: 'agy_schedule_none_active' };
  const served = tasks.map(t => {
    const due = !(nowMs < t.run_ms);
    const task = { task_id: t.task_id, title: t.title, native_state: due ? 'unknown' : 'active' };
    if (due) task.state_reason = 'run_due';
    Object.assign(task, { schedule: t.schedule, one_shot: true, run_at: iso(t.run_ms), updated_at: iso(t.started_ms),
      observed_at: iso(t.started_ms), executor: EXECUTOR, thread_mode: THREAD_MODE, generation_sha256: t.generation_sha256 });
    if (t.owning_child_id) task.owning_child_id = t.owning_child_id;
    return task;
  });
  served.sort((a, b) => (a.native_state === 'active' ? 0 : 1) - (b.native_state === 'active' ? 0 : 1)
    || Date.parse(a.run_at) - Date.parse(b.run_at) || a.task_id.localeCompare(b.task_id));
  const listed = served.slice(0, MAX_TASKS);
  const value = { source: SOURCE, platform, binding: BINDING, account_binding: ACCOUNT_BINDING,
    pending_count: served.filter(task => task.native_state === 'active').length,
    observed_at: oldestObservedAt(listed) || iso(readAtMs), tasks: listed };
  if (served.length > listed.length) value.tasks_truncated = true;
  if (incomplete) value.source_status = 'incomplete';
  return { stats: { native_schedules: value }, reason: '' };
}

/**
 * The AGY schedule route of a watch: `{ platform, scope }` (scope null when its native paths are not exactly
 * bound, and for every SSH watch), or null when the watch is not an agy-app, agy-cli or agy-ide watch.
 */
function agyScheduleBinding(watch, options = {}) {
  const platformOf = options.platformOf || (w => require('./live_feed_stats').platformIdForWatch(w));
  let platform = '';
  try { platform = platformOf(watch); } catch { platform = ''; }
  if (!PLATFORMS.includes(platform)) return null;
  if (watch && watch.source === 'ssh') return { platform, scope: null };
  const scope = agyBackgroundScope(watch, { homeDir: options.homeDir });
  if (!scope || !CID.test(scope.conversation_id) || path.basename(scope.root) !== ROOT_FOR_PLATFORM[platform]) return { platform, scope: null };
  // Only the app and CLI place direct children on the grouped wake-up indicator.
  if (platform !== 'agy-ide') scope.receipt_path = agyWatchReceiptTranscript(watch, scope, options);
  return { platform, scope };
}

const receiptSignature = st => [st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs].join(':');

/** The watch's own bounded receipt file. Only cache the verified file identity and admitted scopes. */
async function scheduleChildReceipts(scope, previous) {
  const file = scope.receipt_path;
  if (!file) return { children: [] };
  const io = fs.promises;
  let stat;
  try { stat = await io.lstat(file); }
  catch (error) {
    if (error.code === 'ENOENT' && !previous?.children?.length) return { children: [] };
    throw error;
  }
  if (!stat.isFile() || stat.size > MAX_RECEIPT_BYTES) throw new Error('invalid child receipt file');
  const signature = receiptSignature(stat);
  const root = await io.realpath(scope.root);
  if (await io.realpath(file) !== path.join(root, path.relative(scope.root, file))) throw new Error('unbound child receipt file');
  if (previous?.signature === signature) return previous;
  const handle = await io.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    if (receiptSignature(await handle.stat()) !== signature) throw new Error('child receipt changed before read');
    const bytes = Buffer.alloc(stat.size);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== bytes.length || receiptSignature(await handle.stat()) !== signature
      || receiptSignature(await io.lstat(file)) !== signature) throw new Error('child receipt changed during read');
    const children = agyChildCensusScopes(bytes.toString('utf8'), scope);
    return { signature, children: children?.slice(0, MAX_CENSUS_CHILDREN + 1) };
  } finally { await handle.close(); }
}

// The conversation DB is opened by the no-write rule every native SQLite reader uses (lib/agy_db_sidecars.js): a -wal
// without a -shm is not opened at all, nor a proto-store conversation's stale DB; otherwise mode=ro&readonly_shm=1
// beside sidecars, immutable=1 with none.
function defaultQuery(dbPath, sql) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      const st = fs.lstatSync(dbPath);
      if (!st.isFile()) throw new Error('not a regular file');
      const root = fs.realpathSync(path.dirname(path.dirname(dbPath)));
      if (fs.realpathSync(dbPath) !== path.join(root, 'conversations', path.basename(dbPath))) throw new Error('unbound DB path');
      if (agyDbProtoStore(dbPath)) throw agyDbProtoStoreError(); // a proto-store conversation's stale DB (H44-C3)
      target = agyDbReadTarget(dbPath, { immutable: true });
    } catch (error) { reject(error); return; }
    execFile('/usr/bin/sqlite3', ['-readonly', '-cmd', '.timeout 100', '-json', target, sql],
      { encoding: 'utf8', timeout: QUERY_TIMEOUT_MS, maxBuffer: QUERY_MAX_BUFFER }, (err, out) => {
        if (err) return reject(err);
        try { resolve(out.trim() ? JSON.parse(out) : []); } catch (parseErr) { reject(parseErr); }
      });
  });
}

const sourceEnabled = (env = process.env) => !/^(0|false|off|no)$/i.test(String(env.ORCHESTRA_LIVEFEED_AGY_SCHEDULES || ''));

/**
 * The live reader: `read(watch)` → `{ stats, reason }`. A refresh queries the bound root and its admitted
 * children away from the feed path. Publication checks nested ownership again and decides timer state from
 * each timer's own clock.
 */
function createAgyScheduleReader(options = {}) {
  const query = options.query || defaultQuery;
  const now = options.now || Date.now;
  const refreshMs = options.refreshMs ?? REFRESH_MS;
  const maxReadAgeMs = Math.min(options.maxReadAgeMs ?? MAX_READ_AGE_MS, MAX_READ_AGE_MS);
  const env = options.env || process.env;
  const bindingOptions = { homeDir: options.homeDir, platformOf: options.platformOf };
  const readings = new Map();
  const keyOf = (scope, platform) => JSON.stringify([platform, scope.db_path, scope.receipt_path]);

  async function readOwner(scope) {
    try {
      const rows = await query(scope.db_path, SCHEDULE_ROWS_SQL);
      return agyScheduleRows(rows, scope.conversation_id);
    } catch {
      return { refuse: 'agy_schedule_store_unreadable' };
    }
  }

  function updateNestedOwners(watch, scope, reading) {
    if (!scope.receipt_path || typeof options.getNestedChildIds !== 'function') return;
    let current = [];
    try {
      const ids = options.getNestedChildIds(watch);
      if (Array.isArray(ids)) current = ids.slice(0, MAX_CENSUS_CHILDREN + 1)
        .filter(id => typeof id === 'string' && id !== scope.conversation_id && CID.test(id));
    } catch { /* An unavailable ancestry cannot confirm a nested timer. */ }
    const owners = new Set(current);
    if (reading.nestedOwners.size === owners.size && [...owners].every(id => reading.nestedOwners.has(id))) return;
    // Revocation ends this owner's admission. Returning with the same ID needs a new DB read.
    reading.nestedOwners = new Map([...owners].map(id => [id, reading.nestedOwners.get(id) || Symbol()]));
  }

  async function readScopes(scope, reading, nestedOwners) {
    let receipts;
    try { receipts = await scheduleChildReceipts(scope, reading.receipts); }
    catch { /* an unreadable receipt cannot admit a child */ }
    const owners = new Map((receipts?.children || []).map(child => [child.conversation_id, child]));
    const nestedProofs = new Map();
    if (receipts?.children) {
      for (const [id, proof] of nestedOwners) {
        if (owners.has(id)) continue;
        owners.set(id, { conversation_id: id, db_path: path.join(scope.root, 'conversations', `${id}.db`) });
        nestedProofs.set(id, proof);
      }
    }
    let incomplete = !receipts?.children || owners.size > MAX_CENSUS_CHILDREN;
    const root = await readOwner(scope);
    if (root.refuse && !owners.size && !incomplete) return { result: root, receipts, nestedProofs };

    const tasks = root.tasks || [];
    if (root.refuse) incomplete = true;
    for (const child of [...owners.values()].slice(0, MAX_CENSUS_CHILDREN)) {
      const result = await readOwner(child);
      if (result.refuse) {
        incomplete = true;
        continue;
      }
      const owner = child.conversation_id;
      tasks.push(...result.tasks.map(task => ({ ...task, owning_child_id: owner, task_id: `${owner}.${task.task_id}` })));
    }
    return { result: { tasks, incomplete }, receipts, nestedProofs };
  }

  function readingFor(key) {
    const reading = readings.get(key) || { at: -Infinity, result: null, inflight: null, nestedOwners: new Map() };
    readings.delete(key);
    readings.set(key, reading);
    while (readings.size > MAX_CONVERSATIONS) readings.delete(readings.keys().next().value);
    return reading;
  }

  async function refresh(scope, platform) {
    if (!object(scope) || !CID.test(scope.conversation_id || '') || typeof scope.db_path !== 'string' || !PLATFORMS.includes(platform)) return null;
    const startedAt = now(); // the oldest possible read clock in this group
    const reading = readingFor(keyOf(scope, platform));
    const nestedOwners = reading.nestedOwners;
    const pending = readScopes(scope, reading, nestedOwners);
    reading.inflight = pending;
    const { result, receipts, nestedProofs } = await pending;
    if (reading.inflight === pending) {
      reading.at = startedAt;
      reading.result = result;
      reading.nestedRead = nestedOwners;
      reading.nestedProofs = nestedProofs;
      if (receipts) reading.receipts = receipts;
      reading.inflight = null;
    }
    return result;
  }

  function read(watch) {
    try {
      if (!sourceEnabled(env)) return { stats: null, reason: 'agy_schedule_disabled' };
      const binding = agyScheduleBinding(watch, bindingOptions);
      if (!binding) return { stats: null, reason: 'agy_schedule_platform_excluded' };
      const { platform, scope } = binding;
      if (!scope) return { stats: null, reason: 'agy_schedule_conversation_unbound' };
      const t = now();
      const reading = readingFor(keyOf(scope, platform));
      updateNestedOwners(watch, scope, reading);
      if (!reading.inflight && (t < reading.at || t - reading.at >= refreshMs)) refresh(scope, platform).catch(() => null);
      if (!reading.result) return { stats: null, reason: 'agy_schedule_reading_pending' };
      if (t < reading.at || t - reading.at > maxReadAgeMs) return { stats: null, reason: 'agy_schedule_reading_stale' };
      if (reading.result.refuse) return { stats: null, reason: reading.result.refuse };
      const tasks = reading.result.tasks.filter(task => {
        const proof = reading.nestedProofs.get(task.owning_child_id);
        return !proof || reading.nestedOwners.get(task.owning_child_id) === proof;
      });
      return agyScheduleStats(platform, tasks, t,
        { incomplete: reading.result.incomplete || reading.nestedRead !== reading.nestedOwners, readAtMs: reading.at });
    } catch {
      return { stats: null, reason: 'agy_schedule_unavailable' };
    }
  }

  return { read, refresh };
}

module.exports = {
  SOURCE, PLATFORMS, BINDING, ACCOUNT_BINDING, EXECUTOR, THREAD_MODE, SCHEDULE_ROWS_SQL, MAX_ROWS, REFRESH_MS,
  MAX_READ_AGE_MS, durationSeconds, agyScheduleRow, agyScheduleRows, agyScheduleStats, agyScheduleBinding, createAgyScheduleReader,
  sourceEnabled,
};
