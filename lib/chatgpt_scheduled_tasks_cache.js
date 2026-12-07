'use strict';

// ChatGPT desktop scheduled tasks (displayed item native_schedules) for Chat and Work cloud conversations, read from
// the app's own Chromium HTTP cache (~/Library/Caches/Codex/Default/Cache/Cache_Data; the simple-cache framing and
// file-name rule of lib/chatgpt_server_conversation_cache.js). Measured on ChatGPT.app 26.1016.62342 (21477),
// 2026-10-24, against the app bundle and the cache, and again on 26.1120.50957 (30866), 2026-11-29, against the
// cache (the task id and the scheduling result changed shape; every other field this reader uses did not); no value
// is recorded here.
//
// THE APP'S OWN READS. The "Scheduled" view and its sidebar section fetch, with these exact URLs (one cache entry
// each, overwritten by every fetch):
//   backend-api/automations?limit=100                     every task (the scheduled list; refetched each minute while
//                                                          mounted), plus team lists this reader never uses
//   backend-api/automations?filter=scheduled&limit=100    active tasks  } the "active and paused" query
//   backend-api/automations?filter=paused&limit=100       paused tasks  }
//   backend-api/automations?filter={scheduled|paused|finished}&limit=25   the first page of each status section
//   backend-api/automation/<id>                           one task: fetched right after the task is created (the
//                                                          scheduled-task push) and when it is opened
// (The fetch at creation is October's measurement. On 26.1120.50957 the one new task's entry was read only after its
// run, dated then; the cache keeps a single copy, so whether that build still fetches it at creation is not known.)
// A list body is { items: [task], cursor }; cursor null means the list is complete for its filter. A task states
// { id, title, display_title, conversation_id, schedule (VEVENT/RRULE text), schedule_components
// { frequency, start_time, by_* }, next_run_times[], last_run_time, target_time_utc, is_enabled, executor,
// thread_mode, timing_mode, source_conversation_is_work_mode, team_id, current_user_role, updated_at, prompt, … }.
// The prompt is never served.
//
// THE TASK ID is the app's own opaque token. Two shapes are in the cache, both in one list: 32 hex (every task
// last updated through 2026-10-25) and 'Automation_' + 32 hex (43 characters; the tasks last updated 2026-11-09
// and 2026-11-29, and the id in such a task's own URL and scheduling result). The reader checks only that an id
// is a URL-safe token (AUTOMATION_ID): that keeps the task's own URL the one the app fetched and the served
// task_id one lib/native_schedules.js admits. A task is bound by its conversation_id, never by the shape of its
// id; requiring 32 hex refused every list holding a newer task, and with it the line of every task in that list.
//
// THE SCHEDULING RESULT. The bound conversation's own entry (backend-api/conversations/<id>…) carries the tool
// result of a task created in that conversation, a message of author.role 'tool' whose JSON text states the id:
//   26.1120.50957  author.name 'api_tool.call_tool', content { content_type 'code', language 'json', text }, the
//                  text { success, automation_id, message, automation { id, title, schedule, timing_mode,
//                  is_enabled, conversation_id, next_run_time, last_run_time, updated_at, … }, … } (the call
//                  before it: an assistant message to 'api_tool.call_tool' whose text states { path, args })
//   26.1016.62342  content { content_type 'text', parts: [text] }, the text { status, jawbone: { id, title, … } }
// The id is only a hint naming which `automation/<id>` entry to open: binding and state still come from that
// record (its conversation_id, executor, thread_mode and next_run_times; the result states no executor, thread
// mode or frequency, so nothing is served from the result itself).
//
// STATE is the app's own rule (its Scheduled view status): completed when a cloud task has no next run, otherwise
// active when enabled and paused when not ('Active', 'Paused', 'Completed'). A one-time task's time is the app's
// own display rule: target_time_utc, else the first next run, else a zoned start_time.
//
// BINDING (fail closed). A task is served for a watch only when ALL hold: the watch is an exact Chat or Work-cloud
// binding with its conversation catalog account hash (lib/chatgpt_server_conversation_watch.js); the task's newest
// record names exactly that conversation_id; it runs in that conversation (thread_mode existing_chat, executor
// cloud); it is personal (no team_id) and the signed-in user owns it (current_user_role owner, the app's default);
// it is not a condition watch; and source_conversation_is_work_mode, when stated, matches the surface (Work cloud
// true, Chat false). Conversation ids are the server's own and belong to one account, so the account binding is
// the conversation's catalog account (served as its hash). Nothing that names another conversation is served.
//
// FRESHNESS. Each task carries observed_at = the HTTP Date of the entry that supplied its newest record (when the
// app saw that state), never the read time. A record older than MAX_AGE_MS, dated in the future, or from an entry
// whose file time disagrees with its Date is not served. An active task whose run came due after it was observed is
// served as 'unknown' (run_due), never as pending. A newer complete list that no longer shows the task in that
// state makes it 'unknown' (superseded_by_newer_list); a newer complete unfiltered list without it, or a newer
// 404/410 for its own entry, removes it (deleted). With no bound task nothing is served at all (an empty or stale
// cache never claims "no scheduled tasks").
//
// A FAILED READ (26.1120.50957, live r2b-wc-wake-01, 2026-11-29). The app overwrites a list's entry at every fetch,
// and a read that lands in the rewrite fails (the file is not whole yet). A failed read says nothing about the tasks
// the file held, so it does not erase them: the last good reading of that same file stays its reading, and the next
// read tries the file again. (The failure was once remembered for the memo interval instead, and a task whose only
// source was that list lost its line: the board's rows of 15:07:49.9Z and 15:07:51.9Z had none, and the list that
// came back was dated 15:07:50Z.) Nothing is timed: a kept reading is the one the app wrote at its own Date, and
// every rule above applies to it by that Date as before (too old, a run come due, a newer list or the task's own
// 404 saying otherwise), so a file that stays gone ends its tasks' lines exactly when an unchanged file would. Only a
// readable entry replaces a reading; a failure with no good reading before it serves nothing, as before.
//
// NOT CODEX CLOUD. A task a Codex Cloud agent schedules in its own thread (GF-R8 6adbe530…, GF-R10 6adc632c…) is
// cached with conversation_id null and names no thread, environment or project; the only Cloud-thread-keyed entries
// are tbo/by-thread 404s, and the thread's scheduled card arrives through app-server thread items that are not
// persisted locally. No local record binds such a task to its Cloud thread, so codex-desktop-cloud is refused
// (native-limit receipt in the gap-fill finish-line fields/receipts).
//
// A RECORD THE READER DOES NOT RECOGNIZE is skipped and reported, and the list's other records are read (a list
// was once refused whole for one such record, which took every other task's line with it). The report is the
// `skipped` of the decoded list and of read(): the record's place, its id when that is readable, and the first
// field not recognized. An id a list states twice names no one record: neither is read. What a skipped record
// must not do is make its list say a task is gone: a list proves a task absent (deleted, or no longer in that
// state) only when it is complete and accounts for every record it holds, so a skipped record with a readable id
// withholds that proof for its own id, and one whose id cannot be read withholds it for every task. An entry whose
// envelope is wrong (framing, key, date, status, JSON, no item list, too many items) is still refused whole.
//
// Robustness: bounded entry and decoded sizes; framing and CRCs are checked before decoding (parseSimpleCacheEntry);
// list and task entries are small and read synchronously, memoized by file identity and at most once per memo
// interval; the conversation hint is read asynchronously, off the feed path.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { promisify } = require('node:util');
const { parseSimpleCacheEntry, conversationCacheKey, conversationCacheFile } = require('./chatgpt_server_conversation_cache');
const { isChatGptServerTracking, SURFACE_CHAT, SURFACE_WORK_CLOUD } = require('./chatgpt_server_conversation_watch');
const { isCodexDesktopCloudTracking } = require('./codex_desktop_cloud_watch');
const { MAX_TASKS, MAX_TITLE, MAX_SCHEDULE, oldestObservedAt } = require('./native_schedules');

