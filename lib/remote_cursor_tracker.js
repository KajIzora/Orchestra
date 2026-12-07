const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

// 2026-07 ssh round: 3000ms exec / 3s connect flaked on a remote Mac's COLD handshake (~2.9s measured),
// making the first call after ControlPersist expiry a coin-flip (SH-3). Control-plane and read calls
// both ride this default, so it covers cold connect + command time with headroom.
const DEFAULT_TIMEOUT_MS = 10000;
const SSH_CONNECT_TIMEOUT_SECONDS = 10;
// Cap on concurrent ssh commands PER HOST per process. The remote sshd allows MaxSessions (default
// 10) simultaneous channels per multiplexed connection; with no cap, overlapping poll passes herd
// past that and every consumer gets "Session open refused by peer" (the 2026-07 ssh-round blocker).
// Each process also gets its OWN ControlMaster socket (see buildSshArgs), so a cap below 10
// guarantees a single process can never saturate its master — and processes can't starve each other.
const SSH_MAX_CONCURRENT_PER_HOST_DEFAULT = 6;
// One retry, off-multiplex: these error shapes mean the command never ran on the remote (mux channel
// refused / connect timed out), so a retry is safe for any command. The retry bypasses the
// ControlMaster entirely (a direct ssh succeeded on every sample while the shared master was
// saturated), so a wedged master degrades to slower-but-working instead of hard failure.
const SSH_TRANSIENT_SETUP_FAILURE_RE =
  /mux_client_request_session|Session open refused by peer|Connection timed out during banner exchange|Operation timed out|Connection refused|Control socket connect/i;
const SSH_RETRY_DELAY_MS = 250;
const DEFAULT_REMOTE_PROJECTS_ROOT = '$HOME/.cursor/projects';

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function normalizePosixAbsolute(p) {
  if (typeof p !== 'string') throw new Error('Path must be a string');
  const trimmed = p.trim();
  if (!trimmed.startsWith('/')) throw new Error('Path must be absolute');
  const normalized = path.posix.normalize(trimmed);
  if (normalized === '.') throw new Error('Path must be absolute');
  return normalized;
}

function normalizeRemoteProjectsRoot(rawRoot) {
  const value = typeof rawRoot === 'string' ? rawRoot.trim() : '';
  if (!value) return DEFAULT_REMOTE_PROJECTS_ROOT;
  if (value.startsWith('$HOME/')) {
    return path.posix.normalize(value);
  }
  return normalizePosixAbsolute(value);
}

function assertValidSshHost(host) {
  const value = typeof host === 'string' ? host.trim() : '';
  if (!value) throw new Error('cursor_remote.host is required');
  if (value.startsWith('-')) throw new Error('cursor_remote.host is invalid');
  if (!/^[A-Za-z0-9._-]+(?:@[A-Za-z0-9._-]+)?$/.test(value)) {
    throw new Error('cursor_remote.host is invalid');
  }
  return value;
}

function assertValidRemoteSource(remote) {
  const source = remote && typeof remote === 'object' ? remote : {};
  const host = assertValidSshHost(source.host);
  const projects_root = normalizeRemoteProjectsRoot(source.projects_root);
  return { host, projects_root };
}

let sshControlDirReady = false;
let sshControlDir = null;

function getSshControlDirCandidates() {
  const uid =
    typeof process.getuid === 'function' && Number.isInteger(process.getuid()) ? String(process.getuid()) : 'user';
  return [path.join('/tmp', `orchestra-ssh-${uid}`), path.join(os.tmpdir(), 'orchestra-ssh')];
}

// Per-process socket tag: the dev server, the stable app, and each harness run get their OWN
// ControlMaster (own TCP connection → own remote MaxSessions budget) instead of all multiplexing
// over one shared connection keyed only by host+port+user. ControlPersist=60s reaps idle masters,
// so per-pid sockets don't accumulate. Overridable for tests / stable instance naming.
function sshControlInstanceTag() {
  const env = String(process.env.ORCHESTRA_SSH_INSTANCE || '').trim();
  if (env && /^[A-Za-z0-9_-]{1,16}$/.test(env)) return env;
  return String(process.pid);
}

