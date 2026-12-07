"use strict";

// Read-only Claude Desktop Code metadata/history from the app's native HTTP cache.
// This is separate from CLI bridge /v1/sessions and Cowork remote_cowork records.
// Native cse IDs are preserved exactly. A frontend session_ ID is joined by an
// exact native client-user envelope, never by repository, title or ID suffix.
const zlib = require('zlib');
const crypto = require('crypto');

const HEADER = Buffer.from('305c72a71b6dfbfc', 'hex');
const EOF = Buffer.from('d8410d97456ffaf4', 'hex');
const ID = /^cse_[A-Za-z0-9]{1,160}$/;
const FRONTEND = /^session_[A-Za-z0-9]{1,160}$/;
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const fail = reason => { throw new Error(reason); };

const WATCH_TRANSPORT_VALUES = Object.freeze({
  include_trigger_sessions: ['true'],
  channels_changed: ['true'],
  client_visibility: ['visible', 'hidden'],
  client_focus: ['unfocused', 'focused'],
  omit_bound_device: ['true'],
});
function requestKey(key) {
  if (!key.toString('utf8').startsWith('1/0/')) return null;
  const rawUrl = key.toString('utf8').slice(4);
  let url; try { url = new URL(rawUrl); } catch { return null; }
  if (url.origin !== 'https://claude.ai' || url.username || url.password || url.hash) return null;
  if (url.pathname === '/v1/code/sessions/watch') {
    const keys = [...url.searchParams.keys()], keepalive = url.searchParams.has('keepalive_tolerance_seconds');
    const extended = keys.some(k => Object.hasOwn(WATCH_TRANSPORT_VALUES, k));
    if (keys.some(k => !['resume_token', 'from_sequence_num', 'exclude_tags', 'keepalive_tolerance_seconds'].includes(k)
      && !Object.hasOwn(WATCH_TRANSPORT_VALUES, k))) return null;
    if (extended) {
      const terms = new Set(rawUrl.slice(rawUrl.indexOf('?') + 1).split('&'));
      if (!keepalive || keys.some(name => Object.hasOwn(WATCH_TRANSPORT_VALUES, name)
        && !WATCH_TRANSPORT_VALUES[name].some(value => terms.has(name + '=' + value)))) return null;
    }
    // Measured native watch transport hint only; no source or owner authority.
    if (keepalive && (new Set(keys).size !== keys.length || url.searchParams.get('keepalive_tolerance_seconds') !== '135'
      || /[\u0000-\u0020\u007f]/.test(rawUrl)
      || !/(?:^\?|&)keepalive_tolerance_seconds=135(?:&|$)/.test(rawUrl.slice(rawUrl.indexOf('?'))))) return null;
    if (url.searchParams.has('exclude_tags') && url.searchParams.get('exclude_tags') !== '-') return null;
    return { type: 'watch', session_id: '', url: url.href };
  }
  const m = /^\/v1\/code\/sessions\/(cse_[A-Za-z0-9]+)(\/events(?:\/stream)?)?$/.exec(url.pathname);
  if (!m || !ID.test(m[1]) || [...url.searchParams.keys()].some(k => !['limit', 'cursor', 'from_sequence_num'].includes(k))) return null;
  return { type: m[2] === '/events/stream' ? 'stream' : m[2] ? 'history' : 'metadata', session_id: m[1], url: url.href };
}

