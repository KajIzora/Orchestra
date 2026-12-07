'use strict';
// Cache evidence confirms a native task registry transition. A separate, fresh
// SDK Stop boundary is required before it can complete the observed work set.
const {isDeepStrictEqual,types}=require('node:util');
const {createHash}=require('node:crypto');
const INITIALIZATION_SHA=createHash('sha256').update("printf 'ORCHESTRA_COWORK_INITIALIZE_V1\\n'").digest('hex');
const fence=require('./claude_cowork_hook_monitor_stop_fence');
const {copyMonitorStopScan}=require('./claude_cowork_hook_monitor_stop_source');
const {copyCommandCancelDatabaseBinding}=require('./claude_cowork_hook_command_cancel_source');
const positive=v=>Number.isSafeInteger(v)&&v>0,seq=v=>typeof v==='string'&&/^(0|[1-9][0-9]*)$/.test(v)&&Number.isSafeInteger(Number(v));
const plain=v=>v&&typeof v==='object'&&!Array.isArray(v)&&!types.isProxy(v)&&[Object.prototype,null].includes(Object.getPrototypeOf(v));
const exact=(v,keys)=>plain(v)&&Reflect.ownKeys(v).length===keys.length&&keys.every(k=>{const d=Object.getOwnPropertyDescriptor(v,k);return d&&Object.hasOwn(d,'value')&&d.enumerable;});
const initial=()=>({submit:null,anchor_baseline:null,anchor:null,anchor_pending:null,anchor_proof:null,watermark:null,baseline:null,proof:null,boundary:null,cursor_sequence:'0',read_sequence:0,invalidated:false,reason:''});
const UUID=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i,HASH=/^[a-f0-9]{64}$/,ID=/^[A-Za-z0-9_.:-]{1,200}$/;
const match=(r,v)=>typeof v==='string'&&r.test(v);
const jobs=root=>Object.values(root.monitor_work_v1.tasks).filter(j=>!j.completed_at);
function contexts(root,taskId){
 const list=taskId?Object.values(root.monitor_work_v1.tasks).filter(j=>j.task_id===taskId):jobs(root);if(list.length!==1)return null;const job=list[0],d=root.monitor_work_v1;
 const launch=Object.values(d.launches).find(c=>c.task_id===job.task_id);if(!launch?.ack_sequence)return null;
 const stops=Object.values(d.stops).filter(c=>c.task_id===job.task_id);if(stops.length>1)return null;
 const c=stops[0],stop=c?.post_seen?{prompt_id:c.prompt_id,tool_use_id:c.tool_use_id,pre_sequence:String(c.sequence),post_sequence:String(c.post_sequence),pre_at_ms:c.pre_at,post_at_ms:c.post_at,input_sha256:c.input_sha256,task_id:c.task_id}:null;
 return {monitor:{prompt_id:launch.prompt_id,tool_use_id:launch.tool_use_id,pre_sequence:String(launch.sequence),post_sequence:String(launch.ack_sequence),pre_at_ms:launch.at,post_at_ms:launch.post_at,command_sha256:launch.command_sha256,task_id:job.task_id},stop,stopStarted:!!c};
}
function invalidate(root,reason,preserveQualifiedAnchor=false){const c=root.monitor_work_v1.cache;c.invalidated=true;c.reason=reason;c.boundary=null;c.baseline=null;c.proof=null;if(!preserveQualifiedAnchor){c.anchor_baseline=null;c.anchor=null;c.anchor_pending=null;c.anchor_proof=null;}}
function validSubmit(v){return exact(v,['prompt_id','sequence','at_ms'])&&match(UUID,v.prompt_id)&&seq(v.sequence)&&Number(v.sequence)>0&&positive(v.at_ms);}
function validAnchor(v,pending=false){return exact(v,['prompt_id','tool_use_id','pre_sequence','post_sequence','pre_at_ms','post_at_ms','command_sha256'])
 &&match(UUID,v.prompt_id)&&match(ID,v.tool_use_id)&&seq(v.pre_sequence)&&seq(v.post_sequence)&&Number(v.pre_sequence)>0&&positive(v.pre_at_ms)&&match(HASH,v.command_sha256)
 &&(pending?v.post_sequence==='0'&&v.post_at_ms===0:Number(v.post_sequence)>Number(v.pre_sequence)&&positive(v.post_at_ms)&&v.post_at_ms>=v.pre_at_ms);}
