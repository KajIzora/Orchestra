'use strict';
// Private publication adjunct for one optional metadata subset and optional consented own directive. Serialized DTOs,
// recorder flags and ring-level publish results cannot mint a live contribution.
const F=require('./claude_cli310_fork_metadata'),sourceTransport=require('./claude_cli_child_source_transport');
const recordingTransports=new WeakMap();
const held=new WeakMap(),levels=new WeakMap(),lifecycles=new WeakMap(),stages=new WeakMap(),bodyEpochs=new WeakMap();
const epoch=task=>bodyEpochs.get(task)||0;
function revokeBodies(task){if(task&&typeof task==='object')bodyEpochs.set(task,epoch(task)+1);}
const copy=x=>JSON.parse(JSON.stringify(x)),same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
function own(o,k){if(!o||typeof o!=='object'||require('node:util').types.isProxy(o))throw Error('owner object');const d=Object.getOwnPropertyDescriptor(o,k);if(d&&!Object.hasOwn(d,'value'))throw Error('owner accessor');return d?.value;}
function selected(t){return own(t,'watch_tracking')||own(t,'cursor_tracking')||own(t,'paused_watch_tracking')||(own(t,'watch_finished')?own(t,'completed_watch_tracking'):null)||(own(own(t,'completed_watch_tracking')||{},'clear_cancelled')?own(t,'completed_watch_tracking'):null);}

// Query birth comes only from a successfully acquired private native proof.
// This is not a body lease: every later value needs a new complete physical read.
const cohorts=new WeakMap(),resumeTickets=new WeakMap(),resumes=new WeakMap();
// watch_first_linked_at: the link's own instant the canonical re-arm keeps once before linked_at moves (lib/watch_link_epoch.js).
const canonicalMutable=new Set(['linked_at','last_seen_at','last_error','ordinary_content_optin','clear_gate','clear_reason','clear_signal_at','clear_event_name','clear_tool_use_id','clear_session_id','clear_cancelled','clear_cancelled_at','ask_question_hint','ask_question_hint_at','hook_completion_hint','hook_completion_hint_at','completion_hint_at','hook_hint_floor_at','watch_first_linked_at']);
function stableScope(w){F.inert(w);if(!F.local(w)||w.clear_cancelled===true||w.last_error!=null&&w.last_error!=='')throw Error('resume scope');F.watchView(w);
 // The real poller's rememberCodexAnsweredGate clears this field on every
 // provider before canonical resume. Only its empty neutral value is harmless;
 // a foreign ID, type or accessor must never become Claude continuity authority.
 if(Object.hasOwn(w,'codex_gate_scan_call_id')&&w.codex_gate_scan_call_id!=='')throw Error('resume gate cleanup');
 return JSON.stringify(Object.fromEntries(Object.entries(w).filter(([k])=>!canonicalMutable.has(k)&&k!=='codex_gate_scan_call_id')));}
function birthCurrent(h){try{const fs=require('node:fs');for(const key of ['parent','child']){const v=h.input[key],s=fs.lstatSync(v.path);if(!s.isFile()||s.isSymbolicLink()||s.uid!==process.getuid()||s.nlink!==1||(s.mode&0o022)||s.dev!==v.before.dev||s.ino!==v.before.ino||s.size<v.bytes.size||fs.realpathSync(v.path)!==v.path)return false;}return true;}catch{return false;}}
function permissionPrefixCurrent(h){try{const fs=require('node:fs');for(const key of ['parent','child']){const v=h.input[key],s=fs.lstatSync(v.path);if(!s.isFile()||s.isSymbolicLink()||s.uid!==process.getuid()||s.nlink!==1||(s.mode&0o022)||s.dev!==v.before.dev||s.ino!==v.before.ino||s.size<v.bytes.size||fs.realpathSync(v.path)!==v.path)return false;const fd=fs.openSync(v.path,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);try{const a=fs.fstatSync(fd),b=Buffer.alloc(v.bytes.size);if(a.dev!==s.dev||a.ino!==s.ino||fs.readSync(fd,b,0,b.length,0)!==b.length||F.hash(b)!==v.bytes.sha256)return false;const z=fs.fstatSync(fd),p=fs.lstatSync(v.path);if(a.dev!==z.dev||a.ino!==z.ino||a.size!==z.size||a.mtimeMs!==z.mtimeMs||a.ctimeMs!==z.ctimeMs||p.dev!==a.dev||p.ino!==a.ino)return false;}finally{fs.closeSync(fd);}}return true;}catch{return false;}}
function birthQueryCurrent(h,watch){try{F.inert(h.prompt);return own(h.task,'id')===h.taskId&&own(h.task,'created_at')===h.generation&&selected(h.task)===watch&&stableScope(watch)===stableScope(h.scopeWatch)&&own(h.entry,'turn_id')===h.turn&&own(h.entry,'turn_prompt')===h.prompt&&JSON.stringify(h.prompt)===h.promptView&&h.scopeRingEnsure()===h.entry&&h.scopeRingChildren().some(c=>c.id===h.childId&&!['cancelled','unknown'].includes(c.state))&&birthCurrent(h);}catch{return false;}}
function answeredOwnQuestion(h,requireSourceAnswer=false){try{
 const events=own(h.entry,'events');F.inert(events);
 const rows=F.parse(Buffer.from(h.input.child.bytes.base64,'base64').toString('utf8')),asks=[];
 for(const r of rows)if(r.type==='assistant')for(const b of Array.isArray(r.message?.content)?r.message.content:[])if(b.type==='tool_use'&&b.name==='AskUserQuestion')asks.push({r,b});
 if(asks.length!==1)return null;const {r:native,b:ask}=asks[0],gates=events.filter(e=>e.agent_id===h.childId&&['gate_open','gate_answered'].includes(e.kind)),open=gates.filter(e=>e.kind==='gate_open').at(-1),answer=gates.at(-1);
 const call=e=>{if(!e||e.manual||e.source!=null||e.claude_question_tool_use_id!==ask.id)return false;
  // The gate's child query UUID, root query UUID, prompt ID and parent Agent
  // call are distinct namespaces. Reuse the source-family alias predicate.
  F.aliases(e,{sid:h.scopeWatch.session_id,cwd:h.scopeWatch.workspace_path,host:h.scopeWatch.host||'',childId:h.childId,query:h.childQueryUuid,parentQuery:h.facts.query_uuid,parentToolUseId:h.facts.parent_tool_use_id,prompt:h.facts.native_prompt_id});
  return Object.keys(e).every(k=>!['gateid','gatecallid','callid','toolcallid','tooluseid','claudequestiontooluseid'].includes(k.replace(/[_-]/g,'').toLowerCase())||e[k]===ask.id);};
 if(!call(open)||open.gate_kind!=='question'||!call(answer)||answer.kind!=='gate_answered'||!Number.isSafeInteger(open.seq)||!Number.isSafeInteger(answer.seq)||answer.seq<=open.seq
  ||gates.filter(e=>e.seq>open.seq).length!==1||!same(open.questions,h.normalizeQuestions(ask.input?.questions)))return null;
 const nativeAnswers=rows.filter(r=>r.type==='user'&&r.parentUuid===native.uuid&&r.sourceToolAssistantUUID===native.uuid&&r.promptId===h.facts.native_prompt_id&&Array.isArray(r.message?.content)&&r.message.content.some(b=>b.type==='tool_result'&&b.tool_use_id===ask.id&&b.is_error!==true));
 if(requireSourceAnswer&&nativeAnswers.length!==1)return null;
 if(nativeAnswers.length){const answers=h.normalizeAnswers(nativeAnswers[0].toolUseResult?.answers);if(nativeAnswers.length!==1||!answers||!same(answer.answers,answers))return null;}
 return F.hash(JSON.stringify([open.seq,ask.id,open.questions,answer.seq,answer.answers]));
 }catch{return null;}}

