'use strict';
// Explicit, field-only production-input component. This API rederives the own
// model/effort/location subset; it does not admit a child or certify whole RAW.
const F=require('../claude_cli310_fork_metadata'),sourceTransport=require('../claude_cli_child_source_transport'),path=require('node:path'),fs=require('node:fs');
const BODY_SOURCE='claude-cli310-native-own-child-directive-v1',BODY_SOURCE_V2='claude-cli317-native-own-child-directive-v2',BODY_COMPONENT='claude-cli310-fork-child-fields-v2';
const isBodySource=v=>v===BODY_SOURCE||v===BODY_SOURCE_V2,bodySourceFamily=v=>typeof v==='string'&&/^claude-cli(?:310|317)-native-own-child-directive-v[0-9]+$/.test(v);
function bodyRoleAliases(o,ids,childRole){for(const[k,v]of Object.entries(o||{})){const n=k.replace(/[_-]/g,'').toLowerCase();if(n==='rootpromptid')need(v===ids.root,'body root prompt alias');if(n==='childpromptid')need(childRole?v===ids.child:v==null||v==='','body child prompt alias');}return true;}
function bodyPromptIds(v){need(v&&isBodySource(v.source),'body source version');return v.source===BODY_SOURCE?{root:v.native_prompt_id,child:v.native_prompt_id}:{root:v.root_prompt_id,child:v.child_prompt_id};}
const SCALAR_KEYS=['usage','usage_provenance','reported_turn_duration_ms','reported_turn_duration_source','reported_turn_duration_semantics','reported_turn_duration_provenance'];
const copy=x=>JSON.parse(JSON.stringify(x)),same=(a,b)=>JSON.stringify(a)===JSON.stringify(b),need=F.need;
// One SHA-256 of an input's JSON per input object, for the life of one call that
// writes none of its inputs (tests/claude_cli310_child_input_digest_once.test.js).
// The store is local to that call, so it holds at most that call's inputs, and it
// is dropped when the call returns or throws. validate and replay also lend theirs
// to the derivation memo key below for as long as they run.
const digestOnce=()=>{const kept=new Map();return i=>{let h=kept.get(i);if(h===undefined)kept.set(i,h=F.hash(JSON.stringify(i)));return h;};};
let callDigest=null;
function withCallDigests(fn){const outer=callDigest;callDigest=digestOnce();try{return fn(callDigest);}finally{callDigest=outer;}}
// Derivation memo. deriveInput and deriveScalars are pure functions of the input's
// data: no clock, file, environment or module state, and they never write to it
// (tests/claude_cli310_child_metadata_derive_memo.test.js). One input is derived
// for itself, for each of its publications and for each scalar claim, so a single
// whole-recording validation repeats the same derivation many times. Only a plain
// JSON tree is memoised (Object/Array prototypes, own enumerable data keys, finite
// non-negative-zero numbers, no shared or cyclic objects), keyed by the SHA-256 of
// its JSON, so equal keys mean indistinguishable inputs. Failures are never kept;
// every hit returns a fresh deep copy.
const DERIVED=new Map(),DERIVED_MAX=4096,isProxy=require('node:util').types.isProxy;
function plainTree(root){
 const seen=new Set(),visit=(v,depth)=>{
  if(v===null||typeof v==='boolean'||typeof v==='string')return true;
  if(typeof v==='number')return Number.isFinite(v)&&!Object.is(v,-0);
  if(typeof v!=='object'||depth>64||seen.has(v)||isProxy(v))return false;
  seen.add(v);const array=Array.isArray(v);
  if(Object.getPrototypeOf(v)!==(array?Array.prototype:Object.prototype))return false;
  const keys=Reflect.ownKeys(v),entry=k=>{const d=Object.getOwnPropertyDescriptor(v,k);return !!d&&Object.hasOwn(d,'value')&&d.enumerable&&visit(d.value,depth+1);};
  if(array){if(keys.length!==v.length+1)return false;for(let n=0;n<v.length;n++)if(!entry(String(n)))return false;return true;}
  for(const k of keys)if(typeof k!=='string'||!entry(k))return false;
  return true;
 };
 return visit(root,0);
}
function derived(kind,i,derive){
 const key=plainTree(i)?kind+':'+(callDigest?callDigest(i):F.hash(JSON.stringify(i))):null;
 if(key!==null&&DERIVED.has(key)){const v=DERIVED.get(key);DERIVED.delete(key);DERIVED.set(key,v);return structuredClone(v);}
 const out=derive();
 if(key!==null){let kept;try{kept=structuredClone(out);}catch{return out;}DERIVED.set(key,kept);if(DERIVED.size>DERIVED_MAX)DERIVED.delete(DERIVED.keys().next().value);}
 return out;
}
function bytes(v,max){need(F.closed(v,['base64','sha256','size'])&&Number.isSafeInteger(v.size)&&v.size>0&&v.size<=max&&typeof v.base64==='string','bytes envelope');const b=Buffer.from(v.base64,'base64');need(b.toString('base64')===v.base64&&b.length===v.size&&F.hash(b)===v.sha256,'source bytes');const s=new TextDecoder('utf-8',{fatal:true}).decode(b);return s;}
function file(v,max,watch){if(watch?.source==='ssh')need(false,'remote source watch');need(F.closed(v,['path','bytes','before','after','path_after','open_flags','signature'])&&path.isAbsolute(v.path)&&v.open_flags===(fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW),'physical read');const text=bytes(v.bytes,max);for(const s of [v.before,v.after,v.path_after]){need(F.closed(s,['dev','ino','size','mode','uid','gid','nlink','mtimeMs','ctimeMs']),'stat keys');for(const k of ['dev','ino','size','mode','uid','gid','nlink'])need(Number.isSafeInteger(s[k])&&s[k]>=0,'stat integer');for(const k of ['mtimeMs','ctimeMs'])need(typeof s[k]==='number'&&Number.isFinite(s[k])&&s[k]>0,'stat clock');need((s.mode&0o170000)===0o100000&&!(s.mode&0o022)&&s.nlink===1&&s.size===v.bytes.size,'file type/size');}need(same(v.before,v.after)&&same(v.after,v.path_after)&&require('../claude_child_metadata_observation').stamp(v.after)===v.signature,'stable FD/path bracket');return text;}
function level(f){return{model:f.model,effort:f.effort,cwd:f.cwd,provenance:{source:F.CONTRACT,model_stated_at:f.model_stated_at,model_observed_at:f.model_observed_at,cwd_stated_at:f.cwd_stated_at,cwd_observed_at:f.cwd_observed_at}};}
function qualifiedInputFacts(i,includeParentEpisode=false){F.inert(i);const safe=Object.hasOwn(i,'privacy');need(F.closed(i,['contract','owner','acquired_at_ms','sources','facts',...(safe?['privacy']:[])])&&i.contract===F.CONTRACT,'input contract');const o=i.owner;need(F.closed(o,['task_id','task_created_at','watch','child_id','parent_tool_use_id','turn_id','native_prompt_id',...(Object.hasOwn(o,'question_resume')?['question_resume']:[]),...(Object.hasOwn(o,'permission_resume')?['permission_resume']:[]),...(Object.hasOwn(o,'wake_resume')?['wake_resume']:[])])&&typeof o.task_id==='string'&&o.task_id.length>0&&Number.isSafeInteger(o.turn_id)&&o.turn_id>=0&&F.selected(o.watch),'owner');need(F.closed(i.sources,['parent','meta','child','tail','at_ms',...(Object.hasOwn(i.sources,'window')?['window']:[])])&&Number.isSafeInteger(i.acquired_at_ms)&&i.sources.at_ms<=i.acquired_at_ms,'acquisition horizon');const w=o.watch,prefix=w.transcript_path.replace(/\.jsonl$/,'')+'/subagents/agent-'+o.child_id;need(i.sources.parent.path===w.transcript_path&&i.sources.child.path===prefix+'.jsonl'&&i.sources.meta.path===prefix+'.meta.json','named source paths');need(same(i.sources.child,i.sources.tail),'consumed tail/reopened child identity and bytes');const parentText=file(i.sources.parent,2*1024*1024,w),childText=file(i.sources.child,2*1024*1024,w),metaText=file(i.sources.meta,16384,w),f=F.facts({parentText,childText,metaText,watch:w,childId:o.child_id,parentToolUseId:o.parent_tool_use_id,observedAt:i.acquired_at_ms,questionResume:o.question_resume,permissionResume:o.permission_resume,wakeResume:o.wake_resume,includeParentEpisode});need([o.question_resume,o.permission_resume,o.wake_resume].filter(Boolean).length<=1,'distinct continuation roles');if(o.question_resume||o.permission_resume||o.wake_resume){const q=o.question_resume||o.permission_resume||o.wake_resume;need(q.task_id===o.task_id&&q.task_created_at===o.task_created_at&&q.child_id===o.child_id,'question resume owner');for(const [birth,source]of [[q.birth_parent,i.sources.parent],[q.birth_child,i.sources.child]])need(source.before.dev===birth.dev&&source.before.ino===birth.ino&&source.bytes.size>=birth.size,'same native source birth epoch');}need(same(f,i.facts)&&o.native_prompt_id===f.native_prompt_id,'source/facts/query disagreement');const birth=Date.parse(o.task_created_at),linked=Date.parse(F.queryWatch(w,o.question_resume||o.permission_resume||o.wake_resume).linked_at);need(Number.isSafeInteger(birth)&&birth<=linked&&linked<=f.round_at&&i.sources.at_ms>=f.round_at,'task/watch/query chronology');if(safe)need(F.closed(i.privacy,['kind','original_source_sha256',...(Object.hasOwn(i.privacy,'original_value_sha256')?['original_value_sha256']:[])])&&i.privacy.kind==='typed-redacted-v1'&&F.closed(i.privacy.original_source_sha256,['parent','child','meta','tail',...(Object.hasOwn(i.sources,'window')?['window']:[])])&&Object.values(i.privacy.original_source_sha256).every(x=>/^[a-f0-9]{64}$/.test(x)),'privacy provenance');if(i.privacy?.original_value_sha256)need(F.closed(i.privacy.original_value_sha256,Object.keys(SEMANTIC_CHILD_FIELDS).filter(k=>Object.hasOwn(i.privacy.original_value_sha256,k)))&&Object.keys(i.privacy.original_value_sha256).length>0&&Object.values(i.privacy.original_value_sha256).every(x=>/^[a-f0-9]{64}$/.test(x)),'privacy semantic commitments');if(Object.hasOwn(i.sources,'window'))require('../claude_cli310_child_window').decode(i.sources.window,i);return f;}
function deriveInput(i){return derived('input',i,()=>level(qualifiedInputFacts(i)));}
function parentEpisode(i){return F.ordinaryParentEpisode(qualifiedInputFacts(i,true));}
// Reuses actual consumed input custody; this pure recorded derivation is not
// live authority. Full body is optional and requires the captured own watch consent.
const bodyRedaction=n=>{const m='[redacted:'+n+']';return n<m.length?'█'.repeat(n):m.padEnd(n,'·');};
function sourcePrompt(i){deriveInput(i);if(i.owner.watch.ordinary_content_optin!==true)return null;const o=i.owner,w=o.watch,entries=F.parse(bytes(i.sources.child.bytes,2*1024*1024)).map(record=>({record})),meta=JSON.parse(bytes(i.sources.meta.bytes,16384)),own=require('../claude_cli310_child_prompt').ownBootstrap(entries,meta,{childId:o.child_id,parentSessionId:w.session_id,parentToolUseId:o.parent_tool_use_id,host:w.host||'',watchTracking:F.queryWatch(w,o.question_resume),...(o.permission_resume?{permissionResume:o.permission_resume}:{}),...(o.wake_resume?{wakeResume:o.wake_resume}:{}),lastReadAt:i.acquired_at_ms,parentText:bytes(i.sources.parent.bytes,2*1024*1024),observedAt:i.acquired_at_ms,ringTurn:o.turn_id,ringEntry:{turn_id:o.turn_id,turn_prompt:{kind:'prompt',prompt_origin:'human',native_prompt_id:o.native_prompt_id}}});if(!own)return null;
 let length=own.text.length;if(i.privacy){const m=/^\[redacted:(\d+)\](?:·*)$/.exec(own.text);if(!m&&own.text==='[redacted]')return null;if(m){length=Number(m[1]);need(Number.isSafeInteger(length)&&(own.text==='[redacted:'+length+']'||own.text===bodyRedaction(length)),'typed directive redaction');}else need(own.text===bodyRedaction(length),'typed directive redaction');}
 return {own,length};
}
function promptStatus(i){const p=sourcePrompt(i);return p&&p.length>4000?'oversize-preview-only':null;}
function deriveScalars(i){return derived('scalars',i,()=>nativeScalarValues(i));}
function nativeScalarValues(i){deriveInput(i);const out=F.nativeScalars({parentText:bytes(i.sources.parent.bytes,2*1024*1024),childText:bytes(i.sources.child.bytes,2*1024*1024),metaText:bytes(i.sources.meta.bytes,16384),watch:i.owner.watch,childId:i.owner.child_id,parentToolUseId:i.owner.parent_tool_use_id,observedAt:i.acquired_at_ms,...(Object.hasOwn(i.owner,'question_resume')?{questionResume:i.owner.question_resume}:{}),...(Object.hasOwn(i.owner,'permission_resume')?{permissionResume:i.owner.permission_resume}:{}),...(Object.hasOwn(i.owner,'wake_resume')?{wakeResume:i.owner.wake_resume}:{})});if(i.sources.window){const W=require('../claude_cli310_child_window'),v=W.decode(i.sources.window,i);out.usage={...(out.usage||{source:F.SCALARS,stated_at:v.provenance.observed_at}),context_window_tokens:v.window,context_window_source:W.SOURCE,context_window_observed_at:v.provenance.observed_at};out.usage_provenance={...(out.usage_provenance||{source:F.SCALARS,native_record:'subagent-statusline'}),context_window:v.provenance};}return out;}
function scalarFields(p){return SCALAR_KEYS.filter(k=>Object.hasOwn(p.fields,k));}
function projectScalars(p,i){const values=deriveScalars(i);return Object.fromEntries(scalarFields(p).map(k=>[k,values[k]]));}
function validateScalars(p,i){const keys=scalarFields(p);if(!keys.length)return;need(['working','blocked','done'].includes(p.child_state),'scalar child state');const actual=deriveScalars(i);for(const group of [SCALAR_KEYS.slice(0,2),SCALAR_KEYS.slice(2)])if(group.some(k=>keys.includes(k)))need(group.every(k=>keys.includes(k)),'scalar field group');if(keys.includes('reported_turn_duration_ms'))need(p.child_state==='done','completed native duration');for(const k of keys)need(Object.hasOwn(actual,k)&&same(p.fields[k],actual[k]),'served native scalar');if(keys.includes('usage')&&Object.hasOwn(p.fields.usage,'context_window_tokens')){const W=require('../claude_cli310_child_window'),role=i.sources.window,at=p.publication_clock?.at_ms;need(role&&Number.isSafeInteger(at)&&at>=role.acquisition.packet.receipt.wall_ms,'window publication horizon');const retained=p.child_state==='done'&&role.native_final_uuid===i.facts.model_uuid;need(retained||at-role.acquisition.packet.receipt.wall_ms<=W.MAX_AGE,'window publication lease expired');}}
function derivePrompt(i,source){if(source!==undefined)need(isBodySource(source),'body source version');const p=sourcePrompt(i);if(!p)return null;const {own,length}=p,o=i.owner,w=o.watch;
 // Existing ordinary body bound. Larger source stays honestly unavailable here;
 // a capped preview never becomes the complete full-prompt claim.
 if(length<1||length>4000||Buffer.from(own.text,'utf8').toString('utf8')!==own.text)return null;
 // Product source vocabulary is versioned inside the unchanged C-v2 slot.
 // Legacy values retain their exact single-namespace grammar and replay.
 source=source??(F.ordinary317Profile(i.facts.profile)?BODY_SOURCE_V2:BODY_SOURCE);need(isBodySource(source),'body source version');
 if(source===BODY_SOURCE&&F.ordinary317Profile(i.facts.profile)&&own.record.promptId!==o.native_prompt_id)return null;
 if(source===BODY_SOURCE_V2)need(F.ordinary317Profile(i.facts.profile),'body v2 source profile');
 for(const [k,v]of Object.entries(w)){const n=k.replace(/[_-]/g,'').toLowerCase();if(n==='rootpromptid')need(v===o.native_prompt_id,'body root prompt alias');if(n==='childpromptid')need(v==null||v==='','body root child alias');}
 return {source,task_id:o.task_id,task_created_at:o.task_created_at,session_id:w.session_id,child_id:o.child_id,...(source===BODY_SOURCE?{native_prompt_id:o.native_prompt_id}:{root_prompt_id:o.native_prompt_id,child_prompt_id:own.record.promptId}),turn_id:o.turn_id,bootstrap_uuid:own.record.uuid,root_query_uuid:i.facts.query_uuid,parent_tool_use_id:o.parent_tool_use_id,watch_identity:Object.fromEntries(['kind','provider','surface','source','session_id','transcript_path','workspace_path','linked_at'].map(k=>[k,w[k]])),watch_linked_at:w.linked_at,watch_binding_sha256:F.hash(require('../live_feed_archive_store').bindingKeyForWatch(w)),text:own.text,source_length:length,length_unit:'utf16-code-units',complete:true,truncated:false,stated_at:own.record.timestamp,observed_at:new Date(i.acquired_at_ms).toISOString()};
}
function validate(c){return withCallDigests(digest=>{F.inert(c);need(F.closed(c,['version','component','inputs','publications'])&&((c.version===1&&c.component===F.COMPONENT)||(c.version===2&&c.component===BODY_COMPONENT))&&Array.isArray(c.inputs)&&c.inputs.length>0&&c.inputs.length<=1000&&Array.isArray(c.publications)&&c.publications.length>0&&c.publications.length<=20000,'component');let total=0;const inputs=new Map();for(const i of c.inputs){deriveInput(i);const h=digest(i);need(!inputs.has(h),'duplicate input');inputs.set(h,i);total+=Object.values(i.sources).filter(v=>v?.bytes).reduce((n,v)=>n+v.bytes.size,0)+(i.sources.window?Buffer.byteLength(JSON.stringify(i.sources.window)):0);need(total<=32*1024*1024,'component consumed-byte cap');}for(const p of c.publications){need(F.closed(p,['input_sha256','publication_clock','child_id','child_state','fields']),'publication');const i=inputs.get(p.input_sha256);need(i&&p.child_id===i.owner.child_id&&['working','blocked','done','cancelled','unknown'].includes(p.child_state),'publication input');const l=deriveInput(i);need(F.closed(p.fields,['model','effort','cwd','native_child_metadata_provenance',...(Object.hasOwn(p.fields,'native_child_prompt')?['native_child_prompt']:[]),...scalarFields(p)]),'field subset');validateScalars(p,i);if(Object.hasOwn(p.fields,'native_child_prompt'))need(c.version===2&&['working','blocked','done'].includes(p.child_state)&&same(p.fields.native_child_prompt,derivePrompt(i,p.fields.native_child_prompt?.source))&&p.fields.native_child_prompt!=null,'served full child prompt');for(const k of ['model','effort','cwd'])need(p.fields[k]===l[k],'served field value');need(same(p.fields.native_child_metadata_provenance,l.provenance),'served field provenance');require('../feed_publication_clock').validatePublicationClock(p.publication_clock);need(p.publication_clock.at_ms>=i.acquired_at_ms&&p.publication_clock.at_ms>=(i.sources.window?.continuity?.acquisition.read_at_ms||0),'publication clock');}return c;});}
function replay(c){validate(c);return withCallDigests(digest=>c.publications.map(p=>({owner:copy(c.inputs.find(i=>digest(i)===p.input_sha256).owner),publication_clock:copy(p.publication_clock),metadata:deriveInput(c.inputs.find(i=>digest(i)===p.input_sha256)),...(p.fields.native_child_prompt?{child_prompt:copy(p.fields.native_child_prompt)}:{}),...(scalarFields(p).length?{native_scalars:Object.fromEntries(scalarFields(p).map(k=>[k,copy(p.fields[k])]))}:{})})));}
function fromRows(rows){F.inert(rows);const decoded=sourceTransport.decodeRows(rows),pubs=decoded.publications,inputs=decoded.inputs.map(x=>x.input);const hasBody=pubs.some(x=>Object.hasOwn(x.p.fields||{},'native_child_prompt')),c=validate({version:hasBody?2:1,component:hasBody?BODY_COMPONENT:F.COMPONENT,inputs,publications:pubs.map(x=>x.p)}),byHash=new Map(inputs.map(i=>[F.hash(JSON.stringify(i)),i]));const served=rows.filter(r=>r.kind==='served-row'&&(r.payload?.row?.agents||[]).some(a=>a.lifecycle?.native_child_metadata_provenance?.source===F.CONTRACT||bodySourceFamily(a.lifecycle?.native_child_prompt?.source))),matched=new Map();
 function counterpart(r,p,i){const row=r.payload?.row,o=i.owner,w=o.watch;try{F.aliases(row,{sid:w.session_id,cwd:w.workspace_path,host:w.host||'',query:i.facts.query_uuid,prompt:i.owner.native_prompt_id,root:true});F.aliases(row.lifecycle,{sid:w.session_id,cwd:w.workspace_path,host:w.host||'',query:i.facts.query_uuid,prompt:i.owner.native_prompt_id,root:true});if(r.task_id!==o.task_id||r.payload.task_id!==o.task_id||row.task_id!==o.task_id||row.session_key!==w.session_id||row.provider!=='claude'||row.surface!=='cli'||row.watch_linked_at!==w.linked_at||row.watch_binding_sha256!==F.hash(require('../live_feed_archive_store').bindingKeyForWatch(w))||row.turn_id!==o.turn_id||!['','local'].includes(row.watch_execution_mode??'')||row.lifecycle?.cwd!==w.workspace_path||!same(r.payload.publication_clock,p.publication_clock))return false;const xs=row.agents.filter(a=>a.id===o.child_id);if(xs.length!==1)return false;const ids=p.fields.native_child_prompt?bodyPromptIds(p.fields.native_child_prompt):{root:o.native_prompt_id,child:F.parse(Buffer.from(i.sources.child.bytes.base64,'base64').toString())[F.ordinary317Profile(i.facts.profile)?0:2].promptId};for(const v of [w,row,row.lifecycle])bodyRoleAliases(v,ids,false);for(const v of [xs[0],xs[0].lifecycle])bodyRoleAliases(v,ids,true);F.aliases(xs[0],{sid:w.session_id,cwd:w.workspace_path,host:w.host||'',childId:o.child_id,query:p.fields.native_child_prompt?.bootstrap_uuid,parentQuery:i.facts.query_uuid,parentToolUseId:o.parent_tool_use_id,prompt:ids.child});F.aliases(xs[0].lifecycle,{sid:w.session_id,cwd:w.workspace_path,host:w.host||'',childId:o.child_id,query:p.fields.native_child_prompt?.bootstrap_uuid,parentQuery:i.facts.query_uuid,parentToolUseId:o.parent_tool_use_id,prompt:ids.child});return xs[0].state===p.child_state&&Object.entries(p.fields).every(([k,v])=>same(xs[0].lifecycle[k],v));}catch{return false;}}
 for(const x of pubs){const i=byHash.get(x.p.input_sha256);need(i&&x.task===i.owner.task_id,'publication task');const matches=served.filter(r=>counterpart(r,x.p,i));need(matches.length===1,'exact served counterpart required');const m=matched.get(matches[0])||new Set();need(!m.has(x.p.child_id),'duplicate publication for served child');m.add(x.p.child_id);matched.set(matches[0],m);}
 for(const r of served)for(const a of r.payload.row.agents)if(a.lifecycle?.native_child_metadata_provenance?.source===F.CONTRACT||bodySourceFamily(a.lifecycle?.native_child_prompt?.source))need(matched.get(r)?.has(a.id),'unmatched served child field');return c;}
