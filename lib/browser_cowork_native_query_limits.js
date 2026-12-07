'use strict';

// Pure, retained browser Cowork worker statements. Acquisition, consent, source
// leases and current account identity remain the caller's separate authority.
// The record decides, never a build list (owner decision 2026-11-06): the init states a build of the worker-build grammar
// and each window the reader reads passes the record checks (fields, types, the utilization fraction's range, resetsAt's
// unit and window) of lib/cowork_browser_worker_records.js, whose digest each report carries as schema_qualification_sha256.
// A structurally valid cohort whose records fail a check is unset with the check's reason (decideBrowserCoworkNativeQueryLimits).
const RECORDS=require('./cowork_browser_worker_records');
const CAPS = Object.freeze({ events: 512, bytes: 2 * 1024 * 1024, depth: 32, objects: 50000 });
const TOKEN = /^[A-Za-z0-9_.:-]{1,200}$/;
const CSE = /^cse_[A-Za-z0-9]{1,160}$/;
const STATUS = new Set(['allowed', 'allowed_warning', 'rejected']);
const TYPE = new Set(['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet', 'seven_day_overage_included', 'overage']);
const own = (v, k) => Object.hasOwn(v, k);
const object = v => v != null && typeof v === 'object' && !Array.isArray(v);
function stamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value)) return null;
  const year=Number(value.slice(0,4)), month=Number(value.slice(5,7)), day=Number(value.slice(8,10));
  const days=[31,year%4===0&&(year%100!==0||year%400===0)?29:28,31,30,31,30,31,31,30,31,30,31];
  if (month<1||month>12||day<1||day>days[month-1]) return null;
  const fraction=/\.(\d+)/.exec(value)?.[1] || '', base=Date.parse(value.replace(/\.\d+/,''));
  if (!Number.isFinite(base)) return null;
  return { value, nanos: BigInt(base)*1000000n+BigInt(fraction.padEnd(9,'0') || '0') };
}
function canonical(value, budget, depth=0, active=new Set()) {
  if (depth>CAPS.depth || ++budget.objects>CAPS.objects) throw Error('bound');
  if (value && typeof value==='object') {
    if (active.has(value)||![Object.prototype,Array.prototype,null].includes(Object.getPrototypeOf(value))||Object.getOwnPropertySymbols(value).length) throw Error('data');
    active.add(value);const keys=Object.keys(value);if(keys.length>10000||Object.getOwnPropertyNames(value).length!==keys.length+(Array.isArray(value)?1:0))throw Error('keys');
    const get=k=>{const d=Object.getOwnPropertyDescriptor(value,k);if(!d||!Object.hasOwn(d,'value'))throw Error('accessor');return canonical(d.value,budget,depth+1,active);};
    let out;if(Array.isArray(value)){if(keys.length!==value.length)throw Error('sparse');out=keys.map(get);}else out=Object.fromEntries(keys.sort().map(k=>[k,get(k)]));active.delete(value);return out;
  }
  if(typeof value==='string'){budget.bytes=(budget.bytes||0)+Buffer.byteLength(value);if(budget.bytes>CAPS.bytes)throw Error('bytes');}
  if (typeof value==='number'&&!Number.isFinite(value)||!['string','number','boolean'].includes(typeof value)&&value!==null) throw Error('invalid');
  return value;
}
function aliases(value, owner, envelope=false) {
  if (!object(value)) return false;
  const groups=[
    [['native_session_id','nativeSessionId','nativeSessionID','cse_id','cseId','cseID','cascadeId','cascade_id'],owner.cse],
    [['frontend_session_id','frontendSessionId','frontendSessionID','conversation_id','conversationId','conversationID','conversation_uuid','conversationUuid','conversationUUID'],owner.frontend],
    [['session_id','sessionId','sessionID','sessionUUID','sdk_session_id','sdkSessionId','sdkSessionID','worker_session_id','workerSessionId','workerSessionID','native_sdk_session_id','nativeSdkSessionId','nativeSDKSessionId','nativeSdkSessionID'],owner.session],
    [['query_id','queryId','queryID','query_uuid','queryUuid','queryUUID','native_query_id','nativeQueryId','nativeQueryID','native_query_uuid','nativeQueryUuid','nativeQueryUUID','native_turn_id','current_query_id','currentQueryId','parent_query_id','parentQueryId'],owner.query],
    [['user_message_uuid','userMessageUuid','userMessageUUID'],owner.messageQuery||owner.query],
    [['parent_tool_use_id','parentToolUseId','parentToolUseID','parent_tool_id','parentToolId','parent_id','parentId','parentID','parent_task_id','parentTaskId','parent_session_id','parentSessionId','parentSessionID','parent_conversation_id','parentConversationId','parentConversationID'],owner.parent||null],
    [['agent_id','agentId','agentID','agent_uuid','agentUuid','agentUUID','native_agent_id','nativeAgentId','nativeAgentID'],owner.actor||null],
    [['child_id','childId','childID','child_uuid','childUuid','childUUID','native_child_id','nativeChildId','nativeChildID','subagent_id','subagentId','subagentID','subagent_uuid','subagentUuid','subagentUUID','task_id','taskId','taskID','native_task_id','nativeTaskId','nativeTaskID'],owner.task||null],
    [['tool_use_id','toolUseId','toolUseID','tool_id','toolId','task_tool_use_id','taskToolUseId','native_tool_id','nativeToolId','nativeToolID','native_tool_use_id','nativeToolUseId','nativeToolUseID'],owner.tool||null],
    [['request_id','requestId','provider_request_id','providerRequestId'],owner.invocation||null],
    [['event_id','eventId','eventID','event_uuid','eventUuid','eventUUID','uuid'],owner.event||null],
    [['source_epoch','sourceEpoch'],owner.sourceEpoch],
    [['execution_mode','executionMode'],'local'],[['execution_source','executionSource'],'local'],
  ];
  if (!groups.every(([keys,expected])=>keys.every(k=>!own(value,k)||value[k]===expected))) return false;
  if(own(value,'source')&&(envelope?value.source!==owner.source:!['local','browser'].includes(value.source)))return false;
  if(['source_kind','sourceKind','origin_source','originSource'].some(k=>own(value,k)&&!['local','browser','cowork-native-query-limit-metadata'].includes(value[k])))return false;
  if(['claude_code_version','claudeCodeVersion','sdk_version','sdkVersion'].some(k=>own(value,k)&&value[k]!==owner.version))return false;
  if (['host','hostname','remote_host','remoteHost','remoteHostID','execution_host','executionHost','source_host','sourceHost','origin_host','originHost'].some(k=>own(value,k)&&value[k]!=null&&value[k]!==''&&value[k]!=='local')) return false;
  if (['invalid_attribution','invalidAttribution','isReplay','is_replay','replay','isSidechain','isSideChain','is_sidechain','sidechain','is_background_agent','isBackgroundAgent','isControl'].some(k=>own(value,k)&&value[k]!==false)) return false;
  if (own(value,'shouldQuery')&&value.shouldQuery!==true) return false;
  const plural=[
    [['user_message_uuids','userMessageUuids','userMessageUUIDs'],owner.messageQuery||owner.query],
    [['query_ids','queryIds','native_query_ids','nativeQueryIds'],owner.query],
    [['frontend_session_ids','frontendSessionIds','conversation_ids','conversationIds','native_session_ids','nativeSessionIds','cse_ids','cseIds'],owner.cse],
    [['session_ids','sessionIds','sdk_session_ids','sdkSessionIds','worker_session_ids','native_sdk_session_ids'],owner.session],
    [['agent_ids','agentIds','subagent_ids','subagentIds','child_ids','childIds','task_ids','taskIds'],owner.task||null],
  ];
  if(plural.some(([keys,expected])=>keys.some(k=>own(value,k)&&(!Array.isArray(value[k])||!value[k].length||value[k].length>100||value[k].some(v=>v!==expected)))))return false;
  if(['source_available','sourceAvailable','metadata_consent','metadataConsent','metadata_enabled','metadataEnabled'].some(k=>own(value,k)&&value[k]!==true)||['source_refused','sourceRefused'].some(k=>own(value,k)&&value[k]!==false))return false;
  if (['account_id','accountId','account_uuid','accountUuid','org_id','orgId','org_uuid','orgUuid','organization_id','organizationId'].some(k=>own(value,k)&&value[k]!=null)) return false;
  if (['provider','provider_kind','providerKind'].some(k=>own(value,k)&&!['claude','anthropic','firstParty'].includes(value[k]))) return false;
  if (own(value,'surface')&&value.surface!=='cowork') return false;
  return true;
}
function nestedAliases(value, owner, depth=0) {
  if (depth>CAPS.depth) return false;
  if (Array.isArray(value)) return value.every(v=>nestedAliases(v,owner,depth+1));
  if (!object(value)) return true;
  return aliases(value,owner)&&Object.values(value).every(v=>!v||typeof v!=='object'||nestedAliases(v,owner,depth+1));
}
// Known ownership aliases are checked through bounded unknown metadata wrappers,
// not just conventional owner keys. Typed message/result/catalog bodies have
// their own context; raw prose and SDK catalogs are never ownership authority.
function structuralWalk(value,owner,skip=new Set(),envelope=false,depth=0) {
  if(depth>CAPS.depth)return false;
  if(Array.isArray(value))return value.every(v=>structuralWalk(v,owner,new Set(),false,depth+1));
  if(!object(value))return true;
  if(!aliases(value,owner,envelope))return false;
  return Object.entries(value).every(([k,v])=>skip.has(k)||!v||typeof v!=='object'||structuralWalk(v,owner,new Set(),false,depth+1));
}
function authority(row,owner) {
  const p=row.payload;
  const invocation=['assistant','control_request','control_response'].includes(p.type)?p.request_id||p.response?.request_id||null:null;
  const contextual={...owner,invocation,event:row.event_id};
  if(!structuralWalk(row,contextual,new Set(['payload']),true)||!structuralWalk(p,contextual,new Set([
    ...(['user','assistant'].includes(p.type)?['message']:[]),
    ...(p.type==='user'?['tool_use_result']:[]),
    ...(p.type==='assistant'?['wire_tool_inputs']:[]),
    // These native opaque diagnostic/catalog values are not metadata owner frames.
    ...(p.type==='system'&&p.subtype==='init'?['plugins','mcp_servers','startup_timing']:[]),
    ...(['env_manager_log','active_goal','autocompact_state'].includes(p.type)?['data','value']:[])])))return false;
  if(own(p,'created_at')&&p.created_at!==row.created_at)return false;
  if(object(p.message)){
    if(!structuralWalk(p.message,contextual,new Set(['content'])))return false;
    for(const block of Array.isArray(p.message.content)?p.message.content:[]){
      if(!object(block))return false;
      const blockOwner={...contextual,tool:block.type==='tool_use'?block.id:block.type==='tool_result'?block.tool_use_id:contextual.tool};
      if(!structuralWalk(block,blockOwner,new Set(['input','content','text','thinking'])))return false;
      // Tool body data is opaque. Only stated native structural owners/resume
      // selectors at the actual input frame constrain this quota cohort.
      if(object(block.input)&&(!aliases(block.input,blockOwner)||['owner','identity','attribution','metadata','context','execution'].some(k=>own(block.input,k)&&!structuralWalk(block.input[k],blockOwner))))return false;
    }
  }
  if(object(p.tool_use_result)&&(p.type!=='user'||!own(p.tool_use_result,'agentId'))&&!structuralWalk(p.tool_use_result,contextual,new Set(['content','prompt'])))return false;
  return true;
}
// A bound page's root AskUserQuestion may carry its tool identity on the two
// control rows. Only a closed call/request/answer/result chain can own it.
function rootQuestionControls(span, init, owner) {
  const blocks = span.flatMap(record => {
    const content = record.row.payload.message?.content;
    return Array.isArray(content) ? content.filter(object).map(block => ({ record, block })) : [];
  });
  const questionCalls = blocks.filter(({ record, block }) =>
    record.row.source === 'worker' && record.row.payload.type === 'assistant' &&
    record.row.payload.parent_tool_use_id === null && block.type === 'tool_use' && block.name === 'AskUserQuestion');
  const requests = span.filter(({ row }) => row.payload.type === 'control_request' && row.payload.request?.subtype === 'can_use_tool');
  const answers = span.filter(({ row }) => row.payload.type === 'control_response' && row.payload.response?.response?.tool_name === 'AskUserQuestion');
  if (!questionCalls.length && !answers.length && !requests.some(({ row }) => row.payload.request.tool_name === 'AskUserQuestion'))
    return new Map();
  if (questionCalls.length !== 1 || requests.length !== 1 || answers.length !== 1) return null;

  const [{ record: call, block }] = questionCalls;
  const [ask] = requests, [answer] = answers;
  const callPayload = call.row.payload, req = ask.row.payload, res = answer.row.payload.response;
  const tool = block.id, request = req.request_id;
  if (typeof tool !== 'string' || !TOKEN.test(tool) || typeof request !== 'string' || !TOKEN.test(request)
    || call.seq <= init.seq || callPayload.session_id !== owner.session || callPayload.user_message_uuid !== owner.query
    || !Array.isArray(callPayload.user_message_uuids) || callPayload.user_message_uuids.length !== 1
    || callPayload.user_message_uuids[0] !== owner.query
    || blocks.filter(({ block }) => block.type === 'tool_use' && block.id === tool).length !== 1
    || ask.row.source !== 'worker' || ask.seq <= call.seq || req.parent_tool_use_id != null
    || req.request.tool_name !== 'AskUserQuestion'
    || req.request.tool_use_id !== tool || req.request.requires_user_interaction !== true
    || answer.row.source !== 'client' || answer.seq <= ask.seq || answer.row.payload.parent_tool_use_id != null
    || res.subtype !== 'success'
    || res.request_id !== request || res.response.toolUseID !== tool || res.response.behavior !== 'allow') return null;

  const usesRequest = ({ row: { payload: p } }) =>
    (p.type === 'control_request' && p.request_id === request) || (p.type === 'control_response' && p.response?.request_id === request);
  if (span.filter(usesRequest).length !== 2) return null;
  const results = blocks.filter(({ block }) => block.type === 'tool_result' && block.tool_use_id === tool);
  if (results.length !== 1) return null;
  const [{ record: result, block: resultBlock }] = results;
  const resultPayload = result.row.payload;
  if (result.seq <= answer.seq || result.row.source !== 'worker' || resultPayload.type !== 'user'
    || resultPayload.session_id !== owner.session || resultPayload.parent_tool_use_id !== null
    || (own(resultBlock,'is_error') && resultBlock.is_error !== false)
    || (own(resultPayload,'is_error') && resultPayload.is_error !== false)) return null;
  return new Map([[ask.row.event_id, tool], [answer.row.event_id, tool]]);
}