function prepareQuestionResume(task,watch){try{F.inert(watch);const marker=own(task,'watch_finished');F.inert(marker);if(own(task,'paused_watch_tracking')!==watch||marker?.needs_input!==true||marker.gate_kind!=='question'||watch.clear_gate!=='question')return null;const entries=[];for(const h of cohorts.get(task)?.values()||[]){if(h.watch!==watch||h.questionResume||watch.linked_at!==h.scopeWatch.linked_at||!birthQueryCurrent(h,watch)||!answeredOwnQuestion(h))continue;const rows=F.parse(Buffer.from(h.input.child.bytes.base64,'base64').toString('utf8')),calls=[];for(const r of rows)if(r.type==='assistant')for(const b of Array.isArray(r.message?.content)?r.message.content:[])if(b.type==='tool_use'&&b.name==='AskUserQuestion')calls.push(b);if(calls.length!==1)continue;entries.push({h,question:calls[0].id,before:watch.linked_at,scope:stableScope(watch)});}if(!entries.length)return null;const ticket=Object.freeze({});resumeTickets.set(ticket,{task,watch,entries});return ticket;}catch{return null;}}
function commitQuestionResume(ticket,task,watch,canonicalLinkedAt){const value=resumeTickets.get(ticket);resumeTickets.delete(ticket);if(!value||value.task!==task||value.watch!==watch)return;try{if(own(task,'watch_tracking')!==watch||own(task,'paused_watch_tracking')||own(task,'watch_finished')||own(watch,'linked_at')!==canonicalLinkedAt)return;const records=new Map();for(const x of value.entries){const h=x.h;if(stableScope(watch)!==x.scope||!birthQueryCurrent(h,watch)||!answeredOwnQuestion(h)||Date.parse(watch.linked_at)<=Date.parse(x.before))continue;const prefix=k=>({dev:h.input[k].before.dev,ino:h.input[k].before.ino,size:h.input[k].bytes.size,sha256:h.input[k].bytes.sha256}),q={kind:F.RESUME,task_id:h.taskId,task_created_at:h.generation,session_id:h.scopeWatch.session_id,child_id:h.childId,parent_tool_use_id:h.facts.parent_tool_use_id,root_query_uuid:h.facts.query_uuid,native_prompt_id:h.facts.native_prompt_id,bootstrap_uuid:h.childQueryUuid,question_tool_use_id:x.question,old_linked_at:x.before,new_linked_at:watch.linked_at,birth_parent:prefix('parent'),birth_child:prefix('child')};F.queryWatch(watch,q);records.set(h.childId,{h,watch,scope:x.scope,q,gateSignature:answeredOwnQuestion(h)});}if(records.size)resumes.set(task,records);}catch{/* a failed transition creates no continuity */}}
function carryQuestionResume(task,priorWatch,nextWatch,role){try{require('./claude_cli310_child_window').carryOwner(task,priorWatch,nextWatch,role,stableScope);carryWakeResume(task,priorWatch,nextWatch,role);const map=resumes.get(task);if(!map)return;
 // GET /api/state normalizes an absent active watch even after a valid completed
 // carry. Preserve only that same completed continuation; null is no transition.
 if(role==='active'&&priorWatch==null&&nextWatch==null){const completed=own(task,'completed_watch_tracking'),marker=own(task,'watch_finished');F.inert(completed);F.inert(marker);for(const[id,r]of map){if(r.watch!==completed||own(marker,'needs_input')!==false||own(r.watch,'clear_cancelled')===true||own(r.watch,'linked_at')!==r.q.new_linked_at||!birthQueryCurrent(r.h,r.watch)||answeredOwnQuestion(r.h)!==r.gateSignature)map.delete(id);}return;}
 const expected=role==='completed'?own(task,'completed_watch_tracking'):own(task,'watch_tracking');if(expected!==nextWatch)return;for(const [id,r]of map){if(r.watch!==priorWatch||!nextWatch||stableScope(nextWatch)!==r.scope||nextWatch.linked_at!==r.q.new_linked_at||role==='completed'&&(own(task,'watch_finished')?.needs_input!==false||nextWatch.clear_cancelled===true)){map.delete(id);continue;}r.watch=nextWatch;}}catch{resumes.delete(task);}}
function revokeQuestionResume(task){pendingPermissions.delete(task);cohorts.delete(task);resumes.delete(task);wakes.delete(task);permissionOwners.delete(task);}
function revokePermissionContinuations(ring,task){pendingPermissions.delete(task);try{const c=permissionControllers.get(ring);if(c&&c.getTask(own(task,'id'))===task)c.registry.revoke(own(task,'id'));}catch{/* unsafe registry remains refused */}revokeQuestionResume(task);}
function questionResume(scope){try{const {ring,task,watch,childId}=scope,r=resumes.get(task)?.get(childId);if(!r||r.h.ring!==ring||selected(task)!==watch)return null;if(r.watch!==watch||stableScope(watch)!==r.scope||watch.linked_at!==r.q.new_linked_at||!birthQueryCurrent(r.h,watch)||answeredOwnQuestion(r.h)!==r.gateSignature){resumes.get(task)?.delete(childId);return null;}const current=()=>{try{return resumes.get(task)?.get(childId)===r&&r.watch===watch&&stableScope(watch)===r.scope&&watch.linked_at===r.q.new_linked_at&&birthQueryCurrent(r.h,watch)&&answeredOwnQuestion(r.h)===r.gateSignature;}catch{return false;}};return{value:copy(r.q),current};}catch{return null;}}

// hold-v2 child wake. The SubagentStart re-arm of the finished Watch names the
// restarting child; only that child can get a role, and any other re-arm (a
// human prompt, a sibling's start) gives none. That re-arm moves linked_at past
// the owning human; the old link's publications stay refused. A child whose
// binding is current under the finished Watch at that boundary gets a private
// wake role for the new link of the SAME Watch object and stable scope. The
// role transfers no value: the next physical read re-qualifies the child's own
// native records (F.facts) and publishes them for the new link. A relink to
// another session, transcript or scope, a new human, or any later relink has no
// role, so nothing published before the relink is ever served after it.
const wakeTickets=new WeakMap(),wakes=new WeakMap();
function prepareWakeResume(task,watch,childId){try{F.inert(watch);const marker=own(task,'watch_finished');F.inert(marker);
 if(typeof childId!=='string'||!/^[A-Za-z0-9_.:-]{1,200}$/.test(childId)||own(task,'completed_watch_tracking')!==watch||own(task,'watch_tracking')||own(task,'paused_watch_tracking')||!marker||marker.needs_input!==false||watch.clear_cancelled===true||!F.local(watch))return null;
 const entries=[];for(const h of cohorts.get(task)?.values()||[]){if(h.childId!==childId||h.watch!==watch||h.questionResume||h.permissionResume||!F.ordinary317Profile(h.facts.profile)||watch.linked_at!==h.scopeWatch.linked_at||h.wakeResume&&h.wakeResume.new_linked_at!==watch.linked_at||!ownerCurrent(h)||!birthQueryCurrent(h,watch))continue;entries.push({h,before:watch.linked_at,doneAt:own(marker,'at'),scope:stableScope(watch)});}
 if(!entries.length)return null;const ticket=Object.freeze({});wakeTickets.set(ticket,{task,watch,entries});return ticket;}catch{return null;}}
function commitWakeResume(ticket,task,watch,canonicalLinkedAt){const value=ticket&&wakeTickets.get(ticket);if(ticket)wakeTickets.delete(ticket);if(!value||value.task!==task||value.watch!==watch)return;try{
 if(own(task,'watch_tracking')!==watch||own(task,'paused_watch_tracking')||own(task,'watch_finished')||own(watch,'linked_at')!==canonicalLinkedAt)return;
 const records=new Map();for(const x of value.entries){const h=x.h;if(stableScope(watch)!==x.scope||!birthCurrent(h)||Date.parse(watch.linked_at)<=Date.parse(x.before))continue;
  const prefix=k=>({dev:h.input[k].before.dev,ino:h.input[k].before.ino,size:h.input[k].bytes.size,sha256:h.input[k].bytes.sha256}),first=F.parse(Buffer.from(h.input.child.bytes.base64,'base64').toString('utf8'))[0];
  const q={kind:F.WAKE_RESUME,task_id:h.taskId,task_created_at:h.generation,session_id:h.scopeWatch.session_id,child_id:h.childId,parent_tool_use_id:h.facts.parent_tool_use_id,root_query_uuid:h.facts.query_uuid,native_prompt_id:h.facts.native_prompt_id,bootstrap_uuid:first.uuid,birth_linked_at:h.wakeResume?.birth_linked_at??x.before,previous_linked_at:x.before,done_at:new Date(Date.parse(x.doneAt)).toISOString(),new_linked_at:watch.linked_at,birth_parent:prefix('parent'),birth_child:prefix('child')};
  F.queryWatch(watch,q);records.set(h.childId,{h,watch,scope:x.scope,q});}
 if(records.size)wakes.set(task,records);else wakes.delete(task);}catch{wakes.delete(task);}}
