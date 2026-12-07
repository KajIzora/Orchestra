'use strict';
// A private, nonpersistent metadata receipt. This receiver does not touch body,
// lifecycle, ring, account identity or native sources.
const {createHash,randomUUID}=require('node:crypto');
const {isDeepStrictEqual}=require('node:util');
const signals=require('../extensions/chat-watch/cowork-watch-signals');
const {decideBrowserCoworkNativeQueryLimits:decide}=require('./browser_cowork_native_query_limits');
const {SESSION_COST_SOURCE}=require('./browser_cowork_displayed_items');
const RECORDS=require('./cowork_browser_worker_records');
const {watchTrackingSurfaceKind}=require('./watch_attribution');
// The stock live-feed row's 'browser' is a display value: the Task's browser header, or with the header's
// surface cleared, the same link-time mapping of this watch (lib/live_feed_service.js liveFeedSurface).
const browserDisplayRow=(row,task,watch)=>row.surface==='browser'
 &&(task.surface_kind==='browser'||!task.surface_kind&&watchTrackingSurfaceKind(watch)==='browser');
const contextCounts=['context_used_tokens','context_window_tokens'];
const turnCounts=['input_tokens','output_tokens','cache_read_input_tokens'];
const usageKeys=new Set(['source','stated_at','turn_tokens_stated_at','session_cost',...contextCounts,...turnCounts]);
function stockUsageForOwnerCheck(usage) {
 const {normalizeUsage}=require('./live_feed_stats');
 const cost=usage.session_cost;
 if(Object.keys(usage).some(key=>!usageKeys.has(key))
  ||contextCounts.some(key=>Object.hasOwn(usage,key)&&(!Number.isSafeInteger(usage[key])||usage[key]<=0))
  ||turnCounts.some(key=>Object.hasOwn(usage,key))!==Object.hasOwn(usage,'turn_tokens_stated_at')
  ||Object.hasOwn(usage,'session_cost')&&cost?.source!==SESSION_COST_SOURCE
  ||!isDeepStrictEqual(normalizeUsage(usage),usage))return null;
 // These exact display metrics state their provenance, independently of watch ownership.
 return {...usage,source:'browser',...(cost?{session_cost:{...cost,source:'browser'}}:{})};
}
function stockBoundTitle(task,watch) {
 const title=task.browser_native_title;
 // The exact local overlay written by applyBrowserNativeTitle for a bound /chat page.
 return title?.source==='native-chat-name'&&Object.keys(title).length===3
  &&title.binding===JSON.stringify(['claude','cowork',watch.conversation_id,watch.tab_id,watch.linked_at||''])
  &&typeof title.text==='string'&&title.text.length>0&&title.text.length<=500&&title.text===task.live_chat_title;
}
const CAPS=Object.freeze({events:500,sources:64,bindings:200,leaseMs:75000,bytes:2*1024*1024});
const token=v=>typeof v==='string'&&/^[A-Za-z0-9_.:-]{1,200}$/.test(v);
const cid=v=>typeof v==='string'&&/^cse_[A-Za-z0-9]{1,160}$/.test(v);
const epoch=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{8,100}:(0|[1-9]\d{0,15})$/.test(v);
const seq=v=>/^\d{1,20}$/.test(String(v??''))&&BigInt(String(v))<=BigInt(Number.MAX_SAFE_INTEGER)?Number(v):null;
const own=(v,k)=>v&&typeof v==='object'?Object.getOwnPropertyDescriptor(v,k)?.value:undefined;
function freeze(v){if(v&&typeof v==='object'){for(const x of Object.values(v))freeze(x);Object.freeze(v);}return v;}
function snapshot(v,b={nodes:0,bytes:0},depth=0,active=new Set()){
 if(depth>32||++b.nodes>50000)throw Error('bound');
 if(v&&typeof v==='object'){
  if(active.has(v)||![Object.prototype,Array.prototype,null].includes(Object.getPrototypeOf(v))||Object.getOwnPropertySymbols(v).length)throw Error('data');
  active.add(v);const keys=Object.keys(v);if(keys.length>10000||Object.getOwnPropertyNames(v).length!==keys.length+(Array.isArray(v)?1:0))throw Error('keys');
  const read=k=>{const d=Object.getOwnPropertyDescriptor(v,k);if(!d||!Object.hasOwn(d,'value'))throw Error('accessor');return snapshot(d.value,b,depth+1,active);};
  const out=Array.isArray(v)?keys.map(read):Object.fromEntries(keys.sort().map(k=>[k,read(k)]));if(Array.isArray(v)&&keys.length!==v.length)throw Error('sparse');active.delete(v);return out;
 }
 if(typeof v==='string'&&(b.bytes+=Buffer.byteLength(v))>CAPS.bytes)throw Error('bytes');
 if(v!==null&&!['string','boolean','number'].includes(typeof v)||typeof v==='number'&&!Number.isFinite(v))throw Error('value');return v;
}
const pin=v=>createHash('sha256').update(JSON.stringify(snapshot(v))).digest('hex');
// The page a report is read on: the session's own /cowork/<cse> route, or (merged transport) the /chat/<uuid> page of the chat
// `binding` binds to that session (the packet states it beside its records: cowork-chat-main.js). A /chat page never stands
// for a /cowork one or the reverse.
function page(url,id,binding){try{const u=new URL(url);if(u.origin!=='https://claude.ai'||u.username||u.password||u.search||u.hash)return false;
 if(binding==null)return u.pathname===`/cowork/${id}`;const b=RECORDS.cleanChatBinding(binding);return !!b&&b.session_id===id&&u.pathname===`/chat/${b.chat_id}`;}catch{return false;}}
