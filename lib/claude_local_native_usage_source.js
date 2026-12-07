 'use strict';
// Selected local plugin/CLI numeric metadata (SSH tracking was cut on 2026-11-18).
// Full prefix, latest terminal human; retained ring identity only.
// Does not write a ring, synthesize a hook, or authorize any prompt/tool body.
const fs=require('node:fs'),fsp=fs.promises,path=require('node:path'),os=require('node:os');
const C=require('./claude_local_native_usage_contract');
const own=(o,k)=>{if(!C.plain(o))C.fail('owner inert');return Object.getOwnPropertyDescriptor(o,k)?.value;};
const UUID=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const watchOf=t=>own(t,'watch_tracking')||own(t,'cursor_tracking')||own(t,'paused_watch_tracking')||(own(t,'watch_finished')?own(t,'completed_watch_tracking'):null)||(own(own(t,'completed_watch_tracking')||{},'clear_cancelled')?own(t,'completed_watch_tracking'):null);
function view(w){return require('./claude_plugin_context_window_protocol').watchSignature(w);}
function selectedLocal(w){return require('./claude_plugin_context_window_protocol').aliases(w,{sessionId:own(w,'session_id'),queryId:null,epoch:null})&&own(w,'kind')==='ide_agent'&&own(w,'provider')==='claude'&&['plugin','cli'].includes(own(w,'surface'))&&own(w,'source')==='local'&&[null,undefined,'','local'].includes(own(w,'execution_mode'))&&(own(w,'surface')!=='cli'||['execution_route','execution_source','watch_execution_mode'].every(k=>[null,undefined,'','local'].includes(own(w,k))))&&own(w,'clear_cancelled')!==true&&['host','remote_host','remoteHost','source_host'].every(k=>[null,undefined,''].includes(own(w,k)));}
function selected(w){return selectedLocal(w);}
const statView=s=>Object.fromEntries(['dev','ino','mode','nlink','uid','size'].map(k=>[k,s[k]]).concat([['mtime_ms',s.mtimeMs],['ctime_ms',s.ctimeMs]]));
const stamp=s=>['dev','ino','mode','nlink','uid','size','mtimeMs','ctimeMs'].map(k=>String(s[k])).join(':');
function members(p,t,list,id){if(own(p,'tasks')!==list||!Array.isArray(list)||require('node:util').types.isProxy(list)||list.length>10000)return false;let n=0,found=false;for(let i=0;i<list.length;i++){const d=Object.getOwnPropertyDescriptor(list,String(i));if(!d||!Object.hasOwn(d,'value'))return false;if(own(d.value,'id')===id){n++;found ||= d.value===t;}}return n===1&&found;}
function phaseView(task){const finished=own(task,'watch_finished'),paused=own(task,'paused_watch_tracking'),clear=own(task,'last_watch_clear');return JSON.stringify([own(task,'status')??null,!!finished,finished?own(finished,'needs_input')??null:null,finished?own(finished,'gate_kind')??null:null,paused?own(paused,'clear_gate')??null:null,clear?own(clear,'gate')??null:null]);}
function slotsOf(task){return ['watch_tracking','cursor_tracking','paused_watch_tracking','completed_watch_tracking','watch_finished'].map(k=>own(task,k));}
function selectedCliProfile(jsonl){
 const q=jsonl.trimEnd().split('\n').map(JSON.parse).filter(r=>r.type==='user'&&(r.origin?.kind==='human'||r.turnOrigin==='human')).at(-1);
 return C.cliProfileForVersion(q?.version);
}
function pluginNativeAttachment(r,{sid,cwd,nativeVersion}){
  if(!C.plain(r)||Object.keys(r).some(k=>!['type','uuid','parentUuid','sessionId','timestamp','version','isSidechain','userType','cwd','entrypoint','gitBranch','parent_tool_use_id','isApiErrorMessage','attachment','rendered','renderedRole','renderedBesideToolResult'].includes(k))||Object.hasOwn(r,'renderedBesideToolResult')&&typeof r.renderedBesideToolResult!=='boolean'||!Number.isFinite(Date.parse(r.timestamp))||r.type!=='attachment'||r.sessionId!==sid||r.cwd!==cwd||r.entrypoint!=='claude-vscode'||!require('./claude_native_session_usage').sameBuild(r.version,nativeVersion)||r.isSidechain!==false||r.parent_tool_use_id!=null||r.isApiErrorMessage===true||r.userType!=null&&r.userType!=='external')C.fail('foreign-prefix-root');

}
function pluginStopTerminal(stop,nodes,{sid,cwd,nativeVersion}){
 require('./claude_native_session_usage').validateStopHookSummary(stop);
 const stopAt=nodes.get(stop.uuid)?.i,stamp=Date.parse(stop.timestamp),seen=new Set();let terminal=nodes.get(stop.parentUuid);
 while(terminal?.r.type==='attachment'){
  if(seen.has(terminal.r.uuid)||terminal.i>=stopAt)C.fail('retained-history-stop-binding');seen.add(terminal.r.uuid);
  pluginNativeAttachment(terminal.r,{sid,cwd,nativeVersion});
  if(Date.parse(terminal.r.timestamp)>stamp)C.fail('retained-history-stop-binding');terminal=nodes.get(terminal.r.parentUuid);
 }
 if(!Number.isSafeInteger(stopAt)||!terminal||terminal.i>=stopAt||terminal.r.type!=='assistant'||terminal.r.message?.stop_reason!=='end_turn'
   ||stop.sessionId!==sid||stop.cwd!==cwd||stop.entrypoint!=='claude-vscode'||!require('./claude_native_session_usage').sameBuild(stop.version,nativeVersion)
   ||stop.isSidechain!==false||stop.parent_tool_use_id!=null||stop.isApiErrorMessage===true||stop.userType!=null&&stop.userType!=='external'
   ||stamp<Date.parse(terminal.r.timestamp))C.fail('retained-history-stop-binding');
 return terminal;
}
function nativeSelection(jsonl,sid,cwd,profile=null){
 if(profile!==null&&!C.isCliProfile(profile))C.fail('explicit-profile');
 if(C.isCliProfile(profile)&&(typeof cwd!=='string'||!path.isAbsolute(cwd)))C.fail('cli-source-cwd');
 if(typeof jsonl!=='string'||Buffer.byteLength(jsonl)>4*1024*1024)C.fail('source-size');
 if(!jsonl.endsWith('\n'))C.fail('incomplete-prefix');const lines=jsonl.slice(0,-1).split('\n');if(lines.length>512)C.fail('row-cap');
 const rows=lines.map(x=>JSON.parse(x)),isHuman=r=>r?.type==='user'&&(r.origin?.kind==='human'||r.turnOrigin==='human'),humans=rows.filter(isHuman);
 if(!humans.length)C.fail('retained-human-required');const q=humans.at(-1),at=rows.indexOf(q);
 if(q.sessionId!==sid||q.cwd!==cwd||q.entrypoint!==(C.isCliProfile(profile)?'cli':'claude-vscode')||!UUID.test(q.uuid))C.fail('retained-query-location');
 if(C.isCliProfile(profile)){
  const input={session_id:sid,query_uuid:q.uuid,jsonl,profile};
  const nodes=new Map(rows.filter(r=>r.uuid).map(r=>[r.uuid,r]));
  for(const r of nodes.values())if(r.parentUuid!==null&&!nodes.has(r.parentUuid))C.fail('missing-cli-prefix-root');
  for(let n=0;n<humans.length-1;n++){
   const start=rows.indexOf(humans[n]),end=rows.indexOf(humans[n+1]);
   const proof=require('./claude_native_session_usage').aggregateQueryRequestUsage({session_id:sid,query_uuid:humans[n].uuid,jsonl:lines.slice(start,end).join('\n')+'\n',profile});
   if(proof.status!=='terminal-observed'&&!require('./claude_native_session_usage').isHistoricalCliInterruption(input,humans[n].uuid))C.fail('unqualified-cli-history');
  }
  const numeric=C.numeric(input);
  if(numeric.latest_request.status!=='terminal-observed')C.fail('retained-terminal-required');
  if(numeric.cached_session_cost.status==='unavailable'&&numeric.cached_session_cost.reason!=='cost-missing')C.fail('cost-refusal');
  return input;
 }
 const nodes=new Map();for(let i=0;i<rows.length;i++){const r=rows[i];if(r?.sessionId!=null&&r.sessionId!==sid)C.fail('foreign-source-session');if(r?.uuid){if(!UUID.test(r.uuid)||nodes.has(r.uuid))C.fail('duplicate-source-node');nodes.set(r.uuid,{r,i});}}
 // An unmeasured later USER cannot silently leave the earlier terminal selected.
 for(const r of rows.slice(at+1))if(r.type==='user'&&!isHuman(r)&&(!UUID.test(r.sourceToolAssistantUUID)||!Array.isArray(r.message?.content)||!r.message.content.length||r.message.content.some(v=>v?.type!=='tool_result')))C.fail('retained-unmeasured-later-user');
 function attachment(r){return pluginNativeAttachment(r,{sid,cwd,nativeVersion:q.version});}
 const input={session_id:sid,query_uuid:q.uuid,jsonl};
 if(humans.length===1){
  let node=q,seen=new Set();while(node.parentUuid!==null){if(seen.has(node.uuid)||!UUID.test(node.parentUuid))C.fail('query-root-ancestry');seen.add(node.uuid);const parent=nodes.get(node.parentUuid);if(!parent||parent.i>=rows.indexOf(node))C.fail('missing-prefix-root');node=parent.r;attachment(node);}
 }else{
  // This new collector path admits only recognized SDK node families.
  // Prior episodes are ancestry evidence, never numeric values for the latest.
  const ancestors=new Set([q.uuid]);let node=q,childAt=Date.parse(q.timestamp);
  while(node.parentUuid!==null){
   if(!UUID.test(node.parentUuid)||ancestors.has(node.parentUuid))C.fail('retained-history-cycle');const parent=nodes.get(node.parentUuid);
   if(!parent||parent.i>=rows.indexOf(node))C.fail('retained-history-missing-prefix');node=parent.r;ancestors.add(node.uuid);
   if(!['user','assistant','attachment'].includes(node.type)&&!(node.type==='system'&&node.subtype==='stop_hook_summary'))C.fail('retained-history-unmeasured-type:'+node.type);
   if(node.sessionId!==sid||node.cwd!==cwd||node.entrypoint!=='claude-vscode'||!require('./claude_native_session_usage').sameBuild(node.version,q.version)||node.isSidechain!==false||node.parent_tool_use_id!=null||node.isApiErrorMessage===true||node.userType!=null&&node.userType!=='external')C.fail('retained-history-profile');
   // Attachment preparation clocks do not order requests. Their physical
   // ancestry and closed owner/schema are checked below; human, assistant
   // and Stop clocks retain their strict original order.
   const stamp=Date.parse(node.timestamp);if(!Number.isFinite(stamp)||stamp>childAt)C.fail('retained-history-clock');if(node.type!=='attachment')childAt=stamp;
  }
  if(humans.some(h=>!ancestors.has(h.uuid)))C.fail('retained-history-branched-human');
  const prompts=new Set();let last=-Infinity;for(const h of humans){const stamp=Date.parse(h.timestamp);if(!UUID.test(h.promptId)||prompts.has(h.promptId)||!Number.isFinite(stamp)||stamp<=last)C.fail('retained-history-human-order');prompts.add(h.promptId);last=stamp;}
  // Native hooks can leave an inert attachment leaf beside the canonical tool
  // result. It supplies no ancestry or quantity: require the exact owner, a
  // canonical parent/sibling, ordered placement and no descendants.
  for(const {r,i}of nodes.values())if(i<at&&!ancestors.has(r.uuid)){
   const parent=nodes.get(r.parentUuid),sibling=[...nodes.values()].find(n=>n.r.parentUuid===r.parentUuid&&ancestors.has(n.r.uuid));
   if(r.type!=='attachment'||!parent||!ancestors.has(parent.r.uuid)||!sibling||sibling.i<=i
     ||[...nodes.values()].some(n=>n.r.parentUuid===r.uuid)||Date.parse(r.timestamp)<Date.parse(parent.r.timestamp)
     ||Date.parse(r.timestamp)>Date.parse(sibling.r.timestamp))C.fail('retained-history-noncanonical-prefix');
   attachment(r);
  }
  // Validate historical episode shapes with the unchanged pure parser. Each
  // disjoint episode is parsed once; these local validation slices never replace
  // the full physical source returned/recorded below or grant earlier metrics.
  const checked=new Set();for(let n=0;n<humans.length;n++){const h=humans[n],start=rows.indexOf(h),end=n+1<humans.length?rows.indexOf(humans[n+1]):rows.length;
   const episode=lines.slice(start,end).join('\n')+'\n',proof=require('./claude_native_session_usage').aggregateQueryRequestUsage({session_id:sid,query_uuid:h.uuid,jsonl:episode});
   if(proof.status==='refused')C.fail('retained-history-query:'+proof.reason);for(const ref of proof.source_refs)checked.add(start+ref.row-1);
   // A measured Stop can link the next genuine human to this completed episode.
   // Its own exact terminal ref supplies lineage only, never numeric authority.
   const stops=rows.slice(start,end).filter(r=>r.type==='system');
   if(stops.length>1)C.fail('retained-history-stop-duplicate');
   for(const stop of stops){
    const terminal=pluginStopTerminal(stop,nodes,{sid,cwd,nativeVersion:q.version}),stopAt=rows.indexOf(stop),stamp=Date.parse(stop.timestamp);
    if(proof.status!=='terminal-observed'||!terminal||terminal.i>=stopAt||terminal.r.type!=='assistant'||terminal.r.message?.stop_reason!=='end_turn'
      ||!proof.source_refs.some(ref=>start+ref.row-1===terminal.i)||proof.requests.at(-1)?.message_id!==terminal.r.message.id
      ||stop.sessionId!==sid||stop.cwd!==cwd||stop.entrypoint!=='claude-vscode'||!require('./claude_native_session_usage').sameBuild(stop.version,q.version)
      ||stop.isSidechain!==false||stop.parent_tool_use_id!=null||stop.isApiErrorMessage===true||stop.userType!=null&&stop.userType!=='external'
      ||stamp<Date.parse(terminal.r.timestamp)||n+1<humans.length&&stamp>Date.parse(humans[n+1].timestamp))C.fail('retained-history-stop-binding');
    checked.add(stopAt);
   }
  }
  for(const {r,i}of nodes.values()){
   if(r.type==='attachment'){
    attachment(r);
    const next=rows.slice(i+1).find(row=>row.uuid&&row.type!=='attachment');
    if(next&&Date.parse(r.timestamp)>Date.parse(next.timestamp))C.fail('retained-history-attachment-clock');
   }else if(!checked.has(i))C.fail('retained-history-unmeasured-node');
   if(r.parentUuid!==null){const parent=nodes.get(r.parentUuid);if(!parent||parent.i>=i)C.fail('retained-history-missing-prefix');}
   else if(!ancestors.has(r.uuid))C.fail('retained-history-foreign-root');
   if(i>at){let descendant=r;const seen=new Set();while(descendant.uuid!==q.uuid){if(seen.has(descendant.uuid))C.fail('retained-history-cycle');seen.add(descendant.uuid);const parent=nodes.get(descendant.parentUuid);if(!parent)C.fail('retained-history-foreign-later-node');descendant=parent.r;}}
  }
 }
 const n=C.numeric(input);if(n.latest_request.status!=='terminal-observed')C.fail('retained-terminal-required');if(n.cached_session_cost.status==='unavailable'&&n.cached_session_cost.reason!=='cost-missing')C.fail('cost-refusal');return input;
}


