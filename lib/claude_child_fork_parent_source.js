'use strict';
// Private acquisition input for optional child metadata, never child admission or lifecycle.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const held=new WeakMap(),MAX=2*1024*1024;
const hash=b=>crypto.createHash('sha256').update(b).digest('hex');
const geometry=s=>Object.fromEntries(['dev','ino','size','mode','uid','gid','nlink','mtimeMs','ctimeMs'].map(k=>[k,s[k]]));
const stamp=s=>[s.dev,s.ino,s.size,s.mode,s.uid,s.mtimeMs,s.ctimeMs].join(':');
function parse(text,max=MAX){if(typeof text!=='string'||!text.endsWith('\n')||Buffer.byteLength(text)>max)throw Error('fork_parent_source');const rows=text.split('\n').filter(Boolean).map(JSON.parse);if(!rows.length||rows.length>10000)throw Error('fork_parent_source');return rows;}
function owned(p,home){const r=path.resolve(p),root=path.resolve(home,'.claude/projects')+path.sep;if(!r.startsWith(root)||fs.realpathSync(r)!==r)throw Error('fork_parent_path');return r;}
async function read(p,home,max,singleLink=false){const file=owned(p,home),h=await fs.promises.open(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);try{const a=await h.stat();if(!a.isFile()||a.uid!==process.getuid()||(a.mode&0o022)||a.size<=0||a.size>max||singleLink&&a.nlink!==1)throw Error('fork_parent_file');const bytes=Buffer.alloc(a.size);let off=0;while(off<bytes.length){const r=await h.read(bytes,off,bytes.length-off,off);if(!r.bytesRead)throw Error('fork_parent_short');off+=r.bytesRead;}const b=await h.stat(),c=await fs.promises.lstat(file);if(stamp(a)!==stamp(b)||stamp(b)!==stamp(c)||singleLink&&(b.nlink!==1||c.nlink!==1))throw Error('fork_parent_changed');const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);return{text,sha256:hash(bytes),receipt:{path:file,bytes:require('./claude_child_metadata_observation').bytes(bytes),before:geometry(a),after:geometry(b),path_after:geometry(c),open_flags:fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW,signature:stamp(c)},current:()=>{try{const s=fs.lstatSync(file);return s.isFile()&&!s.isSymbolicLink()&&(!singleLink||s.nlink===1)&&owned(file,home)===file&&stamp(s)===stamp(c);}catch{return false;}}};}finally{await h.close();}}
// Native canonical handoff is synchronous. This bounded FD acquisition avoids
// making optional continuity depend on a prior foreground/live-feed fetch.
function readSync(p,home,max){const file=owned(p,home),fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);try{const a=fs.fstatSync(fd);if(!a.isFile()||a.uid!==process.getuid()||(a.mode&0o022)||a.nlink!==1||a.size<=0||a.size>max)throw Error('fork_parent_file');const b=Buffer.alloc(a.size);let off=0;while(off<b.length){const n=fs.readSync(fd,b,off,b.length-off,off);if(!n)throw Error('fork_parent_short');off+=n;}const z=fs.fstatSync(fd),q=fs.lstatSync(file);if(stamp(a)!==stamp(z)||stamp(z)!==stamp(q)||q.nlink!==1||q.isSymbolicLink())throw Error('fork_parent_changed');return{text:new TextDecoder('utf-8',{fatal:true}).decode(b),receipt:{path:file,bytes:require('./claude_child_metadata_observation').bytes(b),before:geometry(a),after:geometry(z),path_after:geometry(q),open_flags:fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW,signature:stamp(q)},current:()=>{try{const n=fs.lstatSync(file);return owned(file,home)===file&&n.isFile()&&!n.isSymbolicLink()&&n.nlink===1&&stamp(n)===stamp(q);}catch{return false;}}};}finally{fs.closeSync(fd);}}
function acquireSync({task,watch,childId,homeDir,now,current}){try{if(!require('./claude_cli310_fork_metadata').local(watch)||!/^[-A-Za-z0-9_]{1,200}$/.test(childId)||!current())return null;const parent=readSync(watch.transcript_path,homeDir,MAX),base=watch.transcript_path.replace(/\.jsonl$/,'')+'/subagents/agent-'+childId,meta=readSync(base+'.meta.json',homeDir,16384),child=readSync(base+'.jsonl',homeDir,MAX),at=now(),passive=()=>parent.current()&&meta.current()&&child.current(),valid=()=>current()&&passive();if(!valid())return null;const p=bind(parent.text,meta.text,at,{task,watch,childId},valid);if(p){const h=held.get(p);h.cli310={parent:parent.receipt,meta:meta.receipt,child:child.receipt,tail:child.receipt,at_ms:at};h.passive=passive;}return p;}catch{return null;}}

