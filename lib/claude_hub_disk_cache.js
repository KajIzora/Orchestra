'use strict';

// The combined desktop experience retains hosted UUID conversations separately
// from cowork:cse trees. History and the native child-task observation use
// the same exact owner and consent lease through separate read methods.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { createHash } = require('node:crypto');
const { types } = require('node:util');
const native = require('./claude_cloud_cowork_disk_cache');
const { projectHubChildTask } = require('./claude_hub_child_task');
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const HASH = /^[a-f0-9]{64}$/, ID = /^[A-Za-z0-9_.:-]{1,200}$/;
const ROOT = new Set(['00000000-0000-0000-0000-000000000000', '00000000-0000-4000-8000-000000000000']);
const SOURCE = 'claude-hub-native-disk-tree', MAX_CANDIDATES = 100;
const sha = value => createHash('sha256').update(value).digest('hex');
const fail = reason => { throw Error(reason); };
const plain = x => x && typeof x === 'object' && !Array.isArray(x)
  && [Object.prototype, null].includes(Object.getPrototypeOf(x));
const own = (o, k) => Object.hasOwn(o, k);
const signature = st => [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].map(String).join(':');
const freeze = value => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };
const clone = value => structuredClone(value);
const stamp = value => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(Date.parse(value)).toISOString().slice(0, 19) === value.slice(0, 19);
// Date.parse truncates native fractional seconds; compare supported timestamps at their actual precision.
const stampNanos = value => BigInt(Date.parse(value)) * 1000000n
  + BigInt(((value.match(/\.(\d+)Z$/) || [])[1] || '').padEnd(9, '0').slice(3));
const ownerHash = record => sha(JSON.stringify([record.accountUuid, record.orgUuid]));

