'use strict';

// Antigravity (agy-app, agy-cli, agy-plugin, agy-ide) background-command census.
//
// A background `run_command` becomes a GENERIC (132) step whose `task_details`
// protobuf names the native job `<conversation>/task-<step>`, its command and
// native description (toolSummary). The language server keeps that step's DB
// status live: 2 RUNNING while the job runs, 3 DONE after a finite exit,
// 6 CANCELED after an explicit `manage_task` kill, 7 ERROR. 5 CLEARED and
// 12 INTERRUPTED are end states too (lib/antigravity_db_status.js terminal set;
// no native sample yet): they end a job as terminal_status 'cleared' /
// 'interrupted', never as running or as an exit. A finite completion
// also writes `brain/<cid>/.system_generated/messages/<uuid>.json` whose content
// states the exit code. That DB status is the authority here; there is no OS pid
// on disk and no process corroboration is attempted (the jobs are children of
// the language server / agy process, which keeps the step status current). If
// that owner dies abnormally a RUNNING row is not rewritten; the DB write stamp
// is served as source age so the UI can show how old the observation is.
//
// Jobs are independent of the parent lifecycle. AGY natively re-invokes the
// agent when a background task finishes (an automatic callback), and its Stop
// hook says fullyIdle:false while a job runs; the existing AGY completion rule
// (lib/gemini_hook_store.js) keeps such a watch working until a fully-idle Stop.
// This module never changes that rule; it only serves the job list beside it.
//
// Fail closed: an unreadable/absent/oversized source is 'unavailable' with the
// last-observed jobs, never an empty confirmed list. SSH watches never read local
// files: an SSH watch is 'unavailable' (no SSH route).
//
// Deliberate differences of an SSH census from a local one (W96, review R64):
//   - source_mtime_ms is the remote DB/WAL write age carried onto the local clock (the
//     remote now minus its write stamp, subtracted from the answer's arrival), so it is
//     off by up to the ssh latency, never by the hosts' clock offset;
//   - an answer is observed (observed_ms, confirmed_ms, the reducer's clock) at the start
//     of the poll that produced it, never later than the native state it reports;
//   - one census answer is capped at 4 MiB (CENSUS_MAX_OUTPUT_BYTES; a local read's buffer
//     is MAX_ROWS_OUTPUT_BYTES, about 20 MB): an oversized census is 'unavailable', never
//     truncated;
//   - the raw completion notices (up to 256 KiB each) cross the wire only for asked DONE
//     steps and stay in the per-host cache only until the next answer; they are never
//     served or recorded (the recorder keeps the id, exit code and sha256 of each).
// (The per-turn token counts' difference is in lib/live_feed_stats/agy.js.)
//
// Sub-agents' jobs (hold-v2 "Background work", 2026-11-24): a job a sub-agent starts is a step of the CHILD's own
// conversation DB (its task id `<child>/task-<step>`, its completion notice addressed to the child in
// brain/<child>/.system_generated/messages; live agy CLI 1.5.14 child-background-work: four child jobs, the parent's DB
// held no task row at any read). Each child the parent's own creation receipts admit (lib/antigravity_subagents.js
// parseSubAgentChildren over the watch's own transcript, the rule the child lanes use, lib/live_feed_child_tail.js),
// in the watch's own root, is censused with the same read, projection and reducer as the parent, into its own state, and
// its jobs are served stamped owning_child_id = the child's conversation id (the id of its lane), so the page lists them
// under that sub-agent. Identity: exact receipt-declared ids only (never a DB found in the folder), the parent never its
// own child, a declared transcript in another root refused. Local app and CLI may also supply descendants from the
// child lanes' verified ancestry graph. A child whose DB is missing, unreadable or not its record (agyDbProtoStore) is 'unavailable' (its last-observed jobs kept),
// which makes the row's census 'unavailable' ("list may be incomplete") without hiding the other jobs. Cost: per census
// tick (the TTL below) at most one stat of the watch's transcript (parsed again only when it changed) and, per admitted
// child, the parent's rule: check the DB and WAL, then read the DB on a write or while retrying a completion notice.
// A DB or WAL change for an already-running job advances only its conversation's census. At most
// MAX_CENSUS_CHILDREN children are read; beyond them the census is 'unavailable'. Recording: a child's
// observations carry `census_child_id`; the parent's keep their shape.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { agyDbHasSidecar, agyDbImmutableUri, agyDbReadTarget, agyDbProtoStore, agyDbProtoStoreError } = require('./agy_db_sidecars');

const SQLITE_BIN = '/usr/bin/sqlite3';
const FRESHNESS_MS = 30000;
const MAX_JOBS = 16;
const MAX_ROWS = 1000;
const MAX_TASK_DETAILS_BYTES = 8192;
const MAX_METADATA_BYTES = 131072;
const MAX_MESSAGE_BYTES = 262144;
const MAX_MESSAGE_FILES = 1000;
const MAX_MESSAGE_READS = 50;
const READ_TIMEOUT_MS = 2500;
// Normal refresh cadence. A running job's own DB or WAL write can trigger an earlier census.
const AGY_CENSUS_TTL_MS = 2500;
const MAX_EXIT_NOTICE_TRIES = 3;
const MAX_CENSUS_CHILDREN = 16;
const MAX_RECEIPT_TRANSCRIPT_BYTES = 16 * 1024 * 1024;
const AGY_ROOTS = Object.freeze(['antigravity', 'antigravity-cli', 'antigravity-ide']);
const STATUS = Object.freeze({ RUNNING: 2, DONE: 3, CLEARED: 5, CANCELED: 6, ERROR: 7, INTERRUPTED: 12 });
// Every terminal step status of lib/antigravity_db_status.js ends a job.
const TERMINAL = Object.freeze({ 3: 'finished', 5: 'cleared', 6: 'cancelled', 7: 'error', 12: 'interrupted' });
const TERMINAL_SQL_LIST = Object.keys(TERMINAL).join(',');
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const HASH = /^[a-f0-9]{64}$/;

const hash = x => crypto.createHash('sha256').update(typeof x === 'string' || Buffer.isBuffer(x) ? x : JSON.stringify(x)).digest('hex');
const freeze = x => { if (x && typeof x === 'object') { for (const v of Object.values(x)) freeze(v); Object.freeze(x); } return x; };
const finite = x => Number.isSafeInteger(x) && x >= 0;
const text = (x, max = 32768) => typeof x === 'string' && x.length <= max && !x.includes('\0');
const identity = x => ({ session_id: x?.session_id || '', source_host: x?.source_host || '' });
const same = (a, b) => a.session_id === b.session_id && a.source_host === b.source_host;
const jobId = (cid, step) => `${cid}/task-${step}`;