function migrateLegacy(root){const c=root.monitor_work_v1.cache;
 if(!exact(c,['baseline','proof','boundary','cursor_sequence','read_sequence','invalidated','reason'])&&!exact(c,['submit','anchor_baseline','anchor','anchor_pending','anchor_proof','baseline','proof','boundary','cursor_sequence','read_sequence','invalidated','reason']))return;
 root.monitor_work_v1.cache=initial();
 for(const j of Object.values(root.monitor_work_v1.tasks)){j.completed_at='';j.terminal_kind='';}
 Object.assign(root,{state:'unknown',error:'monitor_anchor_provenance_required',unsupported:jobs(root).length>0||root.unsupported,terminal_id:'',terminal_at:''});
}
function validate(c,root,maximum){
 if(!exact(c,['submit','anchor_baseline','anchor','anchor_pending','anchor_proof','watermark','baseline','proof','boundary','cursor_sequence','read_sequence','invalidated','reason'])||!seq(c.cursor_sequence)||Number(c.cursor_sequence)>maximum
  ||!Number.isSafeInteger(c.read_sequence)||c.read_sequence<0||typeof c.invalidated!=='boolean'||typeof c.reason!=='string'||c.reason.length>100)return false;
 if(c.submit!==null&&(!validSubmit(c.submit)||!root.prompts[c.submit.prompt_id]||Number(c.submit.sequence)>maximum))return false;
 for(const a of [c.anchor,c.anchor_pending])if(a!==null&&(!validAnchor(a,a===c.anchor_pending)||!c.submit||a.prompt_id!==c.submit.prompt_id||Number(a.pre_sequence)<=Number(c.submit.sequence)||Number(a.pre_sequence)>maximum||Number(a.post_sequence)>maximum))return false;
 try{if(c.watermark!==null)copyWatermark(c.watermark,root.source_epoch);
  if(c.anchor_baseline!==null&&(!isDeepStrictEqual(fence.copyMonitorAnchorBaseline(c.anchor_baseline),c.anchor_baseline)||!isDeepStrictEqual(c.anchor_baseline.submit,c.submit)||c.anchor_baseline.binding.session_id!==root.session_id||c.anchor_baseline.binding.source_epoch!==root.source_epoch))return false;
  if(c.anchor_proof!==null){const p=fence.copyMonitorAnchorProof(c.anchor_proof),b=c.anchor_baseline,owned=b?.scan.histories.find(h=>h.command_projection.conversation_id===p.binding.conversation_id);
   if(!isDeepStrictEqual(p,c.anchor_proof)||!c.anchor||!b||!isDeepStrictEqual(p.anchor,c.anchor)||p.binding.session_id!==root.session_id||p.binding.source_epoch!==root.source_epoch
    ||!owned||p.anchor_baseline_projection_sha256!==owned.projection_sha256||p.binding.cache_owner_sha256!==owned.command_projection.cache_owner_sha256)return false;}
  if(c.baseline!==null&&!isDeepStrictEqual(fence.copyMonitorStopBaseline(c.baseline),c.baseline))return false;
  if(c.proof!==null&&!isDeepStrictEqual(fence.copyMonitorStopProof(c.proof),c.proof))return false;}catch{return false;}
 if(c.baseline&&(c.baseline.binding.session_id!==root.session_id||c.baseline.binding.source_epoch!==root.source_epoch))return false;
 if(c.baseline){const x=contexts(root,c.baseline.monitor.task_id);
  if(!x||!isDeepStrictEqual(c.baseline.monitor,x.monitor)||c.baseline.anchor_command_sha256!==c.anchor?.command_sha256||!isDeepStrictEqual(c.baseline.anchor,c.anchor)||!isDeepStrictEqual(c.baseline.anchor_baseline,c.anchor_baseline))return false;}
 if(c.proof){const p=c.proof,x=contexts(root,p.task_id),b=c.baseline,owned=b?.scan.histories.find(h=>h.command_projection.conversation_id===p.conversation_id)?.command_projection;
  if(!b||!x?.stop||p.session_id!==root.session_id||p.source_epoch!==root.source_epoch||p.conversation_id!==b.binding.conversation_id||p.cache_owner_sha256!==b.binding.cache_owner_sha256
   ||p.monitor_prompt_id!==x.monitor.prompt_id||p.monitor_sdk_tool_use_id!==x.monitor.tool_use_id||p.monitor_pre_sequence!==x.monitor.pre_sequence||p.monitor_post_sequence!==x.monitor.post_sequence
   ||p.stop_prompt_id!==x.stop.prompt_id||p.stop_sdk_tool_use_id!==x.stop.tool_use_id||p.stop_pre_sequence!==x.stop.pre_sequence||p.stop_post_sequence!==x.stop.post_sequence
   ||p.monitor_command_sha256!==x.monitor.command_sha256||!owned||p.baseline_projection_sha256!==b.scan.histories.find(h=>h.command_projection===owned).projection_sha256)return false;}

 const b=c.boundary;
 return b===null||exact(b,['prompt_id','source_epoch','sequence','at'])&&b.prompt_id===root.prompt_id&&b.source_epoch===root.source_epoch
  &&positive(b.sequence)&&b.sequence<=maximum&&b.sequence===Number(c.cursor_sequence)&&positive(b.at)&&b.at===root.at&&root.prompts[b.prompt_id]?.generation_closed===true;
}
function anchor(root,state){const a=root.monitor_work_v1.cache.anchor,n=state.command_nonce_v1;
 return a&&Number(a.post_sequence)>0&&!n.overflow&&Object.values(n.seen).filter(h=>h.includes(a.command_sha256)).length===1?a:null;}
