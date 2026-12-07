'use strict';
const {randomUUID,createHash}=require('node:crypto');
const {isClaudeCoworkHookTracking}=require('./claude_cowork_hook_tracker');
const content=require('./claude_cowork_hook_content.cjs');
const hash=x=>createHash('sha256').update(x).digest('hex');
const key=(task,watch,snapshot)=>JSON.stringify([String(task.id),watch.kind,watch.provider,watch.source_kind,watch.source,watch.host||'',watch.remote_host||'',watch.surface,watch.execution_mode,watch.session_id,watch.enrollment_id,watch.linked_at,snapshot.source_epoch,snapshot.native_turn_id]);
const preview=(x,n=200)=>typeof x==='string'?x.replace(/\s+/g,' ').trim().slice(0,n):'';
// Keep the native result's object/array structure: tools also return messages,
// search matches and task handles with no stdout field. No prose is inferred.
const resultText=raw=>{const x=JSON.parse(raw);return typeof x==='string'?x:x&&typeof x==='object'?raw:'';};
function createCoworkHookContentStore({getFrames,contentAllowed,ring,now=Date.now,recordingObserver}={}){
 const records=new Map(),tickets=new Map();let epoch=0,totalBytes=0;
 function revoke(id){const old=records.get(String(id));if(old){totalBytes-=old.bytes;records.delete(String(id));ring?.drop?.(String(id));}for(const[t,v]of tickets)if(v.taskId===String(id))tickets.delete(t);epoch++;}
 function frame(id){const fs=getFrames?.()||[],matches=fs.filter(f=>String(f.task.id)===String(id));if(matches.length!==1)return null;const f=matches[0],s=f.snapshot,w=f.watch;
  if(contentAllowed?.()!==true||!isClaudeCoworkHookTracking(w)||w.stream_optin!==true||!s||s.source_available!==true||s.lifecycle_available!==true||!s.source_epoch||!s.native_turn_id||s.lease_expires_at_ms<=now()||s.enrollment_id!==w.enrollment_id)return null;
  return f;
 }
 function current(id){const f=frame(id),r=records.get(String(id));if(!f||r&&(r.key!==key(f.task,f.watch,f.snapshot)||r.receiver_id!==f.snapshot.receiver_id)){revoke(id);return null;}return f;}
 const displayKey=h=>JSON.stringify([h.display_message.display_turn_id,h.display_message.message_id,h.display_message.index]);
 function displayConflict(id,r){
  // Keep a bounded tombstone for this source/query so a conflicting callback
  // cannot erase its first claim and then re-admit different bytes on retry.
  r.invalidDisplay=true;totalBytes-=r.bytes;r.bytes=0;r.events=[];r.epoch=String(++epoch);ring.drop(id);
  for(const[t,v]of tickets)if(v.taskId===id)tickets.delete(t);
 }
 function displayStatus(id,r,h){
  if(!r)return 'new';if(r.invalidDisplay)return 'conflict';
  const d=h.display_message,k=displayKey(h),old=r.displayClaims?.get(k);
  if(old)return old.delta_sha256===d.delta_sha256&&old.delta_bytes===d.delta_bytes?'duplicate':'conflict';
  // Native narration and final messages can share a display turn. A message ID
  // still owns exactly one turn/index/digest/byte claim in this source/query.
  if([...r.displayClaims?.values()||[]].some(x=>x.message_id===d.message_id))return 'conflict';
  return 'new';
 }
 function offer({receiver_id,seq,hook,manifest,result}){
  const observed=!result?.ignored||hook.event==='PreToolUse'&&result.ignored==='tool_invocation_observed'||hook.event==='PostToolUse'&&result.ignored==='tool_invocation_closed'
    ||hook.event==='MessageDisplay'&&result.ignored==='completed_message_observed'&&result.content_only===true
    ||hook.event==='Stop'&&result.held===true&&result.ignored==='stop_with_owned_monitor_work';
  if(!result?.ok||!observed||!content.validManifest(manifest)||hook.agent_id||hook.agent_type||hook.parent_tool_use_id||hook.event==='SubagentStop')return null;
  const fs=(getFrames?.()||[]).filter(f=>f.watch?.session_id===hook.native_session_id&&isClaudeCoworkHookTracking(f.watch));if(fs.length!==1)return null;
  const f=current(fs[0].task.id);if(!f||f.snapshot.receiver_id!==receiver_id||f.snapshot.source_epoch!==result.snapshot?.source_epoch||f.snapshot.native_turn_id!==result.snapshot?.native_turn_id||hook.prompt_id&&hook.prompt_id!==f.snapshot.native_turn_id)return null;
  const id=String(f.task.id),r=records.get(id);if(r?.invalidDisplay)return null;
  if(hook.event==='MessageDisplay'){
    if(!require('./claude_cowork_hook_metadata_v2.cjs').validCompletedMessage(hook.display_message)||!hook.display_message.delta_sha256)return null;
    const status=displayStatus(id,r,hook);if(status==='conflict'){displayConflict(id,r);return null;}if(status==='duplicate')return null;
    if(r?.displayClaims?.size>=32)return null;
  }
  for(const[t,v]of tickets)if(v.expires<=now())tickets.delete(t);if(tickets.size>=64)return null;
  const ticket=randomUUID();tickets.set(ticket,{taskId:String(f.task.id),key:key(f.task,f.watch,f.snapshot),receiver_id,seq,hook:structuredClone(hook),manifest:structuredClone(manifest),expires:now()+5000});return ticket;
 }
 function apply({ticket,receiver_id,seq,body}){
  const t=tickets.get(ticket);tickets.delete(ticket);if(!t||t.expires<=now()||receiver_id!==t.receiver_id||seq!==t.seq)return{ok:false,error:'content_ticket_unavailable'};
  const f=current(t.taskId);if(!f||key(f.task,f.watch,f.snapshot)!==t.key||f.snapshot.receiver_id!==t.receiver_id)return{ok:false,error:'content_binding_changed'};
  const selected=content.validateContent(body,t.hook,t.manifest);if(!selected)return{ok:false,error:'content_body_mismatch'};
  const stamp=key(f.task,f.watch,f.snapshot);let r=records.get(t.taskId);if(!r){if(records.size>=100)return{ok:false,error:'content_capacity'};ring.drop(t.taskId);r={key:stamp,epoch:String(++epoch),receiver_id,bytes:0,seen:new Set(),displayClaims:new Map(),source_epoch:f.snapshot.source_epoch,native_turn_id:f.snapshot.native_turn_id,events:[]};records.set(t.taskId,r);}
  if(r.invalidDisplay)return{ok:false,error:'content_message_conflict'};
  if(t.hook.event==='MessageDisplay'){
    const status=displayStatus(t.taskId,r,t.hook);if(status==='conflict'){displayConflict(t.taskId,r);return{ok:false,error:'content_message_conflict'};}if(status==='duplicate')return{ok:true,duplicate:true};
    if(r.displayClaims.size>=32)return{ok:false,error:'content_capacity'};
  }
  const seenKey=t.manifest.sha256+':'+t.hook.event+':'+(t.hook.tool_use_id||'')+(t.hook.event==='MessageDisplay'?':'+displayKey(t.hook):t.hook.event==='Stop'?':'+f.snapshot.native_state:'');
  if(r.seen.has(seenKey))return{ok:true,duplicate:true};
  const bodyBytes=t.manifest.bytes;if(r.bytes+bodyBytes>512000||totalBytes+bodyBytes>8*1024*1024||r.events.length>=512){revoke(t.taskId);return{ok:false,error:'content_capacity'};}
  const events=[],at=now(),h=t.hook,tag={cowork_hook_content:content.CONTRACT,native_turn_id:r.native_turn_id,source_epoch:r.source_epoch};
  if(selected.display_delta){
    let text=selected.display_delta.slice(0,6000);if(/[\uD800-\uDBFF]$/.test(text))text=text.slice(0,-1);
    const truncated=text!==selected.display_delta;
    events.push({abs_ms:at,kind:'note',text:(truncated?'[Native completed message truncated]\n':'')+text,content_phase:'native-MessageDisplay-completed',
      native_message:{source:content.CONTRACT,...h.display_message,truncated,original_bytes:Buffer.byteLength(selected.display_delta)},...tag});
    r.displayClaims.set(displayKey(h),structuredClone(h.display_message));r.lastNarration=selected.display_delta;
  }
  if(selected.prompt_text)events.push({abs_ms:at,kind:'prompt',text:preview(selected.prompt_text),full_prompt:selected.prompt_text.slice(0,4000),
    native_prompt:{source:content.CONTRACT,text:selected.prompt_text.slice(0,4000),truncated:selected.prompt_text.length>4000,
      original_bytes:Buffer.byteLength(selected.prompt_text),source_key_hash:hash(stamp)},
    prompt_origin:h.prompt_source==='user'?'human':'origin_unresolved',...tag});
  if(selected.model)events.push({abs_ms:at,kind:'meta',model:selected.model,model_source:'native-Cowork-hook-model',...tag});
  if(selected.last_assistant_message&&h.event!=='Stop'&&r.lastNarration!==selected.last_assistant_message)events.push({abs_ms:at,kind:'note',text:selected.last_assistant_message.trim().slice(0,6000),...tag});
  if(h.event==='PreToolUse'&&selected.tool_input_json)events.push({abs_ms:at,kind:'tool_start',name:h.tool_name,detail:preview(selected.tool_input_json),tool_use_id:h.tool_use_id,
    native_input:{source:content.CONTRACT,tool_use_id:h.tool_use_id,detail:selected.tool_input_json.slice(0,4000),
      truncated:selected.tool_input_json.length>4000,original_bytes:Buffer.byteLength(selected.tool_input_json)},...tag});
  if(h.event==='PostToolUse'&&(selected.tool_input_json||selected.tool_response_json)){
    const result=selected.tool_response_json?resultText(selected.tool_response_json).trim():'';
    events.push({abs_ms:at,kind:'tool_end',name:h.tool_name,detail:preview(result),tool_use_id:h.tool_use_id,
      ...(result?{native_result:{source:content.CONTRACT,tool_use_id:h.tool_use_id,detail:result.slice(0,4000),
        truncated:result.length>4000,original_bytes:Buffer.byteLength(selected.tool_response_json)}}:{}),...tag});
  }
  if(h.event==='Stop'&&selected.last_assistant_message&&(f.snapshot.native_state==='done'||r.lastNarration!==selected.last_assistant_message))events.push({abs_ms:at,kind:f.snapshot.native_state==='done'?'stop':'note',text:selected.last_assistant_message.trim().slice(0,6000),content_phase:'native-Stop-last-assistant-message',...tag});
  if(selected.last_assistant_message)r.lastNarration=selected.last_assistant_message;
  const phaseOnly=h.event==='Stop'&&selected.last_assistant_message&&r.lastNarration===selected.last_assistant_message;
  if(!events.length&&!phaseOnly)return{ok:true,unavailable:true};
  if(r.events.length+events.length>512){revoke(t.taskId);return{ok:false,error:'content_capacity'};}
  try{recordingObserver?.('cowork-hook-content-input',{contract:content.CONTRACT,task_id:t.taskId,
    watch_binding:stamp,source_epoch:r.source_epoch,native_turn_id:r.native_turn_id,receiver_id,
    sequence:seq,at_ms:at,time_semantics:'server-received-native-hook-body',native_hook_phase:h.event,
    hook:h,manifest:t.manifest,body:selected});}catch{/* Explicit private capture is observational only. */}
  if(events.length)ring.append(t.taskId,events);r.events.push(...events);r.bytes+=bodyBytes;totalBytes+=bodyBytes;r.seen.add(seenKey);return{ok:true};
 }
 function sourceConsent(id,watch){const f=current(id),r=records.get(String(id));if(!isClaudeCoworkHookTracking(watch)||watch.stream_optin!==true)return{allowed:false};if(!f||!r||f.watch!==watch&&key(f.task,watch,f.snapshot)!==r.key||!r.events.length)return{allowed:false};return{allowed:true,source_key:r.key,epoch:r.epoch};}
 function read(id,watch){const consent=sourceConsent(id,watch),r=records.get(String(id));if(!consent.allowed||!r)return null;const snap=ring.snapshot(String(id),null);return{contract:content.CONTRACT,source_key_hash:hash(r.key),source_epoch:r.source_epoch,native_turn_id:r.native_turn_id,generation_turn_id:snap.turn_id,events:snap.events.filter(e=>e.cowork_hook_content===content.CONTRACT),head_seq:snap.head_seq};}
 function generatedFeed(task,row){const w=task.watch_tracking||task.paused_watch_tracking||task.completed_watch_tracking;if(!isClaudeCoworkHookTracking(w))return row;const r=read(task.id,w);return r&&r.native_turn_id===row?.turn_id&&r.source_epoch===row?.lifecycle?.source_epoch?{...row,turn_id:r.generation_turn_id,native_turn_id:r.native_turn_id}:null;}
 return{offer,apply,read,sourceConsent,generatedFeed,revoke,refresh(){for(const id of new Set([...records.keys(),...[...tickets.values()].map(t=>t.taskId)]))current(id);},ticketCount:()=>tickets.size};
}
module.exports={createCoworkHookContentStore};
