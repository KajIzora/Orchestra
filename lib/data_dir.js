const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseDotEnv } = require('./env');

/** Legacy default when ORCHESTRA_DATA_DIR is unset. */
const LEGACY_DIR_NAME = '.agent-task-tracker';

/** Where ./start.sh kept its board until 2026-12 (keepPreviousStartBoard below); also the maintainer's dev board. */
const DEV_DIR_NAME = '.orchestra/dev';

/**
 * Where the desktop app an earlier version's install script built kept its board until 2026-12
 * (keepPreviousStartBoard below); also the folder the maintainer's installed app names.
 */
const STABLE_DIR_NAME = '.orchestra/stable';

/**
 * The port that installed app served its board on. (The published ./start.sh served its board on 47823, which is every
 * start's default port anyway.)
 */
const PREVIOUS_APP_PORT = '47824';

function expandHome(value) {
  if (typeof value !== 'string' || !value.trim()) return value;
  const trimmed = value.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/')) return path.join(os.homedir(), trimmed.slice(2));
  return trimmed;
}

/**
 * Resolve Orchestra state directory (data.json, config.json, hook tokens).
 * Override with ORCHESTRA_DATA_DIR (supports ~/…).
 */
function resolveDataDir(env = process.env) {
  const fromEnv = env.ORCHESTRA_DATA_DIR;
  if (typeof fromEnv === 'string' && fromEnv.trim()) {
    return path.resolve(expandHome(fromEnv.trim()));
  }
  return path.join(os.homedir(), LEGACY_DIR_NAME);
}

function configFilePath(env = process.env) {
  return path.join(resolveDataDir(env), 'config.json');
}

function dataFilePath(env = process.env) {
  return path.join(resolveDataDir(env), 'data.json');
}

function hookTokensFilePath(env = process.env) {
  return path.join(resolveDataDir(env), 'hook-tokens.json');
}

function electronDesktopLogPath(env = process.env) {
  return path.join(resolveDataDir(env), 'electron-desktop.log');
}

// ── Keeping an earlier board after an update ──────────────────────────────────────────────────────────────────────
// Until 2026-12 the published ./start.sh (and the auto-start template, which runs it) kept its board in
// ~/.orchestra/dev and served it on port 47823, the desktop app an earlier version's install script built kept its
// board in ~/.orchestra/stable on port 47824, and npm start, node server.js and every other desktop build used the
// default folder above. The public start path now starts one plain server, and a desktop build names no folder, so
// without the rule below an update would show those users an empty board. Nothing here moves, copies or deletes data:
// it only chooses which folder to open.
//
// The maintainer's own copy names its folder on every start (its start scripts' profiles, the installed app's build),
// so the rule is off there. Its reserved dev port's lifecycle module marks that copy: the public export leaves the
// module out, and server.js loads it only when it is present.
function hasMaintainerWorkflow(libDir = __dirname) {
  return fs.existsSync(path.join(libDir, 'dev_instance_lifecycle.js'));
}

const isSet = (value) => typeof value === 'string' && value.trim() !== '';

