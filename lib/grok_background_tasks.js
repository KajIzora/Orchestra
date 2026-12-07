'use strict';

/*
 * grok CLI background commands for a linked local grok session: an independent job census served
 * beside Done (Done stays the turn's own turn_ended), the Codex/Claude/Cursor IDE pattern.
 *
 * MEASURED (grok 1.0.46, 2026-10-11 captures, parent updates.jsonl):
 *   LAUNCH  `_x.ai/session/update` task_backgrounded {tool_call_id, task_id, command, cwd,
 *           output_file, description} when run_terminal_command runs with background:true.
 *   ROSTER  background_tasks {tasks:[{task_id, command, description, cwd, kind:'bash', status
 *           'running'|'failed'|…, started_at, ended_at?, signal?, output_file}]}: grok's own
 *           supervisor roster, rewritten on every launch/finish.
 *   EXIT    task_completed {task_snapshot:{task_id, start_time, end_time {secs,nanos}, exit_code,
 *           signal, explicitly_killed, owner_session_id, …}, will_wake}. explicitly_killed is true for
 *           kill_command_or_subagent (agent tool) and for the frontend control `_x.ai/task/kill`.
 *   STOP    agent: tool_call kill_command_or_subagent {task_id}. Frontend: `_x.ai/task/kill
 *           {sessionId, taskId}` (the TUI/IDE control; it leaves no request record, only the exit).
 *   OWNER   The live grok process keeps the session's events.jsonl open for writing (lsof, zero-prompt
 *           probe 2026-10-11). A roster-running job is CONFIRMED only while that producer is alive and
 *           started no later than the launch; when every live producer started after the launch, the
 *           launching process is gone and the job is a historical last observation; otherwise it is
 *           last-observed (state unknown).
 *   CENSUS  Read from byte 0 (64 MB cap); a capped or unreadable file is 'unavailable'; a replaced
 *           file stays 'unavailable' until grok's own roster in the new file names no running job
 *           the census has not admitted. An exit after the roster already ended a job still lands.
 *   CHILD   A bookend-admitted child writes its own launch and roster first (1.0.92). The parent
 *           repeats the native task and tool call IDs on handback and later writes the exit.
 *           The job keeps the child's identity and the original launch clock throughout.
 * Command text never decides whether a job runs or what it supervises.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { assertAllowedGrokSessionDir, getGrokSessionsRoot, isGrokMonitorLaunch } = require('./grok_session_tracker');

const FRESHNESS_MS = 30000;
const PRODUCER_CHECK_MS = 10000;
const MAX_UPDATES_BYTES = 64 * 1024 * 1024;
const CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_TASKS = 128;
const MAX_CHILD_STREAMS = 128;
const SOURCE = 'grok-updates';

const sha = (value) => crypto.createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
const freeze = (value) => { if (value && typeof value === 'object') { for (const v of Object.values(value)) freeze(v); Object.freeze(value); } return value; };
const clean = (value) => (typeof value === 'string' ? value.trim() : '');
const finite = (value) => Number.isFinite(value);
const idOf = (value) => (typeof value === 'string' && value.trim() && value.length <= 128 ? value.trim() : '');

function recordMs(record) {
  const meta = record && record.params && record.params._meta;
  if (meta && finite(meta.agentTimestampMs)) return meta.agentTimestampMs;
  const t = Number(record && record.timestamp);
  return finite(t) && t > 0 ? (t > 1e12 ? t : t * 1000) : null;
}
function snapshotMs(time) {
  if (!time || typeof time !== 'object' || !Number.isSafeInteger(time.secs_since_epoch)) return null;
  return time.secs_since_epoch * 1000 + Math.floor((Number(time.nanos_since_epoch) || 0) / 1e6);
}
function isoMs(value) { const n = Date.parse(String(value || '')); return finite(n) ? n : null; }

/** Ordered census events from one session's own updates.jsonl records. */
function grokBackgroundEventsFromRecords(records, sessionId, child = null) {
  const events = [];
  const owner = child ? { owning_child_id: sessionId } : {};
  for (const record of Array.isArray(records) ? records : []) {
    const params = record && record.params, update = params && params.update;
    if (!update || params.sessionId !== sessionId) continue;
    const at = recordMs(record), source_sha256 = sha(record);
    if (child && (at < child.spawnedAt || typeof params._meta?.eventId === 'string' && !params._meta.eventId.startsWith(sessionId + '-'))) continue;
    if (update.sessionUpdate === 'task_backgrounded') {
      const id = idOf(update.task_id);
      if (id && finite(at)) events.push({ name: 'NativeLaunch', body: { id, started_ms: at, command: clean(update.command), description: clean(update.description),
        cwd: clean(update.cwd), call_id: clean(update.tool_call_id), ...(isGrokMonitorLaunch(update) ? { monitor: true } : {}), source_sha256, ...owner } });
    } else if (update.sessionUpdate === 'background_tasks' && Array.isArray(update.tasks)) {
      const tasks = update.tasks.filter((t) => t && idOf(t.task_id)).slice(0, MAX_TASKS).map((t) => ({ id: idOf(t.task_id), status: clean(t.status),
        kind: clean(t.kind), started_ms: isoMs(t.started_at), ended_ms: isoMs(t.ended_at), signal: clean(t.signal) }));
      if (finite(at)) events.push({ name: 'NativeRoster', body: { observed_ms: at, tasks, source_sha256, ...owner } });
    } else if (update.sessionUpdate === 'task_completed') {
      const snap = update.task_snapshot && typeof update.task_snapshot === 'object' ? update.task_snapshot : {};
      const id = idOf(snap.task_id);
      if (snap.owner_session_id && snap.owner_session_id !== sessionId) continue;
      const ended = snapshotMs(snap.end_time) ?? at;
      if (id && finite(ended)) events.push({ name: 'NativeExit', body: { id, ended_ms: ended,
        exit_code: Number.isInteger(snap.exit_code) ? snap.exit_code : null, signal: clean(snap.signal),
        explicitly_killed: snap.explicitly_killed === true,
        status: snap.explicitly_killed === true ? 'killed' : snap.exit_code === 0 ? 'completed' : 'failed', source_sha256, ...owner } });
    } else if (update.sessionUpdate === 'tool_call') {
      const name = clean(update._meta && update._meta['x.ai/tool'] && update._meta['x.ai/tool'].name) || clean(update.title);
      const id = name === 'kill_command_or_subagent' ? idOf(update.rawInput && update.rawInput.task_id) : '';
      if (id && finite(at)) events.push({ name: 'NativeStopRequest', body: { id, requested_ms: at, call_id: clean(update.toolCallId), source: 'agent-tool', source_sha256, ...owner } });
    }
  }
  return events;
}

