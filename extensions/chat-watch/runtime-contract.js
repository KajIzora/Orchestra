'use strict';

(function initializeOrchestraChatWatchRuntime(root) {
  const RUNTIME_REVISION = 'public-runtime-8';
  const STREAM_BODY_KEY = 'taskAppChatWatchStreamBody';
  const SEND_METADATA_KEY = 'taskAppChatWatchSendMetadata';
  const CHAT_STATES = Object.freeze({
    unsupported: 'unsupported',
    idle: 'idle',
    generating: 'generating',
    needsInput: 'needs-input',
    // A Claude web surface whose state is read from its own task history and shown in Orchestra
    // rather than in this popup.
    watching: 'watching',
  });
  const CONNECTION_STATES = Object.freeze({
    disconnected: 'disconnected',
    connected: 'connected',
  });
  const DELIVERY_STATES = Object.freeze({
    idle: 'idle',
    delivered: 'delivered',
    error: 'delivery-error',
  });
  const PROVIDERS = Object.freeze([
    Object.freeze({
      id: 'chatgpt',
      label: 'ChatGPT',
      hosts: Object.freeze(['chatgpt.com', 'chat.openai.com']),
      conversationPatterns: Object.freeze([/\/c\/([^/?#]+)/i]),
    }),
    Object.freeze({
      id: 'claude',
      label: 'Claude',
      hosts: Object.freeze(['claude.ai']),
      conversationPatterns: Object.freeze([
        /\/chat\/([^/?#]+)/i,
        /\/project\/[^/]+\/chat\/([^/?#]+)/i,
      ]),
    }),
    Object.freeze({
      id: 'gemini',
      label: 'Gemini',
      hosts: Object.freeze(['gemini.google.com']),
      conversationPatterns: Object.freeze([/\/app\/([^/?#]+)/i]),
    }),
    Object.freeze({
      id: 'grok',
      label: 'Grok',
      hosts: Object.freeze(['grok.com']),
      conversationPatterns: Object.freeze([/\/c\/([^/?#]+)/i]),
    }),
  ]);
  const PROVIDER_IDS = new Set(PROVIDERS.map((provider) => provider.id));
  // Claude web surfaces with their own observers. Their pages are watched by their page scripts,
  // not by the generic chat snapshot. Claude Code in the browser (claude.ai/code) is not watched
  // (since 2026-11-18): claudeWebSurfaceFromUrl still names its pages 'code' so the generic chat
  // snapshot stays off them, but no observer, relay or status treats them as watched. The standalone
  // Claude Design site (claude.ai/design) is not watched either (since 2026-11-19), named 'design' the same way.
  const CLAUDE_WEB_SURFACES = Object.freeze([
    Object.freeze({ id: 'cowork', label: 'Claude Cowork' }),
  ]);
  const CLAUDE_WEB_SURFACE_IDS = new Set(CLAUDE_WEB_SURFACES.map((surface) => surface.id));

  function cleanString(value, maxLength) {
    if (typeof value !== 'string') return '';
    return value.trim().slice(0, maxLength);
  }

  function normalizeConversationId(value) {
    return cleanString(value, 256).toLowerCase();
  }

  function isProviderHost(hostname, allowedHost) {
    const host = cleanString(hostname, 255).toLowerCase();
    return host === allowedHost || host.endsWith(`.${allowedHost}`);
  }

  function providerFromUrl(rawUrl) {
    let url;
    try {
      url = new URL(String(rawUrl || ''));
    } catch (_) {
      return null;
    }
    return PROVIDERS.find((provider) =>
      provider.hosts.some((host) => isProviderHost(url.hostname, host))
    ) || null;
  }

  function conversationIdFromUrl(providerId, rawUrl) {
    const provider = PROVIDERS.find((candidate) => candidate.id === providerId);
    if (!provider) return '';
    let pathname;
    try {
      pathname = new URL(String(rawUrl || '')).pathname;
    } catch (_) {
      return '';
    }
    for (const pattern of provider.conversationPatterns) {
      const match = pathname.match(pattern);
      if (match) return normalizeConversationId(match[1]);
    }
    return '';
  }

  // The composer is an observation about the current ChatGPT conversation only. A home-page
  // composer has no durable conversation identity, and other routes cannot own its effort.
  function chatGptConversationRoute(rawUrl) {
    try {
      const url = new URL(String(rawUrl || ''));
      if (!['https://chatgpt.com', 'https://chat.openai.com'].includes(url.origin)
          || url.username || url.password) return null;
      const match = url.pathname.match(/^\/c\/([^/]+)\/?$/i);
      return match && !/^(?:web|local-chatgpt)(?::|%3a)/i.test(match[1])
        ? { conversationId: normalizeConversationId(match[1]), url: `${url.origin}${url.pathname}` } : null;
    } catch (_) { return null; }
  }

  const CHATGPT_EFFORT_WORDS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'extra', 'extended', 'standard']);
  function cleanChatGptEffort(value) {
    const word = typeof value === 'string' ? value.trim().toLowerCase() : '';
    return CHATGPT_EFFORT_WORDS.has(word) ? word : '';
  }

  function chatGptComposerEffort(doc, rawUrl, visible) {
    if (!chatGptConversationRoute(rawUrl) || !doc || typeof doc.querySelectorAll !== 'function') return '';
    const forms = Array.from(doc.querySelectorAll('form[data-chatgpt-composer]')).filter(visible);
    if (forms.length !== 1) return '';
    const form = forms[0];
    const editors = Array.from(form.querySelectorAll('[role="textbox"][contenteditable="true"][aria-label="Ask ChatGPT"]')).filter(visible);
    if (editors.length !== 1) return '';
    const buttons = Array.from(form.querySelectorAll('button[data-codex-intelligence-trigger="true"][data-composer-navigation-target="reasoning"][aria-label="Select ChatGPT model"]')).filter(visible);
    return buttons.length === 1 ? cleanChatGptEffort(buttons[0].getAttribute('data-selected-reasoning-effort')) : '';
  }

  // Ordinary Claude Chat only. The exact conversation route and active reply composer identify
  // Chat even when the only mode radios on the page belong to sidebar navigation.
  function claudeConversationRoute(rawUrl) {
    try {
      const url = new URL(String(rawUrl || ''));
      if (url.origin !== 'https://claude.ai' || url.username || url.password) return null;
      const match = url.pathname.match(/^\/chat\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/?$/i);
      return match ? { conversationId: match[1].toLowerCase(), url: `${url.origin}${url.pathname}` } : null;
    } catch (_) { return null; }
  }

  function claudeComposerEffort(doc, rawUrl, visible) {
    if (!claudeConversationRoute(rawUrl) || !doc || typeof doc.querySelectorAll !== 'function') return '';
    const composers = Array.from(doc.querySelectorAll('[data-cds="ChatComposer"]')).filter(visible);
    if (composers.length !== 1) return '';
    const composer = composers[0];
    if (composer.getAttribute('data-form') !== 'reply') return '';
    const editors = Array.from(composer.querySelectorAll('[data-testid="chat-input"][data-cds="Editor"][contenteditable="true"]')).filter(visible);
    const buttons = Array.from(composer.querySelectorAll('button[data-testid="model-selector-dropdown"][data-cds="ModelSelector"]')).filter(visible);
    if (editors.length !== 1 || buttons.length !== 1) return '';
    // Composer mode radios, when present, override the route. Read live checked properties;
    // an initial checked attribute may remain after switching modes.
    const chatRadios = Array.from(composer.querySelectorAll('input[type="radio"][value="chat"]'));
    const coworkRadios = Array.from(composer.querySelectorAll('input[type="radio"][value="cowork"]'));
    if ((chatRadios.length || coworkRadios.length)
        && (chatRadios.length !== 1 || chatRadios[0].checked !== true
          || chatRadios[0].isConnected === false || coworkRadios.length > 1
          || coworkRadios.some(radio => radio.isConnected === false || radio.checked === true))) return '';
    const label = buttons[0].getAttribute('aria-label') || '';
    const match = label.match(/^Model:\s+\S(?:.*\S)?\s+(Low|Medium|High|Max|Extra|Extended|Standard)$/i);
    return match ? match[1].toLowerCase() : '';
  }

  function browserModelFromLabel(provider, label) {
    if (typeof label !== 'string' || !label || label.length > 80 || /[\r\n\0]/.test(label)) return null;
    // A ChatGPT model label by its own shape, never a list of models (lib/browser_model_snapshot.js CHATGPT_MODEL_LABEL).
    if (provider === 'chatgpt' && /^(?:Latest|GPT-\d+(?:\.\d+){0,3}[a-z]?(?: [A-Za-z][A-Za-z0-9.+-]{0,23}){0,2})$/.test(label)) return label;
    if (provider === 'grok' && ['Auto', 'Fast', 'Expert', 'Build', 'Heavy'].includes(label)) return label;
    if (provider === 'gemini' && ['Open mode picker, currently Flash', 'Open mode picker, currently Pro', 'Open mode picker, currently Neon'].includes(label)) return label.slice('Open mode picker, currently '.length);
    if (provider !== 'claude') return null;
    const match = label.match(/^Model: (.+?)(?: (Low|Medium|High|Max|Extra|Extended|Standard))?$/);
    return match && ['Sonnet 5', 'Sonnet 5.5', 'Opus 5', 'Opus 5.5', 'Haiku 4.5'].includes(match[1]) ? match[1] : null;
  }

  function browserModelForSnapshot(value, conversationId) {
    if (!value || value.model_source !== 'native_composer_label' || typeof conversationId !== 'string'
      || !conversationId || typeof value.conversation_id !== 'string' || value.conversation_id.toLowerCase() !== conversationId.toLowerCase()) return null;
    const model = browserModelFromLabel(value.provider, value.model_label);
    if (!model || model !== value.model) return null;
    const route = value.provider === 'chatgpt' ? chatGptConversationRoute(value.url)
      : value.provider === 'claude' ? claudeConversationRoute(value.url)
        : nativeModeConversationRoute(value.provider, value.url);
    return route?.conversationId === conversationId.toLowerCase()
      ? { model, model_source: 'native_composer_label', model_label: value.model_label } : null;
  }

  function chatGptComposerModel(doc, rawUrl, visible) {
    if (!chatGptConversationRoute(rawUrl) || !doc || typeof doc.querySelectorAll !== 'function') return null;
    const forms = Array.from(doc.querySelectorAll('form[data-chatgpt-composer]')).filter(visible);
    if (forms.length !== 1) return null;
    const editors = Array.from(forms[0].querySelectorAll('[role="textbox"][contenteditable="true"][aria-label="Ask ChatGPT"]')).filter(visible);
    const buttons = Array.from(forms[0].querySelectorAll('button[data-codex-intelligence-trigger="true"][data-composer-navigation-target="reasoning"][aria-label="Select ChatGPT model"]')).filter(visible);
    if (editors.length !== 1 || buttons.length !== 1) return null;
    const label = String(buttons[0].innerText || buttons[0].textContent || '').trim();
    const model = browserModelFromLabel('chatgpt', label);
    return model ? { model, model_source: 'native_composer_label', model_label: label } : null;
  }

  function claudeComposerModel(doc, rawUrl, visible) {
    if (!claudeConversationRoute(rawUrl) || !doc || typeof doc.querySelectorAll !== 'function') return null;
    const composers = Array.from(doc.querySelectorAll('[data-cds="ChatComposer"]')).filter(visible);
    if (composers.length !== 1 || composers[0].getAttribute('data-form') !== 'reply') return null;
    const composer = composers[0];
    const editors = Array.from(composer.querySelectorAll('[data-testid="chat-input"][data-cds="Editor"][contenteditable="true"]')).filter(visible);
    const buttons = Array.from(composer.querySelectorAll('button[data-testid="model-selector-dropdown"][data-cds="ModelSelector"]')).filter(visible);
    if (editors.length !== 1 || buttons.length !== 1) return null;
    const chat = Array.from(composer.querySelectorAll('input[type="radio"][value="chat"]'));
    const cowork = Array.from(composer.querySelectorAll('input[type="radio"][value="cowork"]'));
    if ((chat.length || cowork.length) && (chat.length !== 1 || chat[0].checked !== true || chat[0].isConnected === false
      || cowork.length > 1 || cowork.some(radio => radio.isConnected === false || radio.checked === true))) return null;
    const label = String(buttons[0].getAttribute('aria-label') || '');
    const model = browserModelFromLabel('claude', label);
    return model ? { model, model_source: 'native_composer_label', model_label: label } : null;
  }

  // Background-readable native selected labels. Mode names do not establish an engine version.
  function nativeModeConversationRoute(provider, rawUrl) {
    try {
      const url = new URL(String(rawUrl || ''));
      if (url.username || url.password) return null;
      const match = provider === 'gemini' && url.origin === 'https://gemini.google.com'
        ? url.pathname.match(/^\/app\/([0-9a-f]{16})\/?$/i)
        : provider === 'grok' && url.origin === 'https://grok.com'
          ? url.pathname.match(/^\/c\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/?$/i) : null;
      return match ? { conversationId: match[1].toLowerCase() } : null;
    } catch (_) { return null; }
  }

  function geminiComposerModel(doc, rawUrl, visible) {
    if (!nativeModeConversationRoute('gemini', rawUrl) || !doc || typeof doc.querySelectorAll !== 'function') return null;
    const buttons = Array.from(doc.querySelectorAll('button[data-test-id="bard-mode-menu-button"]')).filter(visible);
    if (buttons.length !== 1) return null;
    const labels = Array.from(buttons[0].querySelectorAll('.picker-primary-text')).filter(visible);
    if (labels.length !== 1) return null;
    const label = String(buttons[0].getAttribute('aria-label') || '');
    const model = browserModelFromLabel('gemini', label);
    if (!model || String(labels[0].textContent || '').trim() !== model) return null;
    return { model, model_source: 'native_composer_label', model_label: label };
  }

  function grokComposerModel(doc, rawUrl, visible) {
    if (!nativeModeConversationRoute('grok', rawUrl) || !doc || typeof doc.querySelectorAll !== 'function') return null;
    const buttons = Array.from(doc.querySelectorAll('button[id="model-select-trigger"][aria-label="Model select"]')).filter(visible);
    if (buttons.length !== 1) return null;
    const labels = Array.from(buttons[0].querySelectorAll('.truncate')).filter(visible);
    if (labels.length !== 1) return null;
    const label = String(labels[0].textContent || '').trim();
    const model = browserModelFromLabel('grok', label);
    return model ? { model, model_source: 'native_composer_label', model_label: label } : null;
  }

  // Which Claude web surface a claude.ai page belongs to: 'code', 'design', 'cowork' or ''. A 'code'
  // or 'design' page is one the extension does not watch at all (no chat snapshot and no observer).
  // Every Design page counts, the start page (`/design`) included: sending from there moves the tab
  // to `/design/p/<id>`, and a chat snapshot taken before the move was left in Orchestra as a Claude
  // chat stuck on "generating" (S13 smoke turn, 2026-09-24).
  function claudeWebSurfaceFromUrl(rawUrl) {
    let url;
    try {
      url = new URL(String(rawUrl || ''));
    } catch (_) {
      return '';
    }
    if (url.origin !== 'https://claude.ai') return '';
    if (/^\/code(?:\/|$)/.test(url.pathname)) return 'code';
    if (/^\/design(?:\/|$)/.test(url.pathname)) return 'design';
    if (/^\/cowork(?:\/|$)/.test(url.pathname)) return 'cowork';
    return '';
  }

  function deriveChatState(input) {
    if (!input || input.supported !== true) return CHAT_STATES.unsupported;
    if (input.needsInput === true) return CHAT_STATES.needsInput;
    if (input.generating === true) return CHAT_STATES.generating;
    return CHAT_STATES.idle;
  }

  function bodyConsentFields(value) {
    return value && typeof value.body_consent === 'boolean' && /^[A-Za-z0-9_-]{8,100}:(0|[1-9]\d{0,15})$/.test(value.body_source_epoch || '')
      ? { body_consent: value.body_consent, body_source_epoch: value.body_source_epoch } : {};
  }
  function bodySource(allowed, url = globalThis.location?.href || '') {
    let state = globalThis.__orchestraBrowserBodySource;
    if (!state) state = globalThis.__orchestraBrowserBodySource = {
      id: typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : 'document_' + Math.random().toString(36).slice(2),
      revision: 0, allowed: false, scope: '', known: false };
    let scope = '', known = false;
    try { const u = new URL(url), provider = providerFromUrl(url); const cid = provider && conversationIdFromUrl(provider.id,url);
      scope = (provider?.id || '') + ':' + (cid || u.pathname); known = !!cid || !!claudeWebSurfaceFromUrl(url); } catch (_) {}
    if (state.allowed !== (allowed === true) || state.scope && state.scope !== scope && (state.known || !known)) state.revision++;
    state.allowed = allowed === true; state.scope = scope; state.known = known;
    return { body_consent: state.allowed, body_source_epoch: state.id + ':' + state.revision };
  }
  function metadataSource(allowed, url = globalThis.location?.href || '') {
    let state = globalThis.__orchestraBrowserMetadataSource;
    if (!state) state = globalThis.__orchestraBrowserMetadataSource = {
      id: typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : 'document_' + Math.random().toString(36).slice(2),
      revision: 0, allowed: false, scope: '', known: false };
    let scope = '', known = false;
    try { const u = new URL(url), provider = providerFromUrl(url); const cid = provider && conversationIdFromUrl(provider.id,url);
      scope = (provider?.id || '') + ':' + (cid || u.pathname); known = !!cid || !!claudeWebSurfaceFromUrl(url); } catch (_) {}
    if (state.allowed !== (allowed === true) || state.scope && state.scope !== scope && (state.known || !known)) state.revision++;
    state.allowed = allowed === true; state.scope = scope; state.known = known;
    return { metadata_consent: state.allowed, metadata_source_epoch: state.id + ':' + state.revision };
  }
  function sanitizeSnapshot(input) {
    const value = input && typeof input === 'object' ? input : {};
    const provider = PROVIDER_IDS.has(value.provider) ? value.provider : '';
    const effort = provider === 'chatgpt' ? cleanChatGptEffort(value.effort)
      : provider === 'claude' && ['low', 'medium', 'high', 'max', 'extra', 'extended', 'standard'].includes(value.effort)
        ? value.effort : '';
    const model = browserModelForSnapshot({ ...value, provider }, normalizeConversationId(value.conversation_id));
    return {
      provider,
      ...bodyConsentFields(value),
      ...(typeof value.metadata_consent==='boolean' && /^[A-Za-z0-9_-]{8,100}:(0|[1-9]\d{0,15})$/.test(value.metadata_source_epoch||'') ? {metadata_consent:value.metadata_consent,metadata_source_epoch:value.metadata_source_epoch} : {}),
      conversation_id: normalizeConversationId(value.conversation_id),
      ...(provider==='chatgpt' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value.chatgpt_current_message_id||'') && ['native-thread-search-selection-ids','native-message-role-ids-completed-actions'].includes(value.chatgpt_message_pair_source) ? {chatgpt_current_message_id:value.chatgpt_current_message_id.toLowerCase(),chatgpt_message_pair_source:value.chatgpt_message_pair_source}:{}),
      ...(provider==='chatgpt' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value.user_message_id||'') ? {user_message_id:value.user_message_id.toLowerCase()}:{}),
      // The conversation's origin label as its own record states it (chatgpt-origin-main.js): 'tpp' a conversation started from
      // ChatGPT's Work tab, '' a Chat-tab one. A label of the conversation, not its content, so it needs neither switch.
      ...(provider==='chatgpt' && normalizeConversationId(value.conversation_id) && typeof value.chatgpt_conversation_origin==='string'
        && /^[a-z_]{0,32}$/.test(value.chatgpt_conversation_origin) ? {chatgpt_conversation_origin:value.chatgpt_conversation_origin}:{}),
      // Gemini's conversation title (the tab's own title) is page text: only under Live reply streaming.
      ...(provider==='gemini' && bodyConsentFields(value).body_consent===true && cleanString(value.title, 500) ? {title:cleanString(value.title, 500)}:{}),
      ...(provider==='gemini' && /^r_[0-9a-f]{16}$/.test(value.gemini_response_id||'') ? {gemini_response_id:value.gemini_response_id} : {}),
      ...(provider==='gemini' && value.gemini_completion_query_id===value.gemini_response_id && /^rc_[0-9a-f]{16}$/.test(value.gemini_completion_response_id||'')
        ? {gemini_completion_query_id:value.gemini_completion_query_id,gemini_completion_response_id:value.gemini_completion_response_id}:{}),
      generating: value.generating === true,
      needs_input: value.needs_input === true,
      completion_signal: value.completion_signal === true,
      cancel_signal: value.cancel_signal === true,
      failure_signal: value.failure_signal === true,
      failure_reason: cleanString(value.failure_reason, 80),
      latest_turn:
        Number.isInteger(value.latest_turn) && value.latest_turn >= 0
          ? value.latest_turn
          : null,
      completion_turn:
        Number.isInteger(value.completion_turn) && value.completion_turn >= 0
          ? value.completion_turn
          : null,
      ...(effort ? { effort } : {}),
      ...(model || {}),
    };
  }

  function defaultStatus() {
    return {
      connectionState: CONNECTION_STATES.disconnected,
      deliveryState: DELIVERY_STATES.idle,
      provider: '',
      providerLabel: '',
      surface: '',
      surfaceLabel: '',
      chatState: CHAT_STATES.unsupported,
      taskAssociated: false,
    };
  }

  function sanitizeStatus(input) {
    const value = input && typeof input === 'object' ? input : {};
    const provider = PROVIDERS.find((candidate) => candidate.id === value.provider);
    const connectionState = Object.values(CONNECTION_STATES).includes(value.connectionState)
      ? value.connectionState
      : CONNECTION_STATES.disconnected;
    const deliveryState = Object.values(DELIVERY_STATES).includes(value.deliveryState)
      ? value.deliveryState
      : DELIVERY_STATES.idle;
    const chatState = Object.values(CHAT_STATES).includes(value.chatState)
      ? value.chatState
      : CHAT_STATES.unsupported;
    const surface = provider && provider.id === 'claude'
      ? CLAUDE_WEB_SURFACES.find((candidate) => candidate.id === value.surface)
      : null;
    const status = {
      connectionState,
      deliveryState,
      provider: provider ? provider.id : '',
      providerLabel: provider ? provider.label : '',
      surface: surface ? surface.id : '',
      surfaceLabel: surface ? surface.label : '',
      chatState,
      taskAssociated: value.taskAssociated === true,
    };
    const message = cleanString(value.message, 120);
    if (message) status.message = message;
    return status;
  }

  function isStreamingEnabled(stored) {
    return Boolean(stored && stored[STREAM_BODY_KEY] === true);
  }

  function isMetadataEnabled(stored) {
    return Boolean(stored && stored[SEND_METADATA_KEY] === true);
  }

  // The model and effort statements a Cowork history's projected records carry below the packet's
  // top level (cowork-watch-signals.js projectEvent, code-watch-signals.js projectContent): each
  // event's `stats` (the session's model and effort, token counts), the effort an Agent or Task
  // call starts its sub-agent with (`effort`, or the fact of a refused claim `effort_refused`, on
  // the call's tool_use block), the model a finished sub-agent ran on (`resolved_model`, or
  // `resolved_model_refused`, on the event's cowork_agent_final_identity and on the content
  // sidecar's cowork_agent_final_source), and a completed root result's list cost
  // (`cowork_result_cost`, which names its models). Until 2026-12-06 only `stats` was withheld,
  // so the sub-agent's start effort and its model went out with the switch off. The record's
  // identity, the call's id and name, the sub-agent's lifecycle and the text the streaming
  // switch governs stay. The projections state model or effort nowhere else in a Cowork packet.
  const MODEL_CLAIM_KEYS = ['resolved_model', 'resolved_model_refused'];
  const AGENT_EFFORT_KEYS = ['effort', 'effort_refused'];
  const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  function withoutKeys(value, keys) {
    if (!isRecord(value) || !keys.some((key) => Object.prototype.hasOwnProperty.call(value, key))) return value;
    const out = { ...value };
    for (const key of keys) delete out[key];
    return out;
  }
  function eventWithoutMetadata(input) {
    if (!isRecord(input)) return input;
    const { stats, ...event } = input;
    if (isRecord(event.payload)) {
      const payload = withoutKeys(event.payload, ['cowork_result_cost']);
      const blocks = isRecord(payload.message) && Array.isArray(payload.message.content) ? payload.message.content : null;
      event.payload = blocks && blocks.some((block) => withoutKeys(block, AGENT_EFFORT_KEYS) !== block)
        ? { ...payload, message: { ...payload.message, content: blocks.map((block) => withoutKeys(block, AGENT_EFFORT_KEYS)) } }
        : payload;
    }
    if (Object.prototype.hasOwnProperty.call(event, 'cowork_agent_final_identity')) {
      event.cowork_agent_final_identity = withoutKeys(event.cowork_agent_final_identity, MODEL_CLAIM_KEYS);
    }
    return event;
  }
  // Content records are keyed by event id; Object.fromEntries keeps every key an own property.
  function contentWithoutMetadata(content) {
    const governed = (record) => isRecord(record)
      && withoutKeys(record.cowork_agent_final_source, MODEL_CLAIM_KEYS) !== record.cowork_agent_final_source;
    if (!isRecord(content) || !Object.values(content).some(governed)) return content;
    return Object.fromEntries(Object.entries(content).map(([key, record]) => [key, governed(record)
      ? { ...record, cowork_agent_final_source: withoutKeys(record.cowork_agent_final_source, MODEL_CLAIM_KEYS) } : record]));
  }

  // Apply only AFTER the surface's allowlist projection. Metadata rides beside structural
  // records; remove it without touching their identity, ordering, timestamps or lifecycle facts.
  // Copy instead of mutating: page history and queued snapshots may be reused after a toggle.
  function metadataPayloadWhenEnabled(stored, input) {
    if (isMetadataEnabled(stored)) return input;
    const { session_info, level, effort, model, model_source, model_label, ...payload } = input;
    if (typeof payload.metadata_enabled === 'boolean') {
      const { usage, usage_observed_at, contexts_observed_at, ...scope } = payload;
      return { ...scope, metadata_enabled: false, source_available: false, contexts: [] };
    }
    if (payload.qualification) payload.qualification = { ...payload.qualification, model: '' };
    if (Array.isArray(payload.events)) {
      payload.events = payload.events.map(eventWithoutMetadata);
    }
    if (isRecord(payload.content)) payload.content = contentWithoutMetadata(payload.content);
    if (Array.isArray(payload.observations)) {
      if (typeof payload.model_metadata_enabled === 'boolean') { payload.model_metadata_enabled = false; payload.model_metadata_available = false; }
      payload.observations = payload.observations.map(({ model_selector, ...observation }) => observation);
    }
    return payload;
  }

  // Cowork in the Claude desktop app (desktop-cowork-background.js, read by the background worker for a task Orchestra lists).
  // Its observation's text (`content`, `native_title`) goes only while Live reply streaming is on, beside the task's own
  // Share step in Orchestra (the server's stream_optin). Its model, effort, token and cost statements go only while the
  // metadata switch is on: the events' own (metadataPayloadWhenEnabled), the worker session's level (`native_worker_level`),
  // and each content record's finished sub-agent result (`desktop_agent_result`, which names the model it ran on) and list
  // cost (`desktop_result_cost`). A record left with nothing is dropped. Copies; never mutates.
  function desktopCoworkPayloadWhenEnabled(stored, input) {
    if (!isRecord(input)) return input;
    let payload = input;
    if (!isStreamingEnabled(stored)) {
      const { content, native_title, ...structural } = payload;
      payload = Object.prototype.hasOwnProperty.call(payload, 'stream_optin') ? { ...structural, stream_optin: false } : structural;
    }
    if (!isMetadataEnabled(stored)) {
      const { native_worker_level, ...rest } = metadataPayloadWhenEnabled(stored, payload);
      payload = rest;
      if (isRecord(payload.content)) {
        payload.content = Object.fromEntries(Object.entries(payload.content).flatMap(([key, record]) => {
          if (!isRecord(record)) return [[key, record]];
          const { desktop_agent_result, desktop_result_cost, ...kept } = record;
          return Object.keys(kept).length ? [[key, kept]] : [];
        }));
      }
    }
    return payload;
  }

  function sanitizeAssistantPayload(input) {
    const value = input && typeof input === 'object' ? input : {};
    if (!PROVIDER_IDS.has(value.provider)) return null;
    const text = typeof value.text === 'string' ? value.text.slice(0, 100000) : '';
    const final = value.final === true;
    const association = globalThis.OrchestraClaudeBodyAssociation?.normalize(value);
    if (association === null) return null;
    if (!text && !final && !(association?.claude_tool_request_id && value.provider === 'claude'
      && value.source === 'stream' && cleanString(value.prompt, 10000))) return null;
    return {
      ...(association || {}),
      provider: value.provider,
      conversation_id: normalizeConversationId(value.conversation_id),
      turn_id: cleanString(value.turn_id, 256),
      prompt: cleanString(value.prompt, 10000),
      ...(typeof value.body_source_epoch === 'string' && /^[A-Za-z0-9_-]{8,100}:(0|[1-9]\d{0,15})$/.test(value.body_source_epoch) ? { body_source_epoch: value.body_source_epoch } : {}),
      text,
      final,
      source: value.source === 'stream' ? 'stream' : 'dom',
      t: Number.isFinite(value.t) ? value.t : Date.now(),
    };
  }

  function assistantPayloadWhenEnabled(stored, input) {
    if (!isStreamingEnabled(stored)) return null;
    return sanitizeAssistantPayload(input);
  }

  const api = Object.freeze({
    RUNTIME_REVISION,
    STREAM_BODY_KEY,
    SEND_METADATA_KEY,
    CHAT_STATES,
    CONNECTION_STATES,
    DELIVERY_STATES,
    PROVIDERS,
    CLAUDE_WEB_SURFACES,
    CLAUDE_WEB_SURFACE_IDS,
    providerFromUrl,
    conversationIdFromUrl,
    chatGptConversationRoute,
    chatGptComposerEffort,
    cleanChatGptEffort,
    claudeConversationRoute,
    claudeComposerEffort,
    browserModelFromLabel,
    browserModelForSnapshot,
    chatGptComposerModel,
    claudeComposerModel,
    geminiComposerModel,
    grokComposerModel,
    claudeWebSurfaceFromUrl,
    deriveChatState,
    sanitizeSnapshot,
    bodySource,
    metadataSource,
    bodyConsentFields,
    defaultStatus,
    sanitizeStatus,
    isStreamingEnabled,
    isMetadataEnabled,
    metadataPayloadWhenEnabled,
    desktopCoworkPayloadWhenEnabled,
    sanitizeAssistantPayload,
    assistantPayloadWhenEnabled,
  });

  root.OrchestraChatWatchRuntime = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : window);
