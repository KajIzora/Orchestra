'use strict';
// Optional captured own-child enrichment. Native audit remains the only lifecycle authority.
const assert=require('node:assert/strict'),crypto=require('node:crypto'),path=require('node:path');
const source=require('../live_feed_cowork_child_tail');
const CONTRACT='cowork-native-own-child-source-inputs-v1',tag=source.COWORK_CHILD_SOURCE;
const hash=s=>crypto.createHash('sha256').update(s).digest('hex'),copy=x=>JSON.parse(JSON.stringify(x));
const keys=(obj,allowed)=>assert(obj&&typeof obj==='object'&&!Array.isArray(obj)&&Object.keys(obj).every(k=>allowed.includes(k)),'closed Cowork source capture');
const watchKey=w=>JSON.stringify([w?.kind,w?.provider,w?.source,w?.host,w?.remote_host,w?.session_id,w?.audit_path,w?.linked_at,w?.execution_mode]);
function assertRecordingRoute(recordingLink,watch){
 for(const k of ['kind','provider','session_id','audit_path'])assert.equal(recordingLink?.[k],watch[k],'recording owns captured Cowork source cohort');
 assert(!recordingLink?.host&&!recordingLink?.remote_host&&(!recordingLink?.source||recordingLink.source==='local')&&(!recordingLink?.execution_mode||recordingLink.execution_mode==='local'),'recorded Cowork source requires local execution mode');
}
// References are storage only: every live acquisition still physically reads and
// validates the complete source. No reference can outlive its full cohort.
function createSnapshotCaptureEncoder(){
 let base=null;
 return{reset(){base=null;},encode(e){
  if(e.phase==='revoked'){base=null;return e;}
  assert(e.phase==='acquired'&&e.snapshot&&!e.snapshot_ref,'complete acquisition required by capture encoder');
  const fingerprint=source.coworkSnapshotFingerprint(e.snapshot);
  if(base&&base.task_id===e.task_id&&base.fingerprint===fingerprint&&base.query_at_ms===e.query_at_ms&&watchKey(base.watch)===watchKey(e.watch)){
   const {snapshot,...header}=e;
   return{...header,snapshot_ref:{sequence:base.sequence,fingerprint,observed_at_ms:snapshot.observed_at_ms}};
  }
  base={task_id:e.task_id,sequence:e.sequence,fingerprint,query_at_ms:e.query_at_ms,watch:e.watch};return e;
 }};
}
function createSnapshotResolver(capture){
 keys(capture,['contract','task_id','inputs']);assert(typeof capture.task_id==='string'&&capture.task_id);assert.equal(capture.contract,CONTRACT);assert(Array.isArray(capture.inputs)&&capture.inputs.length<=20000);
 let at=0,sequence=0,eligible=null,lastRead=0;const fulls=new Map(),members=new Set(capture.inputs);
 const snapshotFor=e=>{
  assert(members.has(e),'original captured input required');
  if(e.phase==='revoked')return null;
  if(e.snapshot)return e.snapshot;
  const base=fulls.get(e.snapshot_ref.sequence);assert(base,'prior full snapshot required');
  assert.equal(source.coworkSnapshotFingerprint(base.snapshot),e.snapshot_ref.fingerprint,'reference full content changed');
  return{...base.snapshot,observed_at_ms:e.snapshot_ref.observed_at_ms};
 };
 for(const e of capture.inputs){
  keys(e,['task_id','version','sequence','phase','observed_at_ms','watch','query_at_ms','snapshot','snapshot_ref']);assert.equal(e.version,1);assert(Number.isSafeInteger(e.sequence)&&e.sequence>sequence);sequence=e.sequence;assert(Number.isSafeInteger(e.observed_at_ms)&&e.observed_at_ms>=at);at=e.observed_at_ms;assert.equal(e.task_id,capture.task_id);assert(['acquired','revoked'].includes(e.phase));assert(e.phase==='revoked'&&e.query_at_ms==null||Number.isSafeInteger(e.query_at_ms)&&e.query_at_ms<=e.observed_at_ms);keys(e.watch,['kind','provider','source','host','remote_host','session_id','audit_path','linked_at','execution_mode']);assert(e.watch&&e.watch.provider==='claude_cowork'&&e.watch.kind==='ide_agent'&&(!e.watch.source||e.watch.source==='local')&&!e.watch.host&&!e.watch.remote_host);
  if(e.phase==='revoked'){assert(!Object.hasOwn(e,'snapshot')&&!Object.hasOwn(e,'snapshot_ref'));eligible=null;lastRead=0;continue;}
  assert(Object.hasOwn(e,'snapshot')!==Object.hasOwn(e,'snapshot_ref'),'one full snapshot or reference required');
  if(e.snapshot){assert.equal(watchKey(e.watch),watchKey(e.snapshot.watch));assert.equal(e.query_at_ms,e.snapshot.query_at_ms);assert(e.snapshot.observed_at_ms<=e.observed_at_ms);source.projectCoworkChildSourceSnapshot(copy(e.snapshot));fulls.set(e.sequence,e);eligible=e;lastRead=e.snapshot.observed_at_ms;}
  else{
   const ref=e.snapshot_ref;keys(ref,['sequence','fingerprint','observed_at_ms']);assert(Number.isSafeInteger(ref.sequence)&&ref.sequence<e.sequence&&eligible?.sequence===ref.sequence,'reference must name active prior full, not a chain or revoked cohort');assert(/^[a-f0-9]{64}$/.test(ref.fingerprint));assert(Number.isSafeInteger(ref.observed_at_ms)&&ref.observed_at_ms>=lastRead&&ref.observed_at_ms<=e.observed_at_ms,'original fresh read clock required');assert.equal(e.query_at_ms,eligible.query_at_ms);assert.equal(watchKey(e.watch),watchKey(eligible.watch));
   assert.equal(source.coworkSnapshotFingerprint({...eligible.snapshot,watch:e.watch,query_at_ms:e.query_at_ms}),ref.fingerprint,'exact same full source cohort required');
   source.projectCoworkChildSourceSnapshot(copy(snapshotFor(e)));lastRead=ref.observed_at_ms;
  }
 }
 return snapshotFor;
}
function validate(capture){createSnapshotResolver(capture);return capture;}
function clear(ring,taskId){const entry=ring.ensure(taskId),owned=e=>e.cowork_child_source===tag&&e.manual!==true&&e.source!=='manual',removed=new Set([...entry.events,...entry.thread_events].filter(owned).map(e=>e.seq));if(!removed.size)return;entry.events=entry.events.filter(e=>!removed.has(e.seq));entry.thread_events=entry.thread_events.filter(e=>!removed.has(e.seq));for(const seq of removed)entry.event_abs_ms.delete(seq);for(const[k,seq]of entry.event_keys)if(removed.has(seq))entry.event_keys.delete(k);entry.base_seq=entry.events.length?entry.events[0].seq:entry.next_seq;entry.content_reset_seq=entry.next_seq++;if(entry.events.length)ring.updateEvent(taskId,entry.events[0].seq,{});}
// A recording clock anchor is not a native watch link. Only original source events
// attest the serving cohort; direct callers must supply that entire actual binding.
function createReplayAdapter(capture,ring){
 const snapshotFor=createSnapshotResolver(capture);let cursor=0,current=null,lastAt=-Infinity;
 const retract=taskId=>{clear(ring,taskId);current=null;};
 function pump(taskId,wt,at){
  assert(Number.isSafeInteger(at)&&at>=lastAt,'original availability clock required');lastAt=at;
  if(current&&watchKey(wt)!==watchKey(current.watch))retract(taskId);
  for(;cursor<capture.inputs.length&&capture.inputs[cursor].observed_at_ms<=at;cursor++){
   const e=capture.inputs[cursor];
   if(e.phase==='revoked'){
    if(current&&watchKey(e.watch)===watchKey(current.watch)&&(e.query_at_ms==null||e.query_at_ms===current.query_at_ms))retract(taskId);
    continue;
   }
   if(current&&watchKey(e.watch)!==watchKey(current.watch))retract(taskId);
   if(watchKey(wt)!==watchKey(e.watch))continue;
   const entry=ring.ensure(taskId),s=snapshotFor(e);
   if(entry.t0_abs_ms!==s.query_at_ms||entry.latest_full_prompt!==s.prompt){retract(taskId);continue;}
   const ids=new Set([...ring.subagentSnapshot(taskId).map(c=>c.id),...entry.events.filter(x=>x.agent_id&&!x.cowork_child_source).map(x=>x.agent_id)]);
   assert(s.child_ids.every(id=>ids.has(id)),'source capture cannot admit child');
   const projected=source.projectCoworkChildSourceSnapshot(copy(s));
   retract(taskId);ring.append(taskId,projected.output);current=e;
  }
  if(current){const entry=ring.ensure(taskId);if(entry.t0_abs_ms!==current.query_at_ms||entry.latest_full_prompt!==snapshotFor(current).prompt)retract(taskId);}
  return null;
 }
 return{pump,pumpRecorded(taskId,recordingLink,at){
  // Native watch lineage is drawn only from available original inputs/revocations.
  // Stable recording route fields constrain that lineage; linked_at can be the
  // recording-relative anchor and is never substituted into an actual source watch.
  let attested=null;
  for(const e of capture.inputs){
   if(e.observed_at_ms>at)break;
   // An abandoned callback retains its original negative record, but cannot
   // replace a newer active serving cohort or revoke a different query.
   if(e.phase==='acquired'||!attested||watchKey(e.watch)===watchKey(attested.watch)&&(e.query_at_ms==null||e.query_at_ms===attested.query_at_ms))attested=e;
  }
  if(!attested)return pump(taskId,null,at);
  assertRecordingRoute(recordingLink,attested.watch);
  return pump(taskId,attested.watch,at);
 }};
}
function fromTrace(trace){const inputs=trace.filter(e=>e.kind==='cowork-child-source-input').map(e=>{assert(e.observed_at_ms>=e.payload.observed_at_ms);return copy(e.payload);});return validate({contract:CONTRACT,task_id:inputs[0]?.task_id,inputs});}


