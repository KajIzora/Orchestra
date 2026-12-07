'use strict';
// One optional native CLI status-line source. Only this physical reader creates
// private publication tickets; a recorded role is pure offline evidence.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),cp=require('node:child_process');
const F=require('./claude_cli310_fork_metadata'),need=F.need,copy=x=>JSON.parse(JSON.stringify(x));
const {nativeBuild,sameBuild}=require('./claude_native_session_usage');
const SOURCE='claude-cli310-native-subagent-statusline-v1',PACKET='claude-cli310-subagent-statusline-packet-v1';
const MAX_AGE=10000,reads=new WeakMap(),held=new WeakMap(),retained=new WeakMap(),cohorts=new WeakMap();
const script=()=>fs.readFileSync(path.join(__dirname,'claude_cli310_child_window_probe.py'));
const directory=()=>path.resolve(process.env.ORCHESTRA_CLI310_STATUSLINE_ROOT||path.join(os.homedir(),'.orchestra/claude-cli310-statusline'));
const uint=n=>Number.isSafeInteger(n)&&n>=0,positive=n=>uint(n)&&n>0;
const absolute=s=>typeof s==='string'&&s.startsWith('/')&&path.posix.normalize(s)===s&&!/[\0\r\n]/.test(s);
const hash=s=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s);
function physical(v,registry=false){
 need(F.closed(v,['path','signature','bytes','sha256',...(registry?['metadata']:[])])&&absolute(v.path)&&hash(v.sha256)&&positive(v.bytes),'window physical source');
 need(Array.isArray(v.signature)&&v.signature.length===9&&v.signature.every(x=>typeof x==='string'&&/^[0-9]+$/.test(x)),'window stat');
 const s=v.signature.map(BigInt);need(s[2]===BigInt(v.bytes)&&(s[3]&0o170000n)===0o100000n&&(s[3]&0o022n)===0n&&s[6]===1n,'window file ownership/type');
}
function bytes(v,max=262144){need(F.closed(v,['base64','sha256','size'])&&positive(v.size)&&v.size<=max&&hash(v.sha256)&&typeof v.base64==='string','window raw stdin');const b=Buffer.from(v.base64,'base64');need(b.toString('base64')===v.base64&&b.length===v.size&&F.hash(b)===v.sha256,'window stdin bytes');return b;}
function proc(p){need(F.closed(p,['pid','ppid','uid','start','executable'])&&positive(p.pid)&&positive(p.ppid)&&uint(p.uid)&&typeof p.start==='string'&&/^[A-Z][a-z]{2} [A-Z][a-z]{2} \d{1,2} \d\d:\d\d:\d\d \d{4}$/.test(p.start)&&Number.isFinite(Date.parse(p.start+' UTC'))&&absolute(p.executable),'window native process');}
function latestAssistant(input){return F.parse(Buffer.from(input.sources.child.bytes.base64,'base64').toString()).find((r,n)=>n>(F.ordinary317Profile(input.facts.profile)?0:2)&&r.uuid===input.facts.model_uuid);}
function decodeOne(role,input,continuation=false){
 F.inert(role);need(F.closed(role,['contract','acquisition','native_final_uuid'])&&role.contract===SOURCE,'window recorded source role');
 const a=role.acquisition;need(F.closed(a,['file','packet','packet_bytes','read_at_ms','read_mono_ns'])&&positive(a.read_at_ms)&&(continuation||a.read_at_ms<=input.acquired_at_ms)&&typeof a.read_mono_ns==='string'&&/^[0-9]+$/.test(a.read_mono_ns),'window acquisition');physical(a.file);
 const packetBytes=bytes(a.packet_bytes,524288);need(a.file.sha256===a.packet_bytes.sha256&&a.file.bytes===packetBytes.length&&JSON.stringify(JSON.parse(packetBytes.toString('utf8')))===JSON.stringify(a.packet),'window whole physical packet');
 const p=a.packet;need(F.closed(p,['contract','receipt','destination','collector','native','lineage','channel','input'])&&p.contract===PACKET,'window packet');
 const r=p.receipt;need(F.closed(r,['wall_ms','mono_ns','host'])&&positive(r.wall_ms)&&r.wall_ms<=a.read_at_ms&&a.read_at_ms-r.wall_ms<=MAX_AGE&&typeof r.mono_ns==='string'&&/^[0-9]+$/.test(r.mono_ns)&&typeof r.host==='string'&&r.host.length>0&&r.host.length<256,'window clock');
 const elapsed=Number(BigInt(a.read_mono_ns)-BigInt(r.mono_ns))/1e6;need(elapsed>=0&&Math.abs(elapsed-(a.read_at_ms-r.wall_ms))<=1000,'window same-host clock continuity');
 need(F.closed(p.destination,['path','dev','ino'])&&positive(p.destination.dev)&&positive(p.destination.ino)&&p.destination.path===a.file.path&&String(p.destination.dev)===a.file.signature[0]&&String(p.destination.ino)===a.file.signature[1],'window copied destination');
 physical(p.collector);const n=p.native;need(F.closed(n,['process','registry','image']),'window native source');proc(n.process);physical(n.registry,true);physical(n.image);
 need(F.closed(p.channel,['kind','pid','session_id'])&&p.channel.kind==='native-harness'&&p.channel.pid===n.process.pid&&p.channel.session_id===input.facts.session_id,'window native harness channel');
 const ordinary=F.ordinary317Profile(input.facts.profile);
 need(F.local(input.owner.watch)&&(ordinary||F.isForkCliProfile(input.facts.profile)),'window source profile');
 const meta=ordinary?JSON.parse(Buffer.from(input.sources.meta.bytes.base64,'base64').toString()):null;
 const m=n.registry.metadata;need(F.closed(m,['pid','sessionId','cwd','version','entrypoint','kind','pidDomain','procStart','startedAt'])&&m.pid===n.process.pid&&m.sessionId===input.facts.session_id&&m.cwd===input.facts.cwd&&typeof m.version==='string'&&nativeBuild(m.version)&&sameBuild(m.version,F.factsNativeVersion(input.facts))&&m.entrypoint==='cli'&&m.kind==='interactive'&&m.pidDomain==='darwin'&&typeof m.procStart==='string'&&m.procStart.replace(/\s+/g,' ')===n.process.start&&positive(m.startedAt)&&m.startedAt<=r.wall_ms,'window own native session registry');
 const birth=Date.parse(n.process.start+' UTC');
 // Interactive startup can wait at workspace trust before writing the
 // registry. The same process must register before the owned root begins.
 need(birth<=m.startedAt&&m.startedAt<=input.facts.round_at
   &&[a.file,p.collector,n.registry].every(f=>f.signature[4]===String(n.process.uid)&&(BigInt(f.signature[3])&0o077n)===0n),'window native birth/private owner');
 // The live collector and physical readback validate the publisher against
 // the mapped file. Replay checks the captured file and process identities.
 need(n.image.path===n.process.executable&&n.image.signature[4]===String(n.process.uid)&&n.registry.path.endsWith('/.claude/sessions/'+m.pid+'.json'),'window mapped native image');
 need(Array.isArray(p.lineage)&&p.lineage.length>=2&&p.lineage.length<=12,'window callback lineage');for(const [i,v]of p.lineage.entries()){proc(v);need(v.uid===n.process.uid&&(!i||p.lineage[i-1].ppid===v.pid),'window ancestor chain');}need(JSON.stringify(p.lineage.at(-1))===JSON.stringify(n.process),'window native ancestor');
 const body=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes(p.input))),top=['session_id','transcript_path','cwd','scratchpad_dir','prompt_id','agent_type','columns','tasks'];
 need(Object.keys(body).every(k=>top.includes(k))&&body.session_id===input.facts.session_id&&body.transcript_path===input.owner.watch.transcript_path&&body.cwd===input.facts.cwd&&uint(body.columns)&&Array.isArray(body.tasks)&&body.tasks.length>0&&body.tasks.length<=256,'window callback root/query');
 need(new Set(body.tasks.map(t=>t.id)).size===body.tasks.length,'window duplicate task');const rows=body.tasks.filter(t=>t.id===input.facts.child_id);need(rows.length===1,'window own child task');const t=rows[0];
 const keys=['id','name','type','agentType','status','description','label','startTime','model','effort','contextWindowSize','tokenCount','tokenSamples','cwd'];
 for(const v of body.tasks)need(v&&Object.keys(v).every(k=>keys.includes(k))&&typeof v.id==='string'&&v.id.length>0&&v.id.length<=200
  &&v.type==='local_agent'&&typeof v.agentType==='string'&&v.agentType.length<=200&&['pending','running','completed','failed','killed','paused'].includes(v.status)&&positive(v.startTime)&&absolute(v.cwd)
  &&['name','description','label','model'].every(k=>!Object.hasOwn(v,k)||typeof v[k]==='string'&&v[k].length<=65536)
  &&(!Object.hasOwn(v,'effort')||v.effort==null||['low','medium','high','xhigh','max'].includes(v.effort))
  &&(!Object.hasOwn(v,'contextWindowSize')||positive(v.contextWindowSize))&&uint(v.tokenCount)&&Array.isArray(v.tokenSamples)&&v.tokenSamples.length<=16&&v.tokenSamples.every(uint),'window native task shape');
 need(t.type==='local_agent'&&t.agentType===(ordinary?meta.agentType:'fork')&&['pending','running','completed'].includes(t.status)&&t.model===input.facts.model&&(t.effort==null||t.effort===input.facts.effort)&&t.cwd===input.facts.cwd&&positive(t.startTime)&&positive(t.contextWindowSize)&&t.contextWindowSize<=Number.MAX_SAFE_INTEGER,'window own task/model');
 const ps=F.parse(Buffer.from(input.sources.parent.bytes.base64,'base64').toString()),call=ps.find(v=>v.wireToolInputs?.[input.facts.parent_tool_use_id]),ack=ps.find(v=>v.toolUseResult?.agentId===input.facts.child_id),own=latestAssistant(input);
 need(ack?.toolUseResult.resolvedModel===t.model,'window literal declared effective model');
 if(ordinary)need(meta.pickedEffortModel===t.model,'window literal picked effective model');
 need(call&&t.description===call.wireToolInputs[input.facts.parent_tool_use_id].description&&Date.parse(call.timestamp)<=t.startTime&&t.startTime<=Date.parse(own.timestamp)&&t.startTime<=r.wall_ms,'window exact Agent/run birth');
 need(role.native_final_uuid===null||role.native_final_uuid===own.uuid&&own.message.stop_reason==='end_turn','window retained final source');
 if(body.prompt_id!==input.facts.native_prompt_id){
  need(t.status==='completed'&&role.native_final_uuid===own.uuid&&own.message.stop_reason==='end_turn','window completed notice final');
  const notices=ps.filter(v=>v.type==='user'&&v.promptId===body.prompt_id&&(!ordinary||v.origin?.kind==='task-notification'));
  need(notices.length===1,'window unique callback notice');const notice=notices[0],value=F.taskNoticeUser(notice,{sid:input.facts.session_id,childId:input.facts.child_id,parentToolUseId:input.facts.parent_tool_use_id,outputFile:ack.toolUseResult.outputFile});
  // The source graph can independently bind a resumed child job to the exact
  // terminal callback. Reported duration still requires exact own final text.
  const {scalars,settledNotice}=F.nativeScalarProof({parentText:Buffer.from(input.sources.parent.bytes.base64,'base64').toString(),childText:Buffer.from(input.sources.child.bytes.base64,'base64').toString(),metaText:Buffer.from(input.sources.meta.bytes.base64,'base64').toString(),watch:input.owner.watch,childId:input.facts.child_id,parentToolUseId:input.facts.parent_tool_use_id,observedAt:Math.max(input.acquired_at_ms,a.read_at_ms),...(input.owner.question_resume?{questionResume:input.owner.question_resume}:{}),...(input.owner.permission_resume?{permissionResume:input.owner.permission_resume}:{}),...(input.owner.wake_resume?{wakeResume:input.owner.wake_resume}:{})});
  const duration=scalars.reported_turn_duration_provenance;
  const exactResult=(ordinary||duration?.native_record_uuid===notice.uuid&&duration?.child_final_uuid===own.uuid)
   &&value.result===own.message.content.filter(v=>v.type==='text').map(v=>v.text).join('\n');
  const exactSettlement=settledNotice?.notice_uuid===notice.uuid&&settledNotice.child_final_uuid===own.uuid;
  const noticeAt=Date.parse(notice.timestamp);
  need((exactResult||exactSettlement)&&Date.parse(own.timestamp)<=noticeAt&&noticeAt<=r.wall_ms,'window owned final notice');
 }

 if(input.acquired_at_ms-a.read_at_ms>MAX_AGE)need(role.native_final_uuid===own.uuid,'window stale active source');
 return{window:t.contextWindowSize,taskStart:t.startTime,provenance:{source:SOURCE,native_record:'subagent-statusline',child_thread_id:input.facts.child_id,child_turn_id:F.parse(Buffer.from(input.sources.child.bytes.base64,'base64').toString())[ordinary?0:2].uuid,model:input.facts.model,observed_at:new Date(r.wall_ms).toISOString(),source_acquired_at:new Date(a.read_at_ms).toISOString(),packet_sha256:F.hash(JSON.stringify(p)),native_pid:m.pid,native_process_start:m.procStart,native_task_start_ms:t.startTime}};
}
function semanticCore(a,input){
 const p=a.packet,body=JSON.parse(bytes(p.input)),t=body.tasks.find(t=>t.id===input.facts.child_id),n=p.native;
 return JSON.stringify([p.receipt.host,n.process,n.registry.path,n.registry.metadata,n.image.path,n.image.sha256,n.image.signature.slice(0,2),
  p.collector.path,p.collector.sha256,p.collector.signature.slice(0,2),body.session_id,body.transcript_path,body.cwd,
  t.id,t.type,t.agentType,t.description,t.startTime,t.model,t.effort??null,t.cwd,t.contextWindowSize]);
}
function decode(role,input){
 F.inert(role);need(F.closed(role,['contract','acquisition','native_final_uuid',...(Object.hasOwn(role,'continuity')?['continuity']:[])]),'window role');
 const base={contract:role.contract,acquisition:role.acquisition,native_final_uuid:role.native_final_uuid},value=decodeOne(base,input);
 if(Object.hasOwn(role,'continuity')){need(F.closed(role.continuity,['acquisition']),'window continuity role');const a=role.continuity.acquisition;
  need(a.read_at_ms>=role.acquisition.read_at_ms&&a.packet.receipt.wall_ms>=role.acquisition.packet.receipt.wall_ms,'window continuity order');
  decodeOne({contract:SOURCE,acquisition:a,native_final_uuid:role.native_final_uuid},input,true);
  need(a.packet.receipt.host===role.acquisition.packet.receipt.host&&notOlder(a,role.acquisition)
   &&BigInt(a.read_mono_ns)>=BigInt(role.acquisition.read_mono_ns),'window continuity clock domain/order');
  need(semanticCore(a,input)===semanticCore(role.acquisition,input),'window semantic successor');
 }
 return value;
}
function windowInput(h){return {owner:{watch:h.scopeWatch,...(h.questionResume?{question_resume:h.questionResume}:{}),...(h.permissionResume?{permission_resume:h.permissionResume}:{}),...(h.wakeResume?{wake_resume:h.wakeResume}:{})},facts:h.facts,sources:h.input,acquired_at_ms:h.facts.observed_at_ms};}
function roleFor(h,a){const input=windowInput(h),r=latestAssistant(input),role={contract:SOURCE,acquisition:a,native_final_uuid:r?.message.stop_reason==='end_turn'?r.uuid:null};decode(role,input);return role;}
function fileCurrent(a){try{const p=a.file.path,s=fs.lstatSync(p,{bigint:true}),v=a.file.signature;return fs.realpathSync(p)===p&&s.isFile()&&!s.isSymbolicLink()&&s.uid===BigInt(process.getuid())&&s.nlink===1n&&!(s.mode&0o077n)&&[s.dev,s.ino,s.size,s.mode,s.uid,s.gid,s.nlink,s.mtimeNs,s.ctimeNs].every((x,i)=>String(x)===v[i])&&F.hash(fs.readFileSync(p))===a.file.sha256;}catch{return false;}}
function newest(a,session){try{const names=fs.readdirSync(path.join(directory(),'records',session));return names.length<=256&&names.every(n=>/^window-[0-9]+-[a-f0-9]{32}\.json$/.test(n))&&names.sort((a,b)=>BigInt(a.split('-')[1])<BigInt(b.split('-')[1])?-1:1).at(-1)===path.basename(a.file.path);}catch{return false;}}
function artifactCurrent(f,content=false){try{const s=fs.lstatSync(f.path,{bigint:true});return fs.realpathSync(f.path)===f.path&&s.isFile()&&!s.isSymbolicLink()&&[s.dev,s.ino,s.size,s.mode,s.uid,s.gid,s.nlink,s.mtimeNs,s.ctimeNs].every((x,i)=>String(x)===f.signature[i])&&(!content||F.hash(fs.readFileSync(f.path))===f.sha256);}catch{return false;}}
function registryCurrent(a,allowAbsent=false){let fd;try{const f=a.packet.native.registry,parent=path.dirname(f.path);if(fs.realpathSync(parent)!==parent)return false;
 try{fd=fs.openSync(f.path,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);}catch(e){if(!allowAbsent||e.code!=='ENOENT')return false;try{fs.lstatSync(f.path);return false;}catch(missing){return missing.code==='ENOENT'&&fs.realpathSync(parent)===parent;}}
 const s=fs.fstatSync(fd,{bigint:true});if(!s.isFile()||s.uid!==BigInt(process.getuid())||s.nlink!==1n||(s.mode&0o077n)||s.size<=0n||s.size>262144n)return false;const m=JSON.parse(fs.readFileSync(fd,'utf8')),end=fs.fstatSync(fd,{bigint:true}),named=fs.lstatSync(f.path,{bigint:true}),sig=v=>[v.dev,v.ino,v.size,v.mtimeNs,v.ctimeNs].map(String).join(':');return sig(s)===sig(end)&&sig(end)===sig(named)&&Object.entries(f.metadata).every(([k,v])=>m[k]===v);}catch{return false;}finally{if(fd!==undefined)fs.closeSync(fd);}}
