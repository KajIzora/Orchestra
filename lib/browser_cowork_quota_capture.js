'use strict';
// Operator checkpoint composition. Native expectations never come from HTTP.
const C=require('./browser_cowork_quota_capture_contract');
const {isDeepStrictEqual}=require('node:util');
const {createServedInformationCapture}=require('./served_information_capture');
const check=(x,m)=>{if(!x)throw Error(m);};
function safeBase(v){const u=new URL(v);check(u.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(u.hostname)&&u.port&&u.port!=='47824'&&!u.username&&!u.password&&u.pathname==='/'&&!u.search&&!u.hash,'dev/disposable loopback only');return u.origin;}
function future(){return {activation_date:'2026-10-08',phase:'any',max_age_ms:30000,conditions:Object.fromEntries(C.FACTS.map(k=>[k,{type:'boolean',equals:true}])),required_native_fields:[...C.FIELDS]};}
function context(binding,conditions){return {route:C.ROUTE,frontend:C.ROUTE,execution_route:'browser',source:'local',binding:C.copy(binding),conditions:C.copy(conditions),exercises:{child:false,terminal:false}};}
async function captureBrowserCoworkQuota(input,{apiBase,fetchImpl=fetch,readIndependentSourceFacts,currentIndependentSourceFacts,now=Date.now,token=''}={}){
 // Freeze all independent expectations before ANY callback/await.
 const x=C.copy(input),base=safeBase(apiBase),expected=C.nativeValueFromCheckpoint(x.native_rows,{nativeCse:x.native_cse});
 check(typeof readIndependentSourceFacts==='function'&&typeof currentIndependentSourceFacts==='function'&&typeof x.project_id==='string'&&typeof x.task_id==='string','root-owned opaque facts capability required');
 const receipt=await readIndependentSourceFacts(x.task_id,expected);check(receipt?.kind==='browser-cowork-quota-capture-facts','independent native source unknown');
 const first=C.copy(receipt),conditions=first.conditions;
 if(conditions.own_actual_browser_Cowork_watch===true&&conditions.metadata_consent===false){check(currentIndependentSourceFacts(receipt)===true,'policy/owner changed');return [{type:'served_information_context',context:{route:C.ROUTE,frontend:C.ROUTE,execution_route:'browser',source:'local',binding:C.copy(first.policy_binding),conditions,exercises:{child:false,terminal:false}},t_ms:Date.parse(first.observed_at)}];}
 check(C.FACTS.every(k=>conditions[k]===true)&&C.bindingValid(first.binding),'independent applicability incomplete');
 const binding=first.binding;check(binding.task_id===x.task_id&&C.valueValid(expected,binding),'checkpoint/source query differs');
 let last=Date.parse(first.observed_at);check(Number.isSafeInteger(last),'checkpoint observation clock');
 const clock=()=>{const n=now();check(Number.isSafeInteger(n)&&n>=last,'capture rollback');last=n;return n;};
 const get=async route=>{const res=await fetchImpl(base+route,{headers:token?{'X-Browser-Chat-Token':token}:{},redirect:'error',signal:AbortSignal.timeout(5000)});check(res.ok,'stock endpoint refused');const text=await res.text();check(Buffer.byteLength(text)<=8*1024*1024,'endpoint bound');const data=C.copy(JSON.parse(text));return {data,at:clock()};};
 const own=state=>{const projects=state?.projects?.filter(p=>p.id===x.project_id);check(projects?.length===1,'actual unique project');const tasks=projects[0].tasks?.filter(t=>t.id===binding.task_id);check(tasks?.length===1,'actual unique Task');const t=tasks[0],w=t.watch_tracking||t.paused_watch_tracking||t.completed_watch_tracking;check(w?.kind==='browser_chat'&&w.provider==='claude'&&w.surface==='cowork'&&(w.source===undefined||w.source==='local')&&w.conversation_id===binding.session_id&&w.tab_id===binding.tab_id&&C.digest(w)===binding.watch_binding_sha256,'full selected watch changed');return {task:t,signature:C.digest(t)};};
 const select=response=>{const rows=response?.tasks?.filter(r=>r.task_id===binding.task_id);check(rows?.length===1&&String(rows[0].turn_id)===binding.turn_id&&rows[0].session_key===binding.session_id,'actual feed task/session/turn');return rows[0].retained_cowork_browser_query_limits;};
 const route='/api/projects/'+encodeURIComponent(x.project_id)+'/live-feed?tasks='+encodeURIComponent(x.task_id)+'&history=thread';
 const before=own((await get('/api/state')).data),one=await get(route),middle=own((await get('/api/state')).data),two=await get(route),after=own((await get('/api/state')).data);
 check(before.signature===middle.signature&&before.signature===after.signature,'Task/watch changed across serving');
 const a=C.project(select(one.data),binding,one.at),b=C.project(select(two.data),binding,two.at);
 check(isDeepStrictEqual(a,b)&&isDeepStrictEqual(expected,b),'independent native counterpart differs');
 const at=clock();check(at-Date.parse(first.observed_at)<=30000,'counterpart older than30s');
 // Last external operation is the opaque current/root publication capability.
 // Subsequent work is passive data assembly only.
 check(currentIndependentSourceFacts(receipt)===true,'final opaque source/owner/policy no longer current');
 const ctx=context(binding,conditions),witness={field_id:'account_limits',native:{evidence_kind:'native',independent:true,source:'independent own raw Cowork native checkpoint',binding:C.copy(binding),observed_at:first.observed_at,phase:'working',value:C.copy(expected)},served:{evidence_kind:'served',channel:'production-endpoint',source:'/api/projects/:id/live-feed retained_cowork_browser_query_limits',binding:C.copy(binding),observed_at:new Date(at).toISOString(),phase:'working',value:C.copy(b)}};
 createServedInformationCapture({capturedAt:new Date(at).toISOString(),witnesses:[witness]});
 return [{type:'served_information_witness',t_ms:at,context:ctx,witness}];
}
function assembleBrowserCoworkQuotaRecording(events,{adapter,scenario,runId,extra={}}={}){
 const list=C.copy(events);if(!list.length)throw Error('actual capture events required');
 const {defaultBuildRecording}=require('./signal_session/build_recording');
 const result=defaultBuildRecording({adapter,recorder:{events:list},scenario,runId,extra});
 const finish=rec=>{const event=list[0],ctx=event.context;if(event.type==='served_information_context'){
   if(ctx.conditions?.own_actual_browser_Cowork_watch!==true||ctx.conditions.metadata_consent!==false||ctx.route!==C.ROUTE||ctx.frontend!==C.ROUTE||ctx.execution_route!=='browser')throw Error('independent OFF context required');
   rec.served_information_capture=createServedInformationCapture({capturedAt:new Date(event.t_ms).toISOString(),witnesses:[]});
   rec.served_information_route=ctx.route;rec.served_information_frontend=ctx.frontend;rec.served_information_execution_route=ctx.execution_route;rec.served_information_binding=C.copy(ctx.binding);rec.served_information_conditions=C.copy(ctx.conditions);rec.served_information_exercises=C.copy(ctx.exercises);
  }return rec;};return result&&typeof result.then==='function'?result.then(finish):finish(result);
}
module.exports={captureBrowserCoworkQuota,assembleBrowserCoworkQuotaRecording,future};