function preparePrivacy(rec,basePseudo){
 const original=rec.cowork_child_source_capture;if(!original)return null;const originalSnapshot=createSnapshotResolver(original);
 assert(['claude_cowork','cowork'].includes(rec.provider)&&rec.source==='local');
 for(const entry of rec.live_feed_rows||[])for(const a of entry.row?.agents||[]){if(a.lifecycle?.model!=null)assert(/^claude-[a-z0-9_.-]{1,150}$/i.test(a.lifecycle.model),'closed served Cowork child model');if(a.lifecycle?.effort!=null)assert(['low','medium','high','xhigh','max'].includes(a.lifecycle.effort),'closed served Cowork child effort');}
 for(const e of original.inputs)assertRecordingRoute(rec.watch_link,e.watch);
 const identities=new Set(),paths=new Map(),texts=new Map(),notes=[],cwdValues=new Set();
 const identityKeys=new Set(['uuid','session_id','sessionId','parent_tool_use_id','parentToolUseID','parentToolUseId','user_message_uuid','user_message_uuids','tool_use_id','toolUseId','task_id','agentId','agent_id','promptId','prompt_id','parentUuid','sourceToolAssistantUUID','id']);
 const scan=(v,k='')=>{if(Array.isArray(v))return v.forEach(x=>scan(x,k));if(v&&typeof v==='object')return Object.entries(v).forEach(([k,x])=>scan(x,k));if(typeof v==='string'&&identityKeys.has(k))identities.add(v);if(k==='cwd'&&typeof v==='string'&&v.startsWith('/'))cwdValues.add(v);};
 for(const e of original.inputs){if(!e.snapshot)continue;const snap=e.snapshot;for(const f of snap.files)scan(f.jsonl?f.text.trim().split('\n').map(JSON.parse):JSON.parse(f.text));identities.add(snap.watch.session_id);for(const id of snap.child_ids)identities.add(id);}
 for(const e of original.inputs)if(e.phase==='acquired')for(const row of source.projectCoworkChildSourceSnapshot(copy(originalSnapshot(e))).output)if(row.kind==='note'&&!notes.includes(row.text))notes.push(row.text);
 const cache=new Map(),pseudo=(v,kind)=>{if(typeof v!=='string')return basePseudo(v,kind);if(paths.has(v))return paths.get(v);if(!identities.has(v))return basePseudo(v,kind);if(cache.has(v))return cache.get(v);const d=hash(basePseudo(v,'id'));let mapped;if(v.startsWith('local_')&&/^[0-9a-f-]{36}$/i.test(v.slice(6))){identities.add(v.slice(6));mapped='local_'+pseudo(v.slice(6),'id');}else if(/^[0-9a-f-]{36}$/i.test(v))mapped=d.slice(0,8)+'-'+d.slice(8,12)+'-'+d.slice(12,16)+'-'+d.slice(16,20)+'-'+d.slice(20,32);else if(v.startsWith('toolu_'))mapped='toolu_'+d.slice(0,32);else mapped='id_'+d.slice(0,24);cache.set(v,mapped);return mapped;};
 const redact=value=>{if(typeof value!=='string')return value;if(texts.has(value))return texts.get(value);let out;const prefix=notes.find(n=>value.startsWith(n+' ')||value.startsWith(n+'\n'));if(prefix)out=redact(prefix)+value.slice(prefix.length,prefix.length+1)+'[redacted]';else out=value?'[redacted '+hash(basePseudo(value,'text')).slice(0,16)+']':'';texts.set(value,out);return out;};
 const fixed=new Set(['Library','Application Support','Claude','local-agent-mode-sessions','.claude','projects','subagents','audit.jsonl']);
 const pathMap=(value,home)=>{if(paths.has(value))return paths.get(value);assert(value.startsWith(home+'/'));let tail=value.slice(home.length+1).split('/').map(seg=>{if(fixed.has(seg))return seg;if(seg.startsWith('local_')){identities.add(seg);return pseudo(seg,'sess');}const suffix=seg.endsWith('.meta.json')?'.meta.json':seg.endsWith('.jsonl')?'.jsonl':'';let stem=suffix?seg.slice(0,-suffix.length):seg;if(stem.startsWith('agent-')){const id=stem.slice(6);identities.add(id);return 'agent-'+pseudo(id,'agent')+suffix;}if(identities.has(stem))return pseudo(stem,'id')+suffix;return path.basename(basePseudo(stem,'path'))+suffix;});const out='/sanitized/'+tail.join('/');paths.set(value,out);return out;};
 for(const e of original.inputs)if(e.snapshot){const s=e.snapshot;for(const f of s.files)pathMap(f.file,s.home_dir);pathMap(s.parent_path,s.home_dir);pathMap(s.watch.audit_path,s.home_dir);}
 for(const cwd of cwdValues)paths.set(cwd,'/sanitized/cwd/'+path.basename(basePseudo(cwd,'path')));
 const enums=new Set(['','user','assistant','attachment','system','result','init','status','task_started','task_updated','task_notification','tool_progress','command_lifecycle','success','error_during_execution','completed','cancelled','human','peer','background','scheduled','subagent','direct','end_turn','tool_use','thinking','text','tool_result','local','localhost','claude','claude_cowork','general-purpose','allowed','requesting']);
 const model=v=>{assert(typeof v==='string'&&/^claude-[a-z0-9_.-]{1,150}$/i.test(v));return v;};
 function mapRecord(r,metadata=false){const out={};for(const[k,v]of Object.entries(r)){if(identityKeys.has(k)){out[k]=Array.isArray(v)?v.map(x=>typeof x==='string'?pseudo(x,'id'):x):typeof v==='string'?pseudo(v,'id'):v;continue;}
  if(['timestamp','_audit_timestamp'].includes(k)){out[k]=v;continue;}
  if(['isMeta','isCompactSummary','isSidechain','isApiErrorMessage','isReplay','is_error','is_backgrounded','run_in_background'].includes(k)){out[k]=typeof v==='boolean'||v==null?v:'invalid';continue;}
  if(['type','subtype','status','terminal_reason','stop_reason','source','provider','host','remote_host','remoteHost','hostname'].includes(k)){out[k]=v==null?v:enums.has(v)?v:'other';continue;}
  if(['effort','perTurnEffort'].includes(k)){out[k]=v==null||typeof v==='boolean'||['low','medium','high','xhigh','max'].includes(v)?v:'invalid';continue;}
  if(k==='model'){if(!metadata)out[k]=model(v);continue;}
  if(k==='cwd'){out[k]=typeof v==='string'?pseudo(v,'path'):v;continue;}
  if(k==='origin'){out[k]={kind:enums.has(v?.kind)?v.kind:'other'};continue;}
  if(k==='prompt'||k==='result')out[k]=redact(v);
  if(k==='message'){out.message={};if(Object.hasOwn(v,'role'))out.message.role=enums.has(v.role)?v.role:'other';if(Object.hasOwn(v,'model'))out.message.model=model(v.model);if(Object.hasOwn(v,'stop_reason'))out.message.stop_reason=v.stop_reason==null?v.stop_reason:enums.has(v.stop_reason)?v.stop_reason:'other';if(Object.hasOwn(v,'usage')){const u=v.usage;if(u&&typeof u==='object'&&!Array.isArray(u)){out.message.usage={};for(const k of ['input_tokens','cache_creation_input_tokens','cache_read_input_tokens'])if(Object.hasOwn(u,k))out.message.usage[k]=typeof u[k]==='number'?u[k]:'invalid';}else out.message.usage='invalid';}const content=v.content;out.message.content=typeof content==='string'?redact(content):Array.isArray(content)?content.map(b=>{if(b.type==='text')return{type:'text',text:redact(b.text)};if(b.type==='thinking')return{type:'thinking'};if(b.type==='tool_use'){const input={};for(const[k,x]of Object.entries(b.input||{}))if(['prompt','description'].includes(k))input[k]=redact(x);else if(k==='subagent_type')input[k]=x==='general-purpose'?x:'other';return{type:'tool_use',id:pseudo(b.id,'tool'),name:b.name==='Agent'?'Agent':b.name==='Task'?'Task':'other',input,...(b.caller?{caller:{type:b.caller.type==='direct'?'direct':'other'}}:{})};}if(b.type==='tool_result')return{type:'tool_result',tool_use_id:pseudo(b.tool_use_id,'tool'),content:typeof b.content==='string'?redact(b.content):Array.isArray(b.content)?b.content.map(x=>({type:x.type==='text'?'text':'other',text:redact(x.text)})):b.content,...(Object.hasOwn(b,'is_error')?{is_error:b.is_error}: {})};return{type:'other'};}):content;}
 }
 return out;}
 function mapCapture(){const mappedFulls=new Map();const mapped={contract:CONTRACT,task_id:basePseudo(original.task_id,'task'),inputs:original.inputs.map(e=>{const watch={...e.watch,session_id:pseudo(e.watch.session_id,'sess'),audit_path:paths.get(e.watch.audit_path)||basePseudo(e.watch.audit_path,'path')};if(e.phase==='revoked')return{...e,task_id:basePseudo(e.task_id,'task'),watch};if(e.snapshot_ref){const base=mappedFulls.get(e.snapshot_ref.sequence);assert(base,'mapped prior full snapshot required');return{...e,task_id:basePseudo(e.task_id,'task'),watch,snapshot_ref:{...e.snapshot_ref,fingerprint:source.coworkSnapshotFingerprint(base)}};}const s=e.snapshot,files=s.files.map(f=>{const rows=f.jsonl?f.text.trim().split('\n').map(JSON.parse):JSON.parse(f.text),text=f.jsonl?rows.map(r=>JSON.stringify(mapRecord(r))).join('\n')+'\n':JSON.stringify(mapRecord(rows,true));const sig=f.signature.split(':');sig[2]=String(Buffer.byteLength(text));return{file:paths.get(f.file),jsonl:f.jsonl,signature:sig.join(':'),sha256:hash(text),text};});const snapshot={...s,home_dir:'/sanitized',watch,prompt:redact(s.prompt),child_ids:s.child_ids.map(id=>pseudo(id,'tool')),parent_path:paths.get(s.parent_path),files};mappedFulls.set(e.sequence,snapshot);return{...e,task_id:basePseudo(e.task_id,'task'),watch,snapshot};})};validate(mapped);return mapped;}
 const mapped=mapCapture(),mappedSnapshot=createSnapshotResolver(mapped);
 const normalized=(out,map)=>out.map(e=>({kind:e.kind,abs_ms:e.abs_ms,agent_id:map?pseudo(e.agent_id,'tool'):e.agent_id,text:e.text==null?e.text:map?redact(e.text):e.text,model:e.model,effort:e.effort,effort_cleared:e.effort_cleared,usage:e.usage,cowork_child_usage_observed_at:e.cowork_child_usage_observed_at,cwd:e.cwd==null?e.cwd:map?pseudo(e.cwd,'path'):e.cwd}));
 for(let i=0;i<original.inputs.length;i++)if(original.inputs[i].phase==='acquired')assert.deepEqual(normalized(source.projectCoworkChildSourceSnapshot(copy(originalSnapshot(original.inputs[i]))).output,true),normalized(source.projectCoworkChildSourceSnapshot(copy(mappedSnapshot(mapped.inputs[i]))).output,false),'Cowork child source privacy projection preserves source decision');
 const bindingMap=new Map();
 for(let i=0;i<original.inputs.length;i++)if(original.inputs[i].phase==='acquired'){const raw=source.projectCoworkChildSourceSnapshot(copy(originalSnapshot(original.inputs[i]))).output,safe=source.projectCoworkChildSourceSnapshot(copy(mappedSnapshot(mapped.inputs[i]))).output;for(let j=0;j<raw.length;j++)bindingMap.set(raw[j].cowork_child_binding,safe[j].cowork_child_binding);}
 const usageClock=v=>typeof v==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(v)&&Number.isFinite(Date.parse(v));
 const mapEvent=(raw,safe)=>{if(raw?.cowork_child_source!==tag)return safe;assert(bindingMap.has(raw.cowork_child_binding),'served child source must have original captured input');if(Object.hasOwn(raw,'usage')){assert(raw.usage&&Object.keys(raw.usage).length===3&&Number.isSafeInteger(raw.usage.context_used_tokens)&&raw.usage.context_used_tokens>0&&raw.usage.source==='claude-transcript'&&usageClock(raw.usage.stated_at)&&usageClock(raw.cowork_child_usage_observed_at),'closed own Cowork child usage');safe={...safe,usage:{...raw.usage},cowork_child_usage_observed_at:raw.cowork_child_usage_observed_at};}return{...safe,cowork_child_source:tag,cowork_child_binding:bindingMap.get(raw.cowork_child_binding),cowork_child_parent_query:pseudo(raw.cowork_child_parent_query,'id'),cowork_child_sdk_session:pseudo(raw.cowork_child_sdk_session,'sess'),cowork_child_native_agent:pseudo(raw.cowork_child_native_agent,'agent')};};
 return{pseudo,text:value=>texts.get(String(value)),transcript:(raw)=>raw.split('\n').filter(l=>l.trim()).map(l=>JSON.stringify(mapRecord(JSON.parse(l)))).join('\n')+'\n',finish:(out,{sanitizeEvent})=>{out.cowork_child_source_capture=mapped;if(Object.hasOwn(rec.watch_link||{},'working_folders')){assert(Array.isArray(rec.watch_link.working_folders)&&rec.watch_link.working_folders.every(x=>typeof x==='string'));out.watch_link.working_folders=rec.watch_link.working_folders.map(x=>pseudo(x,'path'));}for(let i=0;i<(rec.live_feed_rows||[]).length;i++){const raw=rec.live_feed_rows[i],safe=out.live_feed_rows[i];if(Object.hasOwn(raw.row||{},'history_events')){assert(Array.isArray(raw.row.history_events));safe.row.history_events=raw.row.history_events.map(e=>mapEvent(e,sanitizeEvent(e)));}for(const key of ['events'])if(Array.isArray(raw.row?.[key]))safe.row[key]=raw.row[key].map((e,j)=>mapEvent(e,safe.row[key][j]));for(let j=0;j<(raw.row?.agents||[]).length;j++){const a=raw.row.agents[j];if(a.lifecycle?.native_child_metadata_provenance?.source===tag){const pr=a.lifecycle.native_child_metadata_provenance;assert(Object.keys(pr).length===2&&usageClock(pr.usage_observed_at),'closed Cowork child usage provenance');safe.row.agents[j].lifecycle.native_child_metadata_provenance={...pr};}if(Array.isArray(a.events))safe.row.agents[j].events=a.events.map((e,k)=>mapEvent(e,safe.row.agents[j].events[k]));}if(Array.isArray(raw.new_events))safe.new_events=raw.new_events.map((e,j)=>mapEvent(e,safe.new_events[j]));}}};
}
module.exports={CONTRACT,createSnapshotCaptureEncoder,createSnapshotResolver,validate,createReplayAdapter,fromTrace,clear,preparePrivacy};
