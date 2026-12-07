'use strict';
// Source-derived grammar for owned local CLI schedule continuations.
// Fixtures qualify transport/guards only; actual native acquisition owns credit.
const A=require('node:assert/strict'),path=require('node:path'),eq=require('node:util').isDeepStrictEqual;
const Root=require('./claude_cli318_internal_stop'),B=require('./claude_cli318_background'),aliases=require('../claude_cli310_fork_metadata').aliases;
const {nativeBuild,sameBuild}=require('../claude_native_session_usage');
const uuid=x=>typeof x==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(x);
const parts=r=>Array.isArray(r.message?.content)?r.message.content:[],text=r=>typeof r.message?.content==='string'?r.message.content:parts(r).filter(b=>b.type==='text').map(b=>b.text).join('\n');
function contract(runId,cron){
 A(/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(runId||''));A(/^\d{1,2} \d{1,2} \d{1,2} \d{1,2} \*$/.test(cron||''),'pinned one-shot local cron');
 const marker='ORCHESTRA_CRON_'+runId+'_COMPLETE',callback=`Run id: ${runId}. Call CronList once to confirm this session-only one-shot has automatically deleted, then reply exactly ${marker}. Do not schedule another job or use any other tool.`,input={cron,prompt:callback,recurring:false,durable:false};
 return{runId,cron,marker,callback,input,prompt:`Run id: ${runId}. Call CronCreate exactly once with ${JSON.stringify(input)}. Then call CronList once and report its actual nextFireAt without rounding. End this turn while the job is pending. When its native scheduled prompt fires, follow that prompt. Use only CronCreate and CronList; no other jobs, tools, files, or human questions.`};
}
function plannedCron(now=Date.now()){
 A(Number.isSafeInteger(now));let at=Math.ceil((now+150000)/60000)*60000;while([0,30].includes(new Date(at).getMinutes()))at+=60000;
 const d=new Date(at);return{cron:`${d.getMinutes()} ${d.getHours()} ${d.getDate()} ${d.getMonth()+1} *`,planned_at_ms:now,nominal_fire_at_ms:at};
}
function inspect(rec,{phase='prompt',snapshot=Infinity,observed=Infinity}={}){
 A(['prompt','returned','done'].includes(phase));let version;const c=contract(rec.runId,rec.scheduleCron),rows=[],by=new Map();
 A(uuid(rec.sessionId)&&path.isAbsolute(rec.transcriptPath||'')&&!rec.allowMultipleSessions,'one native schedule root');
 for(const e of rec.events){A(!['subagent_child_transcript_line','subagent_child_meta'].includes(e.type),'no child source');if(e.type!=='transcript_append')continue;A(e.session_id===rec.sessionId&&e.transcript_path===rec.transcriptPath,'own acquired transcript');if(e.t_ms>snapshot)continue;A(Number.isSafeInteger(e.t_ms)&&Array.isArray(e.lines));
  for(const line of e.lines){const r=JSON.parse(line);if(!r.uuid)continue;const at=Date.parse(r.timestamp);A(uuid(r.uuid)&&(r.parentUuid===null||uuid(r.parentUuid))&&Number.isSafeInteger(at)&&new Date(at).toISOString()===r.timestamp&&at<=e.t_ms,'native schedule clock/identity');
   version??=nativeBuild(r.version)?r.version:undefined;
   Root.nativeRootNode(r,{sid:rec.sessionId,cwd:r.cwd,root:true,version},{allowMeta:r.type==='user'&&r.turnOrigin==='scheduled'});if(by.has(r.uuid)){A(eq(by.get(r.uuid).row,r),'conflicting native UUID');continue;}const x={row:r,at,acquired:e.t_ms,index:rows.length};by.set(r.uuid,x);if(at<=observed)rows.push(x);
  }
 }
 const humans=rows.filter(x=>x.row.type==='user'&&x.row.origin?.kind==='human');A.equal(humans.length,1,'one actual native human');const human=humans[0],h=human.row;A(eq(h.origin,{kind:'human'})&&h.parentUuid===null&&h.turnOrigin==='human'&&h.promptSource==='typed'&&!h.isMeta&&uuid(h.promptId)&&text(h)===c.prompt&&path.isAbsolute(h.cwd||''),'exact scheduled human');
 const scope={sid:rec.sessionId,cwd:h.cwd,query:h.uuid,root:true},chain=x=>{const seen=new Set();while(x){A(!seen.has(x.row.uuid),'acyclic native schedule');seen.add(x.row.uuid);if(x===human)return seen;const p=by.get(x.row.parentUuid);A(p&&p.index<x.index&&p.acquired<=snapshot&&p.at<=observed,'complete earlier ancestry');x=p;}throw Error('missing native schedule root');};
 for(const x of rows){aliases(x.row,scope);aliases(x.row.message,scope);if(x!==human)chain(x);if(x.row.type==='assistant')A.equal(x.row.message?.model,'claude-sonnet-5-5','selected model');}
 const promptFor=x=>{for(const id of chain(x)){const r=by.get(id).row;if(r.type==='user'&&uuid(r.promptId))return r.promptId;}throw Error('missing native prompt owner');};
 for(const x of rows)if(x.row.type==='assistant'&&x.row.promptId!=null)A.equal(x.row.promptId,promptFor(x),'exact native assistant prompt alias');
 const hooks=rec.events.filter(e=>e.type==='hook'&&e.t_ms<=snapshot&&(e.hook_t_ms??e.t_ms)<=observed).filter(e=>{const b=e.body;A(b?.session_id===rec.sessionId&&b.transcript_path===rec.transcriptPath&&b.cwd===h.cwd&&b.hook_event_name===e.hook_event_name,'own native hook');if(e.hook_event_name==='SessionStart'){const {source,...v}=b;A(source==='startup'&&b.model==='claude-sonnet-5-5'&&!b.prompt_id);aliases(v,scope);return true;}if(e.hook_event_name==='SubagentStop'){require('./claude_cli318_internal_stop').detachedInternalStop(e,{scope,transcriptPath:rec.transcriptPath,rows,hooks:rec.events.filter(v=>v.type==='hook'&&v.t_ms<=snapshot&&(v.hook_t_ms??v.t_ms)<=observed)});return false;}if(e.hook_event_name==='UserPromptSubmit'&&Object.hasOwn(b,'source')){A(['user','schedule_wakeup'].includes(b.source),'native submit injector');const {source,...identity}=b;aliases(identity,scope);}else aliases(b,scope);A(!['SubagentStart','PermissionRequest'].includes(e.hook_event_name),'no child or permission workflow');return true;});
 const clock=e=>e.hook_t_ms??e.t_ms;A(hooks.every(e=>Number.isSafeInteger(clock(e))&&clock(e)<=e.t_ms),'native hook clock');
 const submit=hooks.filter(e=>e.hook_event_name==='UserPromptSubmit'&&e.body.prompt_id===h.promptId&&e.body.prompt===c.prompt);A.equal(submit.length,1,'native human submit echo');
 const calls=rows.flatMap(x=>parts(x.row).filter(p=>p.type==='tool_use').map(part=>({...x,part})));A(calls.length<=3&&calls.every(x=>['CronCreate','CronList'].includes(x.part.name)&&x.row.type==='assistant'&&x.row.wireToolInputs&&eq(x.row.wireToolInputs,{[x.part.id]:x.part.input})),'bounded exact cron tools');
 A(rows.every(x=>!x.row.isMeta||x.row.type==='user'&&text(x.row)===c.callback),'only exact scheduled prompt may be hidden');const out={contract:c,human,records:rows,completionQualified:false};if(phase==='prompt')return out;
 const create=calls.filter(x=>x.part.name==='CronCreate');A(create.length===1&&eq(create[0].part.input,c.input),'one exact one-shot create');const call=create[0];for(const x of calls)aliases(x.part,{...scope,prompt:promptFor(x)});
 const answer=call=>{const matches=rows.filter(x=>parts(x.row).some(b=>b.type==='tool_result'&&b.tool_use_id===call.part.id));A.equal(matches.length,1,'one owned tool result');const r=matches[0],block=parts(r.row)[0];A(parts(r.row).length===1&&block.is_error!==true&&r.row.parentUuid===call.row.uuid&&r.row.sourceToolAssistantUUID===call.row.uuid&&r.row.promptId===promptFor(call)&&r.at>=call.at,'exact call result link');for(const name of ['PreToolUse','PostToolUse']){const hs=hooks.filter(e=>e.hook_event_name===name&&e.body.tool_use_id===call.part.id);A.equal(hs.length,1,'one '+name);A(hs[0].body.tool_name===call.part.name&&eq(hs[0].body.tool_input,call.part.input)&&hs[0].body.prompt_id===promptFor(call),'exact tool hook');if(name==='PostToolUse')A(eq(hs[0].body.tool_response,r.row.toolUseResult),'native response hook');}aliases(r.row.toolUseResult,{...scope,prompt:promptFor(call)});return r;};
 const ack=answer(call),value=ack.row.toolUseResult;A(value&&/^[a-f0-9]{8}$/.test(value.id||'')&&value.recurring===false&&value.durable===false&&typeof value.humanSchedule==='string'&&Number.isSafeInteger(value.nextFireAt)&&value.nextFireAt>ack.at,'native future timestamp and session-only create');
 const jobId=value.id,lists=calls.filter(x=>x.part.name==='CronList');A(lists.length>=1&&lists.every(x=>eq(x.part.input,{})),'exact list calls');const list=lists[0],listed=answer(list),job={id:jobId,cron:c.cron,humanSchedule:value.humanSchedule,prompt:c.callback,durable:false,nextFireAt:value.nextFireAt};A(list.index>ack.index&&eq(listed.row.toolUseResult,{jobs:[job]}),'own pending job listed with native time');
 const parent=rows.find(x=>x.index>listed.index&&x.row.type==='assistant'&&x.row.message?.stop_reason==='end_turn');A(parent&&promptFor(parent)===h.promptId&&text(parent.row).trim(),'returned native parent');
 const stops=hooks.filter(e=>e.hook_event_name==='Stop').sort((a,b)=>clock(a)-clock(b));A(stops.every(e=>Array.isArray(e.body.background_tasks)&&!e.body.background_tasks.length&&Array.isArray(e.body.session_crons)),'native Stop census');
 const busy=stops.find(e=>e.body.prompt_id===h.promptId&&e.body.last_assistant_message===text(parent.row)&&eq(e.body.session_crons,[{id:jobId,schedule:c.cron,recurring:false,prompt:c.callback}])&&clock(e)>=parent.at);A(busy,'native pending session-only census');Object.assign(out,{call,ack,jobId,parent,busy,nextFireAt:value.nextFireAt});if(phase==='returned')return out;
 const fires=rows.filter(x=>x.row.type==='system'&&x.row.subtype==='scheduled_task_fire');A.equal(fires.length,1,'one native fire');const fire=fires[0];A(fire.row.taskId===jobId&&fire.row.cron===c.cron&&fire.at>=value.nextFireAt&&clock(busy)<=fire.at&&fire.index>parent.index,'same job fire on native clock');
 const callbacks=rows.filter(x=>x.row.type==='user'&&text(x.row)===c.callback);A.equal(callbacks.length,1,'one exact scheduled prompt');const notification=callbacks[0],n=notification.row;A(n.isMeta===true&&(!Object.hasOwn(n,'origin')||eq(n.origin,{kind:'system'}))&&(!Object.hasOwn(n,'wakeupSource')||n.wakeupSource==='schedule_wakeup')&&n.turnOrigin==='scheduled'&&n.promptSource==='system'&&n.scheduledTaskId===jobId&&n.scheduledFireId===fire.row.uuid&&uuid(n.promptId)&&n.promptId!==h.promptId&&notification.index>fire.index&&chain(notification).has(parent.row.uuid)&&notification.at>=fire.at,'native scheduled origin and job/fire identity');
 const wakes=hooks.filter(e=>e.hook_event_name==='UserPromptSubmit'&&e.body.prompt_id===n.promptId);A(wakes.length===1&&[undefined,'schedule_wakeup'].includes(wakes[0].body.source)&&wakes[0].body.prompt===c.callback&&clock(wakes[0])>=notification.at,'native scheduled-source hook');
 A(lists.length===2&&lists[1].index>notification.index&&promptFor(lists[1])===n.promptId&&eq(answer(lists[1]).row.toolUseResult,{jobs:[]}),'automatic deletion native list');
 const finals=rows.filter(x=>x.index>lists[1].index&&x.row.type==='assistant'&&x.row.message?.stop_reason==='end_turn');A(finals.length>=1,'completed native fire response');const final=finals.at(-1);A(finals.every(x=>promptFor(x)===n.promptId&&chain(x).has(n.uuid))&&text(final.row)===c.marker,'exact final native fire marker');if(finals.length>1)A(finals.every(x=>x.row.message.id===final.row.message.id&&x.row.requestId===final.row.requestId&&x.row.requestRef===final.row.requestRef&&chain(final).has(x.row.uuid)),'same streamed terminal message');
 const settled=stops.filter(e=>e.body.prompt_id===n.promptId&&e.body.last_assistant_message===text(final.row)&&!e.body.session_crons.length&&clock(e)>=final.at);A(settled.length&&stops.filter(e=>e.body.prompt_id===n.promptId&&clock(e)>=notification.at).length===settled.length&&settled.every(e=>eq(e.body,settled[0].body))&&settled.includes(stops.at(-1))&&clock(settled[0])>clock(busy),'first semantic settled Stop');
 A(rows.filter(x=>x.row.type==='user').every(x=>x===human||x===notification||parts(x.row).some(b=>b.type==='tool_result')),'no second human query');return{...out,fire,notification,final,settled:settled[0],completionQualified:true};
}
function checkpoints(rec){const out=new Map();let prior='new';for(const cp of rec.events.filter(e=>e.type==='checkpoint'&&['prompt_sent','parent_returned','done'].includes(e.label))){A.equal(cp.label,{new:'prompt_sent',prompt_sent:'parent_returned',parent_returned:'done'}[prior],'ordered schedule checkpoints');const phase={prompt_sent:'prompt',parent_returned:'returned',done:'done'}[cp.label],x=inspect(rec,{phase,snapshot:cp.snapshot_at_ms??cp.t_ms,observed:cp.operator_observed_at_ms??cp.t_ms}),point=phase==='prompt'?x.human:phase==='returned'?x.parent:x.final;out.set(cp,{...cp,t_ms:point.at,gt_source:'native_transcript',gt_precision:'definitive',native_uuid:point.row.uuid,native_acquired_at_ms:point.acquired,operator_observed_at_ms:cp.operator_observed_at_ms??cp.t_ms});if(phase==='done')out.nativeCron={id:x.jobId,nextFireAt:x.nextFireAt,completionAt:x.final.at,firstSemanticStopAt:x.settled.hook_t_ms??x.settled.t_ms,fire:{t_ms:x.notification.at,gt_source:'native_transcript',gt_precision:'definitive',native_uuid:x.notification.row.uuid,native_acquired_at_ms:x.notification.acquired,operator_observed_at_ms:cp.operator_observed_at_ms??cp.t_ms}};prior=cp.label;}return out;}
function validateContinuation({events,watch,taskId,productionInputs,acquired}){
 const hash=b=>require('node:crypto').createHash('sha256').update(b).digest('hex'),key=require('../live_feed_archive_store').bindingKeyForWatch;
 A(watch.source==='local'&&watch.surface==='cli'&&watch.ordinary_content_optin===true&&!['host','remote_host','remoteHost','source_host','sourceHost'].some(k=>watch[k]),'local consenting schedule watch');
 A(productionInputs.every(r=>{const{sha256,...body}=r;return hash(JSON.stringify(body))===sha256;}),'original schedule producer integrity');
 const loop=loopContinuation({events,watch,taskId,productionInputs,acquired,hash,key});
 if(loop)return loop;
 const human=events.filter(e=>e.type==='transcript_append'&&e.session_id===watch.session_id&&e.transcript_path===watch.transcript_path).flatMap(e=>e.lines.map(JSON.parse)).find(r=>r.origin?.kind==='human'),match=/^Run id: ([A-Za-z0-9._-]+)\. Call CronCreate exactly once with (\{.*\})\. Then call CronList once/.exec(text(human||{}));A(match,'owned cron contract root');const input=JSON.parse(match[2]);
 // A recorder may tail an earlier native transition after the producer served
 // it. As with background jobs, original native clocks plus the exact consumed
 // producer prefix own that order; the later final census cannot move a fire.
 const x=inspect({events,runId:match[1],scheduleCron:input.cron,sessionId:watch.session_id,transcriptPath:watch.transcript_path},{phase:'done'});
 B.assertWatch(watch,B.watchProposal({sessionId:watch.session_id,transcriptPath:watch.transcript_path,workspace:x.human.row.cwd}));
 A(x.fire.at<=acquired&&x.notification.at<=acquired,'native cron fire before current publication');
 const owns=p=>{try{aliases(p.watch,{sid:watch.session_id,cwd:x.human.row.cwd,root:true});return p.task_id===taskId&&key(p.watch)===key(watch)&&p.watch.source_epoch===watch.source_epoch&&p.watch.workspace_path===x.human.row.cwd&&p.watch.ordinary_content_optin===true&&p.options?.identity?.session_id===watch.session_id&&p.options.identity.source_host==='';}catch{return false;}};
 const inputs=productionInputs.filter(r=>r.kind==='background-input'&&r.task_id===taskId&&r.observed_at_ms<=acquired&&owns(r.payload));
 const has=(name,test)=>inputs.some(r=>r.payload.event?.name===name&&r.payload.options.source==='hook'&&test(r.payload.event.body));
 const own=b=>{try{const identity={...b};if(b.hook_event_name==='UserPromptSubmit'){A([undefined,'schedule_wakeup'].includes(b.source));delete identity.source;}aliases(identity,{sid:watch.session_id,cwd:x.human.row.cwd,root:true});return b.session_id===watch.session_id&&b.transcript_path===watch.transcript_path&&b.cwd===x.human.row.cwd;}catch{return false;}};
 A(has('PreToolUse',b=>own(b)&&b.tool_name==='CronCreate'&&b.tool_use_id===x.call.part.id&&eq(b.tool_input,x.contract.input)&&b.prompt_id===x.human.row.promptId)
  &&has('PostToolUse',b=>own(b)&&b.tool_name==='CronCreate'&&b.tool_use_id===x.call.part.id&&eq(b.tool_input,x.contract.input)&&eq(b.tool_response,x.ack.row.toolUseResult)&&b.prompt_id===x.human.row.promptId)
  &&has('UserPromptSubmit',b=>own(b)&&[undefined,'schedule_wakeup'].includes(b.source)&&b.prompt===x.contract.callback&&b.prompt_id===x.notification.row.promptId),'original app-attached create/result/scheduled prompt inputs');
 return x;
}
// Generic source ownership for the existing native current-prompt clock. This
// binds the existing one-shot and owned ScheduleWakeup record shapes.
// No hook/DTO can mint it: the parser retains this exact native lineage privately.
function scheduledAncestry(records,watch,leaf,{loop=false}={}) {
 const by=new Map(),sid=watch.session_id,scope={sid,cwd:watch.workspace_path,root:true};
 A(watch.source==='local'&&watch.surface==='cli'&&path.isAbsolute(watch.transcript_path||'')&&uuid(sid));
 for(const r of records){if(!r.uuid)continue;A(!by.has(r.uuid)||eq(by.get(r.uuid),r),'conflicting native origin UUID');if(!loop||!by.has(r.uuid))by.set(r.uuid,r);}
 const chain=[],seen=new Set();let r=leaf;
 while(r){scope.version??=nativeBuild(r.version)?r.version:undefined;A(uuid(r.uuid)&&!seen.has(r.uuid)&&r.sessionId===sid&&r.cwd===watch.workspace_path
  &&sameBuild(r.version,scope.version)&&r.entrypoint==='cli'&&r.isSidechain===false&&!r.synthetic&&!r.isSynthetic&&!r.isApiErrorMessage
  &&Number.isSafeInteger(Date.parse(r.timestamp)),'own native scheduled origin');Root.nativeRootNode(r,scope,{allowMeta:r===leaf||loop&&isLoopCallback(r)});seen.add(r.uuid);chain.unshift(r);if(r.parentUuid===null)break;const parent=by.get(r.parentUuid);A(parent&&records.indexOf(parent)<records.indexOf(r)
  &&(parent.type==='attachment'||r.type==='attachment'||Date.parse(parent.timestamp)<=Date.parse(r.timestamp)),'complete ordered scheduled ancestry');r=parent;}
 return {chain,scope,by};
}
function nativeOrigin(records,watch,callback) {
 const loop=isLoopCallback(callback);
 const selected=scheduledAncestry(records,watch,callback,{loop});
 if(loop)return freezeOrigin(ownedLoopEpisode(records,watch,callback,selected).origin);
 const {chain,scope,by}=selected;
 A(chain[0]?.origin?.kind==='human'&&chain[0].turnOrigin==='human'&&chain[0].promptSource==='typed','original native human root');
 A(uuid(chain[0].promptId),'original native human prompt identity');
 for(const row of chain)if(row!==callback){Root.nativeRootNode(row,{...scope,prompt:chain[0].promptId,query:chain[0].uuid});
  if(row.type==='user')A.equal(row.promptId,chain[0].promptId,'own first-query native user prompt identity');}
 const n=callback;aliases(n,{...scope,query:n.uuid,prompt:n.promptId});A(n.type==='user'&&n.isMeta===true&&n.turnOrigin==='scheduled'&&n.promptSource==='system'
  &&uuid(n.promptId)&&n.promptId!==chain[0].promptId&&(!Object.hasOwn(n,'origin')||eq(n.origin,{kind:'system'}))
  &&(!Object.hasOwn(n,'wakeupSource')||n.wakeupSource==='schedule_wakeup'),'exact native injected role');
 const fires=chain.filter(r=>r.type==='system'&&r.subtype==='scheduled_task_fire');A.equal(fires.length,1);const fire=fires[0];
 A(fire.uuid===n.scheduledFireId&&fire.taskId===n.scheduledTaskId&&/^[a-f0-9]{8}$/.test(fire.taskId||''),'native fire/job identity');
 const calls=chain.flatMap(r=>parts(r).filter(p=>p.type==='tool_use').map(part=>({row:r,part})));
 A(calls.every(c=>['CronCreate','CronList'].includes(c.part.name)),'no child or gate workflow');
 const creates=calls.filter(c=>c.part.name==='CronCreate');A.equal(creates.length,1);const call=creates[0];A(typeof call.part.id==='string'&&/^[A-Za-z0-9_.:-]{1,200}$/.test(call.part.id));aliases(call.part,scope);
 const input=call.part.input;A(input?.recurring===false&&input.durable===false&&input.cron===fire.cron&&input.prompt===text(n),'exact one-shot scheduled body');
 const acks=chain.filter(r=>r.type==='user'&&r.sourceToolAssistantUUID===call.row.uuid&&r.parentUuid===call.row.uuid&&parts(r).length===1&&parts(r)[0].type==='tool_result'&&parts(r)[0].tool_use_id===call.part.id&&parts(r)[0].is_error!==true);A.equal(acks.length,1);const ack=acks[0],v=ack.toolUseResult;
 A(v?.id===fire.taskId&&v.recurring===false&&v.durable===false&&Number.isSafeInteger(v.nextFireAt)&&v.nextFireAt>Date.parse(ack.timestamp)&&v.nextFireAt<=Date.parse(fire.timestamp),'own native create result and due fire');
 const parents=chain.filter(r=>r.type==='assistant'&&r.message?.stop_reason==='end_turn'&&Date.parse(r.timestamp)<Date.parse(fire.timestamp));A(parents.length);const parent=parents.at(-1);
 // Optional cold completion equivalence: the full native continuation lists
 // zero jobs, ends its one injected query, and contains no later human/tool
 // workflow. The original archive/header still owns the exact endpoint clock.
 let closed=null;
 try{
  const tail=records.slice(records.indexOf(n)+1),calls=tail.filter(r=>r.type==='assistant').flatMap(r=>parts(r).filter(p=>p.type==='tool_use').map(part=>({row:r,part})));
  A(calls.length===1&&calls[0].part.name==='CronList'&&eq(calls[0].part.input,{}));const list=calls[0];A(typeof list.part.id==='string'&&/^[A-Za-z0-9_.:-]{1,200}$/.test(list.part.id));aliases(list.part,{...scope,prompt:n.promptId});
  const results=tail.filter(r=>r.type==='user');A.equal(results.length,1);const result=results[0];
  A(result.parentUuid===list.row.uuid&&result.sourceToolAssistantUUID===list.row.uuid&&result.promptId===n.promptId
   &&eq(result.toolUseResult,{jobs:[]})&&parts(result).length===1&&parts(result)[0].type==='tool_result'&&parts(result)[0].tool_use_id===list.part.id&&parts(result)[0].is_error!==true);
  const finals=tail.filter(r=>r.type==='assistant'&&r.message?.stop_reason==='end_turn');A.equal(finals.length,1);const final=finals[0];A(final.promptId==null||final.promptId===n.promptId);
  A(text(final).trim()&&tail.indexOf(final)>tail.indexOf(result)&&Date.parse(list.row.timestamp)>=Date.parse(n.timestamp)
   &&Date.parse(result.timestamp)>=Date.parse(list.row.timestamp)&&Date.parse(final.timestamp)>=Date.parse(result.timestamp));
  let node=final;const seen=new Set();while(node.uuid!==n.uuid){scope.version??=nativeBuild(node.version)?node.version:undefined;A(!seen.has(node.uuid));seen.add(node.uuid);A(sameBuild(node.version,scope.version)&&node.sessionId===scope.sid&&node.cwd===watch.workspace_path&&node.isSidechain===false&&Number.isSafeInteger(Date.parse(node.timestamp))&&!node.synthetic&&!node.isSynthetic&&!node.isApiErrorMessage);Root.nativeRootNode(node,{...scope,prompt:n.promptId});const parent=by.get(node.parentUuid);A(parent&&records.indexOf(parent)<records.indexOf(node));node=parent;}
  A(seen.has(list.row.uuid)&&seen.has(result.uuid),'final native ancestry includes callback list and its exact empty result');
  A(!tail.some(r=>r.type==='system'&&r.subtype==='scheduled_task_fire'));
  for(const row of tail.filter(r=>r.uuid)){Root.nativeRootNode(row,{...scope,prompt:n.promptId});
   if(['user','assistant'].includes(row.type))A(seen.has(row.uuid),'all callback execution belongs to its final native ancestry');}
  closed={list,result,final};
 }catch{/* A warm source may still be running; it cannot lend a cold endpoint. */}
 return freezeOrigin({human:chain[0],call,ack,parent,fire,callback:n,closed});
}
function freezeOrigin(value){
 const freeze=v=>{if(v&&typeof v==='object'){for(const x of Object.values(v))freeze(x);Object.freeze(v);}return v;};
 return freeze(structuredClone(value));
}
const at=r=>Date.parse(r.timestamp);
const hookClock=e=>e.hook_t_ms??e.t_ms;
const verifiedLoopContinuations=new WeakMap();
function isLoopCallback(r) {
 return r.type==='user'&&r.turnOrigin==='scheduled'&&r.wakeupSource==='loop_wakeup';
}
const scheduledFire = row => row.type === 'system' && row.subtype === 'scheduled_task_fire';

