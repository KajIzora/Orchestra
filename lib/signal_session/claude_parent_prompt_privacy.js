'use strict';

// Recording presentation only. A body copied from a hook/JSON file has no replay
// capability. Capabilities are minted from a complete, source-validated recording
// and never participate in native UUID admission or completion policy.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { isDeepStrictEqual: equal } = require('node:util');
const done = require('../done_detection');
const KEY = 'claude_parent_prompt_privacy';
const SCOPE = 'local-desktop299-monitor-parent-presentation';
const capabilities = new WeakMap();
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const copy = value => JSON.parse(JSON.stringify(value));
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
const projected = value => typeof value === 'string' && /^(?:id|sess|tool|agent)_[a-f0-9]{12}$/.test(value);
const token = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(value);
const local = value => value == null || value === '' || value === 'local';
const hosts = ['host','remote_host','remoteHost','hostname','source_host','remoteHostID','sourceHost','execution_host'];
const childKeys = ['agent_id','agentId','parent_tool_use_id','parentToolUseID','parentToolUseId','parent_agent_id','parent_task_id'];
const flags = ['isMeta','isCompactSummary','isApiErrorMessage','isReplay','isSidechain','owned_by_subagent','is_error','interrupted'];
const entryKeys = ['hook_index','transcript_ref','user_index','session_id','user_uuid','prompt_id','parent_uuid',
  'source_at_ms','event_t_ms','prompt_length','preview_length','full_length','watch_sha256','source_sha256','hook_sha256','receipt_sha256'];
const exact = (value, keys) => value && Object.getPrototypeOf(value) === Object.prototype
  && Reflect.ownKeys(value).every(k=>typeof k==='string') && equal(Object.keys(value).sort(), [...keys].sort())
  && Object.values(Object.getOwnPropertyDescriptors(value)).every(d => Object.hasOwn(d,'value'));
const blocks = r => Array.isArray(r.message?.content) ? r.message.content : [];
const own = (value, watch) => value && hosts.every(k => local(value[k]))
  && local(value.source) && childKeys.every(k => value[k] == null || value[k] === '')
  && flags.every(k => value[k] == null || value[k] === false)
  && [value.sessionId,value.session_id].filter(x => x != null).every(x => x === watch.session_id)
  && (!value.cwd || value.cwd === watch.cwd);

