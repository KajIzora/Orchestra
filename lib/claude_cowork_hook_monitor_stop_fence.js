'use strict';
// Native registry-terminal proof only. Does not attest that an OS process exited.
const {createHash}=require('node:crypto');
const {types,isDeepStrictEqual}=require('node:util');
const {projectRetainedCommand,copyRetainedCoverage,copyRetainedCommandProjection}=require('./claude_cowork_hook_retained_command_projection');
const UUID=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i,HASH=/^[a-f0-9]{64}$/,ID=/^[A-Za-z0-9_.:-]{1,200}$/;
const SCOPE='native_task_registry_terminal',MAX_PROJECTION_BYTES=128*1024;
const sha=v=>createHash('sha256').update(v).digest('hex');
const match=(r,v)=>typeof v==='string'&&r.test(v);
const fail=r=>{throw Error(r);};
function exact(v,keys){return !!v&&typeof v==='object'&&!Array.isArray(v)&&!types.isProxy(v)
 &&[Object.prototype,null].includes(Object.getPrototypeOf(v))&&Reflect.ownKeys(v).length===keys.length
 &&keys.every(k=>{const d=Object.getOwnPropertyDescriptor(v,k);return d&&Object.hasOwn(d,'value')&&d.enumerable;});}
function array(v,max){return Array.isArray(v)&&!types.isProxy(v)&&Object.getPrototypeOf(v)===Array.prototype&&v.length<=max
 &&Reflect.ownKeys(v).length===v.length+1&&Array.from({length:v.length},(_,i)=>Object.getOwnPropertyDescriptor(v,i)).every(d=>d&&Object.hasOwn(d,'value')&&d.enumerable);}
function projectClaudeCoworkMonitorStopCacheRecord(input){
 const {command_projection,coverage,record}=projectRetainedCommand(input),stops=[];
 const rawCalls=new Map(record.tree.messages.flatMap(m=>m.content.filter(b=>b.type==='tool_use').map(b=>[b.id,b])));
 for(const m of record.tree.messages)for(const result of m.content.filter(b=>b.type==='tool_result'&&rawCalls.get(b.tool_use_id)?.name==='TaskStop')){
  const call=rawCalls.get(result.tool_use_id),keys=Object.keys(call.input||{});
  const target=keys.length===1&&['summary','task_id'].includes(keys[0])&&match(ID,call.input[keys[0]])?call.input[keys[0]]:null;
  let value;try{if(array(result.content,1)&&result.content.length===1&&exact(result.content[0],['type','text'])&&result.content[0].type==='text'
   &&typeof result.content[0].text==='string'&&Buffer.byteLength(result.content[0].text)<=128*1024)value=JSON.parse(result.content[0].text);}catch{}
  const shape=exact(value,['message','task_id','task_type','command']),task_id=shape&&match(ID,value.task_id)?value.task_id:null,
   command=shape&&typeof value.command==='string'&&Buffer.byteLength(value.command)<=65536?value.command:null;
  stops.push({message_id:m.uuid,native_tool_use_id:result.tool_use_id,target_task_id:target,result_task_id:task_id,
   task_type:shape&&value.task_type==='local_bash'?'local_bash':'other',command_sha256:command===null?null:sha(command),
   success:shape&&result.is_error===false&&target!==null&&target===task_id&&value.task_type==='local_bash'&&command!==null
    &&value.message===`Successfully stopped task: ${task_id} (${command})`,is_error:result.is_error!==false});
 }
 return copyClaudeCoworkMonitorStopProjection({version:2,coverage,command_projection,stops,projection_sha256:sha(JSON.stringify({coverage,command_projection,stops}))});
}
function copyClaudeCoworkMonitorStopProjection(value){
 if(!exact(value,['version','coverage','command_projection','stops','projection_sha256'])||value.version!==2||!array(value.stops,256)||!match(HASH,value.projection_sha256))fail('monitor_stop_projection_schema');
 const coverage=copyRetainedCoverage(value.coverage),command_projection=copyRetainedCommandProjection(value.command_projection,coverage),stops=[],seen=new Set();
 for(const r of value.stops){if(!exact(r,['message_id','native_tool_use_id','target_task_id','result_task_id','task_type','command_sha256','success','is_error'])
   ||!match(UUID,r.message_id)||!match(ID,r.native_tool_use_id)||seen.has(r.native_tool_use_id)
   ||![r.target_task_id,r.result_task_id].every(v=>v===null||match(ID,v))||!['local_bash','other'].includes(r.task_type)
   ||r.command_sha256!==null&&!match(HASH,r.command_sha256)||typeof r.success!=='boolean'||typeof r.is_error!=='boolean'
   ||r.success&&(r.is_error||r.task_type!=='local_bash'||r.target_task_id===null||r.target_task_id!==r.result_task_id||r.command_sha256===null))fail('monitor_stop_projection_result');
  const message=command_projection.messages.find(m=>m.message_id===r.message_id),result=message?.results.find(c=>c.tool_use_id===r.native_tool_use_id&&c.tool_name==='TaskStop');
  if(!result||result.is_error!==r.is_error)fail('monitor_stop_projection_owner');seen.add(r.native_tool_use_id);stops.push({...r});}
 const out={version:2,coverage,command_projection,stops,projection_sha256:value.projection_sha256};
 if(out.projection_sha256!==sha(JSON.stringify({coverage,command_projection,stops}))||Buffer.byteLength(JSON.stringify(out))>MAX_PROJECTION_BYTES)fail('monitor_stop_projection_integrity');return out;
}
module.exports={SCOPE,MAX_PROJECTION_BYTES,projectClaudeCoworkMonitorStopCacheRecord,copyClaudeCoworkMonitorStopProjection};