// Capture only structural identity, never prompt/stop prose or a live-execution
// claim. Exact terminal-echo text stays private as a lease fingerprint only.
// Metadata-only model/effort tails do not resume the retained episode.
function ringState(entry,turn,prompt,cwd,surface,host){
 const ringScope={cwd,...(host?{host}:{}),...(surface==='cli'?{terminal_echo_profile:C.CLI317_PROFILE}:{})};
 const events=own(entry,'events'),thread=own(entry,'thread_events');
 const proof=C.retainedRing(turn,events,prompt,ringScope);
 if(!proof){if(thread!==undefined&&C.ringRows(thread).length)C.fail('empty ring history');return{proof:null,refs:[events,thread],key:'empty'};}
 if(own(entry,'seen_primary_prompt')!==true||own(entry,'awaiting_turn_boundary')!==true)C.fail('retained ring boundary');
 const all=C.ringRows(thread);let previous=0;for(const e of all){const seq=own(e,'seq'),tid=own(e,'turn_id');if(!Number.isSafeInteger(seq)||seq<=previous||!Number.isSafeInteger(tid)||tid<0||tid>turn)C.fail('retained ring thread ordering');previous=seq;}if(own(entry,'next_seq')!==proof.head_seq+1)C.fail('retained ring head');if(all.some(e=>own(e,'kind')==='prompt'&&!own(e,'agent_id')&&(own(e,'seq')>proof.prompt_seq||own(e,'native_prompt_id')===proof.native_prompt_id&&own(e,'seq')!==proof.prompt_seq)))C.fail('retained ring ambiguous history');const current=all.filter(e=>own(e,'turn_id')===turn),prompts=current.filter(e=>own(e,'kind')==='prompt'&&own(e,'seq')===proof.prompt_seq),stops=current.filter(e=>own(e,'kind')==='stop'&&own(e,'seq')===proof.stop_seq);
 if(prompts.length!==1||stops.length!==1||JSON.stringify(C.retainedRing(turn,current,undefined,ringScope))!==JSON.stringify(proof))C.fail('retained ring thread join');
 const live=C.ringRows(events),stop=live.find(e=>own(e,'seq')===proof.stop_seq);
 const clocks=own(entry,'event_abs_ms'),unproven=own(entry,'unproven_prompt_seqs'),u=require('node:util').types;
 if(!stop||u.isProxy(clocks)||!u.isMap(clocks)||u.isProxy(unproven)||!u.isSet(unproven)||Set.prototype.has.call(unproven,proof.prompt_seq))C.fail('retained ring source anchors');
 const promptAt=Map.prototype.get.call(clocks,proof.prompt_seq),stopAt=Map.prototype.get.call(clocks,proof.stop_seq);
 if(!Number.isSafeInteger(own(entry,'t0_abs_ms'))||own(entry,'t0_abs_ms')<0||!Number.isSafeInteger(promptAt)||promptAt<0||!Number.isSafeInteger(stopAt)||stopAt<promptAt)C.fail('retained ring source clocks');
 const echo=live.findLast(e=>own(e,'kind')==='note'&&own(e,'seq')>proof.stop_seq)||null;
 const echoAt=echo?Map.prototype.get.call(clocks,own(echo,'seq')):null;
 if(echo&&(!Number.isSafeInteger(echoAt)||echoAt<stopAt||echoAt!==own(entry,'t0_abs_ms')+own(echo,'t')))C.fail('retained terminal echo clock');
 const anchor={...proof};delete anchor.head_seq;return{proof,echo_at_ms:echoAt,refs:[events,thread,clocks,unproven,prompts[0],stops[0],stop,...(echo?[echo]:[])],key:JSON.stringify([anchor,own(entry,'t0_abs_ms'),promptAt,stopAt,echo?[own(echo,'seq'),own(echo,'t'),C.H(own(echo,'text')),echoAt]:null])};
}
function sameRing(s){const next=ringState(s.entry,s.turn,s.prompt,s.cwd,own(s.watch,'surface'),s.host);return next.key===s.ring.key&&(!next.proof||next.proof.head_seq>=s.ring.proof.head_seq)&&next.refs.length===s.ring.refs.length&&next.refs.every((v,i)=>v===s.ring.refs[i]);}
function ringRow(s,row){try{let proof=s.ring.proof;if(proof){const latest=ringState(s.entry,s.turn,s.prompt,s.cwd,own(s.watch,'surface'),s.host).proof,head=own(row,'head_seq')===undefined?own(C.ringRows(own(row,'events')).at(-1)||{},'seq'):own(row,'head_seq');if(!Number.isSafeInteger(head)||head<proof.head_seq||head>latest.head_seq)return null;proof={...proof,head_seq:head};}return C.retainedRingRow(row,proof,{cwd:s.cwd})?{proof}:null;}catch{return null;}}

