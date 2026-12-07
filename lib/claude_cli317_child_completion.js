'use strict';
// Pure source grammar. Results are diagnostics, never production capabilities.
const A=require('node:assert/strict'),crypto=require('node:crypto'),F=require('./claude_cli310_fork_metadata');
const CONTRACT='cli317-pending-child-completion-v1',CAPTURE='cli317-pending-child-completion-capture-v1';
const copy=v=>structuredClone(v),hash=v=>crypto.createHash('sha256').update(v).digest('hex');
const blocks=r=>Array.isArray(r?.message?.content)?r.message.content:[],time=r=>Date.parse(r.timestamp);
const one=(xs,label)=>{A.equal(xs.length,1,label);return xs[0];};
// Extensions with no semantic fields stay opaque in the content-OFF capture.
// Walk their objects for ownership aliases before the privacy projection drops
// them; an extension cannot smuggle another source, model or quantity authority.
function diagnosticExtensions(record,known,scope){
 const semantic=/^(?:model|modelsused|effort|tokens|inputtokens|outputtokens|cost|costusd|durationms|capacity|contextwindow|enclosingtooluseid)$/;
 function scan(value){if(!value||typeof value!=='object')return;F.aliases(value,scope);for(const [key,nested]of Object.entries(value)){A(!semantic.test(key.replace(/[_-]/g,'').toLowerCase()),'unrecognized semantic extension');scan(nested);}}
 F.aliases(record,scope);for(const [key,value]of Object.entries(record))if(!known.includes(key))scan({[key]:value});
}
// Hold policy v2 (claude_background_tasks HOLD_POLICY): a Stop that also lists running shells or
// monitors still holds for its sub-agents (P1); those other jobs follow the stop settle (P2), so
// they may share the roster. Every other policy keeps the sub-agent-only roster.
const HOLD_V2=require('./claude_background_tasks').HOLD_POLICY;
const safeId=x=>typeof x.id==='string'&&/^[-A-Za-z0-9_]{1,100}$/.test(x.id);
// A banked input with a mixed roster can only have qualified under hold-v2, so it replays under it.
const capturedPolicy=input=>(input?.snapshot?.background_tasks||[]).some(x=>x?.type!=='subagent')?HOLD_V2:undefined;
function roster(snapshot,{policy}={}){
 const v2=policy===HOLD_V2;
 A(snapshot?.event_name==='Stop'&&snapshot.completion_hint&&snapshot.completion_subagent_pending&&!snapshot.generating
  &&snapshot.attention_reason==='stop'&&(v2||!snapshot.completion_busy_hold)&&!snapshot.completion_callback_pending
  &&!(snapshot.permission_gates||[]).length&&!(snapshot.session_crons||[]).length,'current pending root Stop');
 const xs=snapshot.background_tasks;A(Array.isArray(xs)&&xs.length>0&&xs.length<=8,'bounded whole roster');
 const agents=xs.filter(x=>x.type==='subagent');
 A(agents.length>0&&xs.every(x=>x.status==='running'&&safeId(x)&&(x.type==='subagent'||v2&&['shell','monitor'].includes(x.type))),'exact identified subagents only');
 A.equal(!!snapshot.completion_busy_hold,agents.length<xs.length,'roster matches its stop hold');
 A.equal(new Set(xs.map(x=>x.id)).size,xs.length,'unique roster');return agents.map(x=>x.id).sort();
}
function sourceText(s,max=2*1024*1024){
 A(s&&typeof s.path==='string'&&s.bytes&&Number.isSafeInteger(s.bytes.size)&&s.bytes.size>0&&s.bytes.size<=max);
 const b=Buffer.from(s.bytes.base64,'base64');A.equal(b.toString('base64'),s.bytes.base64);A.equal(b.length,s.bytes.size);A.equal(hash(b),s.bytes.sha256);
 return new TextDecoder('utf8',{fatal:true}).decode(b);
}
function qualify(input,{policy}={}){
 F.inert(input);const {watch:w,snapshot:s,hooks,files,acquired_at_ms:at}=input;A(F.selected(w));
 A(Number.isSafeInteger(at)&&at>=Date.parse(w.linked_at));A(Number.isFinite(Date.parse(input.task_created_at))&&Date.parse(input.task_created_at)<=Date.parse(w.linked_at));
 const ids=roster(s,{policy});A.deepEqual(files.map(x=>x.child_id).sort(),ids);A.equal(files.length,ids.length);
 const route=require('./hook_host_scope').bindingAcceptsEvidence;
 A(route(w,s)&&s.session_id===w.session_id&&s.transcript_path===w.transcript_path);
 A(Date.parse(s.completion_hint_at)>Date.parse(w.linked_at)&&Date.parse(s.completion_hint_at)<=at);
 A(Array.isArray(hooks)&&hooks.length>0&&hooks.length<=1024);
 for(const h of hooks){A(Number.isSafeInteger(h.at_ms)&&h.at_ms<=at);A(route(w,h.body)&&h.body.session_id===w.session_id&&h.body.transcript_path===w.transcript_path);}
 const stop=one(hooks.filter(h=>h.body.hook_event_name==='Stop'&&!h.body.agent_id&&h.at_ms===Date.parse(s.completion_hint_at)),'exact consumed root Stop');
 A.equal(stop.body.prompt_id,s.prompt_origin_query);A.deepEqual((stop.body.background_tasks||[]).map(x=>[x.id,x.type,x.status]),s.background_tasks.map(x=>[x.id,x.type,x.status]));
 const root=sourceText(files[0].sources.parent),ps=F.parse(root),nativeAt=Math.min(...files.map(x=>x.native_at_ms));
 A(Number.isSafeInteger(nativeAt));A(files.every(x=>sourceText(x.sources.parent)===root),'one physical parent horizon');
 const version=ps.find(r=>r.origin?.kind==='human')?.version;
 const scope={version,sid:w.session_id,cwd:w.workspace_path,root:true,host:w.host||''},humans=ps.filter(r=>r.origin?.kind==='human'),human=humans.at(-1);
 A(human&&F.closed(human.origin,['kind'])&&human.type==='user'&&human.turnOrigin==='human'&&human.isMeta!==true&&typeof human.message?.content==='string'&&human.message.content.trim());
 const humanHook=one(hooks.filter(h=>h.body.hook_event_name==='UserPromptSubmit'&&!h.body.agent_id&&h.body.prompt_id===human.promptId),'own original human hook');A.equal(humanHook.body.prompt,human.message.content,'original human source/hook equality');
 const graph=new Map(),peers=ps.filter(r=>r.origin?.kind==='peer'),frames=new Set();
 const byId=new Map(files.map(x=>[x.child_id,x]));
 for(const peer of peers){const file=byId.get(peer.origin.from);A(file,'unqualified peer sibling');const meta=JSON.parse(sourceText(file.sources.meta,16384));frames.add(F.peerHandbackUser(peer,{...scope,childId:file.child_id,builtinType:meta.agentType}).frame);}
 for(const [i,r]of ps.entries()){
  if(!r.uuid){A(F.cli317Neutral(r,scope,nativeAt,{sid:w.session_id},ps,frames,version),'root neutral record');continue;}
  const t=F.cli317Node(r,scope,nativeAt,version);A(!graph.has(r.uuid),'duplicate parent UUID');
  if(r.parentUuid!==null){const p=graph.get(r.parentUuid);A(p,'parent ancestry');A(r.type==='attachment'||p.executionAt<=t,'execution clock');}
  graph.set(r.uuid,{r,i,executionAt:Math.max(r.parentUuid===null?0:graph.get(r.parentUuid).executionAt,r.type==='attachment'?0:t)});
 }
 function ancestors(r){const seen=new Set();while(r){A(!seen.has(r.uuid));seen.add(r.uuid);r=graph.get(r.parentUuid)?.r;}return seen;}
 const final=ps.filter(r=>r.type==='assistant').at(-1);A(final&&blocks(final).length&&blocks(final).every(b=>b.type==='text'),'latest native final text');
 const finalText=blocks(final).map(b=>b.text).join('\n');A(finalText.trim());A.equal(stop.body.last_assistant_message,finalText,'Stop owns latest final');
 let query=final;while(query&&!(query.type==='user'&&['human','peer'].includes(query.origin?.kind)))query=graph.get(query.parentUuid)?.r;
 A(query&&(query===human||query.origin?.kind==='peer')&&query.promptId===stop.body.prompt_id&&ancestors(final).has(human.uuid),'final current human/peer query');
 A.equal(ps.filter(r=>r.type==='user'&&(['human','peer'].includes(r.origin?.kind)||r.origin?.kind==='task-notification'&&r.queueTranscriptOnly!==true)).at(-1),query,'no later native resume beyond final');
 const promptHook=one(hooks.filter(h=>h.body.hook_event_name==='UserPromptSubmit'&&!h.body.agent_id&&h.body.prompt_id===query.promptId),'current root query hook');
 if(query===human)A.equal(promptHook.body.prompt,human.message.content);else A.equal(promptHook.body.prompt,F.peerHandbackUser(query,{...scope,childId:query.origin.from,builtinType:JSON.parse(sourceText(byId.get(query.origin.from).sources.meta,16384)).agentType,version}).frame);
 A(promptHook.at_ms<=stop.at_ms);A(ancestors(final).has(query.uuid));
 const peerTurns=peers.map(r=>r.turnPosition.turnIndex);A.equal(new Set(peerTurns).size,peerTurns.length,'unique callback query turns');A(peers.every((r,i)=>r.turnPosition.promptIndex===human.turnPosition.promptIndex&&r.turnPosition.turnIndex===human.turnPosition.turnIndex+i+1),'ordered human-owned callbacks');
 const children=[];
 for(const file of files){
  const id=file.child_id,cs=F.parse(sourceText(file.sources.child)),meta=JSON.parse(sourceText(file.sources.meta,16384)),tool=meta.toolUseId;
  diagnosticExtensions(meta,['agentType','isBuiltIn','description','toolUseId','spawnDepth','requestShape','requestNonInteractive','pickedEffortModel','launchedWithDefaults','model','effort','finished'],{...scope,root:false,childId:id,parentToolUseId:tool});
  A(F.ordinaryBuiltinType(meta.agentType)&&meta.isBuiltIn===true&&meta.spawnDepth===1&&meta.requestShape==='background'&&meta.requestNonInteractive===true,'ordinary builtin metadata');
  const base=w.transcript_path.slice(0,-6)+'/subagents/agent-'+id;
  A.equal(file.sources.parent.path,w.transcript_path);A.equal(file.sources.child.path,base+'.jsonl');A.equal(file.sources.meta.path,base+'.meta.json');
  const call=one(ps.filter(r=>r.type==='assistant').flatMap(r=>blocks(r).filter(b=>b.type==='tool_use'&&b.id===tool).map(b=>({r,b}))),'own Agent launch');
  diagnosticExtensions(call.b.input,['description','subagent_type','prompt','model','effort','run_in_background'],{...scope,root:false,childId:id,parentToolUseId:tool});
  A(call.r.type==='assistant'&&call.b.name==='Agent'&&call.b.caller?.type==='direct'&&call.b.input?.subagent_type===meta.agentType&&call.b.input.description===meta.description&&typeof call.b.input.prompt==='string'&&call.b.input.prompt.trim());
  A(ancestors(call.r).has(human.uuid));A.deepEqual(call.r.wireToolInputs?.[tool],call.b.input);
  const ack=one(ps.filter(r=>r.toolUseResult?.agentId===id),'one own async ack'),a=ack.toolUseResult;
  diagnosticExtensions(a,['isAsync','status','agentId','description','resolvedModel','prompt','outputFile','canReadOutputFile','canContinueAgent'],{...scope,root:false,childId:id,parentToolUseId:tool});
  A(ack.type==='user'&&ack.parentUuid===call.r.uuid&&ack.sourceToolAssistantUUID===call.r.uuid&&a.isAsync===true&&a.status==='async_launched'&&a.prompt===call.b.input.prompt&&a.description===meta.description&&a.canReadOutputFile===true&&a.outputFile.endsWith('/'+w.session_id+'/tasks/'+id+'.output'));
  A(blocks(ack).length===1&&blocks(ack)[0].tool_use_id===tool&&blocks(ack)[0].is_error!==true&&time(ack)>=time(call.r));
  const first=cs[0];A(first.type==='user'&&first.parentUuid===null&&first.message.content===call.b.input.prompt&&first.promptId===ack.promptId&&time(first)>=time(call.r),'child launch/query');
  const cg=new Map();for(const r of cs){if(!r.uuid){F.aliases(r,{sid:w.session_id,cwd:w.workspace_path,childId:id,host:w.host||''});A(['api-request','api-request-shape','api-request-blob'].includes(r.type),'child neutral');A(r.type==='api-request-blob'||require('./claude_native_session_usage').sameBuild(r.version,version),'child diagnostic version');continue;}
   const t=F.cli317Node(r,{...scope,root:false,childId:id},file.native_at_ms,version,true);A(!cg.has(r.uuid));if(r.parentUuid!==null){const p=cg.get(r.parentUuid);A(p);A(r.type==='attachment'||p.executionAt<=t);}cg.set(r.uuid,{r,executionAt:Math.max(r.parentUuid===null?0:cg.get(r.parentUuid).executionAt,r.type==='attachment'?0:t)});
  }
  const peer=one(peers.filter(r=>r.origin.from===id),'own peer terminal delivery');
  const terminal=F.cli317HandbackTerminal({ps,cs,peer,human,childId:id,parentToolUseId:tool,builtinType:meta.agentType,ancestors,host:w.host||''});
  A.equal(cs.filter(r=>['user','assistant','api-request'].includes(r.type)).at(-1),terminal.result,'no execution after terminal in source order');
  const hand=blocks(terminal.call).find(b=>b.type==='tool_use'&&b.name==='SubagentHandback');
  A(hand&&F.closed(hand,['type','id','name','input','caller'])&&F.closed(hand.input,['message'])&&F.closed(hand.caller,['type'])&&hand.caller.type==='direct'&&terminal.result.toolEndsTurn===true&&time(terminal.result)<=time(final),'successful child terminal before final');
  const notices=ps.filter(r=>r.origin?.kind==='task-notification'&&typeof r.message?.content==='string'&&r.message.content.startsWith('<task-notification>\n<task-id>'+id+'</task-id>\n'));
  const note=one(notices,'one delivered completed notice'),value=F.taskNoticeUser(note,{sid:w.session_id,childId:id,parentToolUseId:tool,outputFile:a.outputFile});
  A(note.queueTranscriptOnly===true&&ancestors(note).has(human.uuid)&&time(note)>=time(final)&&time(note)>=time(terminal.result));
  const queued=one(ps.filter(r=>r.type==='queue-operation'&&r.operation==='enqueue'&&r.content===note.message.content),'one queued completed notice');
  A(time(queued)>=time(terminal.result)&&time(queued)<=time(note));A(value.result===terminal.report||value.result===`This agent's report was delivered to you as a message from \"${id}\" (its SubagentHandback call). Read it there; it is not repeated here.\n`,'native notification report reference');
  children.push({child_id:id,parent_tool_id:tool,child_query:first.promptId,terminal_uuid:terminal.result.uuid,terminal_at_ms:time(terminal.result),notification_uuid:note.uuid,notification_at_ms:time(note)});
 }
 return Object.freeze({contract:CONTRACT,human_query:human.promptId,root_query:query.promptId,final_uuid:final.uuid,final_at_ms:time(final),stop_at_ms:stop.at_ms,children,acquired_at_ms:at});
}

