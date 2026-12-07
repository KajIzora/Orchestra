'use strict';

/**
 * agy conversation-DB step-status channel.
 *
 * agy writes every conversation's progress into its own SQLite DB (`steps` table); the process
 * itself maintains it, independent of hook delivery. Measured semantics (2026-07-03 measurement
 * round, docs/TestingFrameworkUpdate/FinalSteps/PerPlatform/agy-cli/fixes.md):
 *
 *   status 3 = step terminal/complete     status 8 = model streaming this step
 *   status 2 = tool executing             status 9 = awaiting the user (permission gate)
 *   status 6 = canceled                  status 7 = error
 *              The native CLI 1.2.1 protobuf enum confirms both are terminal. Old canceled rows
 *              can remain beside later completed work; they must not hold a new turn busy.
 *              Status 7 was historically called a delegation marker here and already did not
 *              block. The exported alias and recorded non-3 totals remain compatible.
 *
 * The full CortexStepStatus enum (decoded from the app 2.22.0, IDE 2.5.5 and CLI 1.3.1/1.3.2
 * binaries, 2026-10-10; identical across them): 0 UNSPECIFIED, 1 PENDING, 2 RUNNING, 3 DONE,
 * 4 INVALID, 5 CLEARED, 6 CANCELED, 7 ERROR, 8 GENERATING, 9 WAITING, 11 QUEUED, 12 INTERRUPTED.
 * Busy classification (statusBlocksWork):
 *   terminal, never blocking: 3 DONE, 5 CLEARED, 6 CANCELED, 7 ERROR, 12 INTERRUPTED
 *     CLEARED and INTERRUPTED are end states by name; neither has been observed in a local DB or a
 *     bank recording yet (no 0/1/4/5/11/12 rows across local app/CLI/IDE DBs, 2026-10-10),
 *     so treating them as blocking could only hold a finished turn busy until the in-flight cap.
 *   blocking: 1 PENDING and 11 QUEUED (work not started yet), 2/8/9 (as above), and 0 UNSPECIFIED,
 *     4 INVALID or any unknown value — kept conservative until a native sample says otherwise.
 * The recorded `nonTerminalCount` stays "every status except 3" for compatibility.
 *
 * Two facts make it a strong cascade busy/settle signal:
 *   - BUSY is positive and bridges hook-silent gaps: a `schedule`/blocking tool holds status 2
 *     for its whole silent wait (observed 24s), and a lost PostToolUse hook does NOT strand it —
 *     agy flips the step to 3 itself when the tool returns.
 *   - ALL-TERMINAL is necessary-but-not-sufficient for done: between steps the vector reads
 *     all-3 for up to ~2.5s (observed max) before the next step row appears. Any settle decision
 *     must therefore require the vector to be STABLE for a window with margin — we reuse the 6s
 *     quiescence scale (2.4x the observed maximum inter-step window).
 *
 * Consumers read per-conversation snapshots `{ present, nonTerminalCount, lastChangeMs }` and
 * apply AGY_DB_STATUS_STABILITY_MS. Two tracker implementations share that shape:
 *   - createLocalAgyDbStatusTracker: live server / harness — real sqlite reads, mtime-gated and
 *     CACHED: `read()` is synchronous on the cache and kicks an async refresh at most once per
 *     refreshMs, so sync poller deps can consume it without blocking on sqlite.
 *   - createReplayAgyDbStatusTracker: replay — computed from the recording's captured
 *     `db_status_events` at the virtual clock, fully synchronous.
 */

const path = require('path');
const { promises: fsp } = require('fs');
const { execFile } = require('child_process');
const { agyDbReadTarget, agyCliNativeStore } = require('./agy_db_sidecars');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

const SQLITE_BIN = '/usr/bin/sqlite3';
const AGY_DB_STATUS_STABILITY_MS = 6000;
const AGY_DB_TERMINAL_STATUS = 3;
const AGY_DB_CANCELED_STATUS = 6;
const AGY_DB_ERROR_STATUS = 7;
const AGY_DB_CLEARED_STATUS = 5;
const AGY_DB_INTERRUPTED_STATUS = 12;
const AGY_DB_USER_INPUT_STEP_TYPE = 14;
// End states that never hold work busy (see the enum table in the header).
const AGY_DB_NON_BLOCKING_STATUSES = new Set([
  AGY_DB_TERMINAL_STATUS,
  AGY_DB_CLEARED_STATUS,
  AGY_DB_CANCELED_STATUS,
  AGY_DB_ERROR_STATUS,
  AGY_DB_INTERRUPTED_STATUS,
]);
const AGY_DB_DELEGATION_STATUS = AGY_DB_ERROR_STATUS; // legacy exported name
const DEFAULT_REFRESH_MS = 1500;

