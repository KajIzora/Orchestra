'use strict';

// Metadata-only historical permission facts. This store never reads body stores
// or inserts a gate, child, state, timer or event into the live ring.
const {createHash,randomUUID}=require('node:crypto');
const signals=require('../extensions/chat-watch/cowork-watch-signals');
const CAPS=Object.freeze({events:5000,sources:64,statements:100,forwardSequences:64,leaseMs:75000});
const token=v=>typeof v==='string'&&/^[A-Za-z0-9_.:-]{1,200}$/.test(v);
const seq=v=>/^\d{1,20}$/.test(String(v??''))&&BigInt(String(v))<=BigInt(Number.MAX_SAFE_INTEGER)?Number(v):null;
function clock(v){if(typeof v!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/.test(v))return null;const at=Date.parse(v);if(!Number.isFinite(at)||new Date(at).toISOString().slice(0,19)!==v.slice(0,19))return null;
  return BigInt(Math.floor(at/1000))*1000000n+BigInt((v.match(/\.(\d+)Z$/)?.[1]||'').padEnd(6,'0'));}
const cid=v=>typeof v==='string'&&/^cse_[A-Za-z0-9]{1,160}$/.test(v);
const epoch=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{8,100}:(0|[1-9]\d{0,15})$/.test(v);
const own=(o,k)=>o&&typeof o==='object'?Object.getOwnPropertyDescriptor(o,k)?.value:undefined;
const digest=v=>createHash('sha256').update(v).digest('hex');
const freeze=v=>{if(v&&typeof v==='object'){for(const x of Object.values(v))freeze(x);Object.freeze(v);}return v;};
function dataSignature(value){let nodes=0,bytes=0;const seen=new Set();function visit(v,depth=0){
  if(v===undefined)return ['undefined'];if(v===null||typeof v==='boolean')return v;
  if(typeof v==='string'){bytes+=v.length;if(bytes>4000000)throw Error('size');return v;}
  if(typeof v==='number'&&Number.isFinite(v))return v;
  if(!v||typeof v!=='object'||depth>15||seen.has(v)||++nodes>100000||![Object.prototype,Array.prototype,null].includes(Object.getPrototypeOf(v)))throw Error('data');
  seen.add(v);const keys=Object.getOwnPropertyNames(v).sort();if(keys.length>10000)throw Error('bound');
  const result=keys.map(k=>{const d=Object.getOwnPropertyDescriptor(v,k);if(d.get||d.set)throw Error('accessor');return[k,visit(d.value,depth+1)];});seen.delete(v);return[Array.isArray(v)?'array':'object',result];}
  return digest(JSON.stringify(visit(value)));}
