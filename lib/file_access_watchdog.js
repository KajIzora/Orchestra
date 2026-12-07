'use strict';

/*
 * File access guard (Megalist O45).
 *
 * Twice the installed board's backend got into a state where Node's worker threads (the libuv thread
 * pool) stopped taking work: every asynchronous file call waited forever (the page itself, data.json
 * saves, the transcript readers behind the pickers), while anything served from memory, synchronous file
 * calls and child processes kept working. The cause, found later, sits below JavaScript: a macOS kernel bug
 * in the condition variable the worker threads sleep on can leave every one of them asleep with work queued
 * (libuv issue 5280). This guard catches such a stall whatever its cause. So:
 *
 *   - Notice it. Every 30 s one cheap file check (a stat of the data folder) goes through the worker
 *     threads. A check still unanswered after 20 s, or a data.json save still running after 30 s, means
 *     file access has stopped. A check that fails (ENOENT, say) has answered: that is not a stall. Only
 *     time seen by checks that run on schedule counts: after the Mac slept, or this thread was held up,
 *     every wait is timed again from then.
 *   - Lose nothing. The board and the Live Feed history are saved with synchronous calls, which do not
 *     use the worker threads, and backend-recovery.json is written beside data.json: when it stopped,
 *     what was waiting, whether the board was saved, and the name of the evidence folder kept for it or
 *     why none was (no other paths, no content).
 *   - Keep evidence. Only once the board is saved, and before the backend ends, a folder of diagnostic
 *     evidence is kept in the data folder (lib/file_access_evidence.js: a native thread sample, Node's
 *     report, what was waiting, open files), in about 5 s at most; should it hang anyway, a backstop ends a
 *     backend the desktop app restarts 3 s after that. To show when the stop began, every check notes which
 *     kinds of handles and requests are active (one process.getActiveResourcesInfo() call per 5 s, the last
 *     6 minutes kept) and how long each file check took.
 *   - Recover. A backend the desktop app started, while that app is still running, ends itself so the
 *     app starts a fresh one (electron/backend_respawn.cjs). It ends with a signal, not process.exit():
 *     Node's exit waits for the worker threads, so with one of them stuck it can wait forever (measured on
 *     the desktop app's Node 22 runtime); from the stall on, every later exit ends by that signal too. Any
 *     other backend (the dev board, or one an app that quit left behind) keeps serving and saves
 *     synchronously until it is restarted.
 *   - Say so. The next backend reads the record and GET /api/state serves it as recovery_notice; the
 *     board shows it until it is dismissed (POST /api/recovery-notice/dismiss removes the record).
 *
 * Off with ORCHESTRA_FILE_ACCESS_WATCHDOG=0; a test run (ORCHESTRA_TEST_MODE=1) runs it only with =1. The
 * evidence alone is off with ORCHESTRA_FILE_ACCESS_EVIDENCE=0 (in a test run, on only with =1).
 */

const fs = require('node:fs');
const path = require('node:path');
const { runBackendExitHooks } = require('./backend_exit_hooks');
const { performance } = require('node:perf_hooks');
const { createEvidenceCapture, startBackstop, DEFAULT_EVIDENCE_LIMITS } = require('./file_access_evidence');

const RECORD_FILE = 'backend-recovery.json';
// How a backend asks the desktop app for a fresh one: the signal it ends itself with, or this exit code
// when the signal could not end it.
const FILE_ACCESS_STOPPED_SIGNAL = 'SIGUSR2';
const FILE_ACCESS_STOPPED_EXIT_CODE = 75;
const DEFAULT_LIMITS = Object.freeze({ checkEveryMs: 5_000, probeEveryMs: 30_000, probeStallMs: 20_000, writeStallMs: 30_000 });
// What the guard remembers for the evidence: the last 72 checks (6 minutes) and the last 20 file checks.
const HISTORY_SIZE = Object.freeze({ checks: 72, probes: 20 });
// A capture still running this long after its own limit is ended by the backstop (restartable backends only).
const EVIDENCE_BACKSTOP_GRACE_MS = 3_000;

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
 *   census()       optional: the kinds of active handles and requests (process.getActiveResourcesInfo()),
 *                  noted at every check for history(); nothing else is done with it.
 */