function emptySnapshot() {
  return { present: false, nonTerminalCount: 0, blockingNonTerminalCount: 0, lastChangeMs: 0 };
}

// Retain the legacy non-3 total used by recorded status channels. Busy consumers use the
// separate blocking count: DONE, CLEARED, CANCELED, ERROR and INTERRUPTED are terminal; PENDING,
// QUEUED and all other/unknown values block.
function statusBlocksWork(status) {
  return !AGY_DB_NON_BLOCKING_STATUSES.has(Number(status));
}

// The instant a blocking step vector's staleness counts from (the stuck-step cap, DEFAULT_INFLIGHT_MAX_MS): the
// later of the vector's last change and the conversation's last permission clear (permission_resolved_at). W64
// (review R36): a cleared permission prompt is progress the vector cannot show (an IDE browser sub-agent gate lives
// inside its RUNNING parent row). Production's busy hold (gemini_hook_store conversationBusyUntil) and the
// expected-hold registry's designed-release anchor (lib/signal_session/expected_hold_registry.js) both count
// staleness through this one function (W67, review R39-1), so the two cannot drift. A last change that is not a
// finite number gives NaN (no vector, no staleness); a missing clear counts as none.
function agyBlockingProgressMs(lastChangeMs, permissionResolvedMs = 0) {
  return Number.isFinite(lastChangeMs) ? Math.max(lastChangeMs, permissionResolvedMs || 0) : NaN;
}

function countsFromStatuses(statuses) {
  let nonTerminal = 0;
  let blocking = 0;
  for (const [status, count] of Object.entries(statuses || {})) {
    const s = Number(status);
    const n = Number(count) || 0;
    if (s === AGY_DB_TERMINAL_STATUS) continue;
    nonTerminal += n;
    if (statusBlocksWork(s)) blocking += n;
  }
  return { nonTerminal, blocking };
}

// W48/R24-1: a DB with sidecars opens `file:…?mode=ro&readonly_shm=1` (lib/agy_db_sidecars.js) instead of
// the plain path: it merges the WAL the same way but cannot create or write the provider's -shm. A DB with
// NO sidecar (a conversation the provider closed: checkpointed, -wal/-shm removed) opens `immutable=1`
// (R24 follow-up): the read-only URI cannot open a sidecar-less WAL-mode DB, which would mark a closed
// conversation's all-terminal snapshot stale (absent) and leave a lost PostToolUse to the in-flight cap.
// A -wal without a -shm rejects with the transient error before any open (a failed read here).
// The step type also yields `lastUserInputIdx`, the newest USER_INPUT step (CORTEX_STEP_TYPE_USER_INPUT
// = 14 in the app/IDE/CLI DBs): the native turn boundary a late-linked watch compares with the steps its
// hooks named (lib/gemini_poller_deps.js lateLinkStopHint). The vector stays idx:status, so busy/settle
// change detection is unchanged; a DB without a step_type column reads as before with no turn evidence.
async function readStepStatusVector(dbPath) {
  const target = agyDbReadTarget(dbPath, { immutable: true });
  const query = sql => execFileAsync(SQLITE_BIN, ['-readonly', '-json', target, sql], { timeout: 2500 });
  let stdout;
  try {
    ({ stdout } = await query('SELECT idx, status, step_type FROM steps ORDER BY idx ASC;'));
  } catch (err) {
    if (!/no such column/i.test(String(err?.stderr || err?.message || ''))) throw err;
    ({ stdout } = await query('SELECT idx, status FROM steps ORDER BY idx ASC;'));
  }
  const trimmed = String(stdout || '').trim();
  if (!trimmed) return null;
  const rows = JSON.parse(trimmed);
  if (!Array.isArray(rows) || !rows.length) return null;
  const nonTerminalRows = rows.filter((r) => Number(r.status) !== AGY_DB_TERMINAL_STATUS);
  const userInputs = rows.filter((r) => Number(r.step_type) === AGY_DB_USER_INPUT_STEP_TYPE && Number.isSafeInteger(Number(r.idx)));
  return {
    vector: rows.map((r) => `${r.idx}:${r.status}`).join(','),
    nonTerminalCount: nonTerminalRows.length,
    blockingNonTerminalCount: nonTerminalRows.filter((r) => statusBlocksWork(r.status)).length,
    lastUserInputIdx: userInputs.length ? Math.max(...userInputs.map((r) => Number(r.idx))) : null,
  };
}

