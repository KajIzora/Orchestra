'use strict';

// Local Cowork's SDK audit omits child narration/effort which its embedded
// Claude transcript retains. This adapter enriches an already admitted audit
// child only; it never supplies a prompt, tool, gate, stop or lifecycle state.
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { TextDecoder } = require('node:util');
const { assertAllowedCoworkAuditPath, getClaudeCoworkRoot, parseCoworkAuditRecords, eventTimeMs } = require('./claude_cowork_tracker');
const { claudeChildFactsFromRecords } = require('./live_feed_child_transcript');

const SOURCE = 'cowork-native-own-child-transcript';
const ID = /^[A-Za-z0-9_-]{1,160}$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const blocks = r => Array.isArray(r?.message?.content) ? r.message.content : [];
const text = r => typeof r?.message?.content === 'string' ? r.message.content : blocks(r).filter(b => b?.type === 'text').map(b => b.text || '').join('\n');
const human = r => r?.type === 'user' && r.isMeta !== true && r.isCompactSummary !== true && !blocks(r).some(b => b?.type === 'tool_result');
const signature = s => [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs].join(':');
const aliases = (r, names, expected, required = false) => {
  const present = names.filter(k => Object.hasOwn(r, k));
  return (!required || present.length > 0) && present.every(k => r[k] === expected);
};
const local = r => ['host', 'remote_host', 'hostname', 'remoteHost'].every(k => !r[k])
  && (!r.source || r.source === 'local') && (!r.provider || ['claude', 'claude_cowork', 'claude-cowork'].includes(r.provider));

function watchKey(wt) {
  return JSON.stringify([wt?.kind, wt?.provider, wt?.source, wt?.host, wt?.remote_host, wt?.session_id, wt?.audit_path, wt?.linked_at, wt?.execution_mode]);
}
function localWatch(wt) {
  return wt?.kind === 'ide_agent' && wt.provider === 'claude_cowork' && (!wt.source || wt.source === 'local')
    && !wt.host && !wt.remote_host && (!wt.execution_mode || wt.execution_mode === 'local') && typeof wt.audit_path === 'string';
}

// Reject symlinks in every component, not only in the leaf. Read a complete,
// unchanged file through O_NOFOLLOW; partial UTF-8/JSONL is never a witness.
async function noLinks(file, root) {
  const relative = path.relative(root, file);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw Error('outside Cowork root');
  let current = root;
  const rootStat = await fsp.lstat(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw Error('invalid Cowork root');
  const parts = relative.split(path.sep);
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]);
    const stat = await fsp.lstat(current);
    if (stat.isSymbolicLink() || i < parts.length - 1 && !stat.isDirectory()) throw Error('symlink or non-directory');
  }
}
async function completeFile(file, root, limit, jsonl = true) {
  await noLinks(file, root);
  const handle = await fsp.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size <= 0 || before.size > limit) throw Error('invalid source size');
    const bytes = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < bytes.length) {
      const result = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!result.bytesRead) throw Error('incomplete source');
      offset += result.bytesRead;
    }
    if (signature(before) !== signature(await handle.stat())) throw Error('changed source');
    await noLinks(file, root);
    if (signature(before) !== signature(await fsp.lstat(file))) throw Error('replaced source');
    const body = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (jsonl && !body.endsWith('\n')) throw Error('incomplete JSONL');
    const rows = jsonl ? body.split('\n').filter(line => line.trim()).map(line => JSON.parse(line)) : JSON.parse(body);
    return { file, signature: signature(before), rows, sha256: digest(bytes), bytes, jsonl };
  } finally { await handle.close(); }
}


