'use strict';

// Pure, historical reports. This module neither admits lifecycle nor grants a
// source lease. The caller owns native acquisition, body consent and publication.
// The records decide, never the build (owner decision 2026-11-06; until Chat Watch 0.9.35 these reports were read on SDK
// 2.1.284 inits only, held there because newer builds' task_progress adds optional members such as run_id, subagent_type
// and summary): the reader reads the members it needs and ignores unknown extra members, the init states a build of the
// worker-build grammar (each report records it as sdk_version), and a bound /chat page's send naming no session at all is
// the session's own query (the joins' rule, lib/cowork_content_feed.js), with no other owner statement than its own.
const { cleanCoworkChildProgressSource, cleanCoworkAgentFinalIdentity, projectCoworkAgentFinalSource, cleanCoworkProgressRootIdentity,
  projectCoworkProgressRootIdentity, COWORK_WORKER_BUILD, CONTENT_CAPS } = require('../extensions/chat-watch/code-watch-signals');
const { reduceCodeBrowserBackgroundTasks } = require('./claude_code_browser_background_tasks');
const CAPS = Object.freeze({ events: 5000, reports: 128, description: 2000, prompt: 8000, clockSkewMs: 2000 });
const ID = /^[A-Za-z0-9_.:-]{1,200}$/;
const SEQUENCE = /^\d{1,20}$/;
const sequence = value => SEQUENCE.test(String(value ?? '')) && BigInt(String(value)) <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
const freeze = value => { if (value && typeof value === 'object') { for (const v of Object.values(value)) freeze(v); Object.freeze(value); } return value; };

function cleanCoworkBrowserChildProgress(record, event) {
  return cleanCoworkChildProgressSource(record?.cowork_native_child_progress_source || record, event);
}