const seq=v=>typeof v==='string'&&/^[1-9][0-9]{0,19}$/.test(v),positive=v=>Number.isSafeInteger(v)&&v>0;
function copyBinding(v){if(!(exact(v,['session_id','source_epoch'])||exact(v,['session_id','source_epoch','conversation_id','cache_owner_sha256']))||!match(UUID,v.session_id)||!match(HASH,v.source_epoch)
 ||Object.hasOwn(v,'conversation_id')&&(!match(UUID,v.conversation_id)||!match(HASH,v.cache_owner_sha256)))fail('monitor_stop_binding');return{...v};}
function copyContext(v,stop=false){const keys=['prompt_id','tool_use_id','pre_sequence','post_sequence','pre_at_ms','post_at_ms',stop?'input_sha256':'command_sha256','task_id'];
 if(!exact(v,keys)||!match(UUID,v.prompt_id)||!match(ID,v.tool_use_id)||!match(ID,v.task_id)||!match(HASH,v[stop?'input_sha256':'command_sha256'])||!seq(v.pre_sequence)||!seq(v.post_sequence)
  ||BigInt(v.pre_sequence)>=BigInt(v.post_sequence)||!positive(v.pre_at_ms)||!positive(v.post_at_ms)||v.pre_at_ms>v.post_at_ms)fail('monitor_stop_context');return{...v};}
