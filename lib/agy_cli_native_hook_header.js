'use strict';
// Private raw native hook attribution. Serialized snapshots never enroll themselves.
const path = require('node:path');
const {createHash} = require('node:crypto');
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const EVENTS = new Set(['PreInvocation','PostInvocation','PreToolUse','PostToolUse','Stop']);
const ACTORS = new Set(['session_id','sessionId','sessionID','conversation_id','conversationId','conversationID','conversationUuid','conversationUUID','conversation_uuid','native_session_id','nativeSessionId','nativeSessionID','frontend_session_id','frontendSessionId','frontendSessionID','cascadeId','cascade_id']);
const QUERIES = new Set(['query_id','queryId','queryID','queryUUID','query_uuid','native_query_id','nativeQueryId','nativeQueryID','native_query_uuid','nativeQueryUuid','native_turn_id','nativeTurnId','nativeTurnID','request_id','requestId','requestID','executionId','executionID','execution_id','generation_id','generationId','generationID']);
const CHILDREN = new Set(['agent_id','agentId','agentID','agentUUID','agent_uuid','child_id','childId','childID','subagent_id','subagentId','subagentID','native_agent_id','nativeAgentId','nativeAgentID','native_child_id','nativeChildId','nativeChildID','native_subagent_id','nativeSubagentId','nativeSubagentID','native_task_id','nativeTaskId','nativeTaskID','task_id','taskId','taskID','worker_id','workerId','workerID','parent_id','parentId','parentID','parent_session_id','parentSessionId','parentSessionID','parent_conversation_id','parentConversationId','parentConversationID','parentConversationUUID','parent_tool_use_id','parentToolUseId','parentToolUseID','root_parent_id','rootParentId','rootParentID','root_parent_session_id','rootParentSessionId','rootParentSessionID','root_parent_conversation_id','rootParentConversationId','rootParentConversationID','parent_request_id','parentRequestId','root_parent_request_id','rootParentRequestId','parent_generation_id','parentGenerationId','parent_query_id','parentQueryId','root_parent_tool_use_id','rootParentToolUseId','rootParentToolUseID']);
const HOSTS = new Set(['host','hostname','remote_host','remoteHost','source_host','sourceHost','execution_host','executionHost','origin_host','originHost']);
const SOURCES = new Set(['source','execution_source','executionSource','execution_mode','executionMode']);
const SOURCE_KINDS = new Set(['source_kind','sourceKind','event_source_kind','eventSourceKind']);
const PROVIDERS = new Set(['provider','provider_kind','providerKind']);
const FRONTENDS = new Set(['surface','frontend','agy_agent_kind']);
const TRANSCRIPTS = new Set(['transcript_path','transcriptPath','transcript_full_path','transcriptFullPath']);
const ARTIFACTS = new Set(['artifactDirectoryPath','artifact_directory_path']);
const PLURAL_ACTORS = new Set(['session_ids','sessionIds','sessionIDs','conversation_ids','conversationIds','conversationIDs','native_session_ids','nativeSessionIds','frontend_session_ids','frontendSessionIds']);
const PLURAL_CHILDREN = new Set(['agent_ids','agentIds','agentIDs','child_ids','childIds','childIDs','subagent_ids','subagentIds','subagentIDs','native_agent_ids','nativeAgentIds','worker_ids','workerIds']);
const INVALID = new Set(['isReplay','is_replay','replay','invalid_attribution','invalidAttribution','clear_cancelled','isSidechain','isSideChain','is_sidechain','is_subagent','isSubagent','is_parallel_worker','isParallelWorker']);
const empty = x => x === null || x === '';
const own = (x,k) => Object.prototype.hasOwnProperty.call(x,k);