function typedLoopHuman(row) {
 const content=row.message?.content;
 return row.type==='user'&&row.message?.role==='user'&&eq(row.origin,{kind:'human'})
   &&row.turnOrigin==='human'&&row.promptSource==='typed'&&row.isMeta!==true
   &&uuid(row.promptId)
   &&(typeof content==='string'||Array.isArray(content)&&content.every(part=>part?.type==='text'&&typeof part.text==='string'))
   &&text(row).trim()
   &&row.sourceToolAssistantUUID==null&&row.toolUseResult==null
   &&row.wakeupSource==null&&row.scheduledFireId==null&&row.scheduledTaskId==null
   &&row.queueTranscriptOnly!==true;
}

function loopIdentityKind(key) {
 const name=key.replace(/[_-]/g,'').toLowerCase();
 if(/^(?:native|current)?prompt(?:id|uuid)$/.test(name))return 'prompt';
 if(/^(?:native|current|parent)?query(?:id|uuid)$/.test(name)
   ||['usermessageuuid','sourcetoolassistantuuid'].includes(name))return 'query';
 if(['tooluseid','toolcallid','parenttooluseid','parenttoolcallid'].includes(name))return 'tool';
 if(name==='scheduledfireid')return 'fire';
 if(['taskid','scheduledtaskid'].includes(name))return 'job';
 if(name==='messageid')return 'message';
 if(name==='requestid')return 'request';
 if(name==='requestref')return 'requestRef';
 return null;
}
const loopIdentityKey=(kind,id)=>JSON.stringify([kind,id]);
const nativeResponseIdentity=row=>/^msg_[A-Za-z0-9]+$/.test(row.message?.id||'')
   &&typeof row.requestId==='string'&&row.requestId&&uuid(row.requestRef);