function fromTrace({traceText,traceStatus}){return fromRows(require('../production_trace_reader').readProductionTrace(traceText,traceStatus));}
function candidate(rec){let n=0;const seen=new Set();function visit(v){if(!v||typeof v!=='object'||isProxy(v)||seen.has(v)||++n>100000)return false;seen.add(v);for(const [k,d]of Object.entries(Object.getOwnPropertyDescriptors(v))){if(!Object.hasOwn(d,'value'))continue;if((k==='source_kind'||k==='source'||k==='contract')&&([F.CONTRACT,F.SCALARS].includes(d.value)||bodySourceFamily(d.value))||k==='component'&&[F.COMPONENT,BODY_COMPONENT].includes(d.value))return true;if(visit(d.value))return true;}return false;}return visit(rec);}
module.exports={CONTRACT:F.CONTRACT,COMPONENT:F.COMPONENT,BODY_SOURCE,BODY_SOURCE_V2,BODY_COMPONENT,isBodySource,bodySourceFamily,bodyPromptIds,bodyRoleAliases,SCALAR_KEYS,promptStatus,derivePrompt,deriveInput,parentEpisode,deriveScalars,validate,replay,fromRows,fromTrace,candidate};
// This typed projection retains only metadata/ancestry roles; all prompt,
// question, narration, diagnostics and filesystem strings are redacted. Whole
// recordings may retain closed question structure with opaque session-salted text. It is
// not the generic recording sanitizer and cannot grant whole-RAW privacy credit.
function sanitize(c,{preserveBodyLength=false,preserveQuestions=false}={}){validate(c);need(c.inputs.every(i=>i.privacy?.kind==='typed-redacted-v1')||c.inputs.every(i=>!Object.hasOwn(i,'privacy')),'mixed privacy');const out={version:c.version,component:c.component,inputs:[],publications:[]},mapped=new Map();
 const redacted='[redacted]';
 for(const original of c.inputs){const safe=original.privacy?.kind==='typed-redacted-v1';
  // A marker never grants passthrough. Re-project every consumed string; only
  // exact canonical pseudonym shapes retain identity on the second projection.
  const id=(v,kind='uuid')=>v===null?null:safe&&(kind==='uuid'?/^00000000-0000-4000-8000-[a-f0-9]{12}$/:new RegExp('^'+kind+'_[a-f0-9]{12}$')).test(v)?v:kind==='uuid'?'00000000-0000-4000-8000-'+F.hash(String(v)).slice(0,12):kind+'_'+F.hash(String(v)).slice(0,12);
  const nativeToolName=v=>['Agent','AskUserQuestion','SubagentHandback'].includes(v)?v:id(v,'native_tool');
  const promptMask=v=>{const m=safe?/^\[redacted:(\d+)\]·*$/.exec(v):null,n=m?Number(m[1]):v.length;return preserveBodyLength?bodyRedaction(n):m?'[redacted:'+n+']':'[redacted:'+v.length+']';};
  const originalSha=F.hash(JSON.stringify(original)),claims=c.publications.filter(p=>p.input_sha256===originalSha).flatMap(scalarFields),hasUsage=claims.includes('usage')&&!!deriveScalars(original).usage?.context_used_tokens,hasDuration=claims.includes('reported_turn_duration_ms'),hasWindow=!!original.sources.window;
  const ordinary317=F.ordinary317Profile(original.facts.profile),fork317=F.isForkCliProfile(original.facts.profile);
 const bodyOriginal=c.version===2?derivePrompt(original):null,i=copy(original),w=i.owner.watch,oldSid=w.session_id,sid=id(oldSid),child=id(i.owner.child_id,'agent'),tool=id(i.owner.parent_tool_use_id,'toolu'),cwd=safe&&/^\/\.signal-bank\/replay\/path_[a-f0-9]{12}$/.test(w.workspace_path)?w.workspace_path:'/.signal-bank/replay/path_'+F.hash(w.workspace_path).slice(0,12),parent='/.signal-bank/replay/'+sid+'.jsonl';
  const rawParent=F.parse(bytes(original.sources.parent.bytes,2*1024*1024)),rawChild=F.parse(bytes(original.sources.child.bytes,2*1024*1024));
  const native317=ordinary317||[...rawParent,...rawChild].some(r=>r.turnCompanion===true||r.queueTranscriptOnly===true||Object.hasOwn(r,'session_id')||Object.hasOwn(r,'pendingBackgroundAgentCount')||(r.message?.content||[]).some?.(b=>b.type==='tool_use'&&Object.hasOwn(b.input||{},'run_in_background')));
  // Whole fork recordings retain the question's closed structure and equality,
  // with session-salted opaque text. Standalone field components stay field-only.
  const questionText=v=>safe&&/^id_[a-f0-9]{12}$/.test(v)?v:'id_'+F.hash(oldSid+'\0'+String(v)).slice(0,12);
  const questionInput=v=>({questions:v.questions.map(q=>({question:questionText(q.question),...(Object.hasOwn(q,'header')?{header:redacted}:{}),...(Object.hasOwn(q,'multiSelect')?{multiSelect:q.multiSelect===true}:{}),options:q.options.map(o=>({label:questionText(o.label),...(Object.hasOwn(o,'description')?{description:redacted}:{})}))}))});
  const questionResult=v=>({...questionInput(v),answers:Object.fromEntries(Object.entries(v.answers).map(([k,v])=>[questionText(k),Array.isArray(v)?v.map(questionText):questionText(v)])),...(Object.hasOwn(v,'annotations')?{annotations:{}}:{})});
  const handbackCalls=new Set(rawChild.flatMap(r=>(Array.isArray(r.message?.content)?r.message.content:[]).filter(b=>b.type==='tool_use'&&b.name==='SubagentHandback').map(b=>b.id)));
  const background=ordinary317?F.childBackgroundContinuations(rawChild,{
   sid:oldSid,childId:original.owner.child_id,cwd:w.workspace_path,allowPlainReturn:w.source==='local',
  }):null,backgroundJobs=[...(background?.jobs.values()||[])],backgroundCalls=new Map(backgroundJobs.map(j=>[j.toolId,j]));
  const safeJob=j=>({id:id(j.id,'job'),toolId:id(j.toolId,'toolu'),output:'/.signal-bank/replay/'+sid+'/tasks/'+id(j.id,'job')+'.output',description:redacted});
  const safePeerBody=redacted+'\n  '+redacted,safePeerFrame=child=>'<agent-message from="'+child+'">\n'+safePeerBody+'\n</agent-message>';
  const peerFrames=new Map(rawParent.filter(r=>r.origin?.kind==='peer').map(r=>[F.peerHandbackUser(r,{sid:oldSid,cwd:w.workspace_path,childId:r.origin.from,builtinType:r.origin.name,version:F.factsNativeVersion(original.facts)}).frame,safePeerFrame(id(r.origin.from,'agent'))]));
  const exitContent=ordinary317?require('../claude_native_session_usage').isCliExitContent:()=>false,exitStart=rawParent.findIndex(r=>r.type==='user'&&exitContent(r.message?.content)),exitTerminal=exitStart<0?null:rawParent.slice(0,exitStart).filter(r=>r.type==='assistant').at(-1)?.uuid;
  const carrier=rawChild.find(r=>r.uuid===original.facts.model_uuid);
  const usage=hasUsage?Object.fromEntries(['input_tokens','cache_creation_input_tokens','cache_read_input_tokens'].map(k=>[k,carrier.message.usage[k]])):null;
  const hasWindowFinal=hasWindow&&carrier?.message.stop_reason==='end_turn';
  const finalBlocks=carrier.message.content.filter(b=>b.type==='text');
  const nativeFinal=finalBlocks.map(b=>b.text).join('\n');
  const redactedFinal=hasDuration||hasWindowFinal?finalBlocks.map(()=>redacted).join('\n'):redacted;
  function noticeText(text){
   const job=backgroundJobs.find(j=>text===require('../claude_child_background_attachment').terminalPrompt({...j,command:j.description}));
   if(job)return require('../claude_child_background_attachment').terminalPrompt({...safeJob(job),command:redacted});
   const scope=F.taskNoticeSelection(text,{sid:oldSid,parentRows:rawParent}),value=F.taskNotice(text,scope),selected=scope.childId===original.owner.child_id&&scope.parentToolUseId===original.owner.parent_tool_use_id,nativeChild=id(scope.childId,'agent'),nativeTool=id(scope.parentToolUseId,'toolu');
   // Preserve the native disagreement without retaining either result. The
   // redacted component must not infer duration from synthetic equality.
   const distinctResult=selected&&value.resumed_own_background&&(hasWindowFinal||hasUsage)&&value.result!==nativeFinal;
   const result=distinctResult?'[redacted:distinct-result]':selected?redactedFinal:redacted;
   return '<task-notification>\n<task-id>'+nativeChild+'</task-id>\n'+(F.taskNoticeHeader(text).parentToolUseId?'<tool-use-id>'+nativeTool+'</tool-use-id>\n':'')+'<output-file>/.signal-bank/replay/'+sid+'/tasks/'+nativeChild+'.output</output-file>\n<status>completed</status>\n<summary>[redacted]</summary>\n<note>'+(value.pending_own_background||value.resumed_own_background?value.note:redacted)+'</note>\n<result>'+result+'</result>\n<usage><subagent_tokens>0</subagent_tokens><tool_uses>0</tool_uses><duration_ms>'+(selected&&hasDuration?value.duration:0)+'</duration_ms></usage>\n</task-notification>';
  }

  function agentInput(input){
   const fields={description:redacted};
   if(!ordinary317)fields.subagent_type='fork';
   else if(Object.hasOwn(input,'subagent_type'))fields.subagent_type=F.ordinaryBuiltinType(input.subagent_type)?input.subagent_type:'redacted';
   fields.prompt=bodyOriginal?promptMask(input.prompt):redacted;
   if(native317){
    if(Object.hasOwn(input,'run_in_background'))fields.run_in_background=input.run_in_background;
    if(Object.hasOwn(input,'model'))fields.model=['sonnet','opus','haiku','fable'].includes(input.model)?input.model:'redacted';
    if(Object.hasOwn(input,'effort'))fields.effort=['low','medium','high','xhigh','max'].includes(input.effort)?input.effort:'redacted';
   }
   return fields;
  }
  function block(b,bootstrap=false){if(b.type==='tool_use'){const v={type:'tool_use',id:id(b.id,'toolu'),name:ordinary317?(backgroundCalls.has(b.id)?'Bash':nativeToolName(b.name)):b.name==='Agent'?'Agent':b.name==='AskUserQuestion'?'AskUserQuestion':'redacted',input:b.name==='Agent'?agentInput(b.input):preserveQuestions&&fork317&&b.name==='AskUserQuestion'?questionInput(b.input):ordinary317&&b.name==='SubagentHandback'?{message:redacted}:backgroundCalls.has(b.id)?{command:redacted,description:redacted,run_in_background:true,...(Object.hasOwn(b.input,'timeout')?{timeout:b.input.timeout}:{})}:{},...(Object.hasOwn(b,'caller')?{caller:{type:'direct'}}:{})};return v;}if(b.type==='tool_result')return{type:'tool_result',tool_use_id:id(b.tool_use_id,'toolu'),content:bootstrap?[{type:'text',text:'Fork started — that fork is you.'}]:ordinary317&&handbackCalls.has(b.tool_use_id)?[{type:'text',text:JSON.stringify({success:true,message:'Report delivered to your caller.'})}]:backgroundCalls.has(b.tool_use_id)?require('../claude_child_background_attachment').launchedResult(safeJob(backgroundCalls.get(b.tool_use_id))):redacted,...(Object.hasOwn(b,'is_error')?{is_error:b.is_error}:{})};if(b.type==='thinking')return{type:'thinking',thinking:redacted};return{type:'text',text:bootstrap?(bodyOriginal?'<fork-boilerplate>\n[redacted]\n</fork-boilerplate>\n\nYour directive: '+promptMask(bodyOriginal.text):'<fork-boilerplate>\n[redacted]\nYour directive: '+redacted):redacted};}
  // A fork's inherited Agent message must remain the exact parent copy after
  // redaction, including the same closed native stop-reason marker.
  function row(r,index,childRow){if(r.type==='fork-context-ref')return{type:r.type,agentId:child,parentSessionId:sid,parentLastUuid:id(r.parentLastUuid),contextLength:r.contextLength};if(!r.uuid){if(native317&&r.type==='session-owner')return{type:r.type,sessionId:sid,accountUuid:id(r.accountUuid),organizationUuid:id(r.organizationUuid)};if(native317&&r.type==='tools-used')return{type:r.type,sessionId:sid,tools:r.tools.map(nativeToolName)};if(r.type==='cost-state'){const v={type:r.type,sessionId:sid,totalCostUSD:0};for(const k of ['totalAPIDuration','totalAPIDurationWithoutRetries','totalToolDuration','totalLinesAdded','totalLinesRemoved','totalDuration'])v[k]=0;v.startTime=r.startTime;v.modelUsage=Object.fromEntries(Object.entries(r.modelUsage).map(([model,usage])=>[model,Object.fromEntries(Object.keys(usage).map(k=>[k,0]))]));v.hasUnknownModelCost=r.hasUnknownModelCost;return v;}if(r.type==='queue-operation')return{type:r.type,operation:r.operation,timestamp:new Date(r.timestamp).toISOString(),sessionId:sid,...(['enqueue','remove'].includes(r.operation)?{content:peerFrames.has(r.content)?peerFrames.get(r.content):noticeText(r.content)}:{}),...(r.operation==='remove'?{reason:r.reason,...(r.reason==='delivered_to_agent'?{}:{commandUuid:id(r.commandUuid),deliveryId:id(r.deliveryId)})}:{})};if(r.type==='file-history-snapshot')return{type:r.type,messageId:id(r.messageId),snapshot:{messageId:id(r.messageId),trackedFileBackups:{},timestamp:new Date(Date.parse(r.snapshot.timestamp)).toISOString()},isSnapshotUpdate:false};if(r.type==='api-request-shape')return{type:r.type,sessionId:sid,...(ordinary317&&childRow?{agentId:child}:{}),shapeHash:'0'.repeat(64),timestamp:new Date(Date.parse(r.timestamp)).toISOString(),...(Object.hasOwn(r,'version')?{version:typeof r.version==='string'&&r.version.length<=100?r.version:null}:{}),shape:{system:[],tools:[]}};if(r.type==='api-request-blob')return{type:r.type,sessionId:sid,...(ordinary317&&childRow?{agentId:child}:{}),hash:'0'.repeat(64),message:{role:r.message.role,content:[]}};if(r.type==='api-request')return{type:r.type,sessionId:sid,...(ordinary317&&childRow?{agentId:child}:{}),id:id(r.id),timestamp:new Date(Date.parse(r.timestamp)).toISOString(),...(Object.hasOwn(r,'version')?{version:typeof r.version==='string'&&r.version.length<=100?r.version:null}:{}),querySource:r.querySource,shapeHash:'0'.repeat(64),params:{},...(r.base?{base:id(r.base)}:{}),keep:0,tail:[],cacheControl:[],requestDigest:'0'.repeat(64)};const n={type:r.type,sessionId:sid};for(const k of Object.keys(r))if(!['type','sessionId'].includes(k))n[k]=k==='leafUuid'?id(r[k]):redacted;return n;}
   // Only own assistant execution carriers contribute model/effective effort.
   // Other metadata-looking source strings are not field claims or safe prose.
   const ownAssistant=childRow&&index>(ordinary317?0:2)&&r.type==='assistant',v={};for(const k of ['type','version','entrypoint','isSidechain'])if(Object.hasOwn(r,k))v[k]=k==='version'&&!(typeof r[k]==='string'&&r[k].length<=100)?null:r[k];if(Object.hasOwn(r,'timestamp'))v.timestamp=new Date(Date.parse(r.timestamp)).toISOString();
   if(r.type==='system')v.subtype=r.subtype;
   if(ownAssistant){const override=r.perTurnEffort,ownOverride=ordinary317?override!=null&&typeof override!=='boolean':override!=null,effort=ownOverride?override:r.effort;if(effort!=null)v[ownOverride?'perTurnEffort':'effort']=effort;}
   if((c.version===2&&childRow&&(index===1||index===2)||native317)&&r.userType==='external')v.userType='external';for(const k of ['uuid','parentUuid','promptId','sourceToolAssistantUUID'])if(Object.hasOwn(r,k))v[k]=id(r[k]);v.sessionId=sid;v.cwd=cwd;if(childRow)v.agentId=child;
   if(r.type==='attachment'&&r.attachment.type==='total_tokens_reminder'){
    v.attachment={type:r.attachment.type,text:'<total_tokens>0 tokens left</total_tokens>'};
    return v;
   }
   if(r.type==='attachment'){if(childRow&&ordinary317&&r.attachment?.type==='queued_command'){need(F.childCoordinatorAttachment(r),'typed child coordinator diagnostic');v.attachment={type:'deferred_tools_record',entries:[],toolInputCopies:[]};return v;}if(ordinary317&&r.attachment?.type==='queued_command'){const a=r.attachment,owner=/^<task-notification>\n<task-id>([^<>\n]+)<\/task-id>\n<tool-use-id>([^<>\n]+)<\/tool-use-id>\n/.exec(a.prompt),value=F.taskNotice(a.prompt,{sid:oldSid,childId:owner[1],parentToolUseId:owner[2]});v.attachment={type:a.type,prompt:noticeText(a.prompt),source_uuid:id(a.source_uuid),delivery_id:id(a.delivery_id),commandMode:a.commandMode,origin:copy(a.origin),runId:id(a.runId,'run'),timestamp:a.timestamp,toolsUsedDelta:['SubagentHandback'],usage:{totalTokens:0,toolUses:0,durationMs:hasDuration&&owner[1]===original.owner.child_id?value.duration:0}};return v;}if(native317&&r.attachment?.type==='edited_text_file'){const a=r.attachment;v.attachment={type:a.type,filename:redacted,snippet:redacted,...(a.rereadEntry?{rereadEntry:{timestamp:a.rereadEntry.timestamp,contentHash:'0',contentLength:0,...(a.rereadEntry.isPartialView===true?{isPartialView:true}:{}),...(a.rereadEntry.readBaseline?{readBaseline:{sha256:'0'.repeat(64),bytes:0}}:{})}}:{})};return v;}v.attachment={};for(const[k,z]of Object.entries(r.attachment))v.attachment[k]=k==='type'?z:typeof z==='boolean'?z:typeof z==='number'?0:Array.isArray(z)?[]:z&&typeof z==='object'?{}:redacted;return v;}
   if(r.type==='system'){if(native317){v.gitBranch=redacted;for(const k of ['durationMs','messageCount','pendingBackgroundAgentCount','isMeta','hookCount','hookErrors','hookAdditionalContext','preventedContinuation','stopReason','hasOutput','level'])if(Object.hasOwn(r,k))v[k]=Array.isArray(r[k])?[]:r[k];if(r.hookInfos)v.hookInfos=r.hookInfos.map(h=>({command:redacted,durationMs:h.durationMs}));if(r.toolUseID)v.toolUseID=id(r.toolUseID);if(r.session_id)v.session_id=sid;}return v;}if(ordinary317&&r.type==='user'&&exitContent(r.message?.content)){if(Object.hasOwn(r,'isMeta'))v.isMeta=r.isMeta;v.message={role:'user',content:r.message.content};return v;}const bootstrap=!ordinary317&&childRow&&index===2,ordinaryBootstrap=ordinary317&&childRow&&index===0;if(native317&&r.queueTranscriptOnly===true)v.queueTranscriptOnly=true;if(native317&&r.turnCompanion===true){v.gitBranch='[redacted]';v.isMeta=true;v.turnCompanion=true;v.queueSkipAttachments=true;if(r.queueSkipSlashCommands===true)v.queueSkipSlashCommands=true;v.message={role:'user',content:'<system-reminder>\n<tools-used-before-summary>'+/<tools-used-before-summary>([^<]+)<\/tools-used-before-summary>/.exec(r.message.content)[1].split(', ').map(nativeToolName).sort().join(', ')+'</tools-used-before-summary>\n</system-reminder>'};return v;}if(ordinary317&&childRow&&background.notices.has(r.uuid)){const content=noticeText(r.message.content.slice(F.BACKGROUND_NOTICE_PREFIX.length));v.gitBranch=redacted;v.isMeta=true;v.origin={kind:'task-notification',producer:'session-task'};v.joinedNoticeLengths=[content.length];v.joinedNoticeOwn=[true];v.joinedNoticeRunIds=r.joinedNoticeRunIds.map(x=>id(x,'run'));v.message={role:'user',content:F.BACKGROUND_NOTICE_PREFIX+content};return v;}if(ordinary317&&childRow&&r.type==='user'&&r.isMeta===true){v.gitBranch=redacted;v.isMeta=true;v.message={role:'user',content:r.message.content};return v;}if(ordinary317&&r.origin?.kind==='peer'){v.isMeta=true;v.promptSource='system';v.turnOrigin='peer';v.queueSkipAttachments=true;v.queueSkipSlashCommands=true;v.origin={kind:'peer',from:id(r.origin.from,'agent'),senderTaskId:id(r.origin.senderTaskId,'agent'),name:r.origin.name,body:safePeerBody,handback:true,handbackReportText:redacted};v.turnPosition=copy(r.turnPosition);v.message={role:'user',content:safePeerFrame(id(r.origin.from,'agent'))};return v;}if(r.type==='user'&&r.origin?.kind==='task-notification'){v.origin={kind:'task-notification',producer:'session-task',runId:id(r.origin.runId,'run')};v.promptSource='system';if(r.turnOrigin)v.turnOrigin='task_notification';v.queueSkipAttachments=true;v.userType='external';if(r.turnPosition)v.turnPosition=copy(r.turnPosition);v.message={role:'user',content:noticeText(r.message.content)};}else if(r.type==='user'&&(r.origin?.kind==='human'||r.turnOrigin==='human')){v.origin={kind:'human'};v.turnOrigin='human';if(r.promptSource==='typed')v.promptSource='typed';if(r.turnPosition)v.turnPosition=copy(r.turnPosition);v.message={role:'user',content:redacted};}else{v.message={role:r.message.role,...(ownAssistant?{model:r.message.model}:{}),content:typeof r.message.content==='string'?(ordinaryBootstrap&&bodyOriginal?promptMask(r.message.content):redacted):r.message.content.map(b=>block(b,bootstrap))};if((!childRow||native317&&!ordinary317&&index===1)&&(r.uuid===exitTerminal||native317&&['tool_use','end_turn'].includes(r.message.stop_reason)))v.message.stop_reason=r.uuid===exitTerminal?'end_turn':r.message.stop_reason;if(ownAssistant&&r.uuid===original.facts.model_uuid){if(usage)v.message.usage=copy(usage);if(hasDuration||hasWindowFinal||background?.notices.size&&r.message.stop_reason==='end_turn')v.message.stop_reason='end_turn';}if(r.wireToolInputs)v.wireToolInputs=Object.fromEntries(v.message.content.filter(b=>b.type==='tool_use').map(b=>[b.id,b.input]));}
   if(ownAssistant&&background?.splitTerminalRows.has(r.uuid)){
    // Both blocks share one exact native response header after redaction.
    v.apiBlockIndex=r.apiBlockIndex;
    v.requestId=id(r.requestId,'request');
    v.requestRef=id(r.requestRef);
    v.message.id=id(r.message.id,'message');
    v.message.stop_reason='end_turn';
    if(usage)v.message.usage=copy(usage);
   }
   if(ownAssistant&&background?.plainReturn?.uuid===r.uuid)v.message.stop_reason='end_turn';
   if(preserveQuestions&&fork317&&childRow&&r.toolUseResult?.questions)v.toolUseResult=questionResult(r.toolUseResult);
   if(ordinary317&&childRow&&r.toolUseResult?.backgroundTaskId){const job=backgroundJobs.find(j=>j.result.uuid===r.uuid);need(job,'owned background result privacy');v.toolUseResult={stdout:'',stderr:'',interrupted:false,isImage:false,noOutputExpected:false,backgroundTaskId:id(job.id,'job')};}
   if(ordinary317&&childRow&&r.toolEndsTurn===true)v.toolEndsTurn=true;
   if(childRow&&original.owner.permission_resume&&r.parentUuid===original.owner.permission_resume.native_call_uuid&&Array.isArray(r.message?.content)&&r.message.content.some(b=>b.tool_use_id===original.owner.permission_resume.permission_tool_use_id)&&r.permissionDecision){v.permissionDecision=copy(r.permissionDecision);if(r.toolUseResult&&Object.hasOwn(r.toolUseResult,'interrupted'))v.toolUseResult={interrupted:r.toolUseResult.interrupted};}
   if(!childRow&&r.toolUseResult?.status==='async_launched'&&typeof r.toolUseResult.agentId==='string'){const a=r.toolUseResult,nativeChild=id(a.agentId,'agent');v.toolUseResult={isAsync:a.isAsync,status:a.status,agentId:nativeChild,description:redacted,resolvedModel:/^claude-(?:sonnet|haiku|opus|fable)-[0-9]+(?:-[0-9]+)*$/.test(a.resolvedModel)?a.resolvedModel:'claude-redacted',prompt:bodyOriginal?promptMask(a.prompt):redacted,outputFile:'/.signal-bank/replay/'+sid+'/tasks/'+nativeChild+'.output',canReadOutputFile:a.canReadOutputFile,canContinueAgent:a.canContinueAgent};}return v;
  }
  const parentText=rawParent.map((r,n)=>row(r,n,false)).map(JSON.stringify).join('\n')+'\n',childText=rawChild.map((r,n)=>row(r,n,true)).map(JSON.stringify).join('\n')+'\n',meta=JSON.parse(bytes(i.sources.meta.bytes,16384));meta.toolUseId=tool;meta.description=redacted;
  i.owner.task_created_at=new Date(Date.parse(i.owner.task_created_at)).toISOString();i.owner.task_id=id(i.owner.task_id,'task');i.owner.child_id=child;i.owner.parent_tool_use_id=tool;i.owner.native_prompt_id=id(i.owner.native_prompt_id);i.owner.watch={kind:'ide_agent',provider:'claude',surface:'cli',source:w.source,...(w.source==='ssh'?{host:/^host_[a-f0-9]{12}$/.test(w.host)?w.host:id(w.host,'host')}:{}),session_id:sid,transcript_path:parent,workspace_path:cwd,linked_at:new Date(Date.parse(w.linked_at)).toISOString(),...(w.execution_mode?{execution_mode:w.execution_mode}:{}),...(w.ordinary_content_optin===true?{ordinary_content_optin:true}:{})};
  const texts={parent:parentText,child:childText,tail:childText,meta:JSON.stringify(meta)},paths={parent,tail:parent.replace(/\.jsonl$/,'')+'/subagents/agent-'+child+'.jsonl',child:parent.replace(/\.jsonl$/,'')+'/subagents/agent-'+child+'.jsonl',meta:parent.replace(/\.jsonl$/,'')+'/subagents/agent-'+child+'.meta.json'};for(const k of ['parent','child','meta','tail']){const f=i.sources[k],b=Buffer.from(texts[k]);f.path=paths[k];f.bytes={base64:b.toString('base64'),sha256:F.hash(b),size:b.length};if(f.remote){f.remote.host=i.owner.watch.host;for(const n of ['before','after'])f.remote[n][2]=String(b.length);}else{for(const n of ['before','after','path_after'])f[n].size=b.length;f.signature=require('../claude_child_metadata_observation').stamp(f.after);}}
  if(original.owner.question_resume||original.owner.permission_resume||original.owner.wake_resume){const q=original.owner.question_resume||original.owner.permission_resume||original.owner.wake_resume,res=copy(q);res.task_id=i.owner.task_id;res.task_created_at=i.owner.task_created_at;res.session_id=sid;res.child_id=child;res.parent_tool_use_id=tool;res.root_query_uuid=id(q.root_query_uuid);res.native_prompt_id=id(q.native_prompt_id);res.bootstrap_uuid=id(q.bootstrap_uuid);if(original.owner.question_resume)res.question_tool_use_id=id(q.question_tool_use_id,'toolu');else if(original.owner.permission_resume){res.child_prompt_id=id(q.child_prompt_id);res.permission_tool_use_id=id(q.permission_tool_use_id,'toolu');res.native_call_uuid=id(q.native_call_uuid);res.tool_name=nativeToolName(q.tool_name);const call=F.parse(childText).find(r=>r.uuid===res.native_call_uuid),block=call.message.content.find(b=>b.type==='tool_use'&&b.id===res.permission_tool_use_id);res.tool_input_sha256=F.hash(JSON.stringify(block.input));}for(const [key,sourceKey,raw,projected]of [['birth_parent','parent',rawParent,parentText],['birth_child','child',rawChild,childText]]){const originalBytes=Buffer.from(original.sources[sourceKey].bytes.base64,'base64'),count=F.parse(originalBytes.subarray(0,q[key].size).toString('utf8')).length,lines=projected.split('\n').slice(0,count),prefix=Buffer.from(lines.join('\n')+'\n');res[key]={...q[key],size:prefix.length,sha256:F.hash(prefix)};}i.owner[original.owner.question_resume?'question_resume':original.owner.permission_resume?'permission_resume':'wake_resume']=res;}
  if(original.sources.window)i.sources.window=require('../claude_cli310_child_window').sanitize(original.sources.window,original,{sid,child,tool,cwd,parent,prompt:id(original.owner.native_prompt_id),id});
  i.facts=F.facts({parentText,childText,metaText:texts.meta,watch:i.owner.watch,childId:child,parentToolUseId:tool,observedAt:i.acquired_at_ms,questionResume:i.owner.question_resume,permissionResume:i.owner.permission_resume,wakeResume:i.owner.wake_resume});i.privacy={kind:'typed-redacted-v1',original_source_sha256:safe?copy(original.privacy.original_source_sha256):Object.fromEntries(['parent','child','meta','tail'].map(k=>[k,original.sources[k].bytes.sha256]).concat(original.sources.window?[['window',F.hash(JSON.stringify(original.sources.window))]]:[]))};if(!safe){const commitments=semanticCommitments(Object.assign({},...c.publications.filter(p=>p.input_sha256===originalSha).map(p=>p.fields)));if(Object.keys(commitments).length)i.privacy.original_value_sha256=commitments;}else if(original.privacy.original_value_sha256)i.privacy.original_value_sha256=copy(original.privacy.original_value_sha256);deriveInput(i);const h=originalSha;mapped.set(h,i);out.inputs.push(i);
 }
 for(const p of c.publications){const i=mapped.get(p.input_sha256),l=deriveInput(i);out.publications.push({input_sha256:F.hash(JSON.stringify(i)),publication_clock:copy(p.publication_clock),child_id:i.owner.child_id,child_state:p.child_state,fields:{model:l.model,effort:l.effort,cwd:l.cwd,native_child_metadata_provenance:l.provenance,...(p.fields.native_child_prompt?{native_child_prompt:derivePrompt(i,p.fields.native_child_prompt.source)}:{}),...(scalarFields(p).length?projectScalars(p,i):{})}});}return validate(out);
}
module.exports.sanitize=sanitize;

