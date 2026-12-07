'use strict';

/*
 * agy_child_own_metadata.js — an Antigravity (AGY) child lane's OWN folder and context reading, for the shared
 * own-child contract (lib/live_feed_service.js applyChildOwnMetadata, source 'agy-native-own-child-conversation';
 * displayed claims child_location_context, 2026-10-26). Local agy-app (proof build 2.22.0) and agy-cli (1.3.4)
 * watches. Another AGY frontend (plugin, IDE), an SSH watch or an older build states nothing here.
 *
 * FOLDER: the parent's creation receipt naming exactly this child. A current receipt (lib/antigravity_subagents.js,
 * the whole GENERIC envelope, plural or the CLI's singular) holds one JSON object per spawned child:
 *   {"conversationId":"<C>","logAbsoluteUri":"file://…/brain/<C>/.system_generated/logs/transcript.jsonl",
 *    "workspaceUris":["file:///<workspace>"]}
 * The workspace comes from THE object that names the child (genericChildReceiptDeclarations parses each object whole,
 * never by position across separate regexes), only when exactly one declaration in the parent's own transcript names
 * the child, its log is that child's own under the parent's data root kind, and it states exactly one local file://
 * workspace (an absolute, normalized path). The row's clock is the receipt's own "Completed At".
 * Why the receipt rather than the child's own DB (trajectory_metadata_blob field 7, the same URI): it is the record
 * that admits the lane, read from a plain file; across the 83 retained current-build children (app and plugin 43,
 * CLI 40) every receipt states its child's workspace, while two CLI children's own stores hold an empty trajectory
 * blob (one of them gave its SQLite store up for an opaque .pb); wherever both exist (194 retained children, every
 * build) the two agree.
 *
 * CONTEXT: the child's own conversation DB (<data root>/conversations/<C>.db under the watch platform's own root:
 * lib/live_feed_stats/agy.js agyConversationDbPath, the parent reader's exact root binding), opened by the parent
 * reader's read-only rule (lib/agy_background_tasks.js sqliteReadTarget, lib/agy_db_sidecars.js: never writes the
 * store; a -wal without a -shm, or a rollback write in progress, is not opened). The DB must be this child's of the
 * watched parent: every trajectory_meta row names C, and trajectory_metadata_blob 'main' states the watched parent as
 * its parent (field 5) and its root (field 6). Its newest gen_metadata row decodes with the parent's own path
 * (decodeAgyContextWindow: 1 → 9 → 10, estimated_tokens_used / max_context_tokens), served with the parent's usage
 * source tag (agyStatsFromContextWindow). The row's clock is the completion (steps.metadata field 8) of the one step
 * that made that model call: steps.metadata 20.3 = the row's index, 9.7 = its response id (gen 1.4.7), 12 = its
 * invocation (gen field 4) and 20.4 = C where stated. The invocation id is the row's child_own_turn.
 * Change-driven and bounded: nothing is read while the DB's and its -wal's identity, size and mtime are unchanged;
 * the binding blob is fetched once per file identity and the newest row's blob only when its index moves; every
 * blob and the output are capped. Anything else (no DB, unreadable, a foreign or missing binding, no unique step
 * join) states nothing, and a failed read is retried at most every OWN_DB_RETRY_MS while nothing changes.
 *
 * MODEL (2026-10-26, retained history): the same newest gen_metadata row names the call's model in its request
 * configuration (field 3 → 28), the name the child's own hooks state as modelName. The hook statement only exists live
 * (the in-memory hook tap: gone after an Orchestra restart, aged out after an hour), and its cached rows are withdrawn
 * on a cold start; this one is durable, so a finished child keeps its model and effort (effortFromAgyModel) after a
 * restart. Served only where no other source states the lane's model (lib/live_feed_service.js applyChildOwnMetadata).
 *
 * DURATION: none is stated on either route (the parent's receipts and status rows, the child's DB: executor_metadata
 * carries no clock; gen_metadata 1.11/1.12 time single model calls), so this producer states no child duration.
 */

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { fileURLToPath } = require('url');