function createFileAccessWatchdog({ probe, pendingWrite = () => null, onStall, now = () => performance.now(),
  setInterval: every = setInterval, clearInterval: cancel = clearInterval, limits = {}, census = null }) {
  const { checkEveryMs, probeEveryMs, probeStallMs, writeStallMs } = { ...DEFAULT_LIMITS, ...limits };
  const lateAfterMs = 2 * checkEveryMs;
  let timer = null;
  let probesStarted = 0;
  let probesAnswered = 0;
  let probeInFlight = null; // { id, sentAt, startedAt }: startedAt is timed again after a late check
  let lastProbeAt = null;
  let lastCheckAt = null;
  let watchedWrite = null; // { seq, seenAt }: the save in flight, timed from the first check that saw it
  const answeredProbes = []; // { sentAt, answeredAfter, failed }, the newest last
  const checks = []; // { at, late, resources }, the newest last
  const remember = (list, entry, size) => { list.push(entry); if (list.length > size) list.shift(); };

  function startProbe(at) {
    const own = { id: ++probesStarted, sentAt: at, startedAt: at };
    probeInFlight = own;
    lastProbeAt = at;
    const answered = (failed) => {
      probesAnswered += 1;
      if (probeInFlight === own) probeInFlight = null;
      remember(answeredProbes, { sentAt: own.sentAt, answeredAfter: now() - own.sentAt, failed }, HISTORY_SIZE.probes);
    };
    let pending;
    try { pending = probe(); } catch { answered(true); return; }
    Promise.resolve(pending).then(() => answered(false), () => answered(true));
  }

  // One small object per check: the count of each kind of active handle and request.
  function noteCensus(at, late) {
    if (!census) return;
    let resources;
    try {
      resources = {};
      for (const name of census()) resources[name] = (resources[name] || 0) + 1;
    } catch { return; }
    remember(checks, { at, late, resources }, HISTORY_SIZE.checks);
  }

  function tick() {
    const at = now();
    const late = lastCheckAt !== null && at - lastCheckAt > lateAfterMs;
    lastCheckAt = at;
    noteCensus(at, late);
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
    // For the evidence: times as "how long ago" on this guard's clock.
    history() {
      const at = now();
      return {
        counts: { probes_started: probesStarted, probes_answered: probesAnswered, probe_in_flight: !!probeInFlight },
        probes: [
          ...answeredProbes.map(probe => ({ ago_ms: at - probe.sentAt, answered_after_ms: probe.answeredAfter, failed: probe.failed })),
          ...(probeInFlight ? [{ ago_ms: at - probeInFlight.sentAt, answered_after_ms: null, failed: false }] : []),
        ],
        ticks: checks.map(check => ({ ago_ms: at - check.at, late: check.late, resources: check.resources })),
      };
    },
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

// Ends this process at once, without running Node's exit (which waits for the worker threads). The signal
// runs no 'exit' listener either, so the helper processes the backend started are stopped first.
function endForRestart() {
  runBackendExitHooks();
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

// While a backend the desktop app restarts keeps its evidence: ends it by the restart signal should the
// capture hang. With no listener left for that signal, it ends the process even while this thread is busy.
function backstopRestart({ afterMs, log }) {
  process.removeAllListeners(FILE_ACCESS_STOPPED_SIGNAL);
  return startBackstop({ afterMs, signal: FILE_ACCESS_STOPPED_SIGNAL, log });
}

const seconds = ms => (ms === null || ms === undefined ? null : Math.round(ms / 1000));

/**
 * What happens once file access has stopped. It saves first and records what it did; a board it could
 * not save is tried again at the next check, and the backend never ends with the board unsaved. Once the
 * board is saved, and only then (evidence takes disk space a failing save may need), the evidence is kept,
 * once, and only after that does a backend the desktop app restarts end.
 *   desktop: true, or a function asked at the stall, when the desktop app will start a fresh backend.
 *   evidence: null, or { limitMs, prepare(wallMs), capture(prepared, { record }) } (lib/file_access_evidence.js).
 *   backstop({ afterMs, log }): armed around the capture of a backend that will be restarted, returns
 *            { cancel() }; the default ends this process by the restart signal (startBackstop), the
 *            capture's limit and backstopGraceMs after it was armed.
 */
function createStallRecovery({ saveBoard, saveHistory = () => {}, notices, desktop = false, evidence = null,
  backstop = backstopRestart, backstopGraceMs = EVIDENCE_BACKSTOP_GRACE_MS, end = endForRestart,
  endAtExit = endEveryExitBySignal, wallNow = Date.now, log = message => console.error(message) }) {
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
    // The evidence folder of this stop, or why there is none, in words (backend-recovery.json holds no paths).
    let prepared = null;
    let skipped = null;
    if (!evidence) skipped = 'switched off';
    else if (!boardSaved) skipped = 'the board is not saved yet';
    else {
      try { prepared = evidence.prepare(noticedAt); } catch (err) { skipped = `the folder could not be made (${err?.code || 'error'})`; }
      if (prepared && (prepared.skipped || typeof prepared.relative !== 'string')) {
        skipped = typeof prepared.skipped === 'string' ? prepared.skipped : 'no folder';
        prepared = null;
      } else if (!prepared && !skipped) {
        skipped = 'no folder';
      }
    }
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
      // The evidence of this stop, inside the data folder (lib/file_access_evidence.js), or null and why not.
      evidence_folder: prepared ? prepared.relative : null,
      evidence_skipped: prepared ? null : skipped,
    };
    // Written before the evidence: a quit during the capture still leaves the notice.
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
    if (!restartable) notices.show(record);
    let kept = '';
    if (prepared) {
      // A backend the desktop app restarts ends even if the capture hangs: the backstop is armed for the
      // capture's limit and a grace, and called off as soon as the capture returns (or throws).
      let armed = null;
      if (restartable) {
        const limitMs = Number.isFinite(evidence.limitMs) ? evidence.limitMs : DEFAULT_EVIDENCE_LIMITS.totalMs;
        try { armed = backstop({ afterMs: limitMs + backstopGraceMs, log }); } catch { armed = null; }
      }
      try {
        const summary = evidence.capture(prepared, { record });
        kept = `; evidence in ${prepared.relative} (${Math.round((summary?.took_ms ?? 0) / 100) / 10} s)`;
      } catch (err) {
        log(`[file-access] evidence capture failed: ${err?.message || err}`);
      } finally {
        try { armed?.cancel(); } catch { /* it ends with this process */ }
      }
    }
    if (restartable) {
      log(`[file-access] file access stopped; the board is saved${kept}; ending so the desktop app starts a fresh backend`);
      end();
      return record;
    }
    log(`[file-access] file access stopped; the board is saved${kept}; saving synchronously until Orchestra is reopened`);
    return record;
  };
}

/**
 * Which parts run: each is on unless set to 0, and in a test run (ORCHESTRA_TEST_MODE=1) only when set to 1.
 * The evidence never runs without the guard.
 */
function guardSwitches(env = process.env) {
  const on = name => env[name] !== '0' && (env.ORCHESTRA_TEST_MODE !== '1' || env[name] === '1');
  const watchdog = on('ORCHESTRA_FILE_ACCESS_WATCHDOG');
  return { watchdog, evidence: watchdog && on('ORCHESTRA_FILE_ACCESS_EVIDENCE') };
}

/**
 * Starts the guard for a normal run (server.js main); null when it is switched off. `evidenceLimits` and
 * `evidenceTools` change the evidence capture's limits and tools (tests).
 */
function startFileAccessGuard({ env = process.env, dataDir, storage, saveHistory, notices, desktop = false, limits, log,
  evidenceLimits, evidenceTools }) {
  const switches = guardSwitches(env);
  if (!switches.watchdog) return null;
  let watchdog = null;
  const evidence = switches.evidence
    ? createEvidenceCapture({ dataDir, history: () => watchdog?.history() ?? null, limits: evidenceLimits,
      ...(evidenceTools ? { tools: evidenceTools } : {}), ...(log ? { log } : {}) })
    : null;
  const onStall = createStallRecovery({
    saveBoard: () => { storage.useSyncWrites(); storage.flushSync(); },
    saveHistory, notices, desktop, evidence, ...(log ? { log } : {}),
  });
  watchdog = createFileAccessWatchdog({
    probe: () => fs.promises.stat(dataDir),
    pendingWrite: () => storage.pendingWrite(),
    onStall, limits,
    census: () => process.getActiveResourcesInfo(),
  });
  watchdog.start();
  return watchdog;
}

module.exports = {
  RECORD_FILE,
  FILE_ACCESS_STOPPED_SIGNAL,
  FILE_ACCESS_STOPPED_EXIT_CODE,
  DEFAULT_LIMITS,
  HISTORY_SIZE,
  EVIDENCE_BACKSTOP_GRACE_MS,
  createFileAccessWatchdog,
  createRecoveryNotice,
  createStallRecovery,
  guardSwitches,
  startFileAccessGuard,
};
