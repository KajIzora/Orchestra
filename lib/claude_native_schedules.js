'use strict';
// An owned root Stop observes the native session-memory cron list. Desktop
// CronCreate and plug-in Create/List can report a pending one-shot before Stop.
const {createHash}=require('node:crypto');
const {isDeepStrictEqual:eq,types}=require('node:util');
const path=require('node:path');
const {aliases,rootHookPhaseMatches}=require('./claude_cli310_fork_metadata');
const SOURCE='claude-cli-session-crons',PLATFORM='claude-cli',BINDING='native-session-cron-list';
const DESKTOP='claude-code-desktop';
const PLUGIN='claude-code-plugin';
const HOST_FIELDS=['host','remote_host','remoteHost','source_host'];
const ROUTE_FIELDS=['execution_mode','execution_route','execution_source'];
const absent=v=>v==null||v==='';
const MAX=10,ID=/^[a-f0-9]{8}$/;
const UUID=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const WAKEUP='ScheduleWakeup';
const WAKE_REPORT_KEYS=['source','submit_seq','submit_at_ms','pre_seq','pre_at_ms','post_seq','post_at_ms','value_ms'];
const WAKE_ANCHOR_KEYS=['anchor_seq','anchor_at_ms',...WAKE_REPORT_KEYS];
const CRON_REPORT_KEYS=['create_seq','create_at_ms','list_seq','list_at_ms','value_ms'];
const DESKTOP_CRON_REPORT_KEYS=['source','submit_seq','submit_at_ms','pre_seq','pre_at_ms','post_seq','post_at_ms','value_ms'];
const H=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
function plain(v){return !!v&&typeof v==='object'&&!types.isProxy(v)&&Object.getPrototypeOf(v)===Object.prototype;}
function data(v,d=0){if(typeof v==='string'){if(v.length>1048576)throw Error('Claude schedule text size');return;}if(v===null||typeof v==='boolean'||typeof v==='number'&&Number.isFinite(v))return;if(!v||typeof v!=='object'||types.isProxy(v)||d>24||![Object.prototype,Array.prototype,null].includes(Object.getPrototypeOf(v)))throw Error('Claude schedule inert data');if(Array.isArray(v)&&v.length>5000||!Array.isArray(v)&&Object.keys(v).length>256)throw Error('Claude schedule cohort size');for(const k of Reflect.ownKeys(v)){const x=Object.getOwnPropertyDescriptor(v,k);if(typeof k!=='string'||!Object.hasOwn(x,'value'))throw Error('Claude schedule inert descriptor');data(x.value,d+1);}}
function exact(v,keys){return plain(v)&&eq(Object.keys(v).sort(),keys.slice().sort());}
const text=(v,n)=>typeof v==='string'&&v.trim().length>0&&v.length<=n&&!/[\0\r\n]/.test(v);
function desktopSchedule(value) {
 if(!text(value,500))return false;
 const fields=value.split(/ +/), bounds=[[0,59],[0,23],[1,31],[1,12],[0,7]];
 return fields.length===bounds.length&&fields.every((field,i)=>field.split(',').every(part=>{
  const m=/^(\*|\d{1,2})(?:-(\d{1,2}))?(?:\/(\d{1,2}))?$/.exec(part);
  if(!m)return false;
  const [low,high]=bounds[i],start=m[1]==='*'?low:Number(m[1]),end=m[2]===undefined?high:Number(m[2]);
  return start>=low&&start<=high&&end>=start&&end<=high
   &&!(m[1]==='*'&&m[2]!==undefined)&&(m[3]===undefined||Number(m[3])>0);
 }));
}
const iso=n=>Number.isSafeInteger(n)&&n>0&&n<=8640000000000000?new Date(n).toISOString():null;
const ordered=(left,right)=>left.seq<right.seq&&left.at<=right.at;
const validPoint=point=>Number.isSafeInteger(point.seq)&&point.seq>0&&!!iso(point.at);
const sourcePoint=r=>({seq:r.seq,at:r.t_ms});
const validSourcePoint=r=>validPoint(sourcePoint(r))&&(r.t_iso===undefined||r.t_iso===iso(r.t_ms));
function reportedNext(report,observation,platform){
 const anchoredWake=exact(report,WAKE_ANCHOR_KEYS)&&report.source===WAKEUP;
 const wake=anchoredWake||platform===DESKTOP&&exact(report,WAKE_REPORT_KEYS)&&report.source===WAKEUP;
 const desktop=exact(report,DESKTOP_CRON_REPORT_KEYS)&&report.source==='CronCreate';
 if(!wake&&!desktop&&!exact(report,CRON_REPORT_KEYS))throw Error('Claude reported next source');
 const point=prefix=>({seq:report[prefix+'_seq'],at:report[prefix+'_at_ms']});
 const points=(anchoredWake?['anchor','submit','pre','post']:wake||desktop?['submit','pre','post']:['create','list']).map(point);
 const last=points.at(-1);
 points.push({seq:observation.seq,at:observation.at_ms});
 if(!points.every((p,i)=>validPoint(p)&&(!i||ordered(points[i-1],p)
    ||(desktop||platform===PLUGIN)&&i===points.length-1&&p.seq===last.seq&&p.at===last.at))||
    !iso(report.value_ms)||(wake||desktop||platform===PLUGIN)&&report.value_ms<=observation.at_ms
    ||platform===PLUGIN&&!exact(report,CRON_REPORT_KEYS))throw Error('Claude reported next source');
 return {state_reason:'reported_next_run',next_run_at:iso(report.value_ms),
  next_run_reported_at:iso(last.at),...(wake||desktop?{next_run_report_source:report.source}:{})};
}
// Native source position plus structural item fields; no hash of private prompt prose.
function generation(o,c){return H([SOURCE,o.seq,o.at_ms,c.id,c.schedule,c.recurring,...c.reported_next_run?['native-reported-next',c.reported_next_run]:[]]);}
function observation(row,reports=null){
 const b=row.body;if(!Array.isArray(b.session_crons)||b.session_crons.length>MAX)throw Error('Claude schedule list');
 const items=b.session_crons.map(c=>{if(!exact(c,['id','schedule','recurring','prompt'])||!ID.test(c.id)||!text(c.schedule,500)||!/^\S+(?: +\S+){4}$/.test(c.schedule)||typeof c.recurring!=='boolean'||typeof c.prompt!=='string'||!c.prompt.trim()||c.prompt.length>1100)throw Error('Claude schedule item');const report=reports?.get(c.id);return{id:c.id,schedule:c.schedule,recurring:c.recurring,title:c.prompt.slice(0,200),...report?{reported_next_run:structuredClone(report)}:{}};});
 return{seq:row.seq,at_ms:row.t_ms,items};
}
function project(o,platform=PLATFORM,host=''){
 data(o);if(![PLATFORM,DESKTOP,PLUGIN].includes(platform)||host||!exact(o,['seq','at_ms','items'])||!Number.isSafeInteger(o.seq)||o.seq<1||!iso(o.at_ms)||!Array.isArray(o.items)||o.items.length>MAX
  ||platform===PLUGIN&&(o.items.length!==1||!o.items[0]?.reported_next_run||!desktopSchedule(o.items[0].schedule)))throw Error('Claude schedule observation');
 const seen=new Set();const tasks=o.items.map(c=>{if(!(exact(c,['id','schedule','recurring','title'])||exact(c,['id','schedule','recurring','title','reported_next_run']))||!ID.test(c.id)||seen.has(c.id)||!text(c.schedule,500)||!(platform===DESKTOP?desktopSchedule(c.schedule):/^\S+(?: +\S+){4}$/.test(c.schedule))||typeof c.recurring!=='boolean'||typeof c.title!=='string'||!c.title.trim()||c.title.length>200)throw Error('Claude schedule item');seen.add(c.id);const t={task_id:c.id,title:c.title,native_state:'unknown',state_reason:'no_next_run',schedule:c.schedule,one_shot:!c.recurring,updated_at:iso(o.at_ms),observed_at:iso(o.at_ms),executor:'local',thread_mode:'session'};
  if(c.reported_next_run!==undefined){
   if(c.recurring)throw Error('Claude reported next source');
   Object.assign(t,reportedNext(c.reported_next_run,o,platform));
  }
  t.generation_sha256=generation(o,c);return t;});
 return tasks.length?{source:SOURCE,platform,binding:BINDING,account_binding:'session-store',pending_count:0,observed_at:iso(o.at_ms),tasks}:null;
}
function validateServed(v){
 data(v);
 const fields=['source','platform','binding','account_binding','pending_count','observed_at','tasks'];
 if(!exact(v,fields)||v.source!==SOURCE
   ||![PLATFORM,DESKTOP,PLUGIN].includes(v.platform)||v.binding!==BINDING||v.account_binding!=='session-store'
   ||v.pending_count!==0||!Array.isArray(v.tasks)||!v.tasks.length||v.tasks.length>MAX)throw Error('Claude schedule served shape');
 const at=Date.parse(v.observed_at);if(iso(at)!==v.observed_at)throw Error('Claude schedule served clock');
 const taskFields=['task_id','title','native_state','state_reason','schedule','one_shot','updated_at','observed_at','executor','thread_mode','generation_sha256'];
 const o={seq:1,at_ms:at,items:v.tasks.map(t=>{
  const report=Object.hasOwn(t,'next_run_at')||Object.hasOwn(t,'next_run_reported_at');
  const named=Object.hasOwn(t,'next_run_report_source');
  const expectedSources=v.platform===DESKTOP?['CronCreate',WAKEUP]:[WAKEUP];
  const keys=[...taskFields,...(report?['next_run_at','next_run_reported_at']:[]),...(named?['next_run_report_source']:[])];
  if(!exact(t,keys)||typeof t.one_shot!=='boolean'||typeof t.generation_sha256!=='string'||
     !/^[a-f0-9]{64}$/.test(t.generation_sha256)||named&&(!report||!expectedSources.includes(t.next_run_report_source))||v.platform===DESKTOP&&report&&!named
     ||v.platform===PLUGIN&&(v.tasks.length!==1||!report||named||!desktopSchedule(t.schedule)))throw Error('Claude schedule served task');
  const next=Date.parse(t.next_run_at),reported=Date.parse(t.next_run_reported_at);
  if(report&&(!t.one_shot||iso(next)!==t.next_run_at||iso(reported)!==t.next_run_reported_at||
     reported>at||(named||v.platform===PLUGIN)&&next<=at))throw Error('Claude reported next served clock');
  return{id:t.task_id,title:t.title,schedule:t.schedule,recurring:!t.one_shot};
 })};
 // The served view retains report clocks, not the private hook positions.
 const expected=project(o,v.platform===PLUGIN?PLATFORM:v.platform);
 expected.platform=v.platform;
 expected.tasks.forEach((t,i)=>{
  const original=v.tasks[i];
  t.generation_sha256=original.generation_sha256;
  if(Object.hasOwn(original,'next_run_at')){
   t.state_reason='reported_next_run';
   t.next_run_at=original.next_run_at;
   t.next_run_reported_at=original.next_run_reported_at;
   if(Object.hasOwn(original,'next_run_report_source'))t.next_run_report_source=original.next_run_report_source;
  }
 });
 if(!eq(expected,v))throw Error('Claude schedule served projection');
 return v;
}
function sanitizeServed(v,redact){validateServed(v);const out=structuredClone(v);for(const t of out.tasks)t.title=redact(t.title);return validateServed(out);}
function sanitizeCapture(v,redact){
 data(v);
 if(!exact(v,['source','observation','output'])||v.source!==SOURCE
   ||!eq(project(v.observation,v.output?.platform,v.output?.host),v.output))throw Error('Claude schedule source/output counterpart');
 const o=structuredClone(v.observation);
 for(const t of o.items)t.title=redact(t.title);
 return{source:SOURCE,observation:o,output:project(o,v.output.platform)};
}
function desktopWakeRecording(rec) {
 return rec?.provider==='claude'&&rec.source==='local'&&['background-wakeup','background-checkin'].includes(rec.scenario)
  &&rec.claude_hold_policy==='hold-v2'&&rec.claude_wakeup_hold_dropped===true
  &&rec.watch_link?.kind==='ide_agent'&&rec.watch_link.provider==='claude'&&rec.watch_link.source==='local'
  &&isDesktop(rec.watch_link)&&!rec.watch_link.host&&!rec.watch_link.remote_host
  &&Object.hasOwn(rec,'claude_native_schedule_capture');
}
function selectedRecordedDesktop(w) {
 if(selected(w))return true;
 if(!w||!/^~\/\.signal-bank\/replay\/path_[a-f0-9]{12}$/.test(w.workspace_path))return false;
 if(!/^(?:id|sess)_[a-f0-9]{12}$/.test(w?.session_id)||!/^~\/\.signal-bank\/replay\/path_[a-f0-9]{12}\.jsonl$/.test(w.transcript_path))return false;
 if(w.sessionId!=null&&w.sessionId!==w.session_id||w.transcriptPath!=null&&w.transcriptPath!==w.transcript_path)return false;
 const {sessionId,transcriptPath,...watch}=w;
 return selected({...watch,session_id:'00000000-0000-4000-8000-000000000000',transcript_path:'/signal-bank/replay.jsonl'});
}
function desktopWatchHash(watch) {
 return createHash('sha256').update(require('./live_feed_archive_store').bindingKeyForWatch(watch)).digest('hex');
}
function desktopCheckinTranscript(rec, submit, pre, post, stop, start, terminal) {
 const phases=(rec.transcript_phases||[]).filter(phase=>phase.state==='done');
 if(phases.length!==1)throw Error('ScheduleWakeup terminal transcript');
 const ref=phases[0].transcript_ref, text=rec.transcripts?.[ref];
 if(typeof text!=='string'||!text||Buffer.byteLength(text)>4*1024*1024)throw Error('ScheduleWakeup terminal transcript');
 const rows=text.split('\n').filter(line=>line.trim()).map(JSON.parse);
 const watch=rec.watch_link, anchor=Date.parse(rec.recorded_at), body=post.body;
 const id=toolId(body), query=promptId(submit.body);
 const blocks=r=>Array.isArray(r.message?.content)?r.message.content:[];
 // Current SDK request diagnostics can copy the same blocks. Only native
 // execution rows can be the call or result that owns this callback.
 const call=rows.flatMap((row,index)=>row.type==='assistant'
   ?blocks(row).flatMap((block,blockIndex)=>block.type==='tool_use'&&block.id===id?[{row,index,block,blockIndex}]:[]):[]);
 const result=rows.flatMap((row,index)=>row.type==='user'
   ?blocks(row).flatMap((block,blockIndex)=>block.type==='tool_result'&&block.tool_use_id===id?[{row,index,block,blockIndex}]:[]):[]);
 const callbacks=rows.flatMap((row,index)=>row.type==='user'&&row.promptId===promptId(start.body)
   &&typeof row.message?.content==='string'?[{row,index}]:[]);
 const owned=r=>r.sessionId===watch.session_id&&r.cwd===watch.workspace_path&&r.entrypoint==='claude-desktop'
   &&r.isSidechain===false&&typeof r.uuid==='string'&&r.uuid
   &&!nestedSource(r)&&(!Object.hasOwn(r,'session_id')||r.session_id===r.sessionId)
   &&(!Object.hasOwn(r,'parent_uuid')||r.parent_uuid===r.parentUuid)
   &&['isApiErrorMessage','interrupted','cancelled','is_error'].every(k=>r[k]!==true)
   &&HOST_FIELDS.every(k=>absent(r[k]));
 if(call.length!==1||result.length!==1||callbacks.length!==1)throw Error('ScheduleWakeup native transcript pair and callback');
 const [c]=call,[r]=result,[callback]=callbacks;
 const callAt=Date.parse(c.row.timestamp),resultAt=Date.parse(r.row.timestamp);
 if(!owned(c.row)||!owned(r.row)||c.row.type!=='assistant'||c.row.message.role!=='assistant'
   ||r.row.type!=='user'||r.row.message.role!=='user'||c.block.name!==WAKEUP||!eq(c.block.input,body.tool_input)
   ||!exact(c.block.caller,['type'])||c.block.caller.type!=='direct'||r.block.is_error===true
   ||r.row.parentUuid!==c.row.uuid||r.row.sourceToolAssistantUUID!==c.row.uuid||r.row.promptId!==query
   ||r.row.prompt_id!=null&&r.row.prompt_id!==query||c.row.promptId!=null&&c.row.promptId!==query
   ||r.index<=c.index||!iso(callAt)||!iso(resultAt)
   ||callAt<anchor+submit.t_ms||callAt>anchor+pre.t_ms||resultAt<callAt||resultAt>anchor+stop.t_ms
   ||!eq(r.row.toolUseResult,body.tool_response))throw Error('ScheduleWakeup native transcript ownership and clock');
 const scheduled=callback.row, at=Date.parse(scheduled.timestamp);
 if(!owned(scheduled)||scheduled.message.role!=='user'||scheduled.message.content!==start.body.prompt
   ||scheduled.isMeta!==true||scheduled.turnOrigin!=='scheduled'||scheduled.promptSource!=='system'
   ||scheduled.wakeupSource!=='loop_wakeup'||scheduled.prompt_id!=null&&scheduled.prompt_id!==scheduled.promptId
   ||callback.index<=r.index||!iso(at)||at<body.tool_response.scheduledFor
   ||at>anchor+start.t_ms||at>=anchor+terminal.t_ms)throw Error('ScheduleWakeup native callback origin');
 return {ref,c,r,callback,rows};
}
function desktopWakeHooks(rec, observation, item) {
 const anchor=Date.parse(rec.recorded_at), watch=rec.watch_link;
 const heldItem=observation.items[0];
 const workingItems=rec.claude_native_schedule_capture.working.input.observation.items;
 const [workingItem]=workingItems;
 const report=workingItem?.reported_next_run;
 // A later CronList can supersede the reported time on the Stop roster.
 // Both publications must still describe the same one-shot schedule.
 if(workingItems.length!==1||!heldItem||workingItem.id!==heldItem.id
   ||workingItem.schedule!==heldItem.schedule||workingItem.title!==heldItem.title
   ||workingItem.recurring!==false||heldItem.recurring!==false
   ||(heldItem.reported_next_run===undefined?rec.scenario!=='background-wakeup':!eq(report,heldItem.reported_next_run)))
   throw Error('Working and Done schedule identity');
 const owned=rec.hook_events.filter(({body})=>body.session_id===watch.session_id
   &&body.cwd===watch.workspace_path&&body.transcript_path===watch.transcript_path);
 const at=(time,name)=>owned.find(h=>h.t_ms===time-anchor&&hook(h)===name);
 const submit=at(report?.submit_at_ms,'UserPromptSubmit');
 const pre=at(report?.pre_at_ms,'PreToolUse');
 const post=at(report?.post_at_ms,'PostToolUse');
 const stop=at(observation.at_ms,'Stop');
 const prompt=promptId(submit?.body||{});
 const input=post?.body.tool_input, result=post?.body.tool_response;
 const id=toolId(post?.body||{});
 const cron=stop?.body.session_crons;
 const tool=rec.scenario==='background-checkin'?WAKEUP:'CronCreate';
 if(report?.source!==tool||!prompt||!id||!pre||!stop
   ||toolId(pre.body)!==id||[pre,post].some(h=>h.body.tool_name!==tool)
   ||[pre,post,stop].some(h=>promptId(h.body)!==prompt)
   ||!rootHookPhaseMatches(submit.body,[pre.body,post.body,stop.body],{
     sid:watch.session_id,cwd:watch.workspace_path,prompt,
   })||!eq(pre.body.tool_input,input)
   ||!Array.isArray(cron)||cron.length!==1||cron[0].id!==item.task_id||cron[0].schedule!==item.schedule
   ||cron[0].recurring!==false||cron[0].prompt!==input.prompt||input.prompt.slice(0,200)!==item.title
   ||(tool===WAKEUP ? input.noop!==false||result?.scheduledFor!==report.value_ms
     : input.cron!==item.schedule||input.recurring!==false||input.durable!=null&&input.durable!==false
       ||result?.id!==item.task_id||result.recurring!==false||result.durable!==false||result.nextFireAt!==report.value_ms))
   throw Error(tool+' hooks and roster');
 if(heldItem.reported_next_run===undefined){
  const updates=owned.filter(event=>event.seq>post.seq&&event.seq<stop.seq&&scheduleTool(event));
  const [request,result]=updates;
  if(updates.length!==2||hook(request)!=='PreToolUse'||hook(result)!=='PostToolUse'
    ||updates.some(event=>!sourceHeader(event,watch,watch.workspace_path)
      ||event.body.tool_name!=='CronList'||!exact(event.body.tool_input,[]))
    ||!toolId(request.body)||toolId(request.body)!==toolId(result.body)
    ||!rootHookPhaseMatches(submit.body,updates.map(event=>event.body),{sid:watch.session_id,cwd:watch.workspace_path,prompt}))
   throw Error('CronCreate report was not superseded by its own native CronList');
 }
 const start=owned.find(h=>h.t_ms===rec.expected?.cron_resume_ladder?.fired_t_ms
   &&hook(h)==='UserPromptSubmit'&&h.body.prompt===cron[0].prompt);
 const wakePrompt=promptId(start?.body||{});
 const terminal=owned.find(h=>h.t_ms>start?.t_ms&&hook(h)==='Stop'&&promptId(h.body)===wakePrompt
   &&Array.isArray(h.body.session_crons)&&h.body.session_crons.length===0);
 if(!wakePrompt||wakePrompt===prompt||!terminal||!rootHookPhaseMatches(start.body,[terminal.body],{
   sid:watch.session_id,cwd:watch.workspace_path,prompt:wakePrompt,
 }))throw Error('callback hooks and roster');
 return {pre,post,stop,start,terminal,tool,report,
  ...(tool===WAKEUP?{transcript:desktopCheckinTranscript(rec,submit,pre,post,stop,start,terminal)}:{})};
}
function desktopWakeRecordingProblems(rec) {
 if(!desktopWakeRecording(rec)||!selectedRecordedDesktop(rec.watch_link))return ['Desktop native schedule capture scope'];
 try {
  const c=rec.claude_native_schedule_capture, anchor=Date.parse(rec.recorded_at);
  data(c);
  if(!exact(c,['source','task_created_at','working','done'])||c.source!==SOURCE
    ||!iso(c.task_created_at))throw Error('capture shape');
  for(const entry of [c.working,c.done]){
   if(!exact(entry,['app_trace_seq','publication_clock','input'])||!Number.isSafeInteger(entry.app_trace_seq)
     ||entry.app_trace_seq<1||entry.input?.output?.platform!==DESKTOP)throw Error('publication shape');
  }
  const checked=sanitizeCapture(c.done.input,value=>value);
  const workingInput=sanitizeCapture(c.working.input,value=>value);
  const [item]=checked.output.tasks;
  const publication=require('./feed_publication_clock').validatePublicationClock(c.done.publication_clock);
  const firstPublication=require('./feed_publication_clock').validatePublicationClock(c.working.publication_clock);
  const rows=rec.live_feed_rows||[];
  const published=(key)=>rows.find(entry=>entry.app_trace_seq===c[key].app_trace_seq+1
    &&eq(entry.publication_clock,c[key].publication_clock));
  const held=published('done'), creating=published('working');
  const binding=desktopWatchHash(rec.watch_link);
  const own=entry=>entry.row?.session_key===rec.watch_link.session_id&&entry.row.provider==='claude'
    &&isDesktop(entry.row)&&entry.row.lifecycle?.cwd===rec.watch_link.workspace_path
    &&entry.row.watch_binding_sha256===binding&&['','local'].includes(entry.row.watch_execution_mode)
    &&!entry.row.lifecycle?.remote_host;
  const ladder=rec.expected?.cron_resume_ladder;
  const {stop,start,terminal,report}=desktopWakeHooks(rec,checked.observation,item);
  const fire=rec.claude_cron_fires?.find(stamp=>stamp.id===item.task_id&&stamp.stop_rel_ms===stop.t_ms
    &&stamp.fire_rel_ms===report.value_ms-anchor);
  const working=rows.find(entry=>entry.app_trace_seq>held?.app_trace_seq&&entry.row?.state==='working'
    &&own(entry)&&entry.row.task_id===held.row.task_id&&entry.row.turn_id!==held.row.turn_id
    &&!entry.row.lifecycle.native_schedules&&entry.app_now_ms>=anchor+start.t_ms);
  const done=rows.find(entry=>entry.app_trace_seq>working?.app_trace_seq&&entry.row?.state==='done'
    &&own(entry)&&entry.row.task_id===working.row.task_id&&entry.row.turn_id===working.row.turn_id
    &&!entry.row.lifecycle.native_schedules&&entry.app_now_ms>=anchor+terminal.t_ms);
  const atStop=rec.scenario==='background-checkin';
  if(checked.output.tasks.length!==1||!held||!own(held)||held.row.state!=='done'
    ||!creating||!own(creating)||creating.row.state!=='working'||creating.app_trace_seq>=held.app_trace_seq
    ||firstPublication.at_ms<workingInput.observation.at_ms
    ||(atStop? !eq(workingInput,checked)||firstPublication.at_ms>=checked.observation.at_ms+require('./done_detection').DEFAULT_DEBOUNCE_MS
      : firstPublication.at_ms>=checked.observation.at_ms)
    ||creating.row.task_id!==held.row.task_id||creating.row.turn_id!==held.row.turn_id
    ||!eq(creating.row.lifecycle?.native_schedules,workingInput.output)
    ||!eq(held.row.lifecycle?.native_schedules,checked.output)||!fire||!working||!done
    ||ladder.cron_id!==item.task_id||fire.fire_rel_ms>start.t_ms
    ||publication.at_ms<checked.observation.at_ms+require('./done_detection').DEFAULT_DEBOUNCE_MS
    ||publication.at_ms>=report.value_ms)throw Error('native and served sequence');
  const callbackEpoch=working.row.watch_linked_at, creatingEpoch=creating.row.watch_linked_at;
  if(Date.parse(callbackEpoch)<anchor+start.t_ms||Date.parse(callbackEpoch)>working.app_now_ms
    ||Date.parse(callbackEpoch)>=anchor+terminal.t_ms||Date.parse(callbackEpoch)<=Date.parse(creatingEpoch)
    ||callbackEpoch!==done.row.watch_linked_at||creatingEpoch!==held.row.watch_linked_at
    ||creatingEpoch!==rec.watch_link.linked_at)throw Error('watch re-arm epoch');
  const events=rec.hook_events.map(({seq,t_ms,body})=>({seq,t_ms:anchor+t_ms,body}));
  if(events.some((event,i)=>!validSourcePoint(event)||i>0&&!ordered(sourcePoint(events[i-1]),sourcePoint(event))))throw Error('native hook order');
  let seq=0;
  for(const entry of rows){
   const at=entry.app_now_ms, linked_at=entry.row.watch_linked_at;
   const onCallback=entry.app_trace_seq>=working.app_trace_seq;
   if(!own(entry)||entry.row.task_id!==held.row.task_id
     ||entry.row.turn_id!==(onCallback?working:held).row.turn_id
     ||linked_at!==(onCallback?callbackEpoch:creatingEpoch)
     ||!Number.isSafeInteger(entry.app_trace_seq)||entry.app_trace_seq<=seq
     ||!iso(at)||iso(Date.parse(linked_at))!==linked_at||Date.parse(linked_at)>at)throw Error('watch epoch');
   seq=entry.app_trace_seq;
   const inputs=events.filter(event=>event.t_ms<=at);
   const observed=scheduleInput(inputs,{...rec.watch_link,linked_at},entry.row.lifecycle.cwd,at,c.task_created_at,true);
   const expected=entry===creating?workingInput:entry===held?checked:null;
   if(!eq(observed?.input.output??null,entry.row.lifecycle?.native_schedules??null)
     ||expected&&!eq(observed?.input,expected))throw Error('production schedule replay');
  }
  return [];
 }catch(e){return ['Desktop native schedule '+e.message];}
}
function sanitizeDesktopWakeHooks(rec, sanitized) {
 if(!desktopWakeRecording(rec))return sanitized;
 const {observation,output}=rec.claude_native_schedule_capture.done.input;
 const {pre,post,tool,report}=desktopWakeHooks(rec,observation,output.tasks[0]);
 const before=sanitized[rec.hook_events.indexOf(pre)].body;
 const after=sanitized[rec.hook_events.indexOf(post)].body;
 if(tool===WAKEUP){
  const {scheduledFor,clampedDelaySeconds,wasClamped}=post.body.tool_response;
  after.tool_response={scheduledFor,clampedDelaySeconds,wasClamped};
 }else{
  // The census already exposes the validated schedule. Keep the typed clock.
  const {id,recurring,durable,nextFireAt}=post.body.tool_response;
  before.tool_input.cron=after.tool_input.cron=output.tasks[0].schedule;
  after.tool_response={id,humanSchedule:'',recurring,durable,nextFireAt};
 }
 for(const [i,event] of rec.hook_events.entries()){
  sanitized[i].seq=event.seq;
  if(hook(event)==='SessionStart'&&event.body.source==='startup'&&event.seq===report?.anchor_seq
    &&sourceHeader(event,rec.watch_link,rec.watch_link.workspace_path)) sanitized[i].body.source='startup';
 }
 return sanitized;
}
function sanitizeDesktopCheckinTranscript(rec, out, pseudo) {
 if(rec.scenario!=='background-checkin'||!desktopWakeRecording(rec))return;
 const {observation,output}=rec.claude_native_schedule_capture.done.input;
 const {post,start,transcript:{ref,c,r,callback,rows}}=desktopWakeHooks(rec,observation,output.tasks[0]);
 const safe=String(out.transcripts[ref]).trim().split('\n').map(JSON.parse);
 if(safe.length!==rows.length)throw Error('ScheduleWakeup transcript projection order');
 const projectedPost=out.hook_events[rec.hook_events.indexOf(post)].body;
 for(const {row,index} of [c,r,callback]){
  const record=safe[index];
  record.uuid=pseudo(row.uuid,'id');
  if(typeof row.parentUuid==='string')record.parentUuid=pseudo(row.parentUuid,'id');
  if(typeof row.promptId==='string')record.promptId=pseudo(row.promptId,'id');
 }
 safe[c.index].message.content[c.blockIndex]={
  type:'tool_use',name:WAKEUP,id:projectedPost.tool_use_id,input:projectedPost.tool_input,caller:{type:'direct'},
 };
 safe[r.index].message.content[r.blockIndex].tool_use_id=projectedPost.tool_use_id;
 safe[r.index].sourceToolAssistantUUID=pseudo(r.row.sourceToolAssistantUUID,'id');
 safe[r.index].toolUseResult=projectedPost.tool_response;
 const scheduled=safe[callback.index];
 const projectedStart=out.hook_events[rec.hook_events.indexOf(start)].body;
 for(const key of ['isMeta','turnOrigin','promptSource','wakeupSource'])scheduled[key]=callback.row[key];
 scheduled.message.content=projectedStart.prompt;
 out.transcripts[ref]=safe.map(JSON.stringify).join('\n')+'\n';
}
const isDesktop=w=>['desktop','claude-code-desktop'].includes(w?.surface);
const isPlugin=w=>w?.surface==='plugin';
const frontendMatches=(b,w)=>isDesktop(w)
 ? [undefined,null,'desktop','claude-code-desktop'].includes(b.surface)&&[undefined,null,'claude-desktop'].includes(b.entrypoint)
 : isPlugin(w) ? [undefined,null,'plugin',PLUGIN].includes(b.surface)&&[undefined,null,'claude-vscode'].includes(b.entrypoint)
 : [undefined,null,'cli'].includes(b.surface)&&[undefined,null,'cli'].includes(b.entrypoint);