function ownPage(url,id){try{const u=new URL(url);return u.origin==='https://claude.ai'&&!u.username&&!u.password&&!u.search&&!u.hash&&u.pathname.replace(/\/$/,'')===`/cowork/${id}`;}catch{return false;}}
const SESSION=['session_id','sessionId','sessionID','native_session_id','nativeSessionId','nativeSessionID','cse_id','cseId','frontend_session_id','frontendSessionId','frontendSessionID','conversation_id','conversationId','conversationID','conversation_uuid','conversationUuid','conversationUUID'];
const QUERY=['query_id','queryId','native_query_id','nativeQueryId','nativeQueryID','native_turn_id','user_message_uuid','userMessageUuid','current_query_id','currentQueryId','parent_query_id','parentQueryId','query_uuid','queryUuid'];
const SDK=['sdk_session_id','sdkSessionId','sdkSessionID','worker_session_id','workerSessionId','workerSessionID','native_sdk_session_id','nativeSdkSessionId','nativeSdkSessionID','nativeSDKSessionId','nativeSDKSessionID','sessionUUID'];
const ACTOR=['agent_id','agentId','agentID','subagent_id','subagentId','subagentID','child_id','childId','childID','task_id','taskId','taskID','native_task_id','nativeTaskId','native_agent_id','nativeAgentId','nativeAgentID','native_child_id','nativeChildId','nativeChildID','agent_uuid','agentUuid','agentUUID','subagent_uuid','subagentUuid','subagentUUID','child_uuid','childUuid','childUUID','parent_tool_use_id','parentToolUseId','parentToolUseID','parent_tool_id','parentToolId','parent_id','parentId','parent_task_id','parentTaskId','tool_use_id','toolUseId','toolUseID','tool_id','toolId','task_tool_use_id','taskToolUseId','native_tool_id','nativeToolId','nativeToolID','native_tool_use_id','nativeToolUseId','nativeToolUseID'];
const CONTAINERS=['identity','owner','attribution','metadata','context','origin','execution','ownership','actor','source_identity','sourceIdentity','execution_context','executionContext'];
function rootOwner(value,id,query,sdk,record){let valid=true;const seen=new Set();function scan(o,depth=0,nested=false){
  if(!o||typeof o!=='object'||Array.isArray(o)||depth>5||seen.has(o)||seen.size>=100){valid=false;return;}seen.add(o);
  for(const[keys,expected]of [[SESSION,id],[QUERY,query],[SDK,sdk]])for(const k of keys)if(Object.hasOwn(o,k)&&o[k]!==expected)valid=false;
  for(const k of ACTOR)if(Object.hasOwn(o,k)&&o[k]!==null)valid=false;
  for(const k of ['host','source_host','sourceHost','execution_host','executionHost','origin_host','originHost'])if(Object.hasOwn(o,k)&&![null,'','local'].includes(o[k]))valid=false;
  for(const k of ['remote_host','remoteHost'])if(Object.hasOwn(o,k)&&![null,''].includes(o[k]))valid=false;
  if(Object.hasOwn(o,'hostname')&&o.hostname!=='claude.ai')valid=false;
  for(const k of ['source','execution_source','executionSource'])if(Object.hasOwn(o,k)&&!['local','browser'].includes(o[k]))valid=false;
  for(const k of ['execution_mode','executionMode','source_kind','sourceKind','origin_source','originSource'])if(Object.hasOwn(o,k)&&o[k]!=='browser'&&!(k==='source_kind'&&o[k]==='cowork-native-child-permission-metadata'))valid=false;
  for(const k of ['invalid_attribution','invalidAttribution','is_error','isError','isReplay','is_replay','replay','isSidechain','isSideChain','is_sidechain','sidechain','is_background_agent','isBackgroundAgent'])if(Object.hasOwn(o,k)&&o[k]!==false)valid=false;
  for(const k of ['resume','resume_id','resumeId'])if(Object.hasOwn(o,k))valid=false;
  for(const k of ['source_available','sourceAvailable','metadata_consent','metadataConsent'])if(Object.hasOwn(o,k)&&o[k]!==true)valid=false;
  if(record){for(const k of ['metadata_source_epoch','metadataSourceEpoch','metadata_epoch','metadataEpoch'])if(Object.hasOwn(o,k)&&o[k]!==record.epoch)valid=false;
    for(const k of ['source_key','sourceKey','metadata_source_key','metadataSourceKey'])if(Object.hasOwn(o,k)&&o[k]!==record.sourceKey)valid=false;
    for(const k of ['source_read_epoch','sourceReadEpoch'])if(Object.hasOwn(o,k)&&o[k]!==record.readEpoch)valid=false;}
  if(Object.hasOwn(o,'user_message_uuids')&&(!Array.isArray(o.user_message_uuids)||!o.user_message_uuids.length||o.user_message_uuids.length>100||o.user_message_uuids.some(x=>x!==query)))valid=false;
  for(const k of CONTAINERS)if(Object.hasOwn(o,k))scan(o[k],depth+1,true);
  if(nested)for(const[k,v]of Object.entries(o))if(!CONTAINERS.includes(k)&&k!=='user_message_uuids'&&v&&typeof v==='object')scan(v,depth+1,true);
  }scan(value);return valid;}
function aliases(event,expected){const identity=event?.cowork_native_child_permission_identity;if(!identity||identity.refused||identity.version!==1||!Array.isArray(identity.aliases))return false;
  return identity.aliases.every(a=>Array.isArray(a)&&a.length===3&&Object.hasOwn(expected,a[0])&&a[2]===expected[a[0]]);}
function packetOwner(packet,graph){const expected={cse:packet.session_id,sdk:graph.sdk_session_id,query:graph.query_id,parent:null,task:null,tool:null,event:null,invocation:null};
  return rootOwner(packet,packet.session_id,graph.query_id,graph.sdk_session_id)&&packet.owner_aliases.every(a=>Object.hasOwn(expected,a[0])&&a[2]===expected[a[0]]);}
