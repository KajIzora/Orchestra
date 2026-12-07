'use strict';

// Grok CLI (grok-cli) scheduled tasks (displayed item native_schedules): the session's own scheduler tasks, read from
// its updates.jsonl. Measured 2026-10-26 on the test Mac from grok 1.0.62 (binary, bundled user guide 20-background-tasks.md)
// and the r12c session (2026-10-17, a genuine scheduler_create self-wake); no value is recorded here.
//
// THE NATIVE SCHEDULER. `scheduler_create {interval, prompt, recurring (default true), durable (default false),
// fire_immediately}` (and the TUI's `/loop`, its wrapper) keeps the task in the grok process's scheduler: every fire
// "runs in a detached background subagent, not as a turn in your conversation" and only its result comes back; at
// most 50 tasks are active; recurring tasks expire after 7 days; `scheduler_delete` cancels one; `durable` persists a
// task across sessions. The session's updates.jsonl (method `_x.ai/session/update`, params.sessionId = the session)
// carries the scheduler's own records:
//   scheduled_task_created  { task_id, prompt, human_schedule ("every 1 minute"), next_fire_at (ISO) },
//                           _meta { agentTimestampMs, x.ai/schedulerGeneration, x.ai/schedulerRevision }
//   scheduled_task_deleted  { task_id, reason }
// (a fire advances the revision but is not written: r12c holds revisions 1 and 3). The creating tool call's
// `tool_call_update` records carry rawInput { variant 'SchedulerCreate', interval, recurring, durable, … } and then
// rawOutput { type 'SchedulerCreate', id = the task id, humanSchedule, updated }, which binds the call to the task.
// The fire itself is a `subagent_spawned` whose description is the native loop label "loop: <the prompt's first 60
// characters>… (<human_schedule>)" (r12c), and that label is the only name the task has.
//
// BINDING (fail closed). Served for an exact local grok-cli watch (lib/grok_background_tasks.js
// isGrokBackgroundWatch) whose session dir lies under the grok sessions root (lib/grok_session_tracker.js
// assertAllowedGrokSessionDir) and is named by the watch's session id. Only records whose params.sessionId is that
// session are admitted; a fire subagent's own session is never this one.
//
// LIVENESS. The scheduler lives in the grok process that writes the session (it holds events.jsonl open; the
// background census's producer rule, lib/grok_background_tasks.js). A task is served only while a live grok producer
// of the session started no later than the task's creation: when no producer is alive, or every live one started after
// it (the session was resumed by another process), the task is not served, durable or not (what a resume restores is
// not stated anywhere). A failed producer probe serves nothing.
//
// STATE. A created, not deleted task is 'active' with next_run_at = its stated next_fire_at while that is in the
// future; once it has passed the record no longer states the next run (fires are not written), so it is 'unknown'
// (run_due). one_shot comes from the joined create call (recurring false) and is omitted when no call binds the task
// (a /loop task). A task created more than 7 days ago is not served (the native expiry). The prompt is never served
// beyond the native label's 60-character prefix (the task's title).
//
// FRESHNESS. updates.jsonl is read forward from the end of the last whole line read (append-only; a line still being
// written is left for the next reading), bounded at 64 MiB, off the feed path at most once per refreshMs, one reading
// of a session at a time (a refresh asked for while one runs reads after it, from where it ended); the producer at most
// once per producerCheckMs. A reading older than maxReadAgeMs, an unreadable or capped file serves nothing.
//
// IDENTITY (a replaced or rewritten file leaves no task behind). A reading takes the file's identity and size from the
// descriptor it reads (the path is only checked to be a regular file before it is opened), and goes on from the last
// offset only while the file is the one read before: the same device and inode, never smaller, not modified without
// growing (mtime), and still holding the bytes already read, checked by digest: the first PREFIX_HEAD_BYTES and the
// last PREFIX_TAIL_BYTES of them (all of them up to both together). Anything else (a file removed and written anew,
// renamed over, or rewritten in place under the same inode, size or mtime) is read again from the start into a new
// task table. The table and offset change only when a reading completes.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { MAX_TASKS, MAX_TITLE, MAX_SCHEDULE, oldestObservedAt } = require('./native_schedules');
// Required at call time: the grok tracker modules load the live-feed stats layer, which loads this one.
const tracker = () => require('./grok_session_tracker');
const census = () => require('./grok_background_tasks');

