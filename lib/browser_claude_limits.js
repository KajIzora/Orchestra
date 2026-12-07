'use strict';
const signals = require('../extensions/chat-watch/claude-browser-tool-signals');
const SOURCE = signals.LIMIT_SOURCE, MAX_SCOPES = 100, STALE_MS = 75000;
function createBrowserClaudeLimitsStore({ now = Date.now, getConsent } = {}) {
  const scopes = new Map(), fences = new Map();
  const key = (cid, tab) => JSON.stringify([cid, tab]);
  const request = packet => JSON.stringify([packet.source_epoch, packet.request_id, packet.request_started_at]);
  function clear(cid, tabId, { retire = true } = {}) {
    const scope = scopes.get(key(cid, tabId));
    if (scope) { scope.limits = []; scope.available = false; scope.fingerprint = ''; if (retire) scope.retired = true; }
  }
  function ingest(raw) {
    const p = signals.normalizeLimitPacket(raw, { requireTab: true });
    if (!p) return { ok: false, error: 'Exact native Claude browser quota packet required' };
    const id = key(p.conversation_id, p.tab_id), old = scopes.get(id);
    if (!p.metadata_consent || !p.source_available || p.event_kind === 'source_loss') {
      if (old && old.request === request(p) && old.metadataEpoch === p.metadata_source_epoch) clear(p.conversation_id, p.tab_id);
      return { ok: true, revoked: true };
    }
    const consent = getConsent?.('claude', p.conversation_id, p.tab_id);
    if (consent?.allowed !== true || consent.epoch !== p.metadata_source_epoch || !consent.source_key)
      return { ok: false, error: 'Current exact Claude metadata source required' };
    const clock = now();
    if (p.t > clock + 2000 || clock - p.t > STALE_MS) return { ok: false, error: 'Stale native quota source' };
    if(old && old.request === request(p) && old.retired) return { ok: false, error: 'Retired native quota request' };
    let scope = old;
    if (!scope || scope.request !== request(p) || scope.metadataEpoch !== consent.epoch) {
      if (p.event_kind !== 'request_start' || old && p.request_started_at <= old.startedAt
        || p.request_started_at <= (fences.get(id) || 0) || clock - p.request_started_at > STALE_MS)
        return { ok: false, error: 'Fresh exact native quota request boundary required' };
      scope = { cid: p.conversation_id, tabId: p.tab_id, request: request(p), startedAt: p.request_started_at,
        sourceEpoch: p.source_epoch, requestId: p.request_id, metadataEpoch: consent.epoch, sourceKey: consent.source_key,
        sequence: 0n, messageId: p.message_id, lastSeen: p.t, limits: [], available: true, fingerprint: '' };
    }
    const sequence = BigInt(p.sequence), fingerprint = JSON.stringify(p);
    if (p.t < scope.lastSeen || sequence < scope.sequence) return { ok: false, error: 'Older quota source' };
    if (sequence === scope.sequence) {
      if (scope.fingerprint === fingerprint) return { ok: true, duplicate: true };
      clear(p.conversation_id, p.tab_id); return { ok: false, error: 'Conflicting native quota packet' };
    }
    if (sequence !== scope.sequence + 1n) { clear(p.conversation_id, p.tab_id); return { ok: false, error: 'Missing native quota packet' }; }
    if (p.event_kind === 'request_start' || p.event_kind === 'message_start') { scope.messageId = p.message_id; scope.limits = []; }
    else if (scope.messageId !== p.message_id) return { ok: false, error: 'Foreign native quota message' };
    else scope.limits = p.limits;
    scope.sequence = sequence; scope.fingerprint = fingerprint; scope.lastSeen = p.t; scope.available = true;
    scopes.delete(id); scopes.set(id, scope);
    while (scopes.size > MAX_SCOPES) { const oldest = scopes.keys().next().value; fences.set(oldest, scopes.get(oldest).startedAt); scopes.delete(oldest); }
    while (fences.size > MAX_SCOPES * 2) fences.delete(fences.keys().next().value);
    return { ok: true, accepted: scope.limits.length };
  }
  function read(cid, tabId, watch = null) {
    const scope = scopes.get(key(cid, tabId)); if (!scope) return null;
    const consent = getConsent?.('claude', cid, tabId);
    if (consent?.allowed !== true || consent.epoch !== scope.metadataEpoch || consent.source_key !== scope.sourceKey
      ) { clear(cid, tabId); return null; }
    if(!scope.available)return null;
    if(now() - scope.lastSeen > STALE_MS) { clear(cid, tabId, {retire:false}); return null; }
    if (watch && (signals.pageId(watch.url)!==cid || watch.source === 'ssh' || watch.host || watch.remote_host || watch.conversation_id !== cid || watch.tab_id !== tabId
      || watch.claude_tool_request_id && watch.claude_tool_request_id !== scope.requestId
      || watch.claude_tool_source_epoch && watch.claude_tool_source_epoch !== scope.sourceEpoch)) return null;
    return scope.limits.length ? { limits: structuredClone(scope.limits), source: SOURCE, stated_at: new Date(scope.lastSeen).toISOString(),
      source_key: scope.sourceKey, metadata_source_epoch: scope.metadataEpoch, request_id: scope.requestId,
      source_epoch: scope.sourceEpoch, request_started_at: scope.startedAt, message_id: scope.messageId } : null;
  }
  function removeTab(tabId) { for (const [id, scope] of scopes) if (scope.tabId === tabId) { fences.set(id, scope.startedAt); scopes.delete(id); } }
  return { ingest, read, clear, removeTab };
}
module.exports = { createBrowserClaudeLimitsStore, SOURCE, STALE_MS };
