'use strict';

/*
 * Live-feed TERMINAL tail adapter — §3.1 Terminal output capture (FollowUps.md).
 *
 * A plain terminal process sits at tier 0 today: the feed knows only PID liveness ("running" /
 * "exited"). This adapter enriches a linked terminal PROCESS watch with what the command is
 * actually printing — command lifecycle → the activity register (tool_start / tool_end), output
 * tail → notes — lifting the row to tier 2 the moment a live output source attaches.
 *
 * Unlike the codex / cowork / grok / agy tail adapters (which READ a transcript file on disk), a
 * terminal's output is PUSHED to us: a companion producer POSTs command_start / output /
 * command_exit to /api/terminal/event (the Cursor shell-integration extension in Phase 2; the
 * Terminal.app / iTerm2 pollers and the file-redirect fallback in a later pass). `ingest()`
 * buffers those events by the producer's stable terminal_id; `pump()` — the tailAdapters-seam
 * entry point — matches a buffer to the polling task's process watch (by pid / pgid / tty),
 * drains it into the shared ring, and stamps `terminal_source` on the watch so liveTierForWatch
 * bumps the rung.
 *
 * Seam contract (same shape as the other tail adapters): { pump, prime, drop, size }, plus the
 * push-side { ingest, getToken, verifyToken } the endpoint calls. pump is synchronous,
 * non-blocking, and NEVER throws — a bad producer can never break a task's feed.
 */

const { execFile } = require('node:child_process');
const { CAPS, clamp } = require('./live_turn_normalizer');
const { normTty } = require('./tty_resolver');
const { diffSnapshot } = require('./terminal_scrape_diff');
const { readRemoteDockerLogs: defaultReadRemoteDockerLogs, processStartedAtMs } = require('./process_tracker');
const { assertValidRemoteSource } = require('./remote_cursor_tracker');
const { readTerminalText: defaultReadTerminalText } = require('./terminal_applescript');
const { discoverOutputFile: defaultDiscoverOutputFile, readFileTail: defaultReadFileTail } = require('./terminal_file_tail');
const { readRemoteOutputTail: defaultReadRemoteOutputTail } = require('./terminal_remote_file_tail');

// SSH file-redirect fallback: how far the remote process's etime-derived start may sit from the
// watch's own linked start (both are this Mac's clock minus a remote elapsed time, each truncated to
// whole seconds and late by its own ssh round trip; the link's round trip is bounded by its 4 s
// timeout). The current poll's measured round trip is added on top.
const REMOTE_BIRTH_TOLERANCE_MS = 5000;
// Remote readings that mean the linked process or its output file can no longer be shown: the
// source label is withdrawn (an unknown reading, never an end). Transport failures keep the label.
const REMOTE_FILE_IDENTITY_LOSS = new Set(['PID_GONE', 'PID_CHANGED', 'BIRTH_MISMATCH', 'NO_FILE',
  'FILE_MISSING', 'FILE_MISMATCH', 'FILE_CHANGED', 'BAD_PATH', 'BAD_INODE']);
// MEDIUM-4: a process whose stdout is a tty or pipe (NO_FILE, the common case) is re-probed after
// 30 s, then every 60 s, instead of one remote ps/lsof/stat exec per poll; PID_GONE stops the remote
// reads until the binding changes (a new binding starts a new pull state).
const REMOTE_NO_FILE_RETRY_MS = 30 * 1000;
const REMOTE_NO_FILE_MAX_RETRY_MS = 60 * 1000;

// Global off-switch (SSH-frugal / privacy parity with ORCHESTRA_LIVEFEED_CODEX_ROLLOUT_NOTES):
// ORCHESTRA_LIVEFEED_TERMINAL=0 makes both ingest() and pump() no-op. Read per call so a live
// server responds to the toggle without a restart (tests flip it around a single call).
function envEnabled() {
  const v = String(process.env.ORCHESTRA_LIVEFEED_TERMINAL == null ? '' : process.env.ORCHESTRA_LIVEFEED_TERMINAL)
    .trim()
    .toLowerCase();
  return !(v === '0' || v === 'false' || v === 'no' || v === 'off');
}

// Separately gate the Terminal.app / iTerm2 screen-scrape PULL — it triggers a one-time macOS
// Automation permission prompt. ORCHESTRA_LIVEFEED_TERMINAL_SCRAPE=0 disables just that, leaving
// the Cursor push path (and the file-redirect fallback) on.
function scrapeEnabled() {
  const v = String(process.env.ORCHESTRA_LIVEFEED_TERMINAL_SCRAPE == null ? '' : process.env.ORCHESTRA_LIVEFEED_TERMINAL_SCRAPE)
    .trim()
    .toLowerCase();
  return !(v === '0' || v === 'false' || v === 'no' || v === 'off');
}

// Gate the file-redirect fallback (tailing a process's stdout/stderr file): set
// ORCHESTRA_LIVEFEED_TERMINAL_FILE=0 to disable reading redirected output files.
function fileEnabled() {
  const v = String(process.env.ORCHESTRA_LIVEFEED_TERMINAL_FILE == null ? '' : process.env.ORCHESTRA_LIVEFEED_TERMINAL_FILE)
    .trim()
    .toLowerCase();
  return !(v === '0' || v === 'false' || v === 'no' || v === 'off');
}

// How often (ms) a task's terminal window is re-scraped; osascript is comparatively expensive.
// Reduced from 1500ms to capture more output from fast-running processes. At 800ms, we catch
// most output while still avoiding excessive osascript calls. If output is very fast (>1000
// lines/sec), some lines may still be missed — that's acceptable since user visibility >> total
// capture; the important lines (start, end, errors) are almost always visible in a 1.5s window.
const DEFAULT_PULL_DEBOUNCE_MS = 800;

// The only watch kind this adapter enriches. A process watch carries pid / pgid / tty / cwd
// (watch_tracker.defaultProcessTracking) — the identity POSTed events are matched against.
function isTerminalWatch(wt) {
  return !!(wt && typeof wt === 'object' && wt.kind === 'process');
}

// All existing terminal producers identify LOCAL processes. A remote PID/TTY is not
// a local terminal identity; the only explicit remote output route here is configured Docker logs.
function isLocalTerminalWatch(wt) {
  return isTerminalWatch(wt) && (!wt.source || wt.source === 'local') && !wt.host && !wt.remote_host;
}

function terminalBindingKey(wt) {
  return JSON.stringify([wt?.source || 'local', wt?.host || '', wt?.remote_host || '', wt?.pid ?? null,
    wt?.pgid ?? null, normTty(wt?.tty || ''), wt?.cwd || '', wt?.command || '', wt?.started_at_ms ?? null,
    wt?.linked_at || '', wt?.process_start_token || wt?.os_start_token || '', wt?.projects_root || '', wt?.completion || null]);
}

const VALID_EVENTS = new Set(['command_start', 'output', 'command_exit']);

// Cap concurrently-tracked terminals; the oldest-touched is evicted first so a runaway producer
// can never grow this unbounded. Real use is single digits.
const DEFAULT_MAX_TERMINALS = 64;