function watchView(rec) {
  const w = rec?.watch_link;
  assert(rec?.provider === 'claude' && rec.source === 'local' && w?.kind === 'ide_agent'
    && w.provider === 'claude' && w.source === 'local' && w.surface === 'desktop'
    && hosts.every(k => local(w[k])) && !w.source_kind && [undefined,null,'','local'].includes(w.execution_mode), 'local Desktop recording');
  assert(typeof w.session_id === 'string' && typeof w.transcript_path === 'string' && w.transcript_path
    && typeof w.cwd === 'string' && w.cwd && (!w.workspace_path || w.workspace_path === w.cwd)
    && Number.isFinite(Date.parse(w.linked_at)), 'recording source watch');
  return { kind:w.kind,provider:w.provider,source:w.source,surface:w.surface,session_id:w.session_id,
    transcript_path:w.transcript_path,cwd:w.cwd,linked_at:w.linked_at };
}
function rowsFor(rec, ref) {
  assert(typeof ref === 'string' && Object.hasOwn(rec.transcripts || {},ref), 'recording transcript reference');
  assert(rec.transcript_phases?.some(p=>p.transcript_ref===ref), 'physical recording source reference');
  const text = rec.transcripts[ref];
  assert(typeof text === 'string' && Buffer.byteLength(text) <= 4*1024*1024, 'bounded parent source');
  const rows = text.split('\n').filter(Boolean).map(JSON.parse);
  assert(rows.length <= 20000, 'bounded parent rows');
  return rows;
}
function sourceProof(rec, ref, userIndex, hookIndex, privacy) {
  const w = watchView(rec), rows = rowsFor(rec,ref), u = rows[userIndex], h = rec.hook_events?.[hookIndex], b = h?.body;
  const identity = privacy ? projected : uuid;
  assert(identity(w.session_id) && u?.type === 'user' && u.message?.role === 'user' && u.isSidechain === false
    && u.entrypoint === 'claude-desktop' && u.version === '2.1.299' && u.userType === 'external'
    && u.sessionId === w.session_id && u.cwd === w.cwd && own(u,w)
    && identity(u.uuid) && identity(u.promptId) && (!u.prompt_id || u.prompt_id === u.promptId) && typeof u.message.content === 'string'
    && ['sdk','typed'].includes(u.promptSource) && u.turnOrigin === 'human'
    && exact(u.origin,['kind']) && u.origin.kind === 'human', 'own native ordinary parent USER');
  assert(b?.hook_event_name === 'UserPromptSubmit' && b.session_id === w.session_id && b.cwd === w.cwd
    && b.transcript_path === w.transcript_path && own(b,w) && b.isSidechain !== true
    && b.prompt_id === u.promptId && (!b.promptId || b.promptId === b.prompt_id)
    && b.prompt === u.message.content && Number.isFinite(h.t_ms), 'exact own USER/hook bytes and identity');
  assert(rec.hook_events.filter(e => e.body?.hook_event_name === 'UserPromptSubmit'
    && e.body.session_id === w.session_id && e.body.prompt_id === u.promptId).length === 1,
  'unique own native USER/hook join');
  const at = Date.parse(u.timestamp), hookAt = Date.parse(w.linked_at)+h.t_ms;
  assert(Number.isFinite(at) && at <= hookAt && hookAt-at <= 10000, 'native USER before its hook');
  const byId = new Map();
  for (const r of rows) if (typeof r.uuid === 'string') byId.set(r.uuid,byId.has(r.uuid) ? null : r);
  assert(byId.get(u.uuid) === u, 'unique USER identity');
  const header = r => r && own(r,w) && r.sessionId === w.session_id && r.cwd === w.cwd
    && r.isSidechain === false && r.version === '2.1.299' && r.entrypoint === 'claude-desktop'
    && r.userType === 'external' && identity(r.uuid) && ['user','assistant'].includes(r.type) && r.message?.role === r.type;
  const parent = u.parentUuid == null ? null : byId.get(u.parentUuid);
  const summary = r => r && own(r,w) && r.sessionId === w.session_id && r.cwd === w.cwd
    && r.isSidechain === false && r.version === '2.1.299' && r.entrypoint === 'claude-desktop'
    && r.userType === 'external' && identity(r.uuid) && r.type === 'system' && r.subtype === 'stop_hook_summary';
  assert(u.parentUuid == null || identity(u.parentUuid) && (header(parent) || summary(parent)) && Date.parse(parent.timestamp) <= at, 'own native USER parent provenance');
  const attachment = r => r && own(r,w) && r.sessionId === w.session_id && r.cwd === w.cwd
    && r.isSidechain === false && r.version === '2.1.299' && r.entrypoint === 'claude-desktop'
    && r.userType === 'external' && identity(r.uuid) && r.type === 'attachment'
    && ['total_tokens_reminder','deferred_tools_record'].includes(r.attachment?.type);
  function chainFor(r) {
    const seen = new Set(), chain=[];
    while (r && !seen.has(r.uuid)) {
      if (r === u) return chain;
      if(r.type==='user' && typeof r.message?.content==='string')return null;
      if (!header(r) && !attachment(r)) return null;
      const parent=byId.get(r.parentUuid);
      // SDK299 can stamp an attachment 1ms before its USER while serializing
      // it afterward. Preserve clocks; the exact UUID chain and source order
      // establish ancestry, not an invented timestamp correction.
      if(!parent || rows.indexOf(parent)>=rows.indexOf(r)
        || !Number.isFinite(Date.parse(r.timestamp)))return null;
      chain.push(r);seen.add(r.uuid);r=parent;
    }
    return null;
  }
  const calls = rows.flatMap(r => blocks(r).filter(t => r.type === 'assistant' && t.type === 'tool_use'
    && t.name === 'Monitor' && chainFor(r)).map(t => ({r,t,chain:chainFor(r)})));
  const valid = calls.flatMap(({r,t,chain}) => {
    if (!(privacy ? projected(t.id) : token(t.id)) || !equal(t.caller,{type:'direct'})) return [];
    const matching = name => rec.hook_events.filter(e => e.body?.hook_event_name === name
      && e.body.tool_name === 'Monitor' && e.body.tool_use_id === t.id && e.body.session_id === w.session_id
      && e.body.prompt_id === u.promptId && (!e.body.promptId || e.body.promptId === u.promptId)
      && e.body.cwd === w.cwd && e.body.transcript_path === w.transcript_path && own(e.body,w)
      && e.body.isSidechain !== true && equal(e.body.tool_input,t.input) && e.t_ms >= h.t_ms);
    const pre = matching('PreToolUse'), post = matching('PostToolUse');
    const results = rows.filter(q => header(q) && q.parentUuid === r.uuid && q.sourceToolAssistantUUID === r.uuid
      && Number.isFinite(Date.parse(q.timestamp)) && Date.parse(q.timestamp) >= Date.parse(r.timestamp)
      && blocks(q).some(z => z.type === 'tool_result' && z.tool_use_id === t.id && [undefined,false].includes(z.is_error)));
    if (pre.length !== 1 || post.length !== 1 || results.length !== 1 || post[0].t_ms < pre[0].t_ms) return [];
    let response = post[0].body.tool_response;
    if (typeof response === 'string') { try { response=JSON.parse(response); } catch { return []; } }
    if (!exact(response,['taskId','timeoutMs','persistent']) || !token(response.taskId)
      || !Number.isFinite(response.timeoutMs) || response.timeoutMs < 0 || typeof response.persistent !== 'boolean'
      || !equal(results[0].toolUseResult,response)) return [];
    return [{call:r,result:results[0],pre:pre[0],post:post[0],chain}];
  });
  assert(valid.length === 1, 'one source-owned closed Monitor call/result/API pair');
  if (privacy) {
    assert(/^\[redacted:\d+\]$/.test(b.prompt), 'projected full source prompt');
    done.assertClaudePromptClassificationReceipt(b.claude_prompt_classification, {
      sessionId:w.session_id,eventTMs:h.t_ms,promptLength:done.promptLengthForClassification(b.prompt),kind:'user_message',
    });
  } else assert(done.classifyPrompt(b.prompt,new Map()).kind === 'user_message' && !/^\[redacted:\d+\]$/.test(b.prompt), 'raw human source');
  return {w,rows,u,h,parent,monitor:valid[0],at};
}
function sourceWitnesses(rec, hookIndex) {
  const b=rec.hook_events?.[hookIndex]?.body, found=[];
  for(const ref of Object.keys(rec.transcripts || {})) {
    let rows;try {rows=rowsFor(rec,ref);}catch{continue;}
    const indices=rows.flatMap((u,i)=>u.type==='user' && typeof u.message?.content==='string'
      && u.promptId===b?.prompt_id ? [i] : []);
    assert(indices.length <= 1,'unambiguous USER in source snapshot');
    if(indices.length)found.push({ref,rows,user_index:indices[0]});
  }
  found.sort((a,b)=>b.rows.length-a.rows.length || (a.ref<b.ref ? -1 : a.ref>b.ref ? 1 : 0));
  assert(found.length,'native USER source witness');
  const longest=found[0];
  for(const x of found)assert(x.user_index===longest.user_index
    && equal(x.rows,longest.rows.slice(0,x.rows.length)), 'append-compatible native USER source snapshots');
  return found;
}
function entry(rec, ref, userIndex, hookIndex, lengths) {
  const selected=sourceWitnesses(rec,hookIndex)[0];
  assert(selected.ref===ref && selected.user_index===userIndex,'deterministic native source witness');
  const p = sourceProof(rec,ref,userIndex,hookIndex,true), b=p.h.body;
  const value = {hook_index:hookIndex,transcript_ref:ref,user_index:userIndex,session_id:p.w.session_id,
    user_uuid:p.u.uuid,prompt_id:p.u.promptId,parent_uuid:p.u.parentUuid ?? null,source_at_ms:p.at,event_t_ms:p.h.t_ms,
    prompt_length:b.claude_prompt_classification.prompt_length,preview_length:lengths.preview_length,full_length:lengths.full_length,
    watch_sha256:hash(p.w),source_sha256:hash({user:p.u,parent:p.parent,monitor:p.monitor}),hook_sha256:hash(p.h)};
  assert(Number.isInteger(value.preview_length) && value.preview_length > 0 && value.preview_length <= 200
    && Number.isInteger(value.full_length) && value.full_length > 0 && value.full_length <= 4000
    && value.preview_length <= value.prompt_length && value.full_length <= value.prompt_length, 'bounded presentation lengths');
  return {...value,receipt_sha256:hash(value)};
}
function validate(rec) {
  const c=rec?.[KEY];
  assert(exact(c,['version','scope','entries']) && c.version === 1 && c.scope === SCOPE
    && Array.isArray(c.entries) && c.entries.length > 0 && c.entries.length <= 64, 'closed parent presentation capture');
  done.assertClaudePromptClassificationContract(rec.claude_prompt_classification_contract);
  let ordinal=0;const sessions=new Map();
  for (const h of rec.hook_events || []) if (h.body?.hook_event_name === 'UserPromptSubmit') {
    const id=h.body.session_id,n=(sessions.get(id)||0)+1;sessions.set(id,n);
    done.assertClaudePromptClassificationReceipt(h.body.claude_prompt_classification,{sessionId:id,
      eventOrdinal:++ordinal,sessionOrdinal:n,eventTMs:h.t_ms,promptLength:done.promptLengthForClassification(h.body.prompt)});
  }
  const seen=new Set();
  for (const e of c.entries) {
    assert(exact(e,entryKeys) && Number.isInteger(e.hook_index) && Number.isInteger(e.user_index)
      && !seen.has(e.hook_index), 'unique closed parent presentation entry');
    seen.add(e.hook_index);
    assert(equal(e,entry(rec,e.transcript_ref,e.user_index,e.hook_index,e)), 'parent presentation source/receipt changed');
  }
  return c;
}
function freeze(value) { if(value && typeof value === 'object') { for(const x of Object.values(value))freeze(x);Object.freeze(value); }return value; }
function createReplayHooks(rec) {
  const c=validate(rec), hooks=copy(rec.hook_events), w=watchView(rec);
  for(const e of c.entries) {
    const h=hooks[e.hook_index];
    capabilities.set(h.body,{body_sha256:hash(h.body),event_t_ms:h.t_ms,watch_sha256:hash(w),
      presentation:Object.freeze({text:`[redacted:${e.preview_length}]`,full_prompt:`[redacted:${e.full_length}]`,native_prompt_id:e.prompt_id})});
  }
  return freeze(hooks);
}
function presentationFor(body, at, tracking) {
  const cap=capabilities.get(body);
  if(!cap || cap.event_t_ms !== at || cap.body_sha256 !== hash(body))return null;
  try { if(cap.watch_sha256 !== hash(watchView({provider:'claude',source:'local',watch_link:tracking})))return null; }
  catch {return null;}
  return cap.presentation;
}
function project(rec, out) {
  delete out[KEY];
  let selected=[];
  if(Object.hasOwn(rec,KEY))selected=validate(rec).entries;
  else {
    // A projected recording cannot acquire provenance that its raw source failed.
    if(Object.hasOwn(rec,'claude_prompt_classification_contract'))return;
    try {watchView(rec);}catch{return;}
    for(const[k,h]of (rec.hook_events || []).entries()) {
        if(h.body?.hook_event_name!=='UserPromptSubmit')continue;
        try {
          const {ref,rows,user_index:i}=sourceWitnesses(rec,k)[0],u=rows[i];
          sourceProof(rec,ref,i,k,false);
          const normalized=require('../live_turn_normalizer').normalizeHookEvent('claude',h,{state:{},tracking:rec.watch_link})
            .find(e=>e.kind==='prompt' && e.prompt_origin==='human' && e.native_prompt_id===u.promptId);
          if(normalized)selected.push({transcript_ref:ref,user_index:i,hook_index:k,
            preview_length:normalized.text.length,full_length:normalized.full_prompt.length});
        }catch{/* Unsupported/contradictory raw sources earn no presentation capability. */}
    }
  }
  if(!selected.length || selected.length>64)return;
  // This known native system parent closes the preceding turn. Preserve its
  // enum only after the exact raw (or receipt-qualified) provenance was checked.
  for(const e of selected) {
    const proof=sourceProof(rec,e.transcript_ref,e.user_index,e.hook_index,Object.hasOwn(rec,KEY));
    const inputRows=proof.rows,parent=proof.parent;
    for(const witness of sourceWitnesses(rec,e.hook_index)) {
      const mapped=rowsFor(out,witness.ref);
      for(const link of proof.monitor.chain)if(link.type==='attachment') {
        const target=mapped[inputRows.indexOf(link)];
        if(!target)continue; // An earlier compatible prefix may precede this link.
        assert(target?.type==='attachment','projected source ancestry');
        target.attachment={...target.attachment,type:link.attachment.type};
      }
      if(parent?.type==='system' && parent.subtype==='stop_hook_summary') {
        const mappedUser=mapped[e.user_index];
        const mappedParent=mapped.find(r=>r.uuid===mappedUser.parentUuid);
        assert(mappedParent?.type==='system','projected native system parent');
        mappedParent.subtype='stop_hook_summary';
      }
      out.transcripts[witness.ref]=mapped.map(JSON.stringify).join('\n')+'\n';
    }
  }
  out[KEY]={version:1,scope:SCOPE,entries:selected.map(e=>entry(out,e.transcript_ref,e.user_index,e.hook_index,e))};
  out.hook_events=createReplayHooks(out);
}
module.exports={KEY,project,validate,createReplayHooks,presentationFor};

