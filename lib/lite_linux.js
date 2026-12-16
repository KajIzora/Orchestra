'use strict';

// The Lite shell uses the upstream server and UI. No Electron, macOS automation,
// or separate copy of the app is required on Linux.
const fs = require('node:fs');
const fsp = fs.promises;
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { expandHome } = require('./data_dir');

const DEFAULT_LITE_PORT = 47825;
const DEFAULT_ROOT = path.resolve(__dirname, '..');

function liteOptions({ env = process.env, root = DEFAULT_ROOT } = {}) {
  const value = String(env.PORT || DEFAULT_LITE_PORT);
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535.');
  }
  const dataDir = path.resolve(expandHome(env.ORCHESTRA_DATA_DIR || path.join(os.homedir(), '.orchestra', 'lite')));
  return {
    port: Number(value),
    root: fs.realpathSync(root),
    dataDir,
    url: `http://127.0.0.1:${Number(value)}`,
    env: { ...env, HOST: '127.0.0.1', PORT: value, ORCHESTRA_LITE: '1', ORCHESTRA_DATA_DIR: dataDir },
  };
}

function identityMatches(identity, options) {
  return identity?.app === 'orchestra-lite'
    && identity.protocol === 1
    && Number.isInteger(identity.pid) && identity.pid > 0
    && identity.data_dir === options.dataDir
    && identity.source_dir === options.root;
}

// Refuse an occupied port unless the responding server identifies this exact
// installation and data directory. Never silently open an old or unrelated app.
function probeLiteServer(options, { timeoutMs = 750 } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let deadlineTimer;
    const fail = (detail) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      reject(new Error(`Port ${options.port} is occupied by another app or Orchestra installation (${detail}). Close that instance first, or choose a different PORT.`));
    };
    const request = http.get(`${options.url}/api/lite/status`, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        body += chunk;
        if (body.length > 8192) {
          fail('invalid identity response');
          request.destroy();
        }
      });
      response.on('error', () => fail('incomplete identity response'));
      response.on('end', () => {
        if (settled) return;
        let identity;
        try { identity = JSON.parse(body); } catch { /* Not an Orchestra identity. */ }
        if (response.statusCode !== 200 || !identityMatches(identity, options)) {
          fail('identity does not match');
          return;
        }
        settled = true;
        clearTimeout(deadlineTimer);
        resolve(identity);
      });
    });
    // A total deadline also bounds servers that trickle an unfinished response.
    deadlineTimer = setTimeout(() => {
      fail('identity request timed out');
      request.destroy();
    }, timeoutMs);
    request.on('error', (error) => {
      if (settled) return;
      if (error.code === 'ECONNREFUSED') {
        settled = true;
        clearTimeout(deadlineTimer);
        resolve(null);
      } else fail(error.code || error.message);
    });
  });
}

function pidIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Serialize starts so two desktop clicks cannot initialize two backends or
// race while writing the same data.json. Only the short startup is locked.
async function acquireStartupLock(dataDir, { timeoutMs = 35000 } = {}) {
  await fsp.mkdir(dataDir, { recursive: true, mode: 0o700 });
  const lockPath = path.join(dataDir, 'lite-start.lock');
  const owner = { pid: process.pid, token: randomUUID() };
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      // Synchronous open/write closes the empty-file gap between JS turns.
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try { fs.writeFileSync(fd, JSON.stringify(owner)); } finally { fs.closeSync(fd); }
      return async () => {
        try {
          const current = JSON.parse(await fsp.readFile(lockPath, 'utf8'));
          if (current.token === owner.token) await fsp.unlink(lockPath);
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    try {
      const raw = await fsp.readFile(lockPath, 'utf8');
      const current = JSON.parse(raw);
      if (Number.isInteger(current.pid) && !pidIsAlive(current.pid)) {
        // A separate exclusive recovery guard prevents two waiters from both
        // clearing a dead lock, with the slower waiter deleting a new owner's
        // replacement. A crashed recovery leaves an explicit error, not an
        // unsafe guess about ownership.
        const recoveryPath = `${lockPath}.recovery`;
        let recoveryFd;
        try {
          recoveryFd = fs.openSync(recoveryPath, 'wx', 0o600);
          if (fs.readFileSync(lockPath, 'utf8') === raw) fs.unlinkSync(lockPath);
        } catch (error) {
          if (!['EEXIST', 'ENOENT'].includes(error.code)) throw error;
        } finally {
          if (recoveryFd !== undefined) {
            fs.closeSync(recoveryFd);
            fs.unlinkSync(recoveryPath);
          }
        }
        if (Date.now() >= deadline) throw new Error(`Cannot recover the stale Lite startup lock: ${lockPath}`);
        await delay(100);
        continue;
      }
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      if (!(error instanceof SyntaxError)) throw error;
    }
    if (Date.now() >= deadline) throw new Error(`Another Lite launch is still starting, or its lock is unreadable: ${lockPath}`);
    await delay(100);
  }
}

async function ensureLiteServer({ detached = false, startupTimeoutMs = 30000, spawnImpl = spawn, ...config } = {}) {
  const options = liteOptions(config);
  const release = await acquireStartupLock(options.dataDir, { timeoutMs: startupTimeoutMs + 5000 });
  let child;
  try {
    const existing = await probeLiteServer(options);
    if (existing) return { ...options, identity: existing, created: false, child: null };

    const logPath = path.join(options.dataDir, 'lite-server.log');
    const logFd = detached ? fs.openSync(logPath, 'a', 0o600) : null;
    try {
      child = spawnImpl(process.execPath, [path.join(options.root, 'server.js')], {
        cwd: options.root,
        env: options.env,
        detached,
        stdio: detached ? ['ignore', logFd, logFd] : 'inherit',
      });
    } finally { if (logFd !== null) fs.closeSync(logFd); }
    let startError = null;
    let exited = false;
    child.once('error', (error) => { startError = error; });
    child.once('exit', (code, signal) => {
      exited = true;
      startError ||= new Error(`Server exited ${signal || code}.`);
    });
    const deadline = Date.now() + startupTimeoutMs;
    while (Date.now() < deadline) {
      if (startError) throw startError;
      // The server it just started can be too busy loading to answer within the probe's deadline.
      // That is a slow start, not another app on the port: ask again until the startup deadline.
      const identity = await probeLiteServer(options).catch((error) => {
        if (!exited && /identity request timed out/.test(error.message)) return null;
        throw error;
      });
      if (identity) {
        if (identity.pid !== child.pid) throw new Error('Another server took the Lite port during startup.');
        if (exited) throw startError;
        if (detached) child.unref();
        return { ...options, identity, created: true, child, logPath };
      }
      await delay(100);
    }
    throw new Error(`Lite did not start within ${startupTimeoutMs / 1000} seconds. ${detached ? `Check ${logPath}.` : 'Check the server output above.'}`);
  } catch (error) {
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    if (detached && child) error.message += ` See ${path.join(options.dataDir, 'lite-server.log')}.`;
    throw error;
  } finally {
    await release();
  }
}

function desktopCandidates(url, platform = process.platform) {
  // Chrome reuses its default-profile process, so --class also reclassifies
  // ordinary browser windows as Orchestra in GNOME.
  // Chrome stores zoom per host, ignoring the port; see registerLiteRoutes.
  url = url.replace('//127.0.0.1:', '//orchestra.localhost:');
  if (platform === 'linux') return [
    ['google-chrome', [`--app=${url}`]],
    ['google-chrome-stable', [`--app=${url}`]],
    ['chromium', [`--app=${url}`]],
    ['chromium-browser', [`--app=${url}`]],
    ['xdg-open', [url]],
  ];
  if (platform === 'darwin') return [['open', ['-a', 'Google Chrome', '--args', `--app=${url}`]], ['open', [url]]];
  return [['cmd', ['/c', 'start', '', url]]];
}

async function openLiteDesktop(url, { spawnImpl = spawn, platform = process.platform, settleMs = 1000 } = {}) {
  for (const [command, args] of desktopCandidates(url, platform)) {
    const opened = await new Promise((resolve) => {
      let child;
      try { child = spawnImpl(command, args, { detached: true, stdio: 'ignore' }); }
      catch { resolve(false); return; }
      let timer;
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (ok) child.unref();
        resolve(ok);
      };
      child.once('error', () => finish(false));
      child.once('exit', (code) => finish(code === 0));
      // Chrome can either hand off to an existing browser or remain running.
      timer = setTimeout(() => finish(true), settleMs);
    });
    if (opened) return true;
  }
  return false;
}

