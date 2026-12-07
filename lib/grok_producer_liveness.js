'use strict';

/*
 * Grok CLI producer liveness: release a turn whose grok process is gone (Kaj decision 2026-10-18).
 *
 * grok writes NO end record when its process dies mid-turn (crash, kill -9, terminal closed), so the
 * session's events.jsonl keeps an open turn and the watch stays Working until a new turn. The live
 * grok process holds the session's events.jsonl open while it is alive (the OWNER rule in
 * lib/grok_background_tasks.js; measured 2026-10-18: the 1.0.62 TUI held it in 157/158 one-second
 * samples incl. 31 s idle and a 15 s silent tool, headless ACP 25/25, and a spawn_subagent child's
 * own events.jsonl is held by the PARENT grok pid — children run in-process). After kill -9 every
 * holder is gone in under one second and nothing more is written.
 *
 * RELEASE (served Cancelled, never Done), local and SSH watches (SSH below):
 *   - POSITIVE CONTROL: this server process has seen a grok process (command /^grok/i) holding the
 *     watched events.jsonl for this task DURING THE CURRENT TURN (scope = that turn's turn_started),
 *     since the last release. Without that, nothing releases: a grok build or process that replaced
 *     the old one between turns and no longer holds the file, a producer lsof cannot see, or a watch
 *     whose grok died before Orchestra first looked keeps today's behavior (Working until a new turn);
 *   - at least GROK_PRODUCER_GONE_MIN_CHECKS consecutive holder checks spanning at least
 *     GROK_PRODUCER_GONE_WINDOW_MS, no two more than GROK_PRODUCER_GONE_FRESH_MS apart, found NO
 *     process (other than this server) holding any watched events.jsonl;
 *   - the session's files gained no records across those checks (a stat fingerprint taken before
 *     and after each check must be identical, identical across the streak, and identical again when
 *     the release is consumed);
 *   - an lsof error, timeout or unexplained stderr is UNKNOWN and breaks the streak (unknown is never
 *     empty); exit 1 with empty stdout and only lsof's mount WARNING lines is an observed "no holder";
 *   - the last check is recent (GROK_PRODUCER_GONE_FRESH_MS), so stopped checks never release.
 * Any open handle blocks, readers included: stricter than the OWNER rule's "grok holds it for
 * writing", in the safe (stay Working) direction.
 *
 * A release is ONE-SHOT: consuming it clears the key's state (positive control included), so a
 * re-armed watch can only be released again after a fresh held check and a fresh 30 s streak.
 *
 * Holder checks run OFF the poll tick: evaluate() starts a due check in the background and returns
 * the verdict of the checks already completed. Each lsof is SIGKILLed at its timeout and raced
 * against a hard timer that resolves unknown, so a stuck lsof can never stall the shared poller; no
 * new check starts for a key while an earlier lsof process of that key has not actually exited, so
 * stuck processes cannot pile up (one per watched file at most). States are kept least-recently-used
 * (200 keys) and dropped after 10 minutes without an evaluation.
 *
 * A source may name its producers instead (evaluate's producerPids, recordMtime): the Grok unified store
 * (lib/grok_unified_io.js) passes the pids its session lease names, the lease and writer-lock files as holders, and
 * its store files as records with mtime in the fingerprint. The positive control is then a holder with one of
 * those pids; everything else above is unchanged.
 *
 * Two kinds, each its own streak: 'turn' (an open parent turn: turn_started with no turn_ended) and
 * 'subagent-hold' (the parent turn ended but a spawned child never finished — the done hold). The
 * second watches the parent's AND every outstanding child's events.jsonl.
 *
 * DETERMINISM: every completed check and every consume-time record change is reported
 * (onObservation → the production recording, kind background-native-source, source_kind
 * grok-producer-liveness), stamped on the poll clock (poll instant + elapsed). A recording carrying
 * them (rec.grok_producer_liveness, projected by lib/signal_session/grok_producer_liveness_attach.js)
 * replays the same reducer and one-shot consumption at the virtual clock; a recording without them
 * never releases this way.
 */