// Every read re-checks the physical source identity the role was born on.
function wakeCurrent(r,task,watch){return wakes.get(task)?.get(r.h.childId)===r&&r.watch===watch&&selected(task)===watch&&own(task,'id')===r.h.taskId&&own(task,'created_at')===r.h.generation&&stableScope(watch)===r.scope&&own(watch,'linked_at')===r.q.new_linked_at&&birthCurrent(r.h);}
function wakeResume(scope){try{const {ring,task,watch,childId}=scope,r=wakes.get(task)?.get(childId);if(!r||r.h.ring!==ring||!wakeCurrent(r,task,watch))return null;return{value:copy(r.q),current:()=>{try{return wakeCurrent(r,task,watch);}catch{return false;}}};}catch{return null;}}
// The same normalization/completion boundaries that carry a question resume.
function carryWakeResume(task,priorWatch,nextWatch,role){try{const map=wakes.get(task);if(!map||role==='active'&&priorWatch==null&&nextWatch==null)return;
 const expected=role==='completed'?own(task,'completed_watch_tracking'):own(task,'watch_tracking');if(expected!==nextWatch)return;
 for(const [id,r]of map){if(r.watch!==priorWatch)continue;if(!nextWatch||stableScope(nextWatch)!==r.scope||own(nextWatch,'linked_at')!==r.q.new_linked_at||role==='completed'&&(own(task,'watch_finished')?.needs_input!==false||nextWatch.clear_cancelled===true)){map.delete(id);continue;}r.watch=nextWatch;}}catch{wakes.delete(task);}}

// The controller is scoped to this server's ring and private instance data.
// Neither captured JSON nor a caller's resume flag can create a registration.
const permissionControllers=new WeakMap(),permissionTickets=new WeakMap(),permissionOwners=new WeakMap(),canonicalPermissions=new WeakMap(),pendingPermissions=new Map();
function configurePermissionContinuations(ring,{dataDir,getTask,homeDir=require('node:os').homedir()}){if(typeof getTask!=='function')throw Error('current task resolver');const registry=require('./claude_cli317_permission_registry').createRegistry(dataDir);permissionControllers.set(ring,{registry,getTask,homeDir});}
function permissionRecord(c,task,watch,childId){if(!c||c.getTask(own(task,'id'))!==task||selected(task)!==watch)return null;const r=c.registry.get(own(task,'id'),own(task,'created_at'),childId);if(!r||r.scope!==F.hash(stableScope(watch))||r.watch_sha256!==F.hash(JSON.stringify([stableScope(watch),watch.linked_at]))||r.resume.new_linked_at!==watch.linked_at)return null;F.queryWatch(watch,r.resume);return r;}
function rootSubmit(h,hooks){try{const rows=hooks.filter(e=>own(own(e,'body'),'hook_event_name')==='UserPromptSubmit'&&own(e.body,'session_id')===h.scopeWatch.session_id);if(rows.length!==1)return null;const e=rows[0],b=e.body;F.inert(e);F.aliases(b,{sid:h.scopeWatch.session_id,cwd:h.scopeWatch.workspace_path,host:h.scopeWatch.host||'',prompt:h.facts.native_prompt_id,query:h.facts.query_uuid,root:true});if(b.session_id!==h.scopeWatch.session_id||b.transcript_path!==h.scopeWatch.transcript_path||b.cwd!==h.scopeWatch.workspace_path||b.prompt_id!==h.facts.native_prompt_id||!Number.isSafeInteger(e.t_ms)||e.t_ms<Date.parse(h.permissionResume?.birth_linked_at??h.scopeWatch.linked_at))return null;const human=F.parse(Buffer.from(h.input.parent.bytes.base64,'base64').toString()).find(r=>r.uuid===h.facts.query_uuid);if(!human||Object.hasOwn(b,'prompt')&&b.prompt!==human.message.content)return null;return F.hash(JSON.stringify(e));}catch{return null;}}
function permissionBirthCurrent(h,watch){if(!h.permissionCold)return birthQueryCurrent(h,watch)&&permissionPrefixCurrent(h);try{return h.c.getTask(own(h.task,'id'))===h.task&&own(h.task,'id')===h.taskId&&own(h.task,'created_at')===h.generation&&selected(h.task)===watch&&stableScope(watch)===stableScope(h.scopeWatch)&&permissionPrefixCurrent(h)&&rootSubmit(h,h.hooks)===h.rootSignature;}catch{return false;}}
function coldPermissionBirth(c,ring,task,watch,hooks){try{
 if(!Array.isArray(hooks)||hooks.length>5000)return null;const requests=hooks.filter(e=>own(own(e,'body'),'hook_event_name')==='PermissionRequest'&&own(e.body,'session_id')===watch.session_id&&own(e,'t_ms')>Date.parse(watch.linked_at)),children=[...new Set(requests.map(e=>own(e.body,'agent_id')).filter(v=>typeof v==='string'&&v))];if(children.length!==1)return null;const childId=children[0],scope=stableScope(watch),link=watch.linked_at,generation=own(task,'created_at'),taskId=own(task,'id'),current=()=>c.getTask(taskId)===task&&own(task,'created_at')===generation&&selected(task)===watch&&stableScope(watch)===scope&&watch.linked_at===link;
 const source=require('./claude_child_fork_parent_source'),at=Date.now(),proof=source.acquireSync({task,watch,childId,homeDir:c.homeDir,now:()=>at,current}),custody=source.cli310Custody(proof,{task,watch,childId,acquiredAt:at});if(!custody)return null;const input=custody.input,parentText=Buffer.from(input.parent.bytes.base64,'base64').toString(),childText=Buffer.from(input.child.bytes.base64,'base64').toString(),metaText=Buffer.from(input.meta.bytes.base64,'base64').toString(),parentToolUseId=JSON.parse(metaText).toolUseId,prior=permissionRecord(c,task,watch,childId),facts=F.facts({parentText,childText,metaText,watch,childId,parentToolUseId,observedAt:at,permissionResume:prior?.resume});if(!F.local(watch)||!F.ordinary317Profile(facts.profile)||!source.current(proof,{task,watch,childId,acquiredAt:at}))return null;
 const h={permissionCold:true,c,ring,task,taskId,generation,watch,scopeWatch:copy(watch),childId,facts,input,hooks,permissionResume:prior?.resume,permissionPassive:prior?()=>c.registry.current(prior):undefined};h.rootSignature=rootSubmit(h,hooks);if(!h.rootSignature||!permissionBirthCurrent(h,watch))return null;return h;
 }catch{return null;}}