const HISTORY_SESSION_KEYS=['session_id','sessionId','native_session_id','nativeSessionId','cse_id','cseId','frontend_session_id','frontendSessionId','conversation_id','conversationId','conversation_uuid','conversationUuid','conversationUUID'];
const HISTORY_QUERY_KEYS=['query_id','queryId','native_query_id','nativeQueryId','native_turn_id','user_message_uuid','userMessageUuid','current_query_id','currentQueryId','parent_query_id','parentQueryId','query_uuid','queryUuid'];
const HISTORY_SDK_KEYS=['sdk_session_id','sdkSessionId','worker_session_id','workerSessionId','native_sdk_session_id'];
const HISTORY_ACTOR_KEYS=['agent_id','agentId','subagent_id','subagentId','child_id','childId','task_id','taskId','native_agent_id','nativeAgentId','native_child_id','nativeChildId','agent_uuid','agentUuid','subagent_uuid','subagentUuid','child_uuid','childUuid','tool_use_id','toolUseId','toolUseID','tool_id','toolId','task_tool_use_id','taskToolUseId','parent_tool_use_id','parentToolUseId','parentToolUseID','parent_id','parentId'];
const HISTORY_CONTAINERS=['identity','owner','attribution','metadata','context','origin','execution','ownership','actor','source_identity','sourceIdentity','execution_context','executionContext'];
function historyOwner(history,sdk) {
  if (!history || !/^cse_[A-Za-z0-9]{1,160}$/.test(history.session_id || '') || typeof history.native_turn_id!=='string'||!ID.test(history.native_turn_id)
    || history.source_available!==true || history.content_optin!==true || history.native_turn_kind==='notification' || history.source_gap || history.invalid_attribution)return false;
  let valid=true;const seen=new Set();
  function scan(o,depth=0,nested=false){
    if(!o||typeof o!=='object'||Array.isArray(o)||depth>3||seen.has(o)){valid=false;return;}
    seen.add(o);if(seen.size>80){valid=false;return;}
    for(const key of Object.keys(o)){const d=Object.getOwnPropertyDescriptor(o,key);if(d.get||d.set){valid=false;return;}}
    for(const keys of [HISTORY_SESSION_KEYS,HISTORY_QUERY_KEYS])for(const key of keys)if(Object.hasOwn(o,key)&&o[key]!== (keys===HISTORY_SESSION_KEYS?history.session_id:history.native_turn_id))valid=false;
    if(sdk!==undefined)for(const key of HISTORY_SDK_KEYS)if(Object.hasOwn(o,key)&&o[key]!==sdk)valid=false;
    if(Object.hasOwn(o,'user_message_uuids')&&(!Array.isArray(o.user_message_uuids)||!o.user_message_uuids.length||o.user_message_uuids.length>512||o.user_message_uuids.some(v=>v!==history.native_turn_id)))valid=false;
    for(const key of ['host','execution_host','executionHost','source_host','sourceHost'])if(Object.hasOwn(o,key)&&![null,'','local'].includes(o[key]))valid=false;
    for(const key of ['remote_host','remoteHost'])if(Object.hasOwn(o,key)&&![null,''].includes(o[key]))valid=false;
    if(Object.hasOwn(o,'hostname')&&o.hostname!=='claude.ai')valid=false;
    if(Object.hasOwn(o,'source')&&!['local','browser'].includes(o.source))valid=false;
    for(const key of ['execution_mode','executionMode','source_kind','sourceKind','origin_source','originSource'])if(Object.hasOwn(o,key)&&o[key]!=='browser')valid=false;
    for(const key of ['execution_source','executionSource'])if(Object.hasOwn(o,key)&&o[key]!== (history.source||'local'))valid=false;
    for(const key of HISTORY_ACTOR_KEYS)if(Object.hasOwn(o,key)&&o[key]!==null)valid=false;
    for(const key of ['invalid_attribution','is_error','isReplay','is_replay','replay','isSidechain','isSideChain','is_sidechain','sidechain','is_background_agent','isBackgroundAgent'])if(Object.hasOwn(o,key)&&o[key]!==false)valid=false;
    for(const key of ['resume','resume_id','resumeId'])if(Object.hasOwn(o,key))valid=false;
    for(const key of ['claude_code_version','claudeCodeVersion','sdk_version','sdkVersion'])if(Object.hasOwn(o,key)&&(typeof o[key]!=='string'||!COWORK_WORKER_BUILD.test(o[key])))valid=false;
    for(const key of ['account_id','accountId','account_uuid','accountUuid','org_id','orgId','org_uuid','orgUuid','organization_id','organizationId'])if(Object.hasOwn(o,key)&&o[key]!==null)valid=false;
    for(const key of HISTORY_CONTAINERS)if(Object.hasOwn(o,key))scan(o[key],depth+1,true);
    if(nested)for(const[key,v]of Object.entries(o))if(!HISTORY_CONTAINERS.includes(key)&&key!=='user_message_uuids'&&v&&typeof v==='object')scan(v,depth+1,true);
  }
  scan(history);return valid;
}
// The client USER creates the current root query. Its primary CSE/UUID are
// necessary but cannot waive a contradictory current source/owner statement.
function rootUserOwner(event,history,sdk) {
  if(event?.source!=='client'||event.payload?.type!=='user'||event.event_id!==history.native_turn_id)return false;
  // A send naming no session at all (a bound /chat page) carries no root identity: its own projection states no owner,
  // and one stating another owner is refused there. Its remaining statements are scanned below as any root's are.
  const sessionless=!Object.hasOwn(event.payload,'session_id')&&!Object.hasOwn(event,'cowork_native_progress_root_identity');
  if(sessionless){const {cowork_native_progress_root_identity:_,...bare}=event;if(projectCoworkProgressRootIdentity(bare)!==null)return false;}
  else{
    const original=cleanCoworkProgressRootIdentity(event.cowork_native_progress_root_identity,event);
    if(!original||original.refused||original.conversation!==history.session_id||original.query!==history.native_turn_id
      ||original.aliases.some(a=>a[0]==='sdk'&&a[2]!==sdk))return false;
  }
  const seen=new Set();let valid=true;
  function scan(o,depth=0,nested=false,envelope=false) {
    if(!o||typeof o!=='object'||Array.isArray(o)||depth>3||seen.has(o)||seen.size>=80){valid=false;return;}
    seen.add(o);const keys=Object.getOwnPropertyNames(o);
    if(keys.length>256||keys.some(k=>{const d=Object.getOwnPropertyDescriptor(o,k);return d.get||d.set;})){valid=false;return;}
    for(const group of [HISTORY_SESSION_KEYS,HISTORY_QUERY_KEYS,HISTORY_SDK_KEYS])for(const key of group)
      if(Object.hasOwn(o,key)&&o[key]!== (group===HISTORY_SESSION_KEYS?history.session_id:group===HISTORY_QUERY_KEYS?history.native_turn_id:sdk))valid=false;
    for(const key of ['uuid','event_id','eventId','event_uuid','eventUuid'])if(Object.hasOwn(o,key)&&o[key]!==history.native_turn_id)valid=false;
    if(Object.hasOwn(o,'user_message_uuids')&&(!Array.isArray(o.user_message_uuids)||!o.user_message_uuids.length||o.user_message_uuids.length>512||o.user_message_uuids.some(q=>q!==history.native_turn_id)))valid=false;
    for(const key of HISTORY_ACTOR_KEYS)if(Object.hasOwn(o,key)&&o[key]!==null)valid=false;
    for(const key of ['host','execution_host','executionHost','source_host','sourceHost'])if(Object.hasOwn(o,key)&&![null,'','local'].includes(o[key]))valid=false;
    for(const key of ['remote_host','remoteHost'])if(Object.hasOwn(o,key)&&![null,''].includes(o[key]))valid=false;
    if(Object.hasOwn(o,'hostname')&&o.hostname!=='claude.ai')valid=false;
    if(Object.hasOwn(o,'source')&&(envelope?o.source!=='client':!['local','browser'].includes(o.source)))valid=false;
    for(const key of ['execution_mode','executionMode','source_kind','sourceKind','origin_source','originSource'])if(Object.hasOwn(o,key)&&o[key]!=='browser')valid=false;
    for(const key of ['execution_source','executionSource'])if(Object.hasOwn(o,key)&&o[key]!==(history.source||'local'))valid=false;
    for(const key of ['invalid_attribution','invalidAttribution','is_error','isReplay','is_replay','replay','isSidechain','isSideChain','is_sidechain','sidechain','is_background_agent','isBackgroundAgent'])if(Object.hasOwn(o,key)&&o[key]!==false)valid=false;
    for(const key of ['resume','resume_id','resumeId'])if(Object.hasOwn(o,key))valid=false;
    for(const key of ['claude_code_version','claudeCodeVersion','sdk_version','sdkVersion'])if(Object.hasOwn(o,key)&&(typeof o[key]!=='string'||!COWORK_WORKER_BUILD.test(o[key])))valid=false;
    for(const key of ['account_id','accountId','account_uuid','accountUuid','org_id','orgId','org_uuid','orgUuid','organization_id','organizationId'])if(Object.hasOwn(o,key)&&o[key]!==null)valid=false;
    for(const key of keys)if(key==='payload'||key==='message'||HISTORY_CONTAINERS.includes(key)||nested&&key!=='user_message_uuids'&&o[key]&&typeof o[key]==='object')scan(o[key],depth+1,key!=='payload'&&key!=='message',false);
  }
  scan(event,0,false,true);return valid;
}
// The saved proof authenticates omitted source values, not contradictory fields
// added later to a mutable structural envelope. Fill only actually absent body
// fields from the matching proof, then use the original raw-owner validator.
function currentGraphSource(event,source,kind){
  const p={...event.payload},candidate={...event,payload:p};
  const fill=(object,values)=>{for(const[k,v]of Object.entries(values))if(!Object.hasOwn(object,k))object[k]=v;};
  if(kind==='init')fill(p,{claude_code_version:source.version});
  if(kind==='start')fill(p,{task_type:'local_agent',spawn_depth:1,is_backgrounded:false,subagent_type:'general-purpose',prompt:source.prompt});
  if(kind==='call'||kind==='child_user'){
    if(!p.message||typeof p.message!=='object'||Array.isArray(p.message)||!Array.isArray(p.message.content)
      ||(kind==='call'?p.message.content.length!==1:p.message.content.length>1))return null;
    const block=p.message.content.length?{...p.message.content[0]}:{type:'text',text:source.prompt};p.message={...p.message,content:[block]};
    if(kind==='call'){
      if(Object.hasOwn(block,'input')&&(!block.input||typeof block.input!=='object'||Array.isArray(block.input)))return null;
      block.input={...(block.input||{})};
      if (source.agent_type_omitted === true) {
        // The consented proof is the matching native and wire call. Restore only
        // members the structural projection dropped, without supplying a child type.
        const foreground = { prompt: source.prompt, run_in_background: false };
        fill(block.input, foreground);
        fill(p, { wire_tool_inputs: { [block.id]: foreground } });
      } else fill(block.input, { subagent_type: 'general-purpose', prompt: source.prompt });
    }else{fill(block,{text:source.prompt});fill(p,{subagent_type:'general-purpose'});}
  }
  return projectCoworkAgentFinalSource(candidate, { browserRoute: true, coworkNotificationReport: source.agent_type_omitted === true });
}

