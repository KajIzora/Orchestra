'use strict';
// Private, live observer custody for local Cursor-native command hooks. Never projected into
// picker rows, persisted watches, account readings or recordings. JSON alone cannot create a
// validated receipt: the hook's live process chain is checked while its synchronous POST runs.
const {execFileSync}=require('node:child_process');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const {languageServerCommandMatches}=require('./agy_native_information');
const {readAgyTrajectorySource,agyDataRootFromPath}=require('./agy_frontend');
const VALID=Symbol('validated-native-hook-producer');
const ID=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i,SHA=/^[a-f0-9]{64}$/;
const hash=x=>crypto.createHash('sha256').update(x).digest('hex');
const localUid=()=>typeof process.getuid==='function'?process.getuid():null;
const run=(file,args)=>execFileSync(file,args,{encoding:'utf8',timeout:1500,maxBuffer:32768,stdio:['ignore','pipe','ignore']});
const binaryHashes=new Map();
// A cross-language JSON value digest: typed values, UTF-8 strings and IEEE754 numbers.
// It is independent of whitespace and float formatting, and never includes receipt metadata.
function payloadHash(body){
  const digest=crypto.createHash('sha256');let nodes=0;
  const put=value=>{
    if(++nodes>100000)throw Error('payload bound');
    if(value===null){digest.update('n');return;}
    if(typeof value==='boolean'){digest.update(value?'t':'f');return;}
    if(typeof value==='number'){
      if(!Number.isFinite(value))throw Error('number');const b=Buffer.alloc(8);b.writeDoubleBE(value);digest.update('d');digest.update(b);return;
    }
    if(typeof value==='string'){
      if(!value.isWellFormed())throw Error('unicode');const b=Buffer.from(value);digest.update('s'+b.length+':');digest.update(b);return;
    }
    if(Array.isArray(value)){digest.update('a'+value.length+':');for(const v of value)put(v);return;}
    if(!value||typeof value!=='object')throw Error('value');
    const keys=Object.keys(value).sort();digest.update('o'+keys.length+':');for(const key of keys){put(key);put(value[key]);}
  };
  const value={...body};delete value.agy_hook_producer;put(value);return digest.digest('hex');
}
function readAttestation(receipt,uid,nowMs){
  let fd;
  try{
    const base=fs.realpathSync(os.tmpdir()),dir=path.dirname(receipt.receipt_path||'');
    if(path.dirname(dir)!==base||!/^orchestra-agy-producer-[a-f0-9]{32}$/.test(path.basename(dir))
      ||path.basename(receipt.receipt_path)!=='receipt.json'||fs.realpathSync(dir)!==dir)return false;
    const parent=fs.lstatSync(dir);
    if(!parent.isDirectory()||parent.uid!==uid||(parent.mode&0o777)!==0o700)return false;
    fd=fs.openSync(receipt.receipt_path,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
    const st=fs.fstatSync(fd);
    if(!st.isFile()||st.uid!==uid||st.nlink!==1||(st.mode&0o777)!==0o600||st.size<1||st.size>16384
      ||st.mtimeMs>nowMs+1000||nowMs-st.mtimeMs>10000)return false;
    const bytes=Buffer.alloc(16385),count=fs.readSync(fd,bytes,0,bytes.length,0),after=fs.fstatSync(fd);
    const parentAfter=fs.lstatSync(dir);
    return count===st.size&&count<=16384&&st.ino===after.ino&&st.size===after.size&&st.mtimeMs===after.mtimeMs
      &&parent.ino===parentAfter.ino&&parent.dev===parentAfter.dev&&parentAfter.uid===uid&&(parentAfter.mode&0o777)===0o700
      &&JSON.stringify(JSON.parse(bytes.subarray(0,count).toString('utf8')))===JSON.stringify(receipt);
  }catch{return false;}finally{if(fd!==undefined)fs.closeSync(fd);}
}
function processIdentities(pids,runner=run){
  if(!Array.isArray(pids)||!pids.length||pids.length>8||pids.some(pid=>!Number.isSafeInteger(pid)||pid<2))return null;
  try{
    const text=runner('/bin/ps',['-p',pids.join(','),'-o','pid=,ppid=,uid=,lstart=,command=']);
    if(typeof text!=='string')return null;const rows=new Map();
    for(const line of text.trim().split('\n')){
      const m=line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d\d:\d\d:\d\d\s+\d{4})\s+([^\n\0]+)$/);
      if(!m||rows.has(Number(m[1]))||!pids.includes(Number(m[1])))return null;
      rows.set(Number(m[1]),{pid:Number(m[1]),ppid:Number(m[2]),uid:Number(m[3]),started_at:m[4].replace(/\s+/g,' '),command:m[5]});
    }
    return rows.size===pids.length?rows:null;
  }catch{return null;}
}
function processIdentity(pid,runner=run){return processIdentities([pid],runner)?.get(pid)||null;}
function binaryHash(file){
  try{
    if(fs.realpathSync(file)!==file)return null;
    const before=fs.statSync(file,{bigint:true});
    if(!before.isFile()||before.size<1n||before.size>268435456n)return null;
    const key=[file,before.dev,before.ino,before.size,before.mtimeNs,before.ctimeNs].join(':');
    if(binaryHashes.has(key))return binaryHashes.get(key);
    const value=hash(fs.readFileSync(file)),after=fs.statSync(file,{bigint:true});
    if(['dev','ino','size','mtimeNs','ctimeNs'].some(k=>before[k]!==after[k]))return null;
    binaryHashes.clear();binaryHashes.set(key,value);return value;
  }catch{return null;}
}
const same=(record,live)=>!!live&&record.pid===live.pid&&record.ppid===live.ppid&&record.uid===live.uid
  &&record.started_at===live.started_at&&record.command_sha256===hash(live.command);