// Child rows are contextual members of the same SDK query cohort. They never
// supply quota, lifecycle, usage or metadata. A typed birth joins only a prior
// own Agent call; child messages join that tool and its own initial USER UUID.
// This root-worker quota does not use any child prompt/result prose as authority.
function ownQuotaCohort(span, owner, questionControls) {
  const calls=new Map(),tasks=new Map(),byTool=new Map();
  for (const {row,seq,clock} of span) {
    const p=row.payload,rootOwner={...owner,event:row.event_id,source:row.source,session:row.source==='client'?owner.frontend:owner.session};
    if (row.source==='worker'&&own(p,'session_id')&&p.session_id!==owner.session) return false;
    if (p.type==='rate_limit_event') {
      if (!authority(row,rootOwner)) return false;
      continue; // The separately validated root-only rate anchor is authoritative.
    }
    const taskRow=p.type==='system'&&['task_started','task_updated','task_progress','task_notification'].includes(p.subtype);
    if (taskRow) {
      if (row.source!=='worker'||!TOKEN.test(p.task_id||'')||p.session_id!==owner.session) return false;
      let task=tasks.get(p.task_id);
      if (p.subtype==='task_started') {
        const call=calls.get(p.tool_use_id);
        if (task||!call||byTool.has(p.tool_use_id)||p.task_type!=='local_agent'||p.spawn_depth!==1
          ||typeof p.is_backgrounded!=='boolean'||seq<=call.seq||clock.nanos<call.clock.nanos) return false;
        task={id:p.task_id,tool:p.tool_use_id,seq,clock,user:null};
        tasks.set(task.id,task);byTool.set(task.tool,task);
      }
      if (!task||seq<task.seq||clock.nanos<task.clock.nanos
        ||!authority(row,{...rootOwner,task:task.id,tool:task.tool,actor:task.id})) return false;
      continue;
    }
    if (p.parent_tool_use_id) {
      const task=byTool.get(p.parent_tool_use_id);
      if (row.source!=='worker'||!task||p.session_id!==owner.session||seq<=task.seq||clock.nanos<task.clock.nanos) return false;
      const initial=p.type==='user'&&!task.user;
      if (initial) {
        const content=p.message?.content,initialText=typeof content==='string'||Array.isArray(content)&&content.length===1&&content[0]?.type==='text';
        if (!initialText||!TOKEN.test(p.uuid||'')) return false;
        task.user={id:p.uuid,seq};
      }
      if (!task.user) return false;
      const messageQuery=p.user_message_uuid||owner.query;
      if (messageQuery!==owner.query&&(messageQuery!==task.user.id||seq<=task.user.seq&&!initial)) return false;
      const childOwner={...rootOwner,parent:task.tool,task:task.id,actor:task.id,tool:null,messageQuery};
      if (!authority(row,childOwner)||p.message&&!aliases(p.message,childOwner)) return false;
      continue;
    }
    const questionTool = questionControls?.get(row.event_id);
    if (!authority(row,questionTool ? {...rootOwner,tool:questionTool} : rootOwner)) return false;
    if (row.source==='worker'&&p.type==='assistant') {
      for (const block of Array.isArray(p.message?.content)?p.message.content:[]) {
        if (block.type!=='tool_use'||block.name!=='Agent') continue;
        const input=block.input;
        if (!TOKEN.test(block.id||'')||calls.has(block.id)||!object(input)||['resume','resumeId','resume_id','agentId','agent_id','childId','child_id'].some(k=>own(input,k))
          ||!aliases(p.message,rootOwner)||!aliases(block,rootOwner)||!aliases(input,rootOwner)) return false;
        if (p.wire_tool_inputs&&own(p.wire_tool_inputs,block.id)
          &&JSON.stringify(canonical(p.wire_tool_inputs[block.id],{objects:0}))!==JSON.stringify(canonical(input,{objects:0}))) return false;
        calls.set(block.id,{seq,clock});
      }
    }
    // Native hand-back actor identity may occur inside a tool result, with the
    // envelope still in the root lane. Check it against the admitted typed birth.
    if (row.source==='worker'&&p.type==='user'&&object(p.tool_use_result)&&own(p.tool_use_result,'agentId')) {
      const blocks=Array.isArray(p.message?.content)?p.message.content:[],results=blocks.filter(b=>b.type==='tool_result'&&byTool.has(b.tool_use_id));
      if (results.length!==1) return false;
      const task=byTool.get(results[0].tool_use_id),resultOwner={...rootOwner,task:task.id,actor:task.id,tool:task.tool};
      if (p.tool_use_result.agentId!==task.id
        ||!structuralWalk(p.tool_use_result,{...resultOwner,invocation:null,event:row.event_id},new Set(['content','prompt']))||!structuralWalk(results[0],{...resultOwner,invocation:null,event:row.event_id},new Set(['content']))) return false;
    }
  }
  return true;
}