const AGY_CHILD_OWN_METADATA_SOURCE = 'agy-native-own-child-conversation';
// The platforms whose lanes serve it (lib/live_feed_stats.js platformIdForWatch; the selected routes).
const AGY_CHILD_OWN_METADATA_PLATFORMS = Object.freeze(['agy-app', 'agy-cli']);
const CONVERSATION_ID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const NATIVE_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const HEX_RE = /^(?:[0-9A-Fa-f]{2})+$/;
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/; // the hook modelName rule (live_feed_child_transcript.js)
const MAX_PARENT_TRANSCRIPT_BYTES = 8 * 1024 * 1024;
const MAX_TMB_BYTES = 1024 * 1024; // retained: up to 76 KB (the inherited configuration and the child's prompt)
const MAX_STEP_METADATA_BYTES = 256 * 1024; // retained: up to 38 KB
const MAX_STEP_CANDIDATES = 4;
const READ_TIMEOUT_MS = 5000;
const OWN_DB_RETRY_MS = 10000;
const SQLITE_BIN = '/usr/bin/sqlite3';

const ownPath = value => typeof value === 'string' && value.startsWith('/') && Buffer.byteLength(value) <= 4096
  && !/[\x00-\x1f\x7f]/.test(value) && path.posix.normalize(value) === value ? value : '';

