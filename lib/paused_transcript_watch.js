const fs = require('fs');
const path = require('path');

const DEFAULT_DEBOUNCE_MS = 150;
const DEFAULT_POLL_INTERVAL_MS = 400;

function trimPath(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function pausedTranscriptPath(watchTracking) {
  if (!watchTracking || watchTracking.source === 'ssh') return '';
  if (watchTracking.kind === 'ide_agent') {
    if (watchTracking.provider === 'claude_cowork') {
      return trimPath(watchTracking.audit_path) || trimPath(watchTracking.transcript_path);
    }
    return trimPath(watchTracking.transcript_path);
  }
  return '';
}

function isPausedNeedsInputTask(task) {
  return !!(task?.status === 'todo' && task.watch_finished?.needs_input && task.paused_watch_tracking);
}

function collectPausedTranscriptPaths(state) {
  const paths = new Set();
  for (const project of state?.projects || []) {
    for (const task of project.tasks || []) {
      if (!isPausedNeedsInputTask(task)) continue;
      const p = pausedTranscriptPath(task.paused_watch_tracking);
      if (p) paths.add(path.resolve(p));
    }
  }
  return paths;
}

/**
 * Poll local agent transcript mtimes while a task is paused on needs-input so the
 * watch poller can resume as soon as the JSONL grows (permission answer / question).
 * Uses fs.watchFile (not fs.watch) so appends are detected reliably on macOS.
 */
function createPausedTranscriptWatcher(options = {}) {
  const debounceMs =
    Number.isFinite(options.debounceMs) && options.debounceMs >= 0
      ? options.debounceMs
      : DEFAULT_DEBOUNCE_MS;
  const pollIntervalMs =
    Number.isFinite(options.pollIntervalMs) && options.pollIntervalMs > 0
      ? options.pollIntervalMs
      : DEFAULT_POLL_INTERVAL_MS;
  const onActivity = typeof options.onActivity === 'function' ? options.onActivity : () => {};
  const watchers = new Map();
  const debounceTimers = new Map();

  function scheduleActivity(filePath) {
    const key = filePath;
    if (debounceTimers.has(key)) clearTimeout(debounceTimers.get(key));
    debounceTimers.set(
      key,
      setTimeout(() => {
        debounceTimers.delete(key);
        try {
          onActivity(filePath);
        } catch (err) {
          console.error('[paused_transcript_watch] onActivity failed:', err);
        }
      }, debounceMs)
    );
  }

  // Single funnel for "the file looks different from what we last acted on". Both observers —
  // fs.watchFile's callback and our own re-stats below — report through here, so whichever notices
  // a given append first fires exactly once and the other stays quiet instead of double-ticking.
  function noteObservedStat(key, stat) {
    const entry = watchers.get(key);
    if (!entry) return;
    if (stat.size === entry.baseline.size && stat.mtimeMs === entry.baseline.mtimeMs) return;
    entry.baseline = { size: stat.size, mtimeMs: stat.mtimeMs };
    scheduleActivity(key);
  }

  function recheck(key) {
    if (!watchers.has(key)) return;
    let stat;
    try {
      stat = fs.statSync(key);
    } catch {
      // File vanished or is unreadable — the next sync() drops the watcher.
      return;
    }
    noteObservedStat(key, stat);
  }

  function unwatch(filePath) {
    const key = path.resolve(filePath);
    if (debounceTimers.has(key)) {
      clearTimeout(debounceTimers.get(key));
      debounceTimers.delete(key);
    }
    if (!watchers.has(key)) return;
    for (const timer of watchers.get(key).recheckTimers || []) clearTimeout(timer);
    try {
      fs.unwatchFile(key);
    } catch {
      // ignore
    }
    watchers.delete(key);
  }

  function watch(filePath) {
    const key = path.resolve(filePath);
    if (watchers.has(key)) return;
    let preArm;
    try {
      preArm = fs.statSync(key);
    } catch (err) {
      if (err.code !== 'ENOENT') {
        console.error(`[paused_transcript_watch] stat failed for ${key}:`, err.message || err);
      }
      return;
    }
    // LOST-WAKEUP RACE (BudgetSuiteResiduals T1). fs.watchFile takes its comparison baseline with an
    // ASYNCHRONOUS stat dispatched to libuv's threadpool when the watcher is armed. An append that
    // lands before that stat completes is folded INTO the baseline, so every later poll compares
    // equal and the change is never reported — the wakeup is lost for good, not merely late. This is
    // live-reachable: sync() arms the watcher at the end of a tick, and the agent's answer to a gate
    // can land in that very instant, silently downgrading "resume immediately" to "resume on the
    // next 2s poll".
    //
    // Defence: keep the SYNCHRONOUS pre-arm stat above as our own baseline — it happens-before
    // fs.watchFile, so nothing that arrives afterwards can hide from both — and re-stat against it,
    // immediately and again after one and two poll intervals. statSync runs inline on this thread,
    // so the re-stats still work when the threadpool is saturated (which is exactly when libuv's
    // baseline loses the race). The immediate re-stat catches an append slipped between the pre-arm
    // stat and arming; the delayed ones catch the common case of an append made just after arming.
    const entry = {
      pollIntervalMs,
      baseline: { size: preArm.size, mtimeMs: preArm.mtimeMs },
      recheckTimers: [],
    };
    const statWatcher = fs.watchFile(key, { interval: pollIntervalMs }, (curr) => {
      noteObservedStat(key, curr);
    });
    // Don't let the StatWatcher keep the process alive on its own. Production's event loop is
    // held by the HTTP server, so this changes nothing live — but if a test (or crash path)
    // skips close()/unwatch, the leaked watcher no longer prevents the process from exiting.
    if (statWatcher && typeof statWatcher.unref === 'function') statWatcher.unref();
    watchers.set(key, entry);

    recheck(key);
    for (const delay of [pollIntervalMs, pollIntervalMs * 2]) {
      const timer = setTimeout(() => recheck(key), delay);
      if (typeof timer.unref === 'function') timer.unref();
      entry.recheckTimers.push(timer);
    }
  }

  function sync(state) {
    const wanted = collectPausedTranscriptPaths(state);
    for (const filePath of wanted) {
      watch(filePath);
    }
    for (const filePath of watchers.keys()) {
      if (!wanted.has(filePath)) unwatch(filePath);
    }
  }

  function close() {
    for (const filePath of [...watchers.keys()]) unwatch(filePath);
  }

  return { sync, close, collectPausedTranscriptPaths, pausedTranscriptPath, isPausedNeedsInputTask };
}

module.exports = {
  createPausedTranscriptWatcher,
  collectPausedTranscriptPaths,
  pausedTranscriptPath,
  isPausedNeedsInputTask,
  DEFAULT_DEBOUNCE_MS,
  DEFAULT_POLL_INTERVAL_MS,
};