function selected(w){
 try{
  data(w);
  if(!plain(w)||w.kind!=='ide_agent'||w.provider!=='claude'||w.stream_optin===false
    ||!absent(w.source_kind)||!(w.surface==='cli'||isDesktop(w)||isPlugin(w))
    ||!['local','ssh'].includes(w.source)
    ||['agent_id','agentId','subagent_id','subagentId','parent_tool_use_id','parentToolUseID','parentToolUseId'].some(k=>!absent(w[k]))
    ||w.sessionId!=null&&w.sessionId!==w.session_id||w.transcriptPath!=null&&w.transcriptPath!==w.transcript_path
    ||typeof w.session_id!=='string'||!UUID.test(w.session_id)
    ||typeof w.transcript_path!=='string'||!path.isAbsolute(w.transcript_path))return false;
  if(isPlugin(w)){
   if(typeof w.workspace_path!=='string'||!path.isAbsolute(w.workspace_path)
     ||path.normalize(w.workspace_path)!==w.workspace_path||path.normalize(w.transcript_path)!==w.transcript_path
     ||path.basename(w.transcript_path)!==w.session_id+'.jsonl'
     ||['error','unknown','unavailable'].includes(w.native_source_state))return false;
   aliases(w,{sid:w.session_id,cwd:w.workspace_path,root:true,host:''});
  }
  if(w.source==='local')return HOST_FIELDS.every(k=>!w[k])
    &&['execution_mode','execution_route','execution_source','watch_execution_mode'].every(k=>absent(w[k])||w[k]==='local');
  // SSH tracking was cut (2026-11-18): a CLI, Desktop or Plugin watch over SSH is never selected.
  return false;
 }catch{return false;}
}
const watchOf=t=>t?.watch_tracking||t?.cursor_tracking||t?.paused_watch_tracking||(t?.watch_finished?t.completed_watch_tracking:null)||(t?.completed_watch_tracking?.clear_cancelled?t.completed_watch_tracking:null);
const rowIdentity=r=>JSON.stringify([r.task_id,r.session_key,r.provider,r.surface,r.turn_id,r.lifecycle?.cwd,r.lifecycle?.remote_host]);
function rootSourceOwner(b,w,cwd){
 if(isPlugin(w))try{aliases(b,{sid:w.session_id,cwd,root:true,host:''});}catch{return false;}
 return !(b.sessionId!=null&&b.sessionId!==w.session_id
  ||b.transcript_path!==w.transcript_path||b.transcriptPath!=null&&b.transcriptPath!==w.transcript_path
  ||b.cwd!==cwd||w.workspace_path!=null&&w.workspace_path!==cwd||!sourceMachineMatches(b,w)
  ||['isSidechain','is_sidechain','isMeta','is_error','isError','cancelled','canceled','interrupted'].some(k=>Object.hasOwn(b,k)&&b[k]!==false)
  ||!frontendMatches(b,w)||b.provider!=null&&b.provider!=='claude'
  ||['source_kind','sourceKind','channel_id','channelId'].some(k=>!absent(b[k])));
}
const nestedSource=b=>['agent_id','agentId','subagent_id','subagentId','parent_tool_use_id','parentToolUseId',
 'parentToolUseID','parent_agent_id','parentAgentId','parent_session_id','parentSessionId',
 'parent_task_id','parentTaskId','agent_type','subagent_type'].some(k=>!absent(b[k]));