const groups={
 cse:['native_session_id','nativeSessionId','nativeSessionID','cse_id','cseId','cseID','cascadeId','cascade_id','frontend_session_id','frontendSessionId','frontendSessionID','conversation_id','conversationId','conversationID','conversation_uuid','conversationUuid','conversationUUID'],
 query:['query_id','queryId','queryID','query_uuid','queryUuid','queryUUID','native_query_id','nativeQueryId','nativeQueryID','native_query_uuid','nativeQueryUuid','nativeQueryUUID','native_turn_id','current_query_id','currentQueryId','parent_query_id','parentQueryId','user_message_uuid','userMessageUuid','userMessageUUID'],
 sdk:['sdk_session_id','sdkSessionId','sdkSessionID','worker_session_id','workerSessionId','workerSessionID','native_sdk_session_id','nativeSdkSessionId','nativeSDKSessionId','nativeSdkSessionID','nativeSDKSessionID','sessionUUID'],
 actor:['parent_tool_use_id','parentToolUseId','parentToolUseID','parent_tool_id','parentToolId','parent_id','parentId','parentID','parent_task_id','parentTaskId','parent_session_id','parentSessionId','parentSessionID','parent_conversation_id','parentConversationId','parentConversationID','agent_id','agentId','agentID','agent_uuid','agentUuid','agentUUID','native_agent_id','nativeAgentId','nativeAgentID','child_id','childId','childID','child_uuid','childUuid','childUUID','native_child_id','nativeChildId','nativeChildID','subagent_id','subagentId','subagentID','subagent_uuid','subagentUuid','subagentUUID','task_id','taskId','taskID','native_task_id','nativeTaskId','nativeTaskID','tool_use_id','toolUseId','toolUseID','tool_id','toolId','task_tool_use_id','taskToolUseId','native_tool_id','nativeToolId','nativeToolID','native_tool_use_id','nativeToolUseId','nativeToolUseID','request_id','requestId','provider_request_id','providerRequestId','event_id','eventId','eventID','event_uuid','eventUuid','eventUUID','uuid']};
