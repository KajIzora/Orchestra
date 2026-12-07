'use strict';

// Claude's installed first-party IndexedDB retained-message cache. This reader
// opens no database, executes no native app, and performs no network request.
// Only the observed plain Blink21/V8-16 value subset is accepted. It does not
// rewrite a wire header or delegate an unsupported version to another decoder.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { types } = require('node:util');
const { structuralEvent, statsEnvelope } = require('./browser_cowork');
const { projectCoworkContent, cleanCoworkContentRecord, boundedCoworkContent } = require('./cowork_content_feed');
const SESSION = /^cse_[A-Za-z0-9]{1,160}$/;
const ID = /^[A-Za-z0-9_.:-]{1,200}$/;
const LIMITS = Object.freeze({ fileBytes: 16 * 1024 * 1024, totalBytes: 32 * 1024 * 1024,
  files: 1000, values: 100000, valueBytes: 2 * 1024 * 1024, stringBytes: 1024 * 1024,
  objects: 50000, properties: 100000, depth: 100, events: 5000, leaseMs: 75000 });
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const fail = reason => { throw new Error(reason); };
function varint(b, at, max = Number.MAX_SAFE_INTEGER) {
  let n = 0, factor = 1, i = at;
  while (i < b.length && i - at < 8) {
    const v = b[i++]; n += (v & 127) * factor;
    if (!Number.isSafeInteger(n) || n > max) fail('native_varint_bound');
    if (!(v & 128)) { if (i - at > 1 && v === 0) fail('native_varint_noncanonical'); return [n, i]; }
    factor *= 128;
  }
  fail('native_varint_partial');
}
const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, i) => {
  let crc = i; for (let n = 0; n < 8; n++) crc = (crc >>> 1) ^ (crc & 1 ? 0x82f63b78 : 0); return crc >>> 0;
});
function crc32c(b) { let n = 0xffffffff; for (const v of b) n = (n >>> 8) ^ CRC_TABLE[(n ^ v) & 255]; return (n ^ 0xffffffff) >>> 0; }
function maskedCrc(b) { const n = crc32c(b); return (((n >>> 15) | (n << 17)) + 0xa282ead8) >>> 0; }
function snappy(b, max = LIMITS.valueBytes) {
  let [size, at] = varint(b, 0, max), cursor = 0;
  const out = Buffer.alloc(size);
  while (cursor < size) {
    if (at >= b.length) fail('native_snappy_partial');
    const tag = b[at++], type = tag & 3; let length, offset;
    if (!type) {
      let n = tag >>> 2;
      if (n < 60) length = n + 1;
      else { const bytes = n - 59; n = 0; if (at + bytes > b.length) fail('native_snappy_partial');
        for (let i = 0; i < bytes; i++) n += b[at++] * 2 ** (8 * i); length = n + 1; }
      if (cursor + length > size || at + length > b.length) fail('native_snappy_literal_bound');
      b.copy(out, cursor, at, at + length); at += length; cursor += length;
    } else {
      if (type === 1) { if (at >= b.length) fail('native_snappy_partial'); length = 4 + ((tag >>> 2) & 7); offset = ((tag & 224) << 3) | b[at++]; }
      else if (type === 2) { if (at + 2 > b.length) fail('native_snappy_partial'); length = 1 + (tag >>> 2); offset = b.readUInt16LE(at); at += 2; }
      else { if (at + 4 > b.length) fail('native_snappy_partial'); length = 1 + (tag >>> 2); offset = b.readUInt32LE(at); at += 4; }
      if (!offset || offset > cursor || cursor + length > size) fail('native_snappy_copy_bound');
      for (let i = 0; i < length; i++) out[cursor + i] = out[cursor - offset + i]; cursor += length;
    }
  }
  if (at !== b.length) fail('native_snappy_trailing');
  return out;
}

// A caller may select a smaller/fixed source-specific bound. Shared readers
// retain the default2MiB; no native value may raise the existing file ceiling.
function valueDecodeBound(valueBytes) {
  if (!Number.isSafeInteger(valueBytes) || valueBytes <= 0 || valueBytes > LIMITS.fileBytes) fail('native_value_decoder_bound');
  return valueBytes;
}
function decodeWire16(b, valueBytes = LIMITS.valueBytes) {
  valueDecodeBound(valueBytes);
  if (!Buffer.isBuffer(b) || b.length > valueBytes || b[0] !== 255 || b[1] !== 16) fail('native_wire_version');
  let at = 2, properties = 0;
  const objects = [], active = new Set();
  const uint = max => { let n; [n, at] = varint(b, at, max); return n; };
  const peek = () => { while (at < b.length && b[at] === 0) at++; return b[at]; };
  const register = value => { if (objects.length >= LIMITS.objects) fail('native_wire_object_bound'); objects.push(value); active.add(value); return value; };
  function value(depth = 0) {
    if (depth > LIMITS.depth || at >= b.length) fail('native_wire_depth_or_partial');
    const tag = peek(); at++;
    if (tag === 95) return undefined;
    if (tag === 48) return null;
    if (tag === 84) return true;
    if (tag === 70) return false;
    if (tag === 73) { const n = uint(0xffffffff); return (n >>> 1) ^ -(n & 1); }
    if (tag === 85) return uint(0xffffffff);
    if (tag === 78) { if (at + 8 > b.length) fail('native_wire_partial'); const n = b.readDoubleLE(at); at += 8; if (!Number.isFinite(n)) fail('native_wire_nonfinite'); return n; }
    if ([34, 83, 99].includes(tag)) {
      const n = uint(LIMITS.stringBytes); if (at + n > b.length || tag === 99 && n % 2) fail('native_wire_string_bound');
      const bytes = b.subarray(at, at + n); at += n;
      if (tag === 34) return bytes.toString('latin1');
      if (tag === 99) return bytes.toString('utf16le');
      try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { fail('native_wire_utf8'); }
    }
    if (tag === 94) { const id = uint(LIMITS.objects); if (id >= objects.length || active.has(objects[id])) fail('native_wire_reference'); return objects[id]; }
    if (tag === 111) {
      const o = register(Object.create(null)); let count = 0;
      while (peek() !== 123) {
        const key = value(depth + 1); if (typeof key !== 'string' && !Number.isInteger(key)) fail('native_wire_key');
        if (Object.hasOwn(o, key) || ++properties > LIMITS.properties) fail('native_wire_properties');
        o[key] = value(depth + 1); count++;
      }
      at++; if (uint(LIMITS.properties) !== count) fail('native_wire_property_count'); active.delete(o); return o;
    }
    if (tag === 65 || tag === 97) {
      const n = uint(LIMITS.properties), a = register([]); a.length = n; let count = 0;
      if (tag === 65) for (let i = 0; i < n; i++) { if (++properties > LIMITS.properties) fail('native_wire_properties'); a[i] = value(depth + 1); }
      const end = tag === 65 ? 36 : 64;
      while (peek() !== end) {
        const key = value(depth + 1);
        // The JSON-like native cache has no custom array properties. Sparse
        // arrays can only state their existing integer indices exactly once.
        if (tag === 65 || !Number.isInteger(key) || key < 0 || key >= n || Object.hasOwn(a, key)) fail('native_wire_array_key');
        if (++properties > LIMITS.properties) fail('native_wire_properties'); a[key] = value(depth + 1); count++;
      }
      at++; if (uint(LIMITS.properties) !== count || uint(LIMITS.properties) !== n) fail('native_wire_array_count');
      active.delete(a); return a;
    }
    // Host objects, transfers, blobs, maps, dates, errors, buffers, BigInt,
    // legacy verification tags and future extensions are not this plain ABI.
    fail('native_wire_unsupported_tag');
  }
  const result = value(); if (at !== b.length) fail('native_wire_trailing'); return result;
}
function decodeNativeValue(b, valueBytes = LIMITS.valueBytes) {
  valueDecodeBound(valueBytes);
  if (!Buffer.isBuffer(b) || b.length > valueBytes) fail('native_value_bound');
  let [recordVersion, at] = varint(b, 0); if (!recordVersion) fail('native_record_version');
  let body = b.subarray(at), compression = 'plain';
  if (body[0] === 255 && body[1] === 17) {
    if (body[2] !== 2) fail('native_value_external_or_compression');
    body = snappy(body.subarray(3), valueBytes); compression = 'snappy';
  }
  // Observed Blink21 envelope with the empty trailer-offset/size extension.
  // Nonempty trailers can hold external object references and are refused.
  if (body.length < 17 || body[0] !== 255 || body[1] !== 21 || body[2] !== 254
    || body.subarray(3, 15).some(v => v !== 0)) fail('native_blink_envelope');
  return { value: decodeWire16(body.subarray(15), valueBytes), record_version: recordVersion, compression };
}

