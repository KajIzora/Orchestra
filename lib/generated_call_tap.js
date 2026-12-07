'use strict';

// Env-gated, default-off recorder of the generated-feature backend calls (Auto Context and Auto TODO).
// With ORCHESTRA_GENERATED_CALL_TAP=1 on an explicitly selected, non-stable ORCHESTRA_DATA_DIR (never port
// 47824), the server wraps its summary runner. Each call is appended as one JSON line to
// <data dir>/generated-call-tap/calls.jsonl: the request (tool, model, mode, contract, digest), the spawned
// process (program, argv, cwd, pid), the exact stdin bytes, stdout and stderr, the exit, the answer and schema
// files the argv names (Codex `-o` / `--output-schema`, read when the process closes, before runSummary
// removes its temporary directory), the call record, the runner's own parsed result and the coordinator's
// task attribution. The file is 0600 in a 0700 directory, opened append-only without following links, and
// bounded (a full file records nothing more). The tap only observes: the runner's arguments and outcome are
// unchanged (one bounded synchronous append follows each call) and a tap failure never changes a call.
// Unset, the server uses its runner directly.
// The log holds private digest text, so the gate admits dev or disposable data only.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { isStableInstance } = require('./remote_hook_tunnel');

const ENV = 'ORCHESTRA_GENERATED_CALL_TAP';
const KIND = 'orchestra-generated-call-tap/v1';
const DIR_NAME = 'generated-call-tap';
const FILE_NAME = 'calls.jsonl';
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_STREAM_BYTES = 65536; // runSummary's own stdout bound
const MAX_STDIN_BYTES = 256 * 1024;
const MAX_FILE_READ_BYTES = 65536;
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const captureSpawns = new WeakMap();

// A private capture runner can keep its process owner underneath the recorder.
// Other runs keep the existing per-call or Node default spawn.
function withGeneratedCaptureSpawn(runner, captureSpawn) {
  const captureRunner = options => runner(options);
  captureSpawns.set(captureRunner, captureSpawn);
  return captureRunner;
}

function tapFile(dataDir) {
  return path.join(dataDir, DIR_NAME, FILE_NAME);
}

// The tap needs its explicit opt-in and an explicitly selected data directory that is not the stable
// instance's (by name, by resolved path, or by port).
function tapActivation({ env = process.env, dataDir, port } = {}) {
  if (env[ENV] !== '1') return { active: false, reason: `${ENV} is not 1` };
  const configured = typeof env.ORCHESTRA_DATA_DIR === 'string' ? env.ORCHESTRA_DATA_DIR.trim() : '';
  if (!configured || typeof dataDir !== 'string' || !dataDir) return { active: false, reason: 'no explicit ORCHESTRA_DATA_DIR' };
  if (Number(port) === 47824 || isStableInstance({ dataDir: configured, localPort: port })
    || isStableInstance({ dataDir, localPort: port })) return { active: false, reason: 'stable instance' };
  let real;
  try { real = fs.realpathSync(dataDir); } catch { return { active: false, reason: 'data directory unavailable' }; }
  if (isStableInstance({ dataDir: real, localPort: port })) return { active: false, reason: 'stable instance' };
  return { active: true, dataDir: real };
}

function bounded(limit) {
  const chunks = [];
  let kept = 0; let total = 0;
  return {
    add(chunk) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      total += buffer.length;
      if (kept < limit) { const part = buffer.subarray(0, limit - kept); chunks.push(part); kept += part.length; }
    },
    value() {
      const bytes = Buffer.concat(chunks);
      return { text: bytes.toString('utf8'), bytes: total, sha256: sha256(bytes), truncated: total > kept };
    },
  };
}

// A file the argv names, read only as a regular file of bounded size (never through a link).
function readNamedFile(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) return null;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile()) return { file, present: false, reason: 'not a regular file' };
    const bytes = fs.readFileSync(file);
    const kept = bytes.subarray(0, MAX_FILE_READ_BYTES);
    return { file, present: true, text: kept.toString('utf8'), bytes: bytes.length, sha256: sha256(bytes),
      truncated: bytes.length > kept.length };
  } catch (error) {
    return { file, present: false, reason: error?.code === 'ENOENT' ? 'absent' : 'unreadable' };
  }
}

const argAfter = (argv, flag) => {
  const index = argv.indexOf(flag);
  return index >= 0 && typeof argv[index + 1] === 'string' ? argv[index + 1] : null;
};
const pick = (value, keys) => Object.fromEntries(keys.filter(key => value && Object.hasOwn(value, key))
  .map(key => [key, value[key]]));
const RECORD_KEYS = ['tool', 'model', 'status', 'duration_ms', 'started_at', 'finished_at', 'input_sent', 'digest_chars',
  'output_chars', 'usage', 'cost_usd', 'effective_model', 'cleanup_verified', 'reason'];
const METADATA_KEYS = ['project_id', 'task_id', 'task_platform', 'trigger', 'mode', 'digest_chars', 'output_chars',
  'started_at', 'finished_at'];

