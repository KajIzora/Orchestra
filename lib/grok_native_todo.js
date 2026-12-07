'use strict';

// Observed native CLI ACP plan is emitted directly after the successful native
// Todo tool result. plan.json/symbol availability is not source admission.
const crypto = require('node:crypto');
const { GROK_TURN_START_CLOCK_TOLERANCE_MS } = require('./grok_session_tracker');
const SOURCE = 'grok-native-acp-plan';
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;
const MAX_ITEMS = 500, MAX_RECORD_BYTES = 256 * 1024;
const STATUSES = ['pending', 'in_progress', 'completed'];
const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const clock = value => Number.isSafeInteger(value) && value > 0 ? value : null;
function own(record, scope) {
  return [record, record?.params].every(obj => !obj || typeof obj !== 'object'
    || ['sessionId','session_id'].every(key => !Object.hasOwn(obj,key) || obj[key] === scope.sessionId)
      && (!Object.hasOwn(obj,'source') || obj.source === scope.source)
      && ['host','remote_host'].every(key => !Object.hasOwn(obj,key) || obj[key] === (scope.sourceHost || '')));
}
function seq(meta, sid) {
  if (typeof meta?.eventId !== 'string' || !meta.eventId.startsWith(sid+'-')) return null;
  const n=meta.eventId.slice(sid.length+1);
  return /^(?:0|[1-9]\d{0,19})$/.test(n) && BigInt(n)<=0xffffffffffffffffn ? BigInt(n) : null;
}
function entries(items, withIds=false) {
  if (!Array.isArray(items) || items.length>MAX_ITEMS) return null;
  const seen=new Set(),out=[];
  for (const item of items) {
    if (!item || typeof item.content!=='string' || !item.content.trim() || Buffer.byteLength(item.content)>4000
      || !STATUSES.includes(item.status) || withIds && (!ID.test(item.id||'') || seen.has(item.id))
      || !withIds && (typeof item.priority!=='string' || !item.priority || item.priority.length>40)) return null;
    if (withIds)seen.add(item.id);
    out.push({...(withIds?{id:item.id}:{}),content:item.content,status:item.status,
      ...(item.priority!==undefined?{priority:item.priority}:{})});
  }
  return out;
}
// merge:true may PATCH items by id (1.0.62 sends {id,status} without content): the native result restates the full
// merged state, so every stated field must match it and an omitted field is taken from that restated state.
function patches(items) {
  if (!Array.isArray(items) || items.length>MAX_ITEMS) return null;
  const seen=new Set(),out=[];
  for (const item of items) {
    if (!item || !ID.test(item.id||'') || seen.has(item.id)) return null;
    const content=Object.hasOwn(item,'content'),status=Object.hasOwn(item,'status');
    if (!content && !status || content && (typeof item.content!=='string' || !item.content.trim() || Buffer.byteLength(item.content)>4000)
      || status && !STATUSES.includes(item.status)) return null;
    seen.add(item.id);
    out.push({id:item.id,...(content?{content:item.content}:{}),...(status?{status:item.status}:{})});
  }
  return out;
}
function successfulOutput(update, tool) {
  const result=update.rawOutput;
  if (update.status!=='completed' || result?.type!=='Todo' || !result.TodosUpdated || result.error || result.is_error) return null;
  const full=entries(result.TodosUpdated.todos),state=result.TodosUpdated.state?.todos;
  if (!full || !state || typeof state!=='object' || Array.isArray(state) || Object.keys(state).length>MAX_ITEMS) return null;
  const items=entries(Object.entries(state).map(([id,item])=>({...item,id})),true);
  if (!items || JSON.stringify(items.map(({id,...item})=>item))!==JSON.stringify(full)) return null;
  for (const input of tool.input) {
    const item=items.find(row=>row.id===input.id);
    if (!item || Object.hasOwn(input,'content') && item.content!==input.content
      || Object.hasOwn(input,'status') && item.status!==input.status) return null;
  }
  if (!tool.merge && (items.length!==tool.input.length || items.some(item=>!tool.input.some(input=>input.id===item.id)))) return null;
  return {full,items};
}

