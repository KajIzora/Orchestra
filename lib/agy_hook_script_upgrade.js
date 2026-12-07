'use strict';

/*
 * agy_hook_script_upgrade.js — keep an installed agy hook script current (W92).
 *
 * The agy hook script (lib/gemini_hook_script.js) is written to ~/.gemini/hooks/task-app-gemini-hook.sh
 * by the install routes only: install-remote over ssh (every SSH signal-lab session runs it) and
 * install-local. A user who upgrades Orchestra therefore keeps the script the old build wrote. On a
 * remote host that matters for delivery: a script from before 2026-10-09 writes no STAMP line, so the
 * hook-debug poll delivers its blocks unstamped (tapped and stored, never deduplicated) and the live
 * feed keeps serving each hook twice; a script from 2026-10-09 to W90 writes the STAMP in an append of
 * its own, without the lock, which leaves a narrow residual double delivery. Scripts from 2026-05-26 to
 * 2026-10-03 also dump the hook process's whole environment into hook-debug.log on every hook.
 *
 * What the upgrader does. For each remote host of a configured project (the hosts the remote poll in
 * server.js main() visits) and for the local install, it reads the installed script, classifies it
 * (classifyInstalledAgyHookScript) and, only when its bytes are exactly a script an earlier build
 * rendered (lib/agy_hook_script_history.json, from the git history) of an older version, replaces the
 * script file with the current one:
 *   - the script only: hooks.json, its backups, the hook-debug log and the legacy shared config are
 *     never read or written, so no other tool's or user's hook entry can change, no backup is made,
 *     and every routing an install wrote (this instance's tunnel and tokens, or another instance's)
 *     stays as it was (the script is path-agnostic: lib/hook_forwarder.js);
 *   - through the installers' own writer (agyHookScriptWriterPythonLines remotely, writeAgyHookScriptFile
 *     locally): written next to the script and renamed into place, mode 0755, so a running hook keeps
 *     the old file and nothing ever sees half a script;
 *   - as a compare-and-swap on the sha256 it read, so a script another install wrote in between is
 *     left alone;
 *   - never on a host without a script (no install), never on a script whose path goes through a
 *     symbolic link (the file, ~/.gemini/hooks or ~/.gemini: the user put it elsewhere),
 *     never on a newer script or on one whose bytes are not an earlier build's (a user's edit, a user's
 *     own wrapper: unrecognised), and never on a host that is not (or no longer) a configured remote row.
 * When the script it replaces is one that dumped the environment, it says so once and reports the
 * hook-debug log's paths in its status (debug_log_env_dumps); it never edits or deletes a log.
 *
 * When. A remote host is checked the first time the poll visits it after a server start, then every
 * 6 h; sooner (at most every 10 min) when the poll has delivered new blocks without a STAMP line from
 * it since the last check, unless its last check failed. A failed check backs off from 15 min,
 * doubling, to 6 h. One check per target runs at a time. The local install is checked at startup and
 * every 6 h. Each kind of outcome (upgraded, environment dumps, newer, unrecognised, a symbolic link,
 * unreadable, failed) is logged once per target per process; ORCHESTRA_AGY_HOOK_UPGRADE_TRACE=1 logs
 * every check.
 *
 * Scope. ORCHESTRA_AGY_HOOK_AUTO_UPGRADE: unset (or any other value) upgrades remote hosts, and the local
 * install only for the user's own Orchestra (isUserOrchestraDataDir: the dev, stable or legacy default
 * data folder); 1, on, true, yes or both upgrades both, the local install whatever the data folder;
 * remote or local only that side; 0, off, false, no or none neither. A test run (ORCHESTRA_TEST_MODE=1)
 * upgrades nothing unless the variable is set.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { AGY_HOOK_SCRIPT_VERSION, agyHookScriptVersion, getGeminiTaskAppHookScript } = require('./gemini_hook_script');
const HISTORY = require('./agy_hook_script_history.json');
const { LEGACY_DIR_NAME, DEV_DIR_NAME, STABLE_DIR_NAME } = require('./data_dir');
const AGY_HOOK_SCRIPT_READ_LIMIT = 256 * 1024;

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DEFAULT_TIMINGS = Object.freeze({
  recheckMs: 6 * HOUR_MS, // after a check that concluded (any state)
  signalRecheckMs: 10 * MINUTE_MS, // earliest re-check when new unstamped blocks arrived since the last one
  retryMs: 15 * MINUTE_MS, // first retry after a failed check; doubles per failure
  retryMaxMs: 6 * HOUR_MS,
  timeoutMs: 15000, // per ssh command, as the remote installer's control-plane budget
});
const LOG_PREFIX = '[agy-hook-upgrade]';

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

// Every earlier build's exact script: sha256 -> { version, marked, env_dump, first_revision, first_date }.
const KNOWN_SCRIPTS = new Map(HISTORY.scripts.map((entry) => [entry.sha256, Object.freeze({ ...entry })]));

/** Whether `dataDir` is the user's own Orchestra: the dev, stable or legacy default data folder. */
function isUserOrchestraDataDir(dataDir, homeDir = os.homedir()) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) return false;
  const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  const resolved = real(dataDir.trim());
  return [DEV_DIR_NAME, STABLE_DIR_NAME, LEGACY_DIR_NAME].some((name) => real(path.join(homeDir, name)) === resolved);
}

