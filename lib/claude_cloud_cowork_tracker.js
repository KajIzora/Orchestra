'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { structuralEvent, statsEnvelope, reduceCoworkEvents } = require('./browser_cowork');
const { projectCoworkContent, cleanCoworkContentRecord, boundedCoworkContent } = require('./cowork_content_feed');
// The Claude app's "Model: <name> <Effort>" pill has the Claude in Chrome chip's shape (U10).
const { splitCicModelChip } = require('./browser_cic_panel');
const { createClaudeCloudCoworkDiskCache } = require('./claude_cloud_cowork_disk_cache');

const SESSION = /^cse_[A-Za-z0-9]{1,160}$/;
const FILE = /^[a-f0-9]{16}_0$/;
const HEADER_MAGIC = Buffer.from('305c72a71b6dfbfc', 'hex');
const EOF_MAGIC = Buffer.from('d8410d97456ffaf4', 'hex');
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_EVENTS = 5000;
const MAX_FILES = 50000;
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const fail = reason => { throw new Error(reason); };
const scope = { source_scope: 'retained_native_cache', account_scope_verified: false };
const execFileAsync = promisify(execFile);

function createNativeSourceGuard() {
  const cached = new Map();
  return async files => {
    if (!files.length) return false;
    const key = [...files].sort().join('\n'), prior = cached.get(key);
    if (prior && Date.now() - prior.at < 1000) return prior.promise;
    const promise = (async () => {
      let output;
      try {
        output = (await execFileAsync('/usr/sbin/lsof', ['-Fpn', ...files], { timeout: 1000, maxBuffer: 128 * 1024 })).stdout;
      } catch (e) {
        if (e.code === 1 && !e.killed) return false;
        fail('native_opener_check_failed');
      }
      let pid = '', owners = new Set();
      const expected = new Set(files);
      for (const line of output.split('\n')) {
        if (/^p[0-9]+$/.test(line)) pid = line.slice(1);
        else if (line.startsWith('n') && expected.has(line.slice(1)) && pid) owners.add(pid);
      }
      if (!owners.size) return false;
      const ps = (await execFileAsync('/bin/ps', ['-p', [...owners].join(','), '-o', 'pid=,comm='],
        { timeout: 1000, maxBuffer: 128 * 1024 })).stdout;
      return ps.split('\n').some(line => {
        const match = line.trim().match(/^([0-9]+)\s+(.+)$/);
        return match && owners.has(match[1]) && match[2].startsWith('/Applications/Claude.app/Contents/');
      });
    })();
    cached.set(key, { at: Date.now(), promise });
    if (cached.size > 100) cached.delete(cached.keys().next().value);
    return promise;
  };
}

function requestKey(key) {
  const raw = key.toString('utf8');
  // Observed Chromium native GET network-isolation prefix. No embedded URL,
  // telemetry body, alternate origin or arbitrary filesystem path qualifies.
  if (!raw.startsWith('1/0/')) return null;
  let url;
  try { url = new URL(raw.slice(4)); } catch { return null; }
  if (url.origin !== 'https://claude.ai' || url.username || url.password || url.hash) return null;
  if (url.pathname === '/v1/code/sessions/watch'
    && [...url.searchParams.keys()].every(key => ['exclude_tags', 'resume_token'].includes(key))) {
    return { type: 'watch', url: url.href };
  }
  const m = url.pathname.match(/^\/v1\/code\/sessions\/(cse_[A-Za-z0-9]+)(\/events(?:\/stream)?)?$/);
  if (!m || !SESSION.test(m[1])) return null;
  for (const k of url.searchParams.keys()) if (!['limit', 'cursor', 'from_sequence_num'].includes(k)) return null;
  return { session_id: m[1], type: !m[2] ? 'metadata' : m[2].endsWith('/stream') ? 'stream' : 'history', url: url.href };
}

async function readHeader(file) {
  const fd = await fs.promises.open(file, 'r');
  try {
    const h = Buffer.alloc(24);
    if ((await fd.read(h, 0, 24, 0)).bytesRead !== 24) return undefined;
    // New native entries can be visible while their header is still zero-filled.
    // Retry an invalid header instead of negative-caching the filename forever.
    if (!h.subarray(0, 8).equals(HEADER_MAGIC) || h.readUInt32LE(8) !== 5) return undefined;
    const length = h.readUInt32LE(12);
    if (length < 1 || length > 4096) return undefined;
    const key = Buffer.alloc(length);
    if ((await fd.read(key, 0, length, 24)).bytesRead !== length) return undefined;
    const parsed = requestKey(key);
    return parsed ? { ...parsed, key, bodyStart: 24 + length } : null;
  } finally { await fd.close(); }
}

function decodeBody(b, header) {
  if (b.length > MAX_BYTES || b.length < header.bodyStart) fail('cache_size_bound');
  if (!b.subarray(0, 8).equals(HEADER_MAGIC) || b.readUInt32LE(8) !== 5
    || b.readUInt32LE(12) !== header.key.length || !b.subarray(24, header.bodyStart).equals(header.key)) fail('cache_key_changed');
  let end = b.length, sealed = false;
  if (b.length >= 24 && b.subarray(-24, -16).equals(EOF_MAGIC)) {
    const flags = b.readUInt32LE(b.length - 16), stream0Size = b.readUInt32LE(b.length - 8);
    if ((flags & 3) !== 3) fail('cache_integrity_unavailable');
    end = b.length - 24 - 32 - stream0Size - 24;
    if (end < header.bodyStart || !b.subarray(end, end + 8).equals(EOF_MAGIC)) fail('cache_footer_bounds');
    if (!b.subarray(b.length - 56, b.length - 24).equals(crypto.createHash('sha256').update(header.key).digest())) fail('cache_key_hash');
    if (typeof zlib.crc32 !== 'function') fail('cache_runtime_unsupported');
    if (!(b.readUInt32LE(end + 8) & 1)
      || (zlib.crc32(b.subarray(header.bodyStart, end)) >>> 0) !== b.readUInt32LE(end + 12)) fail('cache_body_crc');
    sealed = true;
  }
  const body = b.subarray(header.bodyStart, end);
  let decoded, prefixEnd = end, compression;
  if (body.subarray(0, 4).equals(Buffer.from('28b52ffd', 'hex'))) {
    if (!sealed || typeof zlib.zstdDecompressSync !== 'function') fail('cache_zstd_unavailable');
    decoded = zlib.zstdDecompressSync(body, { maxOutputLength: MAX_BYTES }); compression = 'zstd';
  } else if (body[0] === 0x1f && body[1] === 0x8b) {
    compression = 'gzip';
    if (sealed) decoded = zlib.gunzipSync(body, { maxOutputLength: MAX_BYTES });
    else {
      if (!['stream', 'watch'].includes(header.type)) fail('unsealed_history');
      const marker = Buffer.from([0, 0, 255, 255]);
      let at = body.lastIndexOf(marker), attempts = 0;
      while (at >= 0 && attempts++ < 32) {
        try {
          decoded = zlib.gunzipSync(body.subarray(0, at + 4), { finishFlush: zlib.constants.Z_SYNC_FLUSH, maxOutputLength: MAX_BYTES });
          prefixEnd = header.bodyStart + at + 4;
          break;
        } catch { at = body.lastIndexOf(marker, at - 1); }
      }
      if (!decoded) fail('cache_gzip_prefix_unavailable');
    }
  } else if (sealed) { decoded = body; compression = 'plain'; }
  else if (['stream', 'watch'].includes(header.type)) {
    // Native open SSE entries can be uncompressed with zero-filled allocation
    // after the written bytes. Exclude only that padding, never a partial frame.
    let length = body.length;
    while (length > 0 && body[length - 1] === 0) length--;
    const prefix = body.subarray(0, length);
    if (!prefix.length || prefix.includes(0)) fail('cache_plain_prefix_unavailable');
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(prefix); }
    catch { fail('cache_plain_prefix_unavailable'); }
    if (!/^(?::|event:|data:)/.test(text)) fail('cache_compression_unsupported');
    decoded = prefix; compression = 'plain'; prefixEnd = header.bodyStart + length;
  }
  else fail('cache_compression_unsupported');
  return { decoded, sealed, compression, body_start: header.bodyStart, body_end: end, decoded_prefix_end: prefixEnd };
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]));
}

