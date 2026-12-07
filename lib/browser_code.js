'use strict';
const code = require('../extensions/chat-watch/code-watch-signals');
const { notificationContinuationContext } = require('../extensions/chat-watch/cowork-watch-signals');
const { SUBTYPES: TASK_SUBTYPES, reduceCodeBrowserBackgroundTasks } = require('./claude_code_browser_background_tasks');
const { createBrowserCoworkStore, structuralEvent, mergeLevelRecords, restatedRecord } = require('./browser_cowork');
const holdPolicy = require('./browser_code_hold_policy');
const { scheduledWakes, wakesWithServedFireAt } = require('./browser_code_scheduled_wakes');
const displayedItems = require('./browser_code_displayed_items');
const { cleanHandback } = require('./browser_code_child_report');
const { randomUUID } = require('node:crypto');
const isBrowserCode = value => value?.kind !== 'ide_agent' && value?.provider === 'claude'
  && value?.surface === 'code' && code.pageIdentity(value.url)?.session_id === (value.conversation_id || value.session_id);
const ordinal = value => typeof value === 'string' && /^\d{1,20}$/.test(value);
const ID = /^[A-Za-z0-9_.:-]{1,200}$/;
// Claude Code spawns sub-agents through this tool; older builds named it Task.
const AGENT_TOOL_NAMES = new Set(['Agent', 'Task']);
// Content records ride the same POST as the structural history but only exist when the user's
// explicit body opt-in is on. They never influence lifecycle; they only feed the live feed.
const CONTENT_CAPS = { text: 8000, result: 8000, detail: 200, prompt: 200, name: 120, resultText: 2000, tools: 100 };
const MAX_CONTENT_EVENTS = 1200;
const MAX_CHILDREN = 100;
const MAX_SESSIONS = 100;
// A hidden Chrome tab runs page timers at most once per minute, so a source observed within this
// window is still current. A closed tab and an in-app navigation away report loss immediately;
// an extension reload or a frozen tab relies on this expiry.
const SOURCE_FRESH_MS = 75000;

const str = (value, max) => typeof value === 'string' ? value.slice(0, max) : '';
// The Code page's own bookkeeping records (the record classes of lib/claude_web_recording.js codeRecordClass,
// restated here because that module requires this one): the session controls the page sends for itself and
// the worker's responses to them, the worker's bookkeeping types, and a worker record the observer projects
// to an inert envelope (no identity, no clock): a bare {type:'unsupported'}, or a root init's, which from Chat
// Watch 0.9.35 also states its subtype and the build its init names ({type:'unsupported', subtype:'init',
// claude_code_version}; the structural view read here keeps {type, subtype}). Every reducer passes them as no-ops,
// except the shared notification rule, which reads any record inside a wake that states no own identity and clock
// as an unattributed actor. In a session that holds a scheduled delivery they are therefore left out of the
// conversation view (see the ingest below); every other session reduces exactly as before. Leaving an envelope out
// of that view drops no fact: the build it states is recorded from the posted history (workerBuilds below).
const BOOKKEEPING_CONTROLS = new Set(['initialize', 'get_context_usage', 'set_permission_mode',
  'mcp_set_servers', 'mcp_reconnect', 'set_model', 'set_max_thinking_tokens', 'apply_flag_settings']);
const BOOKKEEPING_WORKER_TYPES = new Set(['env_manager_log', 'prompt_suggestion', 'rate_limit_event', 'autocompact_state']);
const INIT_ENVELOPE_KEYS = new Set(['type', 'subtype', 'claude_code_version']);
const inertEnvelope = p => p?.type === 'unsupported' && (Object.keys(p).length === 1
  || p.subtype === 'init' && Object.keys(p).every(key => INIT_ENVELOPE_KEYS.has(key)));
function withoutBookkeeping(view, sessionId) {
  const control = e => e.source === 'client' && e.payload?.type === 'control_request' && BOOKKEEPING_CONTROLS.has(e.payload.request?.subtype)
    && (!e.payload.session_id || e.payload.session_id === sessionId);
  const requests = new Set(view.filter(control).map(e => e.payload.request_id).filter(Boolean));
  return view.filter(e => !(control(e)
    || e.source === 'worker' && e.payload?.type === 'control_response' && requests.has(e.payload.response?.request_id)
    || e.source === 'worker' && BOOKKEEPING_WORKER_TYPES.has(e.payload?.type)
    || e.source === 'worker' && inertEnvelope(e.payload)));
}
// A worker task record that names no query, as the conversation reducer's inert record at the same
// sequence and clock (see the ingest below: only when the Code task reducer joined every task record).
function joinedTaskRecordAsInert(event) {
  const p = event?.payload;
  if (event?.source !== 'worker' || p?.type !== 'system' || !TASK_SUBTYPES.includes(p.subtype)
    || Object.hasOwn(p, 'user_message_uuid') || Object.hasOwn(p, 'user_message_uuids')) return event;
  return { event_id: event.event_id, sequence_num: event.sequence_num, source: event.source, event_type: 'unsupported',
    created_at: event.created_at, payload: { type: 'unsupported', uuid: event.event_id,
      ...(Object.hasOwn(p, 'session_id') ? { session_id: p.session_id } : {}) } };
}
/**
 * The notification wakes the shared conversation reducer recognized in the view it reduced (the
 * same structural events, the same rule: cowork-watch-signals.js notificationContinuationContext),
 * in native order: each a scheduled delivery (client queued_notification, id = its notification id)
 * that opened a certain notification turn at `opened_sequence` (its ReadNotifications) and, once
 * that turn settled, the root result that settled it. A wake first seen uncertain is not listed. The
 * rule is a forward pass, so a listed wake's opening and terminal never change as history grows.
 * Empty when the view holds no queued notification (no extra reduce for any other session).
 */