/**
 * Which installs the server keeps current: { remote, local, reason }.
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{ localDefault?: boolean }} [options] whether this server is the user's own Orchestra
 */
function agyHookAutoUpgradeScope(env = process.env, { localDefault = false } = {}) {
  const raw = String(env.ORCHESTRA_AGY_HOOK_AUTO_UPGRADE ?? '').trim().toLowerCase();
  if (!raw && env.ORCHESTRA_TEST_MODE === '1') return { remote: false, local: false, reason: 'test-mode' };
  if (['0', 'off', 'false', 'no', 'none'].includes(raw)) return { remote: false, local: false, reason: 'opt-out' };
  if (raw === 'remote') return { remote: true, local: false, reason: 'remote-only' };
  if (raw === 'local') return { remote: false, local: true, reason: 'local-only' };
  if (['1', 'on', 'true', 'yes', 'both'].includes(raw)) return { remote: true, local: true, reason: 'both' };
  return localDefault
    ? { remote: true, local: true, reason: 'default' }
    : { remote: true, local: false, reason: 'default-remote-only' };
}

/**
 * What an installed agy hook script is, against the current one and the earlier builds' exact scripts.
 *   missing       no file (nothing installed; never written)
 *   symlink       the script's path is not its real path: a link at the file, its hooks folder or
 *                 .gemini (left alone)
 *   unreadable    the file is there but could not be read (left alone)
 *   unrecognised  not exactly a script any build rendered: a user's edit or own wrapper, or not an
 *                 Orchestra script at all, or too large to be one (left alone)
 *   current       the current bytes (left alone)
 *   newer         a script whose version line is later than this build's (left alone)
 *   outdated      exactly an earlier build's script of an older version: the one state that is upgraded
 *
 * @param {{ exists: boolean, symlink?: boolean, bytes?: Buffer, truncated?: boolean, error?: string }} installed
 * @param {string} [currentText]
 */