// The recorder receives only a semantic structural projection. Random equality
// classes preserve comparisons without persisting private prose/dictionary hashes.
function projector({pseudonym=v=>v,policy}={}){
 const texts=new Map(),safe=/^\[completion-text:[a-f0-9]{32}\]$/;
 const text=v=>String(v).split('\n').map(line=>{const m=/^(\s*)(.*?)(\s*)$/.exec(line);if(!m[2]||safe.test(m[2]))return line;if(!texts.has(m[2]))texts.set(m[2],'[completion-text:'+crypto.randomBytes(16).toString('hex')+']');return m[1]+texts.get(m[2])+m[3];}).join('\n');
 const nativeKeys=new Set('parentUuid isSidechain promptId promptSource type uuid timestamp userType entrypoint cwd sessionId version agentId sourceToolAssistantUUID toolEndsTurn origin turnOrigin turnPosition turnCompanion queueSkipAttachments queueSkipSlashCommands isMeta queueTranscriptOnly sandboxed'.split(' '));
 const notice=v=>{const m=/^<task-notification>\n<task-id>([^<>\n]+)<\/task-id>\n<tool-use-id>([^<>\n]+)<\/tool-use-id>\n/.exec(v);A(m);const sid=/<output-file>([^<]+)<\/output-file>/.exec(v)[1].split('/').at(-3),n=F.taskNotice(v,{sid,childId:m[1],parentToolUseId:m[2]});return '<task-notification>\n<task-id>'+m[1]+'</task-id>\n<tool-use-id>'+m[2]+'</tool-use-id>\n<output-file>'+n.output_file+'</output-file>\n<status>completed</status>\n<summary>'+text(n.summary)+'</summary>\n<note>'+text(n.note)+'</note>\n<result>'+(n.result===`This agent's report was delivered to you as a message from \"${m[1]}\" (its SubagentHandback call). Read it there; it is not repeated here.\n`?n.result:text(n.result))+'</result>\n<usage><subagent_tokens>'+n.tokens+'</subagent_tokens><tool_uses>'+n.tools+'</tool_uses><duration_ms>'+n.duration+'</duration_ms></usage>\n</task-notification>';};
 const frame=v=>{const m=/^<agent-message from="([^"<>]+)">\n([\s\S]*)\n<\/agent-message>$/.exec(v);A(m);return '<agent-message from="'+m[1]+'">\n'+text(m[2])+'\n</agent-message>';};
 const content=v=>v.startsWith('<task-notification>')?notice(v):v.startsWith('<agent-message from="')?frame(v):text(v);
 function row(r){
  if(!r.uuid)return r.type==='queue-operation'?{...r,...(typeof r.content==='string'?{content:content(r.content)}:{})}:null;
  const out=Object.fromEntries(Object.entries(r).filter(([k])=>nativeKeys.has(k)));
  if(r.type==='attachment'){out.attachment=r.attachment?.type==='queued_command'&&r.isSidechain===false?{type:'queued_command',prompt:content(r.attachment.prompt),source_uuid:r.attachment.source_uuid,delivery_id:r.attachment.delivery_id,commandMode:r.attachment.commandMode,origin:{kind:r.attachment.origin.kind,producer:r.attachment.origin.producer},runId:r.attachment.runId,timestamp:r.attachment.timestamp,toolsUsedDelta:(r.attachment.toolsUsedDelta||[]).map(x=>x==='SubagentHandback'?x:'native_tool'),usage:Object.fromEntries(['totalTokens','toolUses','durationMs'].map(k=>[k,typeof r.attachment.usage?.[k]==='number'?r.attachment.usage[k]:0]))}:{type:'deferred_tools_record',entries:[],toolInputCopies:[]};return out;}
  if(r.type==='system'){out.subtype=r.subtype;return out;}
  if(r.origin?.kind==='peer'){out.origin={...r.origin,body:text(r.origin.body),handbackReportText:text(r.origin.handbackReportText)};out.message={role:'user',content:'<agent-message from="'+r.origin.from+'">\n'+out.origin.body+'\n</agent-message>'};return out;}
  if(out.origin)out.origin=r.origin.kind==='human'?{kind:'human'}:r.origin.kind==='task-notification'?{kind:'task-notification',producer:r.origin.producer,runId:r.origin.runId}:{kind:'structural-neutral'};
  out.message={role:r.message.role,content:typeof r.message.content==='string'?content(r.message.content):blocks(r).map(b=>{
   if(b.type==='tool_use'){const input=b.name==='Agent'?{subagent_type:b.input.subagent_type,description:text(b.input.description),prompt:text(b.input.prompt)}:b.name==='SubagentHandback'?{message:text(b.input.message)}:{};return{type:b.type,id:b.id,name:['Agent','SubagentHandback'].includes(b.name)?b.name:'native_tool',input,...(b.caller?{caller:copy(b.caller)}:{})};}
   if(b.type==='tool_result')return{type:b.type,tool_use_id:b.tool_use_id,content:Array.isArray(b.content)&&b.content.length===1&&b.content[0].text==='{"success":true,"message":"Report delivered to your caller."}'?copy(b.content):text(typeof b.content==='string'?b.content:JSON.stringify(b.content)),...(Object.hasOwn(b,'is_error')?{is_error:b.is_error}:{})};
   return b.type==='thinking'?{type:'thinking',thinking:text(b.thinking||'')}:{type:'text',text:text(b.text||'')};
  })};
  if(r.wireToolInputs)out.wireToolInputs=Object.fromEntries(out.message.content.filter(b=>b.type==='tool_use').map(b=>[b.id,b.input]));
  if(r.toolUseResult)out.toolUseResult={...Object.fromEntries(['isAsync','status','agentId','outputFile','canReadOutputFile','canContinueAgent'].filter(k=>Object.hasOwn(r.toolUseResult,k)).map(k=>[k,r.toolUseResult[k]])),description:text(r.toolUseResult.description),prompt:text(r.toolUseResult.prompt)};
  return out;
 }
 function input(raw){const out=copy(raw);out.watch=structuralWatch(raw.watch);for(const file of out.files)for(const role of ['parent','child','meta']){const s=file.sources[role];let value;if(role==='meta'){value=JSON.parse(sourceText(s));value={...Object.fromEntries(['agentType','isBuiltIn','toolUseId','spawnDepth','requestShape','requestNonInteractive'].map(k=>[k,value[k]])),description:text(value.description)};}else value=F.parse(sourceText(s)).map(row).filter(Boolean);const body=role==='meta'?JSON.stringify(value):value.map(JSON.stringify).join('\n')+'\n';s.bytes={base64:Buffer.from(body).toString('base64'),size:Buffer.byteLength(body),sha256:hash(body)};delete s.before;delete s.after;delete s.path_after;delete s.remote;delete s.open_flags;delete s.signature;}
  const hook=b=>{const o={};for(const k of ['hook_event_name','session_id','transcript_path','remote_host','host','source','agent_id','prompt_id','cwd','background_tasks','stop_hook_active'])if(Object.hasOwn(b,k))o[k]=copy(b[k]);for(const k of ['prompt','last_assistant_message'])if(typeof b[k]==='string')o[k]=content(b[k]);return o;};
  out.hooks=raw.hooks.map(h=>({at_ms:h.at_ms,body:hook(h.body)}));out.snapshot=Object.fromEntries(Object.entries(raw.snapshot).filter(([k])=>['provider','session_id','transcript_path','remote_host','host','source','event_name','generating','attention_reason','completion_hint','completion_subagent_pending','completion_idle','completion_callback_pending','completion_busy_hold','permission_gates','session_crons','prompt_origin_query','completion_hint_at','background_tasks'].includes(k)));out.snapshot.background_tasks=raw.snapshot.background_tasks.map(x=>({id:x.id,type:x.type,status:x.status}));out.hooks.forEach(h=>{if(h.body.background_tasks)h.body.background_tasks=h.body.background_tasks.map(x=>({id:x.id,type:x.type,status:x.status}));});
  // Projection has its own proof comparison. It never calls the physical factory.
  A.deepEqual(qualify(out,{policy}),qualify(raw,{policy}));return out;
 }
 return{input,text};
}
module.exports={CONTRACT,CAPTURE,qualify,roster,sourceText,projector,hash};