function validateCoworkChildSourceSnapshot(snapshot) {
  const assert=require('node:assert/strict');
  assert(snapshot&&snapshot.version===1&&typeof snapshot.home_dir==='string');
  assert(Object.keys(snapshot).every(k=>['version','home_dir','watch','query_at_ms','prompt','child_ids','parent_path','observed_at_ms','files'].includes(k)));
  assert(Object.keys(snapshot.watch||{}).every(k=>['kind','provider','source','host','remote_host','session_id','audit_path','linked_at','execution_mode'].includes(k)));
  assert(localWatchSnapshot(snapshot.watch));
  assert(Number.isSafeInteger(snapshot.observed_at_ms)&&Number.isSafeInteger(snapshot.query_at_ms)&&snapshot.query_at_ms<=snapshot.observed_at_ms);
  assert(typeof snapshot.prompt==='string'&&snapshot.prompt.length<=4000&&Array.isArray(snapshot.child_ids)&&snapshot.child_ids.length<=32);
  assert(new Set(snapshot.child_ids).size===snapshot.child_ids.length);
  assert(snapshot.child_ids.every(id=>/^toolu_[A-Za-z0-9_-]{1,160}$/.test(id)));
  assert(Array.isArray(snapshot.files)&&snapshot.files.length<=66&&new Set(snapshot.files.map(f=>f.file)).size===snapshot.files.length);
  for(const f of snapshot.files){
    assert(Object.keys(f).every(k=>['file','jsonl','signature','sha256','text'].includes(k)));
    assert(typeof f.file==='string'&&path.isAbsolute(f.file)&&path.normalize(f.file)===f.file&&typeof f.jsonl==='boolean');
    assert(typeof f.signature==='string'&&/^\d+:\d+:\d+:[0-9.]+:[0-9.]+$/.test(f.signature));
    assert(typeof f.text==='string'&&Buffer.byteLength(f.text)>0&&Buffer.byteLength(f.text)<=4*1024*1024&&digest(Buffer.from(f.text))===f.sha256);
    assert(!f.jsonl||f.text.endsWith('\n'));
    if(Number(f.signature.split(':')[2])!==Buffer.byteLength(f.text))throw Error('source signature size');
  }
  return snapshot;
}
function localWatchSnapshot(wt){return wt?.kind==='ide_agent'&&wt.provider==='claude_cowork'&&(!wt.source||wt.source==='local')&&!wt.host&&!wt.remote_host&&(!wt.execution_mode||wt.execution_mode==='local')&&typeof wt.audit_path==='string';}

// Latest own request input only; scoped here so classic/SSH Claude semantics stay unchanged.
function coworkChildRoundOwned(records, first, context, observedAt) {
  if (!first) return false;
  const ownAliases = (r,names,expected,required=false) => {
    const present = names.filter(k => Object.hasOwn(r,k));
    return (!required || present.length > 0) && present.every(k => typeof r[k] === 'string' && ID.test(r[k]) && r[k] === expected);
  };
  const sid = context.parentSessionId || first.sessionId || first.session_id;
  const agent = context.childId || first.agentId || first.agent_id;
  const ownRound = first.promptId || first.prompt_id;
  const ancestors = new Map();
  for (const r of records) {
    if (!['user','assistant','attachment'].includes(r?.type) || !local(r)
      || !ownAliases(r,['promptId','prompt_id'],ownRound)) return false;
    if (r.type === 'attachment' && (r.isSidechain !== true
      || !ownAliases(r,['sessionId','session_id'],sid,true) || !ownAliases(r,['agentId','agent_id'],agent,true))) return false;
    if (['parent_tool_use_id','parentToolUseId','parentToolUseID'].some(k => Object.hasOwn(r,k)
      && (typeof context.parentToolUseId !== 'string' || r[k] !== context.parentToolUseId))) return false;
    const at = Date.parse(r.timestamp || '');
    if (!Number.isSafeInteger(at) || at > observedAt) return false;
    if (r !== first && human(r)) return false;
    if (Object.hasOwn(r,'uuid') && (typeof r.uuid !== 'string' || !ID.test(r.uuid) || ancestors.has(r.uuid))) return false;
    // Missing ancestry aliases retain older native ABI behavior. A declared
    // parent must be an earlier owned record, including native attachments.
    if (Object.hasOwn(r,'parentUuid')) {
      if (r === first) { if (r.parentUuid !== null && r.parentUuid !== '') return false; }
      else { const parent = ancestors.get(r.parentUuid); if (!parent || Date.parse(parent.timestamp) > at) return false; }
    }
    if (r.uuid) ancestors.set(r.uuid,r);
  }
  return true;
}
function coworkChildContextUsage(entries, observedAt, records = entries.map(e => e.record), context = {}) {
  const first = entries.find(e => human(e.record))?.record;
  if (!coworkChildRoundOwned(records,first,context,observedAt)) return null;
  const seen = new Set();
  for (const {record:r} of entries) {
    if (typeof r.uuid !== 'string' || !ID.test(r.uuid) || seen.has(r.uuid)
      || r.message?.role !== r.type
      || ['isMeta','isCompactSummary','isApiErrorMessage','isReplay'].some(k => Object.hasOwn(r,k) && typeof r[k] !== 'boolean')) return null;
    seen.add(r.uuid);
  }
  const last = entries.filter(e => e.record.type === 'assistant').at(-1);
  const r = last?.record, u = r?.message?.usage;
  if (!r || r.isMeta === true || r.isCompactSummary === true || r.isApiErrorMessage === true
    || r.isReplay === true || !/^claude-[A-Za-z0-9_.\[\]-]{1,150}$/.test(r.message.model || '')
    || !Number.isSafeInteger(last.absMs) || !Number.isSafeInteger(observedAt) || observedAt < last.absMs
    || entries.some(e => e.record.type === 'assistant' && e.absMs > last.absMs) || !u || typeof u !== 'object' || Array.isArray(u)) return null;
  const keys = ['input_tokens','cache_creation_input_tokens','cache_read_input_tokens'];
  if (!keys.every(k => Object.hasOwn(u,k) && Number.isSafeInteger(u[k]) && u[k] >= 0)) return null;
  const total = keys.reduce((n,k) => n + u[k],0);
  if (!Number.isSafeInteger(total) || total <= 0
    || require('./live_feed_stats/claude').claudeContextUsedTokens(u) !== total) return null;
  return { abs_ms:last.absMs, model:r.message.model,
    usage:{context_used_tokens:total,source:'claude-transcript',stated_at:r.timestamp},
    cowork_child_usage_observed_at:new Date(observedAt).toISOString() };
}

