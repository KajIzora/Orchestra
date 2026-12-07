'use strict';

const { spawn } = require('node:child_process');

// The native helper is launched by the packaged Orchestra backend. It writes
// only diagnostic status and completed local-start identities to this pipe.
function startDesktopCoworkObserver({ executable, onObservation }) {
  if (process.platform !== 'darwin' || !executable) return { close() {} };
  const child = spawn(executable, [], { stdio: ['ignore', 'pipe', 'ignore'] });
  let buffer = '';
  let closed = false;
  const unavailable = () => {
    if (!closed) onObservation({ status: 'observer_unavailable' });
  };
  child.on('error', unavailable);
  child.on('close', unavailable);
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
  return { close() {
    closed = true;
    child.kill();
  } };
}

module.exports = { startDesktopCoworkObserver };