const SOURCE = 'chatgpt-scheduled-tasks-cache';
const BINDING = 'automation-conversation-id';
const ACCOUNT_BINDING = 'conversation-catalog-account';
const API = 'https://chatgpt.com/backend-api';
const KEY_PREFIX = '1/0/_dk_https://chatgpt.com https://chatgpt.com ';
const LISTS = Object.freeze([
  Object.freeze({ url: `${API}/automations?limit=100`, filter: null }),
  Object.freeze({ url: `${API}/automations?filter=scheduled&limit=100`, filter: 'scheduled' }),
  Object.freeze({ url: `${API}/automations?filter=paused&limit=100`, filter: 'paused' }),
  Object.freeze({ url: `${API}/automations?filter=scheduled&limit=25`, filter: 'scheduled' }),
  Object.freeze({ url: `${API}/automations?filter=paused&limit=25`, filter: 'paused' }),
  Object.freeze({ url: `${API}/automations?filter=finished&limit=25`, filter: 'finished' }),
]);
// The app's own list filter → status (scheduled → active, paused → paused, finished → completed).
const FILTER_STATE = Object.freeze({ scheduled: 'active', paused: 'paused', finished: 'completed' });
const PLATFORMS = Object.freeze({ [SURFACE_CHAT]: 'chatgpt-chat', [SURFACE_WORK_CLOUD]: 'chatgpt-work-cloud' });