function shellQuote(value) { return `'${String(value).replace(/'/g, `'\\''`)}'`; }

function buildLinuxAppFileCommand(app, targetPath) {
  const target = typeof targetPath === 'string' ? targetPath.trim() : '';
  const appName = String(app || '').trim();
  if (path.isAbsolute(target)) return `xdg-open ${shellQuote(target)}`;
  if (target.startsWith('~/')) return `xdg-open "$HOME"/${shellQuote(target.slice(2))}`;
  if (/^https?:\/\//i.test(target)) {
    try { new URL(target); }
    catch { throw new Error('The web launch target must be a valid HTTP or HTTPS URL.'); }
    return `xdg-open ${shellQuote(target)}`;
  }
  if (!target && /^(claude|claude desktop|claude-desktop)$/i.test(appName)) return 'claude-desktop';
  throw new Error('Choose an absolute file path or provide a Linux shell launch command.');
}

// Convert structured launch targets, not arbitrary shell syntax. A terminal's
// tty does not identify its GUI window on Linux; never launch a new CLI session
// and present that as focusing the existing one. (A cli_chat target reopens the
// same chat with the CLI's resume, and only when no process is running it.)
function portableFocusCommands(project, task = null) {
  const entity = task || project || {};
  const items = task ? entity.focus_items : entity.workspace_items;
  const legacy = task ? entity.focus_commands : entity.workspace_commands;
  const commands = [];
  const unsupported = [];
  let primaryCommands = [];
  if (!Array.isArray(items) || items.length === 0) {
    for (const command of Array.isArray(legacy) ? legacy : []) {
      if (typeof command !== 'string' || !command.trim()) continue;
      if (/\bosascript\b|(^|[;&|\s])open\s/.test(command)) unsupported.push('This saved focus command requires macOS. Configure a Linux shell command or file target.');
      else commands.push(command);
    }
    return { commands, unsupported };
  }
  for (const item of items) {
    const startIndex = commands.length;
    if (item.type === 'shell') {
      if (typeof item.command === 'string' && item.command.trim()) {
        if (/\bosascript\b/.test(item.command)) unsupported.push('This saved shell command requires macOS.');
        else commands.push(item.command.trim());
      }
    } else if (item.type === 'app_file') {
      try { commands.push(buildLinuxAppFileCommand(item.app, item.target_path)); }
      catch (error) { unsupported.push(error.message); }
    } else if (item.type === 'desktop_window') {
      try { commands.push(require('./lite_windows').buildDesktopWindowCommand(item)); }
      catch (error) { unsupported.push(error.message); }
    } else if (item.type === 'cli_chat') {
      try { commands.push(require('./lite_windows').buildCliChatCommand(item)); }
      catch (error) { unsupported.push(error.message); }
    } else if (item.type === 'chrome_page') {
      try {
        const url = new URL(item.url);
        if (!['http:', 'https:'].includes(url.protocol)) throw new Error('unsupported URL');
        commands.push(`xdg-open ${shellQuote(url.href)}`);
      } catch { unsupported.push('The web launch target must be an HTTP or HTTPS URL.'); }
    } else if (item.type === 'obsidian_note' && item.vault && item.note_path) {
      commands.push(`xdg-open ${shellQuote(`obsidian://open?vault=${encodeURIComponent(item.vault)}&file=${encodeURIComponent(item.note_path)}`)}`);
    } else {
      unsupported.push('This launch target is not onboarded on Linux. Use a file target or an explicit shell command.');
    }
    if (item.is_primary) primaryCommands = commands.slice(startIndex);
  }
  commands.push(...primaryCommands);
  return { commands, unsupported };
}

module.exports = { DEFAULT_LITE_PORT, liteOptions, identityMatches, probeLiteServer, acquireStartupLock, ensureLiteServer, desktopCandidates, openLiteDesktop, buildLinuxAppFileCommand, portableFocusCommands };
