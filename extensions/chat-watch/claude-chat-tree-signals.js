/* claude.ai /chat: a never-upgraded conversation's own chat tree, as Chat Watch reads it itself. Pure; shared by the page
   script (claude-chat-tree-main.js), the isolated relay (content-chatgpt.js), the worker (background.js) and the server
   (lib/browser_claude_chat_tree.js), which re-check every packet at their boundary.
   Live 2026-11-11 (the lane's BC1/BC2 discovery): an old text-only /chat conversation sends through ConversationService/
   PerformAction and receives its reply through StreamTimeline; no /completion and no /v1/code/sessions request is made, and
   the page makes no REST tree request at load. Its record still answers same-origin:
     GET /api/organizations/<org>/chat_conversations/<uuid>?tree=True&rendering_mode=messages&render_all_tools=true
   with uuid, name, model, created_at, updated_at, settings, workspace_upgraded, current_leaf_message_uuid and chat_messages[]
   {uuid, text, content[{type text|thinking, text, start_timestamp, stop_timestamp, citations}], sender human|assistant, index,
   created_at, updated_at, stop_reason, attachments, files, sync_sources, parent_message_uuid} (the record's other top-level
   keys are not read). `settings` lists the account's enabled MCP tool names: it is never projected, relayed or posted.
   The projection is what the browser-claude row serves and nothing more: the selected branch (the leaf chain from
   current_leaf_message_uuid by parent_message_uuid, the lane's own reading, lib/browser_chat_native_record.js
   readClaudeChatTree), each turn's human message text, its assistant's text blocks in order, stop_reason, the message clocks
   and uuids, the reply's own tool calls (below), and the conversation's model and name. No thinking text (the browser Code and
   Cowork page projections serve none: code-watch-signals.js contentRecord), no tool result content, citations, attachments, files
   or sync sources.
   A reply's tool calls (Chat Watch 0.9.62). Live 2026-11-11 (the lane's BT1 discovery): a web search ran on a never-upgraded chat,
   which stayed never-upgraded, and the record states it in the reply's own content as a tool_use block {type, id, name, input,
   start_timestamp, stop_timestamp, message} and the tool_result block naming it {type, tool_use_id, name, content, is_error,
   start_timestamp, stop_timestamp}. Projected, per tool_use block in the reply's order: its id and name, its input as the /completion
   route served it (the input object's JSON, CAPS.detail characters: claude-browser-tool-signals.js detail), its two clocks, and of
   the one tool_result naming it (with the same name, where it states one) only whether it states an error and its clocks. Never
   the result's content (a web search's sources), the display message or any other block. Live, the record stated the call's stop
   and the result's clocks as the reply's own persisted clock (its created_at), not the tool's own end: they are served as stated.
   A server older than 0.9.62 refuses a packet that states a call, with the whole read: withoutTools is the same read in the 0.9.61
   shape, which the worker sends a server whose own chat-tree response states no tool calls (background.js postClaudeChatTree).
   A conversation whose record states workspace_upgraded true, or whose text holds the merged transport's tool placeholder,
   is claude-cowork-browser's (one row per conversation): it is never projected. Decided by the record, never by its age.
   The page's own Stop (Chat Watch 0.9.59; Kaj, 2026-11-11: "Both"). The merged transport sends a turn and its Stop alike as a
   POST of ConversationService/PerformAction, so no /chat_conversations/<uuid>/stop_response request is made. Live 2026-11-11
   (the lane's BC6b discovery, which kept only field numbers, wire types and lengths): the body is binary protobuf (Connect, no
   envelope), field 1 a context message (its field 2 the conversation uuid as a 36-character string, then client flags and the
   locale), then exactly one action field: 2 a send (the message, its uuids and text), 3 the Stop (2 bytes: its own field 2, a
   varint), 15 an action before a send. performAction reads the top-level tags and lengths only and names the action by its
   field number; stopConversation reads, of a Stop alone, the context's uuid, only so the page script can compare it with its
   own conversation, and no other value of any body. Any other shape (a group, a length past the end, no context, more than one
   action field, a malformed Stop) states nothing. */