function reduceGrokBackgroundTasks(state, event = {}, options = {}) {
  const identity = { session_id: clean(options.identity && options.identity.session_id), source_host: clean(options.identity && options.identity.source_host) };
  const at = options.nowMs;
  const empty = { identity, tasks: [], ended: [] };
  if (!identity.session_id || !finite(at)) return state || empty;
  if (event.name === 'SourceReset') return empty;
  if (state && (state.identity.session_id !== identity.session_id || state.identity.source_host !== identity.source_host)) return state;
  const tasks = new Map((state ? state.tasks : []).map((t) => [t.id, { ...t }]));
  const ended = (state ? state.ended : []).slice();
  const result = () => ({ identity, tasks: [...tasks.values()].slice(-MAX_TASKS), ended: ended.slice(-1000) });
  const body = event.body && typeof event.body === 'object' ? event.body : {};
  const childId = idOf(body.owning_child_id);
  const owns = (job) => job && (childId ? job.owning_child_id === childId : !job.owning_child_id || job.parent_supervises === true);
  const end = (id, row) => {
    const old = tasks.get(id);
    if (old && finite(row.ended_ms) && old.started_ms <= row.ended_ms) tasks.delete(id);
    if (!ended.some((e) => e.id === id)) ended.push({ id, ...row, command: clean(row.command) || (old ? old.command : ''),
      ...(old?.owning_child_id ? { owning_child_id: old.owning_child_id } : {}),
      ...(old?.parent_supervises ? { parent_supervises: true } : {}),
      ...(old && finite(old.stop_requested_ms) && old.stop_requested_ms <= row.ended_ms ? { stop_requested_ms: old.stop_requested_ms } : {}) });
  };
  if (event.name === 'NativeLaunch') {
    const id = idOf(body.id);
    if (!id || !finite(body.started_ms) || ended.some((e) => e.id === id)) return result();
    const old = tasks.get(id);
    if (old) {
      const sameCall = old.launch_call_id && old.launch_call_id === body.call_id;
      if (!childId && old.owning_child_id && sameCall && body.started_ms >= old.started_ms) {
        tasks.set(id, { ...old, parent_supervises: true });
      }
      // If the parent's mirror was observed before the child file could be read, the same
      // native task and tool call can still establish its earlier origin.
      if (childId && !old.owning_child_id && sameCall && body.started_ms <= old.started_ms) {
        tasks.set(id, { ...old, owning_child_id: childId, parent_supervises: true, started_ms: body.started_ms, launch_sha256: clean(body.source_sha256),
          confirmed_running: false, producer_confirmed: false, observation_state: 'last_observed', source_status: 'historical' });
      }
      return result();
    }
    // A monitor launch (monitor_description, roster kind "monitor") is served as a monitor, not as
    // an independent shell: the parent's Done keeps holding for it (grok_session_tracker).
    tasks.set(id, { id, kind: body.monitor === true ? 'monitor' : 'shell', command: clean(body.command), description: clean(body.description), cwd: clean(body.cwd), ...identity,
      ...(childId ? { owning_child_id: childId } : {}),
      started_ms: body.started_ms, observed_ms: at, confirmed_ms: null, roster_status: 'launched', source: SOURCE, source_status: 'historical',
      observation_state: 'last_observed', confirmed_running: false, producer_confirmed: false,
      launch_call_id: clean(body.call_id), launch_sha256: clean(body.source_sha256) });
  } else if (event.name === 'NativeRoster') {
    for (const row of Array.isArray(body.tasks) ? body.tasks : []) {
      const old = tasks.get(row.id);
      if (!owns(old)) continue; // the roster states its own launched jobs; it never admits one on its own
      if (row.status === 'running') tasks.set(row.id, { ...old, roster_status: 'running', roster_ms: body.observed_ms });
      else if (finite(row.ended_ms)) end(row.id, { ended_ms: row.ended_ms, status: row.status || 'ended', signal: row.signal || '', exit_code: null,
        source_sha256: clean(body.source_sha256), ended_by: 'roster' });
    }
  } else if (event.name === 'NativeStopRequest') {
    const id = idOf(body.id), old = id && tasks.get(id);
    if (owns(old) && finite(body.requested_ms) && body.requested_ms >= old.started_ms) tasks.set(id, { ...old, stop_requested_ms: body.requested_ms, stop_call_id: clean(body.call_id) });
  } else if (event.name === 'NativeExit') {
    const id = idOf(body.id);
    if (!id || !finite(body.ended_ms)) return result();
    const prior = ended.findIndex((e) => e.id === id && e.ended_by === 'roster' && owns(e));
    if (prior < 0 && (childId || tasks.has(id)) && !owns(tasks.get(id))) return result();
    // The exit record carries the exact code/signal/kill facts: it replaces a roster-ended entry,
    // keeping that entry's command and stop request.
    const rosterEnded = prior >= 0 ? ended.splice(prior, 1)[0] : null;
    end(id, { ended_ms: body.ended_ms, status: clean(body.status), signal: clean(body.signal), exit_code: Number.isInteger(body.exit_code) ? body.exit_code : null,
      explicitly_killed: body.explicitly_killed === true, source_sha256: clean(body.source_sha256), ended_by: 'exit',
      ...(rosterEnded ? { command: rosterEnded.command, ...(rosterEnded.owning_child_id ? { owning_child_id: rosterEnded.owning_child_id } : {}),
        ...(rosterEnded.parent_supervises ? { parent_supervises: true } : {}),
        ...(finite(rosterEnded.stop_requested_ms) && rosterEnded.stop_requested_ms <= body.ended_ms ? { stop_requested_ms: rosterEnded.stop_requested_ms } : {}) } : {}) });
  } else if (event.name === 'ProducerObservation') {
    for (const [id, task] of tasks) {
      if (task.owning_child_id && !task.parent_supervises && body.unavailable_child_ids?.includes(task.owning_child_id)) {
        tasks.set(id, { ...task, source_status: 'unavailable', observation_state: 'last_observed', confirmed_running: false, producer_confirmed: false });
        continue;
      }
      const confirmed = body.alive === true && task.roster_status === 'running' && finite(body.holder_started_ms) && body.holder_started_ms <= task.started_ms;
      // Every live producer started after this launch: the grok process that launched it is gone,
      // so the job is a last observation of an ended producer (historical), not an unknown state.
      const orphaned = body.alive === true && finite(body.holder_started_ms) && body.holder_started_ms > task.started_ms;
      tasks.set(id, { ...task, observed_ms: at, confirmed_ms: confirmed ? at : task.confirmed_ms,
        source_status: confirmed ? 'available' : body.alive === false || orphaned ? 'historical' : 'unavailable',
        observation_state: confirmed ? 'confirmed_running' : 'last_observed', confirmed_running: confirmed, producer_confirmed: confirmed });
    }
  } else if (event.name === 'SourceUnavailable') {
    for (const [id, task] of tasks) {
      if (!childId || task.owning_child_id === childId && !task.parent_supervises) {
        tasks.set(id, { ...task, source_status: 'unavailable', observation_state: 'last_observed', confirmed_running: false,
          ...(childId ? { producer_confirmed: false } : {}) });
      }
    }
  }
  return result();
}