function normalizeBinding(id, value) {
  const keys = ['task_id', 'session_id', 'source_host', 'cache_owner_sha256', 'watch_binding_sha256', 'linked_at'];
  if (!UUID.test(id || '') || types.isProxy(value) || !plain(value) || Reflect.ownKeys(value).length !== keys.length) return null;
  const out = {};
  for (const key of keys) {
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (!d || !own(d, 'value') || !d.enumerable || typeof d.value !== 'string') return null;
    out[key] = d.value;
  }
  if (!ID.test(out.task_id) || out.session_id !== id || out.source_host !== ''
    || !HASH.test(out.cache_owner_sha256) || !HASH.test(out.watch_binding_sha256) || !stamp(out.linked_at)) return null;
  return freeze(out);
}
function validateHubTree(record, id, nowMs) {
  if (!plain(record) || record.conversationUuid !== id || record.product !== 'hub' || record.v !== '2.2.hub'
    || !UUID.test(record.accountUuid || '') || !UUID.test(record.orgUuid || '')
    || typeof record.sessionMarker !== 'string' || !/^\d{1,30}$/.test(record.sessionMarker)
    || ![record.fetchedAt, record.writtenAt, record.conversationUpdatedAt].every(n => Number.isSafeInteger(n) && n > 0)
    || record.writtenAt < record.fetchedAt || record.fetchedAt < record.conversationUpdatedAt || record.writtenAt > nowMs) fail('hub_record_identity');
  const tree = record.tree;
  if (!plain(tree) || tree.kind !== 'hub_transcript' || tree.v !== 2 || tree.conversationUuid !== id
    || !Array.isArray(tree.messages) || !tree.messages.length || tree.messages.length > native.LIMITS.events
    || !Number.isSafeInteger(tree.treeSize) || tree.treeSize < tree.messages.length || tree.treeSize > native.LIMITS.events
    || !plain(tree.historyWindow) || tree.historyWindow.mode !== 'full'
    || record.messageCount !== tree.messages.length) fail('hub_tree_schema');
  const messages = new Map(), roots = new Map(), selectedChildren = new Map(), tools = new Map(), results = new Set();
  let latestHuman;
  for (const [index, message] of tree.messages.entries()) {
    if (!plain(message) || !UUID.test(message.uuid || '') || messages.has(message.uuid)
      || !['human', 'assistant'].includes(message.sender) || message.index !== index
      || !stamp(message.created_at) || !stamp(message.updated_at)
      || Date.parse(message.created_at) > record.fetchedAt || Date.parse(message.updated_at) > record.fetchedAt
      || stampNanos(message.updated_at) < stampNanos(message.created_at)
      || !Array.isArray(message.content) || message.content.length > 256
      || !Number.isSafeInteger(message.nOptions) || message.nOptions < 1 || message.nOptions > 128
      || !Number.isSafeInteger(message.selectedOption) || message.selectedOption < 0 || message.selectedOption >= message.nOptions
      || !Array.isArray(message.siblingUuids) || message.siblingUuids.length !== message.nOptions
      || new Set(message.siblingUuids).size !== message.siblingUuids.length
      || !message.siblingUuids.every(v => UUID.test(v || '')) || message.siblingUuids[message.selectedOption] !== message.uuid) fail('hub_message_identity');
    if (index === 0 ? !ROOT.has(message.parent_message_uuid) : !messages.has(message.parent_message_uuid)) fail('hub_message_graph');
    // The observed messages are the selected path; siblingUuids names alternatives,
    // not permission to merge two selected replies beneath the same parent.
    if (selectedChildren.has(message.parent_message_uuid)) fail('hub_message_graph');
    selectedChildren.set(message.parent_message_uuid, message.uuid);
    const root = message.sender === 'human' ? message.uuid : roots.get(message.parent_message_uuid);
    if (!root) fail('hub_message_graph');
    if (message.sender === 'human') latestHuman = message;
    if (own(message, 'rowKey') && message.rowKey !== root + '-hub-reply') fail('hub_message_graph');
    for (const block of message.content) {
      if (!plain(block) || !['text', 'thinking', 'tool_use', 'tool_result'].includes(block.type)) fail('hub_content_schema');
      if (block.type === 'text' && (typeof block.text !== 'string' || own(block, 'stopped') && typeof block.stopped !== 'boolean')) fail('hub_content_schema');
      if (block.type === 'thinking' && own(block, 'thinking') && typeof block.thinking !== 'string') fail('hub_content_schema');
      if (block.type === 'tool_use') {
        if (message.sender !== 'assistant' || !ID.test(block.id || '') || !ID.test(block.name || '') || tools.has(block.id)
          || !plain(block.input)) fail('hub_tool_identity');
        tools.set(block.id, { root, name: block.name, message_id: message.uuid });
      }
      if (block.type === 'tool_result') {
        const call = tools.get(block.tool_use_id);
        if (!call || call.root !== root || results.has(block.tool_use_id) || typeof block.is_error !== 'boolean'
          || own(block, 'name') && block.name !== call.name) fail('hub_tool_result_identity');
        let ancestor = message;
        while (ancestor && ancestor.uuid !== call.message_id) ancestor = messages.get(ancestor.parent_message_uuid);
        if (!ancestor) fail('hub_tool_result_identity');
        results.add(block.tool_use_id);
      }
    }
    messages.set(message.uuid, message); roots.set(message.uuid, root);
  }
  if (!latestHuman) fail('hub_human_missing');
  return { tree, latestHuman, turn: tree.messages.filter(m => roots.get(m.uuid) === latestHuman.uuid) };
}
function selectHub(read, id, nowMs) {
  const live = read.selected.filter(e => e.name === id && e.type === 1), trees = [], owners = new Set();
  for (const entry of live) {
    const record = native.decodeNativeValue(entry.value).value;
    if (!plain(record) || record.conversationUuid !== id || record.product !== 'hub'
      || !UUID.test(record.accountUuid || '') || !UUID.test(record.orgUuid || '')) fail('hub_owner_identity');
    owners.add(ownerHash(record));
    if (entry.tuple.store === 1) trees.push({ entry, record, graph: validateHubTree(record, id, nowMs) });
    else if (entry.tuple.store !== 2 || own(record, 'tree')) fail('hub_store_schema');
  }
  if (trees.length !== 1) fail(trees.length ? 'hub_primary_ambiguous' : 'hub_primary_missing');
  if (owners.size !== 1) fail('hub_owner_conflict');
  return trees[0];
}
function projectMessage(message) {
  const content = message.content.map(block => {
    const keys = block.type === 'text' ? ['type', 'text', 'stopped'] : block.type === 'thinking' ? ['type', 'thinking', 'summaries', 'cut_off']
      : block.type === 'tool_use' ? ['type', 'id', 'name', 'input'] : ['type', 'tool_use_id', 'name', 'is_error', 'content'];
    return { ...clone(Object.fromEntries(keys.filter(k => own(block, k)).map(k => [k, block[k]]))), historical: true };
  });
  // Native structured values can own an optional property whose value is
  // undefined. Publish the same JSON shape that HTTP and the app trace retain.
  return JSON.parse(JSON.stringify({ uuid: message.uuid, sender: message.sender, index: message.index, parent_message_uuid: message.parent_message_uuid,
    ...(own(message, 'rowKey') ? { rowKey: message.rowKey } : {}), created_at: message.created_at, updated_at: message.updated_at,
    ...(own(message, 'stop_reason') ? { retained_stop_reason: message.stop_reason } : {}),
    nOptions: message.nOptions, selectedOption: message.selectedOption, siblingUuids: [...message.siblingUuids], content, historical: true }));
}

