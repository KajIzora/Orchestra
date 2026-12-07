'use strict';
const signals=require('../extensions/chat-watch/chatgpt-history-signals'),STALE_MS=75000;
const fingerprint=p=>require('node:crypto').createHash('sha256').update(JSON.stringify(p)).digest('hex');
function createBrowserChatGptHistoryStore({now=Date.now,getBodyConsent,getMetadataConsent,getCurrentQuery}={}){
 const scopes=new Map(),key=(cid,tab)=>JSON.stringify([cid,tab]);
 const same=(a,p)=>a.source===p.source_epoch&&a.epoch===p.body_source_epoch&&a.request===p.request_id&&a.sequence===p.request_sequence&&a.generation===p.generation_sequence&&a.started===p.request_started_at&&a.acquisition===p.acquisition;
 function clear(cid,tab){const o=scopes.get(key(cid,tab));if(o){o.content=null;o.metadata=null;o.completeKey='';o.retired=true;}}
 const call=(fn,...args)=>{try{return fn?.(...args);}catch(_){return null;}};
 function current(o){const consent=call(getBodyConsent,'chatgpt',o.cid,o.tab);
  if(consent?.allowed!==true||consent.epoch!==o.epoch||consent.source_key!==o.bodyKey)return false;
  const q=call(getCurrentQuery,o.cid,o.tab);
  return !!q&&q.generating===false&&q.source_available!==false&&(q.native_working_turn_id===o.content?.native_working_turn_id||q.binding_basis==='native-current-DOM-message-pair'&&q.native_user_message_id===o.content?.native_user_message_id&&q.native_message_id===o.content?.native_message_id)
   &&(!q.native_turn_exchange_id||q.native_turn_exchange_id===o.content.native_turn_exchange_id)
   &&(!q.native_user_message_id||q.native_user_message_id===o.content.native_user_message_id)
   &&(!q.native_message_id||q.native_message_id===o.content.native_message_id)&&(!q.native_request_id||q.native_request_id===o.content.native_request_id);
 }
 function ingest(raw){const p=signals.normalizePacket(raw,{requireTab:true});if(!p)return{ok:false,error:'Exact native ChatGPT history required'};
  const id=key(p.conversation_id,p.tab_id),old=scopes.get(id);
  if(p.event_kind==='source_loss'){if(!old||!same(old,p))return{ok:false,error:'Foreign history loss'};clear(p.conversation_id,p.tab_id);return{ok:true,revoked:true};}
  const permission=call(getBodyConsent,'chatgpt',p.conversation_id,p.tab_id);
  if(permission?.allowed!==true||permission.epoch!==p.body_source_epoch||!permission.source_key||p.t>now()||now()-p.request_started_at>STALE_MS)return{ok:false,error:'Current document body authority required'};
  if(p.event_kind==='request_start'){
   if(old&&same(old,p)&&!old.retired&&old.startKey===JSON.stringify(p))return{ok:true,duplicate:true};
   if(old&&old.epoch===p.body_source_epoch&&(old.source!==p.source_epoch||p.request_sequence<=old.sequence||p.generation_sequence<old.generation||p.request_started_at<old.started))return{ok:false,error:'Older history request'};
   scopes.delete(id);scopes.set(id,{cid:p.conversation_id,tab:p.tab_id,url:p.url,source:p.source_epoch,epoch:p.body_source_epoch,bodyKey:permission.source_key,
    request:p.request_id,sequence:p.request_sequence,generation:p.generation_sequence,started:p.request_started_at,acquisition:p.acquisition,t:p.t,startKey:JSON.stringify(p),content:null,metadata:null,retired:false});
   while(scopes.size>100)scopes.delete(scopes.keys().next().value);return{ok:true};
  }
  if(!old||!same(old,p)||old.retired||p.t<old.t)return{ok:false,error:'Exact admitted history request required'};
  const {metadata_consent,metadata_source_epoch,model,native_effort,metadata_source,native_title,...bodyIdentity}=p;
  const signature=fingerprint(bodyIdentity);if(old.completeKey&&old.completeKey!==signature){clear(p.conversation_id,p.tab_id);return{ok:false,error:'Conflicting history completion'};}
  old.content=Object.fromEntries(['native_message_id','native_user_message_id','native_request_id','native_turn_exchange_id','native_working_turn_id','binding_basis','native_final_qualified','native_elapsed_clock','prompt','text','native_title','native_tools','native_question','native_research','native_research_message_id','research_report_text'].filter(k=>p[k]!==undefined).map(k=>[k,p[k]]));old.completeKey=signature;old.t=p.t;
  const md=call(getMetadataConsent,'chatgpt',p.conversation_id,p.tab_id);
  old.metadata=p.metadata_consent===true&&md?.allowed===true&&md.epoch===p.metadata_source_epoch&&md.source_key
   ?{epoch:md.epoch,key:md.source_key,model:p.model,native_effort:p.native_effort,metadata_source:p.metadata_source}:null;
  if(!current(old)){clear(p.conversation_id,p.tab_id);return{ok:false,error:'Current exact native working-turn cohort required'};}return{ok:true};
 }
 function read(cid,tab,watch=null){const o=scopes.get(key(cid,tab));if(!o||o.retired||!o.content)return null;
  if(watch&&(watch.provider!=='chatgpt'||watch.surface&&watch.surface!=='chat'||watch.conversation_id!==cid||watch.tab_id!==tab||signals.page(watch.url)?.cid!==cid||watch.host||watch.remote_host||watch.source==='ssh'))return null;
  if(!current(o)){clear(cid,tab);return null;}
  const query=call(getCurrentQuery,cid,tab),title=query?.native_title_snapshot;
  if(o.content.native_title&&typeof title==='string'&&title&&query.native_title_snapshot_at>=o.t&&title!==o.content.native_title)delete o.content.native_title;
  const titleCurrent=!!o.content.native_title&&(now()-o.t<=STALE_MS||title===o.content.native_title&&query?.native_title_snapshot_at>=o.t);
  const md=call(getMetadataConsent,'chatgpt',cid,tab);if(o.metadata&&(md?.allowed!==true||md.epoch!==o.metadata.epoch||md.source_key!==o.metadata.key))o.metadata=null;
  const {native_title:cachedTitle,native_elapsed_clock:clock,...immutable}=o.content;
  return{...immutable,...(clock&&query?.clock_current===true&&watch?.chatgpt_conversation_origin===''?{native_elapsed_clock:{...clock}}:{}),...(titleCurrent?{native_title:cachedTitle,native_title_scope:'snapshot'}:{}),...(o.metadata?.model?{model:o.metadata.model,native_effort:o.metadata.native_effort,metadata_source:o.metadata.metadata_source,metadata_source_epoch:o.metadata.epoch}:{}),
   provider:'chatgpt',surface:'chat',source:signals.SOURCE,conversation_id:cid,tab_id:tab,url:o.url,body_source_epoch:o.epoch,body_source_key:o.bodyKey,source_epoch:o.source,
   acquisition:o.acquisition,request_id:o.request,request_sequence:o.sequence,generation_sequence:o.generation,history_only:true,lifecycle_available:false,observed_at:new Date(o.t).toISOString()};
 }
 function removeTab(tab){for(const[id,o]of scopes)if(o.tab===tab)scopes.delete(id);}
 return{ingest,read,clear,removeTab};
}
module.exports={createBrowserChatGptHistoryStore,STALE_MS};
