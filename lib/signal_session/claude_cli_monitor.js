'use strict';
// One finite CLI Monitor: the first event can arrive in the launching turn or
// as its own native notification. Stream termination starts an internal turn.
// Hook receipt and transcript clocks remain independent; exact ancestry and
// payload identity, rather than a tolerance window, join those observations.
const A=require('node:assert/strict'),path=require('node:path');
const equal=require('node:util').isDeepStrictEqual;
const {nativeBuild}=require('../claude_native_session_usage');
const uuid=x=>typeof x==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(x);
const parts=r=>Array.isArray(r.message?.content)?r.message.content:[];
const text=r=>typeof r.message?.content==='string'?r.message.content:parts(r).filter(p=>p.type==='text').map(p=>p.text).join('\n');
const clock=e=>e.hook_t_ms??e.t_ms;
function inspect(recorder,{snapshot=Infinity,observed=Infinity}={}){
 const c=require('./claude_cli318_background').intakeContract(recorder.runId,'monitor');
 const {sessionId:sid,transcriptPath:file}=recorder;
 A(uuid(sid)&&path.isAbsolute(file||'')&&!recorder.allowMultipleSessions,'one Monitor native root');
 A(!recorder.events.some(e=>['subagent_child_transcript_line','subagent_child_meta'].includes(e.type)),'Monitor cannot borrow child evidence');
 const rows=[],seen=new Map();let version;
 for(const e of recorder.events.filter(e=>e.type==='transcript_append')){
  A(e.session_id===sid&&e.transcript_path===file,'only own Monitor source');
  if(e.t_ms>snapshot)continue;A(Number.isSafeInteger(e.t_ms)&&Array.isArray(e.lines));
  for(const line of e.lines){const r=JSON.parse(line);if(!r.uuid)continue;
   version??=nativeBuild(r.version)?r.version:undefined;
   require('./claude_cli318_internal_stop').nativeRootNode(r,{sid,cwd:r.cwd,root:true,version},{allowMeta:['system','attachment'].includes(r.type)});
   const at=Date.parse(r.timestamp);A(at<=e.t_ms,'Monitor native clock before acquisition');
   if(seen.has(r.uuid)){A(equal(seen.get(r.uuid).row,r),'conflicting Monitor UUID');continue;}
   const x={row:r,at,acquired:e.t_ms,index:rows.length};rows.push(x);seen.set(r.uuid,x);
  }
 }
 const humans=rows.filter(x=>x.row.origin?.kind==='human');A.equal(humans.length,1,'one Monitor human');
 const human=humans[0],h=human.row;
 A(h.type==='user'&&h.message?.role==='user'&&h.parentUuid===null&&uuid(h.promptId)&&h.turnOrigin==='human'&&h.promptSource==='typed'&&equal(h.origin,{kind:'human'})&&text(h)===c.prompt,'exact Monitor native prompt');
 const scope={sid,cwd:h.cwd,root:true},aliases=require('../claude_cli310_fork_metadata').aliases;
 const chain=x=>{const ids=new Set();while(x!==human){A(x&&!ids.has(x.row.uuid),'complete acyclic Monitor ancestry');ids.add(x.row.uuid);const parent=seen.get(x.row.parentUuid);A(parent&&parent.index<x.index&&parent.acquired<=x.acquired,'earlier Monitor ancestry');x=parent;}return ids;};
 for(const x of rows){A.equal(x.row.cwd,h.cwd);aliases(x.row,scope);aliases(x.row.message,scope);if(x!==human)chain(x);}
 const hooks=recorder.events.filter(e=>e.type==='hook'&&e.t_ms<=snapshot&&clock(e)<=observed);
 for(const e of hooks){const b=e.body;A(Number.isSafeInteger(e.t_ms)&&Number.isSafeInteger(clock(e))&&clock(e)<=e.t_ms,'original Monitor hook receipt clock');A(b?.session_id===sid&&b.transcript_path===file&&b.cwd===h.cwd&&b.hook_event_name===e.hook_event_name,'own Monitor hook');
  A(!['PermissionRequest','SubagentStart'].includes(e.hook_event_name),'no additional Monitor gate or child workflow');
  if(e.hook_event_name==='SessionStart'){A(b.source==='startup'&&!b.prompt_id);const {source,...rest}=b;aliases(rest,scope);}
  else if(e.hook_event_name==='SubagentStop')require('./claude_cli318_internal_stop').detachedInternalStop(e,{scope,transcriptPath:file,rows,hooks});
  else aliases(b,scope);
 }
 const submits=hooks.filter(e=>e.hook_event_name==='UserPromptSubmit');
 A.equal(submits.filter(e=>e.body.prompt_id===h.promptId&&e.body.prompt===c.prompt).length,1,'one actual Monitor submit');
 const calls=rows.flatMap(x=>parts(x.row).filter(p=>p.type==='tool_use').map(part=>({...x,part})));
 const call=calls.at(-1),lookup=calls.length===2?calls[0]:null;
 A(calls.length===1||lookup?.part.name==='ToolSearch','exactly one Monitor tool with optional deferred lookup');
 let lookupResult=null;
 if(lookup){
  const expected={query:'select:Monitor',max_results:1};
  A(lookup.row.type==='assistant'&&equal(lookup.part.input,expected)
    &&equal(lookup.row.wireToolInputs,{[lookup.part.id]:expected}),'exact deferred Monitor lookup');
  const results=rows.filter(x=>parts(x.row).some(p=>p.type==='tool_result'&&p.tool_use_id===lookup.part.id));
  A.equal(results.length,1,'one native Monitor lookup result');
  lookupResult=results[0];
  const [part]=parts(lookupResult.row),result=lookupResult.row.toolUseResult;
  A(lookupResult.row.type==='user'&&lookupResult.row.parentUuid===lookup.row.uuid
    &&lookupResult.row.sourceToolAssistantUUID===lookup.row.uuid&&lookupResult.row.promptId===h.promptId
    &&lookupResult.index<call.index&&chain(call).has(lookupResult.row.uuid)
    &&parts(lookupResult.row).length===1&&part.is_error!==true
    &&equal(part.content,[{type:'tool_reference',tool_name:'Monitor'}])
    &&result?.query===expected.query&&equal(result.matches,['Monitor'])
    &&Number.isSafeInteger(result.total_deferred_tools)&&result.total_deferred_tools>0,'owned deferred Monitor lookup result');
 }
 A(call.row.type==='assistant'&&call.part.name==='Monitor'&&equal(call.part.input,c.input)&&equal(call.row.wireToolInputs,{[call.part.id]:c.input}),'exact finite native Monitor input');
 const outputs=rows.filter(x=>parts(x.row).some(p=>p.type==='tool_result'&&p.tool_use_id===call.part.id));A.equal(outputs.length,1);const ack=outputs[0],response=ack.row.toolUseResult;
 A(ack.row.type==='user'&&ack.row.parentUuid===call.row.uuid&&ack.row.sourceToolAssistantUUID===call.row.uuid&&response&&equal(Object.keys(response).sort(),['persistent','taskId','timeoutMs'])&&/^[A-Za-z0-9_-]{1,200}$/.test(response.taskId)&&response.timeoutMs===c.input.timeout_ms&&response.persistent===false,'own finite Monitor acknowledgment');
 const taskId=response.taskId,launchHooks=hooks.filter(e=>['PreToolUse','PostToolUse'].includes(e.hook_event_name));
 A.equal(launchHooks.length,lookup?4:2);
 for(const [index,nativeCall] of calls.entries()){
  const [pre,post]=launchHooks.slice(index*2,index*2+2);
  const nativeResult=nativeCall===call?ack:lookupResult;
  for(const e of [pre,post])A(e.body.prompt_id===h.promptId&&e.body.tool_use_id===nativeCall.part.id
    &&e.body.tool_name===nativeCall.part.name&&equal(e.body.tool_input,nativeCall.part.input),'native Monitor tool hook identity');
  A(pre.hook_event_name==='PreToolUse'&&post.hook_event_name==='PostToolUse'
    &&equal(post.body.tool_response,nativeResult.row.toolUseResult),'native Monitor tool result');
 }
 const firstPrompt=`<task-notification>\n<task-id>${taskId}</task-id>\n<summary>Monitor event: "${c.input.description}"</summary>\n<event>${c.marker}_FIRST</event>\n</task-notification>`;
 const queued=rows.filter(x=>x.row.type==='attachment'&&x.row.attachment?.type==='queued_command');
 const notifications=rows.filter(x=>x.row.type==='user'&&x.row.origin?.kind==='task-notification');
 const separate=queued.length===0;
 A(queued.length<=1,'at most one queued native Monitor event');
 A.equal(notifications.length,separate?2:1,'exact native Monitor notification count');
 const first=separate?notifications[0]:queued[0],notification=notifications.at(-1),n=notification.row;
 const firstId=separate?first.row.promptId:h.promptId;
 if(separate){
  const r=first.row;
  A(r.promptSource==='system'&&r.turnOrigin==='task_notification'&&uuid(firstId)&&firstId!==h.promptId&&firstId!==n.promptId
    &&(!Object.hasOwn(r,'turnPromptId')||r.turnPromptId===firstId)
    &&equal(r.origin,{kind:'task-notification',producer:'session-task'})&&r.message?.role==='user'&&r.message.content===firstPrompt
    &&chain(first).has(ack.row.uuid),'exact separate native Monitor event');
 }else{
  const q=first.row.attachment;
  A(q.commandMode==='task-notification'&&equal(q.origin,{kind:'task-notification',producer:'session-task'})&&q.prompt===firstPrompt&&uuid(q.source_uuid)&&uuid(q.delivery_id)&&q.timestamp===first.row.timestamp&&chain(first).has(ack.row.uuid),'exact queued native Monitor event');
 }
 const firstSubmit=submits.filter(e=>e.body.prompt_id===firstId&&e.body.prompt===firstPrompt);A.equal(firstSubmit.length,1);
 const match=/^<task-notification>\n<task-id>([^\n]+)<\/task-id>\n<tool-use-id>([^\n]+)<\/tool-use-id>\n<output-file>([^\n]+)<\/output-file>\n<status>completed<\/status>\n<summary>([^\n]+)<\/summary>\n<event>([^\n]+)<\/event>\n<\/task-notification>$/.exec(text(n));
 A(match&&match[1]===taskId&&match[2]===call.part.id&&path.isAbsolute(match[3])&&path.basename(match[3])===taskId+'.output'&&match[4]===`Monitor "${c.input.description}" stream ended`&&match[5]===c.marker+'_LAST','exact native Monitor stream end');
 A(n.promptSource==='system'&&n.turnOrigin==='task_notification'&&uuid(n.promptId)&&n.origin.producer==='session-task'&&Object.keys(n.origin).every(k=>['kind','producer','runId'].includes(k))&&(!Object.hasOwn(n.origin,'runId')||typeof n.origin.runId==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(n.origin.runId)),'native Monitor callback origin');
 const endSubmit=submits.filter(e=>e.body.prompt_id===n.promptId&&e.body.prompt===text(n));A.equal(endSubmit.length,1);A.equal(submits.length,3,'no additional human or callback');
 const assistants=rows.filter(x=>x.row.type==='assistant');A(assistants.every(x=>x.row.message?.model==='claude-sonnet-5-5'),'selected Monitor model');
 const firstFinals=assistants.filter(x=>x.row.message?.stop_reason==='end_turn'&&chain(x).has(first.row.uuid)&&!chain(x).has(n.uuid));A.equal(firstFinals.length,1);const parent=firstFinals[0];
 const finals=assistants.filter(x=>x.row.message?.stop_reason==='end_turn'&&chain(x).has(n.uuid));A.equal(finals.length,1);const final=finals[0];
 A(text(parent.row).includes(c.marker+'_FIRST')&&text(final.row).includes(c.marker+'_LAST')&&chain(notification).has(parent.row.uuid),'responses attributable to both native Monitor events');
 const stops=hooks.filter(e=>e.hook_event_name==='Stop');A.equal(stops.length,separate?3:2);const [busy,settled]=stops.slice(-2);
 A(stops.every(e=>Array.isArray(e.body.background_tasks)&&Array.isArray(e.body.session_crons)&&e.body.session_crons.length===0),'complete native Monitor censuses');
 const job=busy.body.background_tasks[0];A(busy.body.prompt_id===firstId&&busy.body.last_assistant_message===text(parent.row)&&clock(busy)>=parent.at&&busy.body.background_tasks.length===1&&job.id===taskId&&job.type==='shell'&&job.status==='running'&&job.description===c.input.description&&job.command===c.input.command,'native first Stop retains own Monitor job');
 A(settled.body.prompt_id===n.promptId&&settled.body.last_assistant_message===text(final.row)&&settled.body.background_tasks.length===0&&clock(settled)>=final.at&&clock(settled)>clock(busy),'native final Stop is empty');
 if(separate){
  const initial=stops[0];
  const roots=assistants.filter(x=>x.row.message?.stop_reason==='end_turn'&&x!==parent&&x!==final);
  A.equal(roots.length,1,'one native human Stop response');
  const root=roots[0];
  const ownsPrompt=(r,expected)=>['promptId','turnPromptId'].every(key=>!Object.hasOwn(r,key)||r[key]===expected);
  A(n.message?.role==='user'&&typeof n.message.content==='string'&&ownsPrompt(n,n.promptId)
    &&ownsPrompt(root.row,h.promptId)&&ownsPrompt(parent.row,firstId)&&ownsPrompt(final.row,n.promptId),
  'exact separate native Monitor response ownership');
  A(chain(root).has(ack.row.uuid)&&chain(first).has(root.row.uuid)&&ack.at<=root.at
    &&initial.body.prompt_id===h.promptId&&initial.body.last_assistant_message===text(root.row)
    &&equal(initial.body.background_tasks,busy.body.background_tasks),'native human Stop retains the same Monitor job');
  const {nativeTerminalDiagnostic}=require('./claude_cli318_internal_stop');
  for(const [response,callback] of [[root,first],[parent,notification]]){
   let descendant=callback;
   while(descendant.row.parentUuid!==response.row.uuid){
    const diagnostic=seen.get(descendant.row.parentUuid);
    nativeTerminalDiagnostic(diagnostic.row);
    A(response.at<=diagnostic.at&&diagnostic.at<=descendant.at,'ordered native Monitor Stop diagnostics');
    descendant=diagnostic;
   }
  }
  A(h.promptId!==n.promptId&&root.at<=clock(initial)&&clock(initial)<=first.at
    &&first.at<=clock(firstSubmit[0])&&clock(firstSubmit[0])<=parent.at
    &&clock(busy)<=notification.at&&notification.at<=clock(endSubmit[0])&&clock(endSubmit[0])<=final.at,
  'ordered native Monitor notifications and exact submit clocks');
 }
 A(human.at<=call.at&&call.at<=ack.at&&ack.at<=first.at&&first.at<=parent.at&&parent.at<=notification.at&&notification.at<=final.at,'native Monitor source order');
 A(rows.filter(x=>x.row.type==='user').every(x=>[h.uuid,lookupResult?.row.uuid,ack.row.uuid,n.uuid,separate?first.row.uuid:null].includes(x.row.uuid)),'no additional Monitor user result');
 A(final.at<=observed,'native final is available at observation');
 const malformedBuild=rows.some(x=>!nativeBuild(x.row.version));
 return{contract:c,human,records:rows,call,ack,taskId,first,parent,notification,final,busy,settled,completionQualified:true,
  native_version:malformedBuild?null:version??null,native_version_status:malformedBuild?'malformed-native-build':version===undefined?'missing-native-build':'observed'};
}
function checkpoints(recorder){
 const out=new Map(),x=inspect(recorder);
 for(const cp of recorder.events.filter(e=>e.type==='checkpoint')){
  if(!['prompt_sent','parent_returned','done'].includes(cp.label))continue;
  const p={prompt_sent:x.human,parent_returned:x.parent,done:x.final}[cp.label],snapshot=cp.snapshot_at_ms??cp.t_ms,observed=cp.operator_observed_at_ms??cp.t_ms;
  if(cp.label==='done')inspect(recorder,{snapshot,observed});
  A(p.acquired<=snapshot&&p.at<=observed,'actual acquired Monitor transition before observation');
  out.set(cp,{...cp,t_ms:p.at,gt_source:'native_transcript',gt_precision:'definitive',native_uuid:p.row.uuid,native_acquired_at_ms:p.acquired,operator_observed_at_ms:observed});
 }
 out.nativeMonitor=x;return out;
}
module.exports={inspect,checkpoints};
