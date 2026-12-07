'use strict';
// Local native CLI artifacts only. A constructor/DTO never grants acquisition authority.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),{execFile}=require('node:child_process'),{createHash,randomUUID}=require('node:crypto');
const {taskArtifactSummary}=require('./agy_native_todo');
const {agyStepOrderedRecords}=require('./agy_transcript_order');
const {agyWatchLinkEpoch}=require('./agy_background_tasks');
const {agyResultHeader}=require('./agy_result_header');
const {agyOwnTrajectoryMetaRow,AGY_CLI_TRAJECTORY_SOURCE}=require('./agy_trajectory_meta');
const SOURCE='agy-cli-native-task-artifact',MAX_FILE_BYTES=64*1024,MAX_STEPS=512,MAX_SOURCE_BYTES=16*1024*1024,LEASE_MS=10000;
// The longest one native read may take: the conversation DB query's own timeout (nativeRows). The todo scenario's grade
// derives its serving bound from it (lib/signal_session/todo_scenario_agy_cli.js).
const READ_TIMEOUT_MS=5000;
const UUID=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i,SHA=/^[a-f0-9]{64}$/,acquisitions=new WeakMap();
const hash=b=>createHash('sha256').update(b).digest('hex'),own=(o,k)=>Object.prototype.hasOwnProperty.call(o,k),object=x=>x&&typeof x==='object'&&!Array.isArray(x);
function freeze(x){if(x&&typeof x==='object'){Object.values(x).forEach(freeze);Object.freeze(x);}return x;}
// W78 (review R40 follow-up): a watch's binding is its value without Orchestra's own per-tick bookkeeping. The watch
// poller stamps last_seen_at on every AGY watch each tick (lib/watch_tracker.js shouldCompleteIdeAgentWatch), so a
// whole-value pin of the watch invalidated every TODO lease and reset the adapter about every 2 s: the TODO dropped
// for a poll at each tick. Any other change to the watch (a relink, linked_at, opt-out, a gate) still changes it.
// 2026-11-24: nor by a re-arm of the same watch (Done -> Working, a gate resume, lib/watch_tracker.js resumeWatchTracking):
// it rewrites only the fields below and moves linked_at, which the binding keys on the link epoch instead
// (lib/agy_background_tasks.js agyWatchLinkEpoch). The checklist blanked from each re-arm until the next read. A new
// link (a fresh watch) still has its own epoch, and every identity field (the conversation, host, source, opt-out,
// cancel) still changes the binding.
const REARM_BOOKKEEPING=['last_seen_at','last_error','completion_hint_at','clear_gate','clear_reason','clear_signal_at','clear_event_name',
 'clear_tool_use_id','clear_session_id','clear_cancelled_at','ask_question_hint','ask_question_hint_at','hook_completion_hint',
 'hook_completion_hint_at','agy_done_basis','agy_first_linked_at','hook_hint_floor_at'];
function watchBinding(w){if(!w||typeof w!=='object'||Array.isArray(w))return w;const rest={...w};for(const k of REARM_BOOKKEEPING)delete rest[k];
 if(rest.clear_cancelled===false)delete rest.clear_cancelled; // a re-arm writes false where a fresh watch has none
 if(Object.hasOwn(rest,'linked_at'))rest.linked_at=agyWatchLinkEpoch(w);return rest;}
