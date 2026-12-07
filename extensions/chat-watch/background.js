'use strict';

importScripts(
  'chatgpt-history-signals.js', 'gemini-history-signals.js', 'gemini-usage-bridge.js',
  'design-child-wire.js',
  'design-child-authority.js',
  'runtime-contract.js',
  'cowork-watch-signals.js', 'cowork-permission-body-signals.js',
  'code-watch-signals.js',
  'claude-browser-tool-signals.js',
  'claude-body-association.js',
  'desktop-cowork-background.js'
);

const runtime = globalThis.OrchestraChatWatchRuntime;
const grokHistorySignals=globalThis.__orchestraGrokHistorySignals;
const chatgptHistorySignals=globalThis.__orchestraChatGptHistorySignals;
const geminiHistorySignals=globalThis.__orchestraGeminiHistorySignals;
const coworkSignals = globalThis.__orchestraCoworkWatchSignals;
const designChildWire=globalThis.OrchestraDesignChildWire,designChildAuthority=globalThis.OrchestraDesignChildAuthority;
const claudeToolSignals = globalThis.__orchestraClaudeBrowserToolSignals;
const claudeBodyAssociation = globalThis.OrchestraClaudeBodyAssociation;
const STORAGE_KEYS = Object.freeze({
  apiBase: 'taskAppChatWatchApiBase',
  credential: 'taskAppChatWatchToken',
  publicStatus: 'taskAppChatWatchPublicStatus',
});
const DEFAULT_PORTS = Object.freeze([
  47823,
  47824,
  47825,
  47826,
  47827,
  47828,
  47829,
  47830,
  47831,
  47832,
  47833,
  47834,
  47835,
  48063,
]);
const PROVIDER_TAB_PATTERNS = Object.freeze([
  'https://chatgpt.com/*',
  'https://chat.openai.com/*',
  'https://claude.ai/*',
  'https://gemini.google.com/*',
]);
const REQUEST_TIMEOUT_MS = 1800;
// A Claude web observation can carry a whole task history (Claude Code: up to 500 events), so
// Orchestra gets longer to answer it.
const CLAUDE_WEB_TIMEOUT_MS = 10000;
// The claude.ai page scripts, in manifest order. They run in the page itself (the MAIN world).
const CLAUDE_WEB_PAGE_FILES = Object.freeze([
  'cowork-watch-signals.js',
  'cowork-permission-body-signals.js',
  'code-watch-signals.js',
  'cowork-watch-main.js',
  'claude-browser-tool-signals.js',
  'claude-browser-tool-main.js',
  'claude-chat-tree-signals.js',
  'cowork-chat-main.js',
]);
// The bound-chat Cowork observer and its signal module, added in 0.6.0: a tab whose page still runs
// the older page scripts (opened before the extension updated) gets these two alone.
const CLAUDE_CHAT_PAGE_FILES = Object.freeze(['claude-chat-tree-signals.js', 'cowork-chat-main.js']);
// The claude.ai relay and the signal modules it checks observations with (isolated world).
const CLAUDE_WEB_RELAY_FILES = Object.freeze([
  'runtime-contract.js',
  'cowork-watch-signals.js',
  'code-watch-signals.js',
  'claude-browser-tool-signals.js',
  'claude-body-association.js',
  'claude-web-relay.js',
]);
const tabStates = new Map();
// ChatGPT reports are ordered at receipt, even when an older consent or tab read finishes late.
// A tab's terminal cleanup shares its POST lane, so an in-flight snapshot cannot restore its row.
const chatGptReports = new Map();
const chatGptTabPosts = new Map();
const closedTabs = new Set();
// Only a successfully served snapshot can be used for a worker-originated consent clear.
// Session storage keeps that exact state available when Chrome suspends the page or worker.
const chatGptServedEffort = new Map();
const CHAT_GPT_SERVED_PREFIX = 'chatWatchServedEffort:';
function servedEffortKey(tabId) { return `${CHAT_GPT_SERVED_PREFIX}${tabId}`; }
function effortRoute(provider, url) {
  return provider === 'chatgpt' ? runtime.chatGptConversationRoute(url)
    : provider === 'claude' ? runtime.claudeConversationRoute(url) : null;
}
function sameEffortRoute(provider, left, right) {
  const a = effortRoute(provider, left), b = effortRoute(provider, right);
  return Boolean(a && b && a.conversationId === b.conversationId
    && new URL(a.url).origin === new URL(b.url).origin);
}
async function forgetChatGptEffort(tabId) {
  chatGptServedEffort.delete(tabId);
  try { await chrome.storage.session.remove(servedEffortKey(tabId)); } catch (_) {}
}
async function rememberChatGptSnapshot(body) {
  const tabId = body.tab_id;
  if (body.effort) {
    const copy = { ...body };
    chatGptServedEffort.set(tabId, copy);
    try { await chrome.storage.session.set({ [servedEffortKey(tabId)]: copy }); } catch (_) {}
  } else {
    await forgetChatGptEffort(tabId);
  }
}
async function queueChatGptTabPost(tabId, send) {
  const previous = chatGptTabPosts.get(tabId);
  let release;
  const completed = new Promise(resolve => { release = resolve; });
  chatGptTabPosts.set(tabId, completed);
  if (previous) await previous;
  try {
    return await send(Boolean(previous));
  } finally {
    release();
    if (chatGptTabPosts.get(tabId) === completed) chatGptTabPosts.delete(tabId);
  }
}
function postCurrentChatGptSnapshot(tabId, isCurrent, send) {
  return queueChatGptTabPost(tabId, waited => isCurrent()
    ? send(waited) : { superseded: true });
}
// Only admitted Cowork reports own a tab. Persist the owner across MV3 worker suspension.
const coworkReports = new Map();
const COWORK_ADMITTED_PREFIX = 'chatWatchCoworkAdmitted:';
function coworkAdmittedKey(tabId) { return `${COWORK_ADMITTED_PREFIX}${tabId}`; }
async function admittedCowork(tabId) {
  if (coworkReports.has(tabId)) return coworkReports.get(tabId);
  try { return (await chrome.storage.session.get(coworkAdmittedKey(tabId)))[coworkAdmittedKey(tabId)]; }
  catch (_) { return null; }
}
// `chatId`: the claude.ai/chat page the admitted packet's binding named (a chat claude.ai turned into that Cowork session).
async function rememberCowork(tabId, sessionId, chatId = '') {
  const owner = { sessionId, ...(chatId ? { chatId } : {}) };
  coworkReports.set(tabId, owner);
  try { await chrome.storage.session.set({ [coworkAdmittedKey(tabId)]: owner }); } catch (_) {}
}
async function forgetCowork(tabId) {
  coworkReports.delete(tabId);
  try { await chrome.storage.session.remove(coworkAdmittedKey(tabId)); } catch (_) {}
}
// The Cowork session an admitted owner's page `url` shows: its own /cowork page, or the bound chat its binding named; else ''.
function coworkOwnerSession(owner, url) {
  if (!owner?.sessionId || !url || !coworkSignals) return '';
  if (coworkSignals.pageSessionId(url) === owner.sessionId) return owner.sessionId;
  return owner.chatId && coworkSignals.pageChatId(url) === owner.chatId ? owner.sessionId : '';
}
// The existing saved address is the selected instance, even while its token is stale or absent.
// Keep it through outages and worker restarts; only an explicit storage edit resets selection.
let selectedApiBase = '';
let cachedCredentials = null;
let credentialLoad = null;
let currentStatus = runtime.defaultStatus();

const CONSENT_KEYS = [runtime.STREAM_BODY_KEY, runtime.SEND_METADATA_KEY];
const consentObservations = new Map();
let consentOrder = 0;
let designBodyConsentEpoch = 0;
let designMetadataConsentEpoch = 0;
chrome.storage.onChanged?.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes[runtime.STREAM_BODY_KEY]) designBodyConsentEpoch++;
  if (changes[runtime.SEND_METADATA_KEY]) designMetadataConsentEpoch++;
  for (const key of CONSENT_KEYS) {
    if (changes[key]) consentObservations.set(key, { order: ++consentOrder, value: changes[key].newValue === true });
  }
  if (changes[runtime.SEND_METADATA_KEY]?.newValue !== true
      && changes[runtime.SEND_METADATA_KEY]) {
    for (const report of chatGptReports.values()) report.effortRevoked = true;
    clearServedChatGptEffort().catch(() => {});
  }
});

async function clearServedChatGptEffort() {
  // Reserve known tabs immediately behind their older snapshot POSTs. An older report held at
  // consent or credentials cannot publish after this revocation.
  const known = new Set([...chatGptReports.keys(), ...chatGptServedEffort.keys()]);
  const reserve = tabId => {
    queueChatGptTabPost(tabId, async () => {
      if (closedTabs.has(tabId)) return;
      let served = chatGptServedEffort.get(tabId);
      if (!served) {
        try { served = (await chrome.storage.session.get(servedEffortKey(tabId)))[servedEffortKey(tabId)]; }
        catch (_) { return; }
      }
      if (!served?.effort || served.tab_id !== tabId
          || !['chatgpt', 'claude'].includes(served.provider)) return;
      const route = effortRoute(served.provider, await currentTabUrl(tabId));
      if (!route || !sameEffortRoute(served.provider, route.url, served.url) || closedTabs.has(tabId)) return;
      const { effort, url, ...structural } = served;
      const delivery = await deliver('/api/browser-chats/snapshot', structural,
        { clearChatGptIdentity: { tabId, provider: served.provider,
          conversationId: served.conversation_id, url: served.url } });
      if (delivery.ok) await rememberChatGptSnapshot(structural);
    }).catch(() => {});
  };
  for (const tabId of known) reserve(tabId);
  // A storage change can wake a torn-down MV3 worker with no in-memory reports.
  let stored;
  try { stored = await chrome.storage.session.get(null); } catch (_) { return; }
  for (const key of Object.keys(stored || {})) {
    if (!key.startsWith(CHAT_GPT_SERVED_PREFIX)) continue;
    const tabId = Number(key.slice(CHAT_GPT_SERVED_PREFIX.length));
    const newerReport = chatGptReports.get(tabId);
    if (Number.isInteger(tabId) && tabId > 0 && !known.has(tabId)
        && !chatGptServedEffort.has(tabId)
        && !(newerReport && !newerReport.effortRevoked
          && consentObservations.get(runtime.SEND_METADATA_KEY)?.value === true)) reserve(tabId);
  }
}

// A pending read cannot replace a newer observation of either key (a notification or another
// completed read). Resolve synchronously at the caller's use site, with no await before fetch.
// A failed read denies only keys for which no newer observation has arrived.
function beginConsentRead(keys = CONSENT_KEYS) {
  const order = ++consentOrder;
  const pending = (async () => {
    try { return await chrome.storage.local.get(keys); } catch (_) { return {}; }
  })();
  return { pending, resolve(stored) {
    const result = {};
    for (const key of keys) {
      if (!consentObservations.has(key) || consentObservations.get(key).order <= order) {
        consentObservations.set(key, { order, value: stored?.[key] === true });
      }
      result[key] = consentObservations.get(key).value;
    }
    return result;
  } };
}

function localApiBase(value) {
  let url;
  try {
    url = new URL(String(value || ''));
  } catch (_) {
    return '';
  }
  if (url.protocol !== 'http:') return '';
  if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') return '';
  return url.origin;
}

