'use strict';

// A byte transport only. Expansion precedes every existing source/owner/fact
// validator; neither a blob nor its hash supplies source authority.
const F = require('./claude_cli310_fork_metadata');
const ENCODING = 'cli-child-source-bytes-v1';
const ROLES = Object.freeze(['parent', 'meta', 'child', 'tail']);
const CHUNK_WIDTH = 32768, MAX_CHUNKS = 512;
const MAX_SOURCE_BYTES = 2 * 1024 * 1024;
const MAX_UNIQUE_BYTES = 128 * 1024 * 1024;
const MAX_BLOBS = 16000, MAX_REFERENCES = 16000, MAX_INPUTS = 4000;
const SHA = /^[a-f0-9]{64}$/;
const need = (ok, message) => F.need(ok, 'source transport ' + message);
const clone = value => JSON.parse(JSON.stringify(value));
const chunks = text => text.match(new RegExp('.{1,' + CHUNK_WIDTH + '}', 'g')) || [];

function byteEnvelope(value, max = MAX_SOURCE_BYTES) {
  need(F.closed(value, ['base64', 'sha256', 'size']) && SHA.test(value.sha256)
    && Number.isSafeInteger(value.size) && value.size > 0 && value.size <= max
    && typeof value.base64 === 'string' && value.base64.length <= 4 * Math.ceil(max / 3), 'byte envelope');
  const bytes = Buffer.from(value.base64, 'base64');
  need(bytes.toString('base64') === value.base64 && bytes.length === value.size
    && F.hash(bytes) === value.sha256, 'byte digest');
  return value;
}
function inputChunks(input, encoding) {
  const digest = F.hash(JSON.stringify(input));
  return {digest, encode: compact => {
    const parts = chunks(Buffer.from(JSON.stringify(compact)).toString('base64'));
    need(parts.length > 0 && parts.length <= MAX_CHUNKS, 'input chunk count');
    return parts.map((chunk_b64, index) => ({source_kind:F.CONTRACT, task_id:input.owner.task_id,
      input_sha256:digest, ...(encoding ? {encoding} : {}), index, count:parts.length, chunk_b64}));
  }};
}

function createEncoder() {
  const tasks = new Map();
  let uniqueBytes = 0, blobCount = 0, references = 0, inputs = 0;
  return Object.freeze({
    emit(input, observe) {
      F.inert(input);
      need(typeof observe === 'function' && typeof input.owner?.task_id === 'string'
        && input.owner.task_id.length > 0, 'input owner');
      // Old constructed/non-source inputs retain their exact legacy transport.
      if (!ROLES.every(role => input.sources?.[role]?.bytes)) {
        const wire = inputChunks(input);
        for (const payload of wire.encode(input)) observe(payload);
        return wire.digest;
      }
      const task = input.owner.task_id, known = tasks.get(task) || new Map(), additions = new Map();
      const compact = clone(input), declarations = [];
      let addedBytes = 0;
      for (const role of ROLES) {
        const value = byteEnvelope(input.sources[role].bytes, role === 'meta' ? 16384 : MAX_SOURCE_BYTES);
        const previous = known.get(value.sha256) || additions.get(value.sha256);
        if (previous) need(previous.size === value.size && previous.base64 === value.base64, 'blob conflict');
        else { additions.set(value.sha256, value); addedBytes += value.size; }
        compact.sources[role].bytes.base64 = {encoding:ENCODING, task_id:task, sha256:value.sha256};
      }
      need(uniqueBytes + addedBytes <= MAX_UNIQUE_BYTES && blobCount + additions.size <= MAX_BLOBS
        && references + ROLES.length <= MAX_REFERENCES && inputs + 1 <= MAX_INPUTS, 'encoder capacity');
      for (const value of additions.values()) {
        const parts = chunks(value.base64);
        need(parts.length > 0 && parts.length <= MAX_CHUNKS, 'blob chunk count');
        declarations.push(...parts.map((chunk_b64, index) => ({source_kind:F.CONTRACT, task_id:task,
          encoding:ENCODING, source_bytes_sha256:value.sha256, size:value.size,
          index, count:parts.length, chunk_b64})));
      }
      const wire = inputChunks(input, ENCODING);
      for (const payload of [...declarations, ...wire.encode(compact)]) observe(payload);
      // A throwing sink cannot make later observations borrow unsent bytes.
      for (const [hash, value] of additions) known.set(hash, {size:value.size, base64:value.base64});
      tasks.set(task, known); uniqueBytes += addedBytes; blobCount += additions.size;
      references += ROLES.length; inputs++;
      return wire.digest;
    },
  });
}