function pin(x){let count=0,seen=new Set();function v(x,d){if(x===undefined)return ['undefined'];if(x===null||typeof x==='string'||typeof x==='boolean')return x;if(typeof x==='number'&&Number.isFinite(x))return x;if(!x||typeof x!=='object'||d>12||seen.has(x)||++count>10000||![Object.prototype,Array.prototype,null].includes(Object.getPrototypeOf(x)))throw Error('data');seen.add(x);const k=Object.getOwnPropertyNames(x).sort();if(k.length>2000)throw Error('bound');const r=k.map(k=>{const p=Object.getOwnPropertyDescriptor(x,k);if(!own(p,'value'))throw Error('accessor');return[k,v(p.value,d+1)];});seen.delete(x);return r;}const s=JSON.stringify(v(x,0));if(Buffer.byteLength(s)>MAX_SOURCE_BYTES)throw Error('size');return hash(s);}
function time(s){if(typeof s!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(s))throw Error('clock');const t=Date.parse(s);if(!Number.isSafeInteger(t)||new Date(t).toISOString().slice(0,19)!==s.slice(0,19))throw Error('clock');return t;}
// Bounded protobuf wire reader for the observed native CortexStep ABI; no fuzzy byte/string scan.
function fields(b){if(!Buffer.isBuffer(b)||b.length>MAX_SOURCE_BYTES)throw Error('proto');let i=0,n=0,out=[];const varint=()=>{let v=0,s=0;for(let j=0;j<8;j++){if(i>=b.length)throw Error('partial');const x=b[i++];v+=(x&127)*2**s;if(!Number.isSafeInteger(v))throw Error('integer');if(!(x&128))return v;s+=7;}throw Error('varint');};while(i<b.length){if(++n>10000)throw Error('bound');const t=varint(),f=Math.floor(t/8),w=t%8;let v;if(!f)throw Error('field');if(w===0)v=varint();else if(w===2){const len=varint();if(i+len>b.length)throw Error('partial');v=b.subarray(i,i+len);i+=len;}else if(w===1||w===5){const len=w===1?8:4;if(i+len>b.length)throw Error('partial');v=b.subarray(i,i+len);i+=len;}else throw Error('wire');out.push({f,w,v});}return out;}
function one(b,f,w,optional=false){const a=fields(b).filter(x=>x.f===f);if(!a.length&&optional)return undefined;if(a.length!==1||a[0].w!==w)throw Error('duplicate-field');return a[0].v;}
const utf=b=>new TextDecoder('utf-8',{fatal:true}).decode(b),str=(b,f,optional=false)=>{const v=one(b,f,2,optional);return v===undefined?undefined:utf(v);},num=(b,f,optional=false)=>one(b,f,0,optional);
function date(b){const seconds=num(b,1),nanos=num(b,2,true)||0;if(!Number.isSafeInteger(seconds)||nanos>=1e9)throw Error('timestamp');const n=seconds*1000+Math.floor(nanos/1e6);if(!Number.isSafeInteger(n))throw Error('timestamp');return n;}
function origin(m,cid,tid,index){const o=one(m,20,2);if(str(o,1)!==tid||str(o,4)!==cid||(num(o,2,true)||0)!==index)throw Error('origin');return num(o,3,true)||0;}
const actors=['session_id','sessionId','sessionID','conversation_id','conversationId','conversationID','conversationUuid','conversationUUID','conversation_uuid','native_session_id','nativeSessionId','nativeSessionID','frontend_session_id','frontendSessionId','frontendSessionID','cascadeId','cascade_id'];
const queries=['query_id','queryId','queryID','queryUUID','query_uuid','native_query_id','nativeQueryId','nativeQueryID','native_query_uuid','nativeQueryUuid','native_turn_id','nativeTurnId','nativeTurnID','request_id','requestId','requestID','executionId','executionID','execution_id','generation_id','generationId','generationID'];
const children=['agent_id','agentId','agentID','agentUUID','agent_uuid','child_id','childId','childID','subagent_id','subagentId','subagentID','native_agent_id','nativeAgentId','nativeAgentID','native_child_id','nativeChildId','nativeChildID','native_subagent_id','nativeSubagentId','nativeSubagentID','native_task_id','nativeTaskId','nativeTaskID','task_id','taskId','taskID','worker_id','workerId','workerID','parent_id','parentId','parentID','parent_session_id','parentSessionId','parentSessionID','parent_conversation_id','parentConversationId','parentConversationID','parentConversationUUID','parent_tool_use_id','parentToolUseId','parentToolUseID','root_parent_id','rootParentId','rootParentID','root_parent_session_id','rootParentSessionId','rootParentSessionID','root_parent_conversation_id','rootParentConversationId','rootParentConversationID','parent_request_id','parentRequestId','root_parent_request_id','rootParentRequestId','parent_generation_id','parentGenerationId','parent_query_id','parentQueryId','root_parent_tool_use_id','rootParentToolUseId','rootParentToolUseID'];
const hosts=['host','hostname','remote_host','remoteHost','source_host','sourceHost','execution_host','executionHost','origin_host','originHost'];
const sources=['source','execution_source','executionSource','execution_mode','executionMode'];
const sourceKinds=['source_kind','sourceKind','event_source_kind','eventSourceKind'];
const providers=['provider','provider_kind','providerKind'];
const frontends=['surface','frontend','agy_agent_kind'];
const transcripts=['transcript_path','transcriptPath','transcript_full_path','transcriptFullPath'];
const artifacts=['artifactDirectoryPath','artifact_directory_path'];
const pluralActors=['session_ids','sessionIds','sessionIDs','conversation_ids','conversationIds','conversationIDs','native_session_ids','nativeSessionIds','frontend_session_ids','frontendSessionIds'];
const pluralChildren=['agent_ids','agentIds','agentIDs','child_ids','childIds','childIDs','subagent_ids','subagentIds','subagentIDs','native_agent_ids','nativeAgentIds','worker_ids','workerIds'];
const invalidFlags=['isReplay','is_replay','replay','invalid_attribution','invalidAttribution','clear_cancelled','isSidechain','isSideChain','is_sidechain','is_subagent','isSubagent','is_parallel_worker','isParallelWorker'];
const toolAliases=['tool_call_id','toolCallId','toolCallID','tool_use_id','toolUseId','toolUseID','native_tool_id','nativeToolId','nativeToolID'];
function aliases(o,cid,g,paths,depth=0,nativeRole=null,toolId=null){
 if(!object(o))throw Error('owner');let nodes=0;const seen=new Set();
 function arrayEvery(value,predicate){
  if(!Array.isArray(value)||value.length>2000)return false;
  for(let i=0;i<value.length;i++){const d=Object.getOwnPropertyDescriptor(value,String(i));if(!d||!own(d,'value')||!predicate(d.value))return false;}return true;
 }
 function walk(value,d){
  if(!value||typeof value!=='object'||d>8||++nodes>10000||seen.has(value))throw Error('owner');
  const proto=Object.getPrototypeOf(value);if(Array.isArray(value)?proto!==Array.prototype:proto!==Object.prototype&&proto!==null)throw Error('owner');
  const keys=Object.getOwnPropertyNames(value);if(keys.length>2000)throw Error('owner-bound');
  if(Array.isArray(value)&&(!arrayEvery(value,()=>true)||keys.length!==value.length+1))throw Error('owner-array');
  seen.add(value);
  for(const k of keys){const descriptor=Object.getOwnPropertyDescriptor(value,k);if(!own(descriptor,'value'))throw Error('accessor');const v=descriptor.value;
   if(actors.includes(k)&&v!==cid)throw Error('actor');
   if(queries.includes(k)&&v!==g)throw Error('query');
   if(children.includes(k)&&v!==null&&v!=='')throw Error('child');
   if([...sources,...sourceKinds].includes(k)&&v!=='local'&&!(k==='source'&&d===0&&v===nativeRole))throw Error('source');
   if(hosts.includes(k)&&v!==null&&v!=='')throw Error('host');
   if(providers.includes(k)&&!['gemini','gemini_cli','agy-cli'].includes(v))throw Error('provider');
   if(toolAliases.includes(k)&&v!==toolId&&v!==null&&v!=='')throw Error('tool-alias');
   if(pluralActors.includes(k)&&(!arrayEvery(v,x=>x===cid)||!v.length))throw Error('plural-actor');
   if(pluralChildren.includes(k)&&!arrayEvery(v,x=>x===null||x===''))throw Error('plural-child');
   if(frontends.includes(k)&&!['cli','agy-cli'].includes(v))throw Error('frontend');
   if(invalidFlags.includes(k)&&v!==false)throw Error('replay');
   if(transcripts.includes(k)&&v!==paths.transcript&&v!==paths.transcript.replace(/transcript_full\.jsonl$/,'transcript.jsonl'))throw Error('path');
   if(artifacts.includes(k)&&v!==paths.brain)throw Error('path');
   if(v&&typeof v==='object')walk(v,d+1);
  }seen.delete(value);
 }
 walk(o,depth);
}
function pathIdentity(p){let part=path.parse(p).root;const out=[];for(const s of p.slice(part.length).split(path.sep)){part=path.join(part,s);const a=fs.lstatSync(part);if(a.isSymbolicLink())throw Error('symlink');out.push([a.dev,a.ino,a.mode]);}return JSON.stringify(out);}
function stable(p,max,optional=false){try{const tree=pathIdentity(p);const st=fs.lstatSync(p,{bigint:true});if(!st.isFile()||st.size>BigInt(max))throw Error('file');const fd=fs.openSync(p,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);try{const bytes=fs.readFileSync(fd);const signature=s=>[s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs,s.mode].map(String).join(':');const sig=signature(st);if(signature(fs.fstatSync(fd,{bigint:true}))!==sig||signature(fs.lstatSync(p,{bigint:true}))!==sig||bytes.length!==Number(st.size))throw Error('CAS');return{path:p,bytes,mtime:Number(st.mtimeNs)/1e6,current:()=>{try{return pathIdentity(p)===tree&&signature(fs.lstatSync(p,{bigint:true}))===sig;}catch{return false;}}};}finally{fs.closeSync(fd);}}catch(e){if(optional&&e.code==='ENOENT'){const parent=pathIdentity(path.dirname(p));return{path:p,bytes:null,current:()=>{try{fs.lstatSync(p);return false;}catch(err){try{return err.code==='ENOENT'&&pathIdentity(path.dirname(p))===parent;}catch{return false;}}}};}throw e;}}
// The task.md writer per native ABI: write_to_file{TargetFile,CodeContent} (CLI 1.2.x) and write_file{Path,Content} (CLI 1.3.x).
const WRITERS=Object.freeze({__proto__:null,write_to_file:Object.freeze({file:'TargetFile',body:'CodeContent'}),write_file:Object.freeze({file:'Path',body:'Content'})});
// CLI 1.3.x ticks the checklist with edit_file{ArtifactMetadata,Path,Target,Replacement} (todo-quota-02 transcript, 3 ticks),
// or with bare edit_file{Path,Target,Replacement}: H26 cli-24 (2026-10-26, CLI 1.3.4) restated no ArtifactMetadata on its
// three ticks. The query's own base write states UserFacing, and the native sidecar must still say userFacing; an edit that
// does state ArtifactMetadata must state UserFacing true.
// the edit is replayed onto the current query's own base write. A read_file of task.md does not change it; any other
// tool naming task.md refuses the projection. Each edit's native result must state exactly one replacement on task.md
// starting at the replayed line: DB payload 140.2.1, the same field that holds write_file's "Created file." in
// todo-quota-01, and the transcript line after its Created At/Completed At header pairs (resultBody below).
const EDIT_KEYS=Object.freeze(['ArtifactMetadata','Path','Replacement','Target']),EDIT_REQUIRED=Object.freeze(['Path','Replacement','Target']),PATH_READERS=Object.freeze(['read_file']);
const EDIT_RESULT=/^Made (\d+) replacements? in (.+) starting at line (\d+) \(\+(\d+)\/-(\d+) lines\)\.$/;
function occurrences(text,target){let n=0;for(let at=text.indexOf(target);at>=0;at=text.indexOf(target,at+1))n++;return n;}
// The transcript line of a completed result opens with its "Created At:" / "Completed At:" pair: once on AGY CLI 1.3.x
// (and the app), twice on CLI 1.5.14 (live agy-cli captures, 2026-11-24: 94 of 94 completed GENERIC rows; the second
// pair repeats or narrows the first), decided from the record by the one shared rule (lib/agy_result_header.js
// agyResultHeader, as the child receipt and the answer-row readers). This reader also requires each pair dated with its
// completion at or after its creation (one pair included), and refuses a header line anywhere in the text after the
// pairs (it could relay another step's result). Returns the text after the pairs, or null.
function resultBody(content){
 const h=agyResultHeader(content);if(!h)return null;
 if(h.pairs.some(p=>!Number.isFinite(p.created_ms)||!Number.isFinite(p.completed_ms)||p.completed_ms<p.created_ms))return null;
 const body=content.slice(h.length);return body.split('\n').some(line=>/^(?:Created|Completed) At:/.test(line))?null:body;
}
// The DB result text itself: the bare result line on 1.3.x (todo-quota-01/02, H26). On CLI 1.5.14 (agy todo run-01,
// 2026-11-24, three of three edits and every other result of the run) it opens with the tool's own header pair, and the
// transcript line is an outer pair followed by exactly that DB text: the "doubled" header is the outer pair plus the DB's.
// So a DB text with a header must hold exactly one pair, dated, its completion at or after its creation, and the
// transcript must be one outer pair followed by exactly the DB text; the result line is then the text after the DB pair.
function dbResultLine(text,content){const h=agyResultHeader(text);if(!h)return text;const p=h.pairs;
 if(p.length!==1||!Number.isFinite(p[0].created_ms)||!Number.isFinite(p[0].completed_ms)||p[0].completed_ms<p[0].created_ms)return null;
 const outer=agyResultHeader(content);if(!outer||outer.pairs.length!==2||content.length<=text.length||!content.endsWith(text)||content.length-text.length!==outer.length-h.length)return null;
 return text.slice(h.length);}