function permissionPeerPrompt(prompt,r,input,watch,childId){try{if(!input)return false;const parentText=Buffer.from(input.parent.bytes.base64,'base64').toString(),facts=F.facts({parentText,childText:Buffer.from(input.child.bytes.base64,'base64').toString(),metaText:Buffer.from(input.meta.bytes.base64,'base64').toString(),watch,childId,parentToolUseId:r.resume.parent_tool_use_id,observedAt:input.at_ms,permissionResume:r.resume});return F.rootPromptRole(prompt,facts,parentText).kind==='peer';}catch{return false;}}
function permissionOwner(ring,task,watch,childId,input){try{const c=permissionControllers.get(ring),r=permissionRecord(c,task,watch,childId);if(!r)return null;const entry=ring.ensure(task.id),prompt=own(entry,'turn_prompt');F.inert(prompt);if(prompt?.kind!=='prompt'||prompt.agent_id||!['human','autonomous_child_handback'].includes(prompt.prompt_origin)||(prompt.native_prompt_id!==r.resume.native_prompt_id&&!permissionPeerPrompt(prompt,r,input,watch,childId))||!ring.subagentSnapshot(task.id).some(a=>a.id===childId&&!['cancelled','unknown'].includes(a.state)))return null;return{c,r,entry,prompt};}catch{return null;}}
function permissionResume(scope){const {ring,task,watch,childId,input}=scope;finishHistoricalPermission(ring,task,watch);const o=permissionOwner(ring,task,watch,childId,input);if(!o)return null;permissionOwners.set(task,o.c);return{value:copy(o.r.resume),current:()=>{const n=permissionOwner(ring,task,watch,childId,input);return !!n&&n.c===o.c&&same(n.r,o.r)&&n.entry===o.entry&&n.prompt===o.prompt;}};}
function permissionEvidence(h,hooks,gateOnly=false){try{
 const rows=F.parse(Buffer.from(h.input.child.bytes.base64,'base64').toString()),first=rows[0],scope={sid:h.scopeWatch.session_id,cwd:h.scopeWatch.workspace_path,host:h.scopeWatch.host||'',childId:h.childId,parentToolUseId:h.facts.parent_tool_use_id,prompt:first.promptId},calls=[];
 if(!Array.isArray(hooks)||hooks.length>5000)return null;
 for(const r of rows)if(r.type==='assistant')for(const b of Array.isArray(r.message?.content)?r.message.content:[])if(b.type==='tool_use')calls.push({r,b});
 const check=v=>{const z={...v},version=F.factsNativeVersion(h.facts);for(const [key,value]of Object.entries(z))if(['version','nativeversion','sdkversion','claudecodeversion'].includes(key.replace(/[_-]/g,'').toLowerCase())&&!require('./claude_native_session_usage').sameBuild(value,version))throw Error('permission source version');if((z.hook_event_name??z.event_name)==='ToolDecision'){if(z.hook_event_name&&z.event_name&&z.hook_event_name!==z.event_name)throw Error('decision event aliases');delete z.source;}if(Object.hasOwn(z,'parent_agent_id')){if(z.parent_agent_id!==h.scopeWatch.session_id)throw Error('foreign native parent');delete z.parent_agent_id;}F.aliases(z,scope);};
 const sources=x=>{const pre=hooks.filter(z=>own(own(z,'body'),'hook_event_name')==='PreToolUse'&&own(z.body,'tool_use_id')===x.b.id),requests=hooks.filter(z=>own(own(z,'body'),'hook_event_name')==='PermissionRequest'&&own(z.body,'agent_id')===h.childId&&own(z.body,'tool_name')===x.b.name&&(F.inert(own(z.body,'tool_input')),same(own(z.body,'tool_input'),x.b.input)));
  if(pre.length!==1||requests.length!==1)return null;for(const z of [pre[0],requests[0]]){F.inert(z);check(z.body);if(z.body.agent_id!==h.childId||z.body.session_id!==h.scopeWatch.session_id||z.body.transcript_path!==h.scopeWatch.transcript_path||z.body.cwd!==h.scopeWatch.workspace_path||z.body.prompt_id!==first.promptId||z.body.tool_name!==x.b.name||!same(z.body.tool_input,x.b.input)||!Number.isSafeInteger(z.seq)||!Number.isSafeInteger(z.t_ms)||z.t_ms<=Date.parse(h.scopeWatch.linked_at))return null;}
  const p=pre[0],q=requests[0];return p.seq<q.seq&&p.t_ms<=q.t_ms&&Date.parse(x.r.timestamp)<=p.t_ms?{p,q}:null;};
 const out=[];
 if(gateOnly){for(const x of calls){const v=sources(x);if(v)out.push({x,signature:F.hash(JSON.stringify([v.p,v.q]))});}}
 else for(const e of hooks.filter(e=>(own(own(e,'body'),'hook_event_name')??own(own(e,'body'),'event_name'))==='ToolDecision'&&calls.some(x=>x.b.id===own(e.body,'tool_use_id'))&&own(e,'t_ms')>Date.parse(h.scopeWatch.linked_at))){F.inert(e);const b=e.body,x=calls.find(x=>x.b.id===b.tool_use_id);if(!x||b.decision!=='accept'||b.source!=='user_temporary'||b.signal_source!=='claude_code_otel'||b.agent_id!==h.childId||b.tool_name!==x.b.name||b.transcript_path!==h.scopeWatch.transcript_path||b.workspace_path!==h.scopeWatch.workspace_path)return null;check(b);const v=sources(x);if(!v)return null;const {p,q}=v,d=Date.parse(b.decision_at);if(!Number.isSafeInteger(e.seq)||!Number.isSafeInteger(e.t_ms)||q.seq>=e.seq||q.t_ms>e.t_ms||!Number.isSafeInteger(d)||new Date(d).toISOString()!==b.decision_at||Date.parse(x.r.timestamp)>d||d>e.t_ms)return null;
  out.push({x,signature:F.hash(JSON.stringify([p,q,e])),approval:{decision:'accept',source:'user_temporary',decision_at:b.decision_at,observed_at_ms:e.t_ms,pre_observed_at_ms:p.t_ms,request_observed_at_ms:q.t_ms}});
 }
 return out.length===1?out[0]:null;
 }catch{return null;}}
function preparePermissionResume(ring,task,watch,hooks){try{const c=permissionControllers.get(ring),marker=own(task,'watch_finished');F.inert(marker);if(!c||c.getTask(own(task,'id'))!==task||own(task,'paused_watch_tracking')!==watch||marker?.needs_input!==true||marker.gate_kind!=='permission'||watch.clear_gate!=='permission')return null;const entries=[];
 const add=h=>{if(!h||h.ring!==ring||h.watch!==watch||!F.ordinary317Profile(h.facts.profile)||h.scopeWatch.linked_at!==watch.linked_at||!permissionBirthCurrent(h,watch)||h.permissionResume&&h.permissionPassive?.()!==true)return;const evidence=permissionEvidence(h,hooks)||permissionEvidence(h,hooks,true);if(evidence)entries.push({h,evidence,scope:stableScope(watch),before:watch.linked_at,prior:h.permissionResume?c.registry.get(h.taskId,h.generation,h.childId):null});};
 for(const h of cohorts.get(task)?.values()||[])add(h);if(!entries.length)add(coldPermissionBirth(c,ring,task,watch,hooks));
 if(entries.length!==1)return null;const ticket=Object.freeze({});permissionTickets.set(ticket,{c,ring,task,watch,hooks,entries,pending:!entries[0].evidence.approval});return ticket;}catch{return null;}}
function commitPermissionResume(ticket,ring,task,watch,canonicalLinkedAt){const v=permissionTickets.get(ticket);permissionTickets.delete(ticket);try{if(!v||v.ring!==ring||v.task!==task||v.watch!==watch||v.c!==permissionControllers.get(ring)||v.c.getTask(task.id)!==task||own(task,'watch_tracking')!==watch||own(task,'paused_watch_tracking')||own(task,'watch_finished')||own(watch,'linked_at')!==canonicalLinkedAt)return false;
 if(v.pending){
  if(pendingPermissions.size>=64&&!pendingPermissions.has(task))return false;
  const x=v.entries[0],h=x.h;if(v.entries.length!==1||stableScope(watch)!==x.scope||!permissionBirthCurrent(h,watch)||permissionEvidence(h,v.hooks,true)?.signature!==x.evidence.signature||watch.linked_at===x.before||x.prior&&!v.c.registry.current(x.prior))return false;
  const entry=ring.ensure(own(task,'id')),prompt=own(entry,'turn_prompt');if(prompt&&F.rootPromptRole(prompt,h.facts,Buffer.from(h.input.parent.bytes.base64,'base64').toString()).kind!=='human')return false;
  pendingPermissions.set(task,{v,x,watch,linked:canonicalLinkedAt,entry,turn:own(entry,'turn_id'),prompt,promptView:JSON.stringify(prompt),proof:null,hooks:null});
  return true; // No approval or body is registered until the admitted native ACK exists.
 }
 for(const x of v.entries){const h=x.h;if(stableScope(watch)!==x.scope||!permissionBirthCurrent(h,watch)||permissionEvidence(h,v.hooks)?.signature!==x.evidence.signature||watch.linked_at===x.before||x.prior&&!v.c.registry.current(x.prior))return false;putPermissionRegistration(v,x,x.evidence,watch);}
 return true;}catch{return false;}}
