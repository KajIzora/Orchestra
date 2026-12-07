/* Structural native Design observations. No provider prose or tool inputs cross this boundary. */
(function initDesignWatchSignals(root) {
  'use strict';
  const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
  const ID = /^[A-Za-z0-9_.:-]{1,200}$/;
  const MAX_MESSAGES = 5000;
  const MAX_QUESTIONS = 256;
  const token = value => typeof value === 'string' && ID.test(value) ? value : '';
  const uuid = value => typeof value === 'string' && UUID.test(value) ? value : '';
  const ordinal = value => /^\d{1,20}$/.test(String(value ?? '')) ? String(value) : '';
  const order = value => Number.isSafeInteger(value) && value >= 0 && value < MAX_MESSAGES ? value : -1;
  const identity = (project, chat) => uuid(project) && uuid(chat) ? `design:${project}:${chat}` : '';
  const ACTIONS = new Set(['SHARED_START_STREAMING', 'SHARED_FINISH_STREAMING', 'SHARED_SET_STREAMING_ERROR',
    'SHARED_ADD_MESSAGE', 'SHARED_ADD_STREAMING_TOOL_CALL', 'SHARED_UPDATE_STREAMING_TOOL_RESULT', 'SHARED_SET_CHAT_TODOS']);

  function designProjectFromUrl(value) {
    try {
      const url = new URL(value);
      if (url.origin !== 'https://claude.ai') return '';
      const match = url.pathname.match(/^\/design\/p\/([^/]+)\/?$/);
      return match ? uuid(match[1]) : '';
    } catch (_) { return ''; }
  }

  function structuralAction(value) {
    if (!value || !ACTIONS.has(value.type) || !uuid(value.chatId)) return null;
    const out = { type: value.type, chatId: value.chatId };
    // SHARED_FINISH_STREAMING names its assistant message in a flat `messageId`, but the native
    // SHARED_ADD_MESSAGE has no such key at all: it carries the WHOLE new message under `payload`
    // and the reducer simply pushes it (`case SHARED_ADD_MESSAGE: chats[chatId].messages.push(
    // action.payload)`, native module desktop-auth-wait-*.js), so the new message's id is
    // `payload.id`. A raw probe of this exact wrapper recorded that shape live on 2026-09-11
    // (payloadId 080ae839-…, payloadRole "user", and no messageId key). Project ONLY the id --
    // never the message's content, role prose or attachments -- the same narrow read this function
    // already does for a tool call's `payload.id`/`payload.name` below.
    // NOT every add is a fresh prompt. Answering a native question adds a second `role: 'user'`
    // message with `kind: 'question-receipt'` (the one literal SHARED_ADD_MESSAGE producer in that
    // module builds exactly that), and `projectObservation` deliberately lets a receipt become
    // native_user_message_id -- that is how an answered question re-arms the resumed generation.
    // Projecting the receipt's id would therefore hand the new-session binder an add whose
    // messageId equals native_user_message_id, and a capture armed on /design that walked into an
    // existing project and answered its open question would bind on the ANSWER as if it were a
    // first prompt. A receipt is never a new query, so it never names one. Reading `kind` is
    // structural, the same read questions/receipts already do below; the answer text stays out.
    // The receipt check gates BOTH id sources, not just the nested one. The flat `messageId`
    // branch used to run first and independently, so a body carrying a receipt payload AND a flat
    // `messageId` projected that id anyway. That was survivable while the id only fed the pending
    // new-session binder; it is not now that reduceDesignObservation ARMS a turn on an add that
    // names the chat's newest user message, which such a body does -- the receipt would read as a
    // fresh prompt and go `working`. The native page does not build that shape today, but this
    // function is also the server's ingest validator for wire bodies (lib/browser_design.js calls
    // normalizeDesignObservation on every observation it commits), so the shape has to be refused
    // here rather than assumed absent. A question-receipt add projects no messageId whichever
    // field carries it.
    // A receipt names no MESSAGE, but it does name the QUESTION it answers, and that is published.
    // `questionId` is not a message id: it is the same token `questions` and `question_receipts`
    // already project below as the gate's `request_id`, so it crosses no boundary this observation
    // has not already crossed, and the new-session binder -- which joins on `messageId` and only on
    // `messageId` -- still cannot see a receipt at all. Publishing it lets
    // `reduceDesignObservation` require that an add claiming to resume a held gate NAME that exact
    // gate, instead of trusting any add that merely happens to carry no messageId: an add whose
    // payload is a receipt for some OTHER question, and an add whose payload id simply fails the
    // token regex, both reach that code id-less and must not read as the resumption. The marker is
    // carried forward on re-entry because this function is idempotent and is also the server's
    // ingest validator for wire bodies (lib/browser_design.js calls normalizeDesignObservation on
    // every observation it commits, and that re-runs this projection over an already-projected
    // action). A receipt payload with no usable questionId still suppresses both id sources.
    // A receipt add cannot always NAME its gate. The live page drops the asked question-record
    // from `chat.messages` in the same transaction that adds the receipt (04:37Z capture: the row
    // read `working` with empty `pending_gates` and no source_error at 04:40:48Z, which is only
    // reachable with no asked record left -- a still-asked record holds `needs_input`, a record
    // with any other event reads `question_state_unknown`, and no receipt could clear it because
    // the live receipt carries no question id at all). So the fact that this add IS a question
    // receipt is published on its own, structurally, beside the optional name: `receipt_add` is a
    // boolean about the add's KIND, never an identity, and it is exactly what tells an id-less
    // receipt apart from an id-less add that is no receipt at all.
    const add = value.type === 'SHARED_ADD_MESSAGE' ? value.payload : null;
    const receiptId = token(add?.questionReceipt?.questionId)
      || (value.type === 'SHARED_ADD_MESSAGE' && !add ? token(value.receipt) : '');
    // `role === 'user'` is part of the kind test, not decoration: `projectObservation` only ever
    // reads a receipt off a `role: 'user'` message, so an assistant-role payload claiming
    // `kind: 'question-receipt'` is not a receipt anywhere else in this file. Without the clause
    // such a payload projected `receipt_add` while the message list gave it nothing, and with the
    // asked record dropped it took the SOLE branch and read `working` where main reads `unknown`.
    const receiptAdd = (!!add && add.kind === 'question-receipt' && add.role === 'user') || !!receiptId
      || (value.type === 'SHARED_ADD_MESSAGE' && !add && value.receipt_add === true);
    if (receiptId) out.receipt = receiptId;
    if (receiptAdd && value.type === 'SHARED_ADD_MESSAGE') out.receipt_add = true;
    const added = add && !receiptAdd ? token(add.id) : '';
    if (!receiptAdd && token(value.messageId)) out.messageId = value.messageId;
    else if (added) out.messageId = added;
    if (typeof value.stopped === 'boolean') out.stopped = value.stopped;
    if (token(value.turnEnd)) out.turnEnd = value.turnEnd;
    if (value.type === 'SHARED_FINISH_STREAMING') out.hasResultText = value.hasResultText === true
      || Object.prototype.hasOwnProperty.call(value, 'resultText');
    if (value.type === 'SHARED_SET_STREAMING_ERROR') out.error = true;
    if (value.type === 'SHARED_ADD_STREAMING_TOOL_CALL') {
      const tool = value.tool || value.payload;
      out.tool = { id: token(tool?.id), name: token(tool?.name), server_side: tool?.server_side === true || tool?.serverSide === true };
    }
    if (value.type === 'SHARED_UPDATE_STREAMING_TOOL_RESULT') {
      out.toolCallId = token(value.toolCallId);
      out.hasOutput = value.hasOutput === true || Object.prototype.hasOwnProperty.call(value, 'output');
    }
    return out;
  }

  function structuralTools(blocks) {
    return (Array.isArray(blocks) ? blocks : []).slice(0, 500).filter(b => b?.type === 'tool_call' && token(b.toolCall?.id))
      .map(b => ({ id: token(b.toolCall.id), name: token(b.toolCall.name),
        server_side: b.toolCall.serverSide === true,
        has_output: Object.prototype.hasOwnProperty.call(b.toolCall, 'output') }));
  }

  // The newest asked question record before `order` that no receipt has answered yet. `receipts`
  // is the same forward-built list, so a receipt already counted cannot be claimed twice, and a
  // later round of the SAME question id is found before its own earlier round.
  function openQuestionAt(questions, receipts, order) {
    for (let i = questions.length - 1; i >= 0; i--) {
      const q = questions[i];
      if (!(q.order < order) || q.v !== 1 || q.event !== 'asked') continue;
      if (receipts.some(r => r.questionId === q.questionId && r.order > q.order)) continue;
      return q.questionId;
    }
    return '';
  }
  const CONTENT_CAPS = { text: 8000, detail: 200, output: 2000, messages: 100, tools: 500, budget: 150000 };
  const TODO_CAPS = { items: 100, text: 500, output: 60000 };
  function normalizeNativeTodoItems(value) {
    if (!Array.isArray(value) || value.length > TODO_CAPS.items) return null;
    const ids = new Set(), out = [];
    for (const item of value) {
      if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !/^[1-9]\d{0,15}$/.test(item.id)
        || ids.has(item.id) || typeof item.text !== 'string' || typeof item.completed !== 'boolean') return null;
      ids.add(item.id); out.push({ id: item.id, text: item.text.slice(0, TODO_CAPS.text), completed: item.completed });
    }
    return out;
  }
  // Retained first-party ABI: YO writes {id,text,completed}; ZO formats the
  // native tool result; todos_updated writes the same list to chats[chatId].
  // Never parse task IDs or completion state out of a model's prose.
  function nativeTodoResult(items) {
    return items.length ? 'Current todos:\n' + items.map(item => `${item.id}. [${item.completed ? 'x' : ' '}] ${item.text}`).join('\n') : 'Todo list is empty.';
  }
  function captureNativeTodoAction(raw) {
    if (!raw || !uuid(raw.chatId)) return null;
    if (raw.type === 'SHARED_SET_CHAT_TODOS') {
      const items = normalizeNativeTodoItems(raw.todos);
      return items ? { type: raw.type, chat_id: raw.chatId, items } : null;
    }
    if (raw.type === 'SHARED_ADD_STREAMING_TOOL_CALL' && raw.payload?.name === 'update_todos' && token(raw.payload.id))
      return { type: raw.type, chat_id: raw.chatId, tool_call_id: raw.payload.id };
    if (raw.type === 'SHARED_UPDATE_STREAMING_TOOL_RESULT' && token(raw.toolCallId) && typeof raw.output === 'string'
      && raw.output.length <= TODO_CAPS.output) return { type: raw.type, chat_id: raw.chatId, tool_call_id: raw.toolCallId, output: raw.output };
    return null;
  }
  function normalizeNativeTodoRef(value, refs) {
    const tool = refs?.tools?.find(tool => tool.id === value?.tool_call_id && tool.name === 'update_todos' && tool.has_output);
    return value && value.query_message_id === refs?.query_message_id && tool && value.source_kind === 'native-update-todos-result'
      ? { query_message_id: value.query_message_id, tool_call_id: value.tool_call_id, source_kind: value.source_kind } : null;
  }
  function createNativeTodoCapture() {
    const chats = new Map();
    function observe(observation, chat, action) {
      const refs = observation?.content_refs, query = refs?.query_message_id, cid = observation?.conversation_id;
      if (!refs || !query || !cid || observation.source_available !== true) { if (cid) chats.delete(cid); return null; }
      let state = chats.get(cid);
      if (!state || state.query !== query) { state = {query,calls:new Map(),pending:null,approved:null};chats.set(cid,state); }
      while (chats.size > 100) chats.delete(chats.keys().next().value);
      // The native client's KK batch includes streaming tool starts. Those
      // updates notify the project subscriber without the synchronous wrapper
      // action, while todos_updated and tool_result still name their writes.
      // Observe the exact in-progress tool IDs before either write; a cold
      // completed list or a write/result callback cannot manufacture a start.
      if (observation.action == null && observation.native_streaming === true
        && observation.native_query_message_id === query) {
        for (const tool of refs.tools || []) if (tool.name === 'update_todos'
          && tool.scope === 'streaming' && tool.has_output === false && token(tool.id)) {
          state.calls.set(tool.id, true);
          while (state.calls.size > 32) state.calls.delete(state.calls.keys().next().value);
        }
      }
      if (action?.chat_id === observation.chat_id) {
        if (action.type === 'SHARED_ADD_STREAMING_TOOL_CALL') {
          const own = refs.tools.find(tool => tool.id === action.tool_call_id && tool.name === 'update_todos' && !tool.has_output && tool.scope === 'streaming');
          if (own) { state.calls.set(own.id,true);while(state.calls.size>32)state.calls.delete(state.calls.keys().next().value); }
        } else if (action.type === 'SHARED_SET_CHAT_TODOS') {
          const own = refs.tools.filter(tool => state.calls.has(tool.id) && tool.name === 'update_todos' && !tool.has_output && tool.scope === 'streaming');
          const written = normalizeNativeTodoItems(chat?.todos);
          state.pending = own.length === 1 && written && JSON.stringify(written) === JSON.stringify(action.items)
            ? {tool:own[0].id,items:written} : null;
        } else if (action.type === 'SHARED_UPDATE_STREAMING_TOOL_RESULT') {
          const own = refs.tools.find(tool => tool.id === action.tool_call_id && tool.name === 'update_todos' && tool.has_output);
          const written = normalizeNativeTodoItems(chat?.todos), pending = state.pending;
          if (own && state.calls.has(own.id) && pending?.tool === own.id && written
            && JSON.stringify(written) === JSON.stringify(pending.items) && action.output === nativeTodoResult(written)) {
            state.approved = {query_message_id:query,tool_call_id:own.id,source_kind:'native-update-todos-result',items:written};
          }
          state.calls.delete(action.tool_call_id);state.pending=null;
        }
      }
      return state.approved && normalizeNativeTodoRef(state.approved,refs)
        ? {...state.approved,items:state.approved.items.map(item=>({...item}))} : null;
    }
    return {observe,clear:()=>chats.clear()};
  }
  const text = (v, max) => typeof v === 'string' ? v.trim().slice(0, max) : '';
  function bodyText(value) {
    if (typeof value === 'string') return value;
    return (Array.isArray(value) ? value : []).filter(b => b?.type === 'text' || b?.type === 'input_text' || b?.type === 'output_text')
      .map(b => typeof b.text === 'string' ? b.text : '').filter(Boolean).join('\n\n');
  }
  function toolValue(value, max) {
    if (typeof value === 'string') return text(value, max);
    if (value === null || value === undefined || typeof value !== 'object' || Array.isArray(value) && !value.length
      || !Array.isArray(value) && !Object.keys(value).length) return '';
    try { return text(JSON.stringify(value), max); } catch (_) { return ''; }
  }
  function actualOutput(value) {
    if (typeof value === 'string') return text(value, CONTENT_CAPS.output);
    if (!value || typeof value !== 'object' || ['pending','running','loading','streaming','queued'].includes(String(value.status || '').toLowerCase())) return '';
    const stack = [value], seen = new Set(); let meaningful = false;
    for (let i = 0; stack.length && i < 128; i++) {
      const item = stack.pop();
      if (typeof item === 'string' && item.trim() || typeof item === 'boolean' || typeof item === 'number' && Number.isFinite(item)) { meaningful = true; break; }
      if (!item || typeof item !== 'object' || seen.has(item)) continue;
      seen.add(item); stack.push(...Object.values(item).slice(0, 32));
    }
    return meaningful ? toolValue(value, CONTENT_CAPS.output) : '';
  }
  const QUESTION_CAPS = { count: 12, options: 16, text: 300, header: 80, label: 120, description: 160, answer: 600 };
  const nativeTime = v => typeof v === 'string' && Number.isFinite(Date.parse(v)) ? new Date(Date.parse(v)).toISOString() : '';
  function questionSpec(spec) {
    if (!spec || !Array.isArray(spec.questions)) return [];
    const out = [], ids = new Set();
    for (const q of spec.questions.slice(0, QUESTION_CAPS.count)) {
      const id = token(q?.id), question = text(q?.question || q?.title, QUESTION_CAPS.text);
      if (!id || ids.has(id) || !question) return [];
      ids.add(id);
      const row = { id, question, native_kind: token(q.kind) };
      if (typeof q.multiSelect === 'boolean') row.multi = q.multiSelect;
      else if (typeof q.allow_multiple === 'boolean') row.multi = q.allow_multiple;
      const options = (Array.isArray(q.options) ? q.options : []).slice(0, QUESTION_CAPS.options).map(o => {
        const label = text(typeof o === 'string' ? o : o?.label || o?.title, QUESTION_CAPS.label);
        const description = typeof o === 'object' ? text(o?.description, QUESTION_CAPS.description) : '';
        return label ? { label, ...(description ? { description } : {}) } : null;
      }).filter(Boolean);
      if (options.length) row.options = options;
      out.push(row);
    }
    return out;
  }
  function normalizeRichQuestions(value) {
    if (!Array.isArray(value) || value.length > QUESTION_CAPS.count) return null;
    const out = [], ids = new Set();
    for (const q of value) {
      if (!token(q?.id) || ids.has(q.id) || !text(q.question, QUESTION_CAPS.text)
        || q.options !== undefined && (!Array.isArray(q.options) || q.options.length > QUESTION_CAPS.options)) return null;
      ids.add(q.id); const row = { id: q.id, question: text(q.question, QUESTION_CAPS.text), native_kind: token(q.native_kind) };
      if (typeof q.multi === 'boolean') row.multi = q.multi;
      if (q.options?.length) row.options = q.options.map(o => ({ label: text(o?.label, QUESTION_CAPS.label),
        ...(text(o?.description, QUESTION_CAPS.description) ? { description: text(o.description, QUESTION_CAPS.description) } : {}) })).filter(o => o.label);
      out.push(row);
    }
    return out;
  }
  function questionContentRefs(messages, queryAt) {
    const questions = [], receipts = [], records = new Set(), messageIds = new Set();
    for (let i = queryAt + 1; i < messages.length; i++) {
      const m = messages[i], q = m?.kind === 'question-record' ? m.questionRecord : null;
      if (q) {
        if (q.v !== 1 || q.event !== 'asked' || !token(q.questionId) || !token(q.askTurnId)
          || !token(m.id) || !Number.isInteger(q.round) || q.round < 1 || q.round > 50) continue;
        const queryMs = Date.parse(messages[queryAt]?.timestamp || ''), askedMs = Date.parse(q.askedAt || '');
        if (Number.isFinite(queryMs) && Number.isFinite(askedMs) && askedMs < queryMs) continue;
        const key = q.questionId + ':' + q.round;
        if (records.has(key) || messageIds.has(m.id) || questions.length >= MAX_QUESTIONS) return null;
        records.add(key); messageIds.add(m.id);
        questions.push({ question_id: q.questionId, round: q.round, ask_turn_id: q.askTurnId,
          message_id: m.id, order: i, asked_at: nativeTime(q.askedAt) });
      }
      const receipt = m?.role === 'user' && m.kind === 'question-receipt' ? m.questionReceipt : null;
      if (!receipt || !token(m.id)) continue;
      const named = token(receipt.questionId);
      if (!named && !(typeof receipt.path === 'string' && receipt.path)) continue;
      const candidates = questions.filter(q => q.order < i && (!named || q.question_id === named)
        && !receipts.some(a => a.record_id === q.message_id));
      // An unnamed native path receipt is attributable only to one open form.
      if (!named && candidates.length !== 1) continue;
      const chosen = candidates.at(-1);
      if (!chosen || receipts.length >= MAX_QUESTIONS || messageIds.has(m.id)) continue;
      messageIds.add(m.id); receipts.push({ question_id: chosen.question_id, round: chosen.round, ask_turn_id: chosen.ask_turn_id,
        record_id: chosen.message_id, message_id: m.id, order: i, answered_at: nativeTime(m.timestamp) });
    }
    return { questions, receipts };
  }
  function boundedAnswer(v, depth = 0) {
    if (typeof v === 'string') return text(v, QUESTION_CAPS.answer);
    if (typeof v === 'boolean' || typeof v === 'number' && Number.isFinite(v)) return v;
    if (!v || typeof v !== 'object' || depth > 2) return null;
    if (Array.isArray(v)) return v.slice(0, 16).map(x => boundedAnswer(x, depth + 1));
    const out = Object.create(null);
    for (const [k, x] of Object.entries(v).slice(0, 16)) if (token(k)) out[k] = boundedAnswer(x, depth + 1);
    return out;
  }
  function receiptAnswers(payload, questions) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return {};
    const out = Object.create(null);
    for (const q of questions) if (Object.prototype.hasOwnProperty.call(payload, q.id)) {
      const v = boundedAnswer(payload[q.id]);
      if (v !== null) out[q.id] = text(typeof v === 'string' ? v : JSON.stringify(v), QUESTION_CAPS.answer);
    }
    return out;
  }
  function contentReferences(chat, userId) {
    const messages = Array.isArray(chat.messages) ? chat.messages : [];
    let queryAt = -1;
    for (let i = 0; i < messages.length; i++) if (messages[i]?.role === 'user' && !['question-record','question-receipt'].includes(messages[i].kind)
      && token(messages[i].id)) queryAt = i;
    if (queryAt < 0) return null;
    const refs = [], tools = [], ids = new Set(), toolIds = new Set();
    const addTools = (blocks, messageId, scope) => {
      for (const t of structuralTools(blocks)) {
        if (toolIds.has(t.id)) return false;
        toolIds.add(t.id); tools.push({ ...t, message_id: messageId, scope });
      }
      return true;
    };
    for (let i = queryAt; i < messages.length; i++) {
      const m = messages[i];
      if (!m || !token(m.id) || !['user','assistant'].includes(m.role) || ['question-record','question-receipt'].includes(m.kind)) continue;
      if (ids.has(m.id) || refs.length >= CONTENT_CAPS.messages) return null;
      ids.add(m.id); refs.push({ id: m.id, role: m.role, order: i });
      if (m.role === 'assistant' && !addTools(m.contentBlocks, m.id, 'message')) return null;
    }
    // Streaming and its completed native message may briefly overlap. Only the
    // current native streaming blocks are read while the stream exists.
    if (chat.streaming) {
      tools.length = 0; toolIds.clear();
      if (!addTools(chat.streaming.blocks, '', 'streaming')) return null;
    }
    if (tools.length > CONTENT_CAPS.tools) return null;
    const questionRefs = questionContentRefs(messages, queryAt);
    if (!questionRefs) return null;
    return { query_message_id: messages[queryAt].id, native_user_message_id: userId, messages: refs, tools, ...questionRefs };
  }
  function normalizeContentRefs(value) {
    if (!value || !token(value.query_message_id) || !token(value.native_user_message_id)
      || !Array.isArray(value.messages) || value.messages.length > CONTENT_CAPS.messages
      || !Array.isArray(value.tools) || value.tools.length > CONTENT_CAPS.tools) return null;
    const messages = [], ids = new Set(), tools = [], toolIds = new Set();
    for (const m of value.messages) {
      if (!token(m?.id) || ids.has(m.id) || !['user','assistant'].includes(m.role) || order(m.order) < 0) return null;
      ids.add(m.id); messages.push({ id: m.id, role: m.role, order: m.order });
    }
    if (!messages.some(m => m.id === value.query_message_id && m.role === 'user')) return null;
    for (const t of value.tools) {
      if (!token(t?.id) || !token(t.name) || toolIds.has(t.id) || !['message','streaming'].includes(t.scope)
        || t.scope === 'message' && !messages.some(m => m.id === t.message_id && m.role === 'assistant')
        || t.scope === 'streaming' && t.message_id !== '') return null;
      toolIds.add(t.id); tools.push({ id: t.id, name: t.name, message_id: t.message_id, scope: t.scope,
        has_output: t.has_output === true, server_side: t.server_side === true });
    }
    const queryOrder = messages.find(m => m.id === value.query_message_id && m.role === 'user').order;
    const questions = [], receipts = [], records = new Set(), qids = new Set();
    if (value.questions !== undefined && (!Array.isArray(value.questions) || value.questions.length > MAX_QUESTIONS)
      || value.receipts !== undefined && (!Array.isArray(value.receipts) || value.receipts.length > MAX_QUESTIONS)) return null;
    for (const q of value.questions || []) {
      const key = q?.question_id + ':' + q?.round;
      if (!token(q?.question_id) || !token(q.ask_turn_id) || !token(q.message_id) || !Number.isInteger(q.round)
        || q.round < 1 || q.round > 50 || order(q.order) <= queryOrder || records.has(key) || qids.has(q.message_id) || ids.has(q.message_id)) return null;
      records.add(key); qids.add(q.message_id); questions.push({ question_id: q.question_id, round: q.round,
        ask_turn_id: q.ask_turn_id, message_id: q.message_id, order: q.order, asked_at: nativeTime(q.asked_at) });
    }
    const answered = new Set(), receiptIds = new Set();
    for (const a of value.receipts || []) {
      const q = questions.find(q => q.message_id === a?.record_id);
      if (!q || !token(a.message_id) || a.question_id !== q.question_id || a.round !== q.round
        || a.ask_turn_id !== q.ask_turn_id || order(a.order) <= q.order || answered.has(q.message_id) || receiptIds.has(a.message_id)) return null;
      answered.add(q.message_id); receiptIds.add(a.message_id); receipts.push({ question_id: q.question_id, round: q.round,
        ask_turn_id: q.ask_turn_id, record_id: q.message_id, message_id: a.message_id, order: a.order, answered_at: nativeTime(a.answered_at) });
    }
    return { query_message_id: value.query_message_id, native_user_message_id: value.native_user_message_id, messages, tools, questions, receipts };
  }
  function projectDesignContent(observation, chat, { streamOwned = observation?.action?.type === 'SHARED_START_STREAMING', nativeTodo = null } = {}) {
    const refs = observation.content_refs;
    if (!refs || !chat) return null;
    const queryAt = chat.messages?.findIndex(m => m.id === refs.query_message_id && m.role === 'user' && m.kind !== 'question-receipt');
    const actual = queryAt >= 0 ? questionContentRefs(chat.messages, queryAt) : null;
    if (!actual || JSON.stringify(actual.questions) !== JSON.stringify(refs.questions || [])
      || JSON.stringify(actual.receipts) !== JSON.stringify(refs.receipts || [])) return null;
    const messages = refs.messages.map(ref => {
      const m = chat.messages[ref.order];
      const nativeBody = Array.isArray(m.contentBlocks) && m.contentBlocks.length ? m.contentBlocks : m.content;
      return { ...ref, text: text(bodyText(nativeBody), CONTENT_CAPS.text) };
    });
    const tools = refs.tools.filter(ref => ref.scope !== 'streaming' || streamOwned).map(ref => {
      const blocks = ref.scope === 'streaming' ? chat.streaming?.blocks : chat.messages.find(m => m.id === ref.message_id)?.contentBlocks;
      const t = blocks?.find(b => b.type === 'tool_call' && b.toolCall?.id === ref.id)?.toolCall;
      const detail = toolValue(t?.args ?? t?.input, CONTENT_CAPS.detail), output = actualOutput(t?.output);
      return { id: ref.id, name: ref.name, message_id: ref.message_id, scope: ref.scope, detail,
        ...(ref.has_output && output ? { output } : {}) };
    });
    const questions = (refs.questions || []).map(ref => ({ ...ref, questions: questionSpec(chat.messages[ref.order]?.questionRecord?.spec) }));
    const receipts = (refs.receipts || []).map(ref => ({ ...ref, answers: receiptAnswers(chat.messages[ref.order]?.questionReceipt?.payload,
      questions.find(q => q.message_id === ref.record_id)?.questions || []) }));
    const content = { conversation_id: observation.conversation_id, project_id: observation.project_id, chat_id: observation.chat_id,
      native_user_message_id: observation.native_user_message_id, query_message_id: refs.query_message_id, messages, tools, questions, receipts,
      ...(nativeTitleRef(observation.chat_id,chat) ? { native_title: {...nativeTitleRef(observation.chat_id,chat),text:text(chat.title,500)} } : {}),
      ...(Array.isArray(observation._native_child_content) ? {children:observation._native_child_content} : {}),
      ...(chat.streaming && streamOwned ? { stream_text: text(bodyText(chat.streaming.blocks), CONTENT_CAPS.text) } : {}),
      ...(normalizeNativeTodoRef(nativeTodo,refs) && normalizeNativeTodoItems(nativeTodo.items) ? {native_todo:{...normalizeNativeTodoRef(nativeTodo,refs),items:normalizeNativeTodoItems(nativeTodo.items)}} : {}) };
    return JSON.stringify(content).length <= CONTENT_CAPS.budget ? content : null;
  }
  function normalizeDesignContent(value, observation) {
    const refs = normalizeContentRefs(observation?.content_refs);
    if (!refs || !value || value.conversation_id !== observation.conversation_id || value.project_id !== observation.project_id
      || value.chat_id !== observation.chat_id || value.native_user_message_id !== observation.native_user_message_id
      || value.query_message_id !== refs.query_message_id || refs.native_user_message_id !== observation.native_user_message_id
      || value.source_epoch !== observation.source_epoch || String(value.observation_sequence) !== String(observation.observation_sequence)
      || value.observed_at !== observation.observed_at || !Array.isArray(value.messages) || value.messages.length > CONTENT_CAPS.messages
      || !Array.isArray(value.tools) || value.tools.length > CONTENT_CAPS.tools) return null;
    const messages = [], tools = [], ids = new Set(), toolIds = new Set();
    for (const m of value.messages) {
      const ref = refs.messages.find(r => r.id === m?.id);
      if (!ref || ids.has(m.id) || ref.role !== m.role || ref.order !== m.order) return null;
      ids.add(m.id); messages.push({ ...ref, text: text(m.text, CONTENT_CAPS.text) });
    }
    for (const t of value.tools) {
      const ref = refs.tools.find(r => r.id === t?.id);
      if (!ref || toolIds.has(t.id) || ref.name !== t.name || ref.message_id !== t.message_id || ref.scope !== t.scope) return null;
      toolIds.add(t.id); tools.push({ id: ref.id, name: ref.name, message_id: ref.message_id, scope: ref.scope,
        detail: text(t.detail, CONTENT_CAPS.detail), ...(ref.has_output && text(t.output, CONTENT_CAPS.output) ? { output: text(t.output, CONTENT_CAPS.output) } : {}) });
    }
    const questions = [], receipts = [], questionIds = new Set(), receiptIds = new Set();
    if (value.questions !== undefined && (!Array.isArray(value.questions) || value.questions.length > MAX_QUESTIONS)
      || value.receipts !== undefined && (!Array.isArray(value.receipts) || value.receipts.length > MAX_QUESTIONS)) return null;
    const matches = (v, ref) => ref && Object.keys(ref).every(k => v[k] === ref[k]);
    for (const q of value.questions || []) {
      const ref = refs.questions.find(r => r.message_id === q?.message_id), rich = normalizeRichQuestions(q?.questions);
      const native = observation.questions?.find(r => r.message_id === ref?.message_id);
      if (!matches(q, ref) || questionIds.has(q.message_id) || !rich || !native || native.questionId !== ref.question_id
        || native.v !== 1 || native.event !== 'asked' || native.round !== ref.round || native.askTurnId !== ref.ask_turn_id || native.order !== ref.order) return null;
      questionIds.add(q.message_id); questions.push({ ...ref, questions: rich });
    }
    for (const a of value.receipts || []) {
      const ref = refs.receipts.find(r => r.message_id === a?.message_id), q = questions.find(q => q.message_id === ref?.record_id);
      const native = observation.question_receipts?.find(r => r.message_id === ref?.message_id);
      if (!matches(a, ref) || receiptIds.has(a.message_id) || !q || !native || native.questionId !== ref.question_id
        || native.order !== ref.order || !a.answers || typeof a.answers !== 'object' || Array.isArray(a.answers)
        || Object.keys(a.answers).some(id => !q.questions.some(q => q.id === id))) return null;
      receiptIds.add(a.message_id); const answers = Object.create(null);
      for (const [id, value] of Object.entries(a.answers)) if (typeof value === 'string') answers[id] = text(value, QUESTION_CAPS.answer);
      receipts.push({ ...ref, answers });
    }
    const out = { conversation_id: value.conversation_id, project_id: value.project_id, chat_id: value.chat_id,
      native_user_message_id: value.native_user_message_id, query_message_id: value.query_message_id,
      source_epoch: value.source_epoch, observation_sequence: String(value.observation_sequence), observed_at: value.observed_at, messages, tools, questions, receipts,
      ...(refs.tools.some(t => t.scope === 'streaming') || observation.native_streaming ? { stream_text: text(value.stream_text, CONTENT_CAPS.text) } : {}) };
    if(value.native_title!==undefined) {
      const ref=normalizeNativeTitleRef(value.native_title,value.chat_id),native=normalizeNativeTitleRef(observation.native_title_ref,value.chat_id);
      if(!ref || !native || JSON.stringify(ref)!==JSON.stringify(native) || !text(value.native_title.text,500))return null;
      out.native_title={...ref,text:text(value.native_title.text,500)};
    }
    if(value.children!==undefined) {
      if(!Array.isArray(value.children) || value.children.length>CHILD_CAP)return null;
      const refs=normalizeNativeChildren(observation.native_children,observation),ids=new Set();out.children=[];
      for(const child of value.children){if(!token(child?.id)||ids.has(child.id)||!refs.some(r=>r.id===child.id))return null;ids.add(child.id);
        const clean={id:child.id};for(const [key,cap]of[['name',120],['progress',8000],['final_text',8000]])if(child[key]!==undefined){if(typeof child[key]!=='string')return null;clean[key]=text(child[key],cap);}
        out.children.push(clean);
      }
    }
    if (value.native_todo !== undefined) {
      const ref=normalizeNativeTodoRef(value.native_todo,refs), structural=normalizeNativeTodoRef(observation.native_todo_ref,refs), items=normalizeNativeTodoItems(value.native_todo?.items);
      if (!ref || !structural || JSON.stringify(ref)!==JSON.stringify(structural) || !items) return null;
      out.native_todo={...ref,items};
    }
    return JSON.stringify(out).length <= CONTENT_CAPS.budget ? out : null;
  }

  function projectObservation(projectId, action, data) {
    if (!uuid(projectId) || !data || typeof data.chats !== 'object' || !data.chats) return [];
    if (data.projectId !== undefined && data.projectId !== projectId) return [];
    const cleanAction = structuralAction(action), out = [];
    const activeChat = uuid(data.viewState?.activeChatId);
    const ownsActive = activeChat && data.chats[activeChat] && (!data.chats[activeChat].id || data.chats[activeChat].id === activeChat);
    // The raw add that IS an answer receipt, kept beside the projected action so the per-chat
    // resolution below can mark it. `structuralAction` sees only the action and therefore cannot
    // name a gate the live payload does not carry; the message list can.
    const receiptPayload = action?.type === 'SHARED_ADD_MESSAGE' && action.payload
      && action.payload.role === 'user' && action.payload.kind === 'question-receipt' ? action.payload : null;
    for (const [chatId, chat] of Object.entries(data.chats).slice(0, 100)) {
      if (!uuid(chatId) || !chat || (chat.id !== undefined && chat.id !== chatId)) continue;
      const messages = Array.isArray(chat.messages) ? chat.messages : [];
      if (messages.length > MAX_MESSAGES) {
        out.push({ provider: 'claude', surface: 'design', project_id: projectId, chat_id: chatId,
          conversation_id: identity(projectId, chatId), source_available: false, source_error: 'message_bound' });
        continue;
      }
      let user = '', userOrder = -1, query = '', assistant = '', assistantOrder = -1, assistantMessage;
      const questions = [], questionReceipts = [];
      let invalidQuestion = false;
      for (let i = 0; i < messages.length; i++) {
        const m = messages[i];
        if (!m || !token(m.id)) continue;
        if (m.role === 'user' && m.kind !== 'question-record') { user = m.id; userOrder = i; }
        if (m.role === 'user' && !['question-record','question-receipt'].includes(m.kind)) query = m.id;
        if (m.role === 'assistant' && m.kind !== 'question-record') {
          assistant = m.id; assistantOrder = i; assistantMessage = m;
        }
        const q = m.kind === 'question-record' ? m.questionRecord : null;
        if (m.kind === 'question-record' && (!q || !token(q.questionId))) invalidQuestion = true;
        if (q && token(q.questionId)) questions.push({ v: q.v, event: token(q.event), questionId: token(q.questionId),
          round: Number.isSafeInteger(q.round) ? q.round : 0, askTurnId: token(q.askTurnId), message_id: m.id, order: i });
        // The LIVE page names NO question id on a receipt. The one literal SHARED_ADD_MESSAGE
        // producer in the page module builds `questionReceipt: { path, payload }` -- `path` being
        // the `.question.html` page the answer belongs to -- and the page's own consumer reads
        // `questionReceipt?.questionId` with a path-keyed fallback for exactly that reason
        // (`let e = n.questionReceipt?.questionId, r = n.questionReceipt ? e ? jV(...)
        // : TV(n.questionReceipt.path, n.questionReceipt.payload) : MV(n.content)`, module
        // desktop-auth-wait-CwwD1nEb.js, read 2026-09-23). A receipt keyed on `questionId` alone
        // therefore never projected live: the 04:37Z Design capture held gate `q_rus49r1wf3`, the
        // answer landed as a path receipt, no receipt was projected at all, and the resuming add
        // read `terminal_action_missing` between needs_input and working.
        // A path receipt still names its gate structurally, by ORDER. `ask_user_page` keeps ONE
        // question page open per chat -- "calling ask_user_page again replaces it", its own tool
        // description -- so the question a receipt answers is the newest asked record BEFORE it
        // that no earlier receipt already answered. That is the same order join `pendingQuestions`
        // already runs to decide whether a gate is still open, taken forwards. The path itself is
        // never published: only the question id, which `questions` and a gate's `request_id`
        // already carry. A receipt with neither a question id nor a path, and one with no open
        // question before it, resolve to nothing and are projected as nothing, exactly as before.
        const receipt = m.kind === 'question-receipt' && m.role === 'user' ? m.questionReceipt : null;
        const answers = !receipt ? '' : token(receipt.questionId)
          || (typeof receipt.path === 'string' && receipt.path ? openQuestionAt(questions, questionReceipts, i) : '');
        if (answers) questionReceipts.push({ questionId: answers, message_id: m.id, order: i });
      }
      // ...and the live receipt ADD is marked from the receipt this chat just resolved. The add
      // has to BE that exact message (`payload.id` equal to the projected receipt's `message_id`),
      // so an add carrying some other chat's or some other question's receipt gains nothing. The
      // marker is the gate's question id -- the same value `structuralAction` publishes when the
      // payload does carry `questionId`, and the same value `answerAdd` matches against the
      // `pending_gates` request_id the reducer is holding.
      let chatAction = cleanAction?.chatId === chatId ? cleanAction : null;
      if (chatAction && !chatAction.receipt && receiptPayload) {
        const answered = questionReceipts.find(r => r.message_id === token(receiptPayload.id));
        if (answered) chatAction = { ...chatAction, receipt: answered.questionId };
      }
      const afterUser = assistantOrder > userOrder && userOrder >= 0;
      const blocks = chat.streaming ? chat.streaming.blocks : afterUser ? assistantMessage?.contentBlocks : [];
      const overBound = Array.isArray(blocks) && blocks.length > 500;
      const contentRefs = contentReferences(chat, user);
      out.push({ provider: 'claude', surface: 'design', project_id: projectId, chat_id: chatId,
        conversation_id: identity(projectId, chatId), source_available: !invalidQuestion && !overBound,
        source_error: invalidQuestion ? 'invalid_question_record' : overBound ? 'structural_bound' : '',
        native_user_message_id: user, native_query_message_id: query, latest_assistant_message_id: assistant, assistant_after_user: afterUser,
        native_streaming: chat.streaming?.isLoading === true,
        native_error: !!chat.streaming?.error || (afterUser && Array.isArray(assistantMessage?.contentBlocks)
          && assistantMessage.contentBlocks.some(b => b?.type === 'error')),
        action: chatAction,
        tools: structuralTools(blocks), questions, question_receipts: questionReceipts,
        ...(contentRefs ? { content_refs: contentRefs } : {}),
        ...(nativeTitleRef(chatId,chat) ? { native_title_ref: nativeTitleRef(chatId,chat) } : {}),
        ...(ownsActive && chatId === activeChat ? { composer_active_chat_id: activeChat } : {}) });
    }
    return out;
  }

  // The composer's model control on the project route (U10; runbook claude-design-browser.md, "Design
  // model readback"): `button[data-cds="ModelSelector"]` holds exactly three spans, e.g.
  // ["Opus 5.5Medium", "Opus 5.5", "Medium"]: the model is spans[1], the effort spans[2], and spans[0]
  // is the two run together — the check that this is that control and not another shape. Only the
  // legacy effort-only projection is retained by default. Production MAIN requests the literal
  // selected model label only after its decoded active-chat and DOM identity guards agree.
  // This is a current composer setting with native label provenance, never an executed model slug.
  const EFFORT_WORDS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'extra', 'extended', 'standard'];
  // A selected model label is a Claude model family exactly as the composer renders it and its version
  // number: "Sonnet 5", "Opus 5.5", "Haiku 4.5", and a later "Sonnet 5.5" or "Opus 6" with no patch per
  // release. Anything else, including another family, a slug, Fable (which the capture tooling refuses
  // too, lib/claude_web_surface.js assertNativeClaudeModel) or a span read from the wrong position,
  // refuses the whole selector, effort included.
  const SELECTED_MODEL = /^(?:Opus|Sonnet|Haiku) [1-9]\d?(?:\.(?:0|[1-9]\d?))?$/;
  function normalizeModelSelector(value) {
    const word = value && typeof value === 'object' && typeof value.effort === 'string' ? value.effort.trim().toLowerCase() : '';
    if (!EFFORT_WORDS.includes(word)) return null;
    // Dated effort-only observations retain their original interpretation. New model tuples
    // require the exact native active-composer identity and a literal Claude family label.
    if (!value.model && !value.model_source && !value.model_label && !value.chat_id && !value.scope) return { effort: word };
    if (typeof value.model !== 'string' || !SELECTED_MODEL.test(value.model) || value.model_source !== 'native_composer_label'
      || value.scope !== 'selected_ui_composer' || !uuid(value.chat_id)
      || typeof value.model_label !== 'string' || value.model_label.length > 100
      || value.model_label.replace(/ /g, '').toLowerCase() !== (value.model + word).replace(/ /g, '').toLowerCase()) return null;
    return { model: value.model, effort: word, model_label: value.model_label,
      model_source: value.model_source, scope: value.scope, chat_id: value.chat_id };
  }
  function projectModelSelector(spans, { includeModel = false, chatId = '' } = {}) {
    if (!Array.isArray(spans) || spans.length !== 3) return null;
    const text = spans.map(span => typeof span === 'string' ? span.replace(/\s+/g, ' ').trim() : '');
    if (!text[1] || !text[2] || text[0].replace(/ /g, '') !== (text[1] + text[2]).replace(/ /g, '')) return null;
    return normalizeModelSelector({ effort: text[2], ...(includeModel ? { model: text[1], model_label: text[0],
      model_source: 'native_composer_label', scope: 'selected_ui_composer', chat_id: chatId } : {}) });
  }

  function normalizeDesignObservation(value) {
    if (!value || (value.provider !== undefined && value.provider !== 'claude')
      || (value.surface !== undefined && value.surface !== 'design')) return null;
    const conversation = identity(value.project_id, value.chat_id);
    if (!conversation || (value.conversation_id !== undefined && value.conversation_id !== conversation)) return null;
    const action = structuralAction(value.action);
    if (action && action.chatId !== value.chat_id) return null;
    const normalizedSelector = normalizeModelSelector(value.model_selector);
    const composerActive = uuid(value.composer_active_chat_id);
    const selector = normalizedSelector && (!normalizedSelector.model || normalizedSelector.chat_id === value.chat_id
      && composerActive === value.chat_id) ? normalizedSelector : null;
    const overflow = (Array.isArray(value.questions) && value.questions.length > MAX_QUESTIONS)
      || (Array.isArray(value.question_receipts) && value.question_receipts.length > MAX_QUESTIONS)
      || (Array.isArray(value.tools) && value.tools.length > 500);
    return { provider: 'claude', surface: 'design', project_id: value.project_id, chat_id: value.chat_id,
      conversation_id: conversation, source_available: !overflow && value.source_available === true,
      source_error: overflow ? 'structural_bound' : token(value.source_error), source_epoch: token(value.source_epoch),
      observation_sequence: ordinal(value.observation_sequence),
      observed_at: typeof value.observed_at === 'string' && Number.isFinite(Date.parse(value.observed_at)) ? value.observed_at : '',
      native_user_message_id: token(value.native_user_message_id),
      ...(Object.prototype.hasOwnProperty.call(value, 'native_query_message_id') ? { native_query_message_id: token(value.native_query_message_id) } : {}),
      latest_assistant_message_id: token(value.latest_assistant_message_id),
      assistant_after_user: value.assistant_after_user === true, native_streaming: value.native_streaming === true,
      native_error: value.native_error === true, action,
      ...(normalizeContentRefs(value.content_refs) ? { content_refs: normalizeContentRefs(value.content_refs) } : {}),
      ...(normalizeNativeTitleRef(value.native_title_ref,value.chat_id)?{native_title_ref:normalizeNativeTitleRef(value.native_title_ref,value.chat_id)}:{}),
      ...(value.native_child_update===true?{native_child_update:true}:{}),
      ...(typeof value.native_child_source_available==='boolean'?{native_child_source_available:value.native_child_source_available}:{}),
      ...(Array.isArray(value.native_children)?{native_children:normalizeNativeChildren(value.native_children,value)}:{}),
      ...(normalizeNativeTodoRef(value.native_todo_ref,normalizeContentRefs(value.content_refs)) ? {native_todo_ref:normalizeNativeTodoRef(value.native_todo_ref,normalizeContentRefs(value.content_refs))} : {}),
      tools: (Array.isArray(value.tools) ? value.tools : []).slice(0, 500).filter(t => token(t?.id)).map(t =>
        ({ id: token(t.id), name: token(t.name), has_output: t.has_output === true, server_side: t.server_side === true })),
      questions: (Array.isArray(value.questions) ? value.questions : []).slice(0, MAX_QUESTIONS).filter(q => token(q?.questionId) && order(q.order) >= 0)
        .map(q => ({ v: q.v === 1 ? 1 : 0, event: token(q.event), questionId: token(q.questionId), round: Number.isSafeInteger(q.round) ? q.round : 0,
          askTurnId: token(q.askTurnId), message_id: token(q.message_id), order: q.order })),
      question_receipts: (Array.isArray(value.question_receipts) ? value.question_receipts : []).slice(0, MAX_QUESTIONS)
        .filter(q => token(q?.questionId) && order(q.order) >= 0)
        .map(q => ({ questionId: token(q.questionId), message_id: token(q.message_id), order: q.order })),
      ...(composerActive === value.chat_id ? { composer_active_chat_id: composerActive } : {}),
      ...(selector ? { model_selector: selector } : {}) };
  }

  function pendingQuestions(obs) {
    const latest = new Map();
    for (const q of obs.questions) if (!latest.has(q.questionId) || latest.get(q.questionId).order < q.order) latest.set(q.questionId, q);
    const pending = [...latest.values()].filter(q => !obs.question_receipts.some(r => r.questionId === q.questionId && r.order > q.order));
    return { ambiguous: pending.some(q => q.v !== 1 || q.event !== 'asked'), gates: pending.filter(q => q.v === 1 && q.event === 'asked')
      .map(q => ({ kind: 'question', request_id: q.questionId, question_id: q.questionId, round: q.round, ask_turn_id: q.askTurnId })) };
  }

  function reduceDesignObservation(previous, value) {
    const obs = normalizeDesignObservation(value);
    if (!obs) return null;
    const prev = previous?.conversation_id === obs.conversation_id ? previous : null;
    const sameEpoch = !prev || prev.source_epoch === obs.source_epoch;
    const seq = obs.observation_sequence || String(BigInt(prev?.native_sequence || '0') + 1n);
    const { observed_at, ...semanticObservation } = obs;
    const fingerprint = JSON.stringify(semanticObservation);
    const priorSeq = BigInt(prev?.native_sequence || '0');
    if (prev && sameEpoch && BigInt(seq) < priorSeq) return prev;
    if (prev && sameEpoch && BigInt(seq) === priorSeq && prev._tracking?.fingerprint === fingerprint) return prev;
    const conflict = prev && sameEpoch && BigInt(seq) === priorSeq;
    const gap = prev && sameEpoch && BigInt(seq) > priorSeq + 1n;
    const sameUser = prev?.native_turn_id === obs.native_user_message_id;
    const carried = sameEpoch && sameUser ? prev?._tracking : null;
    let track = carried ? { ...carried } : { armed: false, baseline_assistant: '', error: false, start_observed: false, turn_sequence: '' };
    const snapshot = { provider: 'claude', surface: 'design', project_id: obs.project_id, chat_id: obs.chat_id,
      conversation_id: obs.conversation_id, source_kind: 'frontend_observation', source_epoch: obs.source_epoch,
      observation_sequence: seq, native_sequence: seq, native_turn_sequence: track.turn_sequence,
      native_turn_id: obs.native_user_message_id, native_assistant_id: '', native_state: 'unknown',
      source_available: obs.source_available, source_error: obs.source_error,
      updated_at: obs.observed_at, pending_gates: [], open_tool_count: 0 };
    // The model control's effort word as read beside this observation (U10); absent when not read.
    if (obs.model_selector) snapshot.model_selector = obs.model_selector;
    const finish = state => {
      if (state === 'unknown') track.terminal_assistant = '';
      if (['done', 'cancelled', 'error'].includes(state) && snapshot.native_assistant_id) {
        track.terminal_assistant = snapshot.native_assistant_id;
      }
      // A later native question can correct accepted success only with this exact generation's
      // retained terminal identity. A source gap, new query or native START discards that proof.
      snapshot.native_terminal_assistant_id = track.terminal_assistant || '';
      snapshot.native_state = state;
      snapshot.native_turn_sequence = track.turn_sequence;
      snapshot.native_start_observed = track.start_observed;
      snapshot.generating = state === 'working'; snapshot.needs_input = state === 'needs_input';
      snapshot.completion_signal = state === 'done'; snapshot.cancel_signal = state === 'cancelled';
      track.fingerprint = fingerprint;
      snapshot._tracking = track;
      return snapshot;
    };
    if (conflict || gap) {
      track.armed = false; snapshot.source_available = false;
      snapshot.source_error = conflict ? 'observation_conflict' : 'observation_gap';
      return finish('unknown');
    }
    if (!obs.source_available || !obs.native_user_message_id) {
      track.armed = false; snapshot.source_error ||= obs.source_available ? 'query_identity_missing' : 'source_unavailable';
      return finish('unknown');
    }
    const action = obs.action;
    const starts = action?.type === 'SHARED_START_STREAMING';
    // The native page adds the user's message and STARTS the generation as two separate actions,
    // and the add lands FIRST -- measured 2 ms ahead of SHARED_START_STREAMING on a same-chat
    // follow-up (2026-09-23 capture), 8 ms ahead on the banked first turn. At that add the
    // projection already names the NEW user message, `native_streaming` is still false, and the
    // retained state is the OLD turn's `done`, so nothing below could arm: `sameUser` is false, so
    // the track is fresh and `previousTerminal` cannot hold, and the observation fell all the way
    // to `terminal_action_missing`. The live row flickered to unknown between two turns, and the
    // recorder -- which only emits done_to_working across `done`->`working` -- saw
    // done->unknown->working and refused every follow-up capture.
    // A live add that NAMES the chat's newest user message IS the prompt, exactly as Cowork treats
    // the client `user` event, so arm the new turn on it. Everything that is not that add is
    // unchanged: a refresh, heartbeat or history re-post carries no action at all and still reads
    // unknown (a turn that finished while unobserved must never be recovered as working), and an
    // answer receipt's add deliberately projects NO messageId (see structuralAction above), so it
    // is never a prompt -- it resumes the SAME generation through `answerAdd` just below.
    const promptAdd = action?.type === 'SHARED_ADD_MESSAGE' && !sameUser
      && !!token(action.messageId) && action.messageId === obs.native_user_message_id;
    // ...and the receipt add is the twin of that prompt add. Answering the native choice card adds
    // a `role: 'user', kind: 'question-receipt'` message, which `projectObservation` lets become
    // `native_user_message_id` while `structuralAction` deliberately projects NO messageId for it.
    // That add clears the gate, so `pendingQuestions` is empty in the very same observation -- and
    // if the page has already stopped reporting `isLoading` (P06 recorded the outer narration
    // FINISHING while the choice form stayed open, and the receipt add and the following
    // SHARED_START_STREAMING are separate tapped actions, so each publishes its own observation)
    // nothing below could read it: `promptAdd` is false by design, the track is fresh because the
    // turn id just changed to the receipt's, and the row fell to `terminal_action_missing`. The
    // recorder saw needs_input -> unknown -> working, and `signalsFromTimeline` emits `continue`
    // only across needs_input -> working, so every Design question capture was refused.
    // A live add that IS the receipt answering a gate this track was holding is the resumption of
    // the same generation, exactly as the prompt add is the prompt: read `working` before START.
    // Everything structural, never text. FOUR joins have to hold, and an id-less add alone is not
    // one of them: the action must be a projected receipt add that NAMES a gate (`action.receipt`,
    // the questionId, never a message id); that gate must be one this armed track published as a
    // `pending_gates` request_id while it read `needs_input`, in the same epoch; the chat's newest
    // user message must be the receipt for that same gate; and it must have become the newest user
    // message in THIS observation (`!sameUser`, the same freshness `promptAdd` requires). So a
    // receipt for a question never pending here, an add whose payload is a receipt for some OTHER
    // question, an add whose payload id merely fails the token regex, a receipt with no prior
    // `needs_input`, an unarmed track, a new page epoch, and a bare refresh or history re-post
    // carrying no action at all are all excluded.
    const heldGates = prev && sameEpoch && prev.native_state === 'needs_input' && prev._tracking?.armed
      ? (prev.pending_gates || []).map(g => g.request_id) : [];
    // Two ways the add can be tied to the open gate, and they are disjoint by construction.
    // NAMED (the record is still in the message list): the add carries `receipt`, that question id
    // is one this armed track published as a pending_gates request_id while it read needs_input in
    // the same epoch, and the chat's newest user message is the receipt for that same gate.
    // SOLE (the page already dropped the record, which is what it did live): the add is
    // structurally a question receipt carrying no name, this track holds EXACTLY ONE gate, and the
    // observation no longer carries that gate's record at all -- so nothing here COULD name it and
    // there is exactly one question it can be the answer to ("One question page can be open per
    // chat; calling ask_user_page again replaces it"). An observation that still shows the record
    // never takes this branch: it must name the gate or resume nothing.
    // Neither branch admits an add that merely lacks an id. `receipt_add` is required in both, so
    // an add whose payload id simply fails the token regex, and a plain history re-post carrying
    // no action, reach this code and are refused exactly as before.
    const receiptAction = action?.type === 'SHARED_ADD_MESSAGE' && !sameUser
      && !token(action.messageId) && action.receipt_add === true;
    const answerAdd = receiptAction && (token(action.receipt)
      ? heldGates.includes(action.receipt)
        && obs.question_receipts.some(r => r.questionId === action.receipt
          && r.message_id === obs.native_user_message_id)
      : heldGates.length === 1 && !obs.questions.some(q => q.questionId === heldGates[0]));
    const previousTerminal = sameEpoch && sameUser && ['done', 'cancelled', 'error'].includes(prev?.native_state);
    if (previousTerminal && obs.native_streaming && !starts) {
      track.armed = false; snapshot.source_error = 'generation_start_missing';
      return finish('unknown');
    }
    if (starts || promptAdd || answerAdd || (obs.native_streaming && !track.armed && !previousTerminal)) {
      // One generation keeps ONE turn sequence. The add and the START that follows it are the same
      // turn, so the START must not restamp it: watch_tracker's `sameGeneration` joins on
      // epoch+turn id+turn sequence (lib/watch_tracker.js:1076), and a restamp would make a single
      // native turn look like two generations to it. Carrying the sequence is only possible when
      // the track is already armed, which requires the same epoch AND the same user message id.
      // The answer receipt is the one arming shape that deliberately does NOT carry: the receipt
      // IS the chat's newest user message, so `native_turn_id` changes with it, and the same
      // watch_tracker rule treats a NEW turn id at an UNCHANGED turn sequence as an OLDER
      // generation (lib/watch_tracker.js:1036) and drops the row as "predates the retained
      // selected-tab state". Restamping here is also exactly what the already-passing
      // isLoading-true receipt path has always done, so the four question variants agree.
      const continuing = track.armed ? track.turn_sequence : '';
      track = { armed: true, baseline_assistant: obs.latest_assistant_message_id, error: false,
        start_observed: starts, turn_sequence: continuing || seq };
    }
    if (track.armed && (obs.native_error || action?.error)) track.error = true;
    const questions = pendingQuestions(obs);
    snapshot.pending_gates = questions.gates;
    const unknownQuestionTool = obs.tools.some(t => ['ask_user', 'questions_v2'].includes(t.name)) && obs.questions.length === 0;
    snapshot.open_tool_count = obs.tools.filter(t => !t.has_output && !t.server_side).length;
    const isFinish = action?.type === 'SHARED_FINISH_STREAMING';
    const matchesFinish = isFinish && track.armed && token(action.messageId)
      && action.messageId !== track.baseline_assistant && obs.assistant_after_user
      && action.messageId === obs.latest_assistant_message_id;
    if (isFinish && !matchesFinish) { snapshot.source_error = 'finish_without_matching_generation'; return finish('unknown'); }
    if (matchesFinish) {
      snapshot.native_assistant_id = action.messageId;
      if (action.stopped === true) { track.armed = false; return finish('cancelled'); }
      if (track.error) { track.armed = false; return finish('error'); }
      if (action.turnEnd === 'quota_paused') { track.armed = false; snapshot.source_error = 'quota_paused'; return finish('unknown'); }
      if (!action.hasResultText) { track.armed = false; snapshot.source_error = 'interrupted'; return finish('unknown'); }
    }
    if (previousTerminal && !starts && ['cancelled', 'error'].includes(prev.native_state)) {
      snapshot.native_assistant_id = prev.native_assistant_id; return finish(prev.native_state);
    }
    if (questions.gates.length) return finish('needs_input');
    if (questions.ambiguous || unknownQuestionTool) { snapshot.source_error = 'question_state_unknown'; return finish('unknown'); }
    if (snapshot.open_tool_count && (matchesFinish || (previousTerminal && prev.native_state === 'done'))) {
      track.armed = false; snapshot.source_error = 'outstanding_tool'; return finish('unknown');
    }
    if (matchesFinish) { track.armed = false; return finish('done'); }
    // The armed prompt add -- and the armed answer receipt add that resumes a held gate -- is
    // working before the page reports `isLoading`: the START that sets it is the very next action.
    if (track.armed && (obs.native_streaming || promptAdd || answerAdd)) return finish('working');
    if (previousTerminal && !starts) { snapshot.native_assistant_id = prev.native_assistant_id; return finish(prev.native_state); }
    snapshot.source_error = 'terminal_action_missing';
    return finish('unknown');
  }

  function createDesignWatchStore() {
    const states = new Map();
    function ingest(observation) {
      const obs = normalizeDesignObservation(observation);
      if (!obs) return { ok: false, error: 'Invalid Design observation' };
      const state = reduceDesignObservation(states.get(obs.conversation_id), obs);
      states.set(obs.conversation_id, state);
      if (states.size > 100) states.delete(states.keys().next().value);
      const { _tracking, ...snapshot } = state;
      return { ok: true, snapshot };
    }
    return { ingest };
  }

  const CHILD_CAP = 100;
  let childCaptureOrdinal = 0;
  function nativeTitleRef(chatId, chat) {
    return uuid(chatId) && typeof chat?.title === 'string' && chat.title.trim()
      ? { chat_id: chatId, source_kind: 'native-chat-title', ...(typeof chat.titleIsGenerated === 'boolean' ? { is_generated: chat.titleIsGenerated } : {}) } : null;
  }
  function normalizeNativeTitleRef(value, chatId) {
    return value?.chat_id === chatId && value.source_kind === 'native-chat-title'
      && (value.is_generated === undefined || typeof value.is_generated === 'boolean')
      ? { chat_id: chatId, source_kind: value.source_kind, ...(typeof value.is_generated === 'boolean' ? { is_generated: value.is_generated } : {}) } : null;
  }
  function normalizeNativeChildren(value, observation) {
    if (!Array.isArray(value) || value.length > CHILD_CAP) return [];
    const query = observation?.native_query_message_id || observation?.content_refs?.query_message_id;
    const refs = observation?.content_refs, ids = new Set(), out = [];
    for (const child of value) {
      const parent = refs?.tools?.find(t => t.id === child?.parent_tool_id && ['ready_for_verification','fork_verifier_agent'].includes(t.name));
      if (!parent || !query || child.query_message_id !== query || !token(child.id) || ids.has(child.id)
        || child.chat_id !== observation.chat_id || child.viewport_key !== `${observation.chat_id}::verifier`
        || child.tool_name !== 'fork_verifier_agent' || child.source_kind !== 'native-task-registry'
        || !['pending','done','error','cancelled'].includes(child.status)
        || typeof child.viewport_active !== 'boolean' || child.status === 'pending' && !child.viewport_active) return [];
      ids.add(child.id); out.push({ id: child.id, chat_id: child.chat_id, parent_tool_id: child.parent_tool_id,
        query_message_id: query, viewport_key: child.viewport_key, tool_name: child.tool_name,
        source_kind: child.source_kind, status: child.status, viewport_active: child.viewport_active,
        ...(token(child.instance_id)?{instance_id:child.instance_id}:{}) });
    }
    return out;
  }
  // Only the audited passive accessors of the already loaded first-party module may be called: the
  // task registry's pending getter and listener, and the subagent viewport list's getter and listener.
  // A minified build renames exports and locals freely, so each role is the export whose source has
  // the audited shape up to renaming (one parameter, one registry accessor, no other call, assignment
  // or action), never a name alone: renamed exports are found, and a name now worn by another
  // function is not trusted.
  //   pending     function S_(e){let t=__(),n=Array.from(t.tasks.values()).filter(e=>e.status===`pending`);return e?n.filter(t=>t.chatId===e):n}
  //   tasks       function C_(e){let t=__();return t.listeners.add(e),()=>{t.listeners.delete(e)}}   (same registry accessor)
  //   views       function tb(){return Yy}   whose list another export reads by viewportKey (Yy.some(t=>t.viewportKey===e))
  //   viewEvents  function eb(e){return Jy.add(e),()=>Jy.delete(e)}   whose listener set no other export touches
  // The retained module (desktop-auth-wait-CgfZOpA5.js, 2026-10-01) has nine trivial getters and two
  // listener sets of the viewEvents shape; the pairings above leave exactly one of each. Each role must
  // match exactly one export, and that structural choice wins over any name. Only where the structure
  // leaves a role ambiguous or unpaired are the audited export names (qi/Ji/Di/ki) used, and only if
  // they themselves carry the four passive shapes. Anything else fails closed without calling a
  // function, and without affecting the independent project bridge observer.
  const NATIVE_ID = String.raw`[$A-Za-z_][$\w]*`, CHILD_SHAPE_MAX = 512, NATIVE_EXPORTS_MAX = 5000;
  const nativeShape = body => new RegExp(String.raw`^function\s*(?:${NATIVE_ID})?\s*` + body + String.raw`\s*;?\s*\}$`);
  const REGISTRY_PENDING = nativeShape(String.raw`\(\s*(${NATIVE_ID})\s*\)\s*\{\s*(?:let|const|var)\s+(${NATIVE_ID})\s*=\s*(${NATIVE_ID})(\(\s*\))?\s*,\s*(${NATIVE_ID})\s*=\s*Array\.from\(\s*\2\.tasks\.values\(\s*\)\s*\)\.filter\(\s*\(?\s*(${NATIVE_ID})\s*\)?\s*=>\s*\6\.status\s*===\s*(['"\x60])pending\7\s*\)\s*;?\s*return\s+\1\s*\?\s*\5\.filter\(\s*\(?\s*(${NATIVE_ID})\s*\)?\s*=>\s*\8\.chatId\s*===\s*\1\s*\)\s*:\s*\5`);
  const REGISTRY_LISTENER = nativeShape(String.raw`\(\s*(${NATIVE_ID})\s*\)\s*\{\s*(?:let|const|var)\s+(${NATIVE_ID})\s*=\s*(${NATIVE_ID})(\(\s*\))?\s*;?\s*return\s+\2\.listeners\.add\(\s*\1\s*\)\s*,\s*\(\s*\)\s*=>\s*(?:\{\s*\2\.listeners\.delete\(\s*\1\s*\)\s*;?\s*\}|\2\.listeners\.delete\(\s*\1\s*\))`);
  const LIST_GETTER = nativeShape(String.raw`\(\s*\)\s*\{\s*return\s+(${NATIVE_ID})`);
  const SET_LISTENER = nativeShape(String.raw`\(\s*(${NATIVE_ID})\s*\)\s*\{\s*return\s+(${NATIVE_ID})\.add\(\s*\1\s*\)\s*,\s*\(\s*\)\s*=>\s*(?:\{\s*\2\.delete\(\s*\1\s*\)\s*;?\s*\}|\2\.delete\(\s*\1\s*\))`);
  const mentions = (name, source) => new RegExp(String.raw`(?<![$\w])` + name.replace(/\$/g, '\\$') + String.raw`(?![$\w])`).test(source);
  const functionText = Object.getPrototypeOf(function nativeAccessor() {}).toString;
  function nativeFunctionExports(namespace) {
    if (!namespace || typeof namespace !== 'object') return [];
    let keys; try { keys = Object.getOwnPropertyNames(namespace); } catch (_) { return []; }
    const out = [];
    for (const key of keys.slice(0, NATIVE_EXPORTS_MAX)) {
      let f, source;
      try { f = Object.getOwnPropertyDescriptor(namespace, key)?.value; } catch (_) { continue; }
      if (typeof f !== 'function') continue;
      try { source = functionText.call(f); } catch (_) { continue; }
      if (typeof source === 'string') out.push({ key, f, source });
    }
    return out;
  }
  // [{key, source}] of a namespace's own function exports -> {pending, tasks, views, viewEvents} export keys, or null.
  function nativeChildRoles(entries) {
    const list = (Array.isArray(entries) ? entries : []).filter(e => e && typeof e.key === 'string' && typeof e.source === 'string');
    const short = list.filter(e => e.source.length <= CHILD_SHAPE_MAX);
    const matches = (shape, keep = () => true) => short.map(e => ({ e, m: shape.exec(e.source) })).filter(x => x.m && keep(x));
    const one = found => found.length === 1 ? found[0] : null;
    let found = null;
    const pending = one(matches(REGISTRY_PENDING));
    if (pending) {
      const tasks = one(matches(REGISTRY_LISTENER, x => x.m[3] === pending.m[3] && !!x.m[4] === !!pending.m[4]));
      const views = one(matches(LIST_GETTER, x => short.some(other => other !== x.e && /\.viewportKey\b/.test(other.source) && mentions(x.m[1], other.source))));
      const viewEvents = one(matches(SET_LISTENER, x => !short.some(other => other !== x.e && mentions(x.m[2], other.source))));
      if (tasks && views && viewEvents) found = { pending: pending.e.key, tasks: tasks.e.key, views: views.e.key, viewEvents: viewEvents.e.key };
    }
    const at = key => short.find(e => e.key === key);
    const audited = { pending: at('qi'), tasks: at('Ji'), views: at('Di'), viewEvents: at('ki') };
    const p = audited.pending && REGISTRY_PENDING.exec(audited.pending.source), t = audited.tasks && REGISTRY_LISTENER.exec(audited.tasks.source);
    const fixed = p && t && t[3] === p[3] && !!t[4] === !!p[4] && audited.views && LIST_GETTER.test(audited.views.source)
      && audited.viewEvents && SET_LISTENER.test(audited.viewEvents.source)
      ? { pending: 'qi', tasks: 'Ji', views: 'Di', viewEvents: 'ki' } : null;
    return found || fixed;
  }
  function createNativeChildCapture(namespace) {
    const exportsFound = nativeFunctionExports(namespace), roles = nativeChildRoles(exportsFound);
    if (!roles) return null;
    const role = key => exportsFound.find(e => e.key === key);
    const pending = role(roles.pending), tasks = role(roles.tasks), views = role(roles.views), viewEvents = role(roles.viewEvents);
    if (!pending || !tasks || !views || !viewEvents) return null;
    const captureOrdinal=++childCaptureOrdinal;
    const contexts = new Map(), retained = new Map(), retired = new Set(); let disposed = false, available = false, instance = 0;
    const field = (obj,key) => Object.getOwnPropertyDescriptor(obj || {},key)?.value;
    function setObservations(observations) {
      const next = new Map();
      for (const observation of observations || []) if (observation.source_available === true && observation.content_refs?.query_message_id
        && uuid(observation.project_id) && uuid(observation.chat_id)) next.set(observation.chat_id,observation);
      for (const [id, owned] of retained) if (next.get(owned.chat)?.content_refs?.query_message_id !== owned.query) { retired.add(id); retained.delete(id); }
      contexts.clear();for(const [id,observation]of next)contexts.set(id,observation);
      while(retired.size>500)retired.delete(retired.values().next().value);
    }
    function read(includeBody = false) {
      available=false; if (disposed) return new Map();
      let viewport;try { viewport=views.f(); } catch { return new Map(); }
      if (!Array.isArray(viewport) || viewport.length>CHILD_CAP) return new Map();
      available=true;
      for (const [chat,observation] of contexts) {
        let list;try { list=pending.f(chat); } catch { available=false;continue; }
        if (!Array.isArray(list) || list.length>CHILD_CAP) {available=false;continue;}
        for(const object of list) {
          const id=field(object,'id'),parent=field(object,'toolUseId');
          if (!token(id) || retired.has(id) || field(object,'chatId')!==chat || field(object,'toolName')!=='fork_verifier_agent'
            || field(object,'status')!=='pending' || !observation.content_refs.tools.some(t=>t.id===parent && ['ready_for_verification','fork_verifier_agent'].includes(t.name))
            || !viewport.some(v=>field(v,'viewportKey')===`${chat}::verifier`)) continue;
          const prior=retained.get(id),query=observation.content_refs.query_message_id;
          if(prior && (prior.object!==object || prior.chat!==chat || prior.parent!==parent || prior.query!==query)) {retired.add(id);retained.delete(id);continue;}
          if(!prior && retained.size<CHILD_CAP)retained.set(id,{object,chat,parent,query,instance:'native-task-instance-'+captureOrdinal+'-'+(++instance)});
        }
      }
      const result=new Map();
      for(const [id,own] of retained) {
        const observation=contexts.get(own.chat),status=field(own.object,'status');
        if(!observation || field(own.object,'id')!==id || field(own.object,'chatId')!==own.chat || field(own.object,'toolUseId')!==own.parent
          || field(own.object,'toolName')!=='fork_verifier_agent' || !['pending','done','error','cancelled'].includes(status)) continue;
        const active=viewport.some(v=>field(v,'viewportKey')===`${own.chat}::verifier`);
        // Missing viewport is loss, never a manufactured terminal.
        if(status==='pending' && !active)continue;
        const ref={id,chat_id:own.chat,parent_tool_id:own.parent,query_message_id:own.query,viewport_key:`${own.chat}::verifier`,
          tool_name:'fork_verifier_agent',source_kind:'native-task-registry',status,viewport_active:active,instance_id:own.instance};
        if(!normalizeNativeChildren([ref],observation).length)continue;
        const entry=result.get(own.chat)||{refs:[],content:[]};entry.refs.push(ref);
        if(includeBody){const body={id};for(const [key,native,cap]of[['name','label',120],['progress','progress',8000],['final_text','result',8000]]) {
          const value=field(own.object,native);if(typeof value==='string' && value.trim())body[key]=value.trim().slice(0,cap);
        }entry.content.push(body);}
        result.set(own.chat,entry);
      }
      return result;
    }
    function subscribe(callback) {
      if(disposed || typeof callback!=='function')return()=>{};
      const clean=[];try {for(const f of[tasks.f,viewEvents.f]){const stop=f(callback);if(typeof stop!=='function')throw Error('native unsubscribe');clean.push(stop);}}
      catch{for(const stop of clean)try{stop();}catch{};return()=>{};}
      return()=>{for(const stop of clean)try{stop();}catch{}};
    }
    // Request admission requires exactly one currently pending native task and
    // active viewport. The object stays local; only its opaque instance is sent.
    function requestOwner(chat) {
      const rows=read(false).get(chat)?.refs?.filter(r=>r.status==='pending' && r.viewport_active) || [];
      let viewport;try { viewport=views.f(); } catch { return null; }
      if(rows.length!==1 || !Array.isArray(viewport) || viewport.length>CHILD_CAP
        || viewport.filter(v=>field(v,'viewportKey')===`${chat}::verifier`).length!==1)return null;
      const ref=rows[0],own=retained.get(ref.id),context=contexts.get(chat);
      return own && context ? {ref,object:own.object,project_id:context.project_id} : null;
    }
    function requestOwnerCurrent(owner) {
      if(!owner || disposed)return false;
      read(false);
      const own=retained.get(owner.ref?.id),context=contexts.get(owner.ref?.chat_id);
      return available && own?.object===owner.object && own?.instance===owner.ref.instance_id
        && context?.content_refs?.query_message_id===owner.ref.query_message_id
        && read(false).get(owner.ref.chat_id)?.refs?.some(r=>r.id===owner.ref.id && r.instance_id===owner.ref.instance_id);
    }
    function requestOwners(){const result=new Map(),rows=read(false);let viewport;try{viewport=views.f();}catch{return result;}
      if(!available||!Array.isArray(viewport)||viewport.length>CHILD_CAP)return result;
      for(const [chat,entry]of rows){const pending=entry.refs.filter(r=>r.status==='pending'&&r.viewport_active);
        if(pending.length!==1||viewport.filter(v=>field(v,'viewportKey')===`${chat}::verifier`).length!==1)continue;
        const ref=pending[0],own=retained.get(ref.id),context=contexts.get(chat);if(own&&context)result.set(chat,{ref,object:own.object,project_id:context.project_id});
      }return result;
    }
    return {setObservations,read,requestOwner,requestOwners,requestOwnerCurrent,subscribe,get available(){return available;},clear(){available=false;contexts.clear();retained.clear();retired.clear();},dispose(){disposed=true;contexts.clear();retained.clear();retired.clear();}};
  }
  const api = { designProjectFromUrl, designConversationId: identity, structuralAction, projectObservation,
    normalizeDesignObservation, reduceDesignObservation, createDesignWatchStore,
    normalizeModelSelector, projectModelSelector, CONTENT_CAPS, QUESTION_CAPS, TODO_CAPS, normalizeNativeTodoItems,
    nativeTitleRef, normalizeNativeTitleRef, normalizeNativeChildren, nativeChildRoles, createNativeChildCapture, normalizeNativeTodoRef, nativeTodoResult, captureNativeTodoAction, createNativeTodoCapture, projectDesignContent, normalizeDesignContent };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.OrchestraDesignWatchSignals = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
