'use strict';
const signals = require('../extensions/chat-watch/code-watch-signals');
const crypto = require('node:crypto');
const { claudeExtraUsageLimitSource } = require('./claude_extra_usage');
// Matches the native organization usage hook's staleTime; an observation is not a turn clock.
const STALE_MS = 300000, MAX_SCOPES = 100;
// The same reply's extra usage (displayed items extra_usage, financial_amounts), served as the Claude CLI route serves
// its own usage reply's (lib/claude_extra_usage.js claudeExtraUsageFromCache): the enabled extra usage's spent credits
// in native minor units, and the stated monthly spend limit only where the reply's spend tuple agrees with them.
// A disabled or absent extra usage (skip_spend replies state none) serves nothing. Never a balance or a credit grant.
function codeExtraUsage(money, at, org) {
  const extra = money?.extra_usage;
  if (!extra || extra.is_enabled !== true || !Number.isSafeInteger(extra.used_credits) || extra.used_credits < 0
    || !Number.isSafeInteger(extra.decimal_places) || extra.decimal_places < 0 || extra.decimal_places > 4
    || typeof extra.currency !== 'string' || !/^[A-Z]{3}$/.test(extra.currency) || !Number.isFinite(at)) return null;
  const limit = claudeExtraUsageLimitSource(money);
  return { used_minor: extra.used_credits, decimal_places: extra.decimal_places, currency: extra.currency,
    ...(limit ? { limit_minor: limit.limit.amount_minor } : {}),
    source: signals.CODE_USAGE_SOURCE, observed_at: new Date(at).toISOString(), expires_at: new Date(at + STALE_MS).toISOString(),
    quota_scope: signals.CODE_USAGE_SCOPE, execution_account_verified: false,
    generation_sha256: crypto.createHash('sha256').update(JSON.stringify([org, at, money])).digest('hex') };
}
function createBrowserCodeUsageStore({ now = Date.now, getSnapshot, getConsent } = {}) {
  const scopes = new Map(), fences = new Map();
  const key = (cid, tab) => JSON.stringify([cid, tab]);
  const owner = p => JSON.stringify([p.source_epoch, p.metadata_source_epoch]);
  const epoch = value => { const m=/^([A-Za-z0-9_-]{8,100}):(0|[1-9]\d{0,15})$/.exec(value||'');return m?{document:m[1],revision:BigInt(m[2])}:null; };
  // Preflight is read-only. The receiver must call it before registering consent:
  // an unowned withdrawal cannot move the authoritative document or clear a successor.
  function prepare(raw) {
    const p=signals.normalizeCodeUsage(raw,{requireTab:true});
    if(!p)return {ok:false,error:'Exact native Code organization usage required'};
    const s=getSnapshot?.(p.session_id,p.tab_id),e=epoch(p.metadata_source_epoch),native=epoch(s?.metadata_source_epoch);
    if(!s || s.provider!=='claude' || s.surface!=='code' || s.conversation_id!==p.session_id || s.tab_id!==p.tab_id
      || s.url!==p.url || s.source_epoch!==p.source_epoch || s.host || s.remote_host || s.source==='ssh'
      || !native || e.document!==native.document)return {ok:false,error:'Current native Code document/source required'};
    const old=scopes.get(key(p.session_id,p.tab_id)),consent=getConsent?.('claude',p.session_id,p.tab_id),current=epoch(consent?.epoch);
    const oldEpoch=epoch(old?.metadataEpoch),at=Date.parse(p.source_observed_at);
    if(p.event_kind==='metadata_revoked'){
      const alreadyOff=e.revision===native.revision && s.metadata_consent===false
        || current?.document===e.document && e.revision===current.revision && consent.allowed===false;
      if(at>now()+2000 || now()-at>STALE_MS || e.revision<native.revision
        || current && (current.document!==e.document || e.revision<current.revision)
        || old && (old.sourceEpoch!==p.source_epoch || oldEpoch.document!==e.document)
        || !alreadyOff && (e.revision<=native.revision || current && e.revision<=current.revision
          || oldEpoch && e.revision<=oldEpoch.revision))return {ok:false,error:'Unowned Code document metadata withdrawal'};
      return {ok:true,packet:p};
    }
    const seq=BigInt(p.request_sequence);
    if(p.metadata_consent===false){
      if(!old || old.sourceEpoch!==p.source_epoch || old.url!==p.url || oldEpoch.document!==e.document
        || p.event_kind!=='source_loss' || p.source_available || e.revision<native.revision
        || e.revision<=oldEpoch.revision && s.metadata_consent!==false
        || current && (current.document!==e.document || e.revision<current.revision)
        || p.request_observer_id!==old.requestId || seq!==old.seq || p.organization_id!==old.org
        || p.request_started_at_ms!==old.started || at<old.at || at>now()+2000)
        return {ok:false,error:'Unowned Code metadata withdrawal'};
      return {ok:true,packet:p};
    }
    if(s.source_available!==true || s.metadata_consent!==true || p.metadata_source_epoch!==s.metadata_source_epoch
      || current?.document===e.document && e.revision<current.revision
      || old?.sourceEpoch===p.source_epoch && current && current.document!==e.document)
      return {ok:false,error:'Current Code metadata revision required'};
    if(old?.sourceEpoch===p.source_epoch){
      if(p.organization_id!==old.org || seq<old.seq || seq===old.seq && (p.request_observer_id!==old.requestId || p.request_started_at_ms!==old.started)
        || old.metadataEpoch!==p.metadata_source_epoch && (seq<=old.seq || p.request_observer_id===old.requestId))
        return {ok:false,error:'Unowned or older native organization request'};
    }
    return {ok:true,packet:p};
  }
  function authority(p) {
    const s = getSnapshot?.(p.session_id, p.tab_id), consent=getConsent?.('claude',p.session_id,p.tab_id);
    if (typeof getConsent==='function' && (consent?.allowed!==true || consent.epoch!==p.metadata_source_epoch))return false;
    return s?.provider === 'claude' && s.surface === 'code' && s.conversation_id === p.session_id
      && s.tab_id === p.tab_id && s.url === p.url && s.source_available === true
      && s.source_epoch === p.source_epoch && s.metadata_consent === true
      && s.metadata_source_epoch === p.metadata_source_epoch && !s.host && !s.remote_host && s.source !== 'ssh';
  }
  function clear(cid, tab) {
    const old = scopes.get(key(cid, tab)); if (old) { old.limits = []; old.money = null; }
  }
  function ingest(raw) {
    const admitted=prepare(raw);if(!admitted.ok)return admitted;
    const p=admitted.packet;
    const id = key(p.session_id, p.tab_id), old = scopes.get(id), own = owner(p);
    if (p.metadata_consent===false) {clear(p.session_id,p.tab_id);return {ok:true,revoked:true};}
    if (!authority(p)) { if (old && old.owner === own) clear(p.session_id, p.tab_id); return { ok: false, error: 'Current Code metadata authority required' }; }
    const at = Date.parse(p.source_observed_at), clock = now(), seq = BigInt(p.request_sequence);
    if (at > clock + 2000 || clock - at > STALE_MS || p.request_started_at_ms > at || clock - p.request_started_at_ms > STALE_MS)
      return { ok: false, error: 'Stale native organization usage observation' };
    const fence = fences.get(id);
    if (fence?.owner === own && seq <= fence.seq) return { ok: false, error: 'Retired native organization request' };
    if (old && old.owner === own) {
      if (p.organization_id!==old.org)return {ok:false,error:'Foreign native organization under current Code source'};
      if (p.event_kind==='source_loss' && seq===old.seq && p.request_observer_id===old.requestId && at>=old.at){clear(p.session_id,p.tab_id);old.completed=true;return {ok:true,revoked:true};}
      if (seq < old.seq || seq === old.seq && (p.request_observer_id !== old.requestId || p.organization_id !== old.org || p.request_started_at_ms !== old.started))
        return { ok: false, error: 'Older or conflicting native organization request' };
      if (seq === old.seq && (at < old.at || old.completed)) {
        if (old.fingerprint === JSON.stringify(p)) return { ok: true, duplicate: true };
        return { ok: false, error: 'Completed or older native organization request' };
      }
      if (seq > old.seq && p.request_started_at_ms < old.started) return { ok: false, error: 'Reordered native request clock' };
    }
    const row = { cid:p.session_id,tab:p.tab_id,url:p.url,owner:own,sourceEpoch:p.source_epoch,metadataEpoch:p.metadata_source_epoch,
      requestId:p.request_observer_id,seq,org:p.organization_id,started:p.request_started_at_ms,at,
      completed:p.event_kind !== 'request_start',fingerprint:JSON.stringify(p),limits:p.metadata_consent && p.source_available && p.event_kind==='usage_response' ? p.limits : [],
      money:p.metadata_consent && p.source_available && p.event_kind==='usage_response' && p.usage_money ? p.usage_money : null };
    scopes.delete(id); scopes.set(id, row);
    while (scopes.size > MAX_SCOPES) { const first=scopes.keys().next().value, dropped=scopes.get(first); fences.set(first,{owner:dropped.owner,seq:dropped.seq}); scopes.delete(first); }
    while (fences.size > MAX_SCOPES * 2) fences.delete(fences.keys().next().value);
    return { ok:true,accepted:row.limits.length };
  }
  function read(cid, tab, watch) {
    const row = scopes.get(key(cid, tab)); if (!row) return null;
    if (!authority({session_id:cid,tab_id:tab,url:row.url,source_epoch:row.sourceEpoch,metadata_source_epoch:row.metadataEpoch})
      || now() - row.at > STALE_MS) { clear(cid,tab); return null; }
    if (!watch || watch.provider !== 'claude' || watch.surface !== 'code' || watch.conversation_id !== cid
      || watch.tab_id !== tab || watch.url !== row.url || watch.source === 'ssh' || watch.host || watch.remote_host || !row.limits.length) return null;
    const accountKey=crypto.createHash('sha256').update(row.org).digest('hex'),extra=codeExtraUsage(row.money,row.at,accountKey);
    return {limits:row.limits.map(l=>({...l,account_key:accountKey,observed_at:new Date(row.at).toISOString()})),
      ...(extra?{extra_usage:extra}:{}),
      source:signals.CODE_USAGE_SOURCE,stated_at:new Date(row.at).toISOString(),metadata_source_epoch:row.metadataEpoch,source_epoch:row.sourceEpoch};
  }
  function removeTab(tab) { for (const [id,row] of scopes) if(row.tab===tab){fences.set(id,{owner:row.owner,seq:row.seq});scopes.delete(id);} }
  return { prepare,ingest,read,clear,removeTab };
}
module.exports={createBrowserCodeUsageStore,codeExtraUsage,STALE_MS};
