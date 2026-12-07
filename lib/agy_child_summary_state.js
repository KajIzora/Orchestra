'use strict';

/**
 * agy_child_summary_state.js — the native run state of an AGY sub-agent conversation from its root's own
 * conversation_summaries.db row (2026-10-14).
 *
 * Why: a sub-agent of a custom type (the parent's define_subagent, summaries agent_name "Task") emits NO hooks
 * (live agy-cli over SSH, robust-sub-agent attempt 02 on a second Mac: 0 hook blocks for each of 4 children, 35
 * for the parent), so the hook store never saw it, the cascade hold skipped it (gemini_hook_store
 * aggregateCascadeSignals: `!sig.present`), and the parent was served Done 8 s after its partial Stop while
 * its own served child lanes still worked (the children ran another 2.5 minutes). The app writes each
 * conversation's run status into the root's summaries index (status CASCADE_RUN_STATUS_IDLE with
 * not_fully_idle 0 and killed 0 once fully idle; the same row gt-watch reads as `child-summaries-idle`), so it
 * is a native, hook-independent terminal signal for a child.
 *
 * Snapshot per conversation: { available, idle, killed, terminal, status, changed_ms, first_seen_ms, seen_running,
 * last_modified_ms }. `idle` is a fully idle, unkilled IDLE row; `killed` a killed row; `terminal` either. `changed_ms` is
 * this host's observation of the row's last state change, compared only with this host's clock; `last_modified_ms` is the
 * row's own last_modified_time on ITS host's clock (the lane's end, comparable with that host's own record times);
 * `last_modified_local_ms` is that same moment on this host's clock: the row's own value for a local root, and for an SSH
 * root the remote write age carried onto the local clock (the read's remote_now_ms minus the row's time, subtracted from
 * the local time the read was SENT, so it is never later than the true moment; the method of lib/live_feed_stats/agy.js
 * remoteContextReading), or null when the answer gives no usable remote clock. A
 * conversation without a row is `available:false` (unknown, never terminal). A failed read keeps the last known state
 * and change clock with `available:false, stale:true` (it never ends a lane, and never restarts a hold's cap).
 * `seen_running`: this tracker observed the row not terminal at least once. Reads are read-only and cached: `read()` is
 * synchronous on the cache; local refreshes run in the background at most every refreshMs.
 */
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { agyDbReadTarget } = require('./agy_db_sidecars');

const execFileAsync = promisify(execFile);
const SQLITE_BIN = '/usr/bin/sqlite3';
const DEFAULT_REFRESH_MS = 1500;
const MAX_IDS = 32;
const IDLE_STATUS = 'CASCADE_RUN_STATUS_IDLE';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// The AGY roots whose summaries index a child row lives in: the child shares its parent's root.
const ROOT_RE = /^(.*\/\.gemini\/antigravity(?:-cli|-ide)?)\/brain\/[0-9a-f-]{36}\/\.system_generated\/logs\/transcript(?:_full)?\.jsonl$/i;

const unknown = () => ({ available: false, idle: null, killed: null, terminal: null, status: null, changed_ms: null, first_seen_ms: null,
  seen_running: false, last_modified_ms: null, last_modified_local_ms: null });

/** The row's own last_modified_time (its host's clock) as epoch ms, or null. */
function rowModifiedMs(value) {
  const m = /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?(Z|[+-]\d\d:\d\d)?$/.exec(String(value || '').trim());
  if (!m) return null;
  const ms = Date.parse(`${m[1]}T${m[2]}.${(m[3] || '0').padEnd(3, '0').slice(0, 3)}${m[4] && m[4] !== 'Z' ? m[4] : 'Z'}`);
  return Number.isFinite(ms) ? ms : null;
}

/** The AGY root (…/.gemini/antigravity[-cli|-ide]) of a watch's own brain transcript path, or ''. */
function agyRootOfTranscript(transcriptPath) {
  const m = ROOT_RE.exec(String(transcriptPath || '').replace(/\\/g, '/'));
  return m ? m[1] : '';
}

/**
 * Pure: a summaries row → { status, idle, killed, terminal }: idle only for IDLE, fully idle and not killed; killed for a
 * killed row (a terminal end, never a running one: review fix, a killed child no longer holds its parent to the cap);
 * terminal = idle or killed.
 */
function summaryRowState(row) {
  const status = typeof row?.status === 'string' ? row.status : null;
  const flag = v => (v === 1 || v === '1' || v === true || v === 'true') ? true : (v === 0 || v === '0' || v === false || v === 'false') ? false : null;
  const notFullyIdle = flag(row?.not_fully_idle), killed = flag(row?.killed) === true;
  const idle = status === IDLE_STATUS && notFullyIdle === false && !killed;
  return { status, idle, killed, terminal: idle || killed };
}