// Reusing interpreted retained bytes never skips a physical read or a current
// owner fence. Read/report clocks continue to describe the first acquisition.
// Eviction affects reuse only, never source eligibility: reacquire normally.
const MAX_CACHED_OBSERVATIONS=16; // At most 64 MiB of native bytes (4 MiB/source).
const MAX_RECORDED_INPUTS=10000; // Existing protected component input ceiling.
const OBSERVATION_OWNER_KEYS=['task','id','birth','watch','sig','binding','phase','sid','cwd','linked','path','host','ssh','entry','turn','prompt'];
function observationOwner(s){return Object.freeze({...Object.fromEntries(OBSERVATION_OWNER_KEYS.map(k=>[k,s[k]])),slots:Object.freeze([...s.slots]),ring_key:s.ring.key,ring_head_seq:s.ring.proof?.head_seq??null});}
// The route creates project/tasks read views per poll; each fresh ticket still
// fences that view. Only data for the same Task and exact source epoch is reused.
function sameObservationOwner(a,b){return OBSERVATION_OWNER_KEYS.every(k=>a[k]===b[k])&&a.slots.every((v,i)=>v===b.slots[i])&&a.ring_key===b.ring.key&&a.ring_head_seq===(b.ring.proof?.head_seq??null);}
function freezeObservation(value){if(value&&typeof value==='object'){for(const v of Object.values(value))freezeObservation(v);Object.freeze(value);}return value;}