function eventRecord(raw, sessionId, includeContent = false) {
  if (!raw || !/^[0-9]{1,20}$/.test(String(raw.sequence_num ?? ''))
    || typeof raw.event_id !== 'string' || !raw.event_id || raw.event_id.length > 200
    || !['client', 'worker'].includes(raw.source) || !raw.payload || typeof raw.payload !== 'object') fail('invalid_native_envelope');
  if (raw.source === 'client' && raw.payload.type === 'user'
    && raw.payload.session_id && raw.payload.session_id !== sessionId) fail('foreign_native_query');
  if (raw.source === 'client' && raw.payload.type === 'user'
    && ['shouldQuery', 'isReplay', 'isSidechain', 'isSideChain', 'is_background_agent']
      .some(key => Object.hasOwn(raw.payload, key) && typeof raw.payload[key] !== 'boolean')) fail('invalid_native_query_flags');
  if (/^cse_/.test(raw.payload.session_id || '') && raw.payload.session_id !== sessionId) fail('foreign_native_worker');
  // Coverage counts every durable native envelope, including types that have no
  // lifecycle meaning. Raw content survives only as an immutable digest.
  const sequence = BigInt(raw.sequence_num).toString();
  // Native history later fills received_at/processing_at/processed_at. Those
  // delivery timestamps are mutable; the event identity and payload are not.
  const immutable = { event_id: raw.event_id, sequence_num: sequence, source: raw.source,
    event_type: raw.event_type, created_at: raw.created_at, payload: raw.payload };
  // `levels`: what the event states about effort, model and token usage (U10/U11), numbers and
  // level words only, held apart from the lifecycle event (lib/browser_cowork.js statsEnvelope).
  const ownModel = raw.payload.type === 'assistant' ? raw.payload.message?.model : null;
  if (ownModel && raw.stats?.model && ownModel !== raw.stats.model) fail('native_model_conflict');
  const attributed = ownModel ? { ...raw, stats: { ...raw.stats, model: ownModel } } : raw;
  const event = structuralEvent(attributed);
  if (!event || event.payload?.invalid_attribution) fail('invalid_native_identity');
  const levels = statsEnvelope(attributed);
  if (levels) event.stats = levels.stats;
  const parentless = raw.payload.parent_tool_use_id == null;
  const response = raw.payload.response;
  const bootstrapReply = response?.response;
  return { sequence, event_id: raw.event_id,
    fingerprint: sha(JSON.stringify(canonical(immutable))), event,
    sdk_session_id: raw.source === 'worker' && typeof raw.payload.session_id === 'string'
      && /^[A-Za-z0-9_-]{1,200}$/.test(raw.payload.session_id) ? raw.payload.session_id : '',
    bootstrap_control: parentless && (raw.source === 'client' && raw.payload.type === 'control_request'
      && ['mcp_set_servers', 'set_max_thinking_tokens', 'set_chrome_browser_hints'].includes(raw.payload.request?.subtype)
      && !['tool_use_id', 'toolUseID', 'tool_name', 'behavior', 'answers', 'updatedInput'].some(key => Object.hasOwn(raw.payload.request, key))
      || raw.source === 'worker' && raw.payload.type === 'control_response' && response?.subtype === 'success'
      && event.payload.response?.request_id
      && (bootstrapReply == null || typeof bootstrapReply === 'object' && !Array.isArray(bootstrapReply)
        && Object.keys(bootstrapReply).every(key => ['added', 'errors', 'removed'].includes(key)))
      && Object.keys(response).every(key => ['subtype', 'request_id', 'response'].includes(key))),
    query_anchor: raw.source === 'client' && raw.payload.type === 'user' && raw.payload.session_id === sessionId
      && raw.payload.parent_tool_use_id === null && (!Object.hasOwn(raw.payload, 'shouldQuery') || raw.payload.shouldQuery === true)
      && typeof raw.payload.uuid === 'string' && event.payload.uuid === raw.payload.uuid
      && raw.payload.uuid.length > 0 && raw.payload.uuid.length <= 200 && raw.payload.isReplay !== true
      && !raw.payload.isSidechain && !raw.payload.isSideChain && raw.payload.is_background_agent !== true,
    levels,
    ...(includeContent ? { content: cleanCoworkContentRecord(projectCoworkContent([raw], { sessionId })[raw.event_id], structuralEvent(raw)) } : {}) };
}

