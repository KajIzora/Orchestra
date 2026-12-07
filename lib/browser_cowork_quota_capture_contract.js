'use strict';
// Data-only recording contract. This module cannot enroll a native source.
const {types,isDeepStrictEqual}=require('node:util');
const {createHash}=require('node:crypto');
const MARKER='unverified-browser-cowork-worker-query',ROUTE='claude-cowork-browser';
const FIELDS=Object.freeze(['source','scope','historical','history_only','lifecycle_available','execution_account_verified','current_account_limits','native_session_id','frontend_session_id','query_id','native_client_platform','sdk_session_id','sdk_version','schema_qualification_sha256','native_event_id','native_sequence','stated_at','native_status','limits']);
const FACTS=Object.freeze(['metadata_consent','own_actual_browser_Cowork_watch','native_qualified_latest_worker_report_exercised','native_source_current']);
const BINDING=Object.freeze(['task_id','host','session_id','turn_id','native_query_id','sdk_session_id','sdk_version','tab_id','metadata_source_epoch','source_key','source_read_epoch','source_observed_at','watch_binding_sha256']);
// The record decides, never a build list (2026-11-06): the build's form and each read window's record checks, with the
// record check's digest in schema_qualification_sha256 (lib/cowork_browser_worker_records.js).
const RECORDS=require('./cowork_browser_worker_records');
const plain=x=>x&&typeof x==='object'&&!types.isProxy(x)&&!Array.isArray(x)&&[Object.prototype,null].includes(Object.getPrototypeOf(x));
function copy(v){let nodes=0,bytes=0;const active=new Set();function walk(x,d){if(++nodes>50000||d>32||types.isProxy(x))throw Error('bounded data');if(x===null||typeof x==='boolean'||typeof x==='number'&&Number.isFinite(x))return x;if(typeof x==='string'){if((bytes+=Buffer.byteLength(x))>2*1024*1024)throw Error('bytes');return x;}if((!plain(x)&&!Array.isArray(x))||active.has(x))throw Error('plain data');active.add(x);const out=Array.isArray(x)?[]:{},keys=Reflect.ownKeys(x);if(keys.length>10000||Array.isArray(x)&&(x.length>1000||keys.length!==x.length+1))throw Error('dense bound');for(const k of keys){if(Array.isArray(x)&&k==='length')continue;const a=Object.getOwnPropertyDescriptor(x,k);if(typeof k!=='string'||!a||!a.enumerable||!Object.hasOwn(a,'value')||Array.isArray(x)&&(!/^(0|[1-9]\d*)$/.test(k)||Number(k)>=x.length))throw Error('data descriptor');Object.defineProperty(out,k,{value:walk(a.value,d+1),enumerable:true,writable:true,configurable:true});}active.delete(x);return out;}return walk(v,0);}
function freeze(v){if(v&&typeof v==='object'){Object.values(v).forEach(freeze);Object.freeze(v);}return v;}
const exact=(o,ks)=>plain(o)&&Object.keys(o).length===ks.length&&ks.every(k=>Object.hasOwn(o,k));
const token=v=>typeof v==='string'&&/^[A-Za-z0-9_.:-]{1,200}$/.test(v),cse=v=>typeof v==='string'&&/^cse_[A-Za-z0-9]{1,160}$/.test(v),hash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
function date(v){if(typeof v!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(v))return null;const at=Date.parse(v);if(!Number.isFinite(at)||new Date(at).toISOString().slice(0,19)!==v.slice(0,19))return null;const base=Date.parse(v.replace(/\.\d+/,'')),f=/\.(\d+)/.exec(v)?.[1]||'';return {at,nanos:BigInt(base)*1000000n+BigInt(f.padEnd(9,'0')||'0')};}
const digest=v=>createHash('sha256').update(JSON.stringify(sort(copy(v)))).digest('hex');
function sort(v){return Array.isArray(v)?v.map(sort):plain(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,sort(v[k])])):v;}
function contractValid(fields,future){try{const f=copy(future);return Array.isArray(fields)&&fields.length===FIELDS.length&&new Set(fields).size===FIELDS.length&&FIELDS.every(k=>fields.includes(k))&&f.phase==='any'&&Number.isFinite(f.max_age_ms)&&f.max_age_ms>=0&&f.max_age_ms<=30000&&/^\d{4}-\d\d-\d\d$/.test(f.activation_date||'')&&Number.isFinite(Date.parse(f.activation_date))&&new Date(Date.parse(f.activation_date)).toISOString().slice(0,10)===f.activation_date&&f.activation_date>='2026-10-08'&&exact(f.conditions,FACTS)&&FACTS.every(k=>exact(f.conditions[k],['type','equals'])&&f.conditions[k].type==='boolean'&&f.conditions[k].equals===true);}catch{return false;}}
function valueValid(raw,binding,at,route=ROUTE){try{const v=copy(raw);if(route!==ROUTE||!exact(v,FIELDS)||v.source!=='browser-cowork-native-query-limits'||v.scope!=='retained-browser-cowork-worker-query'||v.historical!==true||v.history_only!==true||['lifecycle_available','execution_account_verified','current_account_limits'].some(k=>v[k]!==false)||!cse(v.native_session_id)||v.frontend_session_id!==v.native_session_id||!token(v.query_id)||!token(v.sdk_session_id)||!['desktop_app','web_claude_ai'].includes(v.native_client_platform)||!RECORDS.coworkWorkerBuild(v.sdk_version)||v.schema_qualification_sha256!==RECORDS.QUOTA_RECORD_CHECK_SHA256||!token(v.native_event_id)||!/^\d{1,20}$/.test(v.native_sequence)||BigInt(v.native_sequence)>BigInt(Number.MAX_SAFE_INTEGER)||!date(v.stated_at)||Number.isFinite(at)&&date(v.stated_at).at>at||!['allowed','allowed_warning','rejected'].includes(v.native_status)||!Array.isArray(v.limits)||!v.limits.length||v.limits.length>2)return false;
 const seen=new Set();for(const l of v.limits){if(!exact(l,['native_kind','window_minutes','native_utilization','used_percent','native_resets_at_seconds','resets_at','native_event_id','native_sequence','stated_at'])||!Object.hasOwn(RECORDS.QUOTA_WINDOWS,l.native_kind)||seen.has(l.native_kind)||l.window_minutes!==RECORDS.QUOTA_WINDOWS[l.native_kind]||RECORDS.quotaWindowProblem(l.native_kind,{utilization:l.native_utilization,resetsAt:l.native_resets_at_seconds},date(v.stated_at).at)||l.used_percent!==l.native_utilization*100||l.resets_at!==new Date(l.native_resets_at_seconds*1000).toISOString()||l.native_event_id!==v.native_event_id||l.native_sequence!==v.native_sequence||l.stated_at!==v.stated_at)return false;seen.add(l.native_kind);}
 return !binding||bindingValid(binding,at)&&v.native_session_id===binding.session_id&&v.query_id===binding.native_query_id&&v.sdk_session_id===binding.sdk_session_id&&v.sdk_version===binding.sdk_version;
 }catch{return false;}}
