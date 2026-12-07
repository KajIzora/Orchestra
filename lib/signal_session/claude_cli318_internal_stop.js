'use strict';
// CLI318 fke emits text plus the shared session census for internal forks too.
// The suggestion fork ($A, querySource:prompt_suggestion) skips its transcript.
// This only excludes a detached diagnostic from a root-only mechanism grammar;
// it supplies neither child evidence nor root completion/empty-work authority.
const A=require('node:assert/strict'),eq=require('node:util').isDeepStrictEqual;
const aliases=require('../claude_cli310_fork_metadata').aliases,path=require('node:path');
const {nativeBuild,sameBuild}=require('../claude_native_session_usage');
const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v);
// Shared native-root execution grammar for capture inspection and private
// current-prompt clocks. A role/route/summary contradiction cannot become a
// terminal merely because its UUID happens to sit on the expected ancestry.
function nativeRootNode(r,scope,{allowMeta=false}={}) {
 A(r&&uuid(r.uuid)&&(r.parentUuid===null||uuid(r.parentUuid))&&r.sessionId===scope.sid
  &&r.cwd===scope.cwd&&path.isAbsolute(r.cwd||'')&&path.normalize(r.cwd)===r.cwd
  &&sameBuild(r.version,scope.version)&&r.entrypoint==='cli'&&r.isSidechain===false
  &&!r.synthetic&&!r.isSynthetic&&!r.isApiErrorMessage&&!r.isCompactSummary&&(!r.isMeta||allowMeta)
  &&Number.isSafeInteger(Date.parse(r.timestamp))&&new Date(Date.parse(r.timestamp)).toISOString()===r.timestamp,'own native318 execution node');
 aliases(r,{...scope,root:true});aliases(r.message,{...scope,root:true});
 A(['user','assistant','system','attachment'].includes(r.type),'native318 root node role');
 if(['user','assistant'].includes(r.type)){
  A(r.message?.role===r.type,'native318 matching execution message role');
  const content=r.message.content;A(typeof content==='string'&&r.type==='user'||Array.isArray(content)&&content.length>0
   &&content.every(p=>p&&['text','thinking','tool_use','tool_result'].includes(p.type)),'native318 execution content roles');
  if(r.type==='assistant')A(typeof r.message.model==='string'&&r.message.model&&!/synthetic/i.test(r.message.model),'native318 assistant model');
 }
 return true;
}
function nativeTerminalDiagnostic(diagnostic) {
 A(diagnostic.type==='system'&&['stop_hook_summary','turn_duration'].includes(diagnostic.subtype),'no execution outside own final ancestry');
 if(diagnostic.subtype==='stop_hook_summary')A(diagnostic.preventedContinuation===false&&Array.isArray(diagnostic.hookErrors)&&diagnostic.hookErrors.length===0,'successful native stop diagnostic');
 if(diagnostic.subtype==='turn_duration')A(Number.isSafeInteger(diagnostic.durationMs)&&diagnostic.durationMs>=0&&Number.isSafeInteger(diagnostic.messageCount)&&diagnostic.messageCount>0,'native duration diagnostic');
}
// A completed current human query may bind an archived callback to a later
// application completion header. The final owns only its text and ordering;
// it never replaces the archived callback's endpoint clock.
function nativeRootCompletion(records,watch,human){
 const version=records.slice(records.indexOf(human)).find(r=>nativeBuild(r.version)&&r.version!==undefined)?.version;
 const scope={sid:watch.session_id,cwd:watch.workspace_path,host:watch.source==='ssh'?watch.host||watch.remote_host||'':'',version,prompt:human.promptId,query:human.uuid};
 nativeRootNode(human,scope);A(human.type==='user'&&human.origin?.kind==='human'&&human.turnOrigin==='human'&&human.promptSource==='typed'&&uuid(human.promptId),'native human completion owner');
 const tail=records.slice(records.indexOf(human)),nodes=tail.filter(r=>r.uuid),by=new Map();
 A(tail.every(r=>!['user','assistant','system','attachment'].includes(r.type)||uuid(r.uuid)),'complete native execution identities');
 for(const r of nodes){A(!by.has(r.uuid),'unique native completion UUID');by.set(r.uuid,r);}
 const finals=nodes.filter(r=>r.type==='assistant'&&r.message?.stop_reason==='end_turn');A.equal(finals.length,1,'one current native final');const final=finals[0];
 const seen=new Set();let r=final;
 while(r){nativeRootNode(r,scope);A(!seen.has(r.uuid),'native completion cycle');seen.add(r.uuid);if(r===human)break;
  const parent=by.get(r.parentUuid);A(parent&&tail.indexOf(parent)<tail.indexOf(r)
   &&(parent.type==='attachment'||r.type==='attachment'||Date.parse(parent.timestamp)<=Date.parse(r.timestamp)),'complete ordered native final ancestry');r=parent;}
 A(r===human,'own final reaches current human');
 for(const diagnostic of nodes.filter(r=>!seen.has(r.uuid))){
  nativeRootNode(diagnostic,scope);nativeTerminalDiagnostic(diagnostic);
  const trail=new Set();let node=diagnostic;while(node!==final){A(!trail.has(node.uuid)&&!seen.has(node.uuid),'diagnostic follows own final');trail.add(node.uuid);const parent=by.get(node.parentUuid);A(parent&&tail.indexOf(parent)<tail.indexOf(node)&&Date.parse(parent.timestamp)<=Date.parse(node.timestamp),'ordered own final diagnostic ancestry');node=parent;}
 }
 const text=final.message.content.filter(p=>p.type==='text').map(p=>p.text).join('\n');A(text.trim()&&!final.message.content.some(p=>['tool_use','tool_result'].includes(p.type)),'native final text');
 return Object.freeze({at_ms:Date.parse(final.timestamp),text});
}
function detachedInternalStop(event,{scope,transcriptPath,rows,hooks}) {
 const b=event.body,clock=e=>e.hook_t_ms??e.t_ms;
 A(event.hook_event_name==='SubagentStop'&&b.hook_event_name==='SubagentStop'
  &&b.session_id===scope.sid&&b.transcript_path===transcriptPath&&b.cwd===scope.cwd
  &&/^[a-f0-9]{17}$/.test(b.agent_id||'')&&b.agent_type===''
  &&b.agent_transcript_path===transcriptPath.replace(/\.jsonl$/,'')+'/subagents/agent-'+b.agent_id+'.jsonl'
  &&[undefined,false].includes(b.stop_hook_active)
  &&['undefined','string'].includes(typeof b.last_assistant_message)
  &&(!b.last_assistant_message||b.last_assistant_message.length<=1048576&&!b.last_assistant_message.includes('\0'))
  &&Number.isSafeInteger(clock(event))&&clock(event)<=event.t_ms,'detached internal hook');
 aliases(b,{...scope,root:false,childId:b.agent_id,prompt:b.prompt_id});
 A(rows.some(x=>x.row.type==='user'&&x.row.promptId===b.prompt_id)
  &&!rows.some(x=>(Array.isArray(x.row.message?.content)?x.row.message.content:[]).some(p=>p.type==='tool_use'&&['Agent','Task'].includes(p.name)))
  &&!hooks.some(e=>['SubagentStart','PermissionRequest'].includes(e.hook_event_name)),'detached hook is not an admitted child or gate');
 // The root census authenticates only the diagnostic's shared-session shape.
 // The caller must still independently qualify that root's exact terminal.
 A(hooks.some(e=>e.hook_event_name==='Stop'&&e.body?.session_id===scope.sid
  &&e.body.transcript_path===transcriptPath&&e.body.cwd===scope.cwd&&e.body.prompt_id===b.prompt_id
  &&!e.body.agent_id&&!e.body.parent_tool_use_id&&clock(e)<=clock(event)
  &&Array.isArray(b.background_tasks)&&Array.isArray(b.session_crons)
  &&eq(e.body.background_tasks,b.background_tasks)&&eq(e.body.session_crons,b.session_crons)), 'detached hook requires own preceding root census');
 return true;
}
module.exports={detachedInternalStop,nativeRootNode,nativeRootCompletion,nativeTerminalDiagnostic};