// One output chunk can be arbitrarily large (a producer that batches a whole build log). Keep
// only the last N non-empty lines of a chunk as notes — the ring's own 300/turn FIFO bounds the
// rest, and the feed is a live TAIL, so the newest lines are what matter.
const MAX_NOTE_LINES_PER_CHUNK = 40;

// Full-screen (alternate-screen) programs — top, htop, vim, less — repaint via cursor-addressed
// escapes that are meaningless as line notes. Detect the alt-screen ENTER and collapse the rest
// of that command's output to one marker note (the §3.1 "reduce to 'command ran'" caveat).
const ALT_SCREEN_ENTER = /\x1b\[\?(?:1049|1047|47)h/;
const ALT_SCREEN_NOTE = '⛶ full-screen program — live output hidden';

// Strip ANSI OSC / CSI sequences + stray control chars so notes read as plain text. \t and \n are
// preserved by the control-char class (output is split on \n before cleaning; \t is trimmed if
// trailing). Bounded, linear; ordinary printable text is left intact.
const ANSI_OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const CTRL = /[\x00-\x08\x0b-\x1f\x7f]/g;

function cleanLine(text) {
  return String(text == null ? '' : text)
    .replace(ANSI_OSC, '')
    .replace(ANSI_CSI, '')
    .replace(CTRL, '')
    .replace(/[ \t]+$/, '');
}

// The register "name" is the program (argv0 basename); detail carries the whole command line.
function commandName(command) {
  const s = String(command || '').trim();
  if (!s) return 'shell';
  const first = s.split(/\s+/)[0] || 'shell';
  const base = first.split('/').pop() || first;
  return base.slice(0, 60) || 'shell';
}

function nowMs() {
  return Date.now();
}

// Cheap, synchronous liveness probe (no `ps` spawn): signal 0 tests existence without delivering a
// signal. ESRCH → the process is gone; EPERM → it exists but is owned by another user (still alive).
// The adapter uses this to evict a buffer whose reporting SHELL pid has exited: macOS recycles tty
// device numbers, so a dead shell's tty can be reassigned to an unrelated process — and an evicted-
// stale buffer can never cross-bind that old command's output into the new watch.
function defaultIsProcessAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return true; // unknown pid → don't treat as stale
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return !!(err && err.code === 'EPERM');
  }
}

// Native local process identity. Output and total acquisition time are bounded;
// lstart is an opaque birth token, never an inferred feed clock.
function parseLocalTerminalProcessProof(text, expectedPid) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > 8192) return null;
  const rows = text.trim().split(/\n/);
  if (rows.length !== 1) return null;
  const m = rows[0].match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+((?:\S+\s+){4}\S+)\s+(.+)$/);
  if (!m || Number(m[1]) !== Number(expectedPid)) return null;
  const [pid, ppid, pgid] = m.slice(1,4).map(Number);
  if (![pid,ppid,pgid].every(Number.isSafeInteger) || pid <= 0 || ppid < 0 || pgid <= 0) return null;
  return {pid, ppid, pgid, tty:normTty(m[4]), start_token:m[5].replace(/\s+/g,' '), command:m[6].trim()};
}
function readLocalTerminalProcessProof(pid, options = {}) {
  if (!Number.isSafeInteger(Number(pid)) || Number(pid) <= 0) return Promise.resolve(null);
  const timeout = Math.min(1000, Math.max(1, options.timeoutMs || 1000));
  return new Promise(resolve => execFile('ps', ['-p',String(pid),'-o','pid=,ppid=,pgid=,tty=,lstart=,args='],
    {encoding:'utf8',timeout,maxBuffer:Math.min(8192,Math.max(1,options.maxBuffer || 8192)),env:{...process.env,LC_ALL:'C'}}, (error,stdout) =>
      resolve(error ? null : parseLocalTerminalProcessProof(stdout,pid))));
}
function exactTerminalCommand(a,b) {
  const normalized = value => String(value || '').trim();
  a = normalized(a); b = normalized(b);
  if (!a || !b) return false;
  if (a === b) return true;
  // Only argv0's directory may differ (native absolute executable vs typed name).
  // Preserve every argument; never a substring, bare tool-name or shell-text join.
  const split = value => { const m=value.match(/^(\S+)(\s+.*)?$/); return m && [m[1],m[2]||'']; };
  const interpreter=/^(?:bash|zsh|sh|dash|ksh|python(?:\d+(?:\.\d+)?)?|node|ruby|perl)$/;
  const script = value => {const m=value.match(/^(\S+)\s+(\/\S+(?:\s+.*)?)$/);return m && interpreter.test(m[1].split('/').pop()) ? m[2] : null;};
  if (script(a)===b || script(b)===a) return true;
  const x=split(a),y=split(b);
  return !!(x && y && x[0].split('/').pop() === y[0].split('/').pop() && x[1] === y[1]
    && (x[0] === y[0] || !x[0].includes('/') || !y[0].includes('/')));
}