function snapshotGrokBackgroundTasks(state, nowMs, options = {}) {
  const freshnessMs = finite(options.freshnessMs) ? options.freshnessMs : FRESHNESS_MS;
  return (state ? state.tasks : []).map(({ parent_supervises, ...task }) => {
    const stale = task.confirmed_running && (nowMs < task.confirmed_ms || nowMs - task.confirmed_ms > freshnessMs);
    return { ...task, ...(stale ? { confirmed_running: false, observation_state: 'last_observed', source_status: 'stale' } : {}) };
  }).sort((a, b) => a.started_ms - b.started_ms || a.id.localeCompare(b.id));
}

function isGrokBackgroundWatch(wt) {
  return !!(wt && wt.kind === 'ide_agent' && wt.provider === 'grok' && (wt.source == null || wt.source === '' || wt.source === 'local')
    && !wt.host && !wt.remote_host && clean(wt.session_id) && clean(wt.session_dir));
}
/** An SSH grok watch the census serves through the remote tracker and the shared SSH runner. */
function isGrokRemoteBackgroundWatch(wt) {
  const host = wt && clean(wt.host || wt.remote_host);
  // Shape only (also true of a sanitized recording's link); the adapter re-checks the absolute remote
  // session dir and its basename before any read.
  return !!(wt && wt.kind === 'ide_agent' && wt.provider === 'grok' && wt.source === 'ssh' && host && host !== 'local'
    && (!wt.remote_host || !wt.host || wt.remote_host === wt.host)
    && clean(wt.session_id) && clean(wt.session_dir));
}
function isGrokCensusWatch(wt) { return isGrokBackgroundWatch(wt) || isGrokRemoteBackgroundWatch(wt); }