// Post-result catalog traffic does not change the dated quota statement. Only
// these typed metadata rows in the same complete source/query cohort may follow
// its result. Request IDs join catalog responses, never a gate or user answer.
function postResultMetadata(tail,owner,prior=[]) {
  const requests=new Map(),responses=new Set(),priorRequests=new Set(prior.filter(v=>v.row.payload.type==='control_request').map(v=>v.row.payload.request_id));
  for(const {row,seq,clock} of tail){
    const p=row.payload,context={...owner,source:row.source,session:row.source==='client'?owner.frontend:owner.session};
    if(!authority(row,context))return false;
    if(p.type==='prompt_suggestion'){
      if(row.source!=='worker'||p.session_id!==owner.session)return false;
      continue;
    }
    if(p.type==='control_request'){
      if(row.source!=='client'||!object(p.request)||p.request.subtype!=='mcp_set_servers'||!TOKEN.test(p.request_id||'')||requests.has(p.request_id)||priorRequests.has(p.request_id))return false;
      requests.set(p.request_id,{seq,clock});continue;
    }
    if(p.type==='control_response'){
      const request=requests.get(p.response?.request_id);
      if(row.source!=='worker'||!object(p.response)||p.response.subtype!=='success'||!request||responses.has(p.response.request_id)
        ||seq<=request.seq||clock.nanos<request.clock.nanos||!object(p.response.response))return false;
      responses.add(p.response.request_id);continue;
    }
    return false;
  }
  return true;
}

