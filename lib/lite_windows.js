'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execFileAsync = promisify(execFile);
const ROOT = path.resolve(__dirname, '..');

function normalizeWindowTarget(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('Choose a desktop window.');
  const window_id = typeof raw.window_id === 'string' ? raw.window_id.trim() : '';
  const window_session = typeof raw.window_session === 'string' ? raw.window_session.trim() : '';
  if (!/^\d{1,20}$/.test(window_id) || !/^[a-zA-Z0-9-]{1,100}$/.test(window_session)) {
    throw new Error('Choose a window from the desktop window list.');
  }
  const app_id = typeof raw.app_id === 'string' ? raw.app_id.trim() : '';
  const window_title = typeof raw.window_title === 'string' ? raw.window_title.trim() : '';
  if (app_id.length > 1000 || window_title.length > 2000) throw new Error('Desktop window details are too long.');
  return { window_id, window_session, app_id, window_title };
}

function shellQuote(value) { return `'${String(value).replace(/'/g, `'\\''`)}'`; }

function windowFocusCommandPrefix(root = ROOT) {
  return `${shellQuote(process.execPath)} ${shellQuote(path.join(root, 'scripts/lite-window-focus.js'))}`;
}

function buildDesktopWindowCommand(raw) {
  const target = normalizeWindowTarget(raw);
  const payload = Buffer.from(JSON.stringify(target)).toString('base64url');
  return `${windowFocusCommandPrefix()} --target ${payload}`;
}

function decodeWindowTarget(encoded) {
  if (typeof encoded !== 'string' || encoded.length > 16000 || !/^[A-Za-z0-9_-]+$/.test(encoded)) {
    throw new Error('Invalid desktop window target.');
  }
  try { return normalizeWindowTarget(JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))); }
  catch { throw new Error('Invalid desktop window target.'); }
}

async function callWindowBridge(args, { exec = execFileAsync, env = process.env } = {}) {
  try {
    const { stdout } = await exec('python3', [path.join(ROOT, 'scripts/lite-windows.py'), ...args], {
      env, timeout: 4500, maxBuffer: 2 * 1024 * 1024,
    });
    const result = JSON.parse(stdout);
    if (!result || typeof result.ok !== 'boolean') throw new Error('Invalid window connector response.');
    return result;
  } catch (err) {
    return { ok: false, available: false, error: err.code === 'ENOENT'
      ? 'Desktop window focus requires Python 3 and its Gio bindings.'
      : 'Could not reach the GNOME window connector. Refresh the list and try again.' };
  }
}

// Picker order: windows on the workspace the user is currently on come first,
// then ChatGPT, Claude, Terminal. Ranking reads app identity only — a shell
// whose title mentions Claude is still a terminal.
const APP_ORDER = [/chatgpt|openai/i, /claude|anthropic/i, /terminal|konsole|ptyxis|kitty|alacritty/i];

function appRank(window) {
  const rank = APP_ORDER.findIndex((pattern) => pattern.test(`${window.app_id} ${window.app_name}`));
  return rank === -1 ? APP_ORDER.length : rank;
}

// The focused window is on the current workspace. With nothing focused, order
// by app alone rather than guessing which workspace the user is looking at.
function orderDesktopWindows(windows) {
  const current = windows.find((w) => w.focused)?.workspace ?? null;
  const elsewhere = (w) => (current !== null && w.workspace === current ? 0 : 1);
  return windows.sort((a, b) => elsewhere(a) - elsewhere(b) || appRank(a) - appRank(b));
}

async function listDesktopWindows(options = {}) {
  const result = await callWindowBridge(['list'], options);
  if (!result.ok) return result;
  if (typeof result.session !== 'string' || !Array.isArray(result.windows)) {
    return { ok: false, available: false, error: 'Invalid desktop window list.' };
  }
  try {
    const windows = result.windows.slice(0, 1000).map((w) => {
      const target = normalizeWindowTarget({ window_id: w.id, window_session: result.session, app_id: w.app_id, window_title: w.title });
      return {
        id: target.window_id, session: target.window_session, app_id: target.app_id, title: target.window_title,
        app_name: typeof w.app_name === 'string' ? w.app_name.slice(0, 1000) : target.app_id,
        workspace: Number.isInteger(w.workspace) && w.workspace >= 0 ? w.workspace + 1 : null,
        focused: w.focused === true, minimized: w.minimized === true,
      };
    });
    return { ok: true, available: true, backend: 'gnome-extension', session: result.session, windows: orderDesktopWindows(windows),
      connector_version: Number.isInteger(result.connector_version) ? result.connector_version : null };
  } catch {
    return { ok: false, available: false, error: 'The GNOME window connector returned invalid window details.' };
  }
}

async function focusDesktopWindow(target, options = {}) {
  const normalized = normalizeWindowTarget(target);
  // Titles are display-only snapshots. Activation uses the exact session + ID,
  // never a fuzzy title match, stale numeric ID, or an application launch.
  return callWindowBridge(['focus', normalized.window_session, normalized.window_id], options);
}

// A Claude Code or Codex CLI chat with no terminal window left: focus reopens
// it in a new terminal with the CLI's own resume, in the folder it ran in.
const RESUME_ARGS = { claude: (id) => ['--resume', id], codex: (id) => ['resume', id] };

function normalizeCliChat(raw) {
  const provider = raw?.provider;
  const session_id = typeof raw?.session_id === 'string' ? raw.session_id.trim() : '';
  const cwd = typeof raw?.cwd === 'string' ? raw.cwd : '';
  if (!RESUME_ARGS[provider]) throw new Error('Only Claude Code and Codex CLI chats can be reopened.');
  if (!/^[A-Za-z0-9-]{1,100}$/.test(session_id)) throw new Error('Invalid CLI chat ID.');
  if (!path.isAbsolute(cwd) || cwd.length > 4096 || cwd.includes('\0')) throw new Error('Invalid CLI chat folder.');
  return { provider, session_id, cwd };
}

function buildCliChatCommand(raw) {
  const payload = Buffer.from(JSON.stringify(normalizeCliChat(raw))).toString('base64url');
  return `${windowFocusCommandPrefix()} --resume ${payload}`;
}

function decodeCliChat(encoded) {
  if (typeof encoded !== 'string' || encoded.length > 16000 || !/^[A-Za-z0-9_-]+$/.test(encoded)) throw new Error('Invalid CLI chat.');
  try { return normalizeCliChat(JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))); }
  catch { throw new Error('Invalid CLI chat.'); }
}

// The folder a chat ran in, from its own transcript: Claude records `cwd` on
// its entries, Codex in the session_meta payload. The workspace Orchestra
// stored can differ (a chat moved between folders), and Claude resumes a chat
// only from the folder it was started in.
function cliChatCwd(watch) {
  let head = '';
  try {
    const fd = fs.openSync(watch.transcript_path, 'r');
    try {
      const buffer = Buffer.alloc(256 * 1024);
      head = buffer.toString('utf8', 0, fs.readSync(fd, buffer, 0, buffer.length, 0));
    } finally { fs.closeSync(fd); }
  } catch { /* fall back to the stored workspace */ }
  for (const line of head.split('\n')) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    const cwd = entry?.cwd || entry?.payload?.cwd;
    if (typeof cwd === 'string' && path.isAbsolute(cwd)) return isDirectory(cwd) ? cwd : null;
  }
  return isDirectory(watch.workspace_path) ? watch.workspace_path : null;
}

function isDirectory(dir) {
  try { return typeof dir === 'string' && path.isAbsolute(dir) && fs.statSync(dir).isDirectory(); } catch { return false; }
}

// A process already running this chat: a second one would write the same
// conversation. Claude Code registers live sessions in ~/.claude/sessions;
// Codex keeps the chat's rollout file open while it runs.
function cliChatProcess({ provider, session_id }, { home = os.homedir(), proc = '/proc' } = {}) {
  const alive = (pid) => Number.isInteger(pid) && pid > 0 && fs.existsSync(path.join(proc, String(pid)));
  if (provider === 'claude') {
    let names = [];
    try { names = fs.readdirSync(path.join(home, '.claude', 'sessions')); } catch { return null; }
    for (const name of names) {
      if (!/^\d+\.json$/.test(name)) continue;
      try {
        const session = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'sessions', name), 'utf8'));
        if (session?.sessionId === session_id && alive(session.pid)) return session.pid;
      } catch { /* a session file being rewritten */ }
    }
    return null;
  }
  let pids = [];
  try { pids = fs.readdirSync(proc).filter((name) => /^\d+$/.test(name)); } catch { return null; }
  for (const pid of pids) {
    try {
      const command = fs.readFileSync(path.join(proc, pid, 'cmdline'), 'utf8').split('\0');
      if (!/(^|\/)codex$/.test(command[0] || '') || command.includes('app-server')) continue;
      if (command.includes(session_id)) return Number(pid);
      for (const fd of fs.readdirSync(path.join(proc, pid, 'fd'))) {
        if (fs.readlinkSync(path.join(proc, pid, 'fd', fd)).includes(session_id)) return Number(pid);
      }
    } catch { /* gone, or not ours to read */ }
  }
  return null;
}

// Both CLIs install to ~/.local/bin, which a desktop-started Orchestra may lack.
function findExecutable(name, searchPath = require('./focus').buildLaunchPath()) {
  for (const dir of [...searchPath.split(':'), path.join(os.homedir(), '.local', 'bin')]) {
    const file = path.join(dir, name);
    try { fs.accessSync(file, fs.constants.X_OK); return file; } catch { /* next */ }
  }
  return null;
}

async function resumeCliChat(raw, { exec = execFileAsync, running = cliChatProcess, find = findExecutable } = {}) {
  const chat = normalizeCliChat(raw);
  const name = chat.provider === 'claude' ? 'Claude Code' : 'Codex';
  const pid = running(chat);
  if (pid) return { ok: false, error: `This ${name} chat is already open (process ${pid}), but Orchestra could not find its terminal window.` };
  if (!isDirectory(chat.cwd)) return { ok: false, error: `The chat's folder ${chat.cwd} no longer exists.` };
  const cli = find(chat.provider);
  if (!cli) return { ok: false, error: `The ${chat.provider} command was not found.` };
  // The new terminal inherits this environment. An Orchestra started from an
  // agent shell can carry NO_COLOR=1/TERM=dumb, which would turn the CLI's
  // colours off, and one started from a terminal tab carries that tab's
  // GNOME_TERMINAL_SCREEN: once the tab closes, gnome-terminal refuses to open
  // ("Failed to get screen"). Drop them and let the terminal set its own. An
  // agent's Claude Code session markers would make the resumed chat a child
  // session with transcript saving off.
  const env = { ...process.env };
  for (const key of ['NO_COLOR', 'FORCE_COLOR', 'COLORTERM', 'TERM', 'GNOME_TERMINAL_SCREEN', 'GNOME_TERMINAL_SERVICE',
    'CLAUDECODE', 'CLAUDE_PID', 'CLAUDE_EFFORT', 'AI_AGENT']) delete env[key];
  for (const key of Object.keys(env)) if (key.startsWith('CLAUDE_CODE_')) delete env[key];
  // gnome-terminal hands the window to its server and returns at once.
  await exec('gnome-terminal', [`--working-directory=${chat.cwd}`, '--', cli, ...RESUME_ARGS[chat.provider](chat.session_id)], { timeout: 4500, env });
  return { ok: true };
}

module.exports = { normalizeWindowTarget, windowFocusCommandPrefix, buildDesktopWindowCommand, decodeWindowTarget, listDesktopWindows, focusDesktopWindow,
  normalizeCliChat, buildCliChatCommand, decodeCliChat, cliChatCwd, cliChatProcess, resumeCliChat };