function finishHistoricalPermission(ring,task,watch){const p=pendingPermissions.get(task);if(!p||!p.proof)return false;try{
 const {v,x}=p,h=x.h,history=require('./claude_tool_decision').nativePermissionHistory(p.proof),entry=ring.ensure(own(task,'id')),prompt=own(entry,'turn_prompt');F.inert(prompt);
 if(!history||v.ring!==ring||v.c!==permissionControllers.get(ring)||v.c.getTask(h.taskId)!==task||own(task,'created_at')!==h.generation||selected(task)!==watch||watch!==p.watch||own(watch,'linked_at')!==p.linked||stableScope(watch)!==x.scope||entry!==p.entry||p.prompt&&(own(entry,'turn_id')!==p.turn||prompt!==p.prompt||JSON.stringify(prompt)!==p.promptView)||own(watch,'clear_cancelled')===true){pendingPermissions.delete(task);return false;}
 if(!prompt||F.rootPromptRole(prompt,h.facts,Buffer.from(h.input.parent.bytes.base64,'base64').toString()).kind!=='human')return false;
 if(h.permissionCold&&rootSubmit(h,p.hooks)!==h.rootSignature)return false;
 const e=permissionEvidence(h,p.hooks),ack=p.hooks.find(e=>same(e.body,history.body));
 if(!e?.approval||!ack||ack.t_ms<history.observed_at_ms||e.x.b.id!==history.body.tool_use_id||Date.parse(e.approval.decision_at)>Date.parse(p.linked)||!permissionPrefixCurrent(h)||x.prior&&!v.c.registry.current(x.prior))return false;
 // Register the captured canonical boundary, preserving the later ACK clock.
 // This writes authorization only; no Task or lifecycle property is changed.
 const committed=putPermissionRegistration(v,x,e,watch);
 if(committed)pendingPermissions.delete(task);return committed;
 }catch{return false;}}
function putPermissionRegistration(v,x,evidence,watch){const h=x.h,{r,b}=evidence.x,prior=h.permissionResume,prefix=k=>({dev:h.input[k].before.dev,ino:h.input[k].before.ino,size:h.input[k].bytes.size,sha256:h.input[k].bytes.sha256}),first=F.parse(Buffer.from(h.input.child.bytes.base64,'base64').toString())[0],q={kind:F.PERMISSION_RESUME,task_id:h.taskId,task_created_at:h.generation,session_id:h.scopeWatch.session_id,child_id:h.childId,parent_tool_use_id:h.facts.parent_tool_use_id,root_query_uuid:h.facts.query_uuid,native_prompt_id:h.facts.native_prompt_id,bootstrap_uuid:first.uuid,child_prompt_id:first.promptId,permission_tool_use_id:b.id,native_call_uuid:r.uuid,tool_name:b.name,tool_input_sha256:F.hash(JSON.stringify(b.input)),birth_linked_at:prior?.birth_linked_at??x.before,previous_linked_at:x.before,new_linked_at:watch.linked_at,birth_parent:prefix('parent'),birth_child:prefix('child'),birth_observed_at_ms:h.input.at_ms,approval:evidence.approval};F.queryWatch(watch,q);v.c.registry.put({task_id:h.taskId,task_created_at:h.generation,scope:F.hash(x.scope),watch_sha256:F.hash(JSON.stringify([stableScope(watch),watch.linked_at])),resume:q});permissionOwners.set(h.task,v.c);return true;}
function acceptHistoricalPermissionDecision({ring,task,proof,hooks}){const p=pendingPermissions.get(task);if(!p||p.v.ring!==ring||!require('./claude_tool_decision').nativePermissionHistory(proof)||!Array.isArray(hooks))return false;p.proof=proof;p.hooks=hooks;return finishHistoricalPermission(ring,task,selected(task));}
function commitPermissionResumeAtCanonicalBoundary(task,watch,linkedAt){const p=canonicalPermissions.get(task);if(!p||p.watch!==watch)return false;canonicalPermissions.delete(task);return commitPermissionResume(p.ticket,p.ring,task,watch,linkedAt);}
function nativePermissionTransition(kind,{ring,task,watch,hooks,transition}){const ticket=kind==='resume'?preparePermissionResume(ring,task,watch,hooks):null;if(ticket){if(canonicalPermissions.has(task))return transition();canonicalPermissions.set(task,{ticket,ring,watch});}try{return transition();}finally{if(ticket){canonicalPermissions.delete(task);permissionTickets.delete(ticket);}}}