function request(root,state){const c=root.monitor_work_v1.cache,x=contexts(root),a=anchor(root,state);
 if(!c.invalidated&&c.submit&&!c.anchor_baseline&&!c.anchor_pending&&!c.anchor)return {phase:'anchor-baseline',session_id:root.session_id,enrollment_id:root.enrollment_id,source_epoch:root.source_epoch,submit:c.submit,cursor_sequence:c.cursor_sequence};
 if(!c.invalidated&&c.anchor_baseline&&c.anchor&&!c.anchor_proof)return {phase:'anchor-proof',session_id:root.session_id,enrollment_id:root.enrollment_id,source_epoch:root.source_epoch,submit:c.submit,anchor:c.anchor,cursor_sequence:c.cursor_sequence};
 if(c.invalidated||!c.anchor_proof||!c.anchor_baseline||!x||!a||Number(a.post_sequence)>=Number(x.monitor.pre_sequence)||x.stopStarted&&!x.stop||c.proof)return null;
 if(x.stop&&!c.baseline)return null;if(!x.stop&&c.baseline)return null;
 return {phase:x.stop?'terminal':'baseline',session_id:root.session_id,enrollment_id:root.enrollment_id,source_epoch:root.source_epoch,
  task_id:x.monitor.task_id,monitor:x.monitor,stop:x.stop,anchor_command_sha256:a.command_sha256,cursor_sequence:c.cursor_sequence};
}
function boundary(root,hook,sequence,at){
 const d=root.monitor_work_v1,c=d.cache,x=contexts(root),bg=hook.background_census,cron=hook.cron_census;
 if(!x?.stop||c.invalidated||!c.baseline||bg?.complete!==true||bg.count!==0||bg.items.length||cron?.complete!==true||cron.count!==0||cron.items.length)return false;
 if(Object.values(root.lifecycle_v2.calls).some(v=>!v.closed)||Object.keys(root.lifecycle_v2.gates).length
  ||Object.values(root.children_v2.rounds).some(v=>v.state!=='done'&&!root.prompts[v.prompt_id]?.closed))return false;
 c.boundary={prompt_id:hook.prompt_id,source_epoch:root.source_epoch,sequence,at};
 Object.assign(root,{state:'unknown',error:'monitor_native_terminal_pending',sequence,at,terminal_id:'',terminal_at:''});
 root.prompts[hook.prompt_id].generation_closed=true;return true;
}
function cleanupDiagnostic(root,hook){
 // This diagnostic exception accepts only the exact native Q12 terminal shape.
 // Future metadata must acquire explicit semantics before it can be ignored.
 if(!exact(hook,['event','native_session_id','prompt_id','agent_id','metadata_version','background_census','cron_census'])||hook.metadata_version!==2)return false;
 const c=root.monitor_work_v1.cache,b=c.boundary,x=contexts(root),p=root.prompts[hook.prompt_id],bg=hook.background_census,cron=hook.cron_census;
 if(root.unsupported||c.invalidated||!b||!x?.stop||!c.baseline||hook.event!=='SubagentStop'||!hook.agent_id||hook.agent_type||hook.parent_tool_use_id
  ||hook.reason||hook.tool_name||hook.tool_use_id||hook.input_sha256||hook.task_id||hook.tool_result||hook.tool_target||hook.run_in_background||hook.background_kind
  ||hook.prompt_id!==root.prompt_id||b.prompt_id!==root.prompt_id||b.source_epoch!==root.source_epoch||!p?.generation_closed||p.closed
  ||root.state!=='unknown'||root.error!=='monitor_native_terminal_pending'||root.sequence!==b.sequence||root.at!==b.at||c.cursor_sequence!==String(b.sequence)
  ||x.stop.prompt_id!==b.prompt_id||Number(x.stop.post_sequence)>=b.sequence||x.stop.post_at_ms>b.at
  ||bg?.complete!==true||bg.count!==0||bg.items.length||cron?.complete!==true||cron.count!==0||cron.items.length
  ||Object.values(root.lifecycle_v2.calls).some(v=>!v.closed)||Object.keys(root.lifecycle_v2.gates).length)return false;
 const rounds=Object.values(root.children_v2.rounds),launches=Object.values(root.children_v2.launches);
 return !rounds.some(r=>r.agent_id===hook.agent_id||r.state!=='done'||Object.keys(r.lifecycle_v2.gates).length||Object.values(r.lifecycle_v2.calls).some(v=>!v.closed))
  &&!launches.some(v=>!v.post_seen||!v.agent_id);
}
function observe(root,hook,sequence,result,at){
 const c=root.monitor_work_v1.cache,clean=!hook.agent_id&&!hook.parent_tool_use_id&&!hook.agent_type;
 if(c.boundary&&c.boundary.sequence!==sequence)c.boundary=null;
 c.cursor_sequence=String(sequence);
 if(hook.event==='UserPromptSubmit'&&clean&&root.turn_sequence===sequence&&root.prompt_id===hook.prompt_id){
  const stopped=contexts(root)?.stopStarted,qualified=c.anchor&&c.anchor_baseline?{submit:c.submit,anchor_baseline:c.anchor_baseline,anchor:c.anchor,anchor_proof:c.anchor_proof}:null;
  const watermark=c.watermark?.source_epoch===root.source_epoch?c.watermark:null;
  Object.assign(c,initial(),{submit:{prompt_id:hook.prompt_id,sequence:String(sequence),at_ms:at},...qualified,watermark,cursor_sequence:String(sequence)});
  if(stopped){c.invalidated=true;c.reason='monitor_terminal_new_submit';}
  // A strict new generation may retire only already proved terminal jobs.
  // Resetting the consumed candidate above first prevents dangling proof links.
  const d=root.monitor_work_v1,finished=new Set(Object.values(d.tasks).filter(j=>j.completed_at&&j.terminal_kind==='native_task_registry_stopped').map(j=>j.task_id));
  for(const [key,j]of Object.entries(d.tasks))if(finished.has(j.task_id))delete d.tasks[key];
  for(const [key,j]of Object.entries(d.launches))if(finished.has(j.task_id))delete d.launches[key];
  for(const [key,j]of Object.entries(d.stops))if(finished.has(j.task_id))delete d.stops[key];
 }
 const marker=clean&&hook.tool_name==='Bash'&&hook.command_sha256&&hook.command_sha256!==INITIALIZATION_SHA;
 if(marker&&hook.event==='PreToolUse'){
  if(hook.prompt_id!==c.submit?.prompt_id)invalidate(root,'monitor_anchor_prompt_mismatch');
  else if(c.anchor||c.anchor_pending){if(c.anchor?.tool_use_id!==hook.tool_use_id&&c.anchor_pending?.tool_use_id!==hook.tool_use_id)invalidate(root,'monitor_anchor_invocation_ambiguous');}
  else if(!c.anchor_baseline)invalidate(root,'monitor_anchor_baseline_missing');
  else{const o=c.anchor_baseline.scan.histories[0].command_projection.observation;
   if(o.read_completed_at_ms>=at)invalidate(root,'monitor_anchor_baseline_raced');
   else c.anchor_pending={prompt_id:hook.prompt_id,tool_use_id:hook.tool_use_id,pre_sequence:String(sequence),post_sequence:'0',pre_at_ms:at,post_at_ms:0,command_sha256:hook.command_sha256};}
 }
 if(marker&&hook.event==='PostToolUse'){
  const a=c.anchor_pending;
  if(a&&a.prompt_id===hook.prompt_id&&a.tool_use_id===hook.tool_use_id&&a.command_sha256===hook.command_sha256){
   c.anchor={...a,post_sequence:String(sequence),post_at_ms:at};c.anchor_pending=null;
  }else if(!c.anchor||c.anchor.tool_use_id!==hook.tool_use_id||c.anchor.command_sha256!==hook.command_sha256)invalidate(root,'monitor_anchor_pair_unproved');
 }
 if(hook.event==='PreToolUse'&&!marker&&!c.anchor&&hook.tool_name!=='ToolSearch')invalidate(root,'monitor_anchor_not_initialized');
 if(hook.event==='PostToolUse'&&hook.tool_name==='Monitor'&&result.monitor_launch_acknowledged){
  if(jobs(root).length!==1)invalidate(root,'monitor_terminal_parallel_work_unproved');
  else if(!c.anchor||!c.anchor_baseline)invalidate(root,'monitor_anchor_freshness_unproved');
  else{c.baseline=null;c.proof=null;c.boundary=null;c.invalidated=false;c.reason='monitor_baseline_required';}
 }
 if(hook.event==='PreToolUse'&&hook.tool_name==='TaskStop'&&result.monitor_invocation_observed){
  const x=contexts(root);
  if(!c.baseline||!x||c.baseline.monitor.task_id!==x.monitor.task_id)invalidate(root,'monitor_terminal_baseline_missing');
 }
 if(root.unsupported)invalidate(root,'monitor_terminal_native_activity_unproved');
}
function finalize(root,state,healthy){const c=root.monitor_work_v1.cache,b=c.boundary,p=c.proof;
 if(b&&p&&!anchor(root,state)){invalidate(root,'monitor_terminal_anchor_ambiguous');return false;}
 if(!healthy||root.unsupported||c.invalidated||!b||!p||root.prompt_id!==b.prompt_id||root.source_epoch!==b.source_epoch
  ||c.cursor_sequence!==String(b.sequence)||root.at!==b.at||!root.prompts[b.prompt_id]?.generation_closed)return false;
 const j=root.monitor_work_v1.tasks['task:'+p.task_id];if(!j||jobs(root).length!==1||state.next_sequence>=Number.MAX_SAFE_INTEGER)return false;
 if(Object.values(root.lifecycle_v2.calls).some(v=>!v.closed)||Object.keys(root.lifecycle_v2.gates).length)return false;
 const sequence=++state.next_sequence;
 Object.assign(j,{completed_at:b.at,terminal_kind:'native_task_registry_stopped',sequence,at:b.at});
 Object.assign(root,{state:'done',error:'',sequence,terminal_id:'cowork-monitor-registry-'+sequence,terminal_at:new Date(b.at).toISOString()});
 root.prompts[b.prompt_id].closed=true;c.boundary=null;c.reason='native_registry_terminal_consumed';return true;
}
function copyReadInput(input){
 const context=(v,stop=false)=>exact(v,['prompt_id','tool_use_id','pre_sequence','post_sequence','pre_at_ms','post_at_ms',stop?'input_sha256':'command_sha256','task_id'])
  &&match(UUID,v.prompt_id)&&match(ID,v.tool_use_id)&&match(ID,v.task_id)&&seq(v.pre_sequence)&&seq(v.post_sequence)&&Number(v.pre_sequence)>0&&Number(v.pre_sequence)<Number(v.post_sequence)
  &&positive(v.pre_at_ms)&&positive(v.post_at_ms)&&v.pre_at_ms<=v.post_at_ms&&match(HASH,v[stop?'input_sha256':'command_sha256']);
 if(!exact(input,['version','request','read_sequence',...(Object.hasOwn(input||{},'scan')?['scan']:['error'])])||input.version!==1||!positive(input.read_sequence))throw Error('monitor_stop_input');
 const r=input.request;
 const base=['phase','session_id','enrollment_id','source_epoch','cursor_sequence'];
 const common=plain(r)&&match(UUID,r.session_id)&&match(UUID,r.enrollment_id)&&match(HASH,r.source_epoch)&&seq(r.cursor_sequence);
 const before=common&&exact(r,[...base,'submit'])&&r.phase==='anchor-baseline'&&validSubmit(r.submit);
 const joining=common&&exact(r,[...base,'submit','anchor'])&&r.phase==='anchor-proof'&&validSubmit(r.submit)&&validAnchor(r.anchor)&&r.anchor.prompt_id===r.submit.prompt_id;
 const later=common&&exact(r,[...base,'task_id','monitor','stop','anchor_command_sha256'])
  &&['baseline','terminal'].includes(r.phase)&&match(HASH,r.anchor_command_sha256)&&match(ID,r.task_id)&&context(r.monitor)&&r.monitor.task_id===r.task_id
  &&(r.phase==='baseline'?r.stop===null:context(r.stop,true)&&r.stop.task_id===r.task_id);
 if(!before&&!joining&&!later)throw Error('monitor_stop_request');
 const out={version:1,request:structuredClone(r),read_sequence:input.read_sequence};
 if(Object.hasOwn(input,'scan'))out.scan=copyMonitorStopScan(input.scan);
 else if(['native_read_unavailable','source_closed'].includes(input.error))out.error=input.error;else throw Error('monitor_stop_input');
 return out;
}
function copyWatermark(v,epoch){
 if(!exact(v,['version','source_epoch','database_binding','cache_epoch_sha256','read_completed_at_ms','histories'])||v.version!==1||v.source_epoch!==epoch||!match(HASH,v.source_epoch)
  ||!match(HASH,v.cache_epoch_sha256)||!positive(v.read_completed_at_ms)||!plain(v.histories)||Object.keys(v.histories).length<1||Object.keys(v.histories).length>100)throw Error('monitor_stop_watermark');
 const histories={};for(const [id,h]of Object.entries(v.histories)){
  if(!match(UUID,id)||!exact(h,['cache_owner_sha256','native_entry_sequence','native_value_sha256','body_sha256'])||!match(HASH,h.cache_owner_sha256)
   ||typeof h.native_entry_sequence!=='string'||!/^[1-9][0-9]{0,19}$/.test(h.native_entry_sequence)||!match(HASH,h.native_value_sha256)||!match(HASH,h.body_sha256))throw Error('monitor_stop_watermark');
  histories[id]={...h};
 }
 return {version:1,source_epoch:epoch,database_binding:copyCommandCancelDatabaseBinding(v.database_binding),cache_epoch_sha256:v.cache_epoch_sha256,read_completed_at_ms:v.read_completed_at_ms,histories};
}
function advanceWatermark(root,scan){
 const c=root.monitor_work_v1.cache,old=c.watermark,o=scan.histories[0].command_projection.observation;
 if(old&&(old.source_epoch!==root.source_epoch||!isDeepStrictEqual(old.database_binding,scan.database_binding)||old.cache_epoch_sha256!==o.cache_epoch_sha256
  ||o.read_started_at_ms<old.read_completed_at_ms))throw Error('monitor_stop_watermark_regressed');
 const histories={...(old?.histories||{})};
 for(const p of scan.histories){const q=p.command_projection,ob=q.observation,{observation,...body}=q,h={cache_owner_sha256:q.cache_owner_sha256,native_entry_sequence:ob.native_entry_sequence,native_value_sha256:ob.native_value_sha256,
  body_sha256:createHash('sha256').update(JSON.stringify({coverage:p.coverage,command_projection:body,stops:p.stops})).digest('hex')},before=histories[q.conversation_id];
  if(before&&(before.cache_owner_sha256!==h.cache_owner_sha256||BigInt(h.native_entry_sequence)<BigInt(before.native_entry_sequence)))throw Error('monitor_stop_watermark_regressed');
  if(before&&h.native_entry_sequence===before.native_entry_sequence&&(h.native_value_sha256!==before.native_value_sha256||h.body_sha256!==before.body_sha256))throw Error('monitor_stop_watermark_entry_conflict');
  histories[q.conversation_id]=h;
 }
 if(Object.keys(histories).length>100)throw Error('monitor_stop_watermark_capacity');
 c.watermark={version:1,source_epoch:root.source_epoch,database_binding:scan.database_binding,cache_epoch_sha256:o.cache_epoch_sha256,read_completed_at_ms:o.read_completed_at_ms,histories};
}
function read(root,state,input,at,healthy){
 const c=root.monitor_work_v1.cache,expected=request(root,state),refuse=reason=>{invalidate(root,reason);if(jobs(root).length)Object.assign(root,{state:'unknown',error:reason,terminal_id:'',terminal_at:''});return {ok:false,error:reason};};
 if(!expected||!isDeepStrictEqual(expected,input.request))return {ok:false,error:'monitor_stop_stale_read'};
 if(!healthy||root.unsupported)return refuse('monitor_stop_source_expired');
 if(input.read_sequence<=c.read_sequence)return refuse('monitor_stop_read_regressed');c.read_sequence=input.read_sequence;
 if(Object.hasOwn(input,'error'))return refuse(['native_read_unavailable','source_closed'].includes(input.error)?input.error:'monitor_stop_input');
 let scan;try{scan=copyMonitorStopScan(input.scan);}catch{return refuse('monitor_stop_projection_invalid');}
 const observation=scan.histories[0].command_projection.observation;
 if(observation.read_completed_at_ms>at)return refuse('monitor_stop_read_clock');
 try{advanceWatermark(root,scan);}catch(e){return refuse(e.message);}
 const binding={session_id:root.session_id,source_epoch:root.source_epoch};
 if(expected.phase==='anchor-baseline'){
  const result=fence.captureMonitorAnchorBaseline({binding,submit:expected.submit,scan});
  if(!result.ok)return refuse(result.reason);c.anchor_baseline=result.baseline;c.reason=result.reason;return {ok:true,monitor_stop:{reason:result.reason}};
 }
 if(expected.phase==='anchor-proof'){
  const result=fence.captureMonitorAnchorProof({binding,anchor_baseline:c.anchor_baseline,anchor:c.anchor,scan});
  if(!result.ok){if(['monitor_anchor_not_retained','monitor_anchor_result_not_retained','monitor_anchor_no_new_native_entry'].includes(result.reason)){c.reason=result.reason;return {ok:true,monitor_stop:{reason:result.reason}};}return refuse(result.reason);}c.anchor_proof=result.proof;c.reason=result.reason;return {ok:true,monitor_stop:{reason:result.reason,anchor_proof:result.proof}};
 }
 if(expected.phase==='baseline'){
  const qualified=fence.captureMonitorAnchorProof({binding,anchor_baseline:c.anchor_baseline,anchor:c.anchor,scan});
  if(!qualified.ok)return refuse(qualified.reason);
  const old=c.anchor_proof,next=qualified.proof;
  if(!old||['native_human_id','native_anchor_message_id','native_anchor_tool_use_id','native_anchor_index','native_anchor_ordinal'].some(k=>next[k]!==old[k])
    ||!isDeepStrictEqual(next.binding,old.binding)||!isDeepStrictEqual(next.database_binding,old.database_binding)
    ||next.observation.cache_epoch_sha256!==old.observation.cache_epoch_sha256||next.observation.read_started_at_ms<old.observation.read_completed_at_ms
    ||BigInt(next.observation.native_entry_sequence)<BigInt(old.observation.native_entry_sequence))return refuse('monitor_anchor_qualified_identity_changed');
  const result=fence.captureMonitorStopBaseline({binding,monitor:expected.monitor,scan,anchor_command_sha256:expected.anchor_command_sha256,anchor_baseline:c.anchor_baseline,anchor:c.anchor});
  if(!result.ok)return refuse(result.reason);c.baseline=result.baseline;c.reason=result.reason;return {ok:true,monitor_stop:{reason:result.reason}};
 }
 const result=fence.evaluateMonitorStop({binding,monitor:expected.monitor,stop:expected.stop,baseline:c.baseline,scan,anchor_command_sha256:expected.anchor_command_sha256});
 c.reason=result.reason;
 if(result.state_candidate==='registry_stopped'){
  c.proof=fence.copyMonitorStopProof(result);finalize(root,state,healthy);return {ok:true,monitor_stop:result};
 }
 if(!['monitor_stop_no_new_native_entry','monitor_stop_launch_not_flushed','monitor_stop_terminal_not_retained'].includes(result.reason))return refuse(result.reason);
 return {ok:true,monitor_stop:result};
}
module.exports={initial,validate,request,boundary,observe,read,finalize,invalidate,copyReadInput,migrateLegacy,copyWatermark,cleanupDiagnostic};
