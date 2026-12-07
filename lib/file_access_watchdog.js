'use strict';

/*
 * File access guard (Megalist O45).
 *
 * Twice the installed board's backend got into a state where Node's worker threads (the libuv thread
 * pool) stopped taking work: every asynchronous file call waited forever (the page itself, data.json
 * saves, the transcript readers behind the pickers), while anything served from memory, synchronous file
 * calls and child processes kept working. The cause sits below JavaScript and its trigger is unknown; the
 * evidence is in the maintainer's O45 notes, which do not ship. So:
 *
 *   - Notice it. Every 30 s one cheap file check (a stat of the data folder) goes through the worker
 *     threads. A check still unanswered after 20 s, or a data.json save still running after 30 s, means
 *     file access has stopped. A check that fails (ENOENT, say) has answered: that is not a stall. Only
 *     time seen by checks that run on schedule counts: after the Mac slept, or this thread was held up,
 *     every wait is timed again from then.
 *   - Lose nothing. The board and the Live Feed history are saved with synchronous calls, which do not
 *     use the worker threads, and backend-recovery.json is written beside data.json: when it stopped,
 *     what was waiting, whether the board was saved (no paths, no content).
 *   - Recover. A backend the desktop app started, while that app is still running, ends itself so the
 *     app starts a fresh one (electron/backend_respawn.cjs). It ends with a signal, not process.exit():
 *     Node's exit waits for the worker threads, so with one of them stuck it can wait forever (measured on
 *     the desktop app's Node 22 runtime); from the stall on, every later exit ends by that signal too. Any
 *     other backend (the dev board, or one an app that quit left behind) keeps serving and saves
 *     synchronously until it is restarted.
 *   - Say so. The next backend reads the record and GET /api/state serves it as recovery_notice; the
 *     board shows it until it is dismissed (POST /api/recovery-notice/dismiss removes the record).
 *
 * Off with ORCHESTRA_FILE_ACCESS_WATCHDOG=0; a test run (ORCHESTRA_TEST_MODE=1) runs it only with =1.
 */

const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const RECORD_FILE = 'backend-recovery.json';
// How a backend asks the desktop app for a fresh one: the signal it ends itself with, or this exit code
// when the signal could not end it.
const FILE_ACCESS_STOPPED_SIGNAL = 'SIGUSR2';
const FILE_ACCESS_STOPPED_EXIT_CODE = 75;
const DEFAULT_LIMITS = Object.freeze({ checkEveryMs: 5_000, probeEveryMs: 30_000, probeStallMs: 20_000, writeStallMs: 30_000 });

/**
 * When has file access stopped? Everything it uses is passed in, so a test drives it with a fake clock
 * and calls tick() itself.
 *   probe()        one cheap asynchronous file call; settling either way is an answer.
 *   pendingWrite() null, or { seq } for the data.json save running now (storage.pendingWrite).
 *   onStall(info)  called at every check while file access stays stopped, with
 *                  { waiting_on: 'file-check' | 'board-save', waited_ms, file_check_waited_ms, board_save_waited_ms }.
 *   now()          the clock waits are timed on: performance.now(), which never runs backwards but keeps
 *                  counting while the Mac sleeps (on Node 26 and on the desktop app's Node 22) and while
 *                  this thread is held up. After such a gap the answer to a check may be queued behind
 *                  the next check, so a check that comes late (more than twice the check interval after
 *                  the one before) reports nothing and times every wait again from itself.
 */
