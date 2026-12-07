'use strict';
// An observed matching prompt is not authenticated callback provenance. This
// ledger proves only the explicitly scoped work set described by its terminal.
const {types,isDeepStrictEqual}=require('node:util');
const lifecycle=require('./claude_cowork_hook_lifecycle_v2');
const UUID=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i,HASH=/^[a-f0-9]{64}$/,ID=/^[A-Za-z0-9_.:-]{1,200}$/;
const exact=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&!types.isProxy(v)&&[Object.prototype,null].includes(Object.getPrototypeOf(v))&&Reflect.ownKeys(v).length===keys.length&&keys.every(k=>{const d=Object.getOwnPropertyDescriptor(v,k);return d&&Object.hasOwn(d,'value')&&d.enumerable;});
const match=(r,v)=>typeof v==='string'&&r.test(v),positive=n=>Number.isSafeInteger(n)&&n>0;
const schedule=v=>typeof v==='string'&&v.length<=100&&/^(?:[0-9*/,\-]+ +){4}[0-9*/,\-]+$/.test(v);
const successful=h=>h.event==='PostToolUse'&&h.is_interrupt!==true&&(!h.tool_result||Reflect.ownKeys(h.tool_result).every(k=>['status','interrupted'].includes(k)))
 &&h.tool_result?.interrupted!==true&&(!h.tool_result?.status||['completed','success','succeeded'].includes(h.tool_result.status));
// Top-level task/target metadata has no qualified parent-cron semantics.
// Do not reinterpret a foreign or apparently matching ID as root ownership.
const clean=h=>!h.agent_id&&!h.parent_tool_use_id&&!h.agent_type&&!h.parent_task_id&&!h.run_in_background&&!h.background_kind
 &&!Object.hasOwn(h,'task_id')&&!Object.hasOwn(h,'tool_target');
const definition=h=>h.cron_input_projection==='cron-create-definition-v1'&&exact(h.cron_input,['schedule','recurring','prompt_sha256'])
 &&schedule(h.cron_input.schedule)
 &&h.cron_input.recurring===false&&match(HASH,h.cron_input.prompt_sha256)&&match(HASH,h.input_sha256);
const initial=()=>({launch:null,job:null});
const pendingCount=root=>{const d=root.one_shot_cron_v1;return d.launch&&!d.launch.post_sequence||d.job&&!d.job.completed_at?1:0;};
const ttl=p=>Math.min(p.workingTtlMs,p.nativeTtlMs);
const isFresh=(root,at,p)=>!pendingCount(root)||at>=root.one_shot_cron_v1.job?.evidence_at&&at-root.one_shot_cron_v1.job.evidence_at<ttl(p)
 ||!root.one_shot_cron_v1.job&&at>=root.one_shot_cron_v1.launch.pre_at&&at-root.one_shot_cron_v1.launch.pre_at<ttl(p);
