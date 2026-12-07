'use strict';
const { spawnSync } = require('node:child_process');

function processStartToken(pid) {
  const result = spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8' });
  if (result.status !== 0) return null;
  return String(result.stdout || '').trim().replace(/\s+/g, ' ') || null;
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}

function identifyProcess(record) {
  const pid = Number(record?.owner_pid ?? record?.pid);
  if (!Number.isInteger(pid) || pid <= 0) return 'unknown';
  if (!processAlive(pid)) return 'dead';
  const expected = record?.process_start_token ?? record?.os_start_token;
  if (typeof expected !== 'string' || !expected) return 'unknown';
  const observed = processStartToken(pid);
  if (observed === null) return processAlive(pid) ? 'unknown' : 'dead';
  return observed === expected ? 'alive' : 'reused';
}

// Only call for a process group created by this caller with detached:true,
// after interrupting it. Its leader may exit before a TERM-ignoring descendant.
async function finishInterruptedProcessGroup(pgid) {
  if (!Number.isInteger(pgid) || pgid <= 1) throw new Error('Invalid owned process group');
  try { process.kill(-pgid, 'SIGKILL'); }
  catch (error) { if (error.code === 'ESRCH') return; throw error; }
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    try { process.kill(-pgid, 0); }
    catch (error) {
      if (error.code === 'ESRCH') return;
      // A successful group kill can be followed by a transient EPERM probe.
      // Keep that state unknown within the existing bound; only ESRCH proves closure.
      if (error.code !== 'EPERM') throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(`Owned interrupted process group ${pgid} did not close; preserve its writer boundary`);
}

module.exports = { processStartToken, processAlive, identifyProcess, finishInterruptedProcessGroup };