function bind(parentText,metaText,at,scope,current){const rows=parse(parentText),meta=JSON.parse(metaText);if(Buffer.byteLength(metaText)>16384||!Number.isSafeInteger(at)||at<=0||typeof current!=='function'||!current())return null;const p=Object.freeze({});held.set(p,{rows,meta,at,task:scope.task,watch:scope.watch,childId:scope.childId,current});return p;}
async function capture({watch,childId,homeDir,now,current,childLease}) {
 try {
  const cli310=require('./claude_cli310_fork_metadata').local(watch);
  if(watch?.surface!=='plugin'&&!cli310||watch.source==='ssh'||watch.execution_mode&&watch.execution_mode!=='local'||watch.host||watch.remote_host||!current())return null;
  const file=watch.transcript_path;
  if(path.basename(file,'.jsonl')!==watch.session_id||typeof childId!=='string'||!/^[-A-Za-z0-9_]{1,200}$/.test(childId))return null;

  // The optional process probe can outlast a native parent append. Run it
  // before bracketing the transcript files so it cannot stale an otherwise
  // current metadata read. Child lease and final file checks remain strict.
  let windowCapture=null;
  if(cli310){
   owned(file,homeDir);
   windowCapture=require('./claude_cli310_child_window').capturePhysical(watch);
   if(!current())return null;
  }
  const parent=await read(file,homeDir,MAX,cli310);
  if(!current())return null;
  const base=file.replace(/\.jsonl$/,'')+'/subagents/agent-'+childId;
  const meta=await read(base+'.meta.json',homeDir,16384,cli310);
  if(!current())return null;
  let child=null;
  if(cli310){
   child=await read(base+'.jsonl',homeDir,MAX,true);
   if(!childLease||childLease.size!==childLease.bytes?.length||!childLease.pathAfter||childLease.sha256!==child.sha256||!Buffer.isBuffer(childLease.bytes)||!childLease.bytes.equals(Buffer.from(child.text)))return null;
  }
  const at=now(),passive=()=>parent.current()&&meta.current()&&(!child||child.current()),valid=()=>current()&&passive();
  if(!valid())return null;
  return {parent_text:parent.text,meta_text:meta.text,at_ms:at,parent_sha256:parent.sha256,meta_sha256:meta.sha256,current:valid,
   ...(cli310?{cli310:{parent:parent.receipt,meta:meta.receipt,child:child.receipt,tail:{path:child.receipt.path,bytes:require('./claude_child_metadata_observation').bytes(childLease.bytes),before:geometry(childLease.before),after:geometry(childLease.after),path_after:geometry(childLease.pathAfter),open_flags:fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW,signature:childLease.signature},at_ms:at},passive,window_proof:windowCapture}: {})};
 }catch{return null;}
}
async function acquire(scope){const x=await capture(scope);try{if(!x)return null;const proof=bind(x.parent_text,x.meta_text,x.at_ms,scope,x.current);if(proof&&x.cli310){const h=held.get(proof);h.cli310=x.cli310;h.passive=x.passive;h.windowProof=x.window_proof;}return proof;}catch{return null;}}
// The replay caller supplies actual recorded raw prefixes at their receipt horizon. All
// semantic ownership is rederived by metadata; no serialized proof/availability flag is used.
function replay({parentText,metaText,at,task,watch,childId,current}){try{return bind(parentText,metaText,at,{task,watch,childId},current);}catch{return null;}}
function readProof(p,{task,watch,childId,acquiredAt}){const x=held.get(p);if(!x||x.task!==task||x.watch!==watch||x.childId!==childId||x.at>acquiredAt||!x.current())return null;return{rows:x.rows,meta:x.meta,at:x.at};}
function current(p,scope){return !!readProof(p,scope);}
// Private physical CLI custody cannot be reconstructed from a serialized receipt.
function cli310Custody(p,scope){const h=held.get(p);if(!h?.cli310||h.task!==scope.task||h.watch!==scope.watch||h.childId!==scope.childId||h.at>scope.acquiredAt)return null;return{input:JSON.parse(JSON.stringify(h.cli310)),passive:h.passive,windowProof:h.windowProof};}
module.exports={acquireSync,acquire,capture,replay,readProof,current,cli310Custody};

// Separate physical custody for CLI317 lifecycle reconciliation. The metadata
// proof/readProof API above remains field-only. No serialized receipt enters this map.
const completionHeld=new WeakMap();
async function acquireCompletion({task,watch,childIds,homeDir,now=Date.now,current}){
 try{
  const F=require('./claude_cli310_fork_metadata');
  F.need(F.selected(watch)&&Array.isArray(childIds)&&childIds.length>0&&childIds.length<=8
   &&new Set(childIds).size===childIds.length&&childIds.every(v=>/^[-A-Za-z0-9_]{1,100}$/.test(v))&&current(),'completion owner');
  const view=F.watchView(watch),birth=task.created_at,start=now(),mono=performance.now(),files=[];let rootHash=null,total=0;
  const valid=()=>current()&&task.created_at===birth&&F.watchView(watch)===view&&now()>=start&&now()-start<15000&&performance.now()-mono<15000;
  const passive=[];
  for(const childId of childIds){
   if(!valid())return null;
   let sources,nativeAt;
   if(F.local(watch)){
    const base=watch.transcript_path.slice(0,-6)+'/subagents/agent-'+childId;
    const parent=readSync(watch.transcript_path,homeDir,MAX),child=readSync(base+'.jsonl',homeDir,MAX),meta=readSync(base+'.meta.json',homeDir,16384);
    passive.push(parent.current,child.current,meta.current);nativeAt=now();sources={parent:parent.receipt,child:child.receipt,meta:meta.receipt};
   }else return null; // SSH tracking was cut (2026-11-18)
   const h=sources.parent.bytes.sha256;F.need(rootHash===null||rootHash===h,'one current parent horizon');rootHash=h;
   total+=sources.child.bytes.size+sources.meta.bytes.size+(files.length?0:sources.parent.bytes.size);F.need(total<=MAX,'completion aggregate bound');
   files.push({child_id:childId,native_at_ms:nativeAt,sources});
  }
  const at=now(),live=()=>valid()&&passive.every(fn=>fn());if(!live())return null;
  const proof=Object.freeze({});completionHeld.set(proof,{task,watch,birth,files,at,current:live});return proof;
 }catch{return null;}
}
function completionCustody(proof,{task,watch}){try{const h=completionHeld.get(proof);return h&&h.task===task&&h.watch===watch&&h.birth===task.created_at&&h.current()?{files:structuredClone(h.files),acquired_at_ms:h.at,current:h.current}:null;}catch{return null;}}
module.exports.acquireCompletion=acquireCompletion;
module.exports.completionCustody=completionCustody;