function dataFrame(value) {
  let nodes=0,stringBytes=0; const seen=new Set();
  function copy(x,depth) {
    if(depth>24 || ++nodes>10000) throw Error('bound');
    if(typeof x==='string') {stringBytes+=Buffer.byteLength(x);if(stringBytes>16*1024*1024) throw Error('size');return x;}
    if(x===null || typeof x==='boolean') return x;
    if(x===undefined) return undefined;
    if(typeof x==='number' && Number.isFinite(x)) return x;
    if(!x || typeof x!=='object' || seen.has(x)) throw Error('data');
    const proto=Object.getPrototypeOf(x),array=Array.isArray(x);
    if(array ? proto!==Array.prototype : proto!==Object.prototype && proto!==null) throw Error('prototype');
    const keys=Object.getOwnPropertyNames(x); if(keys.length>10000) throw Error('bound');
    if(array) {
      const length=Object.getOwnPropertyDescriptor(x,'length').value;
      if(length>10000 || keys.length!==length+1 || Array.from({length},(_,i)=>String(i)).some(k=>!own(x,k))) throw Error('array-bound');
    }
    seen.add(x); const out=array?[]:Object.create(null);
    for(const key of keys) {
      const descriptor=Object.getOwnPropertyDescriptor(x,key);
      if(!own(descriptor,'value')) throw Error('accessor');
      if(array && key==='length') continue;
      Object.defineProperty(out,key,{value:copy(descriptor.value,depth+1),enumerable:true,writable:true,configurable:true});
    }
    seen.delete(x); return out;
  }
  const data=copy(value,0);
  // Hash undefined and array shape too; JSON's omission rules cannot erase mutations.
  function canonical(x) {
    if(x===undefined) return ['undefined'];
    if(!x || typeof x!=='object') return x;
    return [Array.isArray(x)?'array':'object',Array.isArray(x)?x.length:null,Object.getOwnPropertyNames(x).sort().map(k=>[k,canonical(x[k])])];
  }
  const bytes=JSON.stringify(canonical(data)); if(Buffer.byteLength(bytes)>16*1024*1024) throw Error('size');
  return {data,digest:createHash('sha256').update(bytes).digest('hex')};
}
function canonicalTranscript(value,cid) {
  if(typeof value!=='string' || !path.posix.isAbsolute(value) || path.posix.normalize(value)!==value) return null;
  const full=value.replace(/\/transcript\.jsonl$/,'/transcript_full.jsonl');
  return full.endsWith('/.gemini/antigravity-cli/brain/'+cid+'/.system_generated/logs/transcript_full.jsonl')?full:null;
}
function scopeOf(snapshot) {
  if(!snapshot || Array.isArray(snapshot) || !UUID.test(snapshot.session_id||'') || typeof snapshot.remote_host!=='string') throw Error('scope');
  const host=snapshot.remote_host,source=host?'ssh':'local',cid=snapshot.session_id;
  const transcript=canonicalTranscript(snapshot.transcript_path,cid); if(!transcript) throw Error('path');
  return {cid,host,source,transcript,brain:path.posix.dirname(path.posix.dirname(path.posix.dirname(transcript)))};
}
function aliases(data,scope,queries) {
  function walk(o) {
    if(!o || typeof o!=='object') return;
    for(const [key,value] of Object.entries(o)) {
      if(ACTORS.has(key) && value!==scope.cid) throw Error('actor');
      if(CHILDREN.has(key) && !empty(value)) throw Error('child');
      if(HOSTS.has(key) && (scope.host?value!==scope.host:!empty(value))) throw Error('host');
      if(SOURCES.has(key) && value!==scope.source) throw Error('source');
      if(SOURCE_KINDS.has(key) && value!=='hook') throw Error('source-kind');
      if(PROVIDERS.has(key) && !['gemini','gemini_cli','agy-cli'].includes(value)) throw Error('provider');
      if(FRONTENDS.has(key) && !['cli','agy-cli'].includes(value)) throw Error('frontend');
      if(TRANSCRIPTS.has(key) && canonicalTranscript(value,scope.cid)!==scope.transcript) throw Error('path');
      if(ARTIFACTS.has(key) && value!==scope.brain) throw Error('artifact-path');
      if(QUERIES.has(key)) {if(typeof value!=='string'||!UUID.test(value)) throw Error('query');queries.add(value);if(queries.size>1) throw Error('query-conflict');}
      if(PLURAL_ACTORS.has(key) && (!Array.isArray(value)||!value.length||value.some(x=>x!==scope.cid))) throw Error('plural-actor');
      if(PLURAL_CHILDREN.has(key) && (!Array.isArray(value)||value.some(x=>!empty(x)))) throw Error('plural-child');
      if(INVALID.has(key) && value!==false) throw Error('invalid');
      if(value && typeof value==='object') walk(value);
    }
  }
  walk(data);
}
function validate(snapshot,body) {
  const scope=scopeOf(snapshot),queries=new Set();
  if(snapshot.source_kind!=='hook'||snapshot.event_source_kind!=='hook'||!EVENTS.has(snapshot.event_name)
    ||!Number.isSafeInteger(snapshot.agy_initial_num_steps)||snapshot.agy_initial_num_steps<1
    ||!Number.isSafeInteger(snapshot.agy_invocation_num)||snapshot.agy_invocation_num<0) throw Error('snapshot');
  const headers=[body,...(body.payload && !Array.isArray(body.payload) && typeof body.payload==='object'?[body.payload]:[])];
  if(!headers.some(h=>[...ACTORS].some(k=>own(h,k))) || !headers.some(h=>[...TRANSCRIPTS,...ARTIFACTS].some(k=>own(h,k)))) throw Error('native-header');
  const names=headers.flatMap(h=>['hook_event_name','event_name','eventName'].filter(k=>own(h,k)).map(k=>h[k]));
  if(!names.length||names.some(name=>!EVENTS.has(name))||new Set(names).size!==1) throw Error('native-event');
  // Native terminal tool envelopes can normalize to Stop; no other event substitution is admitted.
  if(names[0]!==snapshot.event_name && !(snapshot.event_name==='Stop' && ['PreToolUse','PostToolUse'].includes(names[0]))) throw Error('event');
  for(const h of headers) for(const [key,want] of [['initialNumSteps',snapshot.agy_initial_num_steps],['invocationNum',snapshot.agy_invocation_num]])
    if(own(h,key)&&(!Number.isSafeInteger(h[key])||h[key]!==want)) throw Error('invocation');
  aliases(body,scope,queries); const rawQuery=queries.values().next().value;
  aliases(snapshot,scope,queries);
  if(queries.size && !rawQuery) throw Error('snapshot-only-query');
  return {...scope,query:rawQuery};
}
function createAgyCliNativeHookHeaderRegistry({now=Date.now}={}) {
  const enrolled=new WeakMap(),latest=new Map();
  let lastObserved=-Infinity;
  function observerNow() {
    const at=now();if(!Number.isSafeInteger(at)||at<lastObserved) throw Error('observer-clock');
    lastObserved=at;return at;
  }
  function clock(value) {
    if(typeof value!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(value)) throw Error('clock');
    const at=Date.parse(value);
    if(!Number.isSafeInteger(at)||new Date(at).toISOString().slice(0,19)!==value.slice(0,19)) throw Error('clock');
    return at;
  }
  const scopeKey=s=>JSON.stringify([s.session_id,s.remote_host]);
  function record(snapshot,rawBody) {
    try {
      const snap=dataFrame(snapshot),key=scopeKey(snap.data);
      if(UUID.test(snap.data.session_id||'')&&typeof snap.data.remote_host==='string') latest.set(key,snapshot);
      enrolled.delete(snapshot);
      while(latest.size>256) latest.delete(latest.keys().next().value);
      const raw=dataFrame(rawBody),scope=validate(snap.data,raw.data);
      enrolled.set(snapshot,{rawBody,snapshotDigest:snap.digest,rawDigest:raw.digest,scope,key});
      return true;
    } catch {enrolled.delete(snapshot);return false;}
  }
  function current(snapshot,watch) {
    try {
      const held=enrolled.get(snapshot);if(!held||latest.get(held.key)!==snapshot) return null;
      const snap=dataFrame(snapshot),raw=dataFrame(held.rawBody),w=dataFrame(watch);
      if(snap.digest!==held.snapshotDigest||raw.digest!==held.rawDigest) return null;
      const scope=validate(snap.data,raw.data),tracking=w.data;
      if(tracking.kind!=='ide_agent'||!['gemini','gemini_cli'].includes(tracking.provider)||!['cli','agy-cli'].includes(tracking.surface)
        ||tracking.source!==scope.source||tracking.session_id!==scope.cid||canonicalTranscript(tracking.transcript_path,scope.cid)!==scope.transcript
        ||tracking.clear_cancelled===true||tracking.stream_optin===false) return null;
      if(scope.host && tracking.host!==scope.host && tracking.remote_host!==scope.host) return null;
      // This is retained history: a new link may follow the completed native hook.
      // Fresh source/query acquisition and Task/watch leases belong to the reader/adapter.
      const at=observerNow();
      if(clock(tracking.linked_at)>at||clock(snap.data.updated_at)>at) return null;
      const queries=new Set(scope.query?[scope.query]:[]);aliases(tracking,scope,queries);
      observerNow();
      if(dataFrame(snapshot).digest!==held.snapshotDigest||dataFrame(held.rawBody).digest!==held.rawDigest||dataFrame(watch).digest!==w.digest) return null;
      if(latest.get(held.key)!==snapshot||enrolled.get(snapshot)!==held) return null;
      return Object.freeze(scope.query?{query_id:scope.query}:{});
    } catch {return null;}
  }
  return Object.freeze({record,current});
}
module.exports={createAgyCliNativeHookHeaderRegistry};
