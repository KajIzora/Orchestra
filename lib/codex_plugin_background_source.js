'use strict';

// Native Codex extension IPC, measured on openai.chatgpt 26.908.40401 / codex 0.154.0-alpha.6.2.
// Read-only: owner discovery, complete history and follower state. No agent/terminal/config RPC.
const question = require('./codex_plugin_question_interruption');
const capture = require('./codex_plugin_question_source_recording');
// Entry registration and immutable input tokens stay in the actual factory module.
// A helper caller cannot enroll a matching DTO or supply its own acquired bytes.
const questionCaptureEntries=new WeakMap(),questionCaptureInputs=new WeakMap();
const questionOriginalAcquisitions=new WeakSet();
function takeCodexPluginQuestionOriginalAcquisition(entry){const yes=questionOriginalAcquisitions.has(entry)&&isCodexPluginQuestionCaptureEntry(entry);questionOriginalAcquisitions.delete(entry);return yes;}
function isCodexPluginQuestionCaptureEntry(entry){const check=questionCaptureEntries.get(entry);return !!check&&check();}
function takeCodexPluginQuestionCaptureInput(token){const input=questionCaptureInputs.get(token);questionCaptureInputs.delete(token);return input||null;}
function questionCaptureInput(entry,kind,data){if(!questionCaptureEntries.has(entry)||!capture.acceptsInput(entry,kind))return;const token=Object.freeze({});
  if(Buffer.isBuffer(data.original))data={...data,original:Buffer.from(data.original)};
  questionCaptureInputs.set(token,Object.freeze({entry,route:'local',kind,...data}));capture.input(token);}

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { isDeepStrictEqual } = require('node:util');
const { assertAllowedCodexTranscriptPath, parseCodexRolloutName } = require('./codex_tracker');
const VERSION = '0.154.0-alpha.6.2';
const EXTENSION = 'openai.chatgpt-26.908.40401-darwin-arm64';
const SOURCE_PINS = Object.freeze({
  'out/extension.js': '820691c93be40e73f0929b633cddc694b41775050cd72283faba283e53941f4f',
  'webview/assets/app-initial-bca4f920746a.js': '9c43854dc714687bbbdab5895bc084a09681b97c998b3f612e30a7aeac97bfec',
  'webview/assets/app-initial-1e5ee25fb4ec.js': '0d3e38dbac570fefa5a0b0ecec3522308df74aa7b1fe538e1ea2490489347dd9',
});
const LEASE_MS = 10000;
const MAX_FRAME = 8 * 1024 * 1024;
const MAX_STATE = 8 * 1024 * 1024;
const MAX_MESSAGES = 2000;
const MAX_CONNECTION_BYTES = 32 * 1024 * 1024;
const MAX_CHILD_SOURCES = 4;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const ROLLOUT_ALIAS = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?:_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})?$/i;
const BAD_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const hash = v => crypto.createHash('sha256').update(typeof v === 'string' ? v : JSON.stringify(v)).digest('hex');
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const object = v => v && typeof v === 'object' && !Array.isArray(v);
function safeTree(value, depth = 0, budget = { nodes: 0 }) {
  if (++budget.nodes > 100000 || depth > 40) throw Error('native-state-limit');
  if (value && typeof value === 'object') for (const k of Object.keys(value)) {
    if (BAD_KEYS.has(k)) throw Error('unsafe-native-key');
    safeTree(value[k], depth + 1, budget);
  }
  return value;
}
function clone(v) { return JSON.parse(JSON.stringify(v)); }

// The picker can expose the rollout basename before the first canonical UUID
// hook. Only the exact local root path plus its native root header qualifies
// that alias for an IPC conversation ID. The raw watch still keys the lease.
function pluginThreadForWatch(w, resolved, meta, home) {
  if (!object(w) || !object(meta) || !UUID.test(meta.id || '')) return '';
  for (const key of ['parent_thread_id', 'parentThreadId']) if (meta[key] != null && meta[key] !== '') return '';
  if (meta.is_subagent === true || meta.isSubagent === true
    || ['thread_source', 'threadSource'].some(key => typeof meta[key] === 'string' && meta[key].toLowerCase() === 'subagent')) return '';
  for (const key of ['session_id', 'sessionId', 'thread_id', 'threadId', 'conversation_id', 'conversationId']) {
    if (meta[key] != null && meta[key] !== '' && meta[key] !== meta.id) return '';
  }
  if (UUID.test(w.session_id || '')) return meta.id === w.session_id ? w.session_id : '';
  if (w.kind !== 'ide_agent' || w.provider !== 'codex' || !ROLLOUT_ALIAS.test(w.session_id || '') || parseCodexRolloutName(w.session_id)?.thread_id !== meta.id.toLowerCase()
    || !path.isAbsolute(resolved || '') || w.transcript_path !== resolved || path.basename(resolved) !== `${w.session_id}.jsonl`) return '';
  try { if (assertAllowedCodexTranscriptPath(resolved, home) !== resolved) return ''; } catch { return ''; }
  if (w.transcriptPath != null && w.transcriptPath !== '' && w.transcriptPath !== resolved) return '';
  if (w.sessionId != null && w.sessionId !== '' && w.sessionId !== w.session_id && w.sessionId !== meta.id) return '';
  for (const key of ['conversation_id', 'conversationId']) if (w[key] != null && w[key] !== '' && w[key] !== w.session_id && w[key] !== meta.id) return '';
  for (const key of ['thread_id', 'threadId']) if (w[key] != null && w[key] !== '' && w[key] !== meta.id) return '';
  for (const key of ['rollout_path', 'rolloutPath']) if (meta[key] != null && meta[key] !== '' && meta[key] !== resolved) return '';
  return meta.id;
}

