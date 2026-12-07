'use strict';

// Megalist O45. When the backend this app started stops being able to read and save files, it saves the
// board, records what happened, keeps evidence of the stop (lib/file_access_evidence.js: 5 s at most, and
// a backstop ends the backend 3 s after that should the capture hang) and ends itself: by the signal
// FILE_ACCESS_STOPPED_SIGNAL, or the exit code FILE_ACCESS_STOPPED_EXIT_CODE when the signal could not end
// it (lib/file_access_watchdog.js). The app then starts a fresh backend, at most once a minute and three
// times in ten minutes; when the third fresh one loses access too, it stops and says so. Any other exit, and
// every exit while the app is quitting, is left alone as before.

const path = require('path');
const { FILE_ACCESS_STOPPED_SIGNAL, FILE_ACCESS_STOPPED_EXIT_CODE } = require(path.join(__dirname, '..', 'lib', 'file_access_watchdog.js'));

const MIN_GAP_MS = 60_000;
const WINDOW_MS = 10 * 60_000;
const MAX_IN_WINDOW = 3;

function isFileAccessStop(exitCode, signal) {
  return signal === FILE_ACCESS_STOPPED_SIGNAL || exitCode === FILE_ACCESS_STOPPED_EXIT_CODE;
}

/**
 * What to do when the backend exits.
 *   nowMs, respawnedAtMs: now, and when this app started a fresh backend before (any order), on a clock
 *   that never runs backwards (main.cjs uses performance.now()). The wait is never longer than the
 *   minute, whatever the times say, so a clock set back cannot hold a restart up.
 * Returns { action: 'none' } | { action: 'respawn', delayMs } | { action: 'give-up' }.
 */
function decideBackendRespawn({ exitCode, signal, quitting, nowMs, respawnedAtMs = [] }) {
  if (quitting) return { action: 'none', reason: 'quitting' };
  if (!isFileAccessStop(exitCode, signal)) return { action: 'none', reason: 'other-exit' };
  const recent = respawnedAtMs.filter(at => nowMs - at < WINDOW_MS);
  if (recent.length >= MAX_IN_WINDOW) return { action: 'give-up', reason: 'too-often' };
  const last = recent.length ? Math.max(...recent) : null;
  return { action: 'respawn', delayMs: last === null ? 0 : Math.min(MIN_GAP_MS, Math.max(0, last + MIN_GAP_MS - nowMs)) };
}

module.exports = { MIN_GAP_MS, WINDOW_MS, MAX_IN_WINDOW, isFileAccessStop, decideBackendRespawn };