function dotEnvValues(file) {
  if (!file) return {};
  try {
    return parseDotEnv(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

/**
 * Whether a folder holds a board: a data.json that reads as a board with at least one project (a task always sits in a
 * project). An empty board, like the one a first start writes, a file that does not parse and an empty file do not
 * count, so the rule never opens such a folder (and the server never sets such a file aside there).
 */
function holdsBoard(dir) {
  try {
    const board = JSON.parse(fs.readFileSync(path.join(dir, 'data.json'), 'utf8'));
    return Boolean(board) && Array.isArray(board.projects) && board.projects.length > 0;
  } catch {
    return false;
  }
}

function boardSavedAtMs(dir) {
  try {
    return fs.statSync(path.join(dir, 'data.json')).mtimeMs;
  } catch {
    return 0;
  }
}

// ── Another server on the same board ──────────────────────────────────────────────────────────────────────────────
// A server writes its process number and port to config.json in the folder it opens (server.js main()) and leaves the
// file there when it stops. Two servers on one folder each keep their own copy of the board and save it over the
// other's, so the changes made through one of them are lost. A public start therefore never starts a second server on
// a board (boardInUseRefusal), and never opens another folder in its place: it says where the board is running.

// A command run in the C locale, so what it prints reads the same whatever language the Mac uses.
function runInCLocale(command, args) {
  const { spawnSync } = require('child_process');
  return spawnSync(command, args, { encoding: 'utf8', timeout: 5000, env: { ...process.env, LC_ALL: 'C' } });
}

// Whether process `pid` listens on TCP `port`, as lsof sees it; without a working lsof, whether it runs a server.js.
function listensOn(pid, port) {
  for (const lsof of ['/usr/sbin/lsof', '/usr/bin/lsof']) {
    if (!fs.existsSync(lsof)) continue;
    const run = runInCLocale(lsof, ['-nP', '-a', '-p', String(pid), `-iTCP:${port}`, '-sTCP:LISTEN', '-t']);
    if (run.error) break;
    return String(run.stdout).split('\n').some((line) => Number(line.trim()) === pid);
  }
  const ps = runInCLocale('ps', ['-ww', '-p', String(pid), '-o', 'command=']);
  return !ps.error && /(?:^|[\s/])server\.js$/.test(String(ps.stdout || '').trim());
}

// When process `pid` started, in milliseconds, or NaN. ps prints the time in the C locale, which Date.parse reads; in
// German, French or Japanese it prints day and month names Date.parse does not know.
function processStartedAtMs(pid) {
  const run = runInCLocale('ps', ['-p', String(pid), '-o', 'lstart=']);
  if (run.error || run.status !== 0) return Number.NaN;
  return Date.parse(String(run.stdout).trim().replace(/\s+/g, ' '));
}

/**
 * The server another process runs on the board in `dir`, as { pid, port, host }, or null. That is the process
 * config.json names when it is alive, is not this one (`ownPid`), listens on the port config.json names, and started
 * before config.json was written (so a process number the system has since given to another program does not count).
 * A server that stopped or crashed leaves a config.json naming a process that is gone.
 */
function boardServer(dir, { ownPid = process.pid } = {}) {
  let config;
  try {
    config = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
  } catch {
    return null;
  }
  const pid = Number(config && config.pid);
  const port = Number(config && config.port);
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === ownPid || !Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }
  const { processAlive } = require('./process_identity');
  if (!processAlive(pid) || !listensOn(pid, port)) return null;
  const written = Date.parse(config.started_at);
  const started = processStartedAtMs(pid);
  if (Number.isFinite(written) && Number.isFinite(started) && started > written + 2000) return null;
  return { pid, port, host: isSet(config.host) ? config.host.trim() : null };
}

// The address of a server's board page, for a line that sends someone there.
function serverAddress({ host, port }) {
  const local = !host || ['0.0.0.0', '::', '127.0.0.1', 'localhost', '::1'].includes(host);
  return `http://${local ? '127.0.0.1' : host}:${port}`;
}

/**
 * The board an earlier version kept outside the default folder, when this start should keep opening it, or null.
 * Only when ORCHESTRA_DATA_DIR is set neither in `env` nor in `dotEnvFile`, only in a copy without the maintainer's
 * workflow, and only for a folder that holds a board (holdsBoard).
 *   - ./start.sh (`startScript`) always used ~/.orchestra/dev, so it keeps that folder whenever it holds a board.
 *   - A desktop app built from this copy (`packagedApp`) keeps ~/.orchestra/stable whenever that holds a board: the app
 *     the earlier install script built always ran on it, so it is the board that app's user last saw in the app, even
 *     where the default folder also holds one (that script's first run copied the default folder there).
 *   - Every other start, and a built app without a board in ~/.orchestra/stable, used the default folder, so it moves
 *     to ~/.orchestra/dev only when the default folder holds no board.
 * Returns { dir, port, keptBy }: `port` is the one to use when none is named (only the installed app's board has one;
 * ./start.sh's board was on 47823, every start's default port anyway), and `newer` names the default folder when a
 * built app keeps ~/.orchestra/stable while the default folder holds a board saved since.
 * A server already running on that board does not change the choice: a desktop app attaches to it when it can, and any
 * other start stops and says where it runs (boardInUseRefusal), so one board never splits across two folders.
 */
function previousStartBoard(env = process.env, {
  home = os.homedir(), startScript = false, packagedApp = false, dotEnvFile = null,
  maintainerWorkflow = hasMaintainerWorkflow(),
} = {}) {
  if (maintainerWorkflow || isSet(env.ORCHESTRA_DATA_DIR) || isSet(dotEnvValues(dotEnvFile).ORCHESTRA_DATA_DIR)) return null;
  const folder = (name) => path.join(home, name);
  const defaultDir = folder(LEGACY_DIR_NAME);
  const dev = { dir: folder(DEV_DIR_NAME), port: null, keptBy: './start.sh' };
  const stable = { dir: folder(STABLE_DIR_NAME), port: PREVIOUS_APP_PORT, keptBy: 'the desktop app an earlier version installed' };
  let board = null;
  if (startScript) board = holdsBoard(dev.dir) ? dev : null;
  else if (packagedApp && holdsBoard(stable.dir)) board = stable;
  else if (!holdsBoard(defaultDir) && holdsBoard(dev.dir)) board = dev;
  if (board === stable && holdsBoard(defaultDir) && boardSavedAtMs(defaultDir) > boardSavedAtMs(stable.dir)) {
    return { ...stable, newer: defaultDir };
  }
  return board;
}

/** The lines a start prints when it keeps an earlier board (previousStartBoard). */
function previousStartBoardLines(board) {
  const lines = [`[orchestra] Using your existing board in ${board.dir}, where ${board.keptBy} kept it before this `
    + 'update. To use another folder, set ORCHESTRA_DATA_DIR.'];
  if (board.newer) {
    lines.push(`[orchestra] The board in ${board.newer} was saved more recently. To open that one in the app instead, `
      + 'build the app with ORCHESTRA_DATA_DIR set to that folder.');
  }
  return lines;
}

/**
 * Keep an earlier board (previousStartBoard): point ORCHESTRA_DATA_DIR at its folder and, for the installed app's
 * board, PORT at that app's port 47824 when PORT is set neither in `env` nor in the .env file. Returns the lines to
 * print (one per line of text), or null when nothing changed.
 */
function keepPreviousStartBoard(env = process.env, options = {}) {
  const board = previousStartBoard(env, options);
  if (!board) return null;
  env.ORCHESTRA_DATA_DIR = board.dir;
  if (board.port && !isSet(env.PORT) && !isSet(dotEnvValues(options.dotEnvFile).PORT)) env.PORT = board.port;
  return previousStartBoardLines(board).join('\n');
}

/**
 * Why a public start must not start a server on the data folder it opens, or null: another server (boardServer) is
 * already running the board there, and two servers on one board lose each other's changes. The line says where that
 * server is; nothing switches folders. server.js asks before it reads or writes anything in the folder, ./start.sh
 * (--start-script below) before it starts anything, and a desktop app (`desktopApp`) when that server is not one it
 * attaches to (electron/main.cjs ensureServerReady). The maintainer's copy is left as it was: its own starts name their
 * folders and ports.
 */
function boardInUseRefusal(env = process.env, {
  maintainerWorkflow = hasMaintainerWorkflow(), ownPid = process.pid, desktopApp = false,
} = {}) {
  if (maintainerWorkflow) return null;
  const dir = resolveDataDir(env);
  const server = boardServer(dir, { ownPid });
  if (!server) return null;
  const address = serverAddress(server);
  if (desktopApp) {
    return `Your board in ${dir} is already open in another Orchestra server, at ${address} (process ${server.pid}). `
      + 'Open that address in a browser, or quit that server and open this app again. This app does not start a second '
      + "server on one board: the two would lose each other's changes.";
  }
  return `[orchestra] Not starting: your board in ${dir} is already running at ${address} (process ${server.pid}). `
    + "Open that address, or quit that server and start again (two servers on one board would lose each other's changes).";
}

module.exports = {
  LEGACY_DIR_NAME,
  DEV_DIR_NAME,
  STABLE_DIR_NAME,
  PREVIOUS_APP_PORT,
  expandHome,
  resolveDataDir,
  configFilePath,
  dataFilePath,
  hookTokensFilePath,
  electronDesktopLogPath,
  hasMaintainerWorkflow,
  holdsBoard,
  boardServer,
  previousStartBoard,
  previousStartBoardLines,
  keepPreviousStartBoard,
  boardInUseRefusal,
};

// ./start.sh asks before it starts anything (node lib/data_dir.js --start-script, from the project folder). On standard
// output: the folder the server and the menu bar helper are to open when the script must name it (the earlier board's,
// or in a public copy the one .env names, which the helper does not read itself), else nothing; on standard error, the
// lines for the terminal. When another server is already running the board this start would open, it prints where and
// exits with status 1, and ./start.sh stops there (set -e) without starting anything.
if (require.main === module && process.argv[2] === '--start-script') {
  const dotEnvFile = path.join(process.cwd(), '.env');
  const dotEnv = dotEnvValues(dotEnvFile);
  const board = previousStartBoard(process.env, { startScript: true, dotEnvFile });
  // The environment the server will have: .env fills in only what the environment leaves out (lib/env.js loadDotEnv).
  const serverEnv = { ...dotEnv, ...process.env };
  if (board) serverEnv.ORCHESTRA_DATA_DIR = board.dir;
  const refusal = boardInUseRefusal(serverEnv);
  if (refusal) {
    process.stderr.write(`${refusal}\n`);
    process.exitCode = 1;
  } else if (board) {
    process.stderr.write(`${previousStartBoardLines(board).join('\n')}\n`);
    process.stdout.write(board.dir);
  } else if (!hasMaintainerWorkflow() && process.env.ORCHESTRA_DATA_DIR === undefined && isSet(dotEnv.ORCHESTRA_DATA_DIR)) {
    process.stdout.write(resolveDataDir(dotEnv));
  }
}