const blocks=e=>Array.isArray(e?.payload?.message?.content)?e.payload.message.content:[];
function projectCoworkChildPermissionStatements(events,{sessionId,observedAtMs}={}){try{
  if(!cid(sessionId)||!Array.isArray(events)||events.length>CAPS.events||!Number.isSafeInteger(observedAtMs))return null;
  events=signals.cleanChildPermissionEvents(events,{sessionId});if(!events)return null;
  const byID=new Set(),bySeq=new Set();let prior=-1;
  for(const e of events){const n=seq(e.sequence_num),at=clock(e.created_at);if(n===null||n<=prior||!token(e.event_id)||e.payload?.uuid!==e.event_id||byID.has(e.event_id)||bySeq.has(n)||at===null||at>BigInt(observedAtMs)*1000n+999n||e.cowork_native_child_permission_identity?.refused)return null;prior=n;byID.add(e.event_id);bySeq.add(n);}
  const roots=events.filter(e=>e.source==='client'&&e.payload.type==='user'&&e.payload.parent_tool_use_id===null&&e.payload.shouldQuery!==false&&e.cowork_native_child_permission_identity.user_kind==='root-user'&&!blocks(e).some(b=>b.type==='tool_result'));
  const root=roots.at(-1);if(!root)return freeze({query_id:null,root_sequence:'0',through_sequence:String(events.at(-1)?.sequence_num||'0'),statements:[]});if(root.payload.session_id!==sessionId)return null;
  const query=root.event_id,qn=seq(root.sequence_num),current=events.filter(e=>seq(e.sequence_num)>qn),out=[];
  function expected(e,sdk,parent=null,task=null,tool=null,invocation=null){return{cse:sessionId,sdk,query,parent,task,tool,event:e.event_id,invocation};}
  if(!aliases(root,expected(root,sessionId)))return null;
  // A foreign worker/query frame cannot hide as an irrelevant sibling. Sparse
  // control responses may omit SDK ownership; stated ownership must still agree.
  const sdks=new Set(current.filter(e=>e.source==='worker'&&e.payload.subtype==='init').map(e=>e.payload.session_id));
  if(sdks.size>1)return null;const cohortSDK=[...sdks][0];
  for(const e of current){for(const a of e.cowork_native_child_permission_identity.aliases){
    if(a[0]==='cse'&&a[2]!==sessionId||a[0]==='query'&&a[2]!==query||a[0]==='event'&&a[2]!==e.event_id||a[0]==='sdk'&&cohortSDK&&a[2]!==cohortSDK)return null;
  }}
  for(const request of current){const p=request.payload;if(request.source!=='worker'||p.type!=='control_request'||p.request?.subtype!=='can_use_tool')continue;
    if(!token(p.request_id)||!token(p.request.tool_use_id)||!token(p.request.tool_name))return null;
    const declarations=current.flatMap(e=>e.source==='worker'&&e.payload.type==='assistant'?blocks(e).filter(b=>b.type==='tool_use'&&b.id===p.request.tool_use_id).map(b=>({event:e,block:b})):[]);
    if(!declarations.length)continue;if(declarations.length!==1)return null;
    const {event:declaration,block}=declarations[0],dp=declaration.payload,parent=dp.parent_tool_use_id,sdk=dp.session_id;
    if(!token(parent)||!token(sdk)||block.name!==p.request.tool_name||seq(declaration.sequence_num)<=seq(request.sequence_num)||seq(declaration.sequence_num)-seq(request.sequence_num)>CAPS.forwardSequences||clock(declaration.created_at)<clock(request.created_at))return null;
    const births=current.filter(e=>e.source==='worker'&&e.payload.type==='system'&&e.payload.subtype==='task_started'&&e.payload.tool_use_id===parent&&e.payload.session_id===sdk&&seq(e.sequence_num)<seq(request.sequence_num));
    if(births.length!==1)return null;const birth=births[0],bp=birth.payload;
    if(!token(bp.task_id)||bp.task_type!=='local_agent'||bp.is_backgrounded!==false||bp.spawn_depth!=null&&bp.spawn_depth!==1)return null;
    const calls=current.filter(e=>e.source==='worker'&&e.payload.type==='assistant'&&e.payload.session_id===sdk&&e.payload.parent_tool_use_id===null&&seq(e.sequence_num)<seq(birth.sequence_num)&&blocks(e).some(b=>b.type==='tool_use'&&b.id===parent&&b.name==='Agent'));
    if(calls.length!==1)return null;const call=calls[0],invocation=call.payload.request_id;if(!token(invocation))return null;
    const workers=current.filter(e=>e.source==='worker'&&e.payload.type==='assistant'&&e.payload.session_id===sdk&&e.payload.parent_tool_use_id===null&&e.payload.user_message_uuid===query&&e.payload.request_id===invocation&&seq(e.sequence_num)<=seq(call.sequence_num));
    if(workers.length!==1)return null;const worker=workers[0];
    const inits=current.filter(e=>e.source==='worker'&&e.payload.type==='system'&&e.payload.subtype==='init'&&e.payload.session_id===sdk&&seq(e.sequence_num)<seq(worker.sequence_num));
    if(inits.length!==1)return null;const init=inits[0];
    const users=current.filter(e=>e.source==='worker'&&e.payload.type==='user'&&e.payload.session_id===sdk&&e.payload.parent_tool_use_id===parent&&seq(e.sequence_num)>seq(birth.sequence_num)&&seq(e.sequence_num)<seq(request.sequence_num)&&e.cowork_native_child_permission_identity.user_kind==='initial-child-user'&&!blocks(e).some(b=>b.type==='tool_result'));
    if(users.length!==1)return null;const user=users[0];
    const checks=[[init,expected(init,sdk)],[worker,expected(worker,sdk,null,null,null,invocation)],[call,expected(call,sdk,null,null,parent,invocation)],[birth,expected(birth,sdk,null,bp.task_id,parent)],[user,expected(user,sdk,parent)],[request,expected(request,sdk,parent,bp.task_id,block.id,p.request_id)],[declaration,expected(declaration,sdk,parent,bp.task_id,block.id,dp.request_id)]];
    if(checks.some(([e,x])=>!aliases(e,x)))return null;
    const clocks=[root,init,worker,call,birth,user,request,declaration].map(e=>clock(e.created_at));if(clocks.some((x,i)=>i&&x<clocks[i-1]))return null;
    const terminals=current.filter(e=>e.source==='worker'&&e.payload.type==='system'&&e.payload.task_id===bp.task_id&&['task_updated','task_notification'].includes(e.payload.subtype)&&['completed','failed','stopped','cancelled','killed'].includes(e.payload.status)&&seq(e.sequence_num)<=seq(declaration.sequence_num));if(terminals.length)return null;
    const responses=current.filter(e=>e.payload.type==='control_response'&&e.payload.response?.request_id===p.request_id);if(responses.length>1)return null;
    const results=current.filter(e=>e.source==='worker'&&e.payload.type==='user'&&blocks(e).some(b=>b.type==='tool_result'&&b.tool_use_id===block.id));if(results.length>1)return null;
    const statement={label:'Historical native child permission',child_id:parent,native_task_id:bp.task_id,sdk_session_id:sdk,task_started_sequence:String(birth.sequence_num),query_id:query,tool_id:block.id,tool_name:block.name,request_id:p.request_id,request_event_id:request.event_id,request_sequence:String(request.sequence_num),requested_at:request.created_at,declaration_event_id:declaration.event_id,declaration_sequence:String(declaration.sequence_num),declared_at:declaration.created_at};
    if(responses.length){const response=responses[0],rp=response.payload.response,answer=rp.response;if(response.source!=='client'||rp.subtype!=='success'||!['allow','deny'].includes(answer?.behavior)||answer.toolUseID!==block.id||answer.tool_name!==block.name||seq(response.sequence_num)<=seq(declaration.sequence_num)||clock(response.created_at)<clock(declaration.created_at)||!aliases(response,expected(response,sdk,null,null,block.id,p.request_id)))return null;
      Object.assign(statement,{permission_behavior:answer.behavior,response_event_id:response.event_id,response_sequence:String(response.sequence_num),responded_at:response.created_at});}
    if(results.length){const result=results[0],after=responses[0]||declaration;if(result.payload.session_id!==sdk||result.payload.parent_tool_use_id!==parent||seq(result.sequence_num)<=seq(after.sequence_num)||clock(result.created_at)<clock(after.created_at)||!aliases(result,expected(result,sdk,parent,bp.task_id,block.id,result.payload.request_id??null)))return null;
      Object.assign(statement,{result_event_id:result.event_id,result_sequence:String(result.sequence_num),tool_result_observed_at:result.created_at});}
    out.push(freeze(statement));if(out.length>CAPS.statements)return null;
  }
  return freeze({query_id:query,sdk_session_id:cohortSDK||null,root_sequence:String(root.sequence_num),through_sequence:String(events.at(-1)?.sequence_num||root.sequence_num),statements:out});
}catch{return null;}}