const equivalentLoopResponse=(row,previous)=>nativeResponseIdentity(row)
   &&row.requestId===previous.requestId&&row.requestRef===previous.requestRef
   &&eq(row.message,previous.message)&&eq(row.effort,previous.effort)&&eq(row.perTurnEffort,previous.perTurnEffort);

function loopIdentityClaims(...values) {
 return values.flatMap(value=>Object.entries(value||{}).flatMap(([key,id])=>{
   const kind=loopIdentityKind(key);
   return kind&&id!=null&&id!==''?[[kind,id]]:[];
 }));
}

function loopAncestor(row,ancestor,by) {
 const seen=new Set();
 let parent=by.get(row.parentUuid);
 while(parent&&!seen.has(parent.uuid)){
   if(parent===ancestor)return true;
   seen.add(parent.uuid);
   parent=by.get(parent.parentUuid);
 }
 return false;
}

// Prompt, query-node, tool and response identities belong to one admitted
// execution. A carrier may repeat a response only down that execution's spine.
function indexLoopExecution(row,prompt,identities,by,{independent=false}={}) {
 const owner=(kind,id)=>identities.get(loopIdentityKey(kind,id));
 const put=(kind,id)=>{
   if(id==null)return;
   const key=loopIdentityKey(kind,id),prior=owner(kind,id);
   A(!prior||prior.prompt===prompt,'distinct native wakeup execution identities');
   identities.set(key,{prompt,row,independent});
 };
 put('query',row.uuid);
 if(row===prompt)put('prompt',row.promptId);
 const tools=new Set();
 for(const part of parts(row)){
   if(part.type==='tool_use'){
     A(row.type==='assistant'&&typeof part.id==='string'&&part.id&&!tools.has(part.id),'own native tool declaration');
     const prior=owner('tool',part.id);
     A(!prior||prior.prompt===prompt&&loopAncestor(row,prior.row,by)&&equivalentLoopResponse(row,prior.row),
       'distinct native wakeup tool identity');
     tools.add(part.id);
     put('tool',part.id);
   }
   if(part.type==='tool_result'){
     const source=owner('query',row.sourceToolAssistantUUID);
     A(row.type==='user'&&owner('tool',part.tool_use_id)?.prompt===prompt
       &&source?.prompt===prompt&&source.row.type==='assistant'&&loopAncestor(row,source.row,by)
       &&parts(source.row).some(use=>use.type==='tool_use'&&use.id===part.tool_use_id),
       'native tool result belongs to its source assistant and execution');
   }
 }
 // Only the wire map keys are structural. Tool inputs and results may contain
 // arbitrary data that resembles a native identity.
 const wire=row.wireToolInputs;
 A(wire==null||typeof wire==='object'&&!Array.isArray(wire)&&Object.keys(wire).every(id=>tools.has(id)),
   'native wire tool input belongs to its declaring assistant');
 if(isLoopCallback(row)){
   put('job',row.scheduledTaskId);
   put('fire',row.scheduledFireId);
 }
 if(row.type!=='assistant')return;
 const response=[['message',row.message?.id],['request',row.requestId],['requestRef',row.requestRef]];
 if(independent)A(nativeResponseIdentity(row),'distinct later native response identity');
 for(const [kind,id] of response){
   const prior=owner(kind,id);
   if(prior)A(prior.prompt===prompt&&loopAncestor(row,prior.row,by)&&equivalentLoopResponse(row,prior.row),
     'equivalent streamed native response identity');
   put(kind,id);
 }
}

