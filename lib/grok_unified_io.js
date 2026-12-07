'use strict';

/*
 * grok_unified_io.js — the I/O half of the Grok unified-channel source (Grok CLI 2.0.9 / Cursor agent host).
 * It reads the watched session, its in-view descendants and its daemon's logs once per evaluation, runs stage 2
 * (lib/grok_unified_records.js) and serves the result through the tracker's six `io` functions
 * (lib/grok_session_tracker.js grokTurnCompletedSince / grokWatchActiveGenerationSince), plus capability flags:
 *   producerLiveness  true: an open turn whose producer is gone releases as the legacy path does, with the
 *                     unified holder rule (below);
 *   schedules         false: 2.0.9 has no scheduler tool, so no spent-schedule or scheduled-child-wake read;
 *   cancelFinal       false: a cancelled turn takes the same path as a local legacy one (children read,
 *                     last_record_ms reported), not the old remote early return;
 *   subagentWake      true: a sub-agent woken by its own job's end runs a turn only its own store records (2.0.9
 *                     does not wake the parent after a child's later turn), so io.subagentWake names it and a
 *                     finished watch re-arms on it (lib/grok_session_tracker.js grokWatchActiveGenerationSince);
 *   endedTurnWake     true: the store writes a short turn only at its end (d2-supervised-short: a 2.1 s wake turn first
 *                     written ended), so a turn that began after a finished watch's Done and has already ended re-arms
 *                     it at its own start (grokWatchActiveGenerationSince ended_turn_wake), never only a running one;
 *   ownGateResume     true: a gate's answer, its result and the turn's end can all land between two polls (batch D d1),
 *                     so a pause on the watched session's own gate resumes Working while the turn's Done is held
 *                     (grokWatchActiveGenerationSince own_gate_resolution); a legacy read keeps the pause.
 * The view follows every Task call of each conversation's latest turn and, while their child still has open work or
 * ran in the watched session's latest turn, its earlier turns' Task calls too (childLinks), bounded per conversation
 * and per evaluation.
 * It also builds unified picker rows (discoverUnifiedGrokRuns) and the native title/preview reading.
 *
 * Which session is unified is decided by shape only: exactly <GROK_HOME>/agent-host/sessions/<uuid> with a
 * meta.json of the unified shape (lib/grok_unified_store.js isUnifiedSessionDir). No build or channel is read.
 *
 * Producer liveness (lib/grok_producer_liveness.js, the same reducer and thresholds as legacy). Evidence: the lease
 * <GROK_HOME>/agent-host/session-leases/<sid>.lock names the daemon pid (line 1, also the daemon-<pid>.sock and
 * daemon-<pid>-*.log name) and the node host pid (line 3: the "(node:<pid>)" process that opens SQLite in that
 * daemon's log). On a live 2.0.9 pair (2026-12-03) lsof showed the daemon (command agent-host-<build>-macos-aarch64,
 * argv0 grok) holding the lease open and the node host holding session-writers/<sid>.lock and session.sqlite, while
 * the session sat idle for hours; the lease FILE outlives the process (still present after a clean exit). So the
 * holders are the lease and the writer lock, the positive control is a holder whose pid is one the lease names
 * (identity, not a command name: the legacy /^grok/ rule never matches agent-host), and the record files are the
 * store's meta.json, session.sqlite and -wal (size and mtime). A session with no readable lease gets no release.
 */

const fs = require('fs');
const path = require('path');
const store = require('./grok_unified_store');
const hostLog = require('./grok_agent_host_log');
const records = require('./grok_unified_records');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_CACHE = 256;
const MAX_CONVERSATIONS = 64;
const MAX_LOG_EVENTS = 20000;
const MAX_LOG_PASSES = 8;
const MAX_LEASE_SCAN = 200;
const MAX_INDEX = 5000;
const MAX_PENDING_RECHECK = 64;
const CHILD_CREATED_SLACK_MS = 60_000;
// Earlier-turn sub-agents (childLinks): the newest root-16 children of one conversation considered, and the store
// reads one evaluation may spend deciding whether such a child (or a sub-agent it linked) still has open work.
const MAX_EARLIER_CHILDREN = 32;
const MAX_EARLIER_READS = 256;

const finite = (v) => typeof v === 'number' && Number.isFinite(v);

function lruSet(map, key, value, max = MAX_CACHE) {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) map.delete(map.keys().next().value);
}

