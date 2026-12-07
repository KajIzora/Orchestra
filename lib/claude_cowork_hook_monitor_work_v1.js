'use strict';
// Explicit opt-in parent Monitor ownership. No callback provenance or terminal
// result is inferred: a returned task ID is a launch, and a stop is a request.
const gates=require('./claude_cowork_hook_lifecycle_v2');
const terminal=require('./claude_cowork_hook_monitor_stop_core');
const ID=/^[A-Za-z0-9_.:-]{1,96}$/,TOOL=/^[A-Za-z0-9_.:-]{1,200}$/,HASH=/^[a-f0-9]{64}$/;
const isID=v=>typeof v==='string'&&ID.test(v),isTool=v=>typeof v==='string'&&TOOL.test(v);
const MAX=32,plain=v=>v&&typeof v==='object'&&!Array.isArray(v)&&[Object.prototype,null].includes(Object.getPrototypeOf(v));
const exact=(v,keys)=>plain(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const rootOnly=h=>!h.agent_id&&!h.parent_tool_use_id&&!h.agent_type;
const launchKey=(prompt,id)=>'launch:'+prompt+':'+id,taskKey=id=>'task:'+id;
const initial=(options={})=>({launches:{},tasks:{},stops:{},...(options.monitorStopCache?{cache:terminal.initial()}: {})});
const pendingCount=root=>Object.values(root.monitor_work_v1.launches).filter(c=>!c.task_id).length+Object.values(root.monitor_work_v1.tasks).filter(j=>!j.completed_at).length;
const failed=h=>h.event==='PostToolUseFailure'||h.is_interrupt===true||h.tool_result?.interrupted===true
 ||['failed','error','cancelled','canceled','killed'].includes(h.tool_result?.status);
const fresh=(at,now,policy)=>now>=at&&now-at<Math.min(policy.workingTtlMs,policy.nativeTtlMs);
function validate(value,root,maximum,options={}){
 const order=n=>Number.isSafeInteger(n)&&n>0&&n<=maximum,at=n=>Number.isSafeInteger(n)&&n>0;
 if(!exact(value,['launches','tasks','stops',...(options.monitorStopCache?['cache']:[])])||![value.launches,value.tasks,value.stops].every(v=>plain(v)&&Object.keys(v).length<=MAX))return false;
 for(const [k,c]of Object.entries(value.launches))if(!exact(c,['tool_use_id','prompt_id','sequence','at','input_sha256','task_id','ack_sequence',...(options.monitorStopCache?['command_sha256','post_at']:[])])
  ||!isTool(c.tool_use_id)||!root.prompts[c.prompt_id]||k!==launchKey(c.prompt_id,c.tool_use_id)||!order(c.sequence)||!at(c.at)||!HASH.test(c.input_sha256)
  ||c.task_id!==''&&!isID(c.task_id)||c.ack_sequence!==0&&(!order(c.ack_sequence)||c.ack_sequence<=c.sequence)
  ||Boolean(c.task_id)!==Boolean(c.ack_sequence)||options.monitorStopCache&&(!HASH.test(c.command_sha256)||c.post_at!==0&&(!at(c.post_at)||c.post_at<c.at)||Boolean(c.post_at)!==Boolean(c.ack_sequence)))return false;
 for(const [k,j]of Object.entries(value.tasks)){
  const c=value.launches[launchKey(j.prompt_id,j.launch_tool_use_id)];
  if(!exact(j,['task_id','prompt_id','launch_tool_use_id','launch_sequence','sequence','started_at','at','evidence_at','stop_requested',...(options.monitorStopCache?['completed_at','terminal_kind']:[])])
   ||!isID(j.task_id)||k!==taskKey(j.task_id)||!c||c.task_id!==j.task_id||c.sequence!==j.launch_sequence||!order(j.sequence)||j.sequence<c.ack_sequence
   ||j.sequence>root.sequence||!at(j.started_at)||j.started_at!==c.at||!at(j.at)||j.at<j.started_at
   ||!at(j.evidence_at)||j.evidence_at<j.started_at||j.evidence_at>j.at||typeof j.stop_requested!=='boolean'||options.monitorStopCache&&!(j.completed_at===''&&j.terminal_kind===''||at(j.completed_at)&&j.completed_at>=j.started_at&&j.terminal_kind==='native_task_registry_stopped'))return false;
 }
 for(const c of Object.values(value.launches))if(c.task_id&&!value.tasks[taskKey(c.task_id)])return false;
 for(const [k,c]of Object.entries(value.stops))if(!exact(c,['tool_use_id','prompt_id','sequence','input_sha256','task_id','post_seen',...(options.monitorStopCache?['pre_at','post_sequence','post_at']:[])])
  ||!isTool(c.tool_use_id)||!root.prompts[c.prompt_id]||k!==launchKey(c.prompt_id,c.tool_use_id)||!order(c.sequence)||!HASH.test(c.input_sha256)
  ||!value.tasks[taskKey(c.task_id)]||typeof c.post_seen!=='boolean'||options.monitorStopCache&&(!at(c.pre_at)||c.post_sequence!==0&&(!order(c.post_sequence)||c.post_sequence<=c.sequence)||Boolean(c.post_sequence)!==c.post_seen||c.post_at!==0&&(!at(c.post_at)||c.post_at<c.pre_at)||Boolean(c.post_at)!==c.post_seen))return false;
 return !options.monitorStopCache||terminal.validate(value.cache,root,maximum);
}
function isFresh(root,now,policy){const d=root.monitor_work_v1;return Object.values(d.launches).every(c=>c.task_id||fresh(c.at,now,policy))
 &&Object.values(d.tasks).every(j=>j.completed_at||fresh(j.evidence_at,now,policy));}
function leaseExpires(root,policy){const ttl=Math.min(policy.workingTtlMs,policy.nativeTtlMs),d=root.monitor_work_v1;
 return Math.min(Infinity,...Object.values(d.launches).filter(c=>!c.task_id).map(c=>c.at+ttl),...Object.values(d.tasks).filter(j=>!j.completed_at).map(j=>j.evidence_at+ttl));}
function snapshot(root,available,now,policy){return {pending_background_task_count:pendingCount(root),native_background_tasks:Object.values(root.monitor_work_v1.tasks)
 .sort((a,b)=>a.launch_sequence-b.launch_sequence).map(j=>{const current=available&&Boolean(j.completed_at||fresh(j.evidence_at,now,policy));return {task_id:j.task_id,kind:'monitor',
  launch_tool_use_id:j.launch_tool_use_id,prompt_id:j.prompt_id,launch_sequence:String(j.launch_sequence),native_sequence:String(j.sequence),native_state:current?(j.completed_at?'done':'working'):'unknown',
  stop_requested:j.stop_requested,source_available:current,lifecycle_available:current,ownership:'exact_monitor_result_task_id',
  started_at:new Date(j.started_at).toISOString(),updated_at:new Date(j.at).toISOString(),
  ...(Object.hasOwn(j,'completed_at')?{completed_at:j.completed_at?new Date(j.completed_at).toISOString():'',terminal_kind:j.terminal_kind}:{})};})};}
function reduce(root,hook,sequence,at,options){
 const d=root.monitor_work_v1,fail=error=>{Object.assign(root,{unsupported:true,state:'unknown',error,sequence,at,terminal_id:'',terminal_at:''});return {held:true};};
 const touch=()=>{root.state=Object.keys(root.lifecycle_v2.gates).length?'needs_input':'working';root.error='';root.sequence=sequence;root.at=at;};
 if(!rootOnly(hook)){
  if(options.monitorStopCache&&terminal.cleanupDiagnostic(root,hook))return {ignored:'closed_monitor_stop_cleanup',monitor_terminal_cleanup_diagnostic:true};
  // SDK299's interrupted-query cleanup can emit a terminal-only SubagentStop
  // without a launch. Under this opt-in policy it cannot assert new work after
  // an already closed generation whose exact Monitor census is unchanged.
  const rounds=Object.values(root.children_v2.rounds),launches=Object.values(root.children_v2.launches),jobs=Object.values(d.tasks).filter(j=>!j.completed_at),bg=hook.background_census,cron=hook.cron_census;
  if(options.monitorStopCache&&!root.unsupported&&hook.event==='SubagentStop'&&hook.agent_id&&!hook.parent_tool_use_id&&!hook.agent_type
   &&root.prompts[hook.prompt_id]?.generation_closed===true&&!rounds.some(r=>r.agent_id===hook.agent_id)
   &&!rounds.some(r=>r.state!=='done'||Object.keys(r.lifecycle_v2.gates).length||Object.values(r.lifecycle_v2.calls).some(c=>!c.closed))
   &&!launches.some(c=>!c.post_seen||!c.agent_id)&&jobs.length>0&&!Object.values(d.launches).some(c=>!c.task_id)
   &&bg?.complete===true&&bg.count===jobs.length&&bg.items.length===jobs.length&&new Set(bg.items.map(i=>i.id)).size===jobs.length
   &&bg.items.every(i=>i.type==='shell'&&i.status==='running'&&d.tasks[taskKey(i.id)]&&!d.tasks[taskKey(i.id)].completed_at)
   &&cron?.complete===true&&cron.count===0&&!cron.items.length)return {ignored:'closed_generation_unowned_child_terminal'};
  if(pendingCount(root)&&(['SubagentStart','SubagentStop'].includes(hook.event)||hook.event==='PreToolUse'))return fail('monitor_mixed_child_work_unsupported');
  return null;
 }
 const toolEvent=['PreToolUse','PostToolUse','PostToolUseFailure'].includes(hook.event);
 if(toolEvent&&['Monitor','TaskStop'].includes(hook.tool_name)){
  const key=launchKey(hook.prompt_id,hook.tool_use_id),calls=hook.tool_name==='Monitor'?d.launches:d.stops,c=calls[key];
  if(!hook.prompt_id||!root.prompts[hook.prompt_id])return fail('monitor_prompt_unattributed');
  if(hook.prompt_id!==root.prompt_id||root.prompts[hook.prompt_id].closed){
   const same=c&&c.input_sha256===hook.input_sha256&&(hook.tool_name==='Monitor'||hook.tool_target?.task_id===c.task_id);
   if(same&&hook.event==='PreToolUse')return {ignored:'closed_monitor_invocation_already_observed'};
   if(same&&hook.event==='PostToolUse'&&c.task_id&&hook.tool_result?.task_id===c.task_id
    &&(hook.tool_name==='Monitor'||c.post_seen))return {ignored:'closed_monitor_ack_already_observed'};
   return fail('monitor_activity_after_completion');
  }
  if(root.unsupported)return {held:true};
  if(!isTool(hook.tool_use_id)||!HASH.test(hook.input_sha256||''))return fail('monitor_invocation_identity_missing');
  if(failed(hook))return fail('monitor_invocation_failed');
  if(hook.event==='PreToolUse'){
   if(c)return c.input_sha256===hook.input_sha256?{ignored:'monitor_invocation_already_observed'}:fail('monitor_invocation_conflict');
   if(Object.keys(calls).length>=MAX)return fail('monitor_work_capacity');
   const childPending=Object.values(root.children_v2.rounds).some(v=>v.state!=='done'&&!root.prompts[v.prompt_id]?.closed);
   if(childPending||Object.values(root.children_v2.launches).some(v=>!v.agent_id&&!v.post_seen))return fail('monitor_mixed_child_work_unsupported');
   if(hook.tool_name==='Monitor'){
    if(options.monitorStopCache&&!HASH.test(hook.tool_command_sha256||''))return fail('monitor_command_identity_missing');
    if(hook.run_in_background===true)return fail('monitor_launch_shape_unproved');
    calls[key]={tool_use_id:hook.tool_use_id,prompt_id:hook.prompt_id,sequence,at,input_sha256:hook.input_sha256,task_id:'',ack_sequence:0,...(options.monitorStopCache?{command_sha256:hook.tool_command_sha256,post_at:0}:{})};
   }else{
    const task=hook.tool_target?.task_id,j=d.tasks[taskKey(task)];if(!j||j.completed_at)return fail('monitor_stop_owner_unattributed');
    calls[key]={tool_use_id:hook.tool_use_id,prompt_id:hook.prompt_id,sequence,input_sha256:hook.input_sha256,task_id:task,post_seen:false,...(options.monitorStopCache?{pre_at:at,post_sequence:0,post_at:0}:{})};
    j.stop_requested=true;j.sequence=sequence;j.at=at;
   }
   const result=gates.reduce(root,hook,sequence,at,options);if(root.unsupported)return result;
   root.prompts[hook.prompt_id].generation_closed=false;touch();return {monitor_invocation_observed:true};
  }
  if(!c||c.input_sha256!==hook.input_sha256)return fail('monitor_invocation_conflict');
  if(hook.tool_name==='Monitor'){
   if(hook.tool_result?.status&&!['working','running'].includes(hook.tool_result.status))return fail('monitor_launch_outcome_unproved');
   const task=hook.tool_result?.task_id;if(!isID(task))return fail('monitor_task_identity_missing');
   if(c.task_id)return c.task_id===task?{ignored:'monitor_launch_already_acknowledged'}:fail('monitor_task_identity_conflict');
   if(d.tasks[taskKey(task)])return fail('monitor_task_identity_collision');
   if(Object.keys(d.tasks).length>=MAX)return fail('monitor_work_capacity');
   const result=gates.reduce(root,hook,sequence,at,options);if(root.unsupported)return result;
   c.task_id=task;c.ack_sequence=sequence;if(options.monitorStopCache)c.post_at=at;d.tasks[taskKey(task)]={task_id:task,prompt_id:c.prompt_id,launch_tool_use_id:c.tool_use_id,
    launch_sequence:c.sequence,sequence,started_at:c.at,at,evidence_at:at,stop_requested:false,...(options.monitorStopCache?{completed_at:'',terminal_kind:''}:{})};touch();return {monitor_launch_acknowledged:true};
  }
  if(hook.tool_target?.task_id!==c.task_id||hook.tool_result?.task_id!==c.task_id)return fail('monitor_stop_owner_conflict');
  if(c.post_seen)return {ignored:'monitor_stop_already_acknowledged'};
  const result=gates.reduce(root,hook,sequence,at,options);if(root.unsupported)return result;
  c.post_seen=true;if(options.monitorStopCache){c.post_sequence=sequence;c.post_at=at;}const j=d.tasks[taskKey(c.task_id)];j.sequence=sequence;j.at=at;touch();return {monitor_stop_acknowledged:true};
 }
 if(hook.event==='Stop'&&hook.prompt_id===root.prompt_id&&!root.prompts[hook.prompt_id]?.closed&&pendingCount(root)){
  if(root.unsupported)return {held:true};
  if(['interrupted','cancelled','canceled','error','stop_failure'].includes(hook.reason))return fail('monitor_parent_stop_not_completion');
  const bg=hook.background_census,cron=hook.cron_census,jobs=Object.values(d.tasks).filter(j=>!j.completed_at);
  if(options.monitorStopCache&&terminal.boundary(root,hook,sequence,at))return {held:true,monitor_terminal_boundary:true};
  if(bg?.complete!==true||cron?.complete!==true||cron.count!==0||cron.items.length||bg.count!==jobs.length||bg.items.length!==jobs.length
   ||Object.values(d.launches).some(c=>!c.task_id)||bg.items.some(i=>i.type!=='shell'||i.status!=='running'||!d.tasks[taskKey(i.id)]))return fail('monitor_work_census_unproved');
  for(const j of jobs){j.sequence=sequence;j.at=at;j.evidence_at=at;}
  if(!Object.values(root.lifecycle_v2.calls).some(c=>!c.closed)&&!Object.keys(root.lifecycle_v2.gates).length)root.prompts[hook.prompt_id].generation_closed=true;
  touch();return {held:true,ignored:'stop_with_owned_monitor_work'};
 }
 return null;
}
module.exports={initial,validate,pendingCount,isFresh,leaseExpires,snapshot,reduce};