/** A local file:// URI → its absolute, normalized path, or ''. */
function localFolderFromUri(uri) {
  if (typeof uri !== 'string' || uri.length > 8192 || !/^file:\/\//i.test(uri)) return '';
  try { return ownPath(fileURLToPath(uri)); } catch { return ''; }
}

/**
 * Pure: the folder the parent's own creation receipt states for exactly this child, or null (see the header).
 * `text` is the parent's transcript (a trailing partial row is never read). Returns { cwd, stated_ms, workspace_uri }.
 */
function agyChildReceiptFolder(text, { parentId, childId, parentTranscriptPath } = {}) {
  if (typeof text !== 'string' || text.length > MAX_PARENT_TRANSCRIPT_BYTES) return null;
  const child = typeof childId === 'string' ? childId : '', parent = typeof parentId === 'string' ? parentId : '';
  if (!CONVERSATION_ID_RE.test(child) || !CONVERSATION_ID_RE.test(parent) || child.toLowerCase() === parent.toLowerCase()) return null;
  const { genericChildReceiptDeclarations } = require('./antigravity_subagents');
  const { agyDataRootFromPath } = require('./agy_frontend');
  const parentRoot = agyDataRootFromPath(String(parentTranscriptPath || ''));
  if (!parentRoot.rootKind || parentRoot.conversationId !== parent) return null;
  const lines = text.split('\n');
  if (!text.endsWith('\n')) lines.pop();
  const naming = [];
  for (const line of lines) {
    if (!line.includes(child)) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    for (const declaration of genericChildReceiptDeclarations(entry) || []) {
      if (declaration.conversationId === child) naming.push(declaration);
    }
  }
  if (naming.length !== 1) return null;
  const [declaration] = naming;
  const log = agyDataRootFromPath(declaration.transcriptPath);
  if (log.rootKind !== parentRoot.rootKind || log.conversationId !== child
    || !declaration.transcriptPath.endsWith(`/brain/${child}/.system_generated/logs/transcript.jsonl`)) return null;
  if (declaration.workspaceUris.length !== 1) return null;
  const cwd = localFolderFromUri(declaration.workspaceUris[0]);
  if (!cwd || !NATIVE_TIME_RE.test(declaration.createdAt) || !NATIVE_TIME_RE.test(declaration.completedAt)) return null;
  const createdMs = Date.parse(declaration.createdAt), completedMs = Date.parse(declaration.completedAt);
  if (!Number.isFinite(createdMs) || !Number.isFinite(completedMs) || createdMs > completedMs) return null;
  return { cwd, stated_ms: completedMs, workspace_uri: declaration.workspaceUris[0] };
}

/* ------------------------------------------------------------------ the child's own DB */

function agyDecode() {
  const agy = require('./live_feed_stats/agy');
  const fieldsOf = (buf, field, wire) => (agy.protoFields(buf) || []).filter(([f, w]) => f === field && w === wire).map(([, , v]) => v);
  return {
    agy,
    strings: (buf, field) => fieldsOf(buf, field, 2).map(v => v.toString('utf8')),
    varints: (buf, field) => fieldsOf(buf, field, 0),
    messages: (buf, field) => agy.subMessages(buf, field),
  };
}

/** A google.protobuf.Timestamp message → ms, or null. */
function timestampMs(buf, d) {
  if (!d.agy.protoFields(buf)) return null;
  const seconds = d.varints(buf, 1), nanos = d.varints(buf, 2);
  if (seconds.length !== 1 || nanos.length > 1) return null;
  const s = seconds[0], n = nanos.length ? nanos[0] : 0;
  if (!Number.isSafeInteger(s) || s < 1e9 || s > 1e10 || !Number.isSafeInteger(n) || n < 0 || n >= 1e9) return null;
  return s * 1000 + Math.floor(n / 1e6);
}

/** The DB's change signature (it and its -wal: identity, size, mtime; which sidecars exist), or '' when not a plain file. */
function ownDbSignature(file) {
  const stat = suffix => { try { const s = fs.lstatSync(file + suffix); return s.isFile() && !s.isSymbolicLink() ? s : null; } catch { return null; } };
  const main = stat('');
  if (!main) return '';
  const wal = stat('-wal'), shm = stat('-shm'), journal = stat('-journal');
  return JSON.stringify([main.dev, main.ino, main.size, main.mtimeMs, wal ? [wal.ino, wal.size, wal.mtimeMs] : null, !!shm,
    journal ? [journal.size, journal.mtimeMs] : null]);
}

function querySqlite(run, file, sql, maxBuffer, timeoutMs) {
  let target;
  try { target = require('./agy_background_tasks').sqliteReadTarget(file); } catch { return Promise.resolve(null); }
  return new Promise((resolve) => {
    try {
      run(SQLITE_BIN, ['-readonly', '-json', target, sql], { timeout: timeoutMs, maxBuffer, encoding: 'utf8' }, (err, stdout) => {
        if (err) return resolve(null);
        try {
          const text = String(stdout || '').trim();
          const rows = text ? JSON.parse(text) : [];
          resolve(Array.isArray(rows) ? rows : null);
        } catch { resolve(null); }
      });
    } catch { resolve(null); }
  });
}

/** The newest model call's context reading of a gen_metadata row (hex), its response id and invocation, or null. */
function genReading(row, d) {
  if (!row || !Number.isSafeInteger(row.i) || row.i < 0 || typeof row.h !== 'string' || !HEX_RE.test(row.h)) return null;
  const blob = Buffer.from(row.h, 'hex');
  if (!d.agy.protoFields(blob)) return null;
  const window = d.agy.decodeAgyContextWindow(blob);
  if (!window) return null;
  let responseId = null;
  for (const chat of d.messages(blob, 1)) for (const usage of d.messages(chat, 4)) {
    const ids = d.strings(usage, 7);
    if (ids.length) responseId = ids[ids.length - 1];
  }
  const invocations = d.strings(blob, 4);
  if (typeof responseId !== 'string' || !/^[\x21-\x7e]{1,256}$/.test(responseId) || invocations.length > 1
    || invocations.length && !/^[A-Za-z0-9._:-]{1,128}$/.test(invocations[0])) return null;
  // MODEL: the call's request configuration (field 3) names the model in its field 28, the same name the child's own
  // hooks state as modelName (the 2026-10-26 agy-app 2.24.0 and agy-cli 1.3.4 runs: in all 11 retained child and
  // parent DBs the newest row carries field 3, and its 3.28 equals the hook modelName; older rows carry none).
  // Anything else (absent, several different names, a malformed name) states no model.
  const models = [];
  for (const config of d.messages(blob, 3)) models.push(...d.strings(config, 28));
  const model = models.length && models.every(v => v === models[0]) && MODEL_RE.test(models[0]) ? models[0] : '';
  return { index: row.i, window, responseId, invocation: invocations.length ? invocations[0] : '', model };
}

/** The one step that made `reading`'s model call (index, response id, invocation, child), with its completion clock. */
function stepJoin(rows, reading, childId, d) {
  const hits = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || !Number.isSafeInteger(row.idx) || typeof row.h !== 'string' || !HEX_RE.test(row.h)) continue;
    const meta = Buffer.from(row.h, 'hex');
    if (!d.agy.protoFields(meta)) continue;
    const join = d.messages(meta, 20), usage = d.messages(meta, 9), done = d.messages(meta, 8);
    if (join.length !== 1 || usage.length !== 1 || done.length !== 1) continue;
    const index = d.varints(join[0], 3);
    if (index.length > 1 || (index.length ? index[0] : 0) !== reading.index) continue; // 0 is not written (proto default)
    if (!d.strings(join[0], 4).every(v => v === childId)) continue;
    const response = d.strings(usage[0], 7);
    if (response.length !== 1 || response[0] !== reading.responseId) continue;
    const invocation = d.strings(meta, 12);
    if (invocation.length > 1 || reading.invocation && invocation.length && invocation[0] !== reading.invocation) continue;
    const completedMs = timestampMs(done[0], d);
    if (completedMs == null) continue;
    hits.push({ step: row.idx, completed_ms: completedMs, invocation: reading.invocation || invocation[0] || '' });
  }
  return hits.length === 1 ? hits[0] : null;
}

