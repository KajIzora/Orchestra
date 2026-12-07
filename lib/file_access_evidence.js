'use strict';

/*
 * Evidence of a file-access stop (Megalist O45), kept before the guard ends the backend.
 *
 * lib/file_access_watchdog.js notices when Node's worker threads (the libuv thread pool) stop taking work
 * and saves the board. Each such stop used to leave almost nothing to find the cause by, so right after the
 * board is saved, and before the backend ends, this keeps one folder per stop in the board's own data
 * folder: backend-recovery/<UTC time>-<process id>/ (folder 0700, files 0600). backend-recovery.json names
 * it in `evidence_folder`, or says in `evidence_skipped` why none was kept (switched off, low disk space ...).
 *
 *   state.json    what JavaScript sees at once, before anything else runs: the kinds of handles and requests
 *                 still active, the requests still waiting (with the first line of the function each one
 *                 would call back), memory, runtime versions, and the guard's own recent checks (when each
 *                 check went out and how long it took, and what was waiting at each check, every 5 s).
 *   sample.txt    a native thread sample of this process: macOS /usr/bin/sample for 1 s. It shows what every
 *                 thread is doing; this thread shows as running the capture, every other thread (the worker
 *                 threads among them) as the stop left it.
 *   report.json   Node's diagnostic report (process.report.getReport()): the runtime's handle list, stacks,
 *                 resource use, limits, loaded libraries, and a report of every worker thread alive at the
 *                 time. In each, the values of environment variables are removed (the names stay), and so
 *                 are the computer's name, its network interfaces and the host names of socket ends; the
 *                 main report makes no reverse DNS lookups.
 *   lsof.txt      the files this process has open (/usr/sbin/lsof).
 *   summary.json  what each step did, how long it took, and what was kept.
 *
 * Nothing here may wait on the worker threads, which may never run another call: only synchronous file
 * calls and spawnSync (which runs the child on a loop of its own and never uses the worker threads; the
 * tests prove it with the pool held). Each child writes into a file, never a pipe, so spawnSync only waits
 * for the child itself, and each child is killed (SIGKILL) at its time limit: the whole capture takes about
 * 5 s at most (1.5 to 2 s as measured), so the desktop app's restart waits that long at most.
 *
 * Should a step hang anyway (a child the kernel does not let go of, or Node's report waiting on a stuck
 * worker_threads Worker), a backend the desktop app restarts must still end: while it keeps its evidence,
 * the guard runs a backstop (startBackstop), a small shell that sends it the restart signal 3 s after the
 * capture's limit, only while it is still the shell's parent, and is killed as soon as the capture ends.
 *
 * Every text kept is cleaned the same way: the values of hook-tokens.json, the secret-named values of
 * config.json and of the environment never appear (each is replaced by "[redacted]"), the home folder reads
 * as ~ (also in the dashed form of Claude's project folders, -Users-name-...), and a user name left as a
 * path name as [user]. At most the 5 newest folders, and 50 MB in all, are kept. Nothing serves these
 * files: no route reads them, and the data folder is never exported. Off with
 * ORCHESTRA_FILE_ACCESS_EVIDENCE=0.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const { performance } = require('node:perf_hooks');

const EVIDENCE_DIR = 'backend-recovery';
// <UTC time>-<process id>: names sort by time, and one process keeps at most one folder.
const FOLDER_NAME = /^\d{8}T\d{6}Z-\d+$/;
const DEFAULT_EVIDENCE_LIMITS = Object.freeze({
  totalMs: 5_000, // every step together; a step that would start after this is skipped
  sampleSeconds: 1, // how long `sample` watches the threads
  sampleMs: 3_500, // `sample` is killed after this (it took 1.1 to 1.6 s on this Mac)
  lsofMs: 1_000, // `lsof` is killed after this (it took 45 ms)
  keep: 5, // folders kept, the newest
  maxTotalBytes: 50 * 1024 * 1024, // all kept folders together; the oldest go first
  maxFileBytes: 10 * 1024 * 1024, // one file; longer text is cut
  minFreeBytes: 256 * 1024 * 1024, // with less free disk space nothing is captured
});
const DEFAULT_TOOLS = Object.freeze({ sample: '/usr/bin/sample', lsof: '/usr/sbin/lsof' });
// The children get no environment of this process (which may hold tokens), only what they need.
const TOOL_ENV = Object.freeze({ PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'C' });
const REDACTED = '[redacted]';
const SECRET_NAME = /token|secret|passw|key|auth|cookie|credential|session/i;
const MAX_PENDING_LISTED = 50;

const iso = ms => new Date(ms).toISOString();
const round = ms => (Number.isFinite(ms) ? Math.round(ms) : null);

function folderName(wallMs, pid) {
  return `${iso(wallMs).replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}-${pid}`;
}

function readJsonSync(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/**
 * The texts that must never be kept: every string in hook-tokens.json, every string under a secret-sounding
 * key in config.json (token, secret, key ...), and the value of every secret-sounding environment variable.
 * Shorter than 8 characters is not a secret worth the noise of removing it everywhere. Longest first.
 */
