'use strict';
// Response-only historical metadata; physical source authority stays in the reader.
const crypto=require('node:crypto');
const {cloudPermissionSurface}=require('./claude_cloud_permission_route');
const {createClaudeCloudCoworkSsePermissionsReader}=require('./claude_cloud_cowork_sse_permissions');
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
function createCoworkSsePermissionsView({homeDir,getCurrentFrame,getPublicationFrame,getCseCandidate,getCurrentQuery,now=Date.now,retryCooldownMs=5000}={}){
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
   ||cloudPermissionSurface(watch)!=='claude-cloud-cowork'
   ||data(watch,'source')!=='local'||data(watch,'execution_mode')!=='cloud'||!/^cse_[A-Za-z0-9]{1,160}$/.test(data(watch,'session_id')||'')
   ||!flags(watch))return{frame:null,own:ownCaller};
  return{frame:{id,task,watch,raw,rawKey:metadataSignature(raw),key,at,joint,rootEpoch:data(joint,'epoch')},own:true};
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
   const mapped=Object.create(null);for(const k of Reflect.ownKeys(joint)){if(typeof k!=='string')return null;const d=Object.getOwnPropertyDescriptor(joint,k);if(!d||!own(d,'value'))return null;mapped[k]=d.value;}mapped.epoch=e.epoch;return mapped;
  }catch{return null;}
 }
 function readerJoint(id){return mappedJoint(id,getCurrentFrame(id));}
 function readerPublicationJoint(id,inspect){return mappedJoint(id,getPublicationFrame(id,inspect));}
 reader=createClaudeCloudCoworkSsePermissionsReader({homeDir,now,getCseCandidate,getCurrentQuery,getCurrentFrame:readerJoint,getPublicationFrame:readerPublicationJoint});

 function entry(f){let e=entries.get(f.id);if(e&&!matches(e,f)){retire(f.id,e);e=null;}
  if(!e){let incarnation=incarnations.get(f.task);if(!incarnation){incarnation=crypto.randomUUID();incarnations.set(f.task,incarnation);}
   e={task:f.task,key:f.key,rawKey:f.rawKey,rootEpoch:f.rootEpoch,epoch:crypto.createHash('sha256').update(JSON.stringify([incarnation,f.key,f.rawKey,f.rootEpoch])).digest('hex'),inflight:null,nextReadAt:0};entries.set(f.id,e);while(entries.size>100)retire(entries.keys().next().value);}return e;}
 function acquire(f,e){if(e.inflight||f.at<e.nextReadAt)return;e.nextReadAt=f.at+retryCooldownMs;
  const p=Promise.resolve().then(()=>{if(!passive(e,f))return null;return reader.snapshot(f.task,f.watch);}).then(value=>{
   if(closed||entries.get(f.id)!==e)return;const after=capture(f.id,f.watch).frame;if(!matches(e,after)){retire(f.id,e);return;}
   if(!value){e.value=null;return;}
   if(!reader.current(value,after.task,after.watch)){retire(f.id,e);return;}
   if(value&&!passive(e,after))retire(f.id,e);
   else if(value)e.value=value;
  }).catch(()=>{if(entries.get(f.id)===e)reader.revoke(f.id);}).finally(()=>{if(e.inflight===p)e.inflight=null;work.delete(p);});e.inflight=p;work.add(p);
 }
 function project(value,f,e,body){
  if(value.source!=='native-claude-cloud-cowork-sse-permissions'||value.source_kind!=='retained_native_cowork_http_cache_sse'||value.historical!==true
   ||value.lifecycle_available!==false||value.current_gate_available!==false||value.native_task_state!==false
   ||!/^cse_[A-Za-z0-9]{1,160}$/.test(value.session_id||'')||!/^cse_[A-Za-z0-9]{1,160}$/.test(value.frontend_session_id||'')
   ||![value.session_id,value.frontend_session_id].includes(data(f.watch,'session_id'))||!Array.isArray(value.permissions)||!value.permissions.length||value.permissions.length>5000
   ||!/^[a-f0-9]{64}$/.test(value.source_epoch||'')||!Number.isFinite(Date.parse(value.source_observed_at))||Date.parse(value.source_observed_at)>f.at
   ||!Number.isFinite(value.lease_expires_at_ms)||f.at>=value.lease_expires_at_ms||value.lease_expires_at_ms-Date.parse(value.source_observed_at)>75000)return null;
  const owner={kind:data(f.watch,'kind'),provider:data(f.watch,'provider'),surface:data(f.watch,'surface'),execution_mode:data(f.watch,'execution_mode'),source:'local',host:'local',session_id:data(f.watch,'session_id'),linked_at:data(f.watch,'linked_at')};
  for(const k of ['conversation_id','stream_optin',...ENABLED,...REFUSED])if(own(f.watch,k))owner[k]=data(f.watch,k);
  const permissions=value.permissions.map(p=>({...p}));
  return freeze({source:value.source,source_kind:value.source_kind,label:'Historical child permissions',historical:true,history_only:true,lifecycle_available:false,current_gate_available:false,native_task_state:false,
   task_id:f.id,session_id:value.session_id,frontend_session_id:value.frontend_session_id,query_id:value.query_id,sdk_session_id:value.sdk_session_id,execution_source:'local',watch_owner:owner,
   watch_binding_sha256:crypto.createHash('sha256').update(f.key).digest('hex'),watch_binding:JSON.stringify(f.watch),metadata_enabled:true,metadata_epoch:e.epoch,query_scope:value.query_scope,query_terminal_observed:value.query_terminal_observed,stated_parent_sdk_version:value.stated_parent_sdk_version,source_integrity:value.source_integrity,source_epoch:value.source_epoch,source_observed_at:value.source_observed_at,lease_expires_at_ms:value.lease_expires_at_ms,permissions,...body?{request_body:body}:{}});
 }
 function coworkRetainedSseChildPermissions(id,w){const acquired=capture(id,w),f=acquired.frame,e0=entries.get(id);
  if(!f){if(e0&&acquired.own)retire(id,e0);return null;}const e=entry(f);let value;
  try{value=e.value||null;if(!value){acquire(f,e);return null;}
   if(!reader.requestBody(value,f.task,f.watch)&&data(f.joint,'body_allowed')===true&&data(f.watch,'stream_optin')===true)acquire(f,e);
   const final=capture(id,w).frame;if(!matches(e,final)){retire(id,e);return null;}
   // Reader performs its final joint root authority and physical lease check.
   // No external callback or await follows it before the response-local copy.
   const authority=reader.publication(value,final.task,final.watch);if(!authority){retire(id,e);return null;}
   const body=authority.body;if(!passive(e,final)){retire(id,e);return null;}return project(value,final,e,body);
  }catch{retire(id,e);return null;}
 }
 return{coworkRetainedSseChildPermissions,revokeBody:id=>reader.revokeBody(id),revoke:id=>retire(id),settled:()=>Promise.allSettled([...work]),close:()=>{closed=true;entries.clear();reader.close();return Promise.allSettled([...work]);}};
}
module.exports={createCoworkSsePermissionsView};