const SOURCE = 'grok-scheduler-updates';
const PLATFORM = 'grok-cli';
const BINDING = 'scheduler-session-record';
const ACCOUNT_BINDING = 'session-store';
const EXECUTOR = 'local';
const THREAD_MODE = 'detached_subagent';
const LABEL_CHARS = 60;
const MAX_ACTIVE = 50;
const MAX_KNOWN = 1000;
const EXPIRY_MS = 7 * 86400 * 1000;
const MAX_UPDATES_BYTES = 64 * 1024 * 1024;
const CHUNK_BYTES = 4 * 1024 * 1024;
const PREFIX_HEAD_BYTES = 16 * 1024;
const PREFIX_TAIL_BYTES = 16 * 1024;
const NEWLINE = 0x0a;
const NO_BYTES = Buffer.alloc(0);
const MAX_SESSIONS = 64;
const REFRESH_MS = 2500;
const PRODUCER_CHECK_MS = 10 * 1000;
const MAX_READ_AGE_MS = 30 * 1000;
const NEEDLES = Object.freeze(['"scheduled_task_created"', '"scheduled_task_deleted"', '"SchedulerCreate"']);
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
const iso = ms => new Date(ms).toISOString();
const finite = value => Number.isFinite(value);
const idOf = value => (typeof value === 'string' && TASK_ID.test(value) ? value : '');

function recordMs(record) {
  const meta = record?.params?._meta;
  if (meta && Number.isSafeInteger(meta.agentTimestampMs) && meta.agentTimestampMs > 0) return meta.agentTimestampMs;
  const t = Number(record?.timestamp);
  return Number.isFinite(t) && t > 0 ? (t > 1e12 ? t : t * 1000) : null;
}

/** The native loop label's prompt prefix (r12c: the first 60 characters, then "…"), whitespace folded. */
function grokScheduleTitle(prompt) {
  if (typeof prompt !== 'string') return '';
  const chars = Array.from(prompt.replace(/\s+/g, ' ').trim());
  if (!chars.length) return '';
  const title = chars.length > LABEL_CHARS ? `${chars.slice(0, LABEL_CHARS).join('').trimEnd()}…` : chars.join('');
  return title.length <= MAX_TITLE ? title : '';
}

/**
 * Scheduler events from the session's own updates.jsonl records (pure). Records of another session, and records
 * that state no usable task, are dropped; a scheduler record that names a task but is malformed is a 'Malformed'
 * event (the reading is then refused).
 */
function grokScheduleEventsFromRecords(records, sessionId) {
  const events = [];
  for (const record of Array.isArray(records) ? records : []) {
    const params = record?.params, update = params?.update;
    if (!object(update) || params.sessionId !== sessionId) continue;
    const at = recordMs(record);
    const kind = update.sessionUpdate;
    if (kind === 'scheduled_task_created' || kind === 'scheduled_task_deleted') {
      if (record.method !== '_x.ai/session/update') continue;
      const id = idOf(update.task_id);
      const meta = params._meta || {};
      const revision = meta['x.ai/schedulerRevision'];
      if (!id || !Number.isSafeInteger(at) || (revision != null && !Number.isSafeInteger(revision))) { events.push({ name: 'Malformed' }); continue; }
      if (kind === 'scheduled_task_deleted') {
        events.push({ name: 'Deleted', id, at_ms: at, reason: typeof update.reason === 'string' ? update.reason.slice(0, 64) : '' });
        continue;
      }
      const nextMs = Date.parse(update.next_fire_at || '');
      const schedule = typeof update.human_schedule === 'string' ? update.human_schedule.trim() : '';
      const title = grokScheduleTitle(update.prompt);
      if (!finite(nextMs) || nextMs <= 0 || !schedule || schedule.length > MAX_SCHEDULE || !title) { events.push({ name: 'Malformed' }); continue; }
      events.push({ name: 'Created', id, at_ms: at, next_ms: nextMs, schedule, title, revision: revision ?? null,
        generation: typeof meta['x.ai/schedulerGeneration'] === 'string' ? meta['x.ai/schedulerGeneration'] : null,
        record_sha256: sha256(JSON.stringify(record)) });
    } else if (kind === 'tool_call_update' && record.method === 'session/update') {
      const call = typeof update.toolCallId === 'string' && update.toolCallId ? update.toolCallId.slice(0, 256) : '';
      if (!call) continue;
      const input = update.rawInput, output = update.rawOutput;
      if (object(input) && input.variant === 'SchedulerCreate') {
        events.push({ name: 'CreateCallInput', call, recurring: typeof input.recurring === 'boolean' ? input.recurring : null });
      } else if (object(output) && output.type === 'SchedulerCreate') {
        const id = idOf(output.id);
        if (id) events.push({ name: 'CreateCallOutput', call, id });
      }
    }
  }
  return events;
}

