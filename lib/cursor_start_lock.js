'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const WAIT_MS = 30_000;
const POLL_MS = 100;

function cursorStartLockPath(env = process.env) {
  return path.join(env.HOME || os.homedir(), '.cache', 'orchestra', 'cursor-agent-start.lock');
}

// Shares the mkdir/owner protocol with the SSH shell and Expect. A lock with an
// unknown, stale, or reused owner is never removed based on age or a PID guess.
async function acquireCursorStartLock({ env = process.env, lockPath = cursorStartLockPath(env),
  waitMs = WAIT_MS, now = Date.now, pause = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  if (typeof waitMs !== 'number' || Number.isNaN(waitMs)) {
    throw new Error('Invalid Cursor startup lock wait');
  }
  const deadline = now() + Math.max(0, Math.min(WAIT_MS, waitMs));
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  const owner = randomUUID();
  while (true) {
    try {
      fs.mkdirSync(lockPath, { mode: 0o700 });
      try { fs.writeFileSync(path.join(lockPath, 'owner'), `${owner}\n`, { flag: 'wx', mode: 0o600 }); }
      catch (err) {
        try { fs.rmdirSync(lockPath); } catch { /* uncertain ownership: leave it */ }
        throw err;
      }
      let released = false;
      return { lockPath, owner, release() {
        if (released) return true;
        try {
          if (fs.readFileSync(path.join(lockPath, 'owner'), 'utf8').trim() !== owner) return false;
          fs.unlinkSync(path.join(lockPath, 'owner'));
          fs.rmdirSync(lockPath);
          released = true;
          return true;
        } catch { return false; }
      } };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      if (now() >= deadline) throw new Error('ORCHESTRA_CURSOR_START_LOCK_TIMEOUT');
      await pause(Math.min(POLL_MS, Math.max(1, deadline - now())));
    }
  }
}

module.exports = { acquireCursorStartLock, cursorStartLockPath, WAIT_MS };