function bindingValid(raw,at){try{const b=copy(raw);return exact(b,BINDING)&&token(b.task_id)&&b.host==='local'&&cse(b.session_id)&&token(b.turn_id)&&token(b.native_query_id)&&token(b.sdk_session_id)&&RECORDS.coworkWorkerBuild(b.sdk_version)&&Number.isInteger(b.tab_id)&&b.tab_id>0&&/^[A-Za-z0-9_-]{8,100}:(0|[1-9]\d{0,15})$/.test(b.metadata_source_epoch)&&b.source_key===JSON.stringify(['claude',b.session_id,b.tab_id,b.metadata_source_epoch.split(':')[0]])&&token(b.source_read_epoch)&&date(b.source_observed_at)&&new Date(date(b.source_observed_at).at).toISOString()===b.source_observed_at&&hash(b.watch_binding_sha256)&&(!Number.isFinite(at)||at>=date(b.source_observed_at).at&&at-date(b.source_observed_at).at<=75000);}catch{return false;}}
function project(report,binding,at){const r=copy(report),b=copy(binding),v=Object.fromEntries(FIELDS.map(k=>[k,r[k]]));if(r.metadata_consent!==true||r.source_available!==true||r.source_epoch!==b.metadata_source_epoch||r.metadata_source_epoch!==b.metadata_source_epoch||r.source_key!==b.source_key||r.source_read_epoch!==b.source_read_epoch||r.source_observed_at!==b.source_observed_at||r.tab_id!==b.tab_id||!valueValid(v,b,at))throw Error('current native report binding');return freeze(v);}
function nativeOwner(payload,e){const groups={session:['session_id','sessionId','sessionID'],cse:['native_session_id','nativeSessionId','nativeSessionID','cse_id','cseId','cseID','frontend_session_id','frontendSessionId','frontendSessionID','conversation_id','conversationId','conversationID'],sdk:['sdk_session_id','sdkSessionId','sdkSessionID','native_sdk_session_id','nativeSdkSessionId','nativeSdkSessionID','nativeSDKSessionID','worker_session_id','workerSessionId'],query:['query_id','queryId','queryID','native_query_id','nativeQueryId','query_uuid','queryUuid','queryUUID','native_turn_id','user_message_uuid','userMessageUuid','userMessageUUID'],actor:['parent_tool_use_id','parentToolUseId','parentToolUseID','agent_id','agentId','agentID','native_agent_id','nativeAgentID','subagent_id','subagentId','child_id','childId','childID','task_id','taskId','native_task_id']};const opaque=new Set(['content','input','result','tools','agents','plugins','skills','mcp_servers','slash_commands','capabilities','modelUsage','usage','permission_denials']);function visit(o){if(Array.isArray(o))return o.every(visit);if(!plain(o))return true;for(const [k,v] of Object.entries(o)){if(opaque.has(k))continue;for(const [g,keys]of Object.entries(groups))if(keys.includes(k)&&v!==(g==='actor'?null:e[g]))return false;for(const [keys,want]of [[['user_message_uuids','query_ids','queryIds','native_query_ids'],e.query],[['frontend_session_ids','frontendSessionIDs','native_session_ids'],e.cse],[['sdk_session_ids','nativeSdkSessionIDs'],e.sdk],[['agent_ids','agentIds','child_ids','task_ids'],null]])if(keys.includes(k)&&(!Array.isArray(v)||!v.length||v.some(x=>x!==want)))return false;if(['is_background_agent','isBackgroundAgent','isSidechain','is_sidechain','sidechain','invalid_attribution','invalidAttribution','is_replay','isReplay','source_refused','sourceRefused'].includes(k)&&v!==false)return false;if(['metadata_consent','metadataConsent','metadata_enabled','metadataEnabled','source_available','sourceAvailable'].includes(k)&&v!==true)return false;if(['source_host','sourceHost','origin_host','originHost','execution_host','executionHost','remote_host','remoteHost','host','hostname'].includes(k)&&![null,'','local','claude.ai'].includes(v))return false;if(['execution_source','executionSource','origin_source','originSource'].includes(k)&&v!=='local')return false;if(['sdk_version','sdkVersion','claude_code_version','claudeCodeVersion'].includes(k)&&v!==e.version)return false;if(!visit(v))return false;}return true;}return visit(payload);}
// The latest own root query's window in a raw page-history read: the query, its first SDK init (the build it states) and
// its root terminal, each with the owners nativeOwner checks. The worker report (nativeValueFromCheckpoint) and the
// window's own statement about it (nativeQueryWindow) read the same window; each failure names its reason.
// The root query and its owner are the one rule the page and the server apply (RECORDS.queryLimitRoot,
// queryLimitRootOwnerProblem): `chatBinding` states that the read is the session's own events read through a /chat page
// bound to it (merged transport), so the page's send naming no session is the session's own; without it a query must name
// the session (a /cowork page's own send), and a binding naming another session refuses.
function queryWindow(raw,nativeCse,chatBinding){
 const rows=copy(raw).sort((a,b)=>Number(a.sequence_num)-Number(b.sequence_num));if(!cse(nativeCse)||!rows.length||rows.length>500)throw Error('bounded own native checkpoint');
 const binding=chatBinding==null?null:RECORDS.cleanChatBinding(chatBinding),bound=!!binding&&binding.session_id===nativeCse;
 if(chatBinding!=null&&!bound)throw Error('latest own root (the chat binding names no chat of this session)');
 // With no root query, the latest query's own reason (it names no session on a read without a binding, or states a parent).
 const latest=rows.filter(e=>e.source==='client'&&e.payload?.type==='user'&&e.payload.shouldQuery!==false).at(-1);
 const root=rows.filter(e=>RECORDS.queryLimitRoot(e,{bound})).at(-1),problem=RECORDS.queryLimitRootOwnerProblem(root||latest,{sessionId:nativeCse,bound});
 if(problem||root.event_id!==root.payload.uuid)throw Error(`latest own root (${problem||'its event id is not its uuid'})`);
 const tail=rows.filter(e=>BigInt(e.sequence_num)>=BigInt(root.sequence_num)),init=tail.find(e=>e.source==='worker'&&e.payload.type==='system'&&e.payload.subtype==='init'),terminal=tail.filter(e=>e.source==='worker'&&e.payload.type==='result'&&!e.payload.parent_tool_use_id).at(-1);
 const lacks=!init?'no SDK init':!token(init.payload.claude_code_version)?'the SDK init states no build':!terminal?'no root terminal':terminal.payload.user_message_uuid!==root.event_id?'the root terminal answers another query'
  :init.payload.session_id!==terminal.payload.session_id?'the SDK init and root terminal name different worker sessions':![root,init,terminal].every(e=>date(e.created_at))?'a malformed native clock':'';
 if(lacks)throw Error(`native query SDK terminal (${lacks})`);
 const owner={cse:nativeCse,sdk:init.payload.session_id,query:root.event_id,version:init.payload.claude_code_version};
 for(const row of [root,init,terminal])if(!nativeOwner(row.payload,{...owner,session:row===root?nativeCse:owner.sdk}))throw Error('native owner aliases');
 return {root,init,terminal,tail,owner};
}
// The dated worker report: the window's last rate_limit_event between its SDK init and root terminal. Its limits are what
// the server projector serves (lib/browser_cowork_native_query_limits.js): five_hour, then seven_day, each only when stated
// and under the same record checks (lib/cowork_browser_worker_records.js quotaWindowProblem), whose reason a refusal names.
// Any other window (the 2.1.316-2.1.318 schema's seven_day_overage_included) is not a native limit; a report stating
// neither supported window states none. The build is the init's own, of the worker-build grammar: never a list.
function nativeValueFromCheckpoint(raw,{nativeCse,chatBinding}={}){
 const {root,init,terminal,tail,owner}=queryWindow(raw,nativeCse,chatBinding);
 const buildProblem=RECORDS.workerBuildProblem(owner.version);if(buildProblem)throw Error(buildProblem);
 const event=tail.filter(e=>e.source==='worker'&&e.payload.type==='rate_limit_event'&&e.payload.session_id===owner.sdk&&BigInt(e.sequence_num)>BigInt(init.sequence_num)&&BigInt(e.sequence_num)<BigInt(terminal.sequence_num)).at(-1);
 if(!event||event.payload.uuid!==event.event_id||!date(event.created_at)||date(event.created_at).nanos<date(init.created_at).nanos||date(event.created_at).nanos>date(terminal.created_at).nanos)throw Error('native rate');
 if(!nativeOwner(event.payload,{...owner,session:owner.sdk}))throw Error('native owner aliases');
 const info=event.payload.rate_limit_info,limits=[];if(!plain(info)||!plain(info.unifiedWindows))throw Error('native rate windows');
 for(const [kind,minutes] of [['five_hour',300],['seven_day',10080]]){
  if(!Object.hasOwn(info.unifiedWindows,kind))continue;
  const w=info.unifiedWindows[kind],problem=plain(w)?RECORDS.quotaWindowProblem(kind,w,date(event.created_at).at):`the ${kind} window is not an object`;
  if(problem)throw Error(`native ${kind} window: ${problem}`);
  limits.push({native_kind:kind,window_minutes:minutes,native_utilization:w.utilization,used_percent:w.utilization*100,native_resets_at_seconds:w.resetsAt,resets_at:new Date(w.resetsAt*1000).toISOString(),native_event_id:event.event_id,native_sequence:event.sequence_num,stated_at:event.created_at});
 }
 if(!limits.length)throw Error('native rate states no five_hour or seven_day window');
 const v={source:'browser-cowork-native-query-limits',scope:'retained-browser-cowork-worker-query',historical:true,history_only:true,lifecycle_available:false,execution_account_verified:false,current_account_limits:false,native_session_id:nativeCse,frontend_session_id:nativeCse,query_id:root.event_id,native_client_platform:root.payload.client_platform,sdk_session_id:owner.sdk,sdk_version:owner.version,schema_qualification_sha256:RECORDS.QUOTA_RECORD_CHECK_SHA256,native_event_id:event.event_id,native_sequence:event.sequence_num,stated_at:event.created_at,native_status:info.status,limits};
 if(!valueValid(v))throw Error('native values');return freeze(v);
}
// What the latest own root query's raw window states about its worker report, without reading one: its stated build, whether
// its native sequence numbers run distinct and contiguous from the query to its root terminal (one SDK init inside, no other
// root terminal after the query), and how many rate_limit_event rows follow the query. A complete window with no rate event
// is a query that natively states no report; any rate event, even one the report refuses, keeps the report owed.
function nativeQueryWindow(raw,{nativeCse,chatBinding}={}){
 const {root,terminal,tail,owner}=queryWindow(raw,nativeCse,chatBinding),n=e=>/^\d{1,20}$/.test(String(e.sequence_num))?BigInt(String(e.sequence_num)):null,first=n(root);
 const span=tail.filter(e=>BigInt(e.sequence_num)<=BigInt(terminal.sequence_num));
 const complete=first!==null&&span.every((e,i)=>n(e)===first+BigInt(i)&&typeof e.payload?.type==='string')
  &&span.filter(e=>e.source==='worker'&&e.payload.type==='system'&&e.payload.subtype==='init').length===1
  &&tail.filter(e=>e.source==='worker'&&e.payload.type==='result'&&!e.payload.parent_tool_use_id).length===1;
 return freeze({query_id:root.event_id,query_sequence:String(root.sequence_num),terminal_sequence:String(terminal.sequence_num),sdk_session_id:owner.sdk,sdk_version:owner.version,complete,
  rate_events:tail.filter(e=>e.payload?.type==='rate_limit_event'||e.event_type==='rate_limit_event').length});
}
// Recording/watch headers are structural attribution, not native input/body values.
// Role tuples come from the validated field binding; ordinary recording witness
// and runtime binding objects are deliberately not walked as native actors.
// Format extension (2026-11-03, pre-approved bank/replay format extension): the app-attached browser
// Cowork capture (lib/claude_browser_run_assembly.js; recording source 'local-browser', a local-browser
// browser_chat Cowork watch_link, bank provider claude-cowork-browser) is a local recording of this route.
// Its recording binding is the ordinary turn binding (task/host/session/turn) unless an account_limits
// witness states the worker-query binding, which must then be the whole binding above. Its sanitized
// (value-digests) copy carries the bank's pseudonymous ids instead: the literal binding, values and
// session equality were enforced on the raw copy, and the pseudonymous copy keeps the binding's shape,
// the watch's Cowork identity and one consistent session pseudonym across every header.
const TURN_BINDING=Object.freeze(['task_id','host','session_id','turn_id']);
function localRecording(rec,{subsetId}={}){try{
 const read=(o,k)=>{if(types.isProxy(o))throw Error('proxy');const d=Object.getOwnPropertyDescriptor(o||{},k);if(d&&!Object.hasOwn(d,'value'))throw Error('descriptor');return d?.value;};
 const conditions=read(rec,'served_information_conditions'),inactive=read(conditions,'metadata_consent')===false&&read(conditions,'own_actual_browser_Cowork_watch')===true;
 const slot=subsetId==null?'account_limits':JSON.stringify(['account_limits',subsetId]),map=read(rec,'served_information_field_bindings'),set=read(map,slot);
 const b=copy(set===undefined?read(rec,'served_information_binding'):Array.isArray(set)&&set.length===1?set[0]:null);
 const appAttached=read(rec,'source')==='local-browser'&&read(rec,'provider')==='claude'&&read(rec,'bank_provider')===ROUTE;
 const pseudonymous=appAttached&&read(read(rec,'served_information_capture'),'privacy')==='value-digests';
 const pseudoId=v=>typeof v==='string'&&/^[a-z]{2,6}_[a-f0-9]{12}$/.test(v); // the bank's pseudonym grammar (id_, sess_, turn_ ...)
 const watch=appAttached?copy(read(rec,'watch_link')):null;
 if(appAttached&&(!plain(watch)||watch.kind!=='browser_chat'||watch.provider!=='claude'||watch.surface!=='cowork'||watch.source!=='local-browser'||!cse(watch.conversation_id)))return false;
 if(!b||!token(b.task_id)||b.host!=='local'||!token(b.turn_id))return false;
 if(pseudonymous){if(!exact(b,TURN_BINDING)||![b.task_id,b.session_id,b.turn_id].every(pseudoId))return false;}
 else if(appAttached&&set===undefined){if(!exact(b,TURN_BINDING)||!cse(b.session_id)||b.session_id!==watch.conversation_id)return false;}
 else if(!cse(b.session_id)||!inactive&&!bindingValid(b))return false;
 const groups={
 cse:['native_session_id','nativeSessionId','nativeSessionID','cse_id','cseId','cseID','cascadeId','cascade_id','frontend_session_id','frontendSessionId','frontendSessionID','conversation_id','conversationId','conversationID','conversation_uuid','conversationUuid','conversationUUID','session_id','sessionId','sessionID'],
 sdk:['sdk_session_id','sdkSessionId','sdkSessionID','worker_session_id','workerSessionId','workerSessionID','native_sdk_session_id','nativeSdkSessionId','nativeSDKSessionId','nativeSdkSessionID','nativeSDKSessionID','sessionUUID'],
 query:['query_id','queryId','queryID','query_uuid','queryUuid','queryUUID','native_query_id','nativeQueryId','nativeQueryID','native_query_uuid','nativeQueryUuid','nativeQueryUUID','native_turn_id','current_query_id','currentQueryId','parent_query_id','parentQueryId','user_message_uuid','userMessageUuid','userMessageUUID'],
 actor:['parent_tool_use_id','parentToolUseId','parentToolUseID','parent_tool_id','parentToolId','parent_id','parentId','parentID','parent_task_id','parentTaskId','parent_session_id','parentSessionId','parentSessionID','parent_conversation_id','parentConversationId','parentConversationID','agent_id','agentId','agentID','agent_uuid','agentUuid','agentUUID','native_agent_id','nativeAgentId','nativeAgentID','child_id','childId','childID','child_uuid','childUuid','childUUID','native_child_id','nativeChildId','nativeChildID','subagent_id','subagentId','subagentID','subagent_uuid','subagentUuid','subagentUUID','task_id','taskId','taskID','native_task_id','nativeTaskId','nativeTaskID','tool_use_id','toolUseId','toolUseID','tool_id','toolId','task_tool_use_id','taskToolUseId','native_tool_id','nativeToolId','nativeToolID','native_tool_use_id','nativeToolUseId','nativeToolUseID','request_id','requestId','provider_request_id','providerRequestId','event_id','eventId','eventID','event_uuid','eventUuid','eventUUID','uuid']};
 const plural={cse:['frontend_session_ids','frontendSessionIds','frontendSessionIDs','conversation_ids','conversationIds','native_session_ids','nativeSessionIds','cse_ids','cseIds'],sdk:['session_ids','sessionIds','sdk_session_ids','sdkSessionIds','worker_session_ids','native_sdk_session_ids','nativeSdkSessionIDs'],query:['user_message_uuids','userMessageUuids','userMessageUUIDs','query_ids','queryIds','native_query_ids','nativeQueryIds'],actor:['agent_ids','agentIds','subagent_ids','subagentIds','child_ids','childIds','task_ids','taskIds']};
 const hosts=['host','hostname','remote_host','remoteHost','remoteHostID','source_host','sourceHost','sourceHostID','origin_host','originHost','originHostID','execution_host','executionHost','executionHostID'];
 const hostLists=['hosts','hostnames','remote_hosts','remoteHosts','remoteHostIDs','source_hosts','sourceHosts','sourceHostIDs','origin_hosts','originHosts','originHostIDs','execution_hosts','executionHosts','executionHostIDs'];
 const modes=['execution_mode','executionMode'],sources=['source','execution_source','executionSource','origin_source','originSource','source_kind','sourceKind'];
 const versions=['sdk_version','sdkVersion','claude_code_version','claudeCodeVersion'];
 const falseFlags=['invalid_attribution','invalidAttribution','isReplay','is_replay','replay','isSidechain','isSideChain','is_sidechain','sidechain','is_background_agent','isBackgroundAgent','isControl','source_refused','sourceRefused'];
 const policy=['metadata_consent','metadataConsent','metadata_enabled','metadataEnabled','metadata_optin','metadataOptin'],available=['source_available','sourceAvailable','shouldQuery'];
 const accounts=['account_id','accountId','account_uuid','accountUuid','org_id','orgId','org_uuid','orgUuid','organization_id','organizationId'];
 const epochs={metadata_source_epoch:b.metadata_source_epoch,metadataSourceEpoch:b.metadata_source_epoch,metadata_epoch:b.metadata_source_epoch,metadataEpoch:b.metadata_source_epoch,source_epoch:b.metadata_source_epoch,sourceEpoch:b.metadata_source_epoch,source_key:b.source_key,sourceKey:b.source_key,metadata_source_key:b.source_key,metadataSourceKey:b.source_key,source_read_epoch:b.source_read_epoch,sourceReadEpoch:b.source_read_epoch};
 const containers=['identity','owner','attribution','metadata','context','origin','execution','ownership','actor','source_identity','sourceIdentity','execution_context','executionContext','binding','provenance'];
 const providerKinds=['provider_kind','providerKind'];
 const names=[...new Set([...Object.values(groups).flat(),...Object.values(plural).flat(),...hosts,...hostLists,...modes,...sources,...versions,...falseFlags,...policy,...available,...accounts,...Object.keys(epochs),...containers,...providerKinds,'surface','frontend'])],header={};
 for(const k of names){const d=Object.getOwnPropertyDescriptor(rec,k);if(d){if(!Object.hasOwn(d,'value'))return false;header[k]=d.value;}}
 const expected={cse:pseudonymous?watch.conversation_id:b.session_id,sdk:b.sdk_session_id,query:b.native_query_id,actor:null};
 function check(o,watchRole=false){if(Array.isArray(o))return o.every(v=>check(v,watchRole));if(!plain(o))return true;
  for(const[g,keys]of Object.entries(groups))for(const k of keys)if(Object.hasOwn(o,k)&&(expected[g]===undefined||o[k]!==expected[g]))return false;
  for(const[g,keys]of Object.entries(plural))for(const k of keys)if(Object.hasOwn(o,k)&&(expected[g]===undefined||!Array.isArray(o[k])||!o[k].length||o[k].length>100||o[k].some(v=>v!==expected[g])))return false;
  for(const k of hosts)if(Object.hasOwn(o,k)&&!(k==='hostname'?[null,'','local','claude.ai']:[null,'','local']).includes(o[k]))return false;
  for(const k of hostLists)if(Object.hasOwn(o,k)&&(!Array.isArray(o[k])||!o[k].length||o[k].length>100||o[k].some(v=>!(k==='hostnames'?[null,'','local','claude.ai']:[null,'','local']).includes(v))))return false;
  for(const k of modes)if(Object.hasOwn(o,k)&&!(watchRole?['local','browser']:['browser']).includes(o[k]))return false;
  for(const k of sources)if(Object.hasOwn(o,k)&&!['local','browser','cowork-native-query-limit-metadata',...(appAttached?['local-browser']:[])].includes(o[k]))return false;
  for(const k of versions)if(Object.hasOwn(o,k)&&(b.sdk_version===undefined||o[k]!==b.sdk_version))return false;
  for(const k of falseFlags)if(Object.hasOwn(o,k)&&o[k]!==false)return false;
  for(const k of policy)if(Object.hasOwn(o,k)&&o[k]!==!inactive)return false;
  for(const k of available)if(Object.hasOwn(o,k)&&o[k]!==true)return false;
  for(const k of accounts)if(Object.hasOwn(o,k)&&o[k]!==null)return false;
  for(const[k,v]of Object.entries(epochs))if(Object.hasOwn(o,k)&&(v===undefined||o[k]!==v))return false;
  for(const k of providerKinds)if(Object.hasOwn(o,k)&&!['claude','anthropic','firstParty'].includes(o[k]))return false;
  if(Object.hasOwn(o,'provider')&&!['claude','anthropic','firstParty'].includes(o.provider))return false;
  if(Object.hasOwn(o,'surface')&&o.surface!=='cowork'||Object.hasOwn(o,'frontend')&&o.frontend!==ROUTE)return false;
  return Object.values(o).every(v=>check(v,watchRole));
 }
 if(read(rec,'source')!==(appAttached?'local-browser':'local'))return false;
 if(!check(copy(header)))return false;
 for(const k of ['watch_link','watch_tracking','paused_watch_tracking','completed_watch_tracking']){const w=read(rec,k);if(w!==undefined&&w!==null){const value=copy(w);if(!plain(value)||Object.hasOwn(value,'kind')&&value.kind!=='browser_chat'||!check(value,true))return false;}}
 return true;
}catch{return false;}}

module.exports={MARKER,ROUTE,FIELDS,FACTS,BINDING,copy,freeze,digest,date,contractValid,valueValid,bindingValid,project,nativeValueFromCheckpoint,nativeQueryWindow,localRecording};