function logRecords(b) {
  if (!Buffer.isBuffer(b) || b.length > LIMITS.fileBytes) fail('native_log_bound');
  const rows = []; let at = 0, fragments = null, firstOffset = 0;
  while (at < b.length) {
    const rest = 32768 - at % 32768;
    if (rest < 7) { if (b.subarray(at, Math.min(b.length, at + rest)).some(v => v !== 0)) fail('native_log_padding'); at += rest; continue; }
    if (at + 7 > b.length) fail('native_log_partial');
    const length = b.readUInt16LE(at + 4), type = b[at + 6];
    if (type === 0 && length === 0) { if (b.subarray(at, Math.min(b.length, at + rest)).some(v => v !== 0)) fail('native_log_padding'); at += rest; continue; }
    if (![1, 2, 3, 4].includes(type) || at + 7 + length > b.length || length + 7 > rest) fail('native_log_partial');
    const bytes = b.subarray(at + 7, at + 7 + length);
    if (maskedCrc(Buffer.concat([Buffer.from([type]), bytes])) !== b.readUInt32LE(at)) fail('native_log_crc');
    if (type === 1) { if (fragments) fail('native_log_fragment'); rows.push({ offset: at, bytes }); }
    if (type === 2) { if (fragments) fail('native_log_fragment'); fragments = [bytes]; firstOffset = at; }
    if (type === 3 || type === 4) { if (!fragments) fail('native_log_fragment'); fragments.push(bytes);
      if (type === 4) { rows.push({ offset: firstOffset, bytes: Buffer.concat(fragments) }); fragments = null; } }
    at += 7 + length;
    if (rows.length > LIMITS.values) fail('native_log_bound');
  }
  if (fragments) fail('native_log_partial');
  return rows;
}
function forEachWriteBatchEntry(bytes, visit) {
  for (const { bytes: batch, offset: recordOffset } of logRecords(bytes)) {
    if (batch.length < 12) fail('native_batch_partial');
    const sequence = batch.readBigUInt64LE(), count = batch.readUInt32LE(8);
    if (!sequence || count > LIMITS.values || sequence + BigInt(count) > (1n << 56n)) fail('native_batch_bound');
    let at = 12;
    function field() {
      let length;
      [length, at] = varint(batch, at, LIMITS.valueBytes);
      if (at + length > batch.length) fail('native_batch_partial');
      const value = batch.subarray(at, at + length);
      at += length;
      return value;
    }
    for (let i = 0; i < count; i++) {
      const type = batch[at++];
      if (type !== 0 && type !== 1) fail('native_batch_tag');
      const key = field(), value = type === 1 ? field() : Buffer.alloc(0);
      visit(key, value, sequence + BigInt(i), type, { record_offset: recordOffset, batch_sequence: sequence.toString(), entry_index: i });
    }
    if (at !== batch.length) fail('native_batch_trailing');
  }
}
function manifestState(b, comparator = 'idb_cmp1') {
  if (!['idb_cmp1', 'leveldb.BytewiseComparator'].includes(comparator)) fail('native_manifest_comparator');
  const state = { tables: new Map(), log: null, previousLog: 0, nextFile: null, sequence: null, comparator: null };
  for (const { bytes } of logRecords(b)) {
    let at = 0; const integer = () => { let n; [n, at] = varint(bytes, at); return n; };
    const slice = () => { const n = integer(); if (at + n > bytes.length) fail('native_manifest_partial'); const out = bytes.subarray(at, at + n); at += n; return out; };
    while (at < bytes.length) {
      switch (integer()) {
        case 1: { const s = slice().toString('utf8'); if (s !== comparator || state.comparator && state.comparator !== s) fail('native_manifest_comparator'); state.comparator = s; break; }
        case 2: state.log = integer(); break;
        case 3: state.nextFile = integer(); break;
        case 4: state.sequence = integer(); break;
        case 5: integer(); slice(); break;
        case 6: { const level = integer(), number = integer(); state.tables.delete(`${level}:${number}`); break; }
        case 7: { const level = integer(), number = integer(), size = integer(), smallest = Buffer.from(slice()), largest = Buffer.from(slice());
          if (level > 6 || !number || size > LIMITS.fileBytes || smallest.length < 8 || largest.length < 8) fail('native_manifest_file');
          state.tables.set(`${level}:${number}`, { number, size, smallest, largest });
          if (state.tables.size > LIMITS.files) fail('native_manifest_file_bound'); break; }
        case 9: state.previousLog = integer(); break;
        default: fail('native_manifest_tag');
      }
    }
  }
  if (!state.comparator || !state.log || !state.nextFile || state.sequence == null) fail('native_manifest_missing');
  const numbers = [...state.tables.values()].map(t => t.number);
  if (new Set(numbers).size !== numbers.length || numbers.some(n => n >= state.nextFile)
    || state.log >= state.nextFile || state.previousLog >= state.nextFile) fail('native_manifest_file');
  return state;
}
function blockEntries(b) {
  if (b.length < 8) fail('native_table_block');
  const count = b.readUInt32LE(b.length - 4), end = b.length - 4 - count * 4;
  if (!count || count > LIMITS.values || end < 0) fail('native_table_restart');
  const restarts = [];
  for (let i = 0; i < count; i++) { const n = b.readUInt32LE(end + i * 4); if (n > end || i === 0 && n !== 0 || i > 0 && n <= restarts[i - 1]) fail('native_table_restart'); restarts.push(n); }
  const rows = [], starts = new Map(); let at = 0, previous = Buffer.alloc(0);
  while (at < end) {
    const start = at; let shared, own, size;
    [shared, at] = varint(b, at); [own, at] = varint(b, at); [size, at] = varint(b, at, LIMITS.valueBytes);
    if (shared > previous.length || at + own + size > end) fail('native_table_entry');
    const key = Buffer.concat([previous.subarray(0, shared), b.subarray(at, at + own)]); at += own;
    const value = b.subarray(at, at + size); at += size; starts.set(start, shared); rows.push({ key, value }); previous = key;
    if (rows.length > LIMITS.values) fail('native_table_entry_bound');
  }
  for (const n of restarts) if (n !== end && starts.get(n) !== 0) fail('native_table_restart');
  return rows;
}
function tableEntries(b) {
  if (b.length < 48 || b.subarray(-8).toString('hex') !== '57fb808b247547db') fail('native_table_magic');
  const footer = b.subarray(-48, -8); let at = 0;
  const handle = () => { let offset, size; [offset, at] = varint(footer, at); [size, at] = varint(footer, at); return { offset, size }; };
  const meta = handle(), index = handle(); if (footer.subarray(at).some(v => v !== 0)) fail('native_table_footer');
  const block = h => {
    if (h.offset + h.size + 5 > b.length - 48 || h.size > LIMITS.fileBytes) fail('native_table_handle');
    const compressed = b.subarray(h.offset, h.offset + h.size), type = b[h.offset + h.size];
    if (maskedCrc(b.subarray(h.offset, h.offset + h.size + 1)) !== b.readUInt32LE(h.offset + h.size + 1)) fail('native_table_crc');
    if (type === 0) return compressed; if (type === 1) return snappy(compressed, LIMITS.fileBytes); fail('native_table_compression');
  };
  blockEntries(block(meta)); const pointers = blockEntries(block(index)), rows = []; let end = 0;
  for (const pointer of pointers) {
    let offset, size, n; [offset, n] = varint(pointer.value, 0); [size, n] = varint(pointer.value, n);
    if (n !== pointer.value.length || offset < end || offset + size + 5 > Math.min(meta.offset, index.offset)) fail('native_table_handle');
    rows.push(...blockEntries(block({ offset, size }))); end = offset + size + 5;
  }
  return rows;
}
function nativeStringPrimaryKey(key, { includeExternalObjects = false } = {}) {
  if (!key.length) return null;
  const lengths = [(key[0] >>> 5) + 1, ((key[0] >>> 2) & 7) + 1, (key[0] & 3) + 1]; let at = 1;
  const parts = [];
  for (const n of lengths) {
    if (at + n > key.length) return null;
    let v = 0n; for (let i = 0; i < n; i++) v += BigInt(key[at++]) << BigInt(i * 8);
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) return null; parts.push(Number(v));
  }
  if (!parts[0] || !parts[1] || (parts[2] !== 1 && !(includeExternalObjects === true && parts[2] === 3)) || key[at++] !== 1) return null;
  let length; try { [length, at] = varint(key, at); } catch { fail('native_primary_key_invalid'); }
  if (length > 500) return null;
  if (at + length * 2 !== key.length) fail('native_primary_key_invalid');
  // IndexedDB string keys store each UTF16 code unit in network byte order.
  const raw = Buffer.from(key.subarray(at)); for (let i = 0; i < raw.length; i += 2) { const v = raw[i]; raw[i] = raw[i + 1]; raw[i + 1] = v; }
  const name = raw.toString('utf16le');
  return { database: parts[0], store: parts[1], index: parts[2], name };
}
function primaryKey(key, sessionId) {
  const tuple = nativeStringPrimaryKey(key);
  if (!tuple || tuple.name !== `cowork:${sessionId}`) return null;
  const { name, ...identity } = tuple; return identity;
}

