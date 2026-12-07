'use strict';

// Pure source-shape qualifier. Context and hooks must be derived by the owned
// source factory;
// A return value never grants lifecycle or owner authority.
// Native/API capture parity remains separate evidence, not a second synthetic log.
const CONTRACT='sdk302-local-plugin-background-settlement-v1',HUMAN_CONTRACT='sdk302-local-plugin-background-settlement-human-handback-v2',HUMAN_POLICY='sdk302-human-query-handback-v2',PEER_POLICY='sdk302-peer-query-handback-v1',HANDBACK_ONLY_POLICY='sdk302-peer-query-handback-only-v3',HANDBACK_ONLY_CONTRACT='sdk302-local-plugin-background-settlement-peer-handback-only-v3';
const HANDBACK_REMINDER="<system-reminder>\nYour final report is delivered through SubagentHandback: when your work is complete, call SubagentHandback({message: <your full report>}). The call ends your run, so make it your last step. Only a SubagentHandback call reaches your caller as your result; plain text you write at the end is not delivered. Do not also send the report with SendMessage: your caller would get it twice.\n</system-reminder>";
const A=require('assert/strict'),c=require('crypto'),eq=require('util').isDeepStrictEqual,H=b=>c.createHash('sha256').update(b).digest('hex'),blocks=r=>Array.isArray(r.message?.content)?r.message.content:[],at=r=>Date.parse(r.timestamp),one=x=>{A.equal(x.length,1);
return x[0]};
// Locality checks apply only to the separately versioned Handback-only cohort.
// Inspect these execution carriers, never opaque report/input/schema contents.
const routeGroups={host:['host','hostid','hostname','remotehost','remotehostid','sourcehost','sourcehostid','executionhost','executionhostid','originhost','originhostid','sshtarget','sshhost'],route:['source','executionsource','originsource','executionmode','executionkind','executionroute','route'],surface:['surface','nativesurface','platform','bankprovider'],provider:['provider','providerkind'],entrypoint:['entrypoint'],version:['version','sdkversion','nativeversion','cliversion','claudecodeversion'],remote:['remote','isremote']};
const routeGroup=new Map(Object.entries(routeGroups).flatMap(([g,keys])=>keys.map(key=>[key,g])));
const routeKind=key=>routeGroup.get(key.toLowerCase().replace(/[_-]/g,''));
function hookRouteHeaders(value){const out={};for(const[key,d]of Object.entries(Object.getOwnPropertyDescriptors(value))){if(!routeKind(key))continue;A(Object.hasOwn(d,'value'),'Handback envelope route data');out[key]=d.value;}return out;}
function localHandbackHeader(value){A(value&&typeof value==='object'&&!Array.isArray(value),'Handback execution carrier');for(const[key,d]of Object.entries(Object.getOwnPropertyDescriptors(value))){const n=key.toLowerCase().replace(/[_-]/g,''),g=routeKind(key);if(!g)continue;A(Object.hasOwn(d,'value'),'Handback route data');const v=d.value,empty=v===null||v==='';A(g==='host'?empty:g==='route'?(empty||v==='local'):g==='surface'?(n==='nativesurface'?v==='claude-vscode':['plugin','vscode','claude-code-plugin','claude-vscode'].includes(v)):g==='provider'?v==='claude':g==='entrypoint'?v==='claude-vscode':g==='version'?v==='2.1.302':g==='remote'?v===false:false,'local Handback execution header '+key);}}
function qualify(x){A(x&&typeof x==='object'&&!require('util').types.isProxy(x),'inert policy owner');const policy=Object.getOwnPropertyDescriptor(x,'settlement_policy');A(!policy||Object.hasOwn(policy,'value')&&policy.enumerable&&[HUMAN_POLICY,HANDBACK_ONLY_POLICY].includes(policy.value),'closed handback policy');const humanHandback=policy?.value===HUMAN_POLICY,handbackOnly=policy?.value===HANDBACK_ONLY_POLICY;const {context:k,root,child,meta,hooks,hookSource,asOf,nowMs}=x;
A.equal(k.version,'2.1.302');
A.equal(k.entrypoint,'claude-vscode');
A.equal(k.surface,'plugin');
A.equal(k.source,'local');
A(!k.host);
A.equal(hookSource,'authenticated-api-hook-log-v1');
A(Number.isSafeInteger(asOf)&&Number.isSafeInteger(nowMs)&&nowMs>=asOf&&nowMs-asOf<5000);
A(Array.isArray(hooks)&&hooks.length<=2048);
for(const e of hooks)A(e&&Number.isSafeInteger(e.at_ms)&&e.body&&typeof e.body==='object');
for(const s of [root,child,meta]){A(s&&typeof s.text==='string'&&Buffer.byteLength(s.text)<=4*1024*1024);
A(Number.isSafeInteger(s.at_ms));
A.equal(H(s.text),s.sha256);
A(s.at_ms<=asOf&&asOf-s.at_ms<5000)}A.equal(root.path,k.rootPath);
const parse=s=>{A(s.endsWith('\n'));
return s.trim().split('\n').map(JSON.parse)},rr=parse(root.text),cr=parse(child.text),mt=JSON.parse(meta.text);
A(root.at_ms<=child.at_ms&&child.at_ms<=meta.at_ms);
for(const r of [...rr,...cr])if(r.timestamp)A(Number.isFinite(at(r))&&at(r)>0&&at(r)<=asOf);
for(const r of [...rr,...cr].filter(r=>['user','assistant'].includes(r.type)))A(Number.isFinite(at(r))&&at(r)>0&&at(r)<=asOf&&!r.host&&!r.remote_host);
for(const [rs,id]of [[rr,null],[cr,mt.agentId]]){for(const r of rs.filter(r=>r.type==='assistant'||r.type==='user')){A.equal(r.sessionId,k.sessionId);
A.equal(r.cwd,k.workspace);
A.equal(r.version,k.version);
A.equal(r.entrypoint,k.entrypoint);
A.equal(r.message?.role,r.type);
if(rs===rr){A.equal(r.isSidechain,false);
for(const alias of ['agentId','agent_id','agentType','agent_type'])A(!Object.hasOwn(r,alias))}}}
const human=one(rr.filter(r=>r.type==='user'&&r.origin?.kind==='human'));
A.equal(human.uuid,k.humanUuid);
A.equal(human.promptId,k.humanQuery);
A.equal(human.parentUuid,null);
A.deepEqual(human.origin,{kind:'human'});
const calls=rr.flatMap(r=>blocks(r).filter(t=>t.type==='tool_use').map(t=>({r,t})));
A.equal(calls.length,1);
const call=calls[0];
A.equal(call.t.name,'Agent');
A.equal(call.t.caller?.type,'direct');
A.deepEqual(Object.keys(call.t.input).sort(),['description','prompt','run_in_background','subagent_type']);
A.equal(call.t.input.run_in_background,'true');
A(typeof call.t.input.prompt==='string'&&call.t.input.prompt.length>0&&call.t.input.prompt.length<=65536&&typeof call.t.input.description==='string'&&call.t.input.description.length>0);
A.equal(call.t.input.subagent_type,'general-purpose');
const ar=one(rr.filter(r=>blocks(r).some(t=>t.type==='tool_result'&&t.tool_use_id===call.t.id)));
A.equal(ar.parentUuid,call.r.uuid);
A.equal(ar.sourceToolAssistantUUID,call.r.uuid);
A.equal(ar.promptId,human.promptId);
const v=ar.toolUseResult;
// Success predicates are facts of the exact launch, never inferred from status
// text or from a different valid copy of the same hook ID.
const success=x=>{A(x&&typeof x==='object');for(const k of ['is_error','isApiErrorMessage','interrupted'])if(Object.hasOwn(x,k))A.equal(x[k],false);if(Object.hasOwn(x,'error'))A([false,null,''].includes(x.error));};
A.equal(blocks(ar).length,1);const launchBlock=blocks(ar)[0];A(launchBlock.type==='tool_result'&&launchBlock.tool_use_id===call.t.id);
for(const x of [call.r,call.t,ar,ar.message,launchBlock,v])success(x);
A(v.isAsync===true&&v.status==='async_launched'&&v.agentId);
A.equal(v.prompt,call.t.input.prompt);
A.equal(v.description,call.t.input.description);
const id=v.agentId;
A.deepEqual(mt,{agentType:'general-purpose',launchedWithDefaults:true,description:call.t.input.description,toolUseId:call.t.id,spawnDepth:1,requestShape:'background',requestNonInteractive:true,finished:true});
const childBase=k.rootPath.slice(0,-6)+'/subagents/agent-'+id;
A.equal(child.path,childBase+'.jsonl');
A.equal(meta.path,childBase+'.meta.json');
for(const r of cr.filter(r=>r.type==='assistant'||r.type==='user')){A.equal(r.agentId,id);
A.equal(r.isSidechain,true);
A(!r.host&&!r.remote_host)}
const cu=one(cr.filter(r=>r.type==='user'&&r.parentUuid===null));
A.equal(cu.promptId,human.promptId);
A.equal(cu.message.content,call.t.input.prompt);
A(at(cu)>=at(call.r));
function ancestry(r,rs,target){const m=new Map(rs.filter(r=>r.uuid).map(r=>[r.uuid,r]));
A.equal(m.size,rs.filter(r=>r.uuid).length);
const seen=new Set();
while(r.parentUuid!==target){A(r.parentUuid&&!seen.has(r.parentUuid));
seen.add(r.parentUuid);
r=m.get(r.parentUuid);
A(r)}return true}ancestry(call.r,rr,human.uuid);

const peer=one(rr.filter(r=>r.type==='user'&&r.origin?.kind==='peer'));
A(peer.origin.handback===true&&peer.origin.from===id&&peer.origin.senderTaskId===id&&peer.origin.name==='general-purpose');
A(peer.promptId!==human.promptId);
ancestry(peer,rr,human.uuid);
if(handbackOnly)for(const r of [...rr,...cr].filter(r=>['user','assistant'].includes(r.type))){localHandbackHeader(r);localHandbackHeader(r.message);for(const block of blocks(r))localHandbackHeader(block);}
const childCalls=cr.flatMap(r=>blocks(r).filter(t=>t.type==='tool_use').map(t=>({r,t})));
A.equal(childCalls.length,handbackOnly?1:2);
const bash=handbackOnly?null:one(childCalls.filter(t=>t.t.name==='Bash')),hand=one(childCalls.filter(t=>t.t.name==='SubagentHandback'));
if(handbackOnly){A.deepEqual(Object.keys(hand.t.input),['message']);A(typeof hand.t.input.message==='string'&&hand.t.input.message.length>0&&hand.t.input.message.length<=65536);A.deepEqual(hand.t.caller,{type:'direct'});A(at(cu)<=at(hand.r));}
if(bash){
A(Object.keys(bash.t.input).every(k=>['command','timeout','run_in_background','description'].includes(k)));
A(typeof bash.t.input.command==='string'&&bash.t.input.command&&Number.isSafeInteger(bash.t.input.timeout)&&bash.t.input.timeout>0&&bash.t.input.timeout<=45000);
A(!Object.hasOwn(bash.t.input,'description')||typeof bash.t.input.description==='string');
A(bash.t.input.run_in_background===false&&!bash.t.input.dangerouslyDisableSandbox);}
const br=bash?one(cr.filter(r=>blocks(r).some(t=>t.type==='tool_result'&&t.tool_use_id===bash.t.id))):null,hr=one(cr.filter(r=>blocks(r).some(t=>t.type==='tool_result'&&t.tool_use_id===hand.t.id)));
for(const [r,t]of [...(bash?[[br,bash]]:[]),[hr,hand]]){A.equal(r.parentUuid,t.r.uuid);
A.equal(r.sourceToolAssistantUUID,t.r.uuid);
A(!blocks(r).find(b=>b.type==='tool_result').is_error);
A(at(r)>=at(t.r));
ancestry(t.r,cr,cu.uuid)}A.equal(hr.toolEndsTurn,true);
A.equal(hr.promptId,humanHandback?human.promptId:peer.promptId);
// The handback ends this child's execution. Later requests or execution are
// renewed work even before another native hook reaches the server.
for(const r of cr.filter(r=>['user','assistant','api-request'].includes(r.type)))A(at(r)<=at(hr));
const handResult=JSON.parse(one(blocks(hr).find(b=>b.type==='tool_result').content).text);
A.deepEqual(handResult,{success:true,message:'Report delivered to your caller.'});
A.equal(hand.t.input.message,peer.origin.handbackReportText);
A((!br||at(br)<at(hand.r))&&at(hand.r)<=at(peer)&&at(hr)<=asOf);
if(handbackOnly){const reminder=one(cr.filter(r=>r.type==='user'&&r!==cu&&r!==hr));A.equal(reminder.isMeta,true);A.equal(reminder.promptId,human.promptId);A.equal(reminder.message.content,HANDBACK_REMINDER);A(!Object.hasOwn(reminder,'origin')&&!Object.hasOwn(reminder,'toolUseResult')&&!Object.hasOwn(reminder,'toolEndsTurn'));ancestry(reminder,cr,cu.uuid);ancestry(hand.r,cr,reminder.uuid);A(at(cu)<=at(reminder)&&at(reminder)<=at(hand.r));A.equal(blocks(hr).length,1);for(const r of [...rr,...cr].filter(r=>['user','assistant'].includes(r.type))){success(r);success(r.message);for(const b of blocks(r))success(b);}for(const [r,t]of [[hr,hand]]){A.equal(blocks(r)[0].type,'tool_result');A.equal(blocks(r)[0].tool_use_id,t.t.id);}}

const peerPrompt='<agent-message from="'+id+'">\n'+peer.origin.body+'\n</agent-message>';
A.equal(peer.origin.body.split('\n').at(-1),'  '+hand.t.input.message);
A(peer.message.content.includes(peerPrompt));
function pair(name,pred){const ss=[hooks].map(h=>h.filter(e=>e.body?.hook_event_name===name&&pred(e.body)&&e.at_ms<=asOf));
A(ss.every(s=>s.length));
const b=ss[0][0].body;
for(const e of ss.flat()){A(eq(e.body,b));
A.equal(b.session_id,k.sessionId);
A.equal(b.transcript_path,k.rootPath);
A.equal(b.cwd,k.workspace)}return ss.flat()}const hu=pair('UserPromptSubmit',b=>b.prompt_id===human.promptId&&!b.agent_id);
for(const e of hu){A(typeof e.body.scratchpad_dir==='string'&&e.body.scratchpad_dir.endsWith('/'+k.sessionId+'/scratchpad'));
A.equal(v.outputFile,e.body.scratchpad_dir.slice(0,-11)+'/tasks/'+id+'.output')}pair('PreToolUse',b=>b.prompt_id===human.promptId&&b.tool_use_id===call.t.id&&b.tool_name==='Agent'&&eq(b.tool_input,{description:call.t.input.description,prompt:call.t.input.prompt,subagent_type:'general-purpose'}));
pair('PostToolUse',b=>b.prompt_id===human.promptId&&b.tool_use_id===call.t.id&&b.tool_name==='Agent'&&eq(b.tool_input,{description:call.t.input.description,prompt:call.t.input.prompt,subagent_type:'general-purpose'})&&eq(b.tool_response,v));
for(const e of hooks.filter(e=>['PreToolUse','PostToolUse'].includes(e.body?.hook_event_name)&&e.body.tool_use_id===call.t.id)){const b=e.body;success(b);A.equal(b.tool_name,'Agent');A.equal(b.prompt_id,human.promptId);A(!b.agent_id);A.equal(b.session_id,k.sessionId);A.equal(b.transcript_path,k.rootPath);A.equal(b.cwd,k.workspace);A.deepEqual(b.tool_input,{description:call.t.input.description,prompt:call.t.input.prompt,subagent_type:'general-purpose'});if(b.hook_event_name==='PostToolUse'){success(b.tool_response);A.deepEqual(b.tool_response,v);}}
pair('SubagentStart',b=>b.agent_id===id&&b.agent_type==='general-purpose');
if(bash)pair('PostToolUse',b=>b.agent_id===id&&b.prompt_id===human.promptId&&b.tool_use_id===bash.t.id&&!b.tool_response?.interrupted);
pair('PreToolUse',b=>b.agent_id===id&&b.prompt_id===human.promptId&&b.tool_use_id===hand.t.id&&eq(b.tool_input,hand.t.input));
pair('PostToolUse',b=>b.agent_id===id&&b.prompt_id===human.promptId&&b.tool_use_id===hand.t.id&&eq(b.tool_response,handResult));
pair('UserPromptSubmit',b=>b.prompt_id===peer.promptId&&b.prompt===peerPrompt&&!b.agent_id);
pair('SubagentStop',b=>b.agent_id===id&&b.prompt_id===peer.promptId&&b.agent_transcript_path===child.path);

const final=one(rr.filter(r=>r.type==='assistant'&&r.parentUuid===peer.uuid&&!blocks(r).some(t=>t.type==='tool_use')));
ancestry(final,rr,peer.uuid);
const finalText=blocks(final).filter(t=>t.type==='text').map(t=>t.text).join('\n');
A(finalText);
A(at(final)>=at(hr));
const stop=pair('Stop',b=>b.prompt_id===peer.promptId&&!b.agent_id&&b.last_assistant_message===finalText&&b.stop_hook_active===false);
A(stop.every(x=>x.at_ms>=at(final)));
for(const e of stop){A.equal(e.body.background_tasks?.length,1);
const b=e.body.background_tasks[0];
A(b.id===id&&b.type==='subagent'&&b.status==='running');
A(!e.body.session_crons?.length)}const note=one(rr.filter(r=>r.type==='user'&&r.origin?.kind==='task-notification'));
for(const r of [...rr,...cr]){if(r.promptId)A([human.promptId,peer.promptId,note.promptId].includes(r.promptId));
if(r.session_id)A.equal(r.session_id,k.sessionId);
if(r.prompt_id&&r.promptId)A.equal(r.prompt_id,r.promptId);
if(r.agent_id&&r.agentId)A.equal(r.agent_id,r.agentId)}if(br)A.equal(br.promptId,human.promptId);
if(handbackOnly){const own=hooks.filter(e=>['PreToolUse','PostToolUse'].includes(e.body?.hook_event_name)&&e.body.tool_use_id===hand.t.id);for(const e of own){localHandbackHeader(e);localHandbackHeader(e.body);success(e.body);A.equal(e.body.tool_name,'SubagentHandback');A.equal(e.body.agent_id,id);A.equal(e.body.prompt_id,human.promptId);A.deepEqual(e.body.tool_input,hand.t.input);if(e.body.hook_event_name==='PostToolUse')A.deepEqual(e.body.tool_response,handResult);}A(own.every(e=>e.at_ms>=at(cu)&&e.at_ms<=asOf));}
A.equal(note.queueTranscriptOnly,true);
A.equal(note.origin.producer,'session-task');
A(note.origin.runId);
ancestry(note,rr,final.uuid);
A(at(note)>=Math.max(...stop.map(x=>x.at_ms))&&at(note)-at(final)<=5000);
const nt=note.message.content,notification=require('./claude_task_notification_envelope').sanitizeTaskNotificationEnvelope(nt,v=>v)?.notification;
A(notification&&notification.id===id&&notification.tool_use_id===call.t.id&&notification.status==='completed');
for(const [tag,value]of [['task-id',id],['tool-use-id',call.t.id],['output-file',v.outputFile],['status','completed']]){A.equal((nt.match(new RegExp('<'+tag+'>','g'))||[]).length,1);
A(nt.includes('<'+tag+'>'+value+'</'+tag+'>'))}A(note.promptId!==human.promptId&&note.promptId!==peer.promptId);
A.equal(rr.filter(r=>r.type==='user'&&r.origin?.kind).length,3);

// Closed actual root USER horizon: query membership cannot bless an unknown input.
const allowedUsers=new Set([human,ar,peer,note]);
A.equal(allowedUsers.size,4);
A(rr.filter(r=>r.type==='user').every(r=>allowedUsers.has(r)));
A.equal(blocks(ar).length,1);

// Exact observed three queue pairs: human, typed handback, transcript-only notification.
const qs=rr.filter(r=>r.type==='queue-operation');
A.equal(qs.length,6);
const expectedContents=[undefined,peerPrompt,nt],targets=[human,peer,note];
for(let i=0;
i<3;
i++){const en=qs[i*2],de=qs[i*2+1];
for(const z of [en,de]){A.equal(z.sessionId,k.sessionId);
A(Object.keys(z).every(key=>['type','operation','timestamp','sessionId','content'].includes(key)))}A.equal(en.operation,'enqueue');
A.equal(de.operation,'dequeue');
A.equal(en.content,expectedContents[i]);
A(!Object.hasOwn(de,'content'));
A(at(en)<=at(de)&&at(de)<=at(targets[i]));
if(i)A(at(en)>=at(targets[i-1]));
}
// Every own post-terminal hook must be the same terminal or the known child's Stop.
const stopAt=Math.min(...stop.map(e=>e.at_ms));
const allowedStops=pair('SubagentStop',b=>b.agent_id===id&&b.prompt_id===peer.promptId&&b.agent_transcript_path===child.path);
for(const e of hooks.filter(e=>e.at_ms>=stopAt&&e.at_ms<=asOf&&e.body?.session_id===k.sessionId)){A(stop.some(z=>eq(z.body,e.body))||allowedStops.some(z=>eq(z.body,e.body)));
}
A(!rr.some(r=>at(r)>at(note)&&(r.type==='user'||r.type==='assistant'||r.type==='api-request')));
const names=new Set(['PermissionRequest','ToolDecision']);
A(!hooks.some(e=>e.at_ms>=at(call.r)&&e.at_ms<=asOf&&names.has(e.body?.hook_event_name)));
return Object.freeze({kind:'PRIVATE_SOURCE_QUALIFIED_SDK302_BACKGROUND_SETTLEMENT_DIAGNOSTIC',version:1,source_contract:handbackOnly?HANDBACK_ONLY_CONTRACT:humanHandback?HUMAN_CONTRACT:CONTRACT,...(policy?{settlement_policy:policy.value}:{}),source_version:'2.1.302',session:k.sessionId,human_query:human.promptId,peer_query:peer.promptId,notification_query:note.promptId,child_id:id,parent_tool_id:call.t.id,handback_tool_id:hand.t.id,final_uuid:final.uuid,final_at_ms:at(final),notification_uuid:note.uuid,notification_at_ms:at(note),peer_origin:'autonomous_child_handback',source_hashes:Object.freeze([root.sha256,child.sha256,meta.sha256]),as_of_ms:asOf,no_lifecycle_authority:true})}module.exports={CONTRACT,HUMAN_CONTRACT,HUMAN_POLICY,PEER_POLICY,HANDBACK_ONLY_POLICY,HANDBACK_ONLY_CONTRACT,HANDBACK_REMINDER,hookRouteHeaders,qualify};

