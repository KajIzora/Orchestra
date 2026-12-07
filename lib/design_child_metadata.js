'use strict';
const wire=require('../extensions/chat-watch/design-child-wire');
const digest=value=>require('node:crypto').createHash('sha256').update(JSON.stringify(value)).digest('hex');
const {isDeepStrictEqual}=require('node:util');
/** Exact native verifier request configuration sidecar. Authorities must be
 * synchronous current production readers, never packet-supplied consent. */
function createDesignChildMetadataStore({now=Date.now,getSnapshot,getSourceConsent,maxEntries=200}={}) {
 const rows=new Map(),closed=new Set(),revoked=new Map();
 const key=v=>JSON.stringify([v.conversation_id,v.tab_id,v.task_id,v.instance_id,v.request_id]);
 function authority(v){let snapshot,consent;try{snapshot=getSnapshot?.(v.conversation_id,v.tab_id);consent=getSourceConsent?.(v);}catch{return null;}
  const child=snapshot?.native_children?.find(c=>c.id===v.task_id&&c.instance_id===v.instance_id);
  if(snapshot?.conversation_id!==v.conversation_id||snapshot.tab_id!==v.tab_id||snapshot.source_available!==true
   ||snapshot.native_child_source_available!==true||snapshot.source_epoch!==v.source_epoch||snapshot.native_query_id!==v.query_id
   ||!child||child.chat_id!==v.chat_id||child.query_message_id!==v.query_id||child.parent_tool_id!==v.parent_tool_id||child.viewport_key!==v.viewport_key)return null;
  return{metadata:consent?.metadata?.allowed===true&&consent.metadata.epoch===v.metadata_source_epoch,
   body:consent?.body?.allowed===true&&consent.body.epoch===v.body_source_epoch};
 }
 function close(v){closed.add(v.request_id);while(closed.size>1000)closed.delete(closed.values().next().value);rows.delete(key(v));}
 function loseResponse(v){const fence=revoked.get(v.request_id)||{};fence.response=true;revoked.set(v.request_id,fence);while(revoked.size>1000)revoked.delete(revoked.keys().next().value);
  v.response_source_available=false;v.response_events=[];delete v.response_sequence;delete v.response_observed_at;delete v.response_fingerprint;
 }
 function ingest(value){const v=wire.normalize(value,{tab:true,now:now()});if(!v)return{ok:false,error:'Invalid Design child request'};
  const k=key(v),old=rows.get(k);if(closed.has(v.request_id))return{ok:false,error:'Retired Design child request'};
  if(!v.source_available){closed.add(v.request_id);if(old?.request_id===v.request_id)rows.delete(k);while(closed.size>1000)closed.delete(closed.values().next().value);return{ok:true};}
  const a=authority(v);if(!a)return{ok:false,error:'Exact native Design task/query/source required'};
  if(old&&Date.parse(v.request_started_at)<Date.parse(old.request_started_at))return{ok:false,error:'Older Design child request'};
  if(!a.metadata&&!a.body){close(v);return{ok:false,error:'Current Design source authority required'};}
  const fence=revoked.get(v.request_id)||{},admitted={...v};
  if(!a.metadata||!v.metadata_enabled)fence.metadata=true;
  if(!a.body||!v.stream_optin)fence.body=true;
  if(v.response_source_available===false)fence.response=true;
  if(fence.metadata||fence.body||fence.response){revoked.set(v.request_id,fence);while(revoked.size>1000)revoked.delete(revoked.keys().next().value);}
  const same=old?.request_id===v.request_id;
  if(same && (old.body_source_epoch!==v.body_source_epoch||old.metadata_source_epoch!==v.metadata_source_epoch
    ||old.source_epoch!==v.source_epoch||old.request_started_at!==v.request_started_at))return{ok:false,error:'Conflicting Design child request'};
  if(same && (old.model&&v.model&&old.model!==v.model || old.effort&&v.effort&&old.effort!==v.effort
    ||old.prompt&&v.prompt&&old.prompt!==v.prompt))return{ok:false,error:'Conflicting native request configuration'};
  let response=same?(old.response_events||[]):[];
  const responseAllowed=a.body&&v.stream_optin&&!fence.body&&!fence.response;
  if(v.response_sequence!==undefined&&responseAllowed){
    if(!same)return{ok:false,error:'Admitted native request required before response'};
    if(v.response_sequence<(old.response_sequence||0))return{ok:false,error:'Older native child response'};
    if(v.response_sequence===old.response_sequence){if(old.response_fingerprint!==digest(v.response_events)){loseResponse(old);return{ok:false,error:'Conflicting native response sequence'};}return{ok:true,duplicate:true};}
    if(v.response_sequence!==(old.response_sequence||0)+1){loseResponse(old);return{ok:false,error:'Missing native response sequence'};}
    if(response.length+v.response_events.length>100){loseResponse(old);return{ok:false,error:'Native response bound reached'};}
    response=[...response,...v.response_events.map(e=>({...e,observed_at:v.response_observed_at,response_sequence:v.response_sequence}))];
    const tools=new Map(),siblings=[...rows.values()].filter(row=>row.conversation_id===v.conversation_id&&row.tab_id===v.tab_id&&row.task_id===v.task_id
      &&row.instance_id===v.instance_id&&row.query_id===v.query_id&&row.request_id!==v.request_id);
    for(const event of [...siblings.flatMap(row=>row.response_events||[]),...response])for(const tool of event.kind==='tool_invocation'?[event]:event.tool_invocations||[]){const prior=tools.get(tool.id);
      if(prior&&(prior.name!==tool.name||!isDeepStrictEqual(JSON.parse(prior.input_json),JSON.parse(tool.input_json)))){loseResponse(old);return{ok:false,error:'Conflicting native tool identity'};}
      tools.set(tool.id,tool);}
  }
  if(!a.metadata||!v.metadata_enabled||fence.metadata){delete admitted.model;delete admitted.effort;admitted.metadata_enabled=false;}
  if(!a.body||!v.stream_optin||fence.body){delete admitted.prompt;delete admitted.prompt_origin;admitted.stream_optin=false;response=[];}
  if(fence.response){response=[];admitted.response_source_available=false;}
  admitted.response_events=response;
  if(admitted.stream_optin&&!fence.response){admitted.response_sequence=v.response_sequence??(same?old.response_sequence:undefined);
    admitted.response_fingerprint=v.response_sequence!==undefined?digest(v.response_events):(same?old.response_fingerprint:undefined);
    if(same && !admitted.response_observed_at && old.response_observed_at)admitted.response_observed_at=old.response_observed_at;
  }else{delete admitted.response_sequence;delete admitted.response_observed_at;delete admitted.response_fingerprint;}
  if(JSON.stringify(admitted).length>512*1024){if(old)loseResponse(old);return{ok:false,error:'Native response storage bound reached'};}
  rows.set(k,admitted);while(rows.size>maxEntries||JSON.stringify([...rows.values()]).length>4*1024*1024)close(rows.values().next().value);
  while(closed.size>1000)closed.delete(closed.values().next().value);return{ok:true};
 }
 function read(cid,tab){const out=[];for(const v of [...rows.values()])if(v.conversation_id===cid&&v.tab_id===tab){
   const a=authority(v);if(!a||now()-Date.parse(v.request_started_at)>wire.MAX_AGE_MS){close(v);continue;}
   // Revocation permanently removes the captured value. Re-enabling a later
   // epoch cannot restore it even if the caller replays an old packet.
   const fence=revoked.get(v.request_id)||{};
   if(!a.metadata){delete v.model;delete v.effort;v.metadata_enabled=false;fence.metadata=true;}
   if(!a.body){delete v.prompt;delete v.prompt_origin;v.response_events=[];delete v.response_fingerprint;v.stream_optin=false;fence.body=true;}
   if(fence.metadata||fence.body||fence.response){revoked.set(v.request_id,fence);while(revoked.size>1000)revoked.delete(revoked.keys().next().value);}
   if(!v.metadata_enabled&&!v.stream_optin){close(v);continue;}const copy=JSON.parse(JSON.stringify(v));delete copy.response_fingerprint;out.push(copy);
  }return out.sort((a,b)=>Date.parse(a.request_started_at)-Date.parse(b.request_started_at));}
 function clear(cid,tab){for(const v of [...rows.values()])if(v.conversation_id===cid&&(tab===undefined||v.tab_id===tab))close(v);}
 function revoke(cid,tab,{body=false,metadata=false}={}){
  const m=typeof cid==='string'&&cid.match(/^design:([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}):(\*|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i);
  if(!m||!Number.isInteger(tab)||tab<=0||body!==true&&metadata!==true)return 0;
  let count=0;for(const v of [...rows.values()])if(v.tab_id===tab&&v.project_id===m[1].toLowerCase()&&(m[2]==='*'||v.conversation_id===cid.toLowerCase())){
   const fence=revoked.get(v.request_id)||{};
   if(body===true){delete v.prompt;delete v.prompt_origin;delete v.response_fingerprint;delete v.response_sequence;delete v.response_observed_at;v.response_events=[];v.stream_optin=false;fence.body=true;}
   if(metadata===true){delete v.model;delete v.effort;v.metadata_enabled=false;fence.metadata=true;}
   revoked.set(v.request_id,fence);if(!v.metadata_enabled&&!v.stream_optin)close(v);count++;
  }while(revoked.size>1000)revoked.delete(revoked.keys().next().value);return count;
 }
 function removeTab(tab){for(const v of [...rows.values()])if(v.tab_id===tab)close(v);}
 return{ingest,read,designChildRequests:read,clear,revoke,removeTab};
}
module.exports={createDesignChildMetadataStore};
