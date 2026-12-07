'use strict';

const signals = require('../extensions/chat-watch/design-watch-signals');
const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const ID_RE = new RegExp(`^design:(${UUID}):(${UUID})$`, 'i');
const ROUTE_RE = new RegExp(`^/design/p/(${UUID})/?$`, 'i');
const SOURCE_STALE_MS = 15000;

function parseDesignIdentity(value) {
  const match = typeof value === 'string' && value.match(ID_RE);
  return match ? { project_id: match[1].toLowerCase(), chat_id: match[2].toLowerCase(),
    conversation_id: value.toLowerCase() } : null;
}
function designProjectFromUrl(value) {
  try {
    const url = new URL(value);
    return url.origin === 'https://claude.ai' ? url.pathname.match(ROUTE_RE)?.[1].toLowerCase() || '' : '';
  } catch { return ''; }
}
function isBrowserDesign(value) {
  return value?.provider === 'claude' && !!parseDesignIdentity(value.conversation_id);
}

// A Design watch follows the selected browser tab. Another view of the same project cannot
// replace its generation with a stale native finish. Epochs and sequences below order observer
// transport; they are not represented as a provider-issued event sequence.
function createBrowserDesignStore({ now = Date.now, staleMs = SOURCE_STALE_MS } = {}) {
  const tabs = new Map(), closedEpochs = new Map();
  function ingest(body) {
    const tabId = Number(body?.tab_id), projectId = designProjectFromUrl(body?.url);
    const capturedAt = Date.parse(body?.source_observed_at || '');
    if (!Number.isInteger(tabId) || tabId <= 0 || body?.provider !== 'claude'
      || !projectId || projectId !== body.project_id
      || !/^[A-Za-z0-9_-]{1,100}$/.test(body.source_epoch || '')
      || !Number.isFinite(capturedAt) || now() - capturedAt > staleMs || capturedAt - now() > 2000
      || typeof body.source_available !== 'boolean'
      || !Array.isArray(body.observations) || body.observations.length > 100) {
      return { ok: false, error: 'Exact Design tab, project, observer and observations required' };
    }
    const observations = body.observations.map(signals.normalizeDesignObservation);
    if (observations.some(o => !o || o.project_id !== projectId || o.source_epoch !== body.source_epoch
      || !/^[1-9]\d{0,19}$/.test(o.observation_sequence) || !o.observed_at)) {
      return { ok: false, error: 'Design observation identity mismatch' };
    }
    if (closedEpochs.get(tabId)?.has(body.source_epoch)) return { ok: false, error: 'Closed Design observer' };
    let tab = tabs.get(tabId);
    if (tab?.retired.has(body.source_epoch)) return { ok: false, error: 'Retired Design observer' };
    if (!tab || tab.epoch !== body.source_epoch || tab.projectId !== projectId) {
      const retired = new Set(tab?.retired || []);
      if (tab && tab.epoch !== body.source_epoch) retired.add(tab.epoch);
      while (retired.size > 32) retired.delete(retired.values().next().value);
      tab = { epoch: body.source_epoch, projectId, retired, store: signals.createDesignWatchStore(),
        snapshots: new Map(), ordinals: new Map(), content: new Map(), revoked: new Map(), lastSeen: 0, available: false };
      tabs.set(tabId, tab);
    }
    if (capturedAt < tab.lastSeen) return { ok: true, snapshots: [...tab.snapshots.values()].map(s => current(tab, s)) };
    // A heartbeat gap means native transitions may have been missed. Keep the last facts for
    // display, but discard every armed generation before accepting another terminal action.
    if ((tab.available && body.source_available === false)
      || (tab.lastSeen && now() - tab.lastSeen > staleMs)) {
      tab.store = signals.createDesignWatchStore();
      tab.content.clear();
      for(const snapshot of tab.snapshots.values()){snapshot.title='';snapshot.title_source='';delete snapshot.title_is_generated;}
      for (const [cid, snapshot] of tab.snapshots) tab.snapshots.set(cid, {
        ...snapshot, source_available: false, source_error: 'observation_gap',
      });
    }
    if (body.model_metadata_enabled === false || body.model_metadata_available === false || body.source_available === false) {
      for (const snapshot of tab.snapshots.values()) delete snapshot.model_selector;
    }
    for (let observation of observations) {
      const previous = tab.ordinals.get(observation.conversation_id);
      const fingerprint = JSON.stringify(observation);
      if (previous && BigInt(observation.observation_sequence) < BigInt(previous.sequence)) continue;
      if (previous && observation.observation_sequence === previous.sequence) {
        if (fingerprint === previous.fingerprint) continue; // A retry is not a new native observation.
        observation = { ...observation, source_available: false, source_error: 'sequence_conflict' };
      }
      const previousSnapshot=tab.snapshots.get(observation.conversation_id);
      if(observation.native_child_update===true && (!previousSnapshot || previousSnapshot.source_epoch!==observation.source_epoch
        || previousSnapshot.native_query_id!==observation.native_query_message_id || !previousSnapshot.source_available
        || (observation.native_children||[]).some(child=>!(previousSnapshot.native_parent_tool_ids||[]).includes(child.parent_tool_id))))continue;
      const result = observation.native_child_update===true ? {ok:true,snapshot:{...previousSnapshot}} : tab.store.ingest(observation);
      if (!result.ok) return result;
      const snapshot = { ...result.snapshot, tab_id: tabId, url: body.url,
        title: '', title_source: '',
        native_children:observation.native_children||[],native_child_source_available:observation.native_child_source_available===true,
        native_child_observed_at:observation.observed_at,
        native_parent_tool_ids:observation.native_child_update===true?previousSnapshot.native_parent_tool_ids:(observation.content_refs?.tools||[]).filter(t=>['ready_for_verification','fork_verifier_agent'].includes(t.name)).map(t=>t.id),
        source_epoch:observation.source_epoch, observation_sequence:String(observation.observation_sequence),
        native_query_id: observation.native_query_message_id || observation.content_refs?.query_message_id || '',
        native_metadata_assistant_id: observation.latest_assistant_message_id || '',
        last_user_preview: '', extension_version: String(body.extension_version || '').slice(0, 30),
        updated_at: observation.native_child_update===true ? previousSnapshot.updated_at : new Date(now()).toISOString() };
      const selector = snapshot.model_selector;
      if (body.model_metadata_enabled === false || body.model_metadata_available === false || !body.source_available
        || selector?.model && (body.model_metadata_enabled !== true || body.model_metadata_available !== true
          || selector.chat_id !== observation.chat_id || observation.composer_active_chat_id !== observation.chat_id)) delete snapshot.model_selector;
      tab.snapshots.set(snapshot.conversation_id, snapshot);
      tab.ordinals.set(snapshot.conversation_id, { sequence: observation.observation_sequence, fingerprint });
    }
    tab.lastSeen = capturedAt;
    tab.available = body.source_available;
    tab.error = body.source_available ? '' : 'Native Design observer unavailable';
    if (body.stream_optin !== true || !body.source_available) {
      tab.content.clear();
      for(const snapshot of tab.snapshots.values()){snapshot.title='';snapshot.title_source='';delete snapshot.title_is_generated;}
      for (const [cid, ordinal] of tab.ordinals) tab.revoked.set(cid, ordinal.sequence);
    } else {
      for (const frame of (Array.isArray(body.content) ? body.content : []).slice(0, 100)) {
        const observation = observations.find(o => o.conversation_id === frame?.conversation_id
          && String(o.observation_sequence) === String(frame.observation_sequence));
        const latest = observation && tab.ordinals.get(observation.conversation_id), snapshot = observation && tab.snapshots.get(observation.conversation_id);
        if (!observation || !snapshot?.source_available || !observation.source_available || latest?.sequence !== String(frame.observation_sequence)
          || tab.revoked.has(frame.conversation_id) && BigInt(frame.observation_sequence) <= BigInt(tab.revoked.get(frame.conversation_id))) continue;
        const clean = signals.normalizeDesignContent(frame, observation);
        if (!clean) { tab.content.delete(frame.conversation_id); continue; }
        if (/^[A-Za-z0-9_-]{8,100}:(0|[1-9]\d{0,15})$/.test(body.body_source_epoch||'')) clean.body_source_epoch=body.body_source_epoch;
        if (!snapshot.native_start_observed) {
          delete clean.stream_text; clean.tools = clean.tools.filter(tool => tool.scope !== 'streaming');
        }
        const old = tab.content.get(frame.conversation_id);
        if (old?.observation_sequence === clean.observation_sequence && JSON.stringify(old) !== JSON.stringify(clean)) {
          tab.content.delete(frame.conversation_id); tab.revoked.set(frame.conversation_id, clean.observation_sequence); continue;
        }
        if(clean.native_title){snapshot.title=clean.native_title.text;snapshot.title_source=clean.native_title.source_kind;
          if(typeof clean.native_title.is_generated==='boolean')snapshot.title_is_generated=clean.native_title.is_generated;}
        tab.content.delete(clean.conversation_id); tab.content.set(clean.conversation_id, clean);
      }
      for (const [cid, frame] of tab.content) {
        const snapshot = tab.snapshots.get(cid);
        if (!snapshot?.source_available || snapshot.native_turn_id !== frame.native_user_message_id
          || String(snapshot.observation_sequence) !== frame.observation_sequence) tab.content.delete(cid);
      }
      let bytes = 0;
      for (const [cid, frame] of [...tab.content].reverse()) {
        bytes += Buffer.byteLength(JSON.stringify(frame));
        if (bytes > signals.CONTENT_CAPS.budget) tab.content.delete(cid);
      }
    }
    return { ok: true, snapshots: [...tab.snapshots.values()].map(s => current(tab, s)) };
  }
  function current(tab, snapshot) {
    const available = tab.available && now() - tab.lastSeen <= staleMs;
    return { ...snapshot, ...(!available ? { model_selector: null } : {}), source_available: available && snapshot.source_available !== false,
      source_error: available ? snapshot.source_error || '' : tab.error || 'Native Design observer heartbeat expired',
      source_last_seen_at: new Date(tab.lastSeen).toISOString(),
      ...(available ? {} : { generating: false, completion_signal: false, cancel_signal: false }) };
  }
  function list() {
    return [...tabs.values()].flatMap(tab => [...tab.snapshots.values()].map(s => current(tab, s)));
  }
  function find(conversationId, tabId) {
    if (tabId != null) {
      const tab = tabs.get(Number(tabId)), snapshot = tab?.snapshots.get(conversationId);
      return snapshot ? current(tab, snapshot) : null;
    }
    return list().filter(s => s.conversation_id === conversationId)
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0] || null;
  }
  function removeTab(tabId) {
    const id = Number(tabId), tab = tabs.get(id);
    if (tab) closedEpochs.set(id, new Set([...tab.retired, tab.epoch]));
    tabs.delete(id);
    if (closedEpochs.size > 500) closedEpochs.delete(closedEpochs.keys().next().value);
  }
  function history(conversationId, tabId) {
    if (!Number.isInteger(Number(tabId)) || Number(tabId) <= 0) return null;
    const tab = tabs.get(Number(tabId)), raw = tab?.snapshots.get(conversationId);
    if (!tab || !raw) return null;
    const snapshot = current(tab, raw);
    if (!snapshot.source_available) tab.content.delete(conversationId);
    const content = tab.content.get(conversationId);
    return { snapshot, content_optin: !!content && snapshot.source_available,
      content: content ? structuredClone(content) : null };
  }
  function pruneMissingTabs(ids) {
    const keep = new Set(ids.map(Number));
    for (const id of tabs.keys()) if (!keep.has(id)) removeTab(id);
  }
  function clearContent(cid, tabId) {
    const selected = Number.isInteger(tabId) ? [tabs.get(tabId)].filter(Boolean) : [...tabs.values()];
    for (const tab of selected) for (const key of [...tab.content.keys()]) {
      if (key === cid || cid === `design:${tab.projectId}:*`) { const snapshot=tab.snapshots.get(key);if(snapshot){snapshot.title='';snapshot.title_source='';delete snapshot.title_is_generated;}tab.content.delete(key); const ordinal = tab.ordinals.get(key); if (ordinal) tab.revoked.set(key, ordinal.sequence); }
    }
  }
  return { ingest, list, find, history, removeTab, pruneMissingTabs, clearContent };
}

module.exports = { parseDesignIdentity, designProjectFromUrl, isBrowserDesign,
  createBrowserDesignStore, SOURCE_STALE_MS };