// A current stream can begin after old, unrelated turns. Admit only the complete
// newly observed query, never pretend its suffix is the conversation's beginning.
function owningTurnWindow(records, sessionId) {
  const start = records.findLastIndex(record => record.query_anchor);
  if (start < 0) return null;
  const window = records.slice(start), query = window[0].event.payload.uuid;
  if (records.filter(record => record.query_anchor && record.event.payload.uuid === query).length !== 1) return null;
  const earlierQueries = new Set(records.slice(0, start).filter(record => record.query_anchor).map(record => record.event.payload.uuid));
  const tools = new Map(), requests = new Map(), assistantRequests = new Map();
  const closingIndex = window.findLastIndex(record => record.event?.source === 'worker'
    && record.event.payload.type === 'result' && !record.event.payload.parent_tool_use_id
    && record.event.payload.user_message_uuid === query && record.sdk_session_id);
  const closing = window[closingIndex];
  const boundIndex = closing && window.findIndex((record, index) => index < closingIndex
    && record.event?.source === 'worker' && record.event.payload.type === 'assistant'
    && !record.event.payload.parent_tool_use_id && record.event.payload.user_message_uuid === query
    && record.sdk_session_id === closing.sdk_session_id);
  const priorSdkQueries = new Set();
  if (closing) for (const record of records.slice(0, start)) {
    const p = record.event?.payload;
    if (record.sdk_session_id !== closing.sdk_session_id || !p || p.parent_tool_use_id) continue;
    if (p.type === 'assistant' && p.user_message_uuid && p.user_message_uuid !== query) priorSdkQueries.add(p.user_message_uuid);
    if (p.type === 'result') for (const id of [p.user_message_uuid, ...(p.user_message_uuids || [])]) priorSdkQueries.delete(id);
  }
  const closedSdk = closing && closing.sdk_session_id !== sessionId && boundIndex >= 0
    && !window.some(record => record.event?.payload.type === 'queued_notification')
    && !priorSdkQueries.size
    ? closing.sdk_session_id : '';
  // Prior explicit owners remain a conflict fence: a request identifier cannot
  // be recycled into this query merely because its later frame omits the UUID.
  for (const record of records.slice(0, start)) {
    const p = record.event?.payload;
    if (p?.type !== 'assistant' || !p.request_id || !p.user_message_uuid) continue;
    const owner = JSON.stringify([p.user_message_uuid, p.parent_tool_use_id || null, record.sdk_session_id]);
    const known = assistantRequests.get(p.request_id);
    assistantRequests.set(p.request_id, known && known !== owner ? 'ambiguous' : owner);
  }
  for (let index = 1; index < window.length; index++) {
    const record = window[index];
    const event = record.event, p = event.payload, explicit = p.user_message_uuid;
    if (event.source === 'client' && p.type === 'user') return null;
    const direct = explicit === query || !explicit && Array.isArray(p.user_message_uuids) && p.user_message_uuids.includes(query);
    const parent = p.parent_tool_use_id;
    if (parent && (!tools.has(parent) || !['Agent', 'Task'].includes(tools.get(parent).name))) return null;
    if (explicit && explicit !== query && (!parent || earlierQueries.has(explicit))) return null;
    if (p.type === 'assistant') {
      const owner = JSON.stringify([query, parent || null, record.sdk_session_id]);
      const known = p.request_id && assistantRequests.get(p.request_id);
      if (known && known !== owner) return null;
      // Request identifiers live inside the independently stated SDK session.
      // A missing SDK identity cannot seed an implicit continuation, even if
      // both frames happen to omit it; an explicit query remains self-owned.
      if (!direct && known && !record.sdk_session_id) return null;
      // Only an already query-anchored native assistant can seed this join.
      // A bare request_id, a different child lane, or conflicting UUID cannot.
      const closedOwn = !explicit && !parent && closedSdk && record.sdk_session_id === closedSdk
        && index > boundIndex && index < closingIndex && p.request_id;
      if (!direct && !parent && (!p.request_id || known !== owner) && !closedOwn) return null;
      if ((direct || parent || closedOwn) && p.request_id) assistantRequests.set(p.request_id, owner);
      for (const block of p.message?.content || []) {
        if (block.type !== 'tool_use') continue;
        if (!block.id || tools.has(block.id)) return null;
        tools.set(block.id, { name: block.name, parent: parent || null });
      }
    } else if (p.type === 'user' && event.source === 'worker') {
      for (const block of p.message?.content || []) {
        if (block.type !== 'tool_result') continue;
        const tool = tools.get(block.tool_use_id);
        if (!tool || tool.parent !== (parent || null)) return null;
      }
      if (!direct && !parent && !(p.message?.content || []).some(block => block.type === 'tool_result')) return null;
    } else if (p.type === 'control_request') {
      if (record.bootstrap_control) continue; // Native setup, never a user/tool gate.
      const tool = tools.get(p.request?.tool_use_id);
      if (!p.request_id || !tool || tool.parent !== (parent || null)
        || p.request.tool_name && p.request.tool_name !== tool.name) return null;
      requests.set(p.request_id, { tool: p.request.tool_use_id, name: tool.name, parent: parent || null });
    } else if (p.type === 'control_response') {
      if (record.bootstrap_control && !requests.has(p.response?.request_id)) continue; // Never bypass a known tool gate.
      const request = requests.get(p.response?.request_id);
      if (!request || request.parent !== (parent || null)
        || p.response?.response?.toolUseID && p.response.response.toolUseID !== request.tool
        || p.response?.response?.tool_name && p.response.response.tool_name !== request.name) return null;
    } else if (p.type === 'result' && !direct) return null;
  }
  return { records: window, query, start_sequence: window[0].sequence };
}

function parseEvents(text, type, sessionId, includeContent = false) {
  let raw = [], incomplete = false, historyComplete = false;
  if (type === 'history') {
    const json = JSON.parse(text);
    if (!Array.isArray(json.data)) fail('invalid_history_shape');
    raw = json.data;
    historyComplete = json.has_more === false;
  } else {
    const frames = text.replace(/\r\n/g, '\n').split('\n\n');
    const tail = frames.pop();
    incomplete = !!tail.trim();
    for (const frame of frames) {
      if (frame.length > 1024 * 1024) fail('sse_frame_bound');
      let name = '', data = [];
      for (const line of frame.split('\n')) {
        if (line.startsWith('event:')) name = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      }
      if (name === 'client_event') raw.push(JSON.parse(data.join('\n')));
    }
  }
  if (raw.length > MAX_EVENTS) fail('native_event_window_bound');
  return { records: raw.map(e => eventRecord(e, sessionId, includeContent)), incomplete, historyComplete };
}

function metadata(json, sessionId) {
  const r = json?.response_shape || json;
  if (!r || r.id !== sessionId || r.environment_kind !== 'anthropic_cloud'
    || r.config?.origin !== 'desktop_app' || !r.client_metadata
    || !Object.hasOwn(r.client_metadata, 'remote_cowork')
    || !r.client_metadata.remote_cowork || typeof r.client_metadata.remote_cowork !== 'object'
    || Array.isArray(r.client_metadata.remote_cowork)) return null;
  return { session_id: sessionId, kind: 'ide_agent', provider: 'claude_cowork', source: 'local',
    surface: 'desktop', execution_mode: 'cloud', title: typeof r.title === 'string' && r.title.trim()
      ? r.title.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 500) : sessionId,
    environment_kind: r.environment_kind, environment_id: typeof r.environment_id === 'string' ? r.environment_id : '',
    model: typeof r.config.model === 'string' ? r.config.model : '',
    updated_at: typeof r.updated_at === 'string' ? r.updated_at : '',
    native_title_available: typeof r.title === 'string' && !!r.title.trim(), ...scope };
}

