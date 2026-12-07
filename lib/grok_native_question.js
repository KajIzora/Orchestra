'use strict';
// Retained native question content, local and SSH. Native events alone own gate lifecycle.
const fs = require('node:fs');
const path = require('node:path');
const { grokToolDetailRecordWasAccepted, GROK_TURN_START_CLOCK_TOLERANCE_MS } = require('./grok_session_tracker');
const SOURCE = 'grok-native-acp-retained-parent-question';
const crypto = require('node:crypto');
const ID = /^[A-Za-z0-9_.:-]{1,200}$/;
const hash = x => crypto.createHash('sha256').update(JSON.stringify(x)).digest('hex');
// A local source has no host; an SSH source names its one valid ssh host (the watch's own).
function sourceScopeOk(scope) {
  if (!scope) return false;
  if (scope.source === 'local') return !scope.sourceHost;
  if (scope.source !== 'ssh' || typeof scope.sourceHost !== 'string' || !scope.sourceHost) return false;
  try { return require('./remote_cursor_tracker').assertValidSshHost(scope.sourceHost) === scope.sourceHost; } catch { return false; }
}
// Non-content fences survive collector batch resets. Never emit a cached body.
const questionInputFences = new WeakMap();
function normalizeQuestions(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Buffer.byteLength(JSON.stringify(input)) > 65536
    || !Array.isArray(input.questions) || input.questions.length < 1 || input.questions.length > 8
    || input.variant != null && input.variant !== 'AskUserQuestion') return null;
  const questions = [];
  for (const q of input.questions) {
    if (!q || typeof q.question !== 'string' || !q.question.trim() || q.question.length > 2000
      || !Array.isArray(q.options) || q.options.length < 2 || q.options.length > 20) return null;
    // Native schema (the session's own tool_definitions.json, Grok 1.0.62): multi_select is optional,
    // ["boolean","null"], default null, "Let the user pick more than one option (default false)".
    // 1.0.62 omits it on tool_call and sends multiSelect:null on the update, so an absent or null
    // flag is the native single-select default. Any other non-boolean, or two stated flags that
    // disagree, is still refused.
    const flags = ['multi_select','multiSelect'].filter(k => Object.hasOwn(q,k) && q[k] !== null);
    if (flags.some(k => typeof q[k] !== 'boolean') || flags.length === 2 && q.multi_select !== q.multiSelect) return null;
    const labels = new Set(), options = [];
    for (const o of q.options) {
      if (!o || typeof o.label !== 'string' || !o.label.trim() || o.label.length > 300 || labels.has(o.label)
        || o.description != null && (typeof o.description !== 'string' || o.description.length > 2000)) return null;
      labels.add(o.label); options.push({label:o.label,...(o.description != null ? {description:o.description} : {})});
    }
    questions.push({question:q.question,options,multiSelect:flags.length ? q[flags[0]] : false});
  }
  return questions;
}
function own(record, scope) {
  return [record,record?.params,record?.params?._meta,record?.params?.update,record?.params?.update?._meta].every(obj => !obj || typeof obj !== 'object'
    || ['sessionId','session_id'].every(k => !Object.hasOwn(obj,k) || obj[k] === scope.sessionId)
      && (!Object.hasOwn(obj,'source') || obj.source === scope.source)
      && ['host','remote_host'].every(k => !Object.hasOwn(obj,k) || obj[k] === (scope.sourceHost || ''))
      && !['agent_id','parent_tool_use_id','child_session_id'].some(k => obj[k]));
}
function assemble(records, acceptedState, eventRecords, scope, wasAccepted, fenceOwner = acceptedState) {
  const refuse = reason => ({payloads:[],reason});
  if (!sourceScopeOk(scope) || scope.sourceAvailable !== true || scope.contentOptin !== true
    || !ID.test(scope.sessionId || '') || !ID.test(scope.queryId || '') || !scope.sourceKey || !Number.isSafeInteger(scope.generationNumber)
    || !Number.isSafeInteger(scope.generationStartMs) || scope.generationStartMs <= 0 || typeof scope.current !== 'function'
    || scope.current() !== true || typeof wasAccepted !== 'function') return refuse('scope-not-current');
  if (acceptedState.toolSourceKey !== scope.sourceKey || acceptedState.toolSourceHost !== (scope.sourceHost || '') || acceptedState.toolPromptId !== scope.queryId
    || acceptedState.toolGenerationStartMs !== scope.generationStartMs || acceptedState.toolGenerationNumber !== scope.generationNumber)
    return refuse('accepted-source-mismatch');
  const native = (Array.isArray(eventRecords) ? eventRecords : []).filter(r => own(r,scope));
  const turn = native.filter(r => r.type === 'turn_started').at(-1);
  if (!turn || turn.session_id !== scope.sessionId || turn.session_relationship !== 'primary'
    || turn.turn_number !== scope.generationNumber || Date.parse(turn.ts) !== scope.generationStartMs) return refuse('parent-generation-unproved');
  const key = JSON.stringify([scope.source,scope.sourceHost || '',scope.sourceKey,scope.sessionId,scope.queryId,scope.generationStartMs,scope.generationNumber]);
  const sources = questionInputFences.get(fenceOwner) || new Map();
  if (!sources.has(key) && sources.size >= 64) return refuse('source-fence-budget');
  const fences = new Map([...(sources.get(key) || [])].map(([id,fence]) => [id,{...fence}]));
  const finish = result => {
    if (scope.current() !== true) return refuse('scope-changed');
    sources.set(key,fences); questionInputFences.set(fenceOwner,sources); return result;
  };
  const episode = t => {
    const starts = native.filter(r => r.type === 'tool_started' && r.tool_name === 'ask_user_question'
      && Math.abs(Date.parse(r.ts)-t.startMs) <= 2);
    const competitors = [...acceptedState.toolDetails.values()].filter(other => other.name === 'ask_user_question'
      && !other.conflict && Math.abs(other.startMs-t.startMs) <= 2);
    const ends = native.filter(r => r.type === 'tool_completed' && r.tool_name === 'ask_user_question'
      && r.tool_call_id === t.id && Date.parse(r.ts) >= t.startMs);
    if (starts.length !== 1 || competitors.length !== 1 || ends.length > 1) return null;
    // Held live (H29, lead decision 2026-10-26): an outstanding question (its one native start, no close yet, in a
    // generation that has not ended) is served from its on-disk ACP input before the answer, so the stock card can
    // show it. The native close later completes the SAME episode (same start, tool, prompt and native open).
    // A question completion naming another call after this start contradicts "still open": never held-live then.
    const foreignEnds = native.filter(r => r.type === 'tool_completed' && r.tool_name === 'ask_user_question'
      && r.tool_call_id !== t.id && Date.parse(r.ts) >= t.startMs);
    if (!ends.length) return Number.isFinite(scope.generationEndMs) || foreignEnds.length ? null
      : {open:Date.parse(starts[0].ts),close:null,outcome:null};
    const open = Date.parse(starts[0].ts), close = Date.parse(ends[0].ts);
    if (Number.isFinite(scope.generationEndMs) && close > scope.generationEndMs || !['success','error'].includes(ends[0].outcome)) return null;
    return {open,close,outcome:ends[0].outcome};
  };
  const grouped = new Map();
  for (const r of Array.isArray(records) ? records : []) {
    if (wasAccepted(acceptedState,r) !== true) continue;
    const p = r.params, u = p?.update, m = p?._meta;
    if (!own(r,scope)) return refuse('accepted-foreign-origin');
    if (r.method !== 'session/update') return refuse('unsupported-native-record');
    if (u?._meta?.['x.ai/tool']?.name !== 'ask_user_question') continue;
    const t = acceptedState.toolDetails?.get(u.toolCallId);
    if (!t || t.conflict || t.name !== 'ask_user_question' || t.sessionId !== scope.sessionId
      || Number.isFinite(acceptedState.toolUserMs) && t.startMs < acceptedState.toolUserMs
      || t.promptId !== m?.promptId || t.promptId !== scope.queryId || t.generationStartMs !== scope.generationStartMs || t.startMs > m?.agentTimestampMs
      // 1.0.62 stamps turnStartMs up to tens of ms before turn_started (same writer-order tolerance as the join).
      || m?.turnStartMs < scope.generationStartMs - GROK_TURN_START_CLOCK_TOLERANCE_MS) return refuse('accepted-tool-mismatch');
    if (u.sessionUpdate === 'tool_call_update' && u.rawInput == null) continue;
    const lifetime = episode(t);
    if (!lifetime) return refuse('ambiguous-native-episode');
    const fingerprint = JSON.stringify([t.id,t.promptId,t.startMs,lifetime.open,lifetime.close,lifetime.outcome]);
    const heldPrint = JSON.stringify([t.id,t.promptId,t.startMs,lifetime.open,null,null]);
    let fence = fences.get(t.id);
    if (fence?.poison) return finish({...refuse('prior-conflicting-native-input'),retract_existing:true});
    if (fence && fence.episode !== fingerprint) {
      // The held-live episode's own native close completes it: re-emit once with the close and outcome (same row,
      // same questions). Anything else that changed the episode still poisons it.
      if (fence.episode === heldPrint && lifetime.close != null) { fence.episode = fingerprint; fence.emitted = false; }
      else { fence.poison = true; return finish({...refuse('changed-native-episode'),retract_existing:true}); }
    }
    if (m.agentTimestampMs < lifetime.open - 2 || lifetime.close != null && m.agentTimestampMs > lifetime.close) {
      if (!fence && fences.size >= 128) return refuse('tool-fence-budget');
      fences.set(t.id,{episode:fingerprint,poison:true});
      return finish({...refuse('input-outside-native-episode'),retract_existing:true});
    }
    const questions = normalizeQuestions(u.rawInput);
    if (!questions) {
      if (!fence && fences.size >= 128) return refuse('tool-fence-budget');
      fences.set(t.id,{episode:fingerprint,poison:true});return finish({...refuse('invalid-accepted-question'),retract_existing:true});
    }
    const prior = grouped.get(t.id), value = hash(questions);
    if (fence && fence.hash !== value || prior && prior.hash !== value) {
      fence.poison = true;return finish({...refuse('conflicting-native-input'),retract_existing:true});
    }
    if (!fence) {
      if (fences.size >= 128) return refuse('tool-fence-budget');
      fence = {episode:fingerprint,hash:value,emitted:false};fences.set(t.id,fence);
    }
    if (!prior && !fence.emitted) grouped.set(t.id,{tool:t,questions,hash:value,records:[],lifetime});
    grouped.get(t.id)?.records.push(m.eventId);
  }
  const payloads = [];
  for (const item of grouped.values()) {
    const t = item.tool;
    const {open,close,outcome} = item.lifetime;
    payloads.push({session_id:scope.sessionId,source_key:scope.sourceKey,source_host:scope.sourceHost || '',generation_start_ms:scope.generationStartMs,
      generation_number:scope.generationNumber,query_id:t.promptId,tool_call_id:t.id,native_open_ms:open,native_close_ms:close,
      native_outcome:outcome,questions:item.questions,accepted_event_ids:item.records,payload_sha256:item.hash,
      scope:close == null ? 'held-live-parent-question-payload' : 'retained-completed-parent-question-payload',answers_not_observed:true});
  }
  for (const payload of payloads) fences.get(payload.tool_call_id).emitted = true;
  let retained = false;
  for (const [id,fence] of fences) if (fence.emitted && !fence.poison) {
    const t = acceptedState.toolDetails.get(id), lifetime = t && episode(t);
    if (!lifetime || fence.episode !== JSON.stringify([id,t.promptId,t.startMs,lifetime.open,lifetime.close,lifetime.outcome]))
      return refuse('retained-episode-unproved');
    retained = true;
  }
  return finish({payloads,reason:payloads.length ? '' : 'no-new-accepted-native-question',retain_existing:payloads.length === 0 && retained});
}

