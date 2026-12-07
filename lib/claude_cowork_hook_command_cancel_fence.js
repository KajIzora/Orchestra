'use strict';

// Pure implementation candidate. The caller must independently join this SDK,
// hosted conversation and account owner. Receipts are caller provenance, not an
// IO attestation. An unseen/unflushed newer turn cannot be ruled out here.
const {createHash}=require('node:crypto');
const {types,isDeepStrictEqual}=require('node:util');
const {projectClaudeCoworkHookCacheRecord}=require('./claude_cowork_hook_cache_fence');
const UUID=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i,HASH=/^[a-f0-9]{64}$/,ID=/^[A-Za-z0-9_.:-]{1,200}$/;
const SCOPE='latest_observed_sdk_tool';
const sha=v=>createHash('sha256').update(v).digest('hex');
const fail=reason=>{throw Error(reason);};
const positive=n=>Number.isSafeInteger(n)&&n>0;
const sequence=n=>typeof n==='string'&&/^[1-9][0-9]{0,19}$/.test(n);
const matches=(pattern,value)=>typeof value==='string'&&pattern.test(value);
function exact(v,keys){return v&&typeof v==='object'&&!Array.isArray(v)&&!types.isProxy(v)
 && [Object.prototype,null].includes(Object.getPrototypeOf(v))&&Reflect.ownKeys(v).length===keys.length
 && keys.every(k=>{const d=Object.getOwnPropertyDescriptor(v,k);return d&&Object.hasOwn(d,'value')&&d.enumerable;});}
const childFields=['agent_id','agentId','subagent_id','subagentId','parent_tool_use_id','parent_agent_id','parent_task_id'];
const hasChild=v=>childFields.some(k=>v?.[k]!=null&&v[k]!=='');

function projectClaudeCoworkCommandCacheRecord(input){
 if(!input||typeof input!=='object'||types.isProxy(input)
  ||!exact(input,['record','conversation_id','cache_owner_sha256','observation',...(Object.hasOwn(input,'session_id')?['session_id']:[])])
  ||!matches(UUID,input.conversation_id)||!matches(HASH,input.cache_owner_sha256))fail('native_binding_invalid');
 // The existing projection validates inert bounded data and the complete Hub
 // selected graph before any raw field is read here. No raw field is returned.
 const base=projectClaudeCoworkHookCacheRecord(input),record=structuredClone(input.record);
 const messages=base.messages.map((m,i)=>{
  const source=record.tree.messages[i];
  const calls=m.calls.map(c=>{const raw=source.content.find(b=>b.type==='tool_use'&&b.id===c.tool_use_id);
   const command=raw.name==='Bash'&&typeof raw.input.command==='string'&&Buffer.byteLength(raw.input.command)<=65536?raw.input.command:null;
   return {tool_use_id:c.tool_use_id,tool_name:c.tool_name,command_sha256:command===null?null:sha(command),
    unsupported:hasChild(source)||hasChild(raw)||hasChild(raw.input)||raw.input.run_in_background!=null&&raw.input.run_in_background!==false};});
  return {...m,calls,unsupported:hasChild(source)||['background_tasks','session_crons'].some(k=>
   source[k]!=null&&(!Array.isArray(source[k])||source[k].length>0))};
 });
 return {...base,messages,record_projection_sha256:sha(JSON.stringify({humans:base.humans,messages}))};
}