const fs = require('node:fs');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');

const GROK_PRODUCER_CHECK_MS = 10_000;
const GROK_PRODUCER_GONE_MIN_CHECKS = 3;
const GROK_PRODUCER_GONE_WINDOW_MS = 30_000;
const GROK_PRODUCER_GONE_FRESH_MS = 2 * GROK_PRODUCER_CHECK_MS + 5_000;
const GROK_PRODUCER_LSOF_TIMEOUT_MS = 5_000;
const GROK_PRODUCER_HARD_TIMEOUT_MS = 6_000;
const GROK_PRODUCER_GONE_SOURCE = 'grok_producer_gone';
const GROK_PRODUCER_LIVENESS_SOURCE_KIND = 'grok-producer-liveness';
const KINDS = Object.freeze(['turn', 'subagent-hold']);
const GROK_COMMAND = /^grok/i;

const finite = (value) => Number.isFinite(value);
const sha = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');

const scopeOf = (obs) => (obs && typeof obs.scope === 'string' ? obs.scope : '');

/**
 * Fold one observation.
 * obs: { observed_at_ms, kind, scope, held: true|false|null, grok_holder?: boolean, stable: boolean, fingerprint_sha256 }
 * state: null | { held_scope: string|null, streak: null | { kind, scope, fingerprint_sha256, first_ms, last_ms, checks } }
 * held_scope is the turn in which grok was last seen holding the file (the positive control).
 */
function reduceGrokProducerLiveness(state, obs) {
  const heldScope = obs && obs.held === true && obs.grok_holder === true ? scopeOf(obs) : state ? state.held_scope : null;
  const reset = { held_scope: heldScope === undefined ? null : heldScope, streak: null };
  if (!obs || !finite(obs.observed_at_ms) || !KINDS.includes(obs.kind)) return reset;
  const streak = state && state.streak;
  // A clock regression cannot extend a streak.
  if (streak && obs.observed_at_ms < streak.last_ms) return reset;
  if (obs.held !== false || obs.stable !== true || typeof obs.fingerprint_sha256 !== 'string' || !obs.fingerprint_sha256) return reset;
  if (streak && streak.kind === obs.kind && streak.scope === scopeOf(obs) && streak.fingerprint_sha256 === obs.fingerprint_sha256
    && obs.observed_at_ms - streak.last_ms <= GROK_PRODUCER_GONE_FRESH_MS) {
    return { held_scope: reset.held_scope, streak: { ...streak, last_ms: obs.observed_at_ms, checks: streak.checks + 1 } };
  }
  return { held_scope: reset.held_scope, streak: { kind: obs.kind, scope: scopeOf(obs), fingerprint_sha256: obs.fingerprint_sha256,
    first_ms: obs.observed_at_ms, last_ms: obs.observed_at_ms, checks: 1 } };
}

/** Whether the state proves the producer gone for `kind` at `nowMs`. */
function grokProducerGoneVerdict(state, { kind, nowMs } = {}) {
  const streak = state && state.streak;
  // The positive control must come from the streak's own turn: a grok seen in an earlier turn says
  // nothing about the process that runs this one.
  const gone = !!streak && typeof state.held_scope === 'string' && state.held_scope === streak.scope && streak.kind === kind && finite(nowMs)
    && streak.checks >= GROK_PRODUCER_GONE_MIN_CHECKS
    && streak.last_ms - streak.first_ms >= GROK_PRODUCER_GONE_WINDOW_MS
    && nowMs >= streak.last_ms && nowMs - streak.last_ms <= GROK_PRODUCER_GONE_FRESH_MS;
  return gone
    ? { gone: true, kind, checks: streak.checks, first_ms: streak.first_ms, last_ms: streak.last_ms }
    : { gone: false, kind, checks: streak && streak.kind === kind ? streak.checks : 0, held_scope: state ? state.held_scope : null };
}