// Shared retained-content projection for serving and offline app-source replay.
function projectHubRecord(record, id, nowMs) {
  const graph = validateHubTree(record, id, nowMs);
  return { native_turn_id: graph.latestHuman.uuid, cache_owner_sha256: ownerHash(record),
    native_cache_fetched_at: record.fetchedAt, native_cache_written_at: record.writtenAt,
    native_conversation_updated_at: record.conversationUpdatedAt,
    retained_prompt: graph.latestHuman.content.filter(b => b.type === 'text').map(b => b.text).join('\n'),
    retained_messages: graph.turn.map(projectMessage), history_window: clone(graph.tree.historyWindow) };
}

function createClaudeHubDiskCache(options = {}) {
  const root = options.root || path.join(options.homeDir || os.homedir(), 'Library/Application Support/Claude/IndexedDB/https_claude.ai_0.indexeddb.leveldb');
  const now = options.now || Date.now, leaseMs = Math.min(native.LIMITS.leaseMs, options.leaseMs || native.LIMITS.leaseMs);
  if (typeof now !== 'function' || !Number.isFinite(leaseMs) || leaseMs <= 0) fail('hub_reader_options');
  const states = new Map(), tasks = new Map(), accepted = new Map(), pending = new Map(); let closed = false, epoch = 0;
  const unavailable = (id, reason) => freeze({ session_id: id, source_kind: SOURCE, source_available: false,
    metadata_available: false, history_available: false, lifecycle_available: false, native_state: 'unknown', source_error: reason });
  const keyFor = binding => sha(JSON.stringify(binding));
  function retire(key) { const state = states.get(key); if (state && tasks.get(state.binding.task_id) === key) tasks.delete(state.binding.task_id);
    states.delete(key); accepted.delete(key); pending.delete(key); }
  function consent(id, enabled, { binding } = {}) {
    const normalized = normalizeBinding(id, binding); if (closed || !normalized) return false;
    const key = keyFor(normalized);
    if (enabled !== true) { retire(key); return true; }
    const at = now(); if (!Number.isFinite(at) || Date.parse(normalized.linked_at) > at) return false;
    const previous = tasks.get(normalized.task_id); if (previous && previous !== key) retire(previous);
    if (!states.has(key)) states.set(key, { binding: normalized, epoch: ++epoch });
    tasks.set(normalized.task_id, key);
    while (states.size > MAX_CANDIDATES) retire(states.keys().next().value);
    return true;
  }
  function current(id, { binding, expectedQueryId = '' } = {}) {
    const normalized = normalizeBinding(id, binding); if (closed || !normalized) return null;
    const key = keyFor(normalized), state = states.get(key), entry = accepted.get(key), at = now();
    if (!state || !entry || entry.state !== state) return null;
    // An observed expiry or clock regression permanently withdraws this acquisition.
    // Returning the clock inside its old interval cannot resurrect cached body.
    if (!Number.isFinite(at) || at < entry.last_checked_at || at >= entry.expires) { accepted.delete(key); return null; }
    if (expectedQueryId && entry.value.native_turn_id !== expectedQueryId) return null;
    try { const st = fs.lstatSync(root, { bigint: true });
      if (!st.isDirectory() || st.isSymbolicLink() || fs.realpathSync(root) !== path.resolve(root) || signature(st) !== entry.root_signature) fail('hub_source_changed');
      for (const source of entry.sources) if (signature(fs.lstatSync(source.path, { bigint: true })) !== source.signature) fail('hub_source_changed');
    } catch { accepted.delete(key); return null; }
    const last = now();
    if (!Number.isFinite(last) || last < at || last >= entry.expires) { accepted.delete(key); return null; }
    if (closed || states.get(key) !== state || accepted.get(key) !== entry || tasks.get(normalized.task_id) !== key) return null;
    entry.last_checked_at = last; return entry;
  }
  async function discover() {
    if (closed) return freeze({ source_available: false, candidates: [], truncated: false, source_error: 'hub_reader_closed' });
    try {
      const read = await native.readNativeIndexedDb(root, { acceptName: name => UUID.test(name) });
      if (closed) fail('hub_reader_closed');
      const at = now(); if (!Number.isFinite(at)) fail('hub_observer_clock');
      const candidates = [], rejectionReasons = {};
      for (const id of new Set(read.selected.map(e => e.name))) {
        try { const own = selectHub(read, id, at), record = own.record;
          candidates.push({ session_id: id, conversation_id: id, source_kind: SOURCE, source_available: true, metadata_available: true,
            history_available: false, lifecycle_available: false, native_state: 'unknown', historical: true,
            cache_owner_sha256: ownerHash(record), native_cache_fetched_at: record.fetchedAt, native_cache_written_at: record.writtenAt,
            native_turn_id: own.graph.latestHuman.uuid, native_value_sha256: own.entry.value_sha256, source_epoch: read.source_epoch });
        } catch (e) { const reason = /^[a-z_]+$/.test(e.message) ? e.message : 'hub_record_unreadable';
          rejectionReasons[reason] = (rejectionReasons[reason] || 0) + 1; }
      }
      candidates.sort((a, b) => b.native_cache_written_at - a.native_cache_written_at || a.session_id.localeCompare(b.session_id));
      return freeze({ source_available: true, lifecycle_available: false, candidates: candidates.slice(0, MAX_CANDIDATES),
        truncated: candidates.length > MAX_CANDIDATES, rejection_reasons: rejectionReasons,
        source_error: '', source_observed_at: new Date(at).toISOString() });
    } catch (e) { return freeze({ source_available: false, candidates: [], truncated: false, source_error: /^[a-z_]+$/.test(e.message) ? e.message : 'hub_disk_unreadable' }); }
  }
  function snapshot(id, { binding, expectedQueryId = '' } = {}) {
    const normalized = normalizeBinding(id, binding);
    if (closed || !normalized || expectedQueryId && !UUID.test(expectedQueryId)) return Promise.resolve(unavailable(id, 'hub_binding_invalid'));
    const key = keyFor(normalized), state = states.get(key);
    if (!state) return Promise.resolve(unavailable(id, 'hub_content_consent_required'));
    const existing = pending.get(key);
    if (existing?.state === state && existing.expectedQueryId === expectedQueryId) return existing.promise;
    const token = { state, expectedQueryId }; pending.set(key, token); accepted.delete(key);
    token.promise = (async () => {
      try {
        const read = await native.readNativeIndexedDb(root, { name: id }), at = now();
        if (!Number.isFinite(at)) fail('hub_observer_clock');
        const own = selectHub(read, id, at), record = own.record, graph = own.graph;
        if (ownerHash(record) !== normalized.cache_owner_sha256) fail('hub_owner_mismatch');
        if (expectedQueryId && graph.latestHuman.uuid !== expectedQueryId) fail('hub_query_mismatch');
        if (closed || states.get(key) !== state || pending.get(key) !== token) fail('hub_read_superseded');
        const value = freeze({ session_id: id, conversation_id: id, native_turn_id: graph.latestHuman.uuid,
          source_kind: SOURCE, source_scope: 'retained_native_app_indexeddb', source_freshness: 'retained_history_only', historical: true,
          source_available: true, metadata_available: true, history_available: true, lifecycle_available: false,
          parent_state_available: false, child_state_available: false, native_state: 'unknown', source_error: '',
          binding: normalized, content_epoch: state.epoch, cache_owner_sha256: ownerHash(record),
          source_key: sha(JSON.stringify([id, own.entry.key_sha256, ownerHash(record), record.sessionMarker])), source_epoch: read.source_epoch,
          source_observed_at: new Date(at).toISOString(), lease_expires_at_ms: at + leaseMs,
          ...projectHubRecord(record, id, at),
          source_integrity: { native_key_sha256: own.entry.key_sha256, native_value_sha256: own.entry.value_sha256,
            native_entry_sequence: own.entry.sequence.toString(), source_digests: read.receipts.map(r => r.sha256) } });
        const childTask = projectHubChildTask(record, id, graph);
        accepted.set(key, { state, value, at, last_checked_at: at, expires: at + leaseMs, sources: read.receipts,
          root_signature: read.root_signature, native_value: Buffer.from(own.entry.value), childTask: freeze(childTask) });
        if (!current(id, { binding: normalized, expectedQueryId })) fail('hub_source_changed');
        return value;
      } catch (e) { if (pending.get(key) === token) accepted.delete(key);
        return unavailable(id, /^[a-z_]+$/.test(e.message) ? e.message : 'hub_disk_unreadable');
      } finally { if (pending.get(key) === token) pending.delete(key); }
    })();
    return token.promise;
  }
  return { discover, snapshot, setContentOptin: consent,
    // Private opt-in recording boundary. It has exactly the same binding,
    // physical receipts and lease as history; these bytes never enter HTTP.
    captureSource(id, context) { const entry = current(id, context); return entry
      ? { native_value_base64: entry.native_value.toString('base64'), output: clone(entry.value) } : null; },
    childTaskObservation(id, context) {
      const entry = current(id, context);
      if (!entry) return null;
      const value = entry.value;
      return { task: entry.childTask, source_key: value.source_key, native_turn_id: value.native_turn_id,
        revision: value.source_integrity.native_entry_sequence, digest: value.source_integrity.native_value_sha256,
        native_written_at: value.native_cache_written_at, expires_at: Math.min(entry.expires, value.native_cache_written_at + leaseMs) };
    },
    history: (id, context) => current(id, context)?.value || null,
    availability: (id, context) => { const entry = current(id, context); return entry
      ? freeze({ allowed: true, source_available: true, lifecycle_available: false, source_epoch: entry.value.source_epoch,
        content_epoch: entry.state.epoch, lease_expires_at_ms: entry.expires })
      : freeze({ allowed: false, source_available: false, lifecycle_available: false }); },
    revoke(id, { binding } = {}) { const normalized = normalizeBinding(id, binding); if (!normalized) return false; retire(keyFor(normalized)); return true; },
    close() { closed = true; states.clear(); tasks.clear(); accepted.clear(); pending.clear(); } };
}
module.exports = { selectHub, createClaudeHubDiskCache, projectHubRecord, validateHubTree, normalizeBinding, MAX_CANDIDATES };