function sourceMachineMatches(b,w){
 return w.source!=='ssh'&&HOST_FIELDS.every(k=>absent(b[k]))&&localSource(b)
    &&ROUTE_FIELDS.every(k=>absent(b[k])||b[k]==='local');
}
// A different named machine cannot replace this watch's native phase. A row
// naming our host alongside a conflicting alias still needs owner validation.
const concernsWatch=(b,w)=>w.source!=='ssh';
// The hook log retains native build metadata for review. The inventory and
// owned report records determine whether the schedule can be served.
function sourceRow(rows,w,cwd,at,birth,recorded=false){
 if(!Array.isArray(rows)||rows.length>5000||!Number.isSafeInteger(at)||typeof cwd!=='string'
   ||!path.isAbsolute(cwd)&&!(recorded&&/^~\/\.signal-bank\/replay\/path_[a-f0-9]{12}$/.test(cwd)))return null;
 const stops=rows.filter(r=>r?.body?.session_id===w.session_id&&(r.body.hook_event_name||r.body.event_name)==='Stop'&&concernsWatch(r.body,w));
 for(const r of stops){
  data(r);
  if(!validSourcePoint(r)||r.t_ms>at)throw Error('Claude schedule source order');
 }
 stops.sort((a,b)=>a.seq-b.seq);
 let found=null;
 for(const [i,r] of stops.entries()){
  if(i&&!ordered(sourcePoint(stops[i-1]),sourcePoint(r)))throw Error('Claude schedule source order');
  const b=r.body;
  if(nestedSource(b))continue;
  if(r.t_ms<birth||r.t_ms<Date.parse(w.linked_at))continue;
  if(!rootSourceOwner(b,w,cwd))throw Error('Claude schedule source owner');
  found=r; // Missing/invalid newer lists withhold, never fall back to a prior list.
 }
 return found;
}
// since() creates new wrappers; native body identity and source position remain stable.
function sameSource(a,b){return !!a&&!!b&&a.body===b.body&&a.seq===b.seq&&a.t_ms===b.t_ms&&a.t_iso===b.t_iso;}
const sessionStartSource=b=>b.hook_event_name==='SessionStart'&&['startup','resume','clear','compact','fork'].includes(b.source);
const localSource=b=>absent(b.source)||b.source==='local'||sessionStartSource(b);
function sourceHeader(r,w,cwd){const b=r?.body;if(!b||b.session_id!==w.session_id)return false;data(r);if(b.event_name!==undefined&&b.hook_event_name!==undefined&&b.event_name!==b.hook_event_name||['source_epoch','sourceEpoch'].some(k=>Object.hasOwn(b,k)&&b[k]!==w.source_epoch))return false;
 if(isPlugin(w)&&(b.manual===true||Object.hasOwn(b,'hookEventName')&&b.hookEventName!==b.hook_event_name))return false;
 return !nestedSource(b)&&rootSourceOwner(b,w,cwd);
}
function promptId(body){
 const id=body.prompt_id??body.promptId;
 return typeof id==='string'&&id? id : '';
}
function toolId(b){const id=b.tool_use_id;if(typeof id!=='string'||!/^[A-Za-z0-9_.:-]{1,200}$/.test(id)||['toolUseId','toolUseID','tool_call_id','call_id'].some(k=>Object.hasOwn(b,k)&&b[k]!==id))return'';return id;}
const hook=r=>r.body.hook_event_name;
const scheduleTool=(r,name=hook(r))=>['PreToolUse','PostToolUse','PostToolUseFailure'].includes(name)&&
 ['CronCreate','CronDelete','CronList',WAKEUP].includes(r.body.tool_name);