/** held: null (unknown) when any check failed; true when any holder other than ownPid remains. */
function heldFromHolderLists(lists, ownPid) {
  if (!Array.isArray(lists) || !lists.length || lists.some((list) => !Array.isArray(list))) return null;
  return lists.some((list) => list.some((h) => !h || h.pid !== ownPid));
}

// lsof's own mount warnings (printed on every run on hosts with unstattable snapshot mounts).
const LSOF_WARNING_LINE = /^(lsof: WARNING: .*|\s+Output information may be incomplete\.|\s+assuming "dev=[0-9a-fA-F]+" from mount table)$/;

/**
 * Interpret one `lsof -nP -Fpc -- <file>` run. Holders, [] for an observed "no holder", or null:
 *   exit 0 with at least one parsed holder -> holders; exit 0 with none -> null (inconsistent);
 *   exit 1 with empty stdout and stderr made only of lsof's mount WARNING lines -> [];
 *   anything else (another exit, stdout on exit 1, a status error such as a missing file) -> null.
 */
function parseLsofHolders(code, stdout, stderr) {
  const out = String(stdout || ''), err = String(stderr || '');
  const holders = []; let pid = null;
  for (const line of out.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line.startsWith('c') && Number.isSafeInteger(pid)) holders.push({ pid, command: line.slice(1) });
  }
  if (code === 0) return holders.length ? holders : null;
  if (code === 1 && !out.trim() && err.split('\n').filter((l) => l.trim()).every((l) => LSOF_WARNING_LINE.test(l))) return [];
  return null;
}

/** Hardened lsof read: SIGKILL at the timeout; never rejects. */
function lsofHoldersHardened(file, { timeoutMs = GROK_PRODUCER_LSOF_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    try {
      execFile('/usr/sbin/lsof', ['-nP', '-Fpc', '--', file], { timeout: timeoutMs, killSignal: 'SIGKILL' }, (error, stdout, stderr) => {
        const code = error ? (Number.isInteger(error.code) ? error.code : null) : 0;
        resolve(error && error.killed ? null : parseLsofHolders(code, stdout, stderr));
      });
    } catch { resolve(null); }
  });
}

