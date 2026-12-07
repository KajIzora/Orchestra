'use strict';

/*
 * claude.ai relay (isolated world) for Claude Cowork in the browser: its claude.ai/cowork/… pages,
 * and a claude.ai/chat/… page that claude.ai turned into a Cowork session (the page is then bound to
 * that session). Claude Code pages (claude.ai/code) are not watched (since 2026-11-18): nothing from
 * them is relayed.
 *
 * Their page scripts (cowork-watch-main.js, cowork-chat-main.js) run inside the page, where they can
 * see the page's own task history but cannot reach the extension. They announce what they saw as
 * window events; this script checks each one against the page it came from and hands it to the
 * background worker, which sends it to local Orchestra.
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
      // A bound page's notice states its metadata consent too: the metadata switch turned off withdraws the session's turn
      // tokens and session cost in Orchestra even when the page then stops reading (both switches off).
      const bound = chatBinding(location.href);
      if (bound) sendCoworkEvents({ session_id: bound.session_id, url: location.origin + location.pathname, events: [], history: false, chat_binding: bound,
        ...runtime.bodySource(bodyEnabled,location.href), stream_optin: bodyEnabled, ...runtime.metadataSource(metadataEnabled,location.href) });
    } catch (_) {
      // The page scripts keep their previous setting.
    }
  }

  // A claude.ai/chat page bound to its Cowork session: the binding the page script (cowork-chat-main.js) last stated from the
  // page's own responses, for the chat it names only, until the page script withdraws it (the page's own reads contradicted
  // it). The chat's DOM then states its ordinary row again (content-watch.js).
  let boundChat = null;
  function chatBinding(url) {
    return boundChat && coworkSignals?.pageChatId(url) === boundChat.chat_id ? boundChat : null;
  }
  // content-watch.js snapshots the page again at once when it becomes bound or its binding is withdrawn.
  function refreshDom() {
    try { globalThis.__orchestraChatWatchRefresh?.(); } catch (_) { /* content-watch.js reloading */ }
  }
  // Whether `url` is the bound chat this page shows (content-watch.js sends no snapshot there).
  function boundChatShown(url) {
    return !disposed && !!chatBinding(url) && chatBinding(location.href) === chatBinding(url);
  }
  // The bound page's keep-alive, sent for each change content-watch.js sees on it: an empty batch with the binding that states
  // the page's current Live reply streaming switch, as a switch change does.
  function boundChatKeepAlive(url) {
    const binding = boundChatShown(url) ? chatBinding(location.href) : null;
    if (!binding) return false;
    sendCoworkEvents({ session_id: binding.session_id, url: location.origin + location.pathname, events: [], history: false, chat_binding: binding,
      ...runtime.bodySource(bodyEnabled, location.href), stream_optin: bodyEnabled });
    return true;
  }
  // Orchestra's answer to a bound page's post, handed to the page script: the store found the post unjoined (`history_reset`:
  // the page restates the whole history on its next read), and whether the pair's row still holds outstanding work
  // (`observation_hold`: the page states its reads while it does). Each names the pair only and grants nothing; only a
  // delivered answer that states the word is Orchestra's word, so one lost post leaves the page's last word.
  function answerBoundPage(reply, sessionId, binding) {
    if (disposed || !reply) return;
    try {
      if (reply.history_reset === true) window.dispatchEvent(new CustomEvent('chat-watch-cowork-history-reset',
        { detail: { session_id: sessionId, chat_id: binding.chat_id } }));
      if (reply.ok === true && typeof reply.observation_hold === 'boolean') window.dispatchEvent(new CustomEvent('chat-watch-cowork-hold',
        { detail: { session_id: sessionId, chat_id: binding.chat_id, hold: reply.observation_hold } }));
    } catch (_) { /* the page is unloading */ }
  }

  // Claude Cowork: structural rows for the exact session this page shows. An empty batch is the
  // page's discovery row, so Orchestra can offer the session before any event is read.
  function sendCoworkEvents(detail) {
    if (disposed || !coworkSignals) return;
    // The observer splits responses. Never turn an oversized packet into a partial history.
    if (Array.isArray(detail.events) && detail.events.length > coworkSignals.MAX_EVENTS) return;
    // A /cowork/<cse> page is its own session; a /chat/<uuid> page only through its binding.
    const binding = coworkSignals.pageSessionId(detail.url) ? null : coworkSignals.cleanChatBinding(detail.chat_binding);
    const withdrawn = !!binding && detail.chat_binding_withdrawn === true;
    // The withdrawal ends the kept binding wherever the page is now; it reaches Orchestra from that chat's own page.
    const wasBound = !!chatBinding(location.href);
    if (withdrawn && boundChat?.chat_id === binding.chat_id && boundChat.session_id === binding.session_id) boundChat = null;
    const sessionId = binding ? coworkSignals.boundPageSessionId(detail.url, binding) : coworkSignals.pageSessionId(detail.url);
    const shownSession = binding ? coworkSignals.boundPageSessionId(location.href, binding) : coworkSignals.pageSessionId(location.href);
    if (!sessionId || sessionId !== detail.session_id || shownSession !== sessionId) {
      if (wasBound !== !!chatBinding(location.href)) refreshDom();
      return;
    }
    if (binding && !withdrawn) boundChat = binding;
    if (wasBound !== !!chatBinding(location.href)) refreshDom();
    const body = runtime.bodySource(bodyEnabled, location.href);
    const bodyCurrent = bodyEnabled && detail.stream_optin === true && detail.body_source_epoch === body.body_source_epoch;
    // A bound page's metadata consent, restated as current only while the metadata switch is on and the page script spoke for
    // this document's current revision. Its turn results' session cost statements ride only then.
    const metadataCurrent = metadataEnabled && detail.metadata_consent === true
      && detail.metadata_source_epoch === runtime.metadataSource(metadataEnabled, location.href).metadata_source_epoch;
    const metadata = coworkSignals.packetMetadata(detail, { allowPermissionBody: bodyCurrent });
    // A bound page's chat name is page text: stated only under the body source revision it was read under, else withdrawn.
    if (binding && Object.hasOwn(metadata, 'native_title') && !(bodyCurrent && metadata.title_body_source_epoch === body.body_source_epoch)) {
      metadata.native_title = null;
    }
    const events = coworkSignals.projectEvents(Array.isArray(detail.events) ? detail.events : [], { browserRoute: true, coworkNotificationReport: true });
    send({
      type: 'COWORK_EVENTS',
      payload: {
        provider: 'claude',
        session_id: sessionId,
        url: pageAddress(detail.url),
        title: bodyEnabled ? String(document.title || '') : '',
        history: detail.history === true,
        ...body,
        stream_optin: bodyCurrent,
        ...(bodyCurrent && detail.content ? { content: detail.content } : {}),
        ...metadata,
        ...(typeof detail.metadata_consent === 'boolean' && /^[A-Za-z0-9_-]{8,100}:(0|[1-9]\d{0,15})$/.test(detail.metadata_source_epoch || '')
          ? { metadata_consent: metadataCurrent, metadata_source_epoch: detail.metadata_source_epoch } : {}),
        events: metadataCurrent ? events : events.map(coworkSignals.withoutResultCost),
      },
    }, binding && !withdrawn ? reply => answerBoundPage(reply, sessionId, binding) : undefined);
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
  // A bound chat is its Cowork session's page (one row per conversation): its ordinary chat readers forward nothing.
  function forwardClaudeTools(event) {
    try {
      if (disposed || !claudeToolSignals || chatBinding(location.href)) return;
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
      if (disposed || !bodyEnabled || chatBinding(location.href)) return;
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
    // The worker's pulse for a watched Cowork tab (background.js), handed to the page script as `chat-watch-pulse`: a hidden
    // tab's own timers run late, the worker's do not. It carries no data and grants nothing.
    if (message?.type === 'CHAT_WATCH_PULSE') {
      try { window.dispatchEvent(new CustomEvent('chat-watch-pulse', { detail: {} })); } catch (_) { /* the page is unloading */ }
      sendResponse({ ok: true });
      return false;
    }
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
    if (globalThis.__orchestraClaudeBoundChat === boundChatShown) delete globalThis.__orchestraClaudeBoundChat;
    if (globalThis.__orchestraClaudeBoundChatKeepAlive === boundChatKeepAlive) delete globalThis.__orchestraClaudeBoundChatKeepAlive;
    boundChat = null;
  }

  globalThis.__orchestraClaudeWebRelayDispose = dispose;
  globalThis.__orchestraClaudeBoundChat = boundChatShown;
  globalThis.__orchestraClaudeBoundChatKeepAlive = boundChatKeepAlive;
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