function checkedScan(v){return require('./claude_cowork_hook_monitor_stop_source').copyMonitorStopScan(v);}
function occurrences(scan,hash){return scan.histories.flatMap(p=>p.command_projection.messages.flatMap((m,index)=>m.calls.map((c,ordinal)=>({c,ordinal})).filter(x=>x.c.command_sha256===hash).map(({c,ordinal})=>({p,m,c,index,ordinal}))));}
function joinAnchor(scan,binding,anchor){const anchors=occurrences(scan,anchor);if(!anchors.length)fail('monitor_anchor_not_retained');if(anchors.length!==1)fail('monitor_stop_anchor_ambiguous');const a=anchors[0],p=a.p.command_projection;
 if(a.c.tool_name!=='Bash'||a.c.unsupported||a.m.unsupported)fail('monitor_stop_anchor_unsupported');if(p.messages.some(m=>m.unsupported&&m.results.some(r=>r.tool_use_id===a.c.tool_use_id)))fail('monitor_stop_anchor_unsupported');const ownResults=p.messages.flatMap(m=>m.root_id===a.m.root_id?m.results.filter(r=>r.tool_use_id===a.c.tool_use_id):[]);if(!ownResults.length)fail('monitor_anchor_result_not_retained');if(ownResults.some(r=>r.is_error||r.cancelled))fail('monitor_stop_anchor_unsupported');
 if(Object.hasOwn(binding,'conversation_id')&&(binding.conversation_id!==p.conversation_id||binding.cache_owner_sha256!==p.cache_owner_sha256))fail('monitor_stop_native_owner_changed');
 return{projection:a.p,anchor:a,binding:{session_id:binding.session_id,source_epoch:binding.source_epoch,conversation_id:p.conversation_id,cache_owner_sha256:p.cache_owner_sha256}};
}
function joinScan(scan,binding,anchor,monitor){const joined=joinAnchor(scan,binding,anchor),a=joined.anchor,p=joined.projection.command_projection;
 const calls=occurrences(scan,monitor.command_sha256);if(calls.length>1)fail('monitor_stop_command_ambiguous');const call=calls[0];
 if(call&&(call.p.command_projection.conversation_id!==p.conversation_id||call.c.tool_name!=='Bash'||call.c.unsupported||call.m.unsupported||(call.index<a.index||call.index===a.index&&call.ordinal<=a.ordinal)))fail('monitor_stop_command_owner');return{...joined,command:call||null};
}
function observation(p){return p.command_projection.observation;}
function copySubmit(v){if(!exact(v,['prompt_id','sequence','at_ms'])||!match(UUID,v.prompt_id)||!seq(v.sequence)||!positive(v.at_ms))fail('monitor_anchor_submit');return{...v};}
function copyAnchor(v){if(!exact(v,['prompt_id','tool_use_id','pre_sequence','post_sequence','pre_at_ms','post_at_ms','command_sha256'])||!match(UUID,v.prompt_id)||!match(ID,v.tool_use_id)||!match(HASH,v.command_sha256)||!seq(v.pre_sequence)||!seq(v.post_sequence)||BigInt(v.pre_sequence)>=BigInt(v.post_sequence)||!positive(v.pre_at_ms)||!positive(v.post_at_ms)||v.pre_at_ms>v.post_at_ms)fail('monitor_anchor_context');return{...v};}
function copyMonitorAnchorBaseline(v){if(!exact(v,['version','binding','submit','scan'])||v.version!==1||!exact(v.binding,['session_id','source_epoch']))fail('monitor_anchor_baseline_schema');const binding=copyBinding(v.binding),submit=copySubmit(v.submit),scan=checkedScan(v.scan),o=observation(scan.histories[0]);if(o.read_started_at_ms<submit.at_ms||o.read_completed_at_ms-o.read_started_at_ms>2000)fail('monitor_anchor_baseline_clock');return{version:1,binding,submit,scan};}
function captureMonitorAnchorBaseline(input){try{if(!exact(input,['binding','submit','scan']))fail('monitor_anchor_baseline_input');return{ok:true,reason:'anchor_baseline_captured',baseline:copyMonitorAnchorBaseline({version:1,...input})};}catch(e){return{ok:false,reason:/^[a-z_]+$/.test(e.message)?e.message:'monitor_anchor_baseline_invalid'};}}
function stableRetainedDelta(before,after){const b=before.command_projection,p=after.command_projection,bc=before.coverage,pc=after.coverage;
 if(pc.floor_index<bc.floor_index||pc.tree_size<bc.tree_size||pc.floor_index>bc.tree_size)fail('monitor_anchor_window_disconnected');
 if(pc.floor_index===bc.tree_size&&pc.first_parent_message_id!==b.messages.at(-1).message_id)fail('monitor_anchor_window_disconnected');
 for(const [i,m]of b.messages.entries()){const nativeIndex=bc.floor_index+i;if(nativeIndex<pc.floor_index)continue;const n=p.messages[nativeIndex-pc.floor_index];if(!n||['message_id','parent_message_id','root_id','sender','unsupported'].some(k=>n[k]!==m[k])||m.stop_reason!=='other'&&n.stop_reason!==m.stop_reason)fail('monitor_anchor_message_changed');for(const [j,c] of m.calls.entries())if(!isDeepStrictEqual(n.calls[j],c))fail('monitor_anchor_call_changed');for(const [j,r] of m.results.entries())if(!isDeepStrictEqual(n.results[j],r))fail('monitor_anchor_result_changed');}
 for(const h of b.humans){if(!p.messages.some(m=>m.message_id===h.message_id))continue;if(!p.humans.some(n=>isDeepStrictEqual(n,h)))fail('monitor_anchor_human_changed');}
}
function validateFreshAnchor(binding,monitor,scan,anchorBaseline,anchor,joined){const ab=copyMonitorAnchorBaseline(anchorBaseline),a=copyAnchor(anchor),s=ab.submit;
 if(ab.binding.session_id!==binding.session_id||ab.binding.source_epoch!==binding.source_epoch||a.command_sha256!==joined.anchor.c.command_sha256||a.prompt_id!==s.prompt_id||BigInt(a.pre_sequence)<=BigInt(s.sequence)||monitor&&(BigInt(a.post_sequence)>=BigInt(monitor.pre_sequence)||a.post_at_ms>monitor.pre_at_ms)||a.pre_at_ms<s.at_ms)fail('monitor_anchor_sdk_context');
 const oldTime=observation(ab.scan.histories[0]);if(oldTime.read_completed_at_ms>=a.pre_at_ms||a.post_at_ms-oldTime.read_completed_at_ms>75000)fail('monitor_anchor_boundary_clock');
 if(!isDeepStrictEqual(ab.scan.database_binding,scan.database_binding))fail('monitor_anchor_database_changed');
 if(ab.scan.histories.some(h=>h.command_projection.messages.some(m=>m.calls.some(c=>c.command_sha256===a.command_sha256))))fail('monitor_anchor_already_retained');
 const before=ab.scan.histories.find(h=>h.command_projection.conversation_id===joined.binding.conversation_id);if(!before)fail('monitor_anchor_owned_frontier_missing');
 const b=before.command_projection,p=joined.projection.command_projection,o=p.observation,bo=b.observation;if(b.cache_owner_sha256!==p.cache_owner_sha256||o.cache_epoch_sha256!==bo.cache_epoch_sha256||o.read_started_at_ms<bo.read_completed_at_ms||BigInt(o.native_entry_sequence)<=BigInt(bo.native_entry_sequence))fail('monitor_anchor_native_epoch_or_sequence');
 stableRetainedDelta(before,joined.projection);
 const nativeIndex=joined.projection.coverage.floor_index+joined.anchor.index,frontier=before.coverage.tree_size-1;
 if(nativeIndex<frontier||nativeIndex===frontier&&(joined.anchor.m.message_id!==b.messages.at(-1).message_id||joined.anchor.ordinal<b.messages.at(-1).calls.length))fail('monitor_anchor_not_appended');
 if(b.messages.some(m=>m.calls.some(c=>c.tool_use_id===joined.anchor.c.tool_use_id)))fail('monitor_anchor_call_already_retained');
 return{anchor_baseline:ab,anchor:a};
}
const ANCHOR_PROOF_KEYS=['version','binding','anchor','anchor_baseline_projection_sha256','anchor_projection_sha256','native_human_id','native_anchor_message_id','native_anchor_tool_use_id','native_anchor_index','native_anchor_ordinal','coverage','database_binding','observation','proof_sha256'];
function copyMonitorAnchorProof(v){if(!exact(v,ANCHOR_PROOF_KEYS)||v.version!==1)fail('monitor_anchor_proof_schema');const binding=copyBinding(v.binding),anchor=copyAnchor(v.anchor),coverage=copyRetainedCoverage(v.coverage),database_binding=require('./claude_cowork_hook_command_cancel_source').copyCommandCancelDatabaseBinding(v.database_binding);
 if(!Object.hasOwn(binding,'conversation_id')||!['native_human_id','native_anchor_message_id'].every(k=>match(UUID,v[k]))||!match(ID,v.native_anchor_tool_use_id)||!['anchor_baseline_projection_sha256','anchor_projection_sha256','proof_sha256'].every(k=>match(HASH,v[k]))||!Number.isSafeInteger(v.native_anchor_index)||v.native_anchor_index<coverage.floor_index||v.native_anchor_index>=coverage.tree_size||!Number.isSafeInteger(v.native_anchor_ordinal)||v.native_anchor_ordinal<0||v.native_anchor_ordinal>255)fail('monitor_anchor_proof_identity');
 const o=v.observation;if(!exact(o,['read_started_at_ms','read_completed_at_ms','native_entry_sequence','native_value_sha256','cache_epoch_sha256'])||!positive(o.read_started_at_ms)||!positive(o.read_completed_at_ms)||o.read_started_at_ms<anchor.post_at_ms||o.read_completed_at_ms<o.read_started_at_ms||o.read_completed_at_ms-o.read_started_at_ms>2000||!seq(o.native_entry_sequence)||!match(HASH,o.native_value_sha256)||!match(HASH,o.cache_epoch_sha256))fail('monitor_anchor_proof_observation');
 const out={version:1,binding,anchor,anchor_baseline_projection_sha256:v.anchor_baseline_projection_sha256,anchor_projection_sha256:v.anchor_projection_sha256,native_human_id:v.native_human_id,native_anchor_message_id:v.native_anchor_message_id,native_anchor_tool_use_id:v.native_anchor_tool_use_id,native_anchor_index:v.native_anchor_index,native_anchor_ordinal:v.native_anchor_ordinal,coverage,database_binding,observation:{...o}};if(sha(JSON.stringify(out))!==v.proof_sha256)fail('monitor_anchor_proof_integrity');return{...out,proof_sha256:v.proof_sha256};}
