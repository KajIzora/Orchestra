'use strict';
// Response-only historical metadata; physical source authority stays in the reader.
const crypto=require('node:crypto');
const {cloudPermissionSurface}=require('./claude_cloud_permission_route');
const {types}=require('node:util');
const {createClaudeCloudCurrentChildPermissionReader}=require('./claude_cloud_current_child_permission');
const own=(o,k)=>Object.hasOwn(o,k),plain=o=>o&&typeof o==='object'&&!Array.isArray(o)&&[Object.prototype,null].includes(Object.getPrototypeOf(o));
const data=(o,k)=>{const d=o&&typeof o==='object'?Object.getOwnPropertyDescriptor(o,k):null;return d&&own(d,'value')?d.value:undefined;};
const ENABLED=['source_available','sourceAvailable','metadata_available','metadataAvailable','source_enabled','sourceEnabled','metadata_enabled','metadataEnabled','metadata_consent','metadataConsent'];
const REFUSED=['isSidechain','isSideChain','is_sidechain','sidechain','isReplay','is_replay','replay','invalidAttribution','invalid_attribution','source_refused','sourceRefused','metadata_refused','metadataRefused'];
function signature(v){let nodes=0,chars=0;const seen=new Set;function copy(x,d){
 if(++nodes>2048||d>12)throw Error('shape bound');if(x===null||typeof x==='boolean')return x;
 if(typeof x==='number'){if(!Number.isFinite(x))throw Error('number');return x;}
 if(typeof x==='string'){chars+=x.length;if(x.length>8192||chars>65536)throw Error('string bound');return x;}
 if(typeof x!=='object'||seen.has(x)||!Array.isArray(x)&&!plain(x))throw Error('shape');seen.add(x);
 const keys=Reflect.ownKeys(x);if(keys.length>256)throw Error('key bound');const out=Array.isArray(x)?[]:Object.create(null);
 for(const k of keys.filter(k=>!(k==='length'&&Array.isArray(x))).sort()){if(typeof k!=='string')throw Error('symbol');const a=Object.getOwnPropertyDescriptor(x,k);if(!a||!own(a,'value'))throw Error('accessor');out[k]=copy(a.value,d+1);}return out;
 }return JSON.stringify(copy(v,0));}