function prepareCoworkChildPermissionPacket(input){try{
  dataSignature(input);const p=signals.normalizeChildPermissionPacket(input,{requireTab:true});
  return p&&ownPage(p.url,p.session_id)?freeze(p):null;
}catch{return null;}}
function createCoworkBrowserChildPermissionsStore({now=Date.now,getMetadataConsent}={}){
  const sources=new Map(),bindings=new Map(),reportLeases=new WeakMap(),instance=randomUUID();let readSequence=0,mutation=0;
  const key=(id,tab)=>JSON.stringify([id,tab]);
  function revoke(id,tab){mutation++;if(tab==null){for(const[k,r]of sources)if(r.cid===id)sources.delete(k);}else sources.delete(key(id,tab));}
  function removeTab(tab){mutation++;for(const[k,r]of sources)if(r.tab===tab)sources.delete(k);}
  function permission(id,tab){const c=getMetadataConsent?.('claude',id,tab);return c?.allowed===true&&epoch(c.epoch)&&c.source_key===JSON.stringify(['claude',id,tab,c.epoch.split(':')[0]])?c:null;}
  function prepare(input){const p=prepareCoworkChildPermissionPacket(input);if(!p||!p.metadata_consent||!p.source_available||p.source_refused)return p;
    // Semantic preflight precedes consent registration. In particular a bad
    // new document must not replace an established healthy metadata owner.
    try{const inputPin=dataSignature(input),old=sources.get(key(p.session_id,p.tab_id)),merged=new Map(old?.epoch===p.metadata_source_epoch?old.events.map(e=>[String(e.sequence_num),e]):[]);
      for(const e of p.events){const previous=merged.get(String(e.sequence_num));if(previous&&dataSignature(previous)!==dataSignature(e))throw Error('conflict');merged.set(String(e.sequence_num),e);}
      const graph=projectCoworkChildPermissionStatements([...merged.values()].sort((a,b)=>seq(a.sequence_num)-seq(b.sequence_num)),{sessionId:p.session_id,observedAtMs:now()});
      if(!graph||!packetOwner(p,graph)||!rootOwner(input,p.session_id,graph.query_id,graph.sdk_session_id)||dataSignature(input)!==inputPin)throw Error('owner');return p;
    }catch{return freeze({...p,source_available:false,source_refused:true});}}
  function invalidateOwn(raw,consent){const record=sources.get(key(own(raw,'session_id'),own(raw,'tab_id')));if(!record||!consent||consent.allowed!==true||record.epoch!==own(raw,'metadata_source_epoch')||record.epoch!==consent.epoch||record.sourceKey!==consent.source_key||own(raw,'provider')!=='claude'||!ownPage(own(raw,'url'),record.cid))return;
    const events=own(raw,'events');let through=seq(own(own(raw,'response_witness'),'through_sequence'));
    if(through===null&&Array.isArray(events)&&events.length&&events.length<=CAPS.events){through=0;for(let i=0;i<events.length;i++)through=Math.max(through,seq(own(own(events,String(i)),'sequence_num'))??0);}
    if(through!==null&&through<record.through)return;
    mutation++;sources.delete(key(record.cid,record.tab));}
  function ingest(input,internalConsent){try{
    const inputPin=dataSignature(input),packet=prepareCoworkChildPermissionPacket(input);
    if(!packet){invalidateOwn(input,internalConsent);return{ok:false,error:'Exact Cowork permission metadata packet required'};}
    const id=packet.session_id,tab=packet.tab_id,c=permission(id,tab),consentPin=dataSignature(c),at=now(),sourceKey=JSON.stringify(['claude',id,tab,packet.metadata_source_epoch.split(':')[0]]);
    if(!c||c.epoch!==packet.metadata_source_epoch||c.source_key!==sourceKey||internalConsent?.allowed!==true||internalConsent.epoch!==c.epoch||internalConsent.source_key!==c.source_key)return{ok:false,error:'Current internal metadata consent required'};
    if(packet.metadata_consent!==true||packet.source_available!==true||packet.source_refused){invalidateOwn(packet,c);return{ok:!packet.source_refused,available:false,...(packet.source_refused?{error:'Refused native metadata source'}:{})};}
    if(!Number.isSafeInteger(at)||!Array.isArray(packet.events)||packet.events.length>CAPS.events)return{ok:false,error:'Bounded metadata acquisition required'};
    const old=sources.get(key(id,tab));if(old&&old.epoch!==c.epoch)revoke(id,tab);
    const base=sources.get(key(id,tab)),generation=mutation;
    const prior=old?.epoch===c.epoch?old:null,merged=new Map(prior?.events?.map(e=>[String(e.sequence_num),e])||[]),ids=new Map([...merged.values()].map(e=>[e.event_id,String(e.sequence_num)]));
    const incomingThrough=seq(packet.response_witness?.through_sequence),incomingMax=Math.max(0,...packet.events.map(e=>seq(e.sequence_num)??0));
    if(prior&&incomingThrough!==null&&incomingThrough<prior.through)return{ok:true,stale:true,available:!!prior.statements.length};
    const refuse=()=>{invalidateOwn(packet,c);return{ok:false,error:'Ambiguous native permission acquisition'};};
    for(const e of packet.events){const n=seq(e.sequence_num);if(n===null||e.cowork_native_child_permission_identity?.refused||ids.has(e.event_id)&&ids.get(e.event_id)!==String(e.sequence_num)||merged.has(String(e.sequence_num))&&dataSignature(merged.get(String(e.sequence_num)))!==dataSignature(e))return refuse();merged.set(String(e.sequence_num),e);ids.set(e.event_id,String(e.sequence_num));}
    let events=[...merged.values()].sort((a,b)=>seq(a.sequence_num)-seq(b.sequence_num));if(events.length>CAPS.events)return refuse();
    const graph=projectCoworkChildPermissionStatements(events,{sessionId:id,observedAtMs:at});if(!graph)return refuse();
    const witness=signals.cleanResponseWitness(packet.response_witness),endpoint=signals.eventEndpoint(packet.event_source),root=events.find(e=>e.event_id===graph.query_id);
    if(!endpoint||endpoint.provisional||endpoint.session_id!==id||endpoint.history!==packet.history||!witness||witness.invalid_queries||witness.incomplete_source===true||incomingThrough===null||incomingThrough<incomingMax||root&&(witness.other_query_at!=null&&witness.other_query_at>=Date.parse(root.created_at)||witness.latest_query_at!=null&&witness.latest_query_at>Date.parse(root.created_at)))return refuse();
    if(!packetOwner(packet,graph)||!rootOwner(input,id,graph.query_id,graph.sdk_session_id))return refuse();
    if(root)events=events.filter(e=>seq(e.sequence_num)>=Number(graph.root_sequence));
    // Only new native facts advance the private observation receipt. Empty,
    // duplicate or generic metadata reads cannot keep a historical lease alive.
    const stamp=dataSignature([graph.query_id,graph.sdk_session_id,graph.root_sequence,graph.statements,c.epoch,c.source_key]);
    const final=permission(id,tab);
    if(dataSignature(input)!==inputPin||!final||dataSignature(final)!==consentPin||mutation!==generation||sources.get(key(id,tab))!==base)return refuse();
    const unchanged=prior?.digest===stamp,record=freeze({cid:id,tab,epoch:c.epoch,sourceKey:c.source_key,url:packet.url,query:graph.query_id,through:Math.max(prior?.through||0,incomingThrough),events,statements:graph.statements,digest:stamp,
      observedAt:unchanged?prior.observedAt:at,readEpoch:unchanged?prior.readEpoch:`cowork-permission:${instance}:${++readSequence}`});
    mutation++;sources.delete(key(id,tab));sources.set(key(id,tab),record);while(sources.size>CAPS.sources)sources.delete(sources.keys().next().value);
    return{ok:true,available:!!record.statements.length};
  }catch{invalidateOwn(input,internalConsent);return{ok:false,error:'Invalid metadata acquisition'};}}
  function descriptor(r){const report=freeze({source:'browser-cowork-retained-child-permissions',native_session_id:r.cid,tab_id:r.tab,query_id:r.query,source_key:r.sourceKey,metadata_source_epoch:r.epoch,source_observed_at:new Date(r.observedAt).toISOString(),source_read_epoch:r.readEpoch,metadata_consent:true,source_available:true,history_only:true,lifecycle_available:false,statements:r.statements});reportLeases.set(report,r);return report;}
  function currentMetadataReport(report,at){const r=reportLeases.get(report);const live=r&&sources.get(key(r.cid,r.tab));return !!live&&(at===undefined||Number.isSafeInteger(at)&&at>=live.observedAt&&at-live.observedAt<=CAPS.leaseMs)&&(live===r||live.digest===r.digest&&live.readEpoch===r.readEpoch&&live.observedAt===r.observedAt&&live.epoch===r.epoch&&live.sourceKey===r.sourceKey);}
  function valid(r,c,at){return !!r&&!!c&&c.epoch===r.epoch&&c.source_key===r.sourceKey&&Number.isSafeInteger(at)&&at>=r.observedAt&&at-r.observedAt<=CAPS.leaseMs&&!!r.statements.length;}
  function get(id,tab){try{const r=sources.get(key(id,tab)),at=now(),c=permission(id,tab);return valid(r,c,at)&&sources.get(key(id,tab))===r?descriptor(r):null;}catch{return null;}}
  function read(task,watch,row){let id;try{id=task?.id;const active=()=>task?.watch_tracking||task?.paused_watch_tracking||task?.completed_watch_tracking,at=now(),watchPin=dataSignature(watch),rowPin=dataSignature(row),taskPin=dataSignature(task);
    const deny=()=>{const b=bindings.get(id);if(b)b.withdrawn=true;return null;};
    if(!token(id)||active()!==watch||watch?.kind!=='browser_chat'||watch.provider!=='claude'||watch.surface!=='cowork'||!cid(watch.conversation_id)||!Number.isInteger(watch.tab_id)||watch.tab_id<=0||!ownPage(watch.url,watch.conversation_id)||watch.source_available===false||row?.task_id!==id||row.session_key!==watch.conversation_id)return deny();
    const r=sources.get(key(watch.conversation_id,watch.tab_id)),c=permission(watch.conversation_id,watch.tab_id);if(!valid(r,c,at)||sources.get(key(r.cid,r.tab))!==r)return deny();
    const linked=Date.parse(watch.linked_at),consentPin=dataSignature(c);
    // Body policy changes do not change a metadata-only source owner. Full watchPin remains the publication mutation fence.
    const metadataWatch={...watch};for(const k of ['stream_optin','body_consent','body_enabled','body_source_epoch'])delete metadataWatch[k];
    const binding=dataSignature([dataSignature(metadataWatch),c.epoch,c.source_key]);
    const rowOwner={...row};delete rowOwner.task_id; // application row ID, checked above
    if(!Number.isSafeInteger(linked)||r.observedAt<linked||!rootOwner(watch,r.cid,r.query,r.statements[0].sdk_session_id,r)||!rootOwner(rowOwner,r.cid,r.query,r.statements[0].sdk_session_id,r)||!rootOwner(task,r.cid,r.query,r.statements[0].sdk_session_id,r))return deny();
    const prior=bindings.get(id);if(prior&&(prior.binding!==binding||prior.withdrawn)&&(r.readEpoch===prior.readEpoch||r.observedAt<=prior.observedAt))return null;
    const end=now(),lastConsent=permission(r.cid,r.tab);
    if(!valid(r,lastConsent,end)||dataSignature(lastConsent)!==consentPin||sources.get(key(r.cid,r.tab))!==r||dataSignature(watch)!==watchPin||dataSignature(row)!==rowPin||dataSignature(task)!==taskPin||active()!==watch||end<at)return deny();
    bindings.delete(id);bindings.set(id,{binding,observedAt:r.observedAt,readEpoch:r.readEpoch,withdrawn:false});while(bindings.size>200)bindings.delete(bindings.keys().next().value);return descriptor(r);
  }catch{if(bindings.has(id))bindings.get(id).withdrawn=true;return null;}}
  return Object.freeze({prepare,ingest,get,read,revoke,removeTab,invalidateOwn,currentMetadataReport});
}
module.exports={CAPS,projectCoworkChildPermissionStatements,prepareCoworkChildPermissionPacket,createCoworkBrowserChildPermissionsStore};