function createGeneratedCallTap({ env = process.env, dataDir, port, now = Date.now, maxFileBytes = MAX_FILE_BYTES,
  log = console } = {}) {
  const activation = tapActivation({ env, dataDir, port });
  if (!activation.active) return null;
  const dir = path.join(activation.dataDir, DIR_NAME);
  const file = path.join(dir, FILE_NAME);
  const byRecord = new WeakMap();
  const stats = { written: 0, skipped: 0, failed: 0 };
  let warned = false;
  const warn = message => {
    if (warned) return;
    warned = true;
    try { log.warn?.(`[server] generated-call tap: ${message}`); } catch { /* the tap stays silent */ }
  };
  try { log.log?.(`[server] generated-call tap on: ${file}`); } catch { /* the tap stays silent */ }

  function write(entry) {
    const line = Buffer.from(`${JSON.stringify(entry)}\n`);
    try {
      let stat = null;
      try { stat = fs.lstatSync(dir); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
      if (!stat) fs.mkdirSync(dir, { mode: 0o700 });
      else if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('tap directory is not a plain directory');
      const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT
        | (fs.constants.O_NOFOLLOW || 0), 0o600);
      try {
        const current = fs.fstatSync(fd);
        if (!current.isFile()) throw new Error('tap file is not a regular file');
        if (current.size + line.length > maxFileBytes) {
          stats.skipped += 1;
          warn(`${file} reached its ${maxFileBytes}-byte bound; later calls are not recorded`);
          return false;
        }
        fs.writeSync(fd, line);
      } finally { fs.closeSync(fd); }
      stats.written += 1;
      return true;
    } catch (error) {
      stats.failed += 1;
      warn(`recording failed (${error?.code || error?.message || error}); calls are unchanged`);
      return false;
    }
  }

  function observeChild(child, program, args, options, entry) {
    const argv = Array.isArray(args) ? args.map(String) : [];
    entry.spawn = { at_ms: now(), program: String(program), argv, cwd: typeof options?.cwd === 'string' ? options.cwd : null,
      detached: options?.detached === true, pid: Number.isInteger(child?.pid) ? child.pid : null };
    const stdout = bounded(MAX_STREAM_BYTES);
    const stderr = bounded(MAX_STREAM_BYTES);
    const stdin = bounded(MAX_STDIN_BYTES);
    // runSummary attaches its own readers in the same tick, so both see every chunk.
    child?.stdout?.on('data', chunk => stdout.add(chunk));
    child?.stderr?.on('data', chunk => stderr.add(chunk));
    if (child?.stdin && typeof child.stdin.end === 'function') {
      // runSummary writes its whole input with one end() call; only that call is observed.
      const end = child.stdin.end;
      child.stdin.end = function observedEnd(chunk, ...rest) {
        try {
          if (chunk !== undefined && chunk !== null && typeof chunk !== 'function') stdin.add(chunk);
          entry.stdin_end_at_ms = now();
        } catch { /* observation only */ }
        return end.call(this, chunk, ...rest);
      };
    }
    child?.once?.('error', error => { entry.spawn_error = String(error?.code || error?.message || error); });
    // Registered before runSummary's own close listener: the answer file is read before its parse and cleanup.
    child?.once?.('close', (code, signal) => {
      try {
        entry.close = { at_ms: now(), code: code ?? null, signal: signal ?? null };
        entry.stdin = stdin.value();
        entry.stdout = stdout.value();
        entry.stderr = stderr.value();
        entry.answer = readNamedFile(argAfter(argv, '-o'));
        entry.schema = readNamedFile(argAfter(argv, '--output-schema'));
      } catch { /* observation only */ }
    });
  }

  function wrap(runner) {
    if (typeof runner !== 'function') throw new TypeError('runner must be a function');
    const defaultSpawn = captureSpawns.get(runner) || spawn;
    return async function tappedRunner(options = {}) {
      const digest = typeof options?.digest === 'string' ? options.digest : '';
      const entry = { kind: KIND, id: crypto.randomUUID(), server: { pid: process.pid, port: Number(port) || null },
        metadata: null,
        request: { started_at_ms: now(), tool: options?.tool ?? null, model: options?.model ?? null,
          mode: options?.mode ?? 'finished', terminal_running: options?.terminalRunning === true,
          contract: options?.contract ?? 'summary', digest, digest_sha256: sha256(digest), digest_chars: digest.length },
        spawn: null, stdin: null, stdout: null, stderr: null, close: null, answer: null, schema: null, on_call: null, result: null };
      const baseSpawn = typeof options?.spawnProcess === 'function' ? options.spawnProcess : defaultSpawn;
      const spawnProcess = (program, args, spawnOptions) => {
        const child = baseSpawn(program, args, spawnOptions);
        try { observeChild(child, program, args, spawnOptions, entry); } catch { /* observation only */ }
        return child;
      };
      const original = options?.onCall;
      const onCall = record => {
        try {
          if (record && typeof record === 'object') byRecord.set(record, entry);
          entry.on_call = { at_ms: now(), record: pick(record, RECORD_KEYS) };
        } catch { /* observation only */ }
        return typeof original === 'function' ? original(record) : undefined;
      };
      let result;
      try {
        result = await runner({ ...options, spawnProcess, onCall });
        return result;
      } finally {
        try {
          const ok = result?.ok === true;
          entry.result = { at_ms: now(), ok, status: ok ? 'success' : result?.status ?? null,
            text: ok && typeof result.text === 'string' ? result.text : null,
            session_id: typeof result?.session_id === 'string' ? result.session_id : null };
          entry.written_at_ms = now();
          write(entry);
        } catch { /* observation only */ }
      }
    };
  }

  // The coordinator's own attribution of a call (lib/auto_context.js / lib/auto_todo.js onCall metadata),
  // matched by the call record object runSummary handed to it.
  function settle(record, metadata) {
    const entry = record && typeof record === 'object' ? byRecord.get(record) : null;
    if (entry && metadata && typeof metadata === 'object') entry.metadata = pick(metadata, METADATA_KEYS);
  }

  return { file, wrap, settle, stats };
}

module.exports = { ENV, KIND, DIR_NAME, FILE_NAME, MAX_FILE_BYTES, MAX_STREAM_BYTES, tapFile, tapActivation,
  createGeneratedCallTap, withGeneratedCaptureSpawn };