function metadataSignature(w){const x=Object.create(null);for(const k of Reflect.ownKeys(w)){if(k==='stream_optin')continue;const d=Object.getOwnPropertyDescriptor(w,k);if(typeof k!=='string'||!d||!own(d,'value'))throw Error('watch shape');x[k]=d.value;}return signature(x);}
function flags(o){return ENABLED.every(k=>!own(o,k)||data(o,k)===true)&&REFUSED.every(k=>!own(o,k)||data(o,k)===false);}
function freeze(v){if(v&&typeof v==='object'){for(const x of Object.values(v))freeze(x);Object.freeze(v);}return v;}
function createClaudeCloudCurrentChildPermissionView({homeDir,getCurrentFrame,getPublicationFrame,now=Date.now,retryCooldownMs=5000}={}){
 if(typeof getCurrentFrame!=='function'||typeof getPublicationFrame!=='function'||typeof now!=='function')throw Error('joint root frame required');
 if(!Number.isFinite(retryCooldownMs)||retryCooldownMs<5000||retryCooldownMs>30000)throw Error('cooldown bound');
 const entries=new Map,work=new Set,incarnations=new WeakMap;let closed=false,reader;
 function retire(id,e){if(e&&entries.get(id)!==e)return;entries.delete(id);reader?.revoke(id);}
 function capture(id,w){let ownCaller=false;try{
  if(closed||typeof id!=='string'||!id||id.length>200||!plain(w))return{frame:null,own:false};
  const key=metadataSignature(w),at=now(),joint=getCurrentFrame(id),task=data(joint,'task'),watch=data(joint,'watch'),raw=data(task,'watch_tracking');
  ownCaller=plain(watch)&&metadataSignature(watch)===key||raw===w;
  if(!plain(joint)||!Number.isFinite(at)||!plain(task)||data(task,'id')!==id||!plain(watch)||!plain(raw)||metadataSignature(watch)!==key
   ||data(joint,'metadata')!==true||!flags(joint)||typeof data(joint,'epoch')!=='string'||!data(joint,'epoch')||data(joint,'epoch').length>256
   ||!cloudPermissionSurface(watch)
   ||data(watch,'source')!=='local'||data(watch,'execution_mode')!=='cloud'||!/^(?:cse|session)_[A-Za-z0-9]{1,160}$/.test(data(watch,'session_id')||'')
   ||!flags(watch))return{frame:null,own:ownCaller};
  const bodyEpoch=data(joint,'body_allowed')===true&&data(watch,'stream_optin')===true&&typeof data(joint,'body_epoch')==='string'&&data(joint,'body_epoch')&&data(joint,'body_epoch').length<=256?data(joint,'body_epoch'):null;return{frame:{id,task,watch,raw,rawKey:metadataSignature(raw),key,at,joint,rootEpoch:data(joint,'epoch'),bodyEpoch},own:true};
 }catch{return{frame:null,own:ownCaller};}}
 function matches(e,f){return !!e&&!!f&&e.task===f.task&&e.key===f.key&&e.rawKey===f.rawKey&&e.rootEpoch===f.rootEpoch;}
 function passive(e,f){try{return !closed&&entries.get(f.id)===e&&matches(e,f)&&metadataSignature(data(f.task,'watch_tracking'))===f.rawKey
  &&metadataSignature(f.raw)===f.rawKey&&metadataSignature(f.watch)===f.key&&data(f.joint,'task')===f.task&&data(f.joint,'watch')===f.watch
  &&data(f.joint,'metadata')===true&&data(f.joint,'epoch')===f.rootEpoch&&flags(f.joint)&&flags(f.watch);}catch{return false;}}
 function mappedJoint(id,joint){
  const e=entries.get(id);if(closed||!e)return null;
  try{const task=data(joint,'task'),watch=data(joint,'watch'),raw=data(task,'watch_tracking');
   if(!plain(joint)||task!==e.task||!plain(watch)||metadataSignature(watch)!==e.key||!plain(raw)||metadataSignature(raw)!==e.rawKey
    ||data(joint,'metadata')!==true||data(joint,'epoch')!==e.rootEpoch||!flags(joint)||!flags(watch)||entries.get(id)!==e||closed)return null;
   const mapped=Object.create(null);for(const k of Reflect.ownKeys(joint)){if(typeof k!=='string')return null;const d=Object.getOwnPropertyDescriptor(joint,k);if(!d||!own(d,'value'))return null;mapped[k]=d.value;}mapped.epoch=e.epoch;mapped.root_metadata_epoch=e.rootEpoch;return mapped;
  }catch{return null;}
 }
 function readerJoint(id){return mappedJoint(id,getCurrentFrame(id));}
 function readerPublicationJoint(id,inspect){return mappedJoint(id,getPublicationFrame(id,inspect));}
 reader=createClaudeCloudCurrentChildPermissionReader({homeDir,now,getCurrentFrame:readerJoint,getPublicationFrame:readerPublicationJoint});

 function entry(f){let e=entries.get(f.id);if(e&&!matches(e,f)){retire(f.id,e);e=null;}
  if(!e){let incarnation=incarnations.get(f.task);if(!incarnation){incarnation=crypto.randomUUID();incarnations.set(f.task,incarnation);}
   e={task:f.task,key:f.key,rawKey:f.rawKey,rootEpoch:f.rootEpoch,epoch:crypto.createHash('sha256').update(JSON.stringify([incarnation,f.key,f.rawKey,f.rootEpoch])).digest('hex'),inflight:null,nextReadAt:0};entries.set(f.id,e);while(entries.size>100)retire(entries.keys().next().value);}return e;}
 function acquire(f,e){if(e.inflight||f.at<e.nextReadAt)return;e.nextReadAt=f.at+retryCooldownMs;e.bodyAttemptEpoch=f.bodyEpoch;
  const p=Promise.resolve().then(()=>{if(!passive(e,f))return null;return reader.snapshot(f.task,f.watch);}).then(value=>{
   if(closed||entries.get(f.id)!==e)return;const after=capture(f.id,f.watch).frame;if(!matches(e,after)){retire(f.id,e);return;}
   if(!value){e.value=null;return;}
   if(!reader.current(value,after.task,after.watch)){retire(f.id,e);return;}
   if(value&&!passive(e,after))retire(f.id,e);
   else if(value)e.value=value;
  }).catch(()=>{if(entries.get(f.id)===e)reader.revoke(f.id);}).finally(()=>{if(e.inflight===p)e.inflight=null;work.delete(p);});e.inflight=p;work.add(p);
 }
 function project(value,f,e,publication){
  if(value.source!=='native-claude-cloud-current-child-permission-observation'||value.source_kind!=='physical_native_watch_and_own_complete_sse'||value.current_permission_observation!==true||value.metadata_only!==true||value.history_only!==false||value.lifecycle_available!==false||value.parent_state_available!==false||value.child_state_available!==false||!/^cse_[A-Za-z0-9]{1,160}$/.test(value.session_id||'')||![value.session_id,value.frontend_session_id].includes(data(f.watch,'session_id'))||!/^[a-f0-9]{64}$/.test(value.source_epoch||'')||value.metadata_epoch!==e.epoch||value.metadata_enabled!==true||value.source_available!==true||!Number.isFinite(Date.parse(value.source_observed_at))||Date.parse(value.source_observed_at)>f.at||!Number.isFinite(value.lease_expires_at_ms)||f.at>=value.lease_expires_at_ms||value.lease_expires_at_ms-Date.parse(value.source_observed_at)>75000)return null;
  const owner={kind:data(f.watch,'kind'),provider:data(f.watch,'provider'),surface:data(f.watch,'surface'),execution_mode:data(f.watch,'execution_mode'),source:'local',host:'local',session_id:data(f.watch,'session_id'),linked_at:data(f.watch,'linked_at')};
  for(const k of ['native_session_id','conversation_id','stream_optin',...ENABLED,...REFUSED])if(own(f.watch,k))owner[k]=data(f.watch,k);
  const names=['source','source_kind','session_id','frontend_session_id','query_id','sdk_session_id','stated_parent_sdk_version','child_id','parent_tool_use_id','tool_use_id','tool_name','request_id','request_at','request_sequence','tool_call_sequence','native_watch_updated_at','native_watch_last_event_at','native_worker_status','native_connection_status','observation','current_permission_observation','metadata_only','history_only','lifecycle_available','parent_state_available','child_state_available','policy','source_epoch','source_observed_at','lease_expires_at_ms'];const out={};for(const k of names)out[k]=value[k];
  const body=publication?.current_request_body;const bodyAllowed=body&&f.bodyEpoch===body.body_epoch&&body.source_epoch===value.source_epoch&&body.metadata_epoch===e.epoch&&body.task_id===f.id&&body.lease_expires_at_ms===value.lease_expires_at_ms;
  return freeze({...out,...bodyAllowed?{current_request_body:body}:{},label:'Child approval observed',source_label:'Current bounded native permission observation',task_id:f.id,execution_source:'local',watch_owner:owner,watch_binding:JSON.stringify(f.watch),watch_binding_sha256:crypto.createHash('sha256').update(JSON.stringify(f.watch)).digest('hex'),metadata_enabled:true,source_available:true,metadata_epoch:e.epoch,root_metadata_epoch:e.rootEpoch});
 }
 function currentNativeChildPermissionObservation(id,w){const acquired=capture(id,w),f=acquired.frame,e0=entries.get(id);
  if(!f){if(e0&&acquired.own)retire(id,e0);return null;}const e=entry(f),value=e.value||null;if(!value){acquire(f,e);return null;}if(f.bodyEpoch&&e.bodyAttemptEpoch!==f.bodyEpoch)acquire(f,e);
  try{const final=capture(id,w).frame;if(!matches(e,final)){retire(id,e);return null;}
   // All external view callbacks precede the source's mandatory atomic inspection.
   const publication=reader.publication(value,final.task,final.watch);if(!publication){retire(id,e);return null;}
   if(!passive(e,final)){retire(id,e);return null;}return project(value,final,e,publication);
  }catch{retire(id,e);return null;}
 }


 function currentPermissionBodyCaptureFacts(id,w,expected){
  // No acquisition or body rearm is triggered by capture. Unknown stays null.
  let expectedCopy;try{if(types.isProxy(w)||!plain(expected)||types.isProxy(expected)||Reflect.ownKeys(expected).some(k=>{const d=Object.getOwnPropertyDescriptor(expected,k);return typeof k!=='string'||!d||!d.enumerable||!own(d,'value')||typeof d.value!=='string';}))return null;expectedCopy=JSON.parse(signature(expected));}catch{return null;}
  const e=entries.get(id),value=e?.value;if(!e||!value||closed)return null;
  const acquired=capture(id,w),f=acquired.frame;if(f&&data(f.joint,'feed_turn_id')!==expectedCopy?.turn_id)return null;if(!matches(e,f)){if(acquired.own)retire(id,e);return null;}
  try{
   // Source snapshots the closed expected tuple before its final atomic native
   // inspection. All subsequent work is passive private membership/data checks.
   const publication=reader.publication(value,f.task,f.watch,expectedCopy),facts=publication?.capture_facts;
   if(!facts||data(f.joint,'feed_turn_id')!==facts.binding.turn_id||!passive(e,f)||e.value!==value||facts.metadata_epoch!==e.epoch||facts.root_metadata_epoch!==e.rootEpoch||signature(facts.watch)!==signature(f.watch))return null;
   return facts;
  }catch{return null;}
 }
 return{currentPermissionBodyCaptureFacts,currentNativeChildPermissionObservation,revokeBody:id=>reader.revokeBody(id),revoke:id=>retire(id),settled:()=>Promise.allSettled([...work]),close:()=>{closed=true;entries.clear();reader.close();return Promise.allSettled([...work]);}};
}
module.exports={createClaudeCloudCurrentChildPermissionView};