/* ------------------------------------------------------------------ minimal protobuf reader */

function readVarint(buf, i) {
  let value = 0, scale = 1;
  for (let n = 0; n < 10; n++) {
    if (i >= buf.length) return null;
    const c = buf[i++];
    value += (c & 0x7f) * scale;
    if (!(c & 0x80)) return Number.isSafeInteger(value) ? { value, next: i } : null;
    scale *= 128;
  }
  return null;
}

/** Top-level fields of one message: Map<field, Array<{wire, value|bytes}>>; null when malformed. */
function protoFields(buf) {
  if (!Buffer.isBuffer(buf)) return null;
  const out = new Map();
  let i = 0;
  while (i < buf.length) {
    const tag = readVarint(buf, i);
    if (!tag || tag.value < 8) return null;
    i = tag.next;
    const field = Math.floor(tag.value / 8), wire = tag.value % 8;
    let entry;
    if (wire === 0) {
      const v = readVarint(buf, i); if (!v) return null; i = v.next; entry = { wire, value: v.value };
    } else if (wire === 2) {
      const len = readVarint(buf, i); if (!len || len.next + len.value > buf.length) return null;
      entry = { wire, bytes: buf.subarray(len.next, len.next + len.value) }; i = len.next + len.value;
    } else if (wire === 1) { if (i + 8 > buf.length) return null; i += 8; continue; }
    else if (wire === 5) { if (i + 4 > buf.length) return null; i += 4; continue; }
    else return null;
    if (!out.has(field)) out.set(field, []);
    out.get(field).push(entry);
  }
  return out;
}
const one = (fields, n, wire) => { const v = fields?.get(n); return v && v.length === 1 && v[0].wire === wire ? v[0] : null; };
const str = (fields, n) => { const v = one(fields, n, 2); const s = v ? v.bytes.toString('utf8') : null; return s != null && text(s) ? s : null; };
function timestampMs(entry) {
  if (!entry || entry.wire !== 2) return null;
  const f = protoFields(entry.bytes), s = one(f, 1, 0), ns = f?.get(2) ? one(f, 2, 0) : { value: 0 };
  if (!s || !ns || ns.value >= 1e9) return null;
  const ms = s.value * 1000 + Math.floor(ns.value / 1e6);
  return finite(ms) ? ms : null;
}

/** task_details: 1 id, 2 log URI, 4 command, 7 native description. */
function decodeAgyTaskDetails(buf) {
  const f = protoFields(buf);
  if (!f) return null;
  const id = str(f, 1), command = str(f, 4), description = f.has(7) ? str(f, 7) : '';
  if (!id || description == null || (f.has(4) && command == null)) return null;
  return { id, log_uri: f.has(2) ? str(f, 2) : null, command: command || '', description };
}

/** step metadata: 1 created, 4 tool call {1 id, 2 name, 3 args JSON}, 6 started, 8 ended, 20 {2 step, 4 cid}, 26 {1: [{1 status, 2 at}]} status history. */
function decodeAgyStepMetadata(buf) {
  const f = protoFields(buf);
  if (!f) return null;
  const call = one(f, 4, 2) ? protoFields(one(f, 4, 2).bytes) : null;
  let args = null;
  try { const raw = call && str(call, 3); args = raw ? JSON.parse(raw) : null; } catch { return null; }
  const owner = one(f, 20, 2) ? protoFields(one(f, 20, 2).bytes) : null;
  const transitions = [];
  for (const history of f.get(26) || []) {
    if (history.wire !== 2) return null;
    const h = protoFields(history.bytes);
    if (!h) return null;
    for (const entry of h.get(1) || []) {
      if (entry.wire !== 2) return null;
      const t = protoFields(entry.bytes), s = one(t, 1, 0), at = timestampMs(one(t, 2, 2));
      if (!s || at == null) return null;
      transitions.push({ status: s.value, at_ms: at });
    }
  }
  return {
    tool_call_id: call ? str(call, 1) : null,
    tool_name: call ? str(call, 2) : null,
    args: args && typeof args === 'object' && !Array.isArray(args) ? args : null,
    created_ms: timestampMs(one(f, 1, 2)),
    started_ms: timestampMs(one(f, 6, 2)),
    ended_ms: timestampMs(one(f, 8, 2)),
    owner_step: owner && one(owner, 2, 0) ? one(owner, 2, 0).value : (owner && !owner.has(2) ? 0 : null),
    owner_conversation: owner ? str(owner, 4) : null,
    transitions,
  };
}

/* ------------------------------------------------------------------ census projection */

/**
 * Project raw step rows ({idx, status, step_type, td_len, td, md}) of one conversation DB into
 * its background-shell census. Rows of other kinds or conversations, and running tasks whose own
 * metadata names another tool (a `schedule` timer, W96b), are ignored; a malformed or oversized
 * candidate makes the census incomplete (never silently dropped as "no job").
 */
function projectAgyBackgroundCensus(rows, cid) {
  if (!Array.isArray(rows) || !UUID.test(cid || '')) return null;
  const jobs = [];
  let complete = rows.length <= MAX_ROWS, active = 0;
  for (const row of rows.slice(0, MAX_ROWS)) {
    const idx = row?.idx, status = row?.status;
    if (!finite(idx) || !Number.isSafeInteger(status)) { complete = false; continue; }
    const terminal = Object.hasOwn(TERMINAL, status);
    if (typeof row.td !== 'string' || !row.td || row.td_len > MAX_TASK_DETAILS_BYTES) { if (!terminal) complete = false; continue; }
    const td = decodeAgyTaskDetails(Buffer.from(row.td, 'hex'));
    if (!td) { if (!terminal) complete = false; continue; }
    // Foreign task ids (another conversation or step) and non-shell task kinds are not ours.
    if (td.id !== jobId(cid, idx) || !td.command) continue;
    // GENERIC (132) on app 2.22 / CLI 1.3.x / plugin hub; RUN_COMMAND (21) on Antigravity IDE 2.5.5,
    // whose older language server still persists background commands as RUN_COMMAND steps with the
    // same task_details identity. The exact own-task id above binds either shape.
    if (row.step_type !== 132 && row.step_type !== 21) { if (!terminal) complete = false; continue; }
    const job = { id: td.id, step_index: idx, native_status: status, command: td.command, description: td.description,
      started_ms: null, exit_code: null };
    if (!terminal) {
      const md = typeof row.md === 'string' && row.md ? decodeAgyStepMetadata(Buffer.from(row.md, 'hex')) : null;
      // Bound to this conversation and step; a mismatch is a foreign or corrupted row.
      const owned = md && !(md.owner_conversation && md.owner_conversation !== cid) && !(md.owner_step != null && md.owner_step !== idx);
      // W96b: a task of this conversation and step that another tool started is not a background command, so it is
      // not a job and does not make the census incomplete. The live case: agy-cli 1.3.3's `schedule` tool keeps a
      // timer task (task_details like a command's) RUNNING for its DurationSeconds, and a waiting agent schedules one
      // after another, which made the census unavailable for each timer's whole duration (W96 live leg A2).
      if (owned && md.tool_name && md.tool_name !== 'run_command') continue;
      if (++active > MAX_JOBS) { complete = false; continue; }
      if (md) {
        if (!owned || md.args && typeof md.args.CommandLine === 'string' && md.args.CommandLine !== td.command) { complete = false; continue; }
        const running = md.transitions.find(t => t.status === STATUS.RUNNING);
        job.started_ms = running?.at_ms ?? md.started_ms ?? md.created_ms ?? null;
        if (!job.description && text(md.args?.toolSummary, 1000)) job.description = md.args.toolSummary;
      }
    }
    jobs.push(job);
  }
  return { jobs, complete };
}