function isShortEnoughControlPath(controlDir) {
  // OpenSSH expands %C to a SHA1 hash (40 hex chars) and Unix-domain socket
  // paths commonly cap out around 104 bytes on macOS.
  return Buffer.byteLength(path.join(controlDir, `cm-${sshControlInstanceTag()}-${'x'.repeat(40)}`)) < 100;
}

function ensureSshControlDir() {
  if (sshControlDirReady && sshControlDir) return sshControlDir;
  for (const candidate of getSshControlDirCandidates()) {
    if (!isShortEnoughControlPath(candidate)) continue;
    try {
      fs.mkdirSync(candidate, { recursive: true, mode: 0o700 });
      try {
        fs.chmodSync(candidate, 0o700);
      } catch {
        // Best effort; OpenSSH will reject unsafe permissions if they matter.
      }
      sshControlDir = candidate;
      sshControlDirReady = true;
      return sshControlDir;
    } catch {
      // Try the next candidate, then fall through and run without multiplexing.
    }
  }
  return '';
}

function buildSshArgs(host, remoteCommand, opts = {}) {
  const controlDir = ensureSshControlDir();
  const args = [
    '-o',
    'BatchMode=yes',
    '-o',
    `ConnectTimeout=${SSH_CONNECT_TIMEOUT_SECONDS}`,
  ];
  // `pty: true` forces sshd to allocate a tty even though our parent has none (`-tt`). That is what
  // gives the remote command its own macOS *security session*: a keychain unlocked inside a plain
  // multiplexed exec channel does not reach a process started in that channel (K12, a remote Mac,
  // 2026-09-22: `security unlock-keychain` returns 0 and cursor-agent still reports the login
  // keychain locked). Default OFF, so every existing caller's argv is byte-identical.
  if (opts.pty) args.unshift('-tt');
  if (opts.direct) {
    // Bypass multiplexing entirely (and any ~/.ssh/config ControlMaster): the retry path for a
    // saturated/wedged master. Slower (full handshake) but immune to channel exhaustion.
    args.push('-o', 'ControlMaster=no', '-o', 'ControlPath=none');
  } else if (sshControlDirReady && controlDir) {
    args.push(
      '-o',
      'ControlMaster=auto',
      '-o',
      `ControlPath=${path.join(controlDir, `cm-${sshControlInstanceTag()}-%C`)}`,
      '-o',
      'ControlPersist=60s'
    );
  }
  args.push(host, remoteCommand);
  return args;
}

function sshMaxConcurrentPerHost() {
  const n = Number.parseInt(process.env.ORCHESTRA_SSH_MAX_CONCURRENT_PER_HOST || '', 10);
  return Number.isFinite(n) && n > 0 ? n : SSH_MAX_CONCURRENT_PER_HOST_DEFAULT;
}

// host -> { active: number, queue: Array<() => void> }. Module-level so every runner in the
// process (all trackers, all hook installers, the harness remote reader) shares one budget per host.
const sshHostSlots = new Map();

function acquireSshSlot(host) {
  let slot = sshHostSlots.get(host);
  if (!slot) {
    slot = { active: 0, queue: [] };
    sshHostSlots.set(host, slot);
  }
  if (slot.active < sshMaxConcurrentPerHost()) {
    slot.active += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    slot.queue.push(resolve);
  });
}

function releaseSshSlot(host) {
  const slot = sshHostSlots.get(host);
  if (!slot) return;
  const next = slot.queue.shift();
  if (next) {
    // Hand the slot to the next waiter without decrementing (the slot transfers).
    next();
    return;
  }
  slot.active = Math.max(0, slot.active - 1);
  if (slot.active === 0 && slot.queue.length === 0) sshHostSlots.delete(host);
}

// Remote reads here are bulk by nature (base64 transcript heads/tails, store.db blob dumps). Node's
// 1MB default silently turned an oversized read into a THROWN exec — the cursor-cli continuation
// gate's sibling scan hit exactly that on a host with a long transcripts history (~1.33MB payload),
// and the swallowed error cost a −57s sub-agent false clear. Callers should keep payloads bounded
// (scanSurfaces filters by linked_floor remotely); this ceiling is the backstop so an over-budget
// read degrades into a slow read, not an invisible permanent failure.
const SSH_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