const sourceReport=(byId=new Map(),refs=[])=>({byId,refs,views:refs.map(r=>JSON.stringify(r))});
function desktopCronReports(own, stop, q, host) {
 const limit=stop?.seq??Infinity;
 const boundary=own.findLast(r=>r.seq<limit&&['Stop','SessionStart','SessionEnd'].includes(hook(r)));
 const phase=own.filter(r=>r.seq>(boundary?.seq??0)&&r.seq<limit);
 const submits=phase.filter(r=>hook(r)==='UserPromptSubmit');
 const changes=phase.filter(r=>scheduleTool(r));
 if(submits.length!==1||changes.length!==2)return sourceReport();
 const [submit]=submits,[pre,post]=changes;
 const input=post.body.tool_input,result=post.body.tool_response,id=toolId(post.body);
 const {session_id:sid,cwd}=submit.body;
 q=q||promptId(submit.body);
 if(!q||!id||[pre,post].some(r=>r.body.tool_name!=='CronCreate'||toolId(r.body)!==id)
   ||hook(pre)!=='PreToolUse'||hook(post)!=='PostToolUse'||[submit,pre,post].some(r=>promptId(r.body)!==q)
   ||!rootHookPhaseMatches(submit.body,stop?[pre.body,post.body,stop.body]:[pre.body,post.body],{sid,cwd,prompt:q,host})
   ||!ordered(sourcePoint(submit),sourcePoint(pre))||!ordered(sourcePoint(pre),sourcePoint(post))
   ||!eq(pre.body.tool_input,input)
   ||!(exact(input,['cron','prompt','recurring'])||exact(input,['cron','prompt','recurring','durable']))
   ||!desktopSchedule(input.cron)||!text(input.prompt,1100)||input.recurring!==false||input.durable!=null&&input.durable!==false
   ||!exact(result,['id','humanSchedule','recurring','durable','nextFireAt'])
   ||!ID.test(result.id)||result.recurring!==false||result.durable!==false
   ||!iso(result.nextFireAt)||result.nextFireAt<=(stop??post).t_ms)return sourceReport();
 const item={id:result.id,schedule:input.cron,prompt:input.prompt,recurring:false};
 if(stop){
  const member=(stop.body.session_crons||[]).filter(c=>c.id===result.id);
  if(member.length!==1||member[0].schedule!==item.schedule||member[0].prompt!==item.prompt
    ||member[0].recurring!==false)return sourceReport();
 }
 const report={source:'CronCreate',submit_seq:submit.seq,submit_at_ms:submit.t_ms,
  pre_seq:pre.seq,pre_at_ms:pre.t_ms,post_seq:post.seq,post_at_ms:post.t_ms,value_ms:result.nextFireAt};
 return {...sourceReport(new Map([[result.id,report]]),[submit,pre,post]),item};
}
function cronListReports(own,stop,q,pluginWatch=null,host=''){
 const plugin=!!pluginWatch;
 if(plugin)host='';
 const byId=new Map(),refs=[];
 const outcomes=own.filter(r=>['PostToolUse','PostToolUseFailure'].includes(hook(r))&&r.body.tool_name==='CronList'),list=outcomes.at(-1);
 q=q||promptId(list?.body||{});
 if(!list||!q||stop&&(list.seq>=stop.seq||list.t_ms>stop.t_ms)||promptId(list.body)!==q||list.body.hook_event_name!=='PostToolUse'||!toolId(list.body)||!exact(list.body.tool_input,[])||!Array.isArray(list.body.tool_response?.jobs))return sourceReport();
 if(plugin&&!UUID.test(q))return sourceReport();
 const listJobs=list.body.tool_response.jobs;
 if(plugin&&(listJobs.length!==1||!plain(listJobs[0])||Object.keys(listJobs[0]).some(k=>!['id','cron','prompt','durable','nextFireAt','humanSchedule','recurring'].includes(k))
  ||!ID.test(listJobs[0].id)||!desktopSchedule(listJobs[0].cron)
  ||!text(listJobs[0].prompt,1100)||!exact(list.body.tool_response,['jobs'])))return sourceReport();
 const listPre=own.filter(r=>r.seq<list.seq&&r.t_ms<=list.t_ms&&r.body.hook_event_name==='PreToolUse'&&r.body.tool_name==='CronList'&&toolId(r.body)===toolId(list.body)&&promptId(r.body)===q&&eq(r.body.tool_input,list.body.tool_input));if(listPre.length!==1)return{byId,refs,views:[]};
 // Later native mutations/list outcomes cannot reuse an earlier report as current source input.
 if(own.some(r=>r.seq>list.seq&&scheduleTool(r)))return{byId,refs,views:[]};
 const items=stop ? stop.body.session_crons : listJobs.map(j=>({id:j.id,schedule:j.cron,prompt:j.prompt,recurring:false}));
 if(plugin&&(!Array.isArray(items)||items.length!==1))return sourceReport();
 for(const c of items||[]){if(c.recurring!==false)continue;const jobs=listJobs.filter(j=>plain(j)&&j.id===c.id);if(jobs.length!==1)continue;const j=jobs[0];if(j.cron!==c.schedule||j.prompt!==c.prompt||!(j.recurring===undefined||j.recurring===false)||j.durable!==false||!iso(j.nextFireAt))continue;
  const creates=own.filter(r=>r.seq<list.seq&&r.t_ms<=list.t_ms&&r.body.hook_event_name==='PostToolUse'&&r.body.tool_name==='CronCreate'&&promptId(r.body)===q&&r.body.tool_response?.id===c.id);if(creates.length!==1)continue;const create=creates[0],input=create.body.tool_input,result=create.body.tool_response;
  if(!toolId(create.body)||!exact(input,['cron','prompt','recurring','durable'])||input.cron!==c.schedule||input.prompt!==c.prompt||input.recurring!==false||input.durable!==false||result.recurring!==false||result.durable!==false||result.nextFireAt!==j.nextFireAt)continue;
  const pre=own.filter(r=>r.seq<create.seq&&r.t_ms<=create.t_ms&&r.body.hook_event_name==='PreToolUse'&&r.body.tool_name==='CronCreate'&&toolId(r.body)===toolId(create.body)&&promptId(r.body)===q&&eq(r.body.tool_input,input));if(pre.length!==1)continue;
  const boundaries=plugin?['SessionStart','SessionEnd','Stop']:['SessionStart','Stop'];
  const anchor=own.findLast(r=>r.seq<pre[0].seq&&boundaries.includes(hook(r)));
  const submits=own.filter(r=>r.seq>(anchor?.seq??0)&&r.seq<pre[0].seq&&hook(r)==='UserPromptSubmit');
  const carriers=[pre[0],create,listPre[0],list];
  if(submits.length>1||!rootHookPhaseMatches(submits[0]?.body,[...carriers,...stop?[stop]:[]].map(r=>r.body),
   {sid:list.body.session_id,cwd:list.body.cwd,prompt:q,host}))continue;
  if(plugin&&(toolId(create.body)===toolId(list.body)||!carriers.every((r,i)=>!i||ordered(sourcePoint(carriers[i-1]),sourcePoint(r)))
   ||!exact(result,['id','humanSchedule','recurring','durable','nextFireAt'])||!text(result.humanSchedule,500)
   ||!carriers.every(r=>{
    const b=r.body, post=hook(r)==='PostToolUse';
    const {matchesClaudeBackgroundSourceHeaders}=require('./claude_tool_decision');
    return matchesClaudeBackgroundSourceHeaders(b,pluginWatch,{prompt:q,toolId:toolId(b),toolName:b.tool_name,phase:post?'result-hook':'invocation'})
     &&(!Object.hasOwn(b,'toolInput')||eq(b.toolInput,b.tool_input))
     &&(!post||['toolResponse','tool_result'].every(k=>!Object.hasOwn(b,k)||eq(b[k],b.tool_response)));
   })
   ||own.some(r=>r.seq>pre[0].seq&&!carriers.includes(r)&&(scheduleTool(r)||[...boundaries,'UserPromptSubmit'].includes(hook(r))))))continue;
  byId.set(c.id,{create_seq:create.seq,create_at_ms:create.t_ms,list_seq:list.seq,list_at_ms:list.t_ms,value_ms:j.nextFireAt});
  for(const r of [...submits,...carriers])if(!refs.includes(r))refs.push(r);
  if(plugin)return {...sourceReport(byId,refs),item:c};
 }
 return sourceReport(byId,refs);
}

// Desktop's Plugin injection names its native producer and the previous root
// Stop, while the job ID and due time live in the exact Create/List results.
function pluginWakeOrigin(records,w,callback){
 if(!isPlugin(w)||!selected(w)||callback?.type!=='user'||callback.isMeta!==true
  ||callback.promptSource!=='system'||callback.turnOrigin!=='scheduled'||callback.wakeupSource!=='schedule_wakeup'
  ||Object.hasOwn(callback,'origin')||callback.queueSkipAttachments!==true||callback.queueSkipSlashCommands!==true
  ||callback.message?.role!=='user'||typeof callback.message.content!=='string')return null;
 const at=r=>Date.parse(r.timestamp),content=r=>r.message?.content;
 const owned=(r,prompt)=>{
  if(!r||r.entrypoint!=='claude-vscode'||r.sessionId!==w.session_id||r.cwd!==w.workspace_path||r.isSidechain!==false
    ||!UUID.test(r.uuid||'')||!iso(at(r))||nestedSource(r)||r.isApiErrorMessage===true
    ||r.isReplay!=null&&r.isReplay!==false
    ||['transcriptPath','transcript_path'].some(key=>Object.hasOwn(r,key)&&r[key]!==w.transcript_path))return false;
  try{aliases(r,{sid:w.session_id,cwd:w.workspace_path,prompt,root:true,host:'',requirePhaseBinding:true});return true;}catch{return false;}
 };
 const observed=at(callback), prompt=callback.promptId;
 if(!UUID.test(prompt||'')||!owned(callback,prompt))return null;
 const indexed=new Map();
 for(const [index,r] of records.entries())if(r.uuid){if(indexed.has(r.uuid))return null;indexed.set(r.uuid,{r,index});}
 const callbackIndex=indexed.get(callback.uuid), stop=indexed.get(callback.parentUuid);
 if(callbackIndex?.r!==callback||stop?.r.type!=='system'||stop.r.subtype!=='stop_hook_summary'
  ||stop.index>=callbackIndex.index||at(stop.r)>=observed)return null;
 const chain=[];
 let cursor=stop;
 while(cursor){
  const row=cursor.r;
  chain.unshift(row);
  if(row.type==='user'&&!row.toolUseResult)break;
  const parent=indexed.get(row.parentUuid);
  if(!parent||parent.index>=cursor.index)return null;
  cursor=parent;
 }
 const [human]=chain, base=human.promptId;
 if(human.type!=='user'||human.message?.role!=='user'||human.promptSource!=='sdk'||human.turnOrigin!=='human'
  ||!eq(human.origin,{kind:'human'})||!UUID.test(base||'')||base===prompt||human.isMeta===true
  ||!chain.every(row=>owned(row,base))||records.filter(r=>r.type==='user'&&r.promptId===prompt&&!r.toolUseResult).length!==1)return null;

 const blocks=r=>Array.isArray(content(r))?content(r):[];
 const allCalls=chain.flatMap(row=>blocks(row).filter(b=>b.type==='tool_use').map(block=>({row,block})));
 // Tool discovery does not change the one-shot job. Match its complete native
 // List/Create/List exchange independently of how many tools the human looked up.
 const calls=allCalls.filter(({block})=>block.name!=='ToolSearch');
 if(!eq(calls.map(({block})=>block.name),['CronList','CronCreate','CronList'])
  ||new Set(allCalls.map(({block})=>block.id)).size!==allCalls.length
  ||!allCalls.every(({row,block})=>row.type==='assistant'&&row.message.role==='assistant'&&toolId({tool_use_id:block.id})
    &&eq(row.wireToolInputs,{[block.id]:block.input})))return null;
 const results=calls.map(({row,block})=>{
  const hits=chain.filter(r=>r.type==='user'&&r.message?.role==='user'&&r.promptId===base
    &&r.parentUuid===row.uuid&&r.sourceToolAssistantUUID===row.uuid&&blocks(r).length===1
    &&blocks(r)[0].type==='tool_result'&&blocks(r)[0].tool_use_id===block.id&&blocks(r)[0].is_error!==true);
  return hits.length===1&&eq(block.caller,{type:'direct'})&&at(hits[0])>=at(row)?hits[0]:null;
 });
 const [initial,created,listed]=results;
 const create=calls[1].block.input, value=created?.toolUseResult, jobs=listed?.toolUseResult?.jobs;
 if(!eq(initial?.toolUseResult,{jobs:[]})||!exact(create,['cron','prompt','recurring','durable'])||!desktopSchedule(create.cron)
  ||create.prompt!==callback.message.content||create.recurring!==false||create.durable!==false
  ||!eq(calls[0].block.input,{})||!eq(calls[2].block.input,{})||!ID.test(value?.id||'')||value.recurring!==false
  ||value.durable!==false||!iso(value.nextFireAt)||at(stop.r)>=value.nextFireAt||value.nextFireAt>observed
  ||jobs?.length!==1||jobs[0].id!==value.id||jobs[0].prompt!==create.prompt||jobs[0].cron!==create.cron||jobs[0].durable!==false
  ||jobs[0].recurring!=null&&jobs[0].recurring!==false||jobs[0].nextFireAt!==value.nextFireAt)return null;
 const final=chain.findLast(r=>r.type==='assistant');
 if(blocks(final).length!==1||blocks(final)[0].type!=='text'||!text(blocks(final)[0].text,65536)
  ||![human,calls[0].row,initial,calls[1].row,created,calls[2].row,listed,final,stop.r,callback]
   .every((row,index,orderedRows)=>!index||at(row)>=at(orderedRows[index-1])))return null;
 return Object.freeze({callback,rootPrompt:base,jobId:value.id,cron:create.cron,nextAt:value.nextFireAt,
  stopAt:at(stop.r),finalText:blocks(final)[0].text});
}