/**
 * Live tracker. `read(conversationIds, nowMs)` returns Map<convId, snapshot> from the cache and
 * schedules a background refresh when the cache is older than refreshMs. First reads for a
 * conversation are therefore `present:false` for one refresh cycle (~1.5s) — callers treat
 * absent as "no DB signal, use hook inference", so warm-up is safe.
 */
function createLocalAgyDbStatusTracker(options = {}) {
  const conversationsDirs = (options.conversationsDirs || []).filter(Boolean);
  const refreshMs = Number.isFinite(options.refreshMs) ? options.refreshMs : DEFAULT_REFRESH_MS;
  const byConv = new Map(); // convId -> {present, nonTerminalCount, lastChangeMs, vector, mtimeMs}
  let lastRefreshMs = 0;
  let refreshInFlight = null;

  async function refresh(conversationIds, nowMs) {
    for (const convId of conversationIds) {
      const id = String(convId || '').trim();
      if (!id) continue;
      let found = null;
      for (const dir of conversationsDirs) {
        const file = path.join(dir, `${id}.db`);
        try {
          const st = await fsp.stat(file);
          let mtimeMs = st.mtimeMs || 0;
          try {
            const wal = await fsp.stat(`${file}-wal`);
            mtimeMs = Math.max(mtimeMs, wal.mtimeMs || 0);
          } catch { /* WAL absent between checkpoints */ }
          found = { file, mtimeMs };
          break;
        } catch { /* not in this dir */ }
      }
      let prev = byConv.get(id);
      if (!found) {
        if (prev?.present) byConv.set(id, { ...prev, readUnavailable: true });
        continue;
      }
      // An AGY CLI DB that is not the conversation's record (lib/agy_db_sidecars.js agyCliNativeStore: 'no-own-record'
      // or 'proto-store') has no step vector. The snapshot stays absent (present:false, hook inference, as its 0 steps
      // read before) and names the state (nativeStore), which lib/gemini_poller_deps.js carries onto the watch. Checked
      // on every refresh; once the DB is the record again (the CLI wrote its own row), an unmarked absent snapshot read
      // now replaces the mark until its step vector reads.
      const nativeStore = agyCliNativeStore(found.file);
      if (nativeStore) {
        byConv.set(id, { ...emptySnapshot(), nativeStore, checkedAtMs: nowMs });
        continue;
      }
      if (prev?.nativeStore) {
        byConv.set(id, { ...emptySnapshot(), checkedAtMs: nowMs });
        prev = null;
      }
      // Unchanged since last look. checkedAtMs still advances: the kept snapshot is the file's
      // content as of this pass (a late-linked watch needs DB evidence read after its link).
      if (prev && !prev.readUnavailable && prev.mtimeMs === found.mtimeMs) {
        if (prev.present) byConv.set(id, { ...prev, checkedAtMs: nowMs });
        continue;
      }
      let statusRow = null;
      try {
        statusRow = await readStepStatusVector(found.file);
      } catch {
        // W48/R24-10: the DB changed since this snapshot (its mtime moved) and could not be read now. A
        // non-blocking snapshot may be the previous turn's all-terminal vector: kept, it could release a
        // new turn's in-flight hold (gemini_hook_store conversationBusyUntil dbReleasesInflight) or
        // corroborate a settle while a tool runs. It is marked stale and reads as absent (present:false,
        // hook inference) until the next successful read. A blocking snapshot can only hold busy (bounded
        // by the in-flight cap) and is kept. The mtime is not advanced, so the next refresh reads again.
        if (prev && prev.present && !(Number(prev.blockingNonTerminalCount) > 0)) {
          byConv.set(id, { ...prev, present: false, stale: true });
        } else if (prev?.present) {
          byConv.set(id, { ...prev, readUnavailable: true });
        }
        continue;
      }
      if (!statusRow) {
        if (prev?.present) byConv.set(id, { ...prev, readUnavailable: true });
        continue;
      }
      if (prev && prev.vector === statusRow.vector) {
        // File churn without a semantic change (checkpointing) — keep the original change time. A
        // snapshot marked stale by a failed read is present again with the same vector.
        const { stale: _stale, readUnavailable: _readUnavailable, ...kept } = prev;
        byConv.set(id, { ...kept, present: true, mtimeMs: found.mtimeMs,
          lastUserInputIdx: statusRow.lastUserInputIdx, checkedAtMs: nowMs });
        continue;
      }
      byConv.set(id, {
        present: true,
        nonTerminalCount: statusRow.nonTerminalCount,
        blockingNonTerminalCount: statusRow.blockingNonTerminalCount,
        // The write stamp, not the poll stamp: stability windows anchor at the real change.
        lastChangeMs: found.mtimeMs || nowMs,
        vector: statusRow.vector,
        mtimeMs: found.mtimeMs,
        lastUserInputIdx: statusRow.lastUserInputIdx,
        // The refresh pass that read this content (the caller's clock, at or before the read).
        checkedAtMs: nowMs,
      });
    }
  }

  return {
    read(conversationIds, nowMs = Date.now()) {
      const ids = [...(conversationIds || [])].map((v) => String(v || '').trim()).filter(Boolean);
      if (ids.length && !refreshInFlight && nowMs - lastRefreshMs >= refreshMs) {
        lastRefreshMs = nowMs;
        refreshInFlight = refresh(ids, nowMs)
          .catch(() => {})
          .finally(() => { refreshInFlight = null; });
      }
      const out = new Map();
      for (const id of ids) out.set(id, byConv.get(id) || emptySnapshot());
      return out;
    },
    // Observe completion of the scheduled refresh without scheduling another one.
    async whenRefreshed() { await refreshInFlight; },
  };
}

