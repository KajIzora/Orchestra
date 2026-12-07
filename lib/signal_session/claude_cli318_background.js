'use strict';
// Bounded manual grammar for one parent-owned Bash job. This admits source
// shapes. Execution claims additionally require the original acquired native records.
const A = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const equal = require('node:util').isDeepStrictEqual;
const {inlinePasteInputText}=require('../claude_plugin_context_window_input_identity');
const {nativeBuild}=require('../claude_native_session_usage');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const uuid = x => typeof x === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(x);
const parts = r => Array.isArray(r.message?.content) ? r.message.content : [];
const text = r => typeof r.message?.content === 'string' ? r.message.content : parts(r).filter(p => p.type === 'text').map(p => p.text).join('\n');
function contract(runId) {
  A(typeof runId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(runId), 'exact background run id');
  const marker = `ORCHESTRA_BG_${runId}_COMPLETE`;
  const input = { command: `sleep 8; printf '${marker}\\n'`, description: `Orchestra finite background ${runId}`, run_in_background: true, timeout: 60000 };
  const prompt = `Run id: ${runId}. Call Bash exactly once with this input: ${JSON.stringify(input)}. After its background acknowledgment, return a short response while the job is running. When its native completion notification arrives, report the job's exact output. Do not use Agent, Task, Monitor, schedules, additional tools, permissions, or other files.`;
  return { runId, marker, input, prompt };
}
// The HTTP watch-link route constructs this supported tuple and assigns consent
// from the explicit request. Capture run IDs belong to Task/prompt/recorder
// bindings; they are deliberately not fields of an ordinary local CLI watch.
function watchProposal({sessionId, transcriptPath, workspace}) {
  A(uuid(sessionId), 'exact background watch session');
  for (const file of [transcriptPath, workspace])
    A(path.isAbsolute(file || '') && path.normalize(file) === file, 'canonical background watch path');
  return {kind:'ide_agent', provider:'claude', surface:'cli', source:'local',
    session_id:sessionId, transcript_path:transcriptPath, workspace_path:workspace,
    ordinary_content_optin:true};
}
function assertWatch(watch, proposal, {prelinkAt} = {}) {
  A(watch && typeof watch === 'object', 'actual background watch required');
  const expected = watchProposal({sessionId:proposal.session_id,
    transcriptPath:proposal.transcript_path, workspace:proposal.workspace_path});
  A.deepEqual(proposal, expected, 'only supported background watch proposal fields');
  for (const [key, value] of Object.entries(expected))
    A.equal(watch[key], value, 'actual background watch ' + key);
  A(!['host','remote_host','remoteHost','source_host','sourceHost'].some(k=>watch[k]), 'local background watch only');
  A(!Object.hasOwn(watch, 'run_id'), 'capture run ID is not a watch field');
  A([undefined, null, ''].includes(watch.source_epoch), 'ordinary local CLI watch has no observed source epoch');
  A(Number.isFinite(Date.parse(watch.linked_at)), 'actual background watch link clock');
  if (prelinkAt !== undefined) A(Date.parse(watch.linked_at) >= prelinkAt, 'prelink source before watch');
  return watch;
}
function records(recorder, snapshot = Infinity, observed = Infinity) {
  const sid = recorder.sessionId, file = recorder.transcriptPath;
  A(uuid(sid) && path.isAbsolute(file || '') && !recorder.allowMultipleSessions, 'one bound native root required');
  const rows = [], seen = new Map();let version;
  for (const e of recorder.events) {
    A(!['subagent_child_transcript_line', 'subagent_child_meta'].includes(e.type), 'background parent cannot borrow a child');
    if (e.type !== 'transcript_append' || e.session_id !== sid || e.transcript_path !== file || e.t_ms > snapshot) continue;
    A(Number.isSafeInteger(e.t_ms) && Array.isArray(e.lines), 'native acquisition required');
    for (const line of e.lines) {
      const r = JSON.parse(line); if (!r.uuid) continue;
      const at = Date.parse(r.timestamp);
      A(uuid(r.uuid) && (r.parentUuid === null || uuid(r.parentUuid)) && Number.isSafeInteger(at)
        && new Date(at).toISOString() === r.timestamp && at <= e.t_ms, 'exact native source clock/identity');
      version??=nativeBuild(r.version)?r.version:undefined;
      require('./claude_cli318_internal_stop').nativeRootNode(r,{sid,cwd:r.cwd,root:true,version});
      A(!['agentId','agent_id','subagentId','subagent_id','parentToolUseId','parent_tool_use_id','parentAgentId','parent_agent_id'].some(k => [r,r.message].some(v => v?.[k] != null && v[k] !== '')), 'root-only background source');
      if (seen.has(r.uuid)) { A(equal(seen.get(r.uuid).row,r), 'conflicting native UUID'); continue; }
      const x = { row:r, at, acquired:e.t_ms, index:rows.length }; seen.set(r.uuid,x); rows.push(x);
    }
  }
  return { rows: rows.filter(r => r.at <= observed), seen };
}
function inspect(recorder, { phase = 'prompt', snapshot = Infinity, observed = Infinity, requireOutput = true } = {}) {
  A(['prompt','returned','done'].includes(phase));
  const c = contract(recorder.runId), {rows,seen} = records(recorder,snapshot,observed);
  const need = (v,m) => A(v, 'manual parent Bash background: ' + m);
  const humans = rows.filter(x => x.row.type === 'user' && x.row.origin?.kind === 'human');
  need(humans.length === 1, 'one actual submitted native human'); const human = humans[0], h = human.row;
  need(h.message?.role === 'user' && h.turnOrigin === 'human' && h.promptSource === 'typed' && uuid(h.promptId)
    && equal(h.origin,{kind:'human'}) && !h.isMeta && h.parentUuid === null && text(h) === c.prompt, 'exact own generated prompt');
  need(path.isAbsolute(h.cwd || ''), 'exact workspace');
  const aliases = require('../claude_cli310_fork_metadata').aliases;
  const scope = {sid:recorder.sessionId,cwd:h.cwd,query:h.uuid,root:true};
  const chain = x => { const ids = new Set(); while (x) { need(!ids.has(x.row.uuid),'acyclic source'); ids.add(x.row.uuid); if (x.row.uuid === h.uuid) return ids;
    const parent=seen.get(x.row.parentUuid); need(parent && parent.index<x.index && parent.acquired<=x.acquired && parent.acquired<=snapshot && parent.at<=observed,'complete earlier native ancestry'); x=parent; } throw Error('native root missing'); };
  need(rows.filter(x=>x.row.type==='assistant').every(x=>x.row.message?.model==='claude-sonnet-5-5'),'selected parent model');
  for (const x of rows) { aliases(x.row,scope); aliases(x.row.message,scope); if (x !== human) chain(x); }
  const hooks = recorder.events.filter(e => e.type === 'hook' && e.t_ms <= snapshot
    && (e.hook_t_ms ?? e.t_ms) <= observed && e.body?.session_id === recorder.sessionId
    && e.body.transcript_path === recorder.transcriptPath).filter(e => {
    const b=e.body; need(b.cwd===h.cwd && b.hook_event_name===e.hook_event_name,'hook workspace/event');
    if(e.hook_event_name==='SessionStart') {
      // This producer's `source` names why the session started, not an execution
      // route. Neutralize only the measured startup role; every other alias
      // (including a conflicting execution_route/host) keeps its ordinary guard.
      need(b.source==='startup' && b.model==='claude-sonnet-5-5' && !b.prompt_id
        && !b.agent_id && !b.agent_transcript_path,'native startup diagnostic');
      const {source,...identity}=b; aliases(identity,scope); return true;
    }
    if(e.hook_event_name==='SubagentStop') {
      require('./claude_cli318_internal_stop').detachedInternalStop(e,{scope,
        transcriptPath:recorder.transcriptPath,rows,hooks:recorder.events.filter(v=>v.type==='hook'&&v.t_ms<=snapshot&&(v.hook_t_ms??v.t_ms)<=observed)}); return false;
    }
    aliases(b,scope); need(!['PermissionRequest','SubagentStart'].includes(e.hook_event_name),'no child or permission workflow'); return true;
  });
  const submits = hooks.filter(e => e.hook_event_name === 'UserPromptSubmit' && e.body.prompt === c.prompt && e.body.prompt_id === h.promptId);
  need(submits.length === 1,'exact native submitted prompt hook; paste/Enter is not submission');
  const calls = rows.flatMap(x => parts(x.row).filter(p=>p.type==='tool_use').map(part=>({ ...x,part })));
  need(calls.length<=1 && calls.every(x=>x.row.type==='assistant' && x.part.name==='Bash' && equal(x.part.input,c.input)
    && (x.row.promptId==null || x.row.promptId===h.promptId) && x.row.wireToolInputs && equal(x.row.wireToolInputs,{[x.part.id]:c.input})), 'only exact owned finite background Bash invocation');
  const result = { contract:c, human, records:rows, call:calls[0], completionQualified:false };
  if (phase==='prompt') return result;
  const call=calls[0]; if(call)aliases(call.part,{...scope,prompt:h.promptId}); need(call && typeof call.part.id==='string' && call.part.id,'one Bash call');
  const answers=rows.filter(x=>x.row.type==='user' && parts(x.row).some(p=>p.type==='tool_result'));
  need(answers.length===1,'one unambiguous Bash acknowledgment'); const ack=answers[0], out=ack.row.toolUseResult, block=parts(ack.row)[0];
  need(parts(ack.row).length===1 && block.tool_use_id===call.part.id && block.is_error!==true && ack.row.parentUuid===call.row.uuid
    && ack.row.sourceToolAssistantUUID===call.row.uuid && ack.row.promptId===h.promptId,'exact native Bash result linkage');
  need(out && typeof out==='object' && !Array.isArray(out) && out.interrupted===false
    && /^[A-Za-z0-9_-]{1,200}$/.test(out.backgroundTaskId || '')
    && !['backgroundEndsWithFinalResponse','backgroundWakesOwner','timedOutAfterMs'].some(k=>Object.hasOwn(out,k))
    && !['backgroundedByUser','backgroundedByTurnAbort','backgroundedToDeliverMessage'].some(k=>Object.hasOwn(out,k) && out[k]!==false), 'native surviving background task ID, not inferred intent');
  aliases(ack.row,{...scope,prompt:h.promptId}); aliases(out,scope);
  const jobId=out.backgroundTaskId;
  const acknowledgedPath=/^Command running in background with ID: [A-Za-z0-9_-]+\. Output is being written to: (\/[^\r\n]+?)\.(?: |\n|$)/m.exec(typeof block.content==='string'?block.content:'')?.[1];
  const outputPath=out.backgroundOutputPath || acknowledgedPath;
  need(outputPath===acknowledgedPath,'consistent native output path aliases');
  need(typeof block.content==='string' && block.content.includes(`Command running in background with ID: ${jobId}.`),'native acknowledgment names this background task');
  need(path.isAbsolute(outputPath || '') && path.normalize(outputPath)===outputPath,'native output path');
  const notifications=rows.filter(x=>x.row.type==='user' && (x.row.origin?.kind==='task-notification' || text(x.row).includes('<task-notification>')));
  need(notifications.length<=1,'duplicate or foreign task notification');
  const parent=rows.find(x=>x.index>ack.index && x.row.type==='assistant' && x.row.message?.stop_reason==='end_turn');
  need(parent && (parent.row.promptId==null || parent.row.promptId===h.promptId)
    && (!notifications[0] || parent.index<notifications[0].index),'native parent returned while own job in flight');
  const clock=e=>e.hook_t_ms ?? e.t_ms;
  const stops=hooks.filter(e=>e.hook_event_name==='Stop').sort((a,b)=>clock(a)-clock(b));
  for(const e of stops) need(Number.isSafeInteger(clock(e)) && clock(e)<=e.t_ms && clock(e)<=observed
    && Array.isArray(e.body.background_tasks) && Array.isArray(e.body.session_crons) && !e.body.session_crons.length,'explicit native Stop census');
  const busy=stops.find(e=>e.body.prompt_id===h.promptId && e.body.last_assistant_message===text(parent.row)
    && e.body.background_tasks.length===1 && equal(e.body.background_tasks[0],{id:jobId,type:'shell',status:'running',description:c.input.description,command:c.input.command}));
  need(busy && clock(busy)>=parent.at && (!notifications[0] || clock(busy)<=notifications[0].at),'own running shell census at first returned parent phase');
  Object.assign(result,{ack,jobId,outputPath,parent,busy}); if(phase==='returned')return result;
  need(notifications.length===1,'one exact own completion notification'); const notification=notifications[0], n=notification.row;
  // CLI318 kZ/vW project only this optional opaque native task-run alias.
  // It is not Orchestra's capture run ID and never supplies job ownership.
  const origin={kind:'task-notification',producer:'session-task'};
  if(Object.hasOwn(n.origin||{},'runId')){need(typeof n.origin.runId==='string'&&/^[A-Za-z0-9_.:-]{1,128}$/.test(n.origin.runId),'native task-run alias');origin.runId=n.origin.runId;}
  need(equal(n.origin,origin) && n.turnOrigin==='task_notification'
    && uuid(n.promptId) && !n.toolUseResult && !n.sourceToolAssistantUUID && !n.isMeta,'native internal continuation provenance');
  const escape=s=>s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  need(text(n)===`<task-notification>\n<task-id>${jobId}</task-id>\n<tool-use-id>${call.part.id}</tool-use-id>\n<output-file>${outputPath}</output-file>\n<status>completed</status>\n<summary>${escape(`Background command "${c.input.description}" completed (exit code 0)`)}</summary>\n</task-notification>`,'exact successful native notification for same job/call/output');
  need(chain(notification).has(parent.row.uuid),'continuation rooted after returned parent');
  const output=recorder.events.filter(e=>e.type==='claude_cli_background_output' && e.t_ms<=snapshot && e.t_ms<=observed);
  if(requireOutput || output.length) need(output.length===1 && output[0].session_id===recorder.sessionId && output[0].transcript_path===recorder.transcriptPath
    && output[0].task_id===jobId && output[0].tool_use_id===call.part.id && output[0].path===outputPath
    && validOutput(output[0].text,c.marker) && output[0].sha256===hash(output[0].text),'actual exact own native output bytes');
  const finals=rows.filter(x=>x.index>notification.index && x.row.type==='assistant' && x.row.message?.stop_reason==='end_turn');
  need(finals.length>=1,'one completed native continuation'); const final=finals.at(-1);
  // Streaming blocks of one native message can each carry end_turn. They are
  // one completion only under exact request/message identity and ancestry;
  // neither text matching nor a timing tolerance can merge separate answers.
  if(finals.length>1) need(/^msg_[A-Za-z0-9]+$/.test(final.row.message?.id||'')
    && typeof final.row.requestId==='string' && uuid(final.row.requestRef)
    && finals.every(x=>x.row.message.id===final.row.message.id && x.row.requestId===final.row.requestId
      && x.row.requestRef===final.row.requestRef && chain(final).has(x.row.uuid)), 'one native terminal message identity');
  need(finals.every(x=>chain(x).has(n.uuid) && (x.row.promptId==null || x.row.promptId===n.promptId))
    && text(final.row).trim(), 'completed same-notification response');
  need(rows.filter(x=>x.row.type==='user').every(x=>[h.uuid,ack.row.uuid,n.uuid].includes(x.row.uuid)),'no new human or foreign user result');
  const settled=stops.filter(e=>e.body.prompt_id===n.promptId && e.body.last_assistant_message===text(final.row)
    && !e.body.background_tasks.length && clock(e)>=final.at);
  need(settled.length>=1 && stops.filter(e=>e.body.prompt_id===n.promptId && clock(e)>=notification.at).length===settled.length
    && settled.every(e=>equal(e.body,settled[0].body))
    && settled.includes(stops.at(-1)) && clock(settled[0])>clock(busy),'actual empty settled census after continuation');
  return {...result,notification,final,settled:settled[0],completionQualified:true};
}
// CLI318's owned task file may retain its native shell exit trailer. Preserve
// those exact bytes; this proves the job output, never that the model read it.
function validOutput(value,marker) {
  return value===marker+'\n' || value===marker+'\n\n[exited with code 0]\n';
}
function checkpoints(recorder) {
  const out=new Map(); let prior='new';
  for(const cp of recorder.events.filter(e=>e.type==='checkpoint')) {
    if(!['prompt_sent','parent_returned','done'].includes(cp.label))continue;
    const phase={prompt_sent:'prompt',parent_returned:'returned',done:'done'}[cp.label];
    A(cp.label==='prompt_sent'?prior==='new':prior==='prompt_sent'||cp.label==='done'&&prior==='parent_returned','ordered background checkpoints');
    const observed=cp.operator_observed_at_ms??cp.t_ms,snapshot=cp.snapshot_at_ms??cp.t_ms;
    const x=inspect(recorder,{phase,observed,snapshot}),point=phase==='prompt'?x.human:phase==='returned'?x.parent:x.final;
    out.set(cp,{...cp,t_ms:point.at,gt_source:'native_transcript',gt_precision:'definitive',native_uuid:point.row.uuid,native_acquired_at_ms:point.acquired,operator_observed_at_ms:observed});prior=cp.label;
  }
  return out;
}
// Read only the output selected by an actual own Bash result; never guess paths
// or execute a command. Byte stability is checked before accepting a read.
function acquireOutput(recorder) {
  const x=inspect(recorder,{phase:'returned'}),file=x.outputPath;
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
  try { const a=fs.fstatSync(fd); A(a.isFile() && a.uid===process.getuid() && a.nlink===1 && a.size<=8192 && !(a.mode&0o022),'owned bounded native output');
    const bytes=fs.readFileSync(fd),z=fs.fstatSync(fd),s=fs.lstatSync(file);
    A(['dev','ino','size','mtimeMs','ctimeMs'].every(k=>a[k]===z[k]&&z[k]===s[k]),'stable native output');
    if(!validOutput(bytes.toString(),x.contract.marker))return null;
    return {type:'claude_cli_background_output',t_ms:Date.now(),session_id:recorder.sessionId,transcript_path:recorder.transcriptPath,task_id:x.jobId,tool_use_id:x.call.part.id,path:file,text:bytes.toString(),sha256:hash(bytes),stat:{dev:a.dev,ino:a.ino,size:a.size,mtime_ms:a.mtimeMs}};
  } finally {fs.closeSync(fd);}
}
// This is an internal native job continuation, never a new human query. The
// ordinary link-origin validator owns stable source/Task/epoch/rebind guards.
// Its original producer trace must independently contain the exact launch,
// acknowledgment and notification consumed by the app before the cursor row.
function validateCursor({events, watch, before, after, boundary, acquired, productionInputs}) {
  const x=validateContinuation({events,watch,taskId:after.task_id,productionInputs,acquired,boundary});
  const prompt=row=>[...(row.history_events||[]),...(row.events||[])].filter(e=>e.kind==='prompt'&&!e.agent_id&&e.manual!==true).at(-1);
  A(before.state==='done' && after.state==='working' && prompt(before)?.native_prompt_id===x.human.row.promptId
    && prompt(after)?.native_prompt_id===x.human.row.promptId && String(before.turn_id)===String(after.turn_id), 'same native human query during internal continuation');
  const clock=e=>e.hook_t_ms??e.t_ms;
  // Recorder tails can arrive after the app's producer saw the same bytes.
  // The native clock plus exact original producer below owns that ordering.
  A(x.parent.at<=boundary && clock(x.busy)<=x.notification.at
    && x.notification.at<=boundary && boundary<=acquired && clock(x.settled)>=boundary,'native job continuation source order');
  return x;
}
function validateContinuation({events,watch,taskId,productionInputs,acquired,boundary=acquired}) {
  A(productionInputs.every(r=>{const {sha256,...body}=r;return hash(JSON.stringify(body))===sha256;}),'original production continuation integrity required');
  const human=events.filter(e=>e.type==='transcript_append' && e.session_id===watch.session_id && e.transcript_path===watch.transcript_path)
    .flatMap(e=>e.lines.map(JSON.parse)).find(r=>r.origin?.kind==='human');
  const contractRoot=/^Run id: ([A-Za-z0-9._-]+)\. Call (Bash|Monitor)\b/.exec(text(human||{}));
  const runId=contractRoot?.[1];
  A(runId,'native new root or owned background contract root required');
  A(watch.source==='local' && !['host','remote_host','remoteHost','source_host','sourceHost'].some(k=>watch[k]),'local background source only');
  A(watch.ordinary_content_optin===true,'current background content consent');
  const recorder={events,sessionId:watch.session_id,transcriptPath:watch.transcript_path,runId};
  const x=contractRoot[2]==='Monitor'?require('./claude_cli_monitor').inspect(recorder):inspect(recorder,{phase:'done',requireOutput:false});
  require('../claude_cli310_fork_metadata').aliases(watch,{sid:watch.session_id,cwd:x.human.row.cwd,root:true});
  const key=require('../live_feed_archive_store').bindingKeyForWatch;
  const inputs=productionInputs.filter(r=>r.kind==='background-input' && r.task_id===taskId && r.observed_at_ms<=acquired);
  const own=r=>r.payload?.task_id===taskId && ownedBody(r.payload.watch) && key(r.payload.watch)===key(watch)
    && r.payload.watch.source_epoch===watch.source_epoch && r.payload.watch.workspace_path===x.human.row.cwd
    && r.payload.watch.ordinary_content_optin===true
    && r.payload.options?.identity?.session_id===watch.session_id && r.payload.options.identity.source_host==='';
  const has=(name,predicate)=>inputs.some(r=>own(r)&&r.payload.event?.name===name&&predicate(r.payload));
  const ownedBody=b=>{try{require('../claude_cli310_fork_metadata').aliases(b,{sid:watch.session_id,cwd:x.human.row.cwd,root:true});return true;}catch{return false;}};
  const source=b=>ownedBody(b)&&b.session_id===watch.session_id&&b.transcript_path===watch.transcript_path&&b.cwd===x.human.row.cwd
    &&b.prompt_id===x.human.row.promptId&&b.tool_use_id===x.call.part.id&&b.tool_name===x.call.part.name&&equal(b.tool_input,x.contract.input)
    &&!['agent_id','agentId','parent_tool_use_id','parentToolUseId','parent_agent_id','isSidechain'].some(k=>b[k]);
  const notification=has('TaskNotification',p=>p.options.source==='transcript'&&ownedBody(p.event.body)&&p.t_ms===x.notification.at&&p.event.body.content===text(x.notification.row))
    ||has('UserPromptSubmit',p=>p.options.source==='hook'&&ownedBody(p.event.body)&&p.t_ms>=x.notification.at&&p.t_ms<=boundary
      &&p.event.body.session_id===watch.session_id&&p.event.body.transcript_path===watch.transcript_path
      &&p.event.body.cwd===x.human.row.cwd&&p.event.body.prompt_id===x.notification.row.promptId&&p.event.body.prompt===text(x.notification.row));
  A(has('PreToolUse',p=>p.options.source==='hook'&&source(p.event.body))
    &&has('PostToolUse',p=>p.options.source==='hook'&&source(p.event.body)&&equal(p.event.body.tool_response,x.ack.row.toolUseResult))
    &&notification,
    'original app-attached own launch/result/notification producer trace required');
  return x;
}
// Source intake extends this same bounded controller before a new native form
// has a completion grammar. It never supplies a manual completion or a bank.
function intakeContract(runId,family) {
  const marker=contract(runId).marker;
  const shell={command:`sleep 8; printf '${marker}\\n'`,description:`Orchestra child shell ${runId}`,run_in_background:true,timeout:60000};
  const stopCallback=`Run id: ${runId}. Call ScheduleWakeup with {"stop":true} exactly once, then return ${marker}. Do not rearm, call Cron tools, delegate, or use any other tool.`;
  const rearm={delaySeconds:60,reason:`Finish rearmed Orchestra wakeup ${runId}`,prompt:stopCallback,noop:false};
  const callbacks=`Run id: ${runId}. Call ScheduleWakeup exactly once with ${JSON.stringify(rearm)}, then report ${marker}_REARMED and return while it is pending. On the next native callback follow its stop instruction exactly. No Cron tools, delegation, files or other tools.`;
  const profiles={
    monitor:{scenario:'monitor',tools:['Monitor'],input:{description:`Orchestra finite monitor ${runId}`,command:`printf '${marker}_FIRST\\n'; sleep 8; printf '${marker}_LAST\\n'`,timeout_ms:12000}},
    wakeup:{scenario:'background-wakeup',tools:['ScheduleWakeup'],input:{delaySeconds:60,reason:`Finish finite Orchestra wakeup ${runId}`,prompt:callbacks,noop:false}},
    'child-shell':{scenario:'background-task',tools:['Agent','Bash','SubagentHandback'],input:{description:`Orchestra child shell ${runId}`,subagent_type:'general-purpose',run_in_background:true,prompt:`Run id: ${runId}. Call Bash exactly once with ${JSON.stringify(shell)}. Return a short handback while that shell is running. Do not stop or read its output. Its native notification owns completion; no additional tools, files, permissions, schedules or Monitor.`}},
    supervision:{scenario:'background-sub-agent-supervised',tools:['Agent','Bash','SendMessage','SubagentHandback'],input:{description:`Orchestra supervised child ${runId}`,subagent_type:'general-purpose',run_in_background:true,prompt:`Run id: ${runId}. Run one foreground Bash with command "sleep 20", timeout 60000. If your parent sends the exact message ${marker}_CHECKIN, acknowledge it with ${marker}_ACK in your own response/handback. Finish with ${marker}. Use no files, further delegation, schedules, Monitor or other tools.`}},
  };
  const p=profiles[family];A(p,'known bounded native source family');
  let prompt=`Run id: ${runId}. Call ${family==='monitor'?'Monitor':family==='wakeup'?'ScheduleWakeup':'Agent'} exactly once with this input: ${JSON.stringify(p.input)}. `;
  if(family==='supervision')prompt+=`After its actual native acknowledgment, send ${marker}_CHECKIN through SendMessage to that exact returned child ID. Observe its native acknowledgment and finish after its handback. `;
  else if(family==='child-shell')prompt+='Return while the child-owned shell is running; on its native completion notification report what actually happened. Do not launch a parent-owned shell. ';
  else if(family==='monitor')prompt+='Return while the monitor runs. On its native output events report the exact lines, then finish after its native termination. ';
  else prompt+='Return while the wakeup is pending. Follow the injected callback exactly when it arrives. ';
  prompt+='If the selected tool is absent or refuses, state that literal result and stop. Do not substitute another mechanism, ask a question, change permissions, or use other files or tools.';
  return{...p,runId,family,marker,prompt,sourceDiscoveryOnly:true,completionQualified:false,bankingAllowed:false};
}
function inspectIntake(recorder,{snapshot=Infinity}={}) {
  const c=intakeContract(recorder.runId,recorder.sourceIntake),sid=recorder.sessionId,file=recorder.transcriptPath;
  A(uuid(sid)&&path.isAbsolute(file||'')&&!recorder.allowMultipleSessions,'one bound source intake root');
  const rows=[],seen=new Map();let version;
  for(const e of recorder.events.filter(e=>e.type==='transcript_append')){
    A.equal(e.session_id,sid,'only own source intake session');A.equal(e.transcript_path,file,'only own source intake path');
    if(e.t_ms>snapshot)continue;A(Number.isSafeInteger(e.t_ms)&&Array.isArray(e.lines));
    for(const line of e.lines){const r=JSON.parse(line);if(!r.uuid)continue;
      version??=nativeBuild(r.version)?r.version:undefined;
      require('./claude_cli318_internal_stop').nativeRootNode(r,{sid,cwd:r.cwd,root:true,version},{allowMeta:true});
      A(Date.parse(r.timestamp)<=e.t_ms,'native clock precedes acquisition');
      if(seen.has(r.uuid)){A(equal(seen.get(r.uuid).row,r),'conflicting native intake UUID');continue;}
      const x={row:r,at:Date.parse(r.timestamp),acquired:e.t_ms,index:rows.length};seen.set(r.uuid,x);rows.push(x);
    }
  }
  const humans=rows.filter(x=>x.row.type==='user'&&x.row.origin?.kind==='human');A.equal(humans.length,1,'one actual source intake human');const human=humans[0],h=human.row;
  const rawPrompt=text(h);
  A(h.parentUuid===null&&h.turnOrigin==='human'&&h.promptSource==='typed'&&uuid(h.promptId)&&equal(h.origin,{kind:'human'})&&!h.isMeta
    &&(rawPrompt===c.prompt||inlinePasteInputText(rawPrompt,{sessionId:sid})===c.prompt),'exact sealed native intake prompt');
  for(const x of rows){A.equal(x.row.cwd,h.cwd,'one native intake workspace');if(x===human)continue;const seenIds=new Set();let n=x;
    while(n!==human){A(n&&!seenIds.has(n.row.uuid),'complete acyclic intake ancestry');seenIds.add(n.row.uuid);const parent=seen.get(n.row.parentUuid);A(parent&&parent.index<n.index,'earlier native intake ancestry');n=parent;}}
  const hooks=recorder.events.filter(e=>e.type==='hook'&&e.t_ms<=snapshot);
  for(const e of hooks){A.equal(e.body?.session_id,sid);A.equal(e.body?.transcript_path,file);A.equal(e.body?.cwd,h.cwd);A.equal(e.body?.hook_event_name,e.hook_event_name);}
  const submit=hooks.filter(e=>e.hook_event_name==='UserPromptSubmit'&&e.body.prompt_id===h.promptId&&e.body.prompt===rawPrompt);A.equal(submit.length,1,'native own intake submit hook');
  // Child bytes, callbacks and execution output are kept uninterpreted until
  // their current native form is known. The existing child source owns custody.
  return{contract:c,human,records:rows,hooks,sourceDiscoveryOnly:true,completionQualified:false,bankingAllowed:false};
}
module.exports={contract,watchProposal,assertWatch,inspect,checkpoints,acquireOutput,validateCursor,validateContinuation,intakeContract,inspectIntake};
