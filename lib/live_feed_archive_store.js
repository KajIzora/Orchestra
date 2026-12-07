'use strict';

/*
 * Bounded local Live Feed archive.
 *
 * Native provider transcripts remain the preferred cold-open source, but no provider artifact is
 * both universal and guaranteed to retain earlier generations. This cache preserves only the
 * already-normalized/clamped ring rows needed for Full Thread continuity. It is:
 *
 * - instance-local: stored beside data.json under ORCHESTRA_DATA_DIR;
 * - binding-scoped: task-id reuse or provider/session/surface changes invalidate the entry;
 * - bounded: 50 tasks, 1,200 events/task (the ring bounds), 30-day age limit;
 * - fail-safe: malformed cache bytes are ignored and preserved, never renamed or overwritten;
 * - private by construction: no new raw provider payloads are stored.
 */

const fs = require('node:fs');
const path = require('node:path');

const { resolveDataDir } = require('./data_dir');

const SCHEMA_VERSION = 1;
const DEFAULT_MAX_TASKS = 50;
const DEFAULT_MAX_EVENTS = 1200;
const DEFAULT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_FLUSH_DELAY_MS = 100;
const FILE_NAME = 'live-feed-history-v1.json';

function bindingKeyForWatch(wt) {
  if (!wt || typeof wt !== 'object') return '';
  if (wt.source_kind === 'claude-cowork-cloud-hook-bridge') return JSON.stringify([wt.source_kind,
    wt.kind,wt.provider,wt.surface,wt.source,wt.session_id,wt.enrollment_id]);
  const identity =
    wt.session_id || wt.conversation_id || wt.run_id || wt.audit_path || wt.session_dir || wt.transcript_path || '';
  return JSON.stringify([
    String(wt.kind || ''),
    String(wt.provider || ''),
    String(wt.surface || ''),
    String(wt.source || ''),
    String(wt.host || wt.remote_host || ''),
    String(identity),
    String(wt.transcript_path || ''),
  ]);
}

function agyRetainedFence(row) {
  const id=value=>typeof value==='string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
  const sha=value=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
  if(row?.agy_retained_completion_source!=='agy-native-retained-child-completion' || !id(row.id) || !id(row.parent_session_id)
    || !['binding','query_sha256','parent_query_sha256','source_sha256','parent_source_sha256'].every(key=>sha(row[key]))
    || !Number.isSafeInteger(row.first_ms)||row.first_ms<=0||!Number.isSafeInteger(row.last_ms)||row.last_ms<row.first_ms
    || !Number.isSafeInteger(row.native_last_ms)||row.native_last_ms<row.first_ms||row.native_last_ms>row.last_ms
    || !['hook-process-wall-clock','same-host-hook-receipt'].includes(row.native_clock_basis))return null;
  return {id:row.id,parent_session_id:row.parent_session_id,agy_retained_completion_source:'agy-native-retained-child-completion',
    binding:row.binding,query_sha256:row.query_sha256,parent_query_sha256:row.parent_query_sha256,
    source_sha256:row.source_sha256,parent_source_sha256:row.parent_source_sha256,first_ms:row.first_ms,last_ms:row.last_ms,
    native_last_ms:row.native_last_ms,native_clock_basis:row.native_clock_basis,mode:'retained-history',state:'unknown',source_available:false,
    order:Number.isInteger(row.order)&&row.order>=0?row.order:0};
}

function codeStateFence(row) {
  const id = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(value);
  if (!row || row.code_state_source !== 'code-native-sdk-task' || row.source_available !== false
    || !id(row.id) || !/^session_[A-Za-z0-9_-]{1,180}$/.test(row.code_session || '')
    || !id(row.code_query_id) || !id(row.code_task_id) || !id(row.launch_event_id)
    || !/^\d{1,20}$/.test(String(row.launch_seq || ''))
    || !Number.isInteger(row.code_tab_id) || row.code_tab_id <= 0
    || !/^[a-f0-9]{64}$/.test(row.code_binding || '')
    || !Number.isSafeInteger(row.code_task_generation_start) || row.code_task_generation_start <= 0
    || row.first_ms !== row.code_task_generation_start
    || !Number.isSafeInteger(row.last_ms) || row.last_ms < row.first_ms) return null;
  return {
    id: row.id, code_session: row.code_session, code_tab_id: row.code_tab_id,
    code_query_id: row.code_query_id, code_binding: row.code_binding,
    code_task_id: row.code_task_id, code_task_generation_start: row.code_task_generation_start,
    code_state_source: row.code_state_source, launch_event_id: row.launch_event_id,
    launch_seq: row.launch_seq, first_ms: row.first_ms, last_ms: row.last_ms,
    state: 'unknown', source_available: false,
    order: Number.isInteger(row.order) && row.order >= 0 ? row.order : 0,
  };
}