function owner(value,r,header=false){
 const expected={cse:r.cid,query:r.query,sdk:r.sdk,actor:null};
 function walk(o){if(Array.isArray(o))return o.every(walk);if(!o||typeof o!=='object')return true;
  for(const [g,ks] of Object.entries(groups))for(const k of ks)if(Object.hasOwn(o,k)&&o[k]!==expected[g])return false;
  for(const k of ['session_id','sessionId','sessionID'])if(Object.hasOwn(o,k)&&o[k]!==r.cid)return false;
  const plurals=[[['user_message_uuids','userMessageUuids','userMessageUUIDs','query_ids','queryIds','native_query_ids','nativeQueryIds'],r.query],[['frontend_session_ids','frontendSessionIds','conversation_ids','conversationIds','native_session_ids','nativeSessionIds','cse_ids','cseIds'],r.cid],[['session_ids','sessionIds','sdk_session_ids','sdkSessionIds','worker_session_ids','native_sdk_session_ids','nativeSdkSessionIDs'],r.sdk],[['agent_ids','agentIds','subagent_ids','subagentIds','child_ids','childIds','task_ids','taskIds'],null]];
  for(const [ks,x]of plurals)for(const k of ks)if(Object.hasOwn(o,k)&&(!Array.isArray(o[k])||!o[k].length||o[k].length>100||o[k].some(v=>v!==x)))return false;
  for(const k of ['host','remote_host','remoteHost','remoteHostID','execution_host','executionHost','source_host','sourceHost','origin_host','originHost'])if(Object.hasOwn(o,k)&&![null,'','local'].includes(o[k]))return false;
  if(Object.hasOwn(o,'hostname')&&!['local','claude.ai',null,''].includes(o.hostname))return false;
  for(const k of ['execution_mode','executionMode','execution_source','executionSource'])if(Object.hasOwn(o,k)&&o[k]!=='local')return false;
  for(const k of ['source','source_kind','sourceKind','origin_source','originSource'])if(Object.hasOwn(o,k)&&!['local','browser','cowork-native-query-limit-metadata'].includes(o[k]))return false;
  for(const k of ['invalid_attribution','invalidAttribution','isReplay','is_replay','replay','isSidechain','isSideChain','is_sidechain','sidechain','is_background_agent','isBackgroundAgent','isControl','source_refused','sourceRefused'])if(Object.hasOwn(o,k)&&o[k]!==false)return false;
  for(const k of ['source_available','sourceAvailable','metadata_consent','metadataConsent','metadata_enabled','metadataEnabled','shouldQuery'])if(Object.hasOwn(o,k)&&o[k]!==true)return false;
  for(const k of ['account_id','accountId','account_uuid','accountUuid','org_id','orgId','org_uuid','orgUuid','organization_id','organizationId'])if(Object.hasOwn(o,k)&&o[k]!==null)return false;
  for(const k of ['provider','provider_kind','providerKind'])if(Object.hasOwn(o,k)&&!['claude','anthropic','firstParty'].includes(o[k]))return false;
  if(Object.hasOwn(o,'surface')&&o.surface!=='cowork')return false;
  for(const k of ['sdk_version','sdkVersion','claude_code_version','claudeCodeVersion'])if(Object.hasOwn(o,k)&&o[k]!==r.version)return false;
  for(const k of ['metadata_source_epoch','metadataSourceEpoch','metadata_epoch','metadataEpoch'])if(Object.hasOwn(o,k)&&o[k]!==r.epoch)return false;
  for(const k of ['source_key','sourceKey','metadata_source_key','metadataSourceKey'])if(Object.hasOwn(o,k)&&o[k]!==r.sourceKey)return false;
  for(const k of ['source_epoch','sourceEpoch'])if(Object.hasOwn(o,k)&&o[k]!==r.epoch)return false;
  for(const k of ['source_read_epoch','sourceReadEpoch'])if(Object.hasOwn(o,k)&&o[k]!==r.readEpoch)return false;
  // These packet envelopes carry their separately qualified event graph/witness.
  return Object.entries(o).every(([k,v])=>header&&['events','response_witness'].includes(k)||walk(v));
 }return walk(snapshot(value));
}
function prepareCoworkQueryLimitPacket(input){try{const p=signals.normalizeQueryLimitPacket(snapshot(input),{requireTab:true});return p&&page(p.url,p.session_id,p.chat_binding)?freeze(p):null;}catch{return null;}}
// boundSession(chatId) / sessionChat(sessionId): the pair Orchestra holds for a chat or a session ('' for none; lib/browser_chat.js
// chatBindings). A bound /chat page's packet is admitted only while it contradicts no binding Orchestra holds, and a bound watch is
// served only the report read on its own chat's page while Orchestra holds that very binding.
function createCoworkBrowserQueryLimitsStore({now=Date.now,getMetadataConsent,boundSession=()=>'',sessionChat=()=>''}={}){
 const sources=new Map(),bindings=new Map(),captureTokens=new WeakMap(),instance=randomUUID();let mutation=0,readSeq=0;
 const key=(id,tab)=>JSON.stringify([id,tab]);
 function permission(id,tab){const c=snapshot(getMetadataConsent?.('claude',id,tab)??null);return c?.allowed===true&&epoch(c.epoch)&&c.source_key===JSON.stringify(['claude',id,tab,c.epoch.split(':')[0]])?freeze(c):null;}
 function revoke(id,tab){mutation++;for(const[k,r]of sources)if(r.cid===id&&(tab==null||r.tab===tab))sources.delete(k);}
 function removeTab(tab){mutation++;for(const[k,r]of sources)if(r.tab===tab)sources.delete(k);}
 function invalidateOwn(raw,c){try{const p=snapshot(raw),r=sources.get(key(p.session_id,p.tab_id));if(!r||c?.allowed!==true||c.epoch!==r.epoch||c.source_key!==r.sourceKey||p.provider!=='claude'||p.metadata_source_epoch!==r.epoch||!page(p.url,r.cid,p.chat_binding))return;
  const through=seq(p.response_witness?.through_sequence);if(through!==null&&through<r.through)return;mutation++;sources.delete(key(r.cid,r.tab));}catch{}}
 // A bound /chat page's packet (its chat_binding) never contradicts a binding Orchestra holds.
 const held=p=>!p.chat_binding||[p.session_id,''].includes(boundSession(p.chat_binding.chat_id)||'')&&[p.chat_binding.chat_id,''].includes(sessionChat(p.session_id)||'');
 // The page a watch shows its session on: its own /cowork/<cse> route (''), or the /chat/<uuid> page of its chat while Orchestra
 // holds that chat bound to the session (that chat's id); null for neither.
 function watchChat(w){if(page(w.url,w.conversation_id))return '';const chat=signals.pageChatId(w.url);
  return chat&&String(w.chat_conversation_id||'').toLowerCase()===chat&&boundSession(chat)===w.conversation_id?chat:null;}
 function graph(packet,prior,at){
  const merged=new Map(prior?.events.map(e=>[String(e.sequence_num),e])||[]),ids=new Map([...merged.values()].map(e=>[e.event_id,String(e.sequence_num)]));
  for(const e of packet.events){const n=seq(e.sequence_num);if(n===null||ids.has(e.event_id)&&ids.get(e.event_id)!==String(n)||merged.has(String(n))&&pin(merged.get(String(n)))!==pin(e))throw Error('conflict');merged.set(String(n),e);ids.set(e.event_id,String(n));}
  const events=[...merged.values()].sort((a,b)=>seq(a.sequence_num)-seq(b.sequence_num));if(events.length>CAPS.events)throw Error('bound');
  // The latest root query, by the one rule (RECORDS.queryLimitRoot): a bound /chat page's read admits its sessionless send.
  const root=events.filter(e=>RECORDS.queryLimitRoot(e,{bound:!!packet.chat_binding})).at(-1);
  const through=seq(packet.response_witness?.through_sequence),w=packet.response_witness;
  if(!w||w.invalid_queries||w.incomplete_source||through===null||!events.length||seq(events.at(-1).sequence_num)!==through||events.some(e=>seq(e.sequence_num)>through))throw Error('witness');
  if(!root)return {events,through,query:null,sdk:null,report:null,unset:null};
  const selected=events.filter(e=>seq(e.sequence_num)>=seq(root.sequence_num));
  if(w.latest_query_at!=null&&w.latest_query_at>Date.parse(root.created_at)||w.other_query_at!=null&&w.other_query_at>=Date.parse(root.created_at))throw Error('query');
  const terminal=selected.filter(e=>e.source==='worker'&&e.payload.type==='result'&&!e.payload.parent_tool_use_id).at(-1),sdk=terminal?.payload.session_id||selected.find(e=>e.payload.type==='system'&&e.payload.subtype==='init')?.payload.session_id||null;
  const version=selected.find(e=>e.payload.type==='system'&&e.payload.subtype==='init')?.payload.claude_code_version||null;
  const r={cid:packet.session_id,query:root.event_id,sdk,version,epoch:packet.metadata_source_epoch};
  if(!owner(packet,r,true))throw Error('owner');
  const decision=decide(selected,{sessionId:packet.session_id,url:packet.url,expectedQueryId:root.event_id,sourceEpoch:packet.metadata_source_epoch,observedAtMs:at,complete:true,
   ...(packet.chat_binding?{chatBinding:packet.chat_binding}:{})});
  const report=decision?.report||null,unset=decision?.unset||null;
  // A complete cohort whose own records fail a record check (lib/cowork_browser_worker_records.js) is kept with no report
  // and the check's reason (unsetFor), so the row states why its quota is unset; any other refusal refuses the source.
  if(terminal&&!report&&!unset)throw Error('Unqualified complete cohort');
  // Latest incomplete/unknown cohort is retained only for accumulation. Never
  // substitute an older completed query or inherit its quota.
  return {events:selected,through,query:root.event_id,sdk,version,report,unset};
 }
 function prepare(input){const p=prepareCoworkQueryLimitPacket(input);if(!p||!p.source_available||p.source_refused)return p;if(!held(p))return freeze({...p,source_available:false,source_refused:true});try{const before=pin(input),at=now(),old=sources.get(key(p.session_id,p.tab_id)),g=graph(p,old?.epoch===p.metadata_source_epoch?old:null,at);if(!g.report&&!g.unset&&old?.epoch!==p.metadata_source_epoch)throw Error('Unqualified new document');if(!Number.isSafeInteger(at)||!owner(input,{cid:p.session_id,query:g.query,sdk:g.sdk,version:g.version,epoch:p.metadata_source_epoch},true)||pin(input)!==before)throw Error('source');return p;}catch{return freeze({...p,source_available:false,source_refused:true});}}
 function ingest(input,internalConsent){try{
  const raw=snapshot(input),before=pin(input),p=prepareCoworkQueryLimitPacket(raw);if(!p){invalidateOwn(raw,internalConsent);return {ok:false,available:false};}
  const k=key(p.session_id,p.tab_id),base=sources.get(k),generation=mutation,at=now(),c=permission(p.session_id,p.tab_id);
  if(!c||c.epoch!==p.metadata_source_epoch||pin(c)!==pin(internalConsent))return {ok:false,available:false};
  if(!p.source_available||p.source_refused){invalidateOwn(raw,c);return {ok:!p.source_refused,available:false};}
  if(!held(p)){invalidateOwn(raw,c);return {ok:false,available:false};}
  if(base?.epoch===c.epoch&&seq(p.response_witness?.through_sequence)!==null&&seq(p.response_witness.through_sequence)<base.through)return {ok:true,stale:true,available:!!base.report};
  const refuse=()=>{if(sources.get(k)===base&&mutation===generation)invalidateOwn(raw,c);return {ok:false,available:false};};
  let g;try{g=graph(p,base?.epoch===c.epoch?base:null,at);if(!owner(raw,{cid:p.session_id,query:g.query,sdk:g.sdk,version:g.version,epoch:c.epoch},true))throw Error('owner');}catch{return refuse();}
  const stamp=pin([g.query,g.sdk,g.report,g.unset,c.epoch,c.source_key]),unchanged=base?.epoch===c.epoch&&base.digest===stamp;
  const lastAt=now(),last=permission(p.session_id,p.tab_id);
  if(!Number.isSafeInteger(at)||!Number.isSafeInteger(lastAt)||lastAt<at||!last||pin(last)!==pin(c)||pin(input)!==before||mutation!==generation||sources.get(k)!==base)return {ok:false,available:false};
  const r=freeze({cid:p.session_id,tab:p.tab_id,url:p.url,chat:p.chat_binding?.chat_id||'',epoch:c.epoch,sourceKey:c.source_key,...g,digest:stamp,observedAt:unchanged?base.observedAt:at,readEpoch:unchanged?base.readEpoch:`cowork-query-limits:${instance}:${++readSeq}`});
  mutation++;sources.set(k,r);while(sources.size>CAPS.sources)sources.delete(sources.keys().next().value);return {ok:true,available:!!r.report,...(r.unset?{unset:r.unset}:{})};
 }catch{invalidateOwn(input,internalConsent);return {ok:false,available:false};}}
 function valid(r,c,at){return !!r?.report&&!!c&&r.epoch===c.epoch&&r.sourceKey===c.source_key&&Number.isSafeInteger(at)&&at>=r.observedAt&&at-r.observedAt<=CAPS.leaseMs;}
 function descriptor(r){return freeze({...r.report,tab_id:r.tab,source_key:r.sourceKey,metadata_source_epoch:r.epoch,source_observed_at:new Date(r.observedAt).toISOString(),source_read_epoch:r.readEpoch,metadata_consent:true,source_available:true});}
 function get(id,tab){try{const r=sources.get(key(id,tab)),at=now(),c=permission(id,tab);return valid(r,c,at)&&sources.get(key(id,tab))===r?descriptor(r):null;}catch{return null;}}
 function read(task,watch,row){let id;try{
  const t=snapshot(task),w=snapshot(watch),v=snapshot(row),taskPin=pin(t),watchPin=pin(w),rowPin=pin(v);id=t.id;
  const active=()=>own(task,'watch_tracking')||own(task,'paused_watch_tracking')||own(task,'completed_watch_tracking');
  const deny=()=>{if(bindings.has(id))bindings.get(id).withdrawn=true;return null;};
  const chat=watchChat(w);
  if(!token(id)||active()!==watch||w.kind!=='browser_chat'||w.provider!=='claude'||w.surface!=='cowork'||!cid(w.conversation_id)||!Number.isInteger(w.tab_id)||w.tab_id<=0||chat===null||w.source_available===false||v.task_id!==id||v.session_key!==w.conversation_id)return deny();
  const r=sources.get(key(w.conversation_id,w.tab_id)),at=now(),c=permission(w.conversation_id,w.tab_id);if(!valid(r,c,at)||sources.get(key(r.cid,r.tab))!==r||r.chat!==chat)return deny();
  const linked=Date.parse(w.linked_at),binding=pin([watchPin,c.epoch,c.source_key]);
  delete t.id;delete v.task_id;for(const k of ['watch_tracking','paused_watch_tracking','completed_watch_tracking'])delete t[k];
  if(own(task,'completed_watch_tracking')===watch&&t.watch_finished?.source===''&&t.watch_finished?.host===''){
    // Root's typed completed browser watch stores an unstated local source as ''.
    // Interpret only that exact own completed footer; never erase other aliases.
    const f=t.watch_finished,keys=['at','kind','provider','source','host','needs_input','gate_kind','paused_at'],date=Date.parse(f.at);
    if(Object.keys(f).length!==keys.length||keys.some(k=>!Object.hasOwn(f,k))||f.kind!=='browser_chat'||f.provider!=='claude'
      ||f.needs_input!==false||f.gate_kind!==''||f.paused_at!==''||typeof f.at!=='string'||!Number.isSafeInteger(date)
      ||new Date(date).toISOString()!==f.at||date<linked||date>r.observedAt||!owner(w,r))return deny();
    t.watch_finished={...f,source:'local'};
  }
  // The stock row uses the Task's browser display header (or, cleared, the watch's own display mapping). It is
  // not a native source surface and cannot change the strict own Cowork watch requirement.
  if(browserDisplayRow(v,t,w)&&owner(w,r))v.surface='cowork';
  if(chat&&stockBoundTitle(t,w))t.browser_native_title.source='browser';
  if(v.lifecycle?.usage?.source==='claude-session-events'&&owner(w,r)){
    const usage=stockUsageForOwnerCheck(v.lifecycle.usage);
    if(!usage)return deny();
    v.lifecycle.usage=usage;
  }

  if(!Number.isSafeInteger(linked)||r.observedAt<linked||!owner(w,r)||!owner(t,r)||!owner(v,r))return deny();
  const prior=bindings.get(id);if(prior&&(prior.binding!==binding||prior.withdrawn)&&(prior.readEpoch===r.readEpoch||r.observedAt<=prior.observedAt))return null;
  const end=now(),last=permission(r.cid,r.tab);
  if(!valid(r,last,end)||pin(last)!==pin(c)||end<at||sources.get(key(r.cid,r.tab))!==r||pin(task)!==taskPin||pin(watch)!==watchPin||pin(row)!==rowPin||active()!==watch)return deny();
  bindings.set(id,{binding,readEpoch:r.readEpoch,observedAt:r.observedAt,withdrawn:false});while(bindings.size>CAPS.bindings)bindings.delete(bindings.keys().next().value);return descriptor(r);
 }catch{if(bindings.has(id))bindings.get(id).withdrawn=true;return null;}}
 function captureFacts(task,watch,row,expected,getPublicationFrame){try{
  const C=require('./browser_cowork_quota_capture_contract'),native=C.copy(expected);if(!C.valueValid(native)||typeof getPublicationFrame!=='function')return null;
  const t=C.copy(task),w=C.copy(watch),v=C.copy(row),tp=pin(t),wp=pin(w),vp=pin(v),id=t.id;
  const active=()=>own(task,'watch_tracking')||own(task,'paused_watch_tracking')||own(task,'completed_watch_tracking');
  if(!token(id)||active()!==watch||w.kind!=='browser_chat'||w.provider!=='claude'||w.surface!=='cowork'||(w.source!==undefined&&w.source!=='local')||!page(w.url,w.conversation_id)||w.conversation_id!==native.native_session_id||!Number.isInteger(w.tab_id)||w.tab_id<1||v.task_id!==id||v.session_key!==w.conversation_id)return null;
  const r=sources.get(key(w.conversation_id,w.tab_id));let report=null,inspected=false;
  const f=getPublicationFrame(id,()=>{if(inspected)return false;inspected=true;report=read(task,watch,row);return true;});
  if(!inspected||!f||f.task!==task||f.watch!==watch||f.state?.projects!==f.projects||!Array.isArray(f.projects)||!f.projects.includes(f.project)||f.project?.tasks!==f.taskRegistry||!Array.isArray(f.taskRegistry)||!f.taskRegistry.includes(task)||f.metadata_enabled!==true&&f.metadata_enabled!==false||!Number.isSafeInteger(f.at)||pin(task)!==tp||pin(watch)!==wp||pin(row)!==vp||active()!==watch)return null;
  if(typeof f.turn_id==='string'?!token(f.turn_id):!Number.isSafeInteger(f.turn_id)||f.turn_id<0)return null;
  let count=0,total=0;for(const pr of f.projects){if(!Array.isArray(pr?.tasks)||(total+=pr.tasks.length)>4096)return null;for(const x of pr.tasks)if(x?.id===id){if(x!==task||pr!==f.project)return null;count++;}}if(count!==1||!Number.isFinite(Date.parse(t.created_at)))return null;
  const sourceContext={cid:w.conversation_id,query:native.query_id,sdk:native.sdk_session_id,version:native.sdk_version,epoch:f.metadata_epoch,sourceKey:f.metadata_source_key,readEpoch:report?.source_read_epoch};
  const ti=C.copy(t),vi=C.copy(v);delete ti.id;delete vi.task_id;for(const k of ['watch_tracking','paused_watch_tracking','completed_watch_tracking'])delete ti[k];
  if(ti.watch_finished?.source===''&&ti.watch_finished?.host===''){const q=ti.watch_finished,keys=['at','kind','provider','source','host','needs_input','gate_kind','paused_at'];if(Object.keys(q).length!==keys.length||keys.some(k=>!Object.hasOwn(q,k))||q.kind!=='browser_chat'||q.provider!=='claude'||q.needs_input!==false||q.gate_kind!==''||q.paused_at!==''||!Number.isFinite(Date.parse(q.at))||new Date(Date.parse(q.at)).toISOString()!==q.at||Date.parse(q.at)<Date.parse(w.linked_at)||Date.parse(q.at)>f.at)return null;ti.watch_finished={...q,source:'local'};}
  if(browserDisplayRow(vi,ti,w))vi.surface='cowork';
  if(!owner(w,sourceContext)||!owner(ti,sourceContext)||!owner(vi,sourceContext))return null;
  if(f.metadata_enabled===false||f.metadata_allowed===false){const value=freeze({kind:'browser-cowork-quota-capture-facts',conditions:{own_actual_browser_Cowork_watch:true,metadata_consent:false,native_qualified_latest_worker_report_exercised:null,native_source_current:null},binding:null,policy_binding:{task_id:id,host:'local',session_id:w.conversation_id,turn_id:String(f.turn_id)},observed_at:new Date(f.at).toISOString()});captureTokens.set(value,{task,watch,row,expected:native,tp,wp,vp,off:true,epoch:f.metadata_epoch});return value;}
  if(f.metadata_allowed!==true||!report||!r||sources.get(key(r.cid,r.tab))!==r||r.epoch!==f.metadata_epoch||r.sourceKey!==f.metadata_source_key||r.readEpoch!==report.source_read_epoch||!valid(r,{epoch:f.metadata_epoch,source_key:f.metadata_source_key},f.at))return null;
  const value=Object.fromEntries(C.FIELDS.map(k=>[k,report[k]]));if(!C.valueValid(value)||!require('node:util').isDeepStrictEqual(value,native))return null;
  const binding={task_id:id,host:'local',session_id:r.cid,turn_id:String(f.turn_id),native_query_id:r.query,sdk_session_id:r.sdk,sdk_version:r.version,tab_id:r.tab,metadata_source_epoch:r.epoch,source_key:r.sourceKey,source_read_epoch:r.readEpoch,source_observed_at:new Date(r.observedAt).toISOString(),watch_binding_sha256:C.digest(w)};
  if(!C.bindingValid(binding,f.at)||typeof f.turn_id!=='string'&&typeof f.turn_id!=='number')return null;
  const facts=freeze({kind:'browser-cowork-quota-capture-facts',conditions:Object.fromEntries(C.FACTS.map(k=>[k,true])),binding,observed_at:new Date(f.at).toISOString()});captureTokens.set(facts,{task,watch,row,expected:native,tp,wp,vp,r,off:false});return facts;
 }catch{return null;}}
 // The reason the latest complete query's worker quota is unset, for the row's native-records statement
 // (lib/browser_chat.js claudeBrowserNativeRecordsFor): that query's own records failed a record check. Only for the exact
 // local Cowork watch of this session and tab, under its current metadata consent and source lease, as read() serves a report.
 function unsetFor(task,watch,row){try{
  const w=snapshot(watch),v=snapshot(row),t=snapshot(task);
  if(!token(t.id)||w.kind!=='browser_chat'||w.provider!=='claude'||w.surface!=='cowork'||!cid(w.conversation_id)||!Number.isInteger(w.tab_id)||w.tab_id<=0
   ||w.source_available===false||v.task_id!==t.id||v.session_key!==w.conversation_id)return null;
  const chat=watchChat(w),r=sources.get(key(w.conversation_id,w.tab_id)),at=now(),c=permission(w.conversation_id,w.tab_id);
  if(chat===null||!r?.unset||r.report||r.chat!==chat||!c||r.epoch!==c.epoch||r.sourceKey!==c.source_key||!Number.isSafeInteger(at)||at<r.observedAt||at-r.observedAt>CAPS.leaseMs)return null;
  return freeze({field:'account_limits',reason:r.unset,native_query_id:r.query,...(typeof r.version==='string'?{sdk_version:r.version}:{}),
   source_observed_at:new Date(r.observedAt).toISOString()});
 }catch{return null;}}
 function captureFactsCurrent(value,getPublicationFrame){const held=captureTokens.get(value);if(!held)return false;const deny=()=>{captureTokens.delete(value);return false;};const selected=own(held.task,'watch_tracking')||own(held.task,'paused_watch_tracking')||own(held.task,'completed_watch_tracking');try{if(pin(selected)!==held.wp)return deny();}catch{return deny();}const next=captureFacts(held.task,selected,held.row,held.expected,getPublicationFrame);if(!next)return deny();const h=captureTokens.get(next),good=Date.parse(next.observed_at)>=Date.parse(value.observed_at)&&Date.parse(next.observed_at)-Date.parse(value.observed_at)<=30000&&h?.tp===held.tp&&h?.wp===held.wp&&h?.vp===held.vp&&h?.off===held.off&&(held.off?h.epoch===held.epoch&&pin(next.policy_binding)===pin(value.policy_binding):h.r===held.r)&&pin(next.conditions)===pin(value.conditions)&&pin(next.binding)===pin(value.binding);return good||deny();}
 return Object.freeze({prepare,ingest,read,unsetFor,get,revoke,removeTab,invalidateOwn,captureFacts,captureFactsCurrent,nativeQueryLimitsPresence:(task,watch,row)=>read(task,watch,row)?true:null});
}
module.exports={CAPS,prepareCoworkQueryLimitPacket,createCoworkBrowserQueryLimitsStore};