function decodeEntry(bytes, maxBytes = 16 * 1024 * 1024) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 80 || bytes.length > maxBytes ||
      !bytes.subarray(0, 8).equals(HEADER) || bytes.readUInt32LE(8) !== 5) fail('invalid_cache_header');
  const length = bytes.readUInt32LE(12);
  if (!length || length > 4096 || 24 + length >= bytes.length) fail('invalid_cache_key');
  const key = bytes.subarray(24, 24 + length), request = requestKey(key);
  if (!request) return null;
  if (!bytes.subarray(-24, -16).equals(EOF)) {
    // Native SSE cache files are gzip sync-flushed prefixes followed by reserved
    // zero allocation. They have no EOF/CRC yet. Admit complete framed records
    // only, with explicit weaker provenance; never infer current lifecycle.
    if (!['stream', 'watch'].includes(request.type)) fail('cache_unsealed');
    let tail = bytes.length; while (tail > 24 + length && bytes[tail - 1] === 0) tail--;
    const raw = bytes.subarray(24 + length, tail);
    if (raw.length < 14 || raw[0] !== 31 || raw[1] !== 139 || raw[2] !== 8 || raw[3] !== 0 ||
        !raw.subarray(-4).equals(Buffer.from('0000ffff', 'hex'))) fail('cache_stream_boundary');
    const body = zlib.gunzipSync(raw, { maxOutputLength: maxBytes, finishFlush: zlib.constants.Z_SYNC_FLUSH });
    if (!body.toString('utf8').endsWith('\n\n')) fail('native_stream_frame_incomplete');
    return { ...request, text: body.toString('utf8'), source_sha256: hash(bytes), decoded_sha256: hash(body),
      source_integrity: 'unsealed_stream_prefix' };
  }
  const flags = bytes.readUInt32LE(bytes.length - 16), streamSize = bytes.readUInt32LE(bytes.length - 8);
  if ((flags & 3) !== 3) fail('cache_integrity_unavailable');
  const end = bytes.length - 24 - 32 - streamSize - 24;
  if (end < 24 + length || !bytes.subarray(end, end + 8).equals(EOF)) fail('cache_footer_bounds');
  if (!bytes.subarray(bytes.length - 56, bytes.length - 24).equals(crypto.createHash('sha256').update(key).digest())) fail('cache_key_hash');
  const raw = bytes.subarray(24 + length, end);
  if (typeof zlib.crc32 !== 'function') fail('cache_runtime_unsupported');
  if (!(bytes.readUInt32LE(end + 8) & 1) || zlib.crc32(raw) !== bytes.readUInt32LE(end + 12)) fail('cache_body_crc');
  let body = raw;
  if (raw.subarray(0, 4).equals(Buffer.from('28b52ffd', 'hex'))) {
    if (typeof zlib.zstdDecompressSync !== 'function') fail('cache_zstd_unavailable');
    body = zlib.zstdDecompressSync(raw, { maxOutputLength: maxBytes });
  } else if (raw[0] === 31 && raw[1] === 139) body = zlib.gunzipSync(raw, { maxOutputLength: maxBytes });
  if (body.length > maxBytes) fail('cache_decoded_bound');
  return { ...request, text: body.toString('utf8'), source_sha256: hash(bytes), decoded_sha256: hash(body), source_integrity: 'sealed_crc_sha256' };
}



function streamFrames(value, maxEvents, controlSuffix = false) {
  const frames = value.text.replace(/\r\n/g, '\n').split('\n\n');
  if (frames.pop().trim()) fail('native_stream_frame_incomplete');
  const rows = [], advisory = [];let connectionStatus='unknown',connectionKey=null;
  for (const [frameIndex,frame] of frames.entries()) {
    if (frame.length > 1024 * 1024) fail('cache_frame_bound');
    const lines = frame.split('\n');
    const event=lines.find(l => l.startsWith('event:'))?.slice(6).trim();
    if(event==='session_update'){
      let value;try{value=JSON.parse(lines.filter(l=>l.startsWith('data:')).map(l=>l.slice(5).trimStart()).join('\n'));}catch{connectionStatus='unknown';connectionKey=hash(frame);continue;}
      if(value&&Object.hasOwn(value,'connection_status')){connectionStatus=Object.keys(value).length===1&&['connected','disconnected'].includes(value.connection_status)?value.connection_status:'unknown';
        connectionKey=hash(JSON.stringify([frameIndex,value]));}continue;
    }
    if (event !== 'client_event') {
      if(controlSuffix&&event==='ephemeral_event'){
        const data=JSON.parse(lines.filter(l=>l.startsWith('data:')).map(l=>l.slice(5).trimStart()).join('\n'));
        advisory.push(data);
        if(advisory.length>maxEvents)fail('cache_stream_event_bound');
        continue;
      }
      if (controlSuffix && event && !['delivery_update', 'heartbeat'].includes(event)) fail('code325_retained_stream_frame');
      continue;
    }
    const row = JSON.parse(lines.filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n'));
    rows.push(row); if (rows.length > maxEvents) fail('cache_stream_event_bound');
  }
  return { rows, advisory, connectionStatus, connectionKey };
}

function streamRows(value, maxEvents) {
  const { rows, connectionStatus, connectionKey } = streamFrames(value, maxEvents);
  const queries = rows.filter(r => r.source === 'client' && r.payload?.type === 'user');
  const aliases = [...new Set(queries.map(r => r.payload.session_id))];
  if (aliases.length !== 1 || !(FRONTEND.test(aliases[0] || '') || aliases[0] === value.session_id)) fail('native_stream_alias_missing_or_conflicting');
  const query = queries.at(-1), index = rows.indexOf(query);
  return { rows: rows.slice(index), allRows:rows,connectionStatus,connectionKey,frontendId: aliases[0], startSequence: String(query.sequence_num) };
}

module.exports = { requestKey, decodeEntry, streamFrames, streamRows };