function normalizedBackgroundState(state) {
  if (!state?.identity || typeof state.identity.session_id !== 'string' || typeof state.identity.source_host !== 'string'
    || !Array.isArray(state.tasks)) return null;
  const identity = { session_id: state.identity.session_id.slice(0, 200), source_host: state.identity.source_host.slice(0, 200) };
  const tasks = state.tasks.slice(-100).flatMap(task => {
    if (!task || typeof task.id !== 'string' || !task.id || task.id.length > 200
      || task.session_id !== identity.session_id || task.source_host !== identity.source_host
      || !Number.isFinite(task.started_ms) || !Number.isFinite(task.observed_ms)) return [];
    return [{ id: task.id, ...identity, agent_id: typeof task.agent_id === 'string' ? task.agent_id.slice(0,200) : '',
      kind: typeof task.kind === 'string' ? task.kind.slice(0,100) : 'shell',
      description: typeof task.description === 'string' ? task.description.slice(0,4000) : '',
      command: typeof task.command === 'string' ? task.command.slice(0,4000) : '',
      started_ms: task.started_ms, observed_ms: task.observed_ms, confirmed_ms: Number.isFinite(task.confirmed_ms) ? task.confirmed_ms : null,
      expires_ms: Number.isFinite(task.expires_ms) ? task.expires_ms : null,
      process_confirmed: task.process_confirmed === true,
      source: ['hook','transcript','process'].includes(task.source) ? task.source : 'transcript',
      source_clock_basis: ['native-transcript-timestamp','same-host-hook-receipt','same-host-process-observation'].includes(task.source_clock_basis) ? task.source_clock_basis : 'native-transcript-timestamp',
      source_status: 'historical', observation_state: 'last_observed', confirmed_running: false }];
  });
  return { identity, tasks, ended: (Array.isArray(state.ended) ? state.ended : []).slice(-1000)
    .filter(item => item && typeof item.id === 'string' && item.id.length <= 200 && Number.isFinite(item.observed_ms))
    .map(item => ({ id: item.id, observed_ms: item.observed_ms })) };
}

function validRingSnapshot(snapshot, maxEvents) {
  if (!snapshot || snapshot.schema_version !== 1 || !Array.isArray(snapshot.thread_events)) return null;
  const rows = snapshot.thread_events
    .filter((row) => {
      const event = row && row.event;
      return (
        row && typeof row === 'object' && Number.isFinite(row.abs_ms) &&
        event && typeof event === 'object' && Number.isFinite(event.seq) && event.seq >= 1 &&
        Number.isFinite(event.t) && event.t >= 0 && Number.isInteger(event.turn_id) &&
        event.turn_id >= 0 && typeof event.kind === 'string' && event.kind
      );
    })
    .slice(-maxEvents);
  return {
    schema_version: 1,
    turn_id: Number.isInteger(snapshot.turn_id) && snapshot.turn_id >= 0 ? snapshot.turn_id : 0,
    t0_abs_ms: Number.isFinite(snapshot.t0_abs_ms) ? snapshot.t0_abs_ms : 0,
    next_seq: Number.isInteger(snapshot.next_seq) && snapshot.next_seq >= 1 ? snapshot.next_seq : 1,
    ...(Number.isInteger(snapshot.content_reset_seq) && snapshot.content_reset_seq > 0
      && Number.isInteger(snapshot.next_seq) && snapshot.content_reset_seq < snapshot.next_seq
      ? { content_reset_seq: snapshot.content_reset_seq } : {}),
    thread_events: rows,
    ...(normalizedBackgroundState(snapshot.claude_background_state) ? { claude_background_state: normalizedBackgroundState(snapshot.claude_background_state) } : {}),
    subagents: Array.isArray(snapshot.subagents) ? snapshot.subagents.slice(0, 100) : [],
    ...(Array.isArray(snapshot.agy_retained_child_fences)?{agy_retained_child_fences:
      snapshot.agy_retained_child_fences.slice(-maxEvents).map(agyRetainedFence).filter(Boolean)}:{}),
    ...(Array.isArray(snapshot.code_child_state_fences) ? { code_child_state_fences:
      snapshot.code_child_state_fences.slice(-maxEvents).map(codeStateFence).filter(Boolean) } : {}),
  };
}