// `input` (optional): bytes for the remote command's stdin (arguments that must not appear in the
// remote process list, e.g. lib/remote_claude_account_limits.js). Without it stdin is left as before.
function execSshOnce(execFileImpl, args, timeoutMs, input) {
  return new Promise((resolve, reject) => {
    const child = execFileImpl(
      'ssh',
      args,
      { timeout: timeoutMs, maxBuffer: SSH_MAX_BUFFER_BYTES },
      (err, stdout, stderr) => {
        if (err) {
          const msg = (stderr || err.message || 'ssh command failed').trim();
          reject(new Error(msg));
          return;
        }
        resolve(stdout || '');
      }
    );
    if (input != null && child && child.stdin && typeof child.stdin.end === 'function') {
      child.stdin.on?.('error', () => {}); // a remote that exits early must not crash the writer
      child.stdin.end(String(input));
    }
  });
}

function isTransientSshSetupFailure(message) {
  return SSH_TRANSIENT_SETUP_FAILURE_RE.test(String(message || ''));
}

/**
 * TEST-MODE GUARD (2026-10-18 review MEDIUM-1): every runner refuses while ORCHESTRA_TEST_MODE=1 (read
 * per call) unless the caller injected its own `execFileImpl` (tests exercising the transport with a
 * fake) or passed `{ allowInTestMode: true }`. Every lib function that defaults to createSshRunner()
 * when no runner is handed in therefore refuses in a test run too, not only the runners server.js
 * builds (testModeRefusingSshRunner). The lib's direct `ssh` spawns outside these runners call
 * refuseSshInTestMode below (delta review N7); a test that runs WITHOUT test mode is not covered.
 */
function sshRefusedInTestMode(execFileImpl, options) {
  return execFileImpl === undefined && !(options && options.allowInTestMode === true)
    && process.env.ORCHESTRA_TEST_MODE === '1';
}

/**
 * The one test-mode refusal for the lib's DIRECT `ssh` spawns (background-port cleanup, remote Codex
 * hook trust, the Codex app-server and Grok ACP launchers, the Claude Code SSH session; delta review
 * N7). Throws while ORCHESTRA_TEST_MODE=1 (read per call); a no-op otherwise, so behaviour outside a
 * test run is unchanged. Tests that exercise those paths inject their own runner or spawn.
 */
const SSH_TEST_MODE_REFUSAL = 'ssh is disabled in test mode';
function refuseSshInTestMode() {
  if (process.env.ORCHESTRA_TEST_MODE === '1') throw new Error(SSH_TEST_MODE_REFUSAL);
}

function createSshRunner(execFileImpl, options = {}) {
  const impl = typeof execFileImpl === 'function' ? execFileImpl : execFile;
  // opts.input: the remote command's stdin (see execSshOnce).
  return async function runSsh(host, remoteCommand, timeoutMs = DEFAULT_TIMEOUT_MS, opts = {}) {
    if (sshRefusedInTestMode(execFileImpl, options)) throw new Error('ssh is disabled in test mode');
    const input = opts && opts.input != null ? opts.input : undefined;
    await acquireSshSlot(host);
    try {
      try {
        return await execSshOnce(impl, buildSshArgs(host, remoteCommand), timeoutMs, input);
      } catch (err) {
        // Only retry failures where the remote command never ran (mux refusal / connect timeout),
        // and go direct so a saturated ControlMaster can't refuse the retry too.
        if (!isTransientSshSetupFailure(err && err.message)) throw err;
        await new Promise((resolve) => setTimeout(resolve, SSH_RETRY_DELAY_MS));
        return await execSshOnce(impl, buildSshArgs(host, remoteCommand, { direct: true }), timeoutMs, input);
      }
    } finally {
      releaseSshSlot(host);
    }
  };
}

module.exports = {
  refuseSshInTestMode,
  SSH_TEST_MODE_REFUSAL,
  DEFAULT_TIMEOUT_MS,
  assertValidSshHost,
  assertValidRemoteSource,
  createSshRunner,
  buildSshArgs,
  isTransientSshSetupFailure,
  sshMaxConcurrentPerHost,
  SSH_MAX_CONCURRENT_PER_HOST_DEFAULT,
  shellQuote,
};