function classifyInstalledAgyHookScript(installed, currentText = getGeminiTaskAppHookScript()) {
  if (!installed || installed.exists !== true) return { state: 'missing' };
  if (installed.symlink) return { state: 'symlink' };
  if (installed.error) return { state: 'unreadable', error: String(installed.error) };
  if (installed.truncated) return { state: 'unrecognised', reason: 'larger than an agy hook script' };
  const bytes = Buffer.isBuffer(installed.bytes) ? installed.bytes : Buffer.from(String(installed.bytes || ''), 'utf8');
  if (bytes.equals(Buffer.from(currentText, 'utf8'))) {
    return { state: 'current', version: AGY_HOOK_SCRIPT_VERSION, marked: true, identical: true };
  }
  const known = KNOWN_SCRIPTS.get(sha256(bytes));
  if (known && known.version < AGY_HOOK_SCRIPT_VERSION) {
    return { state: 'outdated', version: known.version, marked: known.marked, env_dump: known.env_dump,
      first_revision: known.first_revision, first_date: known.first_date };
  }
  const read = agyHookScriptVersion(bytes.toString('utf8'));
  if (read && read.marked && read.version > AGY_HOOK_SCRIPT_VERSION) {
    return { state: 'newer', version: read.version, marked: true };
  }
  return { state: 'unrecognised', reason: read ? 'no Orchestra build wrote these bytes: an edited script, or the user\'s own'
    : 'not an Orchestra agy hook script' };
}

/**
 * Whether an agy hook script's path is not its real path: the file, its hooks folder or the .gemini
 * folder above it is a symbolic link (into a dotfiles folder, say), or the file's link dangles. The
 * reference is the real path of the folder that holds .gemini (the home), so a home reached through a
 * link (macOS's /var -> /private/var, a /home mount) still counts as unlinked (W92c, review R62).
 * Anything that cannot be resolved counts as linked, so the upgrade leaves it alone.
 * @param {string} filePath  <home>/.gemini/hooks/task-app-gemini-hook.sh
 * @param {typeof fs} [fsImpl]
 */
function isLinkedAgyScriptPath(filePath, fsImpl = fs) {
  const home = path.dirname(path.dirname(path.dirname(filePath)));
  try {
    return fsImpl.realpathSync(filePath) !== path.join(fsImpl.realpathSync(home), path.relative(home, filePath));
  } catch {
    return true;
  }
}

/**
 * Read a local agy hook script, in the shape readRemoteGeminiHookScript returns.
 * @param {string} filePath
 * @param {typeof fs} [fsImpl]
 */