/* The child DB's two queries: the binding and
 * newest-call rows (the binding blob only when the file is new to the reader, the newest call's blob only when its index
 * moved), then the steps that quote that call's response id. */
function ownContextSql(needBinding, lastIndex, maxRow) {
  return "SELECT 'meta' AS k, NULL AS i, cascade_id AS s, NULL AS h FROM trajectory_meta"
    + ` UNION ALL SELECT 'tmb', length(data), id, CASE WHEN ${needBinding ? 1 : 0} AND length(data) <= ${MAX_TMB_BYTES} THEN hex(data) END FROM trajectory_metadata_blob`
    + ` UNION ALL SELECT 'gen', idx, NULL, CASE WHEN idx <> ${lastIndex} AND length(data) <= ${maxRow} THEN hex(data) END FROM gen_metadata`
    + ' WHERE idx = (SELECT max(idx) FROM gen_metadata);';
}
const OWN_STEPS_SQL_PARTS = Object.freeze([`SELECT idx, hex(metadata) AS h FROM steps WHERE length(metadata) <= ${MAX_STEP_METADATA_BYTES}`
  + " AND instr(metadata, X'", `') > 0 ORDER BY idx DESC LIMIT ${MAX_STEP_CANDIDATES};`]);
const ownStepsSql = needleHex => OWN_STEPS_SQL_PARTS[0] + needleHex + OWN_STEPS_SQL_PARTS[1];
const ownContextMaxBuffer = maxRow => 2 * (MAX_TMB_BYTES + maxRow) + 65536;
const OWN_STEPS_MAX_BUFFER = 2 * MAX_STEP_CANDIDATES * MAX_STEP_METADATA_BYTES + 65536;

/**
 * Pure: the first query's rows judged (see the header): { status: 'refused' } (not this child's own DB of the watched
 * parent), { status: 'current' } (no newer model call), or { status: 'call', reading } (the newest call, genReading).
 * `bound` says the binding blob was checked and holds (needBinding only).
 */
function ownContextFromRows(rows, { childId, parentId, needBinding, lastIndex }, d) {
  if (!Array.isArray(rows)) return { status: 'refused' };
  const meta = rows.filter(r => r && r.k === 'meta');
  if (!meta.length || !meta.every(r => r.s === childId)) return { status: 'refused' };
  if (needBinding) {
    const main = rows.filter(r => r && r.k === 'tmb' && r.s === 'main');
    const blob = main.length === 1 && typeof main[0].h === 'string' && HEX_RE.test(main[0].h) ? Buffer.from(main[0].h, 'hex') : null;
    const parents = blob && d.agy.protoFields(blob) ? d.strings(blob, 5) : [], roots = blob && d.agy.protoFields(blob) ? d.strings(blob, 6) : [];
    if (!parents.length || !roots.length || !parents.every(v => v === parentId) || !roots.every(v => v === parentId)) return { status: 'refused' };
  }
  const bound = !!needBinding;
  const gens = rows.filter(r => r && r.k === 'gen');
  if (gens.length !== 1 || gens[0].i === lastIndex) return { status: 'current', bound };
  const reading = genReading(gens[0], d);
  return reading ? { status: 'call', reading, bound } : { status: 'current', bound };
}

