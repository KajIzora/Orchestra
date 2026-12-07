'use strict';

/*
 * claude.ai relay (isolated world) for Claude Design and Claude Cowork in the browser. Claude Code
 * pages (claude.ai/code) are not watched (since 2026-11-18): nothing from them is relayed.
 *
 * Their page scripts (design-watch-main.js, cowork-watch-main.js) run inside
 * the page, where they can see the page's own task history but cannot reach the extension. They
 * announce what they saw as window events; this script checks each one against the page it came
 * from and hands it to the background worker, which sends it to local Orchestra.
 *
 * It also tells the page scripts, with a `chat-watch-stream-config` event, that watching is on
 * (always, for structural state) and whether the optional live reply streaming is on, and tells them
 * again when the page's source revision changes (an in-app move to another session).
 *
 * By default only ids, structural facts and states cross this boundary. Page addresses omit
 * query/fragment. Live reply streaming controls page titles. A separate default-off switch
 * controls model, effort and token counts. The worker checks persisted consent again before POST.
 */
(function initializeOrchestraClaudeWebRelay() {
  const runtime = globalThis.OrchestraChatWatchRuntime;
  const coworkSignals = globalThis.__orchestraCoworkWatchSignals;
  const claudeToolSignals = globalThis.__orchestraClaudeBrowserToolSignals;
  if (!runtime || location.origin !== 'https://claude.ai') return;

  // A newer copy of this script (the extension was updated or re-injected) replaces the older one.
  if (typeof globalThis.__orchestraClaudeWebRelayDispose === 'function') {
    globalThis.__orchestraClaudeWebRelayDispose();
  }

  // How often an in-app route change (which fires no event here) is noticed.
  const ROUTE_CHECK_MS = 1000;
  let disposed = false;
  let bodyEnabled = false;
  let metadataEnabled = false;
  // A storage notification is newer than the initial read, independently for each switch.
  let bodyChanged = false;
  let metadataChanged = false;
  let lastHref = '';
  let routeTimer = null;
  // The body and metadata source revisions the page scripts were last told; null until the first push.
  let told = null;

  // A claude.ai page address without its query or fragment. Those belong to the page and can name
  // what is open (Design adds `?file=<file name>`); Orchestra identifies a task by origin and path.
  function pageAddress(url) {
    try {
      const u = new URL(url);
      return u.origin + u.pathname;
    } catch (_) {
      return '';
    }
  }

  // `onReply` receives the worker's answer (Code only: whether Orchestra dropped bodies the page disclosed).
  function send(message, onReply) {
    if (disposed) return;
    try {
      chrome.runtime.sendMessage({ ...message,
        payload: message.type==='DESIGN_CHILD_REQUEST' ? message.payload
          : runtime.metadataPayloadWhenEnabled({ [runtime.SEND_METADATA_KEY]: metadataEnabled }, message.payload),
      }, reply => {
        try {
          if (chrome.runtime.lastError && /context invalidated/i.test(chrome.runtime.lastError.message || '')) {
            dispose();
          }
        } catch (_) {
          dispose();
        }
        if (onReply && !disposed) {
          try { onReply(reply); } catch (_) { /* a malformed answer is ignored */ }
        }
      });
    } catch (_) {
      dispose();
    }
  }

  // The page scripts stamp every observation with the source revisions they were last told, and the
  // relay forwards a body only under the revision it holds for the page now.
  function tellPage() {
    const detail = { enabled: true, bodyEnabled, metadataEnabled, quotaMetadataEnabled:metadataEnabled, ...runtime.bodySource(bodyEnabled, location.href), ...runtime.metadataSource(metadataEnabled,location.href) };
    window.dispatchEvent(new CustomEvent('chat-watch-stream-config', { detail }));
    told = { body: detail.body_source_epoch, metadata: detail.metadata_source_epoch };
  }

  function pushConfig() {
    if (disposed) return;
    try {
      tellPage();
      const ownCowork = coworkSignals?.pageSessionId(location.href);
      if (ownCowork) sendCoworkEvents({ session_id: ownCowork, url: location.origin + location.pathname, events: [], history: false, ...runtime.bodySource(bodyEnabled,location.href), stream_optin: bodyEnabled });
    } catch (_) {
      // The page scripts keep their previous setting.
    }
  }

  // Claude Cowork: structural rows for the exact session this page shows. An empty batch is the
  // page's discovery row, so Orchestra can offer the session before any event is read.
  function sendCoworkEvents(detail) {
    if (disposed || !coworkSignals) return;
    // The observer splits responses. Never turn an oversized packet into a partial history.
    if (Array.isArray(detail.events) && detail.events.length > coworkSignals.MAX_EVENTS) return;
    const sessionId = coworkSignals.pageSessionId(detail.url);
    if (!sessionId || sessionId !== detail.session_id
      || coworkSignals.pageSessionId(location.href) !== sessionId) return;
    send({
      type: 'COWORK_EVENTS',
      payload: {
        provider: 'claude',
        session_id: sessionId,
        url: pageAddress(detail.url),
        title: bodyEnabled ? String(document.title || '') : '',
        history: detail.history === true,
        ...runtime.bodySource(bodyEnabled,location.href),
        stream_optin: bodyEnabled && detail.stream_optin === true && detail.body_source_epoch === runtime.bodySource(bodyEnabled,location.href).body_source_epoch,
        ...(bodyEnabled && detail.stream_optin === true && detail.body_source_epoch === runtime.bodySource(bodyEnabled,location.href).body_source_epoch && detail.content ? { content: detail.content } : {}),
        ...coworkSignals.packetMetadata(detail,{allowPermissionBody:bodyEnabled && detail.stream_optin===true && detail.body_source_epoch===runtime.bodySource(bodyEnabled,location.href).body_source_epoch}),
        events: coworkSignals.projectEvents(Array.isArray(detail.events) ? detail.events : [], { browserRoute: true, coworkNotificationReport: true }),
      },
    });
  }

  function handleCoworkEvents(event) {
    try {
      sendCoworkEvents((event && event.detail) || {});
    } catch (_) {
      // A malformed observation is dropped.
    }
  }

  function forwardClaudeLimits(event) {
    try {
      if (disposed || !claudeToolSignals) return;
      let payload = claudeToolSignals.normalizeLimitPacket(event?.detail);
      if (!payload || claudeToolSignals.pageId(location.href) !== payload.conversation_id) return;
      const authority = runtime.metadataSource(metadataEnabled,location.href);
      if (!authority.metadata_consent) payload={...payload,metadata_consent:false,source_available:false,event_kind:'source_loss',limits:[]};
      else if (payload.metadata_source_epoch!==authority.metadata_source_epoch) return;
      send({type:'CLAUDE_BROWSER_LIMITS',payload:{...payload,url:'https://claude.ai/chat/'+payload.conversation_id}});
    } catch (_) {}
  }
  function forwardClaudeTools(event) {
    try {
      if (disposed || !claudeToolSignals) return;
      const payload = claudeToolSignals.normalizePacket(event?.detail);
      if (!payload || payload.stream_optin && claudeToolSignals.pageId(location.href) !== payload.conversation_id) return;
      const authority = runtime.bodySource(bodyEnabled, location.href);
      if (payload.stream_optin && payload.body_source_epoch !== authority.body_source_epoch) return;
      const allowed = bodyEnabled && payload.stream_optin;
      const message = { type: 'CLAUDE_BROWSER_TOOLS', payload: { ...payload, body_consent: authority.body_consent,
        url: 'https://claude.ai/chat/' + payload.conversation_id,
        ...(!allowed ? { stream_optin: false, source_available: false, events: [] } : {}) } };
      send(message);
    } catch (_) {}
  }
  function forwardNativeClaudeBody(event) {
    try {
      if (disposed || !bodyEnabled) return;
      const value = event?.detail, association = globalThis.OrchestraClaudeBodyAssociation?.normalize(value);
      if (!value || !association || !association.claude_tool_request_id || value.provider !== 'claude'
        || claudeToolSignals.pageId(location.href) !== value.conversation_id) return;
      const authority = runtime.bodySource(bodyEnabled, location.href);
      if (value.body_source_epoch !== authority.body_source_epoch) return;
      const payload = runtime.sanitizeAssistantPayload({ ...value, final: false });
      if (payload) send({ type: 'CHAT_WATCH_STREAM_BODY', payload });
    } catch (_) {}
  }
  window.addEventListener('chat-watch-stream-body', forwardNativeClaudeBody);
  window.addEventListener('chat-watch-claude-tools', forwardClaudeTools);
  window.addEventListener('chat-watch-claude-limits', forwardClaudeLimits);
  // Claude moves between its pages without loading a new document, so the route is checked here.
  function checkRoute() {
    if (disposed) return;
    if (location.href !== lastHref) {
      lastHref = location.href;
      const sessionId = coworkSignals ? coworkSignals.pageSessionId(location.href) : '';
      if (sessionId) {
        sendCoworkEvents({
          session_id: sessionId,
          url: location.origin + location.pathname,
          events: [],
          history: false,
        });
      }
    }
    // A move to another session starts a new body and metadata source revision for the page
    // (runtime.bodySource). Without being told, a page script kept stamping the previous one, so after
    // an in-app move every Code body was withheld here, and the opt-in reached Orchestra as off, until a
    // settings change. Tell the page scripts the current revisions, with the same switches; consent is
    // unchanged, since a body is still forwarded only under the revision the relay holds for the page now.
    if (!told) return;
    try {
      const body = runtime.bodySource(bodyEnabled, location.href).body_source_epoch;
      const metadata = runtime.metadataSource(metadataEnabled, location.href).metadata_source_epoch;
      if (body !== told.body || metadata !== told.metadata) tellPage();
    } catch (_) {
      // The page scripts keep their previous setting.
    }
  }

  function handleRuntimeMessage(message, _sender, sendResponse) {
    if(message?.type==='CHAT_WATCH_COWORK_PERMISSION_BODY_SOURCE'){const page_url=location.href;sendResponse({...runtime.bodySource(bodyEnabled,page_url),...runtime.metadataSource(metadataEnabled,page_url),page_url});return false;}
    if (message?.type==='CHAT_WATCH_METADATA_SOURCE') { sendResponse({...runtime.metadataSource(metadataEnabled,location.href),page_url:location.href});return false; }
    if (message?.type === 'CHAT_WATCH_BODY_SOURCE') { sendResponse({ ...runtime.bodySource(bodyEnabled, location.href), page_url: location.href }); return false; }
    if (!message || message.type !== 'CHAT_WATCH_CLAUDE_WEB_PING') return false;
    sendResponse({ revision: runtime.RUNTIME_REVISION });
    return false;
  }

  function applySettings(stored) {
    if (!bodyChanged) bodyEnabled = runtime.isStreamingEnabled(stored);
    if (!metadataChanged) metadataEnabled = runtime.isMetadataEnabled(stored);
    pushConfig();
  }

  function handleStorageChange(changes, areaName) {
    if (disposed || areaName !== 'local') return;
    // Storage notifications contain only changed keys; keep the other switch's current value.
    if (changes[runtime.SEND_METADATA_KEY]) {
      metadataChanged = true;
      metadataEnabled = changes[runtime.SEND_METADATA_KEY].newValue === true;
    }
    if (changes[runtime.STREAM_BODY_KEY]) {
      bodyChanged = true;
      bodyEnabled = changes[runtime.STREAM_BODY_KEY].newValue === true;
    }
    if(changes[runtime.STREAM_BODY_KEY] || changes[runtime.SEND_METADATA_KEY])pushConfig();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    clearInterval(routeTimer);
    window.removeEventListener('chat-watch-cowork-events', handleCoworkEvents);
    window.removeEventListener('chat-watch-claude-tools', forwardClaudeTools);
    window.removeEventListener('chat-watch-claude-limits', forwardClaudeLimits);
    window.removeEventListener('chat-watch-stream-body', forwardNativeClaudeBody);
    try {
      chrome.runtime.onMessage.removeListener(handleRuntimeMessage);
      chrome.storage.onChanged.removeListener(handleStorageChange);
    } catch (_) {
      // An extension update can invalidate the old context before cleanup runs.
    }
    if (globalThis.__orchestraClaudeWebRelayDispose === dispose) {
      delete globalThis.__orchestraClaudeWebRelayDispose;
    }
  }

  globalThis.__orchestraClaudeWebRelayDispose = dispose;
  window.addEventListener('chat-watch-cowork-events', handleCoworkEvents);
  chrome.runtime.onMessage.addListener(handleRuntimeMessage);
  chrome.storage.onChanged.addListener(handleStorageChange);

  try {
    chrome.storage.local.get([runtime.STREAM_BODY_KEY, runtime.SEND_METADATA_KEY], (stored) => {
      if (disposed) return;
      applySettings(chrome.runtime.lastError ? {} : stored || {});
      checkRoute();
    });
  } catch (_) {
    dispose();
    return;
  }
  routeTimer = setInterval(checkRoute, ROUTE_CHECK_MS);
})();