function pluginWakeSubmit(rows,w,submit,at,birth){
 const b=submit.body,cwd=w.workspace_path;
 if(!isPlugin(w)||!selected(w)||b?.hook_event_name!=='UserPromptSubmit'||!sourceHeader(submit,w,cwd)
  ||!validSourcePoint(submit)||submit.t_ms>at||!iso(birth)||submit.t_ms<birth||!promptId(b)
  ||!rootHookPhaseMatches(b,[],{sid:w.session_id,cwd,prompt:b.prompt_id,host:''}))return null;
 const previous=rows.findLast(r=>r.seq<submit.seq&&r.t_ms>=birth&&r.t_ms<=submit.t_ms
  &&['Stop','UserPromptSubmit','SessionEnd'].includes(r.body?.hook_event_name)&&sourceHeader(r,w,cwd));
 const jobs=previous?.body.session_crons;
 if(previous?.body.hook_event_name!=='Stop'||jobs?.length!==1||jobs[0].recurring!==false
   ||jobs[0].prompt!==b.prompt||promptId(b)===promptId(previous.body))return null;
 return previous;
}
function wakeupReports(own,stop,q,{host='', desktop=false}={}){
 const before=own.filter(r=>r.seq<stop.seq);
 const boundaries=before.filter(r=>['Stop','SessionStart'].includes(hook(r)));
 const anchor=boundaries.at(-1);
 if(!anchor&&!desktop||anchor&&hook(anchor)==='SessionStart'&&anchor.body.source!=='startup')return null;
 const phase=before.filter(r=>r.seq>(anchor?.seq??0));
 const submits=phase.filter(r=>hook(r)==='UserPromptSubmit');
 const changes=phase.filter(r=>scheduleTool(r));
 if(submits.length!==1||changes.length!==2)return null;
 const submit=submits[0],[pre,post]=changes;
 const input=post.body.tool_input,result=post.body.tool_response,id=toolId(post.body);
 if(typeof submit.body.prompt!=='string'||!submit.body.prompt.trim()||
    !id||[pre,post].some(r=>r.body.tool_name!==WAKEUP||toolId(r.body)!==id)||
    hook(pre)!=='PreToolUse'||hook(post)!=='PostToolUse'||[submit,pre,post].some(r=>promptId(r.body)!==q)||
    !rootHookPhaseMatches(submit.body,[pre.body,post.body,stop.body],{sid:stop.body.session_id,cwd:stop.body.cwd,prompt:q,host})||
    !ordered(sourcePoint(submit),sourcePoint(pre))||!eq(pre.body.tool_input,input)||
    !exact(input,['delaySeconds','reason','prompt','noop'])||input.noop!==false||
    !Number.isSafeInteger(input.delaySeconds)||input.delaySeconds<1||typeof input.reason!=='string'||
    typeof input.prompt!=='string'||!input.prompt.trim()||
    !exact(result,['scheduledFor','clampedDelaySeconds','wasClamped'])||!iso(result.scheduledFor)||
    result.scheduledFor<=stop.t_ms||!Number.isSafeInteger(result.clampedDelaySeconds)||result.clampedDelaySeconds<1||
    typeof result.wasClamped!=='boolean'||!result.wasClamped&&result.clampedDelaySeconds!==input.delaySeconds)return null;

 // ScheduleWakeup reports a time without the allocated ID. A unique prompt
 // match in the next inventory, absent from the preceding inventory, joins
 // the result to that ID. A repeat or concurrent mutation is ambiguous.
 const members=(stop.body.session_crons||[]).filter(c=>c.prompt===input.prompt);
 if(members.length!==1||members[0].recurring!==false)return null;
 const member=members[0];
 if(anchor&&hook(anchor)==='Stop'){
  try{project(observation(anchor));}catch{return null;}
  if(anchor.body.session_crons.some(c=>c.id===member.id||c.prompt===input.prompt))return null;
 }
 const report={source:WAKEUP,value_ms:result.scheduledFor};
 for(const [label,row] of Object.entries({...anchor?{anchor}:{},submit,pre,post})){
  report[label+'_seq']=row.seq;
  report[label+'_at_ms']=row.t_ms;
 }
 return sourceReport(new Map([[member.id,report]]),[...anchor?[anchor]:[],submit,pre,post]);
}
function reportedRows(rows,stop,w,cwd,at,birth){
 const q=stop?promptId(stop.body):'';
 if(stop&&!q)return sourceReport();
 // Raw hook sequence is the source order, independent of recorder order.
 const linked=Date.parse(w.linked_at);
 const owned=rows.filter(r=>sourceHeader(r,w,cwd));
 if(owned.some(r=>!validSourcePoint(r)))return sourceReport();
 const own=owned.filter(r=>r.t_ms>=birth&&r.t_ms>=linked).sort((a,b)=>a.seq-b.seq);
 const inScope=own.filter(r=>r.t_ms<=at);
 // A new native session can start before the Task is linked. Its startup
 // anchors the first owned query, while the submit, tool pair and Stop still
 // have to occur after the link and Task birth.
 const beforeLink=owned.filter(r=>r.t_ms<Math.max(birth,linked)).sort((a,b)=>a.seq-b.seq);
 const boundary=beforeLink.findLast(r=>['SessionStart','SessionEnd','Stop','UserPromptSubmit'].includes(hook(r))||scheduleTool(r));
 if(boundary&&(hook(boundary)==='SessionStart'&&boundary.body.source==='startup'
     ||isDesktop(w)&&hook(boundary)==='Stop'&&boundary.t_ms>=birth)
   &&inScope.length&&ordered(sourcePoint(boundary),sourcePoint(inScope[0])))inScope.unshift(boundary);
 // Desktop re-arms linked_at after the submitted hook arrives. The immediately
 // preceding own submit can anchor that turn only if the in-scope create and
 // Stop carry its prompt ID. A submit before Task creation is never eligible.
 const firstTool=inScope.find(r=>scheduleTool(r));
 if(isDesktop(w)&&boundary&&hook(boundary)==='UserPromptSubmit'&&boundary.t_ms>=birth
   &&(!stop||promptId(boundary.body)===q)&&firstTool&&hook(firstTool)==='PreToolUse'
   &&['CronCreate',WAKEUP].includes(firstTool.body.tool_name)&&promptId(firstTool.body)===promptId(boundary.body)
   &&!inScope.some(r=>r.seq<firstTool.seq&&['Stop','SessionStart','SessionEnd','UserPromptSubmit'].includes(hook(r)))
   &&ordered(sourcePoint(boundary),sourcePoint(inScope[0]))){
  inScope.unshift(boundary);
  if(firstTool.body.tool_name===WAKEUP){
   const prior=beforeLink.findLast(r=>r.seq<boundary.seq&&
     (['SessionStart','SessionEnd','Stop','UserPromptSubmit'].includes(hook(r))||scheduleTool(r)));
   if(prior&&(hook(prior)==='Stop'&&prior.t_ms>=birth||hook(prior)==='SessionStart'&&prior.body.source==='startup')
     &&ordered(sourcePoint(prior),sourcePoint(boundary)))inScope.unshift(prior);
  }
 }
 if(stop&&!inScope.some(r=>sameSource(r,stop))||
    own.some((r,i)=>i>0&&!ordered(sourcePoint(own[i-1]),sourcePoint(r)))||
    stop&&own.some(r=>r.seq>stop.seq&&(scheduleTool(r)||['SessionStart','SessionEnd'].includes(hook(r)))))return sourceReport();
 const wake=stop?wakeupReports(inScope,stop,q,{host:'',desktop:isDesktop(w)}):null;
 const report=isPlugin(w)?cronListReports(inScope.filter(r=>!stop||r.seq<stop.seq),stop,q,w)
  :wake??(isDesktop(w)?desktopCronReports(inScope,stop,q,''):cronListReports(inScope,stop,q,null,''));
 if(!report.byId.size)return report;
 // A mutation claiming this exact native session, transcript and workspace can
 // supersede the report. A conflicting secondary owner leaves that mutation
 // unresolved. Rows from a distinct native source do not affect this schedule.
 const ownedBodies=new Set(owned.map(r=>r.body));
 const first=report.refs.reduce((earliest,r)=>r.seq<earliest.seq?r:earliest);
 const overlapping=rows.some(r=>{
  const b=r?.body;
  return b?.session_id===w.session_id&&b.transcript_path===w.transcript_path&&b.cwd===cwd&&concernsWatch(b,w)&&
   !ownedBodies.has(b)&&(!validSourcePoint(r)||!ordered(sourcePoint(r),sourcePoint(first)))&&
   (scheduleTool(r)||scheduleTool(r,b.event_name)||isPlugin(w)&&['Stop','UserPromptSubmit','SessionEnd','SessionStart'].includes(hook(r)));
 });
 return overlapping?sourceReport():report;
}
function sameReports(a,b){return a.refs.length===b.refs.length&&a.refs.every((r,i)=>sameSource(r,b.refs[i])&&JSON.stringify(r)===b.views[i])&&eq([...a.byId],[...b.byId]);}
function pluginScheduleForStop(rows,w,stopBody,at,birth){
 if(!isPlugin(w)||!selected(w)||!iso(birth)||!iso(Date.parse(w.linked_at)))return false;
 const cwd=w.workspace_path, stop=sourceRow(rows,w,cwd,at,birth);
 if(!stop||stop.body!==stopBody||rows.some(r=>r.seq>stop.seq&&r.t_ms<=at&&r.body?.hook_event_name==='UserPromptSubmit'&&sourceHeader(r,w,cwd)))return false;
 const reports=reportedRows(rows,stop,w,cwd,at,birth);
 return reports.byId.size===1&&!!project(observation(stop,reports.byId),PLUGIN,'');
}
function scheduleInput(rows,w,cwd,at,birth,recorded=false) {
 const stop=sourceRow(rows,w,cwd,at,birth,recorded);
 if(isPlugin(w)){
  const current=reportedRows(rows,null,w,cwd,at,birth);
  const post=current.refs.at(-1);
  if(post&&(!stop||post.seq>stop.seq)){
   const {id,schedule,recurring,prompt}=current.item;
   const report=current.byId.get(id);
   if(report.value_ms<=at)return null;
   const o={seq:post.seq,at_ms:post.t_ms,items:[{id,schedule,recurring,title:prompt.slice(0,200),reported_next_run:report}]};
   return {source:post,reports:current,input:{source:SOURCE,observation:o,output:project(o,PLUGIN,'')}};
  }
 }
 if(isDesktop(w)){
  const current=reportedRows(rows,null,w,cwd,at,birth);
  const post=current.refs.at(-1);
  if(post&&(!stop||post.seq>stop.seq)){
   const report=current.byId.get(current.item.id);
   if(report.value_ms<=at)return null;
   const {id,schedule,recurring,prompt}=current.item;
   const o={seq:post.seq,at_ms:post.t_ms,items:[{id,schedule,recurring,title:prompt.slice(0,200),reported_next_run:report}]};
   return {source:post,reports:current,input:{source:SOURCE,observation:o,output:project(o,DESKTOP,'')}};
  }
 }
 if(!stop)return null;
 const reports=reportedRows(rows,stop,w,cwd,at,birth);
 const o=observation(stop,reports.byId);
 if(isPlugin(w)){
  const item=o.items[0];
  if(o.items.length!==1||!item.reported_next_run||item.reported_next_run.value_ms<=at
    ||rows.some(r=>r.seq>stop.seq&&r.t_ms<=at&&r.body?.hook_event_name==='UserPromptSubmit'&&sourceHeader(r,w,cwd)))return null;
 }
 if(isDesktop(w)){
  const submits=rows.filter(r=>r.seq>stop.seq&&r.t_ms<=at&&sourceHeader(r,w,cwd)&&hook(r)==='UserPromptSubmit');
  o.items=o.items.filter(item=>{
   const cron=stop.body.session_crons.find(c=>c.id===item.id);
   return !(item.reported_next_run?.value_ms<=at||!item.recurring&&submits.some(r=>r.body.prompt===cron.prompt));
  });
 }
 const output=project(o,isDesktop(w)?DESKTOP:isPlugin(w)?PLUGIN:PLATFORM,'');
 return output?{source:stop,reports,input:{source:SOURCE,observation:o,output}}:null;
}
function create({hookEventLog,isTaskCurrent,recordingObserver,now=()=>Date.now()}={}){
 const samples=new WeakMap(),ownerCohorts=new WeakMap();
 function sample(task,w,row,at){
  if(!selected(w)||typeof isTaskCurrent!=='function'||!hookEventLog?.since)return;
  delete row.lifecycle.native_schedules;
  try{data(w);const birth=Date.parse(task.created_at),linked=Date.parse(w.linked_at);if(!iso(birth)||!iso(linked)||task.id!==row.task_id||watchOf(task)!==w||!isTaskCurrent(task))return;
   if(w.source==='ssh')return;
   if(isPlugin(w)&&(row.session_key!==w.session_id||row.provider!=='claude'||!isPlugin(row)||(row.lifecycle?.remote_host||'')!==''
     ||row.watch_linked_at!==w.linked_at||row.watch_binding_sha256!==desktopWatchHash(w)))return;
   const signature=JSON.stringify(w),taskId=task.id,created=task.created_at,identity=rowIdentity(row),rows=hookEventLog.since('claude','');
   const selectedInput=scheduleInput(rows,w,row.lifecycle.cwd,at,birth);
   if(!selectedInput)return;
   const {source,reports,input}=selectedInput;
   const sourceView=JSON.stringify(source);if(watchOf(task)!==w||JSON.stringify(w)!==signature||task.id!==taskId||task.created_at!==created||isTaskCurrent(task)!==true)return;
   row.lifecycle.native_schedules=input.output;samples.set(row,{task,w,taskId,created,signature,identity,source,sourceView,reports,at,birth,taskRow:row,input});
  }catch{/* Missing or ambiguous native source contributes nothing. */}
 }
 function stageOwners(originals){
  const owns=[...new Set(originals.map(r=>samples.get(r)).filter(Boolean))];
  // Every configured owner callback runs before the single shared log snapshot.
  for(const own of owns){own.checked=false;own.cohortRows=null;try{own.accepted=isTaskCurrent(own.task)===true;}catch{own.accepted=false;}}
  const token=Object.freeze({});ownerCohorts.set(token,owns);return token;
 }
 function checkSources(token){
  const owns=ownerCohorts.get(token)||[];ownerCohorts.delete(token);
  let rows=null;try{if(owns.length)rows=hookEventLog.since('claude','');}catch{}
  // Selection below, and finish(), are passive over this same cohort snapshot.
  for(const own of owns){own.cohortRows=rows;try{own.checked=own.accepted&&sameInput(rows,own);}catch{}}
 }
 function checkCohort(originals){checkSources(stageOwners(originals));}
 function check(original){checkCohort([original]);}
 function finish(original,row,projectOwner){
  const own=samples.get(original);
  if(row.lifecycle?.native_schedules?.source===SOURCE)delete row.lifecycle.native_schedules;
  if(!own)return row;
  try{if(own.checked!==true||own.task.id!==own.taskId||own.task.created_at!==own.created||watchOf(own.task)!==own.w||JSON.stringify(own.w)!==own.signature||own.w.stream_optin===false||rowIdentity(row)!==own.identity||!sameInput(own.cohortRows,own))return row;
   if(projectOwner&&(!Array.isArray(projectOwner.tasks)||projectOwner.tasks.filter(t=>t.id===own.taskId).length!==1||!projectOwner.tasks.includes(own.task)))return row;
   if(isPlugin(own.w)){
    const at=now();
    if(row.watch_linked_at!==own.w.linked_at||row.watch_binding_sha256!==desktopWatchHash(own.w)
      ||!Number.isSafeInteger(at)||at<own.at||at>=own.input.observation.items[0].reported_next_run.value_ms)return row;
   }
   row.lifecycle.native_schedules=structuredClone(own.input.output);
  }catch{}return row;
 }
 function publication(original,row,clock){const own=samples.get(original);if(!own||!eq(row.lifecycle?.native_schedules,own.input.output))return;try{recordingObserver?.('retained-source-input',{task_id:own.taskId,source_kind:SOURCE,input:own.input,publication_clock:clock});}catch{}}
 return{sample,check,checkCohort,stageOwners,checkSources,finish,publication};
}
function sameInput(rows,own){
 const current=scheduleInput(rows,own.w,own.taskRow.lifecycle.cwd,own.at,own.birth);
 return current&&sameSource(current.source,own.source)&&JSON.stringify(current.source)===own.sourceView
  &&sameReports(current.reports,own.reports)&&eq(current.input,own.input);
}