function lsofHolders(file, { timeoutMs = 5000 } = {}) {
  return new Promise((resolve) => {
    execFile('/usr/sbin/lsof', ['-nP', '-Fpc', '--', file], { timeout: timeoutMs }, (error, stdout) => {
      // lsof exits 1 when nothing holds the file: an observed "no holder", not a failed probe.
      if (error && !(error.code === 1 && !String(stdout || '').trim())) return resolve(null);
      const holders = []; let pid = null;
      for (const line of String(stdout || '').split('\n')) {
        if (line.startsWith('p')) pid = Number(line.slice(1));
        else if (line.startsWith('c') && Number.isSafeInteger(pid)) holders.push({ pid, command: line.slice(1) });
      }
      resolve(holders);
    });
  });
}
/**
 * Start times (epoch ms) of the live processes among `pids` (a pid with no process is absent); null when ps did not
 * answer. ps exits 1 with no output at all when none of the pids has a process: an observed "none alive", not a failed
 * probe (as lsof's exit 1 above). Read as a failure, a background job whose own process had ended stayed "source
 * unavailable" instead of historical (live capture 2026-12-04, d1-background-task: from 223 s to the end at 437 s).
 */
function processStartTimes(pids, { timeoutMs = 5000 } = {}) {
  return new Promise((resolve) => {
    if (!pids.length) return resolve(new Map());
    execFile('/bin/ps', ['-o', 'pid=,lstart=', '-p', pids.join(',')], { timeout: timeoutMs }, (error, stdout, stderr) => {
      if (error && !String(stdout || '').trim()) return resolve(error.code === 1 && !String(stderr || '').trim() ? new Map() : null);
      const out = new Map();
      for (const line of String(stdout || '').split('\n')) {
        const m = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
        const t = m && Date.parse(m[2]);
        if (m && finite(t)) out.set(Number(m[1]), t);
      }
      resolve(out);
    });
  });
}

