'use strict';

/*
 * SSH twin of lib/terminal_file_tail.js: the file-redirect output fallback for a plain process watched
 * on a remote host. Locally, discoverOutputFile finds the process's fd 1/2 regular file with lsof and
 * readFileTail tails it by byte offset. Over SSH both happen on the remote host in ONE bounded command
 * per poll, through the shared ssh runner the server injects (no runner → no read):
 *
 *   1. the process's birth token (`ps -o lstart=`, an opaque string) and elapsed time (`ps -o etime=`);
 *   2. `lsof -a -p <pid> -d 1,2 -F ftin`: the fd 1 (else fd 2) descriptor whose type is REG, with its
 *      inode and path. A tty (CHR), pipe or socket is never a candidate;
 *   3. stat of that path (GNU `stat -c`, else BSD `stat -f`): the inode must equal the one lsof reports
 *      for the open descriptor, so the read is confined to the regular file the process actually holds
 *      open. A replaced path, a symlink, a directory or anything else is refused;
 *   4. the byte window readNewRolloutBytes would read (same first-read catch-up, truncation and cap
 *      rules), read with `tail -c +N | head -c LEN | base64` so the bytes cross the utf-8 ssh channel
 *      exactly;
 *   5. stat and birth again: the same dev:ino and the same process birth, or the read is discarded.
 *
 * The local side then cuts the window at newlines exactly as readNewRolloutBytes does (a partial last
 * line is re-read on the next poll; a partial lead after a catch-up or cap is dropped) and returns the
 * next byte offset. Every failure — ssh error or timeout, missing lsof/base64, pid gone, no regular
 * output file, a path/inode mismatch, a changed file or process identity, a short read, malformed
 * output — resolves `{ ok: false, reason }`: an unknown reading, never output and never an end.
 *
 * Only portable POSIX sh plus lsof/ps/stat/tail/head/base64/awk/sed/tr, which both macOS (BSD) and GNU
 * userlands carry; no `find -printf`, no GNU-only `stat -c` without the BSD fallback.
 */

const DEFAULT_INITIAL_BYTES = 64 * 1024;
const DEFAULT_MAX_BYTES = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 4000;
const MAX_WINDOW_BYTES = 1024 * 1024;

function shellSingleQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function intArg(value, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : fallback;
}

// The remote program. P / OFF / INIT / MAX are validated integers substituted by the builder; no
// path, host or watch text is ever interpolated. It always exits 0 so the runner returns stdout.
function remoteScript({ pid, offset, initialBytes, maxBytes }) {
  return [
    `P=${pid}; OFF=${offset}; INIT=${initialBytes}; MAX=${maxBytes}`,
    'LC_ALL=C; export LC_ALL',
    'fail() { echo "E=$1"; exit 0; }',
    'L=; for c in /usr/sbin/lsof /usr/bin/lsof /bin/lsof; do if [ -x "$c" ]; then L=$c; break; fi; done',
    '[ -n "$L" ] || fail NO_LSOF',
    'command -v base64 >/dev/null 2>&1 || fail NO_BASE64',
    'birth() { ps -p "$P" -o lstart= 2>/dev/null | tr -s " \\t" "  " | sed "s/^ //;s/ $//"; }',
    'B1=$(birth); [ -n "$B1" ] || fail PID_GONE',
    'ET=$(ps -p "$P" -o etime= 2>/dev/null | tr -d " \\t")',
    // fd 1 wins over fd 2; only a REG descriptor with an inode and a name qualifies.
    'SEL=$("$L" -a -p "$P" -d 1,2 -F ftin 2>/dev/null | awk \'function flush() { if (fd != "" && t == "REG" && i != "" && n != "") { if (fd == "1" && !h1) { h1 = 1; i1 = i; n1 = n } else if (fd == "2" && !h2) { h2 = 1; i2 = i; n2 = n } } } /^f/ { flush(); fd = substr($0, 2); t = ""; i = ""; n = ""; next } /^t/ { t = substr($0, 2); next } /^i/ { i = substr($0, 2); next } /^n/ { n = substr($0, 2); next } END { flush(); if (h1) { print i1; print n1 } else if (h2) { print i2; print n2 } }\')',
    'INO=$(printf "%s\\n" "$SEL" | sed -n 1p); F=$(printf "%s\\n" "$SEL" | sed -n "2,\\$p")',
    '[ -n "$INO" ] && [ -n "$F" ] || fail NO_FILE',
    'case "$INO" in *[!0-9]*) fail BAD_INODE;; esac',
    'case "$F" in /*) ;; *) fail BAD_PATH;; esac',
    // GNU first: on GNU `stat -f` means file-system status, on BSD `stat -c` is an illegal option.
    'fst() { stat -c "%d:%i:%s" -- "$F" 2>/dev/null || stat -f "%d:%i:%z" -- "$F" 2>/dev/null; }',
    'S1=$(fst)',
    'case "$S1" in ""|*[!0-9:]*|*:*:*:*) fail FILE_MISSING;; *:*:*) ;; *) fail FILE_MISSING;; esac',
    'ID1=${S1%:*}; SZ=${S1##*:}; SINO=${ID1#*:}',
    '[ "$SINO" = "$INO" ] || fail FILE_MISMATCH',
    'LEAD=0; CAP=0',
    'if [ "$OFF" -lt 0 ] || [ "$OFF" -gt "$SZ" ]; then ST=$((SZ - INIT)); if [ "$ST" -gt 0 ]; then LEAD=1; else ST=0; fi; else ST=$OFF; fi',
    'if [ $((SZ - ST)) -gt "$MAX" ]; then ST=$((SZ - MAX)); LEAD=1; CAP=1; fi',
    'LEN=$((SZ - ST)); D=',
    'if [ "$LEN" -gt 0 ]; then D=$(tail -c +$((ST + 1)) -- "$F" 2>/dev/null | head -c "$LEN" | base64) || fail READ_FAILED; fi',
    'S2=$(fst); ID2=${S2%:*}',
    '[ "$ID2" = "$ID1" ] || fail FILE_CHANGED',
    'B2=$(birth); [ "$B2" = "$B1" ] || fail PID_CHANGED',
    'printf "OK=1\\nBIRTH=%s\\nETIME=%s\\nFILE=%s\\nSIZE=%s\\nSTART=%s\\nLEAD=%s\\nCAPPED=%s\\nLEN=%s\\nDATA\\n%s\\n" "$B1" "$ET" "$ID1" "$SZ" "$ST" "$LEAD" "$CAP" "$LEN" "$D"',
  ].join('\n');
}