/* ------------------------------------------------------------------ pure reducer + snapshot */

function emptyState(owner) { return { identity: owner, tasks: [], ended: [], census_sha256: null }; }

function reduceAgyBackgroundTasks(state, event = {}, options = {}) {
  const owner = identity(options.identity || state?.identity), body = event.body || {}, at = options.nowMs;
  if (!owner.session_id || !finite(at) || state?.identity && !same(state.identity, owner) || !same(identity(body), owner))
    return state || emptyState(owner);
  const tasks = new Map((state?.tasks || []).map(t => [t.id, { ...t }]));
  const ended = new Map((state?.ended || []).map(t => [t.id, t]));
  let census = state?.census_sha256 || null;
  const result = () => ({ identity: owner, tasks: [...tasks.values()], ended: [...ended.values()].slice(-1000), census_sha256: census });
  const lastObserved = (t, status) => ({ ...t, source_status: status, confirmed_running: false, observation_state: 'last_observed' });
  if (event.name === 'NativeCensus') {
    if (!Array.isArray(body.jobs) || body.jobs.length > MAX_ROWS || typeof body.complete !== 'boolean'
      || !HASH.test(body.source_sha256 || '') || body.source_mtime_ms != null && !finite(body.source_mtime_ms)) return result();
    const seen = new Set();
    for (const job of body.jobs) {
      if (!finite(job?.step_index) || job.id !== jobId(owner.session_id, job.step_index) || seen.has(job.id)
        || !Number.isSafeInteger(job.native_status) || !text(job.command) || !job.command || !text(job.description, 1000)) return result();
      seen.add(job.id);
    }
    for (const job of body.jobs) {
      const old = tasks.get(job.id), terminal = TERMINAL[job.native_status];
      if (terminal) {
        tasks.delete(job.id);
        const prior = ended.get(job.id);
        // Only a job this census tracked gains an ended record; old finished rows stay history.
        if (!old && !prior) continue;
        const exit = job.native_status === STATUS.DONE && Number.isSafeInteger(job.exit_code) ? job.exit_code : null;
        if (!prior || prior.exit_code == null && exit != null)
          ended.set(job.id, { id: job.id, step_index: job.step_index, terminal_status: terminal, native_status: job.native_status,
            exit_code: exit ?? prior?.exit_code ?? null, observed_ms: prior?.observed_ms ?? at, source_sha256: body.source_sha256 });
        continue;
      }
      if (ended.has(job.id)) continue; // a terminal step never revives
      const base = { id: job.id, kind: 'shell', command: job.command, description: job.description, ...owner, step_index: job.step_index,
        started_ms: finite(job.started_ms) ? job.started_ms : old?.started_ms ?? null, observed_ms: at,
        source: 'native-db-step', native_status: job.native_status, source_mtime_ms: body.source_mtime_ms ?? null, source_sha256: body.source_sha256 };
      if (job.native_status === STATUS.RUNNING)
        tasks.set(job.id, { ...base, confirmed_ms: at, source_status: 'available', observation_state: 'confirmed_running', confirmed_running: true });
      else // created / awaiting permission / unknown: identified, not confirmed running
        tasks.set(job.id, { ...base, confirmed_ms: old?.confirmed_ms ?? null, source_status: 'available', observation_state: 'last_observed', confirmed_running: false });
    }
    // A vanished or unlisted row is never an exit: keep it as last observed, unavailable.
    for (const [id, t] of tasks) if (!seen.has(id)) tasks.set(id, lastObserved(t, 'unavailable'));
    census = body.complete ? body.source_sha256 : null;
  } else if (event.name === 'SourceUnchanged') {
    // The mtime-gated DB is byte-for-byte the census already reduced: refresh its observation clock.
    if (!census || body.source_sha256 !== census) return result();
    for (const [id, t] of tasks) if (t.confirmed_running) tasks.set(id, { ...t, observed_ms: at, confirmed_ms: at });
  } else if (event.name === 'SourceUnavailable') {
    for (const [id, t] of tasks) tasks.set(id, lastObserved(t, 'unavailable'));
    census = null;
  }
  return result();
}

function snapshotAgyBackgroundTasks(state, nowMs) {
  return (state?.tasks || []).map(t => {
    const { source_sha256, ...served } = t;
    return { ...served, ...(t.confirmed_running && (nowMs < t.observed_ms || nowMs - t.observed_ms > FRESHNESS_MS)
      ? { source_status: 'stale', confirmed_running: false, observation_state: 'last_observed' } : {}) };
  }).sort((a, b) => (a.started_ms ?? Infinity) - (b.started_ms ?? Infinity) || a.step_index - b.step_index);
}

/* ------------------------------------------------------------------ native source location */

function agyProviderHome(homeDir) {
  return homeDir || ((process.env.ORCHESTRA_TEST_MODE === '1'
    && String(process.env.ORCHESTRA_TEST_PROVIDER_ROOT || '').trim()) || os.homedir());
}

/** An AGY-family watch (any surface: app, cli, plugin, ide; local or ssh). Legacy Gemini CLI is not. */
function isAgyBackgroundWatch(w) {
  if (!w || typeof w !== 'object' || w.kind !== 'ide_agent' || !['gemini', 'gemini_cli'].includes(w.provider)) return false;
  const cid = String(w.session_id || '');
  if (!UUID.test(cid) || w.conversation_id != null && w.conversation_id !== cid) return false;
  const transcript = String(w.transcript_path || '');
  if (transcript) return /\/\.gemini\/antigravity(?:-cli|-ide)?\/brain\//.test(transcript);
  return true;
}