const META_KEYS = ['id','session_id','sessionId','thread_id','threadId','conversation_id','conversationId','parent_thread_id','parentThreadId',
  'thread_source','threadSource','is_subagent','isSubagent','source','originator','cli_version','cwd','host','remote_host','remoteHost',
  'execution_mode','executionMode','rollout_path','rolloutPath','agent_path','agent_nickname','agent_role'];
function pluginMetadataFacts(meta) {
  return Object.fromEntries(META_KEYS.filter(k=>own(meta,k)).map(k=>[k,clone(meta[k])]));
}
const watchKey = (w, resolved) => JSON.stringify([w.session_id, resolved, w.linked_at || '', w.stream_optin !== false]);
/** Exact native root -> ancestor -> child chain; the original watch remains the lease owner. */
function pluginChildBindingForWatch(w, context, home) {
  const root=context?.rootMeta, rootPath=context?.rootPath, child=context?.meta, childPath=context?.path;
  if (!object(w)||w.kind!=='ide_agent'||w.provider!=='codex'||w.surface!=='plugin'||(w.source&&w.source!=='local')
    ||w.host||w.remote_host||w.remoteHost||w.execution_mode==='cloud'||w.executionMode==='cloud'||!object(root)||!object(child)||rootPath!==w.transcript_path) return null;
  const rootThread=pluginThreadForWatch(w,rootPath,root,home);
  if (!rootThread||root.source!=='vscode'||root.originator!=='codex_vscode'||root.cli_version!==VERSION||!path.isAbsolute(root.cwd||'')
    ||(w.workspace_path&&w.workspace_path!==root.cwd)||!Array.isArray(context.ancestors||[])
    ||(context.ancestors||[]).length>32) return null;
  if(['host','remote_host','remoteHost'].some(k=>root[k]&&root[k]!=='local')
    ||['execution_mode','executionMode'].some(k=>root[k]&&root[k]!=='local')
    ||['thread_source','threadSource'].some(k=>root[k]!=null&&!['user','root'].includes(root[k]))
    ||['rollout_path','rolloutPath'].some(k=>root[k]!=null&&root[k]!==rootPath)
    ||(w.transcriptPath&&w.transcriptPath!==rootPath)
    ||['conversation_id','conversationId','thread_id','threadId','sessionId'].some(k=>w[k]&&![w.session_id,rootThread].includes(w[k])))return null;
  const chain=[{path:rootPath,meta:root},...(context.ancestors||[]),{path:childPath,meta:child}],seen=new Set([rootThread]);
  let parent=rootThread,parentAgentPath='/root',depth=0;
  for (const node of chain) {
    const m=node?.meta;
    if (!object(m)||!UUID.test(m.id||'')||m.originator!=='codex_vscode'||m.cli_version!==VERSION||m.cwd!==root.cwd) return null;
    const alias=path.basename(node.path||'','.jsonl');
    try { if(assertAllowedCodexTranscriptPath(node.path,home)!==node.path||!ROLLOUT_ALIAS.test(alias)
      ||parseCodexRolloutName(alias)?.thread_id!==m.id.toLowerCase()) return null; } catch { return null; }
    if (node===chain[0]) continue;
    depth++;
    const source=m.source,spawn=object(source)&&Object.keys(source).length===1&&object(source.subagent)&&source.subagent.thread_spawn;
    if (!object(spawn)||Object.keys(source.subagent).length!==1||Object.keys(spawn).some(k=>!['parent_thread_id','depth','agent_path','agent_nickname','agent_role'].includes(k))
      ||spawn.parent_thread_id!==parent||m.parent_thread_id!==parent||m.session_id!==rootThread||m.thread_source!=='subagent'
      ||spawn.depth!==depth||!/^\/root(?:\/[A-Za-z0-9_.-]+)+$/.test(spawn.agent_path||'')
      ||!spawn.agent_path.startsWith(parentAgentPath+'/')||spawn.agent_path.split('/').length!==depth+2
      ||spawn.agent_path.split('/').some(p=>p==='.'||p==='..')||seen.has(m.id)
      ||['host','remote_host','remoteHost'].some(k=>m[k]&&m[k]!=='local')
      ||['execution_mode','executionMode'].some(k=>m[k]&&m[k]!=='local')
      ||['thread_id','threadId','conversation_id','conversationId'].some(k=>m[k]!=null&&m[k]!==m.id)
      ||(m.sessionId!=null&&m.sessionId!==rootThread)||(m.parentThreadId!=null&&m.parentThreadId!==parent)
      ||(m.threadSource!=null&&m.threadSource!=='subagent')||m.is_subagent===false||m.isSubagent===false
      ||['agent_path','agent_nickname','agent_role'].some(k=>m[k]!=null&&m[k]!==spawn[k])
      ||['rollout_path','rolloutPath'].some(k=>m[k]!=null&&m[k]!==node.path)) return null;
    seen.add(m.id);parent=m.id;parentAgentPath=spawn.agent_path;
  }
  const headers=chain.map(n=>({path:n.path,meta:pluginMetadataFacts(n.meta)}));
  return {thread:child.id,root_thread:rootThread,parent_thread:child.parent_thread_id,child:true,cwd:root.cwd,path:childPath,
    native_source:{subAgent:{thread_spawn:clone(child.source.subagent.thread_spawn)}},headers,
    key:JSON.stringify([watchKey(w,rootPath),child.id,hash(headers)])};
}
/** Recheck the actual first headers without following symlinks; never substitute a root header for a child. */
async function qualifyChildHeaders(binding) {
  if (!binding.child) return;
  for(const expected of binding.headers) {
    if(await fs.promises.realpath(expected.path)!==expected.path) throw Error('child-header-path');
    const fh=await fs.promises.open(expected.path,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
    try {const before=await fh.stat();if(!before.isFile())throw Error('child-header-file');
      const b=Buffer.alloc(256*1024),{bytesRead}=await fh.read(b,0,b.length,0),end=b.indexOf(10);
      if(end<0||end>=bytesRead)throw Error('child-header-incomplete');
      const r=JSON.parse(b.subarray(0,end).toString('utf8')),after=await fh.stat();
      if(before.dev!==after.dev||before.ino!==after.ino||r.type!=='session_meta'
        ||!isDeepStrictEqual(pluginMetadataFacts(r.payload||{}),expected.meta))throw Error('child-header-custody');
    } finally {await fh.close();}
  }
}
function applyPatches(state, patches) {
  if (!Array.isArray(patches) || patches.length > 2000) throw Error('patch-limit');
  const next = clone(state);
  for (const p of patches) {
    if (!p || !['add', 'replace', 'remove'].includes(p.op) || !Array.isArray(p.path) || !p.path.length || p.path.length > 40) throw Error('patch-shape');
    let target = next;
    for (let i = 0; i < p.path.length; i++) {
      const key = p.path[i];
      if (!(typeof key === 'string' || Number.isSafeInteger(key)) || BAD_KEYS.has(String(key))) throw Error('patch-key');
      if (!target || typeof target !== 'object') throw Error('patch-parent');
      if (Array.isArray(target) && (!Number.isSafeInteger(key) || key < 0 || key > target.length)) throw Error('patch-index');
      if (i !== p.path.length - 1) { if (!own(target, key)) throw Error('patch-missing-parent'); target = target[key]; continue; }
      if (p.op !== 'add' && !own(target, key)) throw Error('patch-missing-target');
      if (p.op === 'remove') { if (Array.isArray(target)) target.splice(key, 1); else delete target[key]; }
      else {
        safeTree(p.value);
        if (Array.isArray(target) && p.op === 'add') target.splice(key, 0, clone(p.value));
        else target[key] = clone(p.value);
      }
    }
  }
  if (Buffer.byteLength(JSON.stringify(next)) > MAX_STATE) throw Error('native-state-limit');
  return safeTree(next);
}
/** Only complete canonical history is a census. `turns` is empty in real paginated snapshots. */
function commandItems(state, binding) {
  if (!object(state) || state.id !== binding.thread || state.sessionId !== (binding.child?binding.root_thread:binding.thread) || state.hostId !== 'local'
    || state.originator !== 'codex_vscode' || (binding.child?!isDeepStrictEqual(state.source,binding.native_source):state.source !== 'vscode')
    || state.cwd !== binding.cwd || state.rolloutPath !== binding.path) throw Error('native-binding');
  const h = state.turnHistory?.kind === 'canonical' && state.turnHistory.history;
  if (!object(h) || h.isComplete !== true || !Number.isSafeInteger(h.generation) || !object(h.entitiesByKey) || !Array.isArray(h.islands)
    || h.islands.length !== 1 || state.turnsPagination?.hasLoadedOldest !== true || state.turnsPagination?.isLoadingOlder !== false
    || state.turnsPagination?.olderCursor != null) throw Error('incomplete-history');
  const island = h.islands[0];
  if (!Array.isArray(island.entries) || island.entries.length > 2000 || island.olderBoundary?.status !== 'exhausted' || island.newerBoundary?.status !== 'exhausted') throw Error('history-boundaries');
  const keys = new Set(), ids = new Set(), items = [];
  for (const e of island.entries) {
    if (!object(e) || typeof e.value !== 'string' || BAD_KEYS.has(e.value) || keys.has(e.value) || !own(h.entitiesByKey, e.value)) throw Error('history-entry');
    keys.add(e.value); const turn = h.entitiesByKey[e.value];
    if (!object(turn) || turn.params?.threadId !== binding.thread || !Array.isArray(turn.items)
      || !UUID.test(turn.turnId) && !(turn.turnId == null && !turn.items.some(item => item?.type === 'commandExecution'))) throw Error('turn-binding');
    for (const item of turn.items) {
      if (item?.type !== 'commandExecution') continue;
      if (!/^[0-9]{1,12}$/.test(String(item.processId || '')) || typeof item.id !== 'string' || item.id.length > 256
        || item.source !== 'unifiedExecStartup' || typeof item.command !== 'string' || item.command.length > 65536
        || item.cwd !== binding.cwd || !['inProgress', 'completed', 'failed', 'interrupted', 'declined'].includes(item.status)) throw Error('command-shape');
      if (ids.has(String(item.processId))) throw Error('ambiguous-process-id');
      ids.add(String(item.processId)); items.push({ ...item, native_turn_id: turn.turnId, native_started_ms: turn.commandExecutionStartedAtMsById?.[item.id] ?? null });
      if (items.length > 4096) throw Error('command-limit');
    }
  }
  if (Object.keys(h.entitiesByKey).some(k => !keys.has(k))) throw Error('unindexed-history');
  return items;
}
/** Idle is native evidence, not the absence of an observed job or model activity. */
function pluginCanonicalIdle(state) {
  const h = state?.turnHistory?.kind === 'canonical' && state.turnHistory.history;
  if (state?.threadRuntimeStatus?.type !== 'idle' || !h || h.isComplete !== true || h.islands?.length !== 1) return false;
  const entries = h.islands[0].entries, last = entries?.at(-1), turn = last && h.entitiesByKey?.[last.value];
  if (!UUID.test(turn?.turnId) || !['completed', 'failed', 'interrupted'].includes(turn.status)) return false;
  return !Object.values(h.entitiesByKey).some(t => t.items?.some(i => i.type === 'commandExecution' && i.status === 'inProgress'));
}
// Shared across all watches: stat-qualified exact bytes are hashed once per native file identity.
const qualificationCache = new Map();
const statIdentity = st => [st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs].join(':');
async function qualifyExtension(home, { sourcePins = SOURCE_PINS, readFile = fs.promises.readFile.bind(fs.promises) } = {}) {
  const extension = path.join(home, '.cursor/extensions', EXTENSION);
  const cacheKey = extension + ':' + hash(sourcePins);
  let cached = qualificationCache.get(cacheKey);
  if (!cached) { cached = { flight: null, signature: null, value: null }; qualificationCache.set(cacheKey, cached);
    if (qualificationCache.size > 8) { const idle = [...qualificationCache].find(([key, entry]) => key !== cacheKey && !entry.flight); if (idle) qualificationCache.delete(idle[0]); } }
  if (cached.flight) return cached.flight;
  cached.flight = (async () => {
    const relatives = Object.keys(sourcePins), before = await Promise.all(relatives.map(f => fs.promises.stat(path.join(extension, f))));
    if (before.some(st => st.size > 12 * 1024 * 1024 || !st.isFile())) throw Error('extension-source-limit');
    const signature = before.map(statIdentity).join('|');
    if (signature === cached.signature && cached.value) return cached.value;
    const pins = {};
    for (const relative of relatives) {
      const digest = hash(await readFile(path.join(extension, relative), 'utf8'));
      if (digest !== sourcePins[relative]) throw Error('unqualified-extension-source');
      pins[relative] = digest;
    }
    const after = await Promise.all(relatives.map(f => fs.promises.stat(path.join(extension, f))));
    if (after.map(statIdentity).join('|') !== signature) throw Error('extension-source-changed-during-read');
    const value = Object.freeze({ extension, binary: path.join(extension, 'bin/macos-aarch64/codex'), source_pins: Object.freeze(pins) });
    cached.signature = signature; cached.value = value; return value;
  })();
  try { return await cached.flight; } finally { cached.flight = null; }
}

function exec(command, args) { return new Promise((resolve, reject) => execFile(command, args, { timeout: 3000, maxBuffer: 1 << 20, env: { ...process.env, LC_ALL: 'C' } }, (e, out) => e ? reject(e) : resolve(String(out)))); }
async function producerFor(file, binary) {
  const out = await exec('lsof', ['-F', 'pc', '--', file]);
  const pids = [...out.matchAll(/^p(\d+)$/gm)].map(m => Number(m[1])).slice(0, 32);
  if (!pids.length) throw Error('plugin-producer-missing');
  const rows = await exec('ps', ['-p', pids.join(','), '-o', 'pid=,lstart=,command=']);
  const producers = [];
  for (const line of rows.split('\n')) {
    const m = /^\s*(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d+:\d+:\d+\s+\d{4})\s+(.*)$/.exec(line);
    if (!m || !pids.includes(Number(m[1])) || !m[3].startsWith(binary + ' ') || !/ app-server(?: |$)/.test(m[3])) continue;
    const start = Date.parse(m[2]); if (Number.isFinite(start)) producers.push({ pid: Number(m[1]), started_ms: start, command: m[3] });
  }
  if (producers.length !== 1) throw Error('plugin-producer-ambiguous');
  return producers[0];
}
function createCodexPluginBackgroundSource(options = {}) {
  const home = options.homeDir || os.homedir(), now = options.now || Date.now;
  const socketPath = path.join(home, '.codex/ipc/ipc.sock');
  const sources = new Map(), childKeys = new Map(); let closed = false;
  const qualify = options.qualifyExtension || (() => qualifyExtension(home));
  const producer = options.readProducer || producerFor;
  const connect = options.connect || (p => net.createConnection(p));
  const statSocket = options.statSocket || (() => fs.promises.stat(socketPath));
  const requestMs = options.requestTimeoutMs || 1500;
  // Offline audit is a descriptor-safe data sink, never a callback or authority port.
  const auditValue=require('node:util').types.isProxy(options)?null:Object.getOwnPropertyDescriptor(options,'questionClockAudit')?.value;
  const clockAudit=Array.isArray(auditValue)&&!require('node:util').types.isProxy(auditValue)&&Object.getPrototypeOf(auditValue)===Array.prototype?auditValue:null;
  function questionClock(entry,slot,value){if(clockAudit)try{const n=Object.getOwnPropertyDescriptor(clockAudit,'length')?.value;if(Number.isSafeInteger(n)&&n<2000)Object.defineProperty(clockAudit,String(n),{value:Object.freeze({slot,value}),enumerable:true,configurable:true});}catch{}return capture.clock(entry,slot,value);}

  const questionReceipts = new WeakMap();
  function questionCurrent(s, scope) {
    const at = questionClock(s,'question-current',now());
    return sources.get(s.id) === s && !closed && !s.closed && s.available && s.socket?.writable === true
      && at >= s.lease && at - s.lease <= LEASE_MS + 2000 && s.questionScope === scope
      && s.questionWatch?.stream_optin !== false && question.watchKey(s.questionWatch) === s.questionWatchKey
      && JSON.stringify(s.binding) === s.questionBinding;
  }
  function consumeQuestionInterruption(receipt, scope, commit) {
    const attempt=capture.attempt(receipt,scope);let result=false;
    try { const ticket = questionReceipts.get(receipt); questionReceipts.delete(receipt);
      if (!ticket || ticket.scope !== scope || typeof commit !== 'function' || !questionCurrent(ticket.s, scope)
        || ticket.s.questionFact !== ticket.fact || ticket.s.revision !== ticket.revision) return false;
      return result=commit(ticket.fact, () => questionCurrent(ticket.s, scope)
        && ticket.s.questionFact === ticket.fact && ticket.s.revision === ticket.revision) === true;
    } finally { capture.attempted(attempt,result);capture.flushReceipt(receipt); }
  }
  function offerQuestion(s) {
    if (!s.questionScope || !s.questionFact || s.questionOffered === s.questionFact || !questionCurrent(s, s.questionScope)) return;
    const scope = s.questionScope, fact = s.questionFact, receipt = Object.freeze({}); s.questionOffered = fact;
    questionReceipts.set(receipt, { s, scope, fact, revision: s.revision });
    capture.issue(s,receipt,scope,fact);
    native(s,{source_kind:question.KIND,phase:'projected',...fact,owner_client_id:s.owner,native_authority:false,mapper_supported:false});
    if(!questionCurrent(s,scope)){questionReceipts.delete(receipt);return;}
    try { options.onQuestionInterruption?.(s.id, scope, receipt, consumeQuestionInterruption); } catch { questionReceipts.delete(receipt); }
  }

  const native = (s, payload) => { capture.flush(s);try { const b=s.binding;options.onNativeSource?.({ task_id: s.id,
    source_kind:b.child?'codex-plugin-child-ipc':'codex-plugin-ipc',...(b.child?{agent_id:b.thread}:{}), observed_at_ms: questionClock(s,'native-observed',now()),
    binding:b.child?{thread:b.thread,root_thread:b.root_thread,parent_thread:b.parent_thread,cwd:b.cwd,path:b.path,key:b.key}:clone(b),
    source_pins: s.qualification?.source_pins, owner_client_id: s.owner, ...payload }); } catch { /* recording cannot affect tracking */ } };
  function revoke(s, reason, intentionalIdle = false, requestMethod = null) {
    if (s.closed) return; s.closed = true; s.available = false; s.reason = reason; s.retryAt = questionClock(s,'source-retry',now());
    try { if (s.client && s.owner && s.socket?.writable) send(s, { type: 'broadcast', method: 'thread-stream-following-changed', version: 1,
      sourceClientId: s.client, targetClientIds: [s.owner], params: { conversationId: s.binding.thread, hostId: 'local', following: false } }); } catch {}
    for (const p of s.pending.values()) { clearTimeout(p.timer); p.reject(Error(reason)); } s.pending.clear(); s.socket?.destroy();
    capture.note(s,'source-result',{available:false});
    native(s, { source_status: intentionalIdle ? 'idle' : 'unavailable', reason,
      ...(reason==='ipc-request-timeout'&&['initialize','thread-owner-discovery','thread-follower-load-complete-history'].includes(requestMethod)?{request_method:requestMethod}:{}) });
    capture.endEntry(s, 'source-revoked');
    try { if (!intentionalIdle) options.onUnavailable?.(s.id, s.binding.key, reason, s.binding.child?s.binding.thread:''); } catch {}
  }
  function send(s, message) {
    const b = Buffer.from(JSON.stringify(message)), h = Buffer.alloc(4); h.writeUInt32LE(b.length); s.socket.write(Buffer.concat([h, b]));
    questionCaptureInput(s,message.method==='thread-stream-following-changed'&&message.params?.following===false?'local-stop':'local-control',{direction:'send',raw:b.toString('utf8'),original:b,method:message.method});
  }
  function request(s, method, params, target) {
    if (!['initialize', 'thread-owner-discovery', 'thread-follower-load-complete-history'].includes(method)) return Promise.reject(Error('method-refused'));
    return new Promise((resolve, reject) => {
      const id = crypto.randomUUID(), timer = setTimeout(() => { s.pending.delete(id);capture.note(s,'control-timeout',{method,request_id:id});reject(Object.assign(Error('ipc-request-timeout'),{request_method:method})); }, requestMs); timer.unref?.();
      s.pending.set(id, { resolve, reject, timer, method });
      send(s, { type: 'request', requestId: id, sourceClientId: s.client || 'uninitialized', version: method === 'initialize' ? 0 : 1,
        method, params, ...(target ? { targetClientId: target } : {}), timeoutMs: requestMs });
    });
  }
  function message(s, m, raw, original) {
    if (m.type === 'response' && s.pending.has(m.requestId)) {
      const p = s.pending.get(m.requestId); s.pending.delete(m.requestId); clearTimeout(p.timer);
      if (m.resultType !== 'success' || m.method !== p.method) p.reject(Error('ipc-response-refused'));
      else p.resolve(m); questionCaptureInput(s,'local-control',{direction:'receive',raw,original,method:p.method});return;
    }
    if (m.type === 'broadcast' && m.method === 'client-status-changed' && m.params?.clientId === s.owner && m.params.status === 'disconnected') throw Error('ipc-owner-disconnected');
    if (m.type !== 'broadcast' || m.method !== 'thread-stream-state-changed' || m.params?.conversationId !== s.binding.thread) return;
    if (m.version !== 11 || m.sourceClientId !== s.owner || m.params.hostId !== 'local') throw Error('ipc-owner-or-host');
    questionCaptureInput(s,'local-broadcast',{raw,original});
    native(s, { raw_message: raw, source_sha256: hash(raw), source_status: 'candidate' });
    questionCaptureInput(s,'local-coverage',{messages:s.messages,bytes:s.bytes,buffer_bytes:s.buffer.length,stage:'before-change'});
    const c = m.params.change;
    if (!object(c) || !Number.isSafeInteger(c.revision) || c.revision < 0) throw Error('revision-shape');
    if (c.type === 'snapshot') {
      if (s.revision != null && c.revision < s.revision) throw Error('revision-regression');
      s.state = safeTree(c.conversationState); s.revision = c.revision;
    } else if (c.type === 'patches') {
      if (!s.state || c.baseRevision !== s.revision || c.revision !== s.revision + 1) throw Error('revision-gap');
      s.state = applyPatches(s.state, c.patches); s.revision = c.revision;
    } else throw Error('change-shape');
    try { s.items = commandItems(s.state, s.binding); }
    catch (e) { if (!['incomplete-history', 'history-boundaries'].includes(e.message)) throw e; s.items = null; s.available = false; }
    s.observed = questionClock(s,'question-observed',now());
    if (!s.binding.child) { const fact = s.questionHistory.observe(s.state, s.binding, s.revision, s.observed);
      s.questionFact = fact ? Object.freeze({...fact,path:s.binding.path,source_host:''}) : null; }
    native(s, { source_sha256: hash(raw), revision: s.revision, source_status: 'observed' });
    if (!s.binding.child) offerQuestion(s);
  }
  async function socketIdentity(s) {
    const st = await statSocket();
    if (!st.isSocket() || st.uid !== process.getuid() || (st.mode & 0o077)) throw Error('ipc-socket-owner');
    questionCaptureInput(s,'local-socket',{value:st});
    return `${st.dev}:${st.ino}`;
  }
  async function refresh(s) {
    capture.beginEntry(s,s.questionScope||s.questionRecordingScope,s.id,s.questionWatch,options,'local');
    const operation=capture.operation(s,'local-refresh');try {
    if (s.closed) throw Error(s.reason);
    await qualifyChildHeaders(s.binding);
    const qualified = await qualify();questionCaptureInput(s,'local-qualified',{value:qualified});
    if (qualified.binary !== s.qualification.binary || hash(qualified.source_pins) !== hash(s.qualification.source_pins)) throw Error('extension-source-replaced');
    if (await socketIdentity(s) !== s.socketIdentity) throw Error('ipc-socket-replaced');
    const p = await producer(s.binding.path, s.qualification.binary);questionCaptureInput(s,'local-producer',{value:p});
    if (s.producer && (p.pid !== s.producer.pid || p.started_ms !== s.producer.started_ms)) throw Error('plugin-producer-replaced');
    s.producer = p;
    const owner = await request(s, 'thread-owner-discovery', { hostId: 'local', conversationId: s.binding.thread }, s.owner);
    if (!UUID.test(owner.handledByClientId) || s.owner && owner.handledByClientId !== s.owner) throw Error('ipc-owner-replaced');
    s.owner = owner.handledByClientId;
    send(s, { type: 'broadcast', method: 'thread-stream-following-changed', version: 1, sourceClientId: s.client, targetClientIds: [s.owner],
      params: { conversationId: s.binding.thread, hostId: 'local', following: true } });
    const history = await request(s, 'thread-follower-load-complete-history', { conversationId: s.binding.thread }, s.owner);
    if (history.handledByClientId !== s.owner || !Number.isSafeInteger(history.result?.revision) || s.revision < history.result.revision || !s.items) throw Error('history-snapshot-missing');
    s.lease = questionClock(s,'source-lease',now()); s.available = true;
    capture.note(s,'source-result',{available:true});
    native(s, { source_status: 'available', producer: clone(p), history_response: clone(history), revision: s.revision });
    if (!s.binding.child) offerQuestion(s);
    } finally {capture.settle(operation,'settled');capture.flush(s);}
  }
  async function open(s) {
    capture.beginEntry(s,s.questionScope||s.questionRecordingScope,s.id,s.questionWatch,options,'local');
    const operation=capture.operation(s,'local-open');try {
    await qualifyChildHeaders(s.binding);
    s.qualification = await qualify();questionCaptureInput(s,'local-qualified',{value:s.qualification}); s.socketIdentity = await socketIdentity(s);
    if (s.closed) throw Error('closed-before-connect');
    s.socket = connect(socketPath); s.buffer = Buffer.alloc(0);
    s.socket.on('data', d => { try {
      if (s.closed) return; s.bytes += d.length; if (s.bytes > MAX_CONNECTION_BYTES) throw Error('ipc-byte-limit');
      questionCaptureInput(s,'local-chunk',{original:d});
      s.buffer = Buffer.concat([s.buffer, d]);
      while (s.buffer.length >= 4) {
        const n = s.buffer.readUInt32LE(0); if (!n || n > MAX_FRAME) throw Error('ipc-frame-limit'); if (s.buffer.length < n + 4) break;
        const original=s.buffer.subarray(4,n+4),raw=original.toString('utf8'); s.buffer = s.buffer.subarray(n + 4);
        if (++s.messages > MAX_MESSAGES) throw Error('ipc-message-limit'); message(s, safeTree(JSON.parse(raw)), raw, original);
      }
    } catch (e) { revoke(s, e.message); } });
    s.socket.on('error', () => revoke(s, 'ipc-error')); s.socket.on('close', () => revoke(s, 'ipc-disconnected'));
    await new Promise((resolve, reject) => { const t = setTimeout(() => reject(Error('ipc-connect-timeout')), requestMs); t.unref?.();
      s.socket.once('connect', () => { clearTimeout(t); resolve(); }); s.socket.once('error', e => { clearTimeout(t); reject(e); }); });
    const init = await request(s, 'initialize', { clientType: 'orchestra-plugin-background-read' });
    if (!UUID.test(init.result?.clientId)) throw Error('ipc-client-id'); s.client = init.result.clientId;
    await refresh(s);
    } finally {capture.settle(operation,'settled');capture.flush(s);}
  }
  const bindingKey = watchKey;
  async function readScope(taskId, w, context, child=false) {
    const id = String(taskId), m = context.meta || {}, resolved = context.path;
    if (w.stream_optin === false || w.clear_cancelled) { drop(id); return { available: false, reason: 'plugin-consent-or-cancel' }; }
    // A local frontend being shared does not qualify a remote source/producer. Fail closed for SSH.
    const childBinding=child?pluginChildBindingForWatch(w,context,home):null;
    if(child&&!childBinding){dropChildren(id);return {available:false,reason:'unqualified-plugin-child-route'};}
    const thread = child?childBinding?.thread:pluginThreadForWatch(w, resolved, m, home);
    if (closed || w.surface !== 'plugin' || w.execution_mode === 'cloud' || (w.source && w.source !== 'local') || w.host || w.remote_host || !thread
      || m.originator !== 'codex_vscode' || m.cli_version !== VERSION || (!child&&m.source !== 'vscode') || !path.isAbsolute(m.cwd || '')) return { available: false, reason: 'unqualified-plugin-route' };
    let slot=id;
    if(child){let keys=childKeys.get(id);if(!keys){keys=new Map();childKeys.set(id,keys);}
      if(!keys.has(thread)){if(keys.size>=MAX_CHILD_SOURCES)return {available:false,reason:'plugin-child-source-limit'};keys.set(thread,Symbol(thread));}
      slot=keys.get(thread);
    }
    const key = child?childBinding.key:bindingKey(w, resolved); let s = sources.get(slot);
    if (s && s.binding.key !== key) { revoke(s, 'plugin-relinked'); sources.delete(slot);if(!child)dropChildren(id); s = null; }
    if (s?.closed && now() - s.retryAt < LEASE_MS) return { available: false, reason: s.reason };
    if (!s || s.closed) {
      if (!s && sources.size >= 16) return { available: false, reason: 'plugin-source-limit' };
      s = { id, binding: childBinding||{ thread, cwd: m.cwd, path: resolved, key }, pending: new Map(), closed: false, available: false,
        bytes: 0, messages: 0, revision: null, items: null, state: null, attempt: questionClock(null,'entry-attempt',now()), lease: -Infinity, observed: null };
      s.questionHistory = question.createQuestionHistory(); s.questionBinding = JSON.stringify(s.binding);
      s.questionScope = context.questionScope || null; s.questionRecordingScope=context.recordingScope||null; s.questionWatch = w; s.questionWatchKey = question.watchKey(w);
      questionCaptureEntries.set(s,()=>sources.get(slot)===s&&!s.binding.child);questionOriginalAcquisitions.add(s);
      sources.set(slot, s); s.flight = open(s);questionCaptureInput(s,'factory-context',{context,home});
    } else if (!s.flight) {
      // A coalesced waiter cannot lend a new task scope to the original flight.
      if (s.questionScope !== (context.questionScope || null) || s.questionWatch !== w) {
        s.questionHistory.clear(); s.questionFact = null; s.questionOffered = null;
      }
      s.questionScope = context.questionScope || null; s.questionWatch = w; s.questionWatchKey = question.watchKey(w);
      if(capture.attachEntry(s,s.questionScope||s.questionRecordingScope,s.id,s.questionWatch,options,'local'))questionCaptureInput(s,'factory-context',{context,home});
      if (questionClock(s,'refresh-before',now()) < s.lease || questionClock(s,'refresh-age',now()) - s.lease >= LEASE_MS) s.flight = refresh(s);
    }
    if (s.flight) { try { await s.flight; } catch (e) { revoke(s, e.message, false, e.request_method); } finally { s.flight = null; } }
    if(!child)capture.warm(s,context.questionScope,id,w,options);
    if (sources.get(slot) !== s || s.closed || !s.available) return { available: false, reason: s.reason || 'plugin-source-unavailable' };
    questionCaptureInput(s,'factory-return',{available:true,revision:s.revision});
    return { available: true, items: clone(s.items), observed_at_ms: s.observed, source_sha256: hash(s.state), revision: s.revision, holder_started_ms: s.producer.started_ms,
      ...(child?{binding_key:s.binding.key}:{}),native_idle: pluginCanonicalIdle(s.state), native_idle_turn_id: pluginCanonicalIdle(s.state) ? s.state.turnHistory.history.entitiesByKey[s.state.turnHistory.history.islands[0].entries.at(-1).value].turnId : null };
  }
  const read=(id,w,context)=>readScope(id,w,context,false);
  const readChild=(id,w,context)=>readScope(id,w,context,true);
  function available(id, w, resolved) { const s = sources.get(String(id)); return !!s && !s.closed && s.available && s.binding.key === bindingKey(w, resolved)
    && now() >= s.lease && now() - s.lease <= LEASE_MS + 2000 && s.socket?.writable === true; }
  function childAvailable(id,w,context){const b=pluginChildBindingForWatch(w,context,home),slot=b&&childKeys.get(String(id))?.get(b.thread),s=slot&&sources.get(slot);
    return !!s&&!s.closed&&s.available&&s.binding.key===b.key&&now()>=s.lease&&now()-s.lease<=LEASE_MS+2000&&s.socket?.writable===true;}
  function dropChild(id,thread){const keys=childKeys.get(String(id)),slot=keys?.get(thread),s=slot&&sources.get(slot);if(s)revoke(s,'plugin-child-source-dropped');if(slot)sources.delete(slot);keys?.delete(thread);if(keys?.size===0)childKeys.delete(String(id));}
  function dropChildren(id){for(const thread of [...(childKeys.get(String(id))?.keys()||[])])dropChild(id,thread);}
  function drop(id) { dropChildren(id);const s = sources.get(String(id)); if (s) revoke(s, 'plugin-source-dropped'); sources.delete(String(id)); }
  function suspend(id) { dropChildren(id);const s = sources.get(String(id)); if (s) revoke(s, 'plugin-idle-census', true); sources.delete(String(id)); }
  async function close() { closed = true; const all = [...sources.values()]; for (const s of all) revoke(s, 'plugin-source-closed'); sources.clear();childKeys.clear(); await Promise.allSettled(all.map(s => s.flight).filter(Boolean)); }
  return { read, readChild, available, childAvailable, dropChild, drop, suspend, close, consumeQuestionInterruption };
}
module.exports = { takeCodexPluginQuestionOriginalAcquisition, isCodexPluginQuestionCaptureEntry, takeCodexPluginQuestionCaptureInput, VERSION, EXTENSION, SOURCE_PINS, LEASE_MS, MAX_FRAME, MAX_CHILD_SOURCES, pluginMetadataFacts, pluginChildBindingForWatch, pluginThreadForWatch, commandItems, pluginCanonicalIdle, applyPatches, safeTree, qualifyExtension, producerFor, createCodexPluginBackgroundSource };