function fileSig(p) {
  try {
    const st = fs.lstatSync(p);
    return `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  } catch {
    return '-';
  }
}

function storeSig(dir) {
  return ['meta.json', 'session.sqlite', 'session.sqlite-wal'].map((f) => fileSig(path.join(dir, f))).join('|');
}

function grokHomeOf(homeDir) {
  return require('./grok_session_tracker').getGrokHome(homeDir || undefined);
}

/** Pure shape check of a path against a grok home: exactly <grok home>/agent-host/sessions/<uuid> (no I/O). */
function isUnifiedSessionPathUnder(sessionDir, grokHome) {
  const raw = typeof sessionDir === 'string' ? sessionDir.trim() : '';
  if (!raw) return false;
  const rel = path.relative(path.resolve(store.unifiedSessionsRoot(grokHome)), path.resolve(raw));
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel) && !rel.includes(path.sep) && UUID_RE.test(rel);
}

/** Pure shape check of a path: exactly <grok home>/agent-host/sessions/<uuid> (no I/O). */
function isUnifiedGrokSessionPath(sessionDir, homeDir) {
  return isUnifiedSessionPathUnder(sessionDir, grokHomeOf(homeDir));
}

/** The watch-link guard for a unified dir: the exact path shape, a real directory, a unified meta.json. */
function assertUnifiedGrokWatchDir(sessionDir, homeDir) {
  const dir = store.assertUnifiedSessionDir(sessionDir, grokHomeOf(homeDir));
  if (!store.isUnifiedSessionDir(dir)) throw new Error('Grok unified session dir has no unified meta.json');
  return dir;
}

function unreadable(reason, transient, sessionId = '') {
  const err = new Error(`Grok unified session unreadable (${reason})`);
  err.code = 'GROK_UNIFIED_UNREADABLE';
  err.reason = String(reason || 'unreadable');
  err.transient = !!transient;
  err.session_id = sessionId;
  return err;
}

function enoent(file) {
  const err = new Error(`ENOENT: no unified record stream ${path.basename(String(file || ''))}`);
  err.code = 'ENOENT';
  return err;
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return !!(err && err.code === 'EPERM'); }
}

/**
 * The shared, process-wide reader state: decoded snapshots (keyed by the store's file signature), child links
 * (immutable once a session has its first user message), the session index (created times are immutable) and the
 * incremental daemon-log parse state. Every cache is bounded. The raw store reads go through the snapshot cache the
 * feed adapter shares (lib/grok_unified_store.js sharedSnapshotCache, bounded by sessions and bytes), so a store
 * change is read once and only its new blobs are read.
 *
 * options.reader replaces the native reads (a signal-recording replay, lib/grok_unified_replay.js): any of
 *   decode(dir, grokHome)               the decoded session, or throws grokUnifiedUnreadable(...)
 *   listSessions(grokHome)              Map id -> { id, dir, created_ms, updated_ms, title }
 *   readLease(grokHome, sessionId)      lib/grok_agent_host_log.js readSessionLease's result shape
 *   listLeases(grokHome)                session ids that hold a lease, newest first
 *   readDaemonLogs(grokHome, pid, now)  the daemon's parsed events, each with clock_ms, or null with no log
 *   pidAlive(pid)                       whether a pid is alive
 *   assertSessionDir(dir, grokHome)     the watched dir exists (throws when it does not)
 * A function not given keeps today's file read; loadView and everything after it runs unchanged.
 */
function createGrokUnifiedSource(options = {}) {
  const dbCache = options.snapshotCache instanceof Map ? options.snapshotCache : store.sharedSnapshotCache();
  // Read limits passed to the store read (tests: a small maxTotalBytes); production uses the store's defaults.
  const readOptions = options.readOptions && typeof options.readOptions === 'object' ? options.readOptions : {};
  const decodeCache = new Map();
  const linkCache = new Map();
  const earlierReads = new Map(); // dir -> the last decode the earlier-turn walk read (readEarlierChild)
  const logStates = new Map();
  // Which logs each daemon pid had at this source's last read of it: a log that appeared since holds only newer lines.
  const logSightings = hostLog.createDaemonLogSightings(64);
  const leaseOf = new Map();
  const indexes = new Map();
  const now = typeof options.now === 'function' ? options.now : Date.now;

  function fileDecode(dir, grokHome) {
    const sig = storeSig(dir);
    const hit = decodeCache.get(dir);
    if (hit && hit.sig === sig) { lruSet(decodeCache, dir, hit); return hit.decoded; }
    const read = store.readUnifiedSessionSnapshot(dir, { ...readOptions, grokHome, cache: dbCache });
    if (!read.ok) throw unreadable(read.reason, read.transient, path.basename(dir));
    const decoded = store.decodeUnifiedSnapshot(read.snapshot);
    if (!decoded.ok) throw unreadable(decoded.reason, !!decoded.torn, path.basename(dir));
    lruSet(decodeCache, dir, { sig, decoded });
    return decoded;
  }

  /** id -> { id, dir, created_ms } for every unified session; rebuilt when the sessions folder changes. */
  function fileListSessions(grokHome) {
    const root = store.unifiedSessionsRoot(grokHome);
    let mtime = null;
    try { mtime = fs.statSync(root).mtimeMs; } catch { return new Map(); }
    const cached = indexes.get(root);
    // A session folder is created before its meta.json and session.sqlite, and writing those does not touch the
    // sessions folder's time; folders that failed the shape check are re-checked on every call until they pass.
    const ready = (name) => { try { return fs.statSync(path.join(root, name, 'meta.json')).isFile(); } catch { return false; } };
    if (cached && cached.mtime === mtime && !cached.pending.some(ready)) return cached.entries;
    const listed = store.listUnifiedSessions(grokHome, { links: false, maxSessions: MAX_INDEX });
    const entries = new Map(listed.sessions.map((s) => [s.session_id, { id: s.session_id, dir: s.dir, created_ms: s.created_ms,
      updated_ms: s.updated_ms, title: s.title }]));
    let pending = [];
    try {
      pending = fs.readdirSync(root, { withFileTypes: true })
        .filter((e) => e.isDirectory() && UUID_RE.test(e.name) && !entries.has(e.name))
        .map((e) => e.name).slice(0, MAX_PENDING_RECHECK);
    } catch { pending = []; }
    lruSet(indexes, root, { mtime, entries, pending }, 8);
    return entries;
  }

  /** A session's parent Task call id ("subagent-task-<id>"), null for a root; undefined until it has a turn. */
  function linkOf(entry, grokHome) {
    if (linkCache.has(entry.dir)) return linkCache.get(entry.dir);
    let decoded;
    try { decoded = decode(entry.dir, grokHome); } catch { return undefined; }
    if (!decoded.turns.length) return undefined;
    lruSet(linkCache, entry.dir, decoded.subagent_parent_tool_call_id || null, 4096);
    return decoded.subagent_parent_tool_call_id || null;
  }

  /**
   * Task call id -> child session id: every Task call of a conversation's latest turn (found among sessions created
   * since that turn began: a running Task has no result and no root 16 entry yet), then the Task calls of its earlier
   * turns whose child is still part of the watched session's work (earlierTurnLinks).
   */
  function childLinks(convId, decoded, grokHome, notes, scope) {
    const out = new Map();
    const latest = decoded.turns[decoded.turns.length - 1];
    if (!latest) return out;
    const want = new Set(decoded.tool_calls.filter((c) => records.isTaskSpawnCall(c) && c.request_id === latest.request_id).map((c) => c.tool_call_id));
    if (want.size) {
      const startMs = Math.max(finite(latest.started_ms) ? latest.started_ms : 0, 0);
      const floor = startMs > 0 ? startMs - CHILD_CREATED_SLACK_MS : 0;
      const dup = new Set();
      for (const entry of sessionIndex(grokHome).values()) {
        if (entry.id === convId || (finite(entry.created_ms) && entry.created_ms < floor)) continue;
        const link = linkOf(entry, grokHome);
        if (!link || !want.has(link)) continue;
        if (out.has(link)) dup.add(link);
        else out.set(link, entry.id);
      }
      for (const link of dup) { out.delete(link); notes.add('subagent.link-claimed-twice'); }
    }
    if (scope) {
      const latestKids = new Set(out.values());
      for (const [link, childId] of earlierTurnLinks(convId, decoded, latest, grokHome, notes, scope, latestKids)) {
        if (!out.has(link) && !latestKids.has(childId)) out.set(link, childId);
      }
    }
    return out;
  }

  /**
   * A child's store read for the earlier-turn walk (kept for the view: scope.decoded). A read that may pass by itself (a
   * store being written) serves the child's last read, so a child that holds the row does not drop out for one read;
   * with none, or a store that cannot be read for good, the child is left unlinked (noted), as before this walk existed.
   */
  function readEarlierChild(childId, grokHome, notes, scope) {
    const dir = store.unifiedSessionDirForId(childId, grokHome);
    if (!dir) return null;
    if (scope.reads >= MAX_EARLIER_READS) { notes.add('subagent.earlier-read-cap'); return null; }
    scope.reads += 1;
    let decoded = null;
    try {
      decoded = decode(dir, grokHome);
      lruSet(earlierReads, dir, decoded);
    } catch (err) {
      if (err && err.code === 'GROK_UNIFIED_UNREADABLE' && err.transient && earlierReads.has(dir)) {
        decoded = earlierReads.get(dir);
        notes.add('subagent.earlier-last-read');
      } else {
        notes.add('subagent.earlier-unreadable');
        return null;
      }
    }
    scope.decoded.set(childId, decoded);
    return decoded;
  }

  /**
   * The children an earlier turn's Task calls linked (root 16, written when a Task call ends, newest first, at most
   * MAX_EARLIER_CHILDREN), each claimed by its own link (its first user message id `subagent-task-<toolCallId>`)
   * and kept only while it or a sub-agent it linked has open work or ran after the watched session's latest turn
   * began (lib/grok_unified_records.js ownWorkOpenSince). A background child that outlives its parent's turn, and
   * its own jobs, so stay counted after the parent's next (wake) turn begins; a finished one costs one cached read.
   */
  function earlierTurnLinks(convId, decoded, latest, grokHome, notes, scope, skip = new Set()) {
    const out = new Map();
    const want = new Set(decoded.tool_calls.filter((c) => records.isTaskSpawnCall(c) && c.result_present && c.request_id !== latest.request_id)
      .map((c) => c.tool_call_id));
    if (!want.size) return out;
    const listed = (decoded.children || []).filter((c) => c && typeof c.session_id === 'string' && c.session_id !== convId && c.session_id !== scope.rootId
      && !skip.has(c.session_id))
      .sort((a, b) => (finite(b.recorded_ms) ? b.recorded_ms : 0) - (finite(a.recorded_ms) ? a.recorded_ms : 0));
    if (listed.length > MAX_EARLIER_CHILDREN) notes.add('subagent.earlier-cap');
    const claimed = new Map();
    const dup = new Set();
    for (const entry of listed.slice(0, MAX_EARLIER_CHILDREN)) {
      const child = readEarlierChild(entry.session_id, grokHome, notes, scope);
      const link = child && child.turns.length ? child.subagent_parent_tool_call_id : null;
      if (!link || !want.has(link)) continue;
      if (claimed.has(link) && claimed.get(link).id !== entry.session_id) dup.add(link);
      else claimed.set(link, { id: entry.session_id, child });
    }
    for (const link of dup) { claimed.delete(link); notes.add('subagent.link-claimed-twice'); }
    for (const [link, { id, child }] of claimed) if (earlierSubtreeOpen(id, child, grokHome, notes, scope, 1)) out.set(link, id);
    return out;
  }

  /** Whether a child (read), or any sub-agent it linked (root 16, by its own link), has open work or ran since the horizon. */
  function earlierSubtreeOpen(childId, child, grokHome, notes, scope, depth) {
    if (scope.open.has(childId)) return scope.open.get(childId);
    scope.open.set(childId, false); // a link cycle reads as closed
    let open = records.ownWorkOpenSince(child, scope.horizonMs);
    if (!open && depth < records.MAX_DEPTH) {
      const calls = new Set(child.tool_calls.filter((c) => records.isTaskSpawnCall(c)).map((c) => c.tool_call_id));
      const kids = (child.children || []).filter((c) => c && typeof c.session_id === 'string' && c.session_id !== childId)
        .sort((a, b) => (finite(b.recorded_ms) ? b.recorded_ms : 0) - (finite(a.recorded_ms) ? a.recorded_ms : 0)).slice(0, MAX_EARLIER_CHILDREN);
      for (const kid of kids) {
        if (scope.open.has(kid.session_id)) { if (scope.open.get(kid.session_id)) { open = true; break; } continue; }
        const grand = readEarlierChild(kid.session_id, grokHome, notes, scope);
        if (!grand || !grand.turns.length || !calls.has(grand.subagent_parent_tool_call_id)) continue;
        if (earlierSubtreeOpen(kid.session_id, grand, grokHome, notes, scope, depth + 1)) { open = true; break; }
      }
    }
    scope.open.set(childId, open);
    return open;
  }

  /**
   * The lines of each log of one daemon pid, each clocked when this source first read it (lib/grok_agent_host_log.js
   * clockDaemonLogRead: the read's file time, or a catch-up read's printed clock — this source's first read of a log
   * that was already there, as after an Orchestra restart); null when it has no log.
   */
  function fileReadDaemonLogs(grokHome, pid, nowMs) {
    const paths = hostLog.daemonLogsForPid(grokHome, pid);
    const appeared = logSightings.appeared(`${grokHome}\0${pid}`, paths);
    if (!paths.length) return null;
    let events = [];
    for (const p of paths) {
      let st = logStates.get(p);
      if (!st) st = { state: hostLog.createDaemonLogState({ caughtUp: appeared.has(p) }), events: [] };
      lruSet(logStates, p, st, 64);
      // A large log is caught up in bounded passes (each read is capped); a partial last line waits.
      let gone = false;
      for (let pass = 0; pass < MAX_LOG_PASSES; pass++) {
        const before = st.state.offset;
        const r = hostLog.readDaemonLogIncrement(p, st.state);
        if (!r.ok) { gone = r.reason === 'missing'; break; }
        if (r.reset) st.events = [];
        let stat = null;
        try { stat = fs.statSync(p); } catch { /* gone after the read */ }
        // The file's mtime after the read bounds every line in it from above (most lines carry no clock of their own).
        const clocked = hostLog.clockDaemonLogRead(st.state, r, { boundMs: stat ? Math.min(nowMs, stat.mtimeMs) : nowMs,
          prevOffset: before, sizeAfter: stat ? stat.size : null });
        if (clocked.length) {
          for (const e of clocked) st.events.push({ ...e, log: path.basename(p) });
          if (st.events.length > MAX_LOG_EVENTS) st.events.splice(0, st.events.length - MAX_LOG_EVENTS);
        }
        if (!stat || st.state.offset >= stat.size || (st.state.offset === before && !r.reset)) break;
      }
      if (gone) { logStates.delete(p); continue; }
      events = events.concat(st.events);
    }
    return events;
  }

  /** Session ids holding a lease file, newest lease first (at most MAX_LEASE_SCAN); null when the folder is unreadable. */
  function fileListLeases(grokHome) {
    const dir = path.join(grokHome, 'agent-host', 'session-leases');
    let names = [];
    try { names = fs.readdirSync(dir).filter((n) => /\.lock$/.test(n) && UUID_RE.test(n.slice(0, -5))); } catch { return null; }
    return names.map((n) => { try { return [n, fs.statSync(path.join(dir, n)).mtimeMs]; } catch { return [n, 0]; } })
      .sort((a, b) => b[1] - a[1]).slice(0, MAX_LEASE_SCAN).map(([n]) => n.slice(0, -5));
  }

  // The native reads, each replaceable through options.reader (see above).
  const injected = options.reader && typeof options.reader === 'object' ? options.reader : {};
  const pick = (name, fallback) => (typeof injected[name] === 'function' ? injected[name] : fallback);
  const reader = {
    decode: pick('decode', fileDecode),
    listSessions: pick('listSessions', fileListSessions),
    readLease: pick('readLease', (grokHome, sessionId) => hostLog.readSessionLease(grokHome, sessionId)),
    listLeases: pick('listLeases', fileListLeases),
    readDaemonLogs: pick('readDaemonLogs', fileReadDaemonLogs),
    pidAlive: pick('pidAlive', pidAlive),
    assertSessionDir: pick('assertSessionDir', (dir, grokHome) => store.assertUnifiedSessionDir(dir, grokHome)),
  };
  const decode = (dir, grokHome) => reader.decode(dir, grokHome);
  const sessionIndex = (grokHome) => reader.listSessions(grokHome);
  const readDaemonLogs = (grokHome, pid, nowMs) => reader.readDaemonLogs(grokHome, pid, nowMs);

  function leaseInfo(grokHome, sessionId) {
    const lease = reader.readLease(grokHome, sessionId);
    if (!lease.ok) return lease;
    const host = /^\d{1,10}$/.test(lease.extra_lines[0] || '') ? Number(lease.extra_lines[0]) : null;
    return { ...lease, session_id: sessionId, host_pid: host,
      file: path.join(grokHome, 'agent-host', 'session-leases', `${sessionId}.lock`) };
  }

  /**
   * A session without its own lease (a sub-agent watched directly) runs in an ancestor's daemon: the lease whose
   * live daemon's log names one of the view's conversation ids (identifiers only).
   */
  function findLeaseByLog(grokHome, conversationIds, nowMs) {
    const cachedId = [...conversationIds].map((id) => leaseOf.get(id)).find(Boolean);
    if (cachedId) {
      const lease = leaseInfo(grokHome, cachedId);
      if (lease.ok) return lease;
    }
    const leased = reader.listLeases(grokHome);
    if (!leased) return null;
    for (const sessionId of leased) {
      const lease = leaseInfo(grokHome, sessionId);
      if (!lease.ok || !reader.pidAlive(lease.pid)) continue;
      const events = readDaemonLogs(grokHome, lease.pid, nowMs) || [];
      const named = events.some((e) => conversationIds.has(e.conversation_id) || conversationIds.has(e.child_conversation_id));
      if (named) {
        for (const id of conversationIds) lruSet(leaseOf, id, lease.session_id, 4096);
        return lease;
      }
    }
    return null;
  }

  /**
   * Read one watched session (rootDir already path-guarded): the stores, then — only when some conversation in the
   * view has a running turn (gates live in running turns) — its daemon's logs, then stage 2. A gate line for a call
   * the store read just missed still binds by the line's conversation id. Throws (code GROK_UNIFIED_UNREADABLE, with
   * its reason, transient flag and session_id) when the root, or a child still in flight, cannot be read: grokUnifiedIo
   * serves a failure that will not pass by itself as Unknown, and leaves a transient one for the next read (the
   * watch keeps its state meanwhile); never Done or Cancelled.
   */
  function loadView(rootDir, { grokHome, nowMs, children = true } = {}) {
    const at = finite(nowMs) ? nowMs : now();
    const rootId = path.basename(rootDir);
    const notes = new Set();
    let lease = leaseInfo(grokHome, rootId);
    const conversations = new Map([[rootId, decode(rootDir, grokHome)]]);
    const dirs = new Map([[rootId, rootDir]]);
    const linksOf = new Map();
    const queue = children ? [[rootId, 0]] : [];
    // The earlier-turn walk's horizon is the watched session's latest turn start (the turn the tracker counts
    // sub-agents from); its read budget and verdicts are shared by the whole evaluation.
    const horizon = records.latestTurnStartMs(conversations.get(rootId));
    const scope = { rootId, horizonMs: finite(horizon) ? horizon : 0, reads: 0, open: new Map(), decoded: new Map() };
    while (queue.length) {
      const [id, depth] = queue.shift();
      if (depth >= records.MAX_DEPTH) { notes.add('subagent.depth-cap'); continue; }
      const parent = conversations.get(id);
      const links = childLinks(id, parent, grokHome, notes, scope);
      linksOf.set(id, links);
      for (const [toolCallId, childId] of links) {
        if (conversations.has(childId)) continue;
        if (conversations.size >= MAX_CONVERSATIONS) { notes.add('subagent.count-cap'); break; }
        const dir = store.unifiedSessionDirForId(childId, grokHome);
        try {
          // An earlier turn's child keeps the read its walk decided on (the same evaluation).
          conversations.set(childId, scope.decoded.get(childId) || decode(dir, grokHome));
          dirs.set(childId, dir);
          queue.push([childId, depth + 1]);
        } catch (err) {
          const call = parent.tool_calls.find((c) => c.tool_call_id === toolCallId);
          // A child still in flight that cannot be read makes the whole reading unknown.
          if (call && !call.result_present) throw err;
          notes.add('subagent.handed-back-unreadable');
        }
      }
    }
    let logEvents = null;
    const anyRunning = [...conversations.values()].some((d) => d.turns.length && d.turns[d.turns.length - 1].status === 'running');
    if (anyRunning) {
      if (!lease.ok && lease.reason === 'no-lease') {
        const found = findLeaseByLog(grokHome, new Set(conversations.keys()), at);
        if (found) lease = found;
      }
      if (lease.ok) logEvents = readDaemonLogs(grokHome, lease.pid, at);
    } else if (children && lease.ok && reader.pidAlive(lease.pid)) {
      // Idle, a watch evaluation still reads its live daemon's log: what happened between two reads of a turn that has
      // since ended is only there (a permission answered, then the turn's end, between two polls: d1), and the log is
      // read incrementally, so each line keeps the clock of the read that first saw it.
      logEvents = readDaemonLogs(grokHome, lease.pid, at);
    }
    const log = logEvents ? { available: true, events: logEvents } : { available: false, events: [] };
    const out = records.grokUnifiedRecords({ rootId, conversations, linksOf, log, nowMs: at });
    for (const n of notes) out.notes.push(n);
    const texts = new Map();
    for (const [id, conv] of out.byConversation) {
      texts.set(path.join(dirs.get(id), 'events.jsonl'), records.recordsToJsonl(conv.events));
      texts.set(path.join(dirs.get(id), 'updates.jsonl'), id === rootId ? records.recordsToJsonl(out.updates) : '');
    }
    const idOfDir = new Map([...dirs].map(([id, dir]) => [dir, id]));
    const writers = (sid) => path.join(grokHome, 'agent-host', 'session-writers', `${sid}.lock`);
    const storeFiles = (dir) => ['meta.json', 'session.sqlite', 'session.sqlite-wal'].map((f) => path.join(dir, f));
    return {
      rootId, rootDir, conversations, dirs, linksOf, records: out, lease: lease.ok ? lease : null, logAvailable: log.available,
      textFor: (file) => (texts.has(path.resolve(file)) ? texts.get(path.resolve(file)) : null),
      summaryFor: (dir) => {
        const id = idOfDir.get(path.resolve(String(dir || '')));
        return id ? out.byConversation.get(id).summary : null;
      },
      childDir: (childId) => (childId !== rootId && dirs.get(childId)) || '',
      childActivityMs: (childId) => {
        const d = conversations.get(childId);
        return d && finite(d.updated_ms) ? d.updated_ms : 0;
      },
      mtimeFor: (file) => {
        const id = idOfDir.get(path.dirname(path.resolve(String(file || ''))));
        const d = id ? conversations.get(id) : null;
        return d && finite(d.updated_ms) ? d.updated_ms : 0;
      },
      producerFiles: (kind, childIds = []) => {
        if (!lease.ok) return null;
        const holderFiles = [lease.file, writers(rootId)];
        const recordFiles = storeFiles(rootDir);
        if (kind === 'subagent-hold') {
          // Each held child and every sub-agent it linked (a hold can rest on a descendant woken after its parent
          // handed back): their writer locks hold, their store writes are records.
          const held = new Set();
          const addTree = (id, depth) => {
            if (held.has(id) || depth > records.MAX_DEPTH || !dirs.has(id) || id === rootId) return;
            held.add(id);
            for (const kid of (linksOf.get(id) || new Map()).values()) addTree(kid, depth + 1);
          };
          for (const childId of childIds) addTree(childId, 1);
          for (const id of held) {
            holderFiles.push(writers(id));
            recordFiles.push(...storeFiles(dirs.get(id)));
          }
        }
        return { holderFiles, recordFiles, producerPids: [lease.pid, lease.host_pid].filter(Number.isSafeInteger), recordMtime: true };
      },
    };
  }

  return { decode, sessionIndex, loadView, readDaemonLogs, assertSessionDir: (dir, grokHome) => reader.assertSessionDir(dir, grokHome),
    _caches: { decodeCache, linkCache, earlierReads, logStates, leaseOf, indexes } };
}

let shared = null;
function sharedGrokUnifiedSource() {
  if (!shared) shared = createGrokUnifiedSource();
  return shared;
}

/**
 * The tracker's `io` for one evaluation of one unified session. resolveSessionDir path-guards the dir and reads
 * the whole view once; every other function serves from that view. `grokHome` (optional) names the grok home
 * directly instead of deriving it from homeDir and GROK_HOME: a recording replay passes its own virtual home, so
 * its reading never depends on the replaying machine's environment.
 */
function grokUnifiedIo({ homeDir, grokHome: grokHomeOverride = '', source = null, nowMs, producerLiveness = true } = {}) {
  const src = source || sharedGrokUnifiedSource();
  const grokHome = typeof grokHomeOverride === 'string' && grokHomeOverride ? grokHomeOverride : grokHomeOf(homeDir);
  const assertDir = typeof src.assertSessionDir === 'function' ? src.assertSessionDir : store.assertUnifiedSessionDir;
  let view = null;
  let loadError = null;
  let unreadableStore = null;
  return {
    // subagentWake: a sub-agent's later turn (woken by its own job's end) is written only to its own store, so the
    // watched session has no new turn to re-arm a finished watch on; subagentWake() names that turn instead.
    // endedTurnWake: a short turn is written only at its end, so a finished watch re-arms on a whole turn after its Done.
    // ownGateResume: a pause on the session's own gate resumes once it was answered and its turn ended between two polls.
    capabilities: { producerLiveness, schedules: false, cancelFinal: false, subagentWake: true, endedTurnWake: true, ownGateResume: true,
      store: 'grok-unified' },
    // The path shape is checked here; a missing dir reads as ENOENT and a store that cannot be read right now as its
    // own error at the first read, as a legacy session without events.jsonl does (the generation read then serves
    // null). A store that cannot be read for good (too large, an undecodable root, a meta.json that lost its shape)
    // is seen but unreadable: no records, and sourceUnknown says why, so the tracker serves Unknown instead of
    // leaving the row as it was.
    async resolveSessionDir(sessionDir) {
      const dir = path.resolve(String(sessionDir || '').trim());
      if (!isUnifiedSessionPathUnder(dir, grokHome)) throw new Error('Grok unified session dir must be <grok home>/agent-host/sessions/<session uuid>');
      if (!view || view.rootDir !== dir) {
        view = null;
        loadError = null;
        unreadableStore = null;
        try { assertDir(dir, grokHome); } catch { loadError = enoent(dir); return dir; }
        try {
          view = src.loadView(dir, { grokHome, nowMs });
        } catch (err) {
          if (err && err.code === 'GROK_UNIFIED_UNREADABLE' && !err.transient) {
            unreadableStore = { reason: `store-${err.reason}`, conversation_id: err.session_id || path.basename(dir) };
          } else loadError = err;
        }
      }
      return dir;
    },
    async readSummary(dir) { return view ? view.summaryFor(dir) : null; },
    async readTailText(file) {
      if (loadError) throw loadError;
      if (unreadableStore) return '';
      const text = view ? view.textFor(file) : null;
      if (text === null) throw enoent(file);
      return text;
    },
    async readUpdatesBookends() { return ''; },
    // What the reading cannot tell: a store unreadable for good, or (records.unknownStates) the latest turn of the
    // watched session or of a sub-agent in flight decoding as 'unknown'. { reason, conversation_id, count } or null;
    // the tracker then serves Unknown.
    sourceUnknown() {
      if (unreadableStore) return { ...unreadableStore, count: 1 };
      const unknown = view ? view.records.unknown : [];
      return unknown.length ? { reason: unknown[0].reason, conversation_id: unknown[0].conversation_id, count: unknown.length } : null;
    },
    // The earliest start (records.wakes: its bookends' instant) of a sub-agent of the watched session that is in flight
    // now and began after `afterMs` (a finished watch's Done), as { started_at_ms }; null when there is none.
    subagentWake(afterMs) {
      const starts = (view ? view.records.wakes || [] : []).map((w) => w.started_ms).filter((ms) => finite(ms) && ms > afterMs);
      return starts.length ? { started_at_ms: Math.min(...starts) } : null;
    },
    async childSessionDir(_parent, childId) { return view ? view.childDir(String(childId || '')) : ''; },
    async childActivityMs(childId) { return view ? view.childActivityMs(String(childId || '')) : 0; },
    async mtimeMs(file) { return view ? view.mtimeFor(file) : 0; },
    async producerFiles(_resolved, kind, childIds) { return view ? view.producerFiles(kind, childIds) : null; },
    get view() { return view; },
  };
}

/**
 * Unified picker rows (grokPickerRow, the legacy row builder), newest first, at most maxRuns. Each row reads only
 * the session itself (no children) and, for a running turn, its daemon log for gates. A session whose store cannot
 * be read for good is listed from its meta.json (title, folder, last write), never as generating, so it can still be
 * linked (its watch then reads Unknown); one that cannot be read right now is skipped until the next listing.
 */
async function discoverUnifiedGrokRuns(homeDir, options = {}) {
  const tracker = require('./grok_session_tracker');
  const { isSummarizerSession } = require('./auto_context_sessions');
  const grokHome = options.unifiedGrokHome || grokHomeOf(homeDir);
  const src = options.unifiedSource || sharedGrokUnifiedSource();
  const maxRuns = Number.isInteger(options.maxRuns) && options.maxRuns > 0 ? options.maxRuns : tracker.DEFAULT_MAX_RUNS;
  // A fresh meta.json listing (updatedAtMs moves on every store write; the cached index keeps created times only).
  const sessions = store.listUnifiedSessions(grokHome, { links: false, maxSessions: MAX_INDEX }).sessions
    .map((s) => ({ id: s.session_id, dir: s.dir, created_ms: s.created_ms, updated_ms: s.updated_ms, title: s.title, cwd: s.cwd }))
    .sort((a, b) => (b.updated_ms ?? b.created_ms ?? 0) - (a.updated_ms ?? a.created_ms ?? 0) || (a.id < b.id ? -1 : 1));
  const rows = [];
  for (const s of sessions) {
    if (rows.length >= maxRuns) break;
    if (isSummarizerSession('grok', s.id)) continue;
    let view;
    try {
      view = src.loadView(s.dir, { grokHome, nowMs: options.nowMs, children: false });
    } catch (err) {
      if (!err || err.code !== 'GROK_UNIFIED_UNREADABLE' || err.transient) continue;
      const updated = finite(s.updated_ms) ? s.updated_ms : 0;
      const row = tracker.grokPickerRow({ sessionName: s.id, sessionDir: s.dir, mtimeMs: updated, tailText: '', prompts: {},
        summary: { session_id: s.id, cwd: s.cwd || '', model: '', effort: '', branch: '', session_summary: (s.title || '').trim(),
          updated_at: updated ? new Date(updated).toISOString() : '' } }, options);
      if (row) rows.push(Object.assign(row, { generating: false, inactive_reason: 'unknown' }));
      continue;
    }
    const decoded = view.conversations.get(s.id);
    if (!decoded.turns.length) continue; // nothing watchable yet (legacy: no events.jsonl yet)
    const conv = view.records.byConversation.get(s.id);
    const row = tracker.grokPickerRow({ sessionName: s.id, sessionDir: s.dir, summary: conv.summary,
      tailText: records.recordsToJsonl(conv.events), mtimeMs: finite(decoded.updated_ms) ? decoded.updated_ms : 0,
      prompts: records.unifiedPrompts(decoded) }, options);
    // A latest turn the decoder cannot tell is not listed as generating (its records carry a start and no end).
    if (row && view.records.unknown.length) Object.assign(row, { generating: false, inactive_reason: 'unknown' });
    if (row) rows.push(row);
  }
  return rows;
}

/** The native title (meta title / listing title) and latest human prompt of a unified binding, or null. */
function readUnifiedGrokIdentity(wt, { homeDir, source = null } = {}) {
  if (!wt || typeof wt.session_dir !== 'string' || !isUnifiedGrokSessionPath(wt.session_dir, homeDir)) return null;
  const grokHome = grokHomeOf(homeDir);
  let dir;
  try { dir = store.assertUnifiedSessionDir(wt.session_dir, grokHome); } catch { return null; }
  if (path.basename(dir) !== wt.session_id) return null;
  let decoded;
  try { decoded = (source || sharedGrokUnifiedSource()).decode(dir, grokHome); } catch { return null; }
  if (decoded.session_id !== wt.session_id) return null;
  return { session_id: wt.session_id, title: typeof decoded.title === 'string' ? decoded.title.trim() : '',
    prompt_preview: records.unifiedHumanPromptPreview(decoded) };
}

module.exports = {
  isUnifiedGrokSessionPath,
  isUnifiedSessionPathUnder,
  assertUnifiedGrokWatchDir,
  grokUnifiedUnreadable: unreadable,
  createGrokUnifiedSource,
  sharedGrokUnifiedSource,
  grokUnifiedIo,
  discoverUnifiedGrokRuns,
  readUnifiedGrokIdentity,
};