function create({isTaskCurrent,ring,homeDir=os.homedir(),now=Date.now,recordingObserver=null}={}){
 const failures=new WeakMap(),tickets=new WeakMap(),owners=new WeakMap(),cohorts=new WeakMap(),observations=new Map(),recordedInputs=new Set();let closed=false;
 function scope(project,task){if(closed||typeof isTaskCurrent!=='function'||isTaskCurrent(task)!==true)C.fail('current owner required');const id=own(task,'id'),birth=own(task,'created_at'),watch=watchOf(task),list=own(project,'tasks');if(!selected(watch)||!members(project,task,list,id)||typeof id!=='string'||!id||!Number.isFinite(Date.parse(birth)))C.fail('selected owner');const sig=view(watch),binding=C.H(require('./live_feed_archive_store').bindingKeyForWatch(watch)),sid=own(watch,'session_id'),cwd=own(watch,'workspace_path'),linked=own(watch,'linked_at');if(!UUID.test(sid)||own(watch,'sessionId')!=null&&own(watch,'sessionId')!==sid||!path.isAbsolute(cwd)||!Number.isFinite(Date.parse(linked))||Date.parse(linked)<Date.parse(birth))C.fail('source identity');const ssh=own(watch,'source')==='ssh',host=ssh?own(watch,'host'):null;let expected=path.join(homeDir,'.claude','projects',cwd.replace(/[^a-zA-Z0-9]/g,'-'),sid+'.jsonl');if(own(watch,'transcript_path')!==expected)C.fail('exact selected path');const entry=ring.ensure(id),turn=own(entry,'turn_id'),prompt=own(entry,'turn_prompt');return{project,task,list,id,birth,watch,sig,binding,phase:phaseView(task),slots:slotsOf(task),sid,cwd,linked,path:expected,host,ssh,entry,turn,prompt,ring:ringState(entry,turn,prompt,cwd,own(watch,'surface'),host)};}
 function current(s,external=true){try{if(closed||external&&isTaskCurrent(s.task)!==true||!members(s.project,s.task,s.list,s.id)||own(s.task,'id')!==s.id||own(s.task,'created_at')!==s.birth||watchOf(s.task)!==s.watch||view(s.watch)!==s.sig||phaseView(s.task)!==s.phase||slotsOf(s.task).some((v,i)=>v!==s.slots[i])||!selected(s.watch)||ring.ensure(s.id)!==s.entry||own(s.entry,'turn_id')!==s.turn||own(s.entry,'turn_prompt')!==s.prompt||!sameRing(s))return false;return true;}catch{return false;}}
 function begin(project,task){try{const t=Object.freeze({});owners.set(t,scope(project,task));return t;}catch{observations.delete(task);return null;}}
 function completeRead(s,buffer,physicalStamp,read,started){
   const jsonl=buffer.toString('utf8');if(!Buffer.from(jsonl).equals(buffer))C.fail('source-utf8');
   const cached=observations.get(s.task);
   const reuse=cached&&cached.stamp===physicalStamp&&cached.data.input.jsonl===jsonl&&sameObservationOwner(cached.owner,s);
   const input=reuse?cached.data.input:nativeSelection(jsonl,s.sid,s.cwd,own(s.watch,'surface')==='cli'?selectedCliProfile(jsonl):null),observed=now();
   if(!Number.isSafeInteger(observed)||observed<started||reuse&&cached.data.report.observed_at_ms>observed||!current(s))return null;
   if(s.ring.echo_at_ms!=null&&!C.isCliTerminalEchoProfile(input.profile))C.fail('unmeasured retained terminal echo profile');
   let data=reuse?cached.data:null;
   if(!data){
    const report=C.build(input,{task_id:s.id,task_created_at:s.birth,linked_at:s.linked,watch_binding_sha256:s.binding},observed);
    if(s.ring.proof&&s.ring.proof.native_prompt_id!==report.native_prompt_id)return null;
    data=freezeObservation({input,report,read:{...read,read_started_at_ms:started,read_finished_at_ms:observed}});
    observations.delete(s.task);observations.set(s.task,{owner:observationOwner(s),stamp:physicalStamp,data});
    while(observations.size>MAX_CACHED_OBSERVATIONS)observations.delete(observations.keys().next().value);
   }
   if(reuse){observations.delete(s.task);observations.set(s.task,cached);}
   failures.delete(s);
   const token=Object.freeze({});tickets.set(token,{s,stamp:physicalStamp,...data});return token;
 }
 async function prepare(project,task,ownerToken=null){
  let fd,s;
  try{
   s=ownerToken?owners.get(ownerToken):scope(project,task);
   if(!s||s.project!==project||s.task!==task||!current(s))return null;
   const started=now();if(!Number.isSafeInteger(started)||s.ring.echo_at_ms!=null&&s.ring.echo_at_ms>started||!current(s))return null;
   const parent=path.dirname(s.path);if(await fsp.realpath(parent)!==parent)C.fail('symlink-parent');if(!current(s))return null;
   const before=await fsp.lstat(s.path);
   if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1||before.uid!==process.getuid()||before.size<1||before.size>4*1024*1024)C.fail('source-size/type');
   fd=await fsp.open(s.path,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);const opened=await fd.stat();if(stamp(opened)!==stamp(before))C.fail('open-identity');
   const buffer=Buffer.alloc(opened.size);let offset=0;
   while(offset<buffer.length){const r=await fd.read(buffer,offset,buffer.length-offset,offset);if(!r.bytesRead)C.fail('short-read');offset+=r.bytesRead;}
   const after=await fd.stat(),last=await fsp.lstat(s.path);
   if(stamp(before)!==stamp(after)||stamp(after)!==stamp(last)||!current(s)||await fsp.realpath(parent)!==parent)C.fail('unstable-source');
   return completeRead(s,buffer,stamp(last),{path:s.path,stat_before:statView(before),stat_open:statView(opened),stat_fd_after:statView(after),stat_path_after:statView(last),open_flags:fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW,start_offset:0,end_offset:buffer.length,full_file_prefix:true,capped:false,complete_lines:true},started);
  }catch(error){
   observations.delete(task);
   // Reuse the existing source-attempt diagnostic channel; never include bytes,
   // paths or provider text in a refusal reason. This grants no source authority.
   const message=typeof error?.message==='string'?error.message:'';
   const reason=/^ClaudeLocalNativeUsage: [A-Za-z0-9: -]{1,180}$/.test(message)?message.slice('ClaudeLocalNativeUsage: '.length):'native-source-read-failed';
   if(s&&current(s))failures.set(s,reason);
   try{if(!closed&&typeof recordingObserver==='function')recordingObserver('retained-source-attempt',{source_kind:C.ROLE,task_id:own(task,'id'),source_error:reason});}catch{}
   return null;
  }
  finally{try{await fd?.close();}catch{}}
 }
 function stageCohort(items){
  // Configured callbacks belong to the early service phase, before any shared
  // provider's final source/owner fences. The result is a private one-use ticket.
  const staged=items.map(({owner,input,row})=>{
   const t=tickets.get(input),s=owner?owners.get(owner):t?.s;
   if(t)tickets.delete(input);
   let accepted=false;try{accepted=!!s&&current(s);}catch{}
   return{s,t,original:row,accepted,sourceError:s&&failures.get(s)};
  });
  const ticket=Object.freeze({});cohorts.set(ticket,staged);return ticket;
 }
 function finalizeCohort(ticket,bindings=[]){
  // PASSIVE ONLY: no configured owner callback, source read or clock sample.
  const staged=cohorts.get(ticket);cohorts.delete(ticket);
  const invalid=new Set(),receipts=new Map();if(!staged)return{invalid,receipts};
  const rows=new Map(),duplicates=new Set();
  for(const binding of bindings){
   if(rows.has(binding.original))duplicates.add(binding.original);
   rows.set(binding.original,binding.row);
  }
  for(const binding of bindings)if(duplicates.has(binding.original))invalid.add(binding.row);
  for(const x of staged){
   x.row=rows.get(x.original);if(!x.row||duplicates.has(x.original)||!x.t||x.t.s!==x.s)continue;
   try{x.file=fs.realpathSync(path.dirname(x.s.path))===path.dirname(x.s.path)&&stamp(fs.lstatSync(x.s.path))===x.t.stamp;}catch{x.file=false;}
  }
  for(const x of staged){
   const {s,t,row}=x;if(!row||duplicates.has(x.original))continue;
   if(!s||!x.accepted||!current(s,false)){invalid.add(row);continue;}
   if(row.task_id!==s.id||row.session_key!==s.sid||row.provider!=='claude'||row.surface!==own(s.watch,'surface')||row.watch_linked_at!==s.linked||row.watch_binding_sha256!==s.binding||row.watch_execution_mode!==(own(s.watch,'execution_mode')||'')||row.turn_id!==s.turn||row.lifecycle?.cwd!==s.cwd||!C.localRoute(row,{session_id:s.sid,cwd:s.cwd,transcript_path:s.path,surface:own(s.watch,'surface')}))continue;
   if(x.sourceError){row.lifecycle.source_error='Claude native usage unavailable ('+x.sourceError+')';continue;}
   if(!t||t.s!==s||!x.file)continue;
   const joined=ringRow(s,row);if(!joined)continue;row.lifecycle.usage={...(row.lifecycle.usage||{}),claude_native_usage:JSON.parse(JSON.stringify(t.report))};receipts.set(row,{...t,retained_ring:joined.proof});
  }
  return{invalid,receipts};
 }
 function finalize(token,row){const ticket=stageCohort([{input:token,row}]);return finalizeCohort(ticket,[{original:row,row}]).receipts.get(row)||null;}
 function publication(t,row,publicationClock){if(closed||!t||!C.equalNumbers(t.report,row.lifecycle?.usage?.claude_native_usage||{}))return;const R=require('./production_recording');if(!R.productionRecordingMembership(recordingObserver,t.s.id))return;const input={source_kind:C.ROLE,task_id:t.s.id,owner:{task_id:t.s.id,task_created_at:t.s.birth,linked_at:t.s.linked,watch_binding_sha256:t.s.binding},native_input:t.input,observed_at_ms:t.report.observed_at_ms,read:t.read,report:t.report,...(t.retained_ring?{retained_ring:t.retained_ring}:{})};const text=JSON.stringify(input),inputHash=C.H(text);if(!recordedInputs.has(inputHash)){const chunks=Buffer.from(text).toString('base64').match(/.{1,32768}/g);for(let i=0;i<chunks.length;i++)R.observeLocalNativeUsageRecording(recordingObserver,{source_kind:C.ROLE,task_id:t.s.id,input_sha256:inputHash,index:i,count:chunks.length,chunk_b64:chunks[i]},()=>true);}if(!R.productionRecordingMembership(recordingObserver,t.s.id))return;R.observeLocalNativeUsageRecording(recordingObserver,{source_kind:C.ROLE,task_id:t.s.id,publication:{input_sha256:inputHash,publication_clock:publicationClock,report:row.lifecycle.usage.claude_native_usage}},()=>true);if(R.productionRecordingMembership(recordingObserver,t.s.id)){recordedInputs.add(inputHash);while(recordedInputs.size>MAX_RECORDED_INPUTS)recordedInputs.delete(recordedInputs.values().next().value);}}
 return Object.freeze({begin,prepare,stageCohort,finalize,finalizeCohort,publication,close(){closed=true;observations.clear();recordedInputs.clear();}});
}
module.exports={create,nativeSelection,pluginNativeAttachment,pluginStopTerminal};