function captureMonitorAnchorProof(input){try{if(!exact(input,['binding','anchor_baseline','anchor','scan']))fail('monitor_anchor_proof_input');const binding=copyBinding(input.binding),scan=checkedScan(input.scan),anchor=copyAnchor(input.anchor),joined=joinAnchor(scan,binding,anchor.command_sha256);validateFreshAnchor(binding,null,scan,input.anchor_baseline,anchor,joined);const o=observation(joined.projection),before=input.anchor_baseline.scan.histories.find(p=>p.command_projection.conversation_id===joined.binding.conversation_id),proof={version:1,binding:joined.binding,anchor,anchor_baseline_projection_sha256:before.projection_sha256,anchor_projection_sha256:joined.projection.projection_sha256,native_human_id:joined.anchor.m.root_id,native_anchor_message_id:joined.anchor.m.message_id,native_anchor_tool_use_id:joined.anchor.c.tool_use_id,native_anchor_index:joined.projection.coverage.floor_index+joined.anchor.index,native_anchor_ordinal:joined.anchor.ordinal,coverage:joined.projection.coverage,database_binding:scan.database_binding,observation:o};return{ok:true,reason:'fresh_native_anchor_proved',proof:copyMonitorAnchorProof({...proof,proof_sha256:sha(JSON.stringify(proof))})};}catch(e){return{ok:false,reason:/^[a-z_]+$/.test(e.message)?e.message:'monitor_anchor_proof_invalid'};}}
function copyMonitorStopBaseline(v){
 if(!exact(v,['version','binding','monitor','anchor_command_sha256','scan','anchor_baseline','anchor'])||v.version!==1||!match(HASH,v.anchor_command_sha256))fail('monitor_stop_baseline_schema');
 const binding=copyBinding(v.binding),monitor=copyContext(v.monitor),scan=checkedScan(v.scan);
 if(!Object.hasOwn(binding,'conversation_id'))fail('monitor_stop_baseline_binding');
 const joined=joinScan(scan,binding,v.anchor_command_sha256,monitor),fresh=validateFreshAnchor(binding,monitor,scan,v.anchor_baseline,v.anchor,joined),o=observation(joined.projection);
 if(o.read_started_at_ms<monitor.post_at_ms||o.read_completed_at_ms-o.read_started_at_ms>2000)fail('monitor_stop_baseline_clock');
 if(scan.histories.some(p=>p.stops.some(s=>s.target_task_id===monitor.task_id||s.result_task_id===monitor.task_id)))fail('monitor_stop_already_in_baseline');
 return{version:1,binding,monitor,anchor_command_sha256:v.anchor_command_sha256,scan,...fresh};
}
function captureMonitorStopBaseline(input){try{
 if(!exact(input,['binding','monitor','scan','anchor_command_sha256','anchor_baseline','anchor'])||!match(HASH,input.anchor_command_sha256))fail('monitor_stop_baseline_input');
 const binding=copyBinding(input.binding),monitor=copyContext(input.monitor),scan=checkedScan(input.scan),joined=joinScan(scan,binding,input.anchor_command_sha256,monitor);
 const baseline=copyMonitorStopBaseline({version:1,binding:joined.binding,monitor,anchor_command_sha256:input.anchor_command_sha256,scan,anchor_baseline:input.anchor_baseline,anchor:input.anchor});
 return{ok:true,reason:'baseline_captured',baseline};
 }catch(e){return{ok:false,reason:/^[a-z_]+$/.test(e.message)?e.message:'monitor_stop_baseline_invalid'};}}