function createGrokBackgroundTaskAdapter(options = {}) {
  const states = new Map(), flights = new Set();
  let closed = false;
  const now = options.now || Date.now;
  const homeDir = options.homeDir || os.homedir();
  const ttl = finite(options.ttlMs) ? options.ttlMs : 2500;
  const holdersOf = options.readHolders || lsofHolders;
  const startsOf = options.readStartTimes || processStartTimes;
  // The census belongs to the session's updates.jsonl, not to one link: a re-arm keeps it.
  const binding = (w) => JSON.stringify([w.kind, w.provider, w.source || 'local', '', clean(w.session_id), clean(w.session_dir)]);
  const valid = (w) => !closed && isGrokBackgroundWatch(w);
  function emit(s, event) {
    const reducerOptions = { identity: s.owner, nowMs: now() };
    s.data = freeze(reduceGrokBackgroundTasks(s.data, event, reducerOptions));
    try { options.onObservation && options.onObservation({ task_id: s.id, event: freeze(event), options: freeze(reducerOptions), output: s.data }); } catch { /* capture never changes product behavior */ }
  }
  const freshStream = () => ({ offset: 0, partialLine: '', fileId: null });
  function fresh(id, w) {
    const owner = { session_id: clean(w.session_id), source_host: '' };
    return { id, key: binding(w), owner, dir: clean(w.session_dir), data: freeze({ identity: owner, tasks: [], ended: [] }),
      ...freshStream(), children: new Map(), unavailableChildren: [], last: -Infinity, producerAt: -Infinity,
      pending: false, status: 'pending', statusAt: null, reproof: false };
  }
  async function readForward(s, file) {
    const records = [];
    const fh = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const st = await fh.stat(), fileId = `${st.dev}:${st.ino}`;
      if (!st.isFile()) throw Error('updates is not a file');
      if (s.fileId && s.fileId !== fileId || st.size < s.offset) return { replaced: true };
      s.fileId = fileId;
      if (st.size > MAX_UPDATES_BYTES) return { capped: true };
      while (s.offset < st.size) {
        const len = Math.min(CHUNK_BYTES, st.size - s.offset), buf = Buffer.alloc(len);
        const { bytesRead } = await fh.read(buf, 0, len, s.offset);
        if (!bytesRead) break;
        s.offset += bytesRead;
        const text = s.partialLine + buf.subarray(0, bytesRead).toString('utf8');
        const lastNl = text.lastIndexOf('\n');
        s.partialLine = lastNl < 0 ? text : text.slice(lastNl + 1);
        for (const line of (lastNl < 0 ? '' : text.slice(0, lastNl + 1)).split('\n')) {
          // Only native job updates and the root's child bookends can change the census.
          if (!line || !(line.includes('task_backgrounded') || line.includes('"background_tasks"') || line.includes('task_completed')
            || line.includes('kill_command_or_subagent') || line.includes('"subagent_spawned"') || line.includes('"subagent_finished"'))) continue;
          try { records.push(JSON.parse(line)); } catch { /* a malformed line carries nothing usable */ }
        }
      }
      return { records, size: st.size };
    } finally { await fh.close(); }
  }
  function observeChildBookends(s, records) {
    for (const record of records) {
      const params = record.params, update = params?.update;
      if (!update || params.sessionId !== s.owner.session_id) continue;
      const id = clean(update.child_session_id), at = recordMs(record);
      if (!/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id) || id === s.owner.session_id || !finite(at)) continue;
      const child = s.children.get(id);
      if (update.sessionUpdate === 'subagent_spawned' && (!update.parent_session_id || update.parent_session_id === s.owner.session_id) && !child) {
        s.children.set(id, { ...freshStream(), spawnedAt: at, finishedAt: null });
      } else if (update.sessionUpdate === 'subagent_finished' && child && at >= child.spawnedAt) {
        child.finishedAt = at;
      }
    }
  }
  async function watchedDir(s) {
    const dir = assertAllowedGrokSessionDir(s.dir, homeDir);
    const root = await fs.promises.realpath(getGrokSessionsRoot(homeDir));
    const exact = path.join(root, path.basename(path.dirname(dir)), s.owner.session_id);
    if (path.basename(dir) !== s.owner.session_id || await fs.promises.realpath(dir) !== exact) {
      throw Error('session directory redirected');
    }
    return exact;
  }
  async function childBatch(s, dir) {
    let present;
    if (s.children.size > MAX_CHILD_STREAMS) {
      // A retained parent can have many finished children whose folders have been removed.
      // Skip absent folders without spending the follow budget probing them.
      const siblings = await fs.promises.readdir(path.dirname(dir)).catch(() => null);
      if (siblings) present = new Set(siblings);
    }
    const batch = [];
    for (const [id, child] of s.children) {
      if (finite(child.finishedAt) && !child.fileId && present && !present.has(id)) {
        if (now() - child.finishedAt >= FRESHNESS_MS) s.children.delete(id);
        continue;
      }
      if (batch.length === MAX_CHILD_STREAMS) return { batch, incomplete: true };
      batch.push([id, child]);
    }
    return { batch, incomplete: false };
  }
  async function readChild(dir, id, child) {
    // A native child is a sibling in the same workspace. Do not follow a link to a different session.
    const childDir = path.join(path.dirname(dir), id);
    let read, file;
    try {
      if (await fs.promises.realpath(childDir) !== childDir) throw Error('child directory redirected');
      file = path.join(childDir, 'updates.jsonl');
      read = await readForward(child, file);
    } catch (error) {
      if (error.code === 'ENOENT' && child.fileId == null) return null;
      throw error;
    }
    if (read.replaced || read.capped) throw Error('child updates unavailable');
    return { file, offset: child.offset, read, events: grokBackgroundEventsFromRecords(read.records, id, child) };
  }
  async function pumpOnce(taskId, w) {
    const id = String(taskId || '');
    if (!id || !valid(w)) { states.delete(id); return false; }
    let s = states.get(id);
    if (!s || s.key !== binding(w)) {
      const replaced = !!s;
      s = fresh(id, w); states.set(id, s); while (states.size > 100) states.delete(states.keys().next().value);
      if (replaced) emit(s, { name: 'SourceReset', body: { reason: 'binding-changed' } });
    }
    if (s.pending || now() - s.last < ttl) return false;
    s.last = now(); s.pending = true;
    try {
      const dir = await watchedDir(s);
      const read = await readForward(s, path.join(dir, 'updates.jsonl'));
      if (states.get(id) !== s) return false;
      if (read.replaced) { states.set(id, fresh(id, w)); s = states.get(id); s.status = 'unavailable'; s.statusAt = now();
        // The new file no longer carries the old launches: stay unavailable until grok's own roster
        // in the new file names no running job this census has not admitted.
        s.reproof = true;
        emit(s, { name: 'SourceReset', body: { reason: 'updates-replaced' } }); emit(s, { name: 'SourceUnavailable', body: s.owner }); return false; }
      if (read.capped) throw Error('updates exceed census cap');
      observeChildBookends(s, read.records);
      const sources = [];
      const unavailableSet = new Set();
      const { batch, incomplete: incompleteChildCensus } = await childBatch(s, dir);
      if (incompleteChildCensus) {
        const selected = new Set(batch.map(([childId]) => childId));
        for (const job of s.data.tasks) {
          if (job.owning_child_id && !job.parent_supervises && !selected.has(job.owning_child_id)) unavailableSet.add(job.owning_child_id);
        }
      }
      for (const [childId, child] of batch) {
        try {
          const source = await readChild(dir, childId, child);
          if (source) sources.push(source);
          else if (finite(child.finishedAt)) {
            if (now() - child.finishedAt >= FRESHNESS_MS) s.children.delete(childId);
          } else unavailableSet.add(childId);
        } catch {
          unavailableSet.add(childId);
        }
        if (incompleteChildCensus && s.children.delete(childId)) {
          s.children.set(childId, child);
        }
      }
      const unavailableChildren = [...new Set(s.data.tasks.map((job) => job.owning_child_id).filter((childId) => unavailableSet.has(childId)))];
      // A child can launch before the parent receives its mirror. Apply the original first when
      // both lines are observed together so the transfer keeps the child's identity and clock.
      sources.push({ file: path.join(dir, 'updates.jsonl'), offset: s.offset, read, events: grokBackgroundEventsFromRecords(read.records, s.owner.session_id) });
      if (states.get(id) !== s) return false;
      for (const source of sources) {
        const applied = [];
        for (const event of source.events) {
          if (s.reproof && event.name === 'NativeRoster'
            && !event.body.owning_child_id
            && event.body.tasks.filter((r) => r.status === 'running')
              .every((r) => s.data.tasks.some((t) => t.id === r.id && (!t.owning_child_id || t.parent_supervises)))) s.reproof = false;
          // Only events about a job this census saw launch change state (foreground commands never enter);
          // an exit after the roster already ended the job still lands (it carries the exact exit facts).
          const known = s.data.tasks.some((t) => t.id === event.body.id)
            || event.name === 'NativeExit' && s.data.ended.some((e) => e.id === event.body.id && e.ended_by === 'roster');
          if (event.name !== 'NativeLaunch' && event.name !== 'NativeRoster' && !known) continue;
          if (event.name === 'NativeRoster' && !event.body.tasks.some((r) => s.data.tasks.some((t) => t.id === r.id))) continue;
          const before = s.data.tasks.find((t) => t.id === event.body.id);
          emit(s, event); applied.push(event);
          if (event.name === 'NativeLaunch' && s.data.tasks.some((t) => t.id === event.body.id
            && (!before || before.started_ms !== t.started_ms || before.owning_child_id !== t.owning_child_id
              || !t.confirmed_running && before.parent_supervises !== t.parent_supervises))) s.producerAt = -Infinity;
        }
        try { options.onNativeSource && options.onNativeSource({ task_id: id, watch: { ...w }, path: source.file, offset: source.offset, size: source.read.size,
          events: applied.length <= 200 ? applied : [], applied_count: applied.length, observed_at_ms: now(),
          source_sha256: sha({ dir: path.dirname(source.file), offset: source.offset, events: applied }) }); } catch { /* capture only */ }
      }
      if (s.unavailableChildren.some((childId) => !unavailableChildren.includes(childId))) s.producerAt = -Infinity;
      s.unavailableChildren = unavailableChildren;
      for (const childId of unavailableChildren) {
        if (s.data.tasks.some((job) => job.owning_child_id === childId && !job.parent_supervises && job.source_status !== 'unavailable')) {
          emit(s, { name: 'SourceUnavailable', body: { owning_child_id: childId } });
        }
      }
      for (const [childId, child] of s.children) {
        if (finite(child.finishedAt) && child.fileId && !child.partialLine && !s.data.tasks.some((job) => job.owning_child_id === childId)) s.children.delete(childId);
      }
      const join = path.join;
      const open = s.data.tasks.length > 0;
      if (open && (now() - s.producerAt >= PRODUCER_CHECK_MS || now() < s.producerAt)) {
        let holders, producers, starts;
        holders = await holdersOf(path.join(dir, 'events.jsonl'));
        if (states.get(id) !== s) return false;
        producers = Array.isArray(holders) ? holders.filter((h) => /^grok/i.test(h.command)) : null;
        starts = producers && producers.length ? await startsOf(producers.map((h) => h.pid)) : new Map();
        s.producerAt = now();
        if (states.get(id) !== s) return false;
        const known = producers && starts ? producers.map((h) => starts.get(h.pid)).filter(finite) : [];
        try { options.onNativeSource && options.onNativeSource({ task_id: id, watch: { ...w }, path: join(dir, 'events.jsonl'), holders, observed_at_ms: now(),
          source_kind: 'grok-session-producer', source_sha256: sha({ holders }) }); } catch { /* capture only */ }
        emit(s, { name: 'ProducerObservation', body: { alive: producers == null || starts == null ? null : producers.length > 0,
          pids: (producers || []).map((h) => h.pid), holder_started_ms: known.length ? Math.min(...known) : null,
          ...(unavailableChildren.length ? { unavailable_child_ids: unavailableChildren } : {}) } });
        if (producers == null) throw Error('producer observation unavailable');
      }
      s.status = !s.reproof && !incompleteChildCensus && !unavailableSet.size
        && (!open || s.data.tasks.every((t) => t.producer_confirmed === true || t.observation_state === 'last_observed' && t.source_status === 'historical')) ? 'available' : 'unavailable';
      s.statusAt = now();
      return true;
    } catch {
      if (states.get(id) === s) { s.status = 'unavailable'; s.statusAt = now(); emit(s, { name: 'SourceUnavailable', body: s.owner }); }
      return false;
    } finally { s.pending = false; }
  }
  function getState(taskId, w) {
    const s = states.get(String(taskId || ''));
    if (w && !valid(w)) { states.delete(String(taskId || '')); return null; }
    if (!s || w && binding(w) !== s.key) return null;
    return s.data;
  }
  function snapshot(taskId, w) { return snapshotGrokBackgroundTasks(getState(taskId, w), now()); }
  function sourceStatus(taskId, w) {
    const s = states.get(String(taskId || ''));
    if (w && !valid(w)) return 'unavailable';
    if (!s || w && binding(w) !== s.key) return 'unavailable';
    if (s.status === 'pending') return 'pending';
    const at = now();
    return finite(s.statusAt) && at >= s.statusAt && at - s.statusAt <= FRESHNESS_MS ? s.status : 'unavailable';
  }
  function pump(taskId, w) { const p = pumpOnce(taskId, w); flights.add(p); p.finally(() => flights.delete(p)); return p; }
  function drop(taskId) { states.delete(String(taskId || '')); }
  async function close() { closed = true; states.clear(); await Promise.allSettled([...flights]); }
  return { pump, snapshot, getState, sourceStatus, drop, close, _states: states };
}

module.exports = {
  FRESHNESS_MS, PRODUCER_CHECK_MS, MAX_UPDATES_BYTES, SOURCE,
  grokBackgroundEventsFromRecords, reduceGrokBackgroundTasks, snapshotGrokBackgroundTasks,
  isGrokBackgroundWatch, isGrokRemoteBackgroundWatch, isGrokCensusWatch,
  lsofHolders, processStartTimes, createGrokBackgroundTaskAdapter,
};