function assembleParentQuestion(records, acceptedState, eventRecords, scope) {
  return assemble(records, acceptedState, eventRecords, scope, grokToolDetailRecordWasAccepted);
}

function sourceKey(watch) {
  return JSON.stringify(['kind','provider','source','host','session_id','session_dir',
    'remote_host','model','linked_at','state_location','projects_root'].map(key => watch?.[key] || ''));
}

// A question body cannot survive deletion, replacement or truncation of either
// independently read channel. Appends are allowed while the lease is held.
function questionSourceStat(sessionDir) {
  try {return ['events.jsonl','updates.jsonl'].map(name=>{
    const stat=fs.statSync(path.join(sessionDir,name));
    if(!stat.isFile() || stat.size>16*1024*1024)throw Error('invalid question source');
    return {id:`${stat.dev}:${stat.ino}`,size:stat.size,mtime:stat.mtimeMs,ctime:stat.ctimeMs};
  });} catch {return null;}
}
function questionFileLease(sessionDir, expectedStats) {
  const files=['events.jsonl','updates.jsonl'].map(name=>path.join(sessionDir,name));
  const inspect=()=>files.map(file=>{
    const stat=fs.statSync(file);
    if(!stat.isFile() || stat.size>16*1024*1024)throw Error('question source exceeds verification bound');
    return {id:`${stat.dev}:${stat.ino}`,size:stat.size,mtime:stat.mtimeMs,ctime:stat.ctimeMs};
  });
  const same=(a,b)=>a.id===b.id && a.size===b.size && a.mtime===b.mtime && a.ctime===b.ctime;
  const prefixHash=(file,size)=>{
    const handle=fs.openSync(file,'r'),buffer=Buffer.alloc(size);
    try {
      let offset=0;
      while(offset<size){const n=fs.readSync(handle,buffer,offset,size-offset,offset);if(!n)throw Error('truncated question source');offset+=n;}
      return crypto.createHash('sha256').update(buffer).digest('hex');
    } finally {fs.closeSync(handle);}
  };
  try {
    let stats=inspect();
    if(expectedStats && !stats.every((stat,i)=>same(stat,expectedStats[i])))return null;
    let hashes=files.map((file,i)=>prefixHash(file,stats[i].size));
    if(!inspect().every((stat,i)=>same(stat,stats[i])))return null;
    let invalid=false;
    const lease={identity:JSON.stringify(stats.map((stat,i)=>[stat.id,hashes[i]])),stats,
      current:()=>{
        if(invalid)return false;
        try {
          const now=inspect(),nextHashes=[...hashes];
          for(let i=0;i<files.length;i++) {
            if(same(now[i],stats[i]))continue; // unchanged poll: stat-only, zero content bytes
            if(now[i].id!==stats[i].id || now[i].size<stats[i].size
              || prefixHash(files[i],stats[i].size)!==hashes[i])throw Error('qualified question prefix changed');
            nextHashes[i]=now[i].size===stats[i].size ? hashes[i] : prefixHash(files[i],now[i].size);
          }
          if(!inspect().every((stat,i)=>same(stat,now[i])))throw Error('question source changed during verification');
          stats=now;hashes=nextHashes;lease.stats=stats;return true;
        } catch {invalid=true;return false;}
      },
      matchesTexts:texts=>Array.isArray(texts) && texts.length===files.length
        && texts.every((text,i)=>typeof text==='string' && Buffer.byteLength(text)===stats[i].size
          && crypto.createHash('sha256').update(text).digest('hex')===hashes[i]),
    };
    return lease;
  } catch {return null;}
}