function notificationWakes(view) {
  if (!view.some(e => e.source === 'client' && e.payload?.type === 'queued_notification')) return [];
  const { states } = notificationContinuationContext(view.map(e => structuralEvent(e)).filter(Boolean));
  const wakes = new Map();
  for (const [sequence, s] of states) {
    if (!s.id || !s.sequence) continue;
    let wake = wakes.get(s.id);
    if (!wake) {
      if (s.state !== 'working') continue;
      wake = { id: s.id, queued_sequence: s.sequence, opened_sequence: sequence, terminal_event_id: '', terminal_sequence: '', state: s.state };
      wakes.set(s.id, wake);
    }
    wake.state = s.state;
    if (s.state === 'done' && s.terminal?.event_id && !wake.terminal_event_id) {
      wake.terminal_event_id = s.terminal.event_id; wake.terminal_sequence = sequence;
    }
  }
  return [...wakes.values()];
}
function codeChildResultMatches(payload, child, tool) {
  if (!payload || !child || !tool || payload.invalid_attribution || tool.parent !== null
    || !child.query || tool.query !== child.query || payload.parent_tool_use_id != null) return false;
  if (Object.hasOwn(payload, 'session_id')) {
    if (!child.sdk_session_id || payload.session_id !== child.sdk_session_id) return false;
  } else if (payload.code_agent_result) return false;
  if (Object.hasOwn(payload, 'user_message_uuid') && payload.user_message_uuid !== child.query) return false;
  if (Object.hasOwn(payload, 'user_message_uuids') && (!Array.isArray(payload.user_message_uuids)
    || !payload.user_message_uuids.length || payload.user_message_uuids.some(query => query !== child.query))) return false;
  return true;
}
function cleanContentRecord(raw, event, questionsAllowed = false) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || event?.payload?.invalid_attribution) return null;
  const out = {};
  if (typeof raw.text === 'string' && raw.text) out.text = str(raw.text, CONTENT_CAPS.text);
  if (typeof raw.result === 'string' && raw.result) out.result = str(raw.result, CONTENT_CAPS.result);
  if (raw.tools && typeof raw.tools === 'object' && !Array.isArray(raw.tools)) {
    const tools = {};
    for (const [id, tool] of Object.entries(raw.tools).slice(0, CONTENT_CAPS.tools)) {
      if (!ID.test(id) || !tool || typeof tool !== 'object') continue;
      const entry = {};
      if (typeof tool.detail === 'string' && tool.detail) entry.detail = str(tool.detail, CONTENT_CAPS.detail);
      if (typeof tool.prompt === 'string' && tool.prompt) entry.prompt = str(tool.prompt, CONTENT_CAPS.prompt);
      if (typeof tool.name === 'string' && tool.name) entry.name = str(tool.name, CONTENT_CAPS.name);
      const nativeName = event?.payload?.request?.tool_use_id === id ? event.payload.request.tool_name
        : event?.payload?.message?.content?.find(b => b.type === 'tool_use' && b.id === id)?.name;
      // A child's SubagentHandback report, only on that child's own call (lib/browser_code_child_report.js cleanHandback, the
      // one rule the Cowork store keeps it by too).
      const handback = cleanHandback(tool, event, nativeName, CONTENT_CAPS.result);
      if (handback) entry.handback = handback;
      if (questionsAllowed && nativeName === 'AskUserQuestion') {
        const questions = code.projectQuestions(tool.questions);
        if (questions.length) entry.questions = questions;
      }
      if (questionsAllowed) {
        const taskInput = code.projectTaskInput(nativeName, tool.task_input);
        if (taskInput) entry.task_input = taskInput;
      }
      if (Object.keys(entry).length) tools[id] = entry;
    }
    if (Object.keys(tools).length) out.tools = tools;
  }
  if (raw.results && typeof raw.results === 'object' && !Array.isArray(raw.results)) {
    const results = {};
    for (const [id, result] of Object.entries(raw.results).slice(0, CONTENT_CAPS.tools)) {
      if (!ID.test(id) || !result || typeof result !== 'object') continue;
      const end = event?.payload?.message?.content?.find(b => b.type === 'tool_result' && b.tool_use_id === id);
      const taskResult = questionsAllowed && end && end.is_error !== true ? code.projectTaskResult(result.task_result) : null;
      const text = str(result.text, CONTENT_CAPS.resultText);
      const agent = event?.payload?.code_agent_result;
      const childFinal = agent?.tool_use_id === id && agent.status === 'completed' && end?.is_error !== true
        ? str(result.child_final, CONTENT_CAPS.result) : '';
      if (text || taskResult || childFinal) results[id] = { ...(text ? { text } : {}),
        ...(taskResult ? { task_result: taskResult } : {}), ...(childFinal ? { child_final: childFinal } : {}) };
    }
    if (Object.keys(results).length) out.results = results;
  }
  const answer = event?.payload?.response?.response;
  if (questionsAllowed && event?.source === 'client' && event.payload.type === 'control_response'
    && event.payload.response?.subtype === 'success' && answer?.behavior === 'allow'
    && answer.tool_name === 'AskUserQuestion' && ID.test(answer.toolUseID || '')
    && raw.question_answers?.tool_use_id === answer.toolUseID) {
    const answers = code.projectQuestionAnswers(raw.question_answers.answers);
    if (answers) out.question_answers = { tool_use_id: answer.toolUseID, answers };
  }
  // A background task's output text, only on a response the structural history joins to the page's own
  // get_task_output/read_file request for that task (code-watch-signals.js taskOutputFrames), and only under
  // the explicit body opt-in.
  if (questionsAllowed && event?.source === 'worker' && event.payload.type === 'control_response'
    && event.payload.code_task_output?.role === 'response') {
    const taskOutput = code.cleanTaskOutput(raw.task_output);
    if (taskOutput) out.task_output = taskOutput;
  }
  return Object.keys(out).length ? out : null;
}

/**
 * Derive the sub-agent lanes from an ordered structural history. A child is exactly one
 * Agent/Task tool_use in an assistant message; its events are the messages whose
 * parent_tool_use_id names that tool_use; it ends when the parent lane's tool_result for that
 * tool_use arrives. Children carry the query that spawned them so a later turn cannot reuse them.
 */