// PRIVATE PROPOSAL: explicit whole-recording attachment of unchanged field-only
// components. No component grants lifecycle authority or relaxes its own bounds.
const RECORDING_KEY='claude_cli_child_field_components',MAX_RECORDING_PARTS=4,MAX_RECORDING_SOURCE_BYTES=128*1024*1024;
const sameValue=require('node:util').isDeepStrictEqual,privacyPlans=new WeakMap();
function recordingPresent(rec){return !!(rec&&typeof rec==='object'&&!require('node:util').types.isProxy(rec)&&Object.hasOwn(rec,RECORDING_KEY));}
function sourceBytes(c){return c.inputs.reduce((n,i)=>n+Object.values(i.sources).filter(v=>v?.bytes).reduce((m,v)=>m+v.bytes.size,0)+(i.sources.window?Buffer.byteLength(JSON.stringify(i.sources.window)):0),0);}
function protectedChild(a){return a?.lifecycle?.native_child_metadata_provenance?.source===F.CONTRACT||a?.lifecycle?.usage?.source===F.SCALARS||isBodySource(a?.lifecycle?.native_child_prompt?.source);}
const bodyPreview=text=>{let p=text.replace(/\r\n?/g,'\n').trim();return p.length>200?p.slice(0,199)+'…':p;};
function bodyEventJoin(row,a,body,i){
 const ids=bodyPromptIds(body),root=(row.events||[]).filter(e=>e.kind==='prompt'&&!e.agent_id&&['human','autonomous_child_handback'].includes(e.prompt_origin)).at(-1);
 need(root,'body actual root prompt event');const role=F.rootPromptRole(root,i.facts,bytes(i.sources.parent.bytes,2*1024*1024));
 for(const v of [root]){bodyRoleAliases(v,ids,false);F.aliases(v,{sid:i.owner.watch.session_id,cwd:i.facts.cwd,query:role.query_uuid,prompt:role.prompt_id,root:true});}
 const events=(a.events||[]).filter(e=>e.kind==='prompt'&&e.agent_id===a.id&&e.prompt_origin==='child'&&e.native_child_query===true&&e.native_prompt_id===ids.child&&e.native_child_query_uuid===body.bootstrap_uuid);
 need(events.length===1&&events[0].text===bodyPreview(body.text),'body exact child prompt preview');
 bodyRoleAliases(events[0],ids,true);F.aliases(events[0],{sid:i.owner.watch.session_id,cwd:i.facts.cwd,childId:i.owner.child_id,query:body.bootstrap_uuid,parentQuery:i.facts.query_uuid,parentToolUseId:i.owner.parent_tool_use_id,prompt:ids.child});return events[0];
}
// The ordinary HTTP recorder stores root event deltas in new_events, while
// canonical publications retain root deltas in row.events. Reconstruct each
// stream's own acquired prompt cursor; neither stream can backfill the other.
function observerBodyRows(rows){
 const contexts=new Map(),out=new Map();
 for(const entry of rows){
  const row=entry.row,canonical=Object.hasOwn(entry,'publication_clock');
  const key=JSON.stringify([canonical,row.task_id,row.session_key,row.turn_id,row.watch_linked_at??null,row.watch_binding_sha256??null]);
  const prior=contexts.get(key);need(!prior||entry.t_ms>=prior.at,'observer child prompt acquisition order');
  const inCursor=e=>Number.isSafeInteger(e.seq)&&Number.isSafeInteger(row.base_seq)&&Number.isSafeInteger(row.head_seq)
   &&e.seq>=row.base_seq&&e.seq<=row.head_seq;
  // Complete historical DTOs keep their existing source-role validation. Only
  // a valid retained cursor may carry their prompt into a later delta.
  const direct=(row.events||[]).filter(e=>e.kind==='prompt'&&!e.agent_id).at(-1);
  if(direct){contexts.set(key,{root:inCursor(direct)?direct:null,at:entry.t_ms});out.set(entry,row);continue;}
  let root=row.reset===true?null:prior?.root;
  for(const e of (Object.hasOwn(row,'events')?row.events:entry.new_events)||[])if(e.kind==='prompt'&&!e.agent_id){
   need(inCursor(e),'observer child root prompt cursor');
   if(root&&e.seq===root.seq)need(sameValue(root,e),'observer child conflicting root prompt');
   if(!root||e.seq>root.seq)root=e;
  }
  if(root&&(root.seq<row.base_seq||root.seq>row.head_seq))root=null;
  contexts.set(key,{root,at:entry.t_ms});out.set(entry,{...row,events:root?[root]:[]});
 }
 return out;
}
// A binding digest deliberately excludes linked_at. Only this typed, native
// permission or question continuation can connect actual recorded epochs.
function recordingDecisionAt(rec,b){
 const iso=(v,label)=>{const n=typeof v==='string'?Date.parse(v):NaN;need(Number.isSafeInteger(n)&&new Date(n).toISOString()===v,label);return n;},base=iso(rec.recorded_at,'permission bridge recording origin'),at=iso(b.decision_at,'permission bridge decision clock');
 // buildRecording subtracts its capture origin from the native decision and
 // declares that conversion explicitly. Legacy native absolute bodies remain
 // valid; no timestamp range or arrival time can infer a relative clock.
 if(!Object.hasOwn(b,'decision_at_clock'))return at;
 need(b.decision_at_clock==='prompt_relative'&&at>=0&&Number.isSafeInteger(base+at),'permission bridge declared decision clock');return base+at;
}
function recordingPermissionHooks(rec,i){const q=i.owner.permission_resume;if(!q)return [];const base=Date.parse(rec.recorded_at),rows=rec.hook_events||[],child=F.parse(bytes(i.sources.child.bytes,2*1024*1024)),call=child.find(r=>r.uuid===q.native_call_uuid).message.content.find(b=>b.type==='tool_use'&&b.id===q.permission_tool_use_id),kind=b=>b.hook_event_name??b.event_name;
 const selected=type=>rows.map((e,n)=>({e,n})).filter(({e})=>kind(e.body||{})===type&&(type==='PermissionRequest'?e.body.agent_id===q.child_id&&e.body.tool_name===q.tool_name&&same(e.body.tool_input,call.input):e.body.tool_use_id===q.permission_tool_use_id));
 const ps=selected('PreToolUse'),rs=selected('PermissionRequest'),ds=selected('ToolDecision');need(ps.length===1&&rs.length===1&&ds.length===1,'permission bridge exact recorded hooks');const selectedRows=[ps[0],rs[0],ds[0]];need(ps[0].n<rs[0].n&&rs[0].n<ds[0].n,'permission bridge recorded hook order');
 for(const [{e},at]of selectedRows.map((v,n)=>[v,[q.approval.pre_observed_at_ms,q.approval.request_observed_at_ms,q.approval.observed_at_ms][n]])){const b=e.body,z={...b},clock=e.hook_t_ms??e.t_ms;if(kind(b)==='ToolDecision'){const decisionAt=recordingDecisionAt(rec,b);need(b.signal_source==='claude_code_otel'&&b.decision===q.approval.decision&&b.source===q.approval.source&&decisionAt===Date.parse(q.approval.decision_at)&&q.approval.request_observed_at_ms<=decisionAt&&decisionAt<=at,'permission bridge native decision');delete z.source;}if(Object.hasOwn(z,'parent_agent_id')){need(z.parent_agent_id===q.session_id,'permission bridge native parent');delete z.parent_agent_id;}F.aliases(z,{sid:q.session_id,cwd:i.facts.cwd,childId:q.child_id,query:q.bootstrap_uuid,parentQuery:q.root_query_uuid,parentToolUseId:q.parent_tool_use_id,prompt:q.child_prompt_id});need(b.session_id===q.session_id&&b.agent_id===q.child_id&&b.transcript_path===i.owner.watch.transcript_path&&b.tool_name===q.tool_name&&Number.isSafeInteger(e.t_ms)&&Number.isSafeInteger(clock)&&clock<=e.t_ms&&base+clock===at,'permission bridge exact hook clock/owner');if(kind(b)==='ToolDecision')need(b.workspace_path===i.facts.cwd,'permission bridge decision path');else need(b.cwd===i.facts.cwd&&b.prompt_id===q.child_prompt_id&&same(b.tool_input,call.input)&&(!Object.hasOwn(b,'tool_use_id')||b.tool_use_id===q.permission_tool_use_id),'permission bridge call input');}
 return selectedRows;
}
// The source-born question continuation has its own native Ask/result, not a
// permission decision. Require those exact recording hooks before joining epochs.
function recordingQuestionHooks(rec,i){
 const q=i.owner.question_resume;if(!q)return [];
 const child=F.parse(bytes(i.sources.child.bytes,2*1024*1024)),asks=child.flatMap(r=>(Array.isArray(r.message?.content)?r.message.content:[]).filter(b=>b.type==='tool_use'&&b.id===q.question_tool_use_id&&b.name==='AskUserQuestion').map(b=>({r,b})));need(asks.length===1,'question bridge own Ask');const {r:ask,b:call}=asks[0],answers=child.filter(r=>r.type==='user'&&r.parentUuid===ask.uuid&&r.sourceToolAssistantUUID===ask.uuid&&r.message.content.some(b=>b.type==='tool_result'&&b.tool_use_id===call.id&&b.is_error!==true));need(answers.length===1,'question bridge own result');const answer=answers[0],N=require('../live_turn_normalizer'),questions=N.normalizeClaudeQuestions(call.input.questions),result=N.normalizeAnswers(answer.toolUseResult?.answers);need(questions?.length&&result&&same(N.normalizeClaudeQuestions(answer.toolUseResult?.questions),questions),'question bridge native payload/answer');
 const kind=b=>b.hook_event_name??b.event_name,rows=rec.hook_events||[],base=Date.parse(rec.recorded_at),pick=type=>rows.map((e,n)=>({e,n})).filter(({e})=>kind(e.body||{})===type&&e.body.agent_id===q.child_id&&e.body.tool_name==='AskUserQuestion'&&(type==='PermissionRequest'?(!Object.hasOwn(e.body,'tool_use_id')||e.body.tool_use_id===call.id):e.body.tool_use_id===call.id));
 const ps=pick('PermissionRequest'),rs=pick('PostToolUse');need(ps.length===1&&rs.length===1&&ps[0].n<rs[0].n,'question bridge exact recorded hooks');
 // Native PostToolUse may carry the exact answered result as tool_input and
 // precede persistence of its matching transcript USER. Both sources belong
 // to this Ask/request -> canonical resume interval; neither receipt orders the
 // other. Exact input/result, source identities and birth prefixes still bind.
 for(const {e}of [ps[0],rs[0]]){const b=e.body,at=base+e.t_ms;F.aliases(b,{sid:q.session_id,cwd:i.facts.cwd,host:'',childId:q.child_id,query:q.bootstrap_uuid,parentQuery:q.root_query_uuid,parentToolUseId:q.parent_tool_use_id,prompt:q.native_prompt_id});need(b.session_id===q.session_id&&b.agent_id===q.child_id&&b.transcript_path===i.owner.watch.transcript_path&&b.cwd===i.facts.cwd&&b.prompt_id===q.native_prompt_id&&(require('../claude_code_question_answers').claudeQuestionInputsEqual(b.tool_input,call.input)||kind(b)==='PostToolUse'&&require('node:util').isDeepStrictEqual(b.tool_input,answer.toolUseResult))&&Number.isSafeInteger(e.t_ms)&&Date.parse(ask.timestamp)<=at&&at<=Date.parse(q.new_linked_at),'question bridge exact hook owner/clock');if(kind(b)==='PostToolUse')need(Date.parse(ask.timestamp)<=Date.parse(answer.timestamp)&&Date.parse(answer.timestamp)<=Date.parse(q.new_linked_at)&&Date.parse(rec.recorded_at)+ps[0].e.t_ms<=at&&same(N.normalizeAnswers(b.tool_response?.answers),result)&&same(N.normalizeClaudeQuestions(b.tool_response?.questions),questions),'question bridge exact native answer');}
 return [ps[0],rs[0]];
}
// The hold-v2 child wake has its own native SubagentStart: the same child of
// the same watched session, started again after an earlier recorded start and
// before the canonical relink (lib/claude_desktop_cancellation.js
// cliBackgroundChildStart). Require that exact recorded pair before joining epochs.
function recordingWakeHooks(rec,i){
 const q=i.owner.wake_resume;if(!q)return [];
 const kind=b=>b.hook_event_name??b.event_name,rows=rec.hook_events||[],base=Date.parse(rec.recorded_at),w=i.owner.watch,starts=rows.map((e,n)=>({e,n})).filter(({e})=>kind(e.body||{})==='SubagentStart'&&e.body.agent_id===q.child_id&&e.body.session_id===q.session_id&&e.body.transcript_path===w.transcript_path&&Number.isSafeInteger(e.t_ms));
 const wake=starts.filter(({e})=>Date.parse(q.previous_linked_at)<base+e.t_ms&&base+e.t_ms<=Date.parse(q.new_linked_at)).at(-1);
 need(wake&&starts.some(({e,n})=>n<wake.n&&e.t_ms<wake.e.t_ms),'wake bridge exact recorded child restart');
 return [wake];
}
function recordingEpochs(rec,inputs){const w=rec.watch_link,next=new Map(),prior=new Map(),edges=new Map(),values=[...inputs.values()],epochs=new Set([w.linked_at]),sameBinding=(a,b)=>['kind','provider','surface','source','session_id','transcript_path','workspace_path'].every(k=>a[k]===b[k])&&['host','remote_host','execution_mode'].every(k=>(a[k]??'')===(b[k]??''));
 for(const i of values){need(sameBinding(i.owner.watch,w),'component exact native binding');epochs.add(i.owner.watch.linked_at);const q=i.owner.permission_resume||i.owner.question_resume||i.owner.wake_resume;if(!q)continue;const question=!!i.owner.question_resume,wake=!!i.owner.wake_resume;if(question)recordingQuestionHooks(rec,i);else if(wake)recordingWakeHooks(rec,i);else recordingPermissionHooks(rec,i);const from=question?q.old_linked_at:q.previous_linked_at,to=q.new_linked_at,identity={...q};for(const key of ['birth_parent','birth_child'])identity[key]={dev:q[key].dev,ino:q[key].ino};const signature=JSON.stringify(identity);if(edges.has(to))need(edges.get(to).signature===signature,'continuation bridge conflicting source');else edges.set(to,{q,i,signature,question,wake,from});need(!next.has(from)||next.get(from)===to,'continuation bridge forked epoch');need(!prior.has(to)||prior.get(to)===from,'continuation bridge ambiguous predecessor');next.set(from,to);prior.set(to,from);epochs.add(from);epochs.add(to);}
 if(!edges.size){for(const i of values)need(i.owner.watch.linked_at===w.linked_at,'component exact recording watch epoch');return{next,epochs,bridges:[]};}
 let first=w.linked_at,seen=new Set();while(prior.has(first)){need(!seen.has(first),'continuation epoch cycle');seen.add(first);first=prior.get(first);}const chain=new Set();for(let e=first;e!=null;e=next.get(e)){need(!chain.has(e),'continuation epoch cycle');chain.add(e);}need([...epochs].every(e=>chain.has(e)),'unproved recording watch epoch');
 for(const {q,i,question,wake,from}of edges.values()){const birth=question?q.old_linked_at:q.birth_linked_at;need(chain.has(birth)&&Date.parse(birth)<=Date.parse(from),'continuation bridge original birth epoch');const oldInputs=values.filter(x=>x.owner.child_id===q.child_id&&x.owner.watch.linked_at===from);if(question)need(oldInputs.length>0,'question bridge recorded source birth');if(wake)need(oldInputs.length>0,'wake bridge recorded prior link source');let exactBirth=false;for(const old of oldInputs){need(old.owner.task_id===q.task_id&&old.owner.task_created_at===q.task_created_at&&old.facts.query_uuid===q.root_query_uuid&&old.facts.native_prompt_id===q.native_prompt_id&&old.owner.parent_tool_use_id===q.parent_tool_use_id,'continuation bridge prior child ownership');for(const [key,birth]of [['parent',q.birth_parent],['child',q.birth_child]])need(old.sources[key].before.dev===birth.dev&&old.sources[key].before.ino===birth.ino,'continuation bridge same physical source');if(['parent','child'].every(key=>old.sources[key].bytes.size===q['birth_'+key].size&&old.sources[key].bytes.sha256===q['birth_'+key].sha256)&&old.acquired_at_ms<=Date.parse(q.new_linked_at))exactBirth=true;}if(question)need(exactBirth,'question bridge exact recorded birth prefix');}
 return{next,epochs:chain,bridges:[...edges.values()]};
}
function publicationEpoch(epoch,at,timeline){need(timeline.epochs.has(epoch)&&Number.isSafeInteger(at)&&Date.parse(epoch)<=at&&(!timeline.next.has(epoch)||at<=Date.parse(timeline.next.get(epoch))),'permission publication epoch timeline');}