function chunkShape(payload) {
  need(Number.isSafeInteger(payload.count) && payload.count > 0 && payload.count <= MAX_CHUNKS
    && Number.isSafeInteger(payload.index) && payload.index >= 0 && payload.index < payload.count
    && typeof payload.chunk_b64 === 'string' && payload.chunk_b64.length > 0
    && payload.chunk_b64.length <= CHUNK_WIDTH && /^[A-Za-z0-9+/]+={0,2}$/.test(payload.chunk_b64), 'chunk');
}
function joinedBytes(group) {
  need(group.parts.size === group.count, 'incomplete chunks');
  const text = Array.from({length:group.count}, (_, index) => group.parts.get(index)).join('');
  const value = Buffer.from(text, 'base64');
  need(value.toString('base64') === text, 'canonical base64');
  return value;
}
function decodeRows(rows) {
  need(Array.isArray(rows), 'rows');
  const blobs = new Map(), groups = new Map(), pubs = [];
  let uniqueBytes = 0, references = 0, expandedSourceBytes = 0;
  const key = (task, hash) => JSON.stringify([task, hash]);
  function expand(group) {
    const bytes = joinedBytes(group);
    let input = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(bytes));
    if (group.encoding) {
      need(group.encoding === ENCODING, 'encoding');
      need(input?.owner?.task_id === group.task, 'input task');
      for (const role of ROLES) {
        const value = input.sources?.[role]?.bytes, ref = value?.base64;
        need(F.closed(value, ['base64', 'sha256', 'size'])
          && F.closed(ref, ['encoding', 'task_id', 'sha256']) && ref.encoding === ENCODING
          && ref.task_id === group.task && SHA.test(value.sha256) && ref.sha256 === value.sha256
          && Number.isSafeInteger(value.size) && value.size > 0
          && value.size <= (role === 'meta' ? 16384 : MAX_SOURCE_BYTES), 'reference');
        const blob = blobs.get(key(group.task, value.sha256));
        need(blob?.complete && blob.size === value.size, 'prior same-task blob');
        blob.used = true;
        need(++references <= MAX_REFERENCES, 'reference capacity');
        input.sources[role].bytes.base64 = blob.base64;
      }
    }
    // Interning must not turn a small wire stream into an unbounded expanded
    // component. Preflight the unchanged whole-component source-byte ceiling
    // before hashing/deriving another expanded observation.
    const consumed = Object.values(input.sources || {}).filter(value => value?.bytes)
      .reduce((sum, value) => sum + value.bytes.size, 0)
      + (input.sources?.window ? Buffer.byteLength(JSON.stringify(input.sources.window)) : 0);
    need(Number.isSafeInteger(consumed) && consumed >= 0
      && expandedSourceBytes + consumed <= MAX_UNIQUE_BYTES, 'expanded source capacity');
    expandedSourceBytes += consumed;
    need(input?.owner?.task_id === group.task && F.hash(JSON.stringify(input)) === group.hash, 'input hash/task');
    // In the legacy encoding the digest covers the exact original JSON bytes.
    if (!group.encoding) need(F.hash(bytes) === group.hash, 'legacy input hash');
    return input;
  }
  for (const row of rows) {
    F.inert(row);
    const payload = row.payload;
    if (payload?.source_kind !== F.CONTRACT) continue;
    need(row.kind === 'retained-source-input' && row.task_id === payload.task_id
      && typeof row.task_id === 'string' && row.task_id.length > 0, 'trace source owner');
    if (Object.hasOwn(payload, 'publication')) {
      need(F.closed(payload, ['source_kind', 'task_id', 'publication']), 'publication');
      pubs.push({task:row.task_id, p:payload.publication});
      need(pubs.length <= 20000, 'publication capacity');
      continue;
    }
    chunkShape(payload);
    if (Object.hasOwn(payload, 'source_bytes_sha256')) {
      need(F.closed(payload, ['source_kind','task_id','encoding','source_bytes_sha256','size','index','count','chunk_b64'])
        && payload.encoding === ENCODING && SHA.test(payload.source_bytes_sha256)
        && Number.isSafeInteger(payload.size) && payload.size > 0 && payload.size <= MAX_SOURCE_BYTES
        && payload.count === Math.ceil((4 * Math.ceil(payload.size / 3)) / CHUNK_WIDTH), 'blob declaration');
      const id = key(row.task_id, payload.source_bytes_sha256);
      let group = blobs.get(id);
      if (!group) {
        need(blobs.size < MAX_BLOBS && uniqueBytes + payload.size <= MAX_UNIQUE_BYTES, 'blob capacity');
        group = {count:payload.count, size:payload.size, parts:new Map(), complete:false};
        blobs.set(id, group); uniqueBytes += payload.size;
      }
      need(!group.complete && group.count === payload.count && group.size === payload.size
        && !group.parts.has(payload.index), 'duplicate/conflicting blob chunk');
      group.parts.set(payload.index, payload.chunk_b64);
      if (group.parts.size === group.count) {
        const value = joinedBytes(group);
        need(value.length === group.size && F.hash(value) === payload.source_bytes_sha256, 'blob hash/size');
        group.base64 = value.toString('base64'); group.complete = true;
      }
      continue;
    }
    const encoded = Object.hasOwn(payload, 'encoding');
    need(F.closed(payload, ['source_kind','task_id','input_sha256',...(encoded ? ['encoding'] : []),'index','count','chunk_b64'])
      && SHA.test(payload.input_sha256) && (!encoded || payload.encoding === ENCODING), 'input chunk shape');
    const id = key(row.task_id, payload.input_sha256);
    let group = groups.get(id);
    if (!group) {
      need(groups.size < MAX_INPUTS, 'input capacity');
      group = {hash:payload.input_sha256, count:payload.count, task:row.task_id,
        encoding:encoded ? payload.encoding : null, parts:new Map(), input:null};
      groups.set(id, group);
    }
    need(group.count === payload.count && group.encoding === (encoded ? payload.encoding : null)
      && (!group.parts.has(payload.index) || group.parts.get(payload.index) === payload.chunk_b64), 'input chunk disagreement');
    group.parts.set(payload.index, payload.chunk_b64);
    if (!group.input && group.parts.size === group.count) group.input = expand(group);
  }
  for (const group of blobs.values()) need(group.complete && group.used, 'incomplete or unused blob');
  const inputs = [];
  for (const group of groups.values()) {
    need(group.input && group.parts.size === group.count, 'missing consumed bytes');
    inputs.push({hash:group.hash, task:group.task, input:group.input});
  }
  return {inputs, publications:pubs};
}

module.exports = {ENCODING, ROLES, CHUNK_WIDTH, MAX_CHUNKS, MAX_SOURCE_BYTES,
  MAX_UNIQUE_BYTES, MAX_BLOBS, MAX_REFERENCES, MAX_INPUTS, createEncoder, decodeRows};