function createLiveFeedArchiveStore(options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const maxTasks = Number.isInteger(options.maxTasks) && options.maxTasks > 0
    ? options.maxTasks
    : DEFAULT_MAX_TASKS;
  const maxEvents = Number.isInteger(options.maxEvents) && options.maxEvents > 0
    ? options.maxEvents
    : DEFAULT_MAX_EVENTS;
  const maxAgeMs = Number.isInteger(options.maxAgeMs) && options.maxAgeMs > 0
    ? options.maxAgeMs
    : DEFAULT_MAX_AGE_MS;
  const flushDelayMs = Number.isInteger(options.flushDelayMs) && options.flushDelayMs >= 0
    ? options.flushDelayMs
    : DEFAULT_FLUSH_DELAY_MS;
  const filePath = path.resolve(
    options.filePath || path.join(resolveDataDir(options.env || process.env), FILE_NAME)
  );

  let loaded = false;
  let corrupt = false;
  let dirty = false;
  let timer = null;
  let doc = { schema_version: SCHEMA_VERSION, tasks: {} };

  function load() {
    if (loaded) return;
    loaded = true;
    let raw;
    try {
      raw = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') return;
      corrupt = true;
      return;
    }
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || parsed.schema_version !== SCHEMA_VERSION || !parsed.tasks || typeof parsed.tasks !== 'object') {
        corrupt = true;
        return;
      }
      doc = parsed;
    } catch {
      corrupt = true;
    }
  }

  function prune() {
    const cutoff = now() - maxAgeMs;
    for (const [taskId, entry] of Object.entries(doc.tasks)) {
      if (!entry || !Number.isFinite(entry.saved_at_ms) || entry.saved_at_ms < cutoff) {
        delete doc.tasks[taskId];
        dirty = true;
      }
    }
    const ordered = Object.entries(doc.tasks)
      .sort((a, b) => Number(b[1]?.saved_at_ms || 0) - Number(a[1]?.saved_at_ms || 0));
    for (const [taskId] of ordered.slice(maxTasks)) {
      delete doc.tasks[taskId];
      dirty = true;
    }
  }

  function flush() {
    load();
    if (corrupt || !dirty) return false;
    prune();
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const tmp = `${filePath}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, filePath);
    try { fs.chmodSync(filePath, 0o600); } catch { /* best effort on non-POSIX filesystems */ }
    dirty = false;
    return true;
  }

  function scheduleFlush() {
    if (corrupt || timer) return;
    if (flushDelayMs === 0) {
      flush();
      return;
    }
    timer = setTimeout(() => {
      timer = null;
      try { flush(); } catch { /* cache writes never affect the endpoint */ }
    }, flushDelayMs);
    timer.unref?.();
  }

  function get(taskId, bindingKey) {
    load();
    if (corrupt) return null;
    prune();
    const entry = doc.tasks[String(taskId || '')];
    if (!entry || entry.binding_key !== String(bindingKey || '')) return null;
    return validRingSnapshot(entry.ring, maxEvents);
  }

  function put(taskId, bindingKey, ringSnapshot) {
    load();
    if (corrupt) return false;
    const key = String(taskId || '');
    const binding = String(bindingKey || '');
    const ring = validRingSnapshot(ringSnapshot, maxEvents);
    if (!key || !binding || !ring) return false;
    doc.tasks[key] = {
      binding_key: binding,
      saved_at_ms: now(),
      ring,
    };
    dirty = true;
    prune();
    scheduleFlush();
    return true;
  }

  function close() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    try { flush(); } catch { return false; }
    return true;
  }

  return {
    filePath,
    get,
    put,
    flush,
    close,
    isCorrupt: () => {
      load();
      return corrupt;
    },
  };
}

module.exports = {
  createLiveFeedArchiveStore,
  bindingKeyForWatch,
  validRingSnapshot,
  SCHEMA_VERSION,
  DEFAULT_MAX_TASKS,
  DEFAULT_MAX_EVENTS,
  DEFAULT_MAX_AGE_MS,
  FILE_NAME,
};