function createAgyChildSummaryTracker(options = {}) {
  const refreshMs = Number.isFinite(options.refreshMs) ? options.refreshMs : DEFAULT_REFRESH_MS;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const readLocalRows = options.readLocalRows || (async (dbPath, ids) => {
    if (!fs.statSync(dbPath).isFile()) return null;
    const list = ids.map(id => `'${id}'`).join(',');
    const { stdout } = await execFileAsync(SQLITE_BIN, ['-readonly', '-json', agyDbReadTarget(dbPath, { immutable: true }),
      `SELECT lower(conversation_id) AS conversation_id, status, not_fully_idle, killed, last_modified_time FROM conversation_summaries WHERE lower(conversation_id) IN (${list});`],
    { timeout: 2500 });
    const text = String(stdout || '').trim();
    return text ? JSON.parse(text) : [];
  });
  // Reads share a root's throttle, so retain every caller's demand until its bounded batch is read. Removing selected
  // ids before the read and re-adding later requests at the end keeps other parents/children from being starved.
  // scope key ('local:<root>' | 'ssh:<host>:<root>') -> { byConv, pendingIds, lastRefreshMs, refreshing }
  const scopes = new Map();
  const scopeFor = key => { let s = scopes.get(key); if (!s) scopes.set(key, s = { byConv: new Map(), pendingIds: new Set(), lastRefreshMs: 0, refreshing: false }); return s; };
  const cleanIds = ids => [...new Set((ids || []).map(v => String(v || '').trim().toLowerCase()).filter(v => UUID_RE.test(v)))];
  const requestIds = (scope, ids) => { for (const id of ids) scope.pendingIds.add(id); };
  const nextBatch = scope => {
    const ids = [...scope.pendingIds].slice(0, MAX_IDS);
    for (const id of ids) scope.pendingIds.delete(id);
    return ids;
  };

  // `toLocalMs` carries a row's own time onto this host's clock (identity for a local root; null when untranslatable).
  function record(scope, ids, rows, observedMs, toLocalMs = (ms) => ms) {
    const byId = new Map((Array.isArray(rows) ? rows : []).map(r => [String(r?.conversation_id || '').toLowerCase(), r]));
    for (const id of ids) {
      const prev = scope.byConv.get(id);
      const row = byId.get(id);
      if (!row) { scope.byConv.set(id, { ...unknown(), first_seen_ms: prev?.first_seen_ms ?? observedMs }); continue; }
      const { status, idle, killed, terminal } = summaryRowState(row);
      // A change is a change of the row's own state against the LAST KNOWN one (kept across a failed read, review fix): a
      // flaky link never restarts the hold's cap clock.
      const changed = !prev || prev.status == null || prev.status !== status || prev.idle !== idle || prev.killed !== killed;
      scope.byConv.set(id, { available: true, idle, killed, terminal, status, changed_ms: changed ? observedMs : prev.changed_ms,
        first_seen_ms: prev?.first_seen_ms ?? observedMs, seen_running: prev?.seen_running === true || !terminal,
        last_modified_ms: rowModifiedMs(row.last_modified_time),
        last_modified_local_ms: (() => { const ms = rowModifiedMs(row.last_modified_time); return ms == null ? null : toLocalMs(ms); })() });
    }
  }
  function markFailed(scope, ids) {
    // A failed read is not a fresh fact (available:false: it never ends a lane), but the last known state and its change
    // clock are kept (stale:true), so the hold stays bounded from the child's real last change, never restarted.
    for (const id of ids) { const prev = scope.byConv.get(id); scope.byConv.set(id, prev && prev.status != null
      ? { ...prev, available: false, stale: true } : { ...unknown(), first_seen_ms: prev?.first_seen_ms ?? null }); }
  }

  /** Synchronous, cached: Map<id, snapshot> for a watch's children (local: kicks a background refresh). */
  function read(wt, conversationIds) {
    const ids = cleanIds(conversationIds), out = new Map();
    const root = agyRootOfTranscript(wt?.transcript_path);
    if (!ids.length || !root) { for (const id of ids) out.set(id, unknown()); return out; }
    const ssh = wt?.source === 'ssh';
    const host = ssh ? String(wt.host || wt.remote_host || '').trim() : '';
    const scope = scopeFor(ssh ? `ssh:${host}:${root}` : `local:${root}`);
    const nowMs = now();
    if (!ssh) requestIds(scope, ids);
    if (!ssh && !scope.refreshing && nowMs - scope.lastRefreshMs >= refreshMs) {
      scope.refreshing = true; scope.lastRefreshMs = nowMs;
      const batch = nextBatch(scope);
      readLocalRows(path.join(root, 'conversation_summaries.db'), batch)
        .then(rows => (rows === null ? markFailed(scope, batch) : record(scope, batch, rows, now())))
        .catch(() => markFailed(scope, batch))
        .finally(() => { scope.refreshing = false; });
    }
    for (const id of ids) out.set(id, scope.byConv.get(id) || unknown());
    return out;
  }

  return { read };
}

module.exports = { createAgyChildSummaryTracker, agyRootOfTranscript, summaryRowState, rowModifiedMs, IDLE_STATUS };