// The watch/session object can state a dated CSE title without identifying an
// SDK query or the executing account. Conflicting supplied aliases cannot turn
// that statement into another actor's or account's title.
function titleOwner(json, sessionId) {
  const r = json?.response_shape || json, m = metadata(json, sessionId);
  if (!m) return false;
  for (const value of r === json ? [r] : [json, r]) {
    if (['parent_tool_use_id', 'agent_id', 'agentId', 'query_id', 'queryId', 'user_message_uuid',
      'sdk_session_id', 'sdkSessionId', 'account_id', 'accountId', 'account_uuid', 'accountUuid',
      'org_id', 'orgId', 'org_uuid', 'orgUuid', 'organization_id', 'organization_uuid']
      .some(key => Object.hasOwn(value, key) && value[key] !== null)) return false;
    if (Object.hasOwn(value, 'user_message_uuids') && (!Array.isArray(value.user_message_uuids) || value.user_message_uuids.length)) return false;
    if (['isReplay', 'isSidechain', 'isSideChain', 'is_background_agent'].some(key =>
      Object.hasOwn(value, key) && value[key] !== false)) return false;
    if (Object.hasOwn(value, 'shouldQuery') && value.shouldQuery !== true) return false;
    for (const key of ['session_id', 'sessionId']) if (Object.hasOwn(value, key) && value[key] !== sessionId) return false;
  }
  return true;
}
function titleStatement(json, sessionId) {
  const m = metadata(json, sessionId);
  return !!m?.native_title_available && Number.isFinite(Date.parse(m.updated_at))
    && Date.parse(m.updated_at) > 0 && titleOwner(json, sessionId);
}

/*
 * What the session object itself states about its level and context (U10/U11; research-claude.md:
 * `config.effort_level` — `external_metadata.effort_level` on older objects — `config.model`, and
 * `external_metadata.context_usage {used_tokens, max_tokens}`). Level words, a model-id token and
 * finite numbers only: cost, token totals, rate-limit and account fields are never read. The object
 * is only as fresh as the Claude app's last fetch of it, so lib/live_feed_stats/claude_web.js lets
 * the session's own events win wherever both state a value. Null when it states nothing.
 */
const LEVEL_WORD = /^[A-Za-z][A-Za-z0-9_-]{0,23}$/;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:@[\]+-]{0,95}$/;
function metadataLevels(json, sessionId) {
  const r = json?.response_shape || json;
  if (!r || r.id !== sessionId) return null;
  const word = value => typeof value === 'string' && LEVEL_WORD.test(value) ? value : '';
  const count = value => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
  const out = { kind: 'session_metadata' };
  const effort = word(r.config?.effort_level) || word(r.external_metadata?.effort_level);
  if (effort) out.effort = effort;
  if (typeof r.config?.model === 'string' && MODEL_ID.test(r.config.model)) out.model = r.config.model;
  const context = r.external_metadata?.context_usage;
  if (context && typeof context === 'object') {
    if (count(context.used_tokens) != null) out.context_used_tokens = count(context.used_tokens);
    if (count(context.max_tokens) != null) out.context_window_tokens = count(context.max_tokens);
  }
  if (Object.keys(out).length === 1) return null;
  if (typeof r.updated_at === 'string' && Number.isFinite(Date.parse(r.updated_at))) out.stated_at = r.updated_at;
  return Object.freeze(out);
}

function unknown(sessionId, reason, extra = {}) {
  return { ...reduceCoworkEvents([]), session_id: sessionId, ...scope, source_available: false,
    source_error: reason, ...extra };
}

// Hold policy v2 (owner decision 2026-11-07), P1: a root background Agent closes its own tool at
// the launch acknowledgement, so the reducer alone states Done while the child still runs. Its native
// task_started (local_agent, backgrounded) without a later notification or terminal update is a
// pending child: the parent stays Working, with no timer, until that notification. A lost native
// stream is still Unknown (retainedSnapshot). Only the live constructor selects it; a reader built
// with holdPolicy: null keeps the reducer's own state.
const HOLD_POLICY = 'hold-v2';
const TASK_CLOSED = new Set(['completed', 'failed', 'killed', 'stopped', 'cancelled', 'canceled']);
function pendingBackgroundAgents(events, turnSequence) {
  const started = new Set(), closed = new Set(), floor = /^\d{1,20}$/.test(turnSequence || '') ? BigInt(turnSequence) : null;
  for (const event of events) {
    const p = event?.payload;
    if (!p || p.type !== 'system' || p.invalid_attribution || p.parent_tool_use_id || !p.task_id) continue;
    if (p.subtype === 'task_started' && p.task_type === 'local_agent' && p.is_backgrounded === true) {
      if (floor === null || /^\d{1,20}$/.test(event.sequence_num || '') && BigInt(event.sequence_num) >= floor) started.add(p.task_id);
    } else if (p.subtype === 'task_notification' || p.subtype === 'task_updated' && TASK_CLOSED.has(p.status)) closed.add(p.task_id);
  }
  return [...started].filter(id => !closed.has(id));
}
function holdPendingChildren(reduced, events, policy) {
  if (policy !== HOLD_POLICY || reduced.native_state !== 'done') return reduced;
  const pending = pendingBackgroundAgents(events, reduced.native_turn_sequence);
  if (!pending.length) return reduced;
  return { ...reduced, native_state: 'working', generating: true, completion_signal: false,
    native_hold_policy: HOLD_POLICY, pending_background_agent_count: pending.length };
}

