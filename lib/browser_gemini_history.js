'use strict';
const signals = require('../extensions/chat-watch/gemini-history-signals');
const MAX_SCOPES = 100, STALE_MS = 75000;

/** Retained native content only; callers must establish lifecycle independently. */
function createBrowserGeminiHistoryStore({ now = Date.now, getConsent, getCurrentQuery } = {}) {
  const scopes = new Map();
  const key = (cid, tab) => JSON.stringify([cid, tab]);
  const sameRequest = (scope, p) => scope.sourceEpoch === p.source_epoch && scope.epoch === p.body_source_epoch
    && scope.requestId === p.request_id && scope.ordinal === p.request_sequence && scope.startedAt === p.request_started_at
    && scope.generation === p.generation_sequence;
  function clear(cid, tab) { const scope = scopes.get(key(cid, tab)); if (scope) { scope.content = null; scope.completedFingerprint = ''; scope.retired = true; } }
  function consentFor(cid,tab) { try { return getConsent?.('gemini',cid,tab); } catch (_) { return null; } }
  function current(scope) {
    const consent = consentFor(scope.cid, scope.tab);
    if (consent?.allowed !== true || consent.epoch !== scope.epoch || consent.source_key !== scope.sourceKey) return false;
    const clock=now(), historyAge=clock-scope.lastSeen;
    const admissionCurrent=Number.isFinite(historyAge)&&historyAge>=0&&historyAge<=STALE_MS;
    if (typeof getCurrentQuery === 'function') {
      let query; try { query=getCurrentQuery(scope.cid,scope.tab); } catch (_) { return false; }
      if (!query || query.source_available === false || query.generating === true
        || !/^r_[0-9a-f]{16}$/.test(query.native_query_id || '') || query.native_query_id !== scope.content?.native_query_id
        || query.native_response_id !== undefined && (!/^rc_[0-9a-f]{16}$/.test(query.native_response_id || '')
          || query.native_response_id !== scope.content?.native_response_id)) return false;
      // Content is immutable, but the independent document/query authority is not.
      // Only an accepted DOM-pair receipt may extend the original admission lease;
      // generic stream/snapshot clocks must never refresh these dedicated fields.
      const leaseFields=['dom_query_observed_at_ms','dom_query_body_epoch','dom_query_source_key'];
      const explicitLease=leaseFields.some(field=>Object.hasOwn(query,field));
      const leaseAge=clock-query.dom_query_observed_at_ms;
      const leaseCurrent=typeof query.dom_query_observed_at_ms==='number'&&Number.isFinite(leaseAge)
        &&leaseAge>=0&&leaseAge<=STALE_MS&&query.generating===false&&query.failure_signal!==true
        &&query.native_response_id===scope.content?.native_response_id
        &&query.dom_query_body_epoch===scope.epoch&&query.dom_query_source_key===scope.sourceKey;
      if(explicitLease&&!leaseCurrent||!admissionCurrent&&!leaseCurrent)return false;
    } else if(!admissionCurrent) {
      return false;
    }
    return true;
  }
  function ingest(raw) {
    const p = signals.normalizePacket(raw, { requireTab: true });
    if (!p) return { ok: false, error: 'Exact native Gemini history packet required' };
    const id = key(p.conversation_id, p.tab_id), old = scopes.get(id);
    if (p.event_kind === 'source_loss') {
      if (!old || !sameRequest(old, p)) return { ok: false, error: 'Foreign Gemini history withdrawal' };
      clear(p.conversation_id, p.tab_id); return { ok: true, revoked: true };
    }
    const consent = consentFor(p.conversation_id, p.tab_id);
    if (consent?.allowed !== true || consent.epoch !== p.body_source_epoch || !consent.source_key)
      return { ok: false, error: 'Current exact Gemini body authority required' };
    const clock = now();
    if (p.t > clock || clock - p.t > STALE_MS || clock - p.request_started_at > STALE_MS)
      return { ok: false, error: 'Stale Gemini history observer' };
    if (p.event_kind === 'request_start') {
      if (old && sameRequest(old,p) && !old.retired && old.startFingerprint === JSON.stringify(p))
        return { ok:true,duplicate:true };
      if (old && old.epoch === p.body_source_epoch && (old.sourceEpoch !== p.source_epoch
        || p.request_sequence <= old.ordinal || p.generation_sequence < old.generation || p.request_started_at < old.startedAt))
        return { ok: false, error: 'Older or conflicting Gemini history request' };
      scopes.delete(id); scopes.set(id, { cid:p.conversation_id,tab:p.tab_id,url:p.url,epoch:p.body_source_epoch,sourceKey:consent.source_key,
        sourceEpoch:p.source_epoch,requestId:p.request_id,ordinal:p.request_sequence,generation:p.generation_sequence,
        startedAt:p.request_started_at,lastSeen:p.t,content:null,retired:false,startFingerprint:JSON.stringify(p) });
      while (scopes.size > MAX_SCOPES) scopes.delete(scopes.keys().next().value);
      return { ok: true, accepted: 0 };
    }
    if (!old || !sameRequest(old, p) || old.retired || p.t < old.lastSeen)
      return { ok: false, error: 'Exact admitted Gemini history request required' };
    const content = { native_query_id:p.native_query_id,native_response_id:p.native_response_id,prompt:p.prompt,text:p.text,
      content_format:p.content_format,entry_count:p.entry_count,history_only:true,lifecycle_available:false,
      ...(p.native_question ? { native_question: p.native_question } : {}) };
    const fingerprint=JSON.stringify(p);
    if (old.completedFingerprint && old.completedFingerprint !== fingerprint) {
      clear(p.conversation_id, p.tab_id); return { ok: false, error: 'Conflicting Gemini history body' };
    }
    old.content = content; old.lastSeen = p.t;old.completedFingerprint=fingerprint;
    if (!current(old)) { clear(p.conversation_id,p.tab_id); return { ok:false,error:'Foreign or newer Gemini native query' }; }
    return { ok:true,accepted:1 };
  }
  function read(cid, tab, watch = null) {
    const scope = scopes.get(key(cid,tab)); if (!scope || scope.retired || !scope.content) return null;
    if (watch && (watch.provider !== 'gemini' || watch.surface && watch.surface !== 'chat'
      || watch.conversation_id !== cid || watch.tab_id !== tab || signals.pageId(watch.url) !== cid
      || watch.source === 'ssh' || watch.host || watch.remote_host)) return null;
    if (!current(scope)) { clear(cid,tab); return null; }
    let final=false;
    try {const q=getCurrentQuery?.(cid,tab);final=q?.generating===false&&q.failure_signal!==true
      &&q.gemini_completion_query_id===scope.content.native_query_id&&q.gemini_completion_response_id===scope.content.native_response_id;}catch(_){}
    return { ...scope.content,native_final_qualified:final,provider:'gemini',surface:'chat',source:signals.SOURCE,conversation_id:cid,tab_id:tab,url:scope.url,
      body_source_epoch:scope.epoch,body_source_key:scope.sourceKey,source_epoch:scope.sourceEpoch,
      request_id:scope.requestId,request_sequence:scope.ordinal,generation_sequence:scope.generation,
      request_started_at:scope.startedAt,
      observed_at:new Date(scope.lastSeen).toISOString() };
  }
  function removeTab(tab) { for (const [id,scope] of scopes) if (scope.tab === tab) scopes.delete(id); }
  return { ingest, read, clear, removeTab };
}
module.exports = { createBrowserGeminiHistoryStore, SOURCE:signals.SOURCE, STALE_MS };