const DEFAULT_CACHE_DIR = () => path.join(os.homedir(), 'Library', 'Caches', 'Codex', 'Default', 'Cache', 'Cache_Data');
const MAX_LIST_ENTRY_BYTES = 1024 * 1024;
const MAX_LIST_BODY_BYTES = 4 * 1024 * 1024;
const MAX_LIST_ITEMS = 200;
const MAX_TASK_ENTRY_BYTES = 64 * 1024;
const MAX_TASK_BODY_BYTES = 256 * 1024;
const MAX_CONVERSATION_ENTRY_BYTES = 8 * 1024 * 1024;
const MAX_CONVERSATION_BODY_BYTES = 32 * 1024 * 1024;
const MAX_HINT_IDS = 32;
const MAX_CANDIDATES = 64;
const MAX_MEMO_FILES = 256;
const MAX_HINT_CONVERSATIONS = 64;
const MAX_AGE_MS = 6 * 60 * 60 * 1000;
const FUTURE_SKEW_MS = 60 * 1000;
// The entry's file time (local clock, written as the response arrives) and its Date header (server clock, 1 s).
const CLOCK_SKEW_MS = 5 * 60 * 1000;
// A run is due once its time has passed by this much (server times vs this Mac's clock).
const DUE_GRACE_MS = 30 * 1000;
const MEMO_MS = 2000;
const HINT_MEMO_MS = 5000;

// A task id: a URL-safe token (the grammar lib/chatgpt_server_conversation_cache.js reads a wake's automation_id by).
const AUTOMATION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const WORD = /^[a-z][a-z_]{0,31}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const ZONED = /(?:Z|[+-]\d{2}:?\d{2})$/i;

const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
const fail = error => ({ ok: false, error });
const iso = ms => new Date(ms).toISOString();
const brotliDecompress = promisify(zlib.brotliDecompress);
const gunzip = promisify(zlib.gunzip);

