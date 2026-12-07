'use strict';

// Observations only. Authentication, admission, decoding and leases stay with
// the producer. Neither a recorded request nor this codec can enroll a source.
const crypto = require('node:crypto');
const path = require('node:path');
const { types, isDeepStrictEqual } = require('node:util');
const CONTRACT = 'claude-native-function-ingress-v1';
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const plain = value => !!value && typeof value === 'object' && !types.isProxy(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
function slot(value, key) {
  if (!plain(value)) throw Error('plain metadata required');
  const d = Object.getOwnPropertyDescriptor(value, key);
  if (d && !Object.hasOwn(d, 'value')) throw Error('metadata accessor refused');
  return d?.value;
}
const string = (v, max = 256) => typeof v === 'string' && v.length > 0 && v.length <= max
  && v.trim() === v && !/[\0\r\n]/.test(v) && Buffer.from(v).toString() === v;
const identity = v => string(v) && /^[A-Za-z0-9_.:@-]+$/.test(v);
const hash = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const integer = v => Number.isSafeInteger(v) && v >= 0;
const absolute = v => string(v, 4096) && path.isAbsolute(v);
const iso = v => string(v, 30) && Number.isFinite(Date.parse(v)) && new Date(Date.parse(v)).toISOString() === v;
const bool = v => typeof v === 'boolean';
// Same source-host spelling as the configured SSH verifier; no normalization or
// fallback may make a local/foreign observation look like this installation.
const host = v => string(v) && /^(?!-)[A-Za-z0-9._-]+(?:@[A-Za-z0-9._-]+)?$/.test(v);
const remoteHost = v => v === '' || host(v);
const one = list => value => list.includes(value);
const NATIVE = Object.freeze({ id: identity, model: identity, surface: one(['terminal']), turns: integer,
  version: v => string(v, 64) && /^\d+\.\d+\.\d+$/.test(v), cwd: absolute, root: absolute,
  root_user_sha256: hash, has_root_assistant: bool, messages_sha256: hash, message_count: integer });
const INSTALLATION = Object.freeze({ installation_id: identity, installation_epoch: hash,
  native_version: NATIVE.version, native_sha256: hash, module_sha256: hash, helper_sha256: hash,
  directory: absolute, native_executable: absolute, remote_host: remoteHost });
const BINDING = Object.freeze({ platform: one(['claude-code']), remote_host: remoteHost, source_id: identity,
  source_epoch: hash, session_id: identity, model: identity, native_surface: one(['terminal']),
  native_version: NATIVE.version, native_sha256: hash, process_id: v => integer(v) && v > 1,
  process_start: v => string(v, 128), cwd: absolute, root: absolute, consent: bool, source_available: bool });
const ADMISSION = Object.freeze({ admission_id: identity, process_id: BINDING.process_id,
  process_start: BINDING.process_start, module_sha256: hash, native_sha256: hash, remote_host: remoteHost,
  native_version: NATIVE.version, session_id: identity, model: identity, native_surface: one(['terminal']),
  cwd: absolute, root: absolute, debug_association: one(['native-kernel-argv-debug-target']) });
const WATCH = Object.freeze({ kind: one(['ide_agent']), provider: one(['claude']), surface: one(['cli', 'terminal', 'claude-code']),
  source: one(['local', 'ssh']), host: v => v === '' || v === null || host(v), remote_host: v => v === '' || v === null || host(v),
  session_id: identity, transcript_path: absolute, workspace_path: absolute, linked_at: iso,
  source_epoch: v => v === '' || string(v), execution_mode: one(['', 'local', 'ssh']) });
function pick(value, shape) {
  if (value === undefined || value === null) return undefined;
  if (!plain(value)) throw Error('plain metadata required');
  const out = {};
  for (const [key, valid] of Object.entries(shape)) {
    const v = slot(value, key);
    if (v !== undefined && valid(v)) out[key] = v;
  }
  return out;
}
function receipt(value) {
  const out = pick(value, { source_kind: one(['claude-function-hook']), event_name: one(['turn.start', 'turn.complete', 'session.context', 'source.withdraw']),
    sequence: integer, source_id: identity, source_epoch: hash, remote_host: remoteHost, session_id: identity,
    observed_at: iso, turn_id: identity, response_model: identity, context_scope: one(['current-loaded-session']) });
  for (const [key, shape] of Object.entries({
    event: { turnId: identity, agentId: v => v === null || identity(v), reason: one(['answer', 'cancelled', 'error']), isAborted: bool },
    startup: { cwd: absolute, surface: one(['terminal']), isInteractive: bool },
    turn_start: { turnId: identity, text_sha256: hash }, native_before: NATIVE, native_after: NATIVE,
    context: { tokens: integer, window: integer },
  })) {
    const selected = pick(slot(value, key), shape);
    if (selected) out[key] = selected;
  }
  return out;
}
function freeze(value) {
  if (value && typeof value === 'object') { for (const v of Object.values(value)) freeze(v); Object.freeze(value); }
  return value;
}
function projectIngress(value) {
  try {
    const phase = slot(value, 'phase'), stage = slot(value, 'stage'), operation = slot(value, 'operation_id');
    if (!['enroll', 'receipt'].includes(phase) || !['request', 'decision'].includes(stage) || !identity(operation)) return null;
    const installation = pick(slot(value, 'installation'), INSTALLATION);
    if (!installation || Object.keys(installation).length !== Object.keys(INSTALLATION).length) return null;
    const body = { installation };
    if (phase === 'enroll') body.native = pick(slot(value, 'native'), NATIVE);
    else body.receipt = receipt(slot(value, 'receipt'));
    if (phase === 'enroll' && !body.native?.id || phase === 'receipt' && !body.receipt?.session_id) return null;
    const sourceHost = installation.remote_host;
    for (const key of ['binding', 'admission', ...(phase === 'receipt' ? ['receipt'] : [])]) {
      const metadata = slot(value, key);
      if (metadata !== undefined && metadata !== null && slot(metadata, 'remote_host') !== sourceHost) return null;
    }
    const received = slot(value, 'server_received_at_ms');
    if (!integer(received)) return null;
    const out = { version: 1, contract: CONTRACT, phase, stage, operation_id: operation,
      server_received_at_ms: received, ...body, canonical_payload_sha256: sha(JSON.stringify(body)) };
    for (const [key, shape] of [['binding', BINDING], ['admission', ADMISSION]]) {
      const selected = pick(slot(value, key), shape);
      if (selected) out[key] = selected;
    }
    const expiry = slot(value, 'lease_expires_at_ms');
    if (integer(expiry)) out.lease_expires_at_ms = expiry;
    if (stage === 'decision') {
      const at = slot(value, 'decision_at_ms'), accepted = slot(value, 'accepted');
      if (!integer(at) || at < received || !bool(accepted)) return null;
      out.decision_at_ms = at; out.accepted = accepted; out.status = accepted ? 200 : 409;
    }
    return freeze(out);
  } catch { return null; }
}
function validateIngress(value) {
  const projected = projectIngress(value);
  if (!projected || !isDeepStrictEqual(projected, value)) throw Error('Invalid Claude context ingress metadata');
  return projected;
}
function watchHostMatches(watch, sourceHost) {
  const source = slot(watch, 'source'), mode = slot(watch, 'execution_mode');
  if (source !== (sourceHost ? 'ssh' : 'local') || ![undefined, null, '', source].includes(mode)) return false;
  const aliases = ['host', 'remote_host', 'remoteHost', 'source_host', 'sourceHost'].map(key => slot(watch, key));
  // Local stays strictly hostless. SSH needs its ordinary selected host field;
  // every present alias must name that same exact configured host.
  return sourceHost ? host(sourceHost) && [slot(watch, 'host'), slot(watch, 'remote_host')].includes(sourceHost)
    && aliases.every(v => v === undefined || v === null || v === '' || v === sourceHost)
    : aliases.every(v => v === undefined || v === null || v === '');
}
function watchOf(task) {
  return slot(task, 'watch_tracking') || slot(task, 'paused_watch_tracking') || slot(task, 'completed_watch_tracking');
}
function array(value) {
  if (!Array.isArray(value) || types.isProxy(value) || Object.getPrototypeOf(value) !== Array.prototype
    || value.length > 10000) throw Error('bounded passive owner array required');
  const out = [];
  for (let n = 0; n < value.length; n++) {
    const d = Object.getOwnPropertyDescriptor(value, String(n));
    if (!d || !Object.hasOwn(d, 'value')) throw Error('owner array accessor');
    out.push(d.value);
  }
  return out;
}
// getRegistry is a passive validated index snapshot, never consentFor()/restore().
function createObserver({ observer, getState, getRegistry }) {
  const pending = new Map();
  function owner(input) {
    const sid = input.phase === 'enroll' ? input.native.id : input.receipt.session_id;
    const registry = getRegistry();
    const registrations = array(slot(registry, 'registrations'));
    const matches = [];
    for (const project of array(slot(getState(), 'projects'))) for (const task of array(slot(project, 'tasks'))) {
      const watch = watchOf(task), selected = pick(watch, WATCH);
      if (selected?.session_id !== sid || !['local', 'ssh'].includes(selected.source) || selected.provider !== 'claude'
        || selected.kind !== 'ide_agent' || !selected.surface || !watchHostMatches(watch, input.installation.remote_host)
        || !selected.transcript_path || !selected.workspace_path || !selected.linked_at) continue;
      // Unselected host/session aliases cannot hide a conflicting owner behind
      // an otherwise valid projection. Never invoke an accessor to inspect one.
      if (![undefined, null, '', sid].includes(slot(watch, 'sessionId'))) continue;
      const id = slot(task, 'id'), created = slot(task, 'created_at'), epoch = slot(task, 'claude_context_source_epoch');
      if (!identity(id) || !iso(created) || Date.parse(created) > Date.parse(selected.linked_at) || !string(epoch)) continue;
      const rows = registrations.filter(row => slot(slot(row, 'binding'), 'task_id') === id);
      if (rows.length !== 1) continue;
      const row = rows[0], binding = slot(row, 'binding'), installation = pick(slot(row, 'installation'), INSTALLATION);
      const key = require('./live_feed_archive_store').bindingKeyForWatch(selected);
      if (!isDeepStrictEqual(installation, input.installation) || slot(binding, 'binding_epoch') !== epoch
        || slot(binding, 'watch_key') !== key || slot(binding, 'watch_linked_at') !== selected.linked_at
        || slot(binding, 'watch_source_epoch') !== (selected.source_epoch || '')) continue;
      if (input.phase === 'enroll' && (input.native.cwd !== selected.workspace_path || input.native.surface !== 'terminal')) continue;
      if (input.binding && (input.binding.session_id !== sid || input.binding.remote_host !== input.installation.remote_host
        || input.binding.cwd !== selected.workspace_path)) continue;
      const ownerBinding = { task_id: id, task_created_at: created, watch: selected, context_binding_epoch: epoch };
      matches.push({ task, watch, ownerBinding, owner_binding_sha256: sha(JSON.stringify(ownerBinding)) });
    }
    return matches.length === 1 ? matches[0] : null;
  }
  return input => {
    try {
      if (typeof observer !== 'function') return;
      input = validateIngress(input);
      const selected = owner(input);
      if (!selected || !require('./production_recording').productionRecordingMembership(observer, selected.ownerBinding.task_id)) return;
      const key = input.operation_id;
      if (input.stage === 'request') {
        if (pending.size >= 64 || pending.has(key)) return;
        pending.set(key, { ...selected, input });
      } else {
        const saved = pending.get(key); pending.delete(key);
        if (!saved || selected.task !== saved.task || selected.watch !== saved.watch
          || selected.owner_binding_sha256 !== saved.owner_binding_sha256
          || input.canonical_payload_sha256 !== saved.input.canonical_payload_sha256
          || input.server_received_at_ms !== saved.input.server_received_at_ms || input.phase !== saved.input.phase) return;
      }
      const payload = freeze({ source_kind: CONTRACT, ...selected.ownerBinding,
        owner_binding_sha256: selected.owner_binding_sha256, input,
        output: input.stage === 'decision' ? { accepted: input.accepted, status: input.status } : null });
      observer('retained-source-input', payload);
    } catch { /* recording cannot change source acceptance */ }
  };
}
module.exports = { CONTRACT, projectIngress, validateIngress, createObserver,
  fields: Object.freeze({ native: Object.keys(NATIVE), installation: Object.keys(INSTALLATION),
    binding: Object.keys(BINDING), admission: Object.keys(ADMISSION), watch: Object.keys(WATCH) }) };