function reduceCodeChildren(events, nativeTasks = []) {
  const agentTasks = new Map(nativeTasks.filter(t => t.task_type === 'local_agent').map(t => [t.tool_id, t]));
  let query = '', interrupted = false;
  const tools = new Map(), knownTools = new Map(), children = new Map(), gates = new Map();
  const declaredOwners = toolLanes(events);
  for (const event of events) {
    const p = event.payload;
    if (p.invalid_attribution) continue;
    if (event.source === 'client' && p.type === 'user' && p.shouldQuery !== false && p.uuid) { query = p.uuid; continue; }
    if (!query) continue;
    // Native Stop: the client's interrupt precedes the error tool_result that closes a running child
    // ("The user doesn't want to proceed…"), so that closure is a kill, not a completion.
    if (event.source === 'client' && p.type === 'control_request' && p.request?.subtype === 'interrupt') { interrupted = true; continue; }
    if (p.type === 'control_response' && p.response?.subtype === 'success') {
      const answer = p.response.response;
      if (!['allow', 'deny'].includes(answer?.behavior)) continue;
      const matching = [...gates.entries()].filter(([, gate]) => gate.request_id === p.response.request_id
        && answer.toolUseID === gate.tool_use_id && answer.tool_name === gate.tool_name);
      if (matching.length !== 1) continue;
      const [key, gate] = matching[0], declared = declaredOwners.get(gate.tool_use_id);
      const owner = gate.parent || declared;
      if (p.parent_tool_use_id && (owner ? p.parent_tool_use_id !== owner
        : !children.has(p.parent_tool_use_id) || children.get(p.parent_tool_use_id).query !== gate.query)) continue;
      gates.delete(key);
      const child = children.get(gate.parent);
      if (child && child.blocked_request_id === gate.request_id) {
        child.blocked_request_id = [...gates.values()].find(pending => pending.bound
          && pending.parent === child.id && pending.query === child.query)?.request_id || '';
      }
      continue;
    }
    if (event.source !== 'worker') continue;
    if (p.type === 'result' && !p.parent_tool_use_id) { interrupted = false; continue; }
    const parent = p.parent_tool_use_id || null;
    if (parent) {
      const owner = children.get(parent);
      if (!owner || (owner.sdk_session_id ? p.session_id !== owner.sdk_session_id : Object.hasOwn(p, 'session_id'))
        || p.user_message_uuid && p.user_message_uuid !== owner.query
        || Array.isArray(p.user_message_uuids) && p.user_message_uuids.some(q => q !== owner.query)) {
        p.invalid_attribution = true;
        continue;
      }
      owner.own_event_count = (owner.own_event_count || 0) + 1;
    }
    if (p.type === 'system' && TASK_SUBTYPES.includes(p.subtype)) {
      const starting = p.subtype === 'task_started';
      const task = nativeTasks.find(t => t.task_id === p.task_id
        && (starting ? t.started_sequence : t.terminal_sequence) === Number(event.sequence_num));
      const child = task?.task_type === 'local_agent' && children.get(task.child_id || task.tool_id);
      if (child && starting) {
        child.query = task.query_id;
        child.state = 'working'; child.ended_at = ''; child.end_sequence = ''; child.ok = null;
        child.blocked_request_id = '';
        continue;
      }
      if (child) {
        child.state = task.state === 'unknown' ? 'unknown' : task.state === 'running' ? 'working'
          : ['killed', 'stopped', 'cancelled'].includes(task.state) ? 'cancelled' : 'done';
        if (child.state === 'unknown' || child.state === 'working') continue;
        child.ended_at = event.created_at || ''; child.end_sequence = event.sequence_num;
        child.ok = task.native_status === 'completed'; child.blocked_request_id = ''; child.open_tool_count = 0;
      }
    }
    if (p.type === 'assistant') {
      for (const block of p.message?.content || []) {
        if (block.type !== 'tool_use' || !block.id || !block.name) continue;
        tools.set(block.id, { name: block.name, parent, query: p.user_message_uuid || query, sdk: p.session_id || '' });
        knownTools.set(block.id, tools.get(block.id));
        if (AGENT_TOOL_NAMES.has(block.name) && !children.has(block.id) && children.size < MAX_CHILDREN) {
          children.set(block.id, { id: block.id, parent_id: parent, query: p.user_message_uuid || query, state: 'working',
            sdk_session_id: p.session_id || '',
            started_at: event.created_at || '', ended_at: '', spawn_sequence: event.sequence_num, end_sequence: '',
            tool_count: 0, open_tool_count: 0, blocked_request_id: '', ok: null });
        }
        const owner = parent && children.get(parent);
        if (owner) {
          owner.tool_count += 1; owner.open_tool_count += 1;
          // The native permission control can precede its assistant tool_use.
          // Bind it when that exact tool arrives, within the child’s spawning query.
          for (const gate of gates.values()) {
            if (gate.tool_use_id === block.id && gate.tool_name === block.name
              && gate.query === owner.query && tools.get(block.id).query === owner.query
              && (!gate.parent || gate.parent === parent)
              && owner.state === 'working') {
              gate.parent = parent; gate.bound = true; owner.blocked_request_id = gate.request_id;
            }
          }
        }
      }
    } else if (p.type === 'user') {
      for (const block of p.message?.content || []) {
        if (block.type !== 'tool_result' || !block.tool_use_id) continue;
        const tool = knownTools.get(block.tool_use_id);
        if (!tool || tool.parent !== parent) continue;
        const child = children.get(block.tool_use_id);
        if (Object.hasOwn(p, 'session_id') && (!tool.sdk || p.session_id !== tool.sdk)
          || Object.hasOwn(p, 'user_message_uuid') && p.user_message_uuid !== tool.query
          || Object.hasOwn(p, 'user_message_uuids') && (!Array.isArray(p.user_message_uuids)
            || !p.user_message_uuids.length || p.user_message_uuids.some(value => value !== tool.query))
          || child && !codeChildResultMatches(p, child, tool)) {
          p.invalid_attribution = true;
          continue;
        }
        if (!tools.has(block.tool_use_id)) continue;
        tools.delete(block.tool_use_id);
        const owner = parent && children.get(parent);
        if (owner && owner.open_tool_count > 0) owner.open_tool_count -= 1;
        const task = agentTasks.get(block.tool_use_id);
        if (child && child.state !== 'cancelled' && (!task || Number(event.sequence_num) < task.started_sequence)
          && p.code_agent_result?.status !== 'async_launched') {
          child.state = interrupted && block.is_error === true ? 'cancelled'
            : block.is_error === true && child.sdk_session_id && !child.own_event_count ? 'unknown' : 'done';
          child.ended_at = event.created_at || ''; child.end_sequence = event.sequence_num;
          child.ok = block.is_error !== true; child.blocked_request_id = ''; child.open_tool_count = 0;
        }
      }
    } else if (p.type === 'control_request' && p.request_id && p.request?.subtype === 'can_use_tool'
      && p.request.requires_user_interaction !== false && p.request.tool_use_id) {
      const gateParent = p.parent_tool_use_id || tools.get(p.request.tool_use_id)?.parent || null;
      const key = JSON.stringify([p.request_id, p.request.tool_use_id, p.request.tool_name, query]);
      gates.set(key, { request_id: p.request_id, parent: gateParent, query,
        tool_use_id: p.request.tool_use_id, tool_name: p.request.tool_name, bound: false });
      const child = gateParent && children.get(gateParent), tool = tools.get(p.request.tool_use_id);
      if (child && child.state === 'working' && child.query === query
        && tool?.name === p.request.tool_name && tool.parent === gateParent && tool.query === child.query) {
        gates.get(key).bound = true; child.blocked_request_id = p.request_id;
      }
    }
  }
  return [...children.values()].map(child => ({ ...child,
    state: child.state === 'working' && child.blocked_request_id ? 'blocked' : child.state }));
}

/** tool_use id -> the lane (parent_tool_use_id or null) that issued it, from the unfiltered history. */
function toolLanes(events) {
  const lanes = new Map();
  for (const event of events) {
    const p = event.payload;
    if (event.source !== 'worker' || p.type !== 'assistant' || p.invalid_attribution) continue;
    for (const block of p.message?.content || []) if (block.type === 'tool_use' && block.id) lanes.set(block.id, p.parent_tool_use_id || null);
  }
  return lanes;
}

/** Lifecycle view of a history: closed children's inner tool blocks and gates are dropped. */
function withoutClosedChildTools(events, lanes, backgroundChildIds = []) {
  const background = new Set(backgroundChildIds);
  const closed = new Map(lanes.filter(c => c.state === 'done' || c.state === 'cancelled').map(c => [c.id, c]));
  if (!closed.size && !background.size) return events;
  const toolLane = toolLanes(events);
  return events.map(event => {
    const p = event.payload;
    const parent = p.parent_tool_use_id
      || (p.type === 'control_request' && p.request?.tool_use_id ? toolLane.get(p.request.tool_use_id) || null : null);
    if (!parent || !closed.has(parent) && !background.has(parent)) return event;
    const child = closed.get(parent);
    // Only events before the native close belong to the closed lane; a reused id later is left alone.
    if (child?.end_sequence && BigInt(event.sequence_num) > BigInt(child.end_sequence)) return event;
    if (child && p.type === 'control_request' && p.request?.subtype === 'can_use_tool') {
      return { ...event, payload: { ...p, request: { ...p.request, requires_user_interaction: false } } };
    }
    if ((p.type === 'assistant' || p.type === 'user') && Array.isArray(p.message?.content)) {
      return { ...event, payload: { ...p, message: { content: p.message.content.filter(b => b.type !== 'tool_use' && b.type !== 'tool_result') } } };
    }
    return event;
  });
}