/** Fold scheduler events into the session's task table (pure; returns a new state). */
function reduceGrokSchedules(state, events) {
  const tasks = new Map(state?.tasks || []);
  const ended = new Set(state?.ended || []);
  const calls = new Map(state?.calls || []);
  let malformed = state?.malformed === true;
  for (const event of Array.isArray(events) ? events : []) {
    if (event.name === 'Malformed') malformed = true;
    else if (event.name === 'Created') {
      if (ended.has(event.id)) continue; // a deleted task never comes back under its id
      const old = tasks.get(event.id);
      tasks.set(event.id, { ...event, recurring: old?.recurring ?? null });
    } else if (event.name === 'Deleted') {
      tasks.delete(event.id);
      ended.add(event.id);
    } else if (event.name === 'CreateCallInput') {
      calls.set(event.call, { ...(calls.get(event.call) || {}), recurring: event.recurring });
    } else if (event.name === 'CreateCallOutput') {
      const call = { ...(calls.get(event.call) || {}), id: event.id };
      calls.set(event.call, call);
    }
    // Bind a create call's stated recurrence to its task once both records are in.
    for (const [key, call] of calls) {
      const task = call.id && tasks.get(call.id);
      if (task && typeof call.recurring === 'boolean') { tasks.set(call.id, { ...task, recurring: call.recurring }); calls.delete(key); }
    }
  }
  while (ended.size > MAX_KNOWN) ended.delete(ended.values().next().value);
  while (calls.size > MAX_KNOWN) calls.delete(calls.keys().next().value);
  return { tasks: [...tasks], ended: [...ended], calls: [...calls], malformed };
}

/**
 * The served value at `nowMs` (pure): `{ stats, reason }`. `producer` is `{ alive, earliest_ms }` from the session's
 * events.jsonl holders (alive null: the probe failed).
 */
function grokScheduleStats(state, producer, nowMs) {
  if (state?.malformed) return { stats: null, reason: 'grok_schedule_source_malformed' };
  const open = (state?.tasks || []).map(([, task]) => task);
  if (!open.length) return { stats: null, reason: 'grok_schedule_none_open' };
  if (open.length > MAX_ACTIVE) return { stats: null, reason: 'grok_schedule_source_malformed' };
  if (!producer || producer.alive == null) return { stats: null, reason: 'grok_schedule_producer_unknown' };
  if (producer.alive === false) return { stats: null, reason: 'grok_schedule_producer_gone' };
  const served = [];
  for (const t of open) {
    // The process that holds the scheduler must be the one that created the task (or older).
    if (!Number.isSafeInteger(producer.earliest_ms) || producer.earliest_ms > t.at_ms) continue;
    if (nowMs - t.at_ms > EXPIRY_MS) continue;
    const due = !(nowMs < t.next_ms);
    const task = { task_id: t.id, title: t.title, native_state: due ? 'unknown' : 'active' };
    if (due) task.state_reason = 'run_due';
    task.schedule = t.schedule;
    if (typeof t.recurring === 'boolean') task.one_shot = !t.recurring;
    if (!due) task.next_run_at = iso(t.next_ms);
    Object.assign(task, { updated_at: iso(t.at_ms), observed_at: iso(t.at_ms), executor: EXECUTOR, thread_mode: THREAD_MODE,
      generation_sha256: t.record_sha256 });
    served.push(task);
  }
  if (!served.length) return { stats: null, reason: 'grok_schedule_none_live' };
  served.sort((a, b) => (a.native_state === 'active' ? 0 : 1) - (b.native_state === 'active' ? 0 : 1)
    || (a.next_run_at && b.next_run_at ? Date.parse(a.next_run_at) - Date.parse(b.next_run_at) : 0)
    || Date.parse(b.updated_at) - Date.parse(a.updated_at) || a.task_id.localeCompare(b.task_id));
  const listed = served.slice(0, MAX_TASKS);
  const value = { source: SOURCE, platform: PLATFORM, binding: BINDING, account_binding: ACCOUNT_BINDING,
    pending_count: served.filter(task => task.native_state === 'active').length, observed_at: oldestObservedAt(listed), tasks: listed };
  if (served.length > listed.length) value.tasks_truncated = true;
  return { stats: { native_schedules: value }, reason: '' };
}