/** Resolve a read, or null once the hard timer fires or it rejects (a hung read is unknown). */
function withHardTimeout(promise, ms, accept = Array.isArray) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).then((v) => (accept(v) ? v : null), () => null),
    new Promise((resolve) => { timer = setTimeout(() => resolve(null), ms); }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * The record-file fingerprint: per file `dev:ino:size`, 'absent' or 'error'.
 */
function fingerprintFromParts(files, parts) {
  return sha(files.map((file, i) => `${file}\0${parts[i]}`).join('\n'));
}

async function statFingerprint(files, stat, withMtime = false) {
  const parts = [];
  for (const file of files) {
    try {
      const st = await stat(file);
      // withMtime: a store rewritten in place (SQLite WAL, a same-size meta.json) changes without growing.
      parts.push(withMtime ? `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}` : `${st.dev}:${st.ino}:${st.size}`);
    } catch (err) {
      parts.push(err && err.code === 'ENOENT' ? 'absent' : 'error');
    }
  }
  return fingerprintFromParts(files, parts);
}


/**
 * Production liveness: one state per (task, session dir); at most one background holder check per
 * key per checkMs. evaluate() never waits for lsof.
 */
function createGrokProducerLiveness(options = {}) {
  const now = options.now || Date.now;
  const checkMs = finite(options.checkMs) ? options.checkMs : GROK_PRODUCER_CHECK_MS;
  const hardMs = finite(options.hardTimeoutMs) ? options.hardTimeoutMs : GROK_PRODUCER_HARD_TIMEOUT_MS;
  const ownPid = Number.isSafeInteger(options.ownPid) ? options.ownPid : process.pid;
  const readHolders = options.readHolders || lsofHoldersHardened;
  const stat = options.stat || fs.promises.stat;
  const maxKeys = Number.isSafeInteger(options.maxKeys) ? options.maxKeys : 200;
  const idleMs = finite(options.idleMs) ? options.idleMs : 10 * 60_000;
  const states = new Map();
  const flights = new Set();
  const report = (s, payload) => {
    try {
      if (typeof options.onObservation === 'function') {
        options.onObservation({ task_id: s.taskId, session_id: s.sessionId, source_kind: GROK_PRODUCER_LIVENESS_SOURCE_KIND, ...payload });
      }
    } catch { /* capture never changes product behavior */ }
  };
  const apply = (s, obs) => { s.state = reduceGrokProducerLiveness(s.state, obs); report(s, obs); };
  // The underlying read stays counted until it really settles (its lsof or ssh process exited), even
  // after the hard timer gave up on it: no new check for this key starts while it is stuck.
  const tracked = (s, start) => {
    let raw;
    try { raw = Promise.resolve(start()); } catch { raw = Promise.resolve(null); }
    s.readsRunning += 1;
    raw.then(() => {}, () => {}).finally(() => { s.readsRunning -= 1; });
    return raw;
  };
  async function localProbe(s, holderFiles, recordFiles, recordMtime) {
    const before = await statFingerprint(recordFiles, stat, recordMtime);
    const lists = [];
    for (const file of holderFiles) {
      let list = null;
      try { list = await withHardTimeout(tracked(s, () => readHolders(file)), hardMs); } catch { list = null; }
      lists.push(list);
    }
    return { before, lists, after: await statFingerprint(recordFiles, stat, recordMtime), ownPid };
  }
  async function check(s, { kind, scope, holderFiles, recordFiles, at, producerPids, recordMtime }) {
    const startedReal = now();
    const { before, lists, after, ownPid: own } = await localProbe(s, holderFiles, recordFiles, recordMtime);
    // The positive control: a holder whose pid the source itself names (producerPids, e.g. the Grok unified
    // session lease), else the legacy command rule.
    const isProducer = producerPids ? (h) => producerPids.includes(h.pid) : (h) => GROK_COMMAND.test(h.command);
    if (states.get(s.key) !== s) return; // dropped or evicted meanwhile
    const holders = lists.map((list) => (Array.isArray(list) ? list.map((h) => ({ pid: h.pid, command: String(h.command || '') })) : null));
    apply(s, {
      // On the poll clock: the poll instant that started the check plus the real time it took.
      observed_at_ms: at + Math.max(0, now() - startedReal), started_at_ms: at, kind, scope,
      held: heldFromHolderLists(lists, own),
      grok_holder: holders.some((list) => Array.isArray(list) && list.some((h) => h.pid !== own && isProducer(h))),
      stable: before !== null && before === after, fingerprint_sha256: after, holders, files: holderFiles.length,
    });
  }
  async function evaluate({ key, taskId = '', sessionId = '', kind, scope = '', holderFiles = [], recordFiles = [], nowMs, source = null,
    producerPids = null, recordMtime = false } = {}) {
    if (!key || !KINDS.includes(kind) || !holderFiles.length) return { gone: false, kind, checks: 0 };
    const pids = Array.isArray(producerPids) ? producerPids.filter(Number.isSafeInteger) : null;
    // A source that names its producers but names none here proves nothing: no release.
    if (pids && !pids.length) return { gone: false, kind, checks: 0 };
    // A remote (SSH) source is refused (SSH tracking removed 2026-11-18); never fall back to local files.
    if (source !== null) return { gone: false, kind, checks: 0 };
    const at = finite(nowMs) ? nowMs : now();
    const real = now();
    // Watches that stopped evaluating (ended, dismissed, paused at a gate) age out.
    for (const [k, v] of states) if (k !== key && real - v.usedReal > idleMs) states.delete(k);
    let s = states.get(key);
    if (s) states.delete(key); // least-recently-used: re-insert at the newest position
    else s = { key, taskId, sessionId, state: null, lastCheckMs: -Infinity, flight: null, readsRunning: 0 };
    s.usedReal = real;
    states.set(key, s);
    while (states.size > maxKeys) states.delete(states.keys().next().value);
    const scopeId = String(scope || '');
    // Records written since the streak's fingerprint end the streak NOW, not at the next check.
    if (s.state && s.state.streak) {
      let fp = '';
      try { fp = await statFingerprint(recordFiles, stat, recordMtime === true); } catch { fp = ''; }
      if (states.get(key) === s && s.state && s.state.streak && fp !== s.state.streak.fingerprint_sha256) {
        apply(s, { observed_at_ms: at, kind, scope: scopeId, held: null, stable: false, fingerprint_sha256: fp, reason: 'records-changed' });
      }
    }
    const verdict = grokProducerGoneVerdict(s.state, { kind, nowMs: at });
    if (verdict.gone) { s.state = null; return verdict; } // one-shot: the release consumes the state
    if (!s.flight && s.readsRunning === 0 && (at - s.lastCheckMs >= checkMs || at < s.lastCheckMs)) {
      s.lastCheckMs = at;
      const flight = check(s, { kind, scope: scopeId, holderFiles: holderFiles.slice(), recordFiles: recordFiles.slice(), at,
        producerPids: pids, recordMtime: recordMtime === true })
        .catch(() => {}).finally(() => { if (s.flight === flight) s.flight = null; flights.delete(flight); });
      s.flight = flight;
      flights.add(flight);
    }
    return verdict;
  }
  function drop(key) { states.delete(key); }
  function settled() { return Promise.allSettled([...flights]); }
  return { evaluate, drop, settled, _states: states };
}

function recordedObservation(o) {
  return o && finite(o.observed_at_ms) && KINDS.includes(o.kind) && (o.held === true || o.held === false || o.held === null)
    && typeof o.stable === 'boolean' && typeof o.fingerprint_sha256 === 'string';
}

/**
 * Replay liveness: the recorded observations (rec.grok_producer_liveness.observations), folded in
 * their recorded order up to the virtual clock, with the same one-shot consumption. Files are not read.
 */
function createRecordedGrokProducerLiveness(observations) {
  const rows = (Array.isArray(observations) ? observations : []).filter(recordedObservation)
    .slice().sort((a, b) => a.observed_at_ms - b.observed_at_ms || (a.app_trace_seq || 0) - (b.app_trace_seq || 0));
  let index = 0;
  let state = null;
  let lastNow = -Infinity;
  async function evaluate({ kind, nowMs } = {}) {
    if (!finite(nowMs)) return { gone: false, kind, checks: 0 };
    if (nowMs < lastNow) { index = 0; state = null; }
    lastNow = nowMs;
    while (index < rows.length && rows[index].observed_at_ms <= nowMs) state = reduceGrokProducerLiveness(state, rows[index++]);
    const verdict = grokProducerGoneVerdict(state, { kind, nowMs });
    if (verdict.gone) state = null;
    return verdict;
  }
  return { evaluate, recorded: true, count: rows.length };
}

module.exports = {
  GROK_PRODUCER_CHECK_MS,
  GROK_PRODUCER_GONE_MIN_CHECKS,
  GROK_PRODUCER_GONE_WINDOW_MS,
  GROK_PRODUCER_GONE_FRESH_MS,
  GROK_PRODUCER_LSOF_TIMEOUT_MS,
  GROK_PRODUCER_HARD_TIMEOUT_MS,
  GROK_PRODUCER_GONE_SOURCE,
  GROK_PRODUCER_LIVENESS_SOURCE_KIND,
  reduceGrokProducerLiveness,
  grokProducerGoneVerdict,
  heldFromHolderLists,
  parseLsofHolders,
  fingerprintFromParts,
  lsofHoldersHardened,
  createGrokProducerLiveness,
  createRecordedGrokProducerLiveness,
  recordedObservation,
};