/** Pure: the newest call joined to its one step (stepJoin) → { status: 'reading', reading } or { status: 'unjoined' }. */
function ownContextReading(reading, steps, childId, d) {
  const step = Array.isArray(steps) ? stepJoin(steps, reading, childId, d) : null;
  if (!step) return { status: 'unjoined' };
  const used = reading.window.estimated_tokens_used, windowTokens = reading.window.max_context_tokens;
  return { status: 'reading', reading: { used: Number.isSafeInteger(used) && used > 0 ? used : null,
    window: Number.isSafeInteger(windowTokens) && windowTokens > 0 ? windowTokens : null, index: reading.index,
    response_id: reading.responseId, invocation: step.invocation, step: step.step, completed_ms: step.completed_ms,
    model: reading.model || null } };
}

/**
 * ONE bounded, change-driven read of a child's own conversation DB (see the header). `memo` is the caller's per-child
 * scratch ({ signature, boundIdentity, lastIndex }); this records only the binding's file identity there.
 * Resolves { status, signature, reading? } and never rejects:
 *   'unchanged' (nothing changed since memo.signature), 'unavailable' (absent, refused open or a failed query: retry),
 *   'refused' (not this child's own DB of the watched parent), 'current' (no newer model call than memo.lastIndex),
 *   'unjoined' (no unique step for the newest call yet), 'reading' (reading: { used, window, index, response_id,
 *   invocation, step, completed_ms }).
 */
async function readAgyChildOwnContext(dbPath, { childId, parentId, memo = {}, execFile: run = execFile, timeoutMs = READ_TIMEOUT_MS } = {}) {
  const file = String(dbPath || '');
  const signature = file ? ownDbSignature(file) : '';
  if (!signature) return { status: 'unavailable', signature };
  if (signature === memo.signature) return { status: 'unchanged', signature };
  if (!CONVERSATION_ID_RE.test(String(childId || '')) || !CONVERSATION_ID_RE.test(String(parentId || ''))) return { status: 'refused', signature };
  const d = agyDecode();
  const identity = JSON.stringify(JSON.parse(signature).slice(0, 2));
  const needBinding = memo.boundIdentity !== identity;
  // Another file (a replaced DB) is read from its newest call again, whatever index the old one reached.
  const lastIndex = !needBinding && Number.isSafeInteger(memo.lastIndex) ? memo.lastIndex : -1;
  const maxRow = d.agy.MAX_ROW_BYTES;
  const rows = await querySqlite(run, file, ownContextSql(needBinding, lastIndex, maxRow), ownContextMaxBuffer(maxRow), timeoutMs);
  if (!rows) return { status: 'unavailable', signature };
  const first = ownContextFromRows(rows, { childId, parentId, needBinding, lastIndex }, d);
  if (first.status === 'refused') return { status: 'refused', signature };
  if (first.bound) memo.boundIdentity = identity;
  if (first.status === 'current') return { status: 'current', signature };
  const steps = await querySqlite(run, file, ownStepsSql(Buffer.from(first.reading.responseId, 'utf8').toString('hex')), OWN_STEPS_MAX_BUFFER, timeoutMs);
  if (!steps) return { status: 'unavailable', signature };
  return { ...ownContextReading(first.reading, steps, childId, d), signature };
}

/* ------------------------------------------------------------------ the producer (the AGY child tail's afterRead) */

