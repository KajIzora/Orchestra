/* Native Claude Cowork history/SSE metadata. Shared by the MAIN and isolated extension worlds. */
(function initCoworkWatchSignals(root) {
  const MAX_EVENTS = 500;
  const MAX_FRAME_CHARS = 1024 * 1024;
  const ID = /^[A-Za-z0-9_.:-]{1,200}$/;
  const SESSION = /^cse_[A-Za-z0-9]{1,160}$/;
  // The worker-build grammar (code-watch-signals.js COWORK_WORKER_BUILD; this copy is pinned equal by
  // tests/claude_browser_record_checks.test.js).
  const WORKER_BUILD = /^(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})(?:-ccs\.sha[0-9a-f]{7,40})?$/;
  // Observed 2026-09-22: a fresh send routes /new -> /cowork/local_<uuid> -> /cowork/cse_<id>.
  // `local_<uuid>` is a PROVISIONAL page/endpoint state, never a conversation identity: it is
  // reported separately so a caller can keep observing without ever binding a watch to it.
  const PROVISIONAL = /^local_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const token = (value) => typeof value === 'string' && ID.test(value) ? value : '';

  function pageSessionId(rawUrl) {
    try {
      const url = new URL(rawUrl);
      if (url.origin !== 'https://claude.ai') return '';
      const match = url.pathname.match(/^\/cowork\/(cse_[A-Za-z0-9]+)\/?$/);
      return match && SESSION.test(match[1]) ? match[1] : '';
    } catch (_) { return ''; }
  }

  // The exact provisional Cowork route only. Never an identity: callers use it to stay armed.
  function pageProvisionalId(rawUrl) {
    try {
      const url = new URL(rawUrl);
      if (url.origin !== 'https://claude.ai') return '';
      const match = url.pathname.match(/^\/cowork\/(local_[0-9a-fA-F-]+)\/?$/);
      return match && PROVISIONAL.test(match[1]) ? match[1] : '';
    } catch (_) { return ''; }
  }

  function eventEndpoint(rawUrl, baseUrl = 'https://claude.ai') {
    try {
      const url = new URL(rawUrl, baseUrl);
      if (url.origin !== 'https://claude.ai') return null;
      const match = url.pathname.match(/^\/v1\/code\/sessions\/((?:cse_[A-Za-z0-9]+|local_[0-9a-fA-F-]+))\/events(\/stream)?$/);
      if (!match) return null;
      // A bound cse endpoint keeps its existing exact shape; only a provisional one is flagged.
      if (SESSION.test(match[1])) return { session_id: match[1], history: !match[2] };
      if (PROVISIONAL.test(match[1])) return { session_id: match[1], history: !match[2], provisional: true };
      return null;
    } catch (_) { return null; }
  }

  // Provenance is the endpoint actually observed, never reconstructed from the page route.
  // Omit cursor/query data; it is not needed to attribute the enclosed events.
  function cleanEndpoint(value) {
    const endpoint = typeof value === 'string' && eventEndpoint(value);
    return endpoint ? `https://claude.ai/v1/code/sessions/${endpoint.session_id}/events${endpoint.history ? '' : '/stream'}` : '';
  }

  function cleanLevel(value) {
    if (!isObject(value)) return null;
    // Only explicit absence is a clear. A malformed or omitted field cannot manufacture one.
    if (value.effort !== null && (!isLevel(value.effort) || !isModel(value.model))) return null;
    const out = { effort: value.effort === null ? null : value.effort.toLowerCase() };
    if (isModel(value.model)) out.model = value.model;
    if (typeof value.observed_at === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value.observed_at)
      && Number.isFinite(Date.parse(value.observed_at))) out.observed_at = value.observed_at;
    return out;
  }

  // The native Cowork client maps config.effort_level + config.model from the session object.
  // The native client accepts session or response_shape on the exact session GET; neither a list item,
  // a route alone nor an unrelated response may state this conversation's level.
  // `binding` (optional): a /chat/<uuid> page bound to the session (merged transport) reads it as its own.
  function sessionLevel(pageUrl, requestUrl, body, binding) {
    const sessionId = binding === undefined ? pageSessionId(pageUrl) : boundPageSessionId(pageUrl, binding);
    if (!sessionId || requestUrl !== `https://claude.ai/v1/code/sessions/${sessionId}`) return null;
    const session = body?.session ?? body?.response_shape;
    if (!isObject(session) || session.id !== sessionId) return null;
    return cleanLevel({ effort: session.config?.effort_level, model: session.config?.model });
  }

  const TITLE_EPOCH = /^[A-Za-z0-9_-]{8,100}:(0|[1-9]\d{0,15})$/;
  // Session title ownership is separate from query/account/SDK metadata. Only
  // explicit session, actor and observation-source statements constrain it.
  const TITLE_SESSION_ALIASES = ['session_id','sessionId','sessionID','native_session_id','nativeSessionId','nativeSessionID',
    'frontend_session_id','frontendSessionId','cse_id','cseId','conversation_id','conversationId','conversationID',
    'conversation_uuid','conversationUuid','conversationUUID'];
  const TITLE_ACTOR_ALIASES = ['agent_id','agentId','agentID','agent_uuid','agentUuid','native_agent_id','nativeAgentId',
    'subagent_id','subagentId','subagentID','subagent_uuid','subagentUuid','child_id','childId','childID','child_uuid','childUuid',
    'native_child_id','nativeChildId','parent_tool_use_id','parentToolUseId','parentToolUseID','parent_tool_id','parentToolId',
    'parent_id','parentId','parent_task_id','parentTaskId','task_id','taskId','native_task_id','nativeTaskId'];
  const TITLE_HOST_ALIASES = ['host','remote_host','remoteHost','source_host','sourceHost','execution_host','executionHost','origin_host','originHost'];
  const TITLE_SOURCE_ALIASES = ['source','execution_source','executionSource','source_kind','sourceKind','origin_source','originSource',
    'execution_mode','executionMode'];
  const TITLE_FLAGS = ['invalid_attribution','invalidAttribution','is_error','isError','isReplay','is_replay','replay',
    'isSidechain','isSideChain','is_sidechain','sidechain','is_background_agent','isBackgroundAgent'];
  const TITLE_CONTAINERS = ['identity','owner','attribution','metadata','context','origin','execution','ownership','actor',
    'source_identity','sourceIdentity','execution_context','executionContext'];
  function titleOwner(value, sessionId, seen=new Set(), depth=0, nested=false) {
    if (!isObject(value) || depth>3 || seen.has(value) || seen.size>=80) return false;
    seen.add(value);
    const fields=Object.getOwnPropertyNames(value);
    if(fields.length>256 || fields.some(k=>{const d=Object.getOwnPropertyDescriptor(value,k);return d.get || d.set;}))return false;
    if(TITLE_SESSION_ALIASES.some(k=>Object.hasOwn(value,k)&&value[k]!==sessionId)
      || TITLE_ACTOR_ALIASES.some(k=>Object.hasOwn(value,k)&&value[k]!==null&&value[k]!=='')
      || TITLE_HOST_ALIASES.some(k=>Object.hasOwn(value,k)&&![null,'','local'].includes(value[k]))
      || TITLE_SOURCE_ALIASES.some(k=>Object.hasOwn(value,k)&&![null,'','local','browser','native-session-title'].includes(value[k]))
      || TITLE_FLAGS.some(k=>Object.hasOwn(value,k)&&value[k]!==false)
      || Object.hasOwn(value,'hostname')&&value.hostname!=='claude.ai')return false;
    for(const k of fields) if(TITLE_CONTAINERS.includes(k) || nested && value[k] && typeof value[k]==='object') {
      if(value[k]!==null && !titleOwner(value[k],sessionId,seen,depth+1,true))return false;
    }
    return true;
  }
  function cleanSessionTitle(value, sessionId) {
    if (!SESSION.test(sessionId || '') || !titleOwner(value,sessionId) || value.session_id !== sessionId
      || value.source_kind !== 'native-session-title' || value.source_url !== `https://claude.ai/v1/code/sessions/${sessionId}`
      || typeof value.text !== 'string' || !value.text.trim() || value.text.length > 10000
      || typeof value.observed_at !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value.observed_at)
      || !Number.isFinite(Date.parse(value.observed_at))
      || typeof value.updated_at !== 'string' || !Number.isFinite(Date.parse(value.updated_at))
      || Date.parse(value.updated_at) > Date.parse(value.observed_at)) return null;
    return { session_id:sessionId,source_kind:'native-session-title',source_url:value.source_url,
      text:value.text.trim().slice(0,500),observed_at:value.observed_at,updated_at:value.updated_at };
  }
  function sessionTitle(pageUrl,requestUrl,body,observedAt,binding) {
    const sid=binding===undefined?pageSessionId(pageUrl):boundPageSessionId(pageUrl,binding);
    try{const page=new URL(pageUrl);if(page.username||page.password)return null;}catch(_){return null;}
    if (!sid || requestUrl !== `https://claude.ai/v1/code/sessions/${sid}` || !titleOwner(body,sid)) return null;
    const stated = ['session','response_shape'].filter(k=>Object.hasOwn(body,k));
    if (!stated.length || stated.some(k=>!titleOwner(body[k],sid) || body[k].id!==sid)) return null;
    // A bound /chat page (merged transport) is named by its chat's own record (chatNameFacts below), never by its
    // session: an upgraded chat's session carries the site's fixed placeholder title. Only an alias page
    // (cowork-route-redirect), whose chat has no record, keeps its session's own title, and only while that
    // session names no chat (no bard-conversation: tag).
    if (binding!==undefined && (cleanChatBinding(binding)?.basis!=='cowork-route-redirect' || stated.some(k=>!Array.isArray(body[k].tags)
      || body[k].tags.length>500 || body[k].tags.some(t=>typeof t!=='string' || t.startsWith('bard-conversation:'))))) return null;
    const session=body[stated[0]];
    if (stated.some(k=>body[k].title!==session.title || body[k].updated_at!==session.updated_at)) return null;
    return cleanSessionTitle({session_id:sid,source_kind:'native-session-title',source_url:requestUrl,
      text:session.title,updated_at:session.updated_at,observed_at:observedAt},sid);
  }
  // A bound /chat page's statement that its session's history cannot be read whole (cowork-chat-main.js): beyond the
  // records the Cowork store keeps ('history_ceiling'), pages that do not join into one contiguous history: a gap, a
  // duplicate, a cursor that does not move back ('history_inconsistent'), or pages too short to reach the session's first
  // record within the read's request cap ('history_request_cap'). It carries no records. Orchestra serves the session's row
  // unknown, its source unavailable, until a bound read publishes records again (lib/browser_cowork.js).
  const HISTORY_LOSS = ['history_ceiling', 'history_inconsistent', 'history_request_cap'];
  function historyLoss(input) {
    return input?.source_available === false && HISTORY_LOSS.includes(input.source_error)
      && Array.isArray(input.events) && input.events.length === 0 ? input.source_error : '';
  }
  // The optional metadata is re-checked at every extension/server boundary. Explicit null
  // means a successful fresh session read stated no level; absent means no read took place.
  function packetMetadata(input, options={}) {
    const source = cleanEndpoint(input?.event_source);
    const level = cleanLevel(input?.level);
    const permission = normalizeChildPermissionPacket(input?.native_child_permission_metadata);
    const quota = normalizeQueryLimitPacket(input?.native_query_limit_metadata);
    const bodyApi=typeof module==='object'&&module.exports?require('./cowork-permission-body-signals'):root.__orchestraCoworkPermissionBodySignals;
    const permissionBody=options.allowPermissionBody===true&&input?.body_consent!==false?bodyApi?.normalizeBodyPacket(input?.native_child_permission_body):null;
    const chatBinding = cleanChatBinding(input?.chat_binding);
    const research = packetResearch(input, chatBinding);
    return { ...(Object.prototype.hasOwnProperty.call(input || {}, 'event_source') ? { event_source: source || null } : {}),
      ...(chatBinding ? { chat_binding: chatBinding } : {}),
      // The page withdrew that binding (its own reads contradicted it): the packet names the binding it withdraws.
      ...(chatBinding && input.chat_binding_withdrawn === true ? { chat_binding_withdrawn: true } : {}),
      // A bound page that states its reads (Chat Watch 0.9.72, cowork-chat-main.js stateHolding): while Orchestra's answer says its row
      // holds outstanding work it posts each read that finds nothing new at most every 20 s, so its silence means it stopped reading
      // (lib/browser_chat.js, the frozen-tab rule: Kaj's decision of 2026-11-16). The word only; an older page states nothing.
      ...(chatBinding && input.states_reads === true ? { states_reads: true } : {}),
      ...(Object.prototype.hasOwnProperty.call(input || {}, 'response_witness')
        ? { response_witness: cleanResponseWitness(input.response_witness) } : {}),
      // One read published in parts (a history longer than one packet): every part but the last states that the read
      // continues, so the served state moves only at the last part, the one holding the read's newest records.
      ...(input?.history_continues === true && input.history === true && Array.isArray(input.events) && input.events.length
        ? { history_continues: true } : {}),
      ...(historyLoss(input) ? { source_available: false, source_error: historyLoss(input) } : {}),
      // A bound /chat page's metadata consent as its packet states it (Chat Watch 0.9.65; the relay restates it as current or
      // not): the consent its turn's tokens and session cost ride under, and the consent revision it speaks for.
      ...(typeof input?.metadata_consent === 'boolean' ? { metadata_consent: input.metadata_consent } : {}),
      ...(typeof input?.metadata_consent === 'boolean' && TITLE_EPOCH.test(input.metadata_source_epoch || '')
        ? { metadata_source_epoch: input.metadata_source_epoch } : {}),
      ...(input?.level === null || level ? { level } : {}),
      ...(permission ? { native_child_permission_metadata: permission } : {}),
      ...(permissionBody&&permissionBody.body_source_epoch===input.body_source_epoch?{native_child_permission_body:permissionBody}:{}),
      ...(quota ? { native_query_limit_metadata: quota } : {}),
      // A bound /chat page's statement of one research's status (Chat Watch 0.9.66; researchStatusRead, cleanResearchStatus).
      ...(research ? { research_status: research } : {}),
      ...(Object.hasOwn(input || {}, 'native_title') && TITLE_EPOCH.test(input.title_body_source_epoch || '')
        ? { native_title: packetTitle(input, chatBinding), title_body_source_epoch:input.title_body_source_epoch,
          ...(typeof input.title_observed_at==='string' && Number.isFinite(Date.parse(input.title_observed_at)) ? {title_observed_at:input.title_observed_at} : {}) } : {}) };
  }
  // The title a packet may state for the page it names: a /cowork page its session's title; a /chat page only through
  // its binding, as its chat's own name (native-chat-name) or, on an alias page alone, its session's title. Else null.
  function packetTitle(input, chatBinding) {
    const value = input?.native_title, sid = input?.session_id, chat = pageSessionId(input?.url) ? '' : pageChatId(input?.url);
    if (!chat) return cleanSessionTitle(value, sid);
    if (!chatBinding || chatBinding.chat_id !== chat) return null;
    if (isObject(value) && value.source_kind === CHAT_TITLE_KIND) return cleanChatTitle(value, sid, chat);
    return chatBinding.basis === 'cowork-route-redirect' ? cleanSessionTitle(value, sid) : null;
  }

  function cleanResponseWitness(value) {
    const clock = v => v === null || (Number.isSafeInteger(v) && v >= 0 && v <= 8640000000000000);
    if (!isObject(value) || typeof value.invalid_queries !== 'boolean'
      || !clock(value.latest_query_at) || !clock(value.other_query_at)
      || (value.other_query_at !== null && (value.latest_query_at === null || value.other_query_at > value.latest_query_at))
      || !(value.through_sequence === null || (typeof value.through_sequence === 'string' && /^\d{1,20}$/.test(value.through_sequence)))) return null;
    return { latest_query_at: value.latest_query_at, other_query_at: value.other_query_at,
      invalid_queries: value.invalid_queries || value.incomplete_source === true,
      through_sequence: value.through_sequence,
      ...(value.incomplete_source === true ? { incomplete_source: true } : {}) };
  }

  // Merged transport (live 2026-11-04, claude-ai-merged-transport-discovery): a claude.ai /chat/<uuid>
  // conversation's first tool turn reaches its new workspace session as ONE client `control_request`
  // (subtype `turn_handoff`), not a client `user` row. The request relays the human message itself (exactly
  // one `user` entry naming the workspace session, no parent) beside the carried tool calls, and its
  // `relay_marker` names the chat conversation and that message (the anchor). The worker's root `result`
  // states the control request's own uuid as `user_message_uuid` (and the relayed message among
  // `user_message_uuids`), so the control request IS the turn's native query. Projection keeps identities
  // only: the relayed message's uuid and session and the marker's conversation uuid. A malformed handoff is
  // unreadable (`invalid`), never a query. Accepts the raw request (messages) or its projection, idempotently.
  const CHAT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const HANDOFF_KEYS = ['handoff_user_uuid', 'handoff_session_id', 'handoff_conversation_uuid'];
  function handoffFields(request) {
    if (!isObject(request) || request.subtype !== 'turn_handoff') return null;
    const projected = HANDOFF_KEYS.some(k => Object.hasOwn(request, k));
    if (!Object.hasOwn(request, 'messages')) {
      if (!projected || !token(request.handoff_user_uuid) || !SESSION.test(request.handoff_session_id || '')
        || Object.hasOwn(request, 'handoff_conversation_uuid') && !CHAT_UUID.test(request.handoff_conversation_uuid || '')) return { invalid: true };
      return { handoff_user_uuid: request.handoff_user_uuid, handoff_session_id: request.handoff_session_id,
        ...(Object.hasOwn(request, 'handoff_conversation_uuid') ? { handoff_conversation_uuid: request.handoff_conversation_uuid.toLowerCase() } : {}) };
    }
    const messages = request.messages;
    if (projected || !Array.isArray(messages) || !messages.length || messages.length > 100) return { invalid: true };
    const users = messages.filter(m => isObject(m) && m.type === 'user');
    const user = users.length === 1 ? users[0] : null;
    if (!user || !token(user.uuid) || !SESSION.test(user.session_id || '') || user.parent_tool_use_id !== null
      || user.message?.role !== 'user'
      || messages.some(m => !isObject(m) || !['user', 'assistant'].includes(m.type) || m.session_id !== user.session_id
        || m.parent_tool_use_id !== null || m.type === 'assistant' && (!token(m.uuid) || m.uuid === user.uuid))) return { invalid: true };
    const out = { handoff_user_uuid: user.uuid, handoff_session_id: user.session_id };
    if (Object.hasOwn(request, 'relay_marker')) {
      const marker = request.relay_marker;
      let content = null;
      try { content = isObject(marker) && typeof marker.content === 'string' && marker.content.length <= 4096 ? JSON.parse(marker.content) : null; } catch (_) { content = null; }
      if (!isObject(content) || !CHAT_UUID.test(content.conversation_uuid || '') || content.anchor_line_uuid !== user.uuid
        || Object.hasOwn(marker, 'sessionId') && marker.sessionId !== user.session_id) return { invalid: true };
      out.handoff_conversation_uuid = content.conversation_uuid.toLowerCase();
    }
    return out;
  }
  // The relayed human message's text as the page showed it: its text blocks, without a block that is exactly one
  // client-injected <system-reminder> element (the client's clock/timezone note, its own block in the native relay;
  // the chat tree's own copy of the human message carries no such block). A block holding anything outside one
  // element (typed text between two elements included) is the human's and is kept whole. Body opt-in callers only;
  // '' when there is no such message.
  const ONE_REMINDER_BLOCK = /^\s*<system-reminder>(?:(?!<\/system-reminder>)[\s\S])*<\/system-reminder>\s*$/;
  function handoffPromptText(request) {
    const fields = handoffFields(request);
    if (!fields || fields.invalid || !Array.isArray(request.messages)) return '';
    const user = request.messages.find(m => m.type === 'user');
    const content = user?.message?.content;
    const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];
    return blocks.filter(b => b && b.type === 'text' && typeof b.text === 'string'
      && !ONE_REMINDER_BLOCK.test(b.text)).map(b => b.text).join('\n\n');
  }
  // The one native root-query row of a turn, by its own identity: the page's client `user` message
  // (shouldQuery not false) or a merged-transport `turn_handoff` client control request. '' otherwise.
  function nativeQueryId(event) {
    const p = event?.payload;
    if (event?.source !== 'client' || !isObject(p) || p.invalid_attribution === true) return '';
    if (p.type === 'user') return p.shouldQuery !== false && token(p.uuid) ? p.uuid : '';
    if (p.type !== 'control_request' || p.request?.subtype !== 'turn_handoff' || !token(p.uuid)) return '';
    const fields = handoffFields(p.request);
    return fields && !fields.invalid ? p.uuid : '';
  }
  // Opt-in content of handoff queries, keyed by event like the shared content projection: the relayed human
  // message cut as a client user prompt is (trimmed, 200 characters). Raw native events only; body opt-in callers.
  function handoffContent(events) {
    const out = {};
    for (const raw of Array.isArray(events) ? events.slice(0, MAX_EVENTS) : []) {
      if (raw?.payload?.type !== 'control_request' || !nativeQueryId(raw) || !token(raw.event_id) || raw.payload.uuid !== raw.event_id) continue;
      const text = handoffPromptText(raw.payload.request).trim().slice(0, 200);
      if (text) out[raw.event_id] = { text };
    }
    return out;
  }
  // The session a query row states: the user row's own session_id, or the relayed message's.
  function nativeQuerySession(event) {
    const p = event?.payload;
    if (p?.type === 'control_request') { const f = handoffFields(p.request); return f && !f.invalid ? f.handoff_session_id : ''; }
    return typeof p?.session_id === 'string' ? p.session_id : '';
  }

  // ---- Merged transport: which workspace session a /chat/<uuid> page shows ----
  // A /chat conversation that ran a tool is upgraded to a workspace session (cse); every later turn of it is that
  // session's own /v1/code/sessions/<cse>/events (the chat tree keeps only text and a placeholder per tool block).
  // A binding comes only from a response the page itself fetched, never from an address bar or a guess:
  //   'session-conversation-tag'  the page's own GET of the session object /v1/code/sessions/<cse> (in the form the
  //                               page sends it: sessionObjectRead) while it shows /chat/<uuid> answers that exact
  //                               session, whose tags name `bard-conversation:<uuid>`;
  //   'conversation-list'         the page's own chat_conversations_v2 list states item <uuid> with
  //                               workspace_upgraded true and workspace_session_id <cse>;
  //   'cowork-route-redirect'     a /cowork/<cse> page read that session itself and the site's own replaceState
  //                               then moved it (same document, no other route between) to /chat/<alias>
  //                               within COWORK_REDIRECT_MS: the site's client-side redirect is the only native
  //                               statement of an alias (its chat tree is 404, it is in no list item, and the
  //                               session object does not name it). A pushState (a link or sidebar click), a
  //                               popstate (Back/Forward) or a move noticed only by polling is the user's own
  //                               navigation and states nothing. It is the weakest statement: a read showing
  //                               that chat's own record (chatRecordsShown) refutes it (aliasRefuted), and the
  //                               site's own record of the chat (its session's tag or its list item) outranks it.
  const ISO_MS = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
  const BINDING_BASES = new Set(['session-conversation-tag', 'conversation-list', 'cowork-route-redirect']);
  const COWORK_REDIRECT_MS = 15000;
  function pageChatId(rawUrl) {
    try {
      const url = new URL(rawUrl);
      if (url.origin !== 'https://claude.ai' || url.username || url.password) return '';
      const match = url.pathname.match(/^\/chat\/([0-9a-fA-F-]{36})\/?$/);
      return match && CHAT_UUID.test(match[1]) ? match[1].toLowerCase() : '';
    } catch (_) { return ''; }
  }
  function cleanChatBinding(value) {
    if (!isObject(value) || !CHAT_UUID.test(value.chat_id || '') || !SESSION.test(value.session_id || '')
      || !BINDING_BASES.has(value.basis) || typeof value.observed_at !== 'string' || !ISO_MS.test(value.observed_at)
      || !Number.isFinite(Date.parse(value.observed_at))) return null;
    return { chat_id: value.chat_id.toLowerCase(), session_id: value.session_id, basis: value.basis, observed_at: value.observed_at };
  }
  // The workspace session a page shows: its own /cowork/<cse> route, or a /chat/<uuid> page `binding` binds.
  function boundPageSessionId(rawUrl, binding) {
    const own = pageSessionId(rawUrl);
    if (own) return own;
    const clean = cleanChatBinding(binding), chat = pageChatId(rawUrl);
    return clean && chat && clean.chat_id === chat ? clean.session_id : '';
  }
  // The page's own read of one session object: that path, with whatever query the page adds. The session is the path's;
  // a query names no other session or chat, and the answer must still be that session (its id) with its tags naming the
  // chat. Live 2026-11-12 (a send from /new, the lane's R2 probe): the /chat page read its new session three times as
  // /v1/code/sessions/<cse>?omit_bound_device=true, where on 2026-11-05 (merged-U, merged-U2) it read the bare path. Until
  // Chat Watch 0.9.64 only the bare path was read, so that page stated no binding until a reload read its chat list.
  function sessionObjectRead(requestUrl) {
    try {
      const u = new URL(requestUrl);
      const match = u.origin === 'https://claude.ai' && !u.hash && u.pathname.match(/^\/v1\/code\/sessions\/(cse_[A-Za-z0-9]+)$/);
      return match && SESSION.test(match[1]) ? match[1] : '';
    } catch (_) { return ''; }
  }
  // The page's own session-object read. null: it states nothing about a chat; {binding}: it binds the /chat page
  // it was read on; {contradiction}: the session object names another (or more than one) chat conversation.
  function sessionConversationBinding(pageUrl, requestUrl, body, observedAt) {
    const chat = pageChatId(pageUrl), sid = sessionObjectRead(requestUrl);
    if (!chat || !sid || !isObject(body)) return null;
    const stated = ['session', 'response_shape'].filter(k => Object.hasOwn(body, k));
    if (!stated.length || stated.some(k => !isObject(body[k]) || body[k].id !== sid || !Array.isArray(body[k].tags) || body[k].tags.length > 500)) return null;
    const named = new Set(stated.flatMap(k => body[k].tags).filter(t => typeof t === 'string' && t.startsWith('bard-conversation:'))
      .map(t => t.slice('bard-conversation:'.length).toLowerCase()));
    if (!named.size) return null;
    if (named.size !== 1 || !named.has(chat)) return { contradiction: true, session_id: sid };
    const binding = cleanChatBinding({ chat_id: chat, session_id: sid, basis: 'session-conversation-tag', observed_at: observedAt });
    return binding ? { binding } : null;
  }
  // The page's own conversation list: one statement per upgraded item (not-upgraded items state nothing: the
  // list is read with consistency=eventual, so an item may lag its own upgrade). null when it is not that list.
  function conversationListBindings(requestUrl, body, observedAt) {
    let list = false;
    try {
      const u = new URL(requestUrl);
      list = u.origin === 'https://claude.ai' && !u.hash && /^\/api\/organizations\/[0-9a-fA-F-]{36}\/chat_conversations_v2$/.test(u.pathname);
    } catch (_) {}
    if (!list || !isObject(body) || !Array.isArray(body.data) || body.data.length > 1000) return null;
    const out = [];
    for (const item of body.data) {
      if (!isObject(item) || item.workspace_upgraded !== true || !CHAT_UUID.test(item.uuid || '')) continue;
      const binding = cleanChatBinding({ chat_id: item.uuid, session_id: item.workspace_session_id, basis: 'conversation-list', observed_at: observedAt });
      if (binding) out.push(binding);
    }
    return out;
  }
  // The alias redirect: the site's own replaceState (`via`) took the page from /cowork/<cse> straight to /chat/<alias>
  // after its own read of <cse>. Any other move (pushState, popstate, a poll) is the user's navigation: nothing.
  function coworkRedirectBinding({ fromUrl, toUrl, sessionRead, at, via }) {
    const sid = pageSessionId(fromUrl), chat = pageChatId(toUrl);
    if (via !== 'replaceState' || !sid || !chat || !isObject(sessionRead) || sessionRead.session_id !== sid || !Number.isFinite(sessionRead.at)
      || !Number.isFinite(at) || at < sessionRead.at || at - sessionRead.at > COWORK_REDIRECT_MS) return null;
    return cleanChatBinding({ chat_id: chat, session_id: sid, basis: 'cowork-route-redirect', observed_at: new Date(at).toISOString() });
  }
  // The chats one of the page's own reads shows to have a chat record of their own: its GET of one chat record answered
  // 2xx (that chat; no body is needed), or its conversation list (each item, with the workspace session it is upgraded
  // to, else null). [] when the read shows none (an alias page's record GET is 404); null when it is no such read.
  function chatRecordsShown(requestUrl, status, body) {
    const read = chatRecordRead(requestUrl);
    if (!read) return null;
    if (!Number.isInteger(status) || status < 200 || status > 299) return [];
    if (read.record === 'conversation-tree') return [{ chat_id: read.chat_id, session_id: null }];
    if (!isObject(body) || !Array.isArray(body.data) || body.data.length > 1000) return [];
    return body.data.filter(item => isObject(item) && CHAT_UUID.test(item.uuid || '')).map(item => ({ chat_id: item.uuid.toLowerCase(),
      session_id: item.workspace_upgraded === true && SESSION.test(item.workspace_session_id || '') ? item.workspace_session_id : null }));
  }
  // An alias binding states that its chat has no record of its own: a shown record of that chat refutes it, unless the
  // record is a list item upgraded to that very session (then the list itself binds the pair). Other bases: false.
  function aliasRefuted(binding, shown) {
    const clean = cleanChatBinding(binding);
    return !!clean && clean.basis === 'cowork-route-redirect' && Array.isArray(shown)
      && shown.some(r => isObject(r) && r.chat_id === clean.chat_id && r.session_id !== clean.session_id);
  }

  // ---- Merged transport: the bound page's own name ----
  // An upgraded chat's workspace session carries the site's fixed placeholder title ("Claude.ai E1 upgraded
  // conversation": live 2026-11-04/05, the session object of every upgraded chat), never the chat's name; the user
  // sees the chat's own name (its sidebar row and document title), which the site may change after a turn. A bound
  // /chat page's title is that name as the page itself reads it: its chat_conversations_v2 item (the sidebar's own
  // list) or its GET of the chat conversation record. Each states { chat, name, the record's own updated_at }; one name
  // replaces another only by that native clock, never by arrival (the list is read with consistency=eventual, so an
  // item may lag its record), and one clock naming the chat twice names it not at all. source_kind native-chat-name.
  // An alias page (cowork-route-redirect) has no chat record (its tree is 404 and it is in no list read: discovery
  // 2026-11-04); its session's own title stands in there (sessionTitle above), never over a chat name.
  const CHAT_TITLE_KIND = 'native-chat-name';
  const CHAT_TITLE_RECORDS = new Set(['conversation-list', 'conversation-tree']);
  const CHAT_TITLE_KEYS = ['chat_id', 'session_id', 'source_kind', 'record', 'text', 'updated_at', 'observed_at'];
  const NATIVE_CLOCK = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?Z$/;
  // A record's own UTC clock at its native resolution (the site states microseconds): [ms, sub-ms] or null.
  function nativeClock(value) {
    const m = typeof value === 'string' && value.length <= 40 ? NATIVE_CLOCK.exec(value) : null;
    if (!m) return null;
    const fraction = (m[2] || '').padEnd(9, '0'), ms = Date.parse(`${m[1]}.${fraction.slice(0, 3)}Z`);
    return Number.isFinite(ms) ? [ms, Number(fraction.slice(3))] : null;
  }
  // -1, 0 or 1 as native clock a is before, equal to or after b; null unless both are native clocks.
  function nativeClockOrder(a, b) {
    const x = nativeClock(a), y = nativeClock(b);
    if (!x || !y) return null;
    return x[0] !== y[0] ? (x[0] < y[0] ? -1 : 1) : x[1] === y[1] ? 0 : x[1] < y[1] ? -1 : 1;
  }
  // A record's clock is no later than the read that states it (both native clocks).
  const notAfter = (updatedAt, observedAt) => { const order = nativeClockOrder(updatedAt, observedAt); return order === -1 || order === 0; };
  // The page's own read of its chat record: its conversation list, or its GET of one conversation. null otherwise.
  function chatRecordRead(requestUrl) {
    try {
      const u = new URL(requestUrl);
      if (u.origin !== 'https://claude.ai' || u.hash || u.username || u.password) return null;
      if (/^\/api\/organizations\/[0-9a-fA-F-]{36}\/chat_conversations_v2$/.test(u.pathname)) return { record: 'conversation-list' };
      const m = u.pathname.match(/^\/api\/organizations\/[0-9a-fA-F-]{36}\/chat_conversations\/([0-9a-fA-F-]{36})$/);
      return m && CHAT_UUID.test(m[1]) ? { record: 'conversation-tree', chat_id: m[1].toLowerCase() } : null;
    } catch (_) { return null; }
  }
  function chatNameFact(item, record, sessionId, observedAt) {
    if (!isObject(item) || item.workspace_upgraded !== true || !CHAT_UUID.test(item.uuid || '') || typeof item.name !== 'string'
      || !item.name.trim() || item.name.length > 10000 || typeof observedAt !== 'string' || !ISO_MS.test(observedAt)
      || !notAfter(item.updated_at, observedAt)) return null;
    return { chat_id: item.uuid.toLowerCase(), session_id: sessionId, record, text: item.name.trim().slice(0, 500), updated_at: item.updated_at, observed_at: observedAt };
  }
  // The names one such read states: null when the request is no chat record read; else one fact per upgraded chat it
  // names, { chat_id, session_id (a list item's workspace session; null for a record GET, which names none), record,
  // text, updated_at (the record's own clock), observed_at (when the page's read answered) }. A record that names no
  // name, is not upgraded, or states a clock after the read states nothing.
  function chatNameFacts(requestUrl, body, observedAt) {
    const read = chatRecordRead(requestUrl);
    if (!read) return null;
    if (read.record === 'conversation-list') {
      if (!isObject(body) || !Array.isArray(body.data) || body.data.length > 1000) return [];
      return body.data.map(item => SESSION.test(item?.workspace_session_id || '')
        ? chatNameFact(item, read.record, item.workspace_session_id, observedAt) : null).filter(Boolean);
    }
    const fact = isObject(body) && typeof body.uuid === 'string' && body.uuid.toLowerCase() === read.chat_id
      ? chatNameFact(body, read.record, null, observedAt) : null;
    return fact ? [fact] : [];
  }
  // A bound page's title statement from one fact of its own chat (for a list item, of the session it is bound to).
  function chatTitle(fact, binding) {
    const clean = cleanChatBinding(binding);
    if (!clean || !isObject(fact) || fact.chat_id !== clean.chat_id || fact.session_id !== null && fact.session_id !== clean.session_id) return null;
    return cleanChatTitle({ chat_id: fact.chat_id, session_id: clean.session_id, source_kind: CHAT_TITLE_KIND, record: fact.record,
      text: fact.text, updated_at: fact.updated_at, observed_at: fact.observed_at }, clean.session_id, clean.chat_id);
  }
  // Re-checked at every extension/server boundary: exactly these own data fields, of this chat and session.
  function cleanChatTitle(value, sessionId, chatId) {
    if (!isObject(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return null;
    const keys = Object.getOwnPropertyNames(value);
    if (keys.length !== CHAT_TITLE_KEYS.length || CHAT_TITLE_KEYS.some(k => !keys.includes(k) || !Object.hasOwn(Object.getOwnPropertyDescriptor(value, k), 'value'))) return null;
    if (!SESSION.test(sessionId || '') || value.session_id !== sessionId || typeof chatId !== 'string' || !CHAT_UUID.test(chatId)
      || value.chat_id !== chatId.toLowerCase() || value.source_kind !== CHAT_TITLE_KIND || !CHAT_TITLE_RECORDS.has(value.record)
      || typeof value.text !== 'string' || !value.text.trim() || value.text.length > 10000
      || typeof value.observed_at !== 'string' || !ISO_MS.test(value.observed_at) || !Number.isFinite(Date.parse(value.observed_at))
      || !notAfter(value.updated_at, value.observed_at)) return null;
    return { chat_id: value.chat_id, session_id: sessionId, source_kind: CHAT_TITLE_KIND, record: value.record,
      text: value.text.trim().slice(0, 500), updated_at: value.updated_at, observed_at: value.observed_at };
  }

  // ---- Merged transport: the research a bound /chat turn launched (Kaj's decision 2026-11-12; Chat Watch 0.9.66) ----
  // Live 2026-11-12 (merged-DR1/DR2, a bound chat's own session events and the page's own reads, Research mode on): the turn's worker
  // calls the claude.ai Research launcher (a root tool_use named RESEARCH_LAUNCHER) and that call's own root tool_result states the
  // research task's id on its first line, the JSON object {"task_id":"wf-<uuid>"} (prose for the model follows), and the turn
  // settles (completed, stop_reason tool_use: the launcher states claude/endTurn). The research then runs outside the session's
  // records: the page polls GET /api/organizations/<org>/chat_conversations/<chat>/task/<task id>/status, whose JSON answer states
  // the research's root status (the old /chat route reads the same answer: lib/browser_stream_signals.js, spoofer.js
  // scanClaudeTaskStatus; live 2026-07 'searching' poll after poll, then 'completed'), and the report reaches the session only with
  // the next send (the client's shouldQuery:false note). Ids and the status word only ever leave the page, never a text.
  // The launcher's own result is itself the native statement that the research started and runs in the background (independent batch 9
  // review M1, 2026-11-16: before that the bound reader stated a research only from a status read, which usually answered after the
  // launch turn's settle was posted, so the row was served done at the settle and working again a moment later). The bound reader
  // states each research its session's latest root query launched RESEARCH_STARTED from that result on (researchLaunchStatement), before
  // the history post that carries the settle; it is the weakest statement of a research (researchSupersedes). That result says the research
  // started then, nothing of whether it still runs: a page document states it where it saw it arrive in its current visit to the chat
  // (the independent batch 9 re-review M1, Chat Watch 0.9.69: a reopened chat's document re-held a research that had ended days before; the
  // fix review's M1, Chat Watch 0.9.70: so did a tab whose last send was made on /new, or one coming back to the chat). A document that
  // finds the launch in the history states what its own status reads say, from Chat Watch 0.9.71 read before that read's history (the fix
  // review of 0.9.70, M1 and N3: a tab that left the chat or was reloaded before reading the launch was served done at the settle on its
  // return while the research ran), and states the launch only where that read states nothing and the launch is its own (its own send of
  // the chat in an earlier visit made the launch's query, and none of its earlier reads showed the launch). Where the reader can no longer
  // read a research it holds running (its own status reads keep failing, or it has no status URL), it states RESEARCH_UNREADABLE, the
  // source lost mid-run (the re-review's S1), which replaces only its own tab's running statement (the fix review's S1).
  const RESEARCH_LAUNCHER = 'mcp__claude_ai__launch_extended_search_task';
  const RESEARCH_TASK = /^wf-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const RESEARCH_STATUS_KEYS = ['status', 'state', 'task_status', 'workflow_status', 'run_status', 'task_state'];
  const RESEARCH_STATUS_TEXT_MAX = 4000000;
  const RESEARCH_STATEMENT_KEYS = ['chat_id', 'session_id', 'task_id', 'tool_use_id', 'status', 'observed_at'];
  // The old /chat route's terminal statuses (background.js CLAUDE_RESEARCH_TERMINAL_STATES, spoofer.js CLAUDE_TASK_DONE_STATES), by
  // what each states: the research finished, failed, or was stopped. Every other status word is the research still running.
  const RESEARCH_ENDS = Object.freeze({ completed: 'completed', complete: 'completed', done: 'completed', succeeded: 'completed',
    success: 'completed', finished: 'completed', failed: 'failed', error: 'failed', errored: 'failed',
    cancelled: 'stopped', canceled: 'stopped', stopped: 'stopped' });
  const RESEARCH_STATUS_WORD = /^[a-z_]{3,30}$/;
  // The page's own read of one research's status: { chat_id, task_id } (both lower case), or null when it is no such read.
  function researchStatusRead(requestUrl) {
    try {
      const u = new URL(requestUrl);
      if (u.origin !== 'https://claude.ai' || u.hash || u.username || u.password) return null;
      const m = u.pathname.match(/^\/api\/organizations\/[0-9a-fA-F-]{36}\/chat_conversations\/([0-9a-fA-F-]{36})\/task\/(wf-[0-9a-fA-F-]{36})\/status$/);
      if (!m || !CHAT_UUID.test(m[1]) || !RESEARCH_TASK.test(m[2].toLowerCase())) return null;
      return { chat_id: m[1].toLowerCase(), task_id: m[2].toLowerCase() };
    } catch (_) { return null; }
  }
  // The research's root status in one complete answer of that read, as the old /chat route reads it: the one lower-case word the root
  // object states under the status keys (each key it states naming the same word); '' for anything else. A nested agent's or tool's
  // status is no root status.
  function researchRootStatus(text) {
    if (typeof text !== 'string' || !text || text.length > RESEARCH_STATUS_TEXT_MAX) return '';
    let body;
    try { body = JSON.parse(text); } catch (_) { return ''; }
    if (!isObject(body)) return '';
    const values = [];
    for (const key of RESEARCH_STATUS_KEYS) {
      if (!Object.hasOwn(body, key)) continue;
      const value = body[key];
      if (typeof value !== 'string' || !/^[a-z_]{3,30}$/i.test(value)) return '';
      values.push(value.toLowerCase());
    }
    return values.length && new Set(values).size === 1 ? values[0] : '';
  }
  // The word of a launch statement (researchLaunchStatement): the launcher result's own "has started and runs in the background".
  const RESEARCH_STARTED = 'started';
  // The bound reader's own word that it can no longer read a research (Chat Watch 0.9.69): its own status reads of it failed
  // RESEARCH_FAILED_READS times in a row, or it had no status URL for it (cowork-chat-main.js pollResearch). Ids and the word only.
  const RESEARCH_UNREADABLE = 'unreadable';
  // What a status word states: 'completed', 'failed', 'stopped', 'unreadable' (RESEARCH_UNREADABLE, the reader's loss of the research's
  // source), 'running' (any other word), or '' for no status word.
  const researchEnd = status => typeof status === 'string' && RESEARCH_STATUS_WORD.test(status)
    ? status === RESEARCH_UNREADABLE ? 'unreadable' : Object.hasOwn(RESEARCH_ENDS, status) ? RESEARCH_ENDS[status] : 'running' : '';
  // Whether statement `next` of a research replaces the one held, `prior` (the browser Cowork store's rule, lib/browser_cowork.js
  // noteResearch, and the hold grade's restatement of it, lib/browser_code_hold_grade.js researchStatements): a statement joining the
  // task to another launcher call than the held one is no statement of it, and an end stands. A launch is the research's first fact:
  // it replaces no statement, and any other statement replaces it whatever the two clocks say (a launch is dated by its record's clock,
  // a status read by the page's own clock). The reader's unreadable word (RESEARCH_UNREADABLE) is a source lost mid-run: it replaces a
  // statement still running of that research, never an end, and alone it is no statement at all (a research no statement states cannot
  // be read: nothing is invented for it); an end replaces it whatever the two clocks, a running word only when it is not older.
  // An unreadable replaces only a running statement its own tab stated (`tab_id`, the post's tab, which the store and the grade note
  // beside each statement): that tab's page document, or the one a reload of the tab replaced it with (the batch 9 fix review S1: until
  // 2026-11-16 a second tab of the chat that could not read the research replaced the running statement of a tab still reading it, which
  // posts a status only when it changes, and the row was Unknown while that tab read it running). Another tab's running statement stands.
  // Otherwise an older answer never replaces a newer one.
  function researchSupersedes(prior, next) {
    if (!isObject(next)) return false;
    if (!isObject(prior)) return next.status !== RESEARCH_UNREADABLE;
    if (prior.tool_use_id !== next.tool_use_id || next.status === RESEARCH_STARTED) return false;
    const held = researchEnd(prior.status), stated = researchEnd(next.status);
    if (held === 'unreadable') return stated !== 'unreadable' && (stated !== 'running' || !(next.observed_at < prior.observed_at));
    if (held !== 'running') return false;
    if (stated === 'unreadable' && prior.tab_id !== next.tab_id) return false;
    return prior.status === RESEARCH_STARTED || !(next.observed_at < prior.observed_at);
  }
  // The research task id a launcher result's own text states: its first line exactly the JSON object {"task_id": "wf-<uuid>"}.
  function researchTaskOf(text) {
    if (typeof text !== 'string') return '';
    const line = text.split('\n', 1)[0].trim();
    if (!line.startsWith('{') || line.length > 200) return '';
    let value;
    try { value = JSON.parse(line); } catch (_) { return ''; }
    return isObject(value) && Object.keys(value).length === 1 && typeof value.task_id === 'string' && RESEARCH_TASK.test(value.task_id) ? value.task_id : '';
  }
  // The researches a session's own records launched, from the raw records a bound reader read: { launches (every launcher call id
  // seen, `calls` included), tasks (launcher call id -> research task id), results (launcher call id -> its result record's own
  // { sequence_num, created_at }) }, a task for each root worker tool_use named
  // RESEARCH_LAUNCHER whose own root worker tool_result (not an error) states the task id on its first line (its content a string,
  // or its text blocks). `calls`: launcher call ids an earlier read already showed (a call and its result read apart).
  function researchLaunchTasks(records, calls = new Set()) {
    const list = Array.isArray(records) ? records : [], launches = new Set(calls), out = new Map(), results = new Map();
    const rootWorker = (e, type) => e?.source === 'worker' && e.payload?.type === type
      && (!Object.hasOwn(e.payload, 'parent_tool_use_id') || e.payload.parent_tool_use_id === null);
    const contentOf = e => Array.isArray(e.payload.message?.content) ? e.payload.message.content : [];
    for (const e of list) if (rootWorker(e, 'assistant')) for (const b of contentOf(e))
      if (b?.type === 'tool_use' && b.name === RESEARCH_LAUNCHER && token(b.id)) launches.add(b.id);
    for (const e of list) if (rootWorker(e, 'user')) for (const b of contentOf(e)) {
      if (b?.type !== 'tool_result' || !launches.has(b.tool_use_id) || b.is_error === true || out.has(b.tool_use_id)) continue;
      const text = typeof b.content === 'string' ? b.content : Array.isArray(b.content)
        ? b.content.filter(x => x?.type === 'text' && typeof x.text === 'string').map(x => x.text).join('\n\n') : '';
      const task = researchTaskOf(text);
      if (!task) continue;
      out.set(b.tool_use_id, task);
      results.set(b.tool_use_id, { sequence_num: ['string', 'number'].includes(typeof e.sequence_num) ? String(e.sequence_num) : '',
        created_at: typeof e.created_at === 'string' ? e.created_at : '' });
    }
    return { launches, tasks: out, results };
  }
  // The launch statement of the research that launcher call `call` started (task `task`, its result record's own clock `createdAt`) for the
  // bound pair `binding`: RESEARCH_STARTED, dated by that record's clock to the millisecond, or by the read's own clock `readAt` (the page's)
  // where the record's is later (a skewed clock: a statement is never dated after the read that made it); null for anything else.
  function researchLaunchStatement(binding, call, task, createdAt, readAt) {
    const clean = cleanChatBinding(binding), record = nativeClock(createdAt);
    const read = typeof readAt === 'string' && ISO_MS.test(readAt) ? Date.parse(readAt) : NaN;
    if (!clean || !record || !Number.isFinite(read)) return null;
    return cleanResearchStatus({ chat_id: clean.chat_id, session_id: clean.session_id, task_id: task, tool_use_id: call, status: RESEARCH_STARTED,
      observed_at: new Date(Math.min(record[0], read)).toISOString() }, clean.session_id, clean.chat_id);
  }
  // The page's own org path as one of its own chat list or chat record GETs states it (/api/organizations/<org>/chat_conversations_v2,
  // /api/organizations/<org>/chat_conversations/<chat>): the <org> segment as the page wrote it, or '' when the request is no such read.
  function researchOrg(requestUrl) {
    if (!chatRecordRead(requestUrl)) return '';
    try {
      const org = new URL(requestUrl).pathname.match(/^\/api\/organizations\/([0-9a-fA-F-]{36})\/chat_conversations/)?.[1] || '';
      return CHAT_UUID.test(org) ? org : '';
    } catch (_) { return ''; }
  }
  // The page's own org path as any one of its own claude.ai /api/organizations/<org>/... requests names it (the <org> segment as the page
  // wrote it), or '' for any other request (Chat Watch 0.9.69, the independent batch 9 re-review S1: a page whose chat list or chat record
  // GETs never showed the bound chat, or never passed the page-world fetch, still makes its other requests under its org).
  function researchPageOrg(requestUrl) {
    try {
      const u = new URL(requestUrl);
      if (u.origin !== 'https://claude.ai' || u.hash || u.username || u.password) return '';
      const org = u.pathname.match(/^\/api\/organizations\/([0-9a-fA-F-]{36})\//)?.[1] || '';
      return CHAT_UUID.test(org) ? org : '';
    } catch (_) { return ''; }
  }
  // The status read of research `taskId` of chat `chatId` in the page's own form (researchStatusRead reads it back as that chat and task),
  // built from nothing but the page's own org path (researchOrg), the chat and the task id its session's own launcher result states; ''
  // for anything else. The bound reader's own status reads of a research the page itself has not read use it (cowork-chat-main.js).
  function researchStatusUrl(org, chatId, taskId) {
    if (typeof org !== 'string' || !CHAT_UUID.test(org) || typeof chatId !== 'string' || !CHAT_UUID.test(chatId)
      || typeof taskId !== 'string' || !RESEARCH_TASK.test(taskId)) return '';
    const url = `https://claude.ai/api/organizations/${org}/chat_conversations/${chatId.toLowerCase()}/task/${taskId}/status`;
    const read = researchStatusRead(url);
    return read && read.chat_id === chatId.toLowerCase() && read.task_id === taskId ? url : '';
  }
  // The researches whose report one page read of its chat's own record states (live merged-DR3, 2026-11-16: the page polled the
  // research's status once, then followed it through its repeated GETs of the chat record; at the research's end the launch turn's
  // own message gains the report, an `artifacts` tool_use whose input id is compass_artifact_<task id>_<type>, beside the launcher
  // result that states that task id, and the message's updated_at moves to that moment). For a conversation-tree read only: one
  // { chat_id, task_id, observed_at } per research with both its launcher result and its report in one assistant message,
  // observed_at that message's own updated_at (native clock, milliseconds) when it is no later than the read; [] otherwise.
  const RESEARCH_TREE_LAUNCHERS = ['launch_extended_search_task', RESEARCH_LAUNCHER];
  const RESEARCH_REPORT_ID = /^compass_artifact_(wf-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})_[A-Za-z0-9/._+-]{1,80}$/;
  function researchReportTasks(requestUrl, body, observedAt) {
    const read = chatRecordRead(requestUrl);
    if (!read || read.record !== 'conversation-tree' || !isObject(body) || typeof body.uuid !== 'string'
      || body.uuid.toLowerCase() !== read.chat_id || !Array.isArray(body.chat_messages) || body.chat_messages.length > 5000
      || typeof observedAt !== 'string' || !ISO_MS.test(observedAt)) return [];
    const out = new Map();
    for (const m of body.chat_messages) {
      if (!isObject(m) || m.sender !== 'assistant' || !Array.isArray(m.content) || m.content.length > 2000) continue;
      const launchers = new Set(), launched = new Set(), reported = new Set();
      for (const b of m.content) if (isObject(b) && b.type === 'tool_use' && RESEARCH_TREE_LAUNCHERS.includes(b.name) && token(b.id)) launchers.add(b.id);
      for (const b of m.content) {
        if (!isObject(b)) continue;
        if (b.type === 'tool_result' && launchers.has(b.tool_use_id) && b.is_error !== true) {
          const text = typeof b.content === 'string' ? b.content : Array.isArray(b.content)
            ? b.content.filter(x => x?.type === 'text' && typeof x.text === 'string').map(x => x.text).join('\n\n') : '';
          const task = researchTaskOf(text);
          if (task) launched.add(task);
        } else if (b.type === 'tool_use' && b.name === 'artifacts' && isObject(b.input) && typeof b.input.id === 'string') {
          const id = RESEARCH_REPORT_ID.exec(b.input.id);
          if (id) reported.add(id[1]);
        }
      }
      const clock = nativeClock(m.updated_at) ? new Date(Date.parse(m.updated_at)).toISOString() : '';
      if (!clock || !notAfter(clock, observedAt)) continue;
      for (const task of launched) if (reported.has(task) && !out.has(task)) out.set(task, { chat_id: read.chat_id, task_id: task, observed_at: clock });
    }
    return [...out.values()];
  }
  // A bound page's statement of one research's status, re-checked at every extension/server boundary: exactly these own data fields,
  // of this chat and session. `task_id` is the research's own (live a wf- id; a sanitized copy states its pseudonym), `tool_use_id`
  // the session's own launcher call that started it, `status` the word the page's read stated, `observed_at` when that read answered.
  function cleanResearchStatus(value, sessionId, chatId) {
    if (!isObject(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return null;
    const keys = Object.getOwnPropertyNames(value);
    if (keys.length !== RESEARCH_STATEMENT_KEYS.length
      || RESEARCH_STATEMENT_KEYS.some(k => !keys.includes(k) || !Object.hasOwn(Object.getOwnPropertyDescriptor(value, k), 'value'))) return null;
    if (!SESSION.test(sessionId || '') || value.session_id !== sessionId || typeof chatId !== 'string' || !CHAT_UUID.test(chatId)
      || value.chat_id !== chatId.toLowerCase() || !token(value.task_id) || !token(value.tool_use_id)
      || typeof value.status !== 'string' || !RESEARCH_STATUS_WORD.test(value.status)
      || typeof value.observed_at !== 'string' || !ISO_MS.test(value.observed_at) || !Number.isFinite(Date.parse(value.observed_at))) return null;
    return { chat_id: value.chat_id, session_id: sessionId, task_id: value.task_id, tool_use_id: value.tool_use_id,
      status: value.status, observed_at: value.observed_at };
  }
  // The statement a packet may carry: only from the chat's own page, about the session its binding names.
  function packetResearch(input, chatBinding) {
    if (!chatBinding || !Object.hasOwn(input || {}, 'research_status') || pageSessionId(input.url)
      || pageChatId(input.url) !== chatBinding.chat_id || input.session_id !== chatBinding.session_id) return null;
    return cleanResearchStatus(input.research_status, chatBinding.session_id, chatBinding.chat_id);
  }

  // The same native root-terminal rule used by the lifecycle reducer. A child, unrelated
  // result, transport EOF or arbitrary provider error cannot separate two user turns.
  function rootTerminalState(event, query, interruptAcknowledged = false, context = null) {
    const p = event.payload;
    if (p?.terminal_origin === 'task-notification') return null;
    const sdk = context?.querySDKs?.get(query);
    const consumedSDKs = [p?.user_message_uuid, ...(p?.user_message_uuids || [])]
      .map(q => context?.querySDKs?.get(q)).filter(Boolean);
    if (event.source !== 'worker' || p?.type !== 'result' || invalidAttribution(p) || p.parent_tool_use_id
      || sdk && p.session_id !== sdk
      || consumedSDKs.some(value => p.session_id !== value)
      || ![p.user_message_uuid, ...(p.user_message_uuids || [])].includes(query)
        && context?.terminalQueries?.get(event.event_id) !== query) return null;
    if (p.subtype === 'success' && p.terminal_reason === 'completed'
      && p.stop_reason === 'end_turn' && p.is_error === false) return 'done';
    // Native Stop has produced both aborted_tools/tool_use and aborted_streaming/null.
    // Its acknowledged interrupt establishes cancellation; an arbitrary error cannot.
    if (['cancelled', 'canceled', 'aborted', 'interrupted', 'stopped'].includes(p.terminal_reason)
      || (p.subtype === 'error_during_execution' && interruptAcknowledged)) return 'cancelled';
    return null;
  }

  // A native question continuation can omit query IDs on its final result. Its
  // SDK alone is not enough: bind the exact root question, interactive request,
  // human allowance and worker tool result while only one query is outstanding.
  // This structural proof is shared by lifecycle reduction and response witnesses.
  function orderedContinuationEvents(events) {
    const bySequence = new Map();
    for (const e of events) {
      if (!/^\d{1,20}$/.test(String(e?.sequence_num ?? ''))) continue;
      const key = String(e.sequence_num), prior = bySequence.get(key);
      if (!prior) bySequence.set(key, e);
      else if (JSON.stringify(prior) !== JSON.stringify(e))
        bySequence.set(key, { ...e, payload: { type: 'unsupported', invalid_attribution: true } });
    }
    return [...bySequence.values()].sort((a, b) => BigInt(a.sequence_num) < BigInt(b.sequence_num) ? -1
      : BigInt(a.sequence_num) > BigInt(b.sequence_num) ? 1 : 0);
  }

  // A sessionless root row is its session's query only while it states no other owner: 8b3c33975 checks any owner statement
  // it carries against a stand-in session and refuses a contradiction (sessionId, conversation_id or identity.session_id
  // naming another session). A projected event carries that identity (absent for a clean sessionless row); a raw native
  // event is projected here, as projectEvent does.
  function sessionlessOwnerRefused(e) {
    const agentSignals = typeof module === 'object' && module.exports ? require('./code-watch-signals') : root.__orchestraCodeWatchSignals;
    const identity = Object.hasOwn(e, 'cowork_native_progress_root_identity') ? e.cowork_native_progress_root_identity
      : agentSignals?.projectCoworkProgressRootIdentity?.(e);
    return identity?.refused === true;
  }

  function questionContinuationContext(events) {
    const terminalQueries = new Map(), querySDKs = new Map();
    const active = new Set(), tools = new Map(), gates = new Map(), answered = new Set();
    const interrupts = new Map(), acknowledged = new Set();
    let current = '';
    const ordered = orderedContinuationEvents(events);
    const valid = (e, p) => token(e.event_id) && token(p.uuid) === e.event_id && !invalidAttribution(p);
    const owns = (p, q, sdk, parent = null) => !invalidAttribution(p)
      && (!Object.hasOwn(p, 'user_message_uuid') || p.user_message_uuid === q)
      && (!Object.hasOwn(p, 'user_message_uuids') || p.user_message_uuids.length === 1 && p.user_message_uuids[0] === q)
      && (!Object.hasOwn(p, 'session_id') || p.session_id === sdk)
      && (!Object.hasOwn(p, 'parent_tool_use_id') || p.parent_tool_use_id === parent);
    for (const e of ordered) {
      const p = e.payload;
      if (!p || invalidAttribution(p)) continue;
      if (e.source === 'client' && p.type === 'user' && p.shouldQuery !== false && token(p.uuid)) {
        // The query names its own session, or none at all: a bound /chat page's PerformAction send (merged transport) is a
        // root client row with no session_id, and read from that session's own events it is that session's query through
        // the page's binding (the identity a sessionless root row has in projectCoworkProgressRootIdentity, code-watch-signals.js).
        // An empty, null or malformed session_id names no session and opens no continuation, and neither does a sessionless
        // row whose other owner statement names another session (sessionlessOwnerRefused).
        if (!valid(e, p) || !owns(p, p.uuid, p.session_id)
          || (Object.hasOwn(p, 'session_id') ? !SESSION.test(p.session_id) : sessionlessOwnerRefused(e))) continue;
        if (active.has(p.uuid)) continue;
        if (!active.size) { tools.clear(); gates.clear(); answered.clear(); }
        active.add(p.uuid); current = p.uuid; continue;
      }
      if (e.source === 'client' && p.type === 'control_request' && p.request?.subtype === 'turn_handoff') {
        if (!nativeQueryId(e) || !valid(e, p) || active.has(p.uuid)) continue;
        if (!active.size) { tools.clear(); gates.clear(); answered.clear(); }
        active.add(p.uuid); current = p.uuid; continue;
      }
      if (!current) continue;
      if (e.source === 'client' && p.type === 'control_request' && p.request?.subtype === 'interrupt')
        interrupts.set(p.request_id, current);
      if (p.type === 'control_response') {
        const r = p.response, a = r?.response, g = gates.get(r?.request_id);
        if (e.source === 'worker' && r?.subtype === 'success' && interrupts.has(r.request_id))
          acknowledged.add(interrupts.get(r.request_id));
        if (e.source === 'client' && valid(e, p) && r?.subtype === 'success' && g
          && owns(p, g.query, g.sdk, g.parent) && a?.toolUseID === g.tool && a.tool_name === g.name
          && ['allow', 'deny'].includes(a.behavior)) {
          const t = tools.get(g.tool);
          if (t && !g.unbound) {
            gates.delete(r.request_id);
            t.allowed = a.behavior === 'allow'; if (!t.allowed) tools.delete(g.tool);
          }
        }
        continue;
      }
      if (e.source !== 'worker') continue;
      if (p.type === 'assistant') {
        for (const b of p.message?.content || []) if (b.type === 'tool_use' && token(b.id) && token(b.name)) {
          const q = p.user_message_uuid || current, sdk = token(p.session_id), parent = p.parent_tool_use_id || null;
          const question = b.name === 'AskUserQuestion' && p.parent_tool_use_id === null
            && valid(e, p) && active.size === 1 && active.has(q) && p.user_message_uuid === q
            && sdk && owns(p, q, sdk);
          const prior = tools.get(b.id);
          if (prior) { prior.conflict = true; continue; }
          tools.set(b.id, { query: q, sdk, parent, name: b.name, question, allowed: false });
          if (question) {
            const priorSDK = querySDKs.get(q);
            if (priorSDK && priorSDK !== sdk) tools.get(b.id).conflict = true;
            else querySDKs.set(q, sdk);
          }
        }
      } else if (p.type === 'control_request' && p.request?.subtype === 'can_use_tool'
        && token(p.request_id) && p.request.requires_user_interaction !== false) {
        const t = tools.get(p.request.tool_use_id);
        if (t && valid(e, p) && owns(p, t.query, t.sdk, t.parent) && p.request.tool_name === t.name)
          gates.set(p.request_id, { query: t.query, sdk: t.sdk, parent: t.parent,
            tool: p.request.tool_use_id, name: t.name });
        else gates.set(p.request_id, { unbound: true });
      } else if (p.type === 'user') {
        for (const b of p.message?.content || []) if (b.type === 'tool_result') {
          const t = tools.get(b.tool_use_id);
          if (!t || !valid(e, p) || !owns(p, t.query, t.sdk, t.parent) || p.session_id !== t.sdk) continue;
          if (t.question && t.allowed && !t.conflict && b.is_error !== true
            && ![...gates.values()].some(g => g.tool === b.tool_use_id)) answered.add(t.query);
          tools.delete(b.tool_use_id);
        }
      } else if (p.type === 'result') {
        const sdk = querySDKs.get(current);
        if (active.size === 1 && active.has(current) && answered.has(current) && sdk
          && valid(e, p) && owns(p, current, sdk) && p.session_id === sdk
          && !Object.hasOwn(p, 'user_message_uuid') && !Object.hasOwn(p, 'user_message_uuids')
          && !Object.hasOwn(p, 'origin') && !Object.hasOwn(p, 'terminal_origin')
          && !tools.size && !gates.size && !acknowledged.has(current)
          && p.subtype === 'success' && p.terminal_reason === 'completed'
          && p.stop_reason === 'end_turn' && p.is_error === false) terminalQueries.set(e.event_id, current);
        for (const q of [...active]) if (rootTerminalState(e, q, acknowledged.has(q), { terminalQueries, querySDKs })) active.delete(q);
      }
    }
    return { terminalQueries, querySDKs };
  }

  const NOTIFICATION_ATTRIBUTION = ['uuid', 'event_id', 'event_type', 'source', 'session_id', 'sessionId', 'sessionID',
    'sdk_session_id', 'sdkSessionId', 'sdkSessionID', 'worker_id', 'parent_tool_use_id', 'user_message_uuid', 'user_message_uuids',
    'request_id', 'tool_use_id', 'toolUseID', 'task_id'];
  function notificationLayerRefused(value, allowed = {}) {
    if (!value || typeof value !== 'object' || Array.isArray(value) || invalidAttribution(value)) return true;
    if (Object.hasOwn(value, 'invalid_attribution') && value.invalid_attribution !== false) return true;
    return NOTIFICATION_ATTRIBUTION.some(key => Object.hasOwn(value, key)
      && (!Object.hasOwn(allowed, key) || value[key] !== allowed[key]));
  }
  function notificationBlockRefused(block, payload) {
    return notificationLayerRefused(block, { tool_use_id: block.tool_use_id,
      session_id: payload.session_id, parent_tool_use_id: payload.parent_tool_use_id ?? null });
  }
  function notificationMetadata(value, queued = false) {
    if (!value || typeof value !== 'object' || Array.isArray(value) || !token(value.notification_id)
      || notificationLayerRefused(value)
      || value.origin !== 'trigger_fire' || typeof value.queued_at !== 'string'
      || value.queued_at.length > 40 || !Number.isFinite(Date.parse(value.queued_at))) return null;
    if (queued && (value.fire_reason !== 'scheduled' || value.priority !== 'next')) return null;
    if (!queued && (!Number.isSafeInteger(value.remaining) || value.remaining < 0)) return null;
    return { notification_id: value.notification_id, origin: value.origin, queued_at: value.queued_at,
      ...(queued ? { fire_reason: value.fire_reason, priority: value.priority } : { remaining: value.remaining }) };
  }

  function notificationReceipt(input) {
    const blocks = input.message?.content;
    if (!Array.isArray(blocks) || blocks.length !== 1 || blocks[0]?.type !== 'tool_result') return null;
    const block = blocks[0], native = input.tool_use_result;
    if (notificationBlockRefused(block, input) || native && notificationLayerRefused(native)) return null;
    if (Object.hasOwn(block, 'notification_receipt')) {
      const projected = notificationMetadata(block.notification_receipt);
      if (native && (!Array.isArray(native.notifications) || native.notifications.length !== 1
        || JSON.stringify(projected) !== JSON.stringify(notificationMetadata({ ...native.notifications[0], remaining: native.remaining })))) return null;
      return projected;
    }
    if (!native || !Array.isArray(native.notifications) || native.notifications.length !== 1) return null;
    return notificationMetadata({ ...native.notifications[0], remaining: native.remaining });
  }
  // A read that delivered nothing: its native receipt states no notification and none remaining
  // (`tool_use_result: {notifications: [], remaining: 0}`; live 2026-11-04, the agent's own ReadNotifications
  // in a Monitor callback turn, before its check-in was queued). It names no notification, so it is never a
  // wake's receipt (notificationReceipt stays null for it); it states only that this read delivered nothing.
  // Projected as EMPTY_READ, idempotently; anything else stays unreadable.
  const EMPTY_READ = Object.freeze({ notifications: 0, remaining: 0 });
  function emptyNotificationRead(input) {
    const blocks = input?.message?.content;
    if (!Array.isArray(blocks) || blocks.length !== 1 || blocks[0]?.type !== 'tool_result') return null;
    const block = blocks[0], native = input.tool_use_result;
    if (notificationBlockRefused(block, input) || native && notificationLayerRefused(native)) return null;
    const empty = value => !!value && Array.isArray(value.notifications) && value.notifications.length === 0 && value.remaining === 0;
    if (Object.hasOwn(block, 'notification_receipt')) {
      const r = block.notification_receipt;
      if (!r || typeof r !== 'object' || Array.isArray(r) || Object.keys(r).length !== 2
        || r.notifications !== 0 || r.remaining !== 0 || native && !empty(native)) return null;
      return { ...EMPTY_READ };
    }
    return empty(native) ? { ...EMPTY_READ } : null;
  }

  // Notifications are independent native turns. SDK or status activity cannot
  // supply a start, and a task result cannot borrow the previous human query.
  // The session's own background task (a Monitor's events, result origin producer
  // `session-task`) runs callback turns of its own between them; one may run, and
  // read notifications, while nothing is queued, or settle after a delivery was
  // queued and before the wake that reads it opens (live 2026-11-04 R9).
  // `sessionlessQueries` (the browser Cowork store's reduction only, lib/browser_cowork.js): a root client user row that
  // names no session at all (a bound /chat page's PerformAction send) is the session's human query, as the question
  // continuation and the task joins read it (questionContinuationContext; claude_code_browser_background_tasks.js
  // `sessionlessQueries`): its turn settles the session and a later query ends any wake. Without it such a turn never
  // settled here, so a scheduled delivery after it read uncertain and every later query kept it so (live 2026-11-07
  // merged-BG2). An empty, null or malformed session_id still names no query, and so does a sessionless row whose other
  // owner statement names another session (sessionlessOwnerRefused). Every other caller passes no option.
  // `turnHandoffs` (the browser Cowork store's reduction only, beside `sessionlessQueries`): the bound page's turn handoff
  // at a wake's opening is bookkeeping. Live 2026-11-07 merged-W1 (bound chat B, Chat Watch 0.9.41): at every
  // turn's opening, its scheduled wake's included (259 queued_notification, 260, 261, then the woken turn's init at 262),
  // the worker states a system turn_handoff_available naming the workspace session itself (a cse_ id, never the turn's
  // SDK) and, as the very next record, its success response to the handoff's own control request, a request the
  // session's records never hold. Neither names a query, a tool or a gate. Between a queued delivery and its wake's read,
  // exactly that pair (one handoff, its response as the next record, every handoff of the history naming the session
  // being reduced) is no other actor; any other control record or session statement there stays uncertain. Until 2026-11-07
  // the pair made every such wake uncertain: the store served it unknown and never settled it, the board never showed
  // the wake, and its rows did not return when the page did (merged-W1). The option's value is that session's own cse_
  // id, as the caller keys it (lib/browser_cowork.js reduceCoworkEvents `sessionId`, lib/claude_web_recording.js
  // wakeRuleStates); anything else turns the reading off. Until 2026-11-08 the option was a flag and any one workspace
  // session the history's handoffs shared was taken for it (independent batch review).
  // DELIVERED NOTICE (every caller). A task's notification the worker delivers into the wake's own running turn is that
  // turn's input. Live 2026-11-11 merged-CI4 (bound chat B, worker 2.1.322; R9, a check-in that stops the Monitor its query
  // launched): after the check-in's TaskStop, the Monitor's killed task_updated and stopped task_notification, the roster and
  // the call's result, the worker states a root user record of the wake's SDK, naming no query, origin {kind:
  // 'task-notification'} (keys isReplay, origin, parent_tool_use_id, session_id, timestamp, uuid), which states no content
  // block list (the Code page's live R9 notice, seq 44, carried its `<task-notification>` text as a string), so the page
  // projects it with no message (projectPayload keeps no user string content); then a status record, the reply and the
  // wake's own producer-less result. Such a record, from the wake's read until its settle, closes no tool and is no other
  // actor: the wake's own result still settles it. Until 2026-11-11 it read as a user record with no tool result, so the
  // check-in was served unknown for good (the board kept its Working). A user record stating a block list with no tool
  // result, one of another SDK, a child's or one naming a query, and any such record before the wake's read or after its
  // settle, read uncertain as before.
  function notificationContinuationContext(events, options = {}) {
    const sessionlessQueries = options?.sessionlessQueries === true;
    const handoffSession = typeof options?.turnHandoffs === 'string' && SESSION.test(options.turnHandoffs) ? options.turnHandoffs : '';
    const turnHandoffs = !!handoffSession;
    const states = new Map(), question = questionContinuationContext(events);
    const tools = new Map(), gates = new Map(), used = new Set(), usedTools = new Set(), unqueuedReads = new Set();
    let human = '', humanSDK = '', sdkConflict = false, settled = false, sdk = '', settledAt = NaN, candidate = null, active = null, uncertain = false;
    let humanActive = false, preserveHuman = false;
    const valid = (e, p) => token(e.event_id) && p.uuid === e.event_id && !invalidAttribution(p)
      && (!e.event_type || e.event_type === p.type);
    const owns = p => p.session_id === sdk && !Object.hasOwn(p, 'user_message_uuid')
      && !Object.hasOwn(p, 'user_message_uuids') && (!Object.hasOwn(p, 'parent_tool_use_id') || p.parent_tool_use_id === null);
    // A completed callback turn of the session's own background task (never a wake's settle: that states no producer).
    const callbackSettle = p => owns(p) && p.terminal_origin === 'task-notification' && p.terminal_origin_producer === 'session-task'
      && p.subtype === 'success' && p.terminal_reason === 'completed' && p.stop_reason === 'end_turn' && p.is_error === false;
    // The turn handoff pair (`turnHandoffs` above): the client requests the history holds, and the workspace sessions its
    // handoffs name (a handoff stating the turn's SDK instead, bound chat A's form, is a record of that SDK as before).
    const requested = new Set(), handoffSessions = new Set();
    if (turnHandoffs) for (const e of Array.isArray(events) ? events : []) {
      const p = e?.payload;
      if (e?.source === 'client' && p?.type === 'control_request' && token(p.request_id)) requested.add(p.request_id);
      if (e?.source === 'worker' && p?.type === 'system' && p.subtype === 'turn_handoff_available' && SESSION.test(p.session_id || ''))
        handoffSessions.add(p.session_id);
    }
    const unnamed = p => !Object.hasOwn(p, 'user_message_uuid') && !Object.hasOwn(p, 'user_message_uuids')
      && (!Object.hasOwn(p, 'parent_tool_use_id') || p.parent_tool_use_id === null);
    const handoffRecord = (e, p) => turnHandoffs && e.source === 'worker' && valid(e, p) && p.type === 'system'
      && p.subtype === 'turn_handoff_available' && p.session_id === handoffSession && handoffSessions.size === 1 && unnamed(p);
    // Its response answers nothing the records hold and states no gate answer (an empty answer object, as the store keeps
    // one, states none).
    const handoffResponse = (e, p, handoff) => turnHandoffs && !!handoff && !handoff.answered && e.source === 'worker' && valid(e, p)
      && /^\d{1,20}$/.test(String(e.sequence_num)) && BigInt(e.sequence_num) === BigInt(handoff.sequence) + 1n
      && p.type === 'control_response' && isObject(p.response) && p.response.subtype === 'success' && !!token(p.response.request_id)
      && !requested.has(p.response.request_id) && (!Object.hasOwn(p.response, 'response') || isObject(p.response.response)
        && !['behavior', 'toolUseID', 'tool_name'].some(key => typeof p.response.response[key] === 'string' && p.response.response[key] !== ''))
      && (!Object.hasOwn(p, 'session_id') || p.session_id === sdk) && unnamed(p);
    for (const e of orderedContinuationEvents(events)) {
      const p = e.payload || {}, content = Array.isArray(p.message?.content) ? p.message.content : [];
      const at = Date.parse(e.created_at || '');
      const handoff = e.source === 'client' && p.type === 'control_request' && p.request?.subtype === 'turn_handoff';
      if (e.source === 'client' && p.type === 'user' && p.shouldQuery !== false || handoff) {
        const notificationOutstanding = !!(candidate || active || uncertain);
        candidate = active = null; uncertain = false; settled = false;
        human = handoff ? (nativeQueryId(e) && valid(e, p) ? p.uuid : '')
          : valid(e, p) && (SESSION.test(p.session_id || '') && p.parent_tool_use_id === null
            || sessionlessQueries && !Object.hasOwn(p, 'session_id')
              && (!Object.hasOwn(p, 'parent_tool_use_id') || p.parent_tool_use_id === null) && !sessionlessOwnerRefused(e)) ? p.uuid : '';
        uncertain = notificationOutstanding && !human;
        humanActive = !!human; preserveHuman = false;
        humanSDK = ''; sdkConflict = false; tools.clear(); gates.clear(); unqueuedReads.clear();
        if (uncertain) states.set(String(e.sequence_num), { id: '', sequence: '', startedAt: '', state: 'unknown', terminal: null, openTools: 0 });
        continue;
      }
      if (p.type === 'queued_notification') {
        const n = notificationMetadata(p.notification, true);
        // A queued wake does not take ownership from an outstanding human
        // turn, its children or native gates. Only a settled boundary is eligible.
        if (humanActive || tools.size || gates.size) preserveHuman = true;
        if (candidate || active && !active.completed || !settled || tools.size || gates.size
          || e.source !== 'client' || !valid(e, p) || Object.hasOwn(p, 'user_message_uuid') || Object.hasOwn(p, 'user_message_uuids')
          || Object.hasOwn(p, 'parent_tool_use_id') && p.parent_tool_use_id !== null
          || Object.hasOwn(p, 'session_id') && p.session_id !== sdk || !n || n.notification_id !== e.event_id || used.has(n.notification_id)
          || !Number.isFinite(at) || Date.parse(n.queued_at) < settledAt || Date.parse(n.queued_at) > at) uncertain = true;
        else { candidate = { ...n, sequence: String(e.sequence_num), sdk, at, pendingUnknown: uncertain }; active = null;
          uncertain = false; preserveHuman = false; used.add(n.notification_id); }
      } else if (candidate && !active && !candidate.handoff && !tools.size && !gates.size && handoffRecord(e, p)) {
        // The bound page's turn handoff before the wake's read (`turnHandoffs`): bookkeeping, at most one per delivery.
        candidate.handoff = { sequence: String(e.sequence_num), answered: false };
      } else if (candidate && !active && handoffResponse(e, p, candidate.handoff)) {
        candidate.handoff.answered = true;
      } else if (candidate || active) {
        if (e.source !== 'worker' || !valid(e, p) || Object.hasOwn(p, 'user_message_uuid') || Object.hasOwn(p, 'user_message_uuids')
          || Object.hasOwn(p, 'origin') && notificationLayerRefused(p.origin)
          || Object.hasOwn(p, 'message') && notificationLayerRefused(p.message)
          || !Number.isFinite(at) || at < (candidate?.at ?? Date.parse(active?.startedAt || ''))) uncertain = true;
        if (p.type === 'system' && ['task_started', 'task_updated', 'task_notification'].includes(p.subtype)) uncertain = true;
        if (e.source === 'worker' && p.type === 'assistant') {
          const uses = content.filter(b => b.type === 'tool_use');
          if (!owns(p) || p.parent_tool_use_id !== null) uncertain = true;
          if (active?.completed && uses.length) { uncertain = true; active.state = 'unknown'; active.terminal = null; }
          if (uses.some(b => notificationBlockRefused(b, p))) uncertain = true;
          if (candidate && uses.length) {
            if (uses.length !== 1 || content.length !== 1 || uses[0].name !== 'ReadNotifications' || tools.size || gates.size
              || !token(uses[0].id) || !Number.isFinite(at) || at < Date.parse(candidate.queued_at)) uncertain = true;
            else { active = { id: candidate.notification_id, sequence: candidate.sequence, startedAt: e.created_at,
              state: 'working', read: uses[0].id, receipt: false, completed: false, terminal: null }; }
          }
          if (active) for (const b of uses) {
            if (!token(b.id) || usedTools.has(b.id)) uncertain = true;
            else { tools.set(b.id, { name: b.name, sdk }); usedTools.add(b.id); }
          }
        } else if (e.source === 'worker' && p.type === 'user') {
          // A notice the worker delivers into the wake's own running turn (DELIVERED NOTICE above) closes no tool and is no actor.
          const delivered = !!active && !active.completed && owns(p) && p.parent_tool_use_id === null && !Object.hasOwn(p, 'message');
          if (!delivered && (!active || !owns(p) || p.parent_tool_use_id !== null || !content.length)) uncertain = true;
          for (const b of content) {
            if (b.type !== 'tool_result' || notificationBlockRefused(b, p) || !tools.has(b.tool_use_id)
              || Object.hasOwn(b, 'is_error') && typeof b.is_error !== 'boolean') { uncertain = true; continue; }
            if (b.tool_use_id === active?.read) {
              const r = notificationReceipt(p);
              if (b.is_error === true || !r || !candidate || r.notification_id !== candidate.notification_id || r.origin !== candidate.origin
                || r.queued_at !== candidate.queued_at || r.remaining !== 0 || content.length !== 1) uncertain = true;
              else { active.receipt = true; candidate = null; }
            }
            tools.delete(b.tool_use_id);
          }
        } else if (p.type === 'control_request' || p.type === 'control_response') uncertain = true;
        else if (e.source === 'worker' && p.type === 'result') {
          // A callback turn that was running when the delivery was queued, or ran before the wake opened, settles
          // ahead of the wake's own ReadNotifications: not the wake's terminal, and the wake stays pending.
          const beforeWake = candidate && !active && callbackSettle(p) && !tools.size && !gates.size;
          if (!beforeWake && (!active || !active.receipt || !owns(p) || p.terminal_origin !== 'task-notification'
            || !Object.hasOwn(p, 'terminal_origin_producer') || p.terminal_origin_producer !== null
            || p.subtype !== 'success' || p.terminal_reason !== 'completed' || p.stop_reason !== 'end_turn'
            || p.is_error !== false || tools.size || gates.size)) uncertain = true;
          else if (!beforeWake && !uncertain) { active.state = 'done'; active.completed = true; active.terminal = { event_id: e.event_id, at: e.created_at }; settledAt = at; }
        } else if (p.session_id && p.session_id !== sdk) uncertain = true;
      } else if (e.source === 'worker' && human) {
        if (valid(e, p) && (p.type === 'system' && p.subtype === 'init' || p.type === 'assistant' && p.parent_tool_use_id === null) && token(p.session_id)) {
          if (humanSDK && humanSDK !== p.session_id) { sdkConflict = true; settled = false; }
          else humanSDK = p.session_id;
        }
        if (p.type === 'assistant') for (const b of content) if (b.type === 'tool_use') {
          // A read after a settle that no queued notification announced is decided by its own receipt:
          if (settled && b.name === 'ReadNotifications') unqueuedReads.add(b.id);
          tools.set(b.id, b); usedTools.add(b.id);
        }
        if (p.type === 'user') for (const b of content) if (b.type === 'tool_result') {
          // a read that delivered nothing is the session checking on its own, a no-op; any other receipt delivered
          // what no queued notification announced, or cannot be read, and leaves the session uncertain.
          if (unqueuedReads.delete(b.tool_use_id) && !(valid(e, p) && owns(p) && content.length === 1 && b.is_error !== true
            && emptyNotificationRead(p))) uncertain = true;
          tools.delete(b.tool_use_id); for (const [id, tool] of gates) if (tool === b.tool_use_id) gates.delete(id);
        }
        if (p.type === 'control_request' && p.request?.subtype === 'can_use_tool') gates.set(p.request_id, p.request.tool_use_id);
        if (p.type === 'control_response') gates.delete(p.response?.request_id);
        const humanTerminal = rootTerminalState(e, human, false, question);
        if (humanTerminal && valid(e, p)) humanActive = false;
        if (humanTerminal === 'done' && valid(e, p) && token(p.session_id) && humanSDK === p.session_id && !sdkConflict && !tools.size && !gates.size) {
          sdk = p.session_id; settled = true; settledAt = at;
        }
      }
      if (!preserveHuman && (active || uncertain || candidate?.pendingUnknown)) states.set(String(e.sequence_num), { id: active?.id || '', sequence: active?.sequence || '',
        startedAt: active?.startedAt || '', state: uncertain || candidate?.pendingUnknown && !active ? 'unknown' : active.state,
        terminal: !uncertain && active?.terminal ? { ...active.terminal } : null, openTools: tools.size });
    }
    return { states };
  }

  // Newest arm clock for which two distinct queries overlap without an attributable terminal.
  // Birth clocks only determine freshness; native sequence/UUIDs determine turn boundaries.
  // Duplicate history does not reopen a completed query. Inputs are structural rows only.
  function queryAmbiguityAt(events) {
    const seen = new Set(), active = new Map(), interrupts = new Map(), acknowledged = new Set();
    let current = '', ambiguous = null;
    const continuation = questionContinuationContext(events);
    const uncontested = new Set(orderedContinuationEvents(events)
      .filter(event => !invalidAttribution(event.payload)).map(event => String(event.sequence_num)));
    // A conflicting sequence is unusable continuation proof, but its distinct
    // query identities must still be visible to the ambiguity/refusal witness.
    // The query UUID set below already makes exact history repeats idempotent.
    const ordered = events.filter(e => /^\d{1,20}$/.test(String(e?.sequence_num ?? '')))
      .slice().sort((a, b) => BigInt(a.sequence_num) < BigInt(b.sequence_num) ? -1
        : BigInt(a.sequence_num) > BigInt(b.sequence_num) ? 1 : 0);
    for (const event of ordered) {
      const p = event.payload;
      if (!p || invalidAttribution(p)) continue;
      const queryRow = event.source === 'client' && p.type === 'user' && p.shouldQuery !== false && p.uuid
        || nativeQueryId(event);
      if (!queryRow && !uncontested.has(String(event.sequence_num))) continue;
      if (queryRow) {
        if (seen.has(queryRow)) continue;
        const birth = Date.parse(event.created_at || '');
        if (!Number.isFinite(birth)) continue;
        for (const earlier of active.values()) {
          const overlap = Math.min(earlier, birth);
          ambiguous = ambiguous === null ? overlap : Math.max(ambiguous, overlap);
        }
        seen.add(queryRow); active.set(queryRow, birth); current = queryRow;
      } else if (event.source === 'client' && p.type === 'control_request'
        && p.request?.subtype === 'interrupt' && p.request_id && current) {
        interrupts.set(p.request_id, current);
      } else if (event.source === 'worker' && p.type === 'control_response'
        && p.response?.subtype === 'success' && interrupts.has(p.response.request_id)) {
        acknowledged.add(interrupts.get(p.response.request_id));
      } else if (p.type === 'result') {
        for (const uuid of active.keys()) {
          if (rootTerminalState(event, uuid, acknowledged.has(uuid), continuation)) active.delete(uuid);
        }
      }
    }
    return ambiguous;
  }

  // Summarize the COMPLETE finite observation before any packet or navigation cap. The
  // second clock witnesses overlapping queries, not legitimate terminal-separated turns.
  // Identities are used only in this local scan; no prose or even invalid identity string leaves
  // it. A witness never substitutes for the actual query row in a delivered packet.
  function responseWitness(events, endpoint, invalidQueries = false, incompleteSource = false) {
    const queries = new Map();
    const structural = [];
    let through = '0', invalid = invalidQueries === true || incompleteSource === true;
    const source = eventEndpoint(endpoint?.event_source);
    for (const raw of events) {
      const event = projectEvent(raw);
      if (event?.payload.invalid_attribution) invalid = true;
      if (event) structural.push(event);
      if (event && BigInt(event.sequence_num) > BigInt(through)) through = event.sequence_num;
      const handoff = raw?.source === 'client' && raw.payload?.type === 'control_request' && raw.payload?.request?.subtype === 'turn_handoff';
      if (!handoff && (raw?.source !== 'client' || raw.payload?.type !== 'user' || raw.payload?.shouldQuery === false)) continue;
      const p = event?.payload, birth = Date.parse(event?.created_at || '');
      if (!p || !token(p.uuid) || !Number.isFinite(birth) || birth < 0) { invalid = true; continue; }
      // A handoff names its session through the relayed message, and is its own event (uuid = event_id).
      const named = handoff || hasStatedSessionId(p);
      const session = handoff ? nativeQuerySession(event)
        : named && typeof p.session_id === 'string' ? p.session_id.replace(/^session_/, 'cse_') : '';
      if ((named && (!SESSION.test(session) || (source && !source.provisional && session !== source.session_id)))
        || ((!named || handoff) && event.event_id !== p.uuid) || handoff && !nativeQueryId(event)) invalid = true;
      const signature = JSON.stringify([event.sequence_num, event.event_id,
        session || (source && !source.provisional ? source.session_id : ''), birth]);
      const prior = queries.get(p.uuid);
      if (prior && prior.signature !== signature) invalid = true;
      queries.set(p.uuid, { birth, signature });
    }
    const births = [...queries.values()].map(q => q.birth).sort((a, b) => b - a);
    return { latest_query_at: births[0] ?? null, other_query_at: queryAmbiguityAt(structural),
      invalid_queries: invalid, ...(incompleteSource === true ? { incomplete_source: true } : {}),
      through_sequence: !invalid && source && !source.provisional && source.session_id === endpoint.session_id
        && source.history === endpoint.history ? through : null };
  }

  // Native Cowork HTTP capture (2026-09-27) states session_id: "" on query and
  // shouldQuery:false setup rows. Only that exact string is an unstated identity,
  // like an omitted field; whitespace, null and malformed values still name invalid ids.
  function hasStatedSessionId(input) {
    return Object.prototype.hasOwnProperty.call(input || {}, 'session_id') && input.session_id !== '';
  }

  // Preserve the native empty string through capture/replay. Every other present
  // invalid identity must survive all projections as a content-free refusal marker.
  function sessionIdentity(input, query = false) {
    if (!Object.prototype.hasOwnProperty.call(input || {}, 'session_id')) return {};
    if (input.session_id === '') return { session_id: '' };
    const value = token(input.session_id);
    return { session_id: value && (!query || /^(?:cse_|session_)[A-Za-z0-9]{1,160}$/.test(value)) ? value : null };
  }

  function copyToken(out, input, key, nullable = false) {
    if (nullable && input[key] === null) out[key] = null;
    else if (token(input[key])) out[key] = input[key];
  }

  // These existing attribution fields can otherwise disappear into an implicit root,
  // current query, tool or request. Keep only the fact of invalid attribution, including
  // across re-projection; never retain the invalid value or manufacture an identity.
  // Native SendMessage resumes a durable Agent task. Keep only its token
  // identity, never message/recipient prose; re-projection is idempotent.
  function resumeTaskFields(block) {
    if (block?.type !== 'tool_use' || block.name !== 'SendMessage') return {};
    const own = Object.prototype.hasOwnProperty.call(block, 'resume_task_id');
    const native = Object.prototype.hasOwnProperty.call(block.input || {}, 'to');
    if (!own && !native) return {};
    const value = own ? block.resume_task_id : block.input.to;
    if (!token(value) || own && native && block.input.to !== value) return { invalid_attribution: true };
    return { resume_task_id: value };
  }
  // An Agent (or Task) call's own reasoning-effort input (the Agent tool's `effort` option), the effort the parent states for
  // the sub-agent it launches (2026-11-16): kept on the call's tool_use block as the one level word it states (the session
  // level's grammar), never another input. A call that states none keeps none (no default, never the parent's level); a stated
  // value that is no level word keeps only that fact (effort_refused), so no reader takes it for a call that states none.
  // Re-projection is idempotent (an already-projected block states effort or effort_refused itself; both forms must agree).
  const AGENT_EFFORT_TOOLS = ['Agent', 'Task'];
  const AGENT_EFFORT = /^[A-Za-z][A-Za-z0-9_-]{0,23}$/;
  function agentEffortFields(block) {
    if (block?.type !== 'tool_use' || !AGENT_EFFORT_TOOLS.includes(block.name)) return {};
    const input = block.input && typeof block.input === 'object' && !Array.isArray(block.input) ? block.input : null;
    const native = !!input && Object.prototype.hasOwnProperty.call(input, 'effort');
    const own = Object.prototype.hasOwnProperty.call(block, 'effort');
    if (block.effort_refused === true) return { effort_refused: true };
    if (!native && !own) return {};
    const value = own ? block.effort : input.effort;
    if (typeof value !== 'string' || !AGENT_EFFORT.test(value) || own && native && input.effort !== value) return { effort_refused: true };
    return { effort: value };
  }

  function invalidAttribution(input) {
    if (!input || typeof input !== 'object') return false;
    if (input.invalid_attribution === true) return true;
    const invalid = (object, keys) => keys.some(key => Object.prototype.hasOwnProperty.call(object || {}, key)
      && object[key] !== null && !token(object[key]));
    if (invalid(input, ['uuid', 'parent_tool_use_id', 'request_id', 'user_message_uuid'])) return true;
    if (Object.prototype.hasOwnProperty.call(input, 'user_message_uuids')
      && (!Array.isArray(input.user_message_uuids) || input.user_message_uuids.length > 100
        || input.user_message_uuids.some(value => !token(value)))) return true;
    if (input.type === 'control_request' && invalid(input.request, ['tool_use_id'])) return true;
    if (input.type === 'control_request' && input.request?.subtype === 'turn_handoff' && handoffFields(input.request)?.invalid) return true;
    if (input.type === 'control_response' && (invalid(input.response, ['request_id'])
      || invalid(input.response?.response, ['toolUseID']))) return true;
    if (['user', 'assistant'].includes(input.type) && Array.isArray(input.message?.content)) {
      return input.message.content.some(block => block?.type === 'tool_use'
        && (invalid(block, ['id']) || resumeTaskFields(block).invalid_attribution)
        || block?.type === 'tool_result' && invalid(block, ['tool_use_id']));
    }
    return false;
  }

  // Effort / model / usage levels (U10/U11), carried BESIDE the payload as `stats`, never inside it:
  // the payload shape (and therefore every lifecycle store and history-consistency check that
  // compares payloads) is exactly what it was. The session's `system`/`init` event states the model
  // and reasoning effort; `assistant` and `result` events state token usage and, per model, the
  // context window. Only an enum-like level, a model-id token and TOKEN COUNTS are kept: a finite
  // number whose key ends in `tokens`/`Tokens` (input_tokens, cacheReadInputTokens, maxOutputTokens …)
  // or is `contextWindow`, at the usage object's own level. Everything else is dropped — money
  // (costUSD), request counts (server_tool_use.web_search_requests, webSearchRequests), nested
  // breakdowns (cache_creation, iterations) and every string (service_tier, inference_geo).
  // An already-projected envelope's `stats` is re-validated the same way, so re-projection (worker,
  // relay, server capture log) is idempotent. No stats → no `stats` key.
  const LEVEL = /^[A-Za-z][A-Za-z0-9_-]{0,23}$/;
  const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:@/[\]+-]{0,95}$/;
  const COUNT_KEY = /^(?:[A-Za-z_][A-Za-z0-9_]{0,57}(?:tokens|Tokens)|contextWindow)$/;
  const MONEY_KEY = /cost|credit|balance|price|spend|usd/i;
  const isLevel = (value) => typeof value === 'string' && LEVEL.test(value);
  // No path shapes (drive letter, more than one '/', a home/system folder segment) and no emails.
  const MODEL_SHAPE_REFUSED = /^[A-Za-z]:\/|\/.*\/|(^|\/)(Users|home|private|var|tmp|Volumes)(\/|$)|@[^@]*\./i;
  const isModel = (value) => typeof value === 'string' && MODEL.test(value) && !value.includes('//')
    && !MODEL_SHAPE_REFUSED.test(value);
  const isObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
  function numbers(value) {
    if (!isObject(value)) return undefined;
    const out = {};
    let any = false;
    for (const [key, count] of Object.entries(value).slice(0, 64)) {
      if (!COUNT_KEY.test(key) || MONEY_KEY.test(key) || typeof count !== 'number' || !Number.isFinite(count)) continue;
      out[key] = count; any = true;
    }
    return any ? out : undefined;
  }
  function perModel(value) {
    if (!isObject(value)) return undefined;
    const out = {};
    let any = false;
    for (const [model, usage] of Object.entries(value).slice(0, 20)) {
      if (!isModel(model)) continue;
      const kept = numbers(usage);
      if (kept !== undefined) { out[model] = kept; any = true; }
    }
    return any ? out : undefined;
  }
  function projectEventStats(input) {
    if (!isObject(input)) return null;
    const p = isObject(input.payload) ? input.payload : {};
    const prior = isObject(input.stats) ? input.stats : {};
    const out = {};
    const nativeEffort = p.type === 'system' && p.subtype === 'init'
      ? (isObject(p.effort) ? p.effort.level : p.effort) : undefined;
    const effort = isLevel(nativeEffort) ? nativeEffort : prior.effort;
    if (isLevel(effort)) out.effort = effort;
    const model = p.type === 'system' && p.subtype === 'init' && isModel(p.model) ? p.model : prior.model;
    if (isModel(model)) out.model = model;
    const usage = numbers(p.type === 'assistant' ? p.message?.usage : p.type === 'result' ? p.usage : undefined)
      ?? numbers(prior.usage);
    if (usage !== undefined) out.usage = usage;
    const models = (p.type === 'result' ? perModel(p.modelUsage) : undefined) ?? perModel(prior.model_usage);
    if (models !== undefined) out.model_usage = models;
    return Object.keys(out).length ? out : null;
  }

  // A completed root result's own statement of its SDK session's cost (displayed item session_cost on a bound /chat page,
  // Chat Watch 0.9.65): `total_cost_usd` exactly as the record states it, with the model ids of the result's `modelUsage`
  // table. The record's total is cumulative over its SDK session (each later result of the session states the total so
  // far: a larger or equal amount, the same one after a result that made no request) and it is the sum of that table's
  // per-model `costUSD`, so nothing is summed or subtracted here: a total the table's costs do not add up to, a cost that
  // is not a finite amount, a result that did not complete or a child's state no cost. Money, so never in `stats`
  // (MONEY_KEY): it rides on the payload as `cowork_result_cost`, only where the caller projects a native record with
  // options.resultCost (the bound reader, under the page's current metadata consent: cowork-chat-main.js), or as an
  // already projected statement re-projected by its shape. withoutResultCost drops it (the relay and the worker, when that
  // consent is not current).
  const RESULT_COST_TOLERANCE_USD = 1e-9, MAX_COST_MODELS = 20;
  function cleanResultCost(value) {
    if (!isObject(value) || Object.keys(value).sort().join(',') !== 'cumulative_usd,models' || typeof value.cumulative_usd !== 'number'
      || !Number.isFinite(value.cumulative_usd) || !Array.isArray(value.models) || !value.models.length || value.models.length > MAX_COST_MODELS
      || value.models.some((model, i) => !isModel(model) || (i > 0 && value.models[i - 1] >= model))) return null;
    return { cumulative_usd: value.cumulative_usd, models: value.models.slice() };
  }
  function projectResultCost(input, options = {}) {
    const p = isObject(input?.payload) ? input.payload : null;
    if (input?.source !== 'worker' || !p || p.type !== 'result' || p.parent_tool_use_id != null || invalidAttribution(p)
      || p.subtype !== 'success' || p.is_error !== false || p.terminal_reason !== 'completed') return null;
    if (!Object.hasOwn(p, 'total_cost_usd')) return Object.hasOwn(p, 'cowork_result_cost') ? cleanResultCost(p.cowork_result_cost) : null;
    if (options?.resultCost !== true || typeof p.total_cost_usd !== 'number' || !Number.isFinite(p.total_cost_usd) || !isObject(p.modelUsage)) return null;
    const entries = Object.entries(p.modelUsage);
    if (!entries.length || entries.length > MAX_COST_MODELS) return null;
    let sum = 0;
    for (const [model, usage] of entries) {
      if (!isModel(model) || !isObject(usage) || typeof usage.costUSD !== 'number' || !Number.isFinite(usage.costUSD) || usage.costUSD < 0) return null;
      sum += usage.costUSD;
    }
    if (Math.abs(sum - p.total_cost_usd) > RESULT_COST_TOLERANCE_USD) return null;
    return cleanResultCost({ cumulative_usd: p.total_cost_usd, models: entries.map(([model]) => model).sort() });
  }
  function withoutResultCost(event) {
    if (!isObject(event) || !isObject(event.payload) || !Object.hasOwn(event.payload, 'cowork_result_cost')) return event;
    const { cowork_result_cost, ...payload } = event.payload;
    return { ...event, payload };
  }

  // Runtime task facts are lifecycle metadata. Never copy task descriptions,
  // output paths, summaries, command text, timestamps inside patches or stdout.
  const TASK_SUBTYPES = new Set(['task_started', 'task_updated', 'task_notification']);
  // A task's kind is its record's own statement, kept as the identifier it is (the native SDK states `task_type` as a string):
  // local_bash and local_agent on the builds the task joins were written for, and, on the claude.ai worker builds of
  // 2026-11-08 (2.1.320-ccs), the Monitor tool's own task kind (live merged-CI1 349 and merged-MS1 379 on bound chat B: task
  // ids ms8ihtqcy and mqgcuog0h, whose `m` is that build family's task-id prefix of monitor_mcp; on 2026-11-07, 2.1.319, the
  // same tool's task was local_bash, b397uid3o). The SDK sets is_backgrounded on a start for local_agent and local_bash tasks
  // only, so another kind's start states none. Until Chat Watch 0.9.46 only those two kinds were admitted and a start had to
  // state is_backgrounded: the Monitor's start carried invalid_attribution, and the page's response witness, which any
  // refused record makes invalid, withheld the session's level (model and effort), child progress, permission and query-limit
  // statements from every read that held it. The kinds a reader joins stay that reader's decision: the task joins
  // (lib/claude_code_browser_background_tasks.js) join only the ones they know and state a gap for any other.
  const BACKGROUND_STATED_TASK_TYPES = new Set(['local_bash', 'local_agent']);
  const TASK_STATES = new Set(['running', 'completed', 'failed', 'killed', 'cancelled', 'stopped']);
  function taskLifecycleFields(input) {
    if (input?.type !== 'system' || !TASK_SUBTYPES.has(input.subtype)) return null;
    let patchConflict = input.patch?.invalid_attribution === true;
    if (input.subtype === 'task_updated' && input.patch && typeof input.patch === 'object' && !Array.isArray(input.patch)) {
      const flat = { ...input };
      for (const key of ['task_id','session_id','uuid','tool_use_id','task_type','is_backgrounded',
        'user_message_uuid','user_message_uuids','parent_tool_use_id','status']) {
        if (!Object.prototype.hasOwnProperty.call(input.patch,key)) continue;
        if (Object.prototype.hasOwnProperty.call(input,key)
          && JSON.stringify(input[key]) !== JSON.stringify(input.patch[key])) patchConflict = true;
        else flat[key] = input.patch[key];
      }
      input = flat;
    }
    const out = { subtype: input.subtype };
    if (patchConflict) out.invalid_attribution = true;
    for (const key of ['uuid','session_id','user_message_uuid','parent_tool_use_id']) {
      if (!Object.prototype.hasOwnProperty.call(input,key)) continue;
      if (input[key] === null && ['user_message_uuid','parent_tool_use_id'].includes(key)) out[key] = null;
      else if (token(input[key])) out[key] = input[key];
      else out.invalid_attribution = true;
    }
    if (Object.prototype.hasOwnProperty.call(input, 'user_message_uuids')) {
      if (Array.isArray(input.user_message_uuids) && input.user_message_uuids.length <= 100
        && input.user_message_uuids.every(token)) out.user_message_uuids = input.user_message_uuids.slice();
      else out.invalid_attribution = true;
    }
    if (!token(input.task_id) || !token(input.session_id)) out.invalid_attribution = true;
    else out.task_id = input.task_id;
    // Optional stated joins must survive too: dropping a conflicting tool/type
    // would turn a foreign terminal into an apparently valid one.
    for (const key of ['tool_use_id', 'task_type']) {
      if (!Object.prototype.hasOwnProperty.call(input, key)) continue;
      if (token(input[key])) out[key] = input[key];
      else out.invalid_attribution = true;
    }
    if (Object.prototype.hasOwnProperty.call(input, 'is_backgrounded')) {
      if (typeof input.is_backgrounded === 'boolean') out.is_backgrounded = input.is_backgrounded;
      else out.invalid_attribution = true;
    }
    const patchStatus = input.subtype === 'task_updated' ? input.patch?.status : undefined;
    const status = input.status ?? patchStatus;
    if (input.status !== undefined && patchStatus !== undefined && input.status !== patchStatus)
      out.invalid_attribution = true;
    if (status !== undefined) {
      if (TASK_STATES.has(status)) out.status = status;
      else out.invalid_attribution = true;
    }
    if (input.subtype === 'task_started') {
      if (!out.tool_use_id || !out.task_type
        || BACKGROUND_STATED_TASK_TYPES.has(out.task_type) && typeof out.is_backgrounded !== 'boolean'
        || out.status !== undefined && out.status !== 'running') out.invalid_attribution = true;
    } else if (input.subtype === 'task_notification' && (!out.tool_use_id || !out.status)) {
      out.invalid_attribution = true;
    }
    return out;
  }

  function projectPayload(input, allowInit = false) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
    // A `system`/`init` row carries no lifecycle fact; it is admitted only as the carrier of its
    // stated model/effort (allowInit), with a payload of its type/subtype and ids alone.
    const init = allowInit && input.type === 'system' && input.subtype === 'init';
    const task = taskLifecycleFields(input);
    if (!init && !task && !['user', 'assistant', 'result', 'control_request', 'control_response', 'queued_notification'].includes(input.type)) return null;
    const out = { type: input.type };
    if (invalidAttribution(input)) out.invalid_attribution = true;
    if (init) out.subtype = 'init';
    if (task) Object.assign(out, task);
    for (const key of ['uuid', 'parent_tool_use_id', 'request_id', 'user_message_uuid']) copyToken(out, input, key, true);
    Object.assign(out, sessionIdentity(input));
    if (Array.isArray(input.user_message_uuids)) out.user_message_uuids = input.user_message_uuids.slice(0, 100).filter(token);
    if (input.type === 'user' && typeof input.shouldQuery === 'boolean') out.shouldQuery = input.shouldQuery;
    if (input.type === 'queued_notification') {
      const notification = notificationMetadata(input.notification, true);
      if (notification) out.notification = notification;
      else out.invalid_attribution = true;
    }

    if (input.type === 'user' || input.type === 'assistant') {
      if (input.message && notificationLayerRefused(input.message)) out.invalid_attribution = true;
      const content = Array.isArray(input.message?.content) ? input.message.content : [];
      const blocks = [];
      for (const block of content.slice(0, 100)) {
        if (!block || typeof block !== 'object') continue;
        if (['tool_use', 'tool_result'].includes(block.type) && notificationBlockRefused(block, input)) out.invalid_attribution = true;
        if (input.type === 'assistant' && block.type === 'tool_use' && token(block.id) && token(block.name)) {
          const resume = resumeTaskFields(block);
          blocks.push({ type: 'tool_use', id: block.id, name: block.name,
            ...(resume.resume_task_id ? { resume_task_id: resume.resume_task_id } : {}), ...agentEffortFields(block) });
        } else if (input.type === 'user' && block.type === 'tool_result' && token(block.tool_use_id)) {
          const result = { type: 'tool_result', tool_use_id: block.tool_use_id };
          if (typeof block.is_error === 'boolean') result.is_error = block.is_error;
          if (Object.hasOwn(block, 'notification_receipt') || Object.hasOwn(input, 'tool_use_result') && input.tool_use_result?.notifications) {
            const receipt = notificationReceipt(input) || emptyNotificationRead(input);
            if (receipt) result.notification_receipt = receipt;
            else out.invalid_attribution = true;
            if (Object.hasOwn(block, 'is_error') && typeof block.is_error !== 'boolean') out.invalid_attribution = true;
          }
          blocks.push(result);
        }
      }
      if (Array.isArray(input.message?.content)) out.message = { content: blocks };
    }
    if (input.type === 'result') {
      for (const key of ['subtype', 'terminal_reason', 'stop_reason']) copyToken(out, input, key, true);
      // Preserve only the structural discriminator. A task notification cannot
      // lose its origin and masquerade as an anonymous question continuation.
      if (Object.hasOwn(input, 'origin') || Object.hasOwn(input, 'terminal_origin')) {
        if (Object.hasOwn(input, 'origin') && notificationLayerRefused(input.origin)) out.invalid_attribution = true;
        const kind = input.origin?.kind ?? input.terminal_origin;
        if (!token(kind) || Object.hasOwn(input, 'origin') && !token(input.origin?.kind)
          || Object.hasOwn(input, 'terminal_origin') && input.terminal_origin !== kind) out.invalid_attribution = true;
        else out.terminal_origin = kind;
        if (kind === 'task-notification' && input.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)) {
          if (!Object.hasOwn(input.origin, 'producer')) out.terminal_origin_producer = null;
          else if (token(input.origin.producer)) out.terminal_origin_producer = input.origin.producer;
          else out.invalid_attribution = true;
          if (Object.hasOwn(input, 'terminal_origin_producer') && input.terminal_origin_producer !== out.terminal_origin_producer) out.invalid_attribution = true;
        } else if (Object.hasOwn(input, 'terminal_origin_producer')) {
          if (input.terminal_origin_producer === null || token(input.terminal_origin_producer)) out.terminal_origin_producer = input.terminal_origin_producer;
          else out.invalid_attribution = true;
        }
      }
      if (typeof input.is_error === 'boolean') out.is_error = input.is_error;
      if (Array.isArray(input.user_message_uuids)) {
        out.user_message_uuids = input.user_message_uuids.slice(0, 100).filter(token);
      }
    }
    if (input.type === 'control_request' && input.request && typeof input.request === 'object') {
      copyToken(out, input, 'request_id');
      const request = {};
      for (const key of ['subtype', 'tool_name', 'tool_use_id']) copyToken(request, input.request, key);
      if (typeof input.request.requires_user_interaction === 'boolean') {
        request.requires_user_interaction = input.request.requires_user_interaction;
      }
      const handoff = handoffFields(input.request);
      if (handoff && !handoff.invalid) Object.assign(request, handoff);
      out.request = request;
    }
    if (input.type === 'control_response' && input.response && typeof input.response === 'object') {
      const response = {};
      for (const key of ['subtype', 'request_id']) copyToken(response, input.response, key);
      const result = input.response.response;
      if (result && typeof result === 'object') {
        response.response = {};
        for (const key of ['behavior', 'toolUseID', 'tool_name']) copyToken(response.response, result, key);
      }
      out.response = response;
    }
    return out;
  }

  // options.browserRoute: the caller projects a claude.ai browser Cowork, bound /chat or Code page's own records (the
  // two browser routes, Chat Watch 0.9.35): the init's agent-final identity states any build of the worker-build grammar,
  // and the init keeps its claude_code_version as a plain payload fact (the build seen, a review hint that gates nothing);
  // a child record's agent-final and progress identities state a build of the grammar it names as `version`. Without it
  // (Claude in Chrome frames, the Claude app caches the server reads) all of these stay as before 0.9.35 (from 0.9.36 for
  // the child records). A re-projection of an already projected envelope (its identity present) keeps the facts its own
  // identity states.
  const COWORK_CHILD_REPORT_CAP = 8000;
  const COWORK_CHILD_TASK_ID = /^a[0-9a-f]{16}$/;
  const coworkChildReportRunId = value => typeof value === 'string' && /^[a-z0-9]{9}-[a-z0-9]{8}$/.test(value);
  const coworkChildReportText = value => typeof value === 'string' && value.length <= COWORK_CHILD_REPORT_CAP && value.trim() !== '';
  const childReportAliasesMatch = (layers, keys, value) => layers.every(layer =>
    !isObject(layer) || keys.every(key => !Object.hasOwn(layer, key) || layer[key] === value));

  // The Cowork page's task report stores no prose on lifecycle events. Check
  // all stated aliases before keeping the identifiers that a later join needs.
  function coworkChildReportFields(input, payload) {
    const native = input.payload;
    if (input.source !== 'worker' || payload.invalid_attribution || native.uuid !== input.event_id
      || !token(payload.session_id) || typeof input.created_at !== 'string' || input.created_at.length > 40
      || !Number.isFinite(Date.parse(input.created_at))
      || Object.hasOwn(input, 'event_type') && input.event_type !== payload.type) return {};
    const layers = [input, native, native.patch, native.message, native.origin];
    const match = (keys, value) => childReportAliasesMatch(layers, keys, value);
    const groups = PERMISSION_GROUPS;
    if (!match(groups.sdk, payload.session_id) || !match(groups.event, input.event_id)
      || !match(groups.parent, payload.parent_tool_use_id ?? null)) return {};

    if (payload.type === 'assistant' && token(payload.parent_tool_use_id)) {
      const rawTask = native.agent_id, projectedTask = native.cowork_child_end_task_id;
      const taskId = rawTask ?? projectedTask;
      const blocks = native.message?.content;
      const raw = Object.hasOwn(native, 'agent_id');
      if (typeof taskId !== 'string' || !COWORK_CHILD_TASK_ID.test(taskId)
        || !match(groups.task, taskId) || projectedTask !== undefined && projectedTask !== taskId
        || !Array.isArray(blocks)
        || (raw ? native.message.stop_reason !== 'end_turn' || blocks.length !== 1 || blocks[0]?.type !== 'text'
          || !coworkChildReportText(blocks[0].text) : blocks.length !== 0
          || Object.hasOwn(native.message, 'stop_reason'))) return {};
      return { cowork_child_end_task_id: taskId };
    }

    if (payload.parent_tool_use_id != null) return {};
    if (payload.type === 'result' && payload.subtype === 'success' && payload.is_error === false
      && payload.terminal_origin === 'task-notification' && payload.terminal_origin_producer === 'session-task') {
      const runId = Object.hasOwn(native, 'origin') ? native.origin?.runId : native.terminal_origin_run_id;
      return coworkChildReportRunId(runId) && match(['runId', 'run_id', 'terminal_origin_run_id'], runId)
        && match(groups.task, null) ? { terminal_origin_run_id: runId } : {};
    }
    if (payload.type !== 'system' || typeof payload.task_id !== 'string' || !COWORK_CHILD_TASK_ID.test(payload.task_id)
      || !match(groups.task, payload.task_id) || !match(groups.tool, payload.tool_use_id)
      || !coworkChildReportRunId(native.run_id) || !match(['runId', 'run_id'], native.run_id)) return {};

    if (payload.subtype === 'task_started' && payload.task_type === 'local_agent' && payload.is_backgrounded === true
      && (!Object.hasOwn(native, 'spawn_depth') || native.spawn_depth === 1))
      return { run_id: native.run_id };
    if (payload.subtype === 'task_updated' && payload.status === 'completed') return { run_id: native.run_id };
    if (payload.subtype === 'task_notification' && payload.status === 'completed' && native.summary_is_report === true
      && (!Object.hasOwn(native, 'summary') || coworkChildReportText(native.summary)))
      return { run_id: native.run_id, summary_is_report: true };
    return {};
  }

  function projectCoworkChildTaskReport(input) {
    if (input?.payload?.summary_is_report !== true || !coworkChildReportText(input.payload.summary)) return null;
    const event = projectEvent(input, { coworkNotificationReport: true });
    return event?.payload.summary_is_report === true ? input.payload.summary : null;
  }

  function projectEvent(input, options = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
    const eventId = token(input.event_id);
    // Native JSON sequences are strings or numbers. Coercing objects can throw before the
    // caller records query refusal; coercing arrays can invent a valid-looking sequence.
    const sequence = ['string', 'number'].includes(typeof input.sequence_num) ? String(input.sequence_num) : '';
    if (!eventId || !/^\d{1,20}$/.test(sequence) || !['client', 'worker'].includes(input.source)) return null;
    const stats = projectEventStats(input);
    // Unknown durable slots remain content-free; dropping them invents a hole
    // in the complete native history required by task ownership joins.
    let payload = projectPayload(input.payload, !!(stats && (stats.effort || stats.model)));
    if (!payload && token(input.payload?.type)) {
      payload = { type: input.payload.type };
      for (const key of ['uuid','parent_tool_use_id','user_message_uuid','subtype','terminal_reason','stop_reason','request_id'])
        copyToken(payload, input.payload, key, true);
      if (invalidAttribution(input.payload)) payload.invalid_attribution = true;
    }
    if (!payload) return null;
    Object.assign(payload, sessionIdentity(input.payload,
      input.source === 'client' && payload.type === 'user' && payload.shouldQuery !== false));
    if (options?.coworkNotificationReport === true) Object.assign(payload, coworkChildReportFields(input, payload));
    // The completed root result's own session cost statement (projectResultCost: a bound reader's, or a re-projected one).
    const resultCost = projectResultCost(input, options);
    if (resultCost) payload.cowork_result_cost = resultCost;
    const out = { event_id: eventId, sequence_num: sequence, source: input.source, payload };
    copyToken(out, input, 'event_type');
    if (typeof input.created_at === 'string' && input.created_at.length <= 40 && Number.isFinite(Date.parse(input.created_at))) {
      out.created_at = input.created_at;
    }
    if (stats) out.stats = stats;
    const agentSignals = typeof module === 'object' && module.exports
      ? require('./code-watch-signals') : root.__orchestraCodeWatchSignals;
    const finalSource = input.cowork_agent_final_identity
      ? agentSignals?.cleanCoworkAgentFinalIdentity?.(input.cowork_agent_final_identity)
      : agentSignals?.projectCoworkAgentFinalSource?.(input, options);
    if (finalSource) out.cowork_agent_final_identity = finalSource.agent_type_omitted === true && options?.coworkNotificationReport !== true
      ? { refused: true } : agentSignals.cleanCoworkAgentFinalIdentity(finalSource);
    // The build seen: a root init keeps the claude_code_version its own stated identity names, as a plain fact.
    const build = input.payload?.claude_code_version, initIdentity = out.cowork_agent_final_identity;
    if (payload.type === 'system' && payload.subtype === 'init' && (options?.browserRoute === true || Object.hasOwn(input, 'cowork_agent_final_identity'))
      && typeof build === 'string' && initIdentity?.kind === 'init' && initIdentity.refused !== true && initIdentity.version === build)
      payload.claude_code_version = build;
    if(input.source==='client'&&input.payload?.type==='user'&&input.payload.parent_tool_use_id==null&&input.payload.shouldQuery!==false){
      const original=Object.hasOwn(input,'cowork_native_progress_root_identity')
        ? agentSignals?.cleanCoworkProgressRootIdentity?.(input.cowork_native_progress_root_identity,input)
        : agentSignals?.projectCoworkProgressRootIdentity?.(input);
      // A sessionless root row with a clean projection states no owner, so it carries no identity at all.
      const sessionless=!Object.hasOwn(input,'cowork_native_progress_root_identity')&&!Object.hasOwn(input.payload,'session_id');
      if(original||!sessionless)out.cowork_native_progress_root_identity=original || {refused:true};
    }
    const progressIdentity = Object.hasOwn(input,'cowork_native_child_progress_identity')
      ? agentSignals?.cleanCoworkChildProgressIdentity?.(input.cowork_native_child_progress_identity,input)
      : agentSignals?.projectCoworkChildProgressIdentity?.(input);
    const progress = agentSignals?.cleanCoworkChildProgressIdentity?.(progressIdentity,input);
    if(progress)out.cowork_native_child_progress_identity=progress;
    return out;
  }

  function projectEvents(events, options = {}) {
    return (Array.isArray(events) ? events : []).slice(0, MAX_EVENTS).map(event => projectEvent(event, options)).filter(Boolean);
  }

  // Metadata-only permission source. Alias presence survives projection while
  // native prompt/input/result/model/account values never enter this wire.
  const PERMISSION_GROUPS = {
    cse: ['conversation_id','conversationId','conversationID','conversation_uuid','conversationUuid','conversationUUID','cse_id','cseId','native_session_id','nativeSessionId','nativeSessionID','frontend_session_id','frontendSessionId','frontendSessionID'],
    sdk: ['session_id','sessionId','sessionID','sdk_session_id','sdkSessionId','worker_session_id','workerSessionId','workerSessionID','native_sdk_session_id','nativeSdkSessionId','nativeSDKSessionId','sessionUUID'],
    query: ['user_message_uuid','userMessageUuid','query_id','queryId','native_query_id','nativeQueryId','nativeQueryID','native_turn_id','current_query_id','currentQueryId','parent_query_id','parentQueryId','query_uuid','queryUuid'],
    parent: ['parent_tool_use_id','parentToolUseId','parentToolUseID','parent_tool_id','parentToolId','parent_id','parentId','parent_task_id','parentTaskId'],
    task: ['task_id','taskId','native_task_id','nativeTaskId','agent_id','agentId','agentID','agent_uuid','agentUuid','subagent_id','subagentId','subagentID','subagent_uuid','subagentUuid','child_id','childId','childID','native_child_id','nativeChildId','nativeChildID','native_agent_id','nativeAgentId','nativeAgentID','agentUUID','subagentUUID','childUUID'],
    tool: ['tool_use_id','toolUseId','toolUseID','tool_id','toolId','task_tool_use_id','taskToolUseId','native_tool_id','nativeToolId','nativeToolID','native_tool_use_id','nativeToolUseId','nativeToolUseID'],
    event: ['event_id','eventId','event_uuid','eventUuid','uuid'],
    invocation: ['request_id','requestId','provider_request_id','providerRequestId'],
  };
  const PERMISSION_CONTAINERS = ['identity','owner','attribution','metadata','context','origin','execution','ownership','actor','source_identity','sourceIdentity','execution_context','executionContext'];
  const PERMISSION_FLAGS = ['invalid_attribution','invalidAttribution','isReplay','is_replay','replay','isSidechain','isSideChain','is_sidechain','sidechain','is_background_agent','isBackgroundAgent'];
  function permissionAliases(raw, sessionId, header = false) {
    const aliases = [], seen = new Set(); let refused = false;
    function scan(o, path, depth=0, nested=false) {
      if (!isObject(o) || depth>5 || seen.has(o) || seen.size>=128) {refused=true;return;}
      seen.add(o); const keys=Object.getOwnPropertyNames(o);
      if(keys.length>256 || keys.some(k=>{const d=Object.getOwnPropertyDescriptor(o,k);return d.get||d.set;})){refused=true;return;}
      for(const[group,names]of Object.entries(PERMISSION_GROUPS))for(const k of names)if(Object.hasOwn(o,k)){
        const v=o[k],actualGroup=header&&['session_id','sessionId','sessionID'].includes(k)?'cse':group; if((group==='parent'||group==='task')&&v===null)aliases.push([actualGroup,`${path}.${k}`,null]);
        else if(typeof v!=='string'||!ID.test(v))refused=true;
        else {aliases.push([actualGroup,`${path}.${k}`,v]);if(actualGroup==='cse'&&v!==sessionId)refused=true;if(header&&['parent','task','tool'].includes(group))refused=true;}
      }
      if(Object.hasOwn(o,'user_message_uuids')){
        const qs=o.user_message_uuids;if(!Array.isArray(qs)||!qs.length||qs.length>100||qs.some(v=>!token(v)))refused=true;
        else qs.forEach((v,i)=>aliases.push(['query',`${path}.user_message_uuids.${i}`,v]));
      }
      for(const k of PERMISSION_FLAGS)if(Object.hasOwn(o,k)&&o[k]!==false)refused=true;
      for(const k of ['host','remote_host','remoteHost','execution_host','executionHost','source_host','sourceHost','origin_host','originHost'])if(Object.hasOwn(o,k)&&![null,'','local'].includes(o[k]))refused=true;
      if(Object.hasOwn(o,'hostname')&&o.hostname!=='claude.ai')refused=true;
      for(const k of ['executionSource','execution_source','execution_mode','executionMode','source_kind','sourceKind','origin_source','originSource'])if(Object.hasOwn(o,k)&&!['local','browser', 'cowork-native-child-permission-metadata'].includes(o[k]))refused=true;
      if(o!==raw&&Object.hasOwn(o,'source')&&!['local','browser'].includes(o.source))refused=true;
      // Account metadata is neither an owner join nor a served field. Contradictory
      // native aliases are refused without exporting any of their values.
      for(const names of [['sent_by_account_id','account_id','accountId','account_uuid','accountUuid'],['org_id','orgId','org_uuid','orgUuid','organization_id','organizationId']]){const accounts=names.filter(k=>Object.hasOwn(o,k)&&o[k]!=null);if(accounts.some(k=>!token(o[k]))||new Set(accounts.map(k=>o[k])).size>1)refused=true;}
      // A stated build is a fact of the worker-build grammar (code-watch-signals.js COWORK_WORKER_BUILD), never a list.
      for(const k of ['claude_code_version','claudeCodeVersion','sdk_version','sdkVersion'])if(Object.hasOwn(o,k)&&(typeof o[k]!=='string'||!WORKER_BUILD.test(o[k])))refused=true;
      for(const k of ['spawn_depth','spawnDepth'])if(Object.hasOwn(o,k)&&(!Number.isSafeInteger(o[k])||o[k]!==1))refused=true;
      for(const k of ['is_backgrounded','isBackgrounded','run_in_background','runInBackground'])if(Object.hasOwn(o,k)&&typeof o[k]!=='boolean')refused=true;
      for(const k of ['subagent_type','subagentType','agent_type','agentType'])if(Object.hasOwn(o,k)&&o[k]!=='general-purpose')refused=true;
      for(const k of keys)if(PERMISSION_CONTAINERS.includes(k)||nested&&isObject(o[k]))scan(o[k],`${path}.${PERMISSION_CONTAINERS.includes(k)?k:'nested'}`,depth+1,true);
    }
    try {
      scan(raw,'event');
      if(!header&&isObject(raw.payload)){
        scan(raw.payload,'payload');
        const p=raw.payload;
        if(isObject(p.message)){scan(p.message,'message');if(Array.isArray(p.message.content))for(let i=0;i<p.message.content.length;i++)if(isObject(p.message.content[i]))scan(p.message.content[i],`block.${i}`);}
        if(isObject(p.request))scan(p.request,'request');
        if(isObject(p.response)){scan(p.response,'response');if(isObject(p.response.response))scan(p.response.response,'response.value');}
      }
    }catch(_){refused=true;}
    if(aliases.length>256)refused=true;
    return {aliases:refused?[]:aliases,refused};
  }
  function permissionRefusal(raw) {
    const own=(o,k)=>Object.getOwnPropertyDescriptor(o||{},k)?.value;
    const id=own(raw,'event_id'),sequence=own(raw,'sequence_num'),at=own(raw,'created_at'),source=own(raw,'source');
    return { ...(token(id)?{event_id:id}:{}),...(['string','number'].includes(typeof sequence)&&/^\d{1,20}$/.test(String(sequence))?{sequence_num:String(sequence)}:{}),
      ...(typeof at==='string'&&at.length<=40&&Number.isFinite(Date.parse(at))?{created_at:at}:{}),...(['client','worker'].includes(source)?{source}:{}),
      cowork_native_child_permission_identity:{version:1,refused:true,aliases:[]} };
  }
  function projectChildPermissionEvent(raw, sessionId) {
    try {
      const proof=permissionAliases(raw,sessionId),p=raw?.payload;
      if(proof.refused||!isObject(p)||!token(raw.event_id)||p.uuid!==raw.event_id||!/^\d{1,20}$/.test(String(raw.sequence_num??''))
        ||!['client','worker'].includes(raw.source)||typeof raw.created_at!=='string'||raw.created_at.length>40||!Number.isFinite(Date.parse(raw.created_at)))return permissionRefusal(raw);
      if(!['user','assistant','system','control_request','control_response','result'].includes(p.type))return permissionRefusal(raw);
      const out={type:p.type,uuid:p.uuid};
      for(const k of ['session_id','parent_tool_use_id','user_message_uuid','request_id'])if(Object.hasOwn(p,k)){
        if(k==='parent_tool_use_id'&&p[k]===null)out[k]=null;else if(token(p[k]))out[k]=p[k];else return permissionRefusal(raw);
      }
      if(Object.hasOwn(p,'user_message_uuids'))out.user_message_uuids=p.user_message_uuids.slice();
      if(Object.hasOwn(p,'shouldQuery')){if(typeof p.shouldQuery!=='boolean')return permissionRefusal(raw);out.shouldQuery=p.shouldQuery;}
      let userKind;
      if(p.type==='system'){
        if(!['init','task_started','task_updated','task_notification'].includes(p.subtype))return null;
        out.subtype=p.subtype;for(const k of ['task_id','tool_use_id','task_type','status'])if(Object.hasOwn(p,k)){if(!token(p[k]))return permissionRefusal(raw);out[k]=p[k];}
        if(Object.hasOwn(p,'is_backgrounded'))out.is_backgrounded=p.is_backgrounded;
      }
      if(p.type==='assistant'||p.type==='user'){
        const blocks=Array.isArray(p.message?.content)?p.message.content:[];if(blocks.length>100)return permissionRefusal(raw);
        out.message={content:[]};
        for(const b of blocks){
          if(b?.type==='tool_use'){if(!token(b.id)||!token(b.name))return permissionRefusal(raw);out.message.content.push({type:'tool_use',id:b.id,name:b.name});}
          else if(b?.type==='tool_result'){if(!token(b.tool_use_id)||Object.hasOwn(b,'is_error')&&typeof b.is_error!=='boolean')return permissionRefusal(raw);out.message.content.push({type:'tool_result',tool_use_id:b.tool_use_id,...(Object.hasOwn(b,'is_error')?{is_error:b.is_error}:{})});}
        }
        if(p.type==='user')userKind=raw.source==='client'?'root-user':out.message.content.some(b=>b.type==='tool_result')?'tool-result-user':'initial-child-user';
      }
      if(p.type==='control_request'){
        if(!isObject(p.request)||!token(p.request.subtype)||!token(p.request_id))return permissionRefusal(raw);
        out.request={subtype:p.request.subtype};
        if(p.request.subtype==='can_use_tool'){
          if(!token(p.request.tool_name)||!token(p.request.tool_use_id))return permissionRefusal(raw);
          out.request.tool_name=p.request.tool_name;out.request.tool_use_id=p.request.tool_use_id;
          if(Object.hasOwn(p.request,'requires_user_interaction')){if(typeof p.request.requires_user_interaction!=='boolean')return permissionRefusal(raw);out.request.requires_user_interaction=p.request.requires_user_interaction;}
        }
      }
      if(p.type==='control_response'){
        if(!isObject(p.response)||!token(p.response.subtype)||!token(p.response.request_id))return permissionRefusal(raw);
        out.response={subtype:p.response.subtype,request_id:p.response.request_id};const r=p.response.response;
        if(isObject(r)&&['allow','deny'].includes(r.behavior)){
          if(!token(r.toolUseID)||!token(r.tool_name))return permissionRefusal(raw);
          out.response.response={behavior:r.behavior,toolUseID:r.toolUseID,tool_name:r.tool_name};
        }
      }
      if(p.type==='result')for(const k of ['subtype','terminal_reason','stop_reason'])if(Object.hasOwn(p,k)){if(!token(p[k]))return permissionRefusal(raw);out[k]=p[k];}
      return {event_id:raw.event_id,sequence_num:String(raw.sequence_num),created_at:raw.created_at,source:raw.source,payload:out,
        cowork_native_child_permission_identity:{version:1,aliases:proof.aliases,...(userKind?{user_kind:userKind}:{})}};
    }catch(_){return permissionRefusal(raw);}
  }
  function projectChildPermissionEvents(events,{sessionId}={}) {
    if(!SESSION.test(sessionId||'')||!Array.isArray(events)||events.length>MAX_EVENTS)return [{cowork_native_child_permission_identity:{version:1,refused:true,aliases:[]}}];
    return events.map(e=>projectChildPermissionEvent(e,sessionId)).filter(Boolean);
  }
  function cleanChildPermissionEvents(events,{sessionId}={}) {
    if(!SESSION.test(sessionId||'')||!Array.isArray(events)||events.length>MAX_EVENTS)return null;
    const out=[];
    for(const e of events){
      const identity=e?.cowork_native_child_permission_identity;
      if(!isObject(identity)||identity.version!==1||Object.keys(identity).some(k=>!['version','aliases','refused','user_kind'].includes(k))||!Array.isArray(identity.aliases)||identity.aliases.length>256
        ||identity.aliases.some(a=>!Array.isArray(a)||a.length!==3||!Object.hasOwn(PERMISSION_GROUPS,a[0])||typeof a[1]!=='string'||a[1].length>300||!((['parent','task'].includes(a[0])&&a[2]===null)||token(a[2]))))return null;
      if(identity.refused===true){out.push(permissionRefusal(e));continue;}
      const projected=projectChildPermissionEvent(e,sessionId);if(!projected||projected.cowork_native_child_permission_identity.refused)return null;
      if(projected.cowork_native_child_permission_identity.aliases.some(a=>!identity.aliases.some(b=>a[0]===b[0]&&a[1]===b[1]&&a[2]===b[2])))return null;
      if(identity.user_kind!==projected.cowork_native_child_permission_identity.user_kind)return null;
      projected.cowork_native_child_permission_identity={version:1,aliases:identity.aliases.map(a=>a.slice()),...(identity.user_kind?{user_kind:identity.user_kind}:{})};out.push(projected);
    }
    return out;
  }
  function normalizeChildPermissionPacket(packet,{requireTab=false}={}) {
    try {
      if(!isObject(packet)||Object.getOwnPropertyNames(packet).some(k=>{const d=Object.getOwnPropertyDescriptor(packet,k);return d.get||d.set;}))return null;
      const sid=packet.session_id;
      if(!isObject(packet)||packet.provider!=='claude'||!SESSION.test(sid||'')||pageSessionId(packet.url)!==sid||typeof packet.history!=='boolean'
        ||typeof packet.metadata_consent!=='boolean'||!TITLE_EPOCH.test(packet.metadata_source_epoch||'')||typeof packet.source_available!=='boolean'
        ||requireTab&&(!Number.isInteger(packet.tab_id)||packet.tab_id<=0))return null;
      const u=new URL(packet.url);if(u.username||u.password||u.search||u.hash||u.pathname.replace(/\/$/,'')!==`/cowork/${sid}`)return null;
      const header={...packet};for(const k of ['events','response_witness','owner_aliases'])delete header[k];
      const proof=permissionAliases(header,sid,true),events=cleanChildPermissionEvents(packet.events,{sessionId:sid}),endpoint=eventEndpoint(packet.event_source),witness=cleanResponseWitness(packet.response_witness);
      const refused=packet.source_refused===true||proof.refused||!events||events.some(e=>e.cowork_native_child_permission_identity.refused)
        ||packet.source_available&&(!endpoint||endpoint.provisional||endpoint.session_id!==sid||endpoint.history!==packet.history||!witness||witness.invalid_queries||witness.through_sequence===null||events.some(e=>BigInt(e.sequence_num)>BigInt(witness.through_sequence)));
      const owner=[...new Map([...(Array.isArray(packet.owner_aliases)?packet.owner_aliases:[]),...proof.aliases].map(a=>[JSON.stringify(a),a])).values()];
      if(owner.length>256)return null;
      if(owner.some(a=>!Array.isArray(a)||a.length!==3||!Object.hasOwn(PERMISSION_GROUPS,a[0])||typeof a[1]!=='string'||a[1].length>300||!((['parent','task'].includes(a[0])&&a[2]===null)||token(a[2]))))return null;
      return {source_kind:'cowork-native-child-permission-metadata',provider:'claude',session_id:sid,url:`https://claude.ai/cowork/${sid}`,
        ...(Number.isInteger(packet.tab_id)&&packet.tab_id>0?{tab_id:packet.tab_id}:{}),history:packet.history,
        ...(cleanEndpoint(packet.event_source)?{event_source:cleanEndpoint(packet.event_source)}:{}),...(witness?{response_witness:witness}:{}),
        metadata_consent:packet.metadata_consent,metadata_source_epoch:packet.metadata_source_epoch,source_available:packet.metadata_consent&&packet.source_available&&!refused,
        ...(refused?{source_refused:true}:{}),events:events||[],owner_aliases:owner.map(a=>a.slice())};
    }catch(_){return null;}
  }

  // The worker quota's root query (account_limits), by the one rule the page's quota witness (queryLimitResponseWitness
  // below), the server's projector and store (lib/browser_cowork_native_query_limits.js, lib/browser_cowork_query_limits_store.js)
  // and the recording contract the checkpoint plan reads (lib/browser_cowork_quota_capture_contract.js) all apply. A root
  // query is a client user row that asks the worker (shouldQuery not false) under no parent tool. It is session `sessionId`'s
  // own when it names that session, as a /cowork page's own send does (session_id and parent_tool_use_id null: the
  // 2026-09-30 natural history, the 2026-11-03 sends of the alias session). Read from that session's own
  // /v1/code/sessions/<cse>/events through a /chat page's binding (`bound`: merged transport), a query that names no session
  // at all and states no other owner is the session's own too: a /chat page's PerformAction send states neither session_id
  // nor parent_tool_use_id (first retained 2026-11-04T16:59:49Z in the alias session's own events, and every query of bound
  // chat B since its first on 2026-11-06). The window's SDK init and root terminal name their worker session and the query
  // either way. Read without a binding, a query naming no session is no session's own.
  function queryLimitRoot(e, { bound = false } = {}) {
    const p = isObject(e?.payload) ? e.payload : null;
    return e?.source === 'client' && !!p && p.type === 'user' && p.shouldQuery !== false
      && (p.parent_tool_use_id === null || bound === true && !Object.hasOwn(p, 'parent_tool_use_id'));
  }
  // '' when `e` is session `sessionId`'s own root query (queryLimitRoot), else why not. A query naming no session is checked
  // for any other owner it states (projectCoworkProgressRootIdentity, against a stand-in session: a sessionId, conversation_id
  // or identity naming another session refuses), and refused when that check is not loaded here.
  function queryLimitRootOwnerProblem(e, { sessionId, bound = false } = {}) {
    const p = isObject(e?.payload) ? e.payload : null;
    if (e?.source !== 'client' || !p || p.type !== 'user' || p.shouldQuery === false) return 'not a query (a client user row asking the worker)';
    if (Object.hasOwn(p, 'parent_tool_use_id') && p.parent_tool_use_id !== null) return 'not a root query (it states a parent tool)';
    if (Object.hasOwn(p, 'session_id') && p.session_id !== sessionId) return 'the query names another session';
    if (bound !== true && !Object.hasOwn(p, 'session_id'))
      return 'the query names no session, and only a read through a /chat page\'s binding to the session makes it the session\'s own';
    if (!queryLimitRoot(e, { bound })) return 'the query states no parent_tool_use_id (a /cowork page\'s own send states it null)';
    if (Object.hasOwn(p, 'session_id')) return '';
    const agentSignals = typeof module === 'object' && module.exports ? require('./code-watch-signals') : root.__orchestraCodeWatchSignals;
    let identity;
    try {
      identity = Object.hasOwn(e, 'cowork_native_progress_root_identity') ? e.cowork_native_progress_root_identity
        : typeof agentSignals?.projectCoworkProgressRootIdentity === 'function' ? agentSignals.projectCoworkProgressRootIdentity(e) : { refused: true };
    } catch (_) { identity = { refused: true }; }
    return identity?.refused === true ? 'the query names no session but states another owner' : '';
  }

  // Quota metadata stays beside ordinary Cowork events. These helpers project
  // native structural data only; a normalized packet never grants a source lease.
  const QUERY_LIMIT_KIND='cowork-native-query-limit-metadata';
  const QUERY_LIMIT_TYPES=new Set(['user','assistant','system','control_request','control_response','result','rate_limit_event','env_manager_log','active_goal','autocompact_state','prompt_suggestion']);
  const QUERY_LIMIT_SYSTEM=new Set(['init','turn_handoff_available','status','task_started','task_updated','task_progress','task_notification','hook_started','hook_response','background_tasks_changed']);
  const QUERY_LIMIT_OWNER_KEYS=new Set([...Object.values(PERMISSION_GROUPS).flat(),
    // Exact recognized marker namespace of the separately qualified pure leaf.
    ...["agentID", "agentId", "agentIds", "agentUUID", "agentUuid", "agent_id", "agent_ids", "agent_uuid", "cascadeId", "cascade_id", "childID", "childId", "childIds", "childUUID", "childUuid", "child_id", "child_ids", "child_uuid", "claudeCodeVersion", "claude_code_version", "conversationID", "conversationId", "conversationIds", "conversationUUID", "conversationUuid", "conversation_id", "conversation_ids", "conversation_uuid", "cseID", "cseId", "cseIds", "cse_id", "cse_ids", "currentQueryId", "current_query_id", "eventID", "eventId", "eventUUID", "eventUuid", "event_id", "event_uuid", "executionHost", "executionMode", "executionSource", "execution_host", "execution_mode", "execution_source", "frontendSessionID", "frontendSessionId", "frontendSessionIds", "frontend_session_id", "frontend_session_ids", "host", "hostname", "invalidAttribution", "invalid_attribution", "isBackgroundAgent", "isControl", "isReplay", "isSideChain", "isSidechain", "is_background_agent", "is_replay", "is_sidechain", "metadataConsent", "metadataEnabled", "metadata_consent", "metadata_enabled", "nativeAgentID", "nativeAgentId", "nativeChildID", "nativeChildId", "nativeQueryID", "nativeQueryId", "nativeQueryIds", "nativeQueryUUID", "nativeQueryUuid", "nativeSDKSessionId", "nativeSdkSessionID", "nativeSdkSessionId", "nativeSessionID", "nativeSessionId", "nativeSessionIds", "nativeTaskID", "nativeTaskId", "nativeToolID", "nativeToolId", "nativeToolUseID", "nativeToolUseId", "native_agent_id", "native_child_id", "native_query_id", "native_query_ids", "native_query_uuid", "native_sdk_session_id", "native_sdk_session_ids", "native_session_id", "native_session_ids", "native_task_id", "native_tool_id", "native_tool_use_id", "native_turn_id", "originHost", "originSource", "origin_host", "origin_source", "parentConversationID", "parentConversationId", "parentID", "parentId", "parentQueryId", "parentSessionID", "parentSessionId", "parentTaskId", "parentToolId", "parentToolUseID", "parentToolUseId", "parent_conversation_id", "parent_id", "parent_query_id", "parent_session_id", "parent_task_id", "parent_tool_id", "parent_tool_use_id", "provider", "providerKind", "providerRequestId", "provider_kind", "provider_request_id", "queryID", "queryId", "queryIds", "queryUUID", "queryUuid", "query_id", "query_ids", "query_uuid", "remoteHost", "remoteHostID", "remote_host", "replay", "requestId", "request_id", "sdkSessionID", "sdkSessionId", "sdkSessionIds", "sdkVersion", "sdk_session_id", "sdk_session_ids", "sdk_version", "sessionID", "sessionId", "sessionIds", "sessionUUID", "session_id", "session_ids", "shouldQuery", "sidechain", "source", "sourceAvailable", "sourceEpoch", "sourceHost", "sourceKind", "sourceRefused", "source_available", "source_epoch", "source_host", "source_kind", "source_refused", "subagentID", "subagentId", "subagentIds", "subagentUUID", "subagentUuid", "subagent_id", "subagent_ids", "subagent_uuid", "surface", "taskID", "taskId", "taskIds", "taskToolUseId", "task_id", "task_ids", "task_tool_use_id", "toolId", "toolUseID", "toolUseId", "tool_id", "tool_use_id", "userMessageUUID", "userMessageUUIDs", "userMessageUuid", "userMessageUuids", "user_message_uuid", "user_message_uuids", "uuid", "workerSessionID", "workerSessionId", "worker_session_id", "worker_session_ids"],

    'cseID','sdkSessionID','nativeSdkSessionID','nativeSDKSessionID','eventID','eventUUID','taskID','queryID','queryUUID','userMessageUUID',
    'currentQueryId','parentQueryId','nativeQueryUUID','native_query_uuid','nativeQueryUuid','parentSessionId','parent_session_id','parentConversationId','parent_conversation_id',
    'source_epoch','sourceEpoch','executionSource','execution_source','execution_mode','executionMode','source_kind','sourceKind','origin_source','originSource','source',
    'host','hostname','remote_host','remoteHost','source_host','sourceHost','execution_host','executionHost','origin_host','originHost',
    'provider','provider_kind','providerKind','surface','frontend','claude_code_version','claudeCodeVersion','sdk_version','sdkVersion',
    ...PERMISSION_FLAGS,'isControl','source_available','sourceAvailable','source_refused','sourceRefused','metadata_consent','metadataConsent','metadata_enabled','metadataEnabled',
    'user_message_uuids','userMessageUuids','userMessageUUIDs','frontend_session_ids','frontendSessionIds','conversation_ids','conversationIds','native_session_ids','nativeSessionIds','cse_ids','cseIds',
    'query_ids','queryIds','native_query_ids','nativeQueryIds','session_ids','sessionIds','sdk_session_ids','sdkSessionIds','worker_session_ids','native_sdk_session_ids','agent_ids','agentIds','subagent_ids','subagentIds','child_ids','childIds','task_ids','taskIds']);
  const qData=(v,k)=>{const d=Object.getOwnPropertyDescriptor(v||{},k);if(d&&!Object.hasOwn(d,'value'))throw Error('accessor');return d?.value;};
  function qObject(v){return isObject(v)&&[Object.prototype,null].includes(Object.getPrototypeOf(v));}
  function qDate(v){return typeof v==='string'&&v.length<=40&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(v)&&Number.isFinite(Date.parse(v));}
  function qOwners(input,skip=[],envelope=false,todoSelectors=null){
    const atoms=new Map(),seen=new Set();let count=0;
    function walk(v,depth=0,first=false){
      if(++count>10000||depth>16||!v||typeof v!=='object'||seen.has(v)||![Object.prototype,Array.prototype,null].includes(Object.getPrototypeOf(v)))throw Error('owner-bound');
      seen.add(v);const keys=Object.getOwnPropertyNames(v);if(keys.length>1024||Object.getOwnPropertySymbols(v).length)throw Error('keys');
      for(const k of keys){if(k==='length'&&Array.isArray(v))continue;const x=qData(v,k);if((first&&skip.includes(k))||(k==='taskId'&&todoSelectors?.has(v)))continue;
        if(QUERY_LIMIT_OWNER_KEYS.has(k)&&!(first&&envelope&&k==='source')){
          let clean;if(x===null||typeof x==='boolean')clean=x;
          else if(typeof x==='string'&&token(x))clean=x;
          else if(Array.isArray(x)&&x.length<=100&&x.length&&x.every(z=>token(z)))clean=x.slice();else throw Error('owner-value');
          const atom={[k]:clean};atoms.set(JSON.stringify(atom),atom);
        }
        if(["account_id", "accountId", "account_uuid", "accountUuid", "org_id", "orgId", "org_uuid", "orgUuid", "organization_id", "organizationId"].includes(k)&&x!=null)throw Error('account-owner');
        if(x&&typeof x==='object'&&(!QUERY_LIMIT_OWNER_KEYS.has(k)||!Array.isArray(x)))walk(x,depth+1);
      }seen.delete(v);
    }
    walk(input,0,true);return atoms.size?{owner:{frames:[...atoms].sort(([a],[b])=>a<b?-1:a>b?1:0).map(([,v])=>v)}}:{};
  }
  function qRefusal(raw){let id,n,at,source;try{id=qData(raw,'event_id');n=qData(raw,'sequence_num');at=qData(raw,'created_at');source=qData(raw,'source');}catch(_){}
    return {...(token(id)?{event_id:id,payload:{type:'unsupported',uuid:id}}:{}),...(/^\d{1,20}$/.test(String(n??''))?{sequence_num:String(n)}:{}),
      ...(qDate(at)?{created_at:at}:{}),...(['client','worker'].includes(source)?{source}:{}),cowork_native_query_limit_identity:{version:1,refused:true}};
  }
  function qSnapshot(value,budget={objects:0,chars:0},depth=0,active=new Set()) {
    if(depth>32||++budget.objects>50000)throw Error('snapshot-bound');
    if(value&&typeof value==='object'){
      if(active.has(value)||![Object.prototype,Array.prototype,null].includes(Object.getPrototypeOf(value))||Object.getOwnPropertySymbols(value).length)throw Error('data');
      active.add(value);const keys=Object.keys(value);if(keys.length>1024||Object.getOwnPropertyNames(value).length!==keys.length+(Array.isArray(value)?1:0))throw Error('keys');
      const read=k=>{const d=Object.getOwnPropertyDescriptor(value,k);if(!d||!Object.hasOwn(d,'value'))throw Error('accessor');return qSnapshot(d.value,budget,depth+1,active);};
      const out=Array.isArray(value)?keys.map(read):Object.fromEntries(keys.map(k=>[k,read(k)]));if(Array.isArray(value)&&keys.length!==value.length)throw Error('array');active.delete(value);return out;
    }
    if(typeof value==='string'&&(budget.chars+=value.length)>2*1024*1024)throw Error('chars');
    if(value!==null&&!['string','number','boolean'].includes(typeof value)||typeof value==='number'&&!Number.isFinite(value))throw Error('value');return value;
  }
  const qStable=v=>Array.isArray(v)?v.map(qStable):qObject(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,qStable(qData(v,k))])):v;
  // A tool-result row's own permission statement for its tool results (tool_result_meta: absent in every retained read through
  // 2026-09-30, first retained 2026-11-03T23:02:50Z, on every tool result since): one { id, permission_decision: { decision,
  // source, reason_type? } } per tool result of the same row, each id that result's tool_use_id. Its `source` is the settings
  // layer that decided the permission (config, user_temporary, ...), never an owner or a host, so exactly this shape is not read
  // for owner statements (until 2026-11-16 its source refused every tool turn's quota cohort). Any other shape still is.
  function qToolResultMeta(p){try{
    const meta=qData(p,'tool_result_meta'),content=qData(qData(p,'message'),'content');
    if(qData(p,'type')!=='user'||!Array.isArray(meta)||!meta.length||meta.length>100||!Array.isArray(content))return false;
    const ids=new Set(content.filter(b=>qObject(b)&&qData(b,'type')==='tool_result').map(b=>token(qData(b,'tool_use_id'))).filter(Boolean)),seen=new Set();
    return meta.every(entry=>{
      if(!qObject(entry)||Object.keys(entry).sort().join(',')!=='id,permission_decision')return false;
      const tool=qData(entry,'id'),decision=qData(entry,'permission_decision');
      if(!token(tool)||!ids.has(tool)||seen.has(tool)||!qObject(decision))return false;seen.add(tool);
      const keys=Object.keys(decision);
      return keys.includes('decision')&&keys.includes('source')&&keys.every(k=>['decision','source','reason_type'].includes(k)&&!!token(qData(decision,k)));
    });
  }catch(_){return false;}}
  // The native To-do item's decimal taskId is tool data, not a child identity. Keep every
  // other taskId in the owner walk. A complete root query must tie a prior TaskCreate result,
  // a matching TaskUpdate call and wire input, and that call's successful single result.
  function qTodoSelectors(records, sessionId) {
    const selectors = new Set();
    if (!records.some(row => row?.payload?.type === 'assistant' && Array.isArray(row.payload.message?.content)
      && row.payload.message.content.some(block => block?.type === 'tool_use' && block.name === 'TaskUpdate'))) return selectors;
    if (!records.every(row => /^\d{1,20}$/.test(String(row?.sequence_num ?? '')))) return selectors;
    const ordered = records.toSorted((a, b) => {
      const left = BigInt(a.sequence_num), right = BigInt(b.sequence_num);
      return left < right ? -1 : left > right ? 1 : 0;
    });
    const scopes = [];
    for (let i = 0; i < ordered.length; i++) {
      if (queryLimitRoot(ordered[i], { bound: true })) scopes.push(i);
    }
    scopes.push(ordered.length);
    const itemId = v => typeof v === 'string' && /^[1-9][0-9]{0,8}$/.test(v);
    const status = v => ['pending', 'in_progress', 'completed'].includes(v);
    const exactKeys = (v, keys) => qObject(v) && Object.keys(v).sort().join(',') === keys;
    for (let i = 1; i < scopes.length; i++) {
      const rows = ordered.slice(scopes[i - 1], scopes[i]);
      const opening = rows[0];
      const query = opening.event_id;
      if (!token(query) || queryLimitRootOwnerProblem(opening, { sessionId, bound: true })
        || !rows.every((row, index) => /^\d{1,20}$/.test(String(row?.sequence_num ?? ''))
          && BigInt(row.sequence_num) === BigInt(opening.sequence_num) + BigInt(index)
          && qDate(row.created_at) && qObject(row.payload) && token(row.event_id) && row.event_id === row.payload.uuid)) continue;

      const inits = rows.filter(row => row.source === 'worker' && row.payload.type === 'system' && row.payload.subtype === 'init');
      const terminals = rows.filter(row => row.source === 'worker' && row.payload.type === 'result' && !row.payload.parent_tool_use_id);
      if (inits.length !== 1 || terminals.length !== 1) continue;
      const init = inits[0].payload, terminal = terminals[0].payload, sdk = init.session_id;
      if (!token(sdk) || SESSION.test(sdk) || !Array.isArray(init.user_message_uuids)
        || init.user_message_uuids.length !== 1 || init.user_message_uuids[0] !== query
        || terminal.session_id !== sdk || terminal.user_message_uuid !== query) continue;

      // Count even unowned or malformed occurrences of a tool ID. They cannot be the witness
      // for a root tool, and a repeated ID never qualifies another occurrence.
      const calls = new Map(), results = new Map();
      const firstTool = rows.indexOf(inits[0]), lastTool = rows.indexOf(terminals[0]);
      for (const [index, row] of rows.entries()) {
        const payload = row.payload, content = payload.message?.content;
        if (!Array.isArray(content)) continue;
        for (const block of content) {
          const call = block?.type === 'tool_use';
          const id = call ? block.id : block?.type === 'tool_result' ? block.tool_use_id : null;
          if (!token(id)) continue;
          const registry = call ? calls : results;
          const own = row.source === 'worker' && payload.session_id === sdk && payload.parent_tool_use_id === null
            && index > firstTool && index < lastTool && (call ? payload.type === 'assistant'
              : payload.type === 'user' && content.length === 1 && (block.is_error === undefined || block.is_error === false));
          registry.set(id, own && !registry.has(id) ? { payload, block, index } : null);
        }
      }

      const created = new Map(), updates = [];
      for (const [id, result] of results) {
        const call = calls.get(id);
        if (!call || !result || call.index >= result.index) continue;
        const input = call.block.input, wire = qData(call.payload.wire_tool_inputs, id), output = result.payload.tool_use_result;
        if (!qObject(input) || !qObject(wire) || !qObject(output)) continue;
        if (call.block.name === 'TaskCreate' && exactKeys(input, 'activeForm,description,subject')
          && exactKeys(wire, 'activeForm,description,subject') && typeof input.activeForm === 'string'
          && wire.activeForm === input.activeForm && wire.description === input.description && wire.subject === input.subject
          && exactKeys(output, 'task') && exactKeys(output.task, 'description,id,subject')
          && itemId(output.task.id) && typeof input.subject === 'string' && typeof input.description === 'string'
          && input.subject === output.task.subject && input.description === output.task.description) {
          created.set(output.task.id, created.has(output.task.id) ? null : result.index);
        } else if (call.block.name === 'TaskUpdate') {
          updates.push({ callIndex: call.index, input, wire, output });
        }
      }
      for (const { callIndex, input, wire, output } of updates) {
        if (!exactKeys(input, 'status,taskId') || !exactKeys(wire, 'status,taskId')
          || !itemId(input.taskId) || !status(input.status) || wire.taskId !== input.taskId || wire.status !== input.status
          || !exactKeys(output, 'statusChange,success,taskId,updatedFields') || output.success !== true || output.taskId !== input.taskId
          || !Array.isArray(output.updatedFields) || output.updatedFields.length !== 1 || output.updatedFields[0] !== 'status'
          || !exactKeys(output.statusChange, 'from,to') || !status(output.statusChange.from) || output.statusChange.to !== input.status) continue;
        const createIndex = created.get(input.taskId);
        if (Number.isInteger(createIndex) && createIndex < callIndex) {
          selectors.add(input);
          selectors.add(wire);
          selectors.add(output);
        }
      }
    }
    return selectors;
  }
  function qRecord(raw, todoSelectors = null){try{
    if (todoSelectors === null) raw = qSnapshot(raw);
    if(!qObject(raw)||!qObject(qData(raw,'payload')))return qRefusal(raw);
    const p=qData(raw,'payload'),type=qData(p,'type'),id=qData(raw,'event_id'),n=qData(raw,'sequence_num'),at=qData(raw,'created_at'),source=qData(raw,'source');
    if(!QUERY_LIMIT_TYPES.has(type)||!token(id)||qData(p,'uuid')!==id||!/^\d{1,20}$/.test(String(n??''))||!qDate(at)||!['client','worker'].includes(source))return qRefusal(raw);
    const skip=['message','tool_use_result','wire_tool_inputs','rate_limit_info',...(type==='system'&&qData(p,'subtype')==='init'?['plugins','mcp_servers','startup_timing']:[]),...(['env_manager_log','active_goal','autocompact_state'].includes(type)?['data','value']:[]),...(qToolResultMeta(p)?['tool_result_meta']:[])];
    const out={type,uuid:id};
    if(Object.hasOwn(p,'client_platform')){if(!['desktop_app','web_claude_ai'].includes(qData(p,'client_platform')))throw Error('platform');out.client_platform=qData(p,'client_platform');}
    for(const k of ['session_id','parent_tool_use_id','user_message_uuid','request_id','task_id','tool_use_id','task_type','subtype','terminal_reason','stop_reason'])if(Object.hasOwn(p,k)){const v=qData(p,k);if(v===null&&['parent_tool_use_id','user_message_uuid','stop_reason'].includes(k))out[k]=v;else if(token(v))out[k]=v;else throw Error('atom');}
    for(const k of ['shouldQuery','is_backgrounded','is_error'])if(Object.hasOwn(p,k)){const v=qData(p,k);if(typeof v!=='boolean')throw Error('boolean');out[k]=v;}
    if(Object.hasOwn(p,'timestamp')){if(!qDate(qData(p,'timestamp')))throw Error('timestamp');out.timestamp=qData(p,'timestamp');}
    if(Object.hasOwn(p,'user_message_uuids')){const qs=qData(p,'user_message_uuids');if(!Array.isArray(qs)||!qs.length||qs.length>100||qs.some(v=>!token(v)))throw Error('queries');out.user_message_uuids=qs.slice();}
    if(type==='system'){
      if(!QUERY_LIMIT_SYSTEM.has(out.subtype))throw Error('system-type');
      // The init's build is a recorded fact of the worker-build grammar, never a list (2026-11-06; until Chat Watch 0.9.35
      // only the quota table's builds passed): the server's record checks decide the report and state why one is unset.
      if(out.subtype==='init'){if(!WORKER_BUILD.test(qData(p,'claude_code_version')||'')||qData(p,'apiKeySource')!=='none')throw Error('SDK');out.claude_code_version=qData(p,'claude_code_version');out.apiKeySource='none';for(const k of ['bedrock','vertex','api_key','apiKey'])if(Object.hasOwn(p,k)){const v=qData(p,k);if(typeof v!=='boolean')throw Error('provider');out[k]=v;}}
      for(const k of ['spawn_depth','worker_epoch','v'])if(Object.hasOwn(p,k)){const v=qData(p,k);if(!Number.isSafeInteger(v)||v<0)throw Error('integer');out[k]=v;}
      for(const k of ['no_query_first','staged_files'])if(Object.hasOwn(p,k)){const v=qData(p,k);if(typeof v!=='boolean')throw Error('boolean');out[k]=v;}
    }
    if(type==='assistant'||type==='user'){
      const message=qData(p,'message');if(!qObject(message))throw Error('message');const content=qData(message,'content'),blocks=[];
      if(typeof content==='string')blocks.push({type:'text'});
      else if(Array.isArray(content)&&content.length<=100){for(const b of content){if(!qObject(b))throw Error('block');const kind=qData(b,'type');
        if(kind==='tool_use'){if(!token(qData(b,'id'))||!token(qData(b,'name')))throw Error('tool');const input=qData(b,'input');if(!qObject(input))throw Error('input');
          if(qData(b,'name')==='Agent'&&qObject(qData(p,'wire_tool_inputs'))&&Object.hasOwn(qData(p,'wire_tool_inputs'),qData(b,'id'))&&JSON.stringify(qStable(input))!==JSON.stringify(qStable(qData(qData(p,'wire_tool_inputs'),qData(b,'id')))))throw Error('wire-conflict');
          if(qData(b,'name')==='Agent'&&['resume','resumeId','resume_id','agentId','agent_id','childId','child_id'].some(k=>Object.hasOwn(input,k)))throw Error('resumed');
          blocks.push({type:kind,id:qData(b,'id'),name:qData(b,'name'),input:{...qOwners(input,['prompt','description','command','content','text'],false,todoSelectors)},...qOwners(b,['input','content','text','thinking'])});}
        else if(kind==='tool_result'){
          if(!token(qData(b,'tool_use_id')))throw Error('result');
          const error = qData(b,'is_error');
          if (Object.hasOwn(b,'is_error') && typeof error !== 'boolean') throw Error('result-error');
          blocks.push({type:kind,tool_use_id:qData(b,'tool_use_id'),...(typeof error==='boolean'?{is_error:error}:{}),...qOwners(b,['content','text'])});
        }
        else if(['text','thinking','redacted_thinking'].includes(kind))blocks.push({type:kind,...qOwners(b,['text','thinking','data','signature'])});else throw Error('block-type');
      }}else throw Error('content');
      out.message={content:blocks,...qOwners(message,['content','usage'])};
      if(Object.hasOwn(p,'tool_use_result')){const r=qData(p,'tool_use_result');
        if(qObject(r))out.tool_use_result={...(Object.hasOwn(r,'agentId')?{agentId:qData(r,'agentId')}:{}),...qOwners(r,['content','prompt','usage','totalTokens','totalDurationMs','totalToolUseCount'],false,todoSelectors)};
        else if(typeof r==='string'){} // observed SDK tool body; structural result block retained
        else if(Array.isArray(r)&&r.length<=100&&r.every(b=>qObject(b)&&qData(b,'type')==='text'&&typeof qData(b,'text')==='string'))out.tool_use_result={...qOwners(r,['text'])};
        else throw Error('result-shape');
      }
      // Do not erase structural conflicts hidden in the native wire-input copy.
      if(qObject(qData(p,'wire_tool_inputs')))out.owner={frames:[...(qOwners(p,['message','tool_use_result','wire_tool_inputs']).owner?.frames||[]),...(qOwners(qData(p,'wire_tool_inputs'),['prompt','description','command','text'],false,todoSelectors).owner?.frames||[])]};
    }
    if(type==='control_request'){
      const r=qData(p,'request');if(!qObject(r)||!token(qData(r,'subtype')))throw Error('request');
      out.request={subtype:qData(r,'subtype'),...qOwners(r,['input','questions','message'])};
      if (qData(r,'tool_name')==='AskUserQuestion') {
        const tool=qData(r,'tool_use_id'), interaction=qData(r,'requires_user_interaction');
        if (!token(tool) || typeof interaction!=='boolean') throw Error('question-request');
        Object.assign(out.request,{tool_name:'AskUserQuestion',tool_use_id:tool,requires_user_interaction:interaction});
      }
    }
    if(type==='control_response'){
      const r=qData(p,'response');if(!qObject(r)||!token(qData(r,'subtype'))||!token(qData(r,'request_id')))throw Error('response');
      out.response={subtype:qData(r,'subtype'),request_id:qData(r,'request_id'),...qOwners(r,['response'])};
      const a=qData(r,'response');
      if(qObject(a)){
        out.response.response={...qOwners(a,['updatedInput','updatedPermissions','questions','content','message'])};
        // Retain only closed question-gate atoms. Question text and answer values belong to the body channel.
        if (qData(a,'tool_name')==='AskUserQuestion') {
          const tool=qData(a,'toolUseID'), behavior=qData(a,'behavior');
          if (!token(tool) || !['allow','deny'].includes(behavior)) throw Error('question-response');
          Object.assign(out.response.response,{tool_name:'AskUserQuestion',toolUseID:tool,behavior});
        }
      }
    }
    if(type==='rate_limit_event'){
      const info=qData(p,'rate_limit_info');if(!qObject(info)||!['allowed','allowed_warning','rejected'].includes(qData(info,'status'))||!qObject(qData(info,'unifiedWindows')))throw Error('quota');
      const value={status:qData(info,'status'),unifiedWindows:{},...qOwners(info,['unifiedWindows'])};
      for(const k of ['resetsAt','overageResetsAt'])if(Object.hasOwn(info,k)){const v=qData(info,k);if(!Number.isSafeInteger(v)||v<=0)throw Error('reset');value[k]=v;}
      if(Object.hasOwn(info,'rateLimitType')){const v=qData(info,'rateLimitType');if(!['five_hour','seven_day','seven_day_opus','seven_day_sonnet','seven_day_overage_included','overage'].includes(v))throw Error('limit-type');value.rateLimitType=v;}
      if(Object.hasOwn(info,'overageStatus')){const v=qData(info,'overageStatus');if(!['allowed','allowed_warning','rejected'].includes(v))throw Error('status');value.overageStatus=v;}
      for(const k of ['isUsingOverage','overageInUse','rateLimitGraceActive'])if(Object.hasOwn(info,k)){const v=qData(info,k);if(typeof v!=='boolean')throw Error('boolean');value[k]=v;}
      if(Object.hasOwn(info,'utilization')){const v=qData(info,'utilization');if(typeof v!=='number'||!Number.isFinite(v)||v<0)throw Error('fraction');value.utilization=v;}
      // The windows by their fields and types. Ranges and units are the server's record checks
      // (lib/cowork_browser_worker_records.js), which state the reason a window is not read. A window this reader does not
      // read keeps only its owner statements; its values never cross.
      const windows=qData(info,'unifiedWindows');for(const k of Object.keys(windows)){const w=qData(windows,k);if(!token(k)||!qObject(w))throw Error('window');
        if(!['five_hour','seven_day','seven_day_overage_included'].includes(k)){const owners=qOwners(w);if(owners.owner)value.unifiedWindows[k]=owners;continue;}
        const u=qData(w,'utilization'),reset=qData(w,'resetsAt');if(typeof u!=='number'||!Number.isFinite(u)||!Number.isSafeInteger(reset))throw Error('window-value');value.unifiedWindows[k]={utilization:u,resetsAt:reset,...qOwners(w)};}
      out.rate_limit_info=value;
    }
    const owners=qOwners(p,skip);if(out.owner)owners.owner={frames:[...new Map([...out.owner.frames,...(owners.owner?.frames||[])].map(v=>[JSON.stringify(v),v])).values()].sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)))};
    Object.assign(out,owners);
    return {event_id:id,sequence_num:String(n),created_at:at,source,payload:out,...qOwners(raw,['payload','sent_by_account_id','device_attestation_status','processed_at','processing_at','received_at'],true)};
  }catch(_){return qRefusal(raw);}}
  function projectQueryLimitEvents(events,{sessionId}={}){
    if(!SESSION.test(sessionId||'')||!Array.isArray(events)||events.length>MAX_EVENTS)return [qRefusal(null)];
    let records, todoSelectors;
    // The optional join gets one bounded snapshot of the whole cohort. Oversized or malformed
    // cohorts keep the existing per-record owner projection with no To-do exception.
    try {
      records = qSnapshot(events);
      todoSelectors = qTodoSelectors(records, sessionId);
    } catch (_) {}
    const out = todoSelectors ? records.map(raw => qRecord(raw, todoSelectors)) : events.map(raw => qRecord(raw));
    return JSON.stringify(out).length <= 512 * 1024 ? out : [qRefusal(null)];
  }
  // Quota metadata has its own bounded role schema. A historical workflow may
  // be unavailable to lifecycle without invalidating a later complete quota query.
  // endpoint.chat_binding: the read is a /chat page's read of the session it is bound to (cowork-chat-main.js), so a query
  // naming no session is that session's own (queryLimitRootOwnerProblem).
  function queryLimitResponseWitness(events, endpoint, invalidQueries=false, incompleteSource=false) {
    const source=eventEndpoint(endpoint?.event_source), facts=projectQueryLimitEvents(events,{sessionId:endpoint?.session_id});
    const binding=cleanChatBinding(endpoint?.chat_binding),bound=!!binding&&binding.session_id===endpoint?.session_id;
    const queries=new Map(),ids=new Map(),sequences=new Map();let through=0n,invalid=invalidQueries===true||incompleteSource===true;
    for(const event of facts){
      if(event?.cowork_native_query_limit_identity?.refused){invalid=true;continue;}
      const p=event?.payload,n=String(event?.sequence_num),birth=Date.parse(event?.created_at||'');
      if(!p||!/^\d{1,20}$/.test(n)||!Number.isFinite(birth)){invalid=true;continue;}
      const fingerprint=JSON.stringify(qStable(event));
      if(ids.has(event.event_id)&&ids.get(event.event_id)!==n||sequences.has(n)&&sequences.get(n)!==fingerprint)invalid=true;
      ids.set(event.event_id,n);sequences.set(n,fingerprint);if(BigInt(n)>through)through=BigInt(n);
      if(event.source!=='client'||p.type!=='user'||p.shouldQuery===false)continue;
      if(!token(p.uuid)||queryLimitRootOwnerProblem(event,{sessionId:endpoint?.session_id,bound})){invalid=true;continue;}
      const signature=JSON.stringify([n,event.event_id,p.session_id,birth]),prior=queries.get(p.uuid);
      if(prior&&prior.signature!==signature)invalid=true;queries.set(p.uuid,{birth,sequence:BigInt(n),signature});
    }
    const latest=[...queries.values()].sort((a,b)=>a.sequence>b.sequence?-1:a.sequence<b.sequence?1:0)[0];
    if(latest){let prior=null;for(const n of [...sequences.keys()].map(BigInt).filter(n=>n>=latest.sequence).sort((a,b)=>a<b?-1:a>b?1:0)){if(prior!==null&&n!==prior+1n)invalid=true;prior=n;}}
    return {latest_query_at:latest?.birth??null,other_query_at:queryAmbiguityAt(facts),invalid_queries:invalid,
      ...(incompleteSource===true?{incomplete_source:true}:{}),through_sequence:!invalid&&source&&!source.provisional&&source.session_id===endpoint?.session_id&&source.history===endpoint?.history?String(through):null};
  }
  function cleanQueryLimitEvents(events,{sessionId}={}){
    if(!SESSION.test(sessionId||'')||!Array.isArray(events)||events.length>MAX_EVENTS)return null;
    return projectQueryLimitEvents(events,{sessionId});
  }
  function normalizeQueryLimitPacket(packet,{requireTab=false}={}){try{
    packet=qSnapshot(packet);
    if(!qObject(packet))return null;const sid=qData(packet,'session_id'),url=qData(packet,'url'),epoch=qData(packet,'metadata_source_epoch'),enabled=qData(packet,'metadata_consent'),available=qData(packet,'source_available'),history=qData(packet,'history'),tab=qData(packet,'tab_id');
    if(qData(packet,'provider')!=='claude'||!SESSION.test(sid||'')||!TITLE_EPOCH.test(epoch||'')||typeof enabled!=='boolean'||typeof available!=='boolean'||typeof history!=='boolean'||requireTab&&(!Number.isInteger(tab)||tab<=0))return null;
    // A /cowork/<cse> page states its own session's report; a /chat/<uuid> page only through the binding its packet states
    // (merged transport: that page's chat bound to this session, the session cowork-chat-main.js reads for it).
    const stated=Object.hasOwn(packet,'chat_binding'),binding=stated?cleanChatBinding(qData(packet,'chat_binding')):null;
    if(stated&&(!binding||binding.session_id!==sid))return null;
    const page=new URL(url);if(page.origin!=='https://claude.ai'||page.username||page.password||page.search||page.hash
      ||(binding?pageChatId(url)!==binding.chat_id:page.pathname!==`/cowork/${sid}`))return null;
    const endpoint=eventEndpoint(qData(packet,'event_source')),witness=cleanResponseWitness(qData(packet,'response_witness')),events=cleanQueryLimitEvents(qData(packet,'events'),{sessionId:sid});
    let owners;try{owners=qOwners(packet,['events','response_witness','metadata_source_epoch','source_kind','chat_binding']);}catch(_){owners=null;}
    const refused=qData(packet,'source_refused')===true||Object.hasOwn(packet,'source_kind')&&qData(packet,'source_kind')!==QUERY_LIMIT_KIND||!events||!owners||events.some(e=>e.cowork_native_query_limit_identity?.refused)
      ||available&&(!endpoint||endpoint.provisional||endpoint.session_id!==sid||endpoint.history!==history||!witness||witness.invalid_queries||witness.through_sequence===null||events.some(e=>BigInt(e.sequence_num)>BigInt(witness.through_sequence)));
    return {source_kind:QUERY_LIMIT_KIND,provider:'claude',session_id:sid,url:binding?`https://claude.ai/chat/${binding.chat_id}`:`https://claude.ai/cowork/${sid}`,...(binding?{chat_binding:binding}:{}),...(Number.isInteger(tab)&&tab>0?{tab_id:tab}:{}),history,
      ...(cleanEndpoint(qData(packet,'event_source'))?{event_source:cleanEndpoint(qData(packet,'event_source'))}:{}),...(witness?{response_witness:witness}:{}),
      metadata_consent:enabled,metadata_source_epoch:epoch,source_available:enabled&&available&&!refused,...(refused?{source_refused:true}:{}),events:events||[],...(owners||{})};
  }catch(_){return null;}}

  // options.browserRoute: the stream is a claude.ai browser page's own (spoofer.js, cowork-watch-main.js pass it), and its
  // records project exactly as a history read of that page projects the same records (projectEvent with
  // { browserRoute: true }); otherwise a later read re-posts them with another identity, which the store refuses
  // (lib/browser_cowork.js ingest, "Conflicting Cowork event sequence"). Chat Watch 0.9.36; until then the stream projected
  // without it.
  function parseSseChunk(chunk, state, options = {}) {
    const projection = { browserRoute: options?.browserRoute === true, coworkNotificationReport: options?.coworkNotificationReport === true };
    const events = [];
    // Per-read evidence for complete named frames that projection cannot carry. The caller
    // must publish it beside this read's rows, including an invalid-only read. Do not retain
    // raw ids/prose or wait for EOF: the stream can stay open across later turns.
    state.invalid_queries = false;
    state.incomplete_source = false;
    const input = String(chunk || '');
    // Bound the accumulator even when a reader delivers a huge single chunk. Preserve
    // only a possible delimiter prefix while dropping; CRLF may cross any read boundary.
    for (let offset = 0; offset < input.length; offset += 64 * 1024) {
      state.buffer = ((state.buffer || '') + input.slice(offset, offset + 64 * 1024)).replace(/\r\n/g, '\n');
      for (;;) {
        const boundary = state.buffer.indexOf('\n\n');
        if (boundary < 0) break;
        const frame = state.buffer.slice(0, boundary);
        state.buffer = state.buffer.slice(boundary + 2);
        if (state.dropping || frame.length > MAX_FRAME_CHARS) {
          state.invalid_queries = state.incomplete_source = true;
          state.dropping = false; continue;
        }
        let type = '';
        const data = [];
        for (const line of frame.split('\n')) {
          if (line.startsWith('event:')) type = line.slice(6).trim();
          else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
        }
        if (type !== 'client_event') continue; // ephemeral token events and transport EOF are not task facts.
        try {
          const raw = JSON.parse(data.join('\n'));
          if (typeof state.onPermissionRawEvent === 'function') {try{state.onPermissionRawEvent(raw);}catch(_){state.permission_refused=true;}}
          if (typeof state.onQueryLimitRawEvent === 'function') {try{state.onQueryLimitRawEvent(raw);}catch(_){state.query_limits_refused=true;}}
          const event = projectEvent(raw, projection);
          if (!event && raw?.source === 'client' && raw.payload?.type === 'user'
            && raw.payload?.shouldQuery !== false) state.invalid_queries = true;
          if (event) { events.push(event);
            if (typeof state.onRawEvent === 'function') state.onRawEvent(raw);
          }
        } catch (_) { if(typeof state.onQueryLimitRawEvent==='function')state.query_limits_refused=true; if(typeof state.onPermissionRawEvent==='function')state.permission_refused=true; /* no lifecycle fact */ }
      }
      const prefix = state.buffer.match(/(?:\n\r?|\r)$/)?.[0] || '';
      if (state.dropping || state.buffer.length - prefix.length > MAX_FRAME_CHARS) {
        if (!state.dropping) state.invalid_queries = state.incomplete_source = true;
        state.buffer = prefix;
        state.dropping = true;
      }
    }
    return events;
  }

  const api = { MAX_EVENTS, MAX_FRAME_CHARS, WORKER_BUILD, pageSessionId, pageProvisionalId, eventEndpoint, projectEvent, projectEvents,
    coworkChildReportRunId, projectCoworkChildTaskReport,
    projectChildPermissionEvents, cleanChildPermissionEvents, normalizeChildPermissionPacket,
    projectQueryLimitEvents, queryLimitResponseWitness, cleanQueryLimitEvents, normalizeQueryLimitPacket, queryLimitRoot, queryLimitRootOwnerProblem,
    projectEventStats, projectResultCost, cleanResultCost, withoutResultCost, RESULT_COST_TOLERANCE_USD, parseSseChunk, cleanEndpoint, cleanLevel, sessionLevel, sessionTitle, cleanSessionTitle, titleOwner, packetMetadata, HISTORY_LOSS, historyLoss, sessionIdentity, hasStatedSessionId,
    responseWitness, cleanResponseWitness, queryAmbiguityAt, rootTerminalState, questionContinuationContext, notificationContinuationContext,
    notificationMetadata, notificationReceipt, emptyNotificationRead, invalidAttribution, taskLifecycleFields, resumeTaskFields, agentEffortFields,
    handoffFields, handoffPromptText, handoffContent, nativeQueryId, nativeQuerySession, pageChatId, cleanChatBinding, boundPageSessionId,
    sessionConversationBinding, conversationListBindings, coworkRedirectBinding, COWORK_REDIRECT_MS, chatRecordsShown, aliasRefuted,
    CHAT_TITLE_KIND, nativeClockOrder, chatNameFacts, chatTitle, cleanChatTitle,
    RESEARCH_LAUNCHER, researchStatusRead, researchRootStatus, researchEnd, researchTaskOf, researchLaunchTasks, researchReportTasks, cleanResearchStatus, packetResearch,
    RESEARCH_STARTED, RESEARCH_UNREADABLE, researchSupersedes, researchLaunchStatement, researchOrg, researchPageOrg, researchStatusUrl };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.__orchestraCoworkWatchSignals = api;
})(typeof globalThis !== 'undefined' ? globalThis : window);