function agyConversationCensusScope(root, cid) {
  return { conversation_id: cid, root, db_path: path.join(root, 'conversations', cid + '.db'),
    messages_dir: path.join(root, 'brain', cid, '.system_generated', 'messages') };
}

/** Exact local native paths for a watch, or null. The root comes from the watch's own binding. */
function agyBackgroundScope(w, options = {}) {
  try {
    if (!isAgyBackgroundWatch(w) || (w.source || 'local') !== 'local' || w.host || w.remote_host) return null;
    const home = path.resolve(agyProviderHome(options.homeDir)), cid = String(w.session_id);
    const roots = AGY_ROOTS.map(name => path.join(home, '.gemini', name));
    const fromPath = (value, suffix) => {
      let v = String(value || '');
      if (v.startsWith('~/')) v = path.join(home, v.slice(2));
      if (!v) return undefined;
      if (!path.isAbsolute(v) || path.normalize(v) !== v || /[\0\r\n]/.test(v)) return null;
      return roots.find(root => v === path.join(root, 'brain', cid) + suffix) || null;
    };
    const t = fromPath(w.transcript_path, '/.system_generated/logs/transcript_full.jsonl')
      ?? fromPath(w.transcript_path, '/.system_generated/logs/transcript.jsonl');
    const a = fromPath(w.artifact_directory_path || w.artifactDirectoryPath, '');
    if (t === null && w.transcript_path || a === null) return null;
    let root = t || a;
    if (t && a && t !== a) return null;
    if (!root) {
      // No path binding: the conversation UUID must exist in exactly one native root.
      const found = roots.filter(r => { try { return fs.statSync(path.join(r, 'conversations', cid + '.db')).isFile(); } catch { return false; } });
      if (found.length !== 1) return null;
      root = found[0];
    }
    return agyConversationCensusScope(root, cid);
  } catch { return null; }
}

/**
 * Pure: the census scopes of the children the parent's own creation receipts in `transcriptText` admit
 * (lib/antigravity_subagents.js parseSubAgentChildren, the child lanes' rule), in receipt order, or null when there is
 * no text. Each is an exact receipt-declared conversation id in the parent's own root: the watched conversation is
 * never its own child, a repeated declaration is one child, and a declared transcript (logAbsoluteUri) in another root
 * or home is refused. Older receipts without a path are still bound by their typed conversation id. This parser
 * reads only root receipts; deeper owners come from the verified child graph.
 */