// A served row of the recording's own task, native session and CLI surface.
// Shared by the whole-recording validator and the observer withholding below.
const ownServingRow=(row,task,w)=>!!row&&row.task_id===task&&row.session_key===w.session_id&&row.provider==='claude'&&row.surface==='cli';
// Whether a consumed input belongs to this Watch epoch (its own link, or the
// typed permission/question continuation it bridges). Shared by the explicit
// actual-watch derivative and the saved-run attach that selects that watch.
const ownsWatchEpoch=(inputs,watch)=>inputs.some(i=>i.owner.watch.linked_at===watch.linked_at||i.owner.permission_resume?.previous_linked_at===watch.linked_at||i.owner.permission_resume?.birth_linked_at===watch.linked_at||i.owner.question_resume?.old_linked_at===watch.linked_at);
function recordingIndex(rec){
 need(recordingPresent(rec),'explicit whole child component attachment required');
 for(const d of Object.values(Object.getOwnPropertyDescriptors(rec)))need(Object.hasOwn(d,'value'),'recording attachment accessor');for(const key of ['hook_events','user_signals','extra_signals'])if(Object.hasOwn(rec,key))F.inert(rec[key]);
 const descriptor=Object.getOwnPropertyDescriptor(rec,RECORDING_KEY);need(Object.hasOwn(descriptor,'value'),'component attachment accessor');const parts=descriptor.value;F.inert(parts);
 need(Array.isArray(parts)&&parts.length>0&&parts.length<=MAX_RECORDING_PARTS,'component attachment part count');
 const w=rec.watch_link;F.inert(w);need(rec.provider==='claude'&&rec.source===w.source&&F.selected(w),'component attachment selected CLI route');
 const inputs=new Map(),publications=[],keys=new Set();let bytes=0,task=null,generation=null;
 for(const c of parts){validate(c);need((c.version===1&&c.component===F.COMPONENT)||(c.version===2&&c.component===BODY_COMPONENT),'whole attachment known component version');bytes+=sourceBytes(c);need(bytes<=MAX_RECORDING_SOURCE_BYTES,'whole child component source byte cap');
  for(const i of c.inputs){const o=i.owner,x=o.watch,h=F.hash(JSON.stringify(i));need(!inputs.has(h),'duplicate input across child component parts');need(F.ordinary317Profile(i.facts.profile)||F.isForkCliProfile(i.facts.profile)&&F.local(x),'whole child component closed native profile');need(x.session_id===w.session_id&&x.transcript_path===w.transcript_path&&x.provider===w.provider&&x.source===w.source,'component recording watch binding');
// Distinct epochs are joined only after every input has been validated below.
   const signals=(rec.user_signals||[]).filter(s=>s.type==='prompt'&&s.gt_source==='native_transcript'&&s.gt_precision==='definitive'&&s.native_uuid===i.facts.query_uuid),hooks=(rec.hook_events||[]).filter(h=>h.body?.hook_event_name==='UserPromptSubmit'&&h.body.session_id===w.session_id&&h.body.transcript_path===w.transcript_path&&h.body.prompt_id===i.facts.native_prompt_id&&h.body.cwd===i.facts.cwd);const retained=rec.scenario==='retained-child-field-supplement';if(retained){need(false,'retained field-only native query scope');}else need(signals.length===1&&hooks.length===1&&Date.parse(rec.recorded_at)+signals[0].t_ms===i.facts.round_at,'component exact native recording query joins');
   if(task===null){task=o.task_id;generation=o.task_created_at;}need(o.task_id===task&&o.task_created_at===generation,'component recording task generation');inputs.set(h,i);}
  for(const p of c.publications){const k=JSON.stringify([p.publication_clock,p.child_id]);need(!keys.has(k),'duplicate child publication across parts');keys.add(k);publications.push({p,i:inputs.get(p.input_sha256)});}
 }
 const timeline=recordingEpochs(rec,inputs);for(const {p,i}of publications)publicationEpoch(i.owner.watch.linked_at,p.publication_clock.at_ms,timeline);
 const rows=rec.live_feed_rows;F.inert(rows);need(Array.isArray(rows)&&rows.length>0,'component owned serving rows');const base=Date.parse(rec.recorded_at);need(Number.isSafeInteger(base),'component recording origin');const joins=new Map(),canonical=new Map(),observerRows=observerBodyRows(rows);
 for(const entry of rows){const row=entry.row;need(Number.isSafeInteger(entry.t_ms)&&entry.t_ms>=0&&ownServingRow(row,task,w),'component serving identity');
  if(timeline.bridges.length&&entry.publication_clock&&Object.hasOwn(row,'watch_linked_at'))publicationEpoch(row.watch_linked_at,entry.publication_clock.at_ms,timeline);
  for(const a of row.agents||[])if(protectedChild(a)){
   const matches=publications.filter(({p,i})=>{if(!i||a.id!==i.owner.child_id||a.state!==p.child_state||row.turn_id!==i.owner.turn_id||row.lifecycle?.cwd!==i.facts.cwd
    ||Object.hasOwn(entry,'publication_clock')&&!sameValue(entry.publication_clock,p.publication_clock)
    ||!Object.entries(p.fields).every(([k,v])=>sameValue(a.lifecycle[k],v)))return false;
    try{F.aliases(row,{sid:w.session_id,cwd:w.workspace_path,host:w.host||'',query:i.facts.query_uuid,prompt:i.owner.native_prompt_id,root:true});F.aliases(row.lifecycle,{sid:w.session_id,cwd:w.workspace_path,host:w.host||'',query:i.facts.query_uuid,prompt:i.owner.native_prompt_id,root:true});const ids=p.fields.native_child_prompt?bodyPromptIds(p.fields.native_child_prompt):{root:i.owner.native_prompt_id,child:F.parse(Buffer.from(i.sources.child.bytes.base64,'base64').toString())[F.ordinary317Profile(i.facts.profile)?0:2].promptId};for(const v of [w,row,row.lifecycle])bodyRoleAliases(v,ids,false);for(const v of [a,a.lifecycle]){bodyRoleAliases(v,ids,true);F.aliases(v,{sid:w.session_id,cwd:w.workspace_path,host:w.host||'',childId:i.owner.child_id,query:p.fields.native_child_prompt?.bootstrap_uuid,parentQuery:i.facts.query_uuid,parentToolUseId:i.owner.parent_tool_use_id,prompt:ids.child});}}catch{return false;}
    if(!['','local'].includes(row.watch_execution_mode??''))return false;
    if(Object.hasOwn(row,'watch_linked_at')&&row.watch_linked_at!==i.owner.watch.linked_at)return false;
    if(Object.hasOwn(row,'watch_binding_sha256')&&row.watch_binding_sha256!==F.hash(require('../live_feed_archive_store').bindingKeyForWatch(i.owner.watch)))return false;
    if(p.publication_clock.at_ms>base+entry.t_ms)return false;
    if(p.fields.native_child_prompt)try{bodyEventJoin(observerRows.get(entry)||row,a,p.fields.native_child_prompt,i);}catch{return false;}
    return true;});
   need(matches.length>0,'uncovered or changed protected child DTO');joins.set(a,matches);
   if(Object.hasOwn(entry,'publication_clock')){need(matches.length===1&&row.watch_linked_at===matches[0].i.owner.watch.linked_at&&row.watch_binding_sha256===F.hash(require('../live_feed_archive_store').bindingKeyForWatch(w))&&Number.isSafeInteger(entry.app_trace_seq)&&entry.app_trace_seq>0&&entry.publication_clock.at_ms<=base+entry.t_ms,'canonical child publication join');const {p}=matches[0],k=JSON.stringify([p.publication_clock,p.child_id]);need(!canonical.has(k),'duplicate canonical child counterpart');canonical.set(k,entry);}
  }
 }
 for(const k of keys)need(canonical.has(k),'child component publication lacks exact canonical served counterpart');
 const extraLinks=new Map();for(const [n,e]of (rec.extra_signals||[]).entries())if(candidate(e)){need(e.body?.type==='live_feed_row'&&F.closed(e.body,['type','row','new_events',...(Object.hasOwn(rec,'claude_native_usage_component')&&e.body.row?.lifecycle?.usage?.claude_native_usage?['publication_clock','app_trace_seq','app_now_ms'].filter(k=>Object.hasOwn(e.body,k)):[])]),'protected child extra observation role');const matches=rows.map((r,n)=>({r,n})).filter(x=>x.r.t_ms===e.t_ms&&sameValue(x.r.row,e.body.row)&&sameValue(x.r.new_events,e.body.new_events));need(matches.length===1,'child extra observation exact DTO join');for(const key of ['publication_clock','app_trace_seq','app_now_ms'])if(Object.hasOwn(e.body,key))need(sameValue(e.body[key],matches[0].r[key]),'child extra numeric publication metadata');extraLinks.set(n,matches[0].n);}
 const rest={...rec,extra_signals:(rec.extra_signals||[]).filter((e,n)=>!extraLinks.has(n))};delete rest[RECORDING_KEY];delete rest.live_feed_rows;delete rest.served_information_capture;need(!candidate(rest),'protected child source outside declared attachment/serving roles');
 return{parts,inputs,publications,joins,extraLinks,task,generation,bytes,base,timeline,observerRows};
}
// Semantic witnesses use the same typed source/publication join as the DTOs.
// Descriptive witness source prose is never authority. The latest owned row on
// the native clock must still carry that exact source, query and watch epoch;
// a later source-loss/relink/new-turn row cannot lend an earlier publication.
const SEMANTIC_CHILD_FIELDS=Object.freeze({
 child_model:['model'],child_effort:['effort'],child_prompt:['native_child_prompt','text'],
 child_location:['cwd'],child_context_used:['usage','context_used_tokens'],child_context_window:['usage','context_window_tokens'],
 child_usage:['usage'],child_reported_turn_duration:['reported_turn_duration_ms'],child_reported_turn_duration_ms:['reported_turn_duration_ms'],
 ...Object.fromEntries(SCALAR_KEYS.map(k=>['child_'+k,[k]])),
});
const semanticValue=(fields,field)=>SEMANTIC_CHILD_FIELDS[field].reduce((v,k)=>v?.[k],fields);
function semanticCommitments(fields){return Object.fromEntries(Object.keys(SEMANTIC_CHILD_FIELDS).map(k=>[k,semanticValue(fields,k)]).filter(([,v])=>v!==undefined&&v!==null).map(([k,v])=>[k,F.hash(JSON.stringify(v))]));}
function semanticWitnessVerifier(rec,{strict=false}={}){
 let index;
 const selected=recordingPresent(rec)||rec?.served_information_route==='claude-code'||rec?.watch_link?.provider==='claude'&&rec.watch_link.surface==='cli';
 const currentSource=(b,at)=>{
  index??=recordingIndex(rec);
  const rows=rec.live_feed_rows.filter(e=>{const r=e.row;return r.task_id===b.task_id&&r.session_key===b.session_id&&(e.publication_clock?.at_ms??index.base+e.t_ms)<=at;}),latest=Math.max(...rows.map(e=>e.publication_clock?.at_ms??index.base+e.t_ms)),current=rows.filter(e=>(e.publication_clock?.at_ms??index.base+e.t_ms)===latest);
  need(current.length>0,'semantic child current publication');
  const matches=current.flatMap(e=>(e.row.agents||[]).filter(a=>a.id===b.child_id).flatMap(a=>(index.joins.get(a)||[]).filter(({p})=>p.publication_clock.at_ms<=at).map(x=>({...x,entry:e}))));
  need(matches.length>0&&current.every(e=>(e.row.agents||[]).filter(a=>a.id===b.child_id).length===1&&index.joins.has(e.row.agents.find(a=>a.id===b.child_id))),'semantic child current typed source');
  for(const {p,i,entry}of matches){const o=i.owner,w=o.watch,turn=String(o.turn_id),safe=rec.served_information_capture?.privacy==='value-digests';
   need(b.task_id===o.task_id&&b.session_id===w.session_id&&b.child_id===o.child_id&&b.host==='local'&&(b.turn_id===turn||safe&&b.turn_id==='id_'+F.hash(turn).slice(0,12)),'semantic child exact owner/query');
   publicationEpoch(w.linked_at,at,index.timeline);need(entry.row.turn_id===o.turn_id&&(!Object.hasOwn(entry.row,'watch_linked_at')||entry.row.watch_linked_at===w.linked_at)&&(!Object.hasOwn(entry.row,'watch_binding_sha256')||entry.row.watch_binding_sha256===F.hash(require('../live_feed_archive_store').bindingKeyForWatch(w))),'semantic child current watch/query');
  }
  return matches;
 };
 const verify=witness=>{
  if(!recordingPresent(rec)||!Object.hasOwn(SEMANTIC_CHILD_FIELDS,witness?.field_id))return [];
  try{
   index??=recordingIndex(rec);
   if(!index.publications.some(({p})=>semanticValue(p.fields,witness.field_id)!==undefined)){need(!strict,'semantic child field lacks typed source');return [];}
   const n=witness.native,s=witness.served,b=n?.binding,at=Date.parse(s?.observed_at),nativeAt=Date.parse(n?.observed_at),safe=rec.served_information_capture?.privacy==='value-digests';
   need(b&&sameValue(b,s?.binding)&&Number.isSafeInteger(at)&&Number.isSafeInteger(nativeAt),'semantic child witness identity/clock');
   const matches=currentSource(b,at);
   for(const {p,i}of matches){const value=semanticValue(p.fields,witness.field_id),stated=witness.field_id==='child_prompt'?p.fields.native_child_prompt?.stated_at:witness.field_id==='child_location'?i.facts.cwd_stated_at:SEMANTIC_CHILD_FIELDS[witness.field_id][0].startsWith('reported_turn_duration')?p.fields.reported_turn_duration_provenance?.stated_at:SEMANTIC_CHILD_FIELDS[witness.field_id][0].startsWith('usage')?(witness.field_id==='child_context_window'?p.fields.usage?.context_window_observed_at:p.fields.usage?.stated_at):i.facts.model_stated_at;
    need(value!==undefined&&nativeAt>=Date.parse(stated)&&nativeAt<=at,'semantic child native source clock/value');
    const phase=['done','cancelled'].includes(p.child_state)?'terminal':['working','blocked'].includes(p.child_state)?'working':null;
    need(phase&&n.phase===phase&&s.phase===phase,'semantic child publication phase');
    const commitment=i.privacy?.original_value_sha256?.[witness.field_id];
    need(!safe||!strict||commitment,'semantic child source-value commitment required');
    // Legacy redacted paths/bodies have no reversible value commitment. They
    // retain replay validity, but cannot earn a new protected promotion.
    const opaque=safe&&!commitment&&['child_prompt','child_location'].includes(witness.field_id);
    if(safe&&commitment&&!['child_prompt','child_location','child_usage_provenance','child_reported_turn_duration_provenance'].includes(witness.field_id))need(commitment===F.hash(JSON.stringify(value)),'semantic child commitment/source disagreement');
    const expected=safe?{sha256:commitment||F.hash(JSON.stringify(value))}:value;
    need(opaque?n.value&&Object.keys(n.value).length===1&&/^[a-f0-9]{64}$/.test(n.value.sha256||'')&&sameValue(n.value,s.value):sameValue(n.value,expected)&&sameValue(s.value,expected),'semantic child exact native/publication value');
   }
   return [];
  }catch(e){return ['typed-child-witness-publication-binding:'+e.message];}
 };
 // Adjudicate the selected lifecycle before callers can skip fields, phases or
 // subjects. Native component validation owns positive scope; an independently
 // selected child scenario also owns scope if its attachments were dropped.
 verify.preflight=({scenario,selectedScenario,binding,fieldBindings,capturedAt}={})=>{
  if(!strict||!selected)return [];
  try{
   const childScenario=require('../scenario_contract').isSubAgentScenario(selectedScenario||rec.scenario||'');
   const childRows=(rec.live_feed_rows||[]).some(e=>e.row?.agents?.length>0);
   if(childScenario||childRows)need(scenario?.child===true,'semantic child selected lifecycle requires exercised children');
   if(!recordingPresent(rec)){
    need(!childScenario,'semantic child selected lifecycle typed source required');
    return [];
   }
   index??=recordingIndex(rec);
   need(scenario?.child===true,'semantic child native source conflicts with unexercised child');
   const rootTerminal=[...index.inputs.values()].some(i=>{
    const rows=F.parse(Buffer.from(i.sources.parent.bytes.base64,'base64').toString()),byId=new Map(rows.filter(r=>r.uuid).map(r=>[r.uuid,r]));
    return rows.some(r=>{if(r.type!=='assistant'||r.sessionId!==i.owner.watch.session_id||r.isSidechain!==false||r.message?.stop_reason!=='end_turn'||Date.parse(r.timestamp)<i.facts.round_at||Date.parse(r.timestamp)>i.acquired_at_ms)return false;
     const seen=new Set();while(r&&!seen.has(r.uuid)){if(r.uuid===i.facts.query_uuid)return true;seen.add(r.uuid);r=byId.get(r.parentUuid);}return false;});
   });
   if(rootTerminal||index.publications.some(({p})=>['done','cancelled'].includes(p.child_state)))need(scenario?.terminal===true,'semantic child native terminal conflicts with unexercised terminal');
   need(scenario?.ordinary!==false,'semantic child native query conflicts with unexercised ordinary');
   const at=Date.parse(capturedAt);need(Number.isSafeInteger(at),'semantic child applicability capture clock');
   // The current typed source identifies subjects even when all field witnesses
   // and their per-field declarations have been removed.
   const safe=rec.served_information_capture?.privacy==='value-digests',subjects=new Map();
   for(const {p,i}of index.publications)if(p.publication_clock.at_ms<=at){const o=i.owner,w=o.watch,b={task_id:o.task_id,session_id:w.session_id,host:'local',turn_id:safe?'id_'+F.hash(String(o.turn_id)).slice(0,12):String(o.turn_id),child_id:o.child_id};subjects.set(o.child_id,b);}
   need(subjects.size>0,'semantic child current subjects required');
   const declared=fieldBindings?.child_identity??(binding?.child_id?[binding]:[]);
   need(Array.isArray(declared)&&declared.length===subjects.size&&new Set(declared.map(b=>b.child_id)).size===subjects.size&&[...subjects.values()].every(b=>declared.some(d=>sameValue({...d,turn_id:b.turn_id},b))),'semantic child complete exact subjects required');
   for(const b of declared)currentSource(b,at);
   return [];
  }catch(e){return ['typed-child-source-applicability:'+e.message];}
 };
 // A protected modern qualification selects the owned typed field contract,
 // including its applicability. Caller facts or missing witnesses cannot turn
 // retained positive source evidence into non-use. Ordinary legacy replay keeps
 // its accepted scope; only strict promotion requires this source proof.
 verify.owns=decision=>strict&&selected&&decision.scope==='child'&&Object.hasOwn(SEMANTIC_CHILD_FIELDS,decision.field_id);
 verify.applicability=(decision,{bindings,witnesses,inactive,capturedAt,scenario,selectedScenario}={})=>{
  if(!verify.owns(decision))return [];
  // An unclaimed ordinary scenario with no child source remains a skip. This
  // grants no field proof; selected child lifecycles and retained children are
  // adjudicated above before their caller declarations can reach this branch.
  if(!recordingPresent(rec)&&scenario?.child===false&&!require('../scenario_contract').isSubAgentScenario(selectedScenario||rec.scenario||'')&&!(rec.live_feed_rows||[]).some(e=>e.row?.agents?.length>0))return [];
  try{
   need(recordingPresent(rec),'semantic child applicability typed source required');
   need(Array.isArray(bindings)&&bindings.length>0,'semantic child applicability exact subjects required');
   const safe=rec.served_information_capture?.privacy==='value-digests',at=Date.parse(capturedAt);
   need(Number.isSafeInteger(at),'semantic child applicability capture clock');
   for(const binding of bindings){
    const matches=currentSource(binding,at);
    for(const {p,i}of matches){
     const field=decision.field_id,metadata=deriveInput(i),source={model:metadata.model,effort:metadata.effort,cwd:metadata.cwd,
      ...deriveScalars(i),native_child_prompt:derivePrompt(i,p.fields.native_child_prompt?.source)};
     const value=semanticValue(source,field),published=semanticValue(p.fields,field);
     // Null model/effort is an explicit native non-statement. Missing body or
     // scalar authority is unknown, never a fabricated false applicability fact.
     if(value==null){need(['child_model','child_effort'].includes(field)&&published===null&&inactive&&!witnesses?.length,'semantic child applicability unknown source value');continue;}
     need(published!=null,'semantic child applicability source field not published');
     need(!inactive,'semantic child source conflicts with inactive condition');
     const own=(witnesses||[]).filter(w=>sameValue(w.native?.binding,binding)&&sameValue(w.served?.binding,binding));
     need(own.length>0,'semantic child applicability witness required');
     // Reuse the exact publication/owner/watch/query/clock and commitment rule
     // before conditional filtering, as well as for each actual witness below.
     const commitment=i.privacy?.original_value_sha256?.[field],v=safe?{sha256:commitment}:published,
      phase=['done','cancelled'].includes(p.child_state)?'terminal':'working',side={binding,observed_at:new Date(i.acquired_at_ms).toISOString(),phase,value:v};
     const errors=verify({field_id:field,native:side,served:{...side,observed_at:new Date(at).toISOString()}});
     need(!errors.length,errors.join(';'));
    }
   }
   return [];
  }catch(e){return ['typed-child-source-applicability:'+e.message];}
 };
 return verify;
}
module.exports.semanticWitnessVerifier=semanticWitnessVerifier;