(function initClaudeChatTreeSignals(root) {
  'use strict';
  const SOURCE = 'claude-chat-tree';
  const ORIGIN = 'https://claude.ai';
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  // The conversation root's parent (lib/browser_chat_native_record.js ROOT_PARENT).
  const ROOT_PARENT = '00000000-0000-4000-8000-000000000000';
  const EPOCH = /^[A-Za-z0-9_-]{8,100}:(0|[1-9]\d{0,15})$/;
  const DOCUMENT = /^[A-Za-z0-9_-]{8,100}$/;
  // The read's own id is the native-read relay's line id (scripts/sessions/browser_chat_native_read.js LINE: nr[0-9a-z]+), so a
  // collected native read names the read the board served from.
  const READ_ID = /^nr[0-9a-z]{4,40}$/;
  const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/;
  const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:@/[\]+-]{0,95}$/;
  const STOP_REASON = /^[a-z][a-z0-9_]{0,39}$/;
  // Merged transport: an upgraded conversation's tree shows each tool block as this text (lib/browser_chat_native_record.js).
  const TOOL_PLACEHOLDER = /^\s*```\s*This block is not supported on your current device yet\.\s*```\s*$/;
  // response: the read's byte bound; messages: the record's messages read; turns: the newest turns of the branch projected
  // (lib/browser_chat.js keeps as many retained stream-body turns); prompt/text: characters kept of a human message and of an
  // assistant's text (the board serves 4000 of a prompt and 8000 of a note or final, lib/live_turn_normalizer.js CAPS).
  // tools/detail: the tool calls kept of one reply and the characters of a call's input (the /completion route's own bound,
  // claude-browser-tool-signals.js CAPS.detail, which the checkpoint plan witnesses).
  const CAPS = Object.freeze({ response: 8 * 1024 * 1024, messages: 5000, blocks: 1000, textBlocks: 64, turns: 12,
    prompt: 10000, text: 20000, name: 500, packet: 1024 * 1024, tools: 64, detail: 200 });
  // A tool call's id and name, as the /completion route admits them (claude-browser-tool-signals.js ID).
  const TOOL_ID = /^[A-Za-z0-9_.:-]{1,200}$/;
  // Why a page's read states no tree for its conversation (the server drops what it holds of it).
  const LOSS_REASONS = Object.freeze(['workspace_upgraded', 'tool_placeholder']);
  const PACKET_KEYS = ['provider', 'surface', 'source', 'conversation_id', 'url', 'source_epoch', 'body_source_epoch', 'body_consent',
    'stream_optin', 'history_only', 'lifecycle_available', 'event_kind', 'read_id', 'read_sequence', 'read_started_at', 'read_at', 't',
    'tree', 'reason', 'tab_id'];
  const TREE_KEYS = ['conversation_id', 'name', 'model', 'updated_at', 'leaf', 'turn_count', 'turns'];
  const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
  const plain = value => isObject(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
  const clock = value => typeof value === 'string' && value.length <= 40 && ISO.test(value) && Number.isFinite(Date.parse(value));
  const lower = value => String(value || '').toLowerCase();
  const ownKeys = (value, keys) => plain(value) && Object.keys(value).every(k => keys.includes(k));

  function claudeUrl(rawUrl) {
    try {
      const url = new URL(String(rawUrl || ''));
      return url.origin === ORIGIN && !url.username && !url.password ? url : null;
    } catch (_) { return null; }
  }
  /** The /chat/<uuid> conversation a claude.ai page URL shows (lower case), else ''. */
  function pageChat(rawUrl) {
    const url = claudeUrl(rawUrl), match = url && url.pathname.match(/^\/chat\/([0-9a-fA-F-]{36})\/?$/);
    return match && UUID.test(match[1]) ? match[1].toLowerCase() : '';
  }
  /** The organization an own claude.ai API request is made under: /api/organizations/<uuid>/..., else ''. */
  function organizationOf(rawUrl) {
    const url = claudeUrl(rawUrl), match = url && url.pathname.match(/^\/api\/organizations\/([0-9a-fA-F-]{36})\//);
    return match && UUID.test(match[1]) ? match[1].toLowerCase() : '';
  }
  /** The conversation record read (the tree, every tool block rendered, as the discovery read it). */
  function treeUrl(org, chat) {
    if (!UUID.test(org || '') || !UUID.test(chat || '')) return '';
    return `${ORIGIN}/api/organizations/${lower(org)}/chat_conversations/${lower(chat)}?tree=True&rendering_mode=messages&render_all_tools=true`;
  }

  const textBlocks = content => (Array.isArray(content) ? content : []).filter(b => isObject(b) && b.type === 'text' && typeof b.text === 'string');
  function humanOf(m) {
    // As the lane's reader reads a human message: its text blocks, else its legacy `text` copy.
    const text = textBlocks(m.content).map(b => b.text).join('') || (typeof m.text === 'string' ? m.text : '');
    return { uuid: lower(m.uuid), created_at: m.created_at, text: text.slice(0, CAPS.prompt), text_length: text.length };
  }
  function assistantOf(m) {
    const all = textBlocks(m.content), blocks = all.slice(0, CAPS.textBlocks);
    let left = CAPS.text;
    const text_blocks = blocks.map(b => {
      const text = b.text.slice(0, Math.max(0, left)); left -= text.length;
      return { text, ...(clock(b.start_timestamp) ? { start_at: b.start_timestamp } : {}), ...(clock(b.stop_timestamp) ? { stop_at: b.stop_timestamp } : {}) };
    });
    // The whole reply's text length, also when the projection keeps only part of it (text_truncated).
    const length = all.reduce((n, b) => n + b.text.length, 0);
    // The reply's native end, as the lane's reader reads it: the later of the persisted message clock and its blocks' stops
    // (every block's, thinking included: a clock, never its text).
    let end = Date.parse(m.created_at), endAt = m.created_at;
    for (const b of Array.isArray(m.content) ? m.content : []) {
      if (isObject(b) && clock(b.stop_timestamp) && Date.parse(b.stop_timestamp) > end) { end = Date.parse(b.stop_timestamp); endAt = b.stop_timestamp; }
    }
    const tools = toolsOf(m);
    return { uuid: lower(m.uuid), created_at: m.created_at, updated_at: clock(m.updated_at) ? m.updated_at : m.created_at,
      stop_reason: typeof m.stop_reason === 'string' && STOP_REASON.test(m.stop_reason) ? m.stop_reason : null,
      end_at: endAt, text_blocks, text_length: length, ...(length > CAPS.text || blocks.length < all.length ? { text_truncated: true } : {}),
      ...(tools.length ? { tools } : {}) };
  }
  // A call's input as the /completion route served it and the native reader states it (lib/browser_chat_native_record.js turnFacts):
  // a non-empty input object's JSON, cut at CAPS.detail characters; '' for none.
  function inputDetail(input) {
    if (!input || typeof input !== 'object' || !Object.keys(input).length) return '';
    try { return JSON.stringify(input).trim().slice(0, CAPS.detail); } catch (_) { return ''; }
  }
  const stamped = (block, key, out) => (clock(block[key]) ? { [out]: block[key] } : {});
  // The reply's own tool calls (header): each tool_use block with an id and a name of its own, in the reply's order, and the one
  // tool_result block naming it. A repeated tool_use id states no call, and a result whose name is another tool's ends nothing.
  function toolsOf(m) {
    const content = Array.isArray(m.content) ? m.content.filter(isObject) : [];
    const uses = content.filter(b => b.type === 'tool_use'), results = content.filter(b => b.type === 'tool_result');
    const seen = new Map();
    for (const b of uses) if (typeof b.id === 'string') seen.set(b.id, (seen.get(b.id) || 0) + 1);
    const tools = [];
    for (const b of uses) {
      if (tools.length >= CAPS.tools) break;
      if (typeof b.id !== 'string' || !TOOL_ID.test(b.id) || seen.get(b.id) !== 1 || typeof b.name !== 'string' || !TOOL_ID.test(b.name)) continue;
      const own = results.filter(r => r.tool_use_id === b.id);
      const result = own.length === 1 && (!Object.hasOwn(own[0], 'name') || own[0].name === b.name) ? own[0] : null;
      const detail = inputDetail(b.input);
      tools.push({ id: b.id, name: b.name, ...(detail ? { detail } : {}), ...stamped(b, 'start_timestamp', 'start_at'), ...stamped(b, 'stop_timestamp', 'stop_at'),
        ...(result ? { result: { ...(typeof result.is_error === 'boolean' ? { is_error: result.is_error } : {}),
          ...stamped(result, 'start_timestamp', 'start_at'), ...stamped(result, 'stop_timestamp', 'stop_at') } } : {}) });
    }
    return tools;
  }
  /**
   * Project one conversation record read for `chatId`: { ok: true, tree } or { ok: false, reason[, upgraded] }. `upgraded` marks a
   * record of a conversation claude-cowork-browser serves (workspace_upgraded, or the merged transport's tool placeholder).
   */
  function projectTree(body, chatId) {
    const chat = lower(chatId);
    if (!UUID.test(chat) || !isObject(body) || !UUID.test(body.uuid || '') || lower(body.uuid) !== chat) return { ok: false, reason: 'conversation' };
    if (body.workspace_upgraded === true) return { ok: false, reason: 'workspace_upgraded', upgraded: true };
    const raw = Array.isArray(body.chat_messages) ? body.chat_messages : null;
    if (!raw || !raw.length || raw.length > CAPS.messages) return { ok: false, reason: 'messages' };
    const byId = new Map();
    for (const m of raw) {
      if (!isObject(m) || !UUID.test(m.uuid || '') || !['human', 'assistant'].includes(m.sender) || !clock(m.created_at)
        || m.content != null && (!Array.isArray(m.content) || m.content.length > CAPS.blocks)) return { ok: false, reason: 'message' };
      if (byId.has(lower(m.uuid))) return { ok: false, reason: 'message' };
      byId.set(lower(m.uuid), m);
    }
    const leaf = lower(body.current_leaf_message_uuid);
    if (!byId.has(leaf)) return { ok: false, reason: 'leaf' };
    const chain = [];
    for (let id = leaf, guard = 0; id && id !== ROOT_PARENT;) {
      const m = byId.get(id);
      if (!m) return { ok: false, reason: 'branch' }; // the selected branch does not reach the conversation root inside the record
      if (++guard > raw.length) return { ok: false, reason: 'branch' };
      chain.unshift(m);
      const parent = m.parent_message_uuid == null ? '' : lower(m.parent_message_uuid);
      if (parent && !UUID.test(parent)) return { ok: false, reason: 'branch' };
      id = parent;
    }
    const turns = [];
    for (const m of chain) {
      if (textBlocks(m.content).some(b => TOOL_PLACEHOLDER.test(b.text))) return { ok: false, reason: 'tool_placeholder', upgraded: true };
      if (m.sender === 'human') { turns.push({ human: humanOf(m), assistant: null }); continue; }
      const open = turns.at(-1);
      if (!open || open.assistant || lower(m.parent_message_uuid) !== open.human.uuid) return { ok: false, reason: 'turn' };
      open.assistant = assistantOf(m);
    }
    if (!turns.length) return { ok: false, reason: 'turn' };
    const first = Math.max(0, turns.length - CAPS.turns);
    const name = typeof body.name === 'string' ? body.name.trim().slice(0, CAPS.name) : '';
    return { ok: true, tree: { conversation_id: chat, name, model: typeof body.model === 'string' && MODEL.test(body.model) ? body.model : '',
      updated_at: clock(body.updated_at) ? body.updated_at : '', leaf, turn_count: turns.length,
      turns: turns.slice(first).map((t, i) => ({ index: first + i, human: t.human, assistant: t.assistant })) } };
  }

  // ---- re-checked at every boundary ----
  function cleanHuman(h) {
    if (!ownKeys(h, ['uuid', 'created_at', 'text', 'text_length']) || !UUID.test(h.uuid || '') || h.uuid !== lower(h.uuid) || !clock(h.created_at)
      || typeof h.text !== 'string' || h.text.length > CAPS.prompt || !Number.isSafeInteger(h.text_length) || h.text_length < h.text.length) return null;
    return { uuid: h.uuid, created_at: h.created_at, text: h.text, text_length: h.text_length };
  }
  const clocks = (value, keys) => keys.every(k => !Object.hasOwn(value, k) || clock(value[k]));
  const keptClocks = (value, keys) => Object.fromEntries(keys.filter(k => Object.hasOwn(value, k)).map(k => [k, value[k]]));
  // A reply's tool calls exactly as toolsOf states them (non-empty, unique ids), else null.
  function cleanTools(tools) {
    if (!Array.isArray(tools) || !tools.length || tools.length > CAPS.tools) return null;
    const out = [], ids = new Set();
    for (const t of tools) {
      if (!ownKeys(t, ['id', 'name', 'detail', 'start_at', 'stop_at', 'result']) || typeof t.id !== 'string' || !TOOL_ID.test(t.id) || ids.has(t.id)
        || typeof t.name !== 'string' || !TOOL_ID.test(t.name) || !clocks(t, ['start_at', 'stop_at'])
        || Object.hasOwn(t, 'detail') && (typeof t.detail !== 'string' || !t.detail || t.detail.length > CAPS.detail)) return null;
      const r = Object.hasOwn(t, 'result') ? t.result : null;
      if (Object.hasOwn(t, 'result') && (!ownKeys(r, ['is_error', 'start_at', 'stop_at'])
        || Object.hasOwn(r, 'is_error') && typeof r.is_error !== 'boolean' || !clocks(r, ['start_at', 'stop_at']))) return null;
      ids.add(t.id);
      out.push({ id: t.id, name: t.name, ...(Object.hasOwn(t, 'detail') ? { detail: t.detail } : {}), ...keptClocks(t, ['start_at', 'stop_at']),
        ...(r ? { result: { ...(Object.hasOwn(r, 'is_error') ? { is_error: r.is_error } : {}), ...keptClocks(r, ['start_at', 'stop_at']) } } : {}) });
    }
    return out;
  }
  function cleanAssistant(a) {
    if (!ownKeys(a, ['uuid', 'created_at', 'updated_at', 'stop_reason', 'end_at', 'text_blocks', 'text_length', 'text_truncated', 'tools'])
      || !UUID.test(a.uuid || '') || a.uuid !== lower(a.uuid) || !clock(a.created_at) || !clock(a.updated_at) || !clock(a.end_at)
      || Date.parse(a.end_at) < Date.parse(a.created_at)
      || !(a.stop_reason === null || typeof a.stop_reason === 'string' && STOP_REASON.test(a.stop_reason))
      || !Array.isArray(a.text_blocks) || a.text_blocks.length > CAPS.textBlocks || !Number.isSafeInteger(a.text_length) || a.text_length < 0
      || Object.hasOwn(a, 'text_truncated') && a.text_truncated !== true) return null;
    const tools = Object.hasOwn(a, 'tools') ? cleanTools(a.tools) : [];
    if (!tools) return null;
    const blocks = [];
    let total = 0;
    for (const b of a.text_blocks) {
      if (!ownKeys(b, ['text', 'start_at', 'stop_at']) || typeof b.text !== 'string' || Object.hasOwn(b, 'start_at') && !clock(b.start_at)
        || Object.hasOwn(b, 'stop_at') && !clock(b.stop_at)) return null;
      total += b.text.length;
      blocks.push({ text: b.text, ...(b.start_at ? { start_at: b.start_at } : {}), ...(b.stop_at ? { stop_at: b.stop_at } : {}) });
    }
    if (total > CAPS.text || total > a.text_length) return null;
    return { uuid: a.uuid, created_at: a.created_at, updated_at: a.updated_at, stop_reason: a.stop_reason, end_at: a.end_at,
      text_blocks: blocks, text_length: a.text_length, ...(a.text_truncated ? { text_truncated: true } : {}), ...(tools.length ? { tools } : {}) };
  }
  /** A projected tree of `chatId` exactly as projectTree states one, else null. */
  function cleanTree(tree, chatId) {
    if (!ownKeys(tree, TREE_KEYS) || TREE_KEYS.some(k => !Object.hasOwn(tree, k)) || tree.conversation_id !== lower(chatId) || !UUID.test(tree.conversation_id)
      || typeof tree.name !== 'string' || tree.name.length > CAPS.name || typeof tree.model !== 'string' || tree.model && !MODEL.test(tree.model)
      || typeof tree.updated_at !== 'string' || tree.updated_at && !clock(tree.updated_at) || !UUID.test(tree.leaf || '') || tree.leaf !== lower(tree.leaf)
      || !Number.isSafeInteger(tree.turn_count) || tree.turn_count < 1 || !Array.isArray(tree.turns) || !tree.turns.length
      || tree.turns.length > CAPS.turns || tree.turns.length > tree.turn_count) return null;
    const turns = [], seen = new Set();
    for (let i = 0; i < tree.turns.length; i++) {
      const t = tree.turns[i];
      if (!ownKeys(t, ['index', 'human', 'assistant']) || t.index !== tree.turn_count - tree.turns.length + i) return null;
      const human = cleanHuman(t.human), assistant = t.assistant === null ? null : cleanAssistant(t.assistant);
      if (!human || t.assistant !== null && !assistant || seen.has(human.uuid) || assistant && seen.has(assistant.uuid)) return null;
      seen.add(human.uuid); if (assistant) seen.add(assistant.uuid);
      turns.push({ index: t.index, human, assistant });
    }
    // The leaf is the last turn's own message (its assistant's, else its human's).
    const last = turns.at(-1);
    if (tree.leaf !== (last.assistant ? last.assistant.uuid : last.human.uuid)) return null;
    return { conversation_id: tree.conversation_id, name: tree.name, model: tree.model, updated_at: tree.updated_at, leaf: tree.leaf,
      turn_count: tree.turn_count, turns };
  }
  /** A tree packet as the page states it (with the worker's tab when `requireTab`), re-checked; null for anything else. */
  function normalizePacket(raw, options = {}) {
    try {
      if (!ownKeys(raw, PACKET_KEYS) || JSON.stringify(raw).length > CAPS.packet) return null;
      const cid = raw.conversation_id;
      if (raw.provider !== 'claude' || raw.surface !== 'chat' || raw.source !== SOURCE || !UUID.test(cid || '') || cid !== lower(cid)
        || raw.url !== `${ORIGIN}/chat/${cid}` || !DOCUMENT.test(raw.source_epoch || '') || !EPOCH.test(raw.body_source_epoch || '')
        || raw.body_consent !== true || raw.stream_optin !== true || raw.history_only !== true || raw.lifecycle_available !== false
        || !READ_ID.test(raw.read_id || '') || !Number.isSafeInteger(raw.read_sequence) || raw.read_sequence < 1
        || ![raw.read_started_at, raw.read_at, raw.t].every(v => Number.isSafeInteger(v) && v > 0)
        || raw.read_started_at > raw.read_at || raw.read_at > raw.t) return null;
      if (options.requireTab ? !Number.isSafeInteger(raw.tab_id) || raw.tab_id <= 0 : Object.hasOwn(raw, 'tab_id') && (!Number.isSafeInteger(raw.tab_id) || raw.tab_id <= 0)) return null;
      const base = { provider: 'claude', surface: 'chat', source: SOURCE, conversation_id: cid, url: raw.url, source_epoch: raw.source_epoch,
        body_source_epoch: raw.body_source_epoch, body_consent: true, stream_optin: true, history_only: true, lifecycle_available: false,
        event_kind: raw.event_kind, read_id: raw.read_id, read_sequence: raw.read_sequence, read_started_at: raw.read_started_at, read_at: raw.read_at,
        t: raw.t, ...(Object.hasOwn(raw, 'tab_id') ? { tab_id: raw.tab_id } : {}) };
      if (raw.event_kind === 'source_loss') {
        return !Object.hasOwn(raw, 'tree') && LOSS_REASONS.includes(raw.reason) ? { ...base, reason: raw.reason } : null;
      }
      if (raw.event_kind !== 'tree_read' || Object.hasOwn(raw, 'reason')) return null;
      const tree = cleanTree(raw.tree, cid);
      return tree ? { ...base, tree } : null;
    } catch (_) { return null; }
  }
  /** The same tree packet in the 0.9.61 shape (header): no reply's tool calls; the packet itself when no reply states one. */
  function withoutTools(packet) {
    const turns = packet && packet.tree && Array.isArray(packet.tree.turns) ? packet.tree.turns : null;
    if (!turns || !turns.some(t => t && t.assistant && Object.hasOwn(t.assistant, 'tools'))) return packet;
    return { ...packet, tree: { ...packet.tree, turns: turns.map(t => {
      if (!t || !t.assistant || !Object.hasOwn(t.assistant, 'tools')) return t;
      const { tools, ...assistant } = t.assistant;
      void tools;
      return { ...t, assistant };
    }) } };
  }

  // ---- the page's own Stop on the merged transport (header) ----
  const PERFORM_ACTION_URL = `${ORIGIN}/claudeai-rpc/anthropic.bard.api.v1alpha.ConversationService/PerformAction`;
  const ACTIONS = Object.freeze({ 2: 'send', 3: 'stop', 15: 'pre_send' });
  const CONTEXT_FIELD = 1, CONTEXT_CONVERSATION_FIELD = 2, STOP_FIELD = 3, MAX_FIELDS = 64;
  // The mark the worker's /api/browser-chats/cancel post carries for a Stop read here (the server stamps it on the cancelled watch).
  const STOP_CANCEL_SOURCE = 'claude_perform_action_stop';
  const STOP_KEYS = ['provider', 'surface', 'source', 'event_kind', 'conversation_id', 'url', 'action', 'action_field', 't', 'tab_id'];
  /** True for the page's own PerformAction RPC (its exact origin and path; a query or hash changes nothing). */
  function performActionUrl(rawUrl) {
    const url = claudeUrl(rawUrl);
    return !!url && url.origin + url.pathname === PERFORM_ACTION_URL;
  }
  const isBytes = value => Object.prototype.toString.call(value) === '[object Uint8Array]';
  // One varint at `at` (a tag or a length: at most 7 bytes, 2^49), else null.
  function varint(bytes, at, end) {
    let value = 0, scale = 1;
    for (let i = at; i < end && i < at + 7; i++) {
      const b = bytes[i];
      value += (b & 0x7f) * scale; scale *= 128;
      if (b < 0x80) return { value, next: i + 1 };
    }
    return null;
  }
  // Past one varint value at `at` (at most 10 bytes), its value never read; else -1.
  function pastVarint(bytes, at, end) {
    for (let i = at; i < end && i < at + 10; i++) if (bytes[i] < 0x80) return i + 1;
    return -1;
  }
  // The fields of one message in bytes[start, end): each field's number, wire type and value range, from its tag and length alone.
  // null for anything that is not a well-formed message (a field 0, a group or reserved wire type, a length past the end, a
  // truncated varint, more than MAX_FIELDS fields).
  function fieldsOf(bytes, start, end) {
    const fields = [];
    for (let at = start; at < end;) {
      if (fields.length >= MAX_FIELDS) return null;
      const tag = varint(bytes, at, end);
      if (!tag) return null;
      const field = Math.floor(tag.value / 8), wire = tag.value % 8;
      if (field < 1) return null;
      let from = tag.next, to;
      if (wire === 0) to = pastVarint(bytes, from, end);
      else if (wire === 1) to = from + 8;
      else if (wire === 5) to = from + 4;
      else if (wire === 2) { const length = varint(bytes, from, end); if (!length) return null; from = length.next; to = from + length.value; }
      else return null;
      if (to < 0 || to > end) return null;
      fields.push({ field, wire, start: from, end: to });
      at = to;
    }
    return fields;
  }
  // The context and the one action field of a PerformAction body, else null.
  function actionFields(body) {
    if (!isBytes(body) || !body.length) return null;
    const top = fieldsOf(body, 0, body.length);
    if (!top) return null;
    const context = top.filter(f => f.field === CONTEXT_FIELD), actions = top.filter(f => f.field !== CONTEXT_FIELD);
    if (context.length !== 1 || context[0].wire !== 2 || actions.length !== 1 || actions[0].wire !== 2) return null;
    return { context: context[0], action: actions[0] };
  }
  /** The action a PerformAction body states, by its one action field's number: { action: send|stop|pre_send|other, field }, else null. */
  function performAction(body) {
    try {
      const own = actionFields(body);
      return own ? { action: Object.hasOwn(ACTIONS, own.action.field) ? ACTIONS[own.action.field] : 'other', field: own.action.field } : null;
    } catch (_) { return null; }
  }
  /** The conversation a PerformAction Stop names (its context's uuid, lower case), else ''. Reads that uuid and no other value. */
  function stopConversation(body) {
    try {
      const own = actionFields(body);
      if (!own || own.action.field !== STOP_FIELD || !fieldsOf(body, own.action.start, own.action.end)) return '';
      const ids = (fieldsOf(body, own.context.start, own.context.end) || []).filter(f => f.field === CONTEXT_CONVERSATION_FIELD);
      if (ids.length !== 1 || ids[0].wire !== 2 || ids[0].end - ids[0].start !== 36) return '';
      let id = '';
      for (let i = ids[0].start; i < ids[0].end; i++) id += String.fromCharCode(body[i]);
      return UUID.test(id) ? id.toLowerCase() : '';
    } catch (_) { return ''; }
  }
  /** The packet the page script states for its own conversation's Stop. */
  function stopPacket(chatId, t) {
    const cid = lower(chatId);
    return { provider: 'claude', surface: 'chat', source: SOURCE, event_kind: 'stop_request', conversation_id: cid, url: `${ORIGIN}/chat/${cid}`,
      action: 'stop', action_field: STOP_FIELD, t };
  }
  /** A Stop packet exactly as stopPacket states one (with the worker's tab when `requireTab`), else null. */
  function normalizeStopPacket(raw, options = {}) {
    try {
      if (!ownKeys(raw, STOP_KEYS) || STOP_KEYS.some(k => k !== 'tab_id' && !Object.hasOwn(raw, k))) return null;
      const cid = raw.conversation_id;
      if (raw.provider !== 'claude' || raw.surface !== 'chat' || raw.source !== SOURCE || raw.event_kind !== 'stop_request'
        || !UUID.test(cid || '') || cid !== lower(cid) || raw.url !== `${ORIGIN}/chat/${cid}` || raw.action !== 'stop'
        || raw.action_field !== STOP_FIELD || !Number.isSafeInteger(raw.t) || raw.t <= 0) return null;
      if (options.requireTab ? !Number.isSafeInteger(raw.tab_id) || raw.tab_id <= 0 : Object.hasOwn(raw, 'tab_id') && (!Number.isSafeInteger(raw.tab_id) || raw.tab_id <= 0)) return null;
      return { ...stopPacket(cid, raw.t), ...(Object.hasOwn(raw, 'tab_id') ? { tab_id: raw.tab_id } : {}) };
    } catch (_) { return null; }
  }

  const api = { SOURCE, CAPS, UUID, READ_ID, TOOL_ID, LOSS_REASONS, ROOT_PARENT, pageChat, organizationOf, treeUrl, projectTree, cleanTree, normalizePacket,
    withoutTools, PERFORM_ACTION_URL, STOP_CANCEL_SOURCE, performActionUrl, performAction, stopConversation, stopPacket, normalizeStopPacket };
  root.__orchestraClaudeChatTreeSignals = Object.freeze(api);
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
