'use strict';

// A response-local view of dated native statements. No body, authority or
// positive result is persisted, and no event is appended to the ring.
const { createHash } = require('node:crypto');
const { projectCoworkBrowserChildProgress } = require('./cowork_browser_child_progress');
const { coworkContentRows } = require('./cowork_content_feed');
const SESSION = ['session_id','sessionId','native_session_id','nativeSessionId','cse_id','cseId','frontend_session_id','frontendSessionId','conversation_id','conversationId','conversation_uuid','conversationUuid','conversationUUID'];
const QUERY = ['query_id','queryId','native_query_id','nativeQueryId','native_turn_id','user_message_uuid','userMessageUuid','current_query_id','currentQueryId','parent_query_id','parentQueryId','query_uuid','queryUuid'];
const SDK = ['sdk_session_id','sdkSessionId','worker_session_id','workerSessionId','native_sdk_session_id'];
const ACTOR = ['agent_id','agentId','subagent_id','subagentId','child_id','childId','task_id','taskId','native_agent_id','nativeAgentId','native_child_id','nativeChildId','agent_uuid','agentUuid','subagent_uuid','subagentUuid','child_uuid','childUuid','tool_use_id','toolUseId','toolUseID','tool_id','toolId','task_tool_use_id','taskToolUseId','parent_tool_use_id','parentToolUseId','parentToolUseID','parent_id','parentId'];
const CONTAINERS = ['identity','owner','attribution','metadata','context','origin','execution','ownership','actor','source_identity','sourceIdentity','execution_context','executionContext'];
const token = v => typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(v);
const hash = v => createHash('sha256').update(v).digest('hex');

// Preserve field presence as well as value; reject accessors before they run.
function signature(value) {
  let count=0, size=0; const seen=new Set();
  function copy(v,depth=0) {
    if (v === undefined) return ['undefined'];
    if (v === null || typeof v === 'boolean') return v;
    if (typeof v === 'string') { size+=v.length; if(size>8000000)throw Error('size');return v; }
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (!v || typeof v !== 'object' || depth>18 || seen.has(v) || ++count>100000
      || ![Object.prototype,Array.prototype,null].includes(Object.getPrototypeOf(v))) throw Error('data');
    seen.add(v);const keys=Object.getOwnPropertyNames(v).sort();if(keys.length>20000)throw Error('keys');
    const result=keys.map(k=>{const d=Object.getOwnPropertyDescriptor(v,k);if(d.get||d.set)throw Error('accessor');return[k,copy(d.value,depth+1)];});
    seen.delete(v);return [Array.isArray(v)?'array':'object',result];
  }
  return hash(JSON.stringify(copy(value)));
}
// The session's own /cowork/<cse> page, or (merged transport) the /chat/<uuid> page the watch is bound from: the watch states
// its chat (chat_conversation_id), and the store admits that page's posts only under a binding of that chat to this session
// (lib/browser_chat.js ingestCoworkEvents), as the title and content readers take it (lib/browser_native_title.js,
// lib/cowork_content_feed.js). Until 2026-11-11 only the /cowork page counted, so a bound page's child progress, acquired and
// reported like a /cowork page's, was never served (live merged-CH1b, worker 2.1.322-ccs: the lane served without its notes).
function page(v,cid,chat) { try {const u=new URL(v);return u.origin==='https://claude.ai' && !u.username && !u.password && !u.search && !u.hash
  && (u.pathname.replace(/\/$/,'')===`/cowork/${cid}` || require('./browser_cowork').boundChatUrl(v,cid,chat));}catch{return false;} }