function createTerminalTailAdapter(opts = {}) {
  const ring = opts.ring;
  if (!ring || typeof ring.append !== 'function') {
    throw new Error('createTerminalTailAdapter requires a ring with append()');
  }
  const readLocalProcess = typeof opts.readLocalProcessProof === 'function' ? opts.readLocalProcessProof : readLocalTerminalProcessProof;
  const token = typeof opts.token === 'string' ? opts.token : '';
  const maxTerminals = Number.isFinite(opts.maxTerminals) ? opts.maxTerminals : DEFAULT_MAX_TERMINALS;
  // Optional pid→tty resolver (server injects a `ps`-based one). The extension reports the
  // terminal's SHELL pid; the picker links a CHILD process by its tty. Resolving the shell pid to
  // its tty lets a buffer match a picker-linked watch by terminal device even when the pids differ.
  const resolveTty = typeof opts.resolveTty === 'function' ? opts.resolveTty : null;
  // PULL source: read a Terminal.app / iTerm2 tab's text by tty (screen-scrape → notes) for a
  // process watch with NO Cursor push source. Injected for tests; the default is macOS-only.
  const readTerminalText = typeof opts.readTerminalText === 'function' ? opts.readTerminalText
    : process.platform === 'darwin' ? defaultReadTerminalText : null;
  // File-redirect fallback readers (injected for tests; defaults use lsof + a bounded file tail).
  const discoverOutputFile = typeof opts.discoverOutputFile === 'function' ? opts.discoverOutputFile : defaultDiscoverOutputFile;
  const readFileTail = typeof opts.readFileTail === 'function' ? opts.readFileTail : defaultReadFileTail;
  const readRemoteDockerLogs = typeof opts.readRemoteDockerLogs === 'function' ? opts.readRemoteDockerLogs : defaultReadRemoteDockerLogs;
  const runSsh = typeof opts.runSsh === 'function' ? opts.runSsh : undefined;
  // SSH twin of the file-redirect fallback (lib/terminal_remote_file_tail.js): one bounded remote
  // lsof + byte-offset tail per poll through the shared ssh runner. Without a runner (or an injected
  // reader) there is no remote file read at all.
  const readRemoteOutputTail = typeof opts.readRemoteOutputTail === 'function' ? opts.readRemoteOutputTail
    : runSsh ? defaultReadRemoteOutputTail : null;
  const nowFn = typeof opts.now === 'function' ? opts.now : Date.now;
  const remoteTimeoutMs = Number.isFinite(opts.remoteTimeoutMs) ? Math.min(10000, Math.max(250, opts.remoteTimeoutMs)) : 4000;
  const pullDebounceMs = Number.isFinite(opts.pullDebounceMs) ? opts.pullDebounceMs : DEFAULT_PULL_DEBOUNCE_MS;
  // Injected for tests; the default is a sync signal-0 existence check. Used to drop buffers whose
  // reporting shell has exited before their (possibly recycled) tty/pid can mis-bind a new watch.
  const isProcessAlive = typeof opts.isProcessAlive === 'function' ? opts.isProcessAlive : defaultIsProcessAlive;

  /**
   * @type {Map<string, {
   *   identity: {pid: ?number, pgid: ?number, tty: string, cwd: string},
   *   sourceLabel: string,
   *   boundTaskId: ?string,
   *   pending: Array<object>,   // ring events queued for the next pump drain
   *   altScreen: boolean,       // current command switched to the alternate screen
   *   openName: ?string,        // register name of the in-flight command (for its tool_end)
   *   touchedAt: number,
   * }>}
   */
  const terminals = new Map();
  // Per-task PULL state (screen-scrape): the diff anchor, a debounce clock, and a non-overlap
  // guard so a slow osascript read is skipped, not stacked.
  const pullState = new Map();
  const taskBindings = new Map();
  // Source envelopes carry a stable terminal ID, but output/exit have no command
  // ID. Keep their observed command-start epoch private; never invent a native ID.
  const eventScopes = new WeakMap();
  function queue(buf, event, scope = buf.commandScope) { eventScopes.set(event, scope); buf.pending.push(event); }

  function currentBinding(taskId, wt) {
    const key = terminalBindingKey(wt), entry = typeof ring.ensure === 'function' ? ring.ensure(taskId) : ring;
    const prior = taskBindings.get(taskId);
    if (prior && (prior.key !== key || prior.entry !== entry)) {
      pullState.delete(taskId);
      for (const [id, buf] of terminals) if (buf.boundTaskId === taskId) terminals.delete(id);
      delete wt.terminal_source; delete wt.terminal_source_at;
    }
    const binding = prior && prior.key === key && prior.entry === entry ? prior : { key, entry };
    binding.wt = wt; taskBindings.set(taskId, binding);
    return binding;
  }

  function bindingIsCurrent(taskId, binding, wt) {
    return taskBindings.get(taskId) === binding && terminalBindingKey(wt) === binding.key
      && terminalBindingKey(binding.wt) === binding.key
      && (typeof ring.ensure !== 'function' || ring.ensure(taskId) === binding.entry);
  }

  function evictIfNeeded() {
    while (terminals.size > maxTerminals) {
      let oldestKey = null;
      let oldestAt = Infinity;
      for (const [k, v] of terminals) {
        if (v.touchedAt < oldestAt) {
          oldestAt = v.touchedAt;
          oldestKey = k;
        }
      }
      if (oldestKey == null) break;
      terminals.delete(oldestKey);
    }
  }

  function bufferFor(terminalId) {
    let buf = terminals.get(terminalId);
    if (!buf) {
      buf = {
        identity: { pid: null, pgid: null, tty: '', cwd: '' },
        commandScope: { nativeStart: false, startMs: null, command: '', identity: null },
        commandLeases: new Map(), commandScopes: new Map(), legacyStarts: 0, lastExplicitOrdinal: 0,
        sourceLabel: '',
        boundTaskId: null,
        pending: [],
        altScreen: false,
        openName: null,
        touchedAt: nowMs(),
        ttyTried: false, // resolved the shell pid → tty at most once per terminal
        ttyReady: null, // the resolution promise (exposed for tests)
      };
      terminals.set(terminalId, buf);
      evictIfNeeded();
    }
    return buf;
  }

  function mergeIdentity(buf, body) {
    const id = buf.identity;
    if (Number.isFinite(body.pid)) id.pid = Number(body.pid);
    if (Number.isFinite(body.pgid)) id.pgid = Number(body.pgid);
    if (typeof body.tty === 'string' && body.tty.trim()) id.tty = body.tty.trim();
    if (typeof body.producer_start_token === 'string' && body.producer_start_token.length <= 128 && body.producer_start_token.trim()) id.start_token = body.producer_start_token.trim().replace(/\s+/g,' ');
    if (typeof body.cwd === 'string' && body.cwd.trim()) id.cwd = body.cwd.trim();
    if (typeof body.source === 'string' && body.source.trim()) buf.sourceLabel = body.source.trim().slice(0, 32);
  }

  // Resolve this terminal's tty from its (shell) pid, once, in the background. Sets identity.tty so
  // a picker-linked watch — which keys on the CHILD process's tty, not the shell pid — can match.
  // Fire-and-forget: the tty lands on identity for a later poll; ingest stays fast, never throws.
  function maybeResolveTty(buf) {
    if (!resolveTty || buf.ttyTried || buf.identity.tty || buf.identity.pid == null) return;
    buf.ttyTried = true;
    const resolvingPid = buf.identity.pid;
    buf.ttyReady = Promise.resolve()
      .then(() => resolveTty(buf.identity.pid))
      .then((t) => {
        if (t && !buf.identity.tty && buf.identity.pid === resolvingPid && [...terminals.values()].includes(buf)) {
          buf.identity.tty = String(t);
          for (const scope of new Set([buf.commandScope, ...buf.pending.map(e => eventScopes.get(e))])) {
            if (scope?.identity?.pid === resolvingPid && !scope.identity.tty) scope.identity.tty = String(t);
          }
        }
      })
      .catch(() => {});
  }

  // Queue one output chunk's lines as note events, honoring the alt-screen collapse.
  function pushOutput(buf, rawText, absMs, scope = buf.commandScope) {
    if (scope.altScreen) return; // already collapsed for this command
    const raw = String(rawText == null ? '' : rawText);
    if (ALT_SCREEN_ENTER.test(raw)) {
      scope.altScreen = true;
      queue(buf, { abs_ms: absMs, kind: 'note', text: ALT_SCREEN_NOTE }, scope);
      return;
    }
    const lines = [];
    for (const rawLine of raw.split('\n')) {
      const line = cleanLine(rawLine);
      if (line) lines.push(line);
    }
    const tail = lines.length > MAX_NOTE_LINES_PER_CHUNK ? lines.slice(-MAX_NOTE_LINES_PER_CHUNK) : lines;
    for (const line of tail) {
      queue(buf, { abs_ms: absMs, kind: 'note', text: clamp(line, CAPS.noteText) }, scope);
    }
  }

  /**
   * Ingest one POSTed terminal event. Maps it to ring events queued on the terminal's buffer;
   * pump() drains them once the terminal is matched to a task. Never throws.
   * @returns {{ok: boolean, error?: string, disabled?: boolean}}
   */
  function ingest(body = {}) {
    const debug = process.env.ORCHESTRA_TERMINAL_DEBUG === '1';
    if (!envEnabled()) return { ok: true, disabled: true };
    if (!body || typeof body !== 'object') return { ok: false, error: 'body must be an object' };
    if (body.source === 'ssh' || body.host || body.remote_host || body.execution_host
      || Object.hasOwn(body,'execution_source') && body.execution_source !== 'local') return { ok: false, error: 'terminal producer must identify a local source' };
    const event = typeof body.event === 'string' ? body.event : '';
    if (!VALID_EVENTS.has(event)) return { ok: false, error: `unknown event: ${event}` };
    const terminalId = typeof body.terminal_id === 'string' ? body.terminal_id.trim() : '';
    if (!terminalId) return { ok: false, error: 'terminal_id required' };
    const commandId = body.command_id;
    const ordinalText = typeof commandId === 'string' && commandId.startsWith(`observer:${terminalId}:`)
      ? commandId.slice(`observer:${terminalId}:`.length) : '';
    const commandOrdinal = /^[1-9]\d{0,10}$/.test(ordinalText) ? Number(ordinalText) : null;
    if (Object.hasOwn(body,'command_id') && (typeof commandId !== 'string' || !/^[A-Za-z0-9_.:-]{1,200}$/.test(commandId)
      || body.command_id_source !== 'vscode-execution-observer' || !Number.isSafeInteger(commandOrdinal)) || Object.hasOwn(body,'command_id_source') && !commandId)
      return { ok: false, error: 'invalid execution observer identity' };
    if (debug) console.log(`[adapter] ingest: event=${event}, terminal_id=${terminalId}, pid=${body.pid}, tty=${body.tty}`);
    try {
      let buf = bufferFor(terminalId);
      // A replacement producer cannot reuse a former terminal's task lease.
      const changedIdentity = ['pid','pgid'].some(k => Number.isFinite(body[k]) && buf.identity[k] != null && Number(body[k]) !== buf.identity[k])
        || typeof body.producer_start_token === 'string' && buf.identity.start_token && body.producer_start_token.trim().replace(/\s+/g,' ') !== buf.identity.start_token
        || typeof body.tty === 'string' && body.tty.trim() && buf.identity.tty && normTty(body.tty) !== normTty(buf.identity.tty)
        || typeof body.source === 'string' && body.source.trim() && buf.sourceLabel && body.source.trim().slice(0,32) !== buf.sourceLabel;
      if (changedIdentity) { terminals.delete(terminalId); buf = bufferFor(terminalId); }
      buf.touchedAt = nowMs();
      mergeIdentity(buf, body);
      maybeResolveTty(buf);
      const absMs = Number.isFinite(body.t) ? Number(body.t) : nowMs();
      if (!buf.commandScope.identity) buf.commandScope.identity = { ...buf.identity };
      if (event !== 'command_start' && commandId && !buf.commandScopes.has(commandId)) return { ok: true, ignored: true };
      if (event !== 'command_start' && !commandId && (buf.legacyStarts > 1 || buf.commandScopes.size)) return { ok: true, ignored: true };
      const eventScope = commandId ? buf.commandScopes.get(commandId) : buf.commandScope;
      if (event === 'command_start') {
        const command = typeof body.command === 'string' ? body.command : '';
        if (commandId && buf.commandScopes.has(commandId)) {
          const prior = buf.commandScopes.get(commandId);
          return prior.command === command && prior.startMs === absMs
            ? { ok: true, ignored: true } : { ok: false, error: 'reused execution observer identity' };
        }
        if (commandId && commandOrdinal <= buf.lastExplicitOrdinal) return { ok: false, error: 'stale execution observer identity' };
        if (commandId && buf.commandScopes.size >= 64) {
          const stale = [...buf.commandScopes].find(([,scope]) => scope !== buf.commandScope && !buf.pending.some(e=>eventScopes.get(e)===scope));
          if (!stale) return { ok: false, error: 'execution observer scope cap' };
          buf.commandScopes.delete(stale[0]); buf.commandLeases.delete(stale[1]);
        }
        buf.commandScope = { nativeStart: true, startMs: absMs, command: command.slice(0,4000), identity: { ...buf.identity },
          ...(commandId ? { commandId } : {}), name: commandName(command) };
        if (commandId) { buf.commandScopes.set(commandId,buf.commandScope); buf.lastExplicitOrdinal = commandOrdinal; } else buf.legacyStarts++;
        if (buf.boundBinding) {
          const owner = buf.boundBinding, watch = owner.wt;
          const child = buf.identity.pid == null || Number(buf.identity.pid) !== Number(watch?.pid);
          const afterEnd = Number.isFinite(watch?.ended_at_ms) && absMs > watch.ended_at_ms;
          if (child || afterEnd) { buf.boundTaskId = null; buf.boundBinding = null; }
          else { buf.commandLeases.set(buf.commandScope, owner); owner.pushCommandScope = buf.commandScope; }
        }
        buf.altScreen = false;
        buf.openName = commandName(command);
        // A command is a TURN: the prompt resets the ring (so each command's ring is bounded
        // separately and a chatty build can't evict the register), then tool_start opens the
        // register line "running".
        queue(buf, { abs_ms: absMs, kind: 'prompt', text: clamp(command || buf.openName, CAPS.promptText),
          full_prompt: command ? command.slice(0, 4000) : null,
          prompt_origin: command ? 'human' : 'adapter_placeholder' });
        queue(buf, { abs_ms: absMs, kind: 'tool_start', name: buf.openName, detail: clamp(command, CAPS.detail) });
      } else if (event === 'output') {
        pushOutput(buf, body.output, absMs, eventScope);
      } else if (event === 'command_exit') {
        if (eventScope.endEmitted) return { ok: true, ignored: true };
        eventScope.endEmitted = true;
        const code = Number.isFinite(body.exit_code) ? Number(body.exit_code) : null;
        const name = eventScope.name || commandName(body.command || '');
        let detail = code == null ? '' : code === 0 ? 'exit 0' : `exit ${code}`;
        if (Number.isFinite(body.duration_ms)) {
          const ms = `${Math.round(Number(body.duration_ms))}ms`;
          detail = detail ? `${detail} · ${ms}` : ms;
        }
        queue(buf, {
          abs_ms: absMs,
          kind: 'tool_end',
          name,
          detail: clamp(detail, CAPS.detail),
          ...(code == null ? {} : { ok: code === 0 }),
        }, eventScope);
        buf.altScreen = false;
        buf.openName = null;
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : 'ingest failed' };
    }
  }

  // Candidate selection is intentionally weaker than admission: it only decides
  // whether to attempt native ancestry proof, never whether to serve any output.
  function identityMatches(identity, wt) {
    if (!identity || !isLocalTerminalWatch(wt)) return false;
    if (identity.pid != null && Number(wt.pid) === identity.pid) {
      if (identity.pgid != null && wt.pgid != null && Number(wt.pgid) !== identity.pgid) return false;
      const birth=wt.process_start_token || wt.os_start_token;
      if (wt.process_start_token && wt.os_start_token && wt.process_start_token!==wt.os_start_token) return false;
      return !birth || identity.start_token===birth;
    }
    return !!(identity.tty && wt.tty && normTty(identity.tty) === normTty(wt.tty));
  }
  function maybeProveChild(taskId, wt, binding, termId, buf) {
    const birth = wt.process_start_token || wt.os_start_token;
    if (wt.process_start_token && wt.os_start_token && wt.process_start_token !== wt.os_start_token) return null;
    if (!birth || !buf.identity.start_token || !Number.isSafeInteger(wt.pid) || !Number.isSafeInteger(buf.identity.pid)) return null;
    const scopes = [...new Set([buf.commandScope,...buf.commandScopes.values(),...buf.pending.map(e=>eventScopes.get(e))])];
    const signature = scopes.map(s=>s?.commandId || `${s?.startMs}:${s?.command}`).join('|');
    const prior = binding.childProof;
    if (prior && prior.buf === buf && prior.signature === signature) {
      if (prior.scope && Date.now()-prior.verifiedAt < 1000) return prior.scope;
      if (prior.reading || Date.now()-prior.at < 1000) return null;
    }
    const proof = {buf, signature, at:Date.now(), reading:true, scope:null};
    binding.childProof=proof;
    const watch={...wt}, identity={...buf.identity}, turn=binding.entry.turn_id, deadline=Date.now()+1000;
    const current=()=>envEnabled() && bindingIsCurrent(taskId,binding,wt) && binding.childProof===proof
      && terminals.get(termId)===buf && binding.entry.turn_id===turn && !wt.ended_at_ms
      && signature === [...new Set([buf.commandScope,...buf.commandScopes.values(),...buf.pending.map(e=>eventScopes.get(e))])]
        .map(s=>s?.commandId || `${s?.startMs}:${s?.command}`).join('|');
    proof.promise=Promise.resolve().then(async()=>{
      let remainingBytes=8192;
      const get=async pid=> {
        if(Date.now()>=deadline || remainingBytes<1)return null;
        const row=await readLocalProcess(pid,{timeoutMs:Math.max(1,deadline-Date.now()),maxBuffer:remainingBytes});
        remainingBytes-=Buffer.byteLength(JSON.stringify(row));
        return remainingBytes>=0 ? row : null;
      };
      const records=[],seen=new Set(); let pid=watch.pid;
      for(let depth=0;depth<8;depth++) {
        if(seen.has(pid))return; seen.add(pid);
        const row=await get(pid); if(!current() || !row || row.pid!==pid)return;
        records.push(row); if(pid===identity.pid)break; pid=row.ppid;
      }
      const child=records[0],shell=records.at(-1);
      if(!child || shell.pid!==identity.pid || child.start_token!==birth || shell.start_token!==identity.start_token
        || normTty(child.tty)!==normTty(identity.tty) || normTty(shell.tty)!==normTty(identity.tty)
        || watch.pgid!=null && Number(watch.pgid)!==child.pgid || identity.pgid!=null && identity.pgid!==shell.pgid
        || !exactTerminalCommand(child.command,watch.command))return;
      const matches=scopes.filter(scope=>scope?.nativeStart && scope.identity?.pid===identity.pid
        && scope.identity.start_token===identity.start_token && records.slice(0,-1).some(r=>exactTerminalCommand(r.command,scope.command)));
      if(matches.length!==1)return;
      const again=await Promise.all(records.map(row=>get(row.pid)));
      if(!current() || again.some((row,i)=>!row || JSON.stringify(row)!==JSON.stringify(records[i])))return;
      proof.scope=matches[0]; proof.verifiedAt=Date.now();
    }).catch(()=>{}).finally(()=>{proof.reading=false;});
    return null;
  }

  function hasPushSource(taskId) {
    for (const [, buf] of terminals) {
      if (buf.boundTaskId === taskId) return true;
    }
    return false;
  }

  // A buffer is stale once the shell pid the producer reported has exited: its controlling tty may
  // have been recycled to an unrelated process, so matching it would splice a finished command's
  // output into a fresh watch (the tty-recycle cross-bind). No reported pid → can't prove stale.
  function isBufferStale(buf) {
    return buf.identity.pid != null && !isProcessAlive(buf.identity.pid);
  }

  /*
   * Interpreters whose argv0 the user never types. Running `./build.sh` or double-clicking a
   * `.command` file gives `ps` argv `/bin/bash /path/build.sh`: argv0 is the interpreter the KERNEL
   * chose from the shebang, argv1 is the path the user actually typed. That — and only that — is why
   * dropping argv0 is safe here: for an interpreter, what follows is the script, a strong needle. For
   * anything else the remaining argv is flags and data (`/usr/local/bin/myapp --config foo` → the
   * useless, dangerous needle `--config foo`), so the rule is keyed on this list rather than on the
   * broader "argv0 is an absolute path with arguments": narrower, and defensible line by line.
   */
  const SCRIPT_INTERPRETERS = /^(?:ba|z|da|k|c|tc|fi)?sh$|^(?:python(?:\d+(?:\.\d+)?)?|node|deno|bun|ruby|perl|php|osascript|Rscript)$/;

  /**
   * Index of the tracked command's own line in a scraped snapshot, or -1 when it cannot be proven.
   *
   * A Terminal.app / iTerm2 scrape sees what the user TYPED, while the watch carries the process's
   * argv from `ps`, so needles are tried in order of strength:
   *   1. the whole command                      `npm run build`
   *   2. argv0's directory stripped             `/opt/homebrew/bin/node server.js` → `node server.js`
   *   3. argv0 dropped, for an INTERPRETER only `/bin/bash /tmp/c2-demo.command` → `/tmp/c2-demo.command`
   * The LAST match wins — a re-run of the same command is the one being tracked. That does mean an
   * OUTPUT line quoting the script's own path can out-match the prompt line above it and move the
   * boundary down; accepted as rare, and it costs earlier output rather than inventing a boundary.
   * A bare program name is deliberately NOT a needle AT ANY RUNG — `bash`, `node`, `top` match their
   * own output and would hide real lines — so every candidate must carry a path separator or an
   * argument to qualify, and needle 3 additionally needs a real argv1. No match → no boundary, and
   * the history stays exactly what it is today.
   */
  function isWeakNeedle(needle) {
    const n = String(needle == null ? '' : needle).trim();
    return !n || (n.indexOf('/') === -1 && !/\s/.test(n)); // one bare word proves nothing
  }

  function commandLineIndex(lines, command) {
    const full = String(command == null ? '' : command).trim();
    if (!full || !Array.isArray(lines)) return -1;
    const needles = [full];
    const firstSpace = full.search(/\s/);
    const argv0 = firstSpace === -1 ? full : full.slice(0, firstSpace);
    const rest = firstSpace === -1 ? '' : full.slice(firstSpace).trim();
    if (argv0.indexOf('/') !== -1) {
      const short = (argv0.split('/').pop() || '') + (firstSpace === -1 ? '' : full.slice(firstSpace));
      if (short.trim() && short !== full) needles.push(short);
    }
    if (rest && SCRIPT_INTERPRETERS.test(argv0.split('/').pop() || '')) needles.push(rest);
    for (const needle of needles.filter((n) => !isWeakNeedle(n))) {
      for (let i = lines.length - 1; i >= 0; i--) {
        if (String(lines[i] == null ? '' : lines[i]).indexOf(needle) !== -1) return i;
      }
    }
    return -1;
  }

  // PULL enrichment for a process watch with no Cursor push source: screen-scrape its Terminal.app
  // / iTerm2 tab (by tty), or — if output went to a file — tail that file. Debounced +
  // non-overlapping + fail-safe: the async read appends on a later poll and never throws into pump.
  function maybePull(taskId, wt, nowMsArg, binding) {
    const debug = process.env.ORCHESTRA_TERMINAL_DEBUG === '1';
    if (hasPushSource(taskId)) return; // a Cursor push source, if any, wins
    // Pull snapshots have no native command generation. Once this fixed process
    // ended, its former TTY/file/container can belong to another run.
    if (Number.isFinite(wt.ended_at_ms) && wt.ended_at_ms > 0) { pullState.delete(taskId); return; }
    const local = isLocalTerminalWatch(wt);
    const canRemote = fileEnabled() && wt.source === 'ssh' && !!wt.host && !wt.remote_host
      && wt.completion?.mode === 'log_contains' && !!wt.completion.docker_container;
    // A plain SSH process (no configured container) gets the same file-redirect fallback a local
    // process has, read on its own host. The host is validated before any runner is reached.
    // MEDIUM-3: only an attested process (the link's birth token, else its linked start) is tailed.
    const canRemoteFile = !canRemote && fileEnabled() && wt.source === 'ssh' && !!wt.host && !wt.remote_host
      && Number.isSafeInteger(wt.pid) && wt.pid > 0 && !!readRemoteOutputTail && validRemoteSource(wt)
      && (typeof wt.process_start_token === 'string' && !!wt.process_start_token.trim()
        || Number.isFinite(wt.started_at_ms) && wt.started_at_ms > 0);
    const canScrape = local && scrapeEnabled() && !!wt.tty && !!readTerminalText;
    const canFile = local && fileEnabled() && Number.isFinite(wt.pid) && !!discoverOutputFile && !!readFileTail;
    if (debug && (canScrape || canFile)) {
      console.log(`[adapter] maybePull: taskId=${taskId}, tty=${wt.tty}, pid=${wt.pid}, canScrape=${canScrape}, canFile=${canFile}`);
    }
    if (!canScrape && !canFile && !canRemote && !canRemoteFile) { pullState.delete(taskId); return; }
    let st = pullState.get(taskId);
    if (!st) {
      st = { anchor: [], lastPollMs: 0, reading: false, readingPromise: null, filePath: undefined, fileOffset: null, promptEmitted: false };
      pullState.set(taskId, st);
      if (debug) console.log(`[adapter]   init pull state`);
    }
    if (st.reading) {
      if (debug) console.log(`[adapter]   reading already in progress`);
      return;
    }
    if (canRemoteFile && (st.remotePidGone || nowMsArg < (st.remoteNoFileUntil || 0))) return;
    const timeSinceLastPoll = nowMsArg - st.lastPollMs;
    if (timeSinceLastPoll < pullDebounceMs) {
      if (debug) console.log(`[adapter]   debounce: ${timeSinceLastPoll}ms < ${pullDebounceMs}ms`);
      return;
    }
    st.lastPollMs = nowMsArg;
    st.reading = true;
    if (debug) console.log(`[adapter]   starting pull read`);
    st.readingPromise = Promise.resolve()
      .then(() => doPull(taskId, wt, nowMsArg, st, canScrape, canFile, canRemote, binding, canRemoteFile))
      .catch((err) => {
        if (debug) console.log(`[adapter]   pull error: ${err.message}`);
      })
      .finally(() => {
        st.reading = false;
      });
  }

  // Prefer the live terminal window; fall back to a file redirect. One source enriches per poll.
  async function doPull(taskId, wt, nowMsArg, st, canScrape, canFile, canRemote, binding, canRemoteFile = false) {
    const turn = binding.entry.turn_id, endedAt = wt.ended_at_ms;
    const isCurrent = () => envEnabled() && pullState.get(taskId) === st
      && wt.ended_at_ms === endedAt && !(Number.isFinite(endedAt) && endedAt > 0)
      && binding.entry.turn_id === turn
      && bindingIsCurrent(taskId, binding, wt) && !hasPushSource(taskId);
    if (!isCurrent()) return;
    const sourceWatch = { ...wt, completion: wt.completion ? { ...wt.completion } : null };
    // Each local acquisition belongs to the original linked native process birth.
    // A fixed watch object / unchanged PID cannot attest a recycled native process.
    const birth=sourceWatch.process_start_token || sourceWatch.os_start_token;
    const clearOwnPullSource=()=>{if(isCurrent()){
      if(['terminal_app','iterm','file'].includes(binding.wt.terminal_source)){delete binding.wt.terminal_source;delete binding.wt.terminal_source_at;}
      st.anchor=[];st.filePath=undefined;st.fileOffset=null;st.promptEmitted=false;
    }};
    const proveBirth=async()=>{
      if(!isCurrent())return false;
      if(!birth || sourceWatch.process_start_token && sourceWatch.os_start_token && sourceWatch.process_start_token!==sourceWatch.os_start_token){clearOwnPullSource();return false;}
      let row;try{row=await readLocalProcess(sourceWatch.pid,{timeoutMs:1000,maxBuffer:8192});}catch{}
      if(!isCurrent())return false;
      if(!row || row.pid!==sourceWatch.pid || row.start_token!==birth){clearOwnPullSource();return false;}
      return true;
    };
    if (canRemote) {
      const text = await readRemoteDockerLogs({ host: sourceWatch.host, projects_root: sourceWatch.projects_root },
        sourceWatch.completion.docker_container, { runSsh, timeoutMs: remoteTimeoutMs });
      if (!isCurrent() || !fileEnabled() || typeof text !== 'string') return;
      const { lines, anchor } = diffSnapshot(st.anchor, text.slice(-1024 * 1024), { maxCatchup: MAX_NOTE_LINES_PER_CHUNK });
      st.anchor = anchor;
      // Container output is an explicitly configured source. Its receipt clock is not a native
      // command/exit clock: it supplies notes only, never a synthetic prompt, tool or completion.
      emitPullNotes(taskId, binding.wt, nowMsArg, lines, 'ssh_docker_logs');
      return;
    }
    if (canRemoteFile) {
      await pullRemoteFile(sourceWatch, st, binding, taskId, nowMsArg, isCurrent);
      return;
    }
    if (!await proveBirth()) return;
    if (canScrape) {
      const res = await readTerminalText(sourceWatch.tty, sourceWatch.pid);
      if (!isCurrent() || !scrapeEnabled() || !await proveBirth()) return;
      if (res && res.text) {
        if (res.app === 'terminal_log' && res.path) binding.wt.terminal_log = res.path;
        // On first read (st.anchor is empty), use aggressive catch-up to get initial output
        // from fast-starting processes. After first read, revert to conservative 60-line limit.
        const isFirstRead = !st.anchor || !st.anchor.length;
        const maxCatchup = isFirstRead ? 200 : undefined; // undefined uses default 60
        const { lines, anchor } = diffSnapshot(st.anchor, res.text, { maxCatchup });
        st.anchor = anchor;
        // A screen scrape has no command boundaries, so that first catch-up is whatever was on
        // screen — login banner, earlier commands, the shell prompt. Emit the TRACKED command's
        // own line as a `prompt`, which is the ring's generation boundary: the current generation
        // starts at that line, everything above it stays in the full thread (§L04/L05). Only the
        // first read can carry the boundary, and an unprovable command emits none.
        const promptAt = isFirstRead && !st.promptEmitted ? commandLineIndex(lines, sourceWatch.command) : -1;
        if (promptAt >= 0) st.promptEmitted = true;
        emitPullNotes(taskId, binding.wt, nowMsArg, lines, res.app, promptAt); // 'terminal_app' | 'iterm'
        return;
      }
    }
    if (canFile && fileEnabled()) {
      if (st.filePath === undefined) {
        const filePath = await discoverOutputFile(sourceWatch.pid);
        if (!isCurrent() || !fileEnabled() || !await proveBirth()) return;
        st.filePath = filePath;
      } // resolve once
      if (st.filePath) {
        const r = await readFileTail(st.filePath, st.fileOffset);
        if (!isCurrent() || !fileEnabled() || !await proveBirth()) return;
        st.fileOffset = r.offset;
        emitPullNotes(taskId, binding.wt, nowMsArg, r.lines, 'file');
      }
    }
  }

  function validRemoteSource(wt) {
    try { assertValidRemoteSource({ host: wt.host, projects_root: wt.projects_root }); return true; } catch { return false; }
  }

  // One remote poll of the SSH file-redirect fallback. The process birth token is pinned at the first
  // reading (which must agree with the watch's linked start when one is known) and the output file's
  // dev:ino with it; a changed birth discards everything, a changed file restarts the tail on the new
  // file with the bounded first-read catch-up. Every non-OK reading emits nothing.
  async function pullRemoteFile(sourceWatch, st, binding, taskId, nowMsArg, isCurrent) {
    const filePinned = st.remoteFile !== undefined;
    const readAt = nowFn();
    let r;
    try {
      r = await readRemoteOutputTail({ host: sourceWatch.host, pid: sourceWatch.pid,
        offset: filePinned ? st.fileOffset : null, runSsh, timeoutMs: remoteTimeoutMs });
    } catch { r = null; }
    const rtt = Math.max(0, nowFn() - readAt);
    if (!isCurrent() || !fileEnabled()) return;
    const loseSource = (resetFile) => {
      if (binding.wt.terminal_source === 'ssh_file') { delete binding.wt.terminal_source; delete binding.wt.terminal_source_at; }
      if (resetFile) { st.remoteFile = undefined; st.fileOffset = null; }
    };
    if (!r || r.ok !== true || typeof r.birth !== 'string' || typeof r.file !== 'string' || !Array.isArray(r.lines)
      || !Number.isSafeInteger(r.offset)) {
      if (r && REMOTE_FILE_IDENTITY_LOSS.has(r.reason)) loseSource(false);
      if (r && r.reason === 'NO_FILE') {
        st.remoteNoFileRetryMs = Math.min(REMOTE_NO_FILE_MAX_RETRY_MS, st.remoteNoFileRetryMs ? st.remoteNoFileRetryMs * 2 : REMOTE_NO_FILE_RETRY_MS);
        st.remoteNoFileUntil = nowMsArg + st.remoteNoFileRetryMs;
      }
      if (r && r.reason === 'PID_GONE') st.remotePidGone = true;
      return;
    }
    st.remoteNoFileRetryMs = 0;
    st.remoteNoFileUntil = 0;
    if (st.remoteBirth === undefined) {
      const token = typeof sourceWatch.process_start_token === 'string'
        ? sourceWatch.process_start_token.trim().replace(/\s+/g, ' ') : '';
      const linked = sourceWatch.started_at_ms;
      if (token) {
        // The link recorded this process's own birth: the reading must be that very process.
        if (r.birth.trim().replace(/\s+/g, ' ') !== token) { loseSource(true); return; }
      } else if (Number.isFinite(linked) && linked > 0) {
        const started = processStartedAtMs(r.etime, readAt);
        if (started == null || Math.abs(started - linked) > REMOTE_BIRTH_TOLERANCE_MS + rtt) { loseSource(true); return; }
      } else { loseSource(true); return; } // unattested: never pin whatever holds the PID now
      st.remoteBirth = r.birth;
    } else if (r.birth !== st.remoteBirth) { loseSource(true); return; }
    if (filePinned && r.file !== st.remoteFile) { loseSource(true); return; }
    st.remoteFile = r.file;
    st.fileOffset = r.offset;
    emitPullNotes(taskId, binding.wt, nowMsArg, r.lines, 'ssh_file');
  }

  function emitPullNotes(taskId, wt, nowMsArg, lines, app, promptAt = -1) {
    if (!lines || !lines.length) return;
    const events = [];
    for (let i = 0; i < lines.length; i++) {
      const clean = cleanLine(lines[i]);
      if (!clean) continue;
      // The tracked command's own line opens the generation (see doPull); every other line is a note.
      if (i === promptAt) events.push({ abs_ms: nowMsArg, kind: 'prompt', text: clamp(clean, CAPS.promptText), full_prompt: clean.slice(0, 4000), prompt_origin: 'human' });
      else events.push({ abs_ms: nowMsArg, kind: 'note', text: clamp(clean, CAPS.noteText) });
    }
    if (!events.length) return;
    if (!wt.terminal_source) wt.terminal_source = app;
    wt.terminal_source_at = nowMsArg;
    try {
      ring.append(taskId, events);
    } catch {
      /* bounded; never break the feed */
    }
  }

  /**
   * tailAdapters seam entry: for the polling task's process watch, drain any matched terminal
   * buffers into the ring (Cursor push) or scrape its terminal window (Terminal.app / iTerm2 pull),
   * attaching the source on first output so the tier bumps. Synchronous, fail-safe, never throws.
   */
  function pump(taskId, wt, when) {
    try {
      if (!isTerminalWatch(wt)) return;
      const tid = String(taskId == null ? '' : taskId);
      if (!tid) return;
      if (!envEnabled()) { drop(tid); return; }
      const binding = currentBinding(tid, wt);
      // No existing local producer can attest a remote execution. Clear old local source labels
      // on remote/contradictory watches before considering the explicitly configured log reader.
      const local = isLocalTerminalWatch(wt);
      if (!local && wt.terminal_source !== 'ssh_docker_logs' && wt.terminal_source !== 'ssh_file') { delete wt.terminal_source; delete wt.terminal_source_at; }
      const stamp = Number.isFinite(when) ? when : nowMs();
      const debug = process.env.ORCHESTRA_TERMINAL_DEBUG === '1';

      if (debug) console.log(`[adapter] pump: taskId=${tid}, terminals.size=${terminals.size}, wt.pid=${wt.pid}, wt.tty=${wt.tty}`);

      let ambiguousPush = false;
      for (const [termId, buf] of terminals) {
        if (!local) continue;
        if (binding.pushProducer && binding.pushProducer !== buf) continue;
        const ownsProducer = binding.pushProducer === buf;
        if (!ownsProducer && (Number(buf.identity.pid)===Number(wt.pid)
          || buf.identity.tty && normTty(buf.identity.tty)===normTty(wt.tty))) ambiguousPush=true;
        if (buf.boundTaskId && buf.boundTaskId !== tid && !ownsProducer) continue;
        if (!ownsProducer) {
          // Drop a dead-shell buffer before it can match: its tty/pid may be recycled, and binding
          // it would drain an unrelated finished command into this feed. Deleting the current key
          // mid-iteration is safe for a Map, and prunes accumulated closed-terminal buffers over time.
          if (isBufferStale(buf)) {
            if (debug) console.log(`[adapter]   evicting stale buffer ${termId} (pid ${buf.identity.pid} gone)`);
            terminals.delete(termId);
            continue;
          }
          if (!identityMatches(buf.identity, wt)) {
            if (debug) console.log(`[adapter]   identity mismatch: buf={pid:${buf.identity.pid},tty:${buf.identity.tty}}, wt={pid:${wt.pid},tty:${wt.tty}}`);
            continue;
          }
          ambiguousPush = true;
          const ended = Number.isFinite(wt.ended_at_ms) && wt.ended_at_ms > 0;
          let ownedScope = buf.commandScope;
          if (!ended && Number(buf.identity.pid) !== Number(wt.pid)) {
            ambiguousPush = true; ownedScope = maybeProveChild(tid,wt,binding,termId,buf);
            if (!ownedScope) continue;
          }
          if (ended) {
            // Without an earlier shell→child lease, TTY + command text + a
            // nearby clock cannot identify the finished child. Cold capture
            // admits only a directly reported watched PID, never a guess.
            if (buf.identity.pid == null || Number(buf.identity.pid) !== Number(wt.pid)) continue;
            const scopes = [...new Set(buf.pending.map(e => eventScopes.get(e)))].filter(scope => scope?.nativeStart && scope.startMs > 0
              && scope.startMs <= wt.ended_at_ms && scope.identity?.pid === wt.pid
              && Number.isFinite(wt.started_at_ms) && wt.started_at_ms > 0 && scope.startMs >= wt.started_at_ms - 2000);
            if (!scopes.length) continue;
            ownedScope = scopes.at(-1);
          }
          if (buf.commandLeases.has(ownedScope) && buf.commandLeases.get(ownedScope) !== binding) continue;
          buf.boundTaskId = tid; buf.boundBinding = binding;
          binding.pushProducer = buf; binding.pushCommandScope = ownedScope;
          buf.commandLeases.set(ownedScope, binding);
          if (buf.identity.pid != null && Number(buf.identity.pid) === Number(wt.pid)) {
            for (const event of buf.pending) { const scope = eventScopes.get(event); if (!buf.commandLeases.has(scope)) buf.commandLeases.set(scope, binding); }
          }
          if (debug) console.log(`[adapter]   matched: ${termId} -> ${tid}`);
        }
        if (!bindingIsCurrent(tid, binding, wt) || !identityMatches(buf.identity, wt)) continue;
        if (!buf.pending.length) {
          if (debug) console.log(`[adapter]   no pending events for ${termId}`);
          continue;
        }
        if (debug) console.log(`[adapter]   draining ${buf.pending.length} events to ring`);
        // Attach: real events are queued, so the source is provably live → stamp terminal_source
        // (liveTierForWatch reads it to bump 0 → 2). Dynamic-on-first-event means an attached-but-
        // silent source never shows an empty register. Fail-safe: a failed append below just
        // leaves the row at whatever the ring already holds.
        const pending = buf.pending;
        const ended = Number.isFinite(wt.ended_at_ms) && wt.ended_at_ms > 0;
        const childWatch = buf.identity.pid == null || Number(buf.identity.pid) !== Number(wt.pid);
        const batch = pending.filter(event => {
          const scope = eventScopes.get(event);
          if (!scope || buf.commandLeases.get(scope) !== binding || !identityMatches(scope.identity, wt)) return false;
          if (scope.nativeStart && event.abs_ms < scope.startMs) return false;
          if (childWatch && scope !== binding.pushCommandScope) return false;
          if (ended && (!scope.nativeStart || scope.startMs > wt.ended_at_ms)) return false;
          return true;
        });
        const drained = new Set(batch);
        buf.pending = pending.filter(event => !drained.has(event) && (eventScopes.get(event) === buf.commandScope
          || buf.commandLeases.has(eventScopes.get(event))));
        for (const scope of buf.commandLeases.keys()) if (!scope.commandId && scope !== buf.commandScope
          && !buf.pending.some(e => eventScopes.get(e) === scope)) buf.commandLeases.delete(scope);
        if (!batch.length) continue;
        if (!wt.terminal_source) wt.terminal_source = buf.sourceLabel || 'terminal';
        wt.terminal_source_at = stamp;
        try {
          ring.append(tid, batch);
        } catch {
          /* never break the feed; the dropped batch is bounded */
        }
      }
      // No Cursor push buffer for this task? Fall through to the pull source (screen scrape).
      if (!ambiguousPush) maybePull(tid, wt, stamp, binding);
    } catch {
      /* an adapter can never break a task's feed */
    }
  }

  // Terminal capture is push-driven; there is nothing to schedule ahead of a poll — pump() does
  // all the draining. prime() delegates to pump() for seam symmetry (draining is idempotent: the
  // pending queue is emptied on the first drain, so a prime-then-pump caller double-drains nothing).
  function prime(taskId, wt) {
    pump(taskId, wt);
  }

  function drop(taskId) {
    const tid = String(taskId == null ? '' : taskId);
    const binding=taskBindings.get(tid);
    if(binding && terminalBindingKey(binding.wt)===binding.key
      && (binding.pushProducer && binding.wt.terminal_source===(binding.pushProducer.sourceLabel || 'terminal')
        || pullState.has(tid) && ['terminal_app','iterm','file','ssh_docker_logs','ssh_file'].includes(binding.wt.terminal_source))){
      delete binding.wt.terminal_source;delete binding.wt.terminal_source_at;
    }
    for (const [k, buf] of terminals) {
      if (buf.boundTaskId === tid) terminals.delete(k);
    }
    pullState.delete(tid); taskBindings.delete(tid);
  }

  // Same token idiom as the hook stores (header, else body/query token). Header name:
  // X-Terminal-Token. Served to the producer by GET /api/terminal/config.
  function verifyToken(req) {
    const header = req && typeof req.get === 'function' ? req.get('x-terminal-token') : null;
    const bodyToken = req && req.body && typeof req.body === 'object' ? req.body.token : undefined;
    const queryToken = req && req.query && typeof req.query === 'object' ? req.query.token : undefined;
    const t = header || bodyToken || queryToken;
    return typeof t === 'string' && t.length > 0 && t === token;
  }

  return {
    ingest,
    pump,
    prime,
    drop,
    size: () => terminals.size,
    getToken: () => token,
    verifyToken,
    isTerminalWatch,
    _terminals: terminals,
    _bindings: taskBindings,
    _pullState: pullState,
  };
}

module.exports = {
  createTerminalTailAdapter,
  readLocalTerminalProcessProof,
  parseLocalTerminalProcessProof,
  exactTerminalCommand,
  isTerminalWatch,
  commandName,
  cleanLine,
  DEFAULT_MAX_TERMINALS,
  MAX_NOTE_LINES_PER_CHUNK,
  ALT_SCREEN_NOTE,
};