function register(proof,scope){const h=require('./claude_child_native_metadata').cli310Binding(proof,scope);if(!h)return false;const fn=h.ring.claudeChildNativeMetadataPassive;if(typeof fn!=='function')return false;const childQueryUuid=F.parse(Buffer.from(h.input.child.bytes.base64,'base64').toString('utf8'))[F.ordinary317Profile(h.facts.profile)?0:2]?.uuid;const readEntry=own(h.ring,'ensure'),readChildren=own(h.ring,'subagentSnapshot');if(typeof readEntry!=='function'||typeof readChildren!=='function')return false;const normalizer=require('./live_turn_normalizer'),normalizeQuestions=own(normalizer,'normalizeQuestions'),normalizeAnswers=own(normalizer,'normalizeAnswers');if(typeof normalizeQuestions!=='function'||typeof normalizeAnswers!=='function')return false;const prompt=own(h.entry,'turn_prompt');F.inert(prompt);try{F.rootPromptRole(prompt,h.facts,Buffer.from(h.input.parent.bytes.base64,'base64').toString());}catch{return false;}const value={...h,normalizeQuestions,normalizeAnswers,permissionResume:h.cli310PermissionResume,permissionPassive:h.cli310PermissionCurrent,wakeResume:h.cli310WakeResume,wakePassive:h.cli310WakeCurrent,questionResume:h.cli310QuestionResume,resumePassive:h.cli310ResumeCurrent,scopeRingEnsure:()=>readEntry.call(h.ring,h.taskId),scopeRingChildren:()=>readChildren.call(h.ring,h.taskId),proof,childQueryUuid,scopeWatch:copy(h.watch),bodyEpoch:epoch(h.task),recordedObservers:new WeakMap(),prompt,promptView:JSON.stringify(prompt),ringPassive:()=>fn(h.taskId,h.childId,proof,h.entry,h.turn,h.round.at-h.clockOffset)};if(value.questionResume&&!answeredOwnQuestion(value,true))return false;held.set(proof,value);if(!value.questionResume){let map=cohorts.get(h.task);if(!map){map=new Map();cohorts.set(h.task,map);}map.set(h.childId,value);}return true;}
function observeLevel(proof,level){const h=held.get(proof);if(h)levels.set(level,h);}
function observeLifecycle(level,lifecycle){const h=levels.get(level);if(h)lifecycles.set(lifecycle,h);}
function ownerCurrent(h){try{F.inert(h.prompt);return own(h.task,'id')===h.taskId&&own(h.task,'created_at')===h.generation&&selected(h.task)===h.watch&&F.watchView(h.watch)===h.watchView&&own(h.entry,'turn_id')===h.turn&&own(h.entry,'turn_prompt')===h.prompt&&JSON.stringify(h.prompt)===h.promptView&&h.ringPassive()&&h.passive()&&(!h.questionResume||h.resumePassive?.()===true&&!!answeredOwnQuestion(h,true))&&(!h.permissionResume||h.permissionPassive?.()===true)&&(!h.wakeResume||h.wakePassive?.()===true);}catch{return false;}}
// The root display can read this capability under the existing passive child
// source fence. Its native clock is only comparable with a local hook clock.
function logicalContinuationFor(proof,task,watch){
 const h=held.get(proof);
 return h?.task===task&&h.watch===watch&&F.local(watch)&&h.bodyEpoch===epoch(task)&&ownerCurrent(h)
  ?F.logicalContinuation(h.facts):null;
}
function members(project,h,list){try{if(own(project,'tasks')!==list||!Array.isArray(list)||require('node:util').types.isProxy(list)||list.length>10000)return false;let count=0,found=false;for(let i=0;i<list.length;i++){const t=own(list,String(i));if(own(t,'id')===h.taskId){count++;found ||= t===h.task;}}return count===1&&found;}catch{return false;}}
function inputFor(h,window){const sources=copy(h.input);if(window)sources.window=window;return {contract:F.CONTRACT,owner:{task_id:h.taskId,task_created_at:h.generation,watch:copy(h.scopeWatch),child_id:h.childId,parent_tool_use_id:h.facts.parent_tool_use_id,turn_id:h.turn,native_prompt_id:h.facts.native_prompt_id,...(h.questionResume?{question_resume:copy(h.questionResume)}:{}),...(h.permissionResume?{permission_resume:copy(h.permissionResume)}:{}),...(h.wakeResume?{wake_resume:copy(h.wakeResume)}:{})},acquired_at_ms:h.facts.observed_at_ms,sources,facts:copy(h.facts)};}
function stage(rows,project){const entries=[];for(const row of rows){for(const child of row.agents||[]){const h=lifecycles.get(child.lifecycle);if(!h)continue;let accepted=false;try{accepted=h.current()===true&&ownerCurrent(h);}catch{}let body=null,status=null,scalars={},window=null;try{if(accepted&&['working','blocked','done'].includes(child.state)){window=require('./claude_cli310_child_window').acquire(h,child.state);const role=window&&require('./claude_cli310_child_window').recorded(window,h,child.state);if(!role)window=null;scalars=require('./signal_session/claude_cli310_child_metadata_capture').deriveScalars(inputFor(h,role));if(child.state!=='done')for(const key of Object.keys(scalars))if(key.startsWith('reported_turn_duration'))delete scalars[key];}}catch{}try{if(accepted&&['working','blocked','done'].includes(child.state)&&h.bodyEpoch===epoch(h.task)&&own(h.watch,'ordinary_content_optin')===true){const C=require('./signal_session/claude_cli310_child_metadata_capture'),input=inputFor(h);body=C.derivePrompt(input);if(!body)status=C.promptStatus(input);}}catch{}entries.push({h,row,child,list:own(project,'tasks'),project,accepted,body,status,scalars,window,state:child.state,baseline:copy(child.lifecycle)});}}const ticket=Object.freeze({});stages.set(ticket,entries);return ticket;}
function rowIdentity(row,h){try{F.inert(row);F.aliases(row,{sid:h.scopeWatch.session_id,cwd:h.scopeWatch.workspace_path,host:h.scopeWatch.host||'',query:h.facts.query_uuid,prompt:h.facts.native_prompt_id,root:true});F.aliases(row.lifecycle,{sid:h.scopeWatch.session_id,cwd:h.scopeWatch.workspace_path,host:h.scopeWatch.host||'',query:h.facts.query_uuid,prompt:h.facts.native_prompt_id,root:true});return row.task_id===h.taskId&&row.session_key===h.scopeWatch.session_id&&row.provider==='claude'&&row.surface==='cli'&&row.watch_linked_at===h.scopeWatch.linked_at&&row.watch_binding_sha256===F.hash(require('./live_feed_archive_store').bindingKeyForWatch(h.scopeWatch))&&(h.scopeWatch.source==='ssh'?(row.watch_execution_mode??'')===(h.scopeWatch.execution_mode??'')&&row.lifecycle?.remote_host===h.scopeWatch.host:['','local'].includes(row.watch_execution_mode??''))&&row.turn_id===h.turn&&row.lifecycle?.cwd===h.scopeWatch.workspace_path;}catch{return false;}}
function stripScalars(lifecycle){try{F.inert(lifecycle);if(lifecycle.usage?.source===F.SCALARS||lifecycle.usage_provenance?.source===F.SCALARS){delete lifecycle.usage;delete lifecycle.usage_provenance;}if(lifecycle.reported_turn_duration_provenance?.source===F.SCALARS)for(const key of ['reported_turn_duration_ms','reported_turn_duration_source','reported_turn_duration_semantics','reported_turn_duration_provenance'])delete lifecycle[key];}catch{/* inert source fields only */}}
function strip(lifecycle){stripScalars(lifecycle);if(!lifecycle)return;for(const k of ['model','effort','cwd'])lifecycle[k]=null;if(lifecycle.native_child_metadata_provenance?.source===F.CONTRACT)delete lifecycle.native_child_metadata_provenance;lifecycle.native_child_prompt=null;lifecycle.native_child_prompt_status=null;}
function withdrawOwnQueryContent(h,row,child){
 // Revocation removes a sampled body's contribution even when its source has
 // just disappeared. It grants no metadata/state and never edits retained rows.
 const first=F.parse(Buffer.from(h.input.child.bytes.base64,'base64').toString())[0],start=Date.parse(first.timestamp)-h.clockOffset,
  ownQuery=e=>e.agent_id===h.childId&&!e.manual&&e.source!=='manual'&&Map.prototype.get.call(own(h.entry,'event_abs_ms'),e.seq)>=start
   &&Map.prototype.get.call(own(h.entry,'event_abs_ms'),e.seq)<=h.facts.observed_at_ms-h.clockOffset,
  peer=e=>e.seq===h.prompt.seq?{...e,text:''}:e;
 child.events=(child.events||[]).filter(e=>!ownQuery(e));child.lifecycle.prompt_preview='';child.lifecycle.stop_text=null;
 row.events=(row.events||[]).map(peer);if(row.history_events)row.history_events=row.history_events.filter(e=>!ownQuery(e)).map(peer);
 row.lifecycle.prompt_preview='';
}
// The parent peer opens another ring epoch, while its actual child invocation
// is still the same native query. Project only already consumed rows of that
// invocation, under this final publication's physical-source/owner fences.
// Nothing here grants state, creates a hook event or changes an original clock.
function ownQueryProjection(h,child,history,first,nativeChildAt){
 try{
  if(!F.ordinary317Profile(h.facts.profile)||!h.cli310CompletedPeer||!['working','blocked','done'].includes(child.state))return null;
  const N=require('./live_turn_normalizer'),rows=F.parse(Buffer.from(h.input.child.bytes.base64,'base64').toString()),
   at=e=>Map.prototype.get.call(own(h.entry,'event_abs_ms'),e.seq),scope={sid:h.scopeWatch.session_id,cwd:h.scopeWatch.workspace_path,
    host:h.scopeWatch.host||'',childId:h.childId,query:first.uuid,parentQuery:h.facts.query_uuid,parentToolUseId:h.facts.parent_tool_use_id,prompt:first.promptId};
  const sourceNotes=new Set(rows.filter(r=>r.type==='assistant'&&r.isApiErrorMessage!==true&&r.message?.model!=='<synthetic>')
   .flatMap(r=>(Array.isArray(r.message?.content)?r.message.content:[]).filter(b=>b.type==='text').map(b=>N.clampBlock(b.text,N.CAPS.noteText))));
  const calls=rows.flatMap(r=>r.type==='assistant'?(Array.isArray(r.message?.content)?r.message.content:[]).filter(b=>b.type==='tool_use'):[]),
   detail=b=>N.summarizeToolInput(b.input,{questionSummary:true}),controls=calls.filter(b=>b.name==='SubagentHandback');
  if(controls.length!==1)return null; // completedPeer already proves this call/result/report edge
  const candidates=history.filter(e=>e.agent_id===h.childId&&Number.isSafeInteger(at(e))&&at(e)>=nativeChildAt
   &&at(e)<=h.facts.observed_at_ms-h.clockOffset&&!e.manual&&e.source!=='manual');
  // A final DTO rewrite cannot be laundered by replacing it with retained rows.
  // Current ring events omit the thread's turn_id annotation, and otherwise
  // must still be the already consumed rows sampled for this child.
  if((child.events||[]).some(e=>!history.some(r=>r.seq===e.seq&&same({...r,turn_id:undefined},{...e,turn_id:undefined}))))return null;
  const prompts=candidates.filter(e=>e.kind==='prompt');
  if(prompts.length!==1||prompts[0].text!==N.clampBlock(first.message.content,N.CAPS.promptText)
   ||at(prompts[0])!==nativeChildAt||prompts[0].prompt_origin!=='child'||prompts[0].native_child_query!==true)return null;
  const replaced=new Set(history.map(e=>e.replaces_seq).filter(Number.isSafeInteger)),currentStops=(child.events||[]).filter(e=>e.kind==='stop'&&!replaced.has(e.seq)),
   stops=candidates.filter(e=>e.kind==='stop'&&!replaced.has(e.seq));
  if(child.state==='done'?(currentStops.length!==1||stops.length!==1||stops[0].seq!==currentStops[0].seq):(currentStops.length!==0||stops.length!==0))return null;
  const events=[];
  for(const e of candidates){
   if(replaced.has(e.seq))continue;
   F.aliases(e,scope);
   if(Object.hasOwn(e,'native_child_query_uuid')&&e.native_child_query_uuid!==first.uuid)return null;
   if(!['prompt','meta','note','tool_start','tool_end','gate_open','gate_answered','stop'].includes(e.kind))continue;
   if(e.kind==='note'&&!sourceNotes.has(e.text))return null;
   if(e.kind==='tool_start'||e.kind==='tool_end'){
    if(!calls.some(b=>b.name===e.name&&detail(b)===(e.detail||'')))return null;
    if(controls.some(b=>b.name===e.name&&detail(b)===(e.detail||'')))continue;
   }
   events.push(copy(e));
  }
  events.sort((a,b)=>at(a)-at(b)||a.seq-b.seq);
  return {events,content:h.bodyEpoch===epoch(h.task)&&own(h.watch,'ordinary_content_optin')===true};
 }catch{return null;}
}
function finalize(ticket,bindings){const entries=stages.get(ticket);stages.delete(ticket);const receipts=new Map();if(!entries)return receipts;for(const {original,row}of bindings){for(const child of row.agents||[]){stripScalars(child.lifecycle);if(require('./signal_session/claude_cli310_child_metadata_capture').bodySourceFamily(child.lifecycle?.native_child_prompt?.source))child.lifecycle.native_child_prompt=null;if(child.lifecycle?.native_child_metadata_provenance?.source===F.CONTRACT&&!entries.some(x=>x.row===original&&x.h.childId===child.id))strip(child.lifecycle);}}for(const {original,row}of bindings){const xs=entries.filter(x=>x.row===original),out=[];for(const x of xs){const {h}=x;let sourcePlain=true;try{F.inert(x.child);}catch{sourcePlain=false;}const children=(row.agents||[]).filter(c=>c.id===h.childId),child=children.length===1?children[0]:null;if(!child)continue;const nativeChildPromptId=F.ordinary317Profile(h.facts.profile)?F.parse(Buffer.from(h.input.child.bytes.base64,'base64').toString('utf8'))[0].promptId:h.facts.native_prompt_id;let childIdentity=true;try{F.aliases(child,{sid:h.scopeWatch.session_id,cwd:h.scopeWatch.workspace_path,host:h.scopeWatch.host||'',childId:h.childId,query:h.childQueryUuid,parentQuery:h.facts.query_uuid,parentToolUseId:h.facts.parent_tool_use_id,prompt:nativeChildPromptId});F.aliases(child.lifecycle,{sid:h.scopeWatch.session_id,cwd:h.scopeWatch.workspace_path,host:h.scopeWatch.host||'',childId:h.childId,query:h.childQueryUuid,parentQuery:h.facts.query_uuid,parentToolUseId:h.facts.parent_tool_use_id,prompt:nativeChildPromptId});}catch{childIdentity=false;}
 // A copied field is removed before private closure is considered. Manual fields
 // stay as constructed; this adjunct only owns its exact native provenance.
 const tagged=child.lifecycle?.native_child_metadata_provenance?.source===F.CONTRACT;
 if(!tagged)continue;for(const k of ['model','effort','cwd'])if(x.baseline[k]===h.level[k])child.lifecycle[k]=null;delete child.lifecycle.native_child_metadata_provenance;
 try{if(!ownerCurrent(h)&&h.cli310CompletedPeer&&F.ordinary317Profile(h.facts.profile)&&x.accepted&&childIdentity&&sourcePlain&&members(x.project,h,x.list)&&rowIdentity(row,h)
  &&own(h.task,'id')===h.taskId&&own(h.task,'created_at')===h.generation&&selected(h.task)===h.watch&&F.watchView(h.watch)===h.watchView
  &&(h.bodyEpoch!==epoch(h.task)||own(h.watch,'ordinary_content_optin')!==true))withdrawOwnQueryContent(h,row,child);}catch{/* revocation cannot grant or throw */}
 if(!childIdentity||!sourcePlain||!x.accepted||!members(x.project,h,x.list)||!ownerCurrent(h)||!rowIdentity(row,h)||x.child.id!==h.childId||!same(x.child.lifecycle,x.baseline))continue;
 const level=h.level;for(const key of ['model','effort','cwd']){if(x.baseline[key]===level[key])child.lifecycle[key]=level[key];}
 child.lifecycle.native_child_metadata_provenance=copy(level.provenance);
 let peerContextCurrent=!h.cli310CompletedPeer,projection=null;
 if(h.cli310CompletedPeer)try{
  // These are references to already emitted, retained native prompt contexts,
  // not new prompt events. Keep their original sequence and clock unchanged.
  const parentRows=F.parse(Buffer.from(h.input.parent.bytes.base64,'base64').toString()),human=parentRows.find(r=>r.uuid===h.facts.query_uuid),first=F.parse(Buffer.from(h.input.child.bytes.base64,'base64').toString())[0],N=require('./live_turn_normalizer'),history=own(h.entry,'thread_events');
  F.inert(history);const root=history.filter(e=>e.kind==='prompt'&&!e.agent_id&&e.prompt_origin==='human'&&e.native_prompt_id===h.facts.native_prompt_id&&!e.manual&&e.text===N.clamp(human.message.content,N.CAPS.promptText)),ownPrompt=history.filter(e=>e.kind==='prompt'&&e.agent_id===h.childId&&e.prompt_origin==='child'&&e.native_child_query===true&&!e.manual&&e.text===N.clampBlock(first.message.content,N.CAPS.promptText));
  const peer=parentRows.find(r=>r.origin?.kind==='peer'&&r.promptId===h.prompt.native_prompt_id),nativeChildAt=Date.parse(first.timestamp)-h.clockOffset,nativePeerAt=Date.parse(peer?.timestamp)-h.clockOffset;
  const recordedChildAt=ownPrompt.length===1?Map.prototype.get.call(own(h.entry,'event_abs_ms'),ownPrompt[0].seq):null;
  // Transcript discovery can append the child event after its peer callback.
  // Its original absolute clock must still be THIS physical native USER's
  // clock and precede the same-host native peer; never retime or mint events.
  if(root.length===1&&ownPrompt.length===1&&root[0].seq<h.prompt.seq&&Number.isSafeInteger(nativeChildAt)&&Number.isSafeInteger(nativePeerAt)&&recordedChildAt===nativeChildAt&&nativeChildAt<=nativePeerAt
    &&(!Object.hasOwn(ownPrompt[0],'native_prompt_id')||ownPrompt[0].native_prompt_id===first.promptId)&&(!Object.hasOwn(ownPrompt[0],'native_child_query_uuid')||ownPrompt[0].native_child_query_uuid===first.uuid)){
   peerContextCurrent=true;
   projection=child.state===x.state?ownQueryProjection(h,child,history,first,nativeChildAt):null;
   if(h.bodyEpoch!==epoch(h.task)||own(h.watch,'ordinary_content_optin')!==true){
    // The native peer's frame is this child's report too. Metadata-only
    // continuation must not disclose it through the parent's current prompt.
    withdrawOwnQueryContent(h,row,child);
   }
   if(h.bodyEpoch===epoch(h.task)&&own(h.watch,'ordinary_content_optin')===true){
    if(!(row.events||[]).some(e=>e.seq===root[0].seq))row.events=[copy(root[0]),...(row.events||[])];
    if(projection?.content)child.events=copy(projection.events);
    else if(!(child.events||[]).some(e=>e.kind==='prompt'))child.events=[copy(ownPrompt[0]),...(child.events||[])];
   }
  }
 }catch{/* unavailable retained context cannot mint a prompt body */}

 child.lifecycle.native_child_prompt=null;child.lifecycle.native_child_prompt_status=null;
 if(x.status&&child.state===x.state&&h.bodyEpoch===epoch(h.task)&&own(h.watch,'ordinary_content_optin')===true)child.lifecycle.native_child_prompt_status=x.status;
 let ordinaryPromptJoined=!F.ordinary317Profile(h.facts.profile);
 if(!ordinaryPromptJoined&&child.state===x.state&&['working','blocked','done'].includes(child.state)&&h.bodyEpoch===epoch(h.task)&&own(h.watch,'ordinary_content_optin')===true){
  // These are the child invocation's actual namespaces. Human ownership
  // remains the separately proved root query in the held source facts.
  const first=F.parse(Buffer.from(h.input.child.bytes.base64,'base64').toString('utf8'))[0],preview=require('./live_turn_normalizer').clampBlock(first.message.content,require('./live_turn_normalizer').CAPS.promptText),prompts=(child.events||[]).filter(e=>e.kind==='prompt'&&e.agent_id===h.childId&&e.prompt_origin==='child'&&e.native_child_query===true);
  ordinaryPromptJoined=first.uuid===h.childQueryUuid&&prompts.length===1&&prompts[0].text===preview&&(!Object.hasOwn(prompts[0],'native_prompt_id')||prompts[0].native_prompt_id===first.promptId)&&(!Object.hasOwn(prompts[0],'native_child_query_uuid')||prompts[0].native_child_query_uuid===first.uuid);
  if(ordinaryPromptJoined){try{F.aliases(prompts[0],{sid:h.scopeWatch.session_id,cwd:h.scopeWatch.workspace_path,host:h.scopeWatch.host||'',childId:h.childId,query:first.uuid,parentQuery:h.facts.query_uuid,parentToolUseId:h.facts.parent_tool_use_id,prompt:first.promptId});}catch{ordinaryPromptJoined=false;}}
  if(ordinaryPromptJoined)child.events=child.events.map(e=>e===prompts[0]?{...e,native_prompt_id:first.promptId,native_child_query_uuid:first.uuid}:e);
 }
 if(x.body&&peerContextCurrent&&child.state===x.state&&['working','blocked','done'].includes(child.state)&&h.bodyEpoch===epoch(h.task)&&own(h.watch,'ordinary_content_optin')===true){
  let promptJoined=ordinaryPromptJoined;const C=require('./signal_session/claude_cli310_child_metadata_capture'),bodyIds=C.bodyPromptIds(x.body);try{for(const v of [h.scopeWatch,row,row.lifecycle])C.bodyRoleAliases(v,bodyIds,false);for(const v of [child,child.lifecycle])C.bodyRoleAliases(v,bodyIds,true);}catch{promptJoined=false;}
  if(F.ordinary317Profile(h.facts.profile)){
   const preview=require('./live_turn_normalizer').clampBlock(x.body.text,require('./live_turn_normalizer').CAPS.promptText),prompts=(child.events||[]).filter(e=>e.kind==='prompt'&&e.agent_id===h.childId&&e.prompt_origin==='child'&&e.native_child_query===true);
   promptJoined=promptJoined&&prompts.length===1&&prompts[0].text===preview&&(!Object.hasOwn(prompts[0],'native_prompt_id')||prompts[0].native_prompt_id===bodyIds.child)&&(!Object.hasOwn(prompts[0],'native_child_query_uuid')||prompts[0].native_child_query_uuid===x.body.bootstrap_uuid);
   if(promptJoined){try{F.aliases(prompts[0],{sid:h.scopeWatch.session_id,cwd:h.scopeWatch.workspace_path,host:h.scopeWatch.host||'',childId:h.childId,query:x.body.bootstrap_uuid,parentQuery:h.facts.query_uuid,parentToolUseId:h.facts.parent_tool_use_id,prompt:bodyIds.child});}catch{promptJoined=false;}}
   // The original native preview remains unchanged. Add its independently
   // verified namespaces only to this published DTO, after passive fences.
   if(promptJoined)child.events=child.events.map(e=>e===prompts[0]?{...e,native_prompt_id:bodyIds.child,native_child_query_uuid:x.body.bootstrap_uuid}:e);
  }else if(x.body.source===C.BODY_SOURCE){
   const N=require('./live_turn_normalizer');
   const prompts=(child.events||[]).filter(e=>e.kind==='prompt'&&e.agent_id===h.childId
    &&e.prompt_origin==='child'&&e.native_child_query===true&&e.native_prompt_id===bodyIds.child
    &&e.native_child_query_uuid===x.body.bootstrap_uuid);
   const prompt=prompts[0],nativeAt=Date.parse(x.body.stated_at)-h.clockOffset;
   const turnStart=own(h.entry,'t0_abs_ms');
   promptJoined=promptJoined&&prompts.length===1&&!prompt.manual&&prompt.source!=='manual'
    &&prompt.text===N.clampBlock(x.body.text,N.CAPS.promptText)
    &&Number.isSafeInteger(turnStart)&&turnStart>0&&prompt.t===Math.max(0,nativeAt-turnStart)
    &&Map.prototype.get.call(own(h.entry,'event_abs_ms'),prompt.seq)===nativeAt;
   if(promptJoined){try{
    C.bodyRoleAliases(prompt,bodyIds,true);
    F.aliases(prompt,{sid:h.scopeWatch.session_id,cwd:h.scopeWatch.workspace_path,host:h.scopeWatch.host||'',childId:h.childId,query:x.body.bootstrap_uuid,parentQuery:h.facts.query_uuid,parentToolUseId:h.facts.parent_tool_use_id,prompt:bodyIds.child});
   }catch{promptJoined=false;}}
  }
  if(promptJoined)child.lifecycle.native_child_prompt=copy(x.body);
 }
 const scalarFields={},windowRole=x.window&&require('./claude_cli310_child_window').recorded(x.window,h,child.state);if(x.window&&!windowRole){const base=require('./signal_session/claude_cli310_child_metadata_capture').deriveScalars(inputFor(h));if(child.state!=='done')for(const key of Object.keys(base))if(key.startsWith('reported_turn_duration'))delete base[key];x.scalars=base;x.window=null;}if(child.state===x.state&&child.lifecycle.model===level.model)for(const [key,value]of Object.entries(x.scalars)){if(key==='usage'||key==='usage_provenance'){if(x.baseline.usage&&x.baseline.usage.source!==F.SCALARS)continue;}child.lifecycle[key]=copy(value);scalarFields[key]=copy(value);}
 const input=inputFor(h,windowRole);
 out.push({recordedObservers:h.recordedObservers,input,child_id:h.childId,child_state:child.state,projection,fields:{model:child.lifecycle.model,effort:child.lifecycle.effort,cwd:child.lifecycle.cwd,native_child_metadata_provenance:copy(child.lifecycle.native_child_metadata_provenance),...(child.lifecycle.native_child_prompt?{native_child_prompt:copy(child.lifecycle.native_child_prompt)}:{}),...scalarFields}});
 }if(out.length)receipts.set(row,out);}return receipts;}