const { COWORK_WORKER_BUILD: WORKER_BUILD } = require('../extensions/chat-watch/code-watch-signals');
function owner(value,cid,query,sdk,child,build=child?.sdk_version) {
  let valid=true,count=0;const seen=new Set();
  function scan(o,depth=0,nested=false) {
    if(!o||typeof o!=='object'||Array.isArray(o)||depth>4||seen.has(o)||++count>80){valid=false;return;}
    seen.add(o);
    for(const[keys,expected]of [[SESSION,cid],[QUERY,query],[SDK,sdk]])for(const k of keys)if(Object.hasOwn(o,k)&&o[k]!==expected)valid=false;
    for(const k of ACTOR)if(Object.hasOwn(o,k)) {
      const expected=!child||['parent_tool_use_id','parentToolUseId','parentToolUseID','parent_id','parentId'].includes(k)?null
        :k==='agent_id'||['tool_use_id','toolUseId','toolUseID','tool_id','toolId','task_tool_use_id','taskToolUseId'].includes(k)?child.tool_id:child.native_task_id;
      if(o[k]!==expected)valid=false;
    }
    for(const k of ['host','execution_host','executionHost','source_host','sourceHost'])if(Object.hasOwn(o,k)&&![null,'','local'].includes(o[k]))valid=false;
    for(const k of ['remote_host','remoteHost'])if(Object.hasOwn(o,k)&&![null,''].includes(o[k]))valid=false;
    if(Object.hasOwn(o,'hostname')&&o.hostname!=='claude.ai')valid=false;
    if(Object.hasOwn(o,'source')&&!['local','browser'].includes(o.source))valid=false;
    for(const k of ['execution_mode','executionMode','source_kind','sourceKind','origin_source','originSource'])if(Object.hasOwn(o,k)&&o[k]!=='browser')valid=false;
    for(const k of ['execution_source','executionSource'])if(Object.hasOwn(o,k)&&o[k]!== 'local')valid=false;
    // A build stated beside the progress must be its own init's (a recorded fact, never a list; 2026-11-06).
    for(const k of ['claude_code_version','claudeCodeVersion','sdk_version','sdkVersion'])if(Object.hasOwn(o,k)&&(o[k]!==build||!WORKER_BUILD.test(o[k])))valid=false;
    for(const k of ['isReplay','is_replay','replay','isSidechain','isSideChain','is_sidechain','sidechain','invalid_attribution','is_background_agent','isBackgroundAgent'])if(Object.hasOwn(o,k)&&o[k]!==false)valid=false;
    for(const k of ['resume','resume_id','resumeId'])if(Object.hasOwn(o,k))valid=false;
    if(Object.hasOwn(o,'user_message_uuids')&&(!Array.isArray(o.user_message_uuids)||!o.user_message_uuids.length||o.user_message_uuids.length>512||o.user_message_uuids.some(q=>q!==query)))valid=false;
    for(const k of CONTAINERS)if(Object.hasOwn(o,k))scan(o[k],depth+1,true);
    if(nested)for(const[k,v]of Object.entries(o))if(!CONTAINERS.includes(k)&&k!=='user_message_uuids'&&v&&typeof v==='object')scan(v,depth+1,true);
  }
  scan(value);return valid;
}
const activeWatch = task => task?.watch_tracking || task?.paused_watch_tracking || task?.completed_watch_tracking;
function createCoworkBrowserChildProgressView({browserStore,now=Date.now,getSourceConsent}={}) {
  const bindings=new Map();
  const consent=(task,w)=>{
    const store=browserStore?.sourceConsent?.('claude',w.conversation_id,w.tab_id);
    const callback=typeof getSourceConsent==='function'?getSourceConsent(task,w):store;
    if(store?.allowed!==true || callback?.allowed!==true || typeof store.epoch!=='string' || !store.epoch
      || typeof store.source_key!=='string'||!store.source_key || callback.epoch!==store.epoch || callback.source_key!==store.source_key)return null;
    return {epoch:store.epoch,source_key:store.source_key};
  };
  function read(task,w,row) { let id;try {
    id=task?.id;if(!token(id))return null;
    const watchPin=signature(w),rowPin=signature(row),taskPin=signature([task.id,activeWatch(task)]),at=now();
    const denied=()=>{const prior=bindings.get(id);if(prior)prior.withdrawn=true;return null;};
    if(activeWatch(task)!==w || w?.kind!=='browser_chat'||w.provider!=='claude'||w.surface!=='cowork'
      ||!/^cse_[A-Za-z0-9]{1,160}$/.test(w.conversation_id||'')||!Number.isInteger(w.tab_id)||w.tab_id<=0
      ||!page(w.url,w.conversation_id,w.chat_conversation_id)||w.stream_optin!==true||w.source_available===false
      ||row?.task_id!==id||row.session_key!==w.conversation_id||!(token(row.turn_id)||Number.isSafeInteger(row.turn_id)&&row.turn_id>0)
      ||!Array.isArray(row.agents)||row.agents.length>128||!Number.isSafeInteger(at))return denied();
    const c=consent(task,w),snapshot=browserStore?.findSnapshot?.('claude',w.conversation_id,w.tab_id),history=browserStore?.coworkHistory?.(w.conversation_id);
    if(!c||!snapshot||!history)return denied();
    const sourcePin=signature([snapshot,history]),consentPin=signature(c),observed=Date.parse(history.source_observed_at),linked=Date.parse(w.linked_at);
    if(snapshot.provider!=='claude'||snapshot.surface!=='cowork'||snapshot.tab_id!==w.tab_id||snapshot.conversation_id!==w.conversation_id
      ||!page(snapshot.url,w.conversation_id,w.chat_conversation_id)||snapshot.source_available!==true||snapshot.native_turn_id!==history.native_turn_id
      ||history.session_id!==w.conversation_id||history.source_available!==true||history.content_optin!==true
      ||history.body_source_epoch!==c.epoch||history.body_source_key!==c.source_key||!token(history.source_read_epoch)
      ||!Number.isSafeInteger(observed)||observed>at||at-observed>75000||!Number.isSafeInteger(linked)||observed<linked)return denied();
    const reports=projectCoworkBrowserChildProgress(history,{observedAtMs:observed});
    if(!reports.length||reports.length>128)return denied();
    const sdk=reports[0].sdk_session_id,query=history.native_turn_id;
    const rowOwner={...row};delete rowOwner.task_id;delete rowOwner.agents;delete rowOwner.events;
    const build=reports[0].sdk_version;
    if(reports.some(p=>p.sdk_session_id!==sdk||p.sdk_version!==build)||!owner(w,w.conversation_id,query,sdk,undefined,build)||!owner(snapshot,w.conversation_id,query,sdk,undefined,build)
      ||!owner(rowOwner,w.conversation_id,query,sdk,undefined,build))return denied();
    const prior=bindings.get(id),binding=hash(JSON.stringify([watchPin,c.source_key,c.epoch]));
    if(prior&&(prior.binding!==binding||prior.withdrawn)&&(observed<=prior.observed||history.source_read_epoch===prior.readEpoch))return null;
    const projection=coworkContentRows(history,{nativeTaskState:true});
    const selected=reports.filter(p=>{
      const lanes=row.agents.filter(a=>a?.id===p.tool_id);if(lanes.length!==1||!Array.isArray(lanes[0].events)||lanes[0].events.length>10000
        ||!owner(lanes[0],p.native_session_id,p.query_id,p.sdk_session_id,p))return false;
      return lanes[0].events.some(e=>Number.isSafeInteger(e.seq)&&e.seq>0&&(!Object.hasOwn(e,'turn_id')||e.turn_id===row.turn_id)&&e.manual!==true&&e.source==null
        &&e.generated_source_revoked!==true&&e.cowork_native_task_withheld!==true&&e.cowork_browser_adapter===true&&e.cowork_browser_native_child===true
        &&e.cowork_session===p.native_session_id&&e.cowork_query===p.query_id&&e.agent_id===p.tool_id
        &&e.cowork_binding===`${w.conversation_id}:${w.linked_at}:${w.host||w.remote_host||'local'}`
        &&e.cowork_native_task_id===p.native_task_id&&e.cowork_native_task_tool_id===p.tool_id&&e.cowork_native_sdk_session===p.sdk_session_id
        &&e.cowork_native_task_started_sequence===p.started_sequence&&owner(e,p.native_session_id,p.query_id,p.sdk_session_id,p)
        &&projection.rows.some(n=>n.cowork_browser_native_child===true&&n.agent_id===p.tool_id&&n.kind===e.kind
          &&n.cowork_event_id===e.cowork_event_id&&n.cowork_seq===e.cowork_seq&&n.cowork_part===e.cowork_part
          &&n.cowork_native_task_id===e.cowork_native_task_id&&n.cowork_native_sdk_session===e.cowork_native_sdk_session
          &&n.cowork_native_authority_ms===e.cowork_native_authority_ms&&n.cowork_native_authority_state===e.cowork_native_authority_state));
    });
    if(!selected.length)return denied();
    // Consent callbacks may mutate source, watch or row. Read the source after
    // the final callback and compare both live references and immutable pins.
    const end=now(),finalConsent=consent(task,w),lastSnapshot=browserStore?.findSnapshot?.('claude',w.conversation_id,w.tab_id),lastHistory=browserStore?.coworkHistory?.(w.conversation_id);
    const storeConsent=browserStore?.sourceConsent?.('claude',w.conversation_id,w.tab_id);
    if(!finalConsent||signature(finalConsent)!==consentPin||storeConsent?.allowed!==true||storeConsent.epoch!==c.epoch||storeConsent.source_key!==c.source_key
      ||signature([snapshot,history])!==sourcePin||signature([lastSnapshot,lastHistory])!==sourcePin
      ||signature(w)!==watchPin||signature(row)!==rowPin||signature([task.id,activeWatch(task)])!==taskPin||activeWatch(task)!==w
      ||!Number.isSafeInteger(end)||end<at||end-observed>75000)return denied();
    bindings.delete(id);bindings.set(id,{binding,observed,readEpoch:history.source_read_epoch,withdrawn:false});while(bindings.size>200)bindings.delete(bindings.keys().next().value);
    return Object.freeze({source:'browser-cowork-native-task-progress',history_only:true,lifecycle_available:false,
      native_session_id:w.conversation_id,query_id:query,source_observed_at:history.source_observed_at,
      source_key:c.source_key,body_source_epoch:c.epoch,source_read_epoch:history.source_read_epoch,source_signature:sourcePin,
      statements:Object.freeze(selected.map(p=>Object.freeze({...p})))});
  }catch{if(id&&bindings.has(id))bindings.get(id).withdrawn=true;return null;} }
  return Object.freeze({read});
}
module.exports={createCoworkBrowserChildProgressView};