/** The exact local session of a grok-cli watch: `{ session_id, dir }`, or null. */
function grokScheduleScope(watch, options = {}) {
  try {
    if (!census().isGrokBackgroundWatch(watch)) return null;
    const platformOf = options.platformOf || (w => require('./live_feed_stats').platformIdForWatch(w));
    if (platformOf(watch) !== PLATFORM) return null;
    const sessionId = String(watch.session_id).trim();
    if (!idOf(sessionId)) return null;
    const dir = tracker().assertAllowedGrokSessionDir(String(watch.session_dir), options.homeDir || os.homedir());
    return path.basename(dir) === sessionId ? { session_id: sessionId, dir } : null;
  } catch { return null; }
}

/** The session's grok producer: `{ alive, earliest_ms }` (alive null when the probe failed). */
async function defaultProducer(dir, { readHolders = census().lsofHolders, readStartTimes = census().processStartTimes } = {}) {
  const holders = await readHolders(path.join(dir, 'events.jsonl'));
  if (!Array.isArray(holders)) return { alive: null, earliest_ms: null };
  const producers = holders.filter(h => /^grok/i.test(String(h.command || '')));
  if (!producers.length) return { alive: false, earliest_ms: null };
  const starts = await readStartTimes(producers.map(h => h.pid));
  if (!(starts instanceof Map)) return { alive: null, earliest_ms: null };
  const known = producers.map(h => starts.get(h.pid)).filter(Number.isSafeInteger);
  return { alive: true, earliest_ms: known.length ? Math.min(...known) : null };
}

const sourceEnabled = (env = process.env) => !/^(0|false|off|no)$/i.test(String(env.ORCHESTRA_LIVEFEED_GROK_SCHEDULES || ''));

/* ------------------------------------------------------------------ the bytes already read (IDENTITY) */

const fileIdOf = st => `${st.dev}:${st.ino}`;

/** Where the checked windows of the first `offset` bytes lie: the head, then the tail after it (pure). */
function prefixWindows(offset) {
  const headLen = Math.min(offset, PREFIX_HEAD_BYTES);
  const tailStart = Math.max(headLen, offset - PREFIX_TAIL_BYTES);
  return { headLen, tailStart, tailLen: offset - tailStart };
}

/** The windows once `bytes` follow a prefix whose windows are `{ head, tail }` (pure; the head fills first). */
function extendWindows({ head, tail }, bytes) {
  let rest = bytes;
  if (head.length < PREFIX_HEAD_BYTES && rest.length) {
    const take = Math.min(PREFIX_HEAD_BYTES - head.length, rest.length);
    head = Buffer.concat([head, rest.subarray(0, take)]);
    rest = rest.subarray(take);
  }
  if (rest.length) {
    const joined = rest.length >= PREFIX_TAIL_BYTES ? rest : Buffer.concat([tail, rest]);
    tail = Buffer.from(joined.subarray(Math.max(0, joined.length - PREFIX_TAIL_BYTES)));
  }
  return { head, tail };
}