/**
 * The exact remote command for one poll, wrapped in `sh -c` so the remote login shell's own syntax
 * never matters. `offset` null/negative = first read (bounded catch-up from EOF).
 */
function buildRemoteOutputTailCommand({ pid, offset = null, initialBytes = DEFAULT_INITIAL_BYTES, maxBytes = DEFAULT_MAX_BYTES } = {}) {
  const p = intArg(pid, null, { min: 1, max: 2 ** 31 - 1 });
  if (p == null) return null;
  const off = Number.isSafeInteger(offset) && offset >= 0 ? offset : -1;
  const init = intArg(initialBytes, DEFAULT_INITIAL_BYTES, { min: 1, max: MAX_WINDOW_BYTES });
  const max = intArg(maxBytes, DEFAULT_MAX_BYTES, { min: 1, max: MAX_WINDOW_BYTES });
  return `sh -c ${shellSingleQuote(remoteScript({ pid: p, offset: off, initialBytes: init, maxBytes: max }))}`;
}

const NUM = /^\d+$/;

/** Parse the remote program's stdout. Anything but a complete, self-consistent OK record → null. */
function parseRemoteOutputTail(stdout) {
  const text = String(stdout == null ? '' : stdout);
  const err = /^E=([A-Z_]+)\s*$/.exec(text);
  if (err) return { error: err[1] };
  const at = text.indexOf('\nDATA\n');
  if (!text.startsWith('OK=1\n') || at < 0) return null;
  const fields = {};
  for (const line of text.slice(0, at).split('\n')) {
    const eq = line.indexOf('=');
    if (eq <= 0) return null;
    fields[line.slice(0, eq)] = line.slice(eq + 1);
  }
  const b64 = text.slice(at + 6).replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) return null;
  const { BIRTH: birth, ETIME: etime, FILE: file } = fields;
  if (!birth || typeof etime !== 'string' || !/^\d+:\d+$/.test(file || '')) return null;
  const nums = {};
  for (const k of ['SIZE', 'START', 'LEN']) {
    if (!NUM.test(fields[k] || '')) return null;
    nums[k] = Number(fields[k]);
    if (!Number.isSafeInteger(nums[k])) return null;
  }
  if (!/^[01]$/.test(fields.LEAD || '') || !/^[01]$/.test(fields.CAPPED || '')) return null;
  if (nums.START + nums.LEN !== nums.SIZE) return null;
  const data = Buffer.from(b64, 'base64');
  return { birth, etime, file, size: nums.SIZE, start: nums.START, len: nums.LEN,
    partialLead: fields.LEAD === '1', capped: fields.CAPPED === '1', data };
}