const REPLAY_ID=/^(?:sess|id|run|turn|tool|task)_[a-f0-9]{12}$/;
const REPLAY_CWD=/^~\/\.signal-bank\/replay\/path_[a-f0-9]{12}$/;
const REPLAY_REDACTION=/^\[redacted:\d+\]$/;
const RETAINED_CRON_REF='transcript@retained';
const PLUGIN_PROMPT_ORIGIN_SOURCE='claude-plugin-scheduled-prompt-origin';

function pluginLocalScheduledPromptRecording(rec) {
 return rec?.claude_native_schedule_capture?.source===PLUGIN_PROMPT_ORIGIN_SOURCE;
}
function cronNeed(value,message){if(!value)throw Error('Plugin SSH cron '+message);}
function cronRows(textValue){
 cronNeed(typeof textValue==='string'&&Buffer.byteLength(textValue)<=4*1024*1024&&textValue.endsWith('\n'),'retained transcript');
 const rows=textValue.slice(0,-1).split('\n').map(JSON.parse);
 cronNeed(rows.length>0&&rows.length<=5000&&rows.every(plain),'retained transcript rows');
 return rows;
}
const cronBlocks=r=>Array.isArray(r?.message?.content)?r.message.content:[];
const cronText=r=>typeof r?.message?.content==='string'?r.message.content:
 cronBlocks(r).length&&cronBlocks(r).every(b=>exact(b,['type','text'])&&b.type==='text'&&typeof b.text==='string')
  ?cronBlocks(r).map(b=>b.text).join('\n'):null;

// Use fresh path/UUID syntax only in this offline verifier. The persisted
// protected Watch stays in the existing generic recording pseudonym namespace.
function pluginCronVerifier(w){
 if(selected(w))return {watch:w,native:r=>r,hook:r=>r,protected:false};
 cronNeed(REPLAY_ID.test(w.session_id)&&REPLAY_CWD.test(w.workspace_path)&&typeof w.transcript_path==='string'
  &&w.transcript_path.endsWith('.jsonl')&&REPLAY_CWD.test(w.transcript_path.slice(0,-6))
  &&absent(w.host)&&absent(w.remote_host)
  &&(w.source==='local'&&absent(w.projects_root)||typeof w.projects_root==='string'&&REPLAY_CWD.test('~'+w.projects_root)),'protected Watch');
 const uid=value=>{
  cronNeed(REPLAY_ID.test(value),'protected UUID');
  const hex=createHash('sha256').update(value).digest('hex');
  return hex.slice(0,8)+'-'+hex.slice(8,12)+'-4'+hex.slice(13,16)+'-8'+hex.slice(17,20)+'-'+hex.slice(20,32);
 };
 const sid=uid(w.session_id), workspace='/signal-bank/replay/workspace', transcript='/signal-bank/replay/'+sid+'.jsonl';
 const watch={...w,session_id:sid,workspace_path:workspace,transcript_path:transcript};
 if(Object.hasOwn(w,'sessionId')){cronNeed(w.sessionId===w.session_id,'protected session alias');watch.sessionId=sid;}
 if(Object.hasOwn(w,'transcriptPath')){cronNeed(w.transcriptPath===w.transcript_path,'protected path alias');watch.transcriptPath=transcript;}
 cronNeed(selected(watch),'protected Watch aliases');
 const map=row=>{
  const copy={...row};
  for(const key of ['uuid','parentUuid','sourceToolAssistantUUID','sessionId','session_id','promptId','prompt_id']){
   if(copy[key]!=null)copy[key]=uid(copy[key]);
  }
  if(copy.cwd===w.workspace_path)copy.cwd=workspace;
  for(const key of ['transcriptPath','transcript_path'])if(copy[key]===w.transcript_path)copy[key]=transcript;
  return copy;
 };
 return {watch,native:map,hook:r=>({...r,body:map(r.body)}),protected:true};
}

function pluginCronNativeRow(row, watch) {
 const flags=['isMeta','isReplay','isApiErrorMessage','queueSkipAttachments','queueSkipSlashCommands'];
 const role=row.message?.role;
 return ['attachment','user','assistant','system'].includes(row.type)
  &&row.sessionId===watch.session_id&&row.cwd===watch.workspace_path
  &&row.entrypoint==='claude-vscode'&&row.isSidechain===false&&UUID.test(row.uuid)
  &&iso(Date.parse(row.timestamp))&&new Date(row.timestamp).toISOString()===row.timestamp
  &&flags.every(key=>row[key]===undefined||typeof row[key]==='boolean')
  &&(row.subtype===undefined||row.type==='system'&&row.subtype==='stop_hook_summary')
  &&(row.promptSource===undefined||['sdk','system'].includes(row.promptSource))
  &&(row.turnOrigin===undefined||['human','scheduled'].includes(row.turnOrigin))
  &&(row.wakeupSource===undefined||row.wakeupSource==='schedule_wakeup')
  &&(!row.message||['user','assistant'].includes(row.type)&&role===row.type)
  &&cronBlocks(row).every(b=>b.type!=='tool_use'||['ToolSearch','CronList','CronCreate'].includes(b.name));
}

// Only unchanged, non-identity observations enter the order digest. The
// attachment makes it from the validated original trace; SAFE carries it over.
function pluginSshCronTraceManifest(app, publications, rows, sha256, terminal){
 const timeline=[
  ...app.map(e=>({
   role:'served',app_trace_seq:e.app_trace_seq,t_ms:e.t_ms,app_now_ms:e.app_now_ms,
   publication_clock:e.publication_clock,linked_at:e.row.watch_linked_at,
   state:e.row.state,shows_schedule:Boolean(e.row.lifecycle.native_schedules),
   prompt_origin:(e.row.history_events||[]).filter(event=>event.kind==='prompt').at(-1)?.prompt_origin??null,
  })),
  ...publications.map(p=>({role:'typed',app_trace_seq:p.app_trace_seq,t_ms:p.t_ms,
   ...p.publication_clock?{publication_clock:p.publication_clock}:{source_attempt:p.input}})),
 ];
 require('./production_trace_reader').validateRetainedTraceOrder(timeline);
 timeline.sort((a,b)=>a.app_trace_seq-b.app_trace_seq);
 cronNeed(Number.isSafeInteger(rows)&&timeline.at(-1)?.app_trace_seq<=rows&&/^[a-f0-9]{64}$/.test(sha256),'original trace manifest');
 return {rows,sha256,served_rows:app.length,typed_rows:publications.length,retained_order_sha256:H({rows,sha256,timeline,...terminal?{terminal}:{}})};
}