// `holdPolicy` (lib/browser_code_hold_policy.js): the served hold policy, a required argument. The live server's store
// passes the current one (HOLD_V2, lib/browser_chat.js); a capture's replay, grade or validator passes the policy its
// recording was banked under, so a recording made before 2026-11-07 replays under LEGACY_HOLD_POLICY exactly as it was graded.
function createBrowserCodeStore({ now = Date.now, holdPolicy: policyOption } = {}) {
  const policy = holdPolicy.normalizePolicy(policyOption);
  const tabs = new Map(), retired = new Map(), histories = new Map(), contents = new Map(), children = new Map();
  // sessionId -> the anchor of its latest root settle's timed hold (HOLD_V2), fixed once first seen.
  const holdAnchors = new Map();
  // The build seen (Chat Watch 0.9.35): the newest root init's claude_code_version each session's own posted history
  // states, a recorded fact and a review hint (never a gate), served beside the row by lib/browser_chat.js
  // claudeBrowserNativeRecordsFor. The structural history keeps the init inert, without it.
  const workerBuilds = new Map();
  const qualifications = new Map(), normalized = new Map(), taskLifecycles = new Map();
  const questionConsents = new Map();
  // sessionId -> the generation of the bodies this store holds for it, a new one each time they are dropped
  // (clearContent, an observation that cannot keep them, an eviction). A Code response states it
  // (contentGeneration), so a worker learns that bodies its page disclosed earlier are gone, whichever tab's
  // observation dropped them, and the page discloses its whole content window again. A new store (an
  // Orchestra restart) holds none, so its generations are its own.
  const contentGenerations = new Map(), contentStore = randomUUID().slice(0, 8);
  let contentGenerationCount = 0;
  function dropContent(sessionId) { if (contents.delete(sessionId)) contentGenerations.delete(sessionId); }
  function contentGeneration(sessionId) {
    if (!contentGenerations.has(sessionId)) {
      contentGenerations.set(sessionId, ++contentGenerationCount);
      while (contentGenerations.size > MAX_SESSIONS * 2) contentGenerations.delete(contentGenerations.keys().next().value);
    }
    return `${contentStore}:${contentGenerations.get(sessionId)}`;
  }
  // sessionId -> the notification wakes the lifecycle reduce recognized (notificationWakes), for the feed.
  const wakeLists = new Map();
  // Metadata belongs to the tab/document that actually produced it. Structural/body history
  // remains session-wide, but a lagging source cannot label a newer native query.
  const levels = new Map();
  // sessionId -> the effort the session object states with the model it was set for (U10; Code
  // web's init events state none), as a `session_metadata` record, and the combined list stats()
  // serves. The newest live post's statement replaces the last one whole: a post stating none
  // (Haiku, or an older extension) leaves none.
  const sessionLevels = new Map(), combinedLevels = new Map(), metadataOwners = new Map();
  // metadata key -> the current turn's result statement (lib/browser_code_displayed_items.js turnResultLevel): the
  // latest completed root result's own counts and list cost, or the empty boundary of a turn with none yet.
  const turnResults = new Map();
  const metadataKey = (sessionId, tabId) => JSON.stringify([sessionId, tabId]);
  function nativeQueryIdentity(events) {
    let query = '', querySequence = '', sdkIds = new Set();
    for (const event of events || []) {
      const p = event.payload || {};
      if (event.source === 'client' && p.type === 'user' && p.shouldQuery !== false && p.uuid) {
        query = p.uuid; querySequence = event.sequence_num; sdkIds = new Set();
      } else if (query && event.source === 'worker' && !p.parent_tool_use_id && !p.invalid_attribution
        && ['assistant','result'].includes(p.type) && ID.test(p.session_id || '')) sdkIds.add(p.session_id);
    }
    return { query, querySequence, sdk: sdkIds.size === 1 ? [...sdkIds][0] : '', ambiguous: sdkIds.size > 1 };
  }
  function metadataOwner(sessionId, tabId) {
    const row = tabs.get(tabId), owner = metadataOwners.get(metadataKey(sessionId, tabId));
    if (!row || row.conversation_id !== sessionId || !view(row).source_available || row.metadata_consent === false
      || !owner || owner.source_epoch !== row.source_epoch || owner.metadata_source_epoch !== row.metadata_source_epoch) return null;
    const current = nativeQueryIdentity(histories.get(sessionId));
    if (!current.query || owner.query_id !== current.query || owner.query_sequence !== current.querySequence
      || owner.last_sequence !== histories.get(sessionId)?.at(-1)?.sequence_num
      || current.ambiguous || owner.sdk_ambiguous || current.sdk && owner.sdk_session_id !== current.sdk) return null;
    return owner;
  }
  function setSessionLevel(sessionId, level, observedAt, info = null) {
    if (!level && !info) { sessionLevels.delete(sessionId); return; }
    const prior = sessionLevels.get(sessionId);
    if (prior && prior.effort === level?.effort && prior.model === level?.model && JSON.stringify(prior.native_session_info || null) === JSON.stringify(info)) return;
    sessionLevels.set(sessionId, Object.freeze({ kind: 'session_metadata', ...(level || {}), ...(info ? { context_used_tokens: info.context_used_tokens, context_window_tokens: info.context_window_tokens, native_session_info: info } : {}),
      ...(Number.isFinite(Date.parse(observedAt)) ? { stated_at: observedAt } : {}) }));
  }
  function clearContent(cid) {
    dropContent(cid); questionConsents.set(cid, false);
    for (const row of tabs.values()) if (row.conversation_id === cid) { row.title = ''; delete row.title_source; }
  }
  function view(row) {
    // A timed hold (background work still running, or a wake whose next fire the row serves pending at the settle) is released
    // on read once its 15 s ran out (lib/browser_code_hold_policy.js): done from then on, with no post needed.
    if (row.native_state === 'working' && holdPolicy.holdReleased(row.code_hold, now())) {
      const { task_resume_hold, ...rest } = row;
      row = { ...rest, native_state: 'done', generating: false, needs_input: false, completion_signal: true, cancel_signal: false,
        code_hold: { ...row.code_hold, released: true } };
    }
    const available = row.source_available && now() - Date.parse(row.source_observed_at) <= SOURCE_FRESH_MS;
    return { ...row, ...(!available ? { title: '', title_source: undefined } : {}), source_available: available, ...(available ? {} : { generating: false, needs_input: false, source_error: 'Code source unavailable' }) };
  }
  function acceptContent(sessionId, ordered, raw, questionsAllowed) {
    const known = new Map(ordered.map(e => [e.event_id, e]));
    const store = contents.get(sessionId) || new Map();
    let accepted = 0;
    for (const event of ordered) if (event.payload.invalid_attribution && store.delete(event.event_id)) accepted += 1;
    for (const [eventId, record] of Object.entries(raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}).slice(0, 500)) {
      if (!ID.test(eventId) || !known.has(eventId)) continue;
      const clean = cleanContentRecord(record, known.get(eventId), questionsAllowed);
      if (!clean) continue;
      const previous = store.get(eventId);
      // Content for one event is idempotent; a later, fuller record may only add fields.
      const merged = { ...(previous || {}), ...clean, tools: { ...(previous?.tools || {}), ...(clean.tools || {}) },
        results: { ...(previous?.results || {}), ...(clean.results || {}) } };
      if (!Object.keys(merged.tools).length) delete merged.tools;
      if (!Object.keys(merged.results).length) delete merged.results;
      if (JSON.stringify(merged) === JSON.stringify(previous)) continue;
      store.delete(eventId); store.set(eventId, merged); accepted += 1;
    }
    while (store.size > MAX_CONTENT_EVENTS) store.delete(store.keys().next().value);
    if (store.size) contents.set(sessionId, store); else contents.delete(sessionId);
    return accepted;
  }
  function ingest(body) {
    const page = code.pageIdentity(body?.url), q = body?.qualification;
    if (!page || body.provider !== 'claude' || body.surface !== 'code' || body.session_id !== page.session_id
      || !Number.isInteger(body.tab_id) || body.tab_id <= 0 || q?.session_id !== page.session_id
      || q.page_session_id !== page.page_session_id || q.surface !== 'code' || q.environment_kind !== 'anthropic_cloud'
      || q.origin !== 'web_claude_ai' || !/^https:\/\/github.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(q.repository || '')
      || typeof body.source_epoch !== 'string' || !/^[A-Za-z0-9_.:-]{1,200}$/.test(body.source_epoch)
      || !ordinal(body.observation_sequence) || typeof body.source_available !== 'boolean'
      || !Array.isArray(body.events) || body.events.length > 500) return { ok: false, error: 'Invalid Code identity/source' };
    const at = Date.parse(body.source_observed_at), old = tabs.get(body.tab_id);
    if (!Number.isFinite(at) || at > now() + 2000 || now() - at > SOURCE_FRESH_MS
      || retired.get(body.tab_id)?.has(body.source_epoch)
      || (old && (at < Date.parse(old.source_observed_at) || (old.source_epoch === body.source_epoch
        && BigInt(body.observation_sequence) <= BigInt(old.observation_sequence))))) return { ok: false, error: 'Stale Code source' };
    const metadataEpoch = typeof body.metadata_source_epoch === 'string'
      ? /^([A-Za-z0-9_-]{8,100}):(0|[1-9]\d{0,15})$/.exec(body.metadata_source_epoch) : null;
    const oldMetadataEpoch = old?.metadata_source_epoch && /^([A-Za-z0-9_-]{8,100}):(0|[1-9]\d{0,15})$/.exec(old.metadata_source_epoch);
    if (old && old.source_epoch === body.source_epoch && oldMetadataEpoch && typeof body.metadata_consent === 'boolean'
      && (!metadataEpoch || metadataEpoch[1] !== oldMetadataEpoch[1] || BigInt(metadataEpoch[2]) < BigInt(oldMetadataEpoch[2])
        || body.metadata_consent === true && body.metadata_source_epoch === old.metadata_source_epoch && old.metadata_consent === false))
      return { ok: false, error: 'Stale Code metadata consent' };
    if (old && old.source_epoch !== body.source_epoch) {
      const closed = retired.get(body.tab_id) || new Set(); closed.add(old.source_epoch); retired.set(body.tab_id, closed);
    }
    const metadataDenied = body.metadata_consent === false || oldMetadataEpoch && body.metadata_consent !== true;
    const ownMetadataKey = metadataKey(page.session_id, body.tab_id);
    if (metadataDenied) { levels.delete(ownMetadataKey); sessionLevels.delete(ownMetadataKey); combinedLevels.delete(ownMetadataKey); metadataOwners.delete(ownMetadataKey); turnResults.delete(ownMetadataKey); }
    // The child's own model in an Agent result's ownership fact (code.withoutChildModel) is the page's metadata too: a
    // post that withholds it keeps none (below), and the session's retained history gives up the one an earlier post kept.
    if (metadataDenied) for (const map of [histories, normalized]) {
      const kept = map.get(page.session_id);
      if (kept?.some(e => code.withoutChildModel(e) !== e)) map.set(page.session_id, kept.map(code.withoutChildModel));
    }
    let native = { native_state: 'unknown', native_turn_id: '', generating: false, needs_input: false };
    let available = body.source_available && body.history_complete === true;
    let contentAccepted = 0;
    if (available) {
      // The page's own task-output requests and their responses, joined across the posted history.
      const outputFrames = code.taskOutputFrames(body.events);
      let ordered = body.events.map(raw => {
        const event = metadataDenied ? code.withoutChildModel(structuralEvent(raw)) : structuralEvent(raw);
        // The lifecycle history keeps the Agent result's identity and status only: its interval (total_duration_ms,
        // displayed item child_duration) is metadata the owner record below keeps, so the retained history of a
        // session stays the same whichever Chat Watch build posted it.
        const agentResult = code.projectAgentResult(raw);
        if (event && agentResult) event.payload.code_agent_result = { tool_use_id: agentResult.tool_use_id,
          native_agent_id: agentResult.native_agent_id, status: agentResult.status };
        const outputFrame = event && outputFrames.get(raw.event_id);
        if (outputFrame) event.payload.code_task_output = outputFrame;
        return event;
      }).filter(Boolean).sort((a, b) => BigInt(a.sequence_num) < BigInt(b.sequence_num) ? -1 : 1);
      const prior = histories.get(page.session_id) || [];
      const shorter = Math.min(ordered.length, prior.length);
      // A task-output frame is a join derived from the records themselves, not a record: a page whose extension
      // predates the frames posted the same native records without them, which is no inconsistency. Nor is the child's
      // model in an Agent result's ownership fact: a post withholding the page's metadata states the same records
      // without it, so a metadata consent change never reads as a fork.
      const recordOf = raw => { const e = code.withoutChildModel(raw); if (!e?.payload?.code_task_output) return JSON.stringify(e);
        const { code_task_output, ...payload } = e.payload; return JSON.stringify({ ...e, payload }); };
      // Nor is a record that two Chat Watch builds project differently, one stating a member the other leaves out (0.9.68 an
      // Agent call's stated effort, which 0.9.67 does not keep): either restates the same native record, as the Cowork store
      // reads two such posts (restatedRecord, batch 9 re-review S3), and the newest post's records stand, as for the frames.
      const sameRecord = (a, b) => { const x = recordOf(a), y = recordOf(b); return x === y || !!restatedRecord(JSON.parse(x), JSON.parse(y)); };
      const consistent = ordered.length === body.events.length && ordered.every((e, i) => e.sequence_num === String(i + 1))
        && prior.slice(0, shorter).every((e, i) => sameRecord(e, ordered[i]));
      // The same observer reporting a shorter history than it already reported is a shrink (fork or
      // reset) and reads as loss; a second (lagging, hidden) tab reporting a shorter but consistent
      // prefix stays observed while the session lifecycle keeps reading the fullest retained history.
      const shrink = old && old.source_epoch === body.source_epoch && ordered.length < (old.history_length || 0);
      // A lagging tab's shorter prefix keeps the fuller history, and with it that history's levels.
      const lagging = ordered.length < prior.length;
      if (!consistent || shrink) available = false;
      else if (lagging) ordered = prior.map(e => structuredClone(e));
      if (!available) {
        return ingest({ ...body, source_available: false, history_complete: false, events: [], content: undefined });
      }
      const originalHistory = structuredClone(ordered);
      const hasTaskMetadata = originalHistory.some(e => e.payload.type === 'system' && TASK_SUBTYPES.includes(e.payload.subtype));
      const taskFacts = hasTaskMetadata ? reduceCodeBrowserBackgroundTasks(originalHistory, { conversationId: page.session_id }) : null;
      let query = ''; const interrupts = new Map(), acknowledged = new Set(), openQueries = [];
      for (const event of ordered) {
        const p = event.payload;
        if (event.source === 'client' && p.type === 'user') {
          if (code.identity(p.session_id)?.session_id !== page.session_id) return { ok: false, error: 'Foreign Code query' };
          if (p.shouldQuery !== false && p.uuid) { query = p.uuid; openQueries.push(p.uuid); }
          p.session_id = page.session_id;
        }
        if (event.source === 'client' && p.type === 'control_request' && p.request?.subtype === 'interrupt' && query) interrupts.set(p.request_id, query);
        if (event.source === 'worker' && p.type === 'control_response' && p.response?.subtype === 'success'
          && interrupts.has(p.response.request_id)) acknowledged.add(interrupts.get(p.response.request_id));
        // A worker result that names no query at all (observed 2026-09-13 after a cloud environment
        // restart mid-turn) can only belong to the one query still open on this lane. Attributing it
        // keeps the native terminal from being discarded and the task from staying working forever.
        if (event.source === 'worker' && p.type === 'result' && !p.parent_tool_use_id) {
          const named = new Set([p.user_message_uuid, ...(Array.isArray(p.user_message_uuids) ? p.user_message_uuids : [])].filter(Boolean));
          const taskReply = taskFacts?.tasks.some(t => t.requires_parent_settle && t.session_id === p.session_id
            && t.started_sequence < Number(event.sequence_num));
          if (!named.size && openQueries.length && !taskReply) {
            p.user_message_uuid = openQueries[0]; p.user_message_uuids = openQueries.slice(); openQueries.length = 0;
          } else {
            const remaining = openQueries.filter(uuid => !named.has(uuid)); openQueries.length = 0; openQueries.push(...remaining);
          }
        }
        if (event.source === 'worker' && p.type === 'result' && p.terminal_reason === 'aborted_streaming'
          && p.is_error === true && acknowledged.has(p.user_message_uuid)) p.terminal_reason = 'cancelled';
      }
      const lanes = reduceCodeChildren(ordered, taskFacts?.task_generations || taskFacts?.tasks || []);
      // The parent lane's Agent tool_result is the native end of a child. A child tool that never
      // received its own tool_result (a killed or drained sub-agent) must not hold the parent's
      // lifecycle open after that; lifecycle therefore reads the history with closed children's
      // inner tool_use/tool_result/gate blocks removed. The retained history itself is untouched.
      const backgroundChildren = (taskFacts?.task_generations || taskFacts?.tasks || [])
        .filter(t => t.task_type === 'local_agent' && t.is_backgrounded && t.state !== 'unknown').map(t => t.child_id || t.tool_id);
      // Native background-child work is independent from root finality; its
      // tools remain in history/feed, while interactive gates still hold input.
      const lifecycleView = withoutClosedChildTools(ordered, lanes, backgroundChildren);
      // The shared conversation reducer reads a worker task record inside a notification wake as an
      // unattributed actor (cowork-watch-signals.js notificationContinuationContext). The Code task
      // reducer above already joined every such record to its own launch, query and SDK when it states
      // no source gap, so the conversation reducer then sees each one that names no query as an inert
      // record at its own sequence and clock: the same no-op it is outside wakes, and no longer a reason
      // to doubt a supervised wake (a TaskStop's killed/stopped pair). An unjoined record (a gap), or one
      // naming a query, is passed as it is and keeps the wake uncertain. The feed and the task facts
      // read `ordered`/`originalHistory`, untouched.
      const joinedView = taskFacts && taskFacts.source_gap === false ? lifecycleView.map(joinedTaskRecordAsInert) : lifecycleView;
      const conversationView = joinedView.some(e => e.source === 'client' && e.payload?.type === 'queued_notification')
        ? withoutBookkeeping(joinedView, page.session_id) : joinedView;
      const coworkStore = createBrowserCoworkStore();
      const result = coworkStore.ingest(page.session_id, conversationView);
      if (!result.ok) return result;
      const wakes = notificationWakes(conversationView);
      if (wakes.length) wakeLists.set(page.session_id, wakes); else wakeLists.delete(page.session_id);
      histories.set(page.session_id, originalHistory);
      // The feed reads the same normalized view the lifecycle reduced (query attribution and the
      // acknowledged-interrupt rewrite applied), never the raw prefix used for completeness checks.
      normalized.set(page.session_id, ordered);
      native = result.snapshot;
      // This post's opt-in bodies are taken before the served state: the hold reads from them which wakes' next fire the row serves.
      if (body.stream_optin !== false) contentAccepted = acceptContent(page.session_id, ordered, body.content, body.stream_optin === true);
      if (policy === holdPolicy.HOLD_V2) {
        // The served hold policy (lib/browser_code_hold_policy.js) over the conversation reducer's state and the
        // session's own task joins, read with the parent state they are given (never their own legacy hold).
        const lifecycle = taskFacts ? reduceCodeBrowserBackgroundTasks(originalHistory, { conversationId: page.session_id, parentState: native.native_state }) : null;
        if (lifecycle) taskLifecycles.set(page.session_id, lifecycle); else taskLifecycles.delete(page.session_id);
        const observedMs = Date.parse(body.source_observed_at);
        // A pending wake holds its settle only where the row serves its next fire: its own receipt in the bodies this session's
        // body opt-in disclosed (the "wakes at" time the feed serves, lib/browser_code_feed_adapter.js), which a post withholding
        // them drops (below). Without them the wake follows the no-signal wake-up rule (Kaj, 2026-11-09): no hold. The same bodies bind
        // the worker's update_trigger and delete_trigger calls to the wake they change (lib/browser_code_scheduled_wakes.js CHANGE).
        const consented = body.stream_optin === false ? {} : Object.fromEntries(contents.get(page.session_id) || []);
        const wakes = scheduledWakes(originalHistory, consented);
        // The child lanes waiting on the user (their own bound gate): a sub-agent that survived a Stop is served blocked by them.
        const blockedLanes = new Set(lanes.filter(child => child.state === 'blocked').map(child => child.id));
        const served = holdPolicy.servedCodeState({ base: native, facts: lifecycle, events: originalHistory, blockedLanes,
          wakesHeldAt: at => wakesWithServedFireAt(wakes, at, consented),
          anchor: settle => {
            const prior = holdAnchors.get(page.session_id);
            if (prior?.event_id === settle.event_id) return prior;
            const value = holdPolicy.settleAnchor(settle, observedMs);
            if (value) holdAnchors.set(page.session_id, value);
            return value;
          } });
        native = { ...native, native_state: served.state, generating: served.state === 'working',
          needs_input: served.state === 'needs_input', completion_signal: served.state === 'done', cancel_signal: served.state === 'cancelled',
          ...(lifecycle ? { task_source_gap: lifecycle.source_gap, task_hold_parent: served.subagent } : {}),
          // Held working on a turn that already settled (a running sub-agent, its hand-back, a woken turn, or up to
          // 15 s after a settle with background work still running or a wake whose next fire the row serves pending):
          // the watch applier may re-arm that same native turn on it (lib/watch_tracker.js applyNativeCoworkSnapshot).
          ...(served.resume_hold && served.state === 'working' ? { task_resume_hold: true } : {}),
          // After a Stop, the parent's hand-back turn and every state served from its settle (lib/browser_code_hold_policy.js
          // CANCELLED, Kaj 2026-11-10): the watch re-arms, or corrects, a clear the Stop left cancelled on it.
          ...(served.after_stop ? { stop_hand_back: true } : {}),
          // The Stop after the parent's reply (lib/browser_code_hold_policy.js LATE STOP, Kaj 2026-11-11): cancelled at the record its
          // cancel rests on, whose time is the cancel's own (the time the watch stamps on it); the watch corrects a done clear an earlier
          // read of that Stop left (a read between the agent's end and the worker's acknowledgement).
          ...(served.late_stop ? { stop_after_reply: served.late_stop, native_terminal_at: served.late_stop.at || native.native_terminal_at } : {}),
          ...(served.hold ? { code_hold: served.hold } : {}), ...(served.woken ? { code_woken_turn: served.woken } : {}) };
      } else if (taskFacts) {
        const lifecycle = reduceCodeBrowserBackgroundTasks(originalHistory, { conversationId: page.session_id, parentState: native.native_state });
        taskLifecycles.set(page.session_id, lifecycle);
        // The page-equivalent reduction (recordings banked before hold-v2 replay under this policy, and a capture's own page state is
        // graded against it): a root task's natural end that the settled turn came too late to take is taken by a root turn of its own,
        // which the page shows working (live 2026-11-09 R8v3; no banked recording holds such an end, so every one replays as before).
        const late = lifecycle.state === 'done' && !lifecycle.source_gap
          ? holdPolicy.openWokenTurn(originalHistory, native.native_turn_id || '', lifecycle, { lateOnly: true }) : null;
        const legacyState = late ? 'working' : lifecycle.state;
        native = { ...native, native_state: legacyState, generating: legacyState === 'working',
          needs_input: legacyState === 'needs_input', completion_signal: legacyState === 'done',
          task_source_gap: lifecycle.source_gap, task_hold_parent: lifecycle.hold_parent,
          // A background Agent's terminal holds a parent that already replied (R8): the watch applier may
          // re-arm that same native turn on it (lib/watch_tracker.js applyNativeCoworkSnapshot).
          ...((lifecycle.resume_hold || late) && legacyState === 'working' ? { task_resume_hold: true } : {}) };
      } else taskLifecycles.delete(page.session_id);
      // A cancelled query cannot leave its still-running children working, and a child of an earlier
      // query that never closed natively was drained with that query: it is not part of current work.
      // The query's own cancel (the conversation reducer's), not the row's served state: a sub-agent that survived the Stop, or
      // the parent's hand-back turn after it, serves the row working or done while the stopped query's other children stay
      // cancelled (a running task's own lane is kept below).
      for (const child of lanes) {
        if ((child.state === 'working' || child.state === 'blocked')
          && (child.query !== native.native_turn_id || native.native_state === 'cancelled' || result.snapshot.native_state === 'cancelled')
          && !taskFacts?.tasks.some(t => t.child_id === child.id && t.state === 'running')) child.state = 'cancelled';
      }
      if (!metadataDenied) {
        const previousOwner = metadataOwners.get(ownMetadataKey);
        const ownQuery = nativeQueryIdentity(body.events);
        const currentEvents = body.events.filter(e => ownQuery.querySequence && BigInt(e.sequence_num) >= BigInt(ownQuery.querySequence));
        const sameOwner = previousOwner?.source_epoch === body.source_epoch && previousOwner?.metadata_source_epoch === body.metadata_source_epoch
          && previousOwner?.query_id === ownQuery.query;
        const kept = mergeLevelRecords(sameOwner ? levels.get(ownMetadataKey) : null, currentEvents, new Set(currentEvents.map(e => e.sequence_num)));
        if (kept) levels.set(ownMetadataKey, kept); else levels.delete(ownMetadataKey);
        // The same record object while nothing it states changed, so a reader memoized on the list keeps its reading.
        // Like the session object's info below, the 0.9.22 displayed items (the turn's counts and list cost, each child's
        // context and interval) come only from a post that states the page's metadata consent; one that states none
        // (an unconsented or older sender) serves none of them.
        const stated = body.metadata_consent === true;
        const turn = stated ? displayedItems.turnResultLevel(currentEvents, { frontendSessionId: page.page_session_id, nativeSessionId: page.session_id }) : null;
        const priorTurn = turnResults.get(ownMetadataKey);
        if (!turn) turnResults.delete(ownMetadataKey);
        else if (!priorTurn || JSON.stringify(priorTurn) !== JSON.stringify(turn)) turnResults.set(ownMetadataKey, turn);
        const childItems = stated ? displayedItems.childStatements(body.events, { lanes, query: ownQuery }) : { usage: [], durations: [] };
        const info = !metadataDenied && body.metadata_consent === true && /^[A-Za-z0-9_-]{8,100}:(0|[1-9]\d{0,15})$/.test(body.metadata_source_epoch || '')
          ? code.cleanSessionInfo(body.session_info, page.session_id, body.events) : null;
        setSessionLevel(ownMetadataKey, code.cleanLevel(body.level), info?.stated_at || body.source_observed_at, info);
        metadataOwners.delete(ownMetadataKey);
        metadataOwners.set(ownMetadataKey, { session_id:page.session_id, tab_id:body.tab_id, source_epoch:body.source_epoch,
          metadata_source_epoch:body.metadata_source_epoch, query_id:ownQuery.query, query_sequence:ownQuery.querySequence,
          last_sequence:body.events.at(-1)?.sequence_num,
          sdk_session_id:info?.sdk_session_id || ownQuery.sdk, sdk_ambiguous:ownQuery.ambiguous,
          qualification:Object.fromEntries(['surface','session_id','page_session_id','environment_kind','origin','environment_id','model','repository']
            .map(field => [field, typeof q[field] === 'string' ? q[field].slice(0,500) : ''])), observed_at:body.source_observed_at,
          child_models: body.events.map(raw => {
            const model = code.projectChildModel(raw), event = model && ordered.find(e => e.event_id === model.event_id);
            const child = model && lanes.find(c => c.id === model.agent_id);
            return model && event && !event.payload.invalid_attribution && child?.query === ownQuery.query
              && child.sdk_session_id === model.sdk_session_id && model.sdk_session_id === ownQuery.sdk
              && BigInt(model.sequence_num) >= BigInt(ownQuery.querySequence || '0') ? model : null;
          }).filter(Boolean),
          // The current query's child lanes' own context readings and completed Agent-invocation intervals.
          child_usage: childItems.usage, child_durations: childItems.durations });
        while (metadataOwners.size > MAX_SESSIONS * 2) {
          const oldest = metadataOwners.keys().next().value;
          for (const map of [metadataOwners, levels, sessionLevels, combinedLevels, turnResults]) map.delete(oldest);
        }
      }
      while (histories.size > MAX_SESSIONS) {
        const oldest = histories.keys().next().value;
        for (const map of [histories, normalized, contents, contentGenerations, children, qualifications, levels, sessionLevels, combinedLevels, taskLifecycles, questionConsents, wakeLists, turnResults, holdAnchors]) map.delete(oldest);
        for (const [key, owner] of metadataOwners) if (owner.session_id === oldest)
          for (const map of [metadataOwners, levels, sessionLevels, combinedLevels, turnResults]) map.delete(key);
      }
      children.set(page.session_id, lanes);
      qualifications.set(page.session_id, metadataDenied ? { ...q, model: '' } : q);
    }
    questionConsents.set(page.session_id, available && body.stream_optin === true);
    if (!available || body.stream_optin === false) dropContent(page.session_id);
    else if (body.stream_optin !== true) {
      // Older structural senders may retain legacy text, but cannot authorize new question bodies.
      for (const record of contents.get(page.session_id)?.values() || [])
        { for (const tool of Object.values(record.tools || {})) { delete tool.questions; delete tool.task_input; }
          for (const result of Object.values(record.results || {})) delete result.task_result;
          delete record.task_output; }
    }
    const row = { ...native, provider: 'claude', surface: 'code', conversation_id: page.session_id,
      tab_id: body.tab_id, url: body.url,
      title: available && body.stream_optin === true && /^[A-Za-z0-9_-]{8,100}:(0|[1-9]\d{0,15})$/.test(body.body_source_epoch || '') && body.body_consent === true
        ? code.cleanSessionTitle(body.native_title, page.session_id)?.text || '' : '',
      ...(available && body.stream_optin === true && /^[A-Za-z0-9_-]{8,100}:(0|[1-9]\d{0,15})$/.test(body.body_source_epoch || '') && body.body_consent === true && code.cleanSessionTitle(body.native_title, page.session_id) ? { title_source: 'native-session-title' } : {}),
      qualification: Object.fromEntries(['surface', 'session_id', 'page_session_id', 'environment_kind', 'origin', 'environment_id', 'model', 'repository']
        .map(key => [key, key === 'model' && metadataDenied ? '' : typeof q[key] === 'string' ? q[key].slice(0, 500) : ''])),
      children: (children.get(page.session_id) || []).map(child => ({ id: child.id, parent_id: child.parent_id, query: child.query,
        state: child.state, started_at: child.started_at, ended_at: child.ended_at, tool_count: child.tool_count,
        open_tool_count: child.open_tool_count, ok: child.ok })),
      ...(typeof body.metadata_consent === 'boolean' ? { metadata_consent: body.metadata_consent,
        ...(metadataEpoch ? { metadata_source_epoch: body.metadata_source_epoch } : {}) }
        : oldMetadataEpoch && old.source_epoch === body.source_epoch ? { metadata_consent: false, metadata_source_epoch: old.metadata_source_epoch } : {}),
      source_epoch: body.source_epoch, source_observed_at: body.source_observed_at, history_length: available ? body.events.length : (old?.history_length || 0),
      observation_sequence: body.observation_sequence, source_available: available, updated_at: body.source_observed_at };
    tabs.set(body.tab_id, row);
    for (const raw of body.events) {
      const p = raw?.payload, n = /^\d{1,20}$/.test(String(raw?.sequence_num ?? '')) ? Number(raw.sequence_num) : null;
      if (raw?.source !== 'worker' || p?.subtype !== 'init' || p.parent_tool_use_id != null || !['system', 'unsupported'].includes(p.type)
        || n === null || !code.coworkWorkerBuild(p.claude_code_version)) continue;
      const prior = workerBuilds.get(page.session_id);
      if (!prior || n >= prior.sequence) workerBuilds.set(page.session_id, Object.freeze({ build: p.claude_code_version, sequence: n }));
    }
    while (workerBuilds.size > 200) workerBuilds.delete(workerBuilds.keys().next().value);
    return { ok: true, snapshot: view(row), content_accepted: contentAccepted };
  }
  /** Retained structural history plus opt-in content and derived child lanes for the live feed. */
  function history(sessionId, tabId = null) {
    const events = normalized.get(sessionId) || histories.get(sessionId);
    if (!events) return null;
    const available = [...tabs.values()].some(row => row.conversation_id === sessionId && view(row).source_available);
    if (!Number.isInteger(tabId)) tabId = [...tabs.values()].filter(row => metadataOwner(sessionId,row.tab_id))
      .sort((a,b) => Date.parse(b.source_observed_at)-Date.parse(a.source_observed_at))[0]?.tab_id;
    const owner = metadataOwner(sessionId, tabId);
    const qualification = owner?.qualification || qualifications.get(sessionId);
    return { events: events.map(e => structuredClone(e)), content: available ? structuredClone(Object.fromEntries(contents.get(sessionId) || [])) : {},
      child_models: owner ? structuredClone(owner.child_models || []) : [],
      child_usage: owner ? structuredClone(owner.child_usage || []) : [],
      child_durations: owner ? structuredClone(owner.child_durations || []) : [],
      question_content_optin: available && questionConsents.get(sessionId) === true,
      children: (children.get(sessionId) || []).map(c => ({ ...c })), task_lifecycle: structuredClone(taskLifecycles.get(sessionId) || null),
      hold_policy: policy,
      ...(wakeLists.get(sessionId)?.length ? { notification_wakes: structuredClone(wakeLists.get(sessionId)) } : {}),
      qualification: qualification ? { ...qualification, model: owner ? qualification.model : '' } : null };
  }
  /**
   * The level records (U10/U11): the session object's own effort statement first, then the retained
   * history's, oldest first; the same array until one of them changes.
   */
  function stats(sessionId, tabId = null) {
    if (!Number.isInteger(tabId)) tabId = [...tabs.values()].filter(row => metadataOwner(sessionId,row.tab_id))
      .sort((a,b) => Date.parse(b.source_observed_at)-Date.parse(a.source_observed_at))[0]?.tab_id;
    if (!metadataOwner(sessionId,tabId)) return null;
    const key = metadataKey(sessionId,tabId), events = levels.get(key) || null, meta = sessionLevels.get(key) || null;
    const turn = turnResults.get(key) || null;
    if (!meta && !turn) { combinedLevels.delete(key); return events; }
    const cached = combinedLevels.get(key);
    if (cached && cached.meta === meta && cached.events === events && cached.turn === turn) return cached.list;
    const list = Object.freeze([...(meta ? [meta] : []), ...(events || []), ...(turn ? [turn] : [])]);
    combinedLevels.set(key, { meta, events, turn, list });
    return list;
  }
  return { holdPolicy: policy, ingest, history, stats, metadataOwner, clearContent, contentGeneration, workerBuild: sessionId => workerBuilds.get(sessionId) || null, hasContent: sessionId => (contents.get(sessionId)?.size || 0) > 0, list: () => [...tabs.values()].map(view),
    find: (cid, tabId) => {
      if (Number.isInteger(tabId)) { const row = tabs.get(tabId); return row?.conversation_id === cid ? view(row) : null; }
      // Pasted-URL linking carries no tab: prefer a live row, then the most recently observed one.
      const rows = [...tabs.values()].filter(r => r.conversation_id === cid).map(view)
        .sort((a, b) => (Number(b.source_available) - Number(a.source_available)) || (Date.parse(b.source_observed_at) - Date.parse(a.source_observed_at)));
      return rows[0] || null;
    },
    removeTab: id => { const row = tabs.get(id); if (row) { row.source_available = false; const set = retired.get(id) || new Set(); set.add(row.source_epoch); if (set.size > 50) set.delete(set.values().next().value); retired.set(id, set); } },
    pruneMissingTabs: ids => { for (const [id, row] of tabs) if (!ids.includes(id)) row.source_available = false; } };
}
module.exports = { isBrowserCode, createBrowserCodeStore, reduceCodeChildren, codeChildResultMatches, cleanContentRecord, AGENT_TOOL_NAMES, CONTENT_CAPS, SOURCE_FRESH_MS };
