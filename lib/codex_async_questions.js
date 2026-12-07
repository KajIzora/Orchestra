'use strict';

// Async question delivery is not a blocking tool call. Its accepted:true result
// acknowledges the card; only a matching structured answer or the owning turn's
// native terminal resolves it, except on the Codex CLI, where a delivered question
// outlives its turn's own completion (see closeTurn). Shared by hook attention and
// transcript/feed readers.

// The Work parent test every Work rollout reader shares (no dependencies of its own), for
// isCodexAsyncParentRollout.
const { isChatGptWorkParentRollout } = require('./chatgpt_work_send_verify');

const TOOL = 'request_user_input_async';
const MAX_CALLS = 100;
const MAX_QUESTIONS = 10;
const MAX_JSON = 128 * 1024;

function object(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function id(value) {
  return typeof value === 'string' && value.trim().length <= 256 && !/[\u0000-\u001f]/.test(value)
    ? value.trim() : '';
}

function text(value, limit) {
  return typeof value === 'string' ? value.trim().slice(0, limit) : '';
}

function json(value) {
  if (typeof value !== 'string') return value;
  if (value.length > MAX_JSON) return null;
  try { return JSON.parse(value); } catch { return null; }
}

function time(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : 0;
  return typeof value === 'string' ? Date.parse(value) || 0 : 0;
}

function child(value) {
  return !!(id(value?.agent_id) || id(value?.agentId) || id(value?.parent_thread_id) ||
    value?.thread_source === 'subagent' || object(value?.source)?.subagent);
}

// The Codex CLI TUI (originator codex-tui; 0.162) has no answer control for an async question: it prints the question
// as transcript text and the user answers by typing into the running turn, which Codex delivers as a plain same-turn
// user message (UserPromptSubmit with the turn's own turn_id; the agent's clock sleep reports "interrupted by new
// input"). On that route a plain user message of the question's own turn, after its delivery, answers the turn's pending
// questions. Desktop and the extension answer with the <send_user_message_question_reply> envelope only.
// codex-cli 0.167.1 (live-cq-cli-01, 2026-11-12) also asks and ends the turn at once: the TUI keeps the printed
// questions on screen and the user's next message, a new turn, is the answer. There a delivered question stays pending
// past its turn's task_complete (hold-v2 "Which state wins": an agent waiting on the user is Blocked), and the first
// plain user message after that end answers it; a stop of the asking turn still withdraws it.
// Codex Desktop (originator "Codex Desktop"; ChatGPT.app 26.1106.51428, desk-cq-01, 2026-11-12) does the same with its
// card: the turn ends while the card stays open in the app, and the answer is the reply envelope as the first user
// message of a later turn, naming the call id and question index. There a delivered question outlives its turn's
// completion too (outliveTurn), answered by that envelope only (no plain replies). The 2026-09-30 probe that saw the
// card withdrawn at the turn's end no longer holds on this build. The editor plugin, Work and Chrome are unchanged.
const CODEX_CLI_ORIGINATOR = 'codex-tui';
const CODEX_DESKTOP_ORIGINATOR = 'Codex Desktop';
/** The async-question route a rollout header states: { plainReplies, outliveTurn } (both false for other products). */
function codexAsyncRouteForOriginator(originator) {
  return { plainReplies: originator === CODEX_CLI_ORIGINATOR,
    outliveTurn: originator === CODEX_CLI_ORIGINATOR || originator === CODEX_DESKTOP_ORIGINATOR };
}
function createCodexAsyncQuestionState({ sessionId, chromeParent = false, plainReplies = false, outliveTurn = false } = {}) {
  return {
    sessionId: id(sessionId), currentTurnId: '', currentTurnAt: 0, excluded: false, chromeParent: chromeParent === true,
    plainReplies: plainReplies === true, outliveTurn: outliveTurn === true || plainReplies === true,
    calls: new Map(), terminalTurns: new Map(), terminalBefore: 0, evictedCallBefore: 0,
  };
}

function sessionMatches(state, sessionId) {
  if (sessionId && state.sessionId && sessionId !== state.sessionId) return false;
  if (!state.sessionId && sessionId) state.sessionId = sessionId;
  return !!state.sessionId && !state.excluded;
}

function setTurn(state, turnId, at) {
  if (turnId && (!state.currentTurnId || at >= state.currentTurnAt)) {
    state.currentTurnId = turnId;
    state.currentTurnAt = at;
  }
}

function questionsOf(value) {
  const questions = object(json(value))?.questions;
  if (!Array.isArray(questions)) return [];
  return questions.slice(0, MAX_QUESTIONS).flatMap((question, question_index) => {
    const title = text(question?.title, 4000);
    if (!title) return [];
    const options = (Array.isArray(question.options) ? question.options : [])
      .slice(0, 20).map((option) => text(option, 1000)).filter(Boolean);
    return [{ question_index, question: { title, options }, status: 'candidate' }];
  });
}

function transition(call, question, type, at, extras = {}) {
  return {
    type, session_id: call.session_id, turn_id: call.turn_id, call_id: call.call_id,
    question_index: question.question_index,
    question: { title: question.question.title, options: [...question.question.options] },
    at, opened_at: question.at ?? call.at, ...extras,
  };
}

function settled(call) {
  return call.rejected || call.closed || call.questions.every((q) => q.status === 'answered' || q.status === 'closed');
}

function stage(state, turnId, callId, value, at) {
  if (!state.sessionId || !turnId || !callId || state.terminalTurns.has(turnId) ||
      (state.terminalBefore > 0 && at <= state.terminalBefore)) return null;
  const existing = state.calls.get(callId);
  if (existing) return existing.turn_id === turnId ? existing : null;
  if (state.evictedCallBefore > 0 && at <= state.evictedCallBefore) return null;
  const questions = questionsOf(value);
  if (!questions.length) return null;
  if (state.calls.size >= MAX_CALLS) {
    const removable = [...state.calls.entries()].find(([, call]) => settled(call));
    // Never silently discard a still-open question to make room. At the bound,
    // unknown calls fail closed; settled tombstone eviction retains a time fence.
    if (!removable) return null;
    state.calls.delete(removable[0]);
    state.evictedCallBefore = Math.max(state.evictedCallBefore, removable[1].at);
  }
  const call = { session_id: state.sessionId, turn_id: turnId, call_id: callId, at, questions };
  state.calls.set(callId, call);
  setTurn(state, turnId, at);
  return call;
}

function deliver(state, call, at) {
  if (!call || call.rejected || call.closed || state.terminalTurns.has(call.turn_id)) return [];
  const transitions = [];
  for (const question of call.questions) {
    if (question.status !== 'candidate') continue;
    question.status = 'pending';
    question.at = at;
    transitions.push(transition(call, question, 'opened', at));
  }
  return transitions;
}

function answerText(value) {
  // An empty string is still an explicitly submitted answer. Missing/non-text
  // answers are not acknowledgments and must not silently resolve the question.
  return typeof value === 'string' ? value.slice(0, 8000) : null;
}

function replyItems(value) {
  if (typeof value !== 'string' || value.length > MAX_JSON) return [];
  // Require the whole user message to be the transport envelope. Mentioning or
  // quoting this protocol in ordinary prose is not a submitted question answer.
  const match = value.trim().match(/^<send_user_message_question_reply>\s*([\s\S]*?)\s*<\/send_user_message_question_reply>$/);
  const rows = match && json(match[1]);
  return Array.isArray(rows) ? rows.slice(0, MAX_CALLS) : [];
}

function isCodexAsyncQuestionReply(value) {
  // Classification only: malformed/unmatched envelopes are still protocol
  // traffic, not a new human prompt. The reducer validates their identities.
  return typeof value === 'string' && value.trim().startsWith('<send_user_message_question_reply>') &&
    value.trim().endsWith('</send_user_message_question_reply>');
}

function answer(state, value, turnId, at) {
  const transitions = [];
  for (const row of replyItems(value)) {
    const tuple = json(row?.questionItemId);
    if (!Array.isArray(tuple) || tuple.length !== 3 || tuple[0] !== TOOL ||
        !id(tuple[1]) || !Number.isInteger(tuple[2]) || tuple[2] < 0 || tuple[2] >= MAX_QUESTIONS) continue;
    const call = state.calls.get(tuple[1]);
    const outlived = !!call?.outlived_at && at >= call.outlived_at;
    if (!call || call.rejected || call.closed || (!outlived && state.terminalTurns.has(call.turn_id)) ||
        (!outlived && turnId && turnId !== call.turn_id) || at < call.at) continue;
    const question = call.questions.find((q) => q.question_index === tuple[2]);
    const submitted = answerText(row.answer);
    if (!question || submitted === null || !['candidate', 'pending'].includes(question.status)) continue;
    // A matched answer can race the accepted/delivery alias after a PreToolUse.
    // Retain it as answered so that the delayed delivery cannot reopen the card.
    question.status = 'answered';
    question.answer = submitted;
    transitions.push(transition(call, question, 'answered', at, { answer: submitted }));
  }
  return transitions;
}

// A message that is one injected wrapper (<environment_context>, <heartbeat>, <subagent_notification>, ...) is not the
// user's own message: it answers and closes nothing.
function wrapperMessage(text) {
  return /^<([A-Za-z_][\w-]*)>[\s\S]*<\/\1>$/.test(text.trim());
}

// Desktop route (outliveTurn, envelope answers): the first ordinary user message of a LATER turn closes any question
// still open from an ended turn. A plain `codex` TUI routed through the shared app-server daemon writes the Desktop
// header (measured 2026-10-14 on codex-cli 0.162) and its user answers in plain text; on the app the
// user moved on, or dismissed the card without an envelope. Envelopes still answer per question (answer()).
function closeOutlivedOnLaterMessage(state, turnId, at) {
  const transitions = [];
  for (const call of state.calls.values()) {
    if (!call.outlived_at || call.turn_id === turnId || at < call.outlived_at || call.closed || call.rejected) continue;
    call.closed = true;
    for (const question of call.questions) {
      if (question.status === 'pending') transitions.push(transition(call, question, 'closed', at, { reason: 'later_user_message' }));
      if (question.status === 'pending' || question.status === 'candidate') question.status = 'closed';
    }
  }
  return transitions;
}

function answerPlain(state, value, turnId, at) {
  const submitted = answerText(value);
  if (submitted === null || !submitted.trim() || isCodexAsyncQuestionReply(submitted) || wrapperMessage(submitted) || !turnId ||
      state.terminalTurns.has(turnId)) return [];
  if (!state.plainReplies) return state.outliveTurn ? closeOutlivedOnLaterMessage(state, turnId, at) : [];
  const transitions = [];
  for (const call of state.calls.values()) {
    // The asking turn's own message, or, once that turn has ended with its question open (closeTurn), the next one.
    const ownTurn = call.turn_id === turnId;
    const afterItsEnd = !ownTurn && !!call.outlived_at && at >= call.outlived_at;
    if ((!ownTurn && !afterItsEnd) || call.rejected || call.closed || at < call.at) continue;
    for (const question of call.questions) {
      // Only a delivered question (pending) is on screen to be answered; a candidate the tool never accepted is not.
      if (question.status !== 'pending' || at < (question.at || call.at)) continue;
      question.status = 'answered';
      question.answer = submitted;
      transitions.push(transition(call, question, 'answered', at, { answer: submitted, plain_reply: true }));
    }
  }
  return transitions;
}

function answerUser(state, value, turnId, at) {
  return isCodexAsyncQuestionReply(value) ? answer(state, value, turnId, at) : answerPlain(state, value, turnId, at);
}

function closeTurn(state, turnId, at, reason) {
  if (!turnId || state.terminalTurns.has(turnId)) return [];
  state.terminalTurns.set(turnId, at);
  if (state.terminalTurns.size > MAX_CALLS) {
    const [oldTurn, oldAt] = state.terminalTurns.entries().next().value;
    state.terminalTurns.delete(oldTurn);
    state.terminalBefore = Math.max(state.terminalBefore, oldAt);
  }
  const transitions = [];
  for (const call of state.calls.values()) {
    if (call.turn_id !== turnId) continue;
    // Codex CLI and Codex Desktop (outliveTurn): the turn's own completion withdraws nothing on screen. A delivered
    // question stays pending until it is answered (the CLI's next message, Desktop's reply envelope); only a candidate
    // the tool never accepted closes.
    if (reason === 'turn_completed' && state.outliveTurn && call.questions.some((q) => q.status === 'pending')) {
      call.outlived_at = at;
      for (const question of call.questions) if (question.status === 'candidate') question.status = 'closed';
      continue;
    }
    call.closed = true;
    for (const question of call.questions) {
      if (question.status === 'pending') transitions.push(transition(call, question, 'closed', at, { reason }));
      if (question.status === 'pending' || question.status === 'candidate') question.status = 'closed';
    }
  }
  return transitions;
}

function consumeCodexAsyncHook(state, body, absMs) {
  if (!object(body) || child(body) || !sessionMatches(state, id(body.session_id) || id(body.thread_id))) return [];
  const hookAck = body.tool_name === TOOL ? object(json(body.tool_response)) : null;
  const owningHookTurn = state.currentTurnId && !state.terminalTurns.has(state.currentTurnId)
    ? state.currentTurnId : id(body.turn_id) || state.currentTurnId;
  if (state.chromeParent && !chromeProofAttribution(state, body, [body, ...(hookAck ? [hookAck] : [])], owningHookTurn,
      id(body.tool_use_id) || id(body.call_id))) return [];
  const event = body.hook_event_name || body.event_name || body.event;
  const at = time(absMs ?? body.timestamp);
  const turnId = id(body.turn_id) || state.currentTurnId;
  if (event === 'UserPromptSubmit') return isCodexAsyncQuestionReply(body.prompt) ? answer(state, body.prompt, turnId, at)
    : answerPlain(state, body.prompt, turnId, at);
  if (!['PreToolUse', 'PostToolUse'].includes(event) || body.tool_name !== TOOL) return [];
  const callId = id(body.tool_use_id) || id(body.call_id);
  const call = stage(state, turnId, callId, body.tool_input, at);
  if (event === 'PreToolUse' || !call) return [];
  const result = object(json(body.tool_response));
  if (result?.accepted === true) return deliver(state, call, at);
  if (result?.accepted === false && call.questions.every((q) => q.status === 'candidate')) call.rejected = true;
  return [];
}

function contentText(content) {
  return (Array.isArray(content) ? content : [])
    .filter((part) => ['input_text', 'text', 'Text'].includes(part?.type) && typeof part.text === 'string')
    .map((part) => part.text).join('\n');
}

// Only native structural containers are inspected. Question text, arguments, assistant prose and
// arbitrary result bodies are never searched recursively for identity or refusal-looking words.
function chromeProofAttribution(state, payload, initialLayers, turnId, callId = '') {
  const layers = [...initialLayers];
  const seen = new Set(layers);
  const add = value => { if (!object(value) || seen.has(value) || layers.length >= 32) return false;
    seen.add(value); layers.push(value); return true; };
  for (let index = 0; index < layers.length; index++) {
    const layer = layers[index];
    for (const key of ['metadata', 'internal_chat_message_metadata_passthrough']) {
      if (Object.hasOwn(layer, key) && !add(layer[key])) return false;
    }
    if (Object.hasOwn(layer, 'retained_source')) {
      const retained = layer.retained_source;
      if (!add(retained) || retained.complete !== true || !add(retained.id)) return false;
      const messageId = payload.id ?? payload.item?.id;
      const role = payload.role ?? (payload.item?.type === 'AgentMessage' ? 'assistant' :
        payload.item?.type === 'UserMessage' ? 'user' : undefined);
      if (Object.hasOwn(retained.id, 'message_id') && retained.id.message_id !== messageId ||
          Object.hasOwn(retained.id, 'role') && retained.id.role !== role) return false;
    }
  }
  for (const layer of layers) {
    for (const key of ['invalid_attribution', 'invalidAttribution', 'is_subagent', 'isSubagent', 'client_authored', 'clientAuthored', 'is_error', 'isError']) {
      if (Object.hasOwn(layer, key) && layer[key] !== false) return false;
    }
    if (Object.hasOwn(layer, 'parentThreadId') && layer.parentThreadId !== null && layer.parentThreadId !== '' && layer.parentThreadId !== undefined) return false;
    if (!chromeParentIdentity(layer) || layer.host || layer.remote_host || layer.source === 'ssh' || layer.source === 'remote') return false;
    if (Object.hasOwn(layer, 'originator') && layer.originator !== CODEX_CHROME_ASYNC_ORIGINATOR) return false;
    for (const key of ['session_id', 'sessionId', 'thread_id', 'threadId', 'root_thread_id', 'rootThreadId', 'agent_thread_id', 'agentThreadId']) {
      if (Object.hasOwn(layer, key) && layer[key] !== state.sessionId) return false;
    }
    for (const key of ['session_ids', 'sessionIds', 'thread_ids', 'threadIds']) {
      if (Object.hasOwn(layer, key) && (!Array.isArray(layer[key]) || !layer[key].length ||
          layer[key].some(value => value !== state.sessionId))) return false;
    }
    for (const key of ['turn_id', 'turnId', 'root_turn_id', 'rootTurnId']) {
      if (Object.hasOwn(layer, key) && (!turnId || layer[key] !== turnId)) return false;
    }
    for (const key of ['turn_ids', 'turnIds', 'root_turn_ids', 'rootTurnIds']) {
      if (Object.hasOwn(layer, key) && (!turnId || !Array.isArray(layer[key]) || !layer[key].length ||
          layer[key].some(value => value !== turnId))) return false;
    }
    for (const key of ['call_id', 'callId', 'tool_use_id', 'toolUseId']) {
      if (Object.hasOwn(layer, key) && (!callId || layer[key] !== callId)) return false;
    }
  }
  return true;
}

function isCodexChromeAsyncRecordForState(state, record) {
  if (!state.chromeParent) return true;
  if (!object(record) || !object(record.payload)) return false;
  const p = record.payload;
  const start = record.type === 'event_msg' && p.type === 'task_started';
  const context = record.type === 'turn_context';
  const terminal = record.type === 'event_msg' && ['task_complete', 'turn_aborted'].includes(p.type);
  const call = record.type === 'response_item' && p.type === 'function_call' && p.name === TOOL;
  const ack = record.type === 'response_item' && p.type === 'function_call_output' ? object(json(p.output)) : null;
  const item = record.type === 'event_msg' && p.type === 'item_completed' ? object(p.item) : null;
  const delivery = item?.type === 'AgentMessage' && item.delivery === 'async';
  const user = item?.type === 'UserMessage' || record.type === 'response_item' && p.type === 'message' && p.role === 'user' ||
    record.type === 'event_msg' && p.type === 'user_message';
  if (record.type !== 'session_meta' && !start && !context && !terminal && !call && !delivery && !user &&
      !(ack && Object.hasOwn(ack, 'accepted'))) return true;
  const turnId = start ? id(p.turn_id) : context && !state.currentTurnId ? id(p.turn_id) : state.currentTurnId;
  if ((start || context || terminal || call || delivery || user || ack) && !turnId) return false;
  const callId = delivery ? id(item.id) : call || ack ? id(p.call_id) : '';
  if ((call || delivery || ack) && !callId) return false;
  const layers = [record, p, ...(item ? [item] : []), ...(ack ? [ack] : [])];
  return chromeProofAttribution(state, p, layers, turnId, callId);
}

function consumeCodexAsyncRecord(state, record) {
  if (!object(record) || record.type === 'subagent_transcript_line' || child(record)) return [];
  if (record.type === 'transcript_line') record = record.record;
  if (!object(record) || child(record) || !object(record.payload)) return [];
  const payload = record.payload;
  if (record.type === 'session_meta' && (state.chromeParent || payload.originator === CODEX_CHROME_ASYNC_ORIGINATOR)) {
    state.chromeParent = true;
    const meta = { surface: 'chrome', originator: payload.originator, thread_id: payload.id, is_subagent: false };
    if (!isCodexChromeAsyncNativeHeader(meta, JSON.stringify(record)) ||
        state.sessionId && state.sessionId !== payload.id) { state.excluded = true; return []; }
    if (!state.sessionId) state.sessionId = payload.id;
  }
  if (!isCodexChromeAsyncRecordForState(state, record)) return [];
  if (child(payload)) {
    if (record.type === 'session_meta') state.excluded = true;
    return [];
  }
  if (record.type === 'session_meta') {
    const nativeSession = id(payload.id) || id(payload.session_id);
    if (!sessionMatches(state, nativeSession)) state.excluded = true;
    else {
      const route = codexAsyncRouteForOriginator(payload.originator);
      if (route.plainReplies) state.plainReplies = true;
      if (route.outliveTurn) state.outliveTurn = true;
    }
    return [];
  }
  if (!sessionMatches(state, id(payload.thread_id) || id(payload.session_id) || id(record.session_id))) return [];
  const metadata = object(payload.internal_chat_message_metadata_passthrough);
  const at = time(record.timestamp) || time(payload.completed_at_ms) || time(payload.started_at_ms) ||
    (typeof metadata?.create_time === 'number' ? time(metadata.create_time * 1000) : 0);
  const explicitTurn = id(payload.turn_id) || id(metadata?.turn_id);
  const turnId = explicitTurn || state.currentTurnId;
  if ((record.type === 'event_msg' && payload.type === 'task_started') || record.type === 'turn_context') {
    setTurn(state, explicitTurn, at);
    return [];
  }
  if (record.type === 'event_msg' && ['task_complete', 'turn_aborted'].includes(payload.type)) {
    // Native turn_aborted may omit its turn id; the current native task_started
    // supplies that identity. Stop hooks/final_answer labels deliberately do not.
    if (!explicitTurn && (payload.type !== 'turn_aborted' || at < state.currentTurnAt)) return [];
    return closeTurn(state, turnId, at, payload.type === 'task_complete' ? 'turn_completed' : 'turn_aborted');
  }
  if (record.type === 'response_item') {
    if (payload.type === 'function_call' && payload.name === TOOL) {
      stage(state, turnId, id(payload.call_id), payload.arguments, at);
    } else if (payload.type === 'function_call_output' && object(json(payload.output))?.accepted === true) {
      const call = state.calls.get(id(payload.call_id));
      if (call?.turn_id === turnId) return deliver(state, call, at);
    } else if (payload.type === 'message' && payload.role === 'user') {
      return answerUser(state, contentText(payload.content), turnId, at);
    }
  } else if (record.type === 'event_msg' && payload.type === 'item_completed') {
    const item = object(payload.item);
    if (item?.type === 'AgentMessage' && item.delivery === 'async' && Array.isArray(item.questions)) {
      return deliver(state, stage(state, turnId, id(item.id), item, at), at);
    }
    if (item?.type === 'UserMessage') return answerUser(state, contentText(item.content), turnId, at);
  } else if (record.type === 'event_msg' && payload.type === 'user_message') {
    return answerUser(state, payload.message, turnId, at);
  }
  return [];
}

/**
 * Did this reply hook (a parent's UserPromptSubmit carrying the reply envelope) take a question of an EARLIER turn than
 * its own off the binding's pending list? `before` and `after` are the binding's pending questions just before and
 * after the attention service took the hook. Such a question was kept open past the asking turn's end (outliveTurn),
 * and a reply naming another turn is the first user message of a NEW native turn (Codex Desktop 26.1106, desk-cq-02/03:
 * task_started turn_trigger send_user_message_async_question, then this hook): the agent is in flight again. A reply
 * that answers nothing still pending (a late reply to a closed question) or answers its own turn's question is not.
 */
function codexAsyncReplyAnsweredEarlierTurn(body, before, after) {
  const turnId = id(body?.turn_id);
  if (!turnId || !Array.isArray(before) || !before.length) return false;
  const key = (q) => JSON.stringify([q.call_id, q.question_index]);
  const still = new Set((Array.isArray(after) ? after : []).map(key));
  return before.some((q) => q.turn_id && q.turn_id !== turnId && !still.has(key(q)));
}

function pendingCodexAsyncQuestions(state) {
  if (state.excluded) return [];
  const pending = [];
  for (const call of state.calls.values()) {
    for (const question of call.questions) {
      if (question.status !== 'pending') continue;
      const { type: _type, ...entry } = transition(call, question, 'opened', question.at);
      pending.push(entry);
    }
  }
  return pending;
}

/**
 * The Codex products whose parent rollouts can carry an async question Orchestra shows: Codex CLI,
 * Codex Desktop and the editor plugin (originator `codex_vscode`, watch surface `plugin`; Megalist
 * C19). One list, read by the binding rule below, the attention service's rollout-header check and
 * the completed-watch re-arm reader. ChatGPT Work is not in it because Work has no surface name of
 * its own (surface '', originator `codex_work_desktop`); it is accepted by its originator instead,
 * see isCodexAsyncParentRollout below. Chrome is deliberately outside this shared local/SSH list:
 * its observed async delivery is admitted by the exact local originator rule below.
 */
const CODEX_ASYNC_PARENT_SURFACES = Object.freeze(['desktop', 'cli', 'plugin']);
const CODEX_CHROME_ASYNC_ORIGINATOR = 'codex-chrome-extension-sidepanel';

function chromeParentIdentity(value) {
  return !child(value) && ['agent_id', 'agentId', 'parent_thread_id'].every(key =>
    !Object.hasOwn(value, key) || value[key] === '' || value[key] === null || value[key] === undefined) &&
    (!Object.hasOwn(value, 'thread_source') || typeof value.thread_source === 'string' &&
      value.thread_source.toLowerCase() !== 'subagent');
}

// Called with native-header metadata AFTER the provider/surface classifier. A bare Chrome surface
// label is not qualification; the actual producer and non-child root must agree. Header extraction
// currently omits raw source, but any explicitly supplied native source must retain its observed
// vscode value. Chrome observations are local only.
function isCodexChromeAsyncParentRollout(meta, { remote = false } = {}) {
  return !!object(meta) && remote === false && meta.surface === 'chrome' &&
    meta.originator === CODEX_CHROME_ASYNC_ORIGINATOR && !!id(meta.thread_id) &&
    id(meta.thread_id) === meta.thread_id && meta.is_subagent === false && chromeParentIdentity(meta) &&
    (!Object.hasOwn(meta, 'source') || meta.source === 'vscode') &&
    (!Object.hasOwn(meta, 'provider') || meta.provider === 'codex') && !meta.host && !meta.remote_host;
}

// This is a qualified watch candidate, not a replacement for the native-header read. The owner
// stamps codex_originator from that read and joins its thread to this binding. Explicit local and
// root identity prevent normalizer callers from granting Chrome attention from a surface alone.
function isLocalCodexChromeAsyncBinding(watch) {
  return !!object(watch) && watch.kind === 'ide_agent' && watch.provider === 'codex' &&
    watch.surface === 'chrome' && watch.codex_originator === CODEX_CHROME_ASYNC_ORIGINATOR &&
    watch.source === 'local' && !watch.host && !watch.remote_host && chromeParentIdentity(watch) &&
    (!Object.hasOwn(watch, 'is_subagent') || watch.is_subagent === false) &&
    !!id(watch.thread_id) && id(watch.thread_id) === watch.thread_id &&
    (!Object.hasOwn(watch, 'session_id') || watch.session_id === watch.thread_id);
}

// The classifier intentionally normalizes source labels. Read the actual first native header as
// well before granting Chrome observation; a Chrome originator with an unknown/child raw source
// must not inherit the parent's observed vscode route.
function isCodexChromeAsyncNativeHeader(meta, headText) {
  if (!isCodexChromeAsyncParentRollout(meta) || typeof headText !== 'string') return false;
  let record;
  try { record = JSON.parse(headText.split('\n', 1)[0]); } catch { return false; }
  const p = object(record?.payload);
  return record?.type === 'session_meta' && !!p &&
    chromeProofAttribution({ sessionId: meta.thread_id }, p, [record, p], '', '') && p.id === meta.thread_id &&
    p.originator === CODEX_CHROME_ASYNC_ORIGINATOR && p.source === 'vscode' && chromeParentIdentity(p) &&
    (!Object.hasOwn(p, 'session_id') || p.session_id === p.id) &&
    (!Object.hasOwn(p, 'is_subagent') || p.is_subagent === false) &&
    (!Object.hasOwn(p, 'invalid_attribution') || p.invalid_attribution === false) &&
    (!Object.hasOwn(record, 'invalid_attribution') || record.invalid_attribution === false);
}

function isCodexChromeAsyncWatchForRollout(watch, meta) {
  return isLocalCodexChromeAsyncBinding(watch) && isCodexChromeAsyncParentRollout(meta) &&
    watch.thread_id === meta.thread_id &&
    (!meta.session_meta_session_id || meta.session_meta_session_id === meta.thread_id);
}

function isCodexChromeAsyncHookForWatch(watch, body) {
  if (!isLocalCodexChromeAsyncBinding(watch) || !object(body)) return false;
  const session = body.session_id ?? body.thread_id;
  return session === watch.thread_id &&
    (!Object.hasOwn(body, 'session_id') || body.session_id === watch.thread_id) &&
    (!Object.hasOwn(body, 'thread_id') || body.thread_id === watch.thread_id) &&
    !body.host && !body.remote_host && body.source !== 'ssh' && body.source !== 'remote' && chromeParentIdentity(body) &&
    (!Object.hasOwn(body, 'is_subagent') || body.is_subagent === false);
}

/**
 * Whether a rollout's header (codex_tracker extractCodexSessionMeta) names a parent conversation
 * whose async questions Orchestra shows. The attention service asks this before it reads a file.
 *
 *   - Codex CLI, Desktop or plugin: a parent (not a sub-agent) of one of the surfaces above, on this
 *     Mac or over SSH.
 *   - ChatGPT Work (Megalist C19, plan D10: the 2026-09-24 probe saw Astra ask one in Work): a parent
 *     whose originator is Work's own (`codex_work_desktop`; isChatGptWorkParentRollout in
 *     lib/chatgpt_work_send_verify.js, the test the other Work readers share), on THIS Mac only. Work fires no hooks, so its questions open and close from these
 *     rollout records alone. A rollout with no known surface and any other originator (or none)
 *     is still refused, as is a Work sub-agent (plan D9: sub-agent questions stay out).
 *   - Chrome: an exact local Chrome native parent, qualified separately below; delivery and native
 *     terminal closure are observed. This does not establish any native answer control or bridge.
 * `remote` is true for a file read over SSH: Work and Chrome never count there.
 */
function isCodexAsyncParentRollout(meta, { remote = false } = {}) {
  if (!meta || !meta.thread_id || meta.is_subagent) return false;
  if (meta.surface === 'chrome' || meta.originator === CODEX_CHROME_ASYNC_ORIGINATOR) {
    return isCodexChromeAsyncParentRollout(meta, { remote });
  }
  if (CODEX_ASYNC_PARENT_SURFACES.includes(meta.surface)) return true;
  return !remote && isChatGptWorkParentRollout(meta);
}

/**
 * The binding shape async attention is supported for: a local Codex CLI/Desktop/plugin parent watch.
 * Shared by the attention service, the feed normalizer and the read projection so the board, tray,
 * batch and feed agree on WHERE a question can exist. `surface: ''` (older bindings, and every
 * ChatGPT Work binding, which has no surface name) defers to the native rollout header, which the
 * service validates (isCodexAsyncParentRollout: a Work file counts only by Work's own originator).
 */
function isLocalCodexAsyncBinding(watch) {
  if (watch?.surface === 'chrome' || watch?.codex_originator === CODEX_CHROME_ASYNC_ORIGINATOR) {
    return isLocalCodexChromeAsyncBinding(watch);
  }
  // Local execution only: a binding that names a non-local execution mode (Work cloud, Codex
  // Cloud) never reads a local rollout's questions, whatever its surface says.
  return !!watch && watch.kind === 'ide_agent' && watch.provider === 'codex' &&
    [...CODEX_ASYNC_PARENT_SURFACES, ''].includes(watch.surface || '') &&
    (!watch.source || watch.source === 'local') && !watch.host && !watch.remote_host &&
    (!watch.execution_mode || watch.execution_mode === 'local');
}

/**
 * The same parent watch over SSH (Megalist C19): source 'ssh', the machine in `host` and the remote
 * rollout in transcript_path, the shape every other remote Codex reader uses. Its questions come
 * from a background remote read (lib/codex_async_remote_attention.js), never from a local file.
 * The hook feed normalizer stays local-only: an SSH task's feed cards come from the attention
 * service's feed pump (codex_async_attention createCodexAsyncFeedPump), which also closes them.
 */
function isRemoteCodexAsyncBinding(watch) {
  return !!watch && watch.kind === 'ide_agent' && watch.provider === 'codex' && watch.source === 'ssh' &&
    typeof watch.host === 'string' && watch.host.trim() !== '' &&
    typeof watch.transcript_path === 'string' && watch.transcript_path.trim() !== '' &&
    [...CODEX_ASYNC_PARENT_SURFACES, ''].includes(watch.surface || '');
}

/**
 * A local or SSH Codex CLI/Desktop/plugin parent watch, a local ChatGPT Work one (surface ''),
 * or an explicitly qualified local Chrome watch: where the board can show a question.
 */
function isCodexAsyncBinding(watch) {
  return isLocalCodexAsyncBinding(watch) || isRemoteCodexAsyncBinding(watch);
}

module.exports = {
  codexAsyncRouteForOriginator,
  CODEX_ASYNC_PARENT_SURFACES,
  CODEX_CHROME_ASYNC_ORIGINATOR,
  isCodexChromeAsyncParentRollout,
  isLocalCodexChromeAsyncBinding,
  isCodexChromeAsyncNativeHeader,
  isCodexChromeAsyncWatchForRollout,
  isCodexChromeAsyncHookForWatch,
  isCodexChromeAsyncRecordForState,
  isCodexAsyncParentRollout,
  isCodexAsyncChildBody: child,
  isLocalCodexAsyncBinding,
  isRemoteCodexAsyncBinding,
  isCodexAsyncBinding,
  createCodexAsyncQuestionState,
  consumeCodexAsyncHook,
  consumeCodexAsyncRecord,
  pendingCodexAsyncQuestions,
  codexAsyncReplyAnsweredEarlierTurn,
  isCodexAsyncQuestionReply,
};