/**
 * The SSH link-time read of the same process birth token the tail compares (2026-10-18 review
 * MEDIUM-3): `ps -o lstart=` normalized exactly as the tail script's birth() (LC_ALL=C, blanks
 * squeezed, trimmed) plus `ps -o etime=` for the pill timer, in one `sh -c`. Only the validated pid
 * is interpolated. parseRemoteProcessBirth returns { etime, birth } with '' for a missing field.
 */
function buildRemoteProcessBirthCommand(pid) {
  const p = intArg(pid, null, { min: 1, max: 2 ** 31 - 1 });
  if (p == null) return null;
  return `sh -c ${shellSingleQuote([
    `P=${p}`,
    'LC_ALL=C; export LC_ALL',
    'ET=$(ps -p "$P" -o etime= 2>/dev/null | tr -d " \\t")',
    'B=$(ps -p "$P" -o lstart= 2>/dev/null | tr -s " \\t" "  " | sed "s/^ //;s/ $//")',
    'printf "ETIME=%s\\nBIRTH=%s\\n" "$ET" "$B"',
  ].join('\n'))}`;
}

function parseRemoteProcessBirth(stdout) {
  const text = String(stdout == null ? '' : stdout);
  const etime = /^ETIME=([^\n]*)$/m.exec(text);
  const birth = /^BIRTH=([^\n]*)$/m.exec(text);
  if (!etime || !birth) return null;
  return { etime: etime[1].trim(), birth: birth[1].trim().replace(/\s+/g, ' ') };
}

/**
 * Newline-exact cut of one window, byte for byte the readNewRolloutBytes rule: drop a partial lead,
 * keep only whole lines, and return the offset just past the last newline consumed.
 */
function cutCompleteLines(buf, start, size, partialLead) {
  if (buf.length <= 0) return { lines: [], offset: size };
  let base = 0;
  if (partialLead) {
    const nl = buf.indexOf(0x0a);
    if (nl === -1) return { lines: [], offset: size };
    base = nl + 1;
  }
  const lastNl = buf.lastIndexOf(0x0a);
  if (lastNl < base) return { lines: [], offset: start + base };
  const region = buf.subarray(base, lastNl + 1);
  const lines = region.toString('utf8').split('\n').map((l) => l.trim()).filter(Boolean);
  return { lines, offset: start + base + region.length };
}

/**
 * One remote poll. Resolves { ok: true, lines, offset, birth, file, etime } or { ok: false, reason }.
 * Never rejects. `runSsh(host, command, timeoutMs)` is the shared ssh runner.
 */
async function readRemoteOutputTail({ host, pid, offset = null, runSsh, timeoutMs = DEFAULT_TIMEOUT_MS,
  initialBytes = DEFAULT_INITIAL_BYTES, maxBytes = DEFAULT_MAX_BYTES } = {}) {
  if (typeof runSsh !== 'function') return { ok: false, reason: 'NO_SSH_RUNNER' };
  const command = buildRemoteOutputTailCommand({ pid, offset, initialBytes, maxBytes });
  if (!command || typeof host !== 'string' || !host) return { ok: false, reason: 'INVALID_REQUEST' };
  let raw;
  try { raw = await runSsh(host, command, timeoutMs); } catch { return { ok: false, reason: 'SSH_FAILED' }; }
  const parsed = parseRemoteOutputTail(raw);
  if (!parsed) return { ok: false, reason: 'MALFORMED' };
  if (parsed.error) return { ok: false, reason: parsed.error };
  if (parsed.data.length !== parsed.len) return { ok: false, reason: 'SHORT_READ' };
  const asked = Number.isSafeInteger(offset) && offset >= 0 ? offset : -1;
  // A resumed read must start exactly where the caller asked unless the file shrank below it.
  if (asked >= 0 && asked <= parsed.size && !parsed.capped && parsed.start !== asked) return { ok: false, reason: 'MALFORMED' };
  const { lines, offset: next } = cutCompleteLines(parsed.data, parsed.start, parsed.size, parsed.partialLead);
  return { ok: true, lines, offset: next, birth: parsed.birth, file: parsed.file, etime: parsed.etime };
}

module.exports = {
  buildRemoteProcessBirthCommand,
  parseRemoteProcessBirth,
  buildRemoteOutputTailCommand,
  parseRemoteOutputTail,
  cutCompleteLines,
  readRemoteOutputTail,
  DEFAULT_INITIAL_BYTES,
  DEFAULT_MAX_BYTES,
};