function editResult(e,artifact){const results=fields(one(e.b,140,2)).filter(x=>x.f===2);if(results.length!==1)throw Error('edit-result');const stored=str(results[0].v,1),text=dbResultLine(stored,e.t.content),shown=resultBody(e.t.content);const m=text===null?null:EDIT_RESULT.exec(text);if(shown!==text||!m||m[1]!=='1'||m[2]!==artifact)throw Error('edit-result');return{line:Number(m[3]),added:Number(m[4]),removed:Number(m[5])};}
function toolCall(b){const id=str(b,1),name=str(b,2),args=JSON.parse(str(b,3));pin(args);if(typeof id!=='string'||!id||id.length>200||typeof name!=='string'||!object(args))throw Error('tool');return{id,name,args};}
// CLI 1.5.14 batches tool calls in one model turn (agy todo run-01, 2026-11-24): write_file(task.md) + run_command, then
// write_file(another file) + edit_file(task.md) + run_command per tick. Until then the reader took a task.md writer only as
// the lone call of its planner step, which bound it to the effect step right after the planner (idx+1). Run-01's records
// lay a batched turn out exactly: one GENERIC effect step per call, directly after the planner and in call order, each
// carrying exactly its own call (metadata field 4), created together when the planner finishes and run one after another
// (each effect's status history enters RUNNING only after the previous one is DONE). So the writer of a batched turn is
// bound to its own effect at idx+1+j, as before, once every call of the turn is shown to have its effect in that order.
// Kept, restated for the batch: at most one call of the turn writes task.md (no record shows two, so two refuse; the
// records would give a call order if one ever does); every other call of the turn names neither task.md nor its sidecar
// in any argument, at any depth (an absolute path or the bare file name), except a read_file of task.md itself. Limit:
// a shell command can change task.md without naming it (a glob, a variable, a script); no call record shows that. The
// end checks still hold for that case: the replay must equal task.md's bytes and each edit's own result must state its
// one replacement at the replayed line.
const TASK_FILE_NAME=/(?<![A-Za-z0-9_.-])task\.md(?![A-Za-z0-9_-])/;
function namesArtifact(v,paths){if(typeof v==='string')return v.includes(paths.artifact)||TASK_FILE_NAME.test(v);if(v&&typeof v==='object')return Object.values(v).some(x=>namesArtifact(x,paths));return false;}
function isChecklistWriter(call, paths){
 const writer=WRITERS[call.name];
 return (!!writer||call.name==='edit_file')&&call.args[writer?writer.file:'Path']===paths.artifact;
}
function batchedWriterTurn(s,parsed,decoded,query){
 for(let k=0;k<parsed.length;k++){const x=decoded[s.r.idx+1+k];if(!x||x.r.step_type!==132||x.g!==query||x.inv!==s.inv||pin(toolCall(one(x.m,4,2)))!==pin(parsed[k]))throw Error('batch-effects');}
}
// The conversation's own trajectory_meta row is the CLI's (type 4, source 17); a native hub's placeholder row (type 0,
// source 0) beside it is ignored, and two own rows, none, or another cascade's row refuse (lib/agy_trajectory_meta.js).
function nativeQuery(rows,transcript,cid,paths,now,{ allowInFlight = false } = {}){
 const metas=rows.meta,steps=rows.steps,mine=agyOwnTrajectoryMetaRow(metas,{conversationId:cid,sources:[AGY_CLI_TRAJECTORY_SOURCE]}).row;if(!mine||!UUID.test(mine.trajectory_id)||mine.trajectory_type!==4||!Array.isArray(steps)||!steps.length||steps.length>MAX_STEPS||rows.parents!==0)throw Error('native-CLI');
 const tid=mine.trajectory_id,lines=utf(transcript.bytes);if(!lines.endsWith('\n'))throw Error('partial-tail');const written=lines.split('\n').filter(Boolean).map(JSON.parse);if(written.length>steps.length||!allowInFlight&&written.length!==steps.length)throw Error('partial-graph');
 // The DB rows fix native order; the transcript may write a tool step before its planner (lib/agy_transcript_order.js).
 const tr=agyStepOrderedRecords(written);if(!tr||tr.some(t=>t.step_index<0||t.step_index>=steps.length))throw Error('step-order');const decoded=[];
 const byIndex=new Map(tr.map(t=>[t.step_index,t]));
 // Before the latest native USER, any GENERIC (132) step may be settled in the DB (DONE 3 or CANCELED 6) while its
 // transcript line still says RUNNING. That is the CLI 1.3.x shape of a run_command handed to a background task
 // (todo-quota-01 steps 8/25/42/107 cancelled, 161 done), but the rule is by step type, not by tool. The current query
 // has the same shape: H26 cli-21 (2026-10-26) backgrounded a command and set a timer in the query that wrote and ticked
 // task.md, and both GENERIC steps ended DB 3 with RUNNING transcript lines. It is safe because projection takes no TODO
 // from such a step: a task.md writer or edit effect must itself be DB 3 and transcript DONE. Every other step type must be
 // DB 3 and transcript DONE in every query. A task_notification is a native SYSTEM_MESSAGE (101, CortexStep
 // source 5); it keeps every origin/query/alias check below.
 for(let i=0;i<steps.length;i++){
  const r=steps[i],t=byIndex.get(i);pin(t);
  const settled=r.status===3&&t?.status==='DONE'||r.step_type===132&&(r.status===3||r.status===6)&&t?.status==='RUNNING';
  // CLI 1.5.14's own status histories: planner 8 -> 3, effect 1 -> 2 -> 3, question effect 2 -> 9 -> 2.
  // A running effect can have no transcript line yet. Its native ownership and call are still checked below.
  const inFlight=allowInFlight&&(r.step_type===15&&r.status===8&&(!t||t.status==='RUNNING')
    ||r.step_type===132&&([1,2,9].includes(r.status)&&(!t||['RUNNING','DONE'].includes(t.status))
      ||r.status===3&&!t));
  if(r.idx!==i||r.has_subtrajectory!==0||r.step_format!==0||r.error_hex)throw Error('step-shape');
  if(!settled&&!inFlight)throw Error(t?'step':'partial-graph');
  const b=Buffer.from(r.payload_hex,'hex'),m=Buffer.from(r.metadata_hex,'hex');
  // Exact byte equality. pin() refuses more than 2000 own keys, and an n-byte array has n+1 (its indices and length),
  // so step metadata of 2000 bytes or more (1.3.x tool calls carry an opaque signature, about 1-11 KB) refused the
  // whole conversation.
  if(!b.length||!one(b,5,2).equals(m)||num(b,1)!==r.step_type||num(b,4)!==r.status)throw Error('DB-step');const inv=origin(m,cid,tid,i),g=str(m,12),at=date(one(m,1,2));if(num(m,3)!==({14:4,101:5}[r.step_type]||2))throw Error('native-source');if(!UUID.test(g)||at>now||t&&Math.abs(at-time(t.created_at))>=1000)throw Error('metadata');
  if(![14,15,101,132].includes(r.step_type)||t&&(t.type!==({14:'USER_INPUT',15:'PLANNER_RESPONSE',101:'SYSTEM_MESSAGE',132:'GENERIC'}[r.step_type])||t.source!==({14:'USER_EXPLICIT',101:'SYSTEM'}[r.step_type]||'MODEL')))throw Error('native-role');
  if(t)aliases(t,cid,g,paths,0,t.source);
  decoded.push({r,t,b,m,inv,g,at,inFlight});
 }
 const users=decoded.filter(s=>s.r.step_type===14);if(!users.length)throw Error('USER');const u=users.at(-1),query=u.g,prompt=str(one(u.b,19,2),2);if(u.t.type!=='USER_INPUT'||u.t.source!=='USER_EXPLICIT'||typeof u.t.content!=='string'||!u.t.content.includes(prompt)||!prompt)throw Error('current-query');
 const lastPlanner=decoded.findLast(s=>s.r.step_type===15);
 if(decoded.some(s=>s.inFlight&&(s.r.idx<=u.r.idx||s.g!==query
  ||s.r.step_type===15&&(s.r.idx!==steps.length-1||s.t?.tool_calls?.length)
  ||s.r.status===3&&s.inv!==lastPlanner?.inv)))throw Error('step');
 return{decoded,u,query,prompt,tid};
}
// CLI 1.5.14 run-03: the native PreInvocation cursor can precede a same-invocation SYSTEM_MESSAGE
// (payload 114). The planner follows it. An announced cursor can also sit just beyond the DB for
// several seconds. Only a subsequent invocation of the same verified USER may hold at that frontier.
function invocationAt(native,match){
 const ordinal=native.u.inv+match.hook_invocation_num;
 let cursor=match.hook_initial_num_steps;
 let step=native.decoded[cursor];
 if(cursor<=native.u.r.idx||match.hook_invocation_num<0)return null;
 if(step?.r.step_type===101&&step.g===native.query&&step.inv===ordinal&&one(step.b,114,2,true)?.length){
  step=native.decoded[++cursor];
 }
 if(step?.r.step_type===15&&step.g===native.query&&step.inv===ordinal)return{cursor,ordinal};
 const lastPlanner=native.decoded.findLast(s=>s.r.step_type===15&&s.g===native.query);
 if(match.hook_event_name==='PreInvocation'&&cursor===native.decoded.length
   &&lastPlanner&&!lastPlanner.inFlight&&lastPlanner.inv+1===ordinal&&match.hook_invocation_num>0){
  return{cursor,ordinal,pending:true};
 }
 return null;
}

