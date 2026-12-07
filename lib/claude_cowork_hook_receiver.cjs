'use strict';
// Standalone profile-owned MCP receiver. Bodies stay transient and are sent only
// after the selected Orchestra profile authorizes their exact metadata envelope.
const fs = require('node:fs');
const http = require('node:http');
const crypto = require('node:crypto');
const CLIENT_NAME = 'local-agent-mode-plugin:orchestra-cowork:local-hooks';
const EVENTS = Object.freeze(['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure',
  'PermissionRequest', 'Stop', 'StopFailure', 'SessionEnd', 'SubagentStart', 'SubagentStop', 'TaskCreated', 'TaskCompleted', 'Notification']);
const ENROLLMENT_COMMAND = /^printf 'ORCHESTRA_COWORK_ENROLL_V1_[a-f0-9]{64}\\n'$/;
const INITIALIZATION_COMMAND = "printf 'ORCHESTRA_COWORK_INITIALIZE_V1\\n'";
const MAX_LINE_BYTES = 32768, MAX_QUEUED = 64, HTTP_TIMEOUT_MS = 1200;
const metadataV2 = () => require('./claude_cowork_hook_metadata_v2.cjs');
const contentV1 = () => require('./claude_cowork_hook_content.cjs');

function validateApiBase(value) {
  if (typeof value !== 'string') throw new Error('Explicit loopback apiBase required');
  const u = new URL(value);
  if (u.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(u.hostname) || !u.port ||
      Number(u.port) < 1 || Number(u.port) > 65535 || u.username || u.password || u.search || u.hash || u.pathname !== '/') {
    throw new Error('Explicit loopback http origin and port required');
  }
  return u.origin;
}
function validateConfig(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config) ||
      typeof config.token !== 'string' || !/^[\x21-\x7e]{16,512}$/.test(config.token)) throw new Error('Invalid receiver configuration');
  if (config.mechanismPolicyVersion !== undefined && ![1, 2].includes(config.mechanismPolicyVersion)) throw new Error('Invalid mechanism policy');
  return { apiBase: validateApiBase(config.apiBase), token: config.token, ...(config.mechanismPolicyVersion === 2 ? { mechanismPolicyVersion: 2 } : {}) };
}
function loadConfig(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const s = fs.fstatSync(fd);
    if (!s.isFile() || s.size > 4096 || (s.mode & 0o077) || (process.getuid && s.uid !== process.getuid())) throw new Error('Unsafe receiver configuration');
    return validateConfig(JSON.parse(fs.readFileSync(fd, 'utf8')));
  } finally { fs.closeSync(fd); }
}
function metadata(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_.:/@+-]{1,200}$/.test(value) ? value : undefined;
}
function projectHook(input, mechanismPolicyVersion = 1) {
  const v2 = mechanismPolicyVersion === 2 ? metadataV2() : null;
  if (!input || ![...EVENTS, ...v2?.EXTRA_EVENTS_V2 || []].includes(input.event)) throw new Error('Invalid event');
  if(input.event==='MessageDisplay'){
    // Do not erase a child/unresolved identity or a conflicting alternate namespace.
    const keys=new Set(['event','native_session_id','prompt_id','agent_id','agent_type','parent_tool_use_id','tool_use_id','tool_name','reason',
      'metadata_version','message_id','display_turn_id','display_index','display_final',...Object.keys(contentV1().limits)]);
    if(input.metadata_version!=='2'||!['agent_id','agent_type','parent_tool_use_id'].every(k=>input[k]==='')
      || Object.keys(input).some(k=>!keys.has(k)))
      throw new Error('Invalid completed message identity');
  }
  const native = metadata(input.native_session_id);
  if (!native) throw new Error('Native session identity required');
  const hook = { event: input.event, native_session_id: native };
  for (const key of ['prompt_id', 'agent_id', 'tool_use_id', 'tool_name', 'parent_tool_use_id', 'agent_type', 'reason']) {
    const v = metadata(input[key]); if (v !== undefined) hook[key] = v;
  }
  if (['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest'].includes(input.event)) {
    if (input.run_in_background === true || input.run_in_background === 'true') hook.run_in_background = true;
    else if (input.run_in_background === false || input.run_in_background === 'false') hook.run_in_background = false;
    if (input.tool_name === 'Bash' && input.tool_display_name === 'Monitor') hook.background_kind = 'monitor';
  }
  if (['PreToolUse', 'PostToolUse'].includes(input.event) && input.tool_name === 'Bash' &&
      typeof input.command === 'string' && input.command.length < 128 &&
      (input.command === INITIALIZATION_COMMAND || ENROLLMENT_COMMAND.test(input.command))) {
    hook.command_sha256 = crypto.createHash('sha256').update(input.command).digest('hex');
  }
  return v2 ? { ...hook, ...v2.projectExtrasV2(input, hook) } : hook;
}
function post(config, route, body, manifest) {
  const bytes = Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    let timer;
    const fail = error => { clearTimeout(timer); reject(error); };
    const req = http.request(new URL('/api/claude-cowork-hooks/' + route, config.apiBase), {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': bytes.length, 'X-Claude-Hook-Token': config.token,
        ...(manifest?{'X-Orchestra-Cowork-Content-Manifest':JSON.stringify(manifest)}:{}) },
    }, res => {
      const chunks = []; let size = 0;
      res.on('data', b => { size += b.length; if (size > 8192) res.destroy(new Error('Response bound')); else chunks.push(b); });
      res.on('error', fail);
      res.on('end', () => {
        clearTimeout(timer);
        if (res.statusCode < 200 || res.statusCode >= 300) return fail(new Error('Delivery refused'));
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { fail(new Error('Invalid response')); }
      });
    });
    // Absolute bound also covers a peer that keeps an incomplete response alive.
    timer = setTimeout(() => req.destroy(new Error('Delivery timeout')), HTTP_TIMEOUT_MS);
    req.on('error', fail); req.end(bytes);
  });
}
const schema = properties => ({ type: 'object', properties, additionalProperties: false });
const str = { type: 'string', maxLength: 200 };
const TOOLS = [
  { name: 'enroll', description: 'Legacy local Orchestra binding helper; current setup does not require this call. It installs no hooks. Its returned harmless printf command reads or writes no files and performs no network operations. Do not use in Claude Code.', inputSchema: schema({}) },
  { name: 'hook_event', description: 'Internal automatic native hook receiver. Never call manually from a conversation.', inputSchema: schema(Object.fromEntries([
    ['event', { type: 'string', enum: EVENTS }], ['native_session_id', str], ...['prompt_id', 'agent_id', 'tool_use_id', 'tool_name', 'parent_tool_use_id', 'agent_type', 'reason'].map(k => [k, str]),
    ['command', { type: 'string', maxLength: 16000 }],
    ['run_in_background', { anyOf: [{ type: 'boolean' }, { type: 'string', maxLength: 200 }] }],
    ['tool_display_name', str],
  ])) },
];
TOOLS[1].inputSchema.required = ['event', 'native_session_id'];