// A selected path cannot hide a sibling execution in the same native episode.
// A distinct typed human can start a new episode from the prior spine, but
// subsequent inputs still cannot branch off that spine or claim its identity.
function ownedLoopEpisode(records, watch, callback, selected) {
 const {chain,scope,by}=selected;
 const origin=loopOrigin(chain,scope);
 const first=records.indexOf(origin.human),current=records.indexOf(callback);
 const prompts=new Set(records.slice(first,current+1).map(row=>row.promptId).filter(uuid));
 const nextHuman=records.findIndex((row,i)=>{
   if(i<=current)return false;
   if(typedLoopHuman(row)&&!prompts.has(row.promptId)){
     Root.nativeRootNode(row,{...scope,prompt:row.promptId,query:row.uuid});
     return true;
   }
   if(uuid(row.promptId))prompts.add(row.promptId);
   return false;
 });
 const seen=new Set(),evidence=[];
 for(const row of records.slice(first,nextHuman<0?undefined:nextHuman)) {
   if(!['assistant','user','system'].includes(row.type))continue;
   A(uuid(row.uuid),'complete native wakeup execution identity');
   if(!seen.has(row.uuid))evidence.push(row);
   seen.add(row.uuid);
 }
 const last=evidence.at(-1);
 const spine=last===callback?chain:scheduledAncestry(records,watch,last,{loop:true}).chain;
 const spineIds=new Set(spine.map(row=>row.uuid));
 A(spineIds.has(callback.uuid)&&evidence.every(row=>spineIds.has(row.uuid)),'one native wakeup execution spine');
 const jobs=new Set(),deliveries=new Set(),identities=new Map();
 for(const row of evidence) {
   if(scheduledFire(row)) {
     A(row.taskKind==='loop'&&row.cronKind==='loop'&&/^[a-f0-9]{8}$/.test(row.taskId||'')
       &&!jobs.has(row.taskId),'one native fire per wakeup job');
     jobs.add(row.taskId);
   }
   if(row.type==='user'&&(isLoopCallback(row)||row.scheduledFireId!=null||row.scheduledTaskId!=null)) {
     const fire=by.get(row.parentUuid);
     A(isLoopCallback(row)&&fire&&scheduledFire(fire)&&seen.has(fire.uuid)
       &&row.scheduledFireId===fire.uuid&&row.scheduledTaskId===fire.taskId
       &&!deliveries.has(fire.uuid),'one native callback per wakeup fire');
     deliveries.add(fire.uuid);
   }
 }
 let prompt=origin.human;
 for(const row of spine){
   if(isLoopCallback(row))prompt=row;
   indexLoopExecution(row,prompt,identities,by);
 }
 if(nextHuman>=0){
   const laterNodes=new Map();
   for(const row of records.slice(nextHuman)){
     if(!['user','assistant','system','attachment'].includes(row.type))continue;
     if(row.uuid&&by.get(row.uuid)!==row)continue;
     A(!loopIdentityClaims(row,row.message).some(([kind,id])=>{
       const owner=identities.get(loopIdentityKey(kind,id));
       return owner&&!owner.independent;
     }),'later record claims native wakeup ownership');
     const independent=typedLoopHuman(row)&&!identities.has(loopIdentityKey('prompt',row.promptId));
     const parent=by.get(row.parentUuid);
     const orderedParent=parent&&(parent.type==='attachment'||row.type==='attachment'||at(parent)<=at(row));
     const prompt=independent?row:laterNodes.get(row.parentUuid);
     if(independent){
       A(row.parentUuid===null||orderedParent&&(spineIds.has(parent.uuid)||laterNodes.has(parent.uuid)),
       'ordered independent native wakeup boundary');
     }else A(orderedParent&&prompt,'later record branches from native wakeup execution');
     Root.nativeRootNode(row,{...scope,prompt:prompt.promptId,query:prompt.uuid});
     indexLoopExecution(row,prompt,identities,by,{independent:true});
     laterNodes.set(row.uuid,prompt);
   }
 }
 const start=spine.findIndex(row=>row.uuid===callback.uuid);
 const nextFire=spine.findIndex((row,i)=>i>start&&scheduledFire(row));
 const tail=spine.slice(start,nextFire<0?undefined:nextFire);
 const response=loopResponse(tail);
 return {origin,scope,tail,response,identities,hasLaterFire:nextFire>=0};
}

