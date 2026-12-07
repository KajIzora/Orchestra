/* Exact passive Grok response history. No execution lifecycle or effective model/effort inference. */
(function(root){
 'use strict';
 const SOURCE='grok_native_response_history_v1';
 const CAPS=Object.freeze({response:1048576,messages:128,text:65536,steps:64,notes:128,note:2000,depth:20});
 const UUID=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
 const EPOCH=/^[A-Za-z0-9_-]{8,100}:(0|[1-9]\d{0,15})$/;
 const ROOT_ALIAS_KEYS=Object.freeze(['conversation_id','conversationId','conversation_uuid','conversationUuid',
  'response_id','responseId','native_response_id','nativeResponseId','parent_response_id','parentResponseId',
  'query_id','queryId','user_message_uuid','userMessageUuid','native_query_id','nativeQueryId',
  'agent_id','agentId','child_id','childId','subagent_id','subagentId','parent_tool_use_id','parentToolUseId',
  'host','hostname','remote_host','remoteHost','execution_host','executionHost','source_host','sourceHost',
  'source','execution_source','executionSource','execution_mode','executionMode','isReplay','isSidechain','isSideChain','is_background_agent']);
 const object=x=>!!x&&typeof x==='object'&&!Array.isArray(x),own=(x,k)=>Object.hasOwn(x,k);
 const bytes=x=>new TextEncoder().encode(x).length;
 const freeze=x=>{if(x&&typeof x==='object'){Object.values(x).forEach(freeze);Object.freeze(x);}return x;};
 function page(raw,{requireResponse=true}={}){try{
  const u=new URL(raw),m=/^\/c\/([0-9a-f-]+)\/?$/.exec(u.pathname),rids=u.searchParams.getAll('rid');
  if(u.origin!=='https://grok.com'||u.username||u.password||u.hash||!UUID.test(m?.[1]||'')
    ||rids.length>1||rids.length===1&&!UUID.test(rids[0])||requireResponse&&rids.length!==1)return null;
  const response=rids[0]||'';return{cid:m[1],response_id:response,url:'https://grok.com/c/'+m[1]+(response?'?rid='+response:'')};
 }catch(_){return null;}}
 function endpoint(raw,method,base){try{
  const p=page(base),u=new URL(raw,base),m=/^\/rest\/app-chat\/conversations\/([0-9a-f-]+)\/(load-responses|response-node)$/.exec(u.pathname);
  if(!p||String(method).toUpperCase()!=='GET'||u.origin!=='https://grok.com'||u.username||u.password||u.hash||u.search
    ||m?.[1]!==p.cid)return null;
  return{kind:m[2]==='load-responses'?'responses':'response-node',conversation_id:p.cid,native_response_id:p.response_id,
    url:p.url,request_url:u.origin+u.pathname};
 }catch(_){return null;}}
 function identity(value){
  if(!object(value)||value.native_query_id!==undefined&&!UUID.test(value.native_query_id)
    ||!rootAliases(value,value.conversation_id,value.native_query_id,value.native_response_id))return null;
  const responses=endpoint(value.request_url,'GET',value.url),nodes=endpoint(value.node_request_url,'GET',value.url);
  return responses?.kind==='responses'&&nodes?.kind==='response-node'
   &&value.kind==='responses'&&value.conversation_id===responses.conversation_id&&value.native_response_id===responses.native_response_id
   ?{...responses,node_request_url:nodes.request_url}:null;
 }
 // Explicit owner aliases remain evidence even when projection discards other fields.
 function owned(value,cid,response,parent,query,depth=0,trail='',packet=false){
  if(depth>CAPS.depth)return false;
  if(Array.isArray(value))return value.every((v,i)=>owned(v,cid,response,parent,query,depth+1,trail+'.'+i,packet));
  if(!object(value))return true;
  const equals=(keys,expected)=>keys.every(k=>!own(value,k)||value[k]===expected);
  if(!equals(['conversationId','conversation_id','conversation_uuid','conversationUuid'],cid)
    ||!equals(['response_id','responseId','native_response_id','nativeResponseId'],response)||!equals(['parent_response_id','parentResponseId'],parent)
    ||!equals(['query_id','queryId','user_message_uuid','userMessageUuid','native_query_id','nativeQueryId'],query)
    ||['agent_id','agentId','child_id','childId','subagent_id','subagentId','parent_tool_use_id','parentToolUseId'].some(k=>own(value,k)&&value[k]!=null&&value[k]!=='')
    ||['host','hostname','remote_host','remoteHost','execution_host','executionHost','source_host','sourceHost'].some(k=>own(value,k)&&value[k]!=null&&value[k]!=='')
    ||['isReplay','isSidechain','isSideChain','is_background_agent','partial','isControl','is_refusal','isRefusal'].some(k=>own(value,k)&&value[k]!==false)
    ||['refusal','refusal_reason','refusalReason'].some(k=>own(value,k)&&value[k]!=null&&value[k]!=='')
    ||['execution_source','executionSource','execution_mode','executionMode'].some(k=>own(value,k)&&value[k]!==undefined&&value[k]!=='local')
    ||own(value,'source')&&value.source!==undefined&&value.source!=='local'&&!(trail.endsWith('.metadata.request_metadata')&&value.source==='Web')
      &&!(packet&&trail===''&&value.source===SOURCE)
      &&!(packet&&/^\.notes\.\d+$/.test(trail)&&value.source==='native-response-step-header'))return false;
  return Object.entries(value).every(([k,v])=>owned(v,cid,response,parent,query,depth+1,trail+'.'+k,packet));
 }
 // These are only the known local Grok root owner aliases; no child/remote
 // identity may be hidden in a projection's unused fields.
 function rootAliases(value,cid,query,response){
  return object(value)&&(!own(value,'provider')||value.provider==='grok')
   &&(!own(value,'surface')||value.surface===undefined||value.surface==='chat')
   &&owned(value,cid,response,query,query);
 }
 const validText=(x,max)=>typeof x==='string'&&!!x.trim()&&x.length<=max&&bytes(x)<=max&&!x.includes('\0');
 function metadata(row){
  const out={},mode=row.requestMetadata,alias=row.metadata?.request_metadata;
  if(row.model!==undefined&&row.model!==''&&(typeof row.model!=='string'||!/^[A-Za-z0-9_.:/+ -]{1,200}$/.test(row.model)))return null;
  if(row.model)out.reported_response_model=row.model;
  if(mode!==undefined&&!object(mode)||alias!==undefined&&!object(alias))return null;
  if(mode&&alias){
   if(typeof mode.model!=='string'||!/^[A-Za-z0-9_.:-]{1,80}$/.test(mode.model)||alias.model!==mode.model
     ||typeof mode.effort!=='string'||!/^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(mode.effort)
     ||typeof alias.effort!=='string'||alias.effort.toLowerCase()!==mode.effort.toLowerCase())return null;
   out.native_requested_model=mode.model;out.native_requested_effort=mode.effort;
   out.native_request_metadata_alias={model:alias.model,effort:alias.effort};
  }
  return out;
 }
 function project(payload,sourceIdentity,{bodyAllowed=true,metadataAllowed=false}={}){try{
  const id=identity(sourceIdentity);
  if(!bodyAllowed||!id||!object(payload)||bytes(JSON.stringify(payload))>CAPS.response
    ||payload.conversationId!==undefined&&payload.conversationId!==id.conversation_id
    ||payload.conversation_id!==undefined&&payload.conversation_id!==id.conversation_id)return null;
  const rows=payload.responses,nodes=payload.responseNodes;
  if(!Array.isArray(rows)||!rows.length||rows.length>CAPS.messages||!Array.isArray(nodes)||nodes.length!==rows.length
    ||!Array.isArray(payload.inflightResponses)||payload.inflightResponses.length)return null;
  const byId=new Map(),byNode=new Map();
  for(const row of rows){
   if(!object(row)||!UUID.test(row.responseId||'')||byId.has(row.responseId)||!UUID.test(row.parentResponseId||'')
     ||row.responseId===row.parentResponseId||!['human','assistant'].includes(row.sender)||row.partial!==false||row.isControl!==false
     ||!validText(row.message,CAPS.text)||!Number.isFinite(Date.parse(row.createTime||''))
     ||row.streamErrors!==undefined&&(!Array.isArray(row.streamErrors)||row.streamErrors.length))return null;
   if(own(row,'role')&&row.role!==row.sender||!owned(row,id.conversation_id,row.responseId,row.parentResponseId,row.sender==='human'?row.responseId:row.parentResponseId))return null;
   byId.set(row.responseId,row);
  }
  for(const node of nodes){
   const row=byId.get(node?.responseId);
   if(!object(node)||!row||byNode.has(node.responseId)||node.sender!==row.sender||node.parentResponseId!==row.parentResponseId
     ||own(node,'role')&&node.role!==row.sender
     ||!owned(node,id.conversation_id,row.responseId,row.parentResponseId,row.sender==='human'?row.responseId:row.parentResponseId))return null;
   byNode.set(node.responseId,node);
  }
  // The observed graph is a single rooted alternating conversation. This is a
  // bounded source contract, not a claim that all Grok histories have this shape.
  const roots=rows.filter(row=>!byId.has(row.parentResponseId));if(roots.length!==1||roots[0].sender!=='human')return null;
  for(const row of rows){const visited=new Set();let next=row;
   while(next){if(visited.has(next.responseId))return null;visited.add(next.responseId);
    const parent=byId.get(next.parentResponseId);if(parent&&parent.sender===next.sender)return null;next=parent;}
  }
  const selected=byId.get(id.native_response_id),human=byId.get(selected?.parentResponseId);
  if(selected?.sender!=='assistant'||human?.sender!=='human'
    ||sourceIdentity.native_query_id!==undefined&&sourceIdentity.native_query_id!==human.responseId
    ||rows.filter(row=>row.sender==='assistant'&&row.parentResponseId===human.responseId).length!==1
    ||!owned(Object.fromEntries(Object.entries(payload).filter(([k])=>!['responses','responseNodes'].includes(k))),
      id.conversation_id,selected.responseId,human.responseId,human.responseId))return null;
  const notes=[];
  if(selected.steps!==undefined&&(!Array.isArray(selected.steps)||selected.steps.length>CAPS.steps))return null;
  for(const [stepIndex,step]of (selected.steps||[]).entries()){
   if(!object(step)||!Array.isArray(step.tags)||!Array.isArray(step.text))return null;
   if(!step.tags.includes('header'))continue;
   if(step.tags.length!==1||step.tags[0]!=='header'||step.text.length>CAPS.notes)return null;
   for(const [textIndex,text]of step.text.entries()){
    if(!validText(text,CAPS.note)||notes.length>=CAPS.notes)return null;
    notes.push({ordinal:notes.length,native_step_index:stepIndex,native_text_index:textIndex,text,
      source:'native-response-step-header',label:'Native response progress',semantics:'native-retained-step-header'});
   }
  }
  const md=metadata(selected);if(!md)return null;
  const out={conversation_id:id.conversation_id,native_query_id:human.responseId,native_response_id:selected.responseId,
    native_user_parent_response_id:human.parentResponseId,native_user_create_time:human.createTime,native_response_create_time:selected.createTime,
    binding_basis:'native-selected-rid-response-node-user-parent',historical_final_snapshot:true,history_only:true,lifecycle_available:false,
    prompt:human.message,text:selected.message,notes,entry_count:rows.length,content_format:'native-markdown'};
  if(metadataAllowed&&Object.keys(md).length)Object.assign(out,md,{metadata_source:'native-selected-Grok-response-request-metadata'});
  return freeze(out);
 }catch(_){return null;}}
 function normalizePacket(p,{requireTab=false}={}){try{
  const scope=page(p?.url);
  if(!object(p)||!scope||p.provider!=='grok'||p.surface!=='chat'||p.source!==SOURCE||p.conversation_id!==scope.cid
    ||p.history_only!==true||p.lifecycle_available!==false||p.host||p.remote_host||p.execution_source!==undefined&&p.execution_source!=='local'
    ||['final','state','native_clock','model','effort','effective_effort','effective_model'].some(k=>own(p,k))
    ||!UUID.test(p.source_epoch||'')||!UUID.test(p.request_id||'')||!EPOCH.test(p.body_source_epoch||'')
    ||!Number.isSafeInteger(p.request_sequence)||p.request_sequence<1||!Number.isSafeInteger(p.generation_sequence)||p.generation_sequence<0
    ||!Number.isFinite(p.request_started_at)||p.request_started_at<=0||!Number.isFinite(p.t)||p.t<p.request_started_at
    ||!['request_start','history_response','source_loss'].includes(p.event_kind)||typeof p.source_available!=='boolean'
    ||typeof p.body_consent!=='boolean'||requireTab&&(!Number.isInteger(p.tab_id)||p.tab_id<=0)
    ||p.acquisition!==undefined&&p.acquisition!=='passive-native-request'||bytes(JSON.stringify(p))>CAPS.response)return null;
  if(!owned(p,scope.cid,scope.response_id,p.event_kind==='history_response'?p.native_query_id:undefined,
    p.event_kind==='history_response'?p.native_query_id:undefined,0,'',true)
    ||p.requestId!==undefined&&p.requestId!==p.request_id)return null;
  const out=Object.fromEntries(['provider','surface','source','conversation_id','source_epoch','body_source_epoch','body_consent','request_id',
    'request_sequence','generation_sequence','request_started_at','t','event_kind','source_available','history_only','lifecycle_available'].map(k=>[k,p[k]]));
  out.url=scope.url;out.acquisition='passive-native-request';
  if(Number.isInteger(p.tab_id)&&p.tab_id>0)out.tab_id=p.tab_id;
  if(p.event_kind==='history_response'){
   if(!owned(p,scope.cid,p.native_response_id,p.native_query_id,p.native_query_id,0,'',true)
     ||!p.source_available||p.body_consent!==true||p.native_response_id!==scope.response_id||!UUID.test(p.native_query_id||'')
     ||p.native_query_id===p.native_response_id||!UUID.test(p.native_user_parent_response_id||'')
     ||p.binding_basis!=='native-selected-rid-response-node-user-parent'||p.historical_final_snapshot!==true
     ||!validText(p.prompt,CAPS.text)||!validText(p.text,CAPS.text)||p.content_format!=='native-markdown'
     ||!Number.isInteger(p.entry_count)||p.entry_count<2||p.entry_count>CAPS.messages
     ||!Number.isFinite(Date.parse(p.native_user_create_time||''))||!Number.isFinite(Date.parse(p.native_response_create_time||''))
     ||Date.parse(p.native_user_create_time)>p.t+2000||Date.parse(p.native_response_create_time)>p.t+2000
     ||!Array.isArray(p.notes)||p.notes.length>CAPS.notes)return null;
   const notes=[];for(const [i,n]of p.notes.entries()){
    if(!object(n)||n.ordinal!==i||!Number.isInteger(n.native_step_index)||n.native_step_index<0||n.native_step_index>=CAPS.steps
      ||!Number.isInteger(n.native_text_index)||n.native_text_index<0||n.native_text_index>=CAPS.notes
      ||!validText(n.text,CAPS.note)||n.source!=='native-response-step-header'||n.label!=='Native response progress'
      ||n.semantics!=='native-retained-step-header')return null;
    notes.push(Object.fromEntries(['ordinal','native_step_index','native_text_index','text','source','label','semantics'].map(k=>[k,n[k]])));
   }
   for(const k of ['native_query_id','native_response_id','native_user_parent_response_id','native_user_create_time','native_response_create_time',
     'binding_basis','historical_final_snapshot','prompt','text','entry_count','content_format'])out[k]=p[k];out.notes=notes;
   if(p.metadata_consent===true){
    if(!EPOCH.test(p.metadata_source_epoch||'')||p.metadata_source!=='native-selected-Grok-response-request-metadata')return null;
    const md=metadata({model:p.reported_response_model,requestMetadata:p.native_requested_model!==undefined||p.native_requested_effort!==undefined
      ?{model:p.native_requested_model,effort:p.native_requested_effort}:undefined,metadata:{request_metadata:p.native_request_metadata_alias}});
    if(!md||!Object.keys(md).length)return null;
    Object.assign(out,md,{metadata_consent:true,metadata_source_epoch:p.metadata_source_epoch,metadata_source:p.metadata_source});
   }
  }else if(['prompt','text','notes','native_query_id','native_response_id','reported_response_model','native_requested_model','native_requested_effort'].some(k=>own(p,k))
    ||p.event_kind==='request_start'&&(!p.source_available||!p.body_consent)
    ||p.event_kind==='source_loss'&&p.source_available)return null;
  return freeze(out);
 }catch(_){return null;}}
 function projectDOMPair(doc,raw){try{
  const scope=page(raw);if(!scope||!doc?.querySelectorAll)return null;
  const articles=Array.from(doc.querySelectorAll('[role="article"][data-testid="user-message"], [role="article"][data-testid="assistant-message"]'));
  if(articles.length<2||articles.length>CAPS.messages*2)return null;
  const assistant=articles.at(-1),human=articles.at(-2);
  if(assistant.getAttribute('data-testid')!=='assistant-message'||assistant.getAttribute('aria-label')!=='Grok'
    ||human.getAttribute('data-testid')!=='user-message'||human.getAttribute('aria-label')!=='You')return null;
  const nativeId=article=>{
   const container=article.closest?.('[id^="response-"]'),plane=article.closest?.('[data-plane-row]');
   const id=/^response-([0-9a-f-]+)$/.exec(container?.getAttribute('id')||'')?.[1];
   return UUID.test(id||'')&&plane?.getAttribute('data-plane-row')==='gateway:'+id?id:null;
  };
  const response=nativeId(assistant),query=nativeId(human),prompt=(human.innerText||human.textContent||'').trim();
  if(response!==scope.response_id||!query||response===query||!validText(prompt,CAPS.text)
    ||articles.filter(a=>nativeId(a)===query).length!==1||articles.filter(a=>nativeId(a)===response).length!==1
    ||assistant.querySelector?.('[aria-busy="true"], [role="progressbar"], [role="alert"]'))return null;
  return freeze({native_query_id:query,native_response_id:response,native_prompt:prompt,
    binding_basis:'native-current-Grok-DOM-response-pair',native_pair_source:'native-response-ancestors-and-page-rid'});
 }catch(_){return null;}}
 const api={SOURCE,CAPS,ROOT_ALIAS_KEYS,page,endpoint,identity,rootAliases,project,normalizePacket,projectDOMPair};
 if(typeof module==='object'&&module.exports)module.exports=api;else root.__orchestraGrokHistorySignals=api;
})(typeof globalThis==='object'?globalThis:this);