/** This tail child state's own binding on a local agy-app / agy-cli watch, or null. */
function ownChildBinding(state) {
  const wt = state && state.watchTracking, parent = state && state.parentTracking;
  if (!wt || !parent || state.host || (wt.source || 'local') !== 'local' || wt.host || wt.remote_host) return null;
  const { platformIdForWatch } = require('./live_feed_stats');
  const platform = platformIdForWatch(wt);
  if (!AGY_CHILD_OWN_METADATA_PLATFORMS.includes(platform)) return null;
  const childId = String(state.childId || ''), parentId = String(state.parentSessionId || '');
  if (!CONVERSATION_ID_RE.test(childId) || !CONVERSATION_ID_RE.test(parentId) || childId.toLowerCase() === parentId.toLowerCase()) return null;
  if (String(wt.session_id || wt.conversation_id || '') !== parentId
    || ['session_id', 'conversation_id'].some(key => wt[key] && wt[key] !== parentId)) return null;
  const parentPath = String(parent.transcript_path || ''), childPath = String(state.path || '');
  if (!parentPath || parentPath !== String(wt.transcript_path || '')) return null;
  const { agyDataRootFromPath } = require('./agy_frontend');
  const p = agyDataRootFromPath(parentPath), c = agyDataRootFromPath(childPath);
  if (!p.rootKind || p.conversationId !== parentId || c.rootKind !== p.rootKind || c.rootDir !== p.rootDir
    || c.conversationId !== childId) return null;
  return { childId, parentId, platform, parentPath, childPath };
}

/** The parent's transcript, read whole and bounded, only when its identity, size or mtime moved since `previous`. */
function readParentTranscript(file, previous) {
  let st;
  try { st = fs.lstatSync(file); } catch { return null; }
  if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_PARENT_TRANSCRIPT_BYTES) return null;
  const signature = JSON.stringify([st.dev, st.ino, st.size, st.mtimeMs]);
  if (signature === previous) return { signature, text: null };
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const open = fs.fstatSync(fd);
    if (!open.isFile() || open.dev !== st.dev || open.ino !== st.ino || open.size !== st.size) return null;
    const bytes = Buffer.alloc(open.size);
    let offset = 0;
    while (offset < bytes.length) {
      const n = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!n) return null;
      offset += n;
    }
    return { signature, text: bytes.toString('utf8') };
  } catch { return null; } finally { if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* closed */ } } }
}

const ownRow = (childId, atMs, record, turn, extra) => ({ kind: 'meta', abs_ms: atMs, agent_id: childId, child_own_thread_id: childId,
  child_own_metadata_source: AGY_CHILD_OWN_METADATA_SOURCE, child_own_metadata_record: record, child_own_turn: turn,
  child_own_metadata_stated_at: new Date(atMs).toISOString(), ...extra });

/**
 * The producer the AGY child tail calls after each read of a child (lib/live_feed_child_tail.js createAgyChildLiveTail
 * afterRead): appends this child's own folder row (once) and a context row per newer model call, only for a lane the
 * ring has admitted, into an entry whose clock is already established, and only while the read is current. Options:
 * ring, homeDir (the parent reader's provider home when absent), execFile, now. Never throws.
 */