// Closed, body-free input for production replay. Hashes attest to the trusted
// projector's output; they are not a substitute for the IO reader's provenance.
function copyClaudeCoworkCommandProjection(value) {
 let nodes=0;
 function inert(v,depth=0){
  if(++nodes>50000||depth>16||types.isProxy(v))fail('command_projection_bound');
  if(v===null||typeof v==='boolean'||typeof v==='number'&&Number.isFinite(v))return v;
  if(typeof v==='string'){if(v.length>1000)fail('command_projection_bound');return v;}
  if(!v||typeof v!=='object'||!Array.isArray(v)&&![Object.prototype,null].includes(Object.getPrototypeOf(v)))fail('command_projection_data');
  const ds=Object.getOwnPropertyDescriptors(v);
  if(Reflect.ownKeys(v).some(k=>typeof k!=='string')||Object.values(ds).some(d=>!Object.hasOwn(d,'value')))fail('command_projection_data');
  if(Array.isArray(v)){if(v.length>2048||Reflect.ownKeys(v).length!==v.length+1
   ||Array.from({length:v.length},(_,i)=>ds[i]).some(d=>!d||!d.enumerable))fail('command_projection_bound');return Array.from({length:v.length},(_,i)=>inert(ds[i]?.value,depth+1));}
  return Object.fromEntries(Object.entries(ds).map(([k,d])=>[k,inert(d.value,depth+1)]));
 }
 const p=inert(value);
 if(Buffer.byteLength(JSON.stringify(p))>65536||!exact(p,['conversation_id','cache_owner_sha256','latest_human_id','humans','messages','record_projection_sha256','observation'])
  ||!matches(UUID,p.conversation_id)||!matches(HASH,p.cache_owner_sha256)||!matches(UUID,p.latest_human_id)
  ||!Array.isArray(p.humans)||!Array.isArray(p.messages)||!p.messages.length||p.messages.length>256
  ||!exact(p.observation,['read_started_at_ms','read_completed_at_ms','native_entry_sequence','native_value_sha256','cache_epoch_sha256']))fail('command_projection_schema');
 const o=p.observation;
 if(!positive(o.read_started_at_ms)||!positive(o.read_completed_at_ms)||o.read_completed_at_ms<o.read_started_at_ms
  ||!sequence(o.native_entry_sequence)||!matches(HASH,o.native_value_sha256)||!matches(HASH,o.cache_epoch_sha256))fail('command_projection_observation');
 const messages=new Map(),tools=new Map(),children=new Set(),results=new Set(),humans=[];
 for(const m of p.messages){
  if(!exact(m,['message_id','parent_message_id','root_id','sender','stop_reason','calls','results','unsupported'])
   ||!matches(UUID,m.message_id)||messages.has(m.message_id)||!matches(UUID,m.parent_message_id)||!matches(UUID,m.root_id)
   ||!['human','assistant'].includes(m.sender)||!['other','end_turn','user_canceled'].includes(m.stop_reason)
   ||!Array.isArray(m.calls)||!Array.isArray(m.results)||m.calls.length>256||m.results.length>256||typeof m.unsupported!=='boolean'
   ||children.has(m.parent_message_id)||messages.size&&!messages.has(m.parent_message_id)
   ||!messages.size&&!['00000000-0000-0000-0000-000000000000','00000000-0000-4000-8000-000000000000'].includes(m.parent_message_id)
   ||m.root_id!==(m.sender==='human'?m.message_id:messages.get(m.parent_message_id)?.root_id)
   ||m.sender==='human'&&(m.calls.length||m.results.length))fail('command_projection_graph');
  for(const c of m.calls){if(!exact(c,['tool_use_id','tool_name','command_sha256','unsupported'])||!matches(ID,c.tool_use_id)||!matches(ID,c.tool_name)
    ||tools.has(c.tool_use_id)||c.command_sha256!==null&&!matches(HASH,c.command_sha256)||typeof c.unsupported!=='boolean')fail('command_projection_call');
   tools.set(c.tool_use_id,{root:m.root_id,name:c.tool_name,message:m.message_id});}
  for(const r of m.results){const c=tools.get(r.tool_use_id);
   if(!exact(r,['tool_use_id','tool_name','cancelled','is_error'])||!c||c.root!==m.root_id||c.name!==r.tool_name
    ||results.has(r.tool_use_id)||typeof r.cancelled!=='boolean'||typeof r.is_error!=='boolean')fail('command_projection_result');
   let ancestor=m;while(ancestor&&ancestor.message_id!==c.message)ancestor=messages.get(ancestor.parent_message_id);
   if(!ancestor)fail('command_projection_result');results.add(r.tool_use_id);}
  if(m.sender==='human')humans.push(m.message_id);
  messages.set(m.message_id,m);children.add(m.parent_message_id);
 }
 if(humans.at(-1)!==p.latest_human_id||p.humans.length!==humans.length||p.humans.some((h,i)=>!exact(h,['message_id','prompt_sha256'])
  ||h.message_id!==humans[i]||h.prompt_sha256!==null&&!matches(HASH,h.prompt_sha256))
  ||p.record_projection_sha256!==sha(JSON.stringify({humans:p.humans,messages:p.messages})))fail('command_projection_integrity');
 return p;
}