/** `length` bytes at `position`, or null when the file no longer holds them all. */
async function readExactly(fh, position, length) {
  if (!length) return NO_BYTES;
  const buf = Buffer.alloc(length);
  for (let got = 0; got < length;) {
    const { bytesRead } = await fh.read(buf, got, length - got, position + got);
    if (!bytesRead) return null;
    got += bytesRead;
  }
  return buf;
}

/**
 * The windows of the bytes already read when the open file `st`/`fh` still is the file `cursor` read up to its offset
 * (same device and inode, never smaller, not modified without growing, both windows hash as read); otherwise null.
 */
async function continuedWindows(fh, st, cursor) {
  if (!cursor || cursor.file_id !== fileIdOf(st)) return null;
  const size = Number(st.size);
  if (size < cursor.size || (size === cursor.size && String(st.mtimeNs) !== cursor.mtime_ns)) return null;
  const { headLen, tailStart, tailLen } = prefixWindows(cursor.offset);
  const head = await readExactly(fh, 0, headLen);
  const tail = head && await readExactly(fh, tailStart, tailLen);
  if (!head || !tail || sha256(head) !== cursor.head_sha256 || sha256(tail) !== cursor.tail_sha256) return null;
  return { head, tail };
}

/**
 * The live reader: `read(watch)` → `{ stats, reason }` (never throws, never blocks on a file or a probe).
 * `refresh(scope)` reads the session forward and, when due, probes its producer (the background read; tests await it).
 * The readings of one session run one at a time: a refresh asked for while one runs is queued behind it, and every
 * refresh asked for before the queued one starts shares it (it reads all that was written before it starts).
 */
