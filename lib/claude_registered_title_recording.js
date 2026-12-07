'use strict';
// Observational registered Task-header input, not native acquisition or a source
// capability. No title is added to the HTTP row or inferred from model availability.
const {types}=require('node:util');
const CONTRACT='claude-ssh-registered-task-header-v1',FIELD='registered_task_header';
const fail=()=>{throw Error('UnsupportedClaudeRegisteredTaskHeader: closed metadata required');};
function check(v){if(!v)fail();}
function plain(o){return !!o&&typeof o==='object'&&!types.isProxy(o)&&[Object.prototype,null].includes(Object.getPrototypeOf(o))&&Reflect.ownKeys(o).every(k=>typeof k==='string'&&Object.hasOwn(Object.getOwnPropertyDescriptor(o,k),'value'));}
function own(o,k){check(plain(o));return Object.getOwnPropertyDescriptor(o,k)?.value;}
function text(v,max=4096){check(typeof v==='string'&&v.length<=max&&Buffer.from(v,'utf8').toString('utf8')===v);return v;}
function iso(v){text(v,30);check(Number.isFinite(Date.parse(v))&&new Date(Date.parse(v)).toISOString()===v);}
function validate(value,row=null){
 check(plain(value));const keys=['version','contract','task_id','task_created_at','session_id','source','host','linked_at','title','title_length','header_branch','sampling'];
 check(Reflect.ownKeys(value).every(k=>keys.includes(k)||k==='privacy')&&keys.every(k=>Object.hasOwn(value,k)));
 const v=Object.fromEntries(keys.map(k=>[k,own(value,k)]));
 check(v.version===1&&v.contract===CONTRACT&&(v.source==='ssh'&&v.header_branch==='chat_title'||v.source==='local'&&v.host==='local'&&v.header_branch==='live_chat_title'&&(require('./browser_cic').isBrowserCic({provider:'claude',surface:'cic',conversation_id:v.session_id})))&&v.sampling==='feed-publication-input');
 for(const k of ['task_id','session_id','host'])check(text(v[k],256).length>0);
 iso(v.task_created_at);iso(v.linked_at);check(Date.parse(v.task_created_at)<=Date.parse(v.linked_at));
 check(Number.isSafeInteger(v.title_length)&&v.title_length>0&&v.title_length<=4096);text(v.title);
 if(Object.hasOwn(value,'privacy')){check(own(value,'privacy')==='redacted');v.privacy='redacted';check(v.title==='[redacted:'+v.title_length+']');}
 else check(v.title.length===v.title_length&&v.title.trim()===v.title&&!/[\0\r\n]/.test(v.title));
 if(row){check(own(row,'task_id')===v.task_id&&own(row,'session_key')===v.session_id&&own(row,'watch_linked_at')===v.linked_at&&own(row,'provider')==='claude'&&own(row,'surface')===(v.source==='local'?'browser':'plugin'));if(v.source==='ssh'){const l=own(row,'lifecycle');check(own(l,'remote_host')===v.host);}}
 return Object.freeze(v);
}
function sanitize(value,callbacks){
 check(plain(callbacks)&&Reflect.ownKeys(callbacks).length===2&&typeof own(callbacks,'pseudo')==='function'&&typeof own(callbacks,'redactText')==='function');
 const pseudo=own(callbacks,'pseudo'),redactText=own(callbacks,'redactText');
 const v=validate(value),out={...v,privacy:'redacted',task_id:pseudo(v.task_id,'id'),session_id:v.source==='local'?v.session_id:pseudo(v.session_id,'sess'),host:v.source==='local'?'local':pseudo(v.host,'host'),title:redactText(v.title)};
 check(/^id_[a-f0-9]{12}$/.test(out.task_id)&&(v.source==='local'?require('./browser_cic').isBrowserCic({provider:'claude',surface:'cic',conversation_id:out.session_id}):/^sess_[a-f0-9]{12}$/.test(out.session_id))&&(v.source==='local'?out.host==='local':/^host_[a-f0-9]{12}$/.test(out.host)));return validate(out);
}
const WATCH=['kind','provider','surface','source','host','remote_host','remoteHost','source_host','conversation_id','tab_id','stream_optin','session_id','sessionId','transcript_path','workspace_path','projects_root','state_location','linked_at','title','clear_cancelled'];
function watchOf(task){return own(task,'watch_tracking')||own(task,'cursor_tracking')||own(task,'paused_watch_tracking')||(own(task,'watch_finished')?own(task,'completed_watch_tracking')||null:null)||(own(own(task,'completed_watch_tracking')||{},'clear_cancelled')?own(task,'completed_watch_tracking'):null);}
function signature(w){check(plain(w));const out=WATCH.map(k=>{const v=own(w,k);check(v==null||['string','boolean'].includes(typeof v)||k==='tab_id'&&Number.isSafeInteger(v)&&v>0);return v;});return JSON.stringify(out);}
function members(project,task,id,expected){const list=own(project,'tasks');check(Array.isArray(list)&&!types.isProxy(list)&&Object.getPrototypeOf(list)===Array.prototype&&list===expected&&list.length<=10000);let matches=0,found=false;for(let i=0;i<list.length;i++){const d=Object.getOwnPropertyDescriptor(list,String(i));check(d&&Object.hasOwn(d,'value'));if(own(d.value,'id')===id){matches++;if(d.value===task)found=true;}}return found&&matches===1;}
function snapshot(task,w){
 if(own(w,'kind')==='browser_chat'&&own(w,'provider')==='claude'&&own(w,'surface')==='cic'){
  check([undefined,'local'].includes(own(w,'source'))&&!own(w,'host')&&!own(w,'remote_host')&&own(w,'stream_optin')===true&&!own(task,'manual_title'));
  const title=text(own(task,'live_chat_title')),native=own(task,'browser_native_title');
  check(title&&plain(native)&&own(native,'text')===title&&own(native,'source')==='native-session-title'&&own(native,'binding')===JSON.stringify(['claude','cic',own(w,'conversation_id'),own(w,'tab_id'),own(w,'linked_at')||'']));
  return validate({version:1,contract:CONTRACT,task_id:own(task,'id'),task_created_at:own(task,'created_at'),session_id:own(w,'conversation_id'),source:'local',host:'local',linked_at:own(w,'linked_at'),title,title_length:title.length,header_branch:'live_chat_title',sampling:'feed-publication-input'});
 }
 // SSH tracking was cut (2026-11-18): only the local claude.ai browser header is recorded.
 fail();
}
function create(observer){
 const scopes=new WeakMap();
 return Object.freeze({begin(project,task){try{const id=own(task,'id');if(!require('./production_recording').productionRecordingMembership(observer,id))return null;const watch=watchOf(task),list=own(project,'tasks');check(members(project,task,id,list));const header=snapshot(task,watch),sig=signature(watch),token=Object.freeze({});scopes.set(token,{project,task,watch,list,header,sig});return token;}catch{return null;}},
 finish(token,row,ownerAccepted){try{const s=scopes.get(token);scopes.delete(token);check(s&&(s.header.source==='local'||ownerAccepted===true)&&require('./production_recording').productionRecordingMembership(observer,s.header.task_id));check(members(s.project,s.task,s.header.task_id,s.list)&&watchOf(s.task)===s.watch&&signature(s.watch)===s.sig);const header=snapshot(s.task,s.watch);check(JSON.stringify(header)===JSON.stringify(s.header));return validate(header,row);}catch{return null;}}});
}
module.exports={CONTRACT,FIELD,validate,sanitize,create};