function createClaudeCoworkCommandCancelFence(binding,{maxReadMs=2000,maxBaselineAgeMs=75000}={}){
 if(!exact(binding,['session_id','conversation_id','cache_owner_sha256'])||!matches(UUID,binding.session_id)
  ||!matches(UUID,binding.conversation_id)||!matches(HASH,binding.cache_owner_sha256))fail('command_fence_binding_invalid');
 if(!positive(maxReadMs)||maxReadMs>60000||!positive(maxBaselineAgeMs)||maxBaselineAgeMs>300000)fail('command_fence_options_invalid');
 const b={...binding};let current=null,armed=null,baseline=null,lastRead=null,retired=false,emitted=false,lastSequence=null,lastAt=0;
 const result=(reason,extra={})=>({state_candidate:'unknown',reason,scope:SCOPE,currentness_claim:false,
  ...(current?{session_id:b.session_id,prompt_id:current.prompt_id,source_epoch:current.source_epoch,prompt_sequence:current.sequence}:{}),
  ...(armed?{sdk_tool_use_id:armed.tool_use_id,tool_command_sha256:armed.tool_command_sha256}:{}),...extra});
 const invalidate=(reason='source_lost')=>{baseline=null;lastRead=null;retired=true;return result(reason);};
 function knownSubmit(v){
  if(!exact(v,['session_id','prompt_id','source_epoch','sequence','at_ms'])||v.session_id!==b.session_id||!matches(UUID,v.prompt_id)
   ||!matches(HASH,v.source_epoch)||!sequence(v.sequence)||!positive(v.at_ms))return invalidate('submit_identity_invalid');
  if(lastSequence&&BigInt(v.sequence)<=BigInt(lastSequence))return current&&isDeepStrictEqual(v,current)
   ?result('duplicate_submit'):invalidate('submit_not_newer');
  if(v.at_ms<lastAt)return invalidate('sdk_clock_regressed');
  current={...v};armed=null;baseline=null;lastRead=null;retired=false;emitted=false;lastSequence=v.sequence;lastAt=v.at_ms;
  return result('tool_pre_required');
 }
 function armPre(v){
  if(!current||retired)return result(retired?'source_lost':'submit_not_observed');
  if(!exact(v,['session_id','prompt_id','source_epoch','sequence','at_ms','tool_name','tool_use_id','tool_command_sha256','run_in_background'])
   ||v.session_id!==b.session_id||v.prompt_id!==current.prompt_id||v.source_epoch!==current.source_epoch
   ||v.tool_name!=='Bash'||!matches(ID,v.tool_use_id)||!matches(HASH,v.tool_command_sha256)||v.run_in_background!==false
   ||!sequence(v.sequence)||!positive(v.at_ms))return invalidate('single_foreground_bash_required');
  if(armed&&isDeepStrictEqual(v,armed))return result('duplicate_pre');
  if(BigInt(v.sequence)<=BigInt(lastSequence)||v.at_ms<lastAt)return invalidate('sdk_order_regressed');
  if(armed)return invalidate('multiple_known_calls');
  armed={...v};lastSequence=v.sequence;lastAt=v.at_ms;return result('fresh_baseline_required');
 }
 function join(p){
  const matches=p.messages.flatMap(m=>m.calls.filter(c=>c.command_sha256===armed.tool_command_sha256).map(c=>({message:m,call:c})));
  if(matches.length>1)return {error:'native_command_ambiguous'};
  if(!matches.length)return {missing:true};
  const {message,call}=matches[0];
  if(message.root_id!==p.latest_human_id)return {error:'native_command_not_latest_human'};
  const turn=p.messages.filter(m=>m.root_id===p.latest_human_id),calls=turn.flatMap(m=>m.calls);
  if(calls.length!==1||call.tool_name!=='Bash'||call.unsupported||turn.some(m=>m.unsupported))return {error:'native_turn_not_single_foreground_bash'};
  return {message,call,human_id:p.latest_human_id,turn};
 }
 function read(input,asBaseline,projected=false){
  if(!current||!armed||retired)return result(retired?'source_lost':!current?'submit_not_observed':'tool_pre_required');
  let p,o;
  try{
   if(projected){if(!exact(input,['projection']))fail('native_read_input_invalid');p=copyClaudeCoworkCommandProjection(input.projection);
    if(p.conversation_id!==b.conversation_id||p.cache_owner_sha256!==b.cache_owner_sha256)fail('native_owner_changed');
   }else{if(!exact(input,['record','observation']))fail('native_read_input_invalid');
    p=projectClaudeCoworkCommandCacheRecord({...input,conversation_id:b.conversation_id,cache_owner_sha256:b.cache_owner_sha256});}
   o=p.observation;
   if(o.read_started_at_ms<armed.at_ms)fail('read_predates_observed_pre');
   if(o.read_completed_at_ms-o.read_started_at_ms>maxReadMs)fail('native_read_too_slow');
   if(lastRead&&(o.cache_epoch_sha256!==lastRead.cache_epoch_sha256||o.read_started_at_ms<lastRead.read_completed_at_ms
    ||BigInt(o.native_entry_sequence)<BigInt(lastRead.native_entry_sequence)))fail('native_read_epoch_or_sequence_regressed');
   if(lastRead&&o.native_entry_sequence===lastRead.native_entry_sequence
    &&(o.native_value_sha256!==lastRead.native_value_sha256||p.record_projection_sha256!==lastRead.record_projection_sha256))fail('native_entry_sequence_conflict');
  }catch(e){return invalidate(/^[a-z_]+$/.test(e.message)?e.message:'native_record_invalid');}
  lastRead={...o,record_projection_sha256:p.record_projection_sha256};
  const own=join(p);if(own.error)return invalidate(own.error);
  if(!own.missing&&own.turn.some(m=>m.results.some(r=>r.is_error)))return invalidate('native_tool_refused_or_failed');
  if(asBaseline){
   if(emitted)return result('cancellation_already_consumed');
   if(!own.missing&&own.turn.some(m=>m.stop_reason==='user_canceled'||m.results.some(r=>r.cancelled)))return invalidate('cancellation_already_in_baseline');
   baseline={projection:p,own:own.missing?null:own,sequence:armed.sequence};
   return result('baseline_captured',{native_call_present:!own.missing,baseline_projection_sha256:p.record_projection_sha256});
  }
  if(!baseline||baseline.sequence!==armed.sequence)return result('fresh_baseline_required');
  if(o.read_completed_at_ms-baseline.projection.observation.read_completed_at_ms>maxBaselineAgeMs)return invalidate('baseline_window_expired');
  for(const old of baseline.projection.messages){
   const now=p.messages.find(m=>m.message_id===old.message_id);
   if(!now||old.sender!==now.sender||old.parent_message_id!==now.parent_message_id||old.root_id!==now.root_id)return invalidate('native_message_identity_changed');
   for(const call of old.calls){const next=p.messages.flatMap(m=>m.calls).find(c=>c.tool_use_id===call.tool_use_id);
    if(!next||!isDeepStrictEqual(next,call))return invalidate('native_invocation_changed');}
  }
  for(const old of baseline.projection.humans){const now=p.humans.find(h=>h.message_id===old.message_id);
   if(!now||old.prompt_sha256!==now.prompt_sha256)return invalidate('native_human_identity_changed');}
  if(own.missing)return result('native_command_not_flushed');
  if(!baseline.own&&(baseline.projection.humans.some(h=>h.message_id===own.human_id)
   ||baseline.projection.messages.some(m=>m.calls.some(c=>c.tool_use_id===own.call.tool_use_id))))return invalidate('native_call_not_new_after_unflushed_baseline');
  if(baseline.own&&(baseline.own.human_id!==own.human_id||baseline.own.call.tool_use_id!==own.call.tool_use_id))return invalidate('native_call_identity_changed');
  const tail=own.turn.at(-1),cancelled=own.turn.flatMap(m=>m.results.filter(r=>r.cancelled).map(r=>({message:m,result:r})));
  if(!tail||tail.sender!=='assistant'||tail.stop_reason!=='user_canceled')return result('own_assistant_cancellation_not_retained');
  if(cancelled.length!==1||cancelled[0].message.message_id!==tail.message_id||cancelled[0].result.tool_use_id!==own.call.tool_use_id)return result('own_cancelled_result_not_joined');
  if(BigInt(o.native_entry_sequence)<=BigInt(baseline.projection.observation.native_entry_sequence))return result('no_new_native_entry');
  if(emitted)return result('cancellation_already_consumed');emitted=true;
  const terminal={human_id:own.human_id,assistant_id:tail.message_id,native_tool_use_id:own.call.tool_use_id,
   tool_name:'Bash',tool_command_sha256:armed.tool_command_sha256,assistant_stop_reason:'user_canceled',tool_cancelled:true};
  return {...result('new_exact_command_cancellation'),state_candidate:'cancelled',...terminal,
   terminal_projection_sha256:sha(JSON.stringify(terminal)),baseline_projection_sha256:baseline.projection.record_projection_sha256,
   native_value_sha256:o.native_value_sha256,native_entry_sequence:o.native_entry_sequence,observed_at_ms:o.read_completed_at_ms};
 }
 return {knownSubmit,armPre,baseline:input=>read(input,true),observe:input=>read(input,false),
  baselineProjected:projection=>read({projection},true,true),observeProjected:projection=>read({projection},false,true),
  invalidate:reason=>{if(reason!==undefined&&!['source_lost','binding_changed','observer_restarted'].includes(reason))fail('command_fence_invalidation_invalid');
   return invalidate(reason);}};
}

module.exports={SCOPE,projectClaudeCoworkCommandCacheRecord,copyClaudeCoworkCommandProjection,createClaudeCoworkCommandCancelFence};