function processCurrent(a,terminal){try{const prior=a.packet.native.process,pid=prior.pid;try{process.kill(pid,0);}catch(e){return terminal&&e.code==='ESRCH'&&registryCurrent(a,true);}const result=JSON.parse(cp.execFileSync(process.env.ORCHESTRA_CLI310_WINDOW_PYTHON||'python3',['-c',script().toString(),'process',String(pid)],{encoding:'utf8',timeout:4500,maxBuffer:65536,stdio:['ignore','pipe','pipe'],env:{PATH:process.env.PATH,HOME:os.homedir(),...(process.env.ORCHESTRA_CLI310_STATUSLINE_ROOT?{ORCHESTRA_CLI310_STATUSLINE_ROOT:process.env.ORCHESTRA_CLI310_STATUSLINE_ROOT}:{})}}));F.inert(result);proc(result);return result.pid===pid&&result.uid===prior.uid&&result.start===prior.start&&result.executable===prior.executable&&registryCurrent(a);}catch{return false;}}
function sourceBirth(h){return ['parent','child','meta'].flatMap(k=>{const v=h.input[k];return [v.before.dev,v.before.ino];});}
function key(h){return JSON.stringify([h.taskId,h.generation,h.turn,h.facts.session_id,h.childId,h.facts.query_uuid,h.facts.native_prompt_id,h.facts.model,h.facts.model_uuid,...sourceBirth(h)]);}
function birthKey(h){return JSON.stringify([h.taskId,h.generation,h.turn,h.facts.session_id,h.childId,h.facts.parent_tool_use_id,h.facts.query_uuid,h.facts.native_prompt_id,...sourceBirth(h)]);}
function privateChild(h){try{const d=Object.getOwnPropertyDescriptor(h,'proof');if(!d||!Object.hasOwn(d,'value'))return false;const b=require('./claude_child_native_metadata').cli310Binding(d.value,{ring:h.ring,task:h.task,watch:h.watch,taskId:h.taskId,childId:h.childId});return !!(b&&b.facts===h.facts&&b.entry===h.entry&&b.cli310WindowProof===h.cli310WindowProof);}catch{return false;}}
function privateCohort(h){let by=cohorts.get(h.task);if(!by){by=new Map();cohorts.set(h.task,by);}const birth=birthKey(h);let value=by.get(h.childId);if(!value||value.birth!==birth){value={birth,latestSeen:null,invalidBirth:false};by.set(h.childId,value);}return value;}
function notOlder(a,b){const x=BigInt(a.packet.receipt.mono_ns),y=BigInt(b.packet.receipt.mono_ns);return x>y||x===y&&a.file.sha256===b.file.sha256;}
function rememberLatest(prior,a){if(prior&&(!prior.latestSeen||notOlder(a,prior.latestSeen)))prior.latestSeen=a;}
function current(ticket,h,state){const v=held.get(ticket);if(!v||v.invalidBirth||v.cohort.invalidBirth)return false;try{const terminal=state==='done'&&v.role.native_final_uuid===h.facts.model_uuid,at=v.role.acquisition.packet.receipt.wall_ms,a=v.role.acquisition,last=v.role.continuity?.acquisition||a,now=Date.now();return !!(privateChild(h)&&cohorts.get(h.task)?.get(h.childId)===v.cohort&&v.cohort.birth===birthKey(h)&&v.task===h.task&&v.watch===h.watch&&v.entry===h.entry&&v.key===key(h)&&h.current()&&now>=last.read_at_ms&&(terminal||now>=at&&now-at<=MAX_AGE)&&(!v.cohort.latestSeen||notOlder(last,v.cohort.latestSeen))
  &&([a,last].every(v=>fileCurrent(v)&&artifactCurrent(v.packet.collector,true)&&artifactCurrent(v.packet.native.image))&&newest(last,h.facts.session_id)&&processCurrent(last,terminal)));}catch{return false;}}