// `options.signal` lets a caller abandon a request it no longer owns; the timeout still applies.
async function fetchWithTimeout(url, options, timeoutMs = REQUEST_TIMEOUT_MS) {
  const { signal: ownerSignal, ...requestOptions } = options || {};
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (ownerSignal) {
    if (ownerSignal.aborted) abort();
    else ownerSignal.addEventListener('abort', abort, { once: true });
  }
  const timer = setTimeout(abort, timeoutMs);
  try {
    return await fetch(url, { ...requestOptions, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    if (ownerSignal) ownerSignal.removeEventListener('abort', abort);
  }
}

async function discoverCredentials() {
  const candidates = selectedApiBase ? [selectedApiBase] : DEFAULT_PORTS.map((port) => `http://127.0.0.1:${port}`);
  for (const apiBase of candidates) {
    try {
      const response = await fetchWithTimeout(`${apiBase}/api/browser-chats/config`, { redirect: 'error' });
      if (!response.ok) continue;
      const data = await response.json();
      const credential = data && typeof data.token === 'string' ? data.token : '';
      if (!credential) continue;
      // The queried origin owns this token. A config's apiBase cannot change the selection.
      selectedApiBase = apiBase;
      const result = { apiBase, credential };
      await chrome.storage.local.set({
        [STORAGE_KEYS.apiBase]: apiBase,
        [STORAGE_KEYS.credential]: credential,
      });
      return result;
    } catch (_) {
      // Never fail over after selecting an instance, including a failed persistence attempt.
      if (selectedApiBase) return null;
    }
  }
  return null;
}

async function loadCredentials(failedCredentials = null) {
  // All callers share discovery/refresh. A late failure using an older credential must not
  // invalidate a newer refresh, even if the server returned the same token string again.
  if (credentialLoad) return credentialLoad;
  if (cachedCredentials && cachedCredentials !== failedCredentials) return cachedCredentials;
  credentialLoad = (async () => {
    if (!selectedApiBase) {
      let stored;
      try {
        stored = await chrome.storage.local.get([STORAGE_KEYS.apiBase, STORAGE_KEYS.credential]);
      } catch (_) {
        // An unreadable selection is not permission to discover a different instance.
        return null;
      }
      const apiBase = localApiBase(stored[STORAGE_KEYS.apiBase]);
      if (stored[STORAGE_KEYS.apiBase] != null && !apiBase) return null;
      selectedApiBase = apiBase;
      const credential = typeof stored[STORAGE_KEYS.credential] === 'string'
        ? stored[STORAGE_KEYS.credential]
        : '';
      if (apiBase && credential) {
        cachedCredentials = { apiBase, credential };
        return cachedCredentials;
      }
    }
    // Once selected, refresh from that server instead of reloading a stale saved token.
    cachedCredentials = null;
    cachedCredentials = await discoverCredentials();
    return cachedCredentials;
  })();
  try {
    return await credentialLoad;
  } finally {
    credentialLoad = null;
  }
}

async function currentMetadataAuthority(tabId, payload) {
  let current;try { current=await new Promise(resolve=>chrome.tabs.sendMessage(tabId,{type:'CHAT_WATCH_METADATA_SOURCE'},{frameId:0},value=>{try{resolve(chrome.runtime.lastError?null:value);}catch(_){resolve(null);}})); } catch(_){return null;}
  if(!current||typeof current.metadata_consent!=='boolean'||!/^[A-Za-z0-9_-]{8,100}:(0|[1-9]\d{0,15})$/.test(current.metadata_source_epoch||''))return null;
  if(claudeToolSignals.pageId(current.page_url)!==payload.conversation_id)return null;
  if(!current.metadata_consent)return {...payload,metadata_consent:false,source_available:false,event_kind:'source_loss',limits:[]};
  if(payload.metadata_source_epoch!==current.metadata_source_epoch)return null;
  return payload;
}

// Only internal worker cleanup can bypass content epochs, and it never carries bodies.
async function workerStructuralSnapshot(payload, options) {
  const live = await currentTabUrl(payload.tab_id);
  if (!live || closedTabs.has(payload.tab_id)) return null;
  const identity = options.clearChatGptIdentity;
  if (identity) {
    const route = effortRoute(identity.provider, live);
    if (identity.tabId !== payload.tab_id || identity.provider !== payload.provider
      || identity.conversationId !== payload.conversation_id || !route
      || route.conversationId !== identity.conversationId
      || !sameEffortRoute(identity.provider, live, identity.url)) return null;
  } else {
    if (live !== options.clearChatRowRoute || isChatPage(live)
      || !['code','design','cowork'].includes(runtime.claudeWebSurfaceFromUrl(live))
      || payload.provider !== 'claude' || payload.conversation_id) return null;
  }
  const out = {};
  for (const key of ['tab_id','provider','extension_version','conversation_id','chat_visible',
    'generating','needs_input','latest_turn','completion_turn','failure_signal','failure_reason',
    'last_message_role','completion_signal','cancel_signal'])
    if (Object.hasOwn(payload,key)) out[key] = payload[key];
  return { ...out, title: '', body_consent: false };
}

async function currentDesignChildAuthority(tabId,payload) {
  let current;try{current=await new Promise(resolve=>chrome.tabs.sendMessage(tabId,{type:'CHAT_WATCH_DESIGN_CHILD_SOURCE',request_id:payload.request_id},{frameId:0},value=>{try{resolve(chrome.runtime.lastError?null:value);}catch(_){resolve(null);}}));}catch(_){return null;}
  return designChildAuthority?.gate(payload,current,{tab:true});
}
function stripDesignChildPermissions(payload,body,metadata){return designChildWire?.normalize({...payload,
  stream_optin:payload.stream_optin===true && body,metadata_enabled:payload.metadata_enabled===true && metadata},{tab:true});}
async function currentDesignMetadataAuthority(tabId,payload) {
  let current;try{current=await new Promise(resolve=>chrome.tabs.sendMessage(tabId,{type:'CHAT_WATCH_METADATA_SOURCE'},{frameId:0},value=>{try{resolve(chrome.runtime.lastError?null:value);}catch(_){resolve(null);}}));}catch(_){current=null;}
  const allowed=designProjectFromPage(current?.page_url)===payload.project_id && current.metadata_consent===true
    && current.metadata_source_epoch===payload.metadata_source_epoch && /^[A-Za-z0-9_-]{8,100}:(0|[1-9]\d{0,15})$/.test(payload.metadata_source_epoch||'');
  if(allowed)return payload;
  const withheld={...payload,metadata_consent:false,model_metadata_enabled:false,model_metadata_available:false,
    observations:payload.observations.map(({model_selector,...observation})=>observation)};
  if(current)return withheld;
  // An unanswered read (no receiver: the page reloading or gone) states nothing about the page's metadata
  // consent. Stating "off" at the observation's revision made the server keep that withdrawal for the
  // revision (lib/browser_chat.js registerMetadataConsent), so it ignored the page's later "on" at it and
  // Design metadata stayed masked until the page's next revision. Unlike a Code observation, a Design
  // observation is not published again (its native actions would be lost), so it still goes out, without
  // any metadata value or statement: the server withholds metadata until the page's next answered one.
  const{metadata_consent,metadata_source_epoch,...unstated}=withheld;
  return unstated;
}

const chatgptHistoryRetired=new Set();let chatgptHistoryRetirementSaturated=false;
const chatgptHistoryRequestKey=p=>JSON.stringify([p.tab_id,p.conversation_id,p.source_epoch,p.body_source_epoch,p.request_id,p.request_sequence,p.generation_sequence,p.request_started_at]);
function rememberChatGptHistoryWithdrawal(p){if(p.event_kind!=='source_loss')return;
 const key=chatgptHistoryRequestKey(p);if(chatgptHistoryRetired.has(key))return;if(chatgptHistoryRetired.size>=2000){chatgptHistoryRetirementSaturated=true;return;}chatgptHistoryRetired.add(key);}
function chatgptHistoryPacketCurrent(p){return p?.event_kind==='source_loss'||!chatgptHistoryRetirementSaturated&&!chatgptHistoryRetired.has(chatgptHistoryRequestKey(p));}

async function currentChatGptHistoryAuthority(tabId,payload) {
  let current;try{current=await new Promise(resolve=>chrome.tabs.sendMessage(tabId,{type:'CHAT_WATCH_CHATGPT_SOURCE'},{frameId:0},v=>{try{resolve(chrome.runtime.lastError?null:v);}catch(_){resolve(null);}}));}catch(_){return null;}
  if(!current||current.body_consent!==true||current.body_source_epoch!==payload.body_source_epoch||chatgptHistorySignals.page(current.page_url)?.cid!==payload.conversation_id
    ||['source_epoch','request_id','request_sequence','request_started_at','generation_sequence'].some(k=>current[k]!==payload[k])||current.history_source_available!==payload.source_available
    ||payload.event_kind==='history_response'&&(current.native_user_message_id!==payload.native_user_message_id||current.native_message_id!==payload.native_message_id||!['native-thread-search-selection-ids','native-message-role-ids-completed-actions'].includes(current.native_message_pair_source)))return null;
  if(current.metadata_consent!==true||current.metadata_source_epoch!==payload.metadata_source_epoch){const{model,native_effort,metadata_source,metadata_source_epoch,...safe}=payload;return{...safe,metadata_consent:false};}
  return payload;
}

const grokHistoryRetired=new Set();let grokHistoryRetirementSaturated=false;
const grokHistoryRequestKey=p=>JSON.stringify([p.tab_id,p.conversation_id,p.source_epoch,p.body_source_epoch,p.request_id,p.request_sequence,p.generation_sequence,p.request_started_at]);
function grokHistoryPacketCurrent(p){return p?.event_kind==='source_loss'||!grokHistoryRetirementSaturated&&!grokHistoryRetired.has(grokHistoryRequestKey(p));}
function stripGrokHistoryMetadata(p){const{reported_response_model,native_requested_model,native_requested_effort,native_request_metadata_alias,metadata_source,metadata_source_epoch,...safe}=p;return {...safe,metadata_consent:false};}
async function currentGrokHistoryAuthority(tabId,p){
 let current;try{current=await new Promise(resolve=>chrome.tabs.sendMessage(tabId,{type:'CHAT_WATCH_GROK_SOURCE'},{frameId:0},v=>{try{resolve(chrome.runtime.lastError?null:v);}catch(_){resolve(null);}}));}catch(_){return null;}
 if(!current||current.body_consent!==true||current.body_source_epoch!==p.body_source_epoch||grokHistorySignals.page(current.page_url)?.url!==p.url
  ||['source_epoch','request_id','request_sequence','request_started_at','generation_sequence'].some(k=>current[k]!==p[k])||current.source_available!==p.source_available)return null;
 const pair=current.grok_native_dom_pair;
 if(p.event_kind==='history_response'&&(pair?.native_query_id!==p.native_query_id||pair.native_response_id!==p.native_response_id||pair.native_prompt!==p.prompt))return null;
 return current.metadata_consent===true&&current.metadata_source_epoch===p.metadata_source_epoch?p:stripGrokHistoryMetadata(p);
}
async function currentGrokSnapshotAuthority(tabId,p){
 let current;try{current=await new Promise(resolve=>chrome.tabs.sendMessage(tabId,{type:'CHAT_WATCH_GROK_SOURCE'},{frameId:0},v=>{try{resolve(chrome.runtime.lastError?null:v);}catch(_){resolve(null);}}));}catch(_){return null;}
 const pair=current?.grok_native_dom_pair,route=grokHistorySignals.page(current?.page_url),reported=grokHistorySignals.page(p.url);
 if(!current||current.body_consent!==true||current.body_source_epoch!==p.body_source_epoch||!route||route.url!==reported?.url||route.cid!==p.conversation_id
  ||current.source_epoch!==p.grok_history_document_epoch||current.grok_history_source_available!==p.grok_history_source_available
  ||JSON.stringify(pair||null)!==JSON.stringify(p.grok_native_dom_pair||null)
  ||!grokHistorySignals.rootAliases(p,p.conversation_id,pair?.native_query_id,pair?.native_response_id))return null;
 return p;
}

function stripGrokSnapshotAuthority(p){const{grok_native_dom_pair,grok_history_document_epoch,grok_history_source_available,...safe}=p;return safe;}

const geminiHistoryRetired=new Set();let geminiHistoryRetirementSaturated=false;
const geminiHistoryRequestKey=p=>JSON.stringify([p.tab_id,p.conversation_id,p.source_epoch,p.body_source_epoch,p.request_id,p.request_sequence,p.generation_sequence,p.request_started_at]);
function rememberGeminiHistoryWithdrawal(p){if(p.event_kind!=='source_loss')return;
 const key=geminiHistoryRequestKey(p);if(geminiHistoryRetired.has(key))return;if(geminiHistoryRetired.size>=2000){geminiHistoryRetirementSaturated=true;return;}geminiHistoryRetired.add(key);}
function geminiHistoryPacketCurrent(p){return p?.event_kind==='source_loss'||!geminiHistoryRetirementSaturated&&!geminiHistoryRetired.has(geminiHistoryRequestKey(p));}

async function currentGeminiHistoryAuthority(tabId,payload) {
  let current;try{current=await new Promise(resolve=>chrome.tabs.sendMessage(tabId,{type:'CHAT_WATCH_GEMINI_SOURCE'},{frameId:0},v=>{
    try{resolve(chrome.runtime.lastError?null:v);}catch(_){resolve(null);}
  }));}catch(_){return null;}
  if(!current || current.body_consent!==true || current.body_source_epoch!==payload.body_source_epoch
    || geminiHistorySignals.pageId(current.page_url)!==payload.conversation_id
    || ['source_epoch','request_id','request_sequence','request_started_at','generation_sequence'].some(k=>current[k]!==payload[k])
    || current.history_source_available!==payload.source_available
    || payload.event_kind==='history_response' && (current.native_query_id!==payload.native_query_id||current.gemini_completion_query_id!==payload.native_query_id||current.gemini_completion_response_id!==payload.native_response_id))return null;
  return payload;
}

async function currentBodyAuthority(tabId, payload, bodyOnly = false) {
  let current;
  try { current = await new Promise(resolve => chrome.tabs.sendMessage(tabId,
    { type: 'CHAT_WATCH_BODY_SOURCE' }, { frameId: 0 }, value => {
      try { resolve(chrome.runtime.lastError ? null : value); } catch (_) { resolve(null); }
    })); } catch (_) { current = null; }
  const valid = current && typeof current.body_consent === 'boolean'
    && /^[A-Za-z0-9_-]{8,100}:(0|[1-9]\d{0,15})$/.test(current.body_source_epoch || '');
  if (!valid) return bodyOnly ? null : { ...payload, body_consent: false, body_source_epoch: undefined, ...(payload.session_id || payload.project_id ? { content: undefined, native_title: undefined, stream_optin: false } : {}) };
  // A delayed report from a different document/config cannot become its successor's authority.
  const dedicated = payload.provider === 'claude' && (payload.session_id || payload.project_id);
  const sameEpoch = payload.body_source_epoch === current.body_source_epoch;
  if (!sameEpoch && !dedicated) return null;
  let url;
  try { url = new URL(current.page_url); if (url.protocol !== 'https:' || url.username || url.password) return null; } catch (_) { return null; }
  if (dedicated) {
    let captured; try { captured = new URL(payload.url); } catch (_) { return null; }
    if (url.origin !== 'https://claude.ai' || captured.origin !== url.origin || captured.pathname !== url.pathname) return null;
    const allowed = current.body_consent === true && payload.stream_optin === true && sameEpoch;
    return { ...payload, body_consent: current.body_consent, body_source_epoch: current.body_source_epoch,
      stream_optin: allowed, ...(!allowed ? { content: undefined, native_title: undefined } : {}) };
  }
  const paths = { chatgpt: /^\/c\/([^/]+)\/?$/, claude: /^\/chat\/([^/]+)\/?$/, gemini: /^\/app\/([^/]+)\/?$/, grok: /^\/c\/([^/]+)\/?$/ };
  const origins = { chatgpt: ['https://chatgpt.com','https://chat.openai.com'], claude: ['https://claude.ai'], gemini: ['https://gemini.google.com'], grok: ['https://grok.com'] };
  const match = paths[payload.provider]?.exec(url.pathname);
  if (!origins[payload.provider]?.includes(url.origin) || !match
    || match[1].toLowerCase() !== payload.conversation_id) return null;
  if (bodyOnly && !current.body_consent) return null;
  let route=url.origin+url.pathname;
  if(payload.provider==='grok'&&payload.grok_history_document_epoch){
    if(current.body_consent!==true)return {...stripGrokSnapshotAuthority(payload),body_consent:false,body_source_epoch:current.body_source_epoch,url:route};
    const guarded=await currentGrokSnapshotAuthority(tabId,payload);
    if(guarded)route=grokHistorySignals.page(current.page_url)?.url||route;
    else payload=stripGrokSnapshotAuthority(payload);
  }
  return { ...payload, body_consent: current.body_consent, body_source_epoch: current.body_source_epoch, url: route };
}

function snapshotMetadataAtBoundary(body, stored, options, pageUrl) {
  const { effort, model, model_source, model_label, url, ...structural } = body;
  if (!runtime.isMetadataEnabled(stored) || options.isEffortCurrent?.() === false) return { ...structural, ...(url ? { url } : {}) };
  const route = effort ? effortRoute(body.provider, pageUrl) : null;
  const selected = model ? runtime.browserModelForSnapshot({ ...body, url: pageUrl }, body.conversation_id) : null;
  const level = route && route.conversationId === body.conversation_id ? effort : '';
  return { ...structural, ...(level ? { effort: level } : {}), ...(selected || {}),
    ...(url ? { url } : {}), ...(level || selected ? { url: body.provider==='grok'&&body.grok_history_document_epoch?url:new URL(pageUrl).origin + new URL(pageUrl).pathname } : {}) };
}

globalThis.__orchestraGeminiUsageRelay = globalThis.__orchestraGeminiUsageBridge?.createRelay({
  getTab: tabId => chrome.tabs.get(tabId),
  queryScopeTabs: (windowId, chatUrl) => chrome.tabs.query({
    windowId, url: chatUrl ? [chatUrl, 'https://gemini.google.com/usage'] : 'https://gemini.google.com/usage',
  }),
  readSource: (tabId, source) => chrome.tabs.sendMessage(tabId, source, { frameId: 0 }),
  onTabChange: invalidate => {
    chrome.tabs.onRemoved.addListener(tabId => invalidate(tabId));
    chrome.tabs.onDetached?.addListener?.(invalidate);
    chrome.tabs.onAttached?.addListener?.(invalidate);
    chrome.tabs.onUpdated.addListener((tabId, change) => {
      if (change.url || change.status === 'loading' || change.discarded === true) invalidate(tabId);
    });
  },
  consentEnabled: async () => {
    const consent = beginConsentRead([runtime.SEND_METADATA_KEY]);
    return runtime.isMetadataEnabled(consent.resolve(await consent.pending));
  },
  consentGeneration: () => designMetadataConsentEpoch,
  isClosed: tabId => closedTabs.has(tabId),
});

async function requestOnce(credentials, path, body, options) {
  const genericConsentEpoch = designBodyConsentEpoch;
  const geminiUsage = globalThis.__orchestraGeminiUsageRelay;
  let geminiAccountSnapshot;
  const clearIdentityCurrent = async () => {
    if (path !== '/api/browser-chats/snapshot' || !options.clearChatGptIdentity) return true;
    const identity = options.clearChatGptIdentity;
    const route = effortRoute(identity.provider || 'chatgpt', await currentTabUrl(identity.tabId));
    return !closedTabs.has(identity.tabId) && Boolean(route)
      && route.conversationId === identity.conversationId
      && sameEffortRoute(identity.provider || 'chatgpt', route.url, identity.url);
  };
  try {
    if(path==='/api/browser-chats/cowork-child-permission-body'){
      body=globalThis.__orchestraCoworkPermissionBodySignals?.normalizeBodyPacket(body,{tabId:body?.metadata?.tab_id});
      if(!body)return{ok:false,superseded:true};
    }
    if (!await clearIdentityCurrent()) return { ok: false, superseded: true };
    // Check at the actual outbound boundary, including credential-refresh retries. Old page
    // relays and queued/cached histories cannot authorize metadata or text using their own flags.
    const metadataRoute = ['/api/browser-chats/cowork-events',
      '/api/browser-chats/design-observations', '/api/browser-chats/design-usage'].includes(path);
    if (path === '/api/browser-chats/grok-history' || (path === '/api/browser-chats/gemini-history' || path === '/api/browser-chats/chatgpt-history') || path === '/api/browser-chats/claude-limits' || metadataRoute || path === '/api/browser-chats/snapshot' || path === '/api/browser-chats/stream-body' || path === '/api/browser-chats/claude-tools') {
      const consent = beginConsentRead();
      const pendingConsent = await consent.pending;
      const pageUrl = path === '/api/browser-chats/snapshot' && (body.effort || body.model) ? await currentTabUrl(body.tab_id) : '';
      const stored = consent.resolve(pendingConsent);
      if(path==='/api/browser-chats/claude-limits'&&(!runtime.isMetadataEnabled(stored)||options.designMetadataConsentEpoch!==designMetadataConsentEpoch))body={...body,metadata_consent:false,source_available:false,event_kind:'source_loss',limits:[]};
      if (metadataRoute) body = runtime.metadataPayloadWhenEnabled(path === '/api/browser-chats/design-usage' && options.designMetadataConsentEpoch !== designMetadataConsentEpoch ? {} : stored, body);
      // A bound page's stated metadata consent is stated off once the switch is off (its cost statements are gone above).
      if (path === '/api/browser-chats/cowork-events' && !runtime.isMetadataEnabled(stored) && Object.hasOwn(body, 'metadata_consent')) body = { ...body, metadata_consent: false };
      if (path === '/api/browser-chats/snapshot') body = snapshotMetadataAtBoundary(body, stored, options, pageUrl);
      if (!runtime.isStreamingEnabled(stored) || path === '/api/browser-chats/claude-tools'
        && (options.toolBodyConsentEpoch !== designBodyConsentEpoch || body.source_available !== true) || path === '/api/browser-chats/design-observations'
        && (options.designBodyConsentEpoch !== designBodyConsentEpoch || body.source_available !== true)) {
        // Ordinary reply streaming has no structural payload to send without consent.
        if (path === '/api/browser-chats/grok-history' || path === '/api/browser-chats/stream-body' || (path === '/api/browser-chats/gemini-history' || path === '/api/browser-chats/chatgpt-history')) return { ok: true, forwarded: false };
        if (['/api/browser-chats/cowork-events', '/api/browser-chats/design-observations', '/api/browser-chats/claude-tools'].includes(path)) {
          const { content, native_title, stream_optin, ...structural } = body;
          body = { ...structural, stream_optin: false, ...(path.endsWith('/claude-tools') ? { source_available: false, events: [] } : {}), ...(!runtime.isStreamingEnabled(stored) ? { title: '' } : {}) };
        } else {
          body = { ...body, title: '' };
        }
      }
    }
    const send = async () => {
      if (!await clearIdentityCurrent()) return { superseded: true };
      if(path==='/api/browser-chats/cowork-child-permissions'){body=await currentCoworkPermissionAuthority(body.tab_id,body);if(!body||options.coworkMetadataConsentEpoch!==designMetadataConsentEpoch)return{superseded:true};body=await currentCoworkPermissionAuthority(body.tab_id,body);if(!body||options.coworkMetadataConsentEpoch!==designMetadataConsentEpoch)return{superseded:true};}
      if(path==='/api/browser-chats/cowork-query-limits'){body=await currentCoworkQueryLimitAuthority(body.tab_id,body);if(!body||options.coworkMetadataConsentEpoch!==designMetadataConsentEpoch)return{superseded:true};body=await currentCoworkQueryLimitAuthority(body.tab_id,body);if(!body||options.coworkMetadataConsentEpoch!==designMetadataConsentEpoch)return{superseded:true};}
      if(path==='/api/browser-chats/design-child-request'){
        let tab;try{tab=await chrome.tabs.get(body.tab_id);}catch(_){return{superseded:true};}
        body=await currentDesignChildAuthority(body.tab_id,body);if(!body || closedTabs.has(body.tab_id) || designProjectFromPage(tab?.url)!==body.project_id)return{superseded:true};
        const consent=beginConsentRead(),flags=consent.resolve(await consent.pending);
        body=stripDesignChildPermissions(body,runtime.isStreamingEnabled(flags)&&options.designBodyConsentEpoch===designBodyConsentEpoch,
          runtime.isMetadataEnabled(flags)&&options.designMetadataConsentEpoch===designMetadataConsentEpoch);if(!body)return{superseded:true};
      }
      if(path==='/api/browser-chats/grok-history'){
        body=await currentGrokHistoryAuthority(body.tab_id,body);
        if(!body)return{superseded:true};
      }
      if(path==='/api/browser-chats/gemini-history'||path==='/api/browser-chats/chatgpt-history'){
        let tab;try{tab=await chrome.tabs.get(body.tab_id);}catch(_){return{superseded:true};}
        body=await (path.endsWith('/chatgpt-history')?currentChatGptHistoryAuthority:currentGeminiHistoryAuthority)(body.tab_id,body);
        if(!body || closedTabs.has(body.tab_id) || (path.endsWith('/chatgpt-history')?chatgptHistorySignals.page(tab?.url)?.cid:geminiHistorySignals.pageId(tab?.url))!==body.conversation_id
          || genericConsentEpoch!==designBodyConsentEpoch || (path.endsWith('/chatgpt-history')?options.chatgptBodyConsentEpoch:options.geminiBodyConsentEpoch)!==designBodyConsentEpoch
          || consentObservations.get(runtime.STREAM_BODY_KEY)?.value!==true || Date.now()-body.t>75000)return{superseded:true};
      }
      if (path === '/api/browser-chats/design-usage' || path === '/api/browser-chats/claude-tools') {
        if (closedTabs.has(body.tab_id)) return { superseded: true };
        let tab; try { tab = await chrome.tabs.get(body.tab_id); } catch (_) { return { superseded: true }; }
        if (closedTabs.has(body.tab_id)) return { superseded: true };
        if (path.endsWith('/design-usage')) {
          if (designProjectFromPage(tab?.url) !== body.project_id || Date.now() - Date.parse(body.observed_at) > 15000) return { superseded: true };
        } else {
          if (Date.now() - body.t > 75000) return { superseded: true };
          const current = claudeToolSignals.pageId(tab?.url) === body.conversation_id;
          const owner = p29ToolOwners.get(body.tab_id);
          const clear = body.stream_optin === false && body.source_available === false && !body.events.length
            && owner?.conversation_id === body.conversation_id && owner.source_epoch === body.source_epoch && owner.request_id === body.request_id;
          if (!current && !clear) return { superseded: true };
        }
      }
      if (['/api/browser-chats/snapshot','/api/browser-chats/stream-body','/api/browser-chats/design-observations','/api/browser-chats/cowork-events','/api/browser-chats/claude-tools'].includes(path)) {
        if (!(path.endsWith('/claude-tools') && body.stream_optin === false)) body = options.clearChatGptIdentity || options.clearChatRowRoute
          ? await workerStructuralSnapshot(body, options)
          : await currentBodyAuthority(body.tab_id, body, path.endsWith('/stream-body') || path.endsWith('/claude-tools'));
        if (!body) return { superseded: true };
      }
      if(path==='/api/browser-chats/design-observations')body=await currentDesignMetadataAuthority(body.tab_id,body);
      if(path==='/api/browser-chats/claude-limits'){body=await currentMetadataAuthority(body.tab_id,body);if(!body)return{superseded:true};if(options.designMetadataConsentEpoch!==designMetadataConsentEpoch)body={...body,metadata_consent:false,source_available:false,event_kind:'source_loss',limits:[]};}
      if (genericConsentEpoch !== designBodyConsentEpoch) {
        if (path === '/api/browser-chats/grok-history' || path === '/api/browser-chats/stream-body' || (path === '/api/browser-chats/gemini-history' || path === '/api/browser-chats/chatgpt-history')) return { superseded: true };
        if (path === '/api/browser-chats/snapshot') body = { ...stripGrokSnapshotAuthority(body), body_consent: false, body_source_epoch: undefined };
        if (['/api/browser-chats/cowork-events','/api/browser-chats/design-observations'].includes(path)) body = { ...body, content: undefined, native_title: undefined, stream_optin: false, body_consent: false, body_source_epoch: undefined };
      }
      if(path==='/api/browser-chats/design-child-request'){
        let finalTab;try{finalTab=await chrome.tabs.get(body.tab_id);}catch(_){return{superseded:true};}
        if(closedTabs.has(body.tab_id)||designProjectFromPage(finalTab?.url)!==body.project_id)return{superseded:true};
      }
      // Recheck notifications after the last awaited route read, without another
      // await before fetch. A revocation followed by re-enable is still a new epoch.
      if (path === '/api/browser-chats/claude-tools' && (options.toolBodyConsentEpoch !== designBodyConsentEpoch
        || consentObservations.get(runtime.STREAM_BODY_KEY)?.value !== true)) {
        body = { ...body, source_available: false, stream_optin: false, events: [] };
      }
      if (path === '/api/browser-chats/design-usage' && (options.designMetadataConsentEpoch !== designMetadataConsentEpoch
        || consentObservations.get(runtime.SEND_METADATA_KEY)?.value !== true)) body = runtime.metadataPayloadWhenEnabled({}, body);
      // A Cowork history's model, effort and token-count fields: the switch can turn off while this attempt awaits the
      // page's body source (currentBodyAuthority above), after the boundary read it on.
      if (path === '/api/browser-chats/cowork-events'
        && consentObservations.get(runtime.SEND_METADATA_KEY)?.value !== true) {
        body = runtime.metadataPayloadWhenEnabled({}, body);
        if (Object.hasOwn(body, 'metadata_consent')) body = { ...body, metadata_consent: false };
      }
      if((path==='/api/browser-chats/gemini-history'||path==='/api/browser-chats/chatgpt-history') && ((path.endsWith('/chatgpt-history')?options.chatgptBodyConsentEpoch:options.geminiBodyConsentEpoch)!==designBodyConsentEpoch || closedTabs.has(body.tab_id) || consentObservations.get(runtime.STREAM_BODY_KEY)?.value!==true))return{superseded:true};
      if(path==='/api/browser-chats/design-child-request'){
        if(closedTabs.has(body.tab_id))return{superseded:true};
        body=fenceDesignChildPacket(body);if(!body)return{superseded:true};
        body=stripDesignChildPermissions(body,options.designBodyConsentEpoch===designBodyConsentEpoch,
          options.designMetadataConsentEpoch===designMetadataConsentEpoch);if(!body)return{superseded:true};
      }
      if(path==='/api/browser-chats/design-observations' && options.designMetadataConsentEpoch!==designMetadataConsentEpoch)body={...body,
        metadata_consent:false,model_metadata_enabled:false,model_metadata_available:false,observations:body.observations.map(({model_selector,...o})=>o)};
      if(path.endsWith('/chatgpt-history')&&(options.chatgptMetadataConsentEpoch!==designMetadataConsentEpoch||consentObservations.get(runtime.SEND_METADATA_KEY)?.value!==true)){const{model,native_effort,metadata_source,metadata_source_epoch,...safe}=body;body={...safe,metadata_consent:false};}
      if(path.endsWith('/chatgpt-history')){let finalTab;try{finalTab=await chrome.tabs.get(body.tab_id);}catch(_){return{superseded:true};}
        if(closedTabs.has(body.tab_id)||chatgptHistorySignals.page(finalTab?.url)?.cid!==body.conversation_id||options.chatgptBodyConsentEpoch!==designBodyConsentEpoch
          ||consentObservations.get(runtime.STREAM_BODY_KEY)?.value!==true||!chatgptHistoryPacketCurrent(body))return{superseded:true};
        if(options.chatgptMetadataConsentEpoch!==designMetadataConsentEpoch||consentObservations.get(runtime.SEND_METADATA_KEY)?.value!==true){const{model,native_effort,metadata_source,metadata_source_epoch,...safe}=body;body={...safe,metadata_consent:false};}}
      if(path.endsWith('/gemini-history')){let finalTab;try{finalTab=await chrome.tabs.get(body.tab_id);}catch(_){return{superseded:true};}
        if(closedTabs.has(body.tab_id)||geminiHistorySignals.pageId(finalTab?.url)!==body.conversation_id||options.geminiBodyConsentEpoch!==designBodyConsentEpoch
          ||consentObservations.get(runtime.STREAM_BODY_KEY)?.value!==true||!geminiHistoryPacketCurrent(body))return{superseded:true};}
      if(path.endsWith('/grok-history')||path.endsWith('/snapshot')&&body.grok_history_document_epoch){
        let finalTab;try{finalTab=await chrome.tabs.get(body.tab_id);}catch(_){return{superseded:true};}
        if(path.endsWith('/grok-history')){
          if(closedTabs.has(body.tab_id)||!grokHistoryPacketCurrent(body)||grokHistorySignals.page(finalTab?.url)?.url!==body.url
            ||genericConsentEpoch!==designBodyConsentEpoch||options.grokBodyConsentEpoch!==designBodyConsentEpoch
            ||consentObservations.get(runtime.STREAM_BODY_KEY)?.value!==true||Date.now()-body.t>75000)return{superseded:true};
          if(options.grokMetadataConsentEpoch!==designMetadataConsentEpoch||consentObservations.get(runtime.SEND_METADATA_KEY)?.value!==true)body=stripGrokHistoryMetadata(body);
        }else if(grokHistorySignals.page(finalTab?.url)?.url!==body.url||genericConsentEpoch!==designBodyConsentEpoch||consentObservations.get(runtime.STREAM_BODY_KEY)?.value!==true){
          body=stripGrokSnapshotAuthority(body);
          if(genericConsentEpoch!==designBodyConsentEpoch||consentObservations.get(runtime.STREAM_BODY_KEY)?.value!==true)body={...body,body_consent:false,body_source_epoch:undefined};
        }
      }
      if(path==='/api/browser-chats/cowork-child-permission-body'){
        const packet=body,tabId=packet.metadata.tab_id,consent=beginConsentRead(),flags=consent.resolve(await consent.pending);
        if(!runtime.isStreamingEnabled(flags)||!runtime.isMetadataEnabled(flags))return{superseded:true};
        const pageUrl=await currentTabUrl(tabId);if(pageUrl!==packet.metadata.url||closedTabs.has(tabId))return{superseded:true};
        let current;try{current=await new Promise(resolve=>chrome.tabs.sendMessage(tabId,{type:'CHAT_WATCH_COWORK_PERMISSION_BODY_SOURCE'},{frameId:0},v=>{try{resolve(chrome.runtime.lastError?null:v);}catch(_){resolve(null);}}));}catch(_){return{superseded:true};}
        if(!current||Object.keys(current).some(k=>!['body_consent','body_source_epoch','metadata_consent','metadata_source_epoch','page_url'].includes(k))
          ||current.body_consent!==true||current.body_source_epoch!==packet.body_source_epoch
          ||current.metadata_consent!==true||current.metadata_source_epoch!==packet.metadata.metadata_source_epoch||current.page_url!==packet.metadata.url
          ||closedTabs.has(tabId)||genericConsentEpoch!==designBodyConsentEpoch||options.coworkBodyConsentEpoch!==designBodyConsentEpoch
          ||options.coworkMetadataConsentEpoch!==designMetadataConsentEpoch
          ||consentObservations.get(runtime.STREAM_BODY_KEY)?.value!==true||consentObservations.get(runtime.SEND_METADATA_KEY)?.value!==true)return{superseded:true};
      }
      if (path === '/api/browser-chats/gemini-limits') {
        const report = options.geminiUsageReport;
        if (!await geminiUsage?.authorize(report, body) || !geminiUsage.valid(report.ticket)) return { superseded: true };
      }
      if (path === '/api/browser-chats/snapshot' && body.provider === 'gemini' && body.metadata_consent === true && geminiUsage) {
        const account = await geminiUsage.prepare(body);
        if (options.isCurrent?.() === false || closedTabs.has(body.tab_id)) return { superseded: true };
        if (genericConsentEpoch !== designBodyConsentEpoch) body = { ...body, body_consent: false, body_source_epoch: undefined };
        if (account && geminiUsage.valid(account)) {
          body = { ...body, gemini_account_id: account.account.account_id,
            gemini_account_observed_at_ms: account.account.observed_at_ms };
          geminiAccountSnapshot = account;
        }
      }
      return fetchWithTimeout(`${credentials.apiBase}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Browser-Chat-Token': credentials.credential,
        },
        body: JSON.stringify(body),
        signal: options.signal,
      }, options.timeoutMs || REQUEST_TIMEOUT_MS);
    };
    const response = options.isCurrent && path === '/api/browser-chats/snapshot'
      ? await postCurrentChatGptSnapshot(body.tab_id, options.isCurrent, async waited => {
        // Consent and route can change while an earlier POST is in flight. Recheck at this
        // attempt's outbound boundary, after the send slot is available.
        if (waited) {
          const consent = beginConsentRead();
          const pendingConsent = await consent.pending;
          const pageUrl = body.effort || body.model ? await currentTabUrl(body.tab_id) : '';
          const stored = consent.resolve(pendingConsent);
          body = snapshotMetadataAtBoundary(body, stored, options, pageUrl);
          if (!runtime.isStreamingEnabled(stored)) body = { ...body, title: '' };
        }
        if (!options.isCurrent()) return { superseded: true };
        const response = await send();
        if (response.ok && ['chatgpt', 'claude'].includes(body.provider)) await rememberChatGptSnapshot(body);
        return response;
      }) : await send();
    if (response.superseded) return { ok: false, superseded: true };
    if (response.ok && geminiAccountSnapshot) {
      void geminiUsage.report(geminiAccountSnapshot).then(report => {
        if (report) return requestOnce(credentials, '/api/browser-chats/gemini-limits', report.payload, { geminiUsageReport: report });
      });
    }
    // The Cowork route promises admission in its JSON body. A successful HTTP transport alone
    // must not claim that a native row replaced the previous chat row.
    let admitted = response.ok, coworkReply = null;
    if (admitted && ['/api/browser-chats/cowork-events','/api/browser-chats/cowork-child-permission-body'].includes(path)) {
      try {
        const reply = await response.json();
        admitted = reply?.ok === true && !reply.ignored;
        if (path === '/api/browser-chats/cowork-events') coworkReply = reply;
      } catch (_) { admitted = false; }
    }
    return {
      ok: admitted,
      // A bound page's history post that Orchestra found unjoined, and whether the session's row still holds outstanding work
      // (server.js): the Cowork handler hands both to the page (claude-web-relay.js, cowork-chat-main.js).
      ...(admitted && coworkReply?.history_reset === true ? { history_reset: true } : {}),
      ...(admitted && typeof coworkReply?.observation_hold === 'boolean' ? { observation_hold: coworkReply.observation_hold } : {}),
      ...(options.grokReceiptRequired?{grok_snapshot_receipt_forwarded:!!body.grok_history_document_epoch}:{}),
      ...(options.geminiReceiptRequired ? { gemini_history_snapshot_accepted: admitted && (await response.json())?.gemini_history_snapshot_accepted === true } : {}),
      unauthorized: response.status === 401,
      refused: response.status === 400 || (response.ok && !admitted),
    };
  } catch (_) {
    return { ok: false, unauthorized: false, refused: false };
  }
}

function signalAborted(signal) {
  return Boolean(signal && signal.aborted);
}

// The Cowork route's words in an accepted answer (requestOnce), passed on to the Cowork handler.
function coworkAnswer(result) {
  return { ...(result.history_reset === true ? { history_reset: true } : {}),
    ...(typeof result.observation_hold === 'boolean' ? { observation_hold: result.observation_hold } : {}) };
}

// Send one request to the selected Orchestra. A failed request refreshes credentials at that
// same address and retries once; a request Orchestra itself refused (400: a stale or invalid
// observation) or one its owner abandoned is not retried.
async function deliver(path, body, options = {}) {
  let credentials = await loadCredentials();
  if (!credentials) return { ok: false, connected: false };

  let result = await requestOnce(credentials, path, body, options);
  if (result.ok) return { ok: true, connected: true, forwarded: result.forwarded !== false, ...(options.grokReceiptRequired?{grok_snapshot_receipt_forwarded:result.grok_snapshot_receipt_forwarded}: {}),
    ...(options.geminiReceiptRequired ? { gemini_history_snapshot_accepted: result.gemini_history_snapshot_accepted === true } : {}), ...coworkAnswer(result) };
  if (result.superseded) return { ok: false, superseded: true };
  if (result.refused || signalAborted(options.signal)) return { ok: false, connected: true };

  credentials = await loadCredentials(credentials);
  if (!credentials) return { ok: false, connected: false };
  if (signalAborted(options.signal)) return { ok: false, connected: true };
  result = await requestOnce(credentials, path, body, options);
  if (result.ok) return { ok: true, connected: true, forwarded: result.forwarded !== false, ...(options.grokReceiptRequired?{grok_snapshot_receipt_forwarded:result.grok_snapshot_receipt_forwarded}: {}),
    ...(options.geminiReceiptRequired ? { gemini_history_snapshot_accepted: result.gemini_history_snapshot_accepted === true } : {}), ...coworkAnswer(result) };
  if (result.superseded) return { ok: false, superseded: true };
  if (result.unauthorized && cachedCredentials === credentials) cachedCredentials = null;
  return { ok: false, connected: true };
}

async function persistStatus(nextStatus) {
  currentStatus = runtime.sanitizeStatus(nextStatus);
  try {
    await chrome.storage.session.set({ [STORAGE_KEYS.publicStatus]: currentStatus });
  } catch (_) {
    // The in-memory status remains safe and available to the popup.
  }
}

async function restoreStatus() {
  try {
    const stored = await chrome.storage.session.get([STORAGE_KEYS.publicStatus]);
    currentStatus = runtime.sanitizeStatus(stored[STORAGE_KEYS.publicStatus]);
  } catch (_) {
    currentStatus = runtime.defaultStatus();
  }
}

function extensionVersion() {
  try {
    return String((chrome.runtime.getManifest() || {}).version || '');
  } catch (_) {
    return '';
  }
}

async function updateDeliveryStatus(snapshot, delivery) {
  const provider = runtime.PROVIDERS.find((candidate) => candidate.id === snapshot.provider);
  await persistStatus({
    connectionState: delivery.connected
      ? runtime.CONNECTION_STATES.connected
      : runtime.CONNECTION_STATES.disconnected,
    deliveryState: delivery.ok
      ? runtime.DELIVERY_STATES.delivered
      : runtime.DELIVERY_STATES.error,
    provider: provider ? provider.id : '',
    chatState: runtime.deriveChatState({
      supported: Boolean(provider),
      generating: snapshot.generating,
      needsInput: snapshot.needs_input,
    }),
    taskAssociated: false,
  });
}

// Claude web deliveries update only the popup's connection and delivery lines, and only when
// they change.
function recordClaudeWebDelivery(delivery) {
  const connectionState = delivery.connected
    ? runtime.CONNECTION_STATES.connected
    : runtime.CONNECTION_STATES.disconnected;
  const deliveryState = delivery.ok ? runtime.DELIVERY_STATES.delivered : runtime.DELIVERY_STATES.error;
  if (currentStatus.connectionState === connectionState && currentStatus.deliveryState === deliveryState) return;
  persistStatus({ ...currentStatus, connectionState, deliveryState }).catch(() => {});
}

// The persisted check of the live reply streaming opt-in before any page text is sent: a Claude
// Code turn's content, or a Design or Cowork page title. The relay checks it first; this is the
// second check.
async function streamBodyOptedIn() {
  const consent = beginConsentRead([runtime.STREAM_BODY_KEY]);
  return runtime.isStreamingEnabled(consent.resolve(await consent.pending));
}

// Whether content-watch.js reports chat state from this page: a supported chat site, except the
// Claude Code, Design and Cowork pages, which have observers of their own.
function isChatPage(rawUrl) {
  return Boolean(runtime.providerFromUrl(rawUrl)) && !runtime.claudeWebSurfaceFromUrl(rawUrl);
}

// The tab's address now, or '' when Chrome cannot say (the tab closed, for example).
async function currentTabUrl(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    return tab && typeof tab.url === 'string' ? tab.url : '';
  } catch (_) {
    return '';
  }
}

// A chat row in Orchestra belongs to the page that reported it, and only a later report from that
// tab replaces it. When the tab moves to a Claude Code, Design or Cowork page (content-watch.js
// reports nothing there) or off the chat sites, no report follows, so the row would keep its last
// state: "generating" when the move came mid-reply. The worker clears it instead.
// - Still on claude.ai: the tab's row becomes "no chat here", the same snapshot content-watch.js
//   sends from a claude.ai page that shows no chat. A tab close would also retire the Code or
//   Design observer that is starting in that tab.
// - Off the chat sites: the tab close that the next tab sync would send anyway.
// Leaving a chat is not a finish: nothing is completed, and a task watching that chat keeps
// waiting until the chat is seen again.
//
// The worker's memory of a tab (tabStates) does not survive Chrome stopping the worker, which it
// does after about 30 s without events; content-watch.js reports only changes, so a long reply is
// enough. A move to a Code or Design page therefore clears the tab's row even when the worker
// remembers none: there the tab's row can only be a chat's, or a Cowork task's the tab no longer
// shows (Code and Design rows are kept apart from it, and the Cowork applier ignores a missing row).
// Once per move there, not on every address change inside those pages. A confirmed Cowork
// owner keeps its row only while that exact session is current. The conditional Cowork clear
// removes its ordinary row without touching a newly admitted Code or Design watch.
const chatRowsCleared = new Set();
async function clearChatRowIfLeft(tabId, rawUrl, inTabPostLane = false) {
  const url = rawUrl === undefined ? await currentTabUrl(tabId) : String(rawUrl || '');
  if (closedTabs.has(tabId) || !url) return;
  const surface = runtime.claudeWebSurfaceFromUrl(url);
  const coworkOwner = await admittedCowork(tabId);
  if (rawUrl !== undefined && (coworkOwner || surface === 'cowork')
      && await currentTabUrl(tabId) !== url) return;
  // A bound chat (a claude.ai/chat page claude.ai turned into the owner's Cowork session) shows that session as its /cowork page does.
  const coworkSession = (surface === 'cowork' && coworkSignals.pageSessionId(url)) || coworkOwnerSession(coworkOwner, url);
  if (isChatPage(url) && !coworkOwner) return;
  if (coworkSession && coworkOwner?.sessionId === coworkSession) return;
  const hadChatGpt = chatGptReports.has(tabId) || chatGptTabPosts.has(tabId);
  const report = chatGptReports.get(tabId);
  if (!report?.routeUrl || !sameEffortRoute(report.provider, report.routeUrl, url)) chatGptReports.delete(tabId);
  if (!tabStates.has(tabId)
    && !hadChatGpt
    && !coworkOwner
    && (chatRowsCleared.has(tabId) || !['code', 'design', 'cowork'].includes(surface))) return;
  tabStates.delete(tabId);
  const cleanup = async () => {
    const liveUrl = await currentTabUrl(tabId);
    if ((coworkOwner || surface === 'cowork') && liveUrl !== url) return;
    const currentOwner = await admittedCowork(tabId);
    if (coworkSession && currentOwner?.sessionId === coworkSession) return;
    if (coworkOwner && currentOwner?.sessionId !== coworkOwner.sessionId) return;
    const liveSurface = runtime.claudeWebSurfaceFromUrl(liveUrl);
    const provider = ['code', 'design', 'cowork'].includes(liveSurface)
      ? runtime.providerFromUrl(liveUrl) : null;
    const delivery = coworkOwner
      ? await deliver('/api/browser-chats/cowork-row-clear', {
        tab_id: tabId, session_id: coworkOwner.sessionId,
      }) : provider
      ? await deliver('/api/browser-chats/snapshot', {
        tab_id: tabId,
        extension_version: extensionVersion(),
        ...runtime.sanitizeSnapshot({ provider: provider.id }),
      }, { clearChatRowRoute: liveUrl }) : await deliver('/api/browser-chats/tab-closed', { tab_id: tabId });
    if (delivery.ok) {
      if (provider) chatRowsCleared.add(tabId);
      await forgetChatGptEffort(tabId);
      await forgetCowork(tabId);
    }
    return delivery;
  };
  // Queue at the route observation, before credential discovery or another tab report can run.
  if (!inTabPostLane && (hadChatGpt || surface === 'cowork' || coworkOwner)) await queueChatGptTabPost(tabId, cleanup);
  else await cleanup();
}

async function handleStateMessage(message, sender) {
  const tabId = sender.tab && sender.tab.id;
  if (!Number.isInteger(tabId)) return { ok: false };
  const original=message.payload||{},pair=original.grok_native_dom_pair;
  const nativeGrok=original.provider==='grok'&&!!original.grok_history_document_epoch;
  if(nativeGrok&&(sender.frameId!==0||!grokHistorySignals.rootAliases(original,String(original.conversation_id||'').trim().toLowerCase(),pair?.native_query_id,pair?.native_response_id)))return{ok:false,error:'Foreign Grok native DOM receipt owner'};
  const snapshot = {...runtime.sanitizeSnapshot({ ...original, url: sender.tab?.url }),
    ...(nativeGrok?{grok_native_dom_pair:pair,grok_history_document_epoch:original.grok_history_document_epoch,grok_history_source_available:original.grok_history_source_available,url:original.url}:{})};
  if (!snapshot.provider) return { ok: false };
  // A claude.ai/chat page bound to its Cowork session is that session's page (content-watch.js sends no snapshot there): a
  // snapshot from it that was on its way when the page became bound is not delivered, so it cannot replace the Cowork row.
  if (snapshot.provider === 'claude' && coworkOwnerSession(await admittedCowork(tabId), sender.tab?.url)
    && !coworkSignals.pageSessionId(sender.tab?.url)) return { ok: false };
  const nativeGeminiReceipt = snapshot.provider === 'gemini' && original.gemini_history_snapshot_receipt_requested === true;
  const geminiDOMWork = snapshot.provider === 'gemini' && original.gemini_dom_working === true
    && sender.frameId === 0 && snapshot.generating && snapshot.body_consent && snapshot.gemini_response_id
    && geminiHistorySignals?.pageId(sender.tab?.url) === snapshot.conversation_id;
  if (nativeGeminiReceipt && (sender.frameId !== 0 || !snapshot.conversation_id
    || geminiHistorySignals.pageId(sender.tab?.url) !== snapshot.conversation_id || snapshot.body_consent !== true
    || !snapshot.gemini_completion_response_id)) return { ok: false };
  if (closedTabs.has(tabId)) return { ok: false };
  const sourceChatGptRoute = effortRoute(snapshot.provider, sender.tab?.url);
  const report = (snapshot.provider === 'chatgpt' || (['gemini', 'grok'].includes(snapshot.provider) && snapshot.model)
      || (snapshot.provider === 'claude' && (snapshot.effort || snapshot.model
        || chatGptReports.get(tabId)?.provider === 'claude')))
    ? { provider: snapshot.provider, effortRevoked: false,
      routeUrl: sourceChatGptRoute?.conversationId === snapshot.conversation_id ? sourceChatGptRoute.url : '',
      conversationId: snapshot.conversation_id } : null;
  const followingChatGpt = !report && (chatGptReports.has(tabId) || chatGptTabPosts.has(tabId));
  if (followingChatGpt) chatGptReports.delete(tabId);
  if (report) chatGptReports.set(tabId, report);
  const isCurrent = () => !report || chatGptReports.get(tabId) === report;
  const coworkReportsBefore = coworkReports.get(tabId);
  // A snapshot sent just before its tab left the chat page can arrive after the move. It is not
  // delivered: it would bring back the row the move cleared.
  const pageUrl = await currentTabUrl(tabId);
  if (closedTabs.has(tabId)) return { ok: false };
  if (!isCurrent()) return { ok: true };
  if (report && !pageUrl) return { ok: false };
  if (pageUrl && !isChatPage(pageUrl)) {
    await clearChatRowIfLeft(tabId, pageUrl);
    return { ok: false };
  }

  const stateBody = {
    tab_id: tabId,
    extension_version: extensionVersion(),
    ...snapshot,
    ...(nativeGeminiReceipt ? { gemini_history_snapshot_receipt_requested: true } : {}),
    ...(geminiDOMWork ? { gemini_dom_working: true } : {}),
    ...(snapshot.provider === 'gemini' && original.gemini_research_active === true ? { gemini_research_active: true } : {}),
    ...(snapshot.provider === 'gemini' && original.gemini_research_complete === true ? { gemini_research_complete: true } : {}),
  };
  const route = effortRoute(snapshot.provider, pageUrl);
  if (!route || route.conversationId !== snapshot.conversation_id) { delete stateBody.effort; delete stateBody.model; delete stateBody.model_source; delete stateBody.model_label; }
  else stateBody.url = route.url;
  if (snapshot.model && ['gemini', 'grok'].includes(snapshot.provider)) {
    const selected = runtime.browserModelForSnapshot({ ...snapshot, url: pageUrl }, snapshot.conversation_id);
    if (selected) { Object.assign(stateBody, selected); const u = new URL(pageUrl); stateBody.url = u.origin + u.pathname; }
  }
  if(nativeGrok)stateBody.url=original.url;
  if (geminiDOMWork) {
    if (geminiHistorySignals.pageId(pageUrl) !== snapshot.conversation_id) return { ok: false };
    stateBody.url = 'https://gemini.google.com/app/' + snapshot.conversation_id;
  }
  const post = async () => {
    if (closedTabs.has(tabId)) return { ok: false, superseded: true };
    const delivery = await deliver('/api/browser-chats/snapshot', stateBody,
      { ...(report?{isCurrent,isEffortCurrent:()=>!report.effortRevoked}:{}),...(nativeGrok?{grokReceiptRequired:true}:{}),
        ...(nativeGeminiReceipt ? { geminiReceiptRequired: true } : {}) });
    if (delivery.ok && followingChatGpt) await forgetChatGptEffort(tabId);
    if (delivery.ok) await forgetCowork(tabId);
    return delivery;
  };
  const delivery = await (report ? post() : queueChatGptTabPost(tabId, post));
  if (!isCurrent() || delivery.superseded) return { ok: !nativeGrok };
  await updateDeliveryStatus(snapshot, delivery);
  if (!isCurrent()) return { ok: true };
  if (!delivery.ok || nativeGrok && !delivery.grok_snapshot_receipt_forwarded
    || nativeGeminiReceipt && !delivery.gemini_history_snapshot_accepted) return { ok: false };

  const previous = tabStates.get(tabId) || { generating: false, conversationId: '' };
  const conversationId = snapshot.conversation_id || previous.conversationId;
  if (conversationId && snapshot.cancel_signal) {
    await deliver('/api/browser-chats/cancel', {
      provider: snapshot.provider,
      conversation_id: conversationId,
      ...(snapshot.provider === 'gemini' ? { tab_id: tabId } : {}),
    });
  } else if (conversationId && (snapshot.completion_signal || (previous.generating && !snapshot.generating))) {
    await deliver('/api/browser-chats/complete', {
      provider: snapshot.provider,
      conversation_id: conversationId,
    });
  }
  // A Cowork task that reported while this snapshot was on its way owns the tab's row now.
  if (!isCurrent()) return { ok: true };
  if (coworkReports.get(tabId) !== coworkReportsBefore) return { ok: true };
  chatRowsCleared.delete(tabId);
  tabStates.set(tabId, {
    generating: snapshot.generating,
    conversationId,
    snapshot,
  });
  // The tab may have left the chat page while this snapshot was on its way, before the worker
  // held any row to clear for it.
  await clearChatRowIfLeft(tabId);
  if (nativeGeminiReceipt) {
    const current = !closedTabs.has(tabId) && geminiHistorySignals.pageId(await currentTabUrl(tabId)) === snapshot.conversation_id;
    return current ? { ok: true, gemini_history_snapshot_accepted: true } : { ok: false };
  }
  return { ok: true };
}

async function handleAssistantContent(message, sender) {
  const tabId = sender.tab && sender.tab.id;
  if (!Number.isInteger(tabId)) return { ok: false, forwarded: false };
  const raw = message.payload || {}, geminiDOM = geminiHistorySignals?.normalizeDOMBody(raw);
  if (geminiDOM === null || geminiDOM && (sender.frameId !== 0 || geminiHistorySignals.pageId(sender.tab?.url) !== raw.conversation_id
    || geminiHistorySignals.pageId(await currentTabUrl(tabId)) !== raw.conversation_id)) return { ok: false, forwarded: false };
  const consent = beginConsentRead([runtime.STREAM_BODY_KEY]);
  const stored = consent.resolve(await consent.pending);
  const payload = runtime.assistantPayloadWhenEnabled(stored, raw);
  if (!payload) return { ok: true, forwarded: false };
  const delivery = await deliver('/api/browser-chats/stream-body', {
    tab_id: tabId,
    ...payload,
    ...(geminiDOM || {}),
  });
  return { ok: delivery.ok, forwarded: delivery.ok && delivery.forwarded !== false };
}

function sendTabMessage(tabId, message) {
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, message, (response) => {
      try {
        if (chrome.runtime.lastError) {
          resolve(null);
          return;
        }
      } catch (_) {
        resolve(null);
        return;
      }
      resolve(response || null);
    });
  });
}

function isClaudeOrigin(rawUrl) {
  try {
    return new URL(String(rawUrl || '')).origin === 'https://claude.ai';
  } catch (_) {
    return false;
  }
}

// Which claude.ai page scripts already run in this tab's page: the Cowork and tool observers, and
// the bound-chat Cowork observer (0.6.0).
async function claudeWebPageScriptsPresent(tabId) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: () => [typeof globalThis.__orchestraCoworkWatchCleanup === 'function'
      && typeof globalThis.__orchestraClaudeBrowserToolCleanup === 'function',
    typeof globalThis.__orchestraCoworkChatCleanup === 'function'],
  });
  const result = results && results[0] && results[0].result;
  return { observers: Array.isArray(result) && result[0] === true, chat: Array.isArray(result) && result[1] === true };
}

// A tab opened before the extension was installed or updated has none of its scripts (or old
// ones). Each isolated script answers a ping with the runtime revision; a missing or old answer
// re-injects it.
async function ensureTabRuntime(tab) {
  if (!tab || !Number.isInteger(tab.id) || !runtime.providerFromUrl(tab.url)) return;
  // grok.com is not watched (browser-grok is archived; no host permission): nothing is injected there.
  if (runtime.providerFromUrl(tab.url).id === 'grok') return;
  if (isClaudeOrigin(tab.url)) {
    const relay = await sendTabMessage(tab.id, { type: 'CHAT_WATCH_CLAUDE_WEB_PING' });
    if (!relay || relay.revision !== runtime.RUNTIME_REVISION) {
      try {
        // On a fresh page load Chrome can report the tab complete before the declared relay has
        // loaded, while the declared page scripts are already running and may be holding the
        // task's first history. Those are never replaced; page scripts are injected only into a
        // page that has none (a tab opened before the extension was installed).
        const present = await claudeWebPageScriptsPresent(tab.id);
        if (!present.observers || !present.chat) {
          // Page scripts first, so they are listening when the relay announces watching is on. A page
          // that runs the older observers gets only the bound-chat observer; that observer replaces
          // any copy of itself it finds.
          await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            files: present.observers ? [...CLAUDE_CHAT_PAGE_FILES] : [...CLAUDE_WEB_PAGE_FILES],
            world: 'MAIN',
          });
        }
        // A relay injected here is replaced by the declared one if that loads later.
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          files: [...CLAUDE_WEB_RELAY_FILES],
        });
      } catch (_) {
        // Restricted or not-yet-ready pages receive the declared scripts on their next refresh.
      }
    }
  }
  const response = await sendTabMessage(tab.id, { type: 'CHAT_WATCH_RUNTIME_PING' });
  if (response && response.revision === runtime.RUNTIME_REVISION) return;
  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ['runtime-contract.js', 'claude-body-association.js', 'content-watch.js'],
    });
  } catch (_) {
    // Restricted or not-yet-ready pages receive the declared scripts on their next refresh.
  }
}

async function ensureProviderTabs() {
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ url: PROVIDER_TAB_PATTERNS });
  } catch (_) {
    return;
  }
  await Promise.all((tabs || []).map((tab) => ensureTabRuntime(tab)));
}

async function synchronizeOpenTabs() {
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ url: PROVIDER_TAB_PATTERNS });
  } catch (_) {
    return;
  }
  const tabIds = (tabs || []).map((tab) => tab.id).filter(Number.isInteger);
  await deliver('/api/browser-chats/tabs-sync', { tab_ids: tabIds });
}

async function statusForActiveTab() {
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  } catch (_) {
    return runtime.sanitizeStatus(currentStatus);
  }
  const tab = tabs[0];
  const provider = tab && runtime.providerFromUrl(tab.url);
  // A grok.com tab is not watched (browser-grok is archived): the popup states it as unsupported.
  if (!provider || provider.id === 'grok') {
    return runtime.sanitizeStatus({
      ...currentStatus,
      provider: '',
      surface: '',
      chatState: runtime.CHAT_STATES.unsupported,
      taskAssociated: false,
    });
  }
  const surface = provider.id === 'claude' ? runtime.claudeWebSurfaceFromUrl(tab.url) : '';
  // A claude.ai/code page (since 2026-11-18) and a standalone Claude Design page (since 2026-11-19) are not watched: the popup
  // states them as unsupported.
  if (surface === 'code' || surface === 'design') {
    return runtime.sanitizeStatus({
      ...currentStatus,
      provider: '',
      surface: '',
      chatState: runtime.CHAT_STATES.unsupported,
      taskAssociated: false,
    });
  }
  if (surface) {
    return runtime.sanitizeStatus({
      ...currentStatus,
      provider: provider.id,
      surface,
      chatState: runtime.CHAT_STATES.watching,
      taskAssociated: false,
    });
  }
  const tabState = tabStates.get(tab.id);
  const snapshot = tabState && tabState.snapshot;
  return runtime.sanitizeStatus({
    ...currentStatus,
    provider: provider.id,
    surface: '',
    chatState: runtime.deriveChatState({
      supported: true,
      generating: Boolean(snapshot && snapshot.generating),
      needsInput: Boolean(snapshot && snapshot.needs_input),
    }),
    taskAssociated: false,
  });
}

async function initializeRuntime() {
  await restoreStatus();
  // Missing/malformed consent is already OFF. A read-then-write default could overwrite a
  // user's concurrent grant, so initialization never writes either preference.
  const credentials = await loadCredentials();
  await persistStatus({
    ...currentStatus,
    connectionState: credentials
      ? runtime.CONNECTION_STATES.connected
      : runtime.CONNECTION_STATES.disconnected,
  });
  await Promise.all([ensureProviderTabs(), synchronizeOpenTabs()]);
}

chrome.runtime.onInstalled.addListener(() => {
  initializeRuntime().catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  initializeRuntime().catch(() => {});
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') return false;

  if (message.type === 'CHAT_WATCH_GET_STATUS') {
    statusForActiveTab().then(sendResponse).catch(() => {
      sendResponse(runtime.sanitizeStatus(currentStatus));
    });
    return true;
  }

  if (message.type === 'CHAT_WATCH_STATE' || message.type === 'CHAT_WATCH_STREAM_BODY') {
    const operation = () => message.type === 'CHAT_WATCH_STATE'
      ? handleStateMessage(message, sender) : handleAssistantContent(message, sender);
    const tabId = sender.tab?.id;
    const pending = message.payload?.provider === 'gemini' && Number.isInteger(tabId)
      ? orderedP29Post(p29ToolQueues, tabId, operation) : operation();
    pending.then(sendResponse).catch(() => sendResponse({ ok: false, forwarded: false }));
    return true;
  }

  return false;
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (typeof changeInfo.url === 'string') {
    const report = chatGptReports.get(tabId);
    if (report && runtime.providerFromUrl(changeInfo.url)?.id === report.provider) {
      const next = effortRoute(report.provider, changeInfo.url);
      if (!next || next.conversationId !== report.conversationId
          || (report.routeUrl && !sameEffortRoute(report.provider, next.url, report.routeUrl))) {
        if (report.provider === 'claude' && runtime.claudeWebSurfaceFromUrl(changeInfo.url)) {
          clearChatRowIfLeft(tabId, changeInfo.url).catch(() => {});
        } else {
          chatGptReports.delete(tabId);
          tabStates.delete(tabId);
          queueChatGptTabPost(tabId, async () => {
            const delivery = await deliver('/api/browser-chats/tab-closed', { tab_id: tabId });
            if (delivery.ok) await forgetChatGptEffort(tabId);
          }).catch(() => {});
        }
      }
    } else {
      if (!report && !tabStates.has(tabId) && !runtime.claudeWebSurfaceFromUrl(changeInfo.url)) {
        // A navigation can also wake a worker whose page and in-memory row were suspended.
        // Reserve the tab lane before a new provider report can replace the old ChatGPT row.
        queueChatGptTabPost(tabId, async () => {
          if (closedTabs.has(tabId)) return;
          let served;
          try { served = (await chrome.storage.session.get(servedEffortKey(tabId)))[servedEffortKey(tabId)]; }
          catch (_) { return; }
          if (!served?.effort || !['chatgpt', 'claude'].includes(served.provider) || served.tab_id !== tabId
              || sameEffortRoute(served.provider, await currentTabUrl(tabId), served.url)) return;
          const current = tabStates.get(tabId)?.snapshot;
          if (current && current.provider !== served.provider) return;
          const delivery = await deliver('/api/browser-chats/tab-closed', { tab_id: tabId });
          if (delivery.ok) await forgetChatGptEffort(tabId);
        }).catch(() => {});
      }
      clearChatRowIfLeft(tabId, changeInfo.url).catch(() => {});
    }
  }
  if (changeInfo.status !== 'complete') return;
  ensureTabRuntime({ ...tab, id: tabId }).catch(() => {});
});

chrome.tabs.onRemoved.addListener((tabId) => {
  closedTabs.add(tabId);
  chatGptReports.delete(tabId);
  tabStates.delete(tabId);
  chatRowsCleared.delete(tabId);
  queueChatGptTabPost(tabId, async () => {
    await deliver('/api/browser-chats/tab-closed', { tab_id: tabId });
    await forgetChatGptEffort(tabId);
    await forgetCowork(tabId);
  }).catch(() => {});
});
chrome.tabs.onCreated?.addListener(tab => {
  if (!Number.isInteger(tab?.id)) return;
  closedTabs.delete(tab.id);
  queueChatGptTabPost(tab.id, async () => {
    await forgetChatGptEffort(tab.id);
    await forgetCowork(tab.id);
  }).catch(() => {});
});

// A claude.ai page address without its query or fragment, for Design and Cowork alike.
// Those belong to the page and can name what is open (Design adds `?file=<file name>`); Orchestra
// identifies a task by origin and path only. The relay strips them first; this is the second check.
function claudePageAddress(raw) {
  try {
    const url = new URL(String(raw || ''));
    return url.origin + url.pathname;
  } catch (_) {
    return '';
  }
}
// ── Claude Design ────────────────────────────────────────────────────────────────────────────
const coworkPostQueues = new Map();
function designProjectFromPage(raw) {
  try { const u = new URL(raw); return u.origin === 'https://claude.ai'
    ? u.pathname.match(/^\/design\/p\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/?$/i)?.[1].toLowerCase() || '' : '';
  } catch { return ''; }
}
const p29MetadataQueues = new Map(), p29ToolQueues = new Map(), p29ToolOwners = new Map();
// Exact captured Design owner withdrawals fence already-running posts as soon as
// ingress is validated. The final clamp is synchronous after the last await.
const designChildRetirements = new Map();
let designChildRetirementOverflowUntil = 0;
function designChildRetirementKey(p){return JSON.stringify([p.tab_id,designChildAuthority.tuple(p)]);}
function fenceDesignChildPacket(p){
  const retired=designChildRetirements.get(designChildRetirementKey(p));
  if(p.source_available&&(retired?.source||Date.now()<=designChildRetirementOverflowUntil))return null;
  return designChildWire.normalize({...p,stream_optin:p.stream_optin&&!retired?.body,metadata_enabled:p.metadata_enabled&&!retired?.metadata,
    ...(retired?.response?{response_source_available:false}:{})},{tab:true});
}
function orderedP29Post(queues, tabId, operation) {
  if (queues.size > 200 && !queues.has(tabId)) return Promise.resolve({ ok: false, error: 'Source queue full' });
  const previous = queues.get(tabId) || Promise.resolve();
  const pending = previous.catch(() => {}).then(operation); queues.set(tabId, pending);
  pending.finally(() => { if (queues.get(tabId) === pending) queues.delete(tabId); }).catch(() => {});
  return pending;
}

chrome.runtime.onMessage.addListener((message,sender,sendResponse)=>{
  if(message?.type!=='CLAUDE_BROWSER_LIMITS')return false;
  const tabId=sender.tab?.id,p=claudeToolSignals?.normalizeLimitPacket({...message.payload,tab_id:tabId},{requireTab:true});
  if(sender.frameId!==0||!p||claudeToolSignals.pageId(sender.tab?.url||sender.url)!==p.conversation_id){sendResponse({ok:false,error:'Exact native quota source required'});return false;}
  const capturedEpoch=designMetadataConsentEpoch;
  orderedP29Post(p29MetadataQueues,tabId,async()=>{
    let tab;try{tab=await chrome.tabs.get(tabId);}catch(_){return{ok:false};}
    if(closedTabs.has(tabId)||claudeToolSignals.pageId(tab?.url)!==p.conversation_id)return{ok:false};
    let body=await currentMetadataAuthority(tabId,p);if(!body)return{ok:false};
    const delivery=await deliver('/api/browser-chats/claude-limits',body,{designMetadataConsentEpoch:capturedEpoch});return{ok:delivery.ok};
  }).then(sendResponse,()=>{try{sendResponse({ok:false});}catch(_){}});return true;
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== 'CLAUDE_BROWSER_TOOLS') return false;
  const tabId = sender.tab?.id, contentEpoch = designBodyConsentEpoch;
  const payload = claudeToolSignals?.normalizePacket({ ...message.payload, tab_id: tabId }, { requireTab: true });
  const owner = p29ToolOwners.get(tabId), lost = payload && !payload.stream_optin;
  if (sender.frameId !== 0 || !payload || lost && (!owner || owner.conversation_id !== payload.conversation_id
      || owner.source_epoch !== payload.source_epoch || owner.request_id !== payload.request_id)
      || !lost && claudeToolSignals.pageId(sender.tab?.url || sender.url) !== payload.conversation_id) {
    sendResponse({ ok: false, error: 'Invalid exact Claude tool source' }); return false;
  }
  orderedP29Post(p29ToolQueues, tabId, async () => {
    let current; try { current = await chrome.tabs.get(tabId); } catch (_) { return { ok: false }; }
    if (!lost && claudeToolSignals.pageId(current?.url) !== payload.conversation_id) return { ok: false, error: 'Claude chat changed' };
    if (Date.now() - payload.t > 75000 || payload.t - Date.now() > 2000) return { ok: false, error: 'Expired native tool frame' };
    const body = { ...payload, source_available: payload.stream_optin && payload.source_available };
    if (!lost) { p29ToolOwners.delete(tabId); p29ToolOwners.set(tabId, { conversation_id: payload.conversation_id,
      source_epoch: payload.source_epoch, request_id: payload.request_id }); while (p29ToolOwners.size > 200) p29ToolOwners.delete(p29ToolOwners.keys().next().value); }
    const result = await deliver('/api/browser-chats/claude-tools', body, { timeoutMs: CLAUDE_WEB_TIMEOUT_MS, toolBodyConsentEpoch: contentEpoch }); return { ok: result.ok };
  }).then(sendResponse, () => { try { sendResponse({ ok: false }); } catch (_) {} });
  return true;
});

// ── Claude Cowork in the browser ─────────────────────────────────────────────────────────────

async function currentCoworkPermissionAuthority(tabId, payload) {
  const normalized=coworkSignals?.normalizeChildPermissionPacket({...payload,tab_id:tabId},{requireTab:true});
  if(!normalized||closedTabs.has(tabId))return null;
  const flags=await chrome.storage.local.get(runtime.SEND_METADATA_KEY);
  const url=await currentTabUrl(tabId);
  if(closedTabs.has(tabId)||url!==normalized.url||coworkSignals.pageSessionId(url)!==normalized.session_id
    ||runtime.isMetadataEnabled(flags)!==normalized.metadata_consent)return null;
  // The isolated document read is last: no awaited tab/config work follows it.
  let current;
  try {current=await new Promise(resolve=>chrome.tabs.sendMessage(tabId,{type:'CHAT_WATCH_METADATA_SOURCE'},{frameId:0},value=>{
    try{resolve(chrome.runtime.lastError?null:value);}catch(_){resolve(null);}
  }));}catch(_){return null;}
  if(closedTabs.has(tabId)||!current||Object.keys(current).some(k=>!['metadata_consent','metadata_source_epoch','page_url'].includes(k))
    ||current.metadata_consent!==normalized.metadata_consent||current.metadata_source_epoch!==normalized.metadata_source_epoch
    ||current.page_url!==normalized.url||coworkSignals.pageSessionId(current.page_url)!==normalized.session_id)return null;
  return normalized;
}

async function currentCoworkQueryLimitAuthority(tabId, payload) {
  const normalized=coworkSignals?.normalizeQueryLimitPacket({...payload,tab_id:tabId},{requireTab:true});
  if(!normalized||closedTabs.has(tabId))return null;
  // A /cowork/<cse> page is its own session's; a bound /chat page's packet names its chat's binding (cowork-chat-main.js).
  const pageSession=url=>coworkSignals.boundPageSessionId(url,normalized.chat_binding);
  const flags=await chrome.storage.local.get(runtime.SEND_METADATA_KEY);
  const url=await currentTabUrl(tabId);
  if(closedTabs.has(tabId)||url!==normalized.url||pageSession(url)!==normalized.session_id
    ||runtime.isMetadataEnabled(flags)!==normalized.metadata_consent)return null;
  // The isolated document read is last: no awaited tab/config work follows it.
  let current;
  try {current=await new Promise(resolve=>chrome.tabs.sendMessage(tabId,{type:'CHAT_WATCH_METADATA_SOURCE'},{frameId:0},value=>{
    try{resolve(chrome.runtime.lastError?null:value);}catch(_){resolve(null);}
  }));}catch(_){return null;}
  if(closedTabs.has(tabId)||!current||Object.keys(current).some(k=>!['metadata_consent','metadata_source_epoch','page_url'].includes(k))
    ||current.metadata_consent!==normalized.metadata_consent||current.metadata_source_epoch!==normalized.metadata_source_epoch
    ||current.page_url!==normalized.url||pageSession(current.page_url)!==normalized.session_id)return null;
  return normalized;
}

// A bound /chat page's metadata consent (cowork-chat-main.js), under which its session's turn results' cost statements ride
// (cowork-watch-signals.js projectResultCost; Orchestra serves the turn's tokens and cost only from a post stating it). The
// relay's statement stands only while the metadata switch is on and the page's document still states that consent revision
// (CHAT_WATCH_METADATA_SOURCE); otherwise the post carries no cost statement and states the consent off. An unanswered document
// read states nothing about the consent: the post goes without the statement and without costs, and Orchestra keeps what it held.
async function currentCoworkMetadataAuthority(tabId, payload) {
  const withoutCosts = out => ({ ...out, events: Array.isArray(out.events) ? out.events.map(coworkSignals.withoutResultCost) : out.events });
  if (!Object.hasOwn(payload, 'metadata_consent')) return withoutCosts(payload);
  if (payload.metadata_consent !== true) return withoutCosts({ ...payload, metadata_consent: false });
  const consent = beginConsentRead([runtime.SEND_METADATA_KEY]);
  if (!runtime.isMetadataEnabled(consent.resolve(await consent.pending))) return withoutCosts({ ...payload, metadata_consent: false });
  let current;
  try { current = await new Promise(resolve => chrome.tabs.sendMessage(tabId, { type: 'CHAT_WATCH_METADATA_SOURCE' }, { frameId: 0 }, value => {
    try { resolve(chrome.runtime.lastError ? null : value); } catch (_) { resolve(null); }
  })); } catch (_) { current = null; }
  if (!current) { const { metadata_consent, metadata_source_epoch, ...unstated } = payload; return withoutCosts(unstated); }
  return current.metadata_consent === true && current.metadata_source_epoch === payload.metadata_source_epoch
    ? payload : withoutCosts({ ...payload, metadata_consent: false });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.type !== 'COWORK_EVENTS') return false;
  const p = message.payload || {};
  const tabId = sender.tab && sender.tab.id;
  let senderOrigin = '';
  try { senderOrigin = new URL(sender.url || (sender.tab && sender.tab.url) || '').origin; } catch (_) {}
  // A /cowork/<cse> page is its own session; a /chat/<uuid> page only through the binding beside its packet (cowork-chat-main.js:
  // the page's own responses state that claude.ai turned the chat into that session).
  const binding = coworkSignals && !coworkSignals.pageSessionId(p.url) ? coworkSignals.cleanChatBinding(p.chat_binding) : null;
  const withdrawn = !!binding && p.chat_binding_withdrawn === true;
  const pageSession = url => binding ? coworkSignals.boundPageSessionId(url, binding) : coworkSignals.pageSessionId(url);
  const sessionId = coworkSignals && pageSession(p.url);
  // The tab's current URL is authoritative, exactly as on the Code route: after an in-app
  // (pushState) move — /new -> /cowork/local_… -> /cowork/cse_… on a fresh send, or a sidebar
  // click into a session — the sender's frame URL can still name the page the content script was
  // injected on. Foreign drift is refused: the batch must name the exact session the tab now shows.
  const senderPageUrl = (sender.tab && sender.tab.url) || sender.url || '';
  if (!Number.isInteger(tabId) || senderOrigin !== 'https://claude.ai'
    || p.provider !== 'claude' || !sessionId || sessionId !== p.session_id
    || pageSession(senderPageUrl) !== sessionId
    || !Array.isArray(p.events) || p.events.length > coworkSignals.MAX_EVENTS) {
    sendResponse({ ok: false, error: 'invalid Cowork source' });
    return false;
  }
  if (binding) { boundChatSessions.delete(binding.chat_id); boundChatSessions.set(binding.chat_id, binding.session_id);
    while (boundChatSessions.size > 200) boundChatSessions.delete(boundChatSessions.keys().next().value); }
  // Admission, rather than receipt of this message, decides which row owns the tab.
  const title = typeof p.title === 'string' ? p.title.slice(0, 500) : '';
  const body = {
    tab_id: tabId, provider: 'claude', body_consent: p.body_consent, body_source_epoch: p.body_source_epoch, session_id: sessionId, url: claudePageAddress(p.url), title: '',
    history: p.history === true, events: coworkSignals.projectEvents(p.events, { browserRoute: true, coworkNotificationReport: true }),
    ...coworkSignals.packetMetadata(p),
    extension_version: extensionVersion(),
  };
  // Chrome messages can enter this handler while an earlier request is still waiting on the
  // server. Keep each tab/session's batches in arrival order, including its one retry; other
  // sessions proceed independently. Native sequence numbers still reconcile delayed history.
  const key = `${tabId}:${sessionId}`;
  const permissionReceivedAt=Date.now();
  const previous = coworkPostQueues.get(key) || Promise.resolve();
  const pending = previous.catch(() => {}).then(async () => {
    // The tab lane orders the old chat POST, its clear, and this native replacement. It also
    // prevents a late failed older batch from clearing a newer admitted owner.
    return queueChatGptTabPost(tabId, async () => {
      if (closedTabs.has(tabId)) return { ok: false };
      const liveUrl = await currentTabUrl(tabId);
      if (liveUrl && pageSession(liveUrl) !== sessionId) return { ok: false };
      if (liveUrl) await clearChatRowIfLeft(tabId, liveUrl, true);
      if (closedTabs.has(tabId)) return { ok: false };
      const currentUrl = await currentTabUrl(tabId);
      if (currentUrl && pageSession(currentUrl) !== sessionId) return { ok: false };
      // The page title is page text: it is sent only while the live reply streaming opt-in is on.
      const bodyOn = await streamBodyOptedIn();
      let titled = { ...body, stream_optin: bodyOn && p.stream_optin === true, ...(bodyOn && p.stream_optin === true && p.content ? { content: p.content } : {}), ...(bodyOn && title ? { title } : {}) };
      delete titled.native_child_permission_metadata;
      delete titled.native_child_permission_body;
      delete titled.native_query_limit_metadata;
      titled = await currentCoworkMetadataAuthority(tabId, titled);
      if(p.native_child_permission_metadata&&Date.now()-permissionReceivedAt<=15000){const permission={...p.native_child_permission_metadata,tab_id:tabId};await deliver('/api/browser-chats/cowork-child-permissions',permission,{timeoutMs:CLAUDE_WEB_TIMEOUT_MS,coworkMetadataConsentEpoch:designMetadataConsentEpoch});}
      if(sender.frameId===0&&p.native_query_limit_metadata&&Date.now()-permissionReceivedAt<=15000){const quota={...p.native_query_limit_metadata,tab_id:tabId};await deliver('/api/browser-chats/cowork-query-limits',quota,{timeoutMs:CLAUDE_WEB_TIMEOUT_MS,coworkMetadataConsentEpoch:designMetadataConsentEpoch});}
      const outboundUrl = await currentTabUrl(tabId);
      if (closedTabs.has(tabId) || (outboundUrl && pageSession(outboundUrl) !== sessionId)) {
        return { ok: false };
      }
      const delivery = await deliver('/api/browser-chats/cowork-events', titled, { timeoutMs: CLAUDE_WEB_TIMEOUT_MS });
      if (delivery.ok) {
        // Orchestra accepted the post: it is following the watched Cowork tabs (the hidden-tab pulse below).
        noteWatchAccepted();
        if(sender.frameId===0&&bodyOn&&p.native_child_permission_body&&Date.now()-permissionReceivedAt<=15000){
          const rich=globalThis.__orchestraCoworkPermissionBodySignals?.normalizeBodyPacket(p.native_child_permission_body,{tabId});
          if(rich)await deliver('/api/browser-chats/cowork-child-permission-body',rich,{timeoutMs:CLAUDE_WEB_TIMEOUT_MS,coworkMetadataConsentEpoch:designMetadataConsentEpoch,coworkBodyConsentEpoch:designBodyConsentEpoch});
        }
        // A bound chat's owner keeps its chat, so the tab's later moves inside that chat keep the Cowork row; a withdrawn
        // binding's does not, so the chat's ordinary row can come back.
        await rememberCowork(tabId, sessionId, binding && !withdrawn ? binding.chat_id : '');
        if (binding && !withdrawn) { chatGptReports.delete(tabId); tabStates.delete(tabId); }
        const afterPostUrl = await currentTabUrl(tabId);
        if (afterPostUrl && pageSession(afterPostUrl) !== sessionId) {
          await clearChatRowIfLeft(tabId, afterPostUrl, true);
        }
        // Orchestra's word that this bound pair's row still holds outstanding work (server.js observation_hold): the accepted post
        // keeps the tab watched as a page's own records do (the hidden-tab pulse below), for a post with no record too, so a Done
        // row with a job still running or a wake still pending keeps its hidden tab read. Once the row settles, the answers say so
        // and the watch lapses.
        if (binding && !withdrawn && delivery.observation_hold === true && sender.frameId === 0) {
          const shown = await currentTabUrl(tabId);
          if (!closedTabs.has(tabId) && pageSession(shown) === sessionId) await noteWatchObservation(tabId, shown);
        }
      }
      recordClaudeWebDelivery(delivery);
      // Orchestra's word that this bound page's history post did not join what it holds, and whether its row still holds
      // outstanding work: the relay tells the page.
      return { ok: delivery.ok, ...(delivery.ok && delivery.history_reset === true ? { history_reset: true } : {}),
        ...(delivery.ok && typeof delivery.observation_hold === 'boolean' ? { observation_hold: delivery.observation_hold } : {}) };
    });
  });
  coworkPostQueues.set(key, pending);
  const respond = (value) => { try { sendResponse(value); } catch (_) { /* the originating tab may have closed */ } };
  pending.then(respond, () => respond({ ok: false, error: 'Cowork event post failed' }))
    .finally(() => { if (coworkPostQueues.get(key) === pending) coworkPostQueues.delete(key); });
  return true;
});

initializeRuntime().catch(() => {});

chrome.runtime.onMessage.addListener((message,sender,sendResponse)=>{
  if(message?.type!=='GEMINI_NATIVE_HISTORY')return false;
  const tabId=sender.tab?.id,capturedEpoch=designBodyConsentEpoch,p=geminiHistorySignals?.normalizePacket({...message.payload,tab_id:tabId},{requireTab:true});
  if(sender.frameId!==0 || !p || geminiHistorySignals.pageId(sender.tab?.url||sender.url)!==p.conversation_id){sendResponse({ok:false,error:'Exact Gemini history source required'});return false;}
  rememberGeminiHistoryWithdrawal(p);if(!geminiHistoryPacketCurrent(p)){sendResponse({ok:false,error:'Retired Gemini history request'});return false;}
  orderedP29Post(p29ToolQueues,tabId,async()=>{if(closedTabs.has(tabId)||!geminiHistoryPacketCurrent(p))return{ok:false};const result=await deliver('/api/browser-chats/gemini-history',p,{geminiBodyConsentEpoch:capturedEpoch});const ok=result.ok===true&&result.forwarded===true;return{ok,gemini_history_forwarded:ok};})
    .then(sendResponse,()=>{try{sendResponse({ok:false});}catch(_){}});return true;
});

chrome.runtime.onMessage.addListener((message,sender,sendResponse)=>{
  if(message?.type!=='CHATGPT_NATIVE_HISTORY')return false;
  const tabId=sender.tab?.id,capturedBody=designBodyConsentEpoch,capturedMetadata=designMetadataConsentEpoch,p=chatgptHistorySignals?.normalizePacket({...message.payload,tab_id:tabId},{requireTab:true});
  if(sender.frameId!==0||!p||chatgptHistorySignals.page(sender.tab?.url||sender.url)?.cid!==p.conversation_id){sendResponse({ok:false,error:'Exact ChatGPT history source required'});return false;}
  rememberChatGptHistoryWithdrawal(p);if(!chatgptHistoryPacketCurrent(p)){sendResponse({ok:false,error:'Retired ChatGPT history request'});return false;}
  orderedP29Post(p29ToolQueues,tabId,async()=>{if(closedTabs.has(tabId)||!chatgptHistoryPacketCurrent(p))return{ok:false};const result=await deliver('/api/browser-chats/chatgpt-history',p,{chatgptBodyConsentEpoch:capturedBody,chatgptMetadataConsentEpoch:capturedMetadata});return{ok:result.ok};})
    .then(sendResponse,()=>{try{sendResponse({ok:false});}catch(_){}});return true;
});

// ── Watched Cowork tabs: the hidden-tab pulse and the discard hold ──────────────────────────────
// Chrome runs a hidden page's timers about once a second and, after five hidden minutes, once a minute; macOS marks every tab
// of a covered or minimized window hidden the same way. A bound chat's page script (cowork-chat-main.js) re-reads its session
// on its own timer, which would stall there. This worker's timers are not slowed while it is awake, so it sends each watched
// Cowork tab CHAT_WATCH_PULSE every WATCH_PULSE_MS; the relay hands it to the page script as `chat-watch-pulse`, which runs
// the read that is due. A pulse carries no data and grants nothing: the page script keeps its own consent and route checks, and
// a tab that cannot answer (closed, discarded or frozen by Chrome) stays unread and lapses through Orchestra's own checks.
//
// A tab is watched while its top frame keeps sending a Cowork session's own records for the page it still shows (a
// claude.ai/cowork/… page, or a bound chat) and Orchestra keeps accepting them; each watch lapses after WATCH_TTL_MS. A bound
// chat posts only what is new, so Orchestra's answer to each of its posts states whether its row still holds outstanding work
// (`observation_hold`), and an accepted post so answered counts as a record of the tab (the Cowork handler above). While a tab
// is watched this worker stays awake (syncKeepAlive) to run the pulse, and the tab is kept out of Chrome's automatic
// discarding, because a discarded page has no page script left to pulse. A tab whose autoDiscardable was already false is
// left alone; a tab this worker held gets autoDiscardable back when it stops being watched. Holds are kept in storage.local so
// a worker restart or extension reload can still release them, and are dropped at browser start, when every tab they named is
// gone. Each change between Chrome reporting a watched tab frozen or discarded and running again is stated to Orchestra
// (coworkTabStateStatement): ids and the state word only.
const WATCH_PULSE_MS = 5000;
const WATCH_TTL_MS = 15 * 60 * 1000;
const WATCH_SAVE_MS = 30000;
const WATCH_STORE_KEY = 'chatWatchWatchedTabs';
/** @type {Map<number, { route: string, at: number, held: boolean, unpulsed?: string }>} */
const watchedTabs = new Map();
// Each bound chat's Cowork session, as its accepted packets stated it (chat id -> session id).
const boundChatSessions = new Map();
let watchLoad = null, watchPulseTimer = null, watchPulseRunning = false, watchAcceptedAt = 0, watchSavedAt = 0, watchEpoch = 0;

// The Cowork session a tab shows, as one key per session; '' for anything else.
function watchRouteKey(raw) {
  const session = coworkSignals?.pageSessionId(raw) || boundChatSessions.get(coworkSignals?.pageChatId(raw) || '');
  return session ? `cowork:${session}` : '';
}
function watchLive(now = Date.now()) { return now - watchAcceptedAt <= WATCH_TTL_MS; }
function loadWatchedTabs() {
  const epoch = watchEpoch;
  if (!watchLoad) watchLoad = (async () => {
    try {
      const stored = (await chrome.storage.local.get(WATCH_STORE_KEY))?.[WATCH_STORE_KEY];
      // A browser start that cleared the state while this read was pending wins over the read.
      if (epoch !== watchEpoch || !stored || typeof stored !== 'object') return;
      if (Number.isFinite(stored.accepted_at)) watchAcceptedAt = Math.max(watchAcceptedAt, stored.accepted_at);
      for (const [id, entry] of Object.entries(stored.tabs || {})) {
        const tabId = Number(id);
        if (!Number.isInteger(tabId) || watchedTabs.has(tabId) || !entry || typeof entry.route !== 'string') continue;
        watchedTabs.set(tabId, { route: entry.route, at: Number(entry.at) || 0, held: entry.held === true });
      }
    } catch (_) { /* storage unavailable: start empty */ }
  })();
  return watchLoad;
}
function saveWatchedTabs(force = false) {
  const now = Date.now();
  if (!force && now - watchSavedAt < WATCH_SAVE_MS) return;
  watchSavedAt = now;
  const tabs = {};
  for (const [tabId, entry] of watchedTabs) tabs[tabId] = { route: entry.route, at: entry.at, held: entry.held };
  try { Promise.resolve(chrome.storage.local.set({ [WATCH_STORE_KEY]: { tabs, accepted_at: watchAcceptedAt } })).catch(() => {}); } catch (_) {}
}
async function watchTab(tabId) {
  try { return (await chrome.tabs.get(tabId)) || null; } catch (_) { return null; }
}
async function setAutoDiscardable(tabId, value) {
  try { return !!(await chrome.tabs.update(tabId, { autoDiscardable: value })); } catch (_) { return false; }
}
async function holdWatchedTab(tabId, tab) {
  const entry = watchedTabs.get(tabId);
  if (!entry || entry.held || tab?.autoDiscardable !== true) return;
  // Record the hold before taking it, so a worker that stops in between still releases it.
  entry.held = true; saveWatchedTabs(true);
  if (!(await setAutoDiscardable(tabId, false)) && watchedTabs.get(tabId) === entry) { entry.held = false; saveWatchedTabs(true); }
}
async function releaseWatchedTab(tabId, tab, expected = null) {
  const entry = watchedTabs.get(tabId);
  // A newer watch of the same tab (another route) is not the one being released.
  if (!entry || (expected && entry !== expected)) return;
  watchedTabs.delete(tabId); saveWatchedTabs(true);
  if (!entry.held) return;
  const current = tab || await watchTab(tabId);
  // Only this worker's own false is undone; a value someone changed since is left as it is.
  if (current && current.autoDiscardable === false) await setAutoDiscardable(tabId, true);
}
function syncWatchPulse() {
  const on = watchedTabs.size > 0 && watchLive();
  if (on && watchPulseTimer == null) {
    watchPulseTimer = setInterval(() => { pulseWatchedTabs().catch(() => {}); }, WATCH_PULSE_MS);
  } else if (!on && watchPulseTimer != null) { clearInterval(watchPulseTimer); watchPulseTimer = null; }
}
// Chrome's own report on a watched Cowork tab, stated to Orchestra: each change between Chrome reporting the tab frozen or
// discarded (its page runs nothing, so it reads nothing) and running again, with the tab and the session its route names.
// Orchestra serves the session's row unknown at once when every page of it is so reported while its own work is pending, and a
// post of the page ends the report. Not a page observation; a lost report leaves Orchestra's own bound on a page's silence.
async function coworkTabStateStatement(tabId, route, state) {
  try {
    const sessionId = typeof route === 'string' && route.startsWith('cowork:') ? route.slice('cowork:'.length) : '';
    if (!sessionId || !Number.isInteger(tabId) || tabId <= 0 || !['frozen', 'discarded', 'running'].includes(state)) return;
    await deliver('/api/browser-chats/cowork-tab-state', { tab_id: tabId, session_id: sessionId, state });
  } catch (_) { /* a lost report leaves Orchestra's own bound */ }
}
async function pulseWatchedTabs() {
  if (watchPulseRunning) return;
  watchPulseRunning = true;
  try {
    await loadWatchedTabs();
    // Every tab, not only claude.ai pages: a watched tab that navigated to another site still has a hold to return.
    let tabs;
    try { tabs = await chrome.tabs.query({}); } catch (_) { tabs = null; }
    if (!Array.isArray(tabs)) return; // An unreadable tab list proves nothing about any watched tab.
    const now = Date.now(), live = watchLive(now), byId = new Map(tabs.map(tab => [tab.id, tab]));
    for (const [tabId, entry] of [...watchedTabs]) {
      if (watchedTabs.get(tabId) !== entry) continue; // Replaced while this pass awaited.
      const tab = byId.get(tabId);
      if (!tab || closedTabs.has(tabId)) { watchedTabs.delete(tabId); saveWatchedTabs(true); continue; } // Closed: nothing to restore.
      if (!live || now - entry.at > WATCH_TTL_MS || watchRouteKey(tab.url) !== entry.route) { await releaseWatchedTab(tabId, tab, entry); continue; }
      await holdWatchedTab(tabId, tab);
      // No document to deliver to in a discarded or frozen tab; its observation lapses honestly.
      const unpulsed = tab.discarded ? 'discarded' : tab.frozen ? 'frozen' : '';
      if (unpulsed !== (entry.unpulsed || '')) {
        const before = entry.unpulsed || '';
        entry.unpulsed = unpulsed;
        if (unpulsed || before) coworkTabStateStatement(tabId, entry.route, unpulsed || 'running').catch(() => {});
      }
      if (unpulsed) continue;
      try {
        chrome.tabs.sendMessage(tabId, { type: 'CHAT_WATCH_PULSE' }, { frameId: 0 }, () => { try { void chrome.runtime.lastError; } catch (_) {} });
      } catch (_) { /* the tab went away between the query and the send */ }
    }
    saveWatchedTabs();
  } finally {
    watchPulseRunning = false;
    syncWatchPulse();
    if (!watchedTabs.size || !watchLive()) syncKeepAlive().catch(() => {});
  }
}
async function noteWatchObservation(tabId, url) {
  const route = watchRouteKey(url);
  if (!Number.isInteger(tabId) || !route || closedTabs.has(tabId)) return;
  await loadWatchedTabs();
  const prior = watchedTabs.get(tabId);
  // Another session in the same tab is a new watch: the old route's hold is released first.
  if (prior && prior.route !== route) await releaseWatchedTab(tabId);
  const entry = watchedTabs.get(tabId) || { route, at: 0, held: false };
  const added = !watchedTabs.has(tabId);
  entry.at = Date.now();
  watchedTabs.set(tabId, entry);
  saveWatchedTabs(added);
  if (added) { syncWatchPulse(); syncKeepAlive().catch(() => {}); }
}
// Orchestra accepted a Cowork post (the COWORK_EVENTS handler): watching is live again for the tabs that are watched.
function noteWatchAccepted() {
  const resumed = !watchLive();
  watchAcceptedAt = Date.now();
  if (!resumed) return;
  loadWatchedTabs().then(() => { saveWatchedTabs(true); syncWatchPulse(); syncKeepAlive().catch(() => {}); }).catch(() => {});
}
async function watchKeepsAwake() {
  await loadWatchedTabs();
  return watchedTabs.size > 0 && watchLive();
}
function resumeWatchPulse() {
  loadWatchedTabs().then(() => { syncWatchPulse(); if (watchPulseTimer != null) pulseWatchedTabs().catch(() => {}); }).catch(() => {});
}

// Chrome stops this worker after about 30 s without events. While a Cowork tab is watched, a 30 s alarm wakes it (the only
// timer that fires in a stopped worker) and a 20 s call to a trivial extension API keeps an awake worker from reaching that limit.
const KEEPALIVE_ALARM = 'chatwatch-keepalive';
let keepAliveTimer = null, keepAliveSyncGeneration = 0;
function pingKeepAlive() {
  try { chrome.runtime.getPlatformInfo(() => {}); } catch (_) { /* a partial runtime */ }
}
async function syncKeepAlive() {
  const generation = ++keepAliveSyncGeneration;
  const on = await watchKeepsAwake();
  if (generation !== keepAliveSyncGeneration) return;
  if (on) {
    try { await chrome.alarms?.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 }); } catch (_) { /* alarms unavailable */ }
    if (generation !== keepAliveSyncGeneration) return;
    if (keepAliveTimer == null) keepAliveTimer = setInterval(pingKeepAlive, 20000);
  } else {
    try { await chrome.alarms?.clear(KEEPALIVE_ALARM); } catch (_) { /* alarms unavailable */ }
    if (generation !== keepAliveSyncGeneration) return;
    if (keepAliveTimer != null) { clearInterval(keepAliveTimer); keepAliveTimer = null; }
  }
}
function watchListen(event, handler) { try { event?.addListener(handler); } catch (_) { /* an extension API this browser lacks */ } }
watchListen(chrome.alarms?.onAlarm, alarm => {
  if (alarm?.name !== KEEPALIVE_ALARM) return;
  syncKeepAlive().then(() => { if (keepAliveTimer != null) pingKeepAlive(); }).catch(() => {});
  // Resume the watched tabs' pulse after this worker was stopped.
  resumeWatchPulse();
});
watchListen(chrome.runtime?.onMessage, (message, sender) => {
  if (message?.type !== 'COWORK_EVENTS' || sender?.frameId !== 0 || !Number.isInteger(sender.tab?.id)) return false;
  // A Cowork page sends empty batches (its discovery row, a switch notice, a bound chat's keep-alive); only a session's own
  // records mean the page is reading it.
  if (!(Array.isArray(message.payload?.events) && message.payload.events.length)) return false;
  noteWatchObservation(sender.tab.id, sender.tab.url).catch(() => {});
  return false;
});
watchListen(chrome.tabs?.onRemoved, tabId => {
  if (!watchedTabs.delete(tabId)) return;
  saveWatchedTabs(true); syncWatchPulse();
});
// A browser start leaves none of the tabs a stored hold names (tab ids are reused across sessions).
watchListen(chrome.runtime?.onStartup, () => {
  watchEpoch++; watchedTabs.clear(); watchAcceptedAt = 0; watchLoad = Promise.resolve();
  saveWatchedTabs(true); syncWatchPulse();
});
resumeWatchPulse();

// ── Cowork in the Claude desktop app ─────────────────────────────────────────────────────────
// A Cowork task of the Claude desktop app runs in the cloud and shows no Chrome tab. For each such task Orchestra lists (only
// while its Settings box "Claude Desktop Cowork background reads" is ticked: otherwise Orchestra lists none),
// desktop-cowork-background.js reads the task's own records from claude.ai with this browser's claude.ai sign-in and posts what
// it read to the local Orchestra that listed it, which authorizes every read of the task. The observation's text (`content`,
// `native_title`) goes only while Live reply streaming is on and the task's own Share step is on in Orchestra (its
// `stream_optin`); its model, effort, token and cost statements only while the metadata switch is on
// (runtime-contract.js desktopCoworkPayloadWhenEnabled, applied below at the outbound boundary, after the last await). The
// alarm wakes this worker every 30 s for it; while a task has new records it is read every POLL_MS.
const desktopCoworkApi = globalThis.__orchestraDesktopCoworkBackground;
const DESKTOP_COWORK_ALARM = 'chatwatch-desktop-cowork';
const DESKTOP_COWORK_OBSERVATION = '/api/browser-chats/desktop-cowork/observation';
const desktopCowork = desktopCoworkApi?.create({
  signals: coworkSignals,
  contentSignals: globalThis.__orchestraCodeWatchSignals,
  providerFetch: (url, options) => fetch(url, options),
  accountIdentity: desktopCoworkApi.readSignedInAccount,
  connect: async signal => {
    const creds = await loadCredentials();
    if (!creds || signal.aborted) return null;
    const base = localApiBase(creds.apiBase);
    if (!base || base !== creds.apiBase) return null;
    return async (path, data, ownerSignal) => {
      const requestSignal = AbortSignal.any([ownerSignal, AbortSignal.timeout(4000)]);
      const options = {
        method: data === undefined ? 'GET' : 'POST',
        headers: { 'X-Browser-Chat-Token': creds.credential },
        credentials: 'omit', redirect: 'error', cache: 'no-store', signal: requestSignal,
      };
      if (data !== undefined) {
        let body = data;
        if (path === DESKTOP_COWORK_OBSERVATION) {
          const consent = beginConsentRead();
          body = runtime.desktopCoworkPayloadWhenEnabled(consent.resolve(await consent.pending), data);
        }
        options.headers['Content-Type'] = 'application/json';
        options.body = JSON.stringify(body);
      }
      const reply = await fetch(base + path, options);
      if (reply.status === 401 && cachedCredentials === creds) cachedCredentials = null;
      return desktopCoworkApi.readJson(reply, 64 * 1024);
    };
  },
});
let desktopCoworkTimer = null, desktopCoworkPolling = false;
async function pollDesktopCowork() {
  if (!desktopCowork || desktopCoworkPolling) return;
  desktopCoworkPolling = true;
  try {
    const pending = await desktopCowork.tick();
    if (pending && desktopCoworkTimer === null) {
      desktopCoworkTimer = setInterval(() => { void pollDesktopCowork(); }, desktopCoworkApi.POLL_MS);
    } else if (!pending && desktopCoworkTimer !== null) {
      clearInterval(desktopCoworkTimer);
      desktopCoworkTimer = null;
    }
  } finally {
    desktopCoworkPolling = false;
  }
}
function startDesktopCowork() {
  if (!desktopCowork) return;
  Promise.resolve().then(() => chrome.alarms.get(DESKTOP_COWORK_ALARM)).then(alarm => {
    if (!alarm) return chrome.alarms.create(DESKTOP_COWORK_ALARM, { periodInMinutes: 0.5 });
  }).catch(() => {});
  void pollDesktopCowork();
}
watchListen(chrome.alarms?.onAlarm, alarm => {
  if (alarm?.name === DESKTOP_COWORK_ALARM && desktopCoworkTimer === null) void pollDesktopCowork();
});
watchListen(chrome.runtime?.onStartup, startDesktopCowork);
watchListen(chrome.runtime?.onInstalled, startDesktopCowork);
// Another Orchestra address or token ends the reads made for the old one.
watchListen(chrome.storage?.onChanged, (changes, area) => {
  if (area === 'local' && [STORAGE_KEYS.apiBase, STORAGE_KEYS.credential].some(key => Object.hasOwn(changes, key))) desktopCowork?.stop();
});
