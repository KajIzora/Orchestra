'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const execFileAsync = promisify(execFile);

function hostArgs(options) {
  return [path.join(options.root, 'scripts/lite-tray.py'), '--port', String(options.port), '--source-root', options.root];
}

async function probeTrayHost(options, { exec = execFileAsync } = {}) {
  try {
    const { stdout } = await exec('python3', [...hostArgs(options), '--check'], {
      env: options.env, cwd: options.root, timeout: 10000, maxBuffer: 65536,
    });
    const result = JSON.parse(stdout.trim());
    if (!result.ok) return { ...result, ok: false, error: result.error || 'The desktop has no supported tray host.' };
    return result;
  } catch (err) {
    let message;
    try { message = JSON.parse(err.stdout || '{}').error; } catch { /* plain diagnostic */ }
    return { ok: false, error: message || (err.code === 'ENOENT' ? 'python3 is unavailable.' : err.message) };
  }
}

async function ensureLiteTray(options, { probe = probeTrayHost, spawnImpl = spawn, timeoutMs = 10000, panelOnly = false } = {}) {
  if (options.env?.ORCHESTRA_LITE_TRAY === '0') return { ok: true, skipped: true };
  if (process.platform !== 'linux') return { ok: true, skipped: true };
  const available = await probe(options);
  const canUsePanel = (state) => panelOnly && state.dependencies && state.display && state.running && ['legacy', 'sni'].includes(state.mode);
  const isReady = (state) => canUsePanel(state) || (state.ok && state.running && state.registered !== false && (!state.mode || state.ready !== false));
  if (isReady(available)) return { ...available, ok: true, created: false };
  if (!available.ok && !(panelOnly && available.dependencies && available.display)) return { ...available, created: false };
  fs.mkdirSync(options.dataDir, { recursive: true, mode: 0o700 });
  const logPath = path.join(options.dataDir, 'lite-tray.log');
  let child;
  let spawnError;
  if (!available.running) {
    const fd = fs.openSync(logPath, 'a', 0o600);
    try {
      child = spawnImpl('python3', hostArgs(options), {
        cwd: options.root, env: { ...options.env, ORCHESTRA_NODE_BIN: process.execPath },
        detached: true, stdio: ['ignore', fd, fd],
      });
      child.once('error', (err) => { spawnError = err; });
      child.unref();
    } finally { fs.closeSync(fd); }
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (spawnError) return { ok: false, error: spawnError.message, logPath };
    const status = await probe(options);
    if (isReady(status)) return { ...status, ok: true, created: !!child, logPath };
    if (child?.exitCode != null && child.exitCode !== 0) break;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  // Only terminate the process we just spawned. Never touch an existing host or backend.
  if (child && child.exitCode == null && child.signalCode == null) child.kill('SIGTERM');
  return { ok: false, error: `The menu-bar helper did not become ready. See ${logPath}`, logPath };
}

async function controlLiteTray(options, action, { exec = execFileAsync } = {}) {
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
    throw new Error('Invalid Orchestra Lite port.');
  }
  try {
    await exec('gdbus', ['call', '--session', '--dest', `org.orchestra.LiteTray.p${options.port}`,
      '--object-path', '/StatusNotifierItem', '--method', `org.orchestra.LiteTray.${action}`], {
      cwd: options.root, env: options.env, timeout: 5000, maxBuffer: 65536,
    });
    return { ok: true };
  } catch {
    return { ok: false, error: 'The menu bar action failed. Restart its helper and try again.' };
  }
}

function showLiteTray(options, dependencies) { return controlLiteTray(options, 'Show', dependencies); }
function toggleLiteTray(options, dependencies) { return controlLiteTray(options, 'Toggle', dependencies); }

module.exports = { hostArgs, probeTrayHost, ensureLiteTray, showLiteTray, toggleLiteTray };
