'use strict';
// Private proposed projection only. Trusted service wiring must supply actual owner/ring references
// and accepted authenticated hook rows. Before canonical key projection, trusted wiring must
// reject all conflicting source/child/query aliases, refresh the actual ring entry, and close
// on every consent mutation (even off/on between reads). DTO copies are not source authority.
// This module acquires no native authority or public route.
const {types}=require('node:util');
const path=require('node:path');
const {stripKnownClaudeBrowserPreamble}=require('./human_prompt_preview');
const LIMIT=4000,MAX_SOURCE=8*1024*1024,MAX_TOOLS=16;
const UUID=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const COMMON=['hook_event_name','session_id','transcript_path','cwd','prompt_id','remote_host','permission_mode','scratchpad_dir'];
const invalid=()=>{throw Error('ordinary content refused');};
function own(o,k){if(!o||typeof o!=='object'||types.isProxy(o))invalid();const d=Object.getOwnPropertyDescriptor(o,k);if(!d)return undefined;if(!Object.hasOwn(d,'value'))invalid();return d.value;}
function record(o,keys){if(!o||typeof o!=='object'||types.isProxy(o)||![Object.prototype,null].includes(Object.getPrototypeOf(o)))invalid();const out={};for(const k of Reflect.ownKeys(o)){if(typeof k!=='string'||!keys.includes(k))invalid();out[k]=own(o,k);if(out[k]===undefined)invalid();}return out;}
function text(s,max=MAX_SOURCE){if(typeof s!=='string'||s.length>max||Buffer.from(s,'utf8').toString('utf8')!==s)invalid();return s;}
function capturedPrefix(s){if(typeof s!=='string'||s.length>LIMIT)invalid();return s;}
function id(s){if(typeof s!=='string'||!UUID.test(s))invalid();return s;}
function abs(s){text(s,4096);if(!s.startsWith('/')||/[\0\r\n]/.test(s)||path.posix.normalize(s)!==s)invalid();return s;}
function integer(n){if(!Number.isSafeInteger(n)||n<1)invalid();return n;}
function freeze(o){for(const v of Object.values(o))if(v&&typeof v==='object')freeze(v);return Object.freeze(o);}
function bounded(s){text(s);let n=LIMIT;if(s.length>n&&/[\uD800-\uDBFF]/.test(s[n-1])&&/[\uDC00-\uDFFF]/.test(s[n]))n--;return {text:s.slice(0,n),source_length:s.length,length_unit:'utf16-code-units',complete:s.length<=LIMIT,truncated:s.length>LIMIT};}
function input(value){const v=record(value,['command','description','timeout','run_in_background']);text(v.command,65536);if(!v.command.trim())invalid();if(v.description!==undefined)text(v.description,4000);if(v.timeout!==undefined&&(!Number.isSafeInteger(v.timeout)||v.timeout<0||v.timeout>86400000))invalid();if(v.run_in_background!==undefined&&v.run_in_background!==false)invalid();return Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]]));}
function projectedInput(v){return {command:bounded(v.command),...(v.description!==undefined?{description:bounded(v.description)}:{}),...(v.timeout!==undefined?{timeout:v.timeout}:{}),...(v.run_in_background!==undefined?{run_in_background:v.run_in_background}:{})};}
function rootWatch(w,requireConsent=true){
 for(const k of ['remoteHost','sessionId','transcriptPath','workspacePath'])if(own(w,k)!==undefined)invalid();
 for(const k of ['agent_id','agentId','subagent_id','parent_tool_use_id'])if(own(w,k))invalid();if(own(w,'isSidechain')===true)invalid();
 const kind=own(w,'kind'),provider=own(w,'provider'),surface=own(w,'surface'),source=own(w,'source');
 if(kind!=='ide_agent'||provider!=='claude'||!['cli','desktop','plugin','vscode','claude-code-plugin'].includes(surface)||source!=='local'||own(w,'execution_mode')==='cloud'||own(w,'source_kind'))invalid();
 const optin=own(w,'ordinary_content_optin');if(requireConsent&&optin!==true||own(w,'clear_cancelled')===true)invalid();
 const sid=id(own(w,'session_id')),file=abs(own(w,'transcript_path')),cwd=abs(own(w,'workspace_path')),linked=own(w,'linked_at');
 if(!file.includes('/.claude/projects/')||path.posix.basename(file)!==sid+'.jsonl'||typeof linked!=='string'||!Number.isFinite(Date.parse(linked))||new Date(Date.parse(linked)).toISOString()!==linked)invalid();
 const host=own(w,'host'),remote=own(w,'remote_host');
 if(host!=null&&host!==''||remote!=null&&remote!=='')invalid();
 return {kind,provider,surface,source,session_id:sid,transcript_path:file,workspace_path:cwd,linked_at:linked,host:null};
}
// Metadata eligibility only; actual owner/ring custody and explicit consent remain create requirements.
function isWatch(watch){try{rootWatch(watch,false);return true;}catch{return false;}}
// Live ring keeps the prompt anchor and a separate shallow thread copy; hydrate may share them.
// Bind BOTH original references, their source keys and the actual current generation.
function promptPair(p,r,turn){
 const pt=own(p,'turn_id');if(pt!==undefined&&pt!==turn||own(r,'turn_id')!==turn)return false;
 if(types.isProxy(p)||types.isProxy(r))return false;
 const pk=Reflect.ownKeys(p).filter(k=>k!=='turn_id'),rk=Reflect.ownKeys(r).filter(k=>k!=='turn_id');
 if(pk.length!==rk.length||pk.some(k=>typeof k!=='string'||!rk.includes(k)||!Object.is(own(p,k),own(r,k))))return false;
 return true;
}
function selectedThreadPrompt(entry,p,turn,seq){
 const list=own(entry,'thread_events');if(types.isProxy(list)||!Array.isArray(list)||list.length>1200)invalid();
 let found=null;for(let i=0;i<list.length;i++){const r=own(list,String(i));if(own(r,'seq')===seq){if(found||!promptPair(p,r,turn))invalid();found=r;}}
 if(!found)invalid();return found;
}
function create(frame){
 let held=null,dead=false,user=null,lastSeq=0,lastAt=0,rows=0;const tools=new Map();
 function clear(){dead=true;held=null;user=null;tools.clear();return null;}
 function current(){try{
  if(dead||!held||own(frame,'project')!==held.project||own(frame,'task')!==held.task||own(frame,'watch')!==held.watch||own(frame,'entry')!==held.entry)return false;
  const t=held.task,w=held.watch,e=held.entry;if(own(held.project,'id')!==held.projectId)return false;
  if(own(t,'cursor_tracking')!=null||own(t,'id')!==held.taskId||own(t,'created_at')!==held.birth||JSON.stringify(rootWatch(w))!==held.watchKey)return false;
  const watches=['watch_tracking','paused_watch_tracking','completed_watch_tracking'].map(k=>own(t,k)).filter(v=>v!=null);if(watches.length!==1||watches[0]!==w)return false;
  const tasks=own(held.project,'tasks');if(tasks!==held.tasks||types.isProxy(tasks)||!Array.isArray(tasks)||tasks.length>4096)return false;
  let hits=0;for(let i=0;i<tasks.length;i++){const t2=own(tasks,String(i));if(own(t2,'id')===held.taskId){if(t2!==t)return false;hits++;}}if(hits!==1)return false;
  const p=own(e,'turn_prompt');if(p!==held.prompt||own(e,'turn_id')!==held.turn||(own(p,'turn_id')!==undefined&&own(p,'turn_id')!==held.turn)||own(p,'seq')!==held.promptSeq||own(p,'kind')!=='prompt'||own(p,'prompt_origin')!=='human'||own(p,'native_prompt_id')!==held.query)return false;
  for(const k of ['agent_id','agentId','parent_tool_use_id','subagent_id'])if(own(p,k))return false;
  if(own(e,'t0_abs_ms')!==held.t0||own(p,'t')!==held.promptT)return false;
  const list=own(e,'thread_events');if(list!==held.thread||types.isProxy(list)||!Array.isArray(list)||list.length>1200)return false;let found=0;for(let i=0;i<list.length;i++){const r=own(list,String(i));if(r===held.threadPrompt){if(!promptPair(p,r,held.turn))return false;found++;}else if(own(r,'seq')===held.promptSeq||own(r,'kind')==='prompt'&&!own(r,'agent_id')&&(own(r,'native_prompt_id')===held.query||own(r,'turn_id')===held.turn))return false;}if(found!==1)return false;
  const unproven=own(e,'unproven_prompt_seqs');if(unproven!==held.unproven||!types.isSet(unproven)||types.isProxy(unproven)||Set.prototype.has.call(unproven,held.promptSeq))return false;
  const clocks=own(e,'event_abs_ms');if(clocks!==held.clocks||!types.isMap(clocks)||types.isProxy(clocks)||Map.prototype.get.call(clocks,held.promptSeq)!==held.promptAt)return false;
  if(own(e,'latest_full_prompt_seq')!==held.promptSeq||own(e,'latest_full_prompt')!==held.full||own(p,'text')!==held.preview)return false;
  return true;
 }catch{return false;}}
 try{
  const project=own(frame,'project'),task=own(frame,'task'),watch=own(frame,'watch'),entry=own(frame,'entry'),view=rootWatch(watch),prompt=own(entry,'turn_prompt');
  const projectId=text(own(project,'id'),200);if(!projectId)invalid();
  const taskId=text(own(task,'id'),200),birth=own(task,'created_at');if(!taskId||typeof birth!=='string'||!Number.isFinite(Date.parse(birth))||new Date(Date.parse(birth)).toISOString()!==birth)invalid();
  const turn=integer(own(entry,'turn_id')),promptSeq=integer(own(prompt,'seq')),query=id(own(prompt,'native_prompt_id')),clocks=own(entry,'event_abs_ms');if(!types.isMap(clocks)||types.isProxy(clocks))invalid();
  const threadPrompt=selectedThreadPrompt(entry,prompt,turn,promptSeq);
  held={threadPrompt,t0:own(entry,'t0_abs_ms'),promptT:own(prompt,'t'),project,projectId,task,watch,entry,taskId,birth,watchKey:JSON.stringify(view),view,prompt,turn,promptSeq,query,clocks,unproven:own(entry,'unproven_prompt_seqs'),promptAt:integer(Map.prototype.get.call(clocks,promptSeq)),full:capturedPrefix(own(entry,'latest_full_prompt')),preview:text(own(prompt,'text'),200),tasks:own(project,'tasks'),thread:own(entry,'thread_events')};
  if(!current())clear();
 }catch{clear();}
 function observe(raw){
  if(!current())return clear();
  try{
   const row=record(raw,['seq','t_ms','body']);integer(row.seq);integer(row.t_ms);if(row.seq<=lastSeq||row.t_ms<lastAt||++rows>1+2*MAX_TOOLS)invalid();
   const name=own(row.body,'hook_event_name'),keys=name==='UserPromptSubmit'?[...COMMON,'prompt']:name==='PreToolUse'?[...COMMON,'effort','tool_name','tool_input','tool_use_id']:name==='PostToolUse'?[...COMMON,'effort','tool_name','tool_input','tool_use_id','tool_response','duration_ms']:null;if(!keys)invalid();
   const base=record(row.body,keys);
   if(base.session_id!==held.view.session_id||base.transcript_path!==held.view.transcript_path||base.cwd!==held.view.workspace_path||base.prompt_id!==held.query)invalid();
   if(base.remote_host!=null&&base.remote_host!=='')invalid();
   for(const k of ['permission_mode','scratchpad_dir'])if(base[k]!==undefined)text(base[k],4096);
   // Measured hook effort object is inert metadata, never ownership or output authority.
   if(base.effort!==undefined){if(typeof base.effort==='string')text(base.effort,4096);else{const e=record(base.effort,['level']);if(Object.keys(e).length!==1)invalid();text(e.level,4096);}}
   if(base.duration_ms!==undefined&&(!Number.isFinite(base.duration_ms)||base.duration_ms<0||base.duration_ms>86400000))invalid();
   if(base.hook_event_name==='UserPromptSubmit'){
    if(user||tools.size||row.t_ms!==held.promptAt||base.tool_name!==undefined||base.tool_response!==undefined||base.tool_use_id!==undefined||base.tool_input!==undefined)invalid();
    const full=stripKnownClaudeBrowserPreamble(text(base.prompt)),one=full.replace(/\s+/g,' ').trim(),preview=one.length<=200?one:one.slice(0,199)+'…';if(!full.trim()||full.slice(0,LIMIT)!==held.full||preview!==held.preview)invalid();
    user={...bounded(full),preview:held.preview,native_prompt_id:held.query,prompt_seq:held.promptSeq,turn_id:held.turn,hook_seq:row.seq,at_ms:row.t_ms};
   }else{
    if(!user||base.prompt!==undefined||base.tool_name!=='Bash'||typeof base.tool_use_id!=='string'||!/^[-\w]{1,256}$/.test(base.tool_use_id))invalid();
    const toolInput=input(base.tool_input),key=base.tool_use_id;
    if(base.hook_event_name==='PreToolUse'){
     if(tools.has(key)||tools.size>=MAX_TOOLS||base.tool_response!==undefined)invalid();
     tools.set(key,{tool_use_id:key,input:toolInput,pre_seq:row.seq,pre_at_ms:row.t_ms,result:null});
    }else if(base.hook_event_name==='PostToolUse'){
     const prior=tools.get(key);if(!prior||prior.result||JSON.stringify(toolInput)!==JSON.stringify(prior.input))invalid();
     const result=record(base.tool_response,['stdout','stderr','interrupted','isImage','noOutputExpected']);
     if(Object.keys(result).length!==5||result.interrupted!==false||result.isImage!==false||result.noOutputExpected!==false)invalid();
     text(result.stdout);text(result.stderr);if(result.stdout.length+result.stderr.length>MAX_SOURCE)invalid();
     prior.result={tool_use_id:key,native_prompt_id:held.query,name:'Bash',input:projectedInput(prior.input),stdout:bounded(result.stdout),stderr:bounded(result.stderr),pre_hook_seq:prior.pre_seq,post_hook_seq:row.seq,pre_at_ms:prior.pre_at_ms,post_at_ms:row.t_ms,interrupted:false,isImage:false,noOutputExpected:false};
    }else invalid();
   }
   lastSeq=row.seq;lastAt=row.t_ms;if(!current())return clear();return read();
  }catch{return clear();}
 }
 function read(){if(!current())return clear();if(!user)return null;return freeze({projection_only:true,project_id:held.projectId,task_id:held.taskId,task_created_at:held.birth,linked_at:held.view.linked_at,session_id:held.view.session_id,native_prompt_id:held.query,prompt:{...user},tools:[...tools.values()].filter(t=>t.result).map(t=>({...t.result,stdout:{...t.result.stdout},stderr:{...t.result.stderr}}))});}
 return Object.freeze({observe,read,close:clear});
}
module.exports={create,isWatch,LIMIT,MAX_TOOLS};
