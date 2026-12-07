'use strict';
const crypto=require('node:crypto');
const {pendingRoute,firstNewSession}=require('./claude_web_new_session_binding');
const coworkSignals=require('../extensions/chat-watch/cowork-watch-signals');
const codeSignals=require('../extensions/chat-watch/code-watch-signals');
const designSignals=require('../extensions/chat-watch/design-watch-signals');
const SURFACES=new Set(['code','cowork','design']);
const MAX_ROWS=5000,MAX_TTL_MS=15*60*1000;
// Packets the owned tab published on the exact route before its first query existed. Held in
// memory only (never readable, never counted) and committed in arrival order on the bind, so a
// fresh send whose first observation is a worker frame still yields a gapless first turn.
const MAX_HELD=50;
const cid=value=>typeof value==='string'&&(/^[A-Za-z0-9_.:-]{1,400}$/.test(value))?value:'';
function designIdentity(obs){if(cid(obs?.conversation_id))return obs.conversation_id;const p=cid(obs?.project_id),c=cid(obs?.chat_id);return p&&c?`design:${p}:${c}`:''}
// A packet that carries no native row at all: a Design observer heartbeat/scope-open `send()`
// (`observations: []`) or an events-less Code/Cowork batch. Structural only -- it asks what the
// packet listed, never what it said. `filterBody` drops exactly these, so nothing readable is lost.
function carriesNothing(surface,body){
  const rows=surface==='design'?body?.observations:body?.events;
  return Array.isArray(rows)&&rows.length===0;
}
function canonicalPageUrl(value){try{const u=new URL(String(value||''));if(u.protocol!=='https:'||u.hostname!=='claude.ai')return '';return `${u.origin}${u.pathname}`.replace(/\/$/,'');}catch{return ''}}
// The armed log keeps a foreground Cowork child's final only when the Cowork
// cleaner pairs the typed result body with its own structural event.
function captureCoworkChildFinal(raw, event, sessionId) {
  const identity = event.cowork_agent_final_identity, payload = event.payload;
  if (identity?.kind !== 'result' || identity.handback || !identity.agent
    || event.source !== 'worker' || payload.type !== 'user' || payload.parent_tool_use_id != null
    || payload.uuid !== event.event_id || identity.event_id !== event.event_id || identity.sequence !== event.sequence_num
    || identity.stated_at !== event.created_at || identity.sdk !== payload.session_id) return null;
  const { tool, agent } = identity;
  const owners = { sdk: payload.session_id, agent, tool, event: event.event_id, conversation: sessionId, parent: null };
  if (payload.user_message_uuid) owners.query = payload.user_message_uuid;
  if (identity.aliases.some(([kind, value]) => Object.hasOwn(owners, kind) && owners[kind] !== value)) return null;
  const { cleanCoworkContentRecord } = require('./cowork_content_feed');
  const clean = cleanCoworkContentRecord(raw, event);
  const text = clean?.results?.[tool]?.child_final;
  return text ? { tool, text, source: clean.cowork_agent_final_source } : null;
}
// A Cowork child's task_progress description (a bound /chat or /cowork page's opt-in content, Cowork's child notes) is kept as
// the Cowork store keeps it: the content-free identity the record's own envelope states, with its description, both re-checked
// against that envelope (lib/cowork_browser_child_progress.js cleanCoworkBrowserChildProgress). Until 2026-11-11 the log kept
// the Code fields only, so the Cowork plan could never read a child's notes from it (lib/claude_cowork_browser_checkpoint_plan.js).
// A sanitized copy keeps no content (filterBody without the opt-in), so the description never reaches the bank.
function sdkCaptureContent(body, events, bodyOptIn, surface, coworkBodyAuthority) {
  if (!bodyOptIn || body.stream_optin !== true || body.source_available === false
    || !body.content || typeof body.content !== 'object' || Array.isArray(body.content)) return {};
  const known = new Map(events.map(e => [e.event_id, e])), content = {};
  const { cleanContentRecord } = require('./browser_code');
  const { cleanCoworkBrowserChildProgress } = require('./cowork_browser_child_progress');
  const coworkEpoch = surface === 'cowork' && typeof body.body_source_epoch === 'string'
    ? /^[A-Za-z0-9_-]{8,100}:(0|[1-9]\d{0,15})$/.exec(body.body_source_epoch) : null;
  const coworkFinals = body.body_consent === true && coworkEpoch && Number.isSafeInteger(Number(coworkEpoch[1]))
    && coworkSignals.boundPageSessionId(body.url, body.chat_binding) === body.session_id;
  // A completed child notification contributes prose only from the same owned
  // browser body read as its structural event.
  const source = coworkFinals ? coworkSignals.eventEndpoint(body.event_source) : null;
  const coworkReports = source && !source.provisional && source.session_id === body.session_id
    && source.history === (body.history === true) && Number.isSafeInteger(body.tab_id) && body.tab_id > 0
    && coworkBodyAuthority?.allowed === true && coworkBodyAuthority.epoch === body.body_source_epoch
    && coworkBodyAuthority.source_key === JSON.stringify(['claude', body.session_id, body.tab_id, body.body_source_epoch.split(':')[0]]);
  const duplicateIds = new Set();
  if (coworkReports && known.size !== events.length) {
    const seen = new Set();
    for (const event of events) {
      if (seen.has(event.event_id)) duplicateIds.add(event.event_id);
      seen.add(event.event_id);
    }
  }
  const cleanReport = coworkReports ? require('./cowork_content_feed').cleanCoworkChildTaskReport : null;
  let chars = 0;
  for (const [id, raw] of Object.entries(body.content).slice(0, 1200)) {
    const event = known.get(id); if (!event) continue;
    const progress = surface === 'cowork' && raw && typeof raw === 'object' && Object.hasOwn(raw, 'cowork_native_child_progress_source')
      ? cleanCoworkBrowserChildProgress(raw, event) : null;
    const final = coworkFinals ? captureCoworkChildFinal(raw, event, body.session_id) : null;
    const report = cleanReport && !duplicateIds.has(id) ? cleanReport(raw, event) : null;
    const clean = cleanContentRecord(raw, event, true) || (progress || final || report ? {} : null); if (!clean) continue;
    if (progress) clean.cowork_native_child_progress_source = progress;
    if (report !== null) clean.cowork_child_task_report = report;
    if (final) {
      clean.cowork_agent_final_source = final.source;
      clean.results = { ...clean.results, [final.tool]: { ...clean.results?.[final.tool], child_final: final.text } };
    }
    chars += JSON.stringify(clean).length; if (chars > 400000) return {};
    content[id] = clean;
  }
  return { stream_optin: true, ...(Object.keys(content).length ? { content } : {}) };
}
// Code metadata fence. The page's metadata (an event's stats, a completed result's list cost, an Agent result's interval,
// the child's model that Agent result's ownership fact states, the session level and the qualification's model) is kept
// only from a packet that states the page's metadata consent: a packet stating it withheld (false) keeps none of it, as
// the worker sends it (background.js stripCodeMetadata, code-watch-signals.js withoutEventMetadata); one that states
// nothing keeps none of the 0.9.22 result cost or Agent interval (code-watch-signals.js withoutResultMetadata) and its
// older stats and child model as before. The statement itself is kept on the envelope. A recorded
// envelope that states none (captured before the statement was kept) takes `metadataConsent`, the bank's
// recording-level consent (lib/claude_web_recording.js), and only while its qualification still names the model the
// worker blanks whenever it withholds the page's metadata.
function codeMetadataConsent(body,q,metadataConsent){
 if(typeof body.metadata_consent==='boolean')return body.metadata_consent;
 return metadataConsent===true&&typeof q.model==='string'&&q.model!==''?true:undefined;
}
// Cowork metadata fence (Chat Watch 0.9.65). A completed root result's session cost statement (payload.cowork_result_cost,
// cowork-watch-signals.js projectResultCost) is money: it is kept only from a /chat page bound to this session posting a
// history read that states the page's metadata consent, the only read the bound reader projects one in
// (cowork-chat-main.js) and the only one the store derives a served session cost from (lib/browser_cowork.js
// updateMetadataItems). Any other packet keeps none of it (cowork-watch-signals.js withoutResultCost): one stating the
// consent withheld or stating none, a stream packet, the session's own /cowork page, a page bound to another session. The
// bank keeps envelopes through this function (lib/claude_web_recording.js), and the protected check of a served cost
// matches it only with a statement inside this fence (lib/signal_session/claude_cowork_browser_cost_recording.js).
function coworkMetadataFenced(conversationId,body){
 return !!body&&typeof body==='object'&&body.history===true&&body.metadata_consent===true&&!coworkSignals.pageSessionId(body.url)
  &&coworkSignals.boundPageSessionId(body.url,body.chat_binding)===conversationId;
}
function filterBody(surface,conversationId,body,bodyOptIn,{metadataConsent,coworkBodyAuthority}={}){if(!body||typeof body!=='object'||Array.isArray(body))return null;
 if(surface==='cowork'){
  if(body.provider!=='claude'||body.session_id!==conversationId||!Array.isArray(body.events)||body.events.length>coworkSignals.MAX_EVENTS)return null;
  const fenced=coworkMetadataFenced(conversationId,body),url=canonicalPageUrl(body.url);
  if(!url)return null;
  const events=coworkSignals.projectEvents(body.events,{coworkNotificationReport:true}).map(e=>fenced?e:coworkSignals.withoutResultCost(e));
  return {tab_id:Number(body.tab_id),provider:'claude',session_id:conversationId,url,history:body.history===true,events,
    ...coworkSignals.packetMetadata(body),...sdkCaptureContent(body,events,bodyOptIn,'cowork',coworkBodyAuthority)};
 }
 if(surface==='code'){if(body.provider!=='claude'||body.surface!=='code'||body.session_id!==conversationId)return null;const q=body.qualification||{},endpoint=`https://claude.ai/v1/code/sessions/${q.page_session_id||''}/events`;const projected=codeSignals.projectEvents(body.url,endpoint,q,body.events),url=canonicalPageUrl(body.url);if(!projected.ok||!url)return null;const consent=codeMetadataConsent(body,q,metadataConsent);const events=consent===true?projected.events:projected.events.map(consent===false?codeSignals.withoutEventMetadata:codeSignals.withoutResultMetadata);/* U10: the session's own effort and the model it was set for, re-checked (lib/browser_code.js keeps it). */const level=body.source_available===true&&consent!==false?codeSignals.cleanLevel(body.level):null;return {tab_id:Number(body.tab_id),provider:'claude',surface:'code',session_id:conversationId,url,qualification:{surface:q.surface,session_id:q.session_id,page_session_id:q.page_session_id,environment_kind:q.environment_kind,origin:q.origin,environment_id:q.environment_id,model:consent===false?'':q.model,repository:q.repository},source_epoch:String(body.source_epoch||''),source_observed_at:String(body.source_observed_at||''),observation_sequence:String(body.observation_sequence||''),source_available:body.source_available===true,history_complete:body.history_complete===true,...(typeof body.metadata_consent==='boolean'?{metadata_consent:body.metadata_consent}:{}),events,...(level?{level}:{}),...sdkCaptureContent(body,events,bodyOptIn)};}
 const observations=(Array.isArray(body.observations)?body.observations:[]).map(designSignals.normalizeDesignObservation).filter(o=>o&&o.conversation_id===conversationId),url=canonicalPageUrl(body.url);if(!observations.length||!url)return null;
 const allowed=bodyOptIn===true&&body.stream_optin===true&&body.source_available===true;
 const content=allowed?(Array.isArray(body.content)?body.content:[]).slice(0,100).filter(f=>f?.conversation_id===conversationId).map(f=>{const o=observations.find(o=>String(o.observation_sequence)===String(f.observation_sequence));return o&&designSignals.normalizeDesignContent(f,o)}).filter(Boolean):[];
 return {tab_id:Number(body.tab_id),provider:'claude',project_id:String(body.project_id||''),url,source_epoch:String(body.source_epoch||''),source_available:body.source_available===true,source_observed_at:String(body.source_observed_at||''),observations,
 ...(typeof body.model_metadata_enabled==='boolean'?{model_metadata_enabled:body.model_metadata_enabled,model_metadata_available:body.model_metadata_available===true}:{}),stream_optin:allowed,...(content.length&&JSON.stringify(content).length<=designSignals.CONTENT_CAPS.budget?{content}:{})};}
