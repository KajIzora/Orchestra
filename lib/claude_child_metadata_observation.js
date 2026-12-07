'use strict';
// Inert live-observation helpers shared with the optional offline capture grader.
const crypto=require('node:crypto');
const CONTRACT='claude-plugin-child-tail-input-v1';
const hash=x=>crypto.createHash('sha256').update(x).digest('hex');
const local=w=>w?.kind==='ide_agent'&&w.provider==='claude'&&w.surface==='plugin'&&(w.source==null||w.source===''||w.source==='local')&&!w.host&&!w.remote_host&&(w.execution_mode==null||w.execution_mode===''||w.execution_mode==='local');
const WATCH=['kind','provider','surface','source','host','remote_host','execution_mode','session_id','transcript_path','projects_root','linked_at'];
const watch=w=>Object.fromEntries(WATCH.filter(k=>Object.hasOwn(w||{},k)).map(k=>[k,w[k]]));
const stamp=s=>[s.dev,s.ino,s.size,s.mode,s.uid,s.mtimeMs,s.ctimeMs].join(':');
const stat=s=>Object.fromEntries(['dev','ino','size','mode','uid','mtimeMs','ctimeMs'].map(k=>[k,Number(s[k])]));
const bytes=b=>({base64:b.toString('base64'),sha256:hash(b),size:b.length});
function owner(s){return {task_id:s.taskId,generation:s.taskGeneration,watch:watch(s.watchTracking),child_id:s.childId};}
function record(observer,s,input){if(typeof observer!=='function'||!s.task||s.host||!local(s.watchTracking))return;try{observer('retained-source-input',{task_id:s.taskId,source_kind:CONTRACT,input:{version:1,task_id:s.taskId,...input}});}catch{/* capture cannot affect serving */}}
module.exports={CONTRACT,WATCH,local,watch,stat,stamp,bytes,record,owner};