// Only the existing watch normalizer calls this bridge. A serialized watch or
// copied field has no saved ticket to move; changed scope/query/source revokes.
function carryOwner(task,prior,next,role,scope){try{
 if(!prior||!next||!['active','completed'].includes(role))return;F.inert(prior);F.inert(next);
 const get=k=>{const d=Object.getOwnPropertyDescriptor(task,k);need(!d||Object.hasOwn(d,'value'),'window owner accessor');return d?.value;};
 need(get(role==='completed'?'completed_watch_tracking':'watch_tracking')===next,'window canonical target');
 const marker=get('watch_finished');F.inert(marker);if(role==='completed')need(marker?.needs_input===false&&!next.clear_cancelled,'window completed carry');
 for(const ticket of retained.get(task)?.values()||[]){const v=held.get(ticket),h=v?.h;if(v?.watch!==prior)continue;
  if(scope(prior)!==scope(next)||prior.linked_at!==next.linked_at||get('created_at')!==h.generation||h.scopeRingEnsure()!==h.entry||h.entry.turn_id!==h.turn||h.entry.turn_prompt!==h.prompt||JSON.stringify(h.prompt)!==h.promptView){v.watch=null;continue;}v.watch=next;
 }
 }catch{/* no new capability on an unproved normalization */}}