const catalogPlain = value => value && typeof value === 'object' && !Array.isArray(value) && !types.isProxy(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const catalogExact = (value, keys) => catalogPlain(value) && Reflect.ownKeys(value).length === keys.length
  && keys.every(key => { const d = Object.getOwnPropertyDescriptor(value, key); return d && Object.hasOwn(d, 'value') && d.enumerable; });
const catalogName = value => typeof value === 'string' && /^[A-Za-z0-9_.-]{1,100}$/.test(value);
const catalogOrigin = value => typeof value === 'string' && /^[A-Za-z0-9_.:@/-]{1,200}$/.test(value);
const catalogId = value => Number.isSafeInteger(value) && value > 0;
function catalogArray(value, max) {
  return Array.isArray(value) && !types.isProxy(value) && Object.getPrototypeOf(value) === Array.prototype
    && value.length > 0 && value.length <= max && Reflect.ownKeys(value).length === value.length + 1
    && Array.from({ length: value.length }, (_, i) => Object.getOwnPropertyDescriptor(value, i)).every(d => d && Object.hasOwn(d, 'value') && d.enumerable);
}
function copyNativeDatabaseBinding(value) {
  if (!catalogExact(value, ['version', 'origin', 'name', 'database_id', 'index_id', 'stores', 'catalogue_sha256']) || value.version !== 1
    || !catalogOrigin(value.origin) || !catalogName(value.name) || !catalogId(value.database_id) || value.index_id !== 1
    || !catalogArray(value.stores, 16) || typeof value.catalogue_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.catalogue_sha256)) fail('native_database_binding');
  const names = new Set(), ids = new Set(), stores = value.stores.map(store => {
    if (!catalogExact(store, ['name', 'store_id']) || !catalogName(store.name) || !catalogId(store.store_id) || names.has(store.name) || ids.has(store.store_id)) fail('native_database_binding');
    names.add(store.name); ids.add(store.store_id); return { name: store.name, store_id: store.store_id };
  });
  return { version: 1, origin: value.origin, name: value.name, database_id: value.database_id, index_id: 1, stores, catalogue_sha256: value.catalogue_sha256 };
}
function databaseSelector(value) {
  if (!catalogExact(value, ['origin', 'name', 'stores']) || !catalogOrigin(value.origin) || !catalogName(value.name)
    || !catalogArray(value.stores, 16) || value.stores.some(name => !catalogName(name)) || new Set(value.stores).size !== value.stores.length) fail('native_database_selector');
  return { origin: value.origin, name: value.name, stores: [...value.stores] };
}
function catalogPrefix(key) {
  if (!key.length) fail('native_catalogue_key');
  const widths = [(key[0] >>> 5) + 1, ((key[0] >>> 2) & 7) + 1, (key[0] & 3) + 1], parts = []; let at = 1;
  for (const width of widths) {
    if (at + width > key.length) fail('native_catalogue_key');
    let n = 0n; for (let i = 0; i < width; i++) n += BigInt(key[at++]) << BigInt(i * 8);
    if (n > BigInt(Number.MAX_SAFE_INTEGER)) fail('native_catalogue_key'); parts.push(Number(n));
  }
  return { database: parts[0], store: parts[1], index: parts[2], at };
}
function catalogInteger(bytes) {
  if (!bytes.length || bytes.length > 8 || bytes.length > 1 && bytes.at(-1) === 0) fail('native_catalogue_integer');
  let n = 0n; for (let i = 0; i < bytes.length; i++) n += BigInt(bytes[i]) << BigInt(i * 8);
  if (!n || n > BigInt(Number.MAX_SAFE_INTEGER)) fail('native_catalogue_integer'); return Number(n);
}
function catalogString(bytes, at = 0, lengthPrefixed = true) {
  let length; if (lengthPrefixed) [length, at] = varint(bytes, at, 200); else length = (bytes.length - at) / 2;
  if (!Number.isInteger(length) || length < 1 || length > 200 || at + length * 2 > bytes.length) fail('native_catalogue_string');
  const raw = Buffer.from(bytes.subarray(at, at + length * 2)); raw.swap16();
  const value = raw.toString('utf16le'); if (/[\u0000-\u001f\u007f-\u009f\ud800-\udfff]/u.test(value)) fail('native_catalogue_string');
  return [value, at + length * 2];
}
function resolveDatabaseSelection(metadata, candidates, selector, selectName) {
  const live = [...metadata.values()].filter(row => row.type === 1), databases = [];
  for (const row of live.filter(row => row.prefix.database === 0)) {
    let at = 1, origin, name; [origin, at] = catalogString(row.suffix, at); [name, at] = catalogString(row.suffix, at);
    if (at !== row.suffix.length) fail('native_catalogue_database_key');
    databases.push({ origin, name, id: catalogInteger(row.value), row });
  }
  const matches = databases.filter(db => db.origin === selector.origin && db.name === selector.name);
  if (matches.length !== 1 || databases.some(db => db !== matches[0] && db.id === matches[0]?.id)) fail('native_catalogue_database_identity');
  const database = matches[0], rows = live.filter(row => row.prefix.database === database.id), byName = new Map(), byId = new Map();
  for (const row of rows) {
    if (row.suffix[0] === 200) {
      const [name, at] = catalogString(row.suffix, 1); if (at !== row.suffix.length || byName.has(name)) fail('native_catalogue_store_identity');
      byName.set(name, { id: catalogInteger(row.value), row });
    } else {
      let at, id; [id, at] = varint(row.suffix, 1); if (!catalogId(id) || at + 1 !== row.suffix.length || row.suffix[at] > 7) fail('native_catalogue_store_schema');
      if (row.suffix[at] !== 0) continue;
      const [name, end] = catalogString(row.value, 0, false); if (end !== row.value.length || byId.has(id)) fail('native_catalogue_store_identity');
      byId.set(id, { name, row });
    }
  }
  if (byName.size !== selector.stores.length || byId.size !== selector.stores.length) fail('native_catalogue_store_schema');
  const stores = selector.stores.map(name => {
    const row = byName.get(name); if (!row || byId.get(row.id)?.name !== name) fail('native_catalogue_store_identity');
    return { name, store_id: row.id };
  });
  // Bind the catalogue authority rows, not mutable store version/key-generator
  // counters: ordinary history writes must not change the namespace receipt.
  const authority = [database.row, ...stores.flatMap(store => [byName.get(store.name).row, byId.get(store.store_id).row])];
  const proof = authority.sort((a, b) => a.key.toString('hex').localeCompare(b.key.toString('hex'))).map(row => ({
    key_sha256: row.key_sha256, value_sha256: row.value_sha256, sequence: row.sequence.toString() }));
  const binding = copyNativeDatabaseBinding({ version: 1, origin: selector.origin, name: selector.name, database_id: database.id,
    index_id: 1, stores, catalogue_sha256: sha(JSON.stringify(proof)) });
  const storeIds = new Set(stores.map(store => store.store_id)), selected = new Map();
  for (const [key, row] of candidates) {
    if (row.prefix.database !== database.id) continue;
    if (!storeIds.has(row.prefix.store)) fail('native_catalogue_store_unresolved');
    const parsed = nativeStringPrimaryKey(row.key); if (!parsed) fail('native_catalogue_primary_key');
    if (!selectName(parsed.name)) continue;
    const { name, ...tuple } = parsed; selected.set(key, { ...row, tuple, name });
  }
  return { binding, selected };
}

function signature(st) { return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':'); }
function safePath(root, name) {
  if (!/^(?:CURRENT|MANIFEST-\d+|\d+\.(?:log|ldb|sst))$/.test(name)) fail('native_filename'); return path.join(root, name);
}
async function readNativeIndexedDb(root, { name, acceptName, databaseSelection, includeExternalObjects = false, includeJournalProof = false, includeReceiptStats = false, journalPrefix } = {}) {
  const selector = databaseSelection === undefined ? null : databaseSelector(databaseSelection);
  if (selector && includeExternalObjects) fail('native_database_selector_options');
  if(typeof includeReceiptStats!=='boolean')fail('native_receipt_stats_option');
  if(journalPrefix!==undefined){
    const types=require('node:util').types;
    if(!includeJournalProof||!journalPrefix||typeof journalPrefix!=='object'||Array.isArray(journalPrefix)||types.isProxy(journalPrefix)
      ||Object.getPrototypeOf(journalPrefix)!==Object.prototype)fail('native_journal_prefix_schema');
    const fields=Object.getOwnPropertyDescriptors(journalPrefix);
    if(Reflect.ownKeys(fields).length!==2||!['name','size'].every(k=>Object.hasOwn(fields[k]||{},'value'))
      ||!/^\d{6,20}\.log$/.test(journalPrefix.name)||!Number.isSafeInteger(journalPrefix.size)
      ||journalPrefix.size<=0||journalPrefix.size>LIMITS.fileBytes)fail('native_journal_prefix_schema');
  }
  if (typeof name !== 'string' && typeof acceptName !== 'function') fail('native_selector');
  if (path.basename(root) !== 'https_claude.ai_0.indexeddb.leveldb') fail('native_source_origin');
  const receipts = new Map(); let total = 0;
  async function read(name) {
    const file = safePath(root, name), before = await fs.promises.lstat(file, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink() || before.size > BigInt(LIMITS.fileBytes)) fail('native_source_file');
    total += Number(before.size); if (total > LIMITS.totalBytes || receipts.size >= LIMITS.files) fail('native_source_bound');
    const bytes = await fs.promises.readFile(file), after = await fs.promises.lstat(file, { bigint: true });
    if (signature(before) !== signature(after) || bytes.length !== Number(after.size)) fail('native_source_changed');
    receipts.set(file, { path: file, signature: signature(after), sha256: sha(bytes), size: bytes.length,
      ...(includeReceiptStats?{stat:{dev:String(after.dev),ino:String(after.ino),size:Number(after.size),
        mtime_ms:Number(after.mtimeMs),ctime_ms:Number(after.ctimeMs),uid:Number(after.uid),mode:Number(after.mode),
        is_file:after.isFile(),is_directory:after.isDirectory()}}:{}) }); return bytes;
  }
  const rootStat = await fs.promises.lstat(root, { bigint: true }); if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || fs.realpathSync(root) !== path.resolve(root)) fail('native_source_root');
  const current = await read('CURRENT'), text = current.toString('utf8');
  if (!/^MANIFEST-\d+\n$/.test(text)) fail('native_current');
  const state = manifestState(await read(text.trim())); let selected = new Map(), databaseBinding; const metadata = new Map(), candidates = new Map(); let entryCount = 0;
  function consider(key, value, seq, type, origin) {
    if (++entryCount > LIMITS.values || ![0, 1].includes(type) || seq <= 0n) fail('native_entry_bound');
    if (selector) {
      const prefix = catalogPrefix(key), suffix = key.subarray(prefix.at), isMetadata = prefix.store === 0 && prefix.index === 0
        && (prefix.database === 0 ? suffix[0] === 201 : [50, 200].includes(suffix[0]));
      if (!isMetadata && !(prefix.database > 0 && prefix.store > 0 && prefix.index === 1)) return;
      if (isMetadata && (key.length > 1024 || value.length > 4096)) fail('native_catalogue_bound');
      const map = isMetadata ? metadata : candidates, k = JSON.stringify([prefix.database, prefix.store, prefix.index, suffix.toString('hex')]), previous = map.get(k), digest = sha(value);
      if (previous && previous.sequence === seq && (previous.type !== type || previous.value_sha256 !== digest)) fail('native_entry_conflict');
      if (!previous || seq > previous.sequence) map.set(k, { key: Buffer.from(key), value: Buffer.from(value), sequence: seq, type, origin,
        prefix, suffix: Buffer.from(suffix), value_sha256: digest, key_sha256: sha(key) });
      return;
    }
    const parsed = nativeStringPrimaryKey(key, { includeExternalObjects });
    if (!parsed || (typeof name === 'string' ? parsed.name !== name : !acceptName(parsed.name))) return;
    const { name: keyName, ...tuple } = parsed;
    // idb_cmp1 compares the decoded numeric prefix, not its encoded width.
    // A later delete using an equivalent wider prefix must retire the same key.
    const k = JSON.stringify([tuple.database, tuple.store, tuple.index, keyName]);
    const previous = selected.get(k), digest = sha(value);
    if (previous && previous.sequence === seq && (previous.type !== type || previous.value_sha256 !== digest)) fail('native_entry_conflict');
    if (!previous || seq > previous.sequence) selected.set(k, { key: Buffer.from(key), value: Buffer.from(value), sequence: seq, type,
      value_sha256: digest, key_sha256: sha(key), tuple, name: keyName, origin });
  }
  for (const table of state.tables.values()) {
    const prefix = String(table.number).padStart(6, '0');
    const names = [`${prefix}.ldb`, `${prefix}.sst`].filter(n => fs.existsSync(path.join(root, n)));
    if (names.length !== 1) fail('native_manifest_table_missing');
    const bytes = await read(names[0]); if (bytes.length !== table.size) fail('native_manifest_table_size');
    const rows = tableEntries(bytes);
    if (!rows.length || !rows[0].key.equals(table.smallest) || !rows.at(-1).key.equals(table.largest)) fail('native_manifest_table_range');
    for (const row of rows) {
      if (row.key.length < 8) fail('native_table_internal_key');
      const trailer = row.key.readBigUInt64LE(row.key.length - 8);
      consider(row.key.subarray(0, -8), row.value, trailer >> 8n, Number(trailer & 255n), { file: names[0], kind: 'sst' });
    }
  }
  const logNumbers = [...new Set([state.previousLog, state.log].filter(n => n > 0))];
  const activeJournal=`${String(state.log).padStart(6,'0')}.log`;let journalProof=null,activeJournalBytes=null;
  if(journalPrefix&&journalPrefix.name!==activeJournal)fail('native_journal_not_active');
  for (const number of logNumbers) {
    const name = `${String(number).padStart(6, '0')}.log`, bytes = await read(name);
    if(journalPrefix&&name===activeJournal){
      if(journalPrefix.size>bytes.length)fail('native_journal_prefix_bound');
      const receipt=receipts.get(safePath(root,name));
      journalProof={name,size:journalPrefix.size,sha256:sha(bytes.subarray(0,journalPrefix.size)),
        current_sha256:receipt.sha256,current_size:receipt.size,signature:receipt.signature};
    }
    forEachWriteBatchEntry(bytes, (key, value, sequence, type, origin) => {
      consider(key, value, sequence, type, { file: name, ...origin, kind: 'wal' });
    });
  }
  if (selector) {
    const resolved = resolveDatabaseSelection(metadata, candidates, selector, keyName => typeof name === 'string' ? keyName === name : acceptName(keyName));
    selected = resolved.selected; databaseBinding = resolved.binding;
  }
  for (const receipt of receipts.values()) { const st = await fs.promises.lstat(receipt.path, { bigint: true }); if (signature(st) !== receipt.signature) fail('native_source_changed'); }
  if (signature(await fs.promises.lstat(root, { bigint: true })) !== signature(rootStat)) fail('native_source_changed');
  return { selected: [...selected.values()], receipts: [...receipts.values()], root_signature: signature(rootStat), source_epoch: sha(JSON.stringify([...receipts.values()])), entryCount,
    ...(databaseBinding ? { database_binding: databaseBinding } : {}),
    ...(includeJournalProof?{active_journal:activeJournal,...(journalProof?{journal_prefix:journalProof}:{})}:{}) };
}
const databaseRead = (root, sessionId) => readNativeIndexedDb(root, { name: `cowork:${sessionId}` });