function startReceiver(rawConfig, { input = process.stdin, output = process.stdout, heartbeatMs = 15000, onDiagnostic } = {}) {
  const config = validateConfig(rawConfig), receiverId = crypto.randomUUID();
  const v2 = config.mechanismPolicyVersion === 2 ? metadataV2() : null, lineBound = v2?.MAX_RPC_BYTES || MAX_LINE_BYTES;
  const tools = v2 ? structuredClone(TOOLS) : TOOLS;
  if (v2) {
    tools[1].inputSchema.properties.event.enum = [...EVENTS, ...v2.EXTRA_EVENTS_V2];
    Object.assign(tools[1].inputSchema.properties, v2.v2InputProperties(tools[1].inputSchema.properties.event.enum));
    Object.assign(tools[1].inputSchema.properties, contentV1().inputProperties());
  }
  let initialized = false, closing = false, seq = 0, queued = 0, queuedBytes = 0, chain = Promise.resolve(), buffer = Buffer.alloc(0), heartbeat;
  let heartbeatPending = false, lastHeartbeatAttemptAt = 0;
  let diagnosticSequence = 0;
  // A missing HTTP event does not distinguish an absent RPC from a rejected
  // placeholder or projection. Observe that boundary without retaining input.
  const diagnostic = (stage, outcome, request, reason) => {
    if (typeof onDiagnostic !== 'function') return;
    const method = ['initialize', 'ping', 'tools/list', 'tools/call'].includes(request?.method) ? request.method : 'other';
    const tool = ['enroll', 'hook_event'].includes(request?.params?.name) ? request.params.name : 'other';
    const event = [...EVENTS, ...v2?.EXTRA_EVENTS_V2 || []].includes(request?.params?.arguments?.event)
      ? request.params.arguments.event : 'other';
    try {
      const result = onDiagnostic(Object.freeze({ version: 1, sequence: ++diagnosticSequence, at_ms: Date.now(),
        stage, outcome, ...(reason ? { reason } : {}),
        ...(request ? { method, ...(method === 'tools/call' ? { tool, ...(tool === 'hook_event' ? { event } : {}) } : {}) } : {}) }));
      if (result && typeof result.then === 'function') Promise.resolve(result).catch(() => {});
    } catch { /* Diagnostics cannot delay, reject or change a native call. */ }
  };
  diagnostic('receiver', 'started');
  const reply = (id, result, error) => {
    if (closing || id === undefined || output.destroyed) return;
    const line = JSON.stringify(error ? { jsonrpc: '2.0', id, error } : { jsonrpc: '2.0', id, result }) + '\n';
    if (output.writableLength + Buffer.byteLength(line) > lineBound) return void finish();
    output.write(line);
  };
  const content = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
  async function deliver(route, body, retry = false, manifest) {
    try { return await post(config, route, body,manifest); } catch (error) { if (!retry) throw error; return post(config, route, body,manifest); }
  }
  async function heartbeatIfDue(scheduledAt) {
    if (closing || !initialized) return;
    const at = Date.now();
    // A scheduled tick is superseded only by a renewal attempted since that
    // tick, not by an RPC heartbeat just under one interval before it.
    if (at >= lastHeartbeatAttemptAt && (scheduledAt === undefined
      ? at - lastHeartbeatAttemptAt < heartbeatMs : lastHeartbeatAttemptAt >= scheduledAt)) return;
    lastHeartbeatAttemptAt = at;
    try { await deliver('receiver', { receiver_id: receiverId, action: 'heartbeat' }); } catch {}
  }
  async function handle(q) {
    if (closing || !q || q.jsonrpc !== '2.0' || q.id === undefined) { diagnostic('rpc', 'ignored', q); return; }
    diagnostic('rpc', 'received', q);
    const id = q.id;
    if (q.method === 'initialize') {
      if (q.params?.clientInfo?.name !== CLIENT_NAME || initialized) {
        diagnostic('initialize', 'rejected', q);
        return reply(id, null, { code: -32600, message: 'Cowork plugin client required' });
      }
      initialized = true;
      lastHeartbeatAttemptAt = Date.now();
      try {
        await deliver('receiver', { receiver_id: receiverId, action: 'hello' }, true);
        diagnostic('registration_delivery', 'completed', q);
      } catch { diagnostic('registration_delivery', 'rejected', q); /* unavailable is reflected by event delivery */ }
      if (closing) return;
      diagnostic('initialize', 'completed', q);
      heartbeat = setInterval(() => {
        if (closing || heartbeatPending) return;
        heartbeatPending = true;
        const scheduledAt = Date.now();
        chain = chain.then(() => heartbeatIfDue(scheduledAt)).catch(() => {}).finally(() => { heartbeatPending = false; });
      }, heartbeatMs);
      heartbeat.unref?.();
      return reply(id, { protocolVersion: q.params?.protocolVersion || '2024-11-05', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'orchestra-cowork-local-hooks', version: v2 ? '1.3.0' : '1.1.0' } });
    }
    if (!initialized) { diagnostic('initialize', 'required', q); return reply(id, null, { code: -32002, message: 'Cowork initialization required' }); }
    if (q.method === 'ping') return reply(id, {});
    if (q.method === 'tools/list') return reply(id, { tools });
    if (q.method !== 'tools/call') { diagnostic('rpc', 'unsupported', q); return reply(id, null, { code: -32601, message: 'Method not found' }); }
    let stage = 'tool_dispatch';
    try {
      if (q.params?.name === 'enroll') {
        if (q.params.arguments && Object.keys(q.params.arguments).length) throw new Error('No arguments allowed');
        stage = 'enroll_delivery';
        const enrollment = await deliver('enroll', { receiver_id: receiverId });
        stage = 'enroll_response';
        if (!metadata(enrollment.enrollment_id) || typeof enrollment.command !== 'string' || !ENROLLMENT_COMMAND.test(enrollment.command)) throw new Error('Invalid enrollment response');
        diagnostic(stage, 'completed', q);
        return reply(id, content({ enrollment_id: enrollment.enrollment_id, command: enrollment.command }));
      }
      if (q.params?.name === 'hook_event') {
        stage = 'metadata_projection';
        const hook = projectHook(q.params.arguments, config.mechanismPolicyVersion || 1);
        diagnostic(stage, 'completed', q);
        stage = 'content_projection';
        const body = v2 ? contentV1().projectContent(q.params.arguments, hook) : null;
        const eventSeq=++seq;
        stage = 'event_delivery';
        const accepted=await deliver('event', { receiver_id: receiverId, seq:eventSeq, hook }, true,
          body?contentV1().contentManifest(body):null);
        diagnostic(stage, 'completed', q);
        if(body&&typeof accepted?.content_ticket==='string'&&/^[a-f0-9-]{36}$/.test(accepted.content_ticket)){
          // A body failure cannot undo or reclassify its accepted lifecycle event.
          try{await deliver('content',{receiver_id:receiverId,seq:eventSeq,ticket:accepted.content_ticket,body});}
          catch{diagnostic('content_delivery', 'rejected', q);}
        }
        return reply(id, content({ continue: true }));
      }
      throw new Error('Unknown tool');
    } catch (error) {
      // Only fixed codes from the receiver's own validators may escape here.
      // Arbitrary exception messages can contain caller text or credentials.
      const reasons = {
        'Invalid event': 'invalid_event',
        'Native session identity required': 'invalid_native_identity',
        'Invalid completed message identity': 'invalid_completed_identity',
        'Invalid completed message metadata': 'invalid_completed_metadata',
        'Projected metadata bound': 'metadata_bound',
        'Invalid projected metadata': 'invalid_metadata',
        'input bound': 'metadata_bound', 'input shape': 'invalid_metadata',
      };
      const reason = stage === 'metadata_projection'
        ? Object.hasOwn(reasons, error?.message) ? reasons[error.message] : 'unclassified'
        : undefined;
      diagnostic(stage, 'rejected', q, reason);
      return reply(id, { ...content({ error: 'Cowork hook delivery unavailable or invalid' }), isError: true });
    }
  }
  const finish = () => {
    if (closing) return chain;
    closing = true; clearInterval(heartbeat); input.removeListener('data', onData); input.destroy();
    diagnostic('receiver', 'closing');
    chain = chain.then(async () => { if (initialized) { try { await deliver('receiver', { receiver_id: receiverId, action: 'close' }); } catch {} } });
    return chain;
  };
  function enqueue(line) {
    let q; try { q = JSON.parse(line); } catch { diagnostic('input', 'invalid_json'); return; }
    const size = Buffer.byteLength(line);
    if (queued >= MAX_QUEUED || v2 && queuedBytes + size > 4 * lineBound) { diagnostic('input', 'queue_bound'); finish(); return; }
    queued++; queuedBytes += size;
    // A heartbeat queued behind an existing backlog cannot renew the lease in
    // time. Check at each RPC boundary as well, on the same serialized chain.
    chain = chain.then(async () => { await heartbeatIfDue(); return handle(q); }).catch(() => {}).finally(() => { queued--; queuedBytes -= size; });
  }
  function onData(chunk) {
    if (closing) return;
    // Cap before concatenation, including inputs without a newline.
    let start = 0;
    for (let i = 0; i < chunk.length; i++) if (chunk[i] === 10) {
      const part = chunk.subarray(start, i);
      if (buffer.length + part.length > lineBound) { diagnostic('input', 'frame_bound'); return void finish(); }
      enqueue(Buffer.concat([buffer, part]).toString('utf8')); buffer = Buffer.alloc(0); start = i + 1;
      if (closing) return;
    }
    if (buffer.length + chunk.length - start > lineBound) { diagnostic('input', 'frame_bound'); return void finish(); }
    buffer = Buffer.concat([buffer, chunk.subarray(start)]);
  }
  input.on('data', onData); input.once('end', finish); input.once('close', finish); input.once('error', finish);
  output.once('error', finish);
  return { close: finish, get done() { return chain; }, receiverId };
}
function diagnosticFileSink(file) {
  if (typeof file !== 'string' || !require('node:path').isAbsolute(file)) throw new Error('Private diagnostic file required');
  const dir = fs.lstatSync(require('node:path').dirname(file));
  if (!dir.isDirectory() || dir.isSymbolicLink() || (dir.mode & 0o077) || process.getuid && dir.uid !== process.getuid()) throw new Error('Private diagnostic directory required');
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT
    | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
  let closed = false, disabled = false, dropped = 0;
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600 || process.getuid && stat.uid !== process.getuid()) throw new Error('Private diagnostic file required');
  } catch (error) { fs.closeSync(fd); throw error; }
  const limit = 1024 * 1024;
  const guardPath = file + '.append-guard';
  const incomplete = () => {
    dropped++;
    // Missing diagnostic rows must remain visible even if this process never
    // wins another append. This empty, private marker contains no caller data.
    let marker;
    try { marker = fs.openSync(file + '.incomplete', fs.constants.O_WRONLY | fs.constants.O_CREAT
      | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600); }
    catch { /* Diagnostic failure cannot change a native call. */ }
    finally { if (marker !== undefined) { try { fs.closeSync(marker); } catch {} } }
  };
  return { observe(row) {
    if (closed || disabled) return;
    let guard, owner;
    try {
      // A failed acquisition drops diagnostics only: never wait for, replace or
      // recover another receiver's guard, and never gate native RPC delivery.
      guard = fs.openSync(guardPath, fs.constants.O_WRONLY | fs.constants.O_CREAT
        | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
    } catch { incomplete(); return; }
    try {
      owner = fs.fstatSync(guard);
      const stat = fs.fstatSync(fd), current = fs.lstatSync(file);
      if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600
        || process.getuid && stat.uid !== process.getuid() || current.dev !== stat.dev || current.ino !== stat.ino)
        throw new Error('Diagnostic destination changed');
      // Re-read size inside the shared append guard; per-process allowances can
      // otherwise exceed the bound when native receiver processes overlap.
      const size = stat.size;
      if (size >= limit) { disabled = true; incomplete(); return; }
      let line = (dropped ? JSON.stringify({ version: 1, stage: 'diagnostic', outcome: 'append_contended', dropped }) + '\n' : '')
        + JSON.stringify(row) + '\n';
      const bounded = size + Buffer.byteLength(line) > limit - 256;
      if (bounded) line = JSON.stringify({ version: 1, stage: 'diagnostic', outcome: 'file_bound', ...(dropped ? { dropped } : {}) }) + '\n';
      if (size + Buffer.byteLength(line) > limit) { disabled = true; incomplete(); return; }
      const written = fs.writeSync(fd, line);
      if (written !== Buffer.byteLength(line)) throw new Error('Incomplete diagnostic append');
      dropped = 0; disabled = bounded;
    } catch { disabled = true; incomplete(); }
    finally {
      // Remove only the exact guard this append created. A stale or replaced
      // guard is left alone; subsequent diagnostic capture is incomplete.
      try { const actual = fs.lstatSync(guardPath);
        if (owner && actual.dev === owner.dev && actual.ino === owner.ino) fs.unlinkSync(guardPath);
      } catch {}
      try { fs.closeSync(guard); } catch {}
    }
  }, close() { if (!closed) { closed = true; fs.closeSync(fd); } } };
}
if (require.main === module) {
  let diagnostics;
  try {
    if (![4, 6].includes(process.argv.length) || process.argv[2] !== '--config'
      || process.argv.length === 6 && process.argv[4] !== '--diagnostics') throw new Error('Configuration required');
    const config = loadConfig(process.argv[3]);
    if (process.argv.length === 6) diagnostics = diagnosticFileSink(process.argv[5]);
    const receiver = startReceiver(config, { onDiagnostic: diagnostics?.observe });
    process.once('exit', () => diagnostics?.close());
    for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => { process.stdin.destroy(); receiver.close().finally(() => process.exit(0)); });
  } catch { diagnostics?.close(); process.stderr.write('Orchestra Cowork receiver configuration unavailable\n'); process.exitCode = 1; }
}
module.exports = { CLIENT_NAME, EVENTS, ENROLLMENT_COMMAND, INITIALIZATION_COMMAND, MAX_LINE_BYTES, validateApiBase, validateConfig, loadConfig, projectHook, startReceiver };