function projectCoworkBrowserChildProgress(history, { observedAtMs } = {}) {
  try {
    if (!historyOwner(history) || !Number.isSafeInteger(observedAtMs) || observedAtMs <= 0
      || !Array.isArray(history.events) || !history.events.length || history.events.length > CAPS.events
      || !history.content || typeof history.content !== 'object' || Array.isArray(history.content)
      || JSON.stringify(history.content).length > CONTENT_CAPS.budget) return Object.freeze([]);
    const events = history.events, byID = new Map(), bySequence = new Map(), groups = new Map();
    let prior = -1;
    for (const event of events) {
      const n = sequence(event?.sequence_num), at = Date.parse(event?.created_at);
      if (n === null || n <= prior || !ID.test(event.event_id || '') || byID.has(event.event_id)
        || !Number.isFinite(at) || at > observedAtMs + CAPS.clockSkewMs) return Object.freeze([]);
      prior = n; byID.set(event.event_id,event); bySequence.set(n,event);
      const source = history.content[event.event_id]?.cowork_agent_final_source;
      if (source && !source.refused) {
        const key = `${source.kind}:${source.kind === 'init' ? source.sdk : source.tool}`;
        if (!groups.has(key)) groups.set(key,[]); groups.get(key).push({event,source});
      }
    }
    const qn = sequence(history.native_turn_sequence), query = byID.get(history.native_turn_id);
    if (qn === null || query !== bySequence.get(qn) || query.source !== 'client' || query.payload?.type !== 'user'
      || query.payload.uuid !== query.event_id || Object.hasOwn(query.payload, 'session_id') && query.payload.session_id !== history.session_id
      || query.payload.parent_tool_use_id != null || query.payload.invalid_attribution || query.payload.shouldQuery === false) return Object.freeze([]);
    const native = reduceCodeBrowserBackgroundTasks(events, { conversationId: history.session_id,
      parentState: history.native_state, sourceAvailable: true, historyLimit: CAPS.events, sessionlessQueries: true });
    if (native.source_gap || native.current_query !== history.native_turn_id) return Object.freeze([]);
    const tasks = new Map();
    for (const task of native.task_generations || []) if (task.task_type === 'local_agent' && task.query_id === history.native_turn_id
      && task.parent_id === null && task.generation === 1 && task.is_backgrounded === false && task.tool_name === 'Agent'
      && task.state !== 'unknown') {
      if (tasks.has(task.task_id)) return Object.freeze([]); tasks.set(task.task_id,task);
    }
    function owns(item, kind, task) {
      const e = item?.event, s = item?.source, p = e?.payload;
      const sourceIdentity=cleanCoworkAgentFinalIdentity(s), structuralIdentity=cleanCoworkAgentFinalIdentity(e?.cowork_agent_final_identity);
      if (!s || s.kind !== kind || e.source !== 'worker' || p?.invalid_attribution || p?.uuid !== e.event_id
        || p.session_id !== task.session_id || s.sdk !== task.session_id || s.event_id !== e.event_id
        || s.sequence !== String(e.sequence_num) || s.stated_at !== e.created_at
        || !sourceIdentity || sourceIdentity.refused || !structuralIdentity || structuralIdentity.refused
        || JSON.stringify(sourceIdentity) !== JSON.stringify(structuralIdentity)) return false;
      const expected = {sdk:task.session_id,query:history.native_turn_id,conversation:history.session_id,event:e.event_id,
        tool:kind==='init'?null:task.tool_id,agent:['start','child_user'].includes(kind)?task.task_id:null,parent:kind==='child_user'?task.tool_id:null};
      const current=currentGraphSource(e,s,kind);
      return current&&!current.refused&&current.kind===kind
        &&current.event_id===s.event_id&&current.sequence===s.sequence&&current.stated_at===s.stated_at
        &&current.sdk===s.sdk&&current.tool===s.tool&&current.agent===s.agent
        &&(kind==='init'?current.version===s.version:current.prompt===s.prompt)
        &&current.agent_type_omitted===s.agent_type_omitted
        &&current.aliases.every(([group,value])=>value===expected[group])
        &&s.aliases.every(([group,value]) => value === expected[group]);
    }
    function one(kind, task) {
      const a = (groups.get(`${kind}:${task.tool_id}`) || []).filter(x => sequence(x.event.sequence_num) > qn);
      return a.length === 1 && owns(a[0],kind,task) ? a[0] : null;
    }
    const reports = [];
    for (const event of events) {
      const record = history.content[event.event_id];
      if (!record?.cowork_native_child_progress_source) continue;
      const s = cleanCoworkBrowserChildProgress(record,event), task = s && tasks.get(s.agent);
      if (!s || !task || s.sdk !== task.session_id || s.tool !== task.tool_id || !historyOwner(history,task.session_id) || !rootUserOwner(query,history,task.session_id)) continue;
      const expected = {sdk:task.session_id,query:history.native_turn_id,conversation:history.session_id,event:event.event_id,
        tool:task.tool_id,agent:task.task_id,parent:null};
      if (s.aliases.some(([group,value]) => value !== expected[group])) continue;
      const call = one('call',task), start = one('start',task), user = one('child_user',task);
      if (!call || !start || !user || start.source.agent !== task.task_id || sequence(start.event.sequence_num) !== task.started_sequence
        || call.event.payload.parent_tool_use_id != null || user.event.payload.parent_tool_use_id !== task.tool_id) continue;
      const cn=sequence(call.event.sequence_num), sn=sequence(start.event.sequence_num), un=sequence(user.event.sequence_num), pn=sequence(s.sequence);
      if (!(qn < cn && cn < sn && sn < un && un < pn) || task.terminal_sequence !== null && pn >= task.terminal_sequence) continue;
      const init = (groups.get(`init:${task.session_id}`) || []).filter(x => sequence(x.event.sequence_num) > qn && sequence(x.event.sequence_num) < cn).at(-1);
      if (!init || !owns(init,'init',task) || !COWORK_WORKER_BUILD.test(init.source.version || '')) continue;
      // A build the progress or its joins state is their own session's (the init's); another one is a contradiction.
      if ([s, call.source, start.source, user.source].some(x => Object.hasOwn(x, 'version') && x.version !== init.source.version)) continue;
      const clocks = [query,init.event,call.event,start.event,user.event,event].map(e=>Date.parse(e.created_at));
      if (clocks.some((at,i)=>i>0&&at<clocks[i-1])) continue;
      let continuous=true; for(let n=qn;n<=pn;n++)if(!bySequence.has(n)){continuous=false;break;}
      if (!continuous || typeof call.source.prompt !== 'string' || !call.source.prompt.trim()
        || call.source.prompt.length > CAPS.prompt || start.source.prompt !== call.source.prompt || user.source.prompt !== call.source.prompt) continue;
      const blocks = call.event.payload.message?.content;
      if (!Array.isArray(blocks) || blocks.length !== 1 || blocks[0].type !== 'tool_use'
        || blocks[0].name !== 'Agent' || blocks[0].id !== task.tool_id) continue;
      reports.push(freeze({ description:s.description, label:'Historical native task progress',
        source:'native-sdk-system-task-progress', semantics:'historical-native-task-progress-description',
        native_session_id:history.session_id, query_id:history.native_turn_id, sdk_session_id:task.session_id, sdk_version:init.source.version,
        native_task_id:task.task_id, tool_id:task.tool_id, started_sequence:String(task.started_sequence),
        progress_event_id:event.event_id, progress_sequence:s.sequence, stated_at:s.stated_at,
        description_sha256:s.description_sha256, lifecycle_available:false }));
      if(reports.length>CAPS.reports)return Object.freeze([]);
    }
    return Object.freeze(reports);
  } catch { return Object.freeze([]); }
}

module.exports = { CAPS, cleanCoworkBrowserChildProgress, projectCoworkBrowserChildProgress };