// Qualification is required only for a genuinely native parent question. This
// examines already acquired records; ordinary sessions read no extra content.
function hasNativeParentQuestion(records, scope) {
  if(!sourceScopeOk(scope))return false;
  let header=null;
  for(const record of records || []) {
    if(record?.type==='turn_started') {
      header=own(record,scope) && record.session_id===scope.sessionId && record.session_relationship==='primary'
        && Number.isSafeInteger(record.turn_number) ? record : null;
    } else if(header && record?.type==='tool_started' && record.tool_name==='ask_user_question'
      && own(record,scope) && Date.parse(record.ts)>=Date.parse(header.ts))return true;
  }
  return false;
}

function questionBirth(scope, open) {
  return {grok_question_source:SOURCE,grok_question_source_key:scope.sourceKey,
    grok_question_session_id:scope.sessionId,grok_question_generation_start_ms:scope.generationStartMs,
    grok_question_generation_number:scope.generationNumber,grok_question_native_open_ms:open,
    grok_question_file_identity:scope.fileIdentity};
}

// Called only at the two genuine local acquisition seams, before ring admission.
// Anonymous/manual rows already in the ring never acquire these producer tags.
function tagQuestionEvents(events, records, scope) {
  if (!sourceScopeOk(scope) || !scope.fileIdentity
    || !ID.test(scope.sessionId || '') || !scope.sourceKey) return events;
  const native=(records || []).filter(r=>own(r,scope));
  const turn=native.filter(r=>r.type==='turn_started').at(-1);
  if (!turn || turn.session_id!==scope.sessionId || turn.session_relationship!=='primary'
    || Date.parse(turn.ts)!==scope.generationStartMs || turn.turn_number!==scope.generationNumber) return events;
  return events.map(event => {
    if (event.kind!=='gate_open' || event.gate_kind!=='question' || event.agent_id || event.manual || event.source
      || !Number.isFinite(event.abs_ms) || event.abs_ms<scope.generationStartMs
      || Number.isFinite(scope.generationEndMs) && event.abs_ms>scope.generationEndMs) return event;
    const starts=native.filter(r=>r.type==='tool_started' && r.tool_name==='ask_user_question' && Date.parse(r.ts)===event.abs_ms);
    return starts.length===1 ? {...event,...questionBirth(scope,event.abs_ms)} : event;
  });
}
// The watch's own source scope: local (no host); anything else, SSH included, has none.
function watchSourceScope(watch) {
  const source = watch?.source || 'local';
  if (source === 'local') return !watch.host && !watch.remote_host ? {source:'local',sourceHost:''} : null;
  return null;
}
function tagQuestionHistory(result, eventsText, watch, lease) {
  const source = watchSourceScope(watch);
  if (!lease?.current() || !source || path.posix.basename(watch.session_dir || '')!==watch.session_id) return result;
  let records;
  try { records=eventsText.split('\n').filter(Boolean).map(JSON.parse); } catch { return result; }
  // The narrative writer uses whole seconds; its prompt can sort before the
  // millisecond native header. Use the original header, never the display t0.
  const turns=records.filter(r=>r.type==='turn_started');
  for(let i=0;i<turns.length;i++) {
    const turn=turns[i],begin=Date.parse(turn.ts),end=i+1<turns.length ? Date.parse(turns[i+1].ts) : Infinity;
    const ownRecords=records.filter(r=>Date.parse(r.ts)>=begin && Date.parse(r.ts)<end);
    for(const generation of result.generations || [])
      generation.events=tagQuestionEvents(generation.events,ownRecords,{...source,sourceKey:sourceKey(watch),
        sessionId:watch.session_id,generationStartMs:begin,generationEndMs:end-1,generationNumber:turn.turn_number,fileIdentity:lease.identity});
  }
  return result;
}