function readLocalAgyHookScript(filePath, fsImpl = fs) {
  let st;
  try {
    st = fsImpl.lstatSync(filePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return { exists: false };
    return { exists: true, error: (err && err.code) || 'lstat' };
  }
  if (st.isSymbolicLink() || isLinkedAgyScriptPath(filePath, fsImpl)) return { exists: true, symlink: true };
  let bytes;
  try {
    bytes = fsImpl.readFileSync(filePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return { exists: false };
    return { exists: true, error: (err && err.code) || 'read' };
  }
  const truncated = bytes.length > AGY_HOOK_SCRIPT_READ_LIMIT;
  return { exists: true, size: bytes.length, sha256: sha256(bytes), truncated, bytes: truncated ? bytes.subarray(0, AGY_HOOK_SCRIPT_READ_LIMIT) : bytes };
}

/**
 * The file a script path names: itself (which may not exist yet), or the end of its chain of symbolic
 * links. A chain that ends at no file (a dangling link) throws (W92c). Before W92 an install wrote through
 * it with a plain open: that created the file at the link's target when the target's folder existed, and
 * failed only when it did not. Refusing it is stricter than that, on purpose: following a dangling link
 * creates a new file in another folder, and writing through a link into another folder is what the upgrade
 * must never do (installs share this writer; they still replace the file at the end of a link that resolves).
 */
function resolveScriptTarget(filePath, fsImpl = fs) {
  let current = filePath;
  for (let hops = 0; hops < 40; hops += 1) {
    let st;
    try {
      st = fsImpl.lstatSync(current);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        if (hops === 0) return current;
        const dangling = new Error(`the agy hook script path is a dangling symbolic link (${filePath} -> ${current}); not writing through it`);
        dangling.code = 'EAGYDANGLINGLINK';
        throw dangling;
      }
      throw err;
    }
    if (!st.isSymbolicLink()) return current;
    current = path.resolve(path.dirname(current), fsImpl.readlinkSync(current));
  }
  throw new Error(`too many symbolic links at ${filePath}`);
}

/**
 * The one writer of a local agy hook script, shared by install-local (server.js
 * ensureLocalGeminiHooksInstalled) and the local upgrade. It writes the bytes to a temporary file next
 * to the file it replaces and renames it into place with mode 0755 (a running hook keeps the old file),
 * and only when the bytes change.
 *   - Without expectSha256 (an install): creates a missing script; 'written' or 'current'. A symbolic
 *     link at the path is kept: the install writes the file it points to, as installs did before W92;
 *     a dangling link throws (EAGYDANGLINGLINK).
 *   - With expectSha256 (an upgrade): never creates one ('missing'), never writes a script whose path
 *     is not its real path (a link at the file, its hooks folder or .gemini: 'symlink'), and replaces
 *     only a script whose sha256 is still expectSha256 ('changed').
 *
 * @param {string} filePath
 * @param {string} text
 * @param {{ expectSha256?: string|null, fsImpl?: typeof fs }} [options]
 * @returns {'written'|'current'|'changed'|'missing'|'symlink'}
 */
function writeAgyHookScriptFile(filePath, text, { expectSha256 = null, fsImpl = fs } = {}) {
  const next = Buffer.from(String(text), 'utf8');
  if (expectSha256 != null) {
    try {
      if (fsImpl.lstatSync(filePath).isSymbolicLink() || isLinkedAgyScriptPath(filePath, fsImpl)) return 'symlink';
    } catch (err) {
      if (err && err.code === 'ENOENT') return 'missing';
      throw err;
    }
  }
  const target = expectSha256 != null ? filePath : resolveScriptTarget(filePath, fsImpl);
  let current = null;
  try {
    current = fsImpl.readFileSync(target);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      if (expectSha256 != null) throw err;
    }
  }
  if (expectSha256 != null) {
    if (current == null) return 'missing';
    if (!current.equals(next) && sha256(current) !== expectSha256) return 'changed';
  }
  if (current != null && current.equals(next)) {
    try {
      if ((fsImpl.statSync(target).mode & 0o777) !== 0o755) fsImpl.chmodSync(target, 0o755);
    } catch { /* the bytes are right; a mode we cannot set is not worth failing an install for */ }
    return 'current';
  }
  const dir = path.dirname(target);
  fsImpl.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(target)}.orchestra-tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  try {
    fsImpl.writeFileSync(tmp, next, { mode: 0o755 });
    fsImpl.chmodSync(tmp, 0o755);
    fsImpl.renameSync(tmp, target);
  } catch (err) {
    try { fsImpl.unlinkSync(tmp); } catch { /* already gone */ }
    throw err;
  }
  return 'written';
}

/**
 * The installs' rule for the hook-debug log (W92): create a missing log empty and private (mode 0600,
 * its folder 0700), so every script appends to a private file. An existing log (or a link) is never
 * opened, changed or chmod'ed. Returns 'created' or 'exists'.
 * @param {string} logPath
 * @param {typeof fs} [fsImpl]
 */