/** Incremental pure collector; native events supply independent exact tool outcomes. */
function collectGrokNativeTodo(records, state, scope, eventRecords=[]) {
  if (!state || !scope || !ID.test(scope.sessionId||'') || !['local','ssh'].includes(scope.source)
    || scope.source==='ssh' && (typeof scope.sourceHost!=='string' || !scope.sourceHost)
    || scope.source==='local' && scope.sourceHost || typeof scope.sourceKey!=='string' || !scope.sourceKey
    || !Number.isSafeInteger(scope.generationNumber) || scope.generationNumber<0
    || clock(scope.generationStartMs)==null) return {events:[],invalid:true};
  const key=JSON.stringify([scope.sessionId,scope.source,scope.sourceHost||'',scope.sourceKey,scope.generationNumber,scope.generationStartMs]);
  if (state.key!==key)Object.assign(state,{key,userSequence:null,userMs:null,tools:new Map(),successes:new Map(),identities:new Map(),lastSequence:null,lastSuccess:null,pendingPlans:[],poison:false});
  for (const record of Array.isArray(eventRecords)?eventRecords:[]) {
    if (!own(record,scope) || record.type!=='tool_completed' || !ID.test(record.tool_call_id||''))continue;
    const at=Date.parse(record.ts||'');
    if (!Number.isFinite(at) || at<scope.generationStartMs || Number.isFinite(scope.generationEndMs) && at>scope.generationEndMs+2)continue;
    const prior=state.successes.get(record.tool_call_id),value={at,name:record.tool_name,ok:record.outcome==='success'};
    if (prior && JSON.stringify(prior)!==JSON.stringify(value))state.poison=true;
    state.successes.set(record.tool_call_id,value);
    while(state.successes.size>128)state.successes.delete(state.successes.keys().next().value);
  }
  const emitted=[];
  for (const record of Array.isArray(records)?records:[]) {
    if (!own(record,scope) || record.method!=='session/update' || record.params?.sessionId!==scope.sessionId)continue;
    if (Buffer.byteLength(JSON.stringify(record))>MAX_RECORD_BYTES){state.poison=true;continue;}
    const update=record.params.update,meta=record.params._meta,sequence=seq(meta,scope.sessionId),at=clock(meta?.agentTimestampMs);
    if (!update || sequence==null || at==null)continue;
    const identity=hash(record),prior=state.identities.get(String(sequence));
    if (prior){if(prior!==identity)state.poison=true;continue;}
    if (state.lastSequence!=null && sequence<=state.lastSequence){state.poison=true;continue;}
    state.identities.set(String(sequence),identity);state.lastSequence=sequence;
    while(state.identities.size>512)state.identities.delete(state.identities.keys().next().value);
    if (update.sessionUpdate==='user_message_chunk') {
      const index=update._meta?.promptIndex;
      if (index>scope.generationNumber){state.poison=true;continue;}
      if (index===scope.generationNumber && at>=scope.generationStartMs-2){state.userSequence=sequence;state.userMs=at;}
      continue;
    }
    if (state.poison || state.userSequence==null || sequence<=state.userSequence || at<state.userMs)continue;
    const prompt=meta.promptId,start=clock(meta.turnStartMs);
    // 1.0.62 stamps turnStartMs up to tens of ms before turn_started; the prompt-index user chunk
    // and the eventId sequence above anchor the generation (shared writer-order tolerance).
    if (!ID.test(prompt||'') || start==null || start<scope.generationStartMs-GROK_TURN_START_CLOCK_TOLERANCE_MS || at<start
      || Number.isFinite(scope.generationEndMs) && at>scope.generationEndMs+2)continue;
    if (['tool_call','tool_call_update'].includes(update.sessionUpdate)) {
      const id=update.toolCallId;
      if (!ID.test(id||'') || meta.updateParams?.toolCallId!==id)continue;
      const descriptor=update._meta?.['x.ai/tool'];let tool=state.tools.get(id);
      if (update.sessionUpdate==='tool_call') {
        if (descriptor?.version!==1 || descriptor.name!=='todo_write' || descriptor.kind!=='plan'
          || descriptor.namespace!=='grok_build' || descriptor.read_only!==false || update.title!=='todo_write'
          || typeof update.rawInput?.merge!=='boolean')continue;
        const input=update.rawInput.merge?patches(update.rawInput.todos):entries(update.rawInput.todos,true);if(!input)continue;
        if(tool){state.poison=true;continue;}
        tool={id,prompt,start,at,input,merge:update.rawInput.merge};state.tools.set(id,tool);
        while(state.tools.size>128)state.tools.delete(state.tools.keys().next().value);
      }
      if(!tool || tool.prompt!==prompt || tool.start!==start || at<tool.at)continue;
      if (['failed','cancelled'].includes(update.status)){state.lastSuccess=null;continue;}
      if (update.status!=='completed')continue;
      const output=successfulOutput(update,tool);
      if (!output) {state.lastSuccess=null;continue;}
      state.lastSuccess={tool,output,sequence,metaAt:at};
    } else if(update.sessionUpdate==='plan') {
      const success=state.lastSuccess,plan=entries(update.entries);
      if (!success || sequence!==success.sequence+1n || prompt!==success.tool.prompt || start!==success.tool.start
        || at<success.metaAt || !plan || meta.updateParams?.planSteps!==plan.length
        || JSON.stringify(plan)!==JSON.stringify(success.output.full))continue;
      state.pendingPlans.push({success,plan,at,eventId:meta.eventId,userSequence:state.userSequence});
      while(state.pendingPlans.length>128)state.pendingPlans.shift();
      state.lastSuccess=null;
    }
  }
  // Independent events and updates are flushed separately. Hold an exact ACP
  // result/plan until its exact tool outcome arrives, without inventing success.
  for(const candidate of [...state.pendingPlans]) {
      const {success,plan,at}=candidate,completed=state.successes.get(success.tool.id);
      if (!completed)continue;
      state.pendingPlans.splice(state.pendingPlans.indexOf(candidate),1);
      if (!completed.ok || completed.name!=='todo_write' || Math.abs(completed.at-success.metaAt)>2
        || at<completed.at-2){state.poison=true;continue;}
      const active=plan.find(item=>item.status==='in_progress');
      emitted.push({kind:'todo',total:plan.length,done:plan.filter(item=>item.status==='completed').length,
        ...(active?{active:active.content.replace(/\s+/g,' ').trim().slice(0,200)}:{}),abs_ms:at,
        native_todo_source:SOURCE,native_todo_query_id:`${scope.sessionId}:${scope.generationNumber}:${scope.generationStartMs}`,
        native_todo_cid:scope.sessionId,native_todo_writer_tool_id:success.tool.id,
        native_todo_content_sha256:hash(success.output.items),native_todo_stated_at:new Date(at).toISOString(),
        native_todo_user_event_id:`${scope.sessionId}-${candidate.userSequence}`,native_todo_plan_event_id:candidate.eventId,
        native_todo_source_key:scope.sourceKey,...(scope.source==='ssh'?{native_todo_execution_host:scope.sourceHost}:{})});
  }
  return {events:state.poison?[]:emitted,invalid:state.poison};
}

module.exports={SOURCE,MAX_ITEMS,MAX_RECORD_BYTES,collectGrokNativeTodo};