const PROOF_KEYS=['state_candidate','reason','scope','currentness_claim','session_id','source_epoch','conversation_id','cache_owner_sha256','task_id','monitor_prompt_id','monitor_sdk_tool_use_id','monitor_pre_sequence','monitor_post_sequence','stop_prompt_id','stop_sdk_tool_use_id','stop_pre_sequence','stop_post_sequence','monitor_command_sha256','native_human_id','native_stop_human_id','native_monitor_tool_use_id','native_stop_assistant_id','native_stop_tool_use_id','baseline_projection_sha256','native_projection_sha256','native_value_sha256','native_entry_sequence','observed_at_ms','terminal_projection_sha256'];
function copyMonitorStopProof(v){
 if(!exact(v,PROOF_KEYS)||v.state_candidate!=='registry_stopped'||v.reason!=='new_exact_native_task_stop'||v.scope!==SCOPE||v.currentness_claim!==false)fail('monitor_stop_proof_schema');
 for(const k of ['session_id','conversation_id','monitor_prompt_id','stop_prompt_id','native_human_id','native_stop_human_id','native_stop_assistant_id'])if(!match(UUID,v[k]))fail('monitor_stop_proof_identity');
 for(const k of ['source_epoch','cache_owner_sha256','monitor_command_sha256','baseline_projection_sha256','native_projection_sha256','native_value_sha256','terminal_projection_sha256'])if(!match(HASH,v[k]))fail('monitor_stop_proof_digest');
 for(const k of ['task_id','monitor_sdk_tool_use_id','stop_sdk_tool_use_id','native_monitor_tool_use_id','native_stop_tool_use_id'])if(!match(ID,v[k]))fail('monitor_stop_proof_identity');
 for(const k of ['monitor_pre_sequence','monitor_post_sequence','stop_pre_sequence','stop_post_sequence','native_entry_sequence'])if(!seq(v[k]))fail('monitor_stop_proof_sequence');
 if(!(BigInt(v.monitor_pre_sequence)<BigInt(v.monitor_post_sequence)&&BigInt(v.monitor_post_sequence)<BigInt(v.stop_pre_sequence)&&BigInt(v.stop_pre_sequence)<BigInt(v.stop_post_sequence))||!positive(v.observed_at_ms))fail('monitor_stop_proof_sequence');
 const out={...v};delete out.terminal_projection_sha256;if(sha(JSON.stringify(out))!==v.terminal_projection_sha256)fail('monitor_stop_proof_integrity');return{...v};
}
function evaluateMonitorStop(input){const unknown=reason=>({state_candidate:'unknown',reason,scope:SCOPE,currentness_claim:false});try{
 if(!exact(input,['binding','monitor','stop','baseline','scan','anchor_command_sha256'])||!match(HASH,input.anchor_command_sha256))fail('monitor_stop_evaluation_input');
 const binding=copyBinding(input.binding),monitor=copyContext(input.monitor),stop=copyContext(input.stop,true),baseline=copyMonitorStopBaseline(input.baseline),scan=checkedScan(input.scan);
 if(baseline.binding.session_id!==binding.session_id||baseline.binding.source_epoch!==binding.source_epoch||baseline.anchor_command_sha256!==input.anchor_command_sha256
  ||!isDeepStrictEqual(baseline.monitor,monitor)||stop.task_id!==monitor.task_id||BigInt(stop.pre_sequence)<=BigInt(monitor.post_sequence)||stop.pre_at_ms<monitor.post_at_ms)fail('monitor_stop_context_changed');
 const old=joinScan(baseline.scan,baseline.binding,input.anchor_command_sha256,monitor),now=joinScan(scan,binding,input.anchor_command_sha256,monitor),p=now.projection.command_projection,b=old.projection.command_projection,o=p.observation,bo=b.observation;
 if(!isDeepStrictEqual(now.binding,baseline.binding)||!isDeepStrictEqual(scan.database_binding,baseline.scan.database_binding))fail('monitor_stop_native_owner_changed');
 if(bo.read_completed_at_ms>=stop.pre_at_ms||o.read_started_at_ms<stop.post_at_ms||o.read_completed_at_ms-o.read_started_at_ms>2000||o.read_completed_at_ms-bo.read_completed_at_ms>75000)fail('monitor_stop_read_window');
 if(o.cache_epoch_sha256!==bo.cache_epoch_sha256||o.read_started_at_ms<bo.read_completed_at_ms||BigInt(o.native_entry_sequence)<BigInt(bo.native_entry_sequence))fail('monitor_stop_read_regressed');
 if(o.native_entry_sequence===bo.native_entry_sequence){if(o.native_value_sha256!==bo.native_value_sha256||p.record_projection_sha256!==b.record_projection_sha256||!isDeepStrictEqual(now.projection.coverage,old.projection.coverage)||!isDeepStrictEqual(now.projection.stops,old.projection.stops))fail('monitor_stop_entry_conflict');return unknown('monitor_stop_no_new_native_entry');}
 if(now.anchor.c.tool_use_id!==old.anchor.c.tool_use_id||now.anchor.m.message_id!==old.anchor.m.message_id||now.projection.coverage.floor_index+now.anchor.index!==old.projection.coverage.floor_index+old.anchor.index)fail('monitor_anchor_identity_changed');
 const floor=now.projection.coverage.floor_index,oldFloor=old.projection.coverage.floor_index;if(floor<oldFloor||now.projection.coverage.tree_size<old.projection.coverage.tree_size)fail('monitor_stop_window_regressed');
 for(const h of b.humans.filter(h=>p.messages.some(m=>m.message_id===h.message_id))){const next=p.humans.find(n=>n.message_id===h.message_id);if(!next||!isDeepStrictEqual(next,h))fail('monitor_stop_human_identity_changed');}
 for(const [oldIndex,m] of b.messages.entries()){if(oldFloor+oldIndex<floor)continue;const next=p.messages.find(n=>n.message_id===m.message_id);if(!next||['message_id','parent_message_id','root_id','sender','unsupported'].some(k=>next[k]!==m[k])||m.stop_reason!=='other'&&next.stop_reason!==m.stop_reason)fail('monitor_stop_message_identity_changed');
  for(const [j,c] of m.calls.entries())if(!isDeepStrictEqual(next.calls[j],c))fail('monitor_stop_invocation_changed');for(const [j,r] of m.results.entries())if(!isDeepStrictEqual(next.results[j],r))fail('monitor_stop_result_changed');}
 if(!now.command)return unknown('monitor_stop_launch_not_flushed');
 if(old.command&&(old.command.c.tool_use_id!==now.command.c.tool_use_id||old.command.m.message_id!==now.command.m.message_id))fail('monitor_stop_launch_identity_changed');
 const candidates=now.projection.stops.filter(s=>s.target_task_id===monitor.task_id||s.result_task_id===monitor.task_id);
 if(!candidates.length)return unknown('monitor_stop_terminal_not_retained');if(candidates.length!==1)fail('monitor_stop_terminal_ambiguous');const terminal=candidates[0];
 if(!terminal.success||terminal.is_error||terminal.task_type!=='local_bash'||terminal.target_task_id!==monitor.task_id||terminal.result_task_id!==monitor.task_id||terminal.command_sha256!==monitor.command_sha256)fail('monitor_stop_terminal_not_success');
 if(b.messages.some(m=>m.calls.some(c=>c.tool_use_id===terminal.native_tool_use_id)))fail('monitor_stop_call_already_in_baseline');
 const message=p.messages.find(m=>m.message_id===terminal.message_id),callMessage=p.messages.find(m=>m.calls.some(c=>c.tool_use_id===terminal.native_tool_use_id));
 if(!message||!callMessage||message.unsupported||callMessage.unsupported||message.root_id!==callMessage.root_id||(p.messages.indexOf(callMessage)<now.command.index||callMessage===now.command.m&&callMessage.calls.findIndex(c=>c.tool_use_id===terminal.native_tool_use_id)<=now.command.ordinal)||p.latest_human_id!==callMessage.root_id)fail('monitor_stop_terminal_owner');
 const proof={state_candidate:'registry_stopped',reason:'new_exact_native_task_stop',scope:SCOPE,currentness_claim:false,session_id:binding.session_id,source_epoch:binding.source_epoch,conversation_id:p.conversation_id,cache_owner_sha256:p.cache_owner_sha256,task_id:monitor.task_id,
  monitor_prompt_id:monitor.prompt_id,monitor_sdk_tool_use_id:monitor.tool_use_id,monitor_pre_sequence:monitor.pre_sequence,monitor_post_sequence:monitor.post_sequence,stop_prompt_id:stop.prompt_id,stop_sdk_tool_use_id:stop.tool_use_id,stop_pre_sequence:stop.pre_sequence,stop_post_sequence:stop.post_sequence,
  monitor_command_sha256:monitor.command_sha256,native_human_id:now.command.m.root_id,native_stop_human_id:message.root_id,native_monitor_tool_use_id:now.command.c.tool_use_id,native_stop_assistant_id:terminal.message_id,native_stop_tool_use_id:terminal.native_tool_use_id,baseline_projection_sha256:old.projection.projection_sha256,native_projection_sha256:now.projection.projection_sha256,native_value_sha256:o.native_value_sha256,native_entry_sequence:o.native_entry_sequence,observed_at_ms:o.read_completed_at_ms};
 return copyMonitorStopProof({...proof,terminal_projection_sha256:sha(JSON.stringify(proof))});
 }catch(e){return unknown(/^[a-z_]+$/.test(e.message)?e.message:'monitor_stop_native_invalid');}}
Object.assign(module.exports,{captureMonitorAnchorBaseline,copyMonitorAnchorBaseline,captureMonitorAnchorProof,copyMonitorAnchorProof,captureMonitorStopBaseline,copyMonitorStopBaseline,evaluateMonitorStop,copyMonitorStopProof});