function secretValues({ dataDir, env = process.env }) {
  const found = new Set();
  const add = (value) => {
    if (typeof value !== 'string') return;
    for (const text of [value, value.trim()]) if (text.length >= 8) found.add(text);
  };
  const walk = (value, secret, depth = 0) => {
    if (depth > 8 || value === null || value === undefined) return;
    if (typeof value === 'string') { if (secret) add(value); return; }
    if (Array.isArray(value)) { for (const item of value) walk(item, secret, depth + 1); return; }
    if (typeof value === 'object') for (const [key, item] of Object.entries(value)) walk(item, secret || SECRET_NAME.test(key), depth + 1);
  };
  walk(readJsonSync(path.join(dataDir, 'hook-tokens.json')), true);
  walk(readJsonSync(path.join(dataDir, 'config.json')), false);
  for (const [name, value] of Object.entries(env || {})) if (SECRET_NAME.test(name)) add(value);
  return [...found].sort((a, b) => b.length - a.length);
}

const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Where a path name ends: the end of the text, a slash, white space, a quote or punctuation.
const PATH_END = `(?=$|[/\\s"'\\]),:;])`;
// Path names a user name is never taken for, even when it is one: a user called "dev" keeps /dev/null.
const SYSTEM_SEGMENTS = new Set(['Applications', 'Library', 'System', 'Users', 'Volumes', 'bin', 'cores', 'dev', 'etc',
  'home', 'lib', 'opt', 'private', 'proc', 'root', 'sbin', 'tmp', 'usr', 'var']);

/** This process's home folder and the account's, and the user name: what scrubText takes out of paths. */
function privateNames({ homedir = () => os.homedir(), userInfo = () => os.userInfo() } = {}) {
  const homes = [];
  const users = [];
  try { homes.push(homedir()); } catch { /* none */ }
  try { const info = userInfo(); homes.push(info?.homedir); users.push(info?.username); } catch { /* none */ }
  for (const home of homes) if (typeof home === 'string' && /^\/(?:Users|home)\/[^/]+\/?$/.test(home)) users.push(path.basename(home));
  const kept = list => [...new Set(list.filter(item => typeof item === 'string' && item.length > 1))];
  return { homes: kept(homes), users: kept(users) };
}

/**
 * The secrets replaced by "[redacted]" (also as JSON writes them). Then each home folder (a trailing slash or
 * not) by ~, also in the dashed form Claude names its project folders by (-Users-name-Repos-x becomes
 * -~-Repos-x), and last a user name still standing as a whole path name (under /Volumes, say, or the
 * home folder seen through another root) by [user].
 */