const watchKeys='kind provider surface source host remote_host session_id transcript_path workspace_path linked_at ordinary_content_optin stream_optin execution_mode'.split(' ');
function structuralWatch(w){return Object.fromEntries(watchKeys.filter(k=>Object.hasOwn(w,k)).map(k=>[k,copy(w[k])]));}
function capture(rows,taskId){return validateCapture({version:1,contract:CAPTURE,source_contract:CONTRACT,task_id:taskId,observations:rows.map(r=>({trace_seq:r.seq,observed_at_ms:r.observed_at_ms,observation:copy(r.payload)}))});}
function validateCapture(c){
 F.inert(c);A(F.closed(c,['version','contract','source_contract','task_id','observations']));A(c.version===1&&c.contract===CAPTURE&&c.source_contract===CONTRACT&&typeof c.task_id==='string');
 A(Array.isArray(c.observations)&&c.observations.length>0&&c.observations.length<=20000&&Buffer.byteLength(JSON.stringify(c))<=128*1024*1024);
 let seq=0,op=0,clock=-Infinity;const qualified=new Map(),hinted=new Map(),checked=new Set(),committed=new Set();
 for(const row of c.observations){A(F.closed(row,['trace_seq','observed_at_ms','observation']));const o=row.observation;A(row.trace_seq>seq&&Number.isSafeInteger(row.trace_seq)&&row.observed_at_ms>=clock);
  const allowed={refresh:{qualified:['input','source_tuple'],refused:['reason']},completionHint:{result:['available','source_tuple','consumer_read_at_ms']},complete:{check:['available','source_tuple','consumer_read_at_ms'],applied:['commit_invoked','commit_succeeded','consumer_commit_at_ms','task_after'],'commit-error':['commit_invoked','commit_succeeded']}};
  const keys=allowed[o.operation]?.[o.phase];A(keys,'closed lifecycle observation');A(Object.keys(o).every(k=>['contract','refresh_id','operation_id','at_ms','task_id','operation','phase','owner',...keys].includes(k)));
  A(o.contract===CONTRACT&&o.task_id===c.task_id&&o.owner.task.id===c.task_id&&o.operation_id>op&&Number.isSafeInteger(o.operation_id)&&Number.isSafeInteger(o.at_ms)&&o.at_ms<=row.observed_at_ms&&o.at_ms>=clock);
  A(o.owner.watch&&F.selected(o.owner.watch));A.deepEqual(o.owner.watch,structuralWatch(o.owner.watch));
  if(o.input){A(o.phase==='qualified'&&o.owner.current_watch==='active');A.equal(o.input.task_created_at,o.owner.task.created_at);A.deepEqual(o.input.watch,o.owner.watch);A(o.input.acquired_at_ms<=o.at_ms);A.deepEqual(qualify(o.input,{policy:capturedPolicy(o.input)}),o.source_tuple);qualified.set(o.refresh_id,o);}
  const q=qualified.get(o.refresh_id);
  if(o.available){A(q);A.deepEqual(o.source_tuple,q.source_tuple);A.equal(o.owner.task.created_at,q.owner.task.created_at);A.deepEqual(o.owner.watch,q.owner.watch);}
  if(o.operation==='completionHint'&&o.available)hinted.set(o.refresh_id,o);
  if(o.operation==='complete'&&o.phase==='check'&&o.available){A(hinted.has(o.refresh_id));A.equal(o.consumer_read_at_ms,hinted.get(o.refresh_id).consumer_read_at_ms);checked.add(o.refresh_id);}
  if(o.phase==='applied'){A(q&&checked.has(o.refresh_id)&&!committed.has(o.refresh_id));A(o.commit_invoked===true&&o.commit_succeeded===true);A(o.task_after.watch_tracking===null&&o.owner.current_watch==='completed');A.deepEqual(o.task_after.completed_watch_tracking,o.owner.watch);A(o.consumer_commit_at_ms==null||o.consumer_commit_at_ms>=q.at_ms&&o.consumer_commit_at_ms<=o.at_ms);committed.add(o.refresh_id);}
  seq=row.trace_seq;op=o.operation_id;clock=row.observed_at_ms;
 }
 return copy(c);
}
function makePrivacyMapper(c,base){
 validateCapture(c);const ids=new Map(),reserve=/^00000000-0000-4000-8000-[a-f0-9]{12}$/;
 const add=(v,k)=>{if(typeof v!=='string'||!v||ids.has(v))return;const p=base(v,k);ids.set(v,reserve.test(v)?v:reserve.test(p)?p:'00000000-0000-4000-8000-'+hash(p).slice(0,12));};
 for(const row of c.observations){const w=row.observation.owner.watch;add(w.session_id,'sess');if(!ids.has(w.transcript_path))ids.set(w.transcript_path,'/.signal-bank/replay/'+ids.get(w.session_id)+'.jsonl');if(!ids.has(w.workspace_path)){const p=base(w.workspace_path,'path');ids.set(w.workspace_path,w.workspace_path.startsWith('/__signal_bank_completion/')?w.workspace_path:p.startsWith('/__signal_bank_completion/')?p:'/__signal_bank_completion/workspace_'+hash(p).slice(0,12));}const i=row.observation.input;if(i)for(const f of i.files){const p=F.parse(sourceText(f.sources.parent)),cs=F.parse(sourceText(f.sources.child));for(const r of [...p,...cs])for(const k of ['uuid','parentUuid','promptId','sourceToolAssistantUUID'])add(r[k],'id');}}
 return(v,k)=>ids.get(v)??base(v,k);
}
function sanitizeCapture(c,base){
 validateCapture(c);const pseudo=makePrivacyMapper(c,base),identities=new Map(),paths=new Map();
 const id=(v,k='id')=>{if(!v)return v;if(!identities.has(v))identities.set(v,/^(?:id|agent|tool|host|task)_[a-f0-9]{12}$/.test(v)||/^00000000-0000-4000-8000-[a-f0-9]{12}$/.test(v)?v:pseudo(v,k));return identities.get(v);};
 const path=v=>{if(paths.has(v))return paths.get(v);let out;if(v.startsWith('/__signal_bank_completion/')||/^\/\.signal-bank\/replay\/00000000-0000-4000-8000-[a-f0-9]{12}\.jsonl$/.test(v))out=v;else{const child=/^(.*)\/subagents\/agent-(.+)\.(jsonl|meta\.json)$/.exec(v),root=/^(.*)\/([a-f0-9-]{36})\.jsonl$/i.exec(v),task=/^(.*)\/([^/]+)\/tasks\/([^/]+)\.output$/.exec(v);out=child?path(child[1]+'.jsonl').slice(0,-6)+'/subagents/agent-'+id(child[2],'agent')+'.'+child[3]:root?'/.signal-bank/replay/'+id(root[2],'sess')+'.jsonl':task?'/__signal_bank_completion/'+id(task[2],'sess')+'/tasks/'+id(task[3],'agent')+'.output':(pseudo(v,'path').startsWith('/__signal_bank_completion/')?pseudo(v,'path'):'/__signal_bank_completion/workspace_'+hash(pseudo(v,'path')).slice(0,12));}paths.set(v,out);return out;};
 const idKeys=new Set('id task_id child_id parent_tool_id child_query terminal_uuid notification_uuid human_query root_query final_uuid session_id sessionId prompt_id promptId uuid parentUuid sourceToolAssistantUUID tool_use_id toolUseId from senderTaskId runId commandUuid deliveryId last_human_prompt_id prompt_origin_query child_notification_query agentId agent_id'.split(' '));
 const pathKeys=new Set('path transcript_path workspace_path cwd outputFile'.split(' '));
 function collect(v){if(Array.isArray(v))return v.forEach(collect);if(v&&typeof v==='object')for(const[k,x]of Object.entries(v)){if(typeof x==='string'&&idKeys.has(k))id(x,/child|agent|from|senderTask/.test(k)?'agent':/tool/i.test(k)?'tool':/task_id/.test(k)?'task':'id');else if(typeof x==='string'&&pathKeys.has(k))path(x);else if(k!=='base64')collect(x);}}
 collect(c);for(const row of c.observations)for(const f of row.observation.input?.files||[])for(const role of ['parent','child','meta']){const s=f.sources[role],text=sourceText(s);collect(role==='meta'?JSON.parse(text):F.parse(text));}
 function string(v){if(identities.has(v))return identities.get(v);if(paths.has(v))return paths.get(v);let out=v;for(const [a,b]of [...paths,...identities].sort((a,b)=>b[0].length-a[0].length))out=out.split(a).join(b);return out;}
 function walk(v,k=''){if(Array.isArray(v))return v.map(x=>walk(x,k));if(v&&typeof v==='object'){
   if(v.bytes?.base64&&typeof v.path==='string'){const text=sourceText(v),rows=v.path.endsWith('.meta.json')?walk(JSON.parse(text)):F.parse(text).map(x=>walk(x)),body=v.path.endsWith('.meta.json')?JSON.stringify(rows):rows.map(JSON.stringify).join('\n')+'\n';return{path:path(v.path),bytes:{base64:Buffer.from(body).toString('base64'),size:Buffer.byteLength(body),sha256:hash(body)}};}
   return Object.fromEntries(Object.entries(v).map(([key,x])=>[k==='wireToolInputs'?id(key,'tool'):key,walk(x,key)]));}
  if(typeof v!=='string')return v;if(pathKeys.has(k))return path(v);if(['host','remote_host'].includes(k))return id(v,'host');if(idKeys.has(k))return id(v,/child|agent|from|senderTask/.test(k)?'agent':/tool/i.test(k)?'tool':/task_id/.test(k)?'task':'id');return string(v);
 }
 const out=walk(c);for(const row of out.observations)if(row.observation.input)row.observation.source_tuple=qualify(row.observation.input);
 // Other observations refer to the same source diagnostic, never copied authority.
 const tuples=new Map(out.observations.filter(r=>r.observation.input).map(r=>[r.observation.refresh_id,r.observation.source_tuple]));for(const row of out.observations)if(row.observation.source_tuple)row.observation.source_tuple=copy(tuples.get(row.observation.refresh_id));
 return validateCapture(out);
}
module.exports.capturedPolicy=capturedPolicy;module.exports.structuralWatch=structuralWatch;module.exports.capture=capture;module.exports.validateCapture=validateCapture;module.exports.makePrivacyMapper=makePrivacyMapper;module.exports.sanitizeCapture=sanitizeCapture;