const leaseExpires=(root,p)=>!pendingCount(root)?Infinity:(root.one_shot_cron_v1.job?.evidence_at||root.one_shot_cron_v1.launch.pre_at)+ttl(p);
const fail=(root,error,sequence,at)=>{Object.assign(root,{unsupported:true,state:'unknown',error,sequence,at,terminal_id:'',terminal_at:''});return {held:true};};
function validate(d,root,maximum){
 const order=n=>positive(n)&&n<=maximum,stamp=positive;
 if(!exact(d,['launch','job']))return false;const c=d.launch,j=d.job;
 if(c===null)return j===null;
 if(!exact(c,['prompt_id','tool_use_id','input_sha256','schedule','prompt_sha256','source_epoch','pre_sequence','post_sequence','pre_at','post_at'])
  ||!root.prompts[c.prompt_id]||!match(ID,c.tool_use_id)||!match(HASH,c.input_sha256)||!match(HASH,c.prompt_sha256)||!match(HASH,c.source_epoch)
  ||!schedule(c.schedule)||!order(c.pre_sequence)||c.pre_sequence<=root.prompts[c.prompt_id].sequence||!stamp(c.pre_at)
  ||c.post_sequence!==0&&(!order(c.post_sequence)||c.post_sequence<=c.pre_sequence)||c.post_at!==0&&(!stamp(c.post_at)||c.post_at<c.pre_at)||Boolean(c.post_sequence)!==Boolean(c.post_at))return false;
 if(j===null)return c.post_sequence===0;
 if(!exact(j,['task_id','prompt_id','launch_tool_use_id','launch_sequence','sequence','started_at','at','evidence_at','source_epoch','schedule','prompt_sha256',
  'execution_prompt_id','execution_sequence','execution_at','tool_use_id','tool_input_sha256','tool_pre_sequence','tool_post_sequence','completed_at','terminal_kind'])
  ||!match(ID,j.task_id)||j.prompt_id!==c.prompt_id||j.launch_tool_use_id!==c.tool_use_id||j.launch_sequence!==c.pre_sequence||!c.post_sequence||!order(j.sequence)||j.sequence<c.post_sequence
  ||j.sequence>root.sequence||j.sequence<Math.max(j.execution_sequence,j.tool_pre_sequence,j.tool_post_sequence)
  ||j.started_at!==c.pre_at||!stamp(j.at)||j.at<c.post_at||j.at<j.execution_at||!stamp(j.evidence_at)||j.evidence_at>j.at||j.evidence_at<j.started_at||j.source_epoch!==c.source_epoch||j.schedule!==c.schedule||j.prompt_sha256!==c.prompt_sha256
  ||j.execution_prompt_id!==''&&(!root.prompts[j.execution_prompt_id]||root.prompts[j.execution_prompt_id].sequence!==j.execution_sequence)
  ||j.execution_sequence!==0&&(!order(j.execution_sequence)||j.execution_sequence<=c.post_sequence)
  ||Boolean(j.execution_prompt_id)!==Boolean(j.execution_sequence)||j.execution_at!==0&&(!stamp(j.execution_at)||j.execution_at<c.post_at)||Boolean(j.execution_at)!==Boolean(j.execution_sequence)
  ||j.tool_use_id!==''&&!match(ID,j.tool_use_id)||j.tool_input_sha256!==''&&!match(HASH,j.tool_input_sha256)||Boolean(j.tool_use_id)!==Boolean(j.tool_input_sha256)
  ||j.tool_pre_sequence!==0&&(!j.execution_sequence||!order(j.tool_pre_sequence)||j.tool_pre_sequence<=j.execution_sequence)||Boolean(j.tool_pre_sequence)!==Boolean(j.tool_use_id)
  ||j.tool_post_sequence!==0&&(!j.tool_pre_sequence||!order(j.tool_post_sequence)||j.tool_post_sequence<=j.tool_pre_sequence)
  ||!(j.completed_at===0&&j.terminal_kind===''||stamp(j.completed_at)&&j.completed_at>=j.execution_at&&j.completed_at<=j.at
    &&j.execution_sequence>0&&j.tool_pre_sequence>0&&j.tool_post_sequence>0&&j.sequence>j.tool_post_sequence
    &&j.execution_prompt_id===root.prompt_id&&j.execution_sequence===root.turn_sequence
    &&root.prompts[j.execution_prompt_id]?.closed===true&&j.terminal_kind==='observed_matching_prompt_completed'))return false;
 return true;
}
function snapshot(root,current,at,policy){const j=root.one_shot_cron_v1.job,available=!!(current&&isFresh(root,at,policy)&&(!j||j.source_epoch===root.source_epoch));return {
 pending_schedule_count:pendingCount(root),native_scheduled_tasks:j?[{task_id:j.task_id,kind:'one_shot_cron',launch_tool_use_id:j.launch_tool_use_id,prompt_id:j.prompt_id,
  launch_sequence:String(j.launch_sequence),native_sequence:String(j.sequence),native_state:available?(j.completed_at?'done':'working'):'unknown',source_available:available,lifecycle_available:available,
  ownership:'exact_cron_create_result_id',started_at:new Date(j.started_at).toISOString(),updated_at:new Date(j.at).toISOString(),completed_at:j.completed_at?new Date(j.completed_at).toISOString():'',
  schedule:j.schedule,recurring:false,execution_prompt_id:j.execution_prompt_id,terminal_kind:j.terminal_kind}]:[]};}
function unfinished(root){return Object.values(root.monitor_work_v1.tasks).some(j=>!j.completed_at)||Object.values(root.monitor_work_v1.launches).some(c=>!c.task_id)
 ||Object.values(root.children_v2.rounds).some(c=>c.state!=='done')||Object.values(root.children_v2.launches).some(c=>!c.post_seen||!c.agent_id);}