function createGrokScheduleReader(options = {}) {
  const now = options.now || Date.now;
  const refreshMs = options.refreshMs ?? REFRESH_MS;
  const producerCheckMs = options.producerCheckMs ?? PRODUCER_CHECK_MS;
  const maxReadAgeMs = Math.min(options.maxReadAgeMs ?? MAX_READ_AGE_MS, MAX_READ_AGE_MS);
  const env = options.env || process.env;
  const producerOf = options.producer || (dir => defaultProducer(dir, options));
  const scopeOptions = { homeDir: options.homeDir, platformOf: options.platformOf };
  const sessions = new Map();
  const keyOf = scope => scope.dir;

  /**
   * One reading of the session's updates.jsonl; it changes nothing in `s`. `{ capped: true }` (over the size bound,
   * nothing read), or `{ cursor, state }` up to the end of the last whole line read.
   */
  async function readSession(s, file) {
    const pre = await fs.promises.lstat(file);
    if (!pre.isFile()) throw new Error('not a regular file');
    const fh = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    try {
      const st = await fh.stat({ bigint: true });
      if (!st.isFile()) throw new Error('not a regular file');
      const size = Number(st.size);
      if (size > MAX_UPDATES_BYTES) return { capped: true };
      const kept = await continuedWindows(fh, st, s.cursor);
      let windows = kept || { head: NO_BYTES, tail: NO_BYTES };
      let offset = kept ? s.cursor.offset : 0;
      // A file unchanged since the last reading (same size, hence same mtime) holds nothing new: at most a line still
      // being written, read again once the file grows.
      let position = kept && size === s.cursor.size ? size : offset;
      let partial = [];
      const records = [];
      while (position < size) {
        const len = Math.min(CHUNK_BYTES, size - position), buf = Buffer.alloc(len);
        const { bytesRead } = await fh.read(buf, 0, len, position);
        if (!bytesRead) break;
        position += bytesRead;
        const chunk = buf.subarray(0, bytesRead);
        const end = chunk.lastIndexOf(NEWLINE) + 1;
        if (!end) { partial.push(chunk); continue; }
        const whole = partial.length ? Buffer.concat([...partial, chunk.subarray(0, end)]) : chunk.subarray(0, end);
        partial = [chunk.subarray(end)];
        windows = extendWindows(windows, whole);
        offset += whole.length;
        for (const line of whole.toString('utf8').split('\n')) {
          if (!line || !NEEDLES.some(needle => line.includes(needle))) continue;
          try { records.push(JSON.parse(line)); } catch { /* a malformed line carries nothing usable */ }
        }
      }
      const state = reduceGrokSchedules(kept ? s.state : null, grokScheduleEventsFromRecords(records, s.session_id));
      const cursor = { file_id: fileIdOf(st), size, mtime_ns: String(st.mtimeNs), offset,
        head_sha256: sha256(windows.head), tail_sha256: sha256(windows.tail) };
      return { cursor, state };
    } finally { await fh.close(); }
  }

  /** One reading, then (when due) the producer probe; the cursor and table change only when the reading completes. */
  async function readOnce(s, scope) {
    const startedAt = now();
    try {
      const read = await readSession(s, path.join(scope.dir, 'updates.jsonl'));
      if (read.capped) s.reason = 'grok_schedule_source_capped';
      // Another remote file identity appeared mid-reading: nothing is kept; the next reading starts over.
      else if (read.changed) s.reason = 'grok_schedule_source_unreadable';
      else {
        Object.assign(s, { cursor: read.cursor, state: read.state });
        s.reason = null;
        const open = s.state.tasks.length > 0;
        if (open && (startedAt - s.producerAt >= producerCheckMs || startedAt < s.producerAt)) {
          s.producer = await producerOf(scope.dir);
          s.producerAt = startedAt;
        }
      }
    } catch {
      s.reason = 'grok_schedule_source_unreadable';
    }
    s.at = startedAt;
    return s;
  }

  function refresh(scope) {
    if (!object(scope) || !idOf(scope.session_id) || typeof scope.dir !== 'string') return Promise.resolve(null);
    const key = keyOf(scope);
    let s = sessions.get(key);
    if (!s || s.session_id !== scope.session_id) {
      s = { session_id: scope.session_id, cursor: null, state: null, producer: null, producerAt: -Infinity, at: -Infinity, reason: null,
        inflight: null, queued: null, last: Promise.resolve() };
      sessions.set(key, s);
      while (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
    }
    if (s.queued) return s.queued;
    const session = s;
    const flight = session.last.then(() => {
      if (session.queued === flight) session.queued = null;
      return readOnce(session, scope);
    });
    session.queued = flight;
    session.last = flight.catch(() => null);
    return flight;
  }

  function read(watch) {
    try {
      if (!sourceEnabled(env)) return { stats: null, reason: 'grok_schedule_disabled' };
      if (!census().isGrokBackgroundWatch(watch)) return { stats: null, reason: 'grok_schedule_platform_excluded' };
      const scope = grokScheduleScope(watch, scopeOptions);
      if (!scope) return { stats: null, reason: 'grok_schedule_session_unbound' };
      const t = now();
      const key = keyOf(scope);
      let s = sessions.get(key);
      if (!s || s.session_id !== scope.session_id || !s.inflight && (t < s.at || t - s.at >= refreshMs)) {
        const flight = refresh(scope).catch(() => null);
        s = sessions.get(key);
        if (s) { s.inflight = flight; flight.finally(() => { if (s.inflight === flight) s.inflight = null; }); }
      }
      if (!s || s.at === -Infinity) return { stats: null, reason: 'grok_schedule_reading_pending' };
      if (t - s.at > maxReadAgeMs) return { stats: null, reason: 'grok_schedule_reading_stale' };
      if (s.reason) return { stats: null, reason: s.reason };
      if (s.state && s.state.tasks.length && (!s.producer || t - s.producerAt > maxReadAgeMs)) return { stats: null, reason: 'grok_schedule_producer_unknown' };
      return grokScheduleStats(s.state, s.producer, t);
    } catch {
      return { stats: null, reason: 'grok_schedule_unavailable' };
    }
  }

  return { read, refresh };
}

module.exports = {
  SOURCE, PLATFORM, BINDING, ACCOUNT_BINDING, EXECUTOR, THREAD_MODE, LABEL_CHARS, EXPIRY_MS, MAX_READ_AGE_MS, PRODUCER_CHECK_MS,
  PREFIX_HEAD_BYTES, PREFIX_TAIL_BYTES,
  grokScheduleTitle, grokScheduleEventsFromRecords, reduceGrokSchedules, grokScheduleStats, grokScheduleScope, defaultProducer,
  createGrokScheduleReader, sourceEnabled,
};