function createClaudeCloudCoworkTracker(options = {}) {
  if (Object.hasOwn(options, 'holdPolicy') && options.holdPolicy !== null && options.holdPolicy !== HOLD_POLICY) throw Error('cloud_cowork_hold_policy_option');
  const holdPolicy = Object.hasOwn(options, 'holdPolicy') ? options.holdPolicy : HOLD_POLICY;
  const root = path.join(options.homeDir || os.homedir(), 'Library', 'Application Support', 'Claude', 'Cache', 'Cache_Data');
  const catalog = new Map();
  const seenSessions = new Map();
  // sessionId -> the level records of the last fully read session (U10/U11): the metadata's own
  // statement first, then every event's, oldest first. Served synchronously by stats().
  const levelsBySession = new Map();
  const contentOptins = new Set(), contentHistories = new Map(), contentEpochs = new Map(), snapshotReads = new Map();
  // Private file identity leases: synchronous display access cannot reuse evicted/replaced bytes.
  const retainedSources = new Map();
  const titleSources = new Map();
  const titleNow = options.now || Date.now;
  const titleLeaseMs = Number.isFinite(options.titleLeaseMs) && options.titleLeaseMs > 0
    ? Math.min(options.titleLeaseMs, 75000) : 75000;
  const diskCache = options.diskCache || createClaudeCloudCoworkDiskCache({ homeDir: options.homeDir });
  const diskBindings = new Map();
  const watchRecords = new Map();
  const axSources = new Map();
  const isSourceOpen = options.isSourceOpen || createNativeSourceGuard();
  // Current Cowork tracking must remain background-readable. The explicit
  // injection is retained for historical replay/tests; production never starts
  // an Accessibility reader when a native source is missing.
  const axSnapshot = options.axSnapshot || (async () => null);
  let refreshPromise;
  async function refresh() {
    if (refreshPromise) return refreshPromise;
    refreshPromise = (async () => {
      const names = (await fs.promises.readdir(root)).filter(n => FILE.test(n));
      if (names.length > MAX_FILES) fail('cache_inventory_bound');
      const present = new Set(names);
      for (const name of catalog.keys()) if (!present.has(name)) catalog.delete(name);
      for (const name of watchRecords.keys()) if (!present.has(name)) watchRecords.delete(name);
      const pending = names.filter(n => !catalog.has(n));
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(32, pending.length) }, async () => {
        while (next < pending.length) {
          const name = pending[next++];
          try { const h = await readHeader(path.join(root, name)); if (h !== undefined) catalog.set(name, h); }
          catch { /* Native cache creation/eviction can race; retry on the next scan. */ }
        }
      }));
    })();
    try { await refreshPromise; } finally { refreshPromise = null; }
  }
  function signature(name) {
    try {
      const st = fs.lstatSync(path.join(root, name));
      return st.isFile() && !st.isSymbolicLink() ? JSON.stringify([st.dev, st.ino, st.size, st.mtimeMs]) : null;
    } catch { return null; }
  }
  function titleSignature(name) {
    try {
      const st = fs.lstatSync(path.join(root, name));
      return st.isFile() && !st.isSymbolicLink() ? JSON.stringify([st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs]) : null;
    } catch { return null; }
  }
  function titleRootIdentity() {
    try {
      const st = fs.lstatSync(root);
      return st.isDirectory() && !st.isSymbolicLink() ? JSON.stringify([st.dev, st.ino, fs.realpathSync(root)]) : null;
    } catch { return null; }
  }
  function rememberTitle(sessionId, value) {
    const at = titleNow(), rootIdentity = titleRootIdentity();
    if (!value.title_qualified || value.title_conflict || !rootIdentity || Date.parse(value.meta.updated_at) > at
      || value.title_signature !== titleSignature(value.receipt.file)) { titleSources.delete(sessionId); return; }
    const receipt = value.receipt;
    titleSources.set(sessionId, { title: value.meta.title, stated_at: value.meta.updated_at, read_at: at,
      file: receipt.file, signature: value.title_signature, root_identity: rootIdentity,
      source_key: sha(JSON.stringify([sessionId, receipt.file, receipt.request_url])),
      source_epoch: sha(JSON.stringify([value.title_signature, receipt.source_sha256, receipt.native_frame_ordinal ?? null])),
      native_source_sha256: receipt.source_sha256, native_frame_ordinal: receipt.native_frame_ordinal ?? null });
    while (titleSources.size > 100) titleSources.delete(titleSources.keys().next().value);
  }
  function nativeTitle(sessionId, { expectedSourceEpoch = '' } = {}) {
    const value = titleSources.get(sessionId), at = titleNow();
    if (!value || at < value.read_at || at - value.read_at > titleLeaseMs
      || expectedSourceEpoch && expectedSourceEpoch !== value.source_epoch
      || titleRootIdentity() !== value.root_identity || titleSignature(value.file) !== value.signature) {
      if (value && (!expectedSourceEpoch || expectedSourceEpoch === value.source_epoch)) titleSources.delete(sessionId);
      return null;
    }
    return { text: value.title, session_id: sessionId, source: 'claude-cloud-cowork-retained-native-title',
      scope: 'retained-cse-snapshot', historical: true, account_scope_verified: false, stated_at: value.stated_at,
      source_key: value.source_key, source_epoch: value.source_epoch, native_source_sha256: value.native_source_sha256,
      native_frame_ordinal: value.native_frame_ordinal, source_observed_at: new Date(value.read_at).toISOString(),
      lease_expires_at_ms: value.read_at + titleLeaseMs };
  }
  function titleFields(sessionId) {
    const title = nativeTitle(sessionId);
    return title ? { native_title_available: true, title: title.text, title_provenance: title }
      : { native_title_available: false, title: '' };
  }
  function retainSources(sessionId, values) {
    retainedSources.set(sessionId, values.map(value => ({ name: value.receipt.file, signature: value.signature })));
    while (retainedSources.size > 100) retainedSources.delete(retainedSources.keys().next().value);
  }
  function sourceReadable(sessionId) {
    const diskBinding = diskBindings.get(sessionId);
    if (diskBinding) {
      if (diskCache.availability(sessionId, { binding: diskBinding }).source_available === true) return true;
      diskBindings.delete(sessionId); contentHistories.delete(sessionId); levelsBySession.delete(sessionId);
      retainedSources.delete(sessionId); axSources.delete(sessionId); return false;
    }
    const refs = retainedSources.get(sessionId);
    if (!refs?.length && axSources.has(sessionId)) {
      const age = Date.now() - axSources.get(sessionId);
      if (age >= 0 && age <= 5000) return true;
    }
    if (!refs?.length || refs.some(ref => signature(ref.name) !== ref.signature)) {
      retainedSources.delete(sessionId); contentHistories.delete(sessionId); levelsBySession.delete(sessionId);
      axSources.delete(sessionId);
      return false;
    }
    return true;
  }
  async function retainedDiskSnapshot(sessionId, request, contentEpoch, httpReason) {
    const binding = `${sessionId}:native-disk:${contentEpoch}`;
    diskCache.setContentOptin(sessionId, contentOptins.has(sessionId));
    const disk = await diskCache.snapshot(sessionId, { binding });
    if (snapshotReads.get(sessionId) !== request || (contentEpochs.get(sessionId) || 0) !== contentEpoch) return null;
    if (disk?.source_available !== true || disk.session_id !== sessionId || disk.native_platform_kind !== 'cowork_remote'
      || disk.lifecycle_available !== false || disk.native_state !== 'unknown'
      || diskCache.availability(sessionId, { binding }).source_available !== true) return null;
    // The native app's typed remote Cowork cache establishes this supported
    // route. It does not state a vendor environment enum, title, current account
    // or active execution. Keep those missing fields absent.
    diskBindings.set(sessionId, binding); retainedSources.delete(sessionId); axSources.delete(sessionId);
    while (diskBindings.size > 100) {
      const oldest = diskBindings.keys().next().value;
      diskBindings.delete(oldest); contentHistories.delete(oldest); levelsBySession.delete(oldest);
    }
    const levels = diskCache.stats(sessionId, { binding });
    levelsBySession.delete(sessionId);
    if (Array.isArray(levels) && levels.length) levelsBySession.set(sessionId, Object.freeze(levels));
    const retained = contentOptins.has(sessionId) ? diskCache.history(sessionId, { binding }) : null;
    contentHistories.delete(sessionId);
    if (retained) contentHistories.set(sessionId, { ...retained,
      // Only this labelled history view exposes its own terminal state to the
      // existing content reducer; the current snapshot below remains Unknown.
      native_state: retained.historical_native_state,
      native_state_scope: 'retained_history', lifecycle_available: false,
      source_freshness: 'retained_readable_native_tree', content_optin: true });
    return { ...unknown(sessionId, httpReason), kind: 'ide_agent', provider: 'claude_cowork', source: 'local',
      surface: 'desktop', execution_mode: 'cloud', source_available: true, metadata_available: true,
      history_available: !!retained, lifecycle_available: false, native_state: 'unknown',
      source_scope: 'retained_native_app_indexeddb', source_kind: disk.source_kind,
      native_platform_kind: disk.native_platform_kind, classification_source: 'native_app_cowork_remote_tree',
      source_freshness: 'retained_readable_native_tree', source_error: '', http_source_error: httpReason,
      native_history_turn_id: disk.native_turn_id, native_history_sequence: disk.native_history_head_sequence,
      ...titleFields(sessionId), ...(disk.native_statement_model ? { model: disk.native_statement_model } : {}) };
  }
  async function read(name, header) {
    const file = path.join(root, name), before = await fs.promises.lstat(file);
    if (!before.isFile() || before.isSymbolicLink()) fail('native_cache_not_regular');
    if (before.size > MAX_BYTES) fail('cache_size_bound');
    const b = await fs.promises.readFile(file), after = await fs.promises.lstat(file);
    if (!after.isFile() || after.isSymbolicLink() || before.dev !== after.dev || before.ino !== after.ino
      || before.size !== after.size || before.mtimeMs !== after.mtimeMs || b.length !== before.size) fail('cache_changed_during_read');
    let body;
    try { body = decodeBody(b, header); }
    catch (e) { if (e.message === 'cache_key_changed') catalog.delete(name); throw e; }
    return { ...body, text: body.decoded.toString('utf8'), receipt: { file: name, request_url: header.url,
      source_sha256: sha(b), mtime: after.mtime.toISOString(), size: b.length, sealed: body.sealed,
      compression: body.compression, body_start: body.body_start, body_end: body.body_end,
      decoded_prefix_end: body.decoded_prefix_end }, signature: JSON.stringify([after.dev, after.ino, after.size, after.mtimeMs]),
      title_signature: before.ctimeMs === after.ctimeMs
        ? JSON.stringify([after.dev, after.ino, after.size, after.mtimeMs, after.ctimeMs]) : null };
  }
  async function classified(sessionId) {
    const matches = [...catalog].filter(([, h]) => h?.type === 'watch' || h?.session_id === sessionId && h.type === 'metadata');
    if (!matches.length) fail('native_metadata_missing');
    const found = [];
    for (const [name, header] of matches) {
      if (header.type === 'watch') {
        let cached = watchRecords.get(name);
        if (!cached || !cached.signature || cached.signature !== signature(name) || cached.title_signature !== titleSignature(name)) {
          const value = await read(name, header), rows = [];
          const frames = value.text.replace(/\r\n/g, '\n').split('\n\n');
          const tail = frames.pop(); if (tail.trim()) { watchRecords.delete(name); continue; }
          if (frames.length > 20000) fail('native_watch_frame_bound');
          for (let ordinal = 0; ordinal < frames.length; ordinal++) {
            const frame = frames[ordinal]; if (frame.length > 1024 * 1024) fail('native_watch_frame_bound');
            const data = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).join('\n');
            if (!data) continue;
            const row = JSON.parse(data), native = row?.response_shape || row;
            if (!SESSION.test(native?.id || '')) continue;
            const m = metadata(row, native.id);
            rows.push({ session_id: native.id, meta: native.removed ? null : m,
              receipt: { ...value.receipt, native_frame_ordinal: ordinal }, signature: value.signature,
              title_signature: value.title_signature, title_qualified: !native.removed && titleStatement(row, native.id),
              title_owner_qualified: titleOwner(row, native.id),
              levels: m ? metadataLevels(row, native.id) : null });
            if (rows.length > MAX_EVENTS) fail('native_watch_row_bound');
          }
          cached = { signature: value.signature, title_signature: value.title_signature, rows }; watchRecords.set(name, cached);
          while (watchRecords.size > 500) watchRecords.delete(watchRecords.keys().next().value);
        }
        found.push(...cached.rows.filter(row => row.session_id === sessionId));
      } else {
        const value = await read(name, header);
        const json = JSON.parse(value.text), m = metadata(json, sessionId);
        if (!m) fail('native_cowork_classification_missing');
        found.push({ meta: m, receipt: value.receipt, signature: value.signature,
          title_signature: value.title_signature, title_qualified: titleStatement(json, sessionId),
          title_owner_qualified: titleOwner(json, sessionId), levels: metadataLevels(json, sessionId) });
      }
    }
    const selected = found.sort((a, b) => b.receipt.mtime.localeCompare(a.receipt.mtime)
      || (b.receipt.native_frame_ordinal || 0) - (a.receipt.native_frame_ordinal || 0))[0];
    if (!selected?.meta) fail(selected ? 'native_cowork_classification_missing' : 'native_metadata_missing');
    selected.title_conflict = found.some(value => value.meta && (value.title_owner_qualified !== true
      || value.meta.updated_at === selected.meta.updated_at && value.meta.title !== selected.meta.title));
    return selected;
  }
  function retainedSnapshot(sessionId, meta, sources, reason, reduced = null) {
    return { ...meta, ...titleFields(sessionId), session_id: sessionId, source_available: true, metadata_available: true,
      history_available: !!reduced, lifecycle_available: false, native_state: 'unknown',
      generating: false, needs_input: false, done: false, completion_signal: false, cancel_signal: false,
      source_error: reason, lifecycle_source_error: reason, source_scope: 'retained_native_cache',
      source_freshness: 'retained_cache_readable', sources,
      ...(reduced ? { native_history_turn_id: reduced.native_turn_id, native_history_sequence: reduced.native_sequence } : {}) };
  }
  async function snapshotRead(sessionId, request) {
    if (typeof sessionId !== 'string' || !SESSION.test(sessionId)) return unknown('', 'invalid_cloud_session_id');
    const contentEpoch = contentEpochs.get(sessionId) || 0;
    titleSources.delete(sessionId);
    diskBindings.delete(sessionId);
    // No stale positive body survives an early source-loss/continuity return.
    contentHistories.delete(sessionId);
    levelsBySession.delete(sessionId);
    retainedSources.delete(sessionId);
    axSources.delete(sessionId);
    try {
      await refresh();
      if (snapshotReads.get(sessionId) !== request) return unknown(sessionId, 'native_read_superseded');
      const classifiedSource = await classified(sessionId);
      if (snapshotReads.get(sessionId) !== request) return unknown(sessionId, 'native_read_superseded');
      const { meta, receipt, levels: metaLevels } = classifiedSource;
      rememberTitle(sessionId, classifiedSource);
      diskBindings.delete(sessionId);
      const metadataOnly = reason => retainedSnapshot(sessionId, meta, [receipt], reason);
      const files = [...catalog].filter(([, h]) => h?.session_id === sessionId && h.type !== 'metadata');
      // The native metadata is a dated session statement, not a fresh query or execution clock.
      keepLevels(sessionId, metaLevels, []); retainSources(sessionId, [classifiedSource]);
      if (!files.length) return retainedSnapshot(sessionId, meta, [receipt], 'native_events_missing');
      if (files.length > 100) return metadataOnly('native_source_count_bound');
      const bySequence = new Map(), byId = new Map(), sources = [receipt];
      const sourceValues = [classifiedSource];
      const activeStreams = [];
      const streamAnchors = new Set();
      let incomplete = false, completeHistory = false;
      for (const [name, header] of files) {
        const value = await read(name, header), parsed = parseEvents(value.text, header.type, sessionId, contentOptins.has(sessionId));
        if (snapshotReads.get(sessionId) !== request) return unknown(sessionId, 'native_read_superseded');
        incomplete ||= parsed.incomplete;
        completeHistory ||= value.sealed && parsed.historyComplete;
        sources.push(value.receipt);
        sourceValues.push(value);
        // Chromium can keep a sealed historical cache file descriptor open.
        // Only an unfinished SSE entry can establish an active observer.
        if (header.type === 'stream' && !value.sealed) activeStreams.push(path.join(root, name));
        if (header.type === 'stream') for (const record of parsed.records) if (record.query_anchor) streamAnchors.add(record.event_id);
        for (const record of parsed.records) {
          const old = bySequence.get(record.sequence);
          if ((old && old.fingerprint !== record.fingerprint)
            || (byId.has(record.event_id) && byId.get(record.event_id) !== record.sequence)) fail('native_event_conflict');
          bySequence.set(record.sequence, record); byId.set(record.event_id, record.sequence);
        }
      }
      let ordered = [...bySequence.values()].sort((a, b) => BigInt(a.sequence) < BigInt(b.sequence) ? -1 : 1);
      if (!ordered.length) return metadataOnly('native_events_missing');
      if (ordered.length > MAX_EVENTS) return unknown(sessionId, 'native_event_window_bound', meta);
      const previous = seenSessions.get(sessionId);
      if (previous && BigInt(ordered.at(-1).sequence) < BigInt(previous.head)) return metadataOnly('native_source_regressed');
      for (const record of ordered) {
        const prior = previous?.events.get(record.sequence);
        if (prior && prior !== record.fingerprint) return unknown(sessionId, 'native_event_conflict', meta);
      }
      // A retained suffix may begin during queued work. Without the native
      // beginning, unseen parent/child tools cannot be declared finished.
      let historyScope = 'complete_history';
      if (!['0', '1'].includes(ordered[0].sequence)) {
        const window = sourceValues.some(value => value.receipt.request_url.includes('/events/stream'))
          && owningTurnWindow(ordered, sessionId);
        if (!window || !streamAnchors.has(window.records[0].event_id)) return metadataOnly('native_history_start_missing');
        ordered = window.records; historyScope = 'owning_turn_stream';
      }
      for (let i = 1; i < ordered.length; i++) {
        if (BigInt(ordered[i].sequence) !== BigInt(ordered[i - 1].sequence) + 1n) return metadataOnly('native_sequence_gap');
      }
      if (incomplete) return metadataOnly('native_frame_incomplete');
      const lifecycleAvailable = activeStreams.length > 0 && await isSourceOpen(activeStreams);
      if (snapshotReads.get(sessionId) !== request) return unknown(sessionId, 'native_read_superseded');
      if (!lifecycleAvailable && !completeHistory && historyScope !== 'owning_turn_stream') return retainedSnapshot(sessionId, meta, [receipt], 'native_history_incomplete');
      const events = ordered.map(r => r.event).filter(Boolean);
      const reduced = holdPendingChildren(reduceCoworkEvents(events), events, holdPolicy);
      seenSessions.set(sessionId, { head: ordered.at(-1).sequence,
        events: new Map(ordered.map(r => [r.sequence, r.fingerprint])) });
      if (seenSessions.size > 100) seenSessions.delete(seenSessions.keys().next().value);
      keepLevels(sessionId, metaLevels, ordered);
      retainSources(sessionId, sourceValues);
      // A source snapshot is published only after continuity, CRC/fingerprint,
      // native opener and exact desktop-cloud classification checks all pass.
      // Consent is rechecked after async reads, so revocation cannot publish a
      // late body. No AX fallback supplies body content.
      if (contentOptins.has(sessionId) && (contentEpochs.get(sessionId) || 0) === contentEpoch) {
        const content = Object.fromEntries(boundedCoworkContent(ordered.filter(r => r.content).map(r => [r.event_id, r.content])));
        contentHistories.set(sessionId, { session_id: sessionId, events, ...reduced,
          source_available: true, metadata_available: true, lifecycle_available: lifecycleAvailable,
          native_state_scope: lifecycleAvailable ? 'open_native_stream' : 'retained_history',
          native_history_scope: historyScope, native_history_complete: historyScope === 'complete_history',
          source_freshness: lifecycleAvailable ? 'native_stream_open' : 'retained_cache_readable',
          source_integrity: sources, content_optin: true, content });
        while (contentHistories.size > 100) contentHistories.delete(contentHistories.keys().next().value);
      } else contentHistories.delete(sessionId);
      if (!lifecycleAvailable) return retainedSnapshot(sessionId, meta, sources, 'native_source_not_open', reduced);
      return { ...meta, ...titleFields(sessionId), ...reduced, session_id: sessionId, surface: 'desktop', source_available: true, metadata_available: true,
        history_available: true, lifecycle_available: true, source_error: '',
        sources, native_raw_sequence: ordered.at(-1).sequence, raw_event_count: ordered.length, events };
    } catch (e) {
      if (snapshotReads.get(sessionId) !== request) return unknown(sessionId, 'native_read_superseded');
      contentHistories.delete(sessionId);
      levelsBySession.delete(sessionId); retainedSources.delete(sessionId);
      const reason = /^[a-z_]+$/.test(e.message) ? e.message : e.code === 'ENOENT' ? 'native_cache_missing' : 'native_cache_unreadable';
      if (['native_metadata_missing', 'native_cache_missing'].includes(reason)) {
        try {
          const disk = await retainedDiskSnapshot(sessionId, request, contentEpoch, reason);
          if (disk) return disk;
          if (snapshotReads.get(sessionId) !== request || (contentEpochs.get(sessionId) || 0) !== contentEpoch)
            return unknown(sessionId, 'native_read_superseded');
          const ax = await axSnapshot(sessionId);
          if (snapshotReads.get(sessionId) !== request
            || (contentEpochs.get(sessionId) || 0) !== contentEpoch) return unknown(sessionId, 'native_read_superseded');
          if (ax?.source_available === true && ax.session_id === sessionId
            && ax.execution_mode === 'cloud' && ax.environment_kind === 'anthropic_cloud') {
            keepAxLevels(sessionId, ax.model);
            axSources.set(sessionId, Date.now());
            return ax;
          }
          // A different/no current Claude task is not a new failure mode for this requested cse;
          // preserve the cache reason so unrelated foreground state cannot rewrite its diagnosis.
          return unknown(sessionId, reason);
        } catch { return unknown(sessionId, 'native_ax_unavailable'); }
      }
      return unknown(sessionId, reason);
    }
  }
  // Share one in-flight validated read for an exact session/consent generation.
  // Repeated UI/feed polls cannot fan out concurrent cache scans. Completed
  // reads are not time-cached: changed/evicted native entries must be rechecked.
  function snapshot(sessionId) {
    if (typeof sessionId !== 'string' || !SESSION.test(sessionId)) return Promise.resolve(unknown('', 'invalid_cloud_session_id'));
    const epoch = contentEpochs.get(sessionId) || 0, existing = snapshotReads.get(sessionId);
    if (existing && existing.epoch === epoch) return existing.promise;
    const entry = { epoch };
    snapshotReads.set(sessionId, entry);
    entry.promise = snapshotRead(sessionId, entry).finally(() => { if (snapshotReads.get(sessionId) === entry) snapshotReads.delete(sessionId); });
    return entry.promise;
  }
  function setContentOptin(sessionId, enabled) {
    if (!SESSION.test(sessionId || '')) return false;
    const changed = contentOptins.has(sessionId) !== (enabled === true);
    if (changed) { contentEpochs.set(sessionId, (contentEpochs.get(sessionId) || 0) + 1); diskBindings.delete(sessionId); }
    if (enabled === true) contentOptins.add(sessionId);
    else { contentOptins.delete(sessionId); contentHistories.delete(sessionId); }
    diskCache.setContentOptin(sessionId, enabled === true);
    while (contentOptins.size > 100) { const oldest = contentOptins.values().next().value; contentOptins.delete(oldest); contentHistories.delete(oldest); contentEpochs.delete(oldest); }
    while (contentEpochs.size > 200) contentEpochs.delete(contentEpochs.keys().next().value);
    return true;
  }
  function history(sessionId) { return contentOptins.has(sessionId) && sourceReadable(sessionId) ? contentHistories.get(sessionId) || null : null; }
  // Replace a session's level list only when what it states changed, so a reader can memoize on the
  // array. Only a fully read, gap-free session updates it; a failed read keeps the last statements.
  function keepLevels(sessionId, metaLevels, ordered) {
    let metadataRecord = metaLevels, records = ordered;
    if (ordered.length) {
      const current = reduceCoworkEvents(ordered.map(record => record.event).filter(Boolean));
      if (/^\d+$/.test(current.native_turn_sequence || '')) {
        records = ordered.filter(record => BigInt(record.sequence) >= BigInt(current.native_turn_sequence));
        records = records.filter(record => {
          const p = record.event?.payload;
          return !p?.user_message_uuid || p.user_message_uuid === current.native_turn_id;
        });
        // A newly known query cannot borrow the previous session snapshot's token meter.
        // Native metadata without an SDK query remains an explicitly dated CSE statement.
        const ownUsage = records.some(record => record.levels?.main === true && record.levels.type === 'assistant'
          && record.event?.payload?.user_message_uuid === current.native_turn_id && record.levels.stats?.usage);
        if (!ownUsage && metadataRecord) {
          metadataRecord = { ...metadataRecord };
          delete metadataRecord.context_used_tokens; delete metadataRecord.context_window_tokens;
        }
      }
    }
    const next = [...(metadataRecord ? [metadataRecord] : []), ...records.map(r => r.levels).filter(Boolean)];
    const previous = levelsBySession.get(sessionId);
    if (previous && JSON.stringify(previous) === JSON.stringify(next)) return;
    levelsBySession.delete(sessionId);
    if (next.length) levelsBySession.set(sessionId, Object.freeze(next));
    while (levelsBySession.size > 100) levelsBySession.delete(levelsBySession.keys().next().value);
  }
  // The accessibility fallback states no events, only the pill ("Haiku 4.5 Extended"): split it the
  // way the Claude in Chrome chip is split, so the card reads "Haiku 4.5 · extended". The snapshot's
  // own `model` stays the pill as read (link-time identity checks compare it verbatim).
  function keepAxLevels(sessionId, label) {
    const pill = splitCicModelChip(typeof label === 'string' ? label : '');
    if (!pill.model && !pill.effort) return;
    const record = Object.freeze({ kind: 'ui_readback', ...(pill.model ? { model: pill.model } : {}),
      ...(pill.effort ? { effort: pill.effort } : {}) });
    const previous = levelsBySession.get(sessionId);
    if (previous && previous.length === 1 && JSON.stringify(previous[0]) === JSON.stringify(record)) return;
    levelsBySession.delete(sessionId);
    levelsBySession.set(sessionId, Object.freeze([record]));
    while (levelsBySession.size > 100) levelsBySession.delete(levelsBySession.keys().next().value);
  }
  /** The session's level records (U10/U11), synchronously, from the last full read; null before one. */
  function stats(sessionId) {
    return sourceReadable(sessionId) ? levelsBySession.get(sessionId) || null : null;
  }
  // Metadata has no body consent requirement. It still needs the exact current
  // disk lease on every serve; no saved query/header can survive source loss.
  function nativeQueryMetadata(sessionId, { expectedQueryId = '' } = {}) {
    if (!sourceReadable(sessionId)) return null;
    const binding = diskBindings.get(sessionId);
    return binding ? diskCache.queryMetadata?.(sessionId, { binding, expectedQueryId }) || null : null;
  }
  async function discover() {
    try { await refresh(); } catch { return []; }
    // Populate typed metadata only; never retain SDK/user messages from the shared watch.
    try { await classified('cse_discovery_probe'); } catch { /* A probe has no native candidate. */ }
    const ids = [...new Set([...catalog.values()].filter(h => h?.type === 'metadata').map(h => h.session_id)
      .concat([...watchRecords.values()].flatMap(value => value.rows.filter(row => row.meta).map(row => row.session_id))))];
    const found = [];
    for (const sessionId of ids) {
      try {
        const { meta, receipt } = await classified(sessionId);
        found.push({ ...meta, ...(await snapshot(sessionId)), ...titleFields(sessionId), mtime_ms: Date.parse(receipt.mtime) });
      }
      catch { /* Shared Code endpoints and unreadable cache entries are not Cowork discovery. */ }
    }
    return found.sort((a, b) => b.mtime_ms - a.mtime_ms).slice(0, 100);
  }
  return { discover, snapshot, stats, nativeQueryMetadata, nativeTitle, setContentOptin, history,
    contentConsent: sessionId => ({ allowed: contentOptins.has(sessionId), epoch: contentEpochs.get(sessionId) || 0 }),
    revokeContent: () => { for (const id of [...contentOptins]) setContentOptin(id, false); },
    hasContent: sessionId => !!history(sessionId) && Object.keys(history(sessionId).content).length > 0 };
}

module.exports = { createClaudeCloudCoworkTracker, metadataLevels, holdPendingChildren, HOLD_POLICY };