function projectCoworkChildSourceSnapshot(snapshot) {
    validateCoworkChildSourceSnapshot(snapshot);
    const homeDir=snapshot.home_dir,st={wt:snapshot.watch,entry:{t0_abs_ms:snapshot.query_at_ms,latest_full_prompt:snapshot.prompt}};
    const files=snapshot.files.map(f=>({...f,rows:f.jsonl?f.text.split('\n').filter(l=>l.trim()).map(JSON.parse):JSON.parse(f.text)}));
    const read=(file,jsonl=true)=>{const f=files.find(f=>f.file===file);if(!f||f.jsonl!==jsonl)throw Error('missing source file');return f.rows;};
    const auditPath = assertAllowedCoworkAuditPath(st.wt.audit_path, homeDir);
    const nativeRoot = path.basename(path.dirname(auditPath));
    if (st.wt.session_id && st.wt.session_id !== nativeRoot) throw Error('foreign root');
    const audit = read(auditPath), parser = {};
    const normalized = parseCoworkAuditRecords(audit, parser).events;
    const sid = parser.questionScope?.session, query = parser.questionScope?.queries?.root;
    const queryAt = parser.questionScope?.queryTimes?.root;
    if (!UUID.test(sid || '') || !UUID.test(query || '') || st.entry.t0_abs_ms !== queryAt) throw Error('unmatched current query');
    const initIndex = audit.findLastIndex(r => r.type === 'system' && r.subtype === 'init' && r.session_id === sid && !r.parent_tool_use_id && local(r));
    if (audit.findLastIndex(r => r.type === 'system' && r.subtype === 'init' && !r.parent_tool_use_id) !== initIndex) throw Error('replaced SDK instance');
    const queryIndex = audit.findLastIndex((r, i) => i > initIndex && human(r) && r.uuid === query && r.session_id === sid && !r.parent_tool_use_id && local(r));
    if (initIndex < 0 || queryIndex < 0 || parser.questionScope?.pendingFrontend) throw Error('incomplete query binding');
    const ownQuery = audit[queryIndex], queryBody = text(ownQuery);
    if (!queryBody || st.entry.latest_full_prompt !== queryBody.slice(0, 4000)) throw Error('foreign current prompt');
    if (parser.questionScope.outerSession && 'local_' + parser.questionScope.outerSession !== nativeRoot) throw Error('foreign frontend');
    const parentPath=snapshot.parent_path;
    const projects=path.join(path.dirname(auditPath),'.claude/projects');
    if(path.dirname(path.dirname(parentPath))!==projects||path.basename(parentPath)!==sid+'.jsonl')throw Error('foreign parent path');
    const parent=read(parentPath);
    const parentQuery = parent.findLast(r => human(r) && r.isSidechain !== true);
    if (!parentQuery || parentQuery.uuid !== query || text(parentQuery) !== queryBody || !local(parentQuery)
      || JSON.stringify(canonical(parentQuery.message)) !== JSON.stringify(canonical(ownQuery.message))
      || !aliases(parentQuery, ['sessionId', 'session_id'], sid, true)) throw Error('foreign latest parent query');
    const segment = audit.slice(queryIndex + 1);
    const children=new Set(snapshot.child_ids);
    const output = [], bindings = new Set();
    const starts = segment.filter(r => r.type === 'system' && r.subtype === 'task_started');
    if (starts.length > 32) throw Error('unbounded child roster');
    for (const started of starts) {
      try {
        const childId = started.tool_use_id, agentId = started.task_id;
        if (!ID.test(agentId || '') || !/^toolu_[A-Za-z0-9_-]{1,160}$/.test(childId || '') || !children.has(childId) || !parser.children?.byId?.[childId]) continue;
        if (!local(started) || started.session_id !== sid || started.parent_tool_use_id != null
          || segment.filter(r => r.subtype === 'task_started' && (r.task_id === agentId || r.tool_use_id === childId)).length !== 1) throw Error('ambiguous child mapping');
        const calls = segment.filter(r => r.type === 'assistant' && r.parent_tool_use_id === null && r.session_id === sid && local(r))
          .flatMap(r => blocks(r).filter(b => b.type === 'tool_use' && b.id === childId).map(b => ({ r, b })));
        if (calls.length !== 1 || calls[0].b.name !== 'Agent' || typeof started.prompt !== 'string' || started.prompt !== calls[0].b.input?.prompt) throw Error('foreign spawn');
        const instruction = segment.find(r => human(r) && r.parent_tool_use_id === childId && r.session_id === sid && local(r));
        if (!instruction || !UUID.test(instruction.uuid || '') || text(instruction) !== started.prompt) throw Error('missing own child instruction');
        const base = parentPath.slice(0, -6) + '/subagents/agent-' + agentId;
        const meta = read(base + '.meta.json', false, 16384);
        if (!meta || meta.toolUseId !== childId || !local(meta)
          || !aliases(meta, ['sessionId', 'session_id'], sid) || !aliases(meta, ['agentId', 'agent_id'], agentId)) throw Error('foreign child metadata');
        const transcript = read(base + '.jsonl');
        const childQuery = transcript.find(r => human(r));
        if (!childQuery || childQuery.uuid !== instruction.uuid || text(childQuery) !== started.prompt) throw Error('foreign child query');
        if (!coworkChildRoundOwned(transcript,childQuery,{childId:agentId,parentSessionId:sid,parentToolUseId:childId},snapshot.observed_at_ms)) throw Error('foreign child round or ancestry');
        const spawnedAt = eventTimeMs(calls[0].r);
        const childQueryAt = Date.parse(childQuery.timestamp || '');
        if (!Number.isFinite(childQueryAt) || childQueryAt < spawnedAt) throw Error('foreign child query interval');
        const terminal = segment.find(r => r.type === 'user' && r.parent_tool_use_id === null && r.session_id === sid && blocks(r).some(b => b.type === 'tool_result' && b.tool_use_id === childId));
        const terminalAt = terminal ? eventTimeMs(terminal) : Infinity;
        const entries = [];
        for (const record of transcript) {
          if (!['assistant', 'user'].includes(record?.type)) continue;
          if (!aliases(record, ['sessionId', 'session_id'], sid, true) || !aliases(record, ['agentId', 'agent_id'], agentId, true)
            || record.isSidechain !== true || !local(record) || !aliases(record, ['parent_tool_use_id'], childId)) throw Error('foreign child source identity');
          const absMs = Date.parse(record.timestamp || '');
          if (!Number.isFinite(absMs) || absMs < childQueryAt || absMs > terminalAt || absMs > snapshot.observed_at_ms) throw Error('foreign child interval');
          if (human(record) && record !== childQuery) throw Error('changed child query');
          entries.push({ record, absMs });
        }
        const facts = claudeChildFactsFromRecords(entries, undefined, { childId:agentId,parentSessionId:sid,host:'',parentToolUseId:childId }); // no meta/parent effort fallback
        const binding = digest(JSON.stringify([auditPath, sid, query, queryAt, childId, agentId, instruction.uuid]));
        bindings.add(binding);
        const tag = e => ({ ...e, agent_id: childId, cowork_child_source: SOURCE, cowork_child_binding: binding,
          cowork_child_parent_query: query, cowork_child_sdk_session: sid, cowork_child_native_agent: agentId });
        const priorNative = normalized.filter(e => e.agent_id === childId && ['note', 'stop'].includes(e.kind));
        for (const note of facts.notes) {
          const body = note.text.trim();
          const duplicate = priorNative.some(e => e.text?.trim() === body
            || e.kind === 'stop' && (e.text?.startsWith(body + ' ') || e.text?.startsWith(body + '\n')));
          // Native Agent results can append agentId/usage trailers to the exact
          // own final body. That body is already carried by the audit stop.
          if (!duplicate) output.push(tag({ ...note, kind: 'note' }));
        }
        let level = '';
        for (const event of facts.metadataEvents) {
          const key = JSON.stringify([event.model, event.effort || '', event.effort_cleared === true, event.cwd || '', event.nativeRound || '']);
          if (key !== level) output.push(tag({ ...event, kind: 'meta' }));
          level = key;
        }
        const ownUsage = coworkChildContextUsage(entries,snapshot.observed_at_ms,transcript,{childId:agentId,parentSessionId:sid,parentToolUseId:childId});
        if (ownUsage) output.push(tag({ ...ownUsage, kind:'meta' }));
      } catch { /* One unavailable child source cannot revoke a healthy sibling. */ }
    }
    return { output, bindings };
  }


