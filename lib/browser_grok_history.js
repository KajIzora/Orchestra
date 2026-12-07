'use strict';
const signals=require('../extensions/chat-watch/grok-history-signals'),{createHash}=require('node:crypto');
const STALE_MS=75000,MAX_SCOPES=100;
const fingerprint=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const freeze=x=>{if(x&&typeof x==='object'){Object.values(x).forEach(freeze);Object.freeze(x);}return x;};
const call=(fn,...args)=>{try{return fn?.(...args);}catch{return null;}};
const copy=x=>{try{return x==null?x:JSON.parse(JSON.stringify(x));}catch{return null;}};
/** Immutable retained source; every read also needs an independent, current native DOM tuple. */
function createBrowserGrokHistoryStore({now=Date.now,getBodyConsent,getMetadataConsent,getCurrentQuery}={}){
 const scopes=new Map(),key=(cid,tab)=>typeof cid==='string'&&/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(cid)&&Number.isInteger(tab)&&tab>0?JSON.stringify([cid,tab]):null;
 const same=(o,p)=>o.source===p.source_epoch&&o.epoch===p.body_source_epoch&&o.request===p.request_id
   &&o.sequence===p.request_sequence&&o.generation===p.generation_sequence&&o.started===p.request_started_at&&o.url===p.url;
 function retire(o){if(o){o.retired=true;o.content=null;o.metadata=null;}}
 function clear(cid,tab){retire(scopes.get(key(cid,tab)));}
 function current(o){
  if(scopes.get(key(o.cid,o.tab))!==o||o.retired||!o.content)return false;
  const permission=copy(call(getBodyConsent,'grok',o.cid,o.tab)),q=copy(call(getCurrentQuery,o.cid,o.tab)),clock=now();
  if(o.retired||!o.content||permission?.allowed!==true||permission.epoch!==o.epoch||permission.source_key!==o.bodyKey
    ||!q||!signals.rootAliases(q,o.cid,o.content.native_query_id,o.content.native_response_id)
    ||q.source_available!==true||q.generating!==false||q.failure_signal===true
    ||q.tab_id!==undefined&&q.tab_id!==o.tab||q.provider!==undefined&&q.provider!=='grok'
    ||q.binding_basis!=='native-current-Grok-DOM-response-pair'||signals.page(q.url)?.url!==o.url
    ||q.native_query_id!==o.content.native_query_id||q.native_response_id!==o.content.native_response_id
    ||q.native_prompt!==o.content.prompt||q.dom_query_body_epoch!==o.epoch||q.dom_query_source_key!==o.bodyKey
    ||q.dom_query_document_epoch!==o.source||typeof q.dom_query_observed_at_ms!=='number'
    ||!Number.isFinite(clock)||!Number.isFinite(q.dom_query_observed_at_ms)
    ||q.dom_query_observed_at_ms<o.started||clock-q.dom_query_observed_at_ms<0||clock-q.dom_query_observed_at_ms>STALE_MS)return false;
  const again=call(getBodyConsent,'grok',o.cid,o.tab);
  return scopes.get(key(o.cid,o.tab))===o&&!o.retired&&!!o.content
    &&again?.allowed===true&&again.epoch===o.epoch&&again.source_key===o.bodyKey;
 }
 function ingest(raw){
  const p=signals.normalizePacket(raw,{requireTab:true});if(!p)return{ok:false,error:'Exact native Grok history packet required'};
  const id=key(p.conversation_id,p.tab_id),old=scopes.get(id),wasRetired=old?.retired;
  if(p.event_kind==='source_loss'){
   if(!old||!same(old,p)||p.t<old.t)return{ok:false,error:'Foreign Grok history withdrawal'};
   retire(old);return{ok:true,revoked:true};
  }
  const permission=copy(call(getBodyConsent,'grok',p.conversation_id,p.tab_id)),clock=now();
  if(permission?.allowed!==true||permission.epoch!==p.body_source_epoch||typeof permission.source_key!=='string'||!permission.source_key
    ||!Number.isFinite(clock)||p.t>clock||clock-p.t>STALE_MS||clock-p.request_started_at>STALE_MS)
    return{ok:false,error:'Current exact Grok document body authority required'};
  if(scopes.get(id)!==old||old?.retired!==wasRetired)return{ok:false,error:'Grok source changed during authority read'};
  if(p.event_kind==='request_start'){
   if(old&&same(old,p)&&!old.retired&&old.startKey===fingerprint(p))return{ok:true,duplicate:true};
   if(old&&old.epoch===p.body_source_epoch&&(old.source!==p.source_epoch||p.request_sequence<=old.sequence
     ||p.generation_sequence<old.generation||p.request_started_at<old.started))return{ok:false,error:'Older or conflicting Grok history request'};
   scopes.delete(id);scopes.set(id,{cid:p.conversation_id,tab:p.tab_id,url:p.url,source:p.source_epoch,epoch:p.body_source_epoch,
    bodyKey:permission.source_key,request:p.request_id,sequence:p.request_sequence,generation:p.generation_sequence,
    started:p.request_started_at,t:p.t,startKey:fingerprint(p),completeKey:'',content:null,metadata:null,retired:false});
   while(scopes.size>MAX_SCOPES)scopes.delete(scopes.keys().next().value);return{ok:true,accepted:0};
  }
  if(!old||!same(old,p)||old.retired||p.t<old.t)return{ok:false,error:'Exact admitted Grok history request required'};
  const signature=fingerprint(p);
  if(old.completeKey&&old.completeKey!==signature){retire(old);return{ok:false,error:'Conflicting Grok history completion'};}
  if(old.completeKey){if(!current(old)){retire(old);return{ok:false,error:'Current exact Grok native DOM tuple required'};}return{ok:true,duplicate:true};}
  old.content=freeze(copy(Object.fromEntries(['native_query_id','native_response_id','native_user_parent_response_id','native_user_create_time',
    'native_response_create_time','binding_basis','historical_final_snapshot','prompt','text','notes','entry_count','content_format','history_only','lifecycle_available'].map(k=>[k,p[k]]))));
  old.completeKey=signature;old.t=p.t;
  const md=copy(call(getMetadataConsent,'grok',old.cid,old.tab));
  old.metadata=p.metadata_consent===true&&md?.allowed===true&&md.epoch===p.metadata_source_epoch&&typeof md.source_key==='string'&&md.source_key
   ?freeze({epoch:md.epoch,key:md.source_key,...copy(Object.fromEntries(['reported_response_model','native_requested_model','native_requested_effort',
     'native_request_metadata_alias','metadata_source'].filter(k=>p[k]!==undefined).map(k=>[k,p[k]])))}) :null;
  if(!current(old)){retire(old);return{ok:false,error:'Current exact Grok native DOM tuple required'};}
  return{ok:true,accepted:1};
 }
 const watchFields=[...new Set(['kind','provider','surface','tab_id','url','linked_at','stream_optin','clear_cancelled',...signals.ROOT_ALIAS_KEYS])];
 const watchKey=w=>fingerprint(watchFields.map(k=>[k,Object.hasOwn(w,k),w[k]]));
 function watchCurrent(watch,cid,tab,o){
  const route=signals.page(watch?.url,{requireResponse:false});
  return !!watch&&watch.kind==='browser_chat'&&watch.provider==='grok'
   &&signals.rootAliases(watch,cid,o.content?.native_query_id,o.content?.native_response_id)
   &&watch.conversation_id===cid&&watch.tab_id===tab&&route?.cid===cid
   &&(!route.response_id||route.response_id===o.content?.native_response_id)&&!watch.clear_cancelled;
 }
 function read(cid,tab,watch){
  const o=scopes.get(key(cid,tab));if(!o||o.retired||!o.content)return null;
  if(!watchCurrent(watch,cid,tab,o))return null;
  if(watch.stream_optin!==true){retire(o);return null;}
  const binding=watchKey(watch);
  if(!current(o)){retire(o);return null;}
  const q=call(getCurrentQuery,cid,tab),linked=watch.linked_at===undefined?null:Date.parse(watch.linked_at);
  if(linked!==null&&(!Number.isFinite(linked)||q?.dom_query_observed_at_ms<linked)){retire(o);return null;}
  const md=call(getMetadataConsent,'grok',cid,tab);
  if(o.metadata&&(md?.allowed!==true||md.epoch!==o.metadata.epoch||md.source_key!==o.metadata.key))o.metadata=null;
  if(scopes.get(key(cid,tab))!==o||watchKey(watch)!==binding||!current(o)){retire(o);return null;}
  const finalMetadata=call(getMetadataConsent,'grok',cid,tab),finalBody=call(getBodyConsent,'grok',cid,tab);
  if(finalBody?.allowed!==true||finalBody.epoch!==o.epoch||finalBody.source_key!==o.bodyKey||watchKey(watch)!==binding){retire(o);return null;}
  if(o.metadata&&(finalMetadata?.allowed!==true||finalMetadata.epoch!==o.metadata.epoch||finalMetadata.source_key!==o.metadata.key))o.metadata=null;
  // Final callbacks can retire/replace this source or change watch authority.
  // Validate both before and after the last callback-based native lease check.
  if(scopes.get(key(cid,tab))!==o||o.retired||!o.content||watchKey(watch)!==binding
    ||!watchCurrent(watch,cid,tab,o)||!current(o)
    ||scopes.get(key(cid,tab))!==o||o.retired||!o.content||watchKey(watch)!==binding
    ||!watchCurrent(watch,cid,tab,o)){retire(o);return null;}
  const {epoch:metadataEpoch,key:metadataKey,...metadata}=o.metadata||{};
  const result=freeze({...o.content,...metadata,...(o.metadata?{metadata_source_epoch:metadataEpoch,metadata_source_key:metadataKey}:{}),
   provider:'grok',surface:'chat',source:signals.SOURCE,conversation_id:cid,tab_id:tab,url:o.url,source_epoch:o.source,
   body_source_epoch:o.epoch,body_source_key:o.bodyKey,request_id:o.request,request_sequence:o.sequence,generation_sequence:o.generation,
   request_started_at:o.started,observed_at:new Date(o.t).toISOString(),history_only:true,lifecycle_available:false});
  return result;
 }
 function removeTab(tab){for(const[id,o]of scopes)if(o.tab===tab){retire(o);scopes.delete(id);}}
 return{ingest,read,clear,removeTab};
}
module.exports={createBrowserGrokHistoryStore,SOURCE:signals.SOURCE,STALE_MS,MAX_SCOPES};
