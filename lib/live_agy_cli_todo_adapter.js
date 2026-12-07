 'use strict';
const path=require('node:path');
const {SOURCE,LEASE_MS,createAgyCliNativeTodoReader,agyCliNativeTodoAcquisition,agyCliTodoWatchBinding}=require('./agy_cli_native_todo');
const {agyWatchLinkEpoch}=require('./agy_background_tasks');
// The asynchronous pump starts at most one read per task per interval. The serving bound uses
// this interval. A displayed card also rechecks immediately when its native snapshot changes.
const PUMP_MIN_INTERVAL_MS=1000;
function createAgyCliNativeTodoAdapter(options={}) {
  const {ring,getSnapshot,getHookHeader,now=Date.now}=options,states=new Map(),expected=new WeakMap();
  const enabled=()=>! /^(0|false|off|no)$/i.test(String(process.env.ORCHESTRA_LIVEFEED_AGY_NATIVE_TODO||'').trim())
    && ! /^(0|false|off|no)$/i.test(String(process.env.ORCHESTRA_LIVEFEED_AGY_TRANSCRIPT_TAIL||'').trim());
  const host=w=>w.host||w.remote_host||'';
  const eligible=w=>w?.kind==='ide_agent'&&['gemini','gemini_cli'].includes(w.provider)&&['cli','agy-cli'].includes(w.surface)
    &&(w.source==='local'&&!host(w))
    && !w.clear_cancelled&&w.stream_optin!==false;
  const readerOptions={homeDir:options.homeDir,now,isSourceEnabled:enabled,
    getCurrentQuery:w=>{const held=expected.get(w),reader=held?.state.reader;if(!held||!current(held.taskId,w,held.state)||!reader.currentQuery(held.token))return null;const input=nativeInputs(held.state);return input&&JSON.stringify(matchTuple(held.state,held.token,input))===JSON.stringify(held.tuple)?held.tuple:null;},
    getConsent:w=>({metadata_allowed:eligible(w)&&enabled(),body_allowed:false,epoch:JSON.stringify(['native-cli-feed',agyWatchLinkEpoch(w),w.stream_optin!==false])})};
  const localReader=options.reader||createAgyCliNativeTodoReader(readerOptions);
  const readerFor=()=>localReader;
  const sourceCurrent=(value,w)=>value?.execution_source===w.source&&agyCliNativeTodoAcquisition(value)?.current()===true;
  const key=w=>JSON.stringify(agyCliTodoWatchBinding(w)); // W78: not reset by the poller's per-tick last_seen_at
  function scope(taskId,w) {
    let state=states.get(taskId);const entry=ring?.ensure(taskId),binding=key(w);
    if(state&&(state.watch!==w||state.binding!==binding||state.entry!==entry||state.turn!==entry?.turn_id)){states.delete(taskId);state=null;}
    if(!enabled()||!eligible(w)||!entry||!readerFor(w)){states.delete(taskId);expected.delete(w);return null;}
    if(!state){state={taskId,reader:readerFor(w),watch:w,binding,entry,turn:entry.turn_id,last:-Infinity,pending:null,value:null,proof:null};states.set(taskId,state);}
    while(states.size>100){const first=states.keys().next().value;drop(first);}
    return state;
  }
  function snapshotOwn(snap,w) {
    const cid=w.session_id,sourceHost='',canonical=p=>typeof p==='string'?p.replace(/\/transcript\.jsonl$/,'/transcript_full.jsonl'):null,transcript=canonical(w.transcript_path),brain=transcript?path.dirname(path.dirname(path.dirname(transcript))):null;
    if(!brain||!transcript.endsWith('/.gemini/antigravity-cli/brain/'+cid+'/.system_generated/logs/transcript_full.jsonl')||canonical(snap.transcript_path)!==transcript)return false;
    const actors=['session_id','sessionId','sessionID','conversation_id','conversationId','conversationID','conversationUuid','conversationUUID','conversation_uuid','native_session_id','nativeSessionId','nativeSessionID','frontend_session_id','frontendSessionId','frontendSessionID','cascadeId','cascade_id'];
    const children=['agent_id','agentId','subagent_id','subagentId','subagentID','native_agent_id','nativeAgentId','native_child_id','nativeChildId','native_task_id','nativeTaskId','task_id','taskId','agentUUID','child_id','childId','parent_id','parentId','parent_conversation_id','parentConversationId','parent_session_id','parentSessionId','parent_tool_use_id','parentToolUseId','parentToolUseID'];
    const hosts=['host','hostname','remote_host','remoteHost','source_host','sourceHost','execution_host','executionHost'];
    let nodes=0;const seen=new Set();
    function scan(o,depth){
      if(++nodes>10000||depth>12||!o||typeof o!=='object'||seen.has(o)||![Object.prototype,Array.prototype,null].includes(Object.getPrototypeOf(o)))return false;
      seen.add(o);const keys=Object.getOwnPropertyNames(o);if(keys.length>10000)return false;
      for(const k of keys){const d=Object.getOwnPropertyDescriptor(o,k);if(!Object.hasOwn(d,'value'))return false;const v=d.value;
        if(actors.includes(k)&&v!==cid||children.includes(k)&&v!=null&&v!==''||hosts.includes(k)&&v!=null&&v!==''&&v!==sourceHost)return false;
        if(['source','execution_source','executionSource','execution_mode','executionMode'].includes(k)&&v!==w.source)return false;
        if(['source_kind','sourceKind','event_source_kind'].includes(k)&&v!=='hook')return false;
        if(['provider','provider_kind'].includes(k)&&!['gemini','gemini_cli','agy-cli'].includes(v))return false;
        if(['surface','frontend'].includes(k)&&!['cli','agy-cli'].includes(v))return false;
        if(['transcript_path','transcriptPath','transcript_full_path'].includes(k)&&canonical(v)!==transcript)return false;
        if(['artifactDirectoryPath','artifact_directory_path'].includes(k)&&v!==brain)return false;
        if(['session_ids','sessionIds','conversation_ids','conversationIds','native_session_ids'].includes(k)&&(!Array.isArray(v)||!v.length||v.some(x=>x!==cid)))return false;
        if(v&&typeof v==='object'&&!scan(v,depth+1))return false;
      }seen.delete(o);return true;
    }try{return scan(snap,0);}catch{return false;}
  }
  function matchTuple(state,token,input) {
    if(!input)return null;
    return state.reader.matchCurrentQuery(token,input);
  }
  function nativeInputs(state) {
    const primary=state.entry.turn_prompt||state.entry.events.filter(e=>e.kind==='prompt'&&!e.agent_id).at(-1);
    if(!primary||primary&&(primary.manual===true||primary.source==='manual'))return null;
    const identity=primary?ring.agyNativePromptIdentity?.(state.taskId):null;
    const userAt=primary?state.entry.event_abs_ms.get(primary.seq):null;
    if(primary&&(!identity||!Number.isSafeInteger(identity.native_user_step_index)||!Number.isSafeInteger(userAt)))return null;
    let snap;try{snap=getSnapshot?.(state.watch);}catch{return null;}
    if(!snap||!snapshotOwn(snap,state.watch)||snap.session_id!==state.watch.session_id||snap.host&&snap.host!==''||snap.remote_host&&snap.remote_host!==''||snap.invalid_attribution
      ||snap.source_kind!=='hook'||snap.event_source_kind!=='hook'
      ||!['PreInvocation','PostInvocation','Stop','PreToolUse','PostToolUse'].includes(snap.event_name)||snap.source&&snap.source!==state.watch.source
      ||!Number.isSafeInteger(snap.agy_initial_num_steps)||snap.agy_initial_num_steps<1
      ||!Number.isSafeInteger(snap.agy_invocation_num)||snap.agy_invocation_num<0)return null;
    let header;try{header=getHookHeader?.(snap,state.watch);}catch{return null;}
    if(!header||typeof header!=='object')return null;
    return {...header,session_id:state.watch.session_id,hook_initial_num_steps:snap.agy_initial_num_steps,hook_invocation_num:snap.agy_invocation_num,hook_event_name:snap.event_name,
      ring_user_sha256:identity.ring_user_sha256,ring_user_step_index:identity.native_user_step_index,ring_user_started_at_ms:userAt};
  }
  function current(taskId,w,state) {
    return !!state&&states.get(taskId)===state&&enabled()&&eligible(w)&&state.watch===w&&state.binding===key(w)
      &&ring.ensure(taskId)===state.entry&&state.entry.turn_id===state.turn;
  }
  function heldCurrent(taskId,w,state,inputs) {
    if(!current(taskId,w,state)||!state.value||!state.proof||!inputs)return false;
    const {reader,proof,value}=state;
    return reader.currentQuery(proof.token)===true
      &&JSON.stringify(matchTuple(state,proof.token,inputs))===JSON.stringify(proof.tuple)
      &&(proof.confirmedAt!==null||reader.current(value)===true&&sourceCurrent(value,w))
      // Native callbacks can retire the owner before returning a valid tuple.
      &&current(taskId,w,state);
  }
  function visible(taskId,w,state){
    if(!state?.value)return false;
    const inputs=nativeInputs(state);
    if(heldCurrent(taskId,w,state,inputs))return true;
    if(inputs&&current(taskId,w,state)
      &&(state.proof.confirmedAt!==null||now()-state.value.observed_at_ms<=LEASE_MS)){
      const proof=state.reader.recheck?.(w,inputs,state.value);
      if(proof&&current(taskId,w,state)){
        state.proof={...proof,confirmedAt:proof.value?null:proof.confirmedAt};
        state.value=proof.value||state.value;
        if(heldCurrent(taskId,w,state,nativeInputs(state)))return true;
      }
    }
    state.value=null;
    state.proof=null;
    return false;
  }
  function drop(taskId){const state=states.get(taskId);if(state)expected.delete(state.watch);states.delete(taskId);}
  function pump(taskId,w) {
    const state=scope(taskId,w);if(!state)return;const reader=state.reader;
    if(state.pending)return state.pending;
    if(now()-state.last<PUMP_MIN_INTERVAL_MS)return;state.last=now();
    const inputs=nativeInputs(state);if(!inputs)return;
    const pending=(async()=>{
      const token=await reader.acquireCurrentQuery(w);if(!current(taskId,w,state)||!token)return;
      const tuple=matchTuple(state,token,nativeInputs(state));if(!tuple||!reader.currentQuery(token)||tuple.native_user_step_index!==ring.agyNativePromptIdentity?.(taskId)?.native_user_step_index)return;
      expected.set(w,{tuple,token,state,taskId});
      const value=await reader.read(w);if(!current(taskId,w,state)||!reader.currentQuery(token)||!value||!reader.current(value)||!sourceCurrent(value,w))return;
      if(JSON.stringify(matchTuple(state,token,nativeInputs(state)))!==JSON.stringify(tuple))return;
      state.value=value;
      state.proof={token,tuple,confirmedAt:null};
    })().catch(()=>{}).finally(()=>{if(state.pending===pending)state.pending=null;});state.pending=pending;return pending;
  }
  return {
    enabled,pump,drop,
    nativeTodoPresence(taskId,w){
      const state=scope(taskId,w);
      return visible(taskId,w,state)&&heldCurrent(taskId,w,state,nativeInputs(state))?true:null;
    },
    close(){for(const id of [...states.keys()])drop(id);},
    agyCliRetainedTodo(taskId,w){
      const state=scope(taskId,w);
      if(!visible(taskId,w,state))return null;
      return {...state.value,watch_binding:state.binding,source:state.value.source||SOURCE,
        ...(state.proof.confirmedAt===null?{}:{native_todo_confirmed_in_flight_at_ms:state.proof.confirmedAt})};
    },
    _pump:pump
  };
}
module.exports={createAgyCliNativeTodoAdapter,PUMP_MIN_INTERVAL_MS};
