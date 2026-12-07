'use strict';
// Projection only. The existing private validator/tracker owns source authority.
// A dated VM cwd does not prove an attached local Working folder.
const LOCATION_OWNER_GROUPS={"cse":["session_id","sessionId","sessionID","sessionUUID","native_session_id","nativeSessionId","nativeSessionID","cse_id","cseId","cseID","frontend_session_id","frontendSessionId","frontendSessionID","conversation_id","conversationId","conversationID","conversation_uuid","conversationUuid","conversationUUID","cascade_id","cascadeId","parent_session_id","parentSessionId","parentSessionID","parent_conversation_id","parentConversationId","parentConversationID"],"sdk":["sdk_session_id","sdkSessionId","sdkSessionID","native_sdk_session_id","nativeSdkSessionId","nativeSdkSessionID","nativeSDKSessionId"],"query":["query_id","queryId","queryID","query_uuid","queryUuid","queryUUID","native_query_id","nativeQueryId","nativeQueryID","native_query_uuid","nativeQueryUuid","nativeQueryUUID","native_turn_id","current_query_id","currentQueryId","parent_query_id","parentQueryId","user_message_uuid","userMessageUuid","userMessageUUID"],"actor":["agent_id","agentId","agentID","agent_uuid","agentUuid","agentUUID","native_agent_id","nativeAgentId","nativeAgentID","subagent_id","subagentId","subagentID","subagent_uuid","subagentUuid","subagentUUID","child_id","childId","childID","child_uuid","childUuid","childUUID","native_child_id","nativeChildId","nativeChildID","task_id","taskId","native_task_id","nativeTaskId","nativeTaskID","parent_agent_id","parentAgentId","parentAgentID","parent_id","parentId","parentID","parent_task_id","parentTaskId","parent_tool_id","parentToolId","parent_tool_use_id","parentToolUseId","parentToolUseID"],"host":["host","remote_host","remoteHost","remoteHostID","hostname","origin_host","originHost","execution_host","executionHost","source_host","sourceHost"],"source":["source","execution_source","executionSource","origin_source","originSource"],"mode":["execution_mode","executionMode"],"cse_plural":["session_ids","sessionIds","native_session_ids","nativeSessionIds","cse_ids","cseIds","frontend_session_ids","frontendSessionIds","conversation_ids","conversationIds"],"sdk_plural":["sdk_session_ids","sdkSessionIds","native_sdk_session_ids"],"query_plural":["query_ids","queryIds","native_query_ids","nativeQueryIds","user_message_uuids","userMessageUUIDs"],"actor_plural":["agent_ids","agentIds","subagent_ids","subagentIds","child_ids","childIds","task_ids","taskIds"],"false_flags":["isSidechain","isSideChain","is_sidechain","sidechain","isReplay","is_replay","replay","is_background_agent","isBackgroundAgent","isControl","invalidAttribution","invalid_attribution","source_refused","sourceRefused"],"true_flags":["source_available","sourceAvailable","source_enabled","sourceEnabled","metadata_available","metadataAvailable","metadata_enabled","metadataEnabled","metadata_consent","metadataConsent"],"source_kind":["source_kind","sourceKind"],"provider":["provider","provider_kind","providerKind"]};
function locationOwnerNamespace(value,{sid,sdk='',query='',metadata=false,taskId=''}={}){
 const plain=v=>v&&typeof v==='object'&&!Array.isArray(v)&&(Object.getPrototypeOf(v)===Object.prototype||Object.getPrototypeOf(v)===null);
 if(!plain(value))return false;
 let count=0,chars=0;const seen=new Set();
 function visit(v,depth){if(depth>12||++count>1024)return false;if(typeof v==='string'){chars+=v.length;return v.length<=8192&&chars<=65536;}if(v===null||['boolean','number'].includes(typeof v))return typeof v!=='number'||Number.isFinite(v);if(typeof v!=='object'||seen.has(v)||(!Array.isArray(v)&&!plain(v)))return false;seen.add(v);const keys=Reflect.ownKeys(v);if(keys.length>128)return false;
 for(const k of keys){if(typeof k!=='string')return false;const d=Object.getOwnPropertyDescriptor(v,k);if(!d||!Object.hasOwn(d,'value'))return false;const x=d.value,group=Object.keys(LOCATION_OWNER_GROUPS).find(g=>LOCATION_OWNER_GROUPS[g].includes(k));
 if(group==='actor'&&x!==null&&x!==''&&!(metadata&&depth===0&&k==='task_id'&&taskId&&x===taskId))return false;
 if(group==='actor_plural'&&(!Array.isArray(x)||x.length))return false;
 if(group==='host'&&x!==null&&x!==''&&!(metadata&&x==='local'))return false;
 if(group==='source'&&x!=='local'&&!(metadata&&x==='claude-cloud-cowork-native-query-metadata'))return false;
 if(group==='mode'&&x!=='cloud')return false;
 if(group==='source_kind'&&x!=='claude-cowork-native-disk-tree')return false;
 if(group==='provider'&&x!=='claude_cowork')return false;
 if(group==='cse'&&x!==sid)return false;
 if(group==='sdk'&&sdk&&x!==sdk)return false;
 if(group==='query'&&query&&x!==query)return false;
 if(group?.endsWith('_plural')&&!['actor_plural'].includes(group)){const expected=group==='cse_plural'?sid:group==='sdk_plural'?sdk:query;if(!Array.isArray(x)||!x.length||x.length>16||expected&&x.some(q=>q!==expected))return false;}
 if(group==='false_flags'&&x!==false)return false;
 if(group==='true_flags'&&x!==true)return false;
 if(!visit(x,depth+1))return false;
 }return true;}
 return visit(value,0);
}
function safeCloudWatch(watch,metadata=null){
 const sid=watch&&Object.getOwnPropertyDescriptor(watch,'session_id');
 if(!sid||!Object.hasOwn(sid,'value')||!locationOwnerNamespace(watch,{sid:sid.value,sdk:metadata?.sdk_session_id,query:metadata?.query_id}))return false;
 return watch.kind==='ide_agent'&&watch.provider==='claude_cowork'&&watch.surface==='desktop'&&watch.execution_mode==='cloud'&&watch.source==='local'&&/^cse_[A-Za-z0-9]{1,160}$/.test(watch.session_id||'');
}
function safeCloudMetadata(metadata){
 if(!metadata||typeof metadata!=='object')return false;
 const read=k=>{const d=Object.getOwnPropertyDescriptor(metadata,k);return d&&Object.hasOwn(d,'value')?d.value:undefined;};
 return locationOwnerNamespace(metadata,{sid:read('session_id'),sdk:read('sdk_session_id'),query:read('query_id'),metadata:true});
}
function projectCloudCoworkLocation(metadata,watch,taskId,nowMs){
 if(!metadata||!safeCloudMetadata(metadata)||!safeCloudWatch(watch,metadata)||typeof taskId!=='string'||!taskId||!Number.isFinite(nowMs))return null;
 const acquired=Date.parse(metadata.source_observed_at),linked=Date.parse(watch.linked_at),location=metadata.location;
 if(!Number.isFinite(acquired)||acquired>nowMs||!Number.isFinite(linked)||linked>acquired||!Number.isFinite(metadata.lease_expires_at_ms)||metadata.lease_expires_at_ms<=nowMs||metadata.lease_expires_at_ms>acquired+75000||metadata.session_id!==watch.session_id||!location||typeof location.cwd!=='string'||!location.cwd.startsWith('/')||Buffer.byteLength(location.cwd)>4096||/[\x00-\x1f\x7f]/.test(location.cwd)||!/^[A-Za-z0-9_.:-]{1,200}$/.test(location.native_event_id||'')||!/^\d{1,20}$/.test(location.native_sequence||'')||!Number.isFinite(Date.parse(location.stated_at))||Date.parse(location.stated_at)>acquired)return null;
 const native_binding=JSON.stringify([metadata.source,metadata.source_kind,metadata.session_id,metadata.query_id,metadata.sdk_session_id,metadata.source_key,metadata.source_epoch,metadata.source_observed_at,metadata.lease_expires_at_ms,location.cwd,location.stated_at,location.native_event_id,location.native_sequence]);
 return Object.freeze({native_binding,source:metadata.source,source_kind:metadata.source_kind,task_id:taskId,watch_binding:JSON.stringify(watch),session_id:metadata.session_id,query_id:metadata.query_id,sdk_session_id:metadata.sdk_session_id,source_key:metadata.source_key,source_epoch:metadata.source_epoch,source_observed_at:metadata.source_observed_at,lease_expires_at_ms:metadata.lease_expires_at_ms,historical:true,lifecycle_available:false,execution_account_verified:false,location_kind:'historical-cloud-vm',label:'Historical cloud VM',cwd:location.cwd,stated_at:location.stated_at,native_event_id:location.native_event_id,native_sequence:location.native_sequence});
}
function overlayCloudCoworkLocation(task,read){
 const {retained_cloud_cowork_location:ignored,...visible}=task;void ignored;
 let location;try{location=read(task);}catch{location=null;}
 return location?{...visible,retained_cloud_cowork_location:location}:visible;
}
module.exports={safeCloudWatch,projectCloudCoworkLocation,overlayCloudCoworkLocation,safeCloudMetadata,LOCATION_OWNER_GROUPS};