// A proven pending writer may justify retaining a previously read checklist. It grants no new value.
class UnfinishedChecklist extends Error {
  constructor(latest) {
    super('step');
    this.step = latest.step;
    this.callId = latest.call_id;
    this.sha256 = hash(latest.content);
  }
}

// `trail` (optional, the todo scenario's native ground truth) collects the completed writer states.
function projection(rows,transcript,artifact,sidecar,expected,cid,paths,now,body,trail,frontier=null){
 pin(expected);if(!UUID.test(expected.native_query_id||'')||!Number.isSafeInteger(expected.native_user_step_index)||!SHA.test(expected.native_prompt_sha256||''))throw Error('expected-query');
 const {decoded,u,query,prompt,tid}=nativeQuery(rows,transcript,cid,paths,now,{allowInFlight:true});
 if(u.r.idx!==expected.native_user_step_index||hash(prompt)!==expected.native_prompt_sha256||expected.native_query_id!==query)throw Error('current-query');
 aliases(expected,cid,query,paths);
 if(expected.native_invocation_cursor!==undefined){
  const cur=expected.native_invocation_cursor,s=decoded[cur];
  if(!Number.isSafeInteger(cur)||cur<=u.r.idx)throw Error('invocation');
  if(frontier){if(cur!==frontier.cursor||expected.native_invocation_num!==frontier.ordinal||s)throw Error('invocation');}
  else if(!s||s.g!==query||s.inv!==expected.native_invocation_num||s.r.step_type!==15)throw Error('invocation');
 }else if(expected.native_invocation_num!==undefined)throw Error('invocation');
 let latest=null,pendingWriter=null;
 const ids=new Set(), checkedActiveEffects=new Set();
 for(const s of decoded.slice(u.r.idx+1)){
  if(s.g!==query)throw Error('query-growth');
  if(s.r.step_type!==15||s.inFlight)continue;
  const calls=fields(one(s.b,20,2)).filter(x=>x.f===7),stated=s.t.tool_calls===undefined?[]:s.t.tool_calls;
  if(!Array.isArray(stated)||stated.length!==calls.length)throw Error('calls');
  const parsed=calls.map(({v}, j)=>{
   const call=toolCall(v);
   if(ids.has(call.id))throw Error('duplicate-tool');
   ids.add(call.id);
   if(pin({name:call.name,args:call.args})!==pin(stated[j]))throw Error('native-args');
   aliases(call.args,cid,query,paths,0,null,call.id);
   return call;
  });
  const writers=parsed.filter(call=>isChecklistWriter(call,paths));
  if(writers.length>1)throw Error('writer-twice');
  for(let j=0;j<parsed.length;j++){
   const call=parsed[j],W=WRITERS[call.name],a=call.args,e=decoded[s.r.idx+1+j];
   if(e?.inFlight&&e.r.step_type===132){
    if(e.g!==query||e.inv!==s.inv||e.at<s.at||pin(toolCall(one(e.m,4,2)))!==pin(call))throw Error('native-effect');
    checkedActiveEffects.add(e);
   }
   if(!isChecklistWriter(call,paths)){
    const args=PATH_READERS.includes(call.name)&&a.Path===paths.artifact?{...a,Path:null}:a;
    if(namesArtifact(args,paths))throw Error(writers.length?'batch-names-artifact':'foreign-writer');
    continue;
   }
   if(parsed.length>1)batchedWriterTurn(s,parsed,decoded,query);
   const writerPending=e?.inFlight||e?.r.status===3&&e.t?.status==='RUNNING';
   if(!e||e.r.step_type!==132||e.g!==query||e.inv!==s.inv||e.at<s.at
      ||!writerPending&&(e.r.status!==3||e.t.status!=='DONE')
      ||(W||own(a,'ArtifactMetadata'))&&a.ArtifactMetadata?.UserFacing!==true||pendingWriter)throw Error('writer');
   if(pin(toolCall(one(e.m,4,2)))!==pin(call))throw Error('native-effect');
   const params={};
   for(const f of fields(one(e.b,140,2)).filter(x=>x.f===1)){
    const k=str(f.v,1),v=str(f.v,2);
    if(own(params,k))throw Error('duplicate-arg');
    params[k]=v;
   }
   if(Object.keys(params).length!==Object.keys(a).length)throw Error('effect-params');
   for(const[k,v]of Object.entries(a)){
    const value=typeof v==='string'?params[k]:JSON.parse(params[k]);
    if(pin(value)!==pin(v))throw Error('effect-value');
   }
   let content;
   if(W){
    const body=a[W.body];
    if(Object.values(WRITERS).some(o=>o!==W&&(own(a,o.file)||own(a,o.body)))||own(a,'Target')||own(a,'Replacement')||(W===WRITERS.write_to_file?a.Overwrite!==true:own(a,'Overwrite')&&a.Overwrite!==true)||typeof body!=='string')throw Error('writer');
    content=body;
   }else{
    const target=a.Target,replacement=a.Replacement;
    if(!latest)throw Error('edit-base');
    if(!EDIT_REQUIRED.every(k=>own(a,k))||Object.keys(a).some(k=>!EDIT_KEYS.includes(k))||typeof target!=='string'||!target||typeof replacement!=='string'||occurrences(latest.content,target)!==1)throw Error('edit');
    const at=latest.content.indexOf(target);
    content=latest.content.slice(0,at)+replacement+latest.content.slice(at+target.length);
    if(!writerPending){
     const result=editResult(e,paths.artifact);
     if(result.line!==latest.content.slice(0,at).split('\n').length||result.added!==replacement.split('\n').length||result.removed!==target.split('\n').length)throw Error('edit-result');
    }
   }
   if(Buffer.byteLength(content)>MAX_FILE_BYTES)throw Error('size');
   const summary=taskArtifactSummary(content);
   if(!summary?.total)throw Error('TODO');
   const metaStated=!!W||own(a,'ArtifactMetadata');
   const projected={...summary,content,call_id:call.id,step:e.r.idx,at:e.at,inv:s.inv,metaStated,metaAt:metaStated?e.at:latest.metaAt};
   if(writerPending)pendingWriter=projected;
   else{
    latest=projected;
    if(trail)trail.push(latest);
   }
  }
 }
 if(decoded.some(s=>s.inFlight&&s.r.step_type===132&&!checkedActiveEffects.has(s)))throw Error('native-effect');
 const bytes=utf(artifact.bytes);
 const fileState=[latest,pendingWriter].find(s=>s?.content===bytes);
 if(!fileState)throw Error('latest-writer');
 const md=JSON.parse(utf(sidecar.bytes));pin(md);aliases(md,cid,query,paths);const update=time(md.updatedAt);
 // A bare edit leaves the metadata at the last writer that stated it. An owned pending edit can be
 // observed before its result is recorded, but still needs the file and metadata to agree.
 if(md.userFacing!==true||update<fileState.metaAt||update>now||Math.abs(sidecar.mtime-update)>2000||Math.abs(artifact.mtime-(fileState.metaStated?update:fileState.at))>2000)throw Error('sidecar');
 if(pendingWriter||frontier){
  if(!latest)throw Error('step');
  throw new UnfinishedChecklist(latest);
 }
 return freeze({source:SOURCE,source_available:false,history_only:true,lifecycle_available:false,execution_source:'local',native_todo_cid:cid,native_todo_query_id:query,native_user_step_index:u.r.idx,native_prompt_sha256:hash(prompt),native_trajectory_id:tid,native_todo_step_index:latest.step,native_tool_call_id:latest.call_id,native_invocation_num:latest.inv,native_todo_stated_at:latest.metaStated?md.updatedAt:new Date(latest.at).toISOString(),native_writer_started_at:new Date(latest.at).toISOString(),native_artifact_updated_at:md.updatedAt,native_todo_content_sha256:hash(artifact.bytes),total:latest.total,done:latest.done,...(body&&latest.active?{active:latest.active}:{}),body_allowed:body});
}
// SQLite may drop the JSON subtype at a scalar subquery boundary. Reapply it before building the outer object.
const ROWS_SQL=`SELECT json_object('meta',json((SELECT json_group_array(json_object('trajectory_id',trajectory_id,'cascade_id',cascade_id,'trajectory_type',trajectory_type,'source',source))FROM trajectory_meta)),'parents',(SELECT count(*)FROM parent_references),'steps',json((SELECT json_group_array(json_object('idx',idx,'step_type',step_type,'status',status,'has_subtrajectory',has_subtrajectory,'step_format',step_format,'error_hex',hex(error_details),'metadata_hex',hex(metadata),'payload_hex',hex(step_payload)))FROM(SELECT * FROM steps ORDER BY idx LIMIT ${MAX_STEPS+1})))) AS native_rows`;
function copyNativeDb(sources){
 const temp=fs.mkdtempSync(path.join(os.tmpdir(),'orchestra-agy-cli-todo-'));
 const close=()=>fs.rmSync(temp,{recursive:true,force:true});
 try{
  for(const source of sources.slice(0,3)){
   if(source.bytes)fs.writeFileSync(path.join(temp,path.basename(source.path)),source.bytes,{mode:0o600});
  }
  const copy=path.join(temp,path.basename(sources[0].path)),uri='file:'+copy+(sources[1].bytes?.length?'?mode=ro':'?immutable=1');
  return{uri,close};
 }catch(e){close();throw e;}
}
async function nativeRows(sources){
 const copy=copyNativeDb(sources);
 try{
  return await new Promise((resolve,reject)=>execFile('/usr/bin/sqlite3',['-readonly','-json',copy.uri,ROWS_SQL],{timeout:READ_TIMEOUT_MS,maxBuffer:MAX_SOURCE_BYTES},(err,out)=>{
   if(err)return reject(err);
   try{
    const a=JSON.parse(out);
    if(a.length!==1)throw Error('rows');
    resolve(JSON.parse(a[0].native_rows));
   }catch(e){reject(e);}
  }));
 }finally{copy.close();}
}
function nativeRowsNow(sources){
 const {DatabaseSync}=require('node:sqlite');
 const copy=copyNativeDb(sources);
 try{
  const db=new DatabaseSync(copy.uri,{readOnly:true});
  try{
   const {native_rows}=db.prepare(ROWS_SQL).get();
   if(Buffer.byteLength(native_rows)>MAX_SOURCE_BYTES)throw Error('size');
   return JSON.parse(native_rows);
  }finally{db.close();}
 }finally{copy.close();}
}
function todoSources(home,cid,includeArtifact=true){
 const brain=path.join(home,'.gemini/antigravity-cli/brain',cid),paths={brain,artifact:path.join(brain,'task.md'),transcript:path.join(brain,'.system_generated/logs/transcript_full.jsonl')};
 const db=path.join(home,'.gemini/antigravity-cli/conversations',cid+'.db');
 const sources=[stable(db,MAX_SOURCE_BYTES),stable(db+'-wal',MAX_SOURCE_BYTES,true),stable(db+'-shm',MAX_SOURCE_BYTES,true),stable(paths.transcript,MAX_SOURCE_BYTES)];
 if(includeArtifact)sources.push(stable(paths.artifact,MAX_FILE_BYTES),stable(paths.artifact+'.metadata.json',MAX_FILE_BYTES));
 return{paths,sources};
}
function createAgyCliNativeTodoReader(options={}){
 const owned=new WeakSet(),contexts=new WeakMap(),now=options.now||Date.now,home=()=>path.resolve(options.homeDir||(process.env.ORCHESTRA_TEST_MODE==='1'&&process.env.ORCHESTRA_TEST_PROVIDER_ROOT)||os.homedir());
 const envOn=()=>!['ORCHESTRA_LIVEFEED_AGY_NATIVE_TODO','ORCHESTRA_LIVEFEED_AGY_TRANSCRIPT_TAIL'].some(k=>/^(0|false|off|no)$/i.test(String(process.env[k]||'').trim()));
 const enabled=()=>envOn()&&(!options.isSourceEnabled||options.isSourceEnabled()===true);
 function consentFrame(w){const c=options.getConsent?.(w);pin(c);if(!object(c)||c.metadata_allowed!==true||typeof c.body_allowed!=='boolean'||!(typeof c.epoch==='string'&&c.epoch.length>0&&c.epoch.length<=200||Number.isSafeInteger(c.epoch)&&c.epoch>=0))throw Error('consent');return c;}
 function frames(w){const q=options.getCurrentQuery?.(w),c=consentFrame(w);pin(q);if(!object(q))throw Error('query');return{q,c};}
 function certify(value,current,at){
  const result=freeze({...value,source_available:true,observed_at_ms:at,source_read_epoch:'agy-cli-todo:'+randomUUID()});
  owned.add(result);
  acquisitions.set(result,freeze({source:SOURCE,current,native_query_id:result.native_todo_query_id,native_user_step_index:result.native_user_step_index,native_prompt_sha256:result.native_prompt_sha256}));
  return result;
 }
 async function read(w){try{const binding=pin(watchBinding(w)),h=home(),start=now(),on=enabled(),f=frames(w),frameHash=pin(f);if(!on||!Number.isSafeInteger(start)||time(w.linked_at)>start||w.kind!=='ide_agent'||!['gemini','gemini_cli'].includes(w.provider)||!['cli','agy-cli'].includes(w.surface)||w.source!=='local'||!UUID.test(w.session_id||'')||w.stream_optin===false) return null;
 const cid=w.session_id,{paths,sources}=todoSources(h,cid);aliases(w,cid,f.q.native_query_id,paths);
 const rows=await nativeRows(sources);
 const at=now(),sourceOn=enabled(),last=frames(w);if(!sourceOn||pin(last)!==frameHash||pin(watchBinding(w))!==binding||home()!==h||at<start||!sources.every(s=>s.current()))return null;
 const value=projection(rows,sources[3],sources[4],sources[5],f.q,cid,paths,at,f.c.body_allowed);
 const current=()=>{try{const t=now(),on=enabled(),frame=frames(w);return on&&pin(frame)===frameHash&&home()===h&&pin(watchBinding(w))===binding&&Number.isSafeInteger(t)&&t>=at&&t-at<=LEASE_MS&&sources.every(s=>s.current())&&envOn();}catch{return false;}};
 return current()?certify(value,current,at):null;
 }catch{return null;}}

 async function acquireCurrentQuery(w){try{
  const binding=pin(watchBinding(w)),h=home(),start=now(),on=enabled(),c=consentFrame(w),consentHash=pin(c);
  if(!on||!Number.isSafeInteger(start)||time(w.linked_at)>start||w.kind!=='ide_agent'||!['gemini','gemini_cli'].includes(w.provider)||!['cli','agy-cli'].includes(w.surface)||w.source!=='local'||!UUID.test(w.session_id||'')||w.stream_optin===false)return null;
  const cid=w.session_id,{paths,sources}=todoSources(h,cid,false);
  const rows=await nativeRows(sources),at=now(),sourceOn=enabled(),last=consentFrame(w);
  if(!sourceOn||pin(last)!==consentHash||pin(watchBinding(w))!==binding||home()!==h||at<start||!sources.every(s=>s.current()))return null;
  const native=nativeQuery(rows,sources[3],cid,paths,at,{ allowInFlight:true });aliases(w,cid,native.query,paths);
  const current=()=>{try{const t=now(),on=enabled(),frame=consentFrame(w);return on&&pin(frame)===consentHash&&home()===h&&pin(watchBinding(w))===binding&&Number.isSafeInteger(t)&&t>=at&&t-at<=LEASE_MS&&sources.every(s=>s.current())&&envOn();}catch{return false;}};
  if(!current())return null;const token=Object.freeze({});contexts.set(token,{native,cid,paths,current});return token;
 }catch{return null;}}
 function currentQuery(token){return contexts.get(token)?.current()===true;}
 function matchCurrentQuery(token,match){try{
  const held=contexts.get(token);if(!held||!held.current())return null;const before=pin(match),n=held.native;
  if(!object(match)||match.session_id!==held.cid||(typeof match.ring_user_text!=='string'&&!SHA.test(match.ring_user_sha256||''))||typeof match.ring_user_text==='string'&&Buffer.byteLength(match.ring_user_text)>MAX_SOURCE_BYTES||!Number.isSafeInteger(match.hook_initial_num_steps)||!Number.isSafeInteger(match.hook_invocation_num))return null;
  const normalized=require('./live_turn_normalizer').stripUserRequestXml(n.u.t.content),invocation=invocationAt(n,match);
  // The hook's invocationNum restarts at 0 for each native query; the CortexStep origin ordinal counts across the
  // conversation, and the query's USER step carries the query's first ordinal. Evidence: todo-quota-01 real DB and hook
  // log (USER 0/125/141/159 at ordinals 0/61/69/78, hooks 0..7 in query 2 at native 61..68, 0.. in query 3 at 69..), a
  // July CLI conversation (USER 22 at ordinal 9, its hook restarting at 0) and the constructed tests. todo-quota-02 has
  // no native steps in its DB (only the opaque .pb), so it neither confirms nor contradicts this.
  // The exact native ordinal is the USER's plus the hook's.
  if(!normalized||Buffer.byteLength(normalized)>MAX_SOURCE_BYTES||typeof match.ring_user_text==='string'&&match.ring_user_text!==normalized||own(match,'ring_user_sha256')&&match.ring_user_sha256!==hash(normalized)||match.manual===true||!invocation)return null;
  aliases(match,held.cid,n.query,held.paths);
  if(own(match,'ring_user_step_index')&&match.ring_user_step_index!==n.u.r.idx)return null;
  if(own(match,'ring_user_started_at_ms')&&(!Number.isSafeInteger(match.ring_user_started_at_ms)||match.ring_user_started_at_ms!==time(n.u.t.created_at)))return null;
  const value=freeze({native_query_id:n.query,native_user_step_index:n.u.r.idx,native_prompt_sha256:hash(n.prompt),native_transcript_USER_sha256:hash(n.u.t.content),native_ring_USER_sha256:hash(normalized),native_invocation_cursor:invocation.cursor,native_invocation_num:invocation.ordinal,...(invocation.pending?{native_invocation_pending:true}:{})});
  return held.current()&&pin(match)===before?value:null;
 }catch{return null;}}
 // The feed is synchronous. Recheck a changed snapshot before publishing an already displayed card,
 // so the gap before the asynchronous pump completes cannot either blank it or carry foreign data.
 // This runs only when an existing certificate stops covering the snapshot.
 function recheck(w,input,prior){try{
  if(!owned.has(prior)||!enabled()||prior.native_todo_cid!==w.session_id)return null;
  const start=now(),h=home(),binding=pin(watchBinding(w)),c=consentFrame(w),consentHash=pin(c);
  if(!Number.isSafeInteger(start)||start<prior.observed_at_ms||time(w.linked_at)>start)return null;
  const {paths,sources}=todoSources(h,w.session_id),rows=nativeRowsNow(sources),at=now();
  if(!Number.isSafeInteger(at)||at<start)return null;
  const native=nativeQuery(rows,sources[3],w.session_id,paths,at,{allowInFlight:true});
  aliases(w,w.session_id,native.query,paths);
  const current=()=>{try{
   const timeMs=now();
   return enabled()&&home()===h&&pin(watchBinding(w))===binding&&pin(consentFrame(w))===consentHash
    &&Number.isSafeInteger(timeMs)&&timeMs>=at&&timeMs-at<=LEASE_MS&&sources.every(s=>s.current())&&envOn();
  }catch{return false;}};
  const token=Object.freeze({});
  contexts.set(token,{native,cid:w.session_id,paths,current});
  const tuple=matchCurrentQuery(token,input);
  if(!tuple||tuple.native_query_id!==prior.native_todo_query_id||tuple.native_user_step_index!==prior.native_user_step_index
    ||tuple.native_prompt_sha256!==prior.native_prompt_sha256||native.tid!==prior.native_trajectory_id)return null;
  let value;
  try{
   const frontier=tuple.native_invocation_pending?invocationAt(native,input):null;
   value=projection(rows,sources[3],sources[4],sources[5],tuple,w.session_id,paths,at,c.body_allowed,undefined,frontier);
  }catch(error){
   if(!(error instanceof UnfinishedChecklist)||error.step!==prior.native_todo_step_index
    ||error.callId!==prior.native_tool_call_id||error.sha256!==prior.native_todo_content_sha256)return null;
  }
  if(!current())return null;
  return Object.freeze({token,tuple,value:value?certify(value,current,at):null,confirmedAt:at});
 }catch{return null;}}
 return Object.freeze({read,recheck,current:value=>owned.has(value)&&acquisitions.get(value)?.current()===true,acquireCurrentQuery,currentQuery,matchCurrentQuery});
}
function agyCliNativeTodoAcquisition(value){return acquisitions.get(value)||null;}
// The todo scenario's native ground truth (lib/signal_session/todo_scenario_agy_cli.js): the conversation's own sources read
// exactly as read() reads them (the same stable reads, DB query, step decoding and projection), but with no watch, consent,
// hook header or lease. It returns the projection read() would serve for the current native query plus every checklist
// state that query's own writers produced, in native order, each with its writer effect step's own DB clock. It serves
// nothing and grants no source lease; null when the sources are absent, partial or not consistent at this read.
// onRefusal (optional, the capture kit): told why a read returned null, as one short code (an own Error code, json,
// fs-<errno>, sqlite, error), never content. Production serving (read() above) stays silent.
const REASON=/^[A-Za-z][A-Za-z0-9-]{0,39}$/;
function refusalReason(e){if(e instanceof SyntaxError)return'json';if(typeof e?.code==='string'&&/^E[A-Z0-9]{1,20}$/.test(e.code))return'fs-'+e.code.toLowerCase();if(e&&typeof e.cmd==='string')return'sqlite';return typeof e?.message==='string'&&REASON.test(e.message)?e.message:'error';}
async function readAgyCliNativeTodoTrail({homeDir,conversationId,now=Date.now,onRefusal}={}){
 const refuse=reason=>{try{if(typeof onRefusal==='function')onRefusal(reason);}catch{}return null;};
 try{
 const cid=conversationId;if(!UUID.test(cid||'')||typeof homeDir!=='string'||!path.isAbsolute(homeDir))return refuse('input');
 const {paths,sources}=todoSources(homeDir,cid);
 const rows=await nativeRows(sources),at=now();if(!Number.isSafeInteger(at)||!sources.every(s=>s.current()))return refuse('sources-changed');
 const q=nativeQuery(rows,sources[3],cid,paths,at,{ allowInFlight:true }),expected={native_query_id:q.query,native_user_step_index:q.u.r.idx,native_prompt_sha256:hash(q.prompt)},trail=[];
 const value=projection(rows,sources[3],sources[4],sources[5],expected,cid,paths,at,false,trail);
 if(!sources.every(s=>s.current()))return refuse('sources-changed');
 return freeze({observed_at_ms:at,value,states:trail.map(s=>({native_todo_step_index:s.step,native_tool_call_id:s.call_id,native_writer_started_at_ms:s.at,
  native_invocation_num:s.inv,total:s.total,done:s.done,native_todo_content_sha256:hash(Buffer.from(s.content,'utf8'))}))});
}catch(e){return refuse(refusalReason(e));}}
// Shared structural projection only: returned data never acquires a source lease.
module.exports={SOURCE,MAX_FILE_BYTES,MAX_STEPS,MAX_SOURCE_BYTES,LEASE_MS,READ_TIMEOUT_MS,createAgyCliNativeTodoReader,agyCliNativeTodoAcquisition,agyCliTodoWatchBinding:watchBinding,readAgyCliNativeTodoTrail,
  projectAgyCliNativeQuerySource:nativeQuery,projectAgyCliNativeTodoSource:projection};