function validateTree(record, sessionId) {
  if (!record || typeof record !== 'object' || record.conversationUuid !== `cowork:${sessionId}`
    || record.product !== 'cowork' || record.v !== '2.2' || !ID.test(record.accountUuid || '') || !ID.test(record.orgUuid || '')
    || typeof record.sessionMarker !== 'string' || !/^\d{1,30}$/.test(record.sessionMarker)
    || !Number.isSafeInteger(record.fetchedAt) || !Number.isSafeInteger(record.writtenAt)
    || record.fetchedAt <= 0 || record.writtenAt < record.fetchedAt) fail('native_cache_identity');
  const tree = record.tree;
  if (!tree || tree.kind !== 'cowork_remote' || tree.v !== 1 || !Array.isArray(tree.events)
    || tree.events.length > LIMITS.events || !Number.isSafeInteger(tree.headSeq) || !Number.isSafeInteger(tree.floorSeq)
    || tree.floorSeq < 1 || tree.headSeq < tree.floorSeq || tree.headSeq - tree.floorSeq >= LIMITS.events
    || typeof tree.hasOlder !== 'boolean' || !Array.isArray(tree.seenOnlySeqs)) fail('native_tree_schema');
  const seqs = new Set(), ids = new Set(); let prior = 0;
  for (const entry of tree.events) {
    if (!entry || !['message', 'permission_request', 'permission_resolved'].includes(entry.kind) || !ID.test(entry.dedupKey || '')
      || !Number.isSafeInteger(entry.seq) || entry.seq < tree.floorSeq || entry.seq > tree.headSeq || entry.seq <= prior
      || ids.has(entry.dedupKey) || seqs.has(entry.seq)) fail('native_tree_event_identity');
    if (entry.kind === 'permission_request') {
      const request = entry.request;
      if (!request || typeof request !== 'object' || Array.isArray(request)
        || !ID.test(request.requestId || '') || !ID.test(request.toolUseId || '') || !ID.test(request.toolName || '')
        || !Number.isSafeInteger(request.createdAt) || request.createdAt <= 0
        || !Number.isSafeInteger(request.raisedAt) || request.raisedAt <= 0 || request.raisedAt > request.createdAt
        || Object.hasOwn(request, 'requiresUserInteraction') && typeof request.requiresUserInteraction !== 'boolean'
        || Object.hasOwn(entry, 'serverCreatedAt') || Object.hasOwn(entry, 'clientOrigin')) fail('native_tree_permission_request');
    } else if (!Number.isSafeInteger(entry.serverCreatedAt) || entry.serverCreatedAt <= 0) fail('native_tree_event_identity');
    if (entry.kind === 'message' && (!entry.payload || typeof entry.payload !== 'object'
      || Array.isArray(entry.payload) || typeof entry.payload.type !== 'string'
      || Object.hasOwn(entry, 'clientOrigin') && typeof entry.clientOrigin !== 'boolean')) fail('native_tree_payload');
    if (entry.kind === 'permission_resolved' && !ID.test(entry.requestId || '')) fail('native_tree_response');
    seqs.add(entry.seq); ids.add(entry.dedupKey); prior = entry.seq;
  }
  for (const seq of tree.seenOnlySeqs) {
    if (!Number.isSafeInteger(seq) || seq < tree.floorSeq || seq > tree.headSeq || seqs.has(seq)) fail('native_tree_seen_only'); seqs.add(seq);
  }
  if (seqs.size !== tree.headSeq - tree.floorSeq + 1) fail('native_tree_sequence_gap');
  return tree;
}
// The client query and its SDK bridge must be explicitly primary. A matching
// SDK/query UUID cannot turn a child, replay or malformed root marker into a
// parent source. payload.uuid on worker metadata remains an event UUID.
function primaryQueryRoot(payload, query) {
  return ['parent_tool_use_id', 'agent_id', 'agentId'].every(key =>
    !Object.hasOwn(payload, key) || payload[key] === null)
    && ['shouldQuery', 'isReplay', 'isSidechain', 'isSideChain', 'is_background_agent'].every(key =>
      !Object.hasOwn(payload, key) || typeof payload[key] === 'boolean')
    && payload.shouldQuery !== false && payload.isReplay !== true && payload.isSidechain !== true
    && payload.isSideChain !== true && payload.is_background_agent !== true
    && (!Object.hasOwn(payload, 'user_message_uuid') || payload.user_message_uuid === query)
    && (!Object.hasOwn(payload, 'user_message_uuids') || Array.isArray(payload.user_message_uuids)
      && payload.user_message_uuids.every(id => id === query));
}
// Qualification of the observed native typed permission variant. These tuples
// remain separate from SDK/client control messages and from lifecycle signals.
const equalNative = (a, b) => {
  const stable = value => Array.isArray(value) ? value.map(stable) : value && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value;
  return JSON.stringify(stable(a)) === JSON.stringify(stable(b));
};
function qualifyNativeFields(current, anchor, terminal, query, sdk) {
  const calls = new Map(), results = new Map(), tasks = new Map(), questions = [];
  const parentQuestionTools = new Set(current.flatMap(e => { const p = e.kind === 'message' && e.payload;
    return p?.type === 'assistant' && !p.parent_tool_use_id && Array.isArray(p.message?.content)
      ? p.message.content.filter(b => b.type === 'tool_use' && b.name === 'AskUserQuestion').map(b => b.id) : [];
  }));
  const requests = current.filter(e => e.kind === 'permission_request'
    && (e.request.toolName === 'AskUserQuestion' || parentQuestionTools.has(e.request.toolUseId)));
  const resolutions = current.filter(e => e.kind === 'permission_resolved');
  const legacyQuestionTools = new Set(current.filter(e => e.kind === 'message'
    && e.payload.type === 'control_request').map(e => e.payload.request?.tool_use_id));
  const requestIds = new Set();
  const ownAliases = (value, toolId, requestId, toolName) => {
    if (!primaryQueryRoot(value, query)) fail('native_query_permission_owner');
    for (const key of ['session_id', 'sessionId', 'sdk_session_id', 'sdkSessionId'])
      if (Object.hasOwn(value, key) && value[key] !== sdk) fail('native_query_permission_owner');
    for (const key of ['query_id', 'queryId', 'userMessageUuid'])
      if (Object.hasOwn(value, key) && value[key] !== query) fail('native_query_permission_owner');
    for (const [keys, expected] of [[['tool_use_id', 'toolUseID', 'tool_id'], toolId],
      [['request_id'], requestId], [['tool_name'], toolName]])
      for (const key of keys) if (Object.hasOwn(value, key) && value[key] !== expected) fail('native_query_permission_owner');
    for (const [key, expected] of [['source', 'local'], ['host', 'local'], ['source_kind', 'claude-cowork-native-disk-tree']])
      if (Object.hasOwn(value, key) && value[key] !== expected) fail('native_query_permission_owner');
  };
  for (const entry of requests) {
    const r = entry.request;
    ownAliases(entry, r.toolUseId, r.requestId, r.toolName); ownAliases(r, r.toolUseId, r.requestId, r.toolName);
    if (requestIds.has(entry.request.requestId)) fail('native_query_permission_duplicate');
    requestIds.add(entry.request.requestId);
  }
  for (const event of current) {
    if (event.kind !== 'message' || event.clientOrigin === true) continue;
    const p = event.payload, blocks = Array.isArray(p.message?.content) ? p.message.content : [];
    if (p.parent_tool_use_id) continue; // Existing independently qualified child path stays separate.
    const fieldName = name => ['TaskCreate', 'TaskUpdate', 'AskUserQuestion'].includes(name);
    const fieldRecord = blocks.some(block => block.type === 'tool_use' && fieldName(block.name)
      && !legacyQuestionTools.has(block.id) || block.type === 'tool_result'
      && fieldName(calls.get(block.tool_use_id)?.block.name) && !legacyQuestionTools.has(block.tool_use_id));
    if (fieldRecord
      && (event.seq > terminal.seq || event.serverCreatedAt < anchor.serverCreatedAt
        || event.serverCreatedAt > terminal.serverCreatedAt)) fail('native_query_clock_span');
    if (p.type === 'assistant') for (const block of blocks.filter(b => b.type === 'tool_use')) {
      if (calls.has(block.id)) fail('native_query_tool_conflict');
      if (['AskUserQuestion', 'TaskCreate', 'TaskUpdate'].includes(block.name)
        && p.wire_tool_inputs && Object.hasOwn(p.wire_tool_inputs, block.id)
        && !equalNative(p.wire_tool_inputs[block.id], block.input)) fail('native_query_wire_input');
      calls.set(block.id, { event, block });
    }
    if (p.type === 'user') for (const block of blocks.filter(b => b.type === 'tool_result')) {
      const call = calls.get(block.tool_use_id);
      if (!call || !['AskUserQuestion', 'TaskCreate', 'TaskUpdate'].includes(call.block.name)) continue;
      // A plain SDK Ask result is not the new native permission source. Keep
      // its ordinary tool body, withholding selected-answer/gate promotion.
      if (call.block.name === 'AskUserQuestion' && !requests.some(e => e.request.toolUseId === block.tool_use_id)) continue;
      if (call.block.name === 'AskUserQuestion' && legacyQuestionTools.has(block.tool_use_id)) {
        if (requests.some(e => e.request.toolUseId === block.tool_use_id)) fail('native_query_question_request');
        continue; // Preserve the original SDK control path, including denied tools.
      }
      if (results.has(block.tool_use_id) || blocks.length !== 1 || block.is_error === true
        || Object.hasOwn(block, 'is_error') && typeof block.is_error !== 'boolean'
        || event.seq <= call.event.seq || event.serverCreatedAt < call.event.serverCreatedAt) fail('native_query_field_result');
      results.set(block.tool_use_id, { event, value: p.tool_use_result });
    }
  }
  for (const [id, call] of calls) {
    const result = results.get(id), { name, input } = call.block;
    if (!result || !['AskUserQuestion', 'TaskCreate', 'TaskUpdate'].includes(name)) continue;
    const value = result.value;
    if (name === 'TaskCreate') {
      const task = value?.task;
      if (!task || !ID.test(String(task.id || '')) || value.success === false || !input
        || typeof input.subject !== 'string' || !input.subject || task.subject !== input.subject
        || tasks.has(String(task.id))) fail('native_query_task_create');
      tasks.set(String(task.id), 'pending');
    } else if (name === 'TaskUpdate') {
      if (!input || value?.success !== true || value.taskId !== input.taskId || !tasks.has(input.taskId)
        || value.statusChange?.from !== tasks.get(input.taskId) || value.statusChange?.to !== input.status
        || !['pending', 'in_progress', 'completed'].includes(input.status)
        || !Array.isArray(value.updatedFields) || !value.updatedFields.includes('status')) fail('native_query_task_update');
      tasks.set(input.taskId, input.status);
    } else {
      const matches = requests.filter(e => e.request.toolUseId === id);
      if (matches.length !== 1) fail('native_query_question_request');
      const request = matches[0], r = request.request;
      if (r.toolName !== name || r.requiresUserInteraction !== true || !equalNative(r.input, input)
        || request.seq <= call.event.seq || r.raisedAt < call.event.serverCreatedAt
        || request.seq >= result.event.seq || r.createdAt > result.event.serverCreatedAt) fail('native_query_question_request');
      const closed = resolutions.filter(e => e.requestId === r.requestId);
      if (closed.length !== 1) fail('native_query_question_resolution');
      const resolution = closed[0]; ownAliases(resolution, id, r.requestId, name);
      if (resolution.seq <= request.seq || resolution.seq >= result.event.seq
        || resolution.serverCreatedAt < r.createdAt || resolution.serverCreatedAt > result.event.serverCreatedAt) fail('native_query_question_resolution');
      const raw = input?.questions;
      if (!Array.isArray(raw) || !raw.length || raw.length > 12 || raw.some(q => !q
        || typeof q.question !== 'string' || !q.question || q.question.length > 300
        || typeof q.multiSelect !== 'boolean' || !Array.isArray(q.options) || q.options.length < 2 || q.options.length > 12
        || q.options.some(o => typeof o?.label !== 'string' || !o.label || o.label.length > 120)
        || new Set(q.options.map(o => o.label)).size !== q.options.length)
        || new Set(raw.map(q => q.question)).size !== raw.length) fail('native_query_question_shape');
      if (!value || !equalNative(value.questions, raw) || !value.answers || typeof value.answers !== 'object'
        || Array.isArray(value.answers) || !equalNative(Object.keys(value.answers).sort(), raw.map(q => q.question).sort())
        || Object.values(value.answers).some(v => typeof v !== 'string' || v.length > 1200)) fail('native_query_question_answer');
      questions.push({ call, request, resolution, result, tool_id: id, request_id: r.requestId,
        questions: raw, answers: value.answers });
    }
  }
  if (requests.some(r => !questions.some(q => q.request === r))) fail('native_query_question_unbound');
  return questions;
}
// The Agent tool's structured result reports the resolved child model. It is
// a dated child statement, never the root init/model or an inherited default.
function nativeChildResolvedModels(current, anchor, terminal, query, sdk) {
  const out = new Map();
  const root = e => e.kind === 'message' && e.clientOrigin !== true && e.payload.session_id === sdk
    && primaryQueryRoot(e.payload, query) && e.seq > anchor.seq && e.seq <= terminal.seq
    && e.serverCreatedAt >= anchor.serverCreatedAt && e.serverCreatedAt <= terminal.serverCreatedAt
    && ['query_id', 'queryId', 'userMessageUuid'].every(k => !Object.hasOwn(e.payload, k) || e.payload[k] === query)
    && ['sessionId', 'sdk_session_id', 'sdkSessionId'].every(k => !Object.hasOwn(e.payload, k) || e.payload[k] === sdk)
    && ['source', 'host'].every(k => !Object.hasOwn(e.payload, k) || e.payload[k] === 'local') && !e.payload.remote_host;
  const aliases = (value, childId, toolId, rootEnvelope = false) => value && typeof value === 'object' && !Array.isArray(value)
    && ['agentId', 'agent_id'].every(k => !Object.hasOwn(value, k) || value[k] === (rootEnvelope ? null : childId))
    && ['childId', 'child_id', 'subagentId', 'subagent_id', 'taskId', 'task_id']
      .every(k => !Object.hasOwn(value, k) || value[k] === childId)
    && ['session_id', 'sessionId', 'sdk_session_id', 'sdkSessionId'].every(k => !Object.hasOwn(value, k) || value[k] === sdk)
    && ['query_id', 'queryId', 'user_message_uuid', 'userMessageUuid'].every(k => !Object.hasOwn(value, k) || value[k] === query)
    && (!Object.hasOwn(value, 'user_message_uuids') || Array.isArray(value.user_message_uuids)
      && value.user_message_uuids.every(id => id === query))
    && ['tool_use_id', 'toolUseId', 'toolUseID'].every(k => !Object.hasOwn(value, k) || value[k] === toolId)
    && ['parent_tool_use_id', 'parentToolUseId'].every(k => !Object.hasOwn(value, k) || value[k] === (rootEnvelope ? null : toolId))
    && ['account_id', 'accountId', 'account_uuid', 'accountUuid', 'org_id', 'orgId', 'org_uuid', 'orgUuid',
      'organization_id', 'organization_uuid'].every(k => !Object.hasOwn(value, k) || value[k] === null)
    && ['source', 'host'].every(k => !Object.hasOwn(value, k) || value[k] === 'local') && !value.remote_host
    && ['isReplay', 'isSidechain', 'isSideChain', 'is_background_agent'].every(k => !Object.hasOwn(value, k) || value[k] === false);
  for (const event of current.filter(e => root(e) && e.payload.type === 'user')) {
    const p = event.payload, value = p.tool_use_result, blocks = p.message?.content;
    if (!value || !Object.hasOwn(value, 'resolvedModel') || !Array.isArray(blocks) || blocks.length !== 1) continue;
    const end = blocks[0], model = value.resolvedModel;
    if (end.type !== 'tool_result' || end.is_error === true || value.status !== 'completed'
      || !ID.test(value.agentId || '') || typeof model !== 'string' || !/^[A-Za-z][A-Za-z0-9_.[\]-]{0,159}$/.test(model)
      || /^(?:default|auto|inherit)$/i.test(model) || !aliases(value, value.agentId, end.tool_use_id)
      || !aliases(p, value.agentId, end.tool_use_id, true) || !aliases(end, value.agentId, end.tool_use_id)) continue;
    const calls = current.filter(e => root(e) && e.payload.type === 'assistant' && e.seq < event.seq
      && e.payload.message?.content?.some(b => b.type === 'tool_use' && b.id === end.tool_use_id && b.name === 'Agent'));
    if (calls.length !== 1) continue;
    const call = calls[0], block = call.payload.message.content.find(b => b.id === end.tool_use_id), input = block.input;
    if (!aliases(call.payload, value.agentId, block.id, true)
      || !input || typeof input.prompt !== 'string' || !input.prompt || value.prompt !== input.prompt
      || ['resume', 'resumeId', 'resume_id', 'agentId', 'agent_id', 'childId', 'child_id'].some(k => Object.hasOwn(input, k))
      || call.payload.wire_tool_inputs && Object.hasOwn(call.payload.wire_tool_inputs, block.id)
        && !equalNative(call.payload.wire_tool_inputs[block.id], input)) continue;
    const starts = current.filter(e => root(e) && e.payload.type === 'system' && e.payload.subtype === 'task_started'
      && e.payload.task_id === value.agentId && e.payload.tool_use_id === block.id && e.seq > call.seq && e.seq < event.seq);
    const users = current.filter(e => e.kind === 'message' && e.clientOrigin !== true && e.payload.type === 'user'
      && e.payload.session_id === sdk && e.payload.parent_tool_use_id === block.id && e.seq > call.seq && e.seq < event.seq);
    const results = current.filter(e => root(e) && e.payload.type === 'user'
      && e.payload.message?.content?.some(b => b.type === 'tool_result' && b.tool_use_id === block.id));
    if (starts.length !== 1 || users.length !== 1 || results.length !== 1 || starts[0].serverCreatedAt > event.serverCreatedAt
      || !aliases(starts[0].payload, value.agentId, block.id, true)
      || starts[0].payload.task_type !== 'local_agent' || starts[0].payload.spawn_depth !== 1
      || Object.hasOwn(starts[0].payload, 'prompt') && starts[0].payload.prompt !== input.prompt
      || Object.hasOwn(value, 'agentType') && value.agentType !== starts[0].payload.subagent_type
      || !aliases(users[0].payload, value.agentId, block.id)
      || users[0].serverCreatedAt < call.serverCreatedAt || users[0].serverCreatedAt > event.serverCreatedAt
      || users[0].payload.message?.content?.length !== 1 || users[0].payload.message.content[0].type !== 'text'
      || users[0].payload.message.content[0].text !== input.prompt) continue;
    out.set(event.dedupKey, { model, child_id: value.agentId, tool_id: block.id, query_id: query, sdk_session_id: sdk,
      call_sequence: String(call.seq), started_sequence: String(starts[0].seq), result_sequence: String(event.seq),
      result_event_id: event.dedupKey, stated_at: new Date(event.serverCreatedAt).toISOString() });
  }
  return out;
}
// task_progress.description is a native server/tool progress statement. It is
// consented content, distinct from child-authored assistant narration and from
// task lifecycle metadata. Bind it to the same query's explicit child birth.
function nativeRootChildAliases(value, childId, toolId, query, sdk) {
  return value && typeof value === 'object' && !Array.isArray(value) && [
    [['session_id', 'sessionId', 'sdk_session_id', 'sdkSessionId'], sdk],
    [['query_id', 'queryId', 'user_message_uuid', 'userMessageUuid'], query],
    [['task_id', 'taskId', 'child_id', 'childId', 'subagent_id', 'subagentId'], childId],
    [['tool_use_id', 'toolUseId', 'toolUseID'], toolId],
    [['parent_tool_use_id', 'parentToolUseId', 'agent_id', 'agentId'], null],
    [['source', 'host'], 'local'],
  ].every(([keys, expected]) => keys.every(k => !Object.hasOwn(value, k) || value[k] === expected))
    && (!Object.hasOwn(value, 'user_message_uuids') || Array.isArray(value.user_message_uuids)
      && value.user_message_uuids.every(id => id === query))
    && ['isReplay', 'isSidechain', 'isSideChain', 'is_background_agent'].every(k => !Object.hasOwn(value, k) || value[k] === false)
    && !value.remote_host;
}
function nativeChildAuthorityLayers(call, birth, block, childId, toolId, query, sdk) {
  return [call, call.payload, call.payload.message, block, birth, birth.payload]
    .filter(value => value != null).every(value => nativeRootChildAliases(value, childId, toolId, query, sdk));
}
function nativeChildProgress(current, anchor, terminal, query, sdk) {
  const out = new Map();
  const root = e => e.kind === 'message' && e.clientOrigin !== true && e.payload.session_id === sdk
    && primaryQueryRoot(e.payload, query) && e.seq > anchor.seq && e.seq < terminal.seq
    && e.serverCreatedAt >= anchor.serverCreatedAt && e.serverCreatedAt <= terminal.serverCreatedAt;
  const aliases = (value, childId, toolId) => nativeRootChildAliases(value, childId, toolId, query, sdk);
  for (const event of current.filter(e => root(e) && e.payload.type === 'system' && e.payload.subtype === 'task_progress')) {
    const p = event.payload;
    if (!ID.test(p.task_id || '') || !ID.test(p.tool_use_id || '') || typeof p.description !== 'string'
      || !p.description.trim() || p.description.length > 2000 || !aliases(p, p.task_id, p.tool_use_id)
      || !aliases(event, p.task_id, p.tool_use_id)) continue;
    const calls = current.filter(e => root(e) && e.payload.type === 'assistant' && e.seq < event.seq
      && e.payload.message?.content?.some(b => b.type === 'tool_use' && b.id === p.tool_use_id && b.name === 'Agent'));
    const births = current.filter(e => root(e) && e.payload.type === 'system' && e.payload.subtype === 'task_started'
      && e.payload.task_type === 'local_agent' && e.payload.task_id === p.task_id
      && e.payload.tool_use_id === p.tool_use_id && e.seq < event.seq);
    if (calls.length !== 1 || births.length !== 1 || calls[0].seq >= births[0].seq
      || calls[0].serverCreatedAt > births[0].serverCreatedAt || births[0].serverCreatedAt > event.serverCreatedAt
      || !aliases(calls[0].payload, p.task_id, p.tool_use_id) || !aliases(births[0].payload, p.task_id, p.tool_use_id)
      || births[0].payload.spawn_depth !== 1) continue;
    const block = calls[0].payload.message.content.find(b => b.id === p.tool_use_id);
    if (!nativeChildAuthorityLayers(calls[0], births[0], block, p.task_id, p.tool_use_id, query, sdk)) continue;
    if (!block.input || typeof block.input.prompt !== 'string' || !block.input.prompt
      || births[0].payload.prompt !== block.input.prompt
      || ['resume', 'resumeId', 'resume_id', 'agentId', 'agent_id', 'childId', 'child_id'].some(k => Object.hasOwn(block.input, k))) continue;
    out.set(event.dedupKey, { description: p.description, child_id: p.task_id, tool_id: p.tool_use_id,
      query_id: query, sdk_session_id: sdk, call_sequence: String(calls[0].seq),
      started_sequence: String(births[0].seq), sequence: String(event.seq), event_id: event.dedupKey,
      stated_at: new Date(event.serverCreatedAt).toISOString() });
  }
  return out;
}
function currentProjection(tree, sessionId, includeContent) {
  const flag = p => ['shouldQuery', 'isReplay', 'isSidechain', 'isSideChain', 'is_background_agent']
    .every(k => !Object.hasOwn(p, k) || typeof p[k] === 'boolean');
  const anchors = tree.events.filter(e => e.kind === 'message' && e.clientOrigin === true && e.payload.type === 'user'
    && e.payload.session_id === sessionId && e.payload.parent_tool_use_id === null && ID.test(e.payload.uuid || '')
    && flag(e.payload) && primaryQueryRoot(e.payload, e.payload.uuid) && e.payload.shouldQuery !== false && e.payload.isReplay !== true
    && !e.payload.isSidechain && !e.payload.isSideChain && !e.payload.is_background_agent);
  const anchor = anchors.at(-1); if (!anchor) fail('native_query_anchor_missing');
  if (anchors.filter(e => e.payload.uuid === anchor.payload.uuid).length !== 1) fail('native_query_duplicate');
  const query = anchor.payload.uuid, current = tree.events.filter(e => e.seq >= anchor.seq);
  const earlierQueries = new Set(anchors.filter(e => e.seq < anchor.seq).map(e => e.payload.uuid));
  for (const e of tree.events) if (e.seq < anchor.seq && e.kind === 'message' && e.clientOrigin !== true
    && e.payload.type === 'assistant' && !e.payload.parent_tool_use_id && ID.test(e.payload.user_message_uuid || ''))
    earlierQueries.add(e.payload.user_message_uuid);
  if (current.some(e => e.kind === 'message' && e.payload.type === 'queued_notification')) fail('native_query_queued');
  const endings = current.filter(e => e.kind === 'message' && e.clientOrigin !== true && e.payload.type === 'result'
    && !e.payload.parent_tool_use_id && e.payload.user_message_uuid === query && ID.test(e.payload.session_id || '')
    && e.payload.session_id !== sessionId);
  if (endings.some(e => !primaryQueryRoot(e.payload, query))) fail('native_query_root_bridge');
  const sdkIds = new Set(endings.map(e => e.payload.session_id));
  if (sdkIds.size !== 1 || endings.length !== 1) fail('native_query_sdk_unbound');
  const sdk = [...sdkIds][0], terminal = endings.at(-1);
  const seed = current.find(e => e.kind === 'message' && e.clientOrigin !== true && e.payload.type === 'assistant'
    && !e.payload.parent_tool_use_id && e.payload.user_message_uuid === query && e.payload.session_id === sdk);
  if (!seed || seed.seq >= terminal.seq) fail('native_query_sdk_unbound');
  if (!primaryQueryRoot(seed.payload, query)) fail('native_query_root_bridge');
  // Child SDK envelopes are owned by the admitted Agent/Task tool. Any stated
  // aliases must agree before structural projection can discard those aliases.
  const childEnvelope = (event, parent) => {
    const births = current.filter(e => e.kind === 'message' && e.clientOrigin !== true
      && e.payload.type === 'system' && e.payload.subtype === 'task_started'
      && e.payload.task_type === 'local_agent' && e.payload.tool_use_id === parent
      && e.payload.session_id === sdk && primaryQueryRoot(e.payload, query)
      && ID.test(e.payload.task_id || '') && e.seq < event.seq);
    const childId = births.length === 1 ? births[0].payload.task_id : '';
    if (births.length === 1) {
      const calls = current.filter(e => e.kind === 'message' && e.clientOrigin !== true
        && e.payload.type === 'assistant' && e.payload.session_id === sdk
        && primaryQueryRoot(e.payload, query) && e.seq < births[0].seq
        && e.payload.message?.content?.some(b => b.type === 'tool_use' && b.id === parent && ['Agent', 'Task'].includes(b.name)));
      const call = calls[0], block = call?.payload.message.content.find(b => b.id === parent);
      if (calls.length !== 1 || !nativeChildAuthorityLayers(call, births[0], block, childId, parent, query, sdk))
        fail('native_query_child_owner');
    }
    const statedChildQuery = event.payload.user_message_uuid;
    const ownChildQueries = new Set(current.filter(e => e.kind === 'message' && e.clientOrigin !== true
      && e.payload.type === 'user' && e.payload.session_id === sdk && e.payload.parent_tool_use_id === parent
      && e.seq < event.seq && ID.test(e.payload.uuid || '')).map(e => e.payload.uuid));
    const messageQuery = statedChildQuery && statedChildQuery !== query ? statedChildQuery : query;
    if (messageQuery !== query && !ownChildQueries.has(messageQuery)) fail('native_query_child_owner');
    for (const value of [event, event.payload, event.payload.message, ...(Array.isArray(event.payload.message?.content) ? event.payload.message.content : [])].filter(v => v != null)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) fail('native_query_child_owner');
      for (const [keys, expected] of [
        [['parent_tool_use_id', 'parentToolUseId'], parent],
        [['session_id', 'sessionId', 'sdk_session_id', 'sdkSessionId'], sdk],
        [['query_id', 'queryId'], query],
        [['user_message_uuid', 'userMessageUuid'], messageQuery],
        [['agent_id', 'agentId', 'child_id', 'childId', 'subagent_id', 'subagentId', 'task_id', 'taskId'], childId],
      ]) for (const key of keys) if (Object.hasOwn(value, key)
        && (!expected || value[key] !== expected)) fail('native_query_child_owner');
      if (Object.hasOwn(value, 'user_message_uuids') && (!Array.isArray(value.user_message_uuids)
        || value.user_message_uuids.some(id => id !== query))) fail('native_query_child_owner');
      for (const key of ['isReplay', 'isSidechain', 'isSideChain', 'is_background_agent'])
        if (Object.hasOwn(value, key) && value[key] !== false) fail('native_query_child_owner');
      if (Object.hasOwn(value, 'shouldQuery') && value.shouldQuery !== true) fail('native_query_child_owner');
      for (const key of ['source', 'host']) if (Object.hasOwn(value, key) && value[key] !== 'local') fail('native_query_child_owner');
      if (value.remote_host) fail('native_query_child_owner');
    }
    if (event.seq > terminal.seq || event.serverCreatedAt < anchor.serverCreatedAt
      || event.serverCreatedAt > terminal.serverCreatedAt) fail('native_query_child_owner');
  };
  const tools = new Map(), requests = new Map(), records = [], ownedRoot = [];
  const rootRequestOwners = new Map();
  for (const e of tree.events.filter(e => e.seq < anchor.seq && e.kind === 'message' && e.payload.type === 'assistant')) {
    const p = e.payload; if (p.request_id && p.user_message_uuid) {
      const owner = JSON.stringify([p.user_message_uuid, p.parent_tool_use_id || null, p.session_id || '']);
      const previous = rootRequestOwners.get(p.request_id);
      rootRequestOwners.set(p.request_id, previous && previous !== owner ? 'ambiguous' : owner);
    }
  }
  for (const e of current) {
    if (e.kind !== 'message') continue; // A native resolution marker has no answer/behavior payload.
    const p = e.payload, parent = p.parent_tool_use_id || null;
    if (!parent && ['assistant', 'result', 'user', 'control_request', 'control_response'].includes(p.type)
      && (!primaryQueryRoot(p, query) || ['control_request', 'control_response'].includes(p.type)
        && Object.hasOwn(p, 'session_id') && p.session_id !== sdk)) fail('native_query_root_bridge');
    if ([p.user_message_uuid, ...(Array.isArray(p.user_message_uuids) ? p.user_message_uuids : [])]
      .some(id => earlierQueries.has(id)) || parent && earlierQueries.has(p.uuid)) fail('native_query_earlier_root');
    if (p.created_at && Date.parse(p.created_at) !== e.serverCreatedAt) fail('native_tree_clock_conflict');
    if (!parent && Array.isArray(p.user_message_uuids) && p.user_message_uuids.some(id => id !== query)) fail('native_query_conflicting_alias');
    if (e.clientOrigin === true && e !== anchor) fail('native_query_client_interleaving');
    if (e === anchor) {
      records.push({ sequence_num: String(e.seq), event_id: e.dedupKey, source: 'client', created_at: new Date(e.serverCreatedAt).toISOString(), payload: p }); continue;
    }
    if (parent && (!tools.has(parent) || !['Agent', 'Task'].includes(tools.get(parent).name))) fail('native_query_child_unbound');
    if (parent) childEnvelope(e, parent);
    if (p.type === 'assistant') {
      if (p.session_id !== sdk || p.user_message_uuid && p.user_message_uuid !== query && !parent) fail('native_query_foreign_sdk_or_query');
      const owner = JSON.stringify([query, parent, sdk]), known = p.request_id && rootRequestOwners.get(p.request_id);
      if (known && known !== owner) fail('native_query_request_conflict');
      if (!parent && p.user_message_uuid !== query && (!ID.test(p.request_id || '')
        || known !== owner && !(e.seq > seed.seq && e.seq < terminal.seq))) fail('native_query_request_unbound');
      if (p.request_id) { if (!ID.test(p.request_id)) fail('native_query_request_id'); rootRequestOwners.set(p.request_id, owner); }
      for (const block of p.message?.content || []) if (block.type === 'tool_use') {
        if (!ID.test(block.id || '') || tools.has(block.id) || typeof block.name !== 'string') fail('native_query_tool_conflict');
        tools.set(block.id, { name: block.name, parent });
      }
      if (!parent) ownedRoot.push(e);
    } else if (p.type === 'user') {
      if (p.session_id !== sdk) fail('native_query_foreign_sdk_or_query');
      const ends = (Array.isArray(p.message?.content) ? p.message.content : []).filter(b => b.type === 'tool_result');
      if (!parent && !ends.length || ends.some(b => !tools.has(b.tool_use_id) || tools.get(b.tool_use_id).parent !== parent)) fail('native_query_tool_result_unbound');
    } else if (p.type === 'control_request') {
      const tool = tools.get(p.request?.tool_use_id);
      if (!tool || tool.parent !== parent || p.request.tool_name !== tool.name || !ID.test(p.request_id || '')) fail('native_query_gate_unbound');
      requests.set(p.request_id, { tool: p.request.tool_use_id, parent, name: tool.name });
    } else if (p.type === 'control_response') {
      const request = requests.get(p.response?.request_id), answer = p.response?.response;
      if (!request || request.parent !== parent || answer?.toolUseID !== request.tool || answer?.tool_name !== request.name) fail('native_query_answer_unbound');
    } else if (p.type === 'result' && (p.session_id !== sdk || p.user_message_uuid !== query || parent)) fail('native_query_result_unbound');
    // Other SDK identity metadata/telemetry can be retained structurally, but
    // cannot contribute a model or token statement from another SDK session.
    records.push({ sequence_num: String(e.seq), event_id: e.dedupKey, source: 'worker',
      created_at: new Date(e.serverCreatedAt).toISOString(), payload: p });
  }
  const model = ownedRoot.at(-1)?.payload.message?.model;
  const safeModel = typeof model === 'string' && /^[A-Za-z][A-Za-z0-9_.[\]-]{0,159}$/.test(model) ? model : '';
  const attributed = r => r.payload.type === 'assistant' && typeof r.payload.message?.model === 'string'
    ? { ...r, stats: { model: r.payload.message.model } } : r;
  const levels = records.filter(r => r.source === 'worker' && r.payload.session_id === sdk && !r.payload.parent_tool_use_id
    && primaryQueryRoot(r.payload, query)
    && (r.payload.type === 'assistant' || r.payload.type === 'result' || r.payload.type === 'system' && r.payload.subtype === 'init'))
    .map(r => {
      if (r.payload.type === 'result') r = { ...r, payload: { ...r.payload,
        modelUsage: safeModel && r.payload.modelUsage?.[safeModel] ? { [safeModel]: r.payload.modelUsage[safeModel] } : {} } };
      return statsEnvelope(attributed(r));
    }).filter(Boolean);
  const events = records.map(r => {
    const event = structuralEvent(r), levels = r.payload.session_id === sdk
      && (r.payload.parent_tool_use_id || primaryQueryRoot(r.payload, query)) ? statsEnvelope(attributed(r)) : null;
    if (event && levels) event.stats = levels.stats;
    return event;
  }).filter(Boolean);
  if (events.some(e => e.payload?.invalid_attribution)) fail('native_query_structural_identity');
  const nativeQuestions = qualifyNativeFields(current, anchor, terminal, query, sdk);
  const bodies = new Map(includeContent ? records.map(r => [r.event_id,
    cleanCoworkContentRecord(projectCoworkContent([r], { sessionId })[r.event_id], structuralEvent(r))]) : []);
  for (const question of nativeQuestions) {
    const { request, resolution, result } = question, r = request.request;
    const tuple = { tool_id: question.tool_id, request_id: question.request_id, sdk_session_id: sdk,
      query_id: query, call_sequence: String(question.call.event.seq), request_sequence: String(request.seq),
      resolution_sequence: String(resolution.seq), answer_sequence: String(result.event.seq),
      native_request_created_ms: r.createdAt, native_request_raised_ms: r.raisedAt,
      native_resolution_ms: resolution.serverCreatedAt, native_answer_event_ms: result.event.serverCreatedAt };
    // This is the original native variant, not a fabricated SDK control envelope.
    events.push({ sequence_num: String(request.seq), event_id: request.dedupKey, source: 'worker',
      created_at: new Date(r.createdAt).toISOString(), native_kind: 'permission_request',
      native_clock_field: 'request.createdAt', payload: { type: 'native_permission_request', ...tuple } });
    if (includeContent) {
      bodies.set(request.dedupKey, { native_question: { ...tuple, questions: question.questions } });
      bodies.set(result.event.dedupKey, { ...bodies.get(result.event.dedupKey),
        native_question_answer: { ...tuple, questions: question.questions, answers: question.answers } });
    }
  }
  if (includeContent) for (const [id, statement] of nativeChildResolvedModels(current, anchor, terminal, query, sdk))
    bodies.set(id, { ...bodies.get(id), native_child_resolved_model: statement });
  if (includeContent) for (const [id, statement] of nativeChildProgress(current, anchor, terminal, query, sdk))
    bodies.set(id, { ...bodies.get(id), native_child_progress: statement });
  events.sort((a, b) => Number(a.sequence_num) - Number(b.sequence_num));
  const historicalDone = terminal.payload.is_error === false && terminal.payload.subtype === 'success'
    && terminal.payload.terminal_reason === 'completed' && terminal.payload.stop_reason === 'end_turn';
  const content = includeContent ? Object.fromEntries(boundedCoworkContent([...bodies].filter(([, body]) => body))) : null;
  return { session_id: sessionId, native_turn_id: query, native_sdk_session_id: sdk, native_turn_sequence: String(anchor.seq),
    native_started_at: new Date(anchor.serverCreatedAt).toISOString(), native_sequence: String(tree.headSeq),
    native_client_platform: typeof anchor.payload.client_platform === 'string' ? anchor.payload.client_platform : '',
    native_terminal_event_id: terminal.dedupKey, native_statement_model: safeModel,
    historical_native_state: historicalDone ? 'done' : 'unknown', native_state: 'unknown', lifecycle_available: false,
    native_state_scope: 'retained_native_disk_tree', native_history_scope: 'native_typed_tree',
    native_raw_history_complete: false, native_typed_tree_complete: true, native_history_head_sequence: String(tree.headSeq),
    native_prior_history_complete: tree.hasOlder === false, native_current_typed_query_complete: true,
    native_history_floor_sequence: String(tree.floorSeq), native_typed_tree_scope: 'retained_window',
    transformed_response_sequences: current.filter(e => e.kind === 'permission_resolved').map(e => e.seq),
    native_seen_only_sequences: tree.seenOnlySeqs.filter(n => n >= anchor.seq),
    stats_candidates: levels, events, query_metadata: retainedQueryMetadata(records, query, sdk, terminal.seq),
    ...(includeContent ? { content_optin: true, content } : {}) };
}