function nativeSource(id,home,readSource){
  try{
    const file=path.join(home,'.gemini/antigravity/conversations',id+'.db');
    return fs.realpathSync(file)===file&&fs.statSync(file).isFile()&&readSource(file,id)===22;
  }catch{return false;}
}
function checkReceipt(receipt,{home=os.homedir(),uid=localUid(),runner=run,readSource=readAgyTrajectorySource,
  hashBinary=binaryHash,nowMs=Date.now(),initial=false}={}){
  if(!Number.isSafeInteger(uid)||uid<0||!receipt||Object.keys(receipt).sort().join(',')!=='chain,conversation_id,hook_event_name,hook_pid,hook_script_path,hook_script_sha256,kind,native_binary_sha256,native_pid,observed_at_ms,payload_sha256,raw_payload_sha256,receipt_path,version'
    ||receipt.version!==1||receipt.kind!=='local-native-hook-ancestry'||!ID.test(receipt.conversation_id||'')
    ||!SHA.test(receipt.raw_payload_sha256||'')||!SHA.test(receipt.native_binary_sha256||'')||!SHA.test(receipt.payload_sha256||'')
    ||!SHA.test(receipt.hook_script_sha256||'')||!/^(?:PreInvocation|PostInvocation|PreToolUse|PostToolUse|Stop)$/.test(receipt.hook_event_name||'')
    ||receipt.hook_script_path!==path.join(home,'.gemini/hooks/task-app-gemini-hook.sh')
    ||!Number.isSafeInteger(receipt.observed_at_ms)||receipt.observed_at_ms>nowMs||nowMs-receipt.observed_at_ms>(initial?10000:86400000)
    ||!Array.isArray(receipt.chain)||receipt.chain.length<3||receipt.chain.length>8
    ||receipt.hook_pid!==receipt.chain[0]?.pid)return null;
  const seen=new Set();
  for(let i=0;i<receipt.chain.length;i++){
    const row=receipt.chain[i];
    if(!row||Object.keys(row).sort().join(',')!=='command_sha256,pid,ppid,started_at,uid'
      ||!Number.isSafeInteger(row.pid)||row.pid<2||seen.has(row.pid)||row.uid!==uid||!SHA.test(row.command_sha256||'')
      ||typeof row.started_at!=='string'||!Number.isFinite(Date.parse(row.started_at))
      ||i+1<receipt.chain.length&&row.ppid!==receipt.chain[i+1].pid)return null;
    seen.add(row.pid);
  }
  const index=receipt.chain.findIndex(row=>row.pid===receipt.native_pid);
  if(index<1||index!==receipt.chain.length-3)return null;
  // Initial admission binds every live intermediary. Later, the hook has exited; its already
  // admitted native hub/extension-host/Cursor identity must still be exactly the same process.
  const identities=processIdentities(receipt.chain.slice(initial?0:index).map(row=>row.pid),runner);
  const live=receipt.chain.map(row=>identities?.get(row.pid)||null);
  for(let i=initial?0:index;i<receipt.chain.length;i++)if(!same(receipt.chain[i],live[i]))return null;
  const hub=live[index],host=live[index+1],cursor=live[index+2];
  if(initial&&live[0].command!=='/bin/bash '+receipt.hook_script_path+' '+receipt.hook_event_name)return null;
  try{
    const st=fs.lstatSync(receipt.hook_script_path);
    if(!st.isFile()||st.uid!==uid||st.nlink!==1||(st.mode&0o022)||st.size>131072
      ||fs.realpathSync(receipt.hook_script_path)!==receipt.hook_script_path
      ||hash(fs.readFileSync(receipt.hook_script_path))!==receipt.hook_script_sha256
      ||receipt.hook_script_sha256!==hash(require('./gemini_hook_script').getGeminiTaskAppHookScript()))return null;
  }catch{return null;}
  if(!languageServerCommandMatches('agy-plugin',hub.command,home)
    ||!/^Cursor Helper \(Plugin\): extension-host(?:\s|$)/.test(host.command)
    ||!/^\/(?:(?!\s--)[^\0\n])*\/Cursor\.app\/Contents\/MacOS\/Cursor(?:\s|$)/.test(cursor.command)
    ||hashBinary(path.join(home,'.gemini/bin/agy'))!==receipt.native_binary_sha256
    ||!nativeSource(receipt.conversation_id,home,readSource))return null;
  return hub;
}
function admitHookProducer(body,options={}){
  const r=body?.agy_hook_producer;
  const ids=['conversationId','conversation_id','session_id','sessionId'].filter(k=>body?.[k]!==undefined).map(k=>body[k]);
  if(!r||!ids.length||ids.some(id=>typeof id!=='string'||id.toLowerCase()!==r.conversation_id)
    ||['parentConversationId','parent_conversation_id','parent_thread_id','parentThreadId','parent_session_id'].some(k=>body?.[k])
    ||['remote_host','remoteHost','host','hostId','host_id'].some(k=>body[k])
    ||body.source==='ssh'||body.agy_hook_clock_source!=='hook-process-wall-clock'
    ||body.agy_hook_source_observed_ms!==r.observed_at_ms||body.hook_event_name!==r.hook_event_name
    ||!readAttestation(r,options.uid??localUid(),options.nowMs??Date.now())
    ||!checkReceipt(r,{...options,initial:true}))return null;
  try{if(payloadHash(body)!==r.payload_sha256)return null;}catch{return null;}
  const receipt=JSON.parse(JSON.stringify(r));
  Object.defineProperty(receipt,VALID,{value:true});
  for(const row of receipt.chain)Object.freeze(row);Object.freeze(receipt.chain);return Object.freeze(receipt);
}
function receiptMatchesWatch(receipt,watch,options={}){
  if(!receipt?.[VALID]||!watch||watch.kind!=='ide_agent'||!['gemini','gemini_cli'].includes(watch.provider)
    ||!ID.test(watch.session_id||'')
    ||watch.source&&watch.source!=='local'
    ||['host','remote_host','remoteHost','hostId','host_id','parentConversationId','parent_conversation_id',
      'parent_thread_id','parentThreadId','parent_session_id','subagent_path','subagentPath'].some(k=>watch[k])
    ||['isSubagent','is_subagent'].some(k=>watch[k]!==undefined&&watch[k]!==false)
    ||['execution_mode','executionMode','state_location'].some(k=>watch[k]&&watch[k]!=='local')
    ||['thread_source','threadSource','role'].some(k=>watch[k]&&!['root','user'].includes(watch[k]))
    ||watch.surface&&!['plugin','agy-plugin','agy_plugin'].includes(String(watch.surface).toLowerCase())
    ||['agy_agent_kind','agyAgentKind'].some(k=>watch[k]&&watch[k]!=='plugin')
    ||watch.transcriptPath!==undefined&&watch.transcriptPath!==watch.transcript_path
    ||watch.workspacePath!==undefined&&watch.workspace_path!==undefined&&watch.workspacePath!==watch.workspace_path
    ||['conversationId','conversation_id','sessionId','thread_id','threadId','session_id'].some(k=>watch[k]!==undefined
      &&(typeof watch[k]!=='string'||watch[k].toLowerCase()!==receipt.conversation_id)))return false;
  const home=options.home||os.homedir(),parsed=agyDataRootFromPath(watch.transcript_path||'');
  if(parsed.rootKind!=='shared'||parsed.conversationId!==receipt.conversation_id
    ||parsed.rootDir!==path.join(home,'.gemini/antigravity'))return false;
  return true;
}
function producerForWatch(receipt,watch,options={}){
  return receiptMatchesWatch(receipt,watch,options)?checkReceipt(receipt,options):null;
}
module.exports={admitHookProducer,producerForWatch,receiptMatchesWatch,processIdentity,payloadHash};