// A proof can publish with and without an optional window. Deduplicate exact
// inputs, not proof ownership; retain only the last digest per observer. Repeated
// identical chunks are accepted by the recorder if a prior input returns.
function publication(receipts,row,clock,observer){if(!receipts||typeof observer!=='function')return;for(const r of receipts){const child=(row.agents||[]).find(c=>c.id===r.child_id);if(!child||child.state!==r.child_state||!Object.entries(r.fields).every(([k,v])=>same(child.lifecycle[k],v)))continue;const input=r.input;if(require('./production_recording').productionRecordingMembershipState(observer,input.owner.task_id)===null)continue;const digest=F.hash(JSON.stringify(input));try{if(r.recordedObservers.get(observer)!==digest){let transport=recordingTransports.get(observer);if(!transport){transport=sourceTransport.createEncoder();recordingTransports.set(observer,transport);}transport.emit(input,payload=>observer('retained-source-input',payload));r.recordedObservers.set(observer,digest);}observer('retained-source-input',{source_kind:F.CONTRACT,task_id:input.owner.task_id,publication:{input_sha256:digest,publication_clock:clock,child_id:r.child_id,child_state:r.child_state,fields:r.fields}});}catch{/* recording cannot change successful serving */}}}
module.exports={stripProtectedChildFields:strip,logicalContinuationFor,acceptHistoricalPermissionDecision,commitPermissionResumeAtCanonicalBoundary,revokePermissionContinuations,configurePermissionContinuations,permissionResume,nativePermissionTransition,revokeBodies,register,observeLevel,observeLifecycle,stage,finalize,publication,prepareQuestionResume,commitQuestionResume,carryQuestionResume,questionResume,revokeQuestionResume,prepareWakeResume,commitWakeResume,wakeResume};