// Ingestion is immediately after the real parser invocation. Retain bounded
// original accepted objects until the independent native close arrives; the
// private admission set cannot be supplied by callers or reconstructed by ID.
function collectGrokNativeQuestion(records, acceptedState, eventRecords, state, scope) {
  const empty=reason=>({payloads:[],projections:[],reason,invalid:true});
  if (!state || scope?.current?.()!==true || scope.sourceAvailable!==true || scope.contentOptin!==true
    || !sourceScopeOk(scope)) return empty('source-unavailable');
  const nativeKey=JSON.stringify([scope.sourceKey,scope.fileIdentity,scope.sessionId,scope.generationStartMs,scope.generationNumber]);
  const key=JSON.stringify([nativeKey,scope.queryId]);
  const old=state.key===key ? state : {};
  const native=[...(state.nativeKey===nativeKey ? state.native || [] : [])], inputs=[...(old.inputs || [])], admitted=new WeakSet(inputs);
  let bytes=old.bytes || 0, poison=old.poison || false;
  for (const r of eventRecords || []) {
    if (!['turn_started','turn_ended','tool_started','tool_completed'].includes(r?.type))continue;
    if (!own(r,scope)) { poison=true;continue; }
    if (Date.parse(r.ts)<scope.generationStartMs)continue;
    if (r.type==='turn_started' || r.type==='turn_ended' || r.tool_name==='ask_user_question')native.push(r);
    if (native.length>258)poison=true;
  }
  for (const r of records || []) {
    if (!grokToolDetailRecordWasAccepted(acceptedState,r))continue;
    if (!own(r,scope)) {poison=true;continue;}
    if (r.params?.update?._meta?.['x.ai/tool']?.name!=='ask_user_question')continue;
    // Metadata-only updates carry no body and need no private retention.
    if (r.params.update.sessionUpdate==='tool_call_update' && r.params.update.rawInput==null)continue;
    const size=Buffer.byteLength(JSON.stringify(r));
    if (inputs.length>=256 || size>70*1024 || bytes+size>1024*1024) {poison=true;continue;}
    inputs.push(r);admitted.add(r);bytes+=size;
  }
  const owner={};
  if(old.fenceOwner)questionInputFences.set(owner,new Map(questionInputFences.get(old.fenceOwner) || []));
  // Before a query has been admitted, keep only native header/episode facts.
  const value=poison ? empty('contradicted-native-source') : assemble(inputs,acceptedState,native,scope,
    (_parser,r)=>admitted.has(r),owner);
  const prior=old.projections || [];
  const projections=value.payloads?.length ? value.payloads : value.retain_existing ? prior : [];
  if (scope.current()!==true)return empty('scope-changed');
  // A new accepted query gets its own bounded native facts, not another query's
  // body or poisoned fence. Defer incomplete episodes, but never cache output.
  Object.assign(state,{key,nativeKey,native:native.slice(0,258),inputs:inputs.slice(0,256),bytes,poison,fenceOwner:owner,projections});
  return {...value,projections,invalid:poison || value.retract_existing===true};
}
module.exports={SOURCE,normalizeQuestions,assembleParentQuestion,collectGrokNativeQuestion,
  questionFileLease,questionSourceStat,hasNativeParentQuestion,questionBirth,tagQuestionEvents,tagQuestionHistory,sourceKey,
  watchSourceScope};