function scrubText(text, { secrets = [], home = '', homes = [], users = [] } = {}) {
  let out = String(text);
  for (const secret of secrets) {
    out = out.split(secret).join(REDACTED);
    const asJson = JSON.stringify(secret).slice(1, -1);
    if (asJson !== secret) out = out.split(asJson).join(REDACTED);
  }
  const folders = [...new Set([home, ...homes].filter(item => typeof item === 'string').map(item => item.replace(/\/+$/, ''))
    .filter(item => item.length > 1))].sort((a, b) => b.length - a.length);
  for (const folder of folders) {
    out = out.replace(new RegExp(`(?<![\\w.-])${escapeRegExp(folder)}${PATH_END}`, 'g'), '~');
    const dashed = folder.replace(/[^A-Za-z0-9]/g, '-');
    out = out.replace(new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(dashed)}(?![A-Za-z0-9])`, 'g'), '-~');
  }
  for (const user of new Set(users)) {
    if (typeof user !== 'string' || user.length < 3 || SYSTEM_SEGMENTS.has(user) || !/^[\w.-]+$/.test(user)) continue;
    out = out.replace(new RegExp(`(?<=/)${escapeRegExp(user)}${PATH_END}`, 'g'), '[user]');
  }
  return out;
}

/**
 * Node's report with the environment's values, the computer's name, its network interfaces and the host names
 * of socket ends removed (variable names, addresses and ports stay). Every worker thread alive at the time
 * adds a whole report of its own under `workers`, made without excludeNetwork, so each is cleaned the same way.
 */
function withoutPrivateValues(report, depth = 0) {
  const copy = typeof report === 'string' ? JSON.parse(report) : report;
  if (!copy || typeof copy !== 'object') return copy;
  if (copy.environmentVariables && typeof copy.environmentVariables === 'object') {
    copy.environmentVariables = Object.fromEntries(Object.keys(copy.environmentVariables).map(name => [name, REDACTED]));
  }
  if (copy.header && typeof copy.header === 'object') {
    if (Object.hasOwn(copy.header, 'host')) copy.header.host = REDACTED;
    delete copy.header.networkInterfaces;
  }
  for (const handle of Array.isArray(copy.libuv) ? copy.libuv : []) {
    for (const end of ['localEndpoint', 'remoteEndpoint']) {
      if (handle && handle[end] && typeof handle[end] === 'object') delete handle[end].host;
    }
  }
  if (Array.isArray(copy.workers)) {
    copy.workers = copy.workers.map(worker => (depth < 8 ? withoutPrivateValues(worker, depth + 1) : REDACTED));
  } else if (copy.workers !== undefined) {
    copy.workers = REDACTED;
  }
  return copy;
}

// Synchronous by design. excludeNetwork leaves out the network interfaces and the reverse DNS lookup of each
// socket's address, which would otherwise run here, on this thread, and could wait on a slow DNS server.
function defaultGetReport() {
  const report = process.report;
  const hasSwitch = 'excludeNetwork' in report;
  const before = hasSwitch ? report.excludeNetwork : undefined;
  try {
    if (hasSwitch) report.excludeNetwork = true;
    return report.getReport();
  } finally {
    if (hasSwitch) report.excludeNetwork = before;
  }
}

function counted(names) {
  const counts = {};
  for (const name of Array.isArray(names) ? names : []) counts[name] = (counts[name] || 0) + 1;
  return counts;
}

function firstLine(fn) {
  let text;
  try { text = Function.prototype.toString.call(fn); } catch { return null; }
  text = text.split('\n').slice(0, 3).join(' ').replace(/\s+/g, ' ').trim();
  return text.length > 160 ? `${text.slice(0, 160)}...` : text;
}

// The requests still waiting: their kind and what each would call back (fs.stat's callback, say).
function describeRequests(requests) {
  const list = Array.isArray(requests) ? requests : [];
  return {
    total: list.length,
    listed: list.slice(0, MAX_PENDING_LISTED).map((request) => {
      const callback = request && typeof request.oncomplete === 'function' ? request.oncomplete : null;
      return {
        type: request?.constructor?.name || typeof request,
        callback: callback ? { name: callback.name || null, text: firstLine(callback) } : null,
      };
    }),
  };
}

function plainDirectory(file) {
  try { const stat = fs.lstatSync(file); return stat.isDirectory() && !stat.isSymbolicLink(); } catch { return false; }
}

function folderBytes(dir) {
  let total = 0;
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return 0; }
  for (const name of names) {
    try { total += fs.lstatSync(path.join(dir, name)).size; } catch { /* gone meanwhile */ }
  }
  return total;
}

/**
 * Keeps the `keep` newest evidence folders and at most `maxTotalBytes` of them, the folder just written
 * always among them. Only folders this module names are counted or removed; anything else is left alone.
 */
function keepNewestEvidence(baseDir, current, { keep = DEFAULT_EVIDENCE_LIMITS.keep, maxTotalBytes = DEFAULT_EVIDENCE_LIMITS.maxTotalBytes } = {}) {
  let names = [];
  try { names = fs.readdirSync(baseDir); } catch { return { kept: [], removed: [], total_bytes: 0 }; }
  const others = names.filter(name => name !== current && FOLDER_NAME.test(name) && plainDirectory(path.join(baseDir, name)))
    .sort().reverse(); // newest first
  const kept = plainDirectory(path.join(baseDir, current)) ? [current] : [];
  const removed = [];
  const remove = (name) => {
    try { fs.rmSync(path.join(baseDir, name), { recursive: true, force: true }); removed.push(name); } catch { /* kept for the next stop */ }
  };
  const room = Math.max(0, keep - kept.length);
  kept.push(...others.slice(0, room));
  for (const name of others.slice(room)) remove(name);
  const sizes = new Map(kept.map(name => [name, folderBytes(path.join(baseDir, name))]));
  let total = [...sizes.values()].reduce((sum, bytes) => sum + bytes, 0);
  while (total > maxTotalBytes && kept.length > 1 && kept.at(-1) !== current) {
    const oldest = kept.pop();
    remove(oldest);
    total -= sizes.get(oldest);
  }
  return { kept, removed, total_bytes: total };
}

function capped(text, maxBytes) {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= maxBytes) return text;
  return `${buffer.subarray(0, maxBytes).toString('utf8')}\n...[cut at ${maxBytes} bytes]\n`;
}

/**
 * Captures the evidence of one stop. Everything it uses can be passed in, so a test drives it with a fake
 * clock and fake children.
 *   history()   the guard's recent checks (createFileAccessWatchdog().history()), or null.
 *   now()       the clock the time limits run on (performance.now()); wallNow() the wall clock.
 * prepare(wallMs) makes the folder: { name, dir, relative }, or { skipped: why } (not enough disk space, the
 * folder cannot be made), in words fit for backend-recovery.json (no paths). capture(prepared, { record })
 * fills it and returns the summary. Neither throws.
 */
function createEvidenceCapture({ dataDir, history = () => null, limits = {}, pid = process.pid, platform = process.platform,
  env = process.env, now = () => performance.now(), wallNow = Date.now, spawnSync = childProcess.spawnSync,
  getReport = defaultGetReport, activeResources = () => process.getActiveResourcesInfo(),
  activeRequests = () => (typeof process._getActiveRequests === 'function' ? process._getActiveRequests() : []),
  freeBytes = (dir) => { const stat = fs.statfsSync(dir); return Number(stat.bavail) * Number(stat.bsize); },
  homedir = () => os.homedir(), userInfo = () => os.userInfo(), tools = DEFAULT_TOOLS, log = () => {} }) {
  const settings = { ...DEFAULT_EVIDENCE_LIMITS, ...limits };
  const baseDir = path.join(dataDir, EVIDENCE_DIR);

  function prepare(wallMs) {
    const skip = (why, detail = why) => {
      log(`[file-access] no evidence kept: ${detail}`);
      return { skipped: why };
    };
    try {
      let free = null;
      try { free = freeBytes(dataDir); } catch { /* unknown: go on */ }
      if (free !== null && free < settings.minFreeBytes) return skip(`low disk space: ${Math.round(free / 1024 / 1024)} MB free`);
      let base = null;
      try { base = fs.lstatSync(baseDir); } catch { /* made below */ }
      if (base && (base.isSymbolicLink() || !base.isDirectory())) return skip(`${EVIDENCE_DIR} is not a plain folder`);
      if (!base) fs.mkdirSync(baseDir, { mode: 0o700 });
      const name = folderName(wallMs, pid);
      const dir = path.join(baseDir, name);
      fs.mkdirSync(dir, { mode: 0o700 });
      return { name, dir, relative: `${EVIDENCE_DIR}/${name}` };
    } catch (err) {
      return skip(`the folder could not be made (${err?.code || 'error'})`, err?.message || String(err));
    }
  }

  function capture(prepared, { record = null } = {}) {
    if (!prepared || !prepared.dir) return null;
    const started = now();
    const startedWall = wallNow();
    const deadline = started + settings.totalMs;
    const left = () => deadline - now();
    const steps = [];
    const clean = { secrets: [], homes: [], users: [] };
    try { clean.secrets = secretValues({ dataDir, env }); } catch { /* no secret list */ }
    try { Object.assign(clean, privateNames({ homedir, userInfo })); } catch { /* no names */ }
    const file = name => path.join(prepared.dir, name);
    const writePrivate = (name, text) => {
      const kept = capped(scrubText(text, clean), settings.maxFileBytes);
      fs.writeFileSync(file(name), kept, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      return Buffer.byteLength(kept);
    };
    // One step: its own time and outcome; a failing step never stops the next one.
    const step = (name, run) => {
      const at = now();
      let outcome;
      try { outcome = run(); } catch (err) { outcome = { status: 'failed', detail: String(err?.message || err).slice(0, 300) }; }
      steps.push({ step: name, ms: round(now() - at), ...outcome });
    };
    // A child that writes into `out` (made 0600 here), killed at its limit. Never a pipe: spawnSync would
    // also wait for any grandchild still holding one.
    const runTool = (tool, args, out, limitMs) => {
      const fd = fs.openSync(file(out), 'wx', 0o600);
      let result;
      try {
        result = spawnSync(tool, args, { stdio: ['ignore', fd, fd], timeout: Math.max(1, Math.floor(limitMs)),
          killSignal: 'SIGKILL', env: TOOL_ENV, windowsHide: true });
      } catch (err) {
        result = { error: err };
      } finally {
        fs.closeSync(fd);
      }
      const timedOut = result?.error?.code === 'ETIMEDOUT';
      return {
        status: timedOut ? 'timed-out' : (result?.error || result?.status !== 0 ? 'failed' : 'ok'),
        exit: { code: result?.status ?? null, signal: result?.signal ?? null, ...(result?.error ? { error: result.error.code || String(result.error.message) } : {}) },
        limit_ms: Math.floor(limitMs),
      };
    };
    // A text file a child wrote: cleaned, cut to size, made 0600.
    const cleanToolFile = (name) => {
      const target = file(name);
      if (!fs.existsSync(target)) return 0;
      fs.chmodSync(target, 0o600);
      const kept = capped(scrubText(fs.readFileSync(target, 'utf8'), clean), settings.maxFileBytes);
      fs.writeFileSync(target, kept, { encoding: 'utf8', mode: 0o600 });
      return Buffer.byteLength(kept);
    };
    const macTool = name => (platform !== 'darwin' ? 'not macOS' : (fs.existsSync(tools[name]) ? null : `${tools[name]} is missing`));

    // 1. What JavaScript sees, before anything else runs.
    step('state', () => {
      const wallAt = wallNow();
      const recent = history?.() || null;
      const at = ago => (Number.isFinite(ago) ? iso(wallAt - ago) : null);
      const threadpool = Number.parseInt(env?.UV_THREADPOOL_SIZE, 10);
      const state = {
        schema: 1,
        captured_at: iso(wallAt),
        pid,
        ppid: process.ppid,
        uptime_seconds: Math.round(process.uptime()),
        memory: process.memoryUsage(),
        runtime: { node: process.versions.node, uv: process.versions.uv,
          ...(process.versions.electron ? { electron: process.versions.electron } : {}),
          platform: process.platform, arch: process.arch,
          worker_threads: Number.isInteger(threadpool) && threadpool > 0 ? threadpool : 'default (4)' },
        stop: record ? { stopped_at: record.stopped_at, noticed_at: record.noticed_at, waiting_on: record.waiting_on,
          waited_seconds: record.waited_seconds } : null,
        active_resources: counted(activeResources()),
        waiting_requests: describeRequests(activeRequests()),
        // The guard's recent file checks (sent when, answered how long after; null: never answered) and, at
        // each of its checks, the kinds of handles and requests that were active.
        guard: recent ? {
          ...recent.counts,
          file_checks: (recent.probes || []).map(probe => ({ sent_at: at(probe.ago_ms), answered_after_ms: round(probe.answered_after_ms),
            failed: probe.failed === true })),
          active_at_each_check: (recent.ticks || []).map(tick => ({ at: at(tick.ago_ms), late: tick.late === true,
            active: tick.resources })),
        } : null,
      };
      return { status: 'ok', file: 'state.json', bytes: writePrivate('state.json', `${JSON.stringify(state, null, 2)}\n`) };
    });

    // 2. The native threads.
    step('sample', () => {
      const missing = macTool('sample');
      if (missing) return { status: 'skipped', detail: missing };
      const needed = settings.sampleSeconds * 1000 + 500;
      if (left() < needed) return { status: 'skipped', detail: 'no time left' };
      const ran = runTool(tools.sample, [String(pid), String(settings.sampleSeconds), '-file', file('sample.txt')],
        'sample-tool.log', Math.min(settings.sampleMs, left()));
      const toolLog = file('sample-tool.log'); // what `sample` printed itself: kept in the summary when it failed
      const printed = ran.status !== 'ok' && fs.existsSync(toolLog) ? scrubText(fs.readFileSync(toolLog, 'utf8'), clean).trim() : '';
      if (printed) ran.detail = printed.slice(0, 500);
      fs.rmSync(toolLog, { force: true });
      const bytes = cleanToolFile('sample.txt');
      return { ...ran, ...(bytes ? { file: 'sample.txt', bytes,
        note: 'the main thread shows as running this capture (spawnSync); every other thread is as the stop left it' } : {}) };
    });

    // 3. Node's own report.
    step('report', () => {
      if (left() <= 0) return { status: 'skipped', detail: 'no time left' };
      const report = withoutPrivateValues(getReport());
      return { status: 'ok', file: 'report.json', bytes: writePrivate('report.json', `${JSON.stringify(report, null, 2)}\n`) };
    });

    // 4. Open files (-b: no call that can block in the kernel; -l: user numbers, not names).
    step('lsof', () => {
      const missing = macTool('lsof');
      if (missing) return { status: 'skipped', detail: missing };
      if (left() < 200) return { status: 'skipped', detail: 'no time left' };
      const ran = runTool(tools.lsof, ['-n', '-P', '-l', '-b', '-w', '-p', String(pid)], 'lsof.txt', Math.min(settings.lsofMs, left()));
      return { ...ran, file: 'lsof.txt', bytes: cleanToolFile('lsof.txt') };
    });

    let retention = null;
    try { retention = keepNewestEvidence(baseDir, prepared.name, settings); } catch { /* the next stop tries again */ }
    const summary = {
      schema: 1,
      folder: prepared.relative,
      started_at: iso(startedWall),
      took_ms: round(now() - started),
      limit_ms: settings.totalMs,
      steps,
      kept: retention ? { folders: retention.kept.length, removed: retention.removed, total_bytes: retention.total_bytes } : null,
    };
    try { writePrivate('summary.json', `${JSON.stringify(summary, null, 2)}\n`); } catch (err) {
      log(`[file-access] could not write the evidence summary: ${err?.message || err}`);
    }
    return summary;
  }

  return { baseDir, limitMs: settings.totalMs, prepare, capture };
}

/**
 * The last resort for a capture that hangs: a small shell in a process group of its own that sleeps
 * `afterMs` (rounded up to whole seconds) and then sends `signal` to process `pid`, but only while `pid` is
 * still its parent, so a process id reused after this process ended is never signalled. cancel() kills the
 * whole group: the shell and its sleep. Starting and killing it never uses the worker threads; without
 * /bin/sh there is no backstop (logged), and nothing throws.
 */
function startBackstop({ afterMs, signal, pid = process.pid, spawn = childProcess.spawn, platform = process.platform,
  kill = (target, how) => process.kill(target, how), log = () => {} }) {
  const none = { child: null, cancel() {} };
  const name = String(signal || '').replace(/^SIG/, '');
  if (platform === 'win32' || !/^[A-Z0-9]+$/.test(name) || !Number.isInteger(pid) || pid <= 1) return none;
  const wanted = Math.ceil(Number(afterMs) / 1000);
  const seconds = Number.isFinite(wanted) ? Math.max(0, wanted) : 1;
  const script = `sleep ${seconds}; [ "$(ps -o ppid= -p $$ | tr -d ' ')" = "${pid}" ] && kill -s ${name} ${pid}`;
  const said = err => log(`[file-access] no backstop for the evidence: ${err?.message || err}`);
  let child;
  try {
    child = spawn('/bin/sh', ['-c', script], { stdio: 'ignore', detached: true, env: TOOL_ENV, windowsHide: true });
  } catch (err) {
    said(err);
    return none;
  }
  child.on('error', said); // never an uncaught 'error' event
  child.unref();
  return {
    child,
    cancel() {
      if (!child.pid) return;
      try { kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } }
    },
  };
}

module.exports = {
  EVIDENCE_DIR,
  DEFAULT_EVIDENCE_LIMITS,
  DEFAULT_TOOLS,
  REDACTED,
  folderName,
  secretValues,
  privateNames,
  scrubText,
  withoutPrivateValues,
  defaultGetReport,
  keepNewestEvidence,
  createEvidenceCapture,
  startBackstop,
};