const zero=v=>v?.complete===true&&v.count===0&&v.items.length===0;
function reduce(root,h,sequence,at,options){
 const d=root.one_shot_cron_v1,c=d.launch,j=d.job,active=pendingCount(root),bad=e=>fail(root,e,sequence,at);
 if(['PreToolUse','PostToolUse','PostToolUseFailure'].includes(h.event)&&h.tool_name==='CronCreate'){
  if(h.is_interrupt===true||!clean(h)||h.prompt_id!==root.prompt_id||!root.prompts[h.prompt_id]||root.prompts[h.prompt_id].closed)return bad('cron_owner_unattributed');
  if(root.unsupported)return {held:true};
  if(!definition(h)||!match(ID,h.tool_use_id))return bad('cron_definition_unproved');
  if(unfinished(root))return bad('cron_mixed_work_unsupported');
  if(h.event==='PreToolUse'){
   if(Object.hasOwn(h,'tool_result'))return bad('cron_create_pre_result_unexpected');
   if(c)return c.prompt_id===h.prompt_id&&c.tool_use_id===h.tool_use_id&&c.input_sha256===h.input_sha256&&c.schedule===h.cron_input.schedule&&c.prompt_sha256===h.cron_input.prompt_sha256
    ?{ignored:'cron_create_already_observed'}:bad('cron_launch_ambiguous');
   d.launch={prompt_id:h.prompt_id,tool_use_id:h.tool_use_id,input_sha256:h.input_sha256,schedule:h.cron_input.schedule,prompt_sha256:h.cron_input.prompt_sha256,source_epoch:root.source_epoch,
    pre_sequence:sequence,post_sequence:0,pre_at:at,post_at:0};
   lifecycle.reduce(root,h,sequence,at,options);root.sequence=sequence;root.at=at;return {cron_launch_observed:true};
  }
  if(!c||c.prompt_id!==h.prompt_id||c.tool_use_id!==h.tool_use_id||c.input_sha256!==h.input_sha256||c.schedule!==h.cron_input.schedule||c.prompt_sha256!==h.cron_input.prompt_sha256)return bad('cron_invocation_conflict');
  if(h.event!=='PostToolUse'||h.is_interrupt===true||h.tool_result?.interrupted===true||h.tool_result?.status&&h.tool_result.status!=='completed'&&h.tool_result.status!=='success')return bad('cron_launch_failed');
  if(!h.tool_result||!Reflect.ownKeys(h.tool_result).every(k=>['id','status','interrupted'].includes(k))||!match(ID,h.tool_result?.id))return bad('cron_result_identity_missing');
  if(c.post_sequence)return j?.task_id===h.tool_result.id?{ignored:'cron_create_already_acknowledged'}:bad('cron_result_identity_conflict');
  lifecycle.reduce(root,h,sequence,at,options);if(root.unsupported)return {held:true};
  c.post_sequence=sequence;c.post_at=at;d.job={task_id:h.tool_result.id,prompt_id:c.prompt_id,launch_tool_use_id:c.tool_use_id,launch_sequence:c.pre_sequence,sequence,started_at:c.pre_at,at,evidence_at:at,
   source_epoch:root.source_epoch,schedule:c.schedule,prompt_sha256:c.prompt_sha256,execution_prompt_id:'',execution_sequence:0,execution_at:0,tool_use_id:'',tool_input_sha256:'',tool_pre_sequence:0,tool_post_sequence:0,completed_at:0,terminal_kind:''};
  Object.assign(root,{state:'working',error:'',sequence,at});return {cron_launch_acknowledged:true};
 }
 if(!active)return null;
 if(h.is_interrupt===true)return bad('cron_native_interrupted');
 if(h.event==='UserPromptSubmit')return clean(h)&&!Object.hasOwn(h,'tool_result')?null:bad('cron_execution_owner_unproved');
 if(!clean(h)||['CronDelete','CronCreate','Agent','Task','Monitor'].includes(h.tool_name)&&h.event==='PreToolUse'||['SubagentStart','SubagentStop','StopFailure'].includes(h.event))return bad('cron_unfinished_work_unsupported');
 if(h.event!=='Stop'||h.prompt_id!==root.prompt_id||!root.prompts[h.prompt_id]||root.prompts[h.prompt_id].closed)return null;
 if(root.unsupported)return {held:true};
 if(!j)return bad('cron_launch_ack_missing');
 if(['interrupted','cancelled','canceled','error','stop_failure'].includes(h.reason)||h.is_interrupt===true)return bad('cron_stop_not_completion');
 if(unfinished(root))return bad('cron_mixed_work_unsupported');
 if(Object.keys(root.lifecycle_v2.gates).length||Object.values(root.lifecycle_v2.calls).some(c=>!c.closed))return {held:true,ignored:'cron_stop_with_unfinished_invocation'};
 if(!zero(h.background_census))return bad('cron_background_census_unproved');
 const census=h.cron_census;
 // This one-shot wake hold intentionally stays under hold-v2 (P3 applies only where a native-schedule
 // indicator is served): claude-cowork-cloud has no lifecycle.native_schedules reader and no next-fire
 // time; its pending_schedule_count pill is served only beside Working (Done + pending serves Unknown).
 if(census?.complete===true&&census.count===1&&census.items.length===1&&census.items[0].id===j.task_id&&census.items[0].schedule===j.schedule&&census.items[0].recurring===false){
  j.sequence=sequence;j.at=at;j.evidence_at=at;root.prompts[h.prompt_id].generation_closed=true;Object.assign(root,{state:'working',error:'',sequence,at});return {held:true,ignored:'stop_with_owned_one_shot_cron'};
 }
 if(!zero(census)||j.execution_prompt_id!==h.prompt_id||!j.tool_post_sequence||j.source_epoch!==root.source_epoch||!isFresh(root,at,options.policy))return bad('cron_terminal_unproved');
 j.completed_at=at;j.terminal_kind='observed_matching_prompt_completed';j.sequence=sequence;j.at=at;root.prompts[h.prompt_id].closed=true;root.prompts[h.prompt_id].generation_closed=true;
 Object.assign(root,{state:'done',error:'',sequence,at,terminal_id:'cowork-one-shot-cron-'+sequence,terminal_at:new Date(at).toISOString()});return {cron_matching_prompt_completed:true};
}
function observe(root,h,sequence,at){const d=root.one_shot_cron_v1,j=d.job;if(!j)return;
 if(h.event==='UserPromptSubmit'&&clean(h)&&root.turn_sequence===sequence&&root.prompt_id===h.prompt_id){
  if(j.completed_at){d.launch=null;d.job=null;return;}
  if(j.source_epoch!==root.source_epoch){fail(root,'cron_source_epoch_lost',sequence,at);return;}
  if(!root.unsupported&&h.prompt_sha256===j.prompt_sha256){
   if(j.execution_prompt_id&&j.execution_prompt_id!==h.prompt_id){fail(root,'cron_execution_ambiguous',sequence,at);return;}
   j.execution_prompt_id=h.prompt_id;j.execution_sequence=sequence;j.execution_at=at;j.sequence=sequence;j.at=at;
  }
 }
 if(root.unsupported||!clean(h)||h.prompt_id!==j.execution_prompt_id||h.prompt_id!==root.prompt_id||!['PreToolUse','PostToolUse','PostToolUseFailure'].includes(h.event)||h.tool_name!=='Bash')return;
 if(h.event==='PreToolUse'){
  if(h.run_in_background!==false||Object.hasOwn(h,'tool_result')||!match(ID,h.tool_use_id)||!match(HASH,h.input_sha256))return void fail(root,'cron_execution_tool_unproved',sequence,at);
  if(j.tool_use_id){if(j.tool_use_id!==h.tool_use_id||j.tool_input_sha256!==h.input_sha256)fail(root,'cron_execution_tool_ambiguous',sequence,at);return;}
  j.tool_use_id=h.tool_use_id;j.tool_input_sha256=h.input_sha256;j.tool_pre_sequence=sequence;
 }else{
  if(!j.tool_pre_sequence||j.tool_use_id!==h.tool_use_id||j.tool_input_sha256!==h.input_sha256||!successful(h))return void fail(root,'cron_execution_tool_failed',sequence,at);
  if(j.tool_post_sequence)return;j.tool_post_sequence=sequence;
 }
 j.sequence=sequence;j.at=at;j.evidence_at=at;root.sequence=sequence;root.at=at;
}
module.exports={initial,validate,pendingCount,isFresh,leaseExpires,snapshot,reduce,observe};
