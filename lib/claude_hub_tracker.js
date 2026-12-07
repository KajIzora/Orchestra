'use strict';

// The combined Claude desktop hub keeps history separate from the native
// child-task observation qualified under the same watch consent.
const { createHash } = require('node:crypto');
const { createClaudeHubDiskCache } = require('./claude_hub_disk_cache');
const SOURCE = 'claude-hub-native-disk-tree';
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const hash = value => createHash('sha256').update(value).digest('hex');
function isClaudeHubTracking(w) {
  return !!w && w.kind === 'ide_agent' && w.provider === 'claude_cowork'
    && w.source_kind === SOURCE && w.source === 'local' && w.surface === 'desktop'
    && w.execution_mode === 'cloud' && w.state_location === 'local'
    && !w.host && !w.remote_host && !w.projects_root && !w.transcript_path && !w.audit_path && !w.session_dir
    && (!w.execution_kind || w.execution_kind === 'local')
    && UUID.test(w.session_id || '') && /^[a-f0-9]{64}$/.test(w.cache_owner_sha256 || '');
}
function createClaudeHubTracker(options = {}) {
  const reader = options.reader || createClaudeHubDiskCache(options);
  const getFrame = options.getCurrentFrame || (() => null), leases = new Map(), pending = new Map();
  const childObservations = new Map();
  let closed = false, childEpoch = 0;
  function frameFor(id, watch) {
    const frame = getFrame(id);
    if (closed || !frame || frame.watch !== watch || !isClaudeHubTracking(watch)
      || frame.body_allowed !== true || watch.stream_optin !== true) return null;
    const raw = JSON.stringify(watch);
    const { native_source_state, native_state, last_error, ...authority } = watch;
    return { task: frame.task, watch, raw, childAuthority: JSON.stringify(authority), binding: { task_id: String(id), session_id: watch.session_id, source_host: '',
      cache_owner_sha256: watch.cache_owner_sha256, watch_binding_sha256: hash(raw), linked_at: watch.linked_at } };
  }
  function revoke(id, currentFrame = null) {
    const key = String(id), old = leases.get(key), previous = childObservations.get(key);
    if (old) reader.revoke(old.binding.session_id, { binding: old.binding });
    leases.delete(key); pending.delete(key);
    // Native discovery can update diagnostics while IndexedDB changes generation.
    // A new body lease is still required. Only the exact live child receipt may
    // survive those diagnostic fields, and an actual withdrawal never keeps it.
    if (!currentFrame || previous?.task !== currentFrame.task || previous?.watch !== currentFrame.watch
      || previous.childAuthority !== currentFrame.childAuthority) childObservations.delete(key);
  }
  async function discover() {
    const result = await reader.discover();
    return result.candidates.map(candidate => ({ ...candidate, kind: 'ide_agent', provider: 'claude_cowork',
      source: 'local', surface: 'desktop', execution_mode: 'cloud', state_location: 'local',
      title: '', generating: false, needs_input: false, completion_hint: false,
      retained_history: true, mtime_ms: candidate.native_cache_written_at }));
  }
  async function bind(id, owner) {
    if (!UUID.test(id || '') || !/^[a-f0-9]{64}$/.test(owner || '')) return null;
    return (await discover()).find(row => row.session_id === id && row.cache_owner_sha256 === owner) || null;
  }
  async function metadata(watch) {
    const row = isClaudeHubTracking(watch) ? await bind(watch.session_id, watch.cache_owner_sha256) : null;
    return { session_id: watch?.session_id, source_kind: SOURCE, source_available: !!row,
      lifecycle_available: false, native_state: 'unknown', cache_owner_sha256: row?.cache_owner_sha256,
      source_error: row ? '' : 'Retained hub source unavailable or account owner changed' };
  }
  function history(id, watch) {
    const key = String(id), frame = frameFor(id, watch), lease = leases.get(key);
    if (!frame || !lease || frame.task !== lease.task || frame.raw !== lease.raw) { revoke(key, frame); return null; }
    const value = reader.history(watch.session_id, { binding: frame.binding });
    if (!value || value.cache_owner_sha256 !== watch.cache_owner_sha256 || (frameFor(id, watch)?.task !== frame.task || frameFor(id, watch)?.raw !== frame.raw)) return null;
    return { ...value, watch_binding: frame.raw, history_only: true,
      label: 'Retained Claude desktop history · current activity unavailable' };
  }
  function childLifecycle(id, watch, now) {
    const key = String(id), frame = frameFor(id, watch), lease = leases.get(key);
    if (!frame || !lease || frame.task !== lease.task || frame.raw !== lease.raw) { revoke(key, frame); return null; }
    const observed = reader.childTaskObservation?.(watch.session_id, { binding: frame.binding });
    if (!observed || !/^\d{1,40}$/.test(observed.revision)) return null;
    const currentFrame = frameFor(id, watch);
    if (!currentFrame || currentFrame.task !== frame.task || currentFrame.raw !== frame.raw) { revoke(key); return null; }
    const { task, source_key: sourceKey, digest, native_turn_id: turnId,
      native_written_at: writtenAt, expires_at: expiresAt } = observed;
    const revision = BigInt(observed.revision);
    const previous = childObservations.get(key);
    if (previous && (revision < previous.revision || writtenAt < previous.writtenAt)) return null;
    if (!Number.isSafeInteger(writtenAt) || !Number.isSafeInteger(expiresAt)
      || !Number.isFinite(now) || writtenAt > now || now >= expiresAt) return null;
    if (previous && revision === previous.revision) {
      return previous.digest === digest && previous.sourceKey === sourceKey ? previous.lifecycle : null;
    }

    let lifecycle = null;
    let working = previous && previous.sourceKey === sourceKey && previous.working?.native_turn_id === turnId
      ? previous.working : null;
    const linkedAt = Date.parse(watch.linked_at);
    const startedAt = Date.parse(task?.native_turn_started_at);
    const parentAt = Date.parse(task?.native_parent_ended_at);
    if (task && Number.isFinite(linkedAt) && startedAt >= linkedAt && parentAt >= startedAt && writtenAt >= parentAt) {
      const matchesWorkingChild = working?.native_parent_message_id === task.native_parent_message_id
        && working.child.id === task.child.id;
      const continuationAt = Date.parse(task.native_continuation_ended_at);
      if (task.child.state === 'working' || (task.child.state === 'done' && matchesWorkingChild
        && continuationAt > parentAt && continuationAt <= writtenAt)) {
        lifecycle = { state: task.child.state, native_turn_id: task.native_turn_id,
          native_parent_message_id: task.native_parent_message_id, native_parent_ended_at: task.native_parent_ended_at,
          child: task.child, lease_expires_at_ms: expiresAt,
          child_observation_epoch: matchesWorkingChild ? working.child_observation_epoch : ++childEpoch };
        if (task.child.state === 'working') working = lifecycle;
      }
    }
    childObservations.set(key, { revision, digest, sourceKey, writtenAt, lifecycle, working,
      task: frame.task, watch: frame.watch, childAuthority: frame.childAuthority });
    return lifecycle;
  }
  function contentConsentForWatch(id, watch) {
    const frame = frameFor(id, watch), value = history(id, watch);
    if (!frame || !value) return { allowed: false };
    const available = reader.availability(watch.session_id, { binding: frame.binding });
    const currentFrame = frameFor(id, watch);
    if (available?.allowed !== true || available.source_epoch !== value.source_epoch
      || available.content_epoch !== value.content_epoch || currentFrame?.task !== frame.task
      || currentFrame.raw !== frame.raw) return { allowed: false };
    return { allowed: true, epoch: JSON.stringify([value.source_epoch, value.content_epoch,
      value.native_turn_id]), source_key: JSON.stringify([frame.binding.task_id,
      value.session_id, value.cache_owner_sha256, frame.binding.watch_binding_sha256]) };
  }
  function pump(id, watch, _now, task) {
    const key = String(id), frame = frameFor(id, watch);
    if (!frame || task && frame.task !== task) { revoke(key); return; }
    const old = leases.get(key);
    if (old && (old.task !== frame.task || old.raw !== frame.raw)) revoke(key, frame);
    if (pending.has(key) || history(id, watch)) return;
    if (!reader.setContentOptin(watch.session_id, true, { binding: frame.binding })) return;
    leases.set(key, frame);
    const token = {};
    pending.set(key, token);
    token.promise = reader.snapshot(watch.session_id, { binding: frame.binding }).then(() => {
      const currentFrame = frameFor(id, watch);
      if (pending.get(key) === token && (currentFrame?.task !== frame.task || currentFrame?.raw !== frame.raw)) {
        revoke(key, currentFrame);
        return;
      }
      if (pending.get(key) === token && typeof options.recordingObserver === 'function') {
        const source = reader.captureSource?.(watch.session_id, { binding: frame.binding });
        const output = history(id, watch);
        if (source && output) try {
          options.recordingObserver('retained-source-input', { task_id: key,
            watch: JSON.parse(frame.raw), input: { native_value_base64: source.native_value_base64,
              source_bytes_kind: 'original-native-value', global_body_optin: true }, output });
        } catch { /* a recording failure cannot revoke or change product history */ }
      }
    }).catch(() => revoke(key)).finally(() => { if (pending.get(key) === token) pending.delete(key); });
  }
  return { discover, bind, metadata, pump, claudeHubRetainedHistory: history, claudeHubChildLifecycle: childLifecycle,
    contentConsentForWatch, revoke,
    revokeContent() { for (const id of [...leases.keys()]) revoke(id); },
    settled: () => Promise.all([...pending.values()].map(row => row.promise)),
    close() { closed = true; for (const id of [...leases.keys()]) revoke(id); reader.close(); } };
}
module.exports = { SOURCE, isClaudeHubTracking, createClaudeHubTracker };