function capturePhysical(w){
 try{if(!F.local(w)||!fs.existsSync(path.join(directory(),'records',w.session_id)))return null;
 const source=script(),args=['-c',source.toString(),'read',w.session_id,w.workspace_path,w.transcript_path],reply=cp.execFileSync(process.env.ORCHESTRA_CLI310_WINDOW_PYTHON||'python3',args,{encoding:'utf8',timeout:4500,maxBuffer:2097152,stdio:['ignore','pipe','pipe'],env:{PATH:process.env.PATH,HOME:os.homedir(),...(process.env.ORCHESTRA_CLI310_STATUSLINE_ROOT?{ORCHESTRA_CLI310_STATUSLINE_ROOT:process.env.ORCHESTRA_CLI310_STATUSLINE_ROOT}:{})}});
 const a=JSON.parse(reply);F.inert(a);need(a.packet.collector.sha256===F.hash(source)&&a.packet.collector.path===path.join(directory(),'collector.py')&&a.packet.receipt.host===os.hostname(),'window collector/image binding');const proof=Object.freeze({});reads.set(proof,{watch:w,acquisition:a});return proof;
 }catch{return null;}
}
function acquire(h,state){
 try{if(!privateChild(h)||!F.local(h.scopeWatch)||!h.current())return null;if(!fs.existsSync(path.join(directory(),'records',h.facts.session_id)))return null;
  let by=retained.get(h.task);if(!by){by=new Map();retained.set(h.task,by);}const previous=by.get(h.childId),cohort=privateCohort(h),read=reads.get(h.cli310WindowProof),prior=held.get(previous);
  // A physical observation belongs to this private birth even if its semantic
  // refusal prevents the first window ticket. Never roll back that knowledge.
  if(read?.watch===h.watch)rememberLatest(cohort,read.acquisition);
  need(!cohort.invalidBirth,'window native task restart');
  if(state==='done'&&previous&&current(previous,h,state))return previous;
  need(read?.watch===h.watch&&!read.remote,'window private physical read');const a=read.acquisition;need(a.read_at_ms<=h.facts.observed_at_ms&&h.facts.observed_at_ms-a.read_at_ms<=MAX_AGE,'window physical horizon');const role=roleFor(h,a),input=windowInput(h);
  if(!newest(a,h.facts.session_id)){
   // A later callback is an independently clocked currentness witness. It
   // neither replaces the base acquisition nor extends its active10s lease.
   const next=reads.get(capturePhysical(h.watch));need(next?.watch===h.watch&&h.current(),'window successor physical read');rememberLatest(cohort,next.acquisition);
   const value=decodeOne({contract:SOURCE,acquisition:next.acquisition,native_final_uuid:role.native_final_uuid},input,true),base=decode(role,input);
   if(value.taskStart!==base.taskStart)cohort.invalidBirth=true;
   role.continuity={acquisition:next.acquisition};
  }
  need(!cohort.latestSeen||notOlder(role.continuity?.acquisition||a,cohort.latestSeen),'window source rollback');
  const value=decode(role,input);if(prior?.birth===birthKey(h)&&prior.startTime!==value.taskStart)cohort.invalidBirth=true;need(!cohort.invalidBirth,'window native task restart');const ticket=Object.freeze({});held.set(ticket,{h,task:h.task,watch:h.watch,entry:h.entry,key:key(h),birth:birthKey(h),startTime:value.taskStart,role,cohort});by.set(h.childId,ticket);return current(ticket,h,state)?ticket:null;
 }catch{return null;}
}
function recorded(ticket,h,state){return current(ticket,h,state)?copy(held.get(ticket).role):null;}
function sanitize(role,input,mapping){
 decode(role,input);const r=copy(role),a=r.acquisition,p=a.packet,body=JSON.parse(bytes(p.input)),m=mapping;
 const safe=input.privacy?.kind==='typed-redacted-v1',nativeId=n=>safe?n:Number.parseInt(F.hash('window-pid:'+n).slice(0,7),16)+2,blob=b=>({base64:b.toString('base64'),sha256:F.hash(b),size:b.length});
 body.session_id=m.sid;body.prompt_id=body.prompt_id===input.facts.native_prompt_id?m.prompt:m.id(body.prompt_id);body.cwd=m.cwd;body.transcript_path=m.parent;if(body.scratchpad_dir)body.scratchpad_dir='/.signal-bank/replay/scratchpad';if(body.agent_type)body.agent_type='redacted';
 for(const t of body.tasks){const selected=t.id===input.facts.child_id;t.id=selected?m.child:m.id(t.id,'agent');for(const k of ['name','description','label'])if(Object.hasOwn(t,k))t[k]='[redacted]';if(t.cwd)t.cwd=m.cwd;if(t.model&&!selected)t.model='claude-redacted';if(t.agentType&&!selected)t.agentType='redacted';if(Object.hasOwn(t,'tokenCount'))t.tokenCount=0;if(t.tokenSamples)t.tokenSamples=t.tokenSamples.map(()=>0);}
 p.input=blob(Buffer.from(JSON.stringify(body)));p.receipt.host=safe&&/^host_[a-f0-9]{12}$/.test(p.receipt.host)?p.receipt.host:'host_'+F.hash(p.receipt.host).slice(0,12);
 const pidMap=new Map();for(const v of p.lineage)for(const k of ['pid','ppid'])if(!pidMap.has(v[k]))pidMap.set(v[k],nativeId(v[k]));for(const v of p.lineage){v.pid=pidMap.get(v.pid);v.ppid=pidMap.get(v.ppid);v.executable='/.signal-bank/replay/process';}
 const n=p.native,process=n.process;n.process=copy(p.lineage.at(-1));n.image.path=n.process.executable='/.signal-bank/replay/native/'+n.registry.metadata.version;p.lineage[p.lineage.length-1]=copy(n.process);
 Object.assign(p.channel,{pid:n.process.pid,session_id:m.sid});
 n.registry.path='/.signal-bank/replay/.claude/sessions/'+n.process.pid+'.json';Object.assign(n.registry.metadata,{pid:n.process.pid,sessionId:m.sid,cwd:m.cwd});
 p.collector.path='/.signal-bank/replay/collector.py';a.file.path=safe&&/^\/\.signal-bank\/replay\/window-[a-f0-9]{12}\.json$/.test(a.file.path)?a.file.path:'/.signal-bank/replay/window-'+F.hash(p.destination.path).slice(0,12)+'.json';p.destination.path=a.file.path;
 r.native_final_uuid=r.native_final_uuid?m.id(r.native_final_uuid):null;
 if(role.continuity){const follow={contract:SOURCE,acquisition:role.continuity.acquisition,native_final_uuid:role.native_final_uuid};r.continuity={acquisition:sanitize(follow,{...input,acquired_at_ms:Math.max(input.acquired_at_ms,follow.acquisition.read_at_ms)},mapping).acquisition};}
 const b=Buffer.from(JSON.stringify(p)+'\n');a.packet_bytes=blob(b);a.file.bytes=b.length;a.file.sha256=F.hash(b);a.file.signature[2]=String(b.length);return r;
}
module.exports={SOURCE,PACKET,MAX_AGE,decode,sanitize,capturePhysical,acquire,current,recorded,carryOwner};