function createAgyChildOwnMetadataProducer(options = {}) {
  const ring = options.ring || null;
  const homeDir = options.homeDir;
  const run = typeof options.execFile === 'function' ? options.execFile : execFile;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const memos = new WeakMap(); // tail child state → scratch (a relinked child gets a fresh state, so a fresh scratch)
  const flights = new Set(); // SSH reads in flight (beside the tail's reads)
  const admitted = (taskId, childId) => {
    try { return ring.subagentSnapshot(taskId).some(row => row.id === childId); } catch { return false; }
  };
  const append = (state, isCurrent, row) => {
    if (!isCurrent() || !admitted(state.taskId, row.agent_id) || !ring.ensure(state.taskId)?.t0_abs_ms) return false;
    ring.append(state.taskId, [row]);
    return true;
  };
  // An SSH child's rows name the host their sources live on (lib/live_feed_service.js applyChildOwnMetadata binds the
  // served value to it); a local child's rows name none.
  const hostOf = own => (own.host ? { child_own_host: own.host } : {});

  /** The parent's receipt text, judged as locally: the folder row once, or the signature remembered when it names none. */
  function applyFolder(state, isCurrent, own, memo, parent) {
    const folder = agyChildReceiptFolder(parent.text, { parentId: own.parentId, childId: own.childId, parentTranscriptPath: own.parentPath });
    if (!folder) memo.parentSignature = parent.signature;
    else if (append(state, isCurrent, ownRow(own.childId, folder.stated_ms, 'subagent_receipt', '', { child_own_cwd: folder.cwd, ...hostOf(own) }))) {
      memo.folder = folder;
      memo.parentSignature = parent.signature;
    }
  }

  /** One read of the child DB (local or remote), judged and appended as locally. */
  function applyContext(state, isCurrent, own, memo, result) {
    const { agyStatsFromContextWindow } = require('./live_feed_stats/agy');
    if (!isCurrent() || result.status === 'unchanged') return;
    if (result.status === 'unavailable') { memo.failed = { signature: result.signature, at: now() }; return; }
    memo.failed = null;
    if (result.status !== 'reading') { memo.db.signature = result.signature; return; }
    const r = result.reading;
    const stats = agyStatsFromContextWindow({ estimated_tokens_used: r.used, max_context_tokens: r.window, mtime_ms: r.completed_ms });
    const usage = stats && stats.usage;
    const reading = usage && usage.stated_at ? { ...(usage.context_used_tokens != null ? { context_used_tokens: usage.context_used_tokens } : {}),
      ...(usage.context_window_tokens != null ? { context_window_tokens: usage.context_window_tokens } : {}),
      source: usage.source, stated_at: usage.stated_at } : null;
    // The child's own model statement (genReading), with the effort its name states, at the same call's completion clock.
    const effort = r.model ? require('./live_feed_stats/agy').effortFromAgyModel(r.model) : '';
    const model = r.model ? { model: r.model, ...(effort ? { effort } : {}), stated_at: new Date(r.completed_ms).toISOString() } : null;
    if (!reading && !model) { memo.db.signature = result.signature; memo.db.lastIndex = r.index; return; }
    if (append(state, isCurrent, ownRow(own.childId, r.completed_ms, 'gen_metadata', r.invocation,
      { ...(reading ? { child_own_usage: reading } : {}), ...(model ? { child_own_model: model } : {}), ...hostOf(own) }))) {
      memo.db.signature = result.signature;
      memo.db.lastIndex = r.index;
    }
  }

  async function observeOnce(state, isCurrent) {
    if (!ring || !isCurrent()) return;
    const own = ownChildBinding(state);
    if (!own || !admitted(state.taskId, own.childId)) return;
    let memo = memos.get(state);
    if (!memo) { memo = { db: {} }; memos.set(state, memo); }
    if (!memo.folder) {
      const parent = readParentTranscript(own.parentPath, memo.parentSignature);
      if (parent && parent.text != null) applyFolder(state, isCurrent, own, memo, parent);
    }
    if (!isCurrent()) return;
    const { agyConversationDbPath } = require('./live_feed_stats/agy');
    const dbPath = agyConversationDbPath(own.childId, own.platform, homeDir, own.childPath);
    if (!dbPath) return;
    const failed = memo.failed;
    if (failed && failed.signature === ownDbSignature(dbPath) && now() - failed.at < OWN_DB_RETRY_MS) return;
    const result = await readAgyChildOwnContext(dbPath, { childId: own.childId, parentId: own.parentId, memo: memo.db, execFile: run });
    applyContext(state, isCurrent, own, memo, result);
  }

  return {
    async observe(state, isCurrent) {
      try { await observeOnce(state, typeof isCurrent === 'function' ? isCurrent : () => false); } catch { /* states nothing */ }
    },
    /** Resolves once the SSH reads in flight have answered (tests and shutdown). */
    settled: () => Promise.allSettled([...flights]).then(() => undefined),
  };
}

module.exports = {
  AGY_CHILD_OWN_METADATA_SOURCE,
  AGY_CHILD_OWN_METADATA_PLATFORMS,
  agyChildReceiptFolder,
  readAgyChildOwnContext,
  createAgyChildOwnMetadataProducer,
  ownDbSignature,
};
