'use strict';
// Production authority is private physical custody. Diagnostic/recording tuples
// cannot be passed back into this factory to clear a watch.
const Q=require('./claude_cli317_child_completion'),F=require('./claude_cli310_fork_metadata'),P=require('./claude_child_fork_parent_source');
const copy=v=>structuredClone(v),json=JSON.stringify;
function create(options={}){
 const {getState,isTaskCurrent,hookEventLog,getHookSnapshots}=options;
 if([getState,isTaskCurrent,getHookSnapshots].some(f=>typeof f!=='function')||typeof hookEventLog?.since!=='function')throw Error('trusted completion dependencies');
 // Hold policy v2 lets a mixed roster qualify for its sub-agents; the remaining shells/monitors then
 // hold only the ordinary stop settle from the Stop (P2) before this source may release the parent.
 const policy=options.holdPolicy,settleMs=Number.isSafeInteger(options.stopSettleMs)&&options.stopSettleMs>=0?options.stopSettleMs:15000;
 const now=options.now||Date.now,homeDir=options.homeDir||require('node:os').homedir(),owners=new WeakMap(),entries=new Set();let closed=false,serial=0;
 function selected(task,watch){try{return !closed&&F.selected(watch)&&task.watch_tracking===watch&&isTaskCurrent(task,watch)===true
  &&(getState()?.projects||[]).flatMap(p=>p.tasks||[]).filter(t=>t===task).length===1;}catch{return false;}}
 function frame(t,w){const view={...w};for(const k of ['last_seen_at','last_error','completion_hint_at','ordinary_content_optin'])delete view[k];return json([t.id,t.created_at,view]);}
 function snapshots(w){const xs=getHookSnapshots().filter(s=>s.session_id===w.session_id&&s.transcript_path===w.transcript_path&&require('./hook_host_scope').bindingAcceptsEvidence(w,s));return xs.length===1?xs[0]:null;}
 function hooks(w){const xs=hookEventLog.since('claude','').filter(h=>h.body?.session_id===w.session_id&&h.body.transcript_path===w.transcript_path&&require('./hook_host_scope').bindingAcceptsEvidence(w,h.body));if(xs.length>1024)throw Error('hook bound');return xs.map(h=>({at_ms:h.at_ms??h.hook_t_ms??h.t_ms,body:copy(h.body)}));}
 function current(e){try{return owners.get(e.task)===e&&selected(e.task,e.watch)&&frame(e.task,e.watch)===e.frame&&json(snapshots(e.watch))===e.snapshotKey&&json(hooks(e.watch))===e.hooksKey;}catch{return false;}}
 function retire(e){if(e){owners.delete(e.task);entries.delete(e);e.proof=null;}}
 function observation(e,operation,phase,detail={}){
  if(typeof options.onObservation!=='function')return true;
  // No private native body or raw hook crosses this observer, including OFF.
  const owner={task:{id:e.task.id,created_at:e.task.created_at,status:e.task.status||null},watch:Q.structuralWatch(e.watch),current_watch:e.task.watch_tracking===e.watch?'active':!e.task.watch_tracking&&e.task.completed_watch_tracking&&json(Q.structuralWatch(e.task.completed_watch_tracking))===json(Q.structuralWatch(e.watch))?'completed':null};
  try{options.onObservation({contract:Q.CONTRACT,refresh_id:e.id,operation_id:++serial,at_ms:now(),task_id:e.task.id,operation,phase,owner,...copy(detail)});return true;}catch{return false;}
 }
 function readable(e){try{return current(e)&&P.completionCustody(e.proof,{task:e.task,watch:e.watch})?.current()===true;}catch{return false;}}
 // Every sub-agent is proven done; a still-running shell/monitor holds only until the stop settle.
 function settled(e){const s=snapshots(e.watch),other=(s?.background_tasks||[]).some(x=>x.type!=='subagent');
  return !other||now()>=Date.parse(s.completion_hint_at)+settleMs;}
 async function refresh(task,watch){
  for(const e of entries)if(!selected(e.task,e.watch))retire(e);retire(owners.get(task));
  if(!selected(task,watch))return{available:false};let snapshot,hs,ids;
  try{snapshot=snapshots(watch);ids=Q.roster(snapshot,{policy});hs=hooks(watch);}catch{return{available:false};}
  const e={task,watch,id:serial+1,frame:frame(task,watch),snapshotKey:json(snapshot),hooksKey:json(hs),proof:null};
  owners.set(task,e);entries.add(e);if(entries.size>100){retire(e);return{available:false};}
  try{
   e.proof=await P.acquireCompletion({task,watch,childIds:ids,homeDir,now,current:()=>current(e),runSsh:options.runSsh});
   const custody=P.completionCustody(e.proof,{task,watch});if(!custody||!current(e))throw Error('physical custody');
   const input={watch:copy(watch),task_created_at:task.created_at,snapshot:copy(snapshot),hooks:hs,files:custody.files,acquired_at_ms:custody.acquired_at_ms};
   e.tuple=Q.qualify(input,{policy});e.input=Q.projector({policy}).input(input);
   if(!readable(e))throw Error('withdrawn');observation(e,'refresh','qualified',{input:e.input,source_tuple:e.tuple});if(!readable(e))throw Error('withdrawn');
   return{available:true};
  }catch{observation(e,'refresh','refused',{reason:'source-unqualified'});e.proof=null;return{available:false};}
 }
 function completionHint(task,watch,consumer={}){const e=owners.get(task);if(!e||e.watch!==watch)return null;const available=readable(e)&&settled(e);const hint=available?{...copy(snapshots(watch)),completion_idle:true,completion_subagent_pending:false,source_settled_at_ms:Math.max(...e.tuple.children.map(x=>x.notification_at_ms))}:null;
  observation(e,'completionHint','result',{available,...(consumer.consumer_read_at_ms!=null?{consumer_read_at_ms:consumer.consumer_read_at_ms}:{}),source_tuple:e.tuple||null});if(!readable(e))return null;return hint;}
 function complete(task,watch,commit,consumer={}){const e=owners.get(task);if(!e||e.watch!==watch||typeof commit!=='function'||commit.constructor?.name==='AsyncFunction')return false;
  const available=readable(e)&&settled(e);observation(e,'complete','check',{available,...(consumer.consumer_read_at_ms!=null?{consumer_read_at_ms:consumer.consumer_read_at_ms}:{}),source_tuple:e.tuple||null});if(!available||!readable(e))return false;
  // The physical capability is consumed once, immediately before real mutation.
  entries.delete(e);owners.delete(task);let result;
  try{result=commit();}catch{observation(e,'complete','commit-error',{commit_invoked:true,commit_succeeded:false});return false;}
  observation(e,'complete','applied',{commit_invoked:true,commit_succeeded:true,...(result?.consumer_commit_at_ms!=null?{consumer_commit_at_ms:result.consumer_commit_at_ms}:{}),task_after:{status:task.status,watch_tracking:null,completed_watch_tracking:task.completed_watch_tracking?Q.structuralWatch(task.completed_watch_tracking):null,watch_finished:task.watch_finished?{needs_input:task.watch_finished.needs_input}:null}});e.proof=null;return true;
 }
 return{refresh,completionHint,complete,revoke(task){retire(owners.get(task));},close(){closed=true;for(const e of entries)retire(e);}};
}
module.exports={create};