function reset(value) {
  if (!Number.isSafeInteger(value)||value<=0) return null;
  const date=new Date(value*1000);return Number.isFinite(date.getTime())?date.toISOString():null;
}
// { report } for a served report, { unset: reason } for a cohort whose own records fail a record check (the init's build
// form, a window's fields, types, range or units), null for any other refusal (structure, ownership, order, bounds).
// options.chatBinding: the records are a /chat page's read of the session its chat is bound to (merged transport; the page
// `url` is that chat's own), so the query the page sent naming no session is the session's own (RECORDS.queryLimitRootOwnerProblem).
function decideBrowserCoworkNativeQueryLimits(records, options={}) {
  const unset=reason=>Object.freeze({report:null,unset:reason});
  try {
    options=canonical(options,{objects:0});
    const {sessionId:cse,expectedQueryId:query,sourceEpoch,observedAtMs,complete,url}=options;const frontend=cse;
    const binding=Object.hasOwn(options,'chatBinding')?RECORDS.cleanChatBinding(options.chatBinding):null,bound=!!binding&&binding.session_id===cse;
    if (Object.hasOwn(options,'chatBinding')&&!bound) return null;
    if (url!==(bound?'https://claude.ai/chat/'+binding.chat_id:'https://claude.ai/cowork/'+cse)||!CSE.test(cse||'')||!TOKEN.test(query||'')||!TOKEN.test(sourceEpoch||'')
      || complete!==true||!Number.isSafeInteger(observedAtMs)||observedAtMs<0||!Array.isArray(records)||!records.length||records.length>CAPS.events) return null;
    const snapshot=canonical(records,{objects:0}),serialized=JSON.stringify(snapshot);
    const version=snapshot.find(row=>row?.source==='worker'&&row?.payload?.type==='system'&&row.payload.subtype==='init')?.payload.claude_code_version;
    const buildProblem=RECORDS.workerBuildProblem(version);
    const optionOwner={cse,frontend,session:cse,query,source:'local',sourceEpoch,version};
    if (!structuralWalk(options,optionOwner)) return null;
    if (Buffer.byteLength(serialized)>CAPS.bytes) return null;
    const rows=[],ids=new Map(),seqs=new Map();let previous=null;
    for (const row of snapshot) {
      if (!object(row)||!object(row.payload)||!TOKEN.test(row.event_id||'')||!/^\d{1,20}$/.test(String(row.sequence_num))
        || !['client','worker'].includes(row.source)||row.payload.uuid!==row.event_id||typeof row.payload.type!=='string') return null;
      const seq=BigInt(row.sequence_num),clock=stamp(row.created_at);if (!clock||clock.nanos>BigInt(observedAtMs)*1000000n) return null;
      const fingerprint=JSON.stringify(canonical({...row,sequence_num:seq.toString()},{objects:0}));
      if (ids.has(row.event_id)&&ids.get(row.event_id)!==seq.toString() || seqs.has(seq.toString())&&seqs.get(seq.toString())!==fingerprint) return null;
      if (seqs.has(seq.toString())) continue;
      if (previous&&(seq!==previous.seq+1n||clock.nanos<previous.clock.nanos)) return null;
      ids.set(row.event_id,seq.toString());seqs.set(seq.toString(),fingerprint);rows.push({row,seq,clock});previous={seq,clock};
    }
    const anchor=rows[0],a=anchor?.row;
    if (a?.source!=='client'||a.payload.type!=='user'||a.payload.uuid!==query||RECORDS.queryLimitRootOwnerProblem(a,{sessionId:frontend,bound})
      ||!['desktop_app','web_claude_ai'].includes(a.payload.client_platform)
      || !authority(a,{cse,frontend,session:frontend,query,source:'client',sourceEpoch,version})) return null;
    if (rows.some(({row},i)=>i&&row.source==='client'&&row.payload.type==='user'||row.payload.type==='queued_notification')) return null;
    const endings=rows.filter(({row})=>row.source==='worker'&&row.payload.type==='result'&&!row.payload.parent_tool_use_id);
    if (endings.length!==1) return null;
    const terminal=endings[0],sdk=terminal.row.payload.session_id;
    if (!TOKEN.test(sdk||'')||sdk===cse||terminal.row.payload.user_message_uuid!==query) return null;
    const owner={cse,frontend,session:sdk,query,source:'worker',sourceEpoch,version};
    if (!authority(terminal.row,owner)) return null;
    const span=rows.filter(v=>v.seq<=terminal.seq),inits=span.filter(({row})=>row.source==='worker'&&row.payload.type==='system'&&row.payload.subtype==='init');
    if (inits.length!==1) return null;
    const init=inits[0];
    if (!authority(init.row,owner)||init.row.payload.session_id!==sdk||init.row.payload.claude_code_version!==version
      || init.row.payload.apiKeySource!=='none'||['bedrock','vertex','api_key','apiKey'].some(k=>init.row.payload[k]===true)) return null;
    // A pre-init handoff can name the retiring SDK. A bound chat can instead
    // name its workspace when the opening query and worker epoch match its init.
    // Neither handoff supplies quota or child ownership.
    for (const v of span.filter(v=>v.seq>anchor.seq&&v.seq<init.seq)) {
      const p=v.row.payload,handoff=p.type==='system'&&p.subtype==='turn_handoff_available';
      if (!['env_manager_log','control_request','control_response','active_goal','autocompact_state'].includes(p.type)&&!handoff) return null;
      if (handoff) {
        if (v.row.source!=='worker'||typeof p.session_id!=='string'||!TOKEN.test(p.session_id)
          ||p.v!==1||p.no_query_first!==true||p.staged_files!==true||!Number.isSafeInteger(p.worker_epoch)||p.worker_epoch<0) return null;
        if (p.session_id.startsWith('cse_')) {
          const { worker_epoch, user_message_uuids } = init.row.payload;
          if (!bound||p.session_id!==cse||worker_epoch!==p.worker_epoch
            ||!Array.isArray(user_message_uuids)||user_message_uuids.length!==1||user_message_uuids[0]!==query) return null;
        }
      }
      if (!authority(v.row,{...owner,source:v.row.source,session:handoff?p.session_id:v.row.source==='client'?cse:sdk})) return null;
    }
    const questionControls = bound ? rootQuestionControls(span, init, owner) : undefined;
    if (questionControls === null
      || !ownQuotaCohort([anchor,...span.filter(v=>v.seq>=init.seq)],owner,questionControls)
      ||!postResultMetadata(rows.filter(v=>v.seq>terminal.seq),owner,span)) return null;
    const rates=span.filter(({row})=>row.payload.type==='rate_limit_event');
    if (!rates.length) return null;
    // The structure holds; the records themselves decide the rest, and an unread one states why.
    if (buildProblem) return unset(buildProblem);
    let report=null,problem=null;
    for (const rate of rates) {
      const {row,seq,clock}=rate,info=row.payload.rate_limit_info;
      if (row.source!=='worker'||row.payload.session_id!==sdk||!authority(row,owner)||seq<=init.seq||seq>=terminal.seq
        || clock.nanos<init.clock.nanos||clock.nanos>terminal.clock.nanos||!object(info)||!nestedAliases(info,owner)
        || !STATUS.has(info.status)||own(info,'overageStatus')&&!STATUS.has(info.overageStatus)
        || ['isUsingOverage','overageInUse','rateLimitGraceActive'].some(k=>own(info,k)&&typeof info[k]!=='boolean')
        || own(info,'utilization')&&(typeof info.utilization!=='number'||!Number.isFinite(info.utilization)||info.utilization<0)
        || own(info,'overageResetsAt')&&!reset(info.overageResetsAt)||own(info,'rateLimitType')&&!TYPE.has(info.rateLimitType)
        || own(info,'resetsAt')&&!reset(info.resetsAt)||!object(info.unifiedWindows)) return null;
      const limits=[],statedAtMs=Number(clock.nanos/1000000n);
      for (const [kind,minutes] of Object.entries(RECORDS.QUOTA_WINDOWS)) {
        if (!own(info.unifiedWindows,kind)) continue;
        const value=info.unifiedWindows[kind],checked=RECORDS.quotaWindowProblem(kind,value,statedAtMs);
        if (checked) { problem=problem||`rate event ${row.event_id}: ${checked}`; continue; }
        const resetISO=reset(value.resetsAt);if (!resetISO) return null;
        limits.push(Object.freeze({native_kind:kind,window_minutes:minutes,native_utilization:value.utilization,
          used_percent:value.utilization*100,native_resets_at_seconds:value.resetsAt,resets_at:resetISO,
          native_event_id:row.event_id,native_sequence:seq.toString(),stated_at:row.created_at}));
      }
      // A later observation with no supported windows does not inherit an older
      // observation. Absent native windows remain absent, never zero/unlimited.
      report=limits.length?Object.freeze({source:'browser-cowork-native-query-limits',scope:'retained-browser-cowork-worker-query',historical:true,
        label:'Historical native Cowork worker quota',semantics:'dated-native-worker-unified-window-report',execution_account_verified:false,
        current_account_limits:false,history_only:true,lifecycle_available:false,native_session_id:cse,frontend_session_id:frontend,query_id:query,
        native_client_platform:a.payload.client_platform,sdk_session_id:sdk,sdk_version:version,schema_qualification_sha256:RECORDS.QUOTA_RECORD_CHECK_SHA256,source_epoch:sourceEpoch,
        native_event_id:row.event_id,native_sequence:seq.toString(),stated_at:row.created_at,native_status:info.status,
        query_event_id:anchor.row.event_id,query_sequence:anchor.seq.toString(),query_stated_at:anchor.row.created_at,
        init_event_id:init.row.event_id,init_sequence:init.seq.toString(),init_stated_at:init.row.created_at,terminal_event_id:terminal.row.event_id,
        terminal_sequence:terminal.seq.toString(),terminal_stated_at:terminal.row.created_at,limits:Object.freeze(limits)}):null;
    }
    // A window a record check refuses unsets the whole dated report, with its reason, never a partial one.
    if (problem) return unset(problem);
    return report?Object.freeze({report,unset:null}):null;
  } catch { return null; }
}
function projectBrowserCoworkNativeQueryLimits(records, options={}) {
  return decideBrowserCoworkNativeQueryLimits(records,options)?.report||null;
}
module.exports={projectBrowserCoworkNativeQueryLimits,decideBrowserCoworkNativeQueryLimits,BROWSER_COWORK_NATIVE_LIMITS_CAPS:CAPS};