function pluginCronSource(rec,w,anchor,local=false){
 const view=pluginCronVerifier(w);
 cronNeed(view.protected===Object.hasOwn(rec,'claude_prompt_classification_contract'),'projection provenance');
 const transcriptPhases=rec.transcript_phases;
 cronNeed(exact(rec.transcripts,[RETAINED_CRON_REF])&&Array.isArray(transcriptPhases)&&transcriptPhases.length===1
  &&exact(transcriptPhases[0],['state','t_ms','transcript_ref'])&&transcriptPhases[0].state==='done'
  &&transcriptPhases[0].transcript_ref===RETAINED_CRON_REF&&Number.isSafeInteger(transcriptPhases[0].t_ms)
  &&transcriptPhases[0].t_ms>=0,'retained terminal source');
 let rawRows=cronRows(rec.transcripts[RETAINED_CRON_REF]), native=rawRows.map(view.native);
 const watch=view.watch, at=row=>Date.parse(row?.timestamp);
 const callbacks=native.filter(row=>row.type==='user'&&(row.turnOrigin==='scheduled'||row.wakeupSource==='schedule_wakeup'));
 cronNeed(callbacks.length===1,'unique scheduled native USER');
 const callback=callbacks[0], origin=pluginWakeOrigin(native,watch,callback);
 cronNeed(origin,'native scheduled USER ancestry');
 if(local){
  const root=native.findIndex(row=>row.type==='user'&&row.promptId===origin.rootPrompt&&!row.toolUseResult);
  cronNeed(root>=0,'local schedule root');
  native=native.slice(root);rawRows=rawRows.slice(root);
 }
 const nativeRows=native.filter(row=>row.uuid);
 cronNeed(nativeRows.every(row=>pluginCronNativeRow(row,watch)&&at(row)<=anchor+transcriptPhases[0].t_ms),'retained native row vocabulary');
 const indexed=new Map(nativeRows.map(row=>[row.uuid,row]));
 const comesFrom=(row,parent)=>{
  const seen=new Set();
  while(row&&row!==parent&&!seen.has(row.uuid)){seen.add(row.uuid);row=indexed.get(row.parentUuid);}
  return row===parent;
 };
 const human=native.find(row=>row.type==='user'&&row.promptId===origin.rootPrompt&&!row.toolUseResult);
 const stop=indexed.get(callback.parentUuid);
 const tail=native.slice(native.indexOf(callback)+1);
 const calls=native.flatMap(row=>cronBlocks(row).filter(block=>block.type==='tool_use'&&block.name!=='ToolSearch').map(block=>({row,block})));
 cronNeed(eq(calls.map(c=>c.block.name),['CronList','CronCreate','CronList','CronList'])
  &&new Set(calls.map(c=>c.block.id)).size===calls.length,'native complete List/Create/List and callback List');
 const owned=(row,query)=>{
  if(row.sessionId!==watch.session_id||row.cwd!==watch.workspace_path||row.entrypoint!=='claude-vscode'||row.isSidechain!==false
    ||!UUID.test(row.uuid)||!iso(at(row))||nestedSource(row)||row.isApiErrorMessage===true||row.isReplay===true)return false;
  try{aliases(row,{sid:watch.session_id,cwd:watch.workspace_path,root:true,host:watch.host,prompt:query,requirePhaseBinding:true});return true;}catch{return false;}
 };
 const pairs=calls.map(({row,block},i)=>{
  const query=i===3?callback.promptId:origin.rootPrompt, parent=i===3?callback:human;
  cronNeed(owned(row,query)&&comesFrom(row,parent)&&eq(block.caller,{type:'direct'})
    &&eq(row.wireToolInputs,{[block.id]:block.input}),'native tool ownership');
  const results=native.filter(r=>cronBlocks(r).some(b=>b.type==='tool_result'&&b.tool_use_id===block.id));
  const [result]=results;
  cronNeed(results.length===1&&owned(result,query)&&result.promptId===query&&result.parentUuid===row.uuid
    &&result.sourceToolAssistantUUID===row.uuid&&native.indexOf(result)>native.indexOf(row)&&at(result)>=at(row)
    &&cronBlocks(result).length===1&&[false,undefined].includes(cronBlocks(result)[0].is_error),'native tool acknowledgment');
  return {row,block,result,query};
 });
 const [before,create,listed,clear]=pairs, input=create.block.input, value=create.result.toolUseResult;
 const job=listed.result.toolUseResult?.jobs?.[0];
 cronNeed(eq(before.result.toolUseResult,{jobs:[]})&&eq(clear.result.toolUseResult,{jobs:[]})&&eq(clear.block.input,{})
  &&exact(value,['id','humanSchedule','recurring','durable','nextFireAt'])&&text(value.humanSchedule,500)
  &&exact(listed.result.toolUseResult,['jobs'])&&listed.result.toolUseResult.jobs.length===1
  &&(exact(job,['id','cron','humanSchedule','prompt','durable','nextFireAt'])||exact(job,['id','cron','prompt','durable','nextFireAt']))
  &&(!Object.hasOwn(job,'humanSchedule')||job.humanSchedule===value.humanSchedule),'session-only exact job and empty inventories');
 const finals=tail.filter(row=>row.type==='assistant'&&row.message?.stop_reason==='end_turn');
 const [final]=finals;
 cronNeed(finals.length===1&&tail.filter(row=>row.type==='user').length===1&&comesFrom(final,clear.result)
  &&owned(final,callback.promptId)&&at(clear.row)>=at(callback)&&at(final)>=at(clear.result)&&text(cronText(final),65536),'native terminal after empty List');
 const hookEvents=rec.hook_events;
 cronNeed(Array.isArray(hookEvents)&&hookEvents.length<=512,'owned hook timeline');
 const hooks=hookEvents.map(r=>view.hook({...r,t_ms:anchor+r.t_ms}));
 cronNeed(hooks.every((row,i)=>validSourcePoint(row)&&(i===0||ordered(sourcePoint(hooks[i-1]),sourcePoint(row)))
  &&(sourceHeader(row,watch,watch.workspace_path)||
   (['ConfigChange','SubagentStop'].includes(hook(row))||sessionStartSource(row.body))&&row.body.session_id===watch.session_id
    &&local&&absent(row.body.remote_host)&&row.body.transcript_path===watch.transcript_path&&row.body.cwd===watch.workspace_path)),'owned Hook header/order');
 const unique=(name,query)=>{const group=hooks.filter(h=>hook(h)===name&&promptId(h.body)===query);cronNeed(group.length===1,name+' binding');return group[0];};
 const submit=unique('UserPromptSubmit',origin.rootPrompt), firstStop=unique('Stop',origin.rootPrompt);
 const start=unique('UserPromptSubmit',callback.promptId), lastStop=unique('Stop',callback.promptId);
 cronNeed(hooks.filter(h=>hook(h)==='UserPromptSubmit').length===2&&hooks.filter(h=>hook(h)==='Stop').length===2
  &&submit.body.prompt===cronText(human)&&start.body.prompt===cronText(callback)
  &&firstStop.body.last_assistant_message===origin.finalText&&lastStop.body.last_assistant_message===cronText(final)
  &&eq(firstStop.body.session_crons,[{id:origin.jobId,schedule:origin.cron,recurring:false,prompt:input.prompt}])
  &&eq(lastStop.body.session_crons,[])&&at(human)<=submit.t_ms&&at(callback)<=start.t_ms
  &&stop&&firstStop.t_ms<origin.nextAt&&at(final)<=lastStop.t_ms,'exact native/hook two-phase boundaries');
 if(view.protected)cronNeed(value.humanSchedule==='one-shot'
  &&[input.prompt,submit.body.prompt,firstStop.body.last_assistant_message,lastStop.body.last_assistant_message]
   .every(t=>REPLAY_REDACTION.test(t)),'protected schedule text');
 const scheduleHooks=hooks.filter(h=>scheduleTool(h));
 cronNeed(scheduleHooks.length===2*pairs.length,'no duplicate, refused or foreign schedule tool hooks');
 for(const [i,pair] of pairs.entries()){
  const [pre,post]=scheduleHooks.slice(i*2,i*2+2);
  cronNeed(hook(pre)==='PreToolUse'&&hook(post)==='PostToolUse'
   &&[pre,post].every(e=>sourceHeader(e,watch,watch.workspace_path)&&e.body.tool_name===pair.block.name
     &&toolId(e.body)===pair.block.id&&promptId(e.body)===pair.query&&eq(e.body.tool_input,pair.block.input))
   &&eq(post.body.tool_response,pair.result.toolUseResult)&&at(pair.row)<=pre.t_ms&&post.t_ms<=at(pair.result)
   &&require('./claude_tool_decision').matchesClaudeBackgroundSourceHeaders(pre.body,watch,{prompt:pair.query,toolId:pair.block.id,toolName:pair.block.name,phase:'invocation'})
   &&require('./claude_tool_decision').matchesClaudeBackgroundSourceHeaders(post.body,watch,{prompt:pair.query,toolId:pair.block.id,toolName:pair.block.name,phase:'result-hook'}),'exact Cron hook exchange');
 }
 return {view,rawRows,native,hooks,pairs,input,value,job,human,callback,origin,final,firstStop,start,lastStop};
}

const LOCAL_PROMPT_ROW=['task_id','session_key','provider','surface','tier','state','turn_id','base_seq','head_seq','reset',
 'watch_binding_sha256','watch_linked_at','events','history_events','lifecycle','agents'];
const LOCAL_PROMPT_OPTIONAL_ROW=['gate_kind','watch_execution_mode'];
const LOCAL_PROMPT_EVENT=['seq','t','kind','text','prompt_origin','native_prompt_id','prompt_origin_source'];
const exactOptional=(value,required,optional)=>exact(value,[...required,...optional.filter(k=>Object.hasOwn(value||{},k))]);
const LOCAL_PROMPT_WATCH=['kind','provider','source','surface','session_id','workspace_path','transcript_path','linked_at'];
const LOCAL_PROMPT_OPTIONAL_WATCH=['host','state_location','projects_root','stream_optin'];

function validatePluginLocalScheduledPromptWatch(w,protectedForm){
 cronNeed(exactOptional(w,LOCAL_PROMPT_WATCH,LOCAL_PROMPT_OPTIONAL_WATCH)
  &&w.kind==='ide_agent'&&w.provider==='claude'&&w.source==='local'&&w.surface==='plugin'
  &&[undefined,null,''].includes(w.host)
  &&[undefined,'local'].includes(w.state_location)&&[undefined,true].includes(w.stream_optin)
  &&iso(Date.parse(w.linked_at))===w.linked_at,'closed local scheduled prompt Watch');

 const noProjectRoot=w.projects_root==null;
 if(protectedForm){
  cronNeed(typeof w.session_id==='string'&&/^sess_[a-f0-9]{12}$/.test(w.session_id)
   &&typeof w.workspace_path==='string'&&REPLAY_CWD.test(w.workspace_path)
   &&typeof w.transcript_path==='string'&&w.transcript_path.endsWith('.jsonl')&&REPLAY_CWD.test(w.transcript_path.slice(0,-6))
   &&(noProjectRoot||typeof w.projects_root==='string'&&REPLAY_CWD.test('~'+w.projects_root)),'protected local Watch identity and paths');
  return;
 }
 const nativePath=value=>typeof value==='string'&&value.length<=4096&&!/[\x00-\x1f\x7f]/.test(value)
  &&path.posix.isAbsolute(value)&&path.posix.normalize(value)===value;
 cronNeed(typeof w.session_id==='string'&&UUID.test(w.session_id)&&nativePath(w.workspace_path)
  &&nativePath(w.transcript_path)&&path.posix.basename(w.transcript_path)===w.session_id+'.jsonl'
  &&w.workspace_path!==w.transcript_path
  &&(noProjectRoot||nativePath(w.projects_root)&&w.projects_root!==w.transcript_path
   &&!REPLAY_CWD.test('~'+w.projects_root)),'native local Watch identity and paths');
}

const LOCAL_PROMPT_RECORDING=['version','provider','source','surface','scenario','recorded_at','watch_link',
 'hook_events','transcripts','transcript_phases','live_feed_rows','claude_native_schedule_capture'];
const LOCAL_PROMPT_EMPTY_LISTS=['extra_signals','ground_truth','renderer_events','user_signals'];
const LOCAL_PROMPT_OPTIONAL_RECORDING=['remote_host','expected','main_logs','claude_prompt_classification_contract',...LOCAL_PROMPT_EMPTY_LISTS];
const LOCAL_PROMPT_HOOK_HEADER=['hook_event_name','session_id','transcript_path','cwd','prompt_id'];
const LOCAL_PROMPT_HOOK_FIELDS={
 UserPromptSubmit:['prompt','claude_prompt_classification'],
 PreToolUse:['tool_name','tool_use_id','tool_input'],
 PostToolUse:['tool_name','tool_use_id','tool_input','tool_response'],
 Stop:['stop_hook_active','last_assistant_message','background_tasks','session_crons'],
};
const LOCAL_PROMPT_CRON_TOOLS=['CronCreate','CronList'];

function pluginLocalPromptHookFields(b){
 if(['PreToolUse','PostToolUse'].includes(b.hook_event_name)&&!LOCAL_PROMPT_CRON_TOOLS.includes(b.tool_name))return null;
 const fields=Object.hasOwn(LOCAL_PROMPT_HOOK_FIELDS,b.hook_event_name)&&LOCAL_PROMPT_HOOK_FIELDS[b.hook_event_name];
 return fields?[...LOCAL_PROMPT_HOOK_HEADER,...fields]:null;
}

function projectPluginLocalScheduledPromptHooks(events){
 return events.flatMap(e=>{
  const keys=pluginLocalPromptHookFields(e.body);
  if(!keys)return [];
  const {seq,t_ms,body}=e;
  return [{seq,t_ms,body:Object.fromEntries(keys.map(key=>[key,body[key]]))}];
 });
}