// Repeated end_turn carriers may carry the same native message forward on the
// ordered spine. A new request or message cannot replace the response.
function loopResponse(segment) {
 let parent=null;
 const finals=new Set(),diagnostics=new Map();
 for(const row of segment) {
   if(row.type==='assistant') {
     if(parent)A(!diagnostics.size&&equivalentLoopResponse(row,parent),
       'one native wakeup terminal message identity');
     if(row.message?.stop_reason==='end_turn') {
       parent=row;
       finals.add(row);
     }
   }
   if(row.type==='system') {
     A(parent&&!diagnostics.has(row.subtype),'one diagnostic per native wakeup response');
     Root.nativeTerminalDiagnostic(row);
     diagnostics.set(row.subtype,row);
   }
 }
 return {parent,finals,stopSummary:diagnostics.get('stop_hook_summary')};
}

function loopStep(segment,scope) {
 const [prompt]=segment;
 const owner={...scope,prompt:prompt.promptId,query:prompt.uuid};
 const calls=segment.filter(r=>r.type==='assistant'&&parts(r).some(b=>b.type==='tool_use'));
 const results=segment.filter(r=>r.type==='user'&&r!==prompt);
 const {parent,finals,stopSummary}=loopResponse(segment);
 A(calls.length===1&&results.length===1&&parent,'one native wakeup call, result and response per segment');
 const [callRow]=calls,[ack]=results;
 const [part]=parts(callRow),[result]=parts(ack);
 const input=part.input,value=ack.toolUseResult;
 A(callRow!==parent&&callRow.message.stop_reason==='tool_use'&&parts(callRow).length===1
   &&part.type==='tool_use'&&part.name==='ScheduleWakeup'&&typeof part.id==='string'&&/^[A-Za-z0-9_.:-]{1,200}$/.test(part.id)
   &&eq(callRow.wireToolInputs,{[part.id]:input}),'exact native wakeup tool invocation');
 A(parts(ack).length===1&&result.type==='tool_result'&&result.tool_use_id===part.id&&[undefined,false].includes(result.is_error)
   &&ack.parentUuid===callRow.uuid&&ack.sourceToolAssistantUUID===callRow.uuid&&ack.promptId===prompt.promptId
   &&ack.origin==null&&ack.turnOrigin==null&&ack.promptSource==null&&ack.wakeupSource==null
   &&segment.indexOf(parent)>segment.indexOf(ack)&&at(prompt)<=at(callRow)&&at(callRow)<=at(ack)&&at(ack)<=at(parent)
   &&parts(parent).every(b=>['text','thinking'].includes(b.type))&&text(parent).trim(),'exact own wakeup result and response');
 for(const row of segment){
   Root.nativeRootNode(row,owner,{allowMeta:row===prompt&&isLoopCallback(row)});
   if(row.type==='assistant')A(row===callRow||finals.has(row),'no unrelated assistant in wakeup segment');
 }
 for(const v of [part,result,value])aliases(v,owner);
 if(eq(input,{stop:true})){
   A(eq(value,{scheduledFor:0,clampedDelaySeconds:0,wasClamped:false,stopped:true,cancelledWakeups:0}),'exact native wakeup stop result');
 }else{
   A(input&&Object.keys(input).every(k=>['delaySeconds','reason','prompt','noop'].includes(k))
     &&Number.isSafeInteger(input.delaySeconds)&&input.delaySeconds>0
     &&typeof input.prompt==='string'&&input.prompt.trim()&&[undefined,false].includes(input.noop)
     &&(input.reason===undefined||typeof input.reason==='string'),'exact native wakeup arm input');
   A(value&&Number.isSafeInteger(value.scheduledFor)&&value.scheduledFor>at(ack)
     &&Number.isSafeInteger(value.clampedDelaySeconds)&&value.clampedDelaySeconds>0&&typeof value.wasClamped==='boolean'
     &&eq(value,{scheduledFor:value.scheduledFor,clampedDelaySeconds:value.clampedDelaySeconds,wasClamped:value.wasClamped}),
     'exact native scheduled time result');
 }
 return {prompt,call:{row:callRow,part},ack,parent,stopSummaryAt:stopSummary?at(stopSummary):null};
}
function loopOrigin(chain,scope) {
 const human=chain[0],callback=chain.at(-1),arms=[],prompts=new Set(),jobs=new Set(),tools=new Set();
 A(typedLoopHuman(human),'original native wakeup human');
 prompts.add(human.promptId);
 let start=0;
 for(let i=1;i<chain.length;i++){
   const next=chain[i];
   if(!isLoopCallback(next))continue;
   const fire=chain[i-1],step=loopStep(chain.slice(start,i-1),scope),{call,ack}=step;
   A(fire.type==='system'&&fire.subtype==='scheduled_task_fire'&&fire.taskKind==='loop'&&fire.cronKind==='loop'
     &&next.parentUuid===fire.uuid&&next.scheduledFireId===fire.uuid&&next.scheduledTaskId===fire.taskId
     &&/^[a-f0-9]{8}$/.test(fire.taskId||'')&&!jobs.has(fire.taskId)
     &&/^\d{1,2} \d{1,2} \* \* \*$/.test(fire.cron||'')&&!tools.has(call.part.id)
     &&!call.part.input.stop&&ack.toolUseResult.scheduledFor<=at(fire)&&at(fire)<=at(next)
     &&next.isMeta===true&&next.promptSource==='system'&&(next.origin==null||eq(next.origin,{kind:'system'}))
     &&uuid(next.promptId)&&!prompts.has(next.promptId)&&call.part.input.prompt===text(next)
     &&fire.prompt===text(next).slice(0,200),'exact owned loop wakeup fire and callback');
   aliases(next,{...scope,prompt:next.promptId,query:next.uuid});
   prompts.add(next.promptId);jobs.add(fire.taskId);tools.add(call.part.id);
   arms.push({...step,fire,callback:next});
   start=i;
 }
 A(arms.length&&arms.at(-1).callback===callback,'current native loop callback');
 return {...arms.at(-1),human,arms,loop:true,closed:null};
}
function loopHookProof(origin,hooks,watch,terminal) {
 const scope={sid:watch.session_id,cwd:watch.workspace_path,root:true},consumed=[];
 const own=(name,prompt,match,toolId,{optional=false}={})=>{
   const found=hooks.filter(e=>{
     const b=e.body;
     return b?.hook_event_name===name&&b.prompt_id===prompt.promptId
       &&b.session_id===watch.session_id&&b.transcript_path===watch.transcript_path&&b.cwd===watch.workspace_path
       &&(!toolId||b.tool_use_id===toolId);
   });
   if(optional&&!found.length)return null;
   A.equal(found.length,1,'one exact native wakeup '+name);
   const [e]=found,{source,...identity}=e.body;
   aliases(identity,{...scope,prompt:prompt.promptId,query:prompt.uuid});
   A(name==='UserPromptSubmit'?[undefined,isLoopCallback(prompt)?'loop_wakeup':'user'].includes(source)
     :source===undefined,'native wakeup hook role');
   A((e.hook_event_name==null||e.hook_event_name===name)&&Number.isSafeInteger(hookClock(e))
     &&hookClock(e)<=e.t_ms&&match(e.body),'exact native wakeup '+name);
   return e;
 };
 const stepHooks=(step,census,submitted)=>{
   const {prompt,call,ack,parent,stopSummaryAt}=step;
   const tool=b=>b.tool_name===call.part.name&&eq(b.tool_input,call.part.input);
   const pre=own('PreToolUse',prompt,tool,call.part.id);
   const post=own('PostToolUse',prompt,b=>tool(b)&&eq(b.tool_response,ack.toolUseResult),call.part.id);
   const stop=own('Stop',prompt,b=>b.last_assistant_message===text(parent)
     &&[undefined,false].includes(b.stop_hook_active)&&eq(b.background_tasks,[])&&eq(b.session_crons,census));
   A((submitted?hookClock(submitted):at(prompt))<=hookClock(pre)&&at(call.row)<=hookClock(pre)
     &&hookClock(pre)<=hookClock(post)&&hookClock(post)<=at(ack)&&at(parent)<=hookClock(stop)
     &&(stopSummaryAt===null||hookClock(stop)<=stopSummaryAt),
     'native wakeup tool and Stop order');
   consumed.push(pre,post,stop);
   return stop;
 };
 const initialSubmit=own('UserPromptSubmit',origin.human,b=>b.prompt===text(origin.human),null,{optional:true});
 let submit;
 for(const step of origin.arms){
   const {fire,callback}=step;
   const stop=stepHooks(step,[{id:fire.taskId,schedule:fire.cron,recurring:false,prompt:text(callback)}],submit);
   submit=own('UserPromptSubmit',callback,b=>b.prompt===text(callback));
   A(hookClock(stop)<step.ack.toolUseResult.scheduledFor&&hookClock(stop)<=at(fire)&&at(callback)<=hookClock(submit),
     'native wakeup pending census, fire and submit order');
   consumed.push(submit);
 }
 if(terminal)stepHooks(terminal,[],submit);
 if(initialSubmit)A(hookClock(initialSubmit)<=hookClock(consumed[0]),'native initial submit before wakeup tools');
 return {hookAt:hookClock(submit),promptId:origin.callback.promptId,consumed,initialSubmit};
}
function ownLoopProducerWatch(row,watch,taskId,acquired,key) {
 const p=row.payload;
 return row.kind==='background-input'&&row.task_id===taskId&&row.observed_at_ms<=acquired
   &&p?.task_id===taskId&&key(p.watch)===key(watch)
   &&p.watch.source_epoch===watch.source_epoch&&p.watch.workspace_path===watch.workspace_path
   &&p.watch.ordinary_content_optin===true&&!['host','remote_host','remoteHost','source_host','sourceHost'].some(k=>p.watch[k]);
}
function ownLoopHookRoute(payload,watch) {
 return payload.options?.source==='hook'&&payload.options.identity?.session_id===watch.session_id
   &&payload.options.identity.source_host==='';
}
function matchesLoopHook(row,hook) {
 const {event,t_ms}=row.payload;
 return event?.name&&t_ms===hookClock(hook)&&t_ms<=hook.t_ms&&event.name===hook.body?.hook_event_name
   &&(hook.hook_event_name==null||hook.hook_event_name===event.name)&&eq(event.body,hook.body);
}
const loopProducerProof=(rows,epochs)=>({
 roleNames:new Set(rows.map(row=>row.payload.event.name)),hashes:rows.map(row=>row.sha256),
 epochs,
});
function exactLoopProducerPrefix(rows,required,hooks,identities,watch) {
 const used=new Set(),matched=[];
 for(const row of rows){
   const {event,t_ms}=row.payload,body=event?.body;
   const name=event?.name,bodyNames=[body?.hook_event_name,body?.hookEventName,body?.event_name];
   if(row.payload.options?.source!=='hook'&&!bodyNames.some(value=>value!=null)
     &&![name,event?.event_name].some(value=>required.roleNames.has(value)))continue;
   A(name&&body&&[event.event_name,...bodyNames].every(alias=>alias==null||alias===name),
     'consistent original wakeup hook role');
   A(ownLoopHookRoute(row.payload,watch)&&body.session_id===watch.session_id
     &&body.transcript_path===watch.transcript_path&&body.cwd===watch.workspace_path
     &&required.epochs.has(row.payload.watch.linked_at)
     &&Number.isSafeInteger(t_ms)&&t_ms<=row.observed_at_ms,'own original wakeup hook receipt');
   const native=hooks.filter(hook=>matchesLoopHook(row,hook));
   A(native.length===1&&!used.has(native[0]),'complete original consumed wakeup prefix');
   used.add(native[0]);

   // Other native receipts (such as display or batch diagnostics) must still
   // reconcile with the capture. Only execution roles contribute to the proof.
   if(!required.roleNames.has(name))continue;
   const owners=loopIdentityClaims(body).map(([kind,id])=>identities.get(loopIdentityKey(kind,id)));
   const owner=owners[0];
   if(owner?.independent&&owners.every(value=>value?.prompt===owner.prompt))continue;
   A(owner&&owners.every(value=>value?.prompt===owner.prompt),'complete original consumed wakeup prefix');
   matched.push(row.sha256);
 }
 A(eq(matched,required.hashes),'complete original consumed wakeup prefix');
}
function loopBoardPrompt(row) {
 return [...(row.history_events||[]),...(row.events||[])].findLast(e=>e.kind==='prompt'&&!e.agent_id&&!e.manual
   &&(e.turn_id==null||String(e.turn_id)===String(row.turn_id)));
}
function exactLoopPrompt(prompt,busy,submit,watch,relinked=false) {
 const normalize=require('../live_turn_normalizer').normalizeHookEvent,state={};
 normalize('claude',{body:busy.body,t_ms:hookClock(busy)},{state,tracking:watch});
 const [expected,...extra]=normalize('claude',{body:submit.body,t_ms:hookClock(submit)},
   {state,tracking:watch,...(relinked&&{claudeCliCronId:busy.body.session_crons[0].id})}).filter(event=>event.kind==='prompt');
 return expected&&!extra.length&&expected.prompt_origin==='native_pending_cron_match'
   &&prompt?.prompt_origin===expected.prompt_origin&&prompt.prompt_origin_source===expected.prompt_origin_source
   &&prompt.text===expected.text&&prompt.t===0&&!prompt.agent_id&&!prompt.manual;
}
// A reactivation can renew the Watch after its submit hook fires. The native
// Stop and callback clocks fence the renewal, while the app's original receipts
// and publications own each side of the transition.
function loopWatchEpochs(origin,proof,rows,{watch,taskId,productionInputs,acquired,digest}) {
 const required=proof.initialSubmit&&rows[0].payload.event.name==='UserPromptSubmit'
   ? [proof.initialSubmit,...proof.consumed] : proof.consumed;
 let epoch=rows[0].payload.watch.linked_at;
 const epochs=new Set([epoch]),edges=[];
 for(const [index,row] of rows.entries()){
   const linked=row.payload.watch.linked_at;
   if(linked!==epoch){
     const submit=required[index],busy=required[index-1];
     const arm=origin.arms.find(step=>step.callback.promptId===submit.body.prompt_id);
     const boundary=Date.parse(linked),prior=rows[index-1];
     A(arm&&submit.body.hook_event_name==='UserPromptSubmit'&&busy?.body.hook_event_name==='Stop'
       &&busy.body.prompt_id===arm.prompt.promptId&&prior.observed_at_ms<boundary
       &&at(arm.callback)<=boundary&&boundary<=row.observed_at_ms&&Date.parse(epoch)<boundary,
       'exact forward wakeup producer epoch');
     edges.push({from:epoch,to:linked,arm,busy,submit,stopSeq:prior.seq,submitSeq:row.seq});
     epochs.add(linked);
     epoch=linked;
   }
   A(Number.isSafeInteger(Date.parse(linked))&&new Date(linked).toISOString()===linked
     &&Date.parse(linked)<=row.observed_at_ms,'exact original wakeup Watch clock');
 }
 A(epoch===watch.linked_at,'current wakeup producer epoch');
 if(!edges.length)return {epochs,edges};
 A(edges.length===origin.arms.length&&edges.every((edge,index)=>edge.arm===origin.arms[index]),
   'one exact own link per native wakeup');
 const inputRows=productionInputs.filter(row=>row.kind==='served-row'&&row.task_id===taskId&&row.observed_at_ms<=acquired);
 const board=[],prompts=new Map();
 for(const entry of inputRows){
   const row=entry.payload.row,linked=row.watch_linked_at,prior=board.at(-1);
   A(entry.payload.task_id===taskId&&row.task_id===taskId&&row.session_key===watch.session_id
     &&row.provider==='claude'&&row.surface==='cli'&&row.watch_binding_sha256===digest
     &&!row.lifecycle?.remote_host&&epochs.has(linked)&&Date.parse(linked)<=entry.observed_at_ms
     &&Number.isSafeInteger(entry.seq)&&Number.isSafeInteger(entry.observed_at_ms)
     &&(!prior||prior.entry.seq<entry.seq&&prior.entry.observed_at_ms<=entry.observed_at_ms
       &&Date.parse(prior.row.watch_linked_at)<=Date.parse(linked)),
     'original wakeup board epoch scope');
   const turn=JSON.stringify([linked,row.turn_id]);
   const prompt=loopBoardPrompt(row)||prompts.get(turn);
   if(prompt)prompts.set(turn,prompt);
   board.push({entry,row,prompt});
 }
 for(const [index,edge] of edges.entries()){
   const {from,to,arm,busy,submit,stopSeq,submitSeq}=edge;
   const before=board.findLast(x=>x.row.watch_linked_at===from);
   const newEpoch=board.filter(x=>x.row.watch_linked_at===to);
   const firstNewTurn=newEpoch.findIndex(x=>x.row.turn_id!==before?.row.turn_id);
   const after=newEpoch[firstNewTurn];
   // The Watch can open with the original ring snapshot while the scheduled
   // submit is still awaiting production ingestion. That row proves neither
   // the callback prompt nor its new turn; require the first actual successor.
   A(newEpoch.slice(0,firstNewTurn).every(x=>x.row.state==='working'
     &&x.entry.seq>before.entry.seq&&x.entry.seq<submitSeq
     &&x.entry.observed_at_ms>=hookClock(submit)&&eq(x.prompt,before.prompt)),
     'unchanged prior wakeup projection before submit acquisition');
   const previous=edges[index-1];
   A(before?.row.state==='done'&&after?.row.state==='working'&&before.entry.seq>stopSeq
     &&before.entry.seq<submitSeq&&submitSeq<after.entry.seq
     &&before.entry.observed_at_ms<=Date.parse(to)&&Date.parse(to)<=after.entry.observed_at_ms
     &&before.prompt?.native_prompt_id===arm.prompt.promptId
     &&(previous?exactLoopPrompt(before.prompt,previous.busy,previous.submit,watch,true):before.prompt.prompt_origin==='human')
     &&after.prompt?.native_prompt_id===arm.callback.promptId
     &&Number(after.row.turn_id)===Number(before.row.turn_id)+1
     &&exactLoopPrompt(after.prompt,busy,submit,watch,true),'exact original wakeup board transition');
   edge.beforeTurn=before.row.turn_id;
   edge.afterTurn=after.row.turn_id;
   edge.beforePromptSeq=before.prompt.seq;
   edge.afterPromptSeq=after.prompt.seq;
   edge.publicationSeq=after.entry.seq;
   edge.observedAt=after.entry.observed_at_ms;
 }
 return {epochs,edges};
}
function loopContinuation({events,watch,taskId,productionInputs,acquired,hash,key}) {
 const records=[],seen=new Map();
 for(const e of events){
   if(e.type!=='transcript_append'||e.session_id!==watch.session_id||e.transcript_path!==watch.transcript_path)continue;
   for(const line of e.lines){
     const row=JSON.parse(line);
     if(at(row)>acquired)continue;
     if(!row.uuid) {
       // Only the owned loop episode inspects incomplete execution identities.
       // They do not select an origin or change the older Cron reader.
       if(['user','assistant','system'].includes(row.type))records.push(row);
       continue;
     }
     A(Number.isSafeInteger(e.t_ms)&&at(row)<=e.t_ms,'native wakeup precedes acquisition');
     if(seen.has(row.uuid)){A(eq(seen.get(row.uuid),row),'conflicting native wakeup UUID');continue;}
     seen.set(row.uuid,row);records.push(row);
   }
 }
 const callback=records.findLast(r=>r.uuid&&r.type==='user'&&!parts(r).some(p=>p.type==='tool_result'));
 if(!callback||!isLoopCallback(callback))return null;
 const selected=scheduledAncestry(records,watch,callback,{loop:true});
 const {origin,scope,tail,response,identities,hasLaterFire}=ownedLoopEpisode(records,watch,callback,selected);
 B.assertWatch(watch,B.watchProposal({sessionId:watch.session_id,transcriptPath:watch.transcript_path,workspace:origin.human.cwd}));
 const hooks=events.filter(e=>e.type==='hook'&&hookClock(e)<=acquired);
 A(!hooks.some(e=>['SubagentStart','PermissionRequest'].includes(e.hook_event_name)),'no child or gate in owned wakeup');
 const inputFor=(e,optional=false)=>{
   // Resolve completeness at the publication ordinal. A later receipt can
   // share its observation millisecond without belonging to its prefix.
   const first=productionInputs.find(r=>ownLoopProducerWatch(r,watch,taskId,acquired,key)
     &&ownLoopHookRoute(r.payload,watch)&&matchesLoopHook(r,e));
   if(!first&&optional)return null;
   A(first&&hookClock(e)<=first.observed_at_ms,'original app-consumed wakeup hook');
   return first;
 };
 const bound=proof=>{
   const initial=proof.initialSubmit&&inputFor(proof.initialSubmit,true);
   const rows=proof.consumed.map(event=>inputFor(event));
   if(initial)rows.unshift(initial);
   A(rows.every((r,i)=>Number.isSafeInteger(r.seq)&&(!i||rows[i-1].seq<r.seq
     &&rows[i-1].observed_at_ms<=r.observed_at_ms)),'original app-consumed wakeup order');
   return rows;
 };
 const proof=loopHookProof(origin,hooks,watch),preceding=bound(proof),digest=hash(key(watch));
 const {epochs,edges}=loopWatchEpochs(origin,proof,preceding,{watch,taskId,productionInputs,acquired,digest});
 let terminal=null;
 // A working callback can already own its segment. Only the exact native
 // explicit stop and its consumed empty census own a terminal publication.
 if(response.parent&&!hasLaterFire)try{
   const stop=loopStep(tail,scope);
   A(eq(stop.call.part.input,{stop:true})&&!origin.arms.some(s=>s.call.part.id===stop.call.part.id));
   const rows=bound(loopHookProof(origin,hooks,watch,stop));
   A(rows.slice(preceding.length).every(row=>row.payload.watch.linked_at===watch.linked_at
     &&Date.parse(watch.linked_at)<=row.observed_at_ms),'explicit native wakeup stop owns the current Watch');
   terminal=rows;
 }catch{/* A terminal claim still requires the original native Stop. */}
 const result=freezeOrigin({
   loop:true,human:{row:origin.human,at:at(origin.human)},notification:{row:callback,at:at(callback)},
   fire:{row:origin.fire,at:at(origin.fire)},busy:proof.consumed.at(-2),submit:proof.consumed.at(-1),
   submitSeq:preceding.at(-1).seq,terminalSeq:terminal?.at(-1).seq??null,
   binding:digest,linkedAt:watch.linked_at,sourceEpoch:watch.source_epoch,taskId,acquired,
 });
 verifiedLoopContinuations.set(result,{
   preceding:loopProducerProof(preceding,epochs),terminal:terminal&&loopProducerProof(terminal,epochs),
   hooks:structuredClone(hooks),identities,edges:structuredClone(edges),
 });
 return result;
}
function originHooks(origin,hooks,watch){
 if(origin.loop)return loopHookProof(origin,hooks,watch);
 const {human,call,ack,parent,fire,callback:n}=origin,scope={sid:watch.session_id,cwd:watch.workspace_path,root:true},clock=e=>e.t_ms;
 const own=e=>{try{const b=e.body,v={...b};if(b.hook_event_name==='UserPromptSubmit'){A([undefined,'schedule_wakeup'].includes(b.source));delete v.source;}aliases(v,scope);return b.session_id===watch.session_id&&b.transcript_path===watch.transcript_path&&b.cwd===watch.workspace_path;}catch{return false;}};
 const matches=(name,test)=>hooks.filter(e=>own(e)&&e.body.hook_event_name===name&&test(e.body,e));
 A(matches('PreToolUse',b=>b.prompt_id===human.promptId&&b.tool_use_id===call.part.id&&b.tool_name==='CronCreate'&&eq(b.tool_input,call.part.input)).length===1);
 A(matches('PostToolUse',b=>b.prompt_id===human.promptId&&b.tool_use_id===call.part.id&&b.tool_name==='CronCreate'&&eq(b.tool_input,call.part.input)&&eq(b.tool_response,ack.toolUseResult)).length===1);
 const busy=matches('Stop',(b,e)=>b.prompt_id===human.promptId&&b.last_assistant_message===text(parent)&&!b.background_tasks?.length
  &&eq(b.session_crons,[{id:fire.taskId,schedule:fire.cron,recurring:false,prompt:text(n)}])&&clock(e)>=Date.parse(parent.timestamp)&&clock(e)<=Date.parse(fire.timestamp));A(busy.length);
 const submits=matches('UserPromptSubmit',(b,e)=>b.prompt_id===n.promptId&&b.prompt===text(n)&&clock(e)>=Date.parse(n.timestamp));A.equal(submits.length,1);
 return{hookAt:clock(submits[0]),promptId:n.promptId};
}
// A retained endpoint may predate native_prompt_id projection for an injected
// turn. Recover that private identity from its consumed hook + exact native
// job/fire chain, never from a public match flag or text alone. The endpoint
// row is retained byte-for-byte; this returns identity, not a rewritten DTO.
function resolveServedPrompt({native:x,events,watch,taskId,productionInputs,feed,servedAt,currentPrompt}) {
 A((x?.completionQualified||x?.loop)&&feed?.task_id===taskId&&feed.session_key===watch.session_id,'owned native scheduled serving');
 if(x.loop)return resolveLoopPublication({x,watch,taskId,productionInputs,feed,servedAt,currentPrompt});
 if(currentPrompt?.native_prompt_id!=null){A.equal(currentPrompt.native_prompt_id,x.notification.row.promptId,'scheduled prompt identity');return currentPrompt.native_prompt_id;}
 const key=require('../live_feed_archive_store').bindingKeyForWatch,hash=b=>require('node:crypto').createHash('sha256').update(b).digest('hex');
 A(productionInputs.every(r=>{const{sha256,...body}=r;return hash(JSON.stringify(body))===sha256;}),'original prompt producer integrity');
 const digest=hash(key(watch));
 const rows=productionInputs.filter(r=>r.kind==='served-row'&&r.observed_at_ms<=servedAt&&r.payload.row?.task_id===taskId
  &&r.payload.row.session_key===watch.session_id&&r.payload.row.watch_binding_sha256===digest
  &&r.payload.row.watch_linked_at===watch.linked_at&&String(r.payload.row.turn_id)===String(feed.turn_id));
 A(rows.some(r=>[...(r.payload.row.history_events||[]),...(r.payload.row.events||[])].some(e=>e.seq===currentPrompt?.seq
  &&eq({...e,turn_id:undefined},{...currentPrompt,turn_id:undefined}))),'original exact served prompt sequence');
 const own=r=>r.kind==='background-input'&&r.task_id===taskId&&r.observed_at_ms<=servedAt
  &&r.payload.task_id===taskId&&key(r.payload.watch)===key(watch)&&r.payload.watch.source_epoch===watch.source_epoch
  &&r.payload.options?.source==='hook'&&r.payload.options.identity?.session_id===watch.session_id
  &&r.payload.options.identity.source_host==='';
 const clock=e=>e.hook_t_ms??e.t_ms;
 const busy=productionInputs.find(r=>own(r)&&r.payload.event?.name==='Stop'&&eq(r.payload.event.body,x.busy.body));
 const submit=productionInputs.filter(r=>own(r)&&r.payload.event?.name==='UserPromptSubmit'
  &&r.payload.event.body?.prompt_id===x.notification.row.promptId&&r.payload.event.body?.prompt===x.contract.callback
  &&r.payload.event.body.session_id===watch.session_id&&r.payload.event.body.transcript_path===watch.transcript_path
  &&r.payload.event.body.cwd===x.human.row.cwd&&[undefined,'schedule_wakeup'].includes(r.payload.event.body.source));
 A(busy&&submit.length===1&&busy.seq<submit[0].seq&&rows.some(r=>r.seq>submit[0].seq),'consumed own pending census then native scheduled submit then publication');
 const n=require('../live_turn_normalizer'),state={};
 n.normalizeHookEvent('claude',{body:x.busy.body,t_ms:clock(x.busy)},{state,tracking:watch});
 const candidates=n.normalizeHookEvent('claude',{body:submit[0].payload.event.body,t_ms:submit[0].payload.t_ms},{state,tracking:watch}).filter(e=>e.kind==='prompt');
 A(candidates.length===1,'one original normalized scheduled prompt');const p=candidates[0];
 A(currentPrompt.prompt_origin==='native_pending_cron_match'&&currentPrompt.prompt_origin_source==='native-pending-cron-match'
  &&currentPrompt.text===p.text&&currentPrompt.prompt_origin===p.prompt_origin&&currentPrompt.prompt_origin_source===p.prompt_origin_source
  &&!currentPrompt.agent_id&&!currentPrompt.manual,'exact original scheduled presentation');
 return x.notification.row.promptId;
}
function resolveLoopPublication({x,watch,taskId,productionInputs,feed,servedAt,currentPrompt}) {
 const key=require('../live_feed_archive_store').bindingKeyForWatch,hash=b=>require('node:crypto').createHash('sha256').update(b).digest('hex');
 const proof=verifiedLoopContinuations.get(x);
 A(proof&&x.taskId===taskId&&x.acquired===servedAt&&x.binding===hash(key(watch))&&x.linkedAt===watch.linked_at
   &&x.sourceEpoch===watch.source_epoch&&watch.ordinary_content_optin===true
   &&feed.watch_binding_sha256===x.binding&&feed.watch_linked_at===watch.linked_at
   &&!feed.lifecycle?.remote_host&&['working','done'].includes(feed.state),'original wakeup publication binding');
 A(productionInputs.every(r=>{const {sha256,...body}=r;return hash(JSON.stringify(body))===sha256;}),'original wakeup producer integrity');
 const done=feed.state==='done',afterSeq=done?x.terminalSeq:x.submitSeq;
 const required=done?proof.terminal:proof.preceding;
 A(Number.isSafeInteger(afterSeq)&&required,'original consumed wakeup prefix');
 A(productionInputs.every((r,i)=>Number.isSafeInteger(r.seq)&&Number.isSafeInteger(r.observed_at_ms)
   &&(!i||productionInputs[i-1].seq<r.seq&&productionInputs[i-1].observed_at_ms<=r.observed_at_ms)),
 'ordered original wakeup producer trace');
 const publication=productionInputs.findLast(r=>r.kind==='served-row'&&r.task_id===taskId&&r.payload.task_id===taskId
   &&r.seq>afterSeq&&r.observed_at_ms<=servedAt&&eq(r.payload.row,feed)
   &&r.payload.row.events.some(e=>e.seq===currentPrompt?.seq&&eq({...e,turn_id:undefined},{...currentPrompt,turn_id:undefined})));
 A(publication,
 'exact original current wakeup publication after its consumed input');
 const observed=productionInputs.filter(r=>r.seq<publication.seq&&ownLoopProducerWatch(r,watch,taskId,servedAt,key)
   &&(proof.edges.length||r.payload.watch.linked_at===watch.linked_at));
 exactLoopProducerPrefix(observed,required,proof.hooks,proof.identities,watch);
 A(exactLoopPrompt(currentPrompt,x.busy,x.submit,watch,proof.edges.length>0)
   &&(currentPrompt.native_prompt_id==null||currentPrompt.native_prompt_id===x.notification.row.promptId),'exact original wakeup prompt presentation');
 return x.notification.row.promptId;
}
function validateCursor({events,watch,before,after,boundary,acquired,productionInputs}){
 const edgeWatch=Date.parse(after.watch_linked_at)===boundary&&boundary<=Date.parse(watch.linked_at)
   ? {...watch,linked_at:after.watch_linked_at} : watch;
 const x=validateContinuation({events,watch:edgeWatch,taskId:after.task_id,productionInputs,acquired});
 if(x.loop){
   const proof=verifiedLoopContinuations.get(x),edge=proof?.edges.at(-1);
   const previous=proof?.edges.at(-2),oldPrompt=loopBoardPrompt(before),newPrompt=loopBoardPrompt(after);
   A(edge&&edge.from===before.watch_linked_at&&edge.to===after.watch_linked_at
     &&boundary===Date.parse(edge.to)&&acquired===edge.observedAt
     &&before.state==='done'&&before.turn_id===edge.beforeTurn
     &&after.state==='working'&&after.turn_id===edge.afterTurn
     &&before.task_id===x.taskId&&before.session_key===edgeWatch.session_id&&after.session_key===edgeWatch.session_id
     &&before.watch_binding_sha256===x.binding&&after.watch_binding_sha256===x.binding
     &&oldPrompt?.native_prompt_id===edge.arm.prompt.promptId&&oldPrompt.seq===edge.beforePromptSeq
     &&(previous?exactLoopPrompt(oldPrompt,previous.busy,previous.submit,edgeWatch,true):oldPrompt.prompt_origin==='human')
     &&newPrompt?.native_prompt_id===edge.arm.callback.promptId&&newPrompt.seq===edge.afterPromptSeq
     &&exactLoopPrompt(newPrompt,x.busy,x.submit,edgeWatch,true),'same owned native wakeup cursor');
   const key=require('../live_feed_archive_store').bindingKeyForWatch;
   const observed=productionInputs.filter(r=>r.seq<edge.publicationSeq&&ownLoopProducerWatch(r,edgeWatch,x.taskId,acquired,key));
   exactLoopProducerPrefix(observed,proof.preceding,proof.hooks,proof.identities,edgeWatch);
   return x;
 }
 const prompt=row=>[...(row.history_events||[]),...(row.events||[])].filter(e=>e.kind==='prompt'&&!e.agent_id&&e.manual!==true).at(-1)?.native_prompt_id;
 A(before.state==='done'&&after.state==='working'&&prompt(before)===x.human.row.promptId&&[x.human.row.promptId,x.notification.row.promptId].includes(prompt(after)),'same owned cron cursor');
 A(x.parent.at<=x.fire.at&&x.fire.at<=x.notification.at&&x.notification.at<=boundary&&boundary<=acquired&&(x.settled.hook_t_ms??x.settled.t_ms)>=boundary,'native cron cursor order');return x;
}
module.exports={contract,plannedCron,inspect,checkpoints,validateContinuation,nativeOrigin,originHooks,resolveServedPrompt,validateCursor,watchProposal:B.watchProposal,assertWatch:B.assertWatch};