// One arm: the exact conversation (or the owned tab's first new session) a capture retains. The log
// below holds one of these per live arm.
function createArmSlot({now=()=>Date.now(),maxRows=MAX_ROWS,getCoworkBodyConsent}={}){
  let arm=null,rows=[],held=[];
  const queryEvidence=new Map();
  function expire(){if(arm&&now()>=arm.expires_at_ms){arm=null;rows=[];held=[];queryEvidence.clear()}}
  // Keep only native turn identities and their terminal/interrupt evidence, across reads and
  // repeated history. Never evict identity proof while the arm is live: refuse at the existing
  // capture bound instead. No prose, response accumulator or SSE EOF dependency is needed.
  function checkCoworkQueries(body){
    if(body.provider!=='claude'||body.session_id!==arm.conversation_id
      ||!Array.isArray(body.events)||body.events.length>coworkSignals.MAX_EVENTS)return 'bound_source_invalid';
    const source=coworkSignals.eventEndpoint(body.event_source);
    if(body.event_source!==undefined&&(!source||source.history!==body.history
      ||!source.provisional&&source.session_id!==arm.conversation_id))return 'query_endpoint_drift';
    if(Object.hasOwn(body,'response_witness')){
      const witness=coworkSignals.cleanResponseWitness(body.response_witness);
      if(witness?.incomplete_source)return 'query_source_incomplete';
      if(!witness||witness.invalid_queries)return 'query_response_invalid';
    }
    // After bind, a read's two-query clock alone lacks the identities needed to distinguish
    // repeated history from overlap. Judge the actual rows with already observed terminals.
    for(const raw of body.events||[]){
      const p=raw?.payload;
      if(!p||!(raw.source==='client'&&p.type==='user'&&p.shouldQuery!==false
        ||p.type==='result'||p.type==='control_response'
        ||p.type==='control_request'&&p.request?.subtype==='interrupt'))continue;
      const event=coworkSignals.projectEvent(raw);
      if(!event)continue;
      delete event.stats;
      delete event.payload.message;
      // A result's session cost statement is metadata (Chat Watch 0.9.65), not query evidence: a read with it and one
      // without it state the same result.
      delete event.payload.cowork_result_cost;
      const key=JSON.stringify(event);
      if(!queryEvidence.has(key)&&queryEvidence.size>=MAX_ROWS)return 'pending_source_overflow';
      queryEvidence.set(key,event);
    }
    const witness=coworkSignals.responseWitness([...queryEvidence.values()],body);
    if(witness.invalid_queries)return 'query_response_invalid';
    const ambiguity=witness.other_query_at;
    return ambiguity!==null&&ambiguity>=arm.armed_at_ms?'first_query_missing_or_ambiguous':'';
  }
  function exactArm({surface,conversation_id,ttl_ms,body_opt_in}){
    if(!SURFACES.has(surface)||!cid(conversation_id))throw new Error('exact surface and conversation_id required');
    arm={surface,conversation_id,body_opt_in:body_opt_in===true,
      armed_at_ms:now(),expires_at_ms:now()+ttl_ms};
  }
  // One packet, already scoped to the bound identity (or to the arm's own owned tab).
  function commit(surface,conversationIds,body,atMs){
    if(arm.pending_tab_id){
      // Another tab is outside this capture. The same owned tab changing native identity is
      // not: keep the error visible to every later read/build instead of silently truncating.
      if(Number(body?.tab_id)!==arm.pending_tab_id)return false;
      if(canonicalPageUrl(body?.url)!==arm.url){arm.error='bound_conversation_or_url_drift';return false}
      // Binding is immediate and remains accountable to later native query evidence.
      if(surface==='cowork'){
        const error=checkCoworkQueries(body);
        if(error){arm.error=error;return false}
      }
      // The owned tab, still on the bound page, publishing NOTHING. Every Design scope open and
      // every five-second poll tick ends in design-watch-main.js `send()`, whose `observations`
      // default to `[]`, and an events-less Code/Cowork batch is the same shape. Such a packet
      // carries no native row: `filterBody` drops it, and the server scopes it either to the
      // tab's accumulated snapshots or -- on a freshly minted observer epoch, when
      // lib/browser_design.js rebuilds the tab -- to no conversation at all. Before this it
      // therefore hit `bound_source_invalid`, or `bound_conversation_or_url_drift` on that empty
      // list, and killed a correctly bound capture at the next tick: live 2026-09-23 00:20Z, a
      // Design capture bound `bound_exact_new_session` at +4.49 s with 17 rows and was fatal
      // ~800 ms later. A packet that states nothing is not evidence of drift. Ignore it, without
      // error and without a row, and keep judging everything that does state something.
      if(carriesNothing(surface,body))return false;
      if(!conversationIds?.includes(arm.conversation_id)){
        arm.error='bound_conversation_or_url_drift';return false;
      }
    }else if(!conversationIds?.includes(arm.conversation_id))return false;
    // The route's admission owns consent; an incoming packet can only name its revision.
    const coworkBodyAuthority = surface === 'cowork' && arm.body_opt_in
      ? getCoworkBodyConsent?.(arm.conversation_id, body?.tab_id) : null;
    const filtered=filterBody(surface,arm.conversation_id,body,arm.body_opt_in,{coworkBodyAuthority});
    if(!filtered){if(arm.pending_tab_id)arm.error='bound_source_invalid';return false}
    // A held packet keeps the clock of the moment it actually arrived, never the bind's.
    rows.push({serverTimestamp:new Date(Number.isFinite(atMs)?atMs:now()).toISOString(),surface,
      conversation_ids:[arm.conversation_id],body:filtered});
    if(rows.length>maxRows)rows.shift();return true;
  }
  return {
    arm({surface,conversation_id,pending_tab_id,pre_url,ttl_ms=MAX_TTL_MS,body_opt_in=false}={}){
      expire();if(arm)throw new Error('Claude web capture already armed');
      if(!Number.isFinite(ttl_ms)||ttl_ms<=0||ttl_ms>MAX_TTL_MS)throw new Error('invalid capture ttl');
      if(pending_tab_id!==undefined){
        if(conversation_id||!Number.isSafeInteger(pending_tab_id)||pending_tab_id<=0
          ||!pendingRoute(surface,pre_url)||body_opt_in!==false)
          throw new Error('new-session arm requires one owned tab, supported pre-send route, body off');
        arm={surface,conversation_id:'',pending_tab_id,pre_url,
          capture_id:crypto.randomUUID(),body_opt_in:false,
          armed_at_ms:now(),expires_at_ms:now()+ttl_ms};
      }else exactArm({surface,conversation_id,ttl_ms,body_opt_in});
      rows=[];held=[];queryEvidence.clear();return {...arm};
    },
    append(surface,conversationIds,body){
      expire();if(!arm||surface!==arm.surface||arm.error)return false;
      if(arm.pending_tab_id&&!arm.conversation_id){
        const candidate=firstNewSession(surface,body,arm.pending_tab_id,arm.armed_at_ms);
        if(candidate.status==='wait')return false;
        // The owned tab on the exact route, before its first query: neither a bind nor a refusal.
        // Nothing is stored or readable; the packet waits in memory for the query that binds it.
        if(candidate.status==='hold'){
          if(held.length>=MAX_HELD){arm.error='pending_source_overflow';held=[];return false}
          held.push({conversationIds,body,at:now()});return false;
        }
        if(candidate.status!=='bind'||!conversationIds?.includes(candidate.conversation_id)){
          arm.error=candidate.reason||'bound_identity_missing';held=[];return false;
        }
        arm.conversation_id=candidate.conversation_id;
        arm.url=candidate.url;
        // Held packets are pre-bind context, committed best effort: one that no longer fits the
        // bound identity (a Design observer heartbeat with nothing to store, a batch the server
        // scoped to no conversation) contributed no fact and is dropped, never made fatal.
        const earlier=held;held=[];
        for(const row of earlier){
          const before=arm.error;
          if(!commit(surface,row.conversationIds,row.body,row.at))arm.error=before;
        }
      }
      return commit(surface,conversationIds,body);
    },
    pendingStatus({capture_id}={}){
      expire();if(!arm||!arm.pending_tab_id||capture_id!==arm.capture_id)
        throw new Error('exact pending capture handle required');
      return {status:arm.error?'error':arm.conversation_id?'bound':'pending',
        error:arm.error||'',surface:arm.surface,tab_id:arm.pending_tab_id,
        conversation_id:arm.conversation_id,url:arm.url||'',row_count:rows.length};
    },
    read({surface,conversation_id}={}){
      expire();if(!arm||arm.error||!arm.conversation_id||surface!==arm.surface
        ||conversation_id!==arm.conversation_id)throw new Error('capture is not armed for exact healthy scope');
      return {arm:{...arm},envelopes:rows.map(x=>structuredClone(x))};
    },
    stop({surface,conversation_id,capture_id}={}){
      expire();if(!arm||surface!==arm.surface
        ||(arm.pending_tab_id?capture_id!==arm.capture_id
          :conversation_id!==arm.conversation_id))throw new Error('capture is not armed for exact scope');
      const count=rows.length;arm=null;rows=[];held=[];queryEvidence.clear();return {ok:true,discarded:count};
    },
    status(){expire();return arm?{armed:true,...arm,row_count:rows.length}:{armed:false,row_count:0}}
  };
}
// The two-session pair capture (lib/claude_browser_pair_assembly.js) arms one exact conversation per
// session at the same time, so the log holds up to MAX_EXACT_ARMS live arms. Each is the single-arm log
// above, unchanged: its own rows, TTL, body opt-in and refusals. A packet is offered to every live arm and
// kept only by the arm of the conversation it names; read and stop address one arm by its exact scope. A
// pending (new owned tab) arm binds its tab's first new session, so it stays the only live arm, and the
// same conversation is never armed twice. With one arm every call answers exactly as before.
const MAX_EXACT_ARMS=2;
function createClaudeWebCaptureLog({now=()=>Date.now(),maxRows=MAX_ROWS,maxExactArms=MAX_EXACT_ARMS,getCoworkBodyConsent}={}){
  let slots=[];
  const live=()=>{slots=slots.filter(slot=>slot.status().armed);return slots;};
  const scoped=(slot,surface,conversationId)=>{const s=slot.status();return s.surface===surface&&!!s.conversation_id&&s.conversation_id===conversationId;};
  return {
    arm(options={}){
      const armed=live();
      if(armed.length&&(options?.pending_tab_id!==undefined||armed.some(slot=>slot.status().pending_tab_id)
        ||armed.some(slot=>scoped(slot,options?.surface,options?.conversation_id))||armed.length>=maxExactArms))
        throw new Error('Claude web capture already armed');
      const slot=createArmSlot({now,maxRows,getCoworkBodyConsent});
      const out=slot.arm(options);
      slots.push(slot);return out;
    },
    append(surface,conversationIds,body){let kept=false;for(const slot of live())if(slot.append(surface,conversationIds,body))kept=true;return kept;},
    pendingStatus(query={}){
      const slot=live().find(slot=>slot.status().pending_tab_id);
      if(!slot)throw new Error('exact pending capture handle required');
      return slot.pendingStatus(query);
    },
    read(query={}){
      const slot=live().find(slot=>scoped(slot,query?.surface,query?.conversation_id));
      if(!slot)throw new Error('capture is not armed for exact healthy scope');
      return slot.read(query);
    },
    stop(query={}){
      const armed=live();
      const slot=armed.find(slot=>{const s=slot.status();return s.pending_tab_id?s.capture_id===query?.capture_id
        :scoped(slot,query?.surface,query?.conversation_id);});
      if(!slot)throw new Error('capture is not armed for exact scope');
      const out=slot.stop(query);slots=armed.filter(other=>other!==slot);return out;
    },
    status(){
      const armed=live();
      if(armed.length<=1)return armed.length?armed[0].status():{armed:false,row_count:0};
      const arms=armed.map(slot=>slot.status());
      return {armed:true,arms,row_count:arms.reduce((sum,s)=>sum+s.row_count,0)};
    }
  };
}
module.exports={createClaudeWebCaptureLog,filterBody,coworkMetadataFenced,canonicalPageUrl,MAX_ROWS,MAX_TTL_MS,MAX_EXACT_ARMS};