function ensurePrivateAgyHookDebugLog(logPath, fsImpl = fs) {
  try {
    fsImpl.lstatSync(logPath);
    return 'exists';
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
  fsImpl.mkdirSync(path.dirname(logPath), { recursive: true, mode: 0o700 });
  let fd;
  try {
    fd = fsImpl.openSync(logPath, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
  } catch (err) {
    if (err && err.code === 'EEXIST') return 'exists';
    throw err;
  } finally {
    if (fd != null) fsImpl.closeSync(fd);
  }
  return 'created';
}

function shortError(err) {
  const text = String((err && err.message) || err || 'error').replace(/\s+/g, ' ').trim();
  return text.length > 160 ? `${text.slice(0, 157)}...` : text;
}

/**
 * @param {object} options
 * @param {string|null} [options.localScriptPath]      the local install's script path
 * @param {string|null} [options.localDebugLogPath]    the local hook-debug log (reported, never touched)
 * @param {boolean} [options.localDefault]             whether this server is the user's own Orchestra
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {() => number} [options.now]
 * @param {(line: string) => void} [options.log]
 * @param {() => string} [options.currentScript]
 * @param {typeof fs} [options.fsImpl]
 * @param {boolean} [options.trace]
 * @param {Partial<typeof DEFAULT_TIMINGS>} [options.timings]
 */
function createAgyHookScriptUpgrader(options = {}) {
  const env = options.env || process.env;
  const scope = agyHookAutoUpgradeScope(env, { localDefault: options.localDefault === true });
  const localScriptPath = typeof options.localScriptPath === 'string' && options.localScriptPath ? options.localScriptPath : null;
  const localDebugLogPath = typeof options.localDebugLogPath === 'string' && options.localDebugLogPath ? options.localDebugLogPath : null;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const log = typeof options.log === 'function' ? options.log : (line) => console.log(line);
  const currentScript = typeof options.currentScript === 'function' ? options.currentScript : getGeminiTaskAppHookScript;
  const fsImpl = options.fsImpl || fs;
  const trace = options.trace ?? env.ORCHESTRA_AGY_HOOK_UPGRADE_TRACE === '1';
  const timings = { ...DEFAULT_TIMINGS, ...(options.timings || {}) };
  const targets = new Map();

  function target(key) {
    let st = targets.get(key);
    if (!st) {
      st = { nextCheckAtMs: 0, lastCheckAtMs: null, inFlight: null, failures: 0, told: new Set(),
        unstampedAtLastCheck: 0, checks: 0, upgrades: 0, last: null, envDumps: null };
      targets.set(key, st);
    }
    return st;
  }

  function tellOnce(st, kind, line) {
    if (st.told.has(kind)) return;
    st.told.add(kind);
    log(`${LOG_PREFIX} ${line}`);
  }

  async function inspect(st, label, io) {
    st.lastCheckAtMs = now();
    st.checks += 1;
    let verdict;
    let action = 'none';
    try {
      const installed = await io.read();
      const current = currentScript();
      verdict = classifyInstalledAgyHookScript(installed, current);
      if (verdict.state === 'outdated' && verdict.env_dump) {
        // The logs of a script that dumped the environment are reported, never touched.
        st.envDumps = { script_version: verdict.version, script_first_date: verdict.first_date, paths: io.logPaths };
      }
      if (verdict.state === 'outdated') {
        if (!io.stillAllowed()) {
          action = 'not-configured';
        } else {
          action = await io.upgrade(installed.sha256, current);
          if (action === 'written') {
            st.upgrades += 1;
            tellOnce(st, 'upgraded', `${label}: upgraded the agy hook script from version ${verdict.version} to `
              + `${AGY_HOOK_SCRIPT_VERSION} (sha256 ${String(installed.sha256).slice(0, 12)}… to ${sha256(current).slice(0, 12)}…); `
              + 'only the script was written (hooks.json, its backups and the hook-debug log are untouched)');
            if (verdict.env_dump) {
              tellOnce(st, 'env-dumps', `${label}: the script it replaced (first rendered ${verdict.first_date}) wrote the hook `
                + 'process\'s whole environment into the hook-debug log on every hook (ALL_ENV:)'
                + `${io.envDumpNote}. Those logs were left as they are: ${io.logPaths.join(', ')}. Removing those `
                + 'sections or the logs, and rotating the hook and app tokens, is up to you.');
            }
          }
        }
      } else if (verdict.state === 'newer') {
        tellOnce(st, 'newer', `${label}: left a newer agy hook script (version ${verdict.version}) in place; this build writes version ${AGY_HOOK_SCRIPT_VERSION}`);
      } else if (verdict.state === 'unrecognised') {
        tellOnce(st, 'unrecognised', `${label}: the agy hook script is not exactly one any Orchestra build wrote (${verdict.reason}); left as it is`);
      } else if (verdict.state === 'symlink') {
        tellOnce(st, 'symlink', `${label}: the agy hook script's path goes through a symbolic link (the file, its hooks folder or .gemini); left as it is (an install writes through it)`);
      } else if (verdict.state === 'unreadable') {
        tellOnce(st, 'unreadable', `${label}: could not read the agy hook script (${verdict.error}); left as it is`);
      }
      st.failures = 0;
      // A script someone else rewrote between the read and the swap is looked at again soon.
      st.nextCheckAtMs = now() + (action === 'changed' ? timings.signalRecheckMs : timings.recheckMs);
    } catch (err) {
      st.failures += 1;
      st.nextCheckAtMs = now() + Math.min(timings.retryMs * 2 ** (st.failures - 1), timings.retryMaxMs);
      verdict = { state: 'error', error: shortError(err) };
      tellOnce(st, 'failed', `${label}: could not check the agy hook script (${verdict.error}); retrying with backoff (logged once)`);
    }
    st.last = {
      at: new Date(st.lastCheckAtMs).toISOString(),
      state: verdict.state,
      version: verdict.version ?? null,
      action,
      ...(verdict.reason ? { reason: verdict.reason } : {}),
      ...(verdict.error ? { error: verdict.error } : {}),
    };
    if (trace) log(`${LOG_PREFIX} trace target=${label} state=${st.last.state} version=${st.last.version ?? '-'} action=${action}`);
    return st.last;
  }

  function due(st, signal) {
    if (st.inFlight) return false;
    const at = now();
    if (at >= st.nextCheckAtMs) return true;
    // New unstamped blocks bring a check forward, but never past a failure's backoff.
    return signal && st.failures === 0 && st.lastCheckAtMs != null && at - st.lastCheckAtMs >= timings.signalRecheckMs;
  }

  /** Check the local install if a check is due; returns its promise (it never rejects), or null. */
  function noteLocal() {
    if (!scope.local || !localScriptPath) return null;
    const st = target('local');
    if (!due(st, false)) return null;
    const logPath = localDebugLogPath || path.join(path.dirname(path.dirname(localScriptPath)), 'antigravity-cli', 'scratch', 'hook-debug.log');
    st.inFlight = inspect(st, 'local', {
      read: async () => readLocalAgyHookScript(localScriptPath, fsImpl),
      upgrade: async (expectSha256, current) => writeAgyHookScriptFile(localScriptPath, current, { expectSha256, fsImpl }),
      stillAllowed: () => scope.local,
      logPaths: [logPath, `${logPath}.1`],
      envDumpNote: ', which can carry secrets from the agent\'s environment',
    }).catch(() => null).finally(() => { st.inFlight = null; });
    return st.inFlight;
  }

  function view(st) {
    if (!st) return null;
    return { checks: st.checks, upgrades: st.upgrades, last: st.last,
      next_check_at: st.nextCheckAtMs ? new Date(st.nextCheckAtMs).toISOString() : null,
      debug_log_env_dumps: st.envDumps };
  }

  /** What the upgrader has done so far, for /api/gemini-hooks/status. */
  function status() {
    const hosts = {};
    for (const [key, st] of targets) if (key.startsWith('remote:')) hosts[key.slice('remote:'.length)] = view(st);
    return { version: AGY_HOOK_SCRIPT_VERSION, scope: { ...scope }, local: view(targets.get('local')), hosts };
  }

  return { scope, noteLocal, status };
}

module.exports = {
  DEFAULT_TIMINGS,
  KNOWN_SCRIPTS,
  agyHookAutoUpgradeScope,
  classifyInstalledAgyHookScript,
  createAgyHookScriptUpgrader,
  ensurePrivateAgyHookDebugLog,
  isLinkedAgyScriptPath,
  isUserOrchestraDataDir,
  readLocalAgyHookScript,
  resolveScriptTarget,
  writeAgyHookScriptFile,
};