// Separate scheduled-source presentation. Ordinary Monitor proof above is unchanged.
const WAKE_KEY='claude_wakeup_presentation_privacy',WAKE_SCOPE='local-desktop299-wakeup-presentation';
const wakeEntryKeys=['transcript_ref','hook_index','user_index','terminal_index','preview_length','full_length','source_sha256','watch_sha256','hook_sha256','receipt_sha256'];
const wakeText=r=>typeof r.message?.content==='string'?r.message.content:blocks(r).filter(b=>b.type==='text').map(b=>b.text).join('\n');
function wakeupProof(rec,ref,privacy){
 const w=watchView(rec),rows=rowsFor(rec,ref),hooks=rec.hook_events||[],identity=privacy?projected:uuid;
 assert(identity(w.session_id),'Wakeup session identity');assert(Array.isArray(hooks)&&hooks.length<=2000&&(!rec.live_feed_rows||Array.isArray(rec.live_feed_rows)&&rec.live_feed_rows.length<=2000),'bounded Wakeup capture');
 const clean=v=>v&&hosts.every(k=>local(v[k]))&&local(v.source)&&childKeys.every(k=>v[k]==null||v[k]==='')
  &&['isCompactSummary','isApiErrorMessage','isReplay','isSidechain','owned_by_subagent','is_error','interrupted'].every(k=>v[k]==null||v[k]===false)
  &&[v.sessionId,v.session_id].filter(x=>x!=null).every(x=>x===w.session_id)&&(!v.cwd||v.cwd===w.cwd);
 const header=r=>clean(r)&&r.sessionId===w.session_id&&r.cwd===w.cwd&&r.version==='2.1.299'&&r.entrypoint==='claude-desktop'
  &&r.userType==='external'&&r.isSidechain===false&&['query_id','user_message_uuid'].every(k=>!Object.hasOwn(r,k))&&identity(r.uuid)&&Number.isSafeInteger(Date.parse(r.timestamp));
 const submit=hooks.map((h,i)=>({h,i})).filter(x=>x.h.body?.hook_event_name==='UserPromptSubmit');assert(submit.length===2,'one human and one native scheduled USER hook');
 const users=submit.map(({h})=>{const us=rows.filter(r=>r.type==='user'&&r.message?.role==='user'&&r.promptId===h.body.prompt_id&&typeof r.message.content==='string');assert(us.length===1,'unique Wakeup USER');return us[0];}),[human,wake]=users;
 assert(header(human)&&header(wake)&&human.uuid!==wake.uuid&&human.promptId!==wake.promptId&&identity(human.promptId)&&identity(wake.promptId),'owned distinct native Wakeup users');for(const u of users)assert(!Object.hasOwn(u,'prompt_id')||u.prompt_id===u.promptId,'native USER prompt aliases');
 assert(exact(human.origin,['kind'])&&human.origin.kind==='human'&&human.turnOrigin==='human'&&['sdk','typed'].includes(human.promptSource)&&[undefined,false].includes(human.isMeta),'original human source');
 assert(wake.isMeta===true&&wake.promptSource==='system'&&wake.turnOrigin==='scheduled'&&!Object.hasOwn(wake,'origin')&&wake.queueSkipSlashCommands===true&&wake.queueSkipAttachments===true,'original scheduled provenance, including absent origin');
 const byId=new Map();for(const r of rows)if(typeof r.uuid==='string'){assert(!byId.has(r.uuid),'unique native source UUID');byId.set(r.uuid,r);}
 const tail=rows.slice(rows.indexOf(human));for(const r of tail.filter(r=>['user','assistant','system','attachment'].includes(r.type))){assert(header(r),'current native source header');assert(r.type!=='user'&&r.type!=='assistant'||r.message?.role===r.type,'native role');if(r!==wake)assert([undefined,false].includes(r.isMeta),'no alternate meta user');}
 const ancestry=(r,root)=>{const chain=[];while(r!==root){assert(r&&header(r)&&!chain.includes(r),'owned acyclic native parent chain');assert(r.type!=='user'||typeof r.message?.content!=='string','no intervening USER query');if(r.type==='attachment')assert(['total_tokens_reminder','deferred_tools_record'].includes(r.attachment?.type),'known native attachment ancestor');if(r.type==='system')assert(r.subtype==='stop_hook_summary','known native system ancestor');const p=byId.get(r.parentUuid);assert(p&&rows.indexOf(p)<rows.indexOf(r)&&Date.parse(p.timestamp)<=Date.parse(r.timestamp),'source order/clock ancestry');chain.push(r);r=p;}return chain;};
 const humanParent=human.parentUuid==null?null:byId.get(human.parentUuid);assert(!human.parentUuid||humanParent&&header(humanParent)&&humanParent.type==='system'&&humanParent.subtype==='stop_hook_summary'&&Date.parse(humanParent.timestamp)<=Date.parse(human.timestamp),'original own human parent');
 const ownHook=(h,prompt)=>clean(h.body)&&h.body.session_id===w.session_id&&h.body.cwd===w.cwd&&h.body.transcript_path===w.transcript_path&&h.body.prompt_id===prompt&&(!h.body.promptId||h.body.promptId===prompt)&&Number.isFinite(h.t_ms);
 const at=r=>Date.parse(r.timestamp),absolute=h=>Date.parse(w.linked_at)+h.t_ms;
 for(let i=0;i<2;i++){const {h}=submit[i],u=users[i];assert(ownHook(h,u.promptId)&&h.body.prompt===wakeText(u)&&at(u)<=absolute(h)&&absolute(h)-at(u)<=10000,'exact native USER/hook bytes/identity/clock');}
 if(!privacy)assert(wakeText(wake)===wakeText(wake).replace(/\s+/g,' ').trim(),'measured normalized single-line scheduled prompt');
 if(!privacy)for(const u of users)assert(!/^\[redacted(?::|-)/.test(wakeText(u)),'raw source cannot be placeholder-derived');
 const calls=tail.flatMap(r=>blocks(r).filter(b=>b.type==='tool_use').map(b=>({r,b})));assert(calls.length===2,'only one arm and one stop');
 const closure=[];for(const[i,{r,b}]of calls.entries()){
  assert(r.type==='assistant'&&header(r)&&b.name==='ScheduleWakeup'&&(privacy?projected(b.id):token(b.id))&&equal(b.caller,{type:'direct'})&&clean(b),'owned direct ScheduleWakeup');
  assert(childKeys.every(k=>!Object.hasOwn(b,k))&&['sessionId','session_id'].every(k=>!Object.hasOwn(b,k)),'no call identity aliases');assert(['tool_use_id','toolUseId','toolUseID'].every(k=>!Object.hasOwn(b,k)||b[k]===b.id),'native call tool aliases');
  assert(i?equal(b.input,{stop:true}):exact(b.input,['delaySeconds','reason','prompt','noop'])&&b.input.delaySeconds===60&&b.input.noop===false&&typeof b.input.reason==='string'&&b.input.prompt===wakeText(wake),'closed arm/stop input');
  if(Object.hasOwn(r,'wireToolInputs'))assert(exact(r.wireToolInputs,[b.id])&&equal(r.wireToolInputs[b.id],b.input),'present exact own native wire input agrees');
  const chain=ancestry(r,users[i]);const results=tail.filter(q=>q.type==='user'&&blocks(q).some(z=>z.type==='tool_result'&&z.tool_use_id===b.id));assert(results.length===1,'unique own result');const result=results[0],z=blocks(result).find(z=>z.type==='tool_result');assert(blocks(result).length===1&&z?.tool_use_id===b.id,'single exact native tool-result block');assert(result.parentUuid===r.uuid&&result.sourceToolAssistantUUID===r.uuid&&at(result)>=at(r)&&[undefined,false].includes(z.is_error),'native result owner/success/clock');
  let value=result.toolUseResult;if(value?.data)value=value.data;assert(exact(value,i?['scheduledFor','clampedDelaySeconds','wasClamped','stopped','cancelledWakeups']:['scheduledFor','clampedDelaySeconds','wasClamped'])&&value.wasClamped===false,'closed typed native result');
  assert(i?value.scheduledFor===0&&value.clampedDelaySeconds===0&&value.stopped===true&&Number.isSafeInteger(value.cancelledWakeups)&&value.cancelledWakeups>=0&&value.cancelledWakeups<=1:Number.isSafeInteger(value.scheduledFor)&&value.scheduledFor>=at(r)+60000&&value.scheduledFor<=at(result)+120000&&value.clampedDelaySeconds===60,'finite actual arm/stop result');
  const hs=['PreToolUse','PostToolUse'].map(name=>{const m=hooks.filter(h=>h.body?.hook_event_name===name&&h.body.tool_use_id===b.id);assert(m.length===1);const h=m[0];assert(['toolUseId','toolUseID'].every(k=>!Object.hasOwn(h.body,k)||h.body[k]===b.id),'hook tool aliases');assert(ownHook(h,users[i].promptId)&&h.body.tool_name==='ScheduleWakeup'&&equal(h.body.tool_input,b.input)&&absolute(h)>=at(r)&&absolute(h)-at(r)<=10000&&!h.body.error&&!h.body.interrupted&&[undefined,false].includes(h.body.is_error),'exact native/API tool ownership/input/clock/success');if(name==='PostToolUse'){let v=h.body.tool_response;if(typeof v==='string')v=JSON.parse(v);if(v?.data)v=v.data;assert(equal(v,value),'native/API typed response');}return h;});assert(hs[1].t_ms>=hs[0].t_ms);closure.push({call:r,block:b,result,value,chain,pre:hs[0],post:hs[1]});
 }
 const [arm,stop]=closure;const wakeParent=byId.get(wake.parentUuid);assert(wakeParent?.type==='system'&&wakeParent.subtype==='stop_hook_summary','own native scheduled parent');const priorChain=ancestry(wakeParent,human);assert(priorChain.includes(arm.call)&&priorChain.includes(arm.result),'same original human→armed schedule ancestry');assert(at(wake)>at(arm.result)&&at(stop.call)>=at(wake),'native arm→wake→stop');
 const queue=tail.filter(r=>r.type==='queue-operation'&&at(r)>=at(arm.result)&&at(r)<=at(wake));assert(queue.length===2&&queue[0].operation==='enqueue'&&queue[1].operation==='dequeue'&&queue.every(r=>r.sessionId===w.session_id&&clean(r)&&['sessionId','session_id'].every(k=>!Object.hasOwn(r,k)||r[k]===w.session_id)&&(!Object.hasOwn(r,'cwd')||r.cwd===w.cwd)&&(!Object.hasOwn(r,'version')||r.version==='2.1.299')&&(!Object.hasOwn(r,'entrypoint')||r.entrypoint==='claude-desktop')&&(!Object.hasOwn(r,'userType')||r.userType==='external'))&&queue[0].content===wakeText(wake)&&at(queue[0])<=at(queue[1])&&at(queue[1])<=at(wake)&&at(wake)-at(queue[0])<=1000&&at(queue[0])>=at(arm.call)+60000&&at(queue[0])<=arm.value.scheduledFor,'original scheduler queue bytes/order/clock');
 const terminal=tail.filter(r=>r.type==='assistant').at(-1);assert(terminal&&terminal.message.stop_reason==='end_turn'&&blocks(terminal).length===1&&blocks(terminal)[0].type==='text'&&typeof wakeText(terminal)==='string'&&wakeText(terminal)&&at(terminal)>=at(stop.result),'finite native terminal');const terminalChain=ancestry(terminal,wake);assert(terminalChain.includes(stop.call)&&terminalChain.includes(stop.result),'terminal belongs to exact stopped query');
 const stops=hooks.map((h,i)=>({h,i})).filter(x=>x.h.body?.hook_event_name==='Stop');assert(stops.length===2);for(let i=0;i<2;i++)assert(ownHook(stops[i].h,users[i].promptId));const initial=stops[0].h,final=stops[1].h;assert([undefined,false].includes(final.body.stop_hook_active),'finite inactive final Stop hook');assert(initial.t_ms<submit[1].h.t_ms&&initial.body.session_crons?.length===1&&initial.body.session_crons[0].recurring===false&&initial.body.session_crons[0].prompt===wakeText(wake),'one native one-shot roster before wake');assert(absolute(final)>=at(terminal)&&absolute(final)-at(terminal)<=10000&&equal(final.body.session_crons,[])&&equal(final.body.background_tasks,[])&&final.body.last_assistant_message===wakeText(terminal),'exact native terminal/Stop alias/clock');
 for(const h of hooks.filter(h=>h.body?.hook_event_name==='MessageDisplay'&&h.body.prompt_id===wake.promptId))assert(ownHook(h,wake.promptId)&&h.body.delta===wakeText(terminal)&&absolute(h)>=at(terminal)&&absolute(h)<=absolute(final),'exact terminal MessageDisplay');
 return{w,rows,hooks,human,humanParent,wake,submit,arm,stop,queue,terminal,terminalChain,priorChain,initial,final,final_index:stops[1].i};
}
function wakeEntry(rec,ref,lengths){const p=wakeupProof(rec,ref,true),selected=sourceWitnesses(rec,p.submit[1].i)[0];assert(selected.ref===ref,'deterministic longest Wakeup witness');const v={transcript_ref:ref,hook_index:p.submit[1].i,user_index:p.rows.indexOf(p.wake),terminal_index:p.rows.indexOf(p.terminal),preview_length:lengths.preview_length,full_length:lengths.full_length,source_sha256:hash(p.rows),watch_sha256:hash(p.w),hook_sha256:hash(p.hooks)};assert(Number.isInteger(v.preview_length)&&v.preview_length>0&&v.preview_length<=200&&v.full_length===done.promptLengthForClassification(p.submit[1].h.body.prompt)&&v.full_length<=4000&&v.preview_length===Math.min(v.full_length,200),'closed scheduled presentation lengths');return{...v,receipt_sha256:hash(v)};}
function validateWakeup(rec){const c=rec?.[WAKE_KEY];assert(exact(c,['version','scope','entry'])&&c.version===1&&c.scope===WAKE_SCOPE&&exact(c.entry,wakeEntryKeys),'closed Wakeup presentation certificate');done.assertClaudePromptClassificationContract(rec.claude_prompt_classification_contract);let ordinal=0;const sessions=new Map();for(const h of rec.hook_events||[])if(h.body?.hook_event_name==='UserPromptSubmit'){const id=h.body.session_id,n=(sessions.get(id)||0)+1;sessions.set(id,n);done.assertClaudePromptClassificationReceipt(h.body.claude_prompt_classification,{sessionId:id,eventOrdinal:++ordinal,sessionOrdinal:n,eventTMs:h.t_ms,promptLength:done.promptLengthForClassification(h.body.prompt)});}assert(equal(c.entry,wakeEntry(rec,c.entry.transcript_ref,c.entry)),'Wakeup source/receipt changed');return c;}
function createWakeupReplayHooks(rec){const c=validateWakeup(rec),hooks=copy(rec.hook_events),w=watchView(rec),e=c.entry,h=hooks[e.hook_index];capabilities.set(h.body,{body_sha256:hash(h.body),event_t_ms:h.t_ms,watch_sha256:hash(w),presentation:Object.freeze({text:`[redacted:${e.preview_length}]`,full_prompt:null,native_prompt_id:h.body.prompt_id})});return freeze(hooks);}
function projectWakeup(rec,out){delete out[WAKE_KEY];let selected,p;
 if(Object.hasOwn(rec,WAKE_KEY)){selected=validateWakeup(rec).entry;p=wakeupProof(rec,selected.transcript_ref,true);}
 else{if(Object.hasOwn(rec,'claude_prompt_classification_contract'))return;try{const wakeHook=(rec.hook_events||[]).map((h,i)=>({h,i})).filter(x=>x.h.body?.hook_event_name==='UserPromptSubmit')[1]?.i;const witnesses=sourceWitnesses(rec,wakeHook);assert(witnesses.length===1,'measured singleton full Wakeup source snapshot');const witness=witnesses[0];p=wakeupProof(rec,witness.ref,false);const scratch={},events=[];for(const h of rec.hook_events)events.push(...require('../live_turn_normalizer').normalizeHookEvent('claude',h,{state:scratch,tracking:rec.watch_link}));const e=events.find(e=>e.kind==='prompt'&&e.abs_ms===p.submit[1].h.t_ms&&e.prompt_origin==='native_pending_cron_match');assert(e&&e.text);selected={transcript_ref:witness.ref,preview_length:e.text.length,full_length:wakeText(p.wake).length};}catch{return;}}
 const ref=selected.transcript_ref,mapped=rowsFor(out,ref),source=p.rows,finalText=wakeText(p.terminal),safeToken=out.hook_events[p.final_index].body.last_assistant_message;assert(typeof safeToken==='string'&&/^\[redacted-stop:\d+\]$/.test(safeToken),'existing Stop equality token');
 // Restore only the exact native ancestry enums the proof consumed.
 for(const row of [p.humanParent,...p.arm.chain,...p.terminalChain,...p.priorChain,p.wake.parentUuid&&p.rows.find(r=>r.uuid===p.wake.parentUuid)].filter(Boolean)){const z=mapped[source.indexOf(row)];if(row.type==='attachment')z.attachment={...z.attachment,type:row.attachment.type};if(row.type==='system')z.subtype=row.subtype;}
 mapped[source.indexOf(p.terminal)].message.content[0].text=safeToken;
 for(let i=0;i<p.hooks.length;i++){const h=p.hooks[i],z=out.hook_events[i];if(h.body?.prompt_id===p.wake.promptId&&h.body.hook_event_name==='MessageDisplay'&&h.body.delta===finalText)z.body.delta=safeToken;}
 for(let i=0;i<(rec.live_feed_rows||[]).length;i++){const a=rec.live_feed_rows[i],z=out.live_feed_rows?.[i];if(!z||a.row?.session_key!==p.w.session_id||a.row.provider!=='claude'||a.row.surface!=='desktop'||!(a.row.events||a.new_events)?.some(e=>e.kind==='prompt'&&e.prompt_origin==='native_pending_cron_match'&&e.text===(Object.hasOwn(rec,WAKE_KEY)?`[redacted:${selected.preview_length}]`:wakeText(p.wake).length>200?wakeText(p.wake).slice(0,199)+'…':wakeText(p.wake))))continue;if(a.row.lifecycle?.stop_text===finalText)z.row.lifecycle.stop_text=safeToken;for(const key of ['events','new_events']){const x=key==='events'?a.row?.events:a.new_events,y=key==='events'?z.row?.events:z.new_events;if(Array.isArray(x)&&Array.isArray(y))for(let j=0;j<x.length;j++)if(['note','stop'].includes(x[j]?.kind)&&x[j].text===finalText)y[j].text=safeToken;}}
 if(rec.done_needle===finalText)out.done_needle=safeToken;
 out.transcripts[ref]=mapped.map(JSON.stringify).join('\n')+'\n';out[WAKE_KEY]={version:1,scope:WAKE_SCOPE,entry:wakeEntry(out,ref,selected)};out.hook_events=createWakeupReplayHooks(out);
}
Object.assign(module.exports,{WAKE_KEY,projectWakeup,validateWakeup,createWakeupReplayHooks,wakeupProof});