// Content identity excludes only the original fresh physical-read clock.
function coworkSnapshotFingerprint(snapshot) {
  const { observed_at_ms, ...content } = snapshot;
  return digest(JSON.stringify(canonical(content)));
}

function createCoworkChildSourceTail(options = {}) {
  const ring = options.ring;
  if (!ring?.append || !ring?.ensure || !ring?.subagentSnapshot) throw Error('Cowork child source tail requires ring');
  const homeDir = options.homeDir || os.homedir();
  const root = getClaudeCoworkRoot(homeDir);
  const maxBytes = Number.isSafeInteger(options.maxBytes) && options.maxBytes > 0 ? Math.min(options.maxBytes, 4 * 1024 * 1024) : 2 * 1024 * 1024;
  const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs >= 0 ? options.ttlMs : 1000;
  const maxTasks = Number.isSafeInteger(options.maxTasks) && options.maxTasks > 0 ? Math.min(options.maxTasks, 1000) : 100;
  const states = new Map();
  const recordingObserver=typeof options.recordingObserver==='function'?options.recordingObserver:null;
  const now=typeof options.now==='function'?options.now:Date.now;
  let captureSeq=0;
  // Late callbacks from an older generation revoke the Task's recording base too.
  const captureEncoders=new Map();
  const captureWatch=wt=>Object.fromEntries(['kind','provider','source','host','remote_host','session_id','audit_path','linked_at','execution_mode'].filter(k=>Object.hasOwn(wt||{},k)).map(k=>[k,wt[k]]));
  const record=(taskId,phase,st,snapshot=null)=>{
    if(!recordingObserver||!st)return;
    const key=String(taskId);
    let encoder=captureEncoders.get(key);
    if(!encoder){encoder=require('./signal_session/cowork_child_source_capture').createSnapshotCaptureEncoder();captureEncoders.set(key,encoder);}
    try{
      const before=typeof recordingObserver.status==='function'?recordingObserver.status():null;
      const full={task_id:String(taskId),version:1,sequence:++captureSeq,phase,observed_at_ms:now(),watch:snapshot?.watch||st.captureWatch||captureWatch(st.wt),query_at_ms:snapshot?.query_at_ms??st.queryAt??null,...(snapshot?{snapshot}:{})};
      recordingObserver('cowork-child-source-input',encoder.encode(full));
      const after=typeof recordingObserver.status==='function'?recordingObserver.status():null;
      if(after&&(after.error||after.closed||before&&after.rows<=before.rows))encoder.reset();
    }catch{encoder.reset();/* capture never changes serving */}
    finally{if(phase==='revoked')captureEncoders.delete(key);}
  };
  const enabled = () => typeof options.enabled === 'function' ? !!options.enabled() : options.enabled !== false;

  // Remove only this adapter's tagged rows, including a hydrated contribution
  // awaiting reacquisition. Audit metadata, gates and independent notes survive.
  function revoke(taskId, expectedEntry, binding) {
    const entry = ring.ensure(taskId);
    if (expectedEntry && entry !== expectedEntry) return 0;
    const owned = e => e.cowork_child_source === SOURCE && (!binding || e.cowork_child_binding === binding)
      && e.manual !== true && e.source !== 'manual';
    const removed = new Set([...entry.events, ...entry.thread_events].filter(owned).map(e => e.seq));
    if (!removed.size) return 0;
    record(taskId,'revoked',states.get(String(taskId)));
    entry.events = entry.events.filter(e => !removed.has(e.seq));
    entry.thread_events = entry.thread_events.filter(e => !removed.has(e.seq));
    for (const seq of removed) entry.event_abs_ms.delete(seq);
    for (const [key, seq] of entry.event_keys) if (removed.has(seq)) entry.event_keys.delete(key);
    entry.base_seq = entry.events.length ? entry.events[0].seq : entry.next_seq;
    entry.content_reset_seq = entry.next_seq++;
    if (entry.events.length) ring.updateEvent(taskId, entry.events[0].seq, {});
    return removed.size;
  }
  function current(taskId, st) {
    return enabled() && states.get(taskId) === st && ring.ensure(taskId) === st.entry
      && st.entry.turn_id === st.turn && watchKey(st.wt) === st.key;
  }
  function abandoned(taskId, st) {
    if (states.get(taskId) === st && ring.ensure(taskId) === st.entry) revoke(taskId, st.entry);
    return 0;
  }

  async function acquire(taskId, st) {
    const auditPath=assertAllowedCoworkAuditPath(st.wt.audit_path,homeDir),files=[];
    const read=async(file,jsonl=true,limit=maxBytes)=>{const existing=files.find(f=>f.file===file);if(existing)return existing.rows;const f=await completeFile(file,root,limit,jsonl);files.push(f);return f.rows;};
    const audit=await read(auditPath),parser={};parseCoworkAuditRecords(audit,parser);
    const sid=parser.questionScope?.session,query=parser.questionScope?.queries?.root;
    if(!UUID.test(sid||'')||!UUID.test(query||''))throw Error('unmatched current query');
    const projects=path.join(path.dirname(auditPath),'.claude','projects');await noLinks(projects,root);
    const dirs=await fsp.readdir(projects,{withFileTypes:true});if(dirs.length>64)throw Error('unbounded projects');
    const candidates=[];
    for(const d of dirs)if(d.isDirectory()&&!d.isSymbolicLink()){
      const file=path.join(projects,d.name,sid+'.jsonl');try{const st=await fsp.lstat(file);if(st.isFile()||st.isSymbolicLink())candidates.push(file);}catch(e){if(e.code!=='ENOENT')throw e;}
    }
    if(candidates.length!==1)throw Error('ambiguous parent source');
    const parentPath=candidates[0];await read(parentPath);
    const queryIndex=audit.findLastIndex(r=>human(r)&&r.uuid===query&&r.session_id===sid&&!r.parent_tool_use_id&&local(r));
    const starts=audit.slice(queryIndex+1).filter(r=>r.type==='system'&&r.subtype==='task_started');
    if(starts.length>32)throw Error('unbounded child roster');
    const children=new Set([...ring.subagentSnapshot(taskId).map(c=>c.id),...st.entry.events.filter(e=>e.agent_id&&!e.cowork_child_source).map(e=>e.agent_id)]);
    for(const started of starts){
      if(!ID.test(started.task_id||'')||!/^toolu_[A-Za-z0-9_-]{1,160}$/.test(started.tool_use_id||'')||!children.has(started.tool_use_id)||!parser.children?.byId?.[started.tool_use_id])continue;
      const base=parentPath.slice(0,-6)+'/subagents/agent-'+started.task_id;
      try{const meta=await read(base+'.meta.json',false,16384);
        if(!meta||meta.toolUseId!==started.tool_use_id||!local(meta)||!aliases(meta,['sessionId','session_id'],sid)||!aliases(meta,['agentId','agent_id'],started.task_id))continue;
        await read(base+'.jsonl');
      }catch{/* The shared projector preserves per-child unavailable-source refusal. */}
    }
    const snapshot={version:1,home_dir:homeDir,watch:captureWatch(st.wt),query_at_ms:st.entry.t0_abs_ms,prompt:st.entry.latest_full_prompt,
      child_ids:[...children],parent_path:parentPath,observed_at_ms:now(),files:files.map(f=>({file:f.file,jsonl:f.jsonl,signature:f.signature,sha256:f.sha256,text:f.bytes.toString('utf8')}))};
    return {files,snapshot,...projectCoworkChildSourceSnapshot(snapshot)};
  }

  async function run(taskId, st) {
    try {
      const acquired = await acquire(taskId, st);
      if (!current(taskId, st)) return abandoned(taskId, st);
      st.lastError = null;
      for (const file of acquired.files) {
        await noLinks(file.file, root);
        if (signature(await fsp.lstat(file.file)) !== file.signature) throw Error('changed acquisition');
      }
      if (!current(taskId, st)) return abandoned(taskId, st);
      // Exact source refresh can withdraw a previously emitted note once the
      // audit obtains its terminal duplicate, without touching audit authority.
      const expected = new Set(acquired.output.map(e => JSON.stringify([e.cowork_child_binding, e.kind, e.abs_ms, e.text || '', e.model || '', e.effort || '', e.effort_cleared === true, e.cwd || ''])));
      const rows = [...st.entry.events, ...st.entry.thread_events].filter(e => e.cowork_child_source === SOURCE);
      for (const binding of new Set(rows.map(e => e.cowork_child_binding))) if (!acquired.bindings.has(binding)) revoke(taskId, st.entry, binding);
      for (const row of rows) {
        const key = JSON.stringify([row.cowork_child_binding, row.kind, st.entry.event_abs_ms.get(row.seq), row.text || '', row.model || '', row.effort || '', row.effort_cleared === true, row.cwd || '']);
        if (!expected.has(key)) revoke(taskId, st.entry, row.cowork_child_binding);
      }
      record(taskId,'acquired',st,acquired.snapshot);
      if(!current(taskId,st)){record(taskId,'revoked',{...st,wt:acquired.snapshot.watch});return abandoned(taskId,st);}
      return ring.append(taskId, acquired.output);
    } catch (error) {
      st.lastError = error.message;
      record(taskId,'revoked',st);
      abandoned(taskId, st);
      return 0;
    }
  }
  function drop(taskId) {
    const id = String(taskId || '');
    const state = states.get(id); if(state)record(id,'revoked',state); states.delete(id);
    revoke(id, state?.entry);
  }
  function prime(taskId, wt, at = Date.now()) {
    const id = String(taskId || '');
    if (!enabled() || !localWatch(wt)) { drop(id); return Promise.resolve(0); }
    const key = watchKey(wt), entry = ring.ensure(id);
    let st = states.get(id);
    if (!st || st.key !== key || st.entry !== entry || st.turn !== entry.turn_id) {
      if(st)record(taskId,'revoked',st);
      revoke(id, st?.entry); st = { key, wt, entry, turn: entry.turn_id, queryAt:entry.t0_abs_ms, captureWatch:captureWatch(wt), lastRead: -Infinity, pending: null }; states.set(id, st);
      while (states.size > maxTasks) drop(states.keys().next().value);
    }
    st.wt = wt;
    if (st.pending) return st.pending;
    if (at - st.lastRead < ttlMs) return Promise.resolve(0);
    st.lastRead = at;
    st.pending = run(id, st).finally(() => { st.pending = null; });
    return st.pending;
  }
  function pump(taskId, wt, at) { prime(taskId, wt, at).catch(() => {}); return null; }
  return { pump, prime, drop, enabled, _states: states };
}

module.exports = { createCoworkChildSourceTail, COWORK_CHILD_SOURCE: SOURCE, projectCoworkChildSourceSnapshot, validateCoworkChildSourceSnapshot, coworkChildContextUsage, coworkChildRoundOwned, coworkSnapshotFingerprint };
