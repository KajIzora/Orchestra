'use strict';

const { spawn } = require('node:child_process');
const { onBackendExit } = require('./backend_exit_hooks');

// The native helper is launched by the packaged Orchestra backend. It writes
// only diagnostic status and completed local-start identities to this pipe.
// It runs until it is stopped: by close(), and by every way out of the
// backend that runs its code (lib/backend_exit_hooks.js), the file-access
// guard's restart included. A backend that ends without running any code
// (killed, crashed) leaves the helper to notice that and exit by itself
// (scripts/claude-desktop-cowork-origin.swift, exitWhenParentEnds).
function startDesktopCoworkObserver({ executable, onObservation }) {
  if (process.platform !== 'darwin' || !executable) return { close() {} };
  const child = spawn(executable, [], { stdio: ['ignore', 'pipe', 'ignore'] });
  let buffer = '';
  let closed = false;
  const unavailable = () => {
    if (!closed) onObservation({ status: 'observer_unavailable' });
  };
  // child.kill() is a single kill(2): safe on the guard's way out, when the worker threads may be stuck.
  const close = () => {
    if (closed) return;
    closed = true;
    forgetExit();
    child.kill();
  };
  const forgetExit = onBackendExit(close);
  child.on('error', unavailable);
  child.on('close', unavailable);
  child.on('close', forgetExit); // the helper has ended: nothing left to stop
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    if (closed) return;
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line.length > 512) continue;
      let observation;
      try {
        observation = JSON.parse(line);
      } catch {
        continue;
      }
      onObservation(observation);
    }
    if (buffer.length > 512) buffer = '';
  });
  return { close };
}

module.exports = { startDesktopCoworkObserver };