// These are dated statements from this query's own cloud worker, never current
// account limits or lifecycle. Native 2.1.288's unifiedWindows schema describes
// five_hour as 5-hour, seven_day as weekly 7-day, and utilization as a fraction
// (including legitimate values above 1); neither reset proximity nor a local
// sign-in reader supplies these meanings.
function retainedQueryMetadata(records, query, sdk, terminalSequence) {
  const own = records.filter(r => r.source === 'worker' && BigInt(r.sequence_num) < BigInt(terminalSequence)
    && r.payload.session_id === sdk && primaryQueryRoot(r.payload, query));
  const witness = r => ({ native_event_id: r.event_id, native_sequence: r.sequence_num, stated_at: r.created_at });
  const inits = own.filter(r => r.payload.type === 'system' && r.payload.subtype === 'init');
  const paths = inits.map(r => r.payload.cwd).filter(value => typeof value === 'string'
    && value.startsWith('/') && Buffer.byteLength(value) <= 4096 && !/[\x00-\x1f\x7f]/.test(value));
  const init = inits.at(-1), cwd = init?.payload.cwd;
  const location = paths.length && new Set(paths).size === 1 && paths.includes(cwd)
    ? { cwd, ...witness(init) } : null;
  const rate = own.filter(r => r.payload.type === 'rate_limit_event').at(-1), limits = [];
  if (rate) for (const [kind, minutes] of [['five_hour', 300], ['seven_day', 10080]]) {
    const value = rate.payload.rate_limit_info?.unifiedWindows?.[kind];
    if (!value || typeof value.utilization !== 'number' || !Number.isFinite(value.utilization)
      || value.utilization < 0 || !Number.isFinite(value.utilization * 100)
      || !Number.isSafeInteger(value.resetsAt) || value.resetsAt <= 0
      || !Number.isFinite(new Date(value.resetsAt * 1000).getTime())) continue;
    limits.push({ native_kind: kind, window_minutes: minutes, used_percent: value.utilization * 100,
      native_utilization: value.utilization, resets_at: new Date(value.resetsAt * 1000).toISOString(), ...witness(rate) });
  }
  return location || limits.length ? { location, limits } : null;
}
function createClaudeCloudCoworkDiskCache(options = {}) {
  const home = options.homeDir || os.homedir(), root = options.root || path.join(home, 'Library/Application Support/Claude/IndexedDB/https_claude.ai_0.indexeddb.leveldb');
  const now = options.now || Date.now, accepted = new Map(), reads = new Map(), consent = new Map(), epochs = new Map();
  const leaseMs = Number.isFinite(options.leaseMs) && options.leaseMs > 0 ? Math.min(options.leaseMs, LIMITS.leaseMs) : LIMITS.leaseMs;
  const unavailable = (id, reason) => ({ session_id: id, source_available: false, metadata_available: false, history_available: false,
    lifecycle_available: false, native_state: 'unknown', source_error: reason, source_kind: 'claude-cowork-native-disk-tree' });
  function current(sessionId, binding = '', expectedQueryId = '') {
    const entry = accepted.get(sessionId); if (!entry || entry.binding !== binding || entry.epoch !== (epochs.get(sessionId) || 0)
      || expectedQueryId && entry.projection.native_turn_id !== expectedQueryId
      || now() < entry.read_at || now() - entry.read_at > leaseMs) return null;
    try {
      const st = fs.lstatSync(root, { bigint: true });
      if (!st.isDirectory() || st.isSymbolicLink() || signature(st) !== entry.root_signature || fs.realpathSync(root) !== path.resolve(root)) { accepted.delete(sessionId); return null; }
      for (const r of entry.sources) if (signature(fs.lstatSync(r.path, { bigint: true })) !== r.signature) { accepted.delete(sessionId); return null; }
    }
    catch { accepted.delete(sessionId); return null; } return entry;
  }
  function setContentOptin(sessionId, enabled) {
    if (!SESSION.test(sessionId || '')) return false;
    if (consent.has(sessionId) !== (enabled === true)) { epochs.set(sessionId, (epochs.get(sessionId) || 0) + 1); accepted.delete(sessionId); reads.delete(sessionId); }
    if (enabled === true) consent.set(sessionId, true); else consent.delete(sessionId); return true;
  }
  async function snapshotRead(sessionId, token, binding, expectedQueryId) {
    const epoch = token.epoch;
    try {
      const read = await databaseRead(root, sessionId);
      if (reads.get(sessionId) !== token || epoch !== (epochs.get(sessionId) || 0)) return unavailable(sessionId, 'native_read_superseded');
      const trees = [], owners = [];
      for (const entry of read.selected) {
        if (entry.type === 0) continue;
        const decoded = decodeNativeValue(entry.value), record = decoded.value;
        if (record?.conversationUuid !== `cowork:${sessionId}` || record.product !== 'cowork') fail('native_cache_identity');
        if (!ID.test(record.accountUuid || '') || !ID.test(record.orgUuid || '')) fail('native_cache_identity');
        owners.push(JSON.stringify([record.accountUuid, record.orgUuid]));
        if (!record.tree) continue; // Native separate housekeeping store, not a body fallback.
        const tree = validateTree(record, sessionId);
        trees.push({ entry, record, tree, decoded });
      }
      if (trees.length !== 1) fail(trees.length ? 'native_primary_ambiguous' : 'native_primary_missing');
      if (new Set(owners).size !== 1) fail('native_cache_owner_conflict');
      const own = trees[0], include = consent.has(sessionId), projection = currentProjection(own.tree, sessionId, include);
      if (expectedQueryId && projection.native_turn_id !== expectedQueryId) fail('native_query_mismatch');
      if (reads.get(sessionId) !== token || epoch !== (epochs.get(sessionId) || 0)) return unavailable(sessionId, 'native_read_superseded');
      for (const r of read.receipts) if (signature(fs.lstatSync(r.path, { bigint: true })) !== r.signature) fail('native_source_changed');
      if (signature(fs.lstatSync(root, { bigint: true })) !== read.root_signature) fail('native_source_changed');
      const sourceKey = sha(JSON.stringify([sessionId, own.entry.key_sha256, own.record.accountUuid, own.record.orgUuid, own.record.sessionMarker]));
      const observedAt = now(), projectedMetadata = projection.query_metadata;
      const location = projectedMetadata?.location && Date.parse(projectedMetadata.location.stated_at) <= observedAt
        ? projectedMetadata.location : null;
      const limits = (projectedMetadata?.limits || []).filter(limit => Date.parse(limit.stated_at) <= observedAt);
      const queryMetadata = location || limits.length ? Object.freeze({
        location: location ? Object.freeze({ ...location }) : null,
        limits: Object.freeze(limits.map(limit => Object.freeze({ ...limit }))), source: 'claude-cloud-cowork-native-query-metadata',
        source_kind: 'claude-cowork-native-disk-tree', scope: 'retained-cloud-query', historical: true,
        execution_account_verified: false, session_id: sessionId, query_id: projection.native_turn_id,
        sdk_session_id: projection.native_sdk_session_id, source_key: sourceKey, source_epoch: read.source_epoch,
        cache_owner_sha256: sha(JSON.stringify([own.record.accountUuid, own.record.orgUuid])),
        native_key_sha256: own.entry.key_sha256, native_value_sha256: own.entry.value_sha256,
        content_epoch: epoch,
      }) : null;
      const result = { ...projection, source_available: true, metadata_available: true, history_available: include,
        query_metadata: queryMetadata,
        source_kind: 'claude-cowork-native-disk-tree', native_platform_kind: own.tree.kind, surface: 'desktop', source: 'local',
        source_scope: 'retained_native_app_indexeddb', source_freshness: 'retained_readable_native_tree',
        source_key: sourceKey, source_epoch: read.source_epoch, source_error: '',
        native_cache_fetched_at: own.record.fetchedAt, native_cache_written_at: own.record.writtenAt,
        source_observed_at: new Date(observedAt).toISOString(), native_title_available: false, title: '',
        source_integrity: { native_key_sha256: own.entry.key_sha256, native_value_sha256: own.entry.value_sha256,
          native_entry_sequence: own.entry.sequence.toString(), compression: own.decoded.compression,
          source_digests: read.receipts.map(r => r.sha256) } };
      accepted.set(sessionId, { projection: result, sources: read.receipts, root_signature: read.root_signature, read_at: observedAt, binding, epoch });
      while (accepted.size > 100) accepted.delete(accepted.keys().next().value);
      return result;
    } catch (e) { if (reads.get(sessionId) === token) accepted.delete(sessionId); return unavailable(sessionId, /^[a-z_]+$/.test(e.message) ? e.message : 'native_disk_unreadable'); }
    finally { if (reads.get(sessionId) === token) reads.delete(sessionId); }
  }
  function snapshot(sessionId, { binding = '', expectedQueryId = '' } = {}) {
    if (!SESSION.test(sessionId || '') || typeof binding !== 'string' || binding.length > 2048
      || expectedQueryId && !ID.test(expectedQueryId)) return Promise.resolve(unavailable('', 'native_binding_invalid'));
    const epoch = epochs.get(sessionId) || 0, existing = reads.get(sessionId);
    if (existing && existing.epoch === epoch && existing.binding === binding && existing.expectedQueryId === expectedQueryId) return existing.promise;
    const token = { epoch, binding, expectedQueryId }; reads.set(sessionId, token); accepted.delete(sessionId);
    while (reads.size > 100) { const oldest = reads.keys().next().value; reads.delete(oldest); accepted.delete(oldest); }
    token.promise = snapshotRead(sessionId, token, binding, expectedQueryId); return token.promise;
  }
  return { snapshot, setContentOptin,
    queryMetadata: (id, { binding = '', expectedQueryId = '' } = {}) => {
      const entry = current(id, binding, expectedQueryId), value = entry?.projection.query_metadata;
      if (!value) return null;
      return { ...value, location: value.location ? { ...value.location } : null,
        limits: value.limits.map(limit => ({ ...limit })),
        source_observed_at: entry.projection.source_observed_at, lease_expires_at_ms: entry.read_at + leaseMs };
    },
    history: (id, { binding = '', expectedQueryId = '' } = {}) => { const entry = current(id, binding, expectedQueryId); return consent.has(id) && entry?.projection.history_available ? entry.projection : null; },
    stats: (id, { binding = '', expectedQueryId = '' } = {}) => current(id, binding, expectedQueryId)?.projection.stats_candidates || null,
    availability: (id, { binding = '', expectedQueryId = '' } = {}) => { const entry = current(id, binding, expectedQueryId); return entry ? { allowed: consent.has(id), source_available: true,
      source_key: entry.projection.source_key, epoch: entry.projection.source_epoch, lease_expires_at_ms: entry.read_at + leaseMs } : { allowed: false, source_available: false }; },
    revoke: id => { if (!SESSION.test(id || '')) return false; accepted.delete(id); reads.delete(id); return true; },
    // Maintainer receipts only; source paths are never included in served projections.
    sourceReceipt: (id, { binding = '', expectedQueryId = '' } = {}) => current(id, binding, expectedQueryId)?.sources.map(r => ({ ...r })) || null };
}
module.exports = { createClaudeCloudCoworkDiskCache, decodeNativeValue, decodeWire16, currentProjection,
  validateTree, crc32c, maskedCrc, snappy, logRecords, forEachWriteBatchEntry, manifestState, tableEntries, primaryKey,
  nativeStringPrimaryKey, readNativeIndexedDb, copyNativeDatabaseBinding, LIMITS };
