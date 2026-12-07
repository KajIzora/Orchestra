'use strict';

importScripts(
  'chatgpt-history-signals.js', 'gemini-history-signals.js', 'gemini-usage-bridge.js',
  'design-child-wire.js',
  'design-child-authority.js',
  'runtime-contract.js',
  'cowork-watch-signals.js', 'cowork-permission-body-signals.js',
  'code-watch-signals.js',
  'claude-browser-tool-signals.js',
  'claude-body-association.js'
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
  'code-watch-signals.js',
  'cowork-watch-main.js',
  'claude-browser-tool-signals.js',
  'claude-browser-tool-main.js',
]);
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
async function rememberCowork(tabId, sessionId) {
  const owner = { sessionId };
  coworkReports.set(tabId, owner);
  try { await chrome.storage.session.set({ [coworkAdmittedKey(tabId)]: owner }); } catch (_) {}
}
async function forgetCowork(tabId) {
  coworkReports.delete(tabId);
  try { await chrome.storage.session.remove(coworkAdmittedKey(tabId)); } catch (_) {}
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
        && consentObservations.get(runtime.SEND_METADATA_KEY)?.value !== true) body = runtime.metadataPayloadWhenEnabled({}, body);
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
    let admitted = response.ok;
    if (admitted && ['/api/browser-chats/cowork-events','/api/browser-chats/cowork-child-permission-body'].includes(path)) {
      try {
        const reply = await response.json();
        admitted = reply?.ok === true && !reply.ignored;
      } catch (_) { admitted = false; }
    }
    return {
      ok: admitted,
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

// Send one request to the selected Orchestra. A failed request refreshes credentials at that
// same address and retries once; a request Orchestra itself refused (400: a stale or invalid
// observation) or one its owner abandoned is not retried.
async function deliver(path, body, options = {}) {
  let credentials = await loadCredentials();
  if (!credentials) return { ok: false, connected: false };

  let result = await requestOnce(credentials, path, body, options);
  if (result.ok) return { ok: true, connected: true, forwarded: result.forwarded !== false, ...(options.grokReceiptRequired?{grok_snapshot_receipt_forwarded:result.grok_snapshot_receipt_forwarded}: {}),
    ...(options.geminiReceiptRequired ? { gemini_history_snapshot_accepted: result.gemini_history_snapshot_accepted === true } : {}) };
  if (result.superseded) return { ok: false, superseded: true };
  if (result.refused || signalAborted(options.signal)) return { ok: false, connected: true };

  credentials = await loadCredentials(credentials);
  if (!credentials) return { ok: false, connected: false };
  if (signalAborted(options.signal)) return { ok: false, connected: true };
  result = await requestOnce(credentials, path, body, options);
  if (result.ok) return { ok: true, connected: true, forwarded: result.forwarded !== false, ...(options.grokReceiptRequired?{grok_snapshot_receipt_forwarded:result.grok_snapshot_receipt_forwarded}: {}),
    ...(options.geminiReceiptRequired ? { gemini_history_snapshot_accepted: result.gemini_history_snapshot_accepted === true } : {}) };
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
  const coworkSession = surface === 'cowork' && coworkSignals.pageSessionId(url);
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

// Whether the claude.ai page scripts are already running in this tab's page.
async function claudeWebPageScriptsPresent(tabId) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: () => typeof globalThis.__orchestraCoworkWatchCleanup === 'function'
      && typeof globalThis.__orchestraClaudeBrowserToolCleanup === 'function',
  });
  return Boolean(results && results[0] && results[0].result === true);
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
        if (!(await claudeWebPageScriptsPresent(tab.id))) {
          // Page scripts first, so they are listening when the relay announces watching is on.
          await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            files: [...CLAUDE_WEB_PAGE_FILES],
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

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.type !== 'COWORK_EVENTS') return false;
  const p = message.payload || {};
  const tabId = sender.tab && sender.tab.id;
  let senderOrigin = '';
  try { senderOrigin = new URL(sender.url || (sender.tab && sender.tab.url) || '').origin; } catch (_) {}
  const sessionId = coworkSignals && coworkSignals.pageSessionId(p.url);
  // The tab's current URL is authoritative, exactly as on the Code route: after an in-app
  // (pushState) move — /new -> /cowork/local_… -> /cowork/cse_… on a fresh send, or a sidebar
  // click into a session — the sender's frame URL can still name the page the content script was
  // injected on. Foreign drift is refused: the batch must name the exact session the tab now shows.
  const senderPageUrl = (sender.tab && sender.tab.url) || sender.url || '';
  if (!Number.isInteger(tabId) || senderOrigin !== 'https://claude.ai'
    || p.provider !== 'claude' || !sessionId || sessionId !== p.session_id
    || coworkSignals.pageSessionId(senderPageUrl) !== sessionId
    || !Array.isArray(p.events) || p.events.length > coworkSignals.MAX_EVENTS) {
    sendResponse({ ok: false, error: 'invalid Cowork source' });
    return false;
  }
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
      if (liveUrl && coworkSignals.pageSessionId(liveUrl) !== sessionId) return { ok: false };
      if (liveUrl) await clearChatRowIfLeft(tabId, liveUrl, true);
      if (closedTabs.has(tabId)) return { ok: false };
      const currentUrl = await currentTabUrl(tabId);
      if (currentUrl && coworkSignals.pageSessionId(currentUrl) !== sessionId) return { ok: false };
      // The page title is page text: it is sent only while the live reply streaming opt-in is on.
      const bodyOn = await streamBodyOptedIn();
      const titled = { ...body, stream_optin: bodyOn && p.stream_optin === true, ...(bodyOn && p.stream_optin === true && p.content ? { content: p.content } : {}), ...(bodyOn && title ? { title } : {}) };
      delete titled.native_child_permission_metadata;
      delete titled.native_child_permission_body;
      delete titled.native_query_limit_metadata;
      if(p.native_child_permission_metadata&&Date.now()-permissionReceivedAt<=15000){const permission={...p.native_child_permission_metadata,tab_id:tabId};await deliver('/api/browser-chats/cowork-child-permissions',permission,{timeoutMs:CLAUDE_WEB_TIMEOUT_MS,coworkMetadataConsentEpoch:designMetadataConsentEpoch});}
      if(sender.frameId===0&&p.native_query_limit_metadata&&Date.now()-permissionReceivedAt<=15000){const quota={...p.native_query_limit_metadata,tab_id:tabId};await deliver('/api/browser-chats/cowork-query-limits',quota,{timeoutMs:CLAUDE_WEB_TIMEOUT_MS,coworkMetadataConsentEpoch:designMetadataConsentEpoch});}
      const outboundUrl = await currentTabUrl(tabId);
      if (closedTabs.has(tabId) || (outboundUrl && coworkSignals.pageSessionId(outboundUrl) !== sessionId)) {
        return { ok: false };
      }
      const delivery = await deliver('/api/browser-chats/cowork-events', titled, { timeoutMs: CLAUDE_WEB_TIMEOUT_MS });
      if (delivery.ok) {
        if(sender.frameId===0&&bodyOn&&p.native_child_permission_body&&Date.now()-permissionReceivedAt<=15000){
          const rich=globalThis.__orchestraCoworkPermissionBodySignals?.normalizeBodyPacket(p.native_child_permission_body,{tabId});
          if(rich)await deliver('/api/browser-chats/cowork-child-permission-body',rich,{timeoutMs:CLAUDE_WEB_TIMEOUT_MS,coworkMetadataConsentEpoch:designMetadataConsentEpoch,coworkBodyConsentEpoch:designBodyConsentEpoch});
        }
        await rememberCowork(tabId, sessionId);
        const afterPostUrl = await currentTabUrl(tabId);
        if (afterPostUrl && coworkSignals.pageSessionId(afterPostUrl) !== sessionId) {
          await clearChatRowIfLeft(tabId, afterPostUrl, true);
        }
      }
      recordClaudeWebDelivery(delivery);
      return { ok: delivery.ok };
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