// The first-link reader validates the original recorder and production inputs
// with the same source and canonical-publication joins as a whole recording.
function recordedCursorIndex({rows,events,origin,current,watch,gateKind}) {
 const base=Date.parse((origin.watch_tracking||origin.paused_watch_tracking||origin.completed_watch_tracking).linked_at);
 const own=events.filter(e=>e.type==='transcript_append'&&e.session_id===watch.session_id&&e.transcript_path===watch.transcript_path)
  .flatMap(e=>(e.lines||[]).map(line=>({r:JSON.parse(line),at:e.t_ms})))
  .filter(({r,at})=>r.type==='user'&&r.origin?.kind==='human'&&r.isSidechain===false&&Date.parse(r.timestamp)<=at);
 const humans=new Map();for(const {r}of own){if(humans.has(r.uuid))need(sameValue(humans.get(r.uuid),r),gateKind+' cursor duplicate native human');else humans.set(r.uuid,r);}
 const hooks=events.filter(e=>e.type==='hook');
 const rec={provider:'claude',source:watch.source,scenario:'sub-agent-'+gateKind,recorded_at:new Date(base).toISOString(),watch_link:copy(watch),
  hook_events:hooks.map(e=>({t_ms:e.t_ms-base,body:e.body,
   ...(gateKind==='permission'&&Object.hasOwn(e,'hook_t_ms')?{hook_t_ms:e.hook_t_ms-base}:{})})),
  user_signals:[...humans.values()].map(r=>({type:'prompt',gt_source:'native_transcript',gt_precision:'definitive',native_uuid:r.uuid,t_ms:Date.parse(r.timestamp)-base})),extra_signals:[],
  live_feed_rows:rows.filter(r=>r.kind==='served-row').map(r=>({t_ms:r.observed_at_ms-base,app_trace_seq:r.seq,publication_clock:r.payload.publication_clock,row:r.payload.row,new_events:r.payload.row.events||[]})),
  [RECORDING_KEY]:partitionRecordingComponents(rows)};
 const index=recordingIndex(rec);need(index.task===current.id&&index.generation===current.created_at,gateKind+' cursor Task generation');
 return {rec,index,humans,hooks};
}
function recordedQuestionContinuation({rows,events,origin,current,watch,before,after,boundary,entryAt,promptId}) {
 const {index}=recordedCursorIndex({rows,events,origin,current,watch,gateKind:'question'});
 const matches=index.timeline.bridges.filter(({q,question,from,i})=>question&&from===before.watch_linked_at&&q.new_linked_at===after.watch_linked_at
  &&q.new_linked_at===new Date(boundary).toISOString()&&q.native_prompt_id===promptId&&i.acquired_at_ms<=entryAt);
 need(matches.length===1,'question cursor exact canonical continuation');const {q,i}=matches[0],child=before.agents?.filter(a=>a.id===q.child_id);
 need(child?.length===1&&child[0].state==='blocked','question cursor own blocked child');
 const gates=(child[0].events||[]).filter(e=>e.kind==='gate_open'&&e.gate_kind==='question'),gate=gates.at(-1),native=F.parse(bytes(i.sources.child.bytes,2*1024*1024)),call=native.flatMap(r=>Array.isArray(r.message?.content)?r.message.content:[]).find(b=>b.type==='tool_use'&&b.id===q.question_tool_use_id&&b.name==='AskUserQuestion');
 need(gate&&gate.manual!==true&&call&&sameValue(gate.questions,require('../live_turn_normalizer').normalizeClaudeQuestions(call.input.questions)),'question cursor exact pending native payload');
 F.aliases(gate,{sid:watch.session_id,cwd:i.facts.cwd,childId:q.child_id,query:q.bootstrap_uuid,parentQuery:q.root_query_uuid,parentToolUseId:q.parent_tool_use_id,prompt:q.native_prompt_id});
 const resumed=after.agents?.filter(a=>a.id===q.child_id);need(resumed?.length===1&&(index.joins.get(resumed[0])||[]).some(v=>sameValue(v.i.owner.question_resume,q)),'question cursor exact resumed source counterpart');
 for(const key of ['claude_question_tool_use_id','tool_use_id','gate_call_id'])if(Object.hasOwn(gate,key))need(gate[key]===q.question_tool_use_id,'question cursor pending call identity');
 return q;
}
function recordedPermissionContinuation({rows,events,origin,current,watch,blocked,previous,after,boundary,entryAt,promptId,childId,gate,answer}) {
 const {rec,index,humans,hooks}=recordedCursorIndex({rows,events,origin,current,watch,gateKind:'permission'});
 const before=blocked.row;
 const matches=index.timeline.bridges.filter(({q,i,from})=>i.owner.permission_resume&&q.child_id===childId
  &&from===before.watch_linked_at&&q.new_linked_at===after.watch_linked_at&&Date.parse(q.new_linked_at)===boundary
  &&q.native_prompt_id===promptId&&i.owner.turn_id===after.turn_id&&i.acquired_at_ms<=entryAt);
 need(matches.length===1,'permission cursor exact canonical continuation');
 const {q,i}=matches[0],ownedChild=row=>{
  const children=(row.agents||[]).filter(a=>a.id===q.child_id);
  need(children.length===1,'permission cursor one own child');
  return children[0];
 };
 const pending=ownedChild(before),resumed=ownedChild(after);
 need(pending.state==='blocked'&&(index.joins.get(pending)||[]).some(({i:old})=>old.owner.watch.linked_at===q.previous_linked_at
  &&old.owner.turn_id===i.owner.turn_id&&old.owner.parent_tool_use_id===q.parent_tool_use_id),'permission cursor exact blocked source counterpart');
 need((index.joins.get(resumed)||[]).some(v=>sameValue(v.i.owner.permission_resume,q)),'permission cursor exact resumed source counterpart');
 need(sameValue((resumed.events||[]).findLast(e=>e.kind==='gate_open'),gate)
  &&sameValue((resumed.events||[]).findLast(e=>e.kind==='gate_answered'),answer),'permission cursor retained gate and answer');

 const [{n:preIndex},{n:requestIndex},{n:decisionIndex}]=recordingPermissionHooks(rec,i);
 const pre=hooks[preIndex],request=hooks[requestIndex],decision=hooks[decisionIndex],clock=e=>e.hook_t_ms??e.t_ms;
 need(pre.t_ms<=request.t_ms&&request.t_ms<=blocked.at&&decision.t_ms<=entryAt
  &&clock(decision)<=boundary,'permission cursor original hook acquisition clocks');
 const expected=require('../live_turn_normalizer').normalizeHookEvent('claude',{t_ms:clock(request),body:request.body},{state:{}})
  .find(e=>e.kind==='gate_open');
 const caption=value=>Object.fromEntries(['command','justification','permission_suggestions'].filter(k=>Object.hasOwn(value,k)).map(k=>[k,value[k]]));
 need(expected&&sameValue(caption(gate),caption(expected)),'permission cursor exact requested caption');
 const scope={sid:q.session_id,cwd:i.facts.cwd,host:'',childId:q.child_id,query:q.bootstrap_uuid,
  parentQuery:q.root_query_uuid,parentToolUseId:q.parent_tool_use_id,prompt:q.child_prompt_id};
 for(const e of [gate,answer]){
  F.aliases(e,scope);
  need(['tool_use_id','gate_call_id'].every(k=>!Object.hasOwn(e,k)||e[k]===q.permission_tool_use_id)
   &&(!Object.hasOwn(e,'turn_id')||e.turn_id===i.owner.turn_id),'permission cursor gate event identity');
 }
 const human=humans.get(q.root_query_uuid),prompt=human?.message?.content;
 const promptText=typeof prompt==='string'?prompt:Array.isArray(prompt)?prompt.filter(p=>p.type==='text').map(p=>p.text||'').join(''):'';
 need(promptText&&human.promptId===promptId,'permission cursor exact native prompt');
 const submit=hooks.find(e=>e.body?.hook_event_name==='UserPromptSubmit'&&e.body.session_id===q.session_id
  &&e.body.transcript_path===watch.transcript_path&&e.body.cwd===scope.cwd&&e.body.prompt_id===promptId);
 const publishedPrompt=(before.history_events||[]).findLast(e=>e.kind==='prompt'&&!e.agent_id&&e.native_prompt_id===promptId);
 need(Number.isSafeInteger(publishedPrompt?.t)&&submit?.t_ms<=blocked.at
  &&[clock(submit),Date.parse(human.timestamp)].includes(clock(request)-(gate.t-publishedPrompt.t)),
  'permission cursor exact pending gate clock');

 // The old ring can observe PostToolUse before ingesting the approval packet.
 // In either order its answer must clear this invocation at the producer clock.
 const answerAt=clock(request)+answer.waited_ms;
 const post=hooks.filter(e=>e.hook_event_name==='PostToolUse'&&e.t_ms<=previous.at&&clock(e)===answerAt
  &&e.body?.session_id===q.session_id&&e.body.agent_id===q.child_id&&e.body.transcript_path===watch.transcript_path
  &&e.body.cwd===scope.cwd&&e.body.prompt_id===q.child_prompt_id&&e.body.tool_use_id===q.permission_tool_use_id
  &&e.body.tool_name===q.tool_name&&sameValue(e.body.tool_input,request.body.tool_input));
 for(const e of post)F.aliases(e.body,scope);
 need(Date.parse(q.approval.decision_at)<=answerAt&&answerAt<=previous.at
  &&((clock(decision)===answerAt&&decision.t_ms<=previous.at&&decision.body.permission_history_only!==true)||post.length===1),
  'permission cursor original accepted answer clock');

 const terminal=events.filter(e=>e.type==='gate'&&e.source==='terminal'&&e.gate_type==='permission'
  &&events[e.logical_hook_index]===request&&e.logical_hook_tool_name===q.tool_name&&e.t_ms<=boundary);
 need(terminal.length===1,'permission cursor exact terminal gate');
 const acquired=events.map((event,source_index)=>({...event,source_index})).filter(e=>Number.isSafeInteger(e.t_ms)&&e.t_ms<=entryAt);
 return {q,acquired,terminal:terminal[0],promptText};
}
function partitionRecordingComponents(rows){
 const decoded=sourceTransport.decodeRows(rows),pubs=new Map();
 for(const x of decoded.publications){const a=pubs.get(x.p.input_sha256)||[];a.push(x.p);pubs.set(x.p.input_sha256,a);}
 const groups=new Map(decoded.inputs.map(x=>[x.hash,x]));
 for(const h of pubs.keys())need(groups.has(h),'publication missing consumed input');
 let part=null,bytes=0;const out=[];const empty=version=>({version,component:version===2?BODY_COMPONENT:F.COMPONENT,inputs:[],publications:[]});
 for(const[h,g]of groups){const i=g.input,p=pubs.get(h);need(p?.length,'unpublished component input');const version=p.some(x=>Object.hasOwn(x.fields||{},'native_child_prompt'))?2:1,cohort={...empty(version),inputs:[i],publications:p};validate(cohort);const n=sourceBytes(cohort);if(part&&(part.version!==version||bytes+n>32*1024*1024)){validate(part);out.push(part);part=null;bytes=0;}if(!part)part=empty(version);part.inputs.push(i);part.publications.push(...p);bytes+=n;}
 if(part?.inputs.length){validate(part);out.push(part);}need(out.length>0&&out.length<=MAX_RECORDING_PARTS,'component partition part cap');return out;
}
function attachRecordingComponents(rec,{traceText,traceStatus,actualWatch}={}){
 need(!recordingPresent(rec),'child components already attached');const reader=require('../production_trace_reader'),rows=reader.readProductionTrace(traceText,traceStatus);need(!reader.isTaskSetTrace(traceStatus),'single task child component trace');const parts=partitionRecordingComponents(rows),base=Date.parse(rec.recorded_at),served=rows.filter(r=>r.kind==='served-row'&&r.observed_at_ms>=base),out=structuredClone(rec);need(Number.isSafeInteger(base)&&served.length>0,'child recording original origin');
 if(actualWatch!==undefined){F.inert(actualWatch);need(F.selected(actualWatch)&&rec.watch_link?.session_id===actualWatch.session_id&&rec.watch_link?.transcript_path===actualWatch.transcript_path&&rec.watch_link?.provider===actualWatch.provider&&rec.watch_link?.source===actualWatch.source,'explicit actual watch derivative');const binding=require('../live_feed_archive_store').bindingKeyForWatch;for(const c of parts)for(const i of c.inputs)need(binding(i.owner.watch)===binding(actualWatch),'retained actual watch source binding');need(ownsWatchEpoch(parts.flatMap(c=>c.inputs),actualWatch),'retained actual watch source binding');out.watch_link={...out.watch_link,...copy(actualWatch)};}
 // Keep every original observer DTO. Add exact canonical app rows rather than
 // pretending an HTTP acquisition retained an unrecorded publication clock.
 out.live_feed_rows=[...(out.live_feed_rows||[]),...served.map(r=>({t_ms:r.observed_at_ms-base,app_trace_seq:r.seq,app_now_ms:r.payload.nowMs,...reader.publicationClockFields(r),...reader.registeredHeaderFields(r),row:copy(r.payload.row),new_events:copy(r.payload.row.events||[])}))].sort((a,b)=>a.t_ms-b.t_ms);
 out[RECORDING_KEY]=parts;recordingIndex(out);return out;
}
const mapIdentityKeys=new Set(['id','uuid','parentUuid','sourceToolAssistantUUID','promptId','prompt_id','sessionId','session_id','agentId','agent_id','tool_use_id','toolUseId','task_id','child_id','parent_tool_use_id','native_prompt_id','query_uuid','model_uuid','child_turn_id','child_thread_id','native_record_uuid','root_query_uuid','root_prompt_id','child_prompt_id','bootstrap_uuid','permission_tool_use_id','native_call_uuid','host','cwd','workspace_path','transcript_path','path','outputFile']);
function prepareRecordingPrivacy(rec,basePseudo){
 const index=recordingIndex(rec),mapped=index.parts.map(c=>sanitize(c,{preserveBodyLength:true,preserveQuestions:true})),ids=new Map();const add=(a,b)=>{if(typeof a!=='string'||typeof b!=='string'||!a)return;if(ids.has(a))need(ids.get(a)===b,'child global privacy identity conflict');ids.set(a,b);};
 function pair(a,b,key){if(typeof a==='string'&&typeof b==='string'){if(mapIdentityKeys.has(key))add(a,b);return;}if(!a||!b||typeof a!=='object'||typeof b!=='object')return;if(Array.isArray(a)&&Array.isArray(b)){if(a.length===b.length)for(let n=0;n<a.length;n++)pair(a[n],b[n],key);return;}for(const k of Object.keys(a))if(Object.hasOwn(b,k))pair(a[k],b[k],k);if(key==='wireToolInputs'){const ak=Object.keys(a),bk=Object.keys(b);need(ak.length===bk.length,'child wire input privacy shape');for(let n=0;n<ak.length;n++){add(ak[n],bk[n]);pair(a[ak[n]],b[bk[n]],'input');}}}
 for(let c=0;c<index.parts.length;c++){pair(index.parts[c],mapped[c]);for(let n=0;n<index.parts[c].inputs.length;n++){const a=index.parts[c].inputs[n],b=mapped[c].inputs[n];for(const k of ['parent','child'])pair(F.parse(Buffer.from(a.sources[k].bytes.base64,'base64').toString()),F.parse(Buffer.from(b.sources[k].bytes.base64,'base64').toString()));pair(JSON.parse(Buffer.from(a.sources.meta.bytes.base64,'base64')),JSON.parse(Buffer.from(b.sources.meta.bytes.base64,'base64')));for(const key of ['acquisition','continuity']){const x=key==='acquisition'?a.sources.window?.acquisition:a.sources.window?.continuity?.acquisition,y=key==='acquisition'?b.sources.window?.acquisition:b.sources.window?.continuity?.acquisition;if(x&&y)pair(JSON.parse(Buffer.from(x.packet.input.base64,'base64')),JSON.parse(Buffer.from(y.packet.input.base64,'base64')));}}}
 for(const v of [...ids.values()])ids.set(v,v);const pseudo=(value,kind)=>ids.get(String(value??''))??basePseudo(value,kind),plan={rec,index,mapped,pseudo};privacyPlans.set(pseudo,plan);return plan;
}
function finishRecordingPrivacy(rec,out,pseudo){
 const plan=privacyPlans.get(pseudo);need(plan&&plan.rec===rec,'child privacy plan required');const raw=plan.index,index=recordingIndex(rec),digest=digestOnce(),safePubs=plan.mapped.flatMap(c=>c.publications.map(p=>({p,i:c.inputs.find(i=>digest(i)===p.input_sha256)})));need(index.joins.size===raw.joins.size,'child recording changed during privacy');out[RECORDING_KEY]=plan.mapped;
 for(const {q,i,question,wake}of index.timeline.bridges){if(wake)continue;if(question){const safeInput=plan.mapped.flatMap(c=>c.inputs).find(x=>x.owner.child_id===pseudo(q.child_id,'agent')&&x.owner.watch.linked_at===q.new_linked_at),sq=safeInput.owner.question_resume,rows=F.parse(bytes(safeInput.sources.child.bytes,2*1024*1024)),call=rows.flatMap(r=>Array.isArray(r.message?.content)?r.message.content:[]).find(b=>b.type==='tool_use'&&b.id===sq.question_tool_use_id),answer=rows.find(r=>r.type==='user'&&r.message?.content?.some?.(b=>b.type==='tool_result'&&b.tool_use_id===call.id));const questionHooks=recordingQuestionHooks(rec,i),rawChild=F.parse(bytes(i.sources.child.bytes,2*1024*1024)),rawCall=rawChild.flatMap(r=>Array.isArray(r.message?.content)?r.message.content:[]).find(b=>b.type==='tool_use'&&b.id===q.question_tool_use_id),pres=(rec.hook_events||[]).map((e,n)=>({e,n})).filter(({e})=>(e.body?.hook_event_name??e.body?.event_name)==='PreToolUse'&&e.body.session_id===q.session_id&&e.body.agent_id===q.child_id&&e.body.transcript_path===i.owner.watch.transcript_path&&e.body.prompt_id===q.native_prompt_id&&e.body.cwd===i.facts.cwd&&e.body.tool_name==='AskUserQuestion'&&e.body.tool_use_id===q.question_tool_use_id&&require('../claude_code_question_answers').claudeQuestionInputsEqual(e.body.tool_input,rawCall.input));
   // The native-order privacy projection uses this same exact call. Keep its
   // PreToolUse payload aligned with the source-owned request/result on reSAFE.
   for(const {e,n}of [...pres,...questionHooks]){out.hook_events[n].body.tool_input=copy(call.input);if((e.body.hook_event_name??e.body.event_name)==='PostToolUse')out.hook_events[n].body.tool_response=copy(answer.toolUseResult);}
   const ownRows=out.subagent_child_transcripts?.[pseudo(q.child_id,'agent')],rawAsk=rawChild.find(r=>(r.message?.content||[]).some?.(b=>b.type==='tool_use'&&b.id===q.question_tool_use_id));
   if(ownRows)for(const entry of ownRows){const r=entry.record;if(r?.uuid===pseudo(rawAsk.uuid,'id')){const n=rawAsk.message.content.findIndex(b=>b.type==='tool_use'&&b.id===q.question_tool_use_id);need(r.message?.content?.[n]?.type==='tool_use','typed question native privacy call join');r.message.content[n]=copy(call);if(r.wireToolInputs)r.wireToolInputs={[call.id]:copy(call.input)};}if(r?.uuid===answer.uuid){r.toolUseResult=copy(answer.toolUseResult);for(const b of r.message?.content||[])if(b.type==='tool_result')b.tool_use_id=call.id;}}
   continue;}const safeInput=plan.mapped.flatMap(c=>c.inputs).find(x=>x.owner.child_id===pseudo(q.child_id,'agent')&&x.owner.watch.linked_at===q.new_linked_at),safeQ=safeInput.owner.permission_resume,call=F.parse(bytes(safeInput.sources.child.bytes,2*1024*1024)).find(r=>r.uuid===safeQ.native_call_uuid).message.content.find(b=>b.type==='tool_use'&&b.id===safeQ.permission_tool_use_id);for(const {e,n}of recordingPermissionHooks(rec,i)){const b=out.hook_events[n].body;b.tool_name=safeQ.tool_name;if((e.body.hook_event_name??e.body.event_name)!=='PermissionRequest')b.tool_use_id=safeQ.permission_tool_use_id;if((e.body.hook_event_name??e.body.event_name)!=='ToolDecision')b.tool_input=copy(call.input);}}
 for(let n=0;n<rec.live_feed_rows.length;n++){const entry=rec.live_feed_rows[n],target=out.live_feed_rows[n],row=entry.row;need(target&&target.t_ms===entry.t_ms,'child privacy serving row order');const safeOwner=plan.mapped[0].inputs[0].owner.watch;if(Object.hasOwn(row,'watch_binding_sha256'))target.row.watch_binding_sha256=F.hash(require('../live_feed_archive_store').bindingKeyForWatch(safeOwner));if(Object.hasOwn(row,'watch_linked_at'))target.row.watch_linked_at=row.watch_linked_at;
  // Preserve only peer labels whose same-child physical source was qualified
  // above. Generic prose cannot acquire this origin through the sanitizer.
  for(const [rawEvents,safeEvents]of [[row.events,target.row.events],[entry.new_events,target.new_events]])for(let k=0;k<(rawEvents||[]).length;k++)if(rawEvents[k].prompt_origin==='autonomous_child_handback'&&rawEvents[k].prompt_origin_source==='claude-cli317-owned-child-handback'){
   const joined=(row.agents||[]).flatMap(a=>index.joins.get(a)||[]).find(({i})=>{try{return F.rootPromptRole(rawEvents[k],i.facts,bytes(i.sources.parent.bytes,2*1024*1024)).kind==='peer';}catch{return false;}})
    // A cold or source-loss row has no current child contribution. A validated
    // source elsewhere may redact its exact historical peer role; it never
    // fills fields, changes clocks, or grants source availability to that row.
    ||index.publications.find(({i})=>{try{const w=i.owner.watch;if(row.task_id!==i.owner.task_id||row.session_key!==w.session_id||row.turn_id!==i.owner.turn_id||row.watch_linked_at!==w.linked_at||row.watch_binding_sha256!==F.hash(require('../live_feed_archive_store').bindingKeyForWatch(w))||w.source==='ssh'&&row.lifecycle?.remote_host!==w.host)return false;const parentText=bytes(i.sources.parent.bytes,2*1024*1024),role=F.rootPromptRole(rawEvents[k],i.facts,parentText);if(role.kind!=='peer')return false;const peer=F.parse(parentText).find(r=>r.uuid===role.query_uuid&&r.promptId===role.prompt_id&&r.origin?.kind==='peer'),published=entry.publication_clock?.at_ms??Date.parse(rec.recorded_at)+entry.t_ms,peerAt=Date.parse(peer?.timestamp);if(!peer||!Number.isSafeInteger(peerAt)||!Number.isSafeInteger(published)||peerAt>published)return false;const scope={sid:w.session_id,cwd:w.workspace_path,host:w.host||'',query:role.query_uuid,prompt:role.prompt_id,root:true};for(const v of [row,row.lifecycle,rawEvents[k]])F.aliases(v,scope);return true;}catch{return false;}});
   need(joined&&safeEvents?.[k],'typed peer privacy source join');const safeInput=safePubs.find(({p})=>p.child_id===pseudo(joined.i.owner.child_id,'agent')&&sameValue(p.publication_clock,joined.p.publication_clock))?.i,peer=F.parse(bytes(safeInput.sources.parent.bytes,2*1024*1024)).find(r=>r.origin?.kind==='peer'&&r.promptId===pseudo(rawEvents[k].native_prompt_id,'id')),frame=F.peerHandbackUser(peer,{sid:safeInput.facts.session_id,cwd:safeInput.facts.cwd,host:safeInput.owner.watch.host||'',childId:peer.origin.from,builtinType:peer.origin.name,version:F.factsNativeVersion(safeInput.facts)}).frame;
   const role=F.rootPromptRole(rawEvents[k],joined.i.facts,bytes(joined.i.sources.parent.bytes,2*1024*1024)),w=joined.i.owner.watch;F.aliases(rawEvents[k],{sid:w.session_id,cwd:w.workspace_path,host:w.host||'',query:role.query_uuid,prompt:role.prompt_id,root:true});
   Object.assign(safeEvents[k],{text:require('../live_turn_normalizer').clamp(frame,require('../live_turn_normalizer').CAPS.promptText),native_prompt_id:peer.promptId,prompt_origin:'autonomous_child_handback',prompt_origin_source:'claude-cli317-owned-child-handback'});
   for(const key of Object.keys(rawEvents[k]))if(['queryid','queryuuid','nativequeryid','nativequeryuuid','currentqueryid','currentqueryuuid','usermessageuuid'].includes(key.replace(/[_-]/g,'').toLowerCase()))safeEvents[k][key]=peer.uuid;
  }
  for(let j=0;j<(row.agents||[]).length;j++){const a=row.agents[j],matches=index.joins.get(a);if(!matches)continue;const safeMatches=matches.map(({p})=>safePubs.find(x=>x.p.child_id===pseudo(a.id,'agent')&&sameValue(x.p.publication_clock,p.publication_clock)));need(safeMatches.every(Boolean)&&safeMatches.every(x=>sameValue(x.p.fields,safeMatches[0].p.fields)),'ambiguous mapped child DTO');const t=target.row.agents[j];need(t&&t.id===pseudo(a.id,'agent'),'child global privacy agent join');Object.assign(t.lifecycle,copy(safeMatches[0].p.fields));
   // Restore only exact own normalized question copies from this consumed
   // source. Wrong/foreign payloads keep generic redaction, never source repair.
   const input=matches[0].i,safeInput=safeMatches[0].i;
   if(F.isForkCliProfile(input.facts.profile)){
    const native=F.parse(bytes(input.sources.child.bytes,2*1024*1024)),projected=F.parse(bytes(safeInput.sources.child.bytes,2*1024*1024)),N=require('../live_turn_normalizer');
    for(const [rawEvents,safeEvents]of [[a.events,t.events],[row.events,target.row.events],[row.history_events,target.row.history_events],[entry.new_events,target.new_events]])for(let k=0;k<(rawEvents||[]).length;k++){
     const e=rawEvents[k],se=safeEvents?.[k];if(!se||e.manual||e.source!=null||e.agent_id!==a.id||!['gate_open','gate_answered'].includes(e.kind))continue;
     const asks=native.flatMap(r=>(Array.isArray(r.message?.content)?r.message.content:[]).filter(b=>b.type==='tool_use'&&b.name==='AskUserQuestion'&&b.id===e.claude_question_tool_use_id));if(asks.length!==1)continue;
     const call=asks[0],mapped=projected.flatMap(r=>Array.isArray(r.message?.content)?r.message.content:[]).find(b=>b.type==='tool_use'&&b.id===pseudo(call.id,'toolu'));
     try{F.aliases(e,{sid:input.owner.watch.session_id,cwd:input.facts.cwd,childId:a.id,query:native[2].uuid,parentQuery:input.facts.query_uuid,parentToolUseId:input.owner.parent_tool_use_id,prompt:input.owner.native_prompt_id});if(Object.entries(e).some(([k,v])=>['gateid','gatecallid','callid','toolcallid','tooluseid','claudequestiontooluseid'].includes(k.replace(/[_-]/g,'').toLowerCase())&&v!==call.id))continue;}catch{continue;}
     if(e.kind==='gate_open'&&e.gate_kind==='question'&&sameValue(e.questions,N.normalizeClaudeQuestions(call.input.questions))){se.questions=N.normalizeClaudeQuestions(mapped.input.questions);se.agent_id=pseudo(a.id,'agent');se.claude_question_tool_use_id=mapped.id;}
     if(e.kind==='gate_answered'){const answer=native.find(r=>r.toolUseResult?.answers&&r.message?.content?.some?.(b=>b.type==='tool_result'&&b.tool_use_id===call.id)),safeAnswer=projected.find(r=>r.toolUseResult?.answers&&r.message?.content?.some?.(b=>b.type==='tool_result'&&b.tool_use_id===mapped.id));if(answer&&safeAnswer&&sameValue(e.answers,N.normalizeAnswers(answer.toolUseResult.answers))){se.answers=N.normalizeAnswers(safeAnswer.toolUseResult.answers);se.agent_id=pseudo(a.id,'agent');se.claude_question_tool_use_id=mapped.id;}}
    }
   }
   const body=matches[0].p.fields.native_child_prompt,safeBody=safeMatches[0].p.fields.native_child_prompt;if(body){const rawEvent=bodyEventJoin(index.observerRows.get(entry)||row,a,body,matches[0].i),safeText=bodyPreview(safeBody.text),idx=a.events.indexOf(rawEvent);need(t.events?.[idx],'mapped child prompt event');const eventFields={text:safeText,agent_id:safeBody.child_id,prompt_origin:'child',native_child_query:true,native_prompt_id:bodyPromptIds(safeBody).child,native_child_query_uuid:safeBody.bootstrap_uuid};Object.assign(t.events[idx],eventFields);for(const [rawEvents,targetEvents]of [[row.events,target.row.events],[entry.new_events,target.new_events]])for(let k=0;k<(rawEvents||[]).length;k++)if(sameValue(rawEvents[k],rawEvent)){need(targetEvents?.[k],'mapped child prompt copy');Object.assign(targetEvents[k],eventFields);}}
}
 }
 for(const [n,row]of index.extraLinks){const entry=out.live_feed_rows[row];out.extra_signals[n].body={...out.extra_signals[n].body,type:'live_feed_row',row:copy(entry.row),new_events:copy(entry.new_events)};}
 for(let n=0;n<(rec.user_signals||[]).length;n++)if(typeof rec.user_signals[n].native_uuid==='string')out.user_signals[n].native_uuid=pseudo(rec.user_signals[n].native_uuid,'id');
 recordingIndex(out);return out;
}
// The CLI session script's live-feed poller copies served rows over HTTP and
// holds no source custody for protected child fields: their component is built
// only from the app's own closed trace (attach_served_checkpoints.js
// --claude-cli-run). For a traced observer recording without the component,
// the copies of the recording's own task's protected children are withdrawn
// exactly as the app withdraws an unaccepted source (claude_cli310_child_metadata
// stripProtectedChildFields), copy-on-write, and the recording states it. Rows
// of another task, session or surface, and other placements, stay in place and
// are still refused. A recording that carries the component is untouched.
const WITHHELD_KEY='observer_withheld_child_fields',WITHHELD_REASON='observer-holds-no-child-source-custody';
function withholdObserverChildCopies(rec){
 if(!rec||typeof rec!=='object'||require('node:util').types.isProxy(rec)||recordingPresent(rec))return 0;
 const w=rec.watch_link,task=rec.served_information_binding?.task_id;
 if(rec.provider!=='claude'||!w||typeof w!=='object'||!F.selected(w)||rec.source!==w.source||typeof task!=='string'||!task||rec.served_information_binding.session_id!==w.session_id)return 0;
 const {stripProtectedChildFields}=require('../claude_cli310_child_metadata');let withheld=0;const children=new Set();
 const without=row=>{
  if(!ownServingRow(row,task,w)||!Array.isArray(row.agents)||!row.agents.some(protectedChild))return row;
  return{...row,agents:row.agents.map(a=>{if(!protectedChild(a))return a;const lifecycle=structuredClone(a.lifecycle);stripProtectedChildFields(lifecycle);withheld++;children.add(a.id);return{...a,lifecycle};})};
 };
 for(const entry of Array.isArray(rec.live_feed_rows)?rec.live_feed_rows:[])if(entry&&typeof entry==='object'){const row=without(entry.row);if(row!==entry.row)entry.row=row;}
 for(const signal of Array.isArray(rec.extra_signals)?rec.extra_signals:[])if(signal?.kind==='live_feed'&&signal.body?.type==='live_feed_row'){const row=without(signal.body.row);if(row!==signal.body.row)signal.body={...signal.body,row};}
 // The mark carries no source/component value, so candidate() never claims it.
 if(withheld){const prior=rec[WITHHELD_KEY]?.reason===WITHHELD_REASON?rec[WITHHELD_KEY]:{child_copies:0,children:0};rec[WITHHELD_KEY]={version:1,reason:WITHHELD_REASON,child_copies:prior.child_copies+withheld,children:Math.max(prior.children,children.size)};}
 return withheld;
}
// The saved-run attach (attach_served_checkpoints.js --claude-cli-run) gives the
// withheld observer copies back their protected child fields from the closed
// trace it just attached. A withheld copy is never joined to a publication, so
// while it is the latest own row the typed child source is not current
// (semanticWitnessVerifier currentSource) and no child field of a traced run
// could grade. An observer read at T serves the latest canonical publication at
// or before T: a copy is restored only when it equals that publication's own
// child after the same withdrawal, and takes that child exactly. recordingIndex
// then joins it as it joins an automatic observer copy. Any other copy, and
// rows of another task, session or surface, stay as they are (copy-on-write).
function restoreObserverChildCopies(rec){
 need(recordingPresent(rec)&&rec[WITHHELD_KEY]?.reason===WITHHELD_REASON,'withheld observer copies with an attached component required');
 const w=rec.watch_link,task=rec.served_information_binding?.task_id,base=Date.parse(rec.recorded_at);
 need(typeof task==='string'&&task&&Number.isSafeInteger(base)&&Array.isArray(rec.live_feed_rows),'withheld observer copies own task required');
 const {stripProtectedChildFields}=require('../claude_cli310_child_metadata');
 const canonical=rec.live_feed_rows.filter(e=>Number.isSafeInteger(e?.app_trace_seq)&&Number.isSafeInteger(e.publication_clock?.at_ms)&&ownServingRow(e.row,task,w))
  .sort((a,b)=>a.publication_clock.at_ms-b.publication_clock.at_ms||a.app_trace_seq-b.app_trace_seq);
 let restored=0;const children=new Set();
 const rows=rec.live_feed_rows.map(entry=>{
  if(Number.isSafeInteger(entry?.app_trace_seq)||!ownServingRow(entry?.row,task,w)||!Array.isArray(entry.row.agents))return entry;
  const at=base+entry.t_ms,served=canonical.filter(c=>c.publication_clock.at_ms<=at).at(-1);if(!served)return entry;
  let changed=false;
  const agents=entry.row.agents.map(a=>{
   if(protectedChild(a))return a;const own=(served.row.agents||[]).filter(c=>c?.id===a?.id);if(own.length!==1||!protectedChild(own[0]))return a;
   const withdrawn=copy(own[0]);stripProtectedChildFields(withdrawn.lifecycle);if(!sameValue(withdrawn,a))return a;
   changed=true;restored++;children.add(a.id);return copy(own[0]);
  });
  return changed?{...entry,row:{...entry.row,agents}}:entry;
 });
 const out={...rec,live_feed_rows:rows};recordingIndex(out);
 return{recording:out,restored,children:children.size};
}
module.exports.restoreObserverChildCopies=restoreObserverChildCopies;
module.exports.WITHHELD_KEY=WITHHELD_KEY;
module.exports.withholdObserverChildCopies=withholdObserverChildCopies;
module.exports.ownsWatchEpoch=ownsWatchEpoch;
module.exports.RECORDING_KEY=RECORDING_KEY;
module.exports.recordingPresent=recordingPresent;
module.exports.validateRecordingComponents=recordingIndex;
module.exports.attachRecordingComponents=attachRecordingComponents;
module.exports.prepareRecordingPrivacy=prepareRecordingPrivacy;
module.exports.finishRecordingPrivacy=finishRecordingPrivacy;

module.exports.recordedQuestionContinuation=recordedQuestionContinuation;
module.exports.recordedPermissionContinuation=recordedPermissionContinuation;