function agyChildCensusScopes(transcriptText, scope) {
  if (typeof transcriptText !== 'string' || !scope || !UUID.test(scope.conversation_id || '') || typeof scope.root !== 'string') return null;
  const { parseSubAgentChildren } = require('./antigravity_subagents');
  if (!path.isAbsolute(scope.root)) return null;
  const home = path.dirname(path.dirname(scope.root)), out = [], seen = new Set();
  for (const child of parseSubAgentChildren(transcriptText)) {
    const cid = String(child?.conversationId || '');
    if (!UUID.test(cid) || cid === scope.conversation_id || seen.has(cid)) continue;
    let declared = String(child.transcriptPath || '').replace(/\\/g, '/');
    if (declared) {
      const exact = path.join(scope.root, 'brain', cid, '.system_generated', 'logs', 'transcript.jsonl');
      const relative = path.relative(home, exact);
      if (declared !== exact) {
        try { declared = decodeURI(declared); } catch { continue; }
      }
      if (declared !== exact && declared.replace(/^(?:~|\.)\//, '') !== relative) continue;
    }
    seen.add(cid);
    out.push(agyConversationCensusScope(scope.root, cid));
  }
  return out;
}

/** The watch's own transcript file (the receipts' source), resolved like agyBackgroundScope binds it, or null. */
function agyWatchReceiptTranscript(w, scope, options = {}) {
  let v = String(w?.transcript_path || '');
  if (!v || !scope) return null;
  if (v.startsWith('~/')) v = path.join(path.resolve(agyProviderHome(options.homeDir)), v.slice(2));
  const logs = path.join(scope.root, 'brain', scope.conversation_id, '.system_generated', 'logs');
  return [path.join(logs, 'transcript_full.jsonl'), path.join(logs, 'transcript.jsonl')].includes(v) ? v : null;
}

/** True when any SQLite sidecar (-wal, -shm, -journal) exists, of any size, even 0 bytes. */
const hasSqliteSidecar = agyDbHasSidecar;

/** A file: URI for an immutable open, with the URI-special characters of the path escaped. */
const immutableSqliteUri = agyDbImmutableUri;

/**
 * The sqlite3 open target (lib/agy_db_sidecars.js agyDbReadTarget, W48/R24-4): a sidecar-less
 * (checkpointed, quiescent) DB is opened immutable; a live or 0-byte WAL or an -shm means
 * `file:…?mode=ro&readonly_shm=1`, so SQLite merges the WAL, never reads a changing main file as immutable,
 * and can neither create nor write the provider's -shm. A -wal without a -shm, or a lone rollback journal
 * beside a non-WAL DB (a write in progress, e.g. a new DB's schema init), throws the transient error (each
 * caller's "unavailable" result).
 */
function sqliteReadTarget(dbPath) {
  // A proto-store conversation's stale DB (H44-C3): every caller's "unavailable" shape, never its empty rows.
  if (agyDbProtoStore(dbPath)) throw agyDbProtoStoreError();
  return agyDbReadTarget(dbPath, { immutable: true });
}

function statSignature(file) {
  try { const s = fs.lstatSync(file); return s.isFile() && !s.isSymbolicLink() ? [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs] : null; } catch { return null; }
}

function databaseSignature(dbPath) {
  return [statSignature(dbPath), statSignature(dbPath + '-wal')];
}

/**
 * The census query, shared by the local sqlite3 read below and the remote python read
 * (lib/antigravity_cli_tracker.js), so both return the same rows: {idx, status, step_type, td_len, td, md}.
 */
const AGY_BACKGROUND_ROWS_SQL = 'SELECT idx, status, step_type, length(task_details) AS td_len,'
  + ` CASE WHEN length(task_details) <= ${MAX_TASK_DETAILS_BYTES} THEN hex(task_details) END AS td,`
  + ` CASE WHEN status IN (${TERMINAL_SQL_LIST}) OR length(metadata) > ${MAX_METADATA_BYTES} THEN NULL ELSE hex(metadata) END AS md`
  + ` FROM steps WHERE task_details IS NOT NULL AND length(task_details) > 0 ORDER BY idx LIMIT ${MAX_ROWS + 1};`;
const completedTimerMetadata = `status = 3 AND step_type = 132 AND length(metadata) <= ${MAX_METADATA_BYTES}
  AND instr(metadata, CAST('schedule' AS BLOB)) > 0`;
const AGY_BACKGROUND_CAPTURE_ROWS_SQL = AGY_BACKGROUND_ROWS_SQL.replace(' AS md FROM steps',
  ` AS md, CASE WHEN idx IN (SELECT idx FROM steps WHERE ${completedTimerMetadata} ORDER BY idx DESC LIMIT 16)
    THEN hex(metadata) END AS timer_md FROM steps`);
// The largest output the census query can return (the local read's buffer, and the remote read's cap).
const MAX_ROWS_OUTPUT_BYTES = 2 * (MAX_JOBS * (MAX_METADATA_BYTES + MAX_TASK_DETAILS_BYTES) + MAX_ROWS * MAX_TASK_DETAILS_BYTES);

/** One bounded read-only census query. Resolves to rows or null (never rejects). */
function readAgyBackgroundRows(dbPath, options = {}) {
  const run = options.execFile || execFile;
  const main = statSignature(dbPath);
  if (!main) return Promise.resolve(null);
  let target;
  try { target = sqliteReadTarget(dbPath); } catch { return Promise.resolve(null); } // -wal without -shm: unavailable now
  const sql = options.captureCompletedTimers ? AGY_BACKGROUND_CAPTURE_ROWS_SQL : AGY_BACKGROUND_ROWS_SQL;
  return new Promise(resolve => {
    try {
      run(SQLITE_BIN, ['-readonly', '-json', target, sql],
        { timeout: READ_TIMEOUT_MS, encoding: 'utf8',
          maxBuffer: MAX_ROWS_OUTPUT_BYTES + (options.captureCompletedTimers ? 32 * MAX_METADATA_BYTES : 0) },
        (err, stdout) => {
          if (err) return resolve(null);
          try { const out = String(stdout || '').trim(); const rows = out ? JSON.parse(out) : []; resolve(Array.isArray(rows) ? rows : null); }
          catch { resolve(null); }
        });
    } catch { resolve(null); }
  });
}

/**
 * Pure: one native completion notice (the raw JSON text of brain/<cid>/.system_generated/messages/<uuid>.json)
 * → { id, exit_code, message_sha256 } for this conversation's own task, or null. Shared by the local and
 * the SSH reads, so a notice states the same exit code whichever host it was read on.
 */
function agyCompletionNoticeExit(raw, cid) {
  // Each reader caps the notice's size before it gets here (MAX_MESSAGE_BYTES).
  if (typeof raw !== 'string' || !UUID.test(cid || '')) return null;
  try {
    const m = JSON.parse(raw), tool = m?.sourceMetadata?.tool;
    if (m && tool && m.recipient === cid && tool.conversationId === cid && finite(tool.stepIndex)
      && m.sender === jobId(cid, tool.stepIndex) && typeof m.content === 'string') {
      const head = `Task id "${m.sender}" finished with result:`;
      // The exit code is read from the notice's result line only: the first non-blank line after the head. The app writes
      // it flush left after a blank line ("The command exited with code N."), Antigravity IDE (2.5.x) RUN_COMMAND notices
      // indent it with tabs, and CLI 1.5.14 writes "Command exited with code N." on the very next line. The command's own
      // output follows that line (1.5.14 "Command output:", the app's "Output:"), so the same phrase anywhere later in the
      // notice (a command that prints it) is never read as the job's exit code (a false exit code on a finished job).
      const resultLine = /^\n(?:[ \t]*\n)*[ \t]*(?:The command|Command) exited with code (-?\d+)\.(?:\r?\n|$)/;
      const code = m.content.startsWith(head) ? resultLine.exec(m.content.slice(head.length)) : null;
      return code ? { id: m.sender, exit_code: Number(code[1]), message_sha256: hash(raw) } : null;
    }
  } catch { /* not a notice */ }
  return null;
}

/**
 * Exit codes for finished jobs from their native completion notices, bounded: at most
 * MAX_MESSAGE_FILES directory entries and MAX_MESSAGE_READS small regular files per call.
 * Resolves Map<jobId, {exit_code, message_sha256}>; a missing/unreadable notice is simply absent.
 */
async function readAgyCompletionExitCodes(messagesDir, cid, jobs, cache = new Map()) {
  const out = new Map(), wanted = new Map(jobs.map(j => [j.id, j]));
  if (!wanted.size) return out;
  let names;
  try {
    const st = fs.lstatSync(messagesDir);
    if (!st.isDirectory() || st.isSymbolicLink()) return out;
    names = fs.readdirSync(messagesDir).filter(n => /^[0-9a-f-]{36}\.json$/i.test(n));
  } catch { return out; }
  if (names.length > MAX_MESSAGE_FILES) return out;
  let reads = 0;
  for (const name of names) {
    if (out.size === wanted.size) break;
    const file = path.join(messagesDir, name);
    try {
      const st = fs.lstatSync(file);
      if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_MESSAGE_BYTES || st.uid !== process.getuid?.()) continue;
      const key = JSON.stringify([file, st.ino, st.size, st.mtimeMs]);
      let parsed = cache.get(key);
      if (parsed === undefined) {
        if (++reads > MAX_MESSAGE_READS) break;
        parsed = agyCompletionNoticeExit(fs.readFileSync(file, 'utf8'), cid);
        if (cache.size > 500) cache.clear();
        cache.set(key, parsed);
      }
      if (parsed && wanted.has(parsed.id) && Number.isSafeInteger(parsed.exit_code)) out.set(parsed.id, parsed);
    } catch { /* unreadable notice: exit code stays unknown */ }
  }
  return out;
}

/* ------------------------------------------------------------------ link epoch */

// A watch's link, as the census keys it. linked_at is the watch's current scope: the link instant, then each re-arm's
// (a Done -> Working re-arm or a gate resume, lib/watch_tracker.js resumeWatchTracking). A re-arm is the same link of
// the same conversation, whose jobs run on whatever the row's state ("a job counts in the indicator from the moment it
// starts, whichever agent started it and whatever the row's state"), so before linked_at moves the re-arm keeps the
// link's own instant once, in agy_first_linked_at (keepAgyWatchFirstLink), and the census keys on that epoch: it
// survives the re-arm instead of restarting empty (the job list blanked for 56-322 ms, and a job that finished across
// the re-arm lost its ended record, 2026-11-24). A new link (the watch-link endpoint builds a fresh watch) carries
// no agy_first_linked_at, so it still starts an empty census, as does every other binding field.
const isCanonicalIso = value => typeof value === 'string' && Number.isFinite(Date.parse(value))
  && new Date(Date.parse(value)).toISOString() === value;

/** Called by a re-arm before it advances linked_at: keep an AGY watch's own link instant (once). */
function keepAgyWatchFirstLink(wt) {
  if (!wt || typeof wt !== 'object' || wt.kind !== 'ide_agent' || !['gemini', 'gemini_cli'].includes(wt.provider)
    || Object.hasOwn(wt, 'agy_first_linked_at') || !isCanonicalIso(wt.linked_at)) return false;
  wt.agy_first_linked_at = wt.linked_at;
  return true;
}

/** The link epoch: agy_first_linked_at once a re-arm recorded it (never after linked_at), else linked_at. */
function agyWatchLinkEpoch(wt) {
  const first = wt?.agy_first_linked_at;
  return isCanonicalIso(first) && isCanonicalIso(wt.linked_at) && Date.parse(first) <= Date.parse(wt.linked_at)
    ? first : wt?.linked_at;
}

/* ------------------------------------------------------------------ adapter */

function createAgyBackgroundTaskAdapter(options = {}) {
  const states = new Map(), flights = new Set(), messageCache = new Map();
  let closed = false;
  const now = options.now || Date.now, ttl = options.ttlMs ?? AGY_CENSUS_TTL_MS;
  const readRows = options.readRows || readAgyBackgroundRows;
  const readExits = options.readExitCodes || ((dir, cid, jobs) => readAgyCompletionExitCodes(dir, cid, jobs, messageCache));
  const enabled = () => options.isEnabled?.() !== false;
  const binding = w => JSON.stringify([w.kind, w.provider, w.surface, w.source || 'local', w.host, w.remote_host, w.session_id,
    w.transcript_path, w.artifact_directory_path || w.artifactDirectoryPath, agyWatchLinkEpoch(w)]);
  const ownerOf = w => ({ session_id: String(w.session_id), source_host: w.source === 'ssh' ? String(w.host || w.remote_host || '') : '' });
  // One conversation's census state: the watch entry itself (the watched conversation) or one admitted child's
  // (`child` = its conversation id) under it.
  const censusState = (owner, child = null) => ({ owner, child, data: freeze(emptyState(owner)), status: 'pending', status_at: null,
    read_at: null, db_path: null, signature: null, exitTries: new Map() });
  // `atMs`: the observation's own clock. A local read observes at the pump; an SSH answer observed when its poll began.
  // `c` is the conversation's census state; `s` the watch entry whose task the observation belongs to.
  function emit(s, event, atMs = now(), c = s) {
    const reducerOptions = { identity: c.owner, nowMs: atMs };
    c.data = freeze(reduceAgyBackgroundTasks(c.data, event, reducerOptions));
    try { options.onObservation?.({ task_id: s.id, ...(c.child ? { census_child_id: c.child } : {}), event: freeze(event), options: freeze(reducerOptions), output: c.data }); } catch { /* capture never changes behavior */ }
  }
  function entry(id, w) {
    const key = binding(w);
    let s = states.get(id);
    if (!s || s.key !== key) {
      const owner = ownerOf(w);
      s = { id, key, last: -Infinity, pending: false, ...censusState(owner), children: new Map(), receipts: null,
        nestedIds: new Set(), nestedChanged: false };
      states.set(id, s);
      while (states.size > 100) states.delete(states.keys().next().value);
    }
    s.watch = w;
    return s;
  }
  function settle(c, status, atMs = now()) { c.status = status; c.status_at = atMs; }
  function unavailable(s, atMs = now(), c = s) {
    const announce = c.status !== 'unavailable' || c.data.tasks.some(t => t.source_status !== 'unavailable');
    settle(c, 'unavailable', atMs); c.signature = null;
    if (announce) emit(s, { name: 'SourceUnavailable', body: c.owner }, atMs, c);
  }
  function drop(taskId) { states.delete(String(taskId || '')); }
  function mayReadExit(c, jobId) { return (c.exitTries.get(jobId) || 0) < MAX_EXIT_NOTICE_TRIES; }
  function nestedDatabaseIdentity(scope) {
    const st = fs.lstatSync(scope.db_path);
    const expected = path.join(fs.realpathSync(scope.root), 'conversations', scope.conversation_id + '.db');
    if (!st.isFile() || st.nlink !== 1 || fs.realpathSync(scope.db_path) !== expected) throw Error('nested conversation DB is unbound');
    return `${st.dev}:${st.ino}`;
  }
  function runningSourceChanged(c) {
    return c.db_path && c.signature && c.data.tasks.some(job => job.confirmed_running)
      && JSON.stringify(databaseSignature(c.db_path)) !== c.signature;
  }
  // One census read of one conversation `scope` into its state `c` (the parent's rule, unchanged for the parent).
  // Synchronous (a boolean) when nothing needs reading, as before: an unchanged or unavailable DB never yields to the
  // event loop, so a pump that finds nothing to read ends before the caller's next feed build; a promise otherwise.
  function censusOnce(s, c, scope, w, current) {
    let before, signature, readAt, nestedDb;
    try {
      before = databaseSignature(scope.db_path);
      if (!before[0]) throw Error('conversation DB unavailable');
      if (c.nested) nestedDb = nestedDatabaseIdentity(scope);
      // Checked before the unchanged-signature short-circuit, which would keep 'available' if a `.pb` appeared beside an unchanged DB.
      if (agyDbProtoStore(scope.db_path)) throw agyDbProtoStoreError();
      signature = JSON.stringify(before);
      readAt = now();
      const waitingForExit = c.data.ended.some(job => job.native_status === STATUS.DONE && job.exit_code == null && mayReadExit(c, job.id));
      if (c.status === 'available' && c.db_path === scope.db_path && c.signature === signature && c.data.census_sha256 && !waitingForExit) {
        c.read_at = readAt; // the unchanged DB was revalidated at this moment
        emit(s, { name: 'SourceUnchanged', body: { ...c.owner, source_sha256: c.data.census_sha256 } }, now(), c);
        settle(c, 'available');
        return true;
      }
    } catch {
      if (current()) unavailable(s, now(), c);
      return false;
    }
    return readAndReduce(s, c, scope, w, current, before, signature, readAt, nestedDb);
  }
  async function readAndReduce(s, c, scope, w, current, before, signature, readAt, nestedDb) {
    try {
      const captureCompletedTimers = !!options.captureCompletedTimers && w.surface === 'cli' && c.child !== null;
      const read = await readRows(scope.db_path, { captureCompletedTimers });
      const rows = captureCompletedTimers && Array.isArray(read) ? read.map(({ timer_md, ...row }) => row) : read;
      if (!current()) return false;
      const census = rows && projectAgyBackgroundCensus(rows, scope.conversation_id);
      if (!census) throw Error('census unavailable');
      // Exit codes only for tracked jobs that just finished, a few attempts each (the notice can trail the DB flip).
      const tracked = new Set(c.data.tasks.map(t => t.id));
      const pendingExit = census.jobs.filter(j => j.native_status === STATUS.DONE
        && (tracked.has(j.id) || c.data.ended.some(e => e.id === j.id && e.exit_code == null))
        && mayReadExit(c, j.id));
      let exits = new Map();
      if (pendingExit.length) {
        for (const j of pendingExit) c.exitTries.set(j.id, (c.exitTries.get(j.id) || 0) + 1);
        exits = await readExits(scope.messages_dir, scope.conversation_id, pendingExit);
        if (!current()) return false;
      }
      // A replaced DB or a symlinked ancestor cannot lend its current jobs to this descendant.
      if (nestedDb && nestedDatabaseIdentity(scope) !== nestedDb) throw Error('nested conversation DB changed');
      const jobs = census.jobs.map(j => exits.has(j.id) ? { ...j, exit_code: exits.get(j.id).exit_code } : j);
      const mtime = Math.max(before[0][3], before[1] ? before[1][3] : 0);
      const source_sha256 = hash({ rows, exits: [...exits.values()].map(e => e.message_sha256) });
      try {
        options.onNativeSource?.({ task_id: s.id, ...(c.child ? { census_child_id: c.child } : {}), watch: { ...w }, expected: { ...scope },
          observed_at_ms: now(), source_sha256, source_mtime_ms: Math.floor(mtime),
          rows: rows.map((r, i) => {
            const md = r.md || (captureCompletedTimers ? read[i].timer_md : null);
            return { idx: r.idx, status: r.status, step_type: r.step_type, td_len: r.td_len,
              task_details_sha256: r.td ? hash(r.td) : null, metadata_sha256: md ? hash(md) : null };
          }),
          jobs, completion_notices: [...exits.values()] });
      } catch { /* capture never changes behavior */ }
      c.read_at = readAt;
      c.db_path = scope.db_path;
      emit(s, { name: 'NativeCensus', body: { ...c.owner, jobs, complete: census.complete, source_sha256, source_mtime_ms: Math.floor(mtime) } }, now(), c);
      c.signature = census.complete ? signature : null;
      settle(c, census.complete ? 'available' : 'unavailable');
      return true;
    } catch {
      if (current()) unavailable(s, now(), c);
      return false;
    }
  }
  // The admitted children of the watch, from its own transcript (parsed again only when the file changed). A watch with
  // no transcript binding admits none (as the child lanes); a transcript not written yet admits none so far (or keeps the
  // children already admitted); null when the receipts cannot be read now (an unbound, oversized, non-regular or
  // unreadable transcript).
  function admittedChildren(s, w, scope) {
    if (!w.transcript_path) return [];
    const file = agyWatchReceiptTranscript(w, scope, options);
    if (!file) return null;
    let st;
    try { st = fs.lstatSync(file); } catch (error) { return error?.code === 'ENOENT' ? s.receipts?.children || [] : null; }
    if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_RECEIPT_TRANSCRIPT_BYTES) return null;
    const signature = JSON.stringify([file, st.dev, st.ino, st.size, st.mtimeMs]);
    if (s.receipts?.signature === signature) return s.receipts.children;
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { return null; }
    const children = agyChildCensusScopes(text, scope);
    if (children) s.receipts = { signature, children };
    return children;
  }
  // Use the same exact ancestry as the lanes. Recheck it before serving cached jobs and after an asynchronous DB read.
  function currentNestedChildren(s, w) {
    const ids = new Set();
    if (typeof options.getNestedChildIds === 'function' && w.transcript_path) {
      const scope = agyBackgroundScope(w, options);
      const rootName = scope && path.basename(scope.root);
      const surfaces = rootName === 'antigravity-cli' ? ['cli', 'agy-cli'] : ['desktop', 'app', 'agy-app'];
      if (['antigravity-cli', 'antigravity'].includes(rootName) && (!w.surface || surfaces.includes(w.surface))
        && agyWatchReceiptTranscript(w, scope, options)) {
        let children;
        try { children = options.getNestedChildIds(w); } catch { /* unreadable ancestry owns nothing */ }
        if (Array.isArray(children)) for (const id of children) {
          if (typeof id === 'string' && UUID.test(id) && id.toLowerCase() !== scope.conversation_id.toLowerCase()) ids.add(id);
        }
      }
    }
    for (const [id, c] of s.children) {
      if (c.nested && !ids.has(id)) {
        s.children.delete(id);
        s.nestedChanged = true;
      }
    }
    return ids;
  }
  const nestedRosterChanged = (s, ids) => s.nestedChanged || ids.size !== s.nestedIds.size
    || [...ids].some(id => !s.nestedIds.has(id));

  // Each direct child in receipt order, then verified descendants, one at a time.
  function censusChildren(s, w, scope, current, changed, nestedIds) {
    const admitted = admittedChildren(s, w, scope);
    if (!admitted) {
      s.receipts_status = 'unavailable';
      for (const c of s.children.values()) unavailable(s, now(), c);
      return;
    }
    s.receipts_status = 'available';
    s.nestedIds = nestedIds;
    s.nestedChanged = false;
    const directIds = new Set(admitted.map(child => child.conversation_id));
    const owners = [...admitted, ...[...nestedIds].filter(id => !directIds.has(id))
      .map(id => agyConversationCensusScope(scope.root, id))];
    const read = owners.slice(0, MAX_CENSUS_CHILDREN);
    s.children_beyond_bound = owners.length - read.length;
    // A child no longer admitted is never kept in the row.
    for (const cid of [...s.children.keys()]) if (!read.some(k => k.conversation_id === cid)) s.children.delete(cid);
    let i = 0;
    const next = () => {
      while (i < read.length) {
        if (!current()) return undefined;
        const k = read[i++];
        const id = k.conversation_id, isNested = !directIds.has(id);
        let c = s.children.get(id);
        if (c && c.nested !== isNested) {
          s.children.delete(id);
          c = null;
        }
        if (changed && !changed.has(c) && (!isNested || c)) continue;
        if (isNested && !currentNestedChildren(s, w).has(id)) continue;
        if (!c) {
          c = { ...censusState({ session_id: id, source_host: '' }, id), nested: isNested };
          s.children.set(id, c);
        }
        const childCurrent = isNested
          ? () => current() && s.children.get(id) === c && currentNestedChildren(s, w).has(id)
          : current;
        const r = censusOnce(s, c, k, w, childCurrent);
        if (typeof r !== 'boolean') return r.then(next);
      }
      return undefined;
    };
    return next();
  }
  async function pumpOnce(taskId, w) {
    const id = String(taskId || '');
    if (closed || !id || !isAgyBackgroundWatch(w) || !enabled()) { drop(id); return false; }
    const s = entry(id, w);
    const at = now(), nestedIds = currentNestedChildren(s, w);
    if (s.pending) return false;
    const due = at - s.last >= ttl, rosterChanged = nestedRosterChanged(s, nestedIds);
    // An early read is for changed running scopes or newly verified descendants.
    const changed = due ? null : new Set([s, ...s.children.values()].filter(runningSourceChanged));
    if (changed && !changed.size && !rosterChanged) return false;
    if (due) s.last = at;
    // An SSH watch never reads local files: its census comes from its own host.
    if (w.source === 'ssh') { unavailable(s); return false; }
    const scope = agyBackgroundScope(w, options);
    if (!scope) { unavailable(s); return false; }
    const current = () => !closed && states.get(id) === s && binding(w) === s.key && enabled();
    s.pending = true;
    try {
      let ok = s.status === 'available';
      if (due || changed.has(s)) {
        ok = censusOnce(s, s, scope, w, current);
        if (typeof ok !== 'boolean') ok = await ok;
      }
      if (current() && (due || rosterChanged || [...changed].some(c => c !== s))) {
        const children = censusChildren(s, w, scope, current, changed, nestedIds);
        if (children) await children;
      }
      return ok;
    } finally { s.pending = false; }
  }
  function entryFor(taskId, w) {
    const s = states.get(String(taskId || ''));
    return s && (!w || isAgyBackgroundWatch(w) && binding(w) === s.key) ? s : null;
  }
  function getState(taskId, w) { return entryFor(taskId, w)?.data || null; }
  // The watched conversation's jobs, then each admitted child's stamped with its owner (owning_child_id), in start order.
  function snapshot(taskId, w) {
    const s = entryFor(taskId, w), at = now();
    const own = snapshotAgyBackgroundTasks(s?.data || null, at);
    if (!s) return own;
    currentNestedChildren(s, w || s.watch);
    if (!s.children.size) return own;
    const kids = [...s.children.values()].flatMap(c => snapshotAgyBackgroundTasks(c.data, at).map(t => ({ ...t, owning_child_id: c.child })));
    return [...own, ...kids].sort((a, b) => (a.started_ms ?? Infinity) - (b.started_ms ?? Infinity) || a.step_index - b.step_index);
  }
  /** Terminal outcomes already observed on this watch, separate from the current job list. */
  function endedSnapshot(taskId, w) {
    const s = enabled() && entryFor(taskId, w);
    if (!s) return [];
    currentNestedChildren(s, w || s.watch);
    return [s, ...s.children.values()].flatMap(c => c.data.ended.slice(-MAX_JOBS).map(job => ({
      id: job.id, kind: 'shell', terminal_status: job.terminal_status, observed_ms: job.observed_ms,
      ...(Number.isSafeInteger(job.exit_code) ? { exit_code: job.exit_code } : {}),
      ...(c.child ? { owning_child_id: c.child } : {}),
    }))).sort((a, b) => b.observed_ms - a.observed_ms || a.id.localeCompare(b.id)).slice(0, MAX_JOBS);
  }
  const freshStatus = (c, at) => c.status === 'pending' ? 'pending'
    : Number.isFinite(c.status_at) && at >= c.status_at && at - c.status_at <= FRESHNESS_MS ? c.status : 'unavailable';
  function sourceStatus(taskId, w) {
    try {
      const s = states.get(String(taskId || ''));
      if (!s || !enabled() || w && (!isAgyBackgroundWatch(w) || binding(w) !== s.key)) return 'unavailable';
      const at = now(), own = freshStatus(s, at), nestedIds = currentNestedChildren(s, w || s.watch);
      const rosterChanged = nestedRosterChanged(s, nestedIds);
      if (!s.children.size && s.receipts_status !== 'unavailable' && !s.children_beyond_bound && !rosterChanged) return own;
      // Every admitted child's census, the receipts and the bound: one that is not available makes the list incomplete.
      const all = [own, ...[...s.children.values()].map(c => freshStatus(c, at)),
        ...(s.receipts_status === 'unavailable' || s.children_beyond_bound > 0 ? ['unavailable'] : []),
        ...(rosterChanged ? ['pending'] : [])];
      return all.includes('unavailable') ? 'unavailable' : all.includes('pending') ? 'pending' : 'available';
    } catch { return 'unavailable'; }
  }
  /** Each admitted child's census ({ child_id, status, state }), in receipt order (diagnostics and tests). */
  function childCensus(taskId, w) {
    const s = entryFor(taskId, w), at = now();
    if (!s) return [];
    currentNestedChildren(s, w || s.watch);
    return [...s.children.values()].map(c => ({ child_id: c.child, status: freshStatus(c, at), state: c.data }));
  }
  /** Start of the newest completed native census read for this exact binding, or null. */
  function censusReadAt(taskId, w) {
    const s = entryFor(taskId, w);
    return s && Number.isFinite(s.read_at) ? s.read_at : null;
  }
  /**
   * Re-read now, bypassing the TTL (the agent just finished; a pre-terminal census may be stale).
   */
  function refresh(taskId, w) {
    const s = states.get(String(taskId || '')); if (s && !s.pending) s.last = -Infinity;
    return pump(taskId, w);
  }
  function pump(taskId, w) { const p = pumpOnce(taskId, w); flights.add(p); p.finally(() => flights.delete(p)); return p; }
  async function close() {
    closed = true; states.clear();
    let timer;
    await Promise.race([Promise.allSettled([...flights]), new Promise(resolve => { timer = setTimeout(resolve, 10000); })]);
    clearTimeout(timer);
  }
  return { pump, refresh, censusReadAt, snapshot, endedSnapshot, getState, sourceStatus, childCensus, drop, close };
}

module.exports = {
  FRESHNESS_MS,
  MAX_JOBS,
  MAX_ROWS,
  decodeAgyTaskDetails,
  decodeAgyStepMetadata,
  projectAgyBackgroundCensus,
  reduceAgyBackgroundTasks,
  snapshotAgyBackgroundTasks,
  isAgyBackgroundWatch,
  agyBackgroundScope,
  readAgyBackgroundRows,
  hasSqliteSidecar,
  sqliteReadTarget,
  TERMINAL,
  readAgyCompletionExitCodes,
  agyCompletionNoticeExit,
  AGY_BACKGROUND_ROWS_SQL,
  AGY_CENSUS_TTL_MS,
  MAX_CENSUS_CHILDREN,
  agyChildCensusScopes,
  agyWatchReceiptTranscript,
  MAX_ROWS_OUTPUT_BYTES,
  createAgyBackgroundTaskAdapter,
  keepAgyWatchFirstLink,
  agyWatchLinkEpoch,
};