/**
 * Replay tracker over the recording's captured `db_status_events`
 * ([{t_ms, conversationId, non_terminal_count}] — written by the session's measurement probe and
 * copied into the recording by the converter). Same read() contract at the virtual clock.
 */
function createReplayAgyDbStatusTracker(events = []) {
  const byConv = new Map();
  for (const ev of events) {
    const id = String(ev?.conversationId || ev?.conversation_id || '').trim();
    const t = Number(ev?.t_ms);
    if (!id || !Number.isFinite(t)) continue;
    if (!byConv.has(id)) byConv.set(id, []);
    const nonTerminalCount = Number(ev.non_terminal_count) || 0;
    // Blocking count (terminal canceled/error rows excluded): derived from the recorded per-status
    // count map when present. A recording without `statuses` (pre-round-2 capture) falls back to
    // treating every non-terminal step as blocking — the original (over-holding) behavior, so old
    // bank recordings replay exactly as they were graded.
    let blockingNonTerminalCount = nonTerminalCount;
    // Steps at status 2 RUNNING (a tool executing, a background command, a `schedule` timer): what the hold-v2 stop
    // hold counts as still running (gemini_hook_store agyStopPending). Unknown without the recorded status map.
    let runningCount;
    if (ev.statuses && typeof ev.statuses === 'object') {
      blockingNonTerminalCount = countsFromStatuses(ev.statuses).blocking;
      runningCount = Number(ev.statuses[2]) || 0;
    }
    // The newest step as recorded ({idx, step_type, status}): the agy-cli parent-cancel hold reads whether a gated step is
    // still WAITING (lib/gemini_poller_deps.js agyCliTreeCancelGate). Absent in older recordings.
    const ls = ev.last_step;
    const lastStep = ls && Number.isSafeInteger(ls.idx) && Number.isFinite(Number(ls.status)) ? { idx: ls.idx, status: Number(ls.status) } : null;
    byConv.get(id).push({ t_ms: t, nonTerminalCount, blockingNonTerminalCount, runningCount, lastStep });
  }
  for (const rows of byConv.values()) rows.sort((a, b) => a.t_ms - b.t_ms);
  return {
    read(conversationIds, nowMs = 0) {
      const out = new Map();
      for (const convId of conversationIds || []) {
        const id = String(convId || '').trim();
        const rows = byConv.get(id);
        if (!rows || !rows.length || rows[0].t_ms > nowMs) {
          out.set(id, emptySnapshot());
          continue;
        }
        let latest = rows[0];
        for (const row of rows) {
          if (row.t_ms > nowMs) break;
          latest = row;
        }
        out.set(id, {
          present: true,
          nonTerminalCount: latest.nonTerminalCount,
          blockingNonTerminalCount: latest.blockingNonTerminalCount,
          ...(Number.isFinite(latest.runningCount) ? { runningCount: latest.runningCount } : {}),
          ...(latest.lastStep ? { lastStep: latest.lastStep } : {}),
          lastChangeMs: latest.t_ms,
        });
      }
      return out;
    },
  };
}

module.exports = {
  AGY_DB_STATUS_STABILITY_MS,
  AGY_DB_TERMINAL_STATUS,
  AGY_DB_DELEGATION_STATUS,
  agyBlockingProgressMs,
  countsFromStatuses,
  statusBlocksWork,
  createLocalAgyDbStatusTracker,
  createReplayAgyDbStatusTracker,
};