function validatePluginLocalScheduledPromptRecording(rec,protectedForm){
 cronNeed(exactOptional(rec,LOCAL_PROMPT_RECORDING,LOCAL_PROMPT_OPTIONAL_RECORDING)
  &&rec.version===1&&[PLUGIN,'plugin'].includes(rec.surface)&&['background-checkin','background-wakeup'].includes(rec.scenario)
  &&iso(Date.parse(rec.recorded_at))===rec.recorded_at&&['expected','main_logs'].every(k=>!Object.hasOwn(rec,k)||exact(rec[k],[]))
  &&LOCAL_PROMPT_EMPTY_LISTS.every(k=>!Object.hasOwn(rec,k)||Array.isArray(rec[k])&&rec[k].length===0),'closed local scheduled prompt recording');
 const classifier=require('./done_detection');
 if(protectedForm)classifier.assertClaudePromptClassificationContract(rec.claude_prompt_classification_contract);
 cronNeed(Array.isArray(rec.hook_events)&&rec.hook_events.length<=512,'local scheduled prompt hooks');
 let submitOrdinal=0;
 for(const [i,e] of rec.hook_events.entries()){
  cronNeed(exactOptional(e,['seq','t_ms','body'],protectedForm?[]:['t_iso'])
   &&Number.isSafeInteger(e.seq)&&e.seq>0&&Number.isSafeInteger(e.t_ms)&&plain(e.body),'closed local scheduled prompt hook frame');
  const b=e.body,name=b.hook_event_name;
  cronNeed(Object.hasOwn(LOCAL_PROMPT_HOOK_FIELDS,name)||!protectedForm
   &&(['PostToolBatch','MessageDisplay'].includes(name)||i===0&&sessionStartSource(b)),'local scheduled prompt hook event');
  if(name==='PreToolUse'||name==='PostToolUse')cronNeed(LOCAL_PROMPT_CRON_TOOLS.includes(b.tool_name)
   ||!protectedForm&&b.tool_name==='ToolSearch','local scheduled prompt tool');
  cronNeed(!Object.hasOwn(b,'duration_ms')||typeof b.duration_ms==='number'&&Number.isFinite(b.duration_ms)&&b.duration_ms>=0,
   'local scheduled prompt hook duration');
  if(name==='Stop')cronNeed(b.stop_hook_active===false&&eq(b.background_tasks,[]),'local scheduled prompt Stop metadata');
  if(!protectedForm)continue;
  const fields=pluginLocalPromptHookFields(b);
  cronNeed(fields&&exact(b,fields)&&typeof b.prompt_id==='string'&&/^id_[a-f0-9]{12}$/.test(b.prompt_id)
   &&(!Object.hasOwn(b,'tool_use_id')||typeof b.tool_use_id==='string'&&/^tool_[a-f0-9]{12}$/.test(b.tool_use_id)),
   'closed protected local scheduled prompt hook body');
  if(name==='UserPromptSubmit'){
   submitOrdinal++;
   classifier.assertClaudePromptClassificationReceipt(b.claude_prompt_classification,{
    sessionId:rec.watch_link.session_id,eventOrdinal:submitOrdinal,sessionOrdinal:submitOrdinal,eventTMs:e.t_ms,
    promptLength:classifier.promptLengthForClassification(b.prompt),
   });
  }
 }
}

function projectPluginLocalScheduledPromptRow(row){
 const isPrompt=e=>e.kind==='prompt'&&!e.agent_id;
 return {
  ...Object.fromEntries([...LOCAL_PROMPT_ROW,...LOCAL_PROMPT_OPTIONAL_ROW].filter(k=>Object.hasOwn(row,k)).map(k=>[k,row[k]])),
  events:row.events.filter(isPrompt),
  history_events:row.history_events.filter(e=>isPrompt(e)&&e.turn_id===row.turn_id),
  agents:[],
  lifecycle:{cwd:row.lifecycle.cwd,stop_text:row.lifecycle.stop_text,
   ...Object.hasOwn(row.lifecycle,'remote_host')?{remote_host:row.lifecycle.remote_host}:{}},
 };
}

function pluginLocalScheduledPromptManifest(app,attempt,rows,sha256,protectedForm=false,recording={}){
 cronNeed(Array.isArray(app)&&app.length===1,'one local terminal publication');
 const [entry]=app, row=entry?.row;
 cronNeed(exact(entry,['t_ms','app_trace_seq','app_now_ms','publication_clock','row'])
  &&exactOptional(row,LOCAL_PROMPT_ROW,LOCAL_PROMPT_OPTIONAL_ROW)
  &&exactOptional(row.lifecycle,['cwd','stop_text'],['remote_host'])
  &&Array.isArray(row.agents)&&row.agents.length===0,'closed local terminal DTO');
 cronNeed(typeof row.task_id==='string'&&row.task_id.length>0&&row.task_id===attempt.task_id
  &&(!protectedForm||/^id_[a-f0-9]{12}$/.test(row.task_id))&&typeof row.session_key==='string'
  &&Number.isSafeInteger(row.turn_id)&&row.turn_id>0&&Number.isSafeInteger(row.tier)&&row.tier>=0
  &&Number.isSafeInteger(row.base_seq)&&row.base_seq>=0&&Number.isSafeInteger(row.head_seq)&&row.head_seq>=row.base_seq
  &&typeof row.reset==='boolean'&&row.gate_kind==null
  &&[undefined,'','local'].includes(row.watch_execution_mode),'local terminal task and ring bounds');

 // Recording dependencies are supplied only by the private adapter. The
 // runtime/public closure must not load the recording and maintenance graph.
 cronNeed(typeof recording.makeIdMapper==='function','local scheduled prompt private recording adapter required');
 const pseudo=recording.makeIdMapper({preservePseudonyms:protectedForm});
 const event=(events,keys)=>{
  cronNeed(Array.isArray(events)&&events.length===1&&exact(events[0],keys),'closed local prompt DTO');
  const [e]=events;
  // The ring's own prompt starts its turn. Current has no turn_id; Full
  // refers to that same event by turn_id and cursor coordinates.
  cronNeed(Number.isSafeInteger(e.seq)&&e.seq>0&&row.base_seq<=e.seq&&e.seq<=row.head_seq&&e.t===0
   &&typeof e.text==='string'&&typeof e.native_prompt_id==='string','local prompt ring coordinates');
  const length=protectedForm?Number(/^\[redacted:(\d+)\]$/.exec(e.text)?.[1]):e.text.length;
  cronNeed(Number.isSafeInteger(length)&&length>0&&(!protectedForm||e.text==='[redacted:'+length+']'),'local protected prompt text');
  return {...e,text:length,native_prompt_id:pseudo(e.native_prompt_id,'id')};
 };
 const current=event(row.events,LOCAL_PROMPT_EVENT), full=event(row.history_events,[...LOCAL_PROMPT_EVENT,'turn_id']);
 cronNeed(full.turn_id===row.turn_id&&current.seq===full.seq,'same local prompt in Current and Full History');
 const terminal={task_id:pseudo(row.task_id,'id'),session_key:pseudo(row.session_key,'sess'),
  turn_id:row.turn_id,tier:row.tier,base_seq:row.base_seq,head_seq:row.head_seq,reset:row.reset,
  watch_execution_mode:row.watch_execution_mode??'',current,full};
 return {trace:pluginSshCronTraceManifest(app,[attempt],rows,sha256,terminal),protectedTaskId:terminal.task_id};
}

// One local terminal field. Earlier unrelated turns and the interval between
// Stop and wake do not qualify a scheduling mechanism here.
function pluginLocalScheduledPromptFacts(rec,recording={}){
 cronNeed(typeof recording.serializedRecordingSource==='function','local scheduled prompt private recording adapter required');
 rec=recording.serializedRecordingSource(rec);
 const w=rec.watch_link,capture=rec.claude_native_schedule_capture,anchor=Date.parse(rec.recorded_at);
 cronNeed(pluginLocalScheduledPromptRecording(rec)&&rec.provider==='claude'&&rec.source==='local'
  &&w?.source==='local'&&isPlugin(w)&&absent(rec.remote_host)&&iso(anchor)
  &&exact(capture,['source','task_created_at','attempt','trace'])&&iso(capture.task_created_at),'local scheduled prompt scope');
 const protectedForm=Object.hasOwn(rec,'claude_prompt_classification_contract');
 validatePluginLocalScheduledPromptWatch(w,protectedForm);
 validatePluginLocalScheduledPromptRecording(rec,protectedForm);
 const proof=pluginCronSource(rec,w,anchor,true);
 const {view,native,rawRows,hooks,callback,origin,firstStop,start,lastStop}=proof, watch=view.watch;
 const p=capture.attempt, attempt=p?.input;
 cronNeed(exact(p,['app_trace_seq','t_ms','task_id','input'])&&exact(attempt,['hook_seq','hook_at_ms','at_ms','result'])
  &&attempt.result==='native_system'&&attempt.hook_seq===start.seq&&attempt.hook_at_ms===start.t_ms
  &&iso(attempt.at_ms)&&attempt.at_ms>=start.t_ms&&attempt.at_ms<=anchor+p.t_ms
  &&attempt.at_ms<lastStop.t_ms,'local observed source attempt');
 cronNeed(pluginWakeSubmit(hooks,watch,start,start.t_ms,capture.task_created_at)===firstStop
  &&origin.stopAt>=firstStop.t_ms&&origin.stopAt<Date.parse(callback.timestamp),'local prior Stop authority');

 const {reconstructProviderHistory,claudeNativeCurrentPromptEvidence}=require('./live_feed_provider_backfill');
 const callbackIndex=native.indexOf(callback), text=native.slice(0,callbackIndex+1).map(JSON.stringify).join('\n')+'\n';
 const history=reconstructProviderHistory({watch,text});
 const prompt=history.current_generation?.events.findLast(e=>e.kind==='prompt');
 const nativeProof=claudeNativeCurrentPromptEvidence(prompt);
 cronNeed(nativeProof?.clock_eligible&&nativeProof.scheduled_origin&&nativeProof.native_prompt_id===callback.promptId
  &&nativeProof.abs_ms===Date.parse(callback.timestamp)&&nativeProof.abs_ms<=start.t_ms,'stock local native scheduled prompt');

 const app=rec.live_feed_rows, trace=capture.trace;
 cronNeed(plain(trace),'local trace manifest');
 const expected=pluginLocalScheduledPromptManifest(app,p,trace.rows,trace.sha256,view.protected,recording);
 cronNeed(eq(trace,expected.trace),'original local source and terminal coordinates');

 const [entry]=app, row=entry.row, clock=require('./feed_publication_clock').validatePublicationClock(entry.publication_clock,anchor+entry.t_ms);
 cronNeed(p.app_trace_seq<entry.app_trace_seq&&iso(entry.app_now_ms)&&lastStop.t_ms<=entry.app_now_ms&&entry.app_now_ms<=clock.at_ms
  &&row.state==='done'&&row.provider==='claude'&&isPlugin(row)&&row.session_key===w.session_id
  &&row.lifecycle?.cwd===w.workspace_path&&absent(row.lifecycle.remote_host)&&row.watch_binding_sha256===desktopWatchHash(w)
  &&row.watch_linked_at===w.linked_at&&row.lifecycle.stop_text===lastStop.body.last_assistant_message
  &&row.task_id&&Number.isSafeInteger(row.turn_id),'local owned terminal publication');
 const rawId=rawRows[callbackIndex].promptId;
 const [current]=row.events, [full]=row.history_events;
 cronNeed([current,full].every(e=>e.kind==='prompt'&&e.native_prompt_id===rawId&&e.prompt_origin==='native_system'
  &&e.prompt_origin_source==='native-system-hint'&&e.text===prompt.text),'local terminal prompt matches stock replay');
 return {...proof,prompt:current,protectedTaskId:expected.protectedTaskId};
}

function replayPluginLocalScheduledPrompt(rec,recording){
 try {
  const {prompt}=pluginLocalScheduledPromptFacts(rec,recording);
  return {pass:true,failures:[],outcome:'done',source:PLUGIN_PROMPT_ORIGIN_SOURCE,prompt_origin:prompt.prompt_origin,
   prompt_origin_source:prompt.prompt_origin_source,native_prompt_id:prompt.native_prompt_id};
 }catch(e){return {pass:false,failures:[e.message],outcome:'unknown'};}
}


module.exports={PLUGIN_PROMPT_ORIGIN_SOURCE,projectPluginLocalScheduledPromptRow,projectPluginLocalScheduledPromptHooks,pluginLocalScheduledPromptManifest,pluginLocalScheduledPromptRecording,pluginLocalScheduledPromptFacts,replayPluginLocalScheduledPrompt,pluginSshCronTraceManifest,SOURCE,PLATFORM,BINDING,project,observation,validateServed,sanitizeServed,sanitizeCapture,desktopWakeRecording,desktopWakeRecordingProblems,sanitizeDesktopWakeHooks,sanitizeDesktopCheckinTranscript,desktopWatchHash,selected,sourceRow,pluginScheduleForStop,pluginWakeOrigin,pluginWakeSubmit,create};