function createFileAccessWatchdog({ probe, pendingWrite = () => null, onStall, now = () => performance.now(),
  setInterval: every = setInterval, clearInterval: cancel = clearInterval, limits = {} }) {
  const { checkEveryMs, probeEveryMs, probeStallMs, writeStallMs } = { ...DEFAULT_LIMITS, ...limits };
  const lateAfterMs = 2 * checkEveryMs;
  let timer = null;
  let probesStarted = 0;
  let probesAnswered = 0;
  let probeInFlight = null; // { id, startedAt }
  let lastProbeAt = null;
  let lastCheckAt = null;
  let watchedWrite = null; // { seq, seenAt }: the save in flight, timed from the first check that saw it

  function startProbe(at) {
    const own = { id: ++probesStarted, startedAt: at };
    probeInFlight = own;
    lastProbeAt = at;
    const answered = () => {
      probesAnswered += 1;
      if (probeInFlight === own) probeInFlight = null;
    };
    let pending;
    try { pending = probe(); } catch { answered(); return; }
    Promise.resolve(pending).then(answered, answered);
  }

  function tick() {
    const at = now();
    const late = lastCheckAt !== null && at - lastCheckAt > lateAfterMs;
    lastCheckAt = at;
    if (late) {
      // The Mac slept or this thread was held up: whatever still waits is timed again from now.
      if (probeInFlight) probeInFlight.startedAt = at;
      const write = pendingWrite();
      watchedWrite = write ? { seq: write.seq, seenAt: at } : null;
      return null;
    }
    if (!probeInFlight && (lastProbeAt === null || at - lastProbeAt >= probeEveryMs)) startProbe(at);
    const write = pendingWrite();
    if (!write) watchedWrite = null;
    else if (!watchedWrite || watchedWrite.seq !== write.seq) watchedWrite = { seq: write.seq, seenAt: at };
    const fileCheckWaited = probeInFlight ? at - probeInFlight.startedAt : null;
    const boardSaveWaited = watchedWrite ? at - watchedWrite.seenAt : null;
    let stall = null;
    if (fileCheckWaited !== null && fileCheckWaited >= probeStallMs) stall = { waiting_on: 'file-check', waited_ms: fileCheckWaited };
    else if (boardSaveWaited !== null && boardSaveWaited >= writeStallMs) stall = { waiting_on: 'board-save', waited_ms: boardSaveWaited };
    if (!stall) return null;
    const info = { ...stall, file_check_waited_ms: fileCheckWaited, board_save_waited_ms: boardSaveWaited };
    onStall(info);
    return info;
  }

  return {
    tick,
    start() {
      if (timer) return;
      timer = every(tick, checkEveryMs);
      timer?.unref?.();
      tick();
    },
    stop() {
      if (timer) cancel(timer);
      timer = null;
    },
    counts: () => ({ probes_started: probesStarted, probes_answered: probesAnswered, probe_in_flight: !!probeInFlight }),
  };
}

function readRecord(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

// What the board is told (GET /api/state recovery_notice). `restarted`: this backend started after the stop.
function servedNotice(record, restarted) {
  if (!record || record.schema !== 1 || typeof record.stopped_at !== 'string'
    || !Number.isFinite(Date.parse(record.stopped_at))) return null;
  return { stopped_at: record.stopped_at, board_saved: record.board_saved === true,
    restart: record.restart === 'automatic' ? 'automatic' : 'manual', restarted };
}

/** The notice the board shows: read once from the record at startup, set by this backend on a stall. */
function createRecoveryNotice({ dataDir }) {
  const file = path.join(dataDir, RECORD_FILE);
  let notice = servedNotice(readRecord(file), true);
  return {
    file,
    current: () => notice,
    show(record) { notice = servedNotice(record, false); },
    dismiss() {
      notice = null;
      try { fs.rmSync(file, { force: true }); } catch { /* the notice comes back at the next start; nothing else */ }
    },
  };
}

// Synchronous, like everything after a stall: the worker threads may never run another call.
function writeRecordSync(file, record) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}

// The kinds of request still waiting on the runtime (FSReqCallback, GetAddrInfoReqWrap ...), counted.
function waitingRequests() {
  const counts = {};
  try {
    for (const name of process.getActiveResourcesInfo()) if (/Req/.test(name)) counts[name] = (counts[name] || 0) + 1;
  } catch { /* not offered by this runtime */ }
  return counts;
}

// Ends this process at once, without running Node's exit (which waits for the worker threads).
function endForRestart() {
  process.removeAllListeners(FILE_ACCESS_STOPPED_SIGNAL);
  try { process.kill(process.pid, FILE_ACCESS_STOPPED_SIGNAL); } catch { /* fall back to the exit code */ }
  process.exit(FILE_ACCESS_STOPPED_EXIT_CODE);
}

