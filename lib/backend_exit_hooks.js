'use strict';

/*
 * What the backend stops on its way out, on every way out that runs its code.
 *
 * The backend starts helper processes that run until they are stopped, such as the Desktop Cowork origin
 * observer (lib/claude_desktop_cowork_observer.js). A helper still running when the backend has ended keeps
 * running with launchd as its parent, for good, and the desktop app starts a fresh backend with a fresh
 * helper beside it: on the installed board each restart by the file-access guard (Megalist O45) left one
 * such orphan.
 * So each way out runs these hooks first:
 *   - server.js, as its shutdown starts (SIGTERM, SIGINT, SIGHUP): the desktop app follows its SIGTERM with
 *     SIGKILL 1.5 s later, which runs nothing, and the shutdown's drains can take longer than that;
 *   - any process.exit(), and an uncaught exception (the 'exit' event);
 *   - the file-access guard, right before it ends the backend by its restart signal, which runs no 'exit'
 *     listener (lib/file_access_watchdog.js).
 * A backend killed outright (SIGKILL, a crash) runs no code at all; a helper notices that itself
 * (scripts/claude-desktop-cowork-origin.swift, exitWhenParentEnds).
 *
 * A hook must be synchronous and must not wait on the worker threads: the guard runs the hooks when those
 * threads may have stopped taking work. child.kill() is one system call and is fine; fs.promises is not.
 * Each hook runs once.
 */

const hooks = new Set();
let exitListening = false;

/** Runs `stop` on the backend's way out. Returns a function that takes it back (for a helper that ended anyway). */
function onBackendExit(stop) {
  hooks.add(stop);
  if (!exitListening) {
    exitListening = true;
    process.on('exit', runBackendExitHooks);
  }
  return () => { hooks.delete(stop); };
}

/** Runs every hook not yet run, each once; one that throws does not keep the others from running. */
function runBackendExitHooks() {
  for (const stop of [...hooks]) {
    hooks.delete(stop);
    try { stop(); } catch { /* the backend is on its way out: the other hooks still run */ }
  }
}

module.exports = { onBackendExit, runBackendExitHooks };