/** Epoch ms of a stated ISO time, or 0. */
function isoMs(value) {
  if (typeof value !== 'string' || !value || value.length > 64) return 0;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

const cacheKey = url => KEY_PREFIX + url;
const taskUrl = id => `${API}/automation/${id}`;

/** The simple-cache file name of one URL's entry (the only files this module opens). */
function cacheFileForUrl(url) {
  const digest = crypto.createHash('sha1').update(cacheKey(url)).digest();
  return `${digest.readBigUInt64LE(0).toString(16).padStart(16, '0')}_0`;
}

function decodeBodySync(entry, maxBytes) {
  const limit = { maxOutputLength: maxBytes };
  if (entry.encoding === 'br') return zlib.brotliDecompressSync(entry.body, limit);
  if (entry.encoding === 'gzip') return zlib.gunzipSync(entry.body, limit);
  if (!entry.encoding || entry.encoding === 'identity') {
    if (entry.body.length > maxBytes) throw new Error('oversized body');
    return entry.body;
  }
  throw new Error('unsupported encoding');
}

/**
 * One stated task (pure): `{ record, field }`. `record` holds the fields this reader uses, validated; when one of
 * them is not recognized it is null and `field` names the first such field (the report of a skipped record).
 */
function readTask(raw) {
  const no = field => ({ record: null, field });
  if (!object(raw)) return no('record');
  if (typeof raw.id !== 'string' || !AUTOMATION_ID.test(raw.id)) return no('id');
  const updatedMs = isoMs(raw.updated_at);
  if (!updatedMs) return no('updated_at');
  if (typeof raw.title !== 'string' || raw.title.length > 1000) return no('title');
  if (raw.display_title != null && (typeof raw.display_title !== 'string' || raw.display_title.length > 1000)) return no('display_title');
  if (raw.conversation_id != null && (typeof raw.conversation_id !== 'string' || !CONVERSATION_ID.test(raw.conversation_id))) return no('conversation_id');
  if (typeof raw.is_enabled !== 'boolean') return no('is_enabled');
  if (typeof raw.executor !== 'string' || !WORD.test(raw.executor)) return no('executor');
  for (const key of ['timing_mode', 'thread_mode', 'current_user_role']) {
    if (raw[key] != null && (typeof raw[key] !== 'string' || !WORD.test(raw[key]))) return no(key);
  }
  if (!Array.isArray(raw.next_run_times) || raw.next_run_times.length > 100) return no('next_run_times');
  const nextRuns = raw.next_run_times.map(isoMs);
  if (nextRuns.some(ms => !ms)) return no('next_run_times');
  const lastRunMs = raw.last_run_time == null ? 0 : isoMs(raw.last_run_time);
  if (raw.last_run_time != null && !lastRunMs) return no('last_run_time');
  const targetMs = raw.target_time_utc == null ? 0 : isoMs(raw.target_time_utc);
  if (raw.target_time_utc != null && !targetMs) return no('target_time_utc');
  if (typeof raw.schedule !== 'string' || raw.schedule.length > 4000) return no('schedule');
  const components = raw.schedule_components;
  if (!object(components)) return no('schedule_components');
  if (components.frequency != null && (typeof components.frequency !== 'string' || !WORD.test(components.frequency))) return no('schedule_components.frequency');
  if (components.start_time != null && (typeof components.start_time !== 'string' || components.start_time.length > 64)) return no('schedule_components.start_time');
  if (raw.team_id != null && typeof raw.team_id !== 'string') return no('team_id');
  if (raw.source_conversation_is_work_mode != null && typeof raw.source_conversation_is_work_mode !== 'boolean') return no('source_conversation_is_work_mode');
  const title = (typeof raw.display_title === 'string' && raw.display_title.trim()) || raw.title.trim();
  const startMs = typeof components.start_time === 'string' && ZONED.test(components.start_time) ? isoMs(components.start_time) : 0;
  return { field: '', record: { id: raw.id, updated_ms: updatedMs, title, conversation_id: raw.conversation_id ?? null, is_enabled: raw.is_enabled,
    executor: raw.executor, timing_mode: raw.timing_mode ?? null, thread_mode: raw.thread_mode ?? null,
    role: raw.current_user_role ?? null, team_id: raw.team_id ?? null, work_mode: raw.source_conversation_is_work_mode ?? null,
    next_runs: nextRuns, last_run_ms: lastRunMs, target_ms: targetMs, start_ms: startMs, schedule: raw.schedule.trim(),
    frequency: components.frequency ?? null } };
}

/** One stated task (pure): its validated record, or null when the reader does not recognize it. */
const taskRecord = raw => readTask(raw).record;

/** The app's own status rule (its Scheduled view): 'completed', 'active' or 'paused'. */
function nativeState(record) {
  return record.executor !== 'local' && record.timing_mode !== 'condition_watch' && record.next_runs.length === 0
    ? 'completed' : record.is_enabled ? 'active' : 'paused';
}

function entryHead(buffer, key, mtimeMs) {
  if (!Buffer.isBuffer(buffer)) return fail('scheduled_tasks_malformed');
  const entry = parseSimpleCacheEntry(buffer, key);
  if (!entry.ok) return fail(entry.error === 'conversation_cache_foreign' ? 'scheduled_tasks_foreign_key' : 'scheduled_tasks_malformed');
  if (!(entry.date_ms > 0)) return fail('scheduled_tasks_date_missing');
  if (Number.isFinite(mtimeMs) && mtimeMs > 0 && Math.abs(mtimeMs - entry.date_ms) > CLOCK_SKEW_MS) return fail('scheduled_tasks_clock_mismatch');
  return { ok: true, entry };
}

/**
 * One list entry (pure but for the buffer): `{ ok, error, date_ms, generation_sha256, filter, complete, items,
 * skipped }` with items a Map id → record. A record the reader does not recognize is skipped and reported, never
 * the whole list: `skipped` holds `{ index, id, field }` for each (its place in the list, its id when that is a
 * readable token, else '', and the first field not recognized; 'id_repeated' for an id the list states more than
 * once, which names no one record, so none of them is read). `complete` says the list may prove a task absent: it
 * has no further page (cursor null) and every record it holds is accounted for by id.
 */
function decodeListEntry(buffer, list, { mtimeMs = 0 } = {}) {
  if (!list || !LISTS.includes(list)) return fail('scheduled_tasks_list_unknown');
  if (Buffer.isBuffer(buffer) && buffer.length > MAX_LIST_ENTRY_BYTES) return fail('scheduled_tasks_oversized');
  const head = entryHead(buffer, cacheKey(list.url), mtimeMs);
  if (!head.ok) return head;
  if (head.entry.status !== 200) return fail('scheduled_tasks_not_ok');
  let json;
  try { json = JSON.parse(decodeBodySync(head.entry, MAX_LIST_BODY_BYTES).toString('utf8')); } catch { return fail('scheduled_tasks_malformed'); }
  if (!object(json) || !Array.isArray(json.items) || json.items.length > MAX_LIST_ITEMS
    || (json.cursor != null && typeof json.cursor !== 'string')) return fail('scheduled_tasks_malformed');
  const rows = json.items.map(raw => {
    const { record, field } = readTask(raw);
    return { record, field, id: record ? record.id : object(raw) && typeof raw.id === 'string' && AUTOMATION_ID.test(raw.id) ? raw.id : '' };
  });
  const stated = new Map();
  for (const { id } of rows) if (id) stated.set(id, (stated.get(id) || 0) + 1);
  const items = new Map();
  const skipped = [];
  rows.forEach(({ record, field, id }, index) => {
    if (record && stated.get(id) === 1) items.set(id, record);
    else skipped.push({ index, id, field: field || 'id_repeated' });
  });
  return { ok: true, error: '', date_ms: head.entry.date_ms, generation_sha256: sha256(buffer), filter: list.filter,
    complete: json.cursor == null && skipped.every(row => row.id), items, skipped };
}

/** Does this decoded list hold a record of this id that the reader skipped (so it cannot say the task is absent)? */
const holdsUnread = (list, id) => Array.isArray(list.skipped) && list.skipped.some(row => row.id === id);

/**
 * One task's own entry (pure but for the buffer): `{ ok, error, date_ms, generation_sha256, deleted, record }`;
 * a 404/410 for the task is a deletion witness at its Date. A record the reader does not recognize, or one stating
 * another id than its URL, fails with `field` naming what was not recognized.
 */
function decodeTaskEntry(buffer, id, { mtimeMs = 0 } = {}) {
  if (typeof id !== 'string' || !AUTOMATION_ID.test(id)) return fail('scheduled_tasks_id_invalid');
  if (Buffer.isBuffer(buffer) && buffer.length > MAX_TASK_ENTRY_BYTES) return fail('scheduled_tasks_oversized');
  const head = entryHead(buffer, cacheKey(taskUrl(id)), mtimeMs);
  if (!head.ok) return head;
  const { entry } = head;
  if (entry.status === 404 || entry.status === 410) {
    return { ok: true, error: '', date_ms: entry.date_ms, generation_sha256: sha256(buffer), deleted: true, record: null };
  }
  if (entry.status !== 200) return fail('scheduled_tasks_not_ok');
  let json;
  try { json = JSON.parse(decodeBodySync(entry, MAX_TASK_BODY_BYTES).toString('utf8')); } catch { return fail('scheduled_tasks_malformed'); }
  const { record, field } = readTask(json);
  if (!record || record.id !== id) return { ...fail('scheduled_tasks_malformed'), field: field || 'id' };
  return { ok: true, error: '', date_ms: entry.date_ms, generation_sha256: sha256(buffer), deleted: false, record };
}

/**
 * The task ids a decoded conversation's own scheduling results name (pure): messages of author.role 'tool' whose
 * text is JSON stating `automation_id` (26.1120.50957: the message's content.text) or a `jawbone` object with an
 * `id` (26.1016.62342: a string of content.parts). Hints only; never a binding.
 */
function conversationHintIds(json, conversationId) {
  if (!object(json) || json.conversation_id !== conversationId || !Array.isArray(json.messages)) return [];
  const ids = new Set();
  for (const message of json.messages) {
    if (!object(message) || message.author?.role !== 'tool' || !object(message.content)) continue;
    const texts = Array.isArray(message.content.parts) ? message.content.parts : [message.content.text];
    for (const text of texts) {
      if (typeof text !== 'string' || text.length > 64 * 1024 || !(text.includes('jawbone') || text.includes('automation_id'))) continue;
      let parsed;
      try { parsed = JSON.parse(text); } catch { continue; }
      const id = !object(parsed) ? null : object(parsed.jawbone) ? parsed.jawbone.id : parsed.automation_id;
      if (typeof id === 'string' && AUTOMATION_ID.test(id)) ids.add(id);
      if (ids.size >= MAX_HINT_IDS) return [...ids];
    }
  }
  return [...ids];
}

/** The native-schedules platform of an exact Chat or Work-cloud binding, or '' (refused). */
function scheduledTasksPlatform(watch) {
  return isChatGptServerTracking(watch) ? PLATFORMS[watch.surface] || '' : '';
}

/** Does this record bind to the watch's conversation (pure)? '' when bound, else the refusal reason. */
function bindingRefusal(watch, record) {
  if (record.conversation_id !== watch.session_id) return 'scheduled_task_conversation_foreign';
  if (record.team_id != null) return 'scheduled_task_team';
  if ((record.role ?? 'owner') !== 'owner') return 'scheduled_task_not_owner';
  if (record.thread_mode !== 'existing_chat' || record.executor !== 'cloud') return 'scheduled_task_not_this_conversation';
  if (record.timing_mode === 'condition_watch') return 'scheduled_task_condition_watch';
  if (record.work_mode != null && record.work_mode !== (watch.surface === SURFACE_WORK_CLOUD)) return 'scheduled_task_surface_mismatch';
  return '';
}

/** A one-time task's time by the app's own display rule (target_time_utc, first next run, zoned start), or 0. */
function oneShotMs(record) {
  if (record.frequency !== 'once') return 0;
  return record.target_ms || record.next_runs[0] || record.start_ms || 0;
}

/**
 * Assemble the served value for one watch from decoded entries (pure). `lists` are decodeListEntry results (failed
 * ones ignored), `tasks` a Map id → decodeTaskEntry result, `hintIds` ids from the conversation's own tool results.
 * Returns `{ stats, reason }`.
 */
function scheduledTasksStats(watch, { lists = [], tasks = new Map(), hintIds = [], nowMs, maxAgeMs = MAX_AGE_MS } = {}) {
  const refuse = reason => ({ stats: null, reason });
  if (isCodexDesktopCloudTracking(watch)) return refuse('scheduled_tasks_cloud_thread_not_named');
  const platform = scheduledTasksPlatform(watch);
  if (!platform) return refuse('scheduled_tasks_platform_excluded');
  const accountSha = typeof watch.account_id_sha256 === 'string' ? watch.account_id_sha256 : '';
  if (!SHA256.test(accountSha)) return refuse('account_binding_missing');
  if (!Number.isFinite(nowMs)) return refuse('scheduled_tasks_no_clock');
  const okLists = lists.filter(list => list && list.ok);
  const candidates = candidateIds(watch.session_id, okLists, hintIds);
  const served = [];
  let pending = 0;
  let refusal = 'scheduled_tasks_none_bound';
  for (const id of candidates) {
    const entry = tasks.get(id);
    const records = [];
    for (const list of okLists) {
      const record = list.items.get(id);
      if (record) records.push({ record, date_ms: list.date_ms, generation_sha256: list.generation_sha256 });
    }
    if (entry && entry.ok && entry.record) records.push({ record: entry.record, date_ms: entry.date_ms, generation_sha256: entry.generation_sha256 });
    if (!records.length) continue;
    records.sort((a, b) => b.record.updated_ms - a.record.updated_ms || b.date_ms - a.date_ms);
    const best = records[0];
    if (entry && entry.ok && entry.deleted && entry.date_ms > best.date_ms) { refusal = 'scheduled_task_deleted'; continue; }
    const why = bindingRefusal(watch, best.record);
    if (why) { refusal = why; continue; }
    // A task with no name or schedule to show is skipped (it never empties the conversation's other tasks).
    if (!best.record.title || !best.record.schedule) { refusal = 'scheduled_task_unnamed'; continue; }
    if (best.date_ms > nowMs + FUTURE_SKEW_MS) { refusal = 'scheduled_tasks_from_future'; continue; }
    if (nowMs - best.date_ms > maxAgeMs) { refusal = 'scheduled_tasks_stale'; continue; }
    let state = nativeState(best.record);
    let reason = '';
    // A newer list says the task is gone only when it is complete and holds no skipped record that may be this task.
    const newer = okLists.filter(list => list.complete && list.date_ms > best.date_ms && !list.items.has(id) && !holdsUnread(list, id));
    if (newer.some(list => list.filter === null)) { refusal = 'scheduled_task_deleted'; continue; }
    if (newer.some(list => FILTER_STATE[list.filter] === state)) { state = 'unknown'; reason = 'superseded_by_newer_list'; }
    const runAt = oneShotMs(best.record);
    const nextRun = best.record.next_runs.length ? Math.min(...best.record.next_runs) : 0;
    if (state === 'active' && (nextRun || runAt) <= nowMs - DUE_GRACE_MS) { state = 'unknown'; reason = 'run_due'; }
    if (state === 'active') pending += 1;
    served.push(servedTask(best, state, reason, runAt, nextRun));
  }
  if (!served.length) return refuse(refusal);
  const rank = { active: 0, unknown: 1, paused: 2, completed: 3 };
  served.sort((a, b) => rank[a.native_state] - rank[b.native_state]
    || (a.native_state === 'active' ? Date.parse(a.next_run_at || a.run_at) - Date.parse(b.next_run_at || b.run_at) : 0)
    || Date.parse(b.updated_at) - Date.parse(a.updated_at) || a.task_id.localeCompare(b.task_id));
  const listed = served.slice(0, MAX_TASKS);
  const value = { source: SOURCE, platform, binding: BINDING, account_binding: ACCOUNT_BINDING, account_id_sha256: accountSha,
    pending_count: pending, observed_at: oldestObservedAt(listed), tasks: listed };
  if (served.length > listed.length) value.tasks_truncated = true;
  return { stats: { native_schedules: value }, reason: '' };
}

function candidateIds(conversationId, lists, hintIds) {
  const ids = new Set();
  for (const list of lists) {
    for (const record of list.items.values()) if (record.conversation_id === conversationId) ids.add(record.id);
  }
  for (const id of Array.isArray(hintIds) ? hintIds : []) if (typeof id === 'string' && AUTOMATION_ID.test(id)) ids.add(id);
  return [...ids].sort().slice(0, MAX_CANDIDATES);
}

function servedTask(best, state, reason, runAt, nextRun) {
  const record = best.record;
  const task = { task_id: record.id, title: record.title.slice(0, MAX_TITLE).trim(), native_state: state };
  if (reason) task.state_reason = reason;
  task.schedule = record.schedule.slice(0, MAX_SCHEDULE).trim();
  if (record.frequency) Object.assign(task, { frequency: record.frequency, one_shot: record.frequency === 'once' });
  if (nextRun) task.next_run_at = iso(nextRun);
  if (runAt) task.run_at = iso(runAt);
  if (record.last_run_ms) task.last_run_at = iso(record.last_run_ms);
  Object.assign(task, { updated_at: iso(record.updated_ms), observed_at: iso(best.date_ms), executor: 'cloud',
    thread_mode: 'existing_chat', generation_sha256: best.generation_sha256 });
  return task;
}

const sourceEnabled = (env = process.env) => !/^(0|false|off|no)$/i.test(String(env.ORCHESTRA_LIVEFEED_CHATGPT_SCHEDULED_TASKS || ''));

/**
 * The live reader: `read(watch)` → `{ stats, reason }` (never throws), with `skipped` when a record of an entry it
 * read was not recognized: `{ entry, index, id, field }` each (the entry's URL after backend-api/, then as
 * decodeListEntry reports it). Lists and task entries are read synchronously (each stat'ed at most once per
 * memoMs, decoded only when the file changed; a file whose read fails after a good one keeps that reading and is
 * tried again at every read, header A FAILED READ); the conversation's own entry is read asynchronously for task-id
 * hints (`refreshHints(id)` returns that promise; tests await it).
 */
function createChatGptScheduledTasksReader(options = {}) {
  const cacheDir = options.cacheDir || DEFAULT_CACHE_DIR();
  const fsx = options.fs || fs;
  const fsp = fsx.promises || fs.promises;
  const now = options.now || Date.now;
  const memoMs = options.memoMs ?? MEMO_MS;
  const hintMemoMs = options.hintMemoMs ?? HINT_MEMO_MS;
  const maxAgeMs = Math.min(options.maxAgeMs ?? MAX_AGE_MS, MAX_AGE_MS);
  const env = options.env || process.env;
  const files = new Map();
  const hints = new Map();
  const statKey = st => `${st.ino}:${st.size}:${st.mtimeMs}`;

  function readMemo(name, maxBytes, decode, t) {
    const previous = files.get(name);
    if (previous && t >= previous.at && t - previous.at < memoMs) return previous.value;
    let fd;
    let value;
    let key = '';
    try {
      fd = fsx.openSync(path.join(cacheDir, name), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      const st = fsx.fstatSync(fd);
      if (!st.isFile()) value = fail('scheduled_tasks_unreadable');
      else if (st.size > maxBytes) value = fail('scheduled_tasks_oversized');
      else if (previous && previous.value.ok && previous.key === statKey(st)) { value = previous.value; key = previous.key; }
      else {
        const buffer = Buffer.alloc(st.size);
        const read = fsx.readSync(fd, buffer, 0, st.size, 0);
        value = decode(buffer.subarray(0, read), st.mtimeMs);
        key = value.ok ? statKey(st) : '';
      }
    } catch (error) {
      value = fail(error?.code === 'ENOENT' ? 'scheduled_tasks_missing' : 'scheduled_tasks_unreadable');
    } finally {
      if (fd !== undefined) try { fsx.closeSync(fd); } catch { /* closing cannot change the reading */ }
    }
    // A failed read after a good one (header, A FAILED READ): the good reading stays this file's reading and the next
    // read tries the file again. A failure with no good reading before it is remembered for the memo interval.
    const kept = !value.ok && previous && previous.value.ok ? previous : null;
    files.delete(name);
    files.set(name, kept ? { at: -Infinity, key: kept.key, value: kept.value } : { at: t, key, value });
    while (files.size > MAX_MEMO_FILES) files.delete(files.keys().next().value);
    return kept ? kept.value : value;
  }

  async function refreshHints(conversationId) {
    if (typeof conversationId !== 'string' || !CONVERSATION_ID.test(conversationId)) return [];
    const memo = hints.get(conversationId) || { at: -Infinity, key: '', ids: [] };
    const file = path.join(cacheDir, conversationCacheFile(conversationId));
    let handle;
    try {
      handle = await fsp.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      const st = await handle.stat();
      if (!st.isFile() || st.size > MAX_CONVERSATION_ENTRY_BYTES) { memo.key = ''; memo.ids = []; }
      else if (memo.key !== statKey(st)) {
        const buffer = Buffer.alloc(st.size);
        const { bytesRead } = await handle.read(buffer, 0, st.size, 0);
        const entry = parseSimpleCacheEntry(buffer.subarray(0, bytesRead), conversationCacheKey(conversationId));
        let ids = [];
        if (entry.ok && entry.status === 200) {
          const limit = { maxOutputLength: MAX_CONVERSATION_BODY_BYTES };
          const body = entry.encoding === 'br' ? await brotliDecompress(entry.body, limit)
            : entry.encoding === 'gzip' ? await gunzip(entry.body, limit)
              : !entry.encoding || entry.encoding === 'identity' ? entry.body : null;
          if (body && body.length <= MAX_CONVERSATION_BODY_BYTES) {
            try { ids = conversationHintIds(JSON.parse(body.toString('utf8')), conversationId); } catch { ids = []; }
          }
        }
        memo.key = entry.ok ? statKey(st) : '';
        memo.ids = ids;
      }
    } catch {
      memo.key = '';
      memo.ids = [];
    } finally {
      if (handle) await handle.close().catch(() => {});
    }
    memo.at = now();
    memo.inflight = null;
    hints.delete(conversationId);
    hints.set(conversationId, memo);
    while (hints.size > MAX_HINT_CONVERSATIONS) hints.delete(hints.keys().next().value);
    return memo.ids;
  }

  // The ids the last completed hint read found; a due refresh starts in the background (never awaited here).
  function currentHints(conversationId, t) {
    let memo = hints.get(conversationId);
    if (!memo) {
      memo = { at: -Infinity, key: '', ids: [], inflight: null };
      hints.set(conversationId, memo);
    }
    if (!memo.inflight && (t < memo.at || t - memo.at >= hintMemoMs)) memo.inflight = refreshHints(conversationId).catch(() => []);
    return memo.ids;
  }

  function read(watch) {
    try {
      if (!sourceEnabled(env)) return { stats: null, reason: 'scheduled_tasks_disabled' };
      if (!scheduledTasksPlatform(watch)) {
        return { stats: null, reason: isCodexDesktopCloudTracking(watch) ? 'scheduled_tasks_cloud_thread_not_named' : 'scheduled_tasks_platform_excluded' };
      }
      const t = now();
      const lists = LISTS.map(list => readMemo(cacheFileForUrl(list.url), MAX_LIST_ENTRY_BYTES,
        (buffer, mtimeMs) => decodeListEntry(buffer, list, { mtimeMs }), t));
      const hintIds = currentHints(watch.session_id, t);
      const tasks = new Map();
      for (const id of candidateIds(watch.session_id, lists.filter(list => list.ok), hintIds)) {
        tasks.set(id, readMemo(cacheFileForUrl(taskUrl(id)), MAX_TASK_ENTRY_BYTES,
          (buffer, mtimeMs) => decodeTaskEntry(buffer, id, { mtimeMs }), t));
      }
      const result = scheduledTasksStats(watch, { lists, tasks, hintIds, nowMs: t, maxAgeMs });
      // The report of what was not recognized: skipped list records, and a candidate's own unrecognized record.
      const entryName = url => url.slice(API.length + 1);
      const skipped = lists.flatMap((list, i) => (list.ok ? list.skipped : []).map(row => ({ entry: entryName(LISTS[i].url), ...row })));
      for (const [id, entry] of tasks) if (!entry.ok && entry.field) skipped.push({ entry: entryName(taskUrl(id)), index: 0, id, field: entry.field });
      return skipped.length ? { ...result, skipped } : result;
    } catch {
      return { stats: null, reason: 'scheduled_tasks_unavailable' };
    }
  }

  return { read, refreshHints, cacheDir: () => cacheDir };
}

module.exports = {
  SOURCE, BINDING, ACCOUNT_BINDING, LISTS, FILTER_STATE, MAX_AGE_MS, FUTURE_SKEW_MS, CLOCK_SKEW_MS, DUE_GRACE_MS, MEMO_MS,
  MAX_LIST_ENTRY_BYTES, MAX_TASK_ENTRY_BYTES, MAX_LIST_ITEMS, cacheKey, taskUrl, cacheFileForUrl, taskRecord, nativeState,
  decodeListEntry, decodeTaskEntry, conversationHintIds, scheduledTasksPlatform, bindingRefusal, scheduledTasksStats,
  createChatGptScheduledTasksReader, sourceEnabled,
};