// After a stall, a later quit's process.exit() could wait on the stuck worker thread forever too (the
// server would then not stop on Ctrl-C). Added at the stall, this 'exit' listener runs after the
// server's own and ends the process by the signal instead.
function endEveryExitBySignal() {
  process.on('exit', () => {
    process.removeAllListeners(FILE_ACCESS_STOPPED_SIGNAL);
    try { process.kill(process.pid, FILE_ACCESS_STOPPED_SIGNAL); } catch { /* the ordinary exit goes on */ }
  });
}

const seconds = ms => (ms === null || ms === undefined ? null : Math.round(ms / 1000));

/**
 * What happens once file access has stopped. It saves first and records what it did; a board it could
 * not save is tried again at the next check, and the backend never ends with the board unsaved.
 *   desktop: true, or a function asked at the stall, when the desktop app will start a fresh backend.
 */
function createStallRecovery({ saveBoard, saveHistory = () => {}, notices, desktop = false,
  end = endForRestart, endAtExit = endEveryExitBySignal, wallNow = Date.now, log = message => console.error(message) }) {
  let done = false;
  let exitGuarded = false;
  return function onStall(info) {
    if (done) return null;
    if (!exitGuarded) { exitGuarded = true; endAtExit(); }
    let boardSaved = false;
    try {
      saveBoard();
      boardSaved = true;
    } catch (err) {
      log(`[file-access] could not save the board without the worker threads: ${err?.message || err}`);
    }
    try { saveHistory(); } catch { /* the Live Feed history is a cache; the board is what must not be lost */ }
    const restartable = Boolean(typeof desktop === 'function' ? desktop() : desktop) && boardSaved;
    const noticedAt = wallNow();
    const record = {
      schema: 1,
      stopped_at: new Date(noticedAt - info.waited_ms).toISOString(),
      noticed_at: new Date(noticedAt).toISOString(),
      waiting_on: info.waiting_on,
      board_saved: boardSaved,
      restart: restartable ? 'automatic' : 'manual',
      waited_seconds: { file_check: seconds(info.file_check_waited_ms), board_save: seconds(info.board_save_waited_ms) },
      waiting_requests: waitingRequests(),
      runtime: { node: process.versions.node, uv: process.versions.uv,
        ...(process.versions.electron ? { electron: process.versions.electron } : {}) },
    };
    try {
      writeRecordSync(notices.file, record);
    } catch (err) {
      log(`[file-access] could not write ${RECORD_FILE}: ${err?.message || err}`);
    }
    if (!boardSaved) {
      notices.show(record);
      return record;
    }
    done = true;
    if (restartable) {
      log('[file-access] file access stopped; the board is saved; ending so the desktop app starts a fresh backend');
      end();
      return record;
    }
    log('[file-access] file access stopped; the board is saved; saving synchronously until Orchestra is reopened');
    notices.show(record);
    return record;
  };
}

/** Starts the guard for a normal run (server.js main); null when it is switched off. */
function startFileAccessGuard({ env = process.env, dataDir, storage, saveHistory, notices, desktop = false, limits, log }) {
  const setting = env.ORCHESTRA_FILE_ACCESS_WATCHDOG;
  if (setting === '0' || (env.ORCHESTRA_TEST_MODE === '1' && setting !== '1')) return null;
  const onStall = createStallRecovery({
    saveBoard: () => { storage.useSyncWrites(); storage.flushSync(); },
    saveHistory, notices, desktop, ...(log ? { log } : {}),
  });
  const watchdog = createFileAccessWatchdog({
    probe: () => fs.promises.stat(dataDir),
    pendingWrite: () => storage.pendingWrite(),
    onStall, limits,
  });
  watchdog.start();
  return watchdog;
}

module.exports = {
  RECORD_FILE,
  FILE_ACCESS_STOPPED_SIGNAL,
  FILE_ACCESS_STOPPED_EXIT_CODE,
  DEFAULT_LIMITS,
  createFileAccessWatchdog,
  createRecoveryNotice,
  createStallRecovery,
  startFileAccessGuard,
};
