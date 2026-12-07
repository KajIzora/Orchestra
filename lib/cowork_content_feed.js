'use strict';

const { createHash } = require('node:crypto');
// Shared SDK envelope content projection, not Code route/source inheritance.
const { projectContent, cleanCoworkAgentFinalIdentity, projectQuestions, projectQuestionAnswers, projectTaskInput, projectTaskResult, CONTENT_CAPS, coworkWorkerBuild } = require('../extensions/chat-watch/code-watch-signals');
const { invalidAttribution, nativeQueryId, projectEvent, cleanResultCost } = require('../extensions/chat-watch/cowork-watch-signals');
const { cleanHandback } = require('./browser_code_child_report');
// Keep this store seam independent of the normalizer: that module imports watch
// attribution, which in turn imports browser_cowork while its store loads here.
const CAPS = { promptText: CONTENT_CAPS.prompt, noteText: CONTENT_CAPS.text,
  stopText: CONTENT_CAPS.result, detail: CONTENT_CAPS.detail };
const clamp = (value, limit) => typeof value === 'string' ? value.replace(/[\r\n\t]+/g, ' ').slice(0, limit) : '';
const clampBlock = (value, limit) => typeof value === 'string' ? value.trim().slice(0, limit) : '';
const SESSION = /^cse_[A-Za-z0-9]{1,160}$/;
const ID = /^[A-Za-z0-9_.:-]{1,200}$/;
const AGENT_TOOLS = new Set(['Agent', 'Task']);
const DESKTOP_COWORK_EFFORT = /^(?:minimal|low|medium|high|xhigh|max|ultra|adaptive)$/;
// A child lane's effort row: the Agent call's own stated effort input (coworkContentRows), one per call.
const CHILD_EFFORT_SOURCE = 'native-agent-call-input', CHILD_EFFORT_PART = 'child-effort:';
const MAX_CONTENT_EVENTS = 1200;
// Filled on first use, so this module loads exactly what it loaded before.
let childProgress = null;
const copy = (v, n) => typeof v === 'string' ? v.slice(0, n) : '';

// Desktop control envelopes may omit their owner. Exact tool/request linkage
// supplies it, but every owner field the envelope does state must agree.
function matchesDesktopCoworkChildTool(payload, tool) {
  return !!tool?.parent && !!tool.sdk && !!tool.query
    && (!Object.hasOwn(payload, 'parent_tool_use_id') || payload.parent_tool_use_id === tool.parent)
    && (!Object.hasOwn(payload, 'session_id') || payload.session_id === tool.sdk)
    && (!Object.hasOwn(payload, 'user_message_uuid') || payload.user_message_uuid === tool.query)
    && (!Object.hasOwn(payload, 'user_message_uuids') || Array.isArray(payload.user_message_uuids)
      && payload.user_message_uuids.length > 0 && payload.user_message_uuids.every(id => id === tool.query));
}

/** Only callers with current explicit body consent may call this on native bodies. */
function projectCoworkContent(events, options = {}) {
  return projectContent((Array.isArray(events) ? events : []).filter(e => e?.payload && !invalidAttribution(e.payload)
    && !(e.source === 'client' && e.payload.type === 'user' && e.payload.shouldQuery === false)
    && !(options.sessionId && e.source === 'client' && e.payload.type === 'user'
      && e.payload.session_id && e.payload.session_id !== options.sessionId)), options);
}

// The body belongs to the notification's durable event key. Joining it to the
// child end-turn and the parent resume is the background-child reader's job.
function cleanCoworkChildTaskReport(raw, event) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Object.hasOwn(raw, 'cowork_child_task_report')) return null;
  const report = raw.cowork_child_task_report;
  if (typeof report !== 'string' || report.length > CONTENT_CAPS.result || !report.trim()) return null;
  const checked = projectEvent(event, { coworkNotificationReport: true });
  return checked?.payload.summary_is_report === true ? report : null;
}

function cleanDesktopAgentResult(raw, event) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length !== 8) return null;
  const { tool_id, task_id, sdk_session_id, model, duration_ms, query_id, sequence, stated_at } = raw;
  const p = event.payload;
  const statedQuery = p.user_message_uuid ?? p.user_message_uuids?.[0] ?? null;
  const blocks = p.message?.content?.filter(block => block.type === 'tool_result');
  if (event.source !== 'worker' || p.type !== 'user' || p.uuid !== event.event_id || p.parent_tool_use_id !== null
    || p.is_error === true || typeof sdk_session_id !== 'string' || !ID.test(sdk_session_id) || p.session_id !== sdk_session_id
    || typeof tool_id !== 'string' || !ID.test(tool_id) || blocks?.length !== 1
    || blocks[0].tool_use_id !== tool_id || blocks[0].is_error === true
    || typeof task_id !== 'string' || !ID.test(task_id)
    || typeof model !== 'string' || !/^claude-[A-Za-z0-9][A-Za-z0-9._-]{0,87}$/.test(model)
    || !Number.isSafeInteger(duration_ms) || duration_ms < 0 || query_id !== statedQuery
    || p.user_message_uuids?.some(id => id !== query_id)
    || sequence !== String(event.sequence_num) || stated_at !== event.created_at
    || !Number.isFinite(Date.parse(stated_at))) return null;
  return { tool_id, task_id, sdk_session_id, model, duration_ms, query_id, sequence, stated_at };
}

// The model claim of a completed Agent result's ownership fact (resolved_model, or resolved_model_refused for a malformed
// or contradictory claim) is the page's metadata: the public extension withholds it with its metadata switch off, on the
// structural event and on its content sidecar alike (extensions/chat-watch-public/runtime-contract.js, since 2026-12-06).
// Across a switch change the event the store retains (the richer projection, restatedRecord) and a posted sidecar, or two
// posted sidecars, can differ by that claim alone. That is the same record, not a changed one: the sidecar keeps the
// statement both sides make, a model claim only where both state the same one (lib/cowork_browser_child_final.js
// attributes a child's model only then), and the store keeps the richer of two retained sidecars (lib/browser_cowork.js).
// The child final reader matches an untyped sub-agent's records to their sidecars by the same rule.
const MODEL_CLAIM_KEYS = ['resolved_model', 'resolved_model_refused'];
const hasModelClaim = value => !!value && typeof value === 'object' && MODEL_CLAIM_KEYS.some(key => Object.hasOwn(value, key));
function withoutModelClaim(value) {
  if (!hasModelClaim(value)) return value;
  const { resolved_model, resolved_model_refused, ...statement } = value;
  return statement;
}
const sameStatement = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/** The statement a structural identity and its sidecar's identity both make (equal, or apart from one side's model claim); else null. */
function agreedFinalIdentity(identity, source) {
  if (!identity || !source) return null;
  if (sameStatement(identity, source)) return identity;
  if (hasModelClaim(identity) && hasModelClaim(source)) return null;
  const common = withoutModelClaim(identity);
  return sameStatement(common, withoutModelClaim(source)) ? common : null;
}
/** Of two retained sidecar statements of one event's Agent final: the same one, or the one adding only a model claim; else null. */
function richerFinalSource(prior, next) {
  if (!prior || !next || prior.refused || next.refused) return null;
  if (sameStatement(prior, next)) return next;
  if (hasModelClaim(prior) && hasModelClaim(next)) return null;
  if (!sameStatement(withoutModelClaim(prior), withoutModelClaim(next))) return null;
  return hasModelClaim(prior) ? prior : next;
}

/** Sanitize a sidecar against the exact admitted structural event/tool identities. */
function cleanCoworkContentRecord(raw, event, { coworkNotificationReport = false, desktop = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !event?.payload || event.payload.invalid_attribution) return null;
  const p = event.payload, out = {};
  const agentResult = desktop && cleanDesktopAgentResult(raw.desktop_agent_result, event);
  if (agentResult) out.desktop_agent_result = agentResult;
  if (desktop && event.source === 'worker' && p.type === 'result' && p.parent_tool_use_id == null
    && p.uuid === event.event_id && p.subtype === 'success' && p.is_error === false
    && p.terminal_reason === 'completed' && (!p.terminal_origin || p.terminal_origin === 'human')) {
    const cost = cleanResultCost(raw.desktop_result_cost);
    if (cost) out.desktop_result_cost = cost;
  }
  const report = coworkNotificationReport === true ? cleanCoworkChildTaskReport(raw, event) : null;
  if (report !== null) out.cowork_child_task_report = report;
  const progress = (childProgress ??= require('./cowork_browser_child_progress')).cleanCoworkBrowserChildProgress(raw,event);
  if (progress) out.cowork_native_child_progress_source = progress;
  const supplied = raw.cowork_agent_final_source;
  const identity = agreedFinalIdentity(cleanCoworkAgentFinalIdentity(event.cowork_agent_final_identity),
    cleanCoworkAgentFinalIdentity(supplied));
  if (identity) {
    out.cowork_agent_final_source = { ...identity,
      ...(typeof supplied.prompt === 'string' && supplied.prompt.length <= 8000 ? { prompt: supplied.prompt } : {}),
      ...(identity.kind === 'result' && typeof supplied.text === 'string' && supplied.text.length <= CONTENT_CAPS.result
        ? { text: supplied.text } : {}) };
  }
  if ((event.source === 'client' && p.type === 'user' && p.shouldQuery !== false)
    || event.source === 'client' && p.type === 'control_request' && nativeQueryId(event)
    || event.source === 'worker' && p.type === 'assistant') {
    if (raw.text) out.text = copy(raw.text, event.source === 'client' ? CONTENT_CAPS.prompt : CONTENT_CAPS.text);
    const fullPrompt = raw.desktop_full_prompt;
    if (desktop && p.type === 'user' && p.client_platform === 'desktop_app' && p.parent_tool_use_id == null
      && !Object.hasOwn(p, 'session_id') && nativeQueryId(event) === event.event_id
      && typeof fullPrompt === 'string' && fullPrompt.length > CAPS.promptText && fullPrompt.length <= 4000
      && fullPrompt === fullPrompt.trim() && raw.text === fullPrompt.slice(0, CAPS.promptText)) {
      out.desktop_full_prompt = fullPrompt;
    }
  }
  if (event.source === 'worker' && p.type === 'result' && raw.result) out.result = copy(raw.result, CONTENT_CAPS.result);
  const tools = new Set((p.message?.content || []).filter(b => b.type === 'tool_use').map(b => b.id));
  if (p.type === 'control_request' && p.request?.tool_use_id) tools.add(p.request.tool_use_id);
  const ends = new Set((p.message?.content || []).filter(b => b.type === 'tool_result').map(b => b.tool_use_id));
  if (raw.tools && typeof raw.tools === 'object') {
    const kept = Object.create(null);
    for (const [key, value] of Object.entries(raw.tools).slice(0, 100)) {
      if (!ID.test(key) || !tools.has(key) || !value || typeof value !== 'object') continue;
      const entry = {};
      for (const [field, limit] of [['detail', 200], ['prompt', 200], ['name', 120]]) if (typeof value[field] === 'string' && value[field]) entry[field] = copy(value[field], limit);
      const nativeName = p.request?.tool_use_id === key ? p.request.tool_name
        : (p.message?.content || []).find(b => b.type === 'tool_use' && b.id === key)?.name;
      if (nativeName === 'AskUserQuestion') {
        const questions = projectQuestions(value.questions);
        if (questions.length) entry.questions = questions;
      }
      // A child's SubagentHandback report, only on that child's own call, by the one rule Code's store keeps it by
      // (lib/browser_code_child_report.js cleanHandback): a bound /chat page's background agent's final is that report
      // (lib/cowork_browser_child_final.js). Until 2026-11-08 this store kept none (live merged-BG11/BG12).
      const handback = cleanHandback(value, event, nativeName, CONTENT_CAPS.result);
      if (handback) entry.handback = handback;
      const taskInput = projectTaskInput(nativeName, value.task_input);
      if (taskInput) entry.task_input = taskInput;
      if (Object.keys(entry).length) kept[key] = entry;
    }
    if (Object.keys(kept).length) out.tools = kept;
  }
  if (raw.results && typeof raw.results === 'object') {
    const kept = Object.create(null);
    for (const [key, value] of Object.entries(raw.results).slice(0, 100)) {
      if (!ID.test(key) || !ends.has(key) || !value || typeof value !== 'object') continue;
      const end = (p.message?.content || []).find(b => b.type === 'tool_result' && b.tool_use_id === key);
      const taskResult = end.is_error === true ? null : projectTaskResult(value.task_result), text = copy(value.text, 2000);
      if (text || taskResult) kept[key] = { ...(text ? { text } : {}), ...(taskResult ? { task_result: taskResult } : {}) };
      const final = out.cowork_agent_final_source;
      if (end.is_error !== true && final?.kind === 'result' && final.tool === key && final.text?.trim()
        && value.child_final === final.text.trim()) (kept[key] ||= {}).child_final = final.text.trim();
    }
    if (Object.keys(kept).length) out.results = kept;
  }
  const answer = p.response?.response;
  if (event.source === 'client' && p.type === 'control_response' && p.response?.subtype === 'success'
    && answer?.behavior === 'allow' && answer.tool_name === 'AskUserQuestion'
    && ID.test(answer.toolUseID || '') && raw.question_answers?.tool_use_id === answer.toolUseID) {
    const answers = projectQuestionAnswers(raw.question_answers.answers);
    if (answers) out.question_answers = { tool_use_id: answer.toolUseID, answers };
  }
  return Object.keys(out).length ? out : null;
}

function boundedCoworkContent(entries) {
  const kept = [], candidates = [...entries].slice(-MAX_CONTENT_EVENTS);
  let bytes = 0;
  for (const [key, value] of candidates.reverse()) {
    const size = Buffer.byteLength(JSON.stringify(value)) + Buffer.byteLength(key) + 8;
    if (bytes + size > CONTENT_CAPS.budget) continue;
    bytes += size; kept.push([key, value]);
  }
  return new Map(kept.reverse());
}

// Reuse the CLI's rendered list summary after stricter SDK source pairing. The
// lazy import avoids the watch/store/normalizer load cycle. Missing IDs never
// reach its legacy synthetic-id fallback.
function sdkTaskTodoEvent(scratch, absMs, name, input, result, sdk) {
  input = projectTaskInput(name, input); result = projectTaskResult(result);
  const create = name === 'TaskCreate';
  const valid = input && result && result.success !== false && (create ? !!result.task?.id
    : result.success === true && result.taskId === input.taskId
      && (!input.status || !result.statusChange?.to || input.status === result.statusChange.to));
  let digest = null;
  if (sdk) {
    const native = scratch.claudeNativeTasks ??= { sdk, items: new Map(), complete: true };
    const id = create ? result?.task?.id : result?.taskId;
    const item = native.items.get(id);
    const compatible = valid && native.sdk === sdk && (create
      ? !item && !!input.subject && input.subject === result.task.subject && native.items.size < 100
      : !!item && !!input.status && input.status === result.statusChange?.to);
    native.complete &&= !!compatible;
    if (native.complete) {
      if (create) native.items.set(id, [id, input.subject, 'pending']);
      else item[2] = input.status;
      digest = createHash('sha256').update(JSON.stringify([...native.items.values()])).digest('hex');
    }
  }
  if (!valid) {
    if (!scratch.claudeTasks?.nativeDigest) return null;
    delete scratch.claudeTasks.nativeDigest;
    return { abs_ms: absMs, kind: 'meta', native_todo_cleared: true };
  }
  return require('./live_turn_normalizer').claudeTaskListTodoEvent(scratch, absMs, name, input, result, digest);
}

/**
 * Event-shaped current-query projection. Unknown child owners and ambiguous
 * queued-query ownership are omitted, never demoted into the parent lane.
 * Native lifecycle remains owned by reduceCoworkEvents / the source tracker.
 */
// A browser Cowork scheduled wake's own turn (native_turn_kind 'notification' from reduceCoworkEvents `browserCowork`, the
// notification rule's wake): its queued notification opens it as a native system prompt (the site sent it, not the person;
// no consented text exists for it, so the row is the placeholder Code's feed shows for the same turn,
// lib/browser_code_feed_adapter.js), then the wake's own root records from its own ReadNotifications (the record that
// opened it, at the wake's native_started_at) in that record's SDK, naming no query: its notes, its tools and the root
// result that settled it. A callback turn settling between the delivery and that read is not the wake's (live R9 order).
// Browser adapter callers only (nativeTaskState).
function browserWakeContentRows(history) {
  const events = history?.events || [], content = history?.content || {}, wake = history.native_turn_id;
  const sequence = event => /^\d{1,20}$/.test(String(event?.sequence_num ?? '')) ? BigInt(event.sequence_num) : null;
  const queued = events.find(event => event.event_id === wake && String(event.sequence_num) === String(history.native_turn_sequence)
    && event.source === 'client' && event.payload?.type === 'queued_notification' && !event.payload.invalid_attribution);
  if (!queued || sequence(queued) === null) return { rows: [], children: [] };
  const stamp = (event, row) => ({ ...row, abs_ms: Date.parse(event.created_at || '') || 0, cowork_session: history.session_id,
    cowork_seq: String(event.sequence_num), cowork_event_id: event.event_id, cowork_query: wake, cowork_browser_adapter: true });
  const rows = [stamp(queued, { kind: 'prompt', text: 'Scheduled wake', full_prompt: null, prompt_origin: 'native_system', cowork_part: 'prompt' })];
  const own = p => p && !p.invalid_attribution && !p.parent_tool_use_id
    && !Object.hasOwn(p, 'user_message_uuid') && !Object.hasOwn(p, 'user_message_uuids');
  const opening = events.find(event => sequence(event) !== null && sequence(event) > sequence(queued) && event.source === 'worker'
    && event.payload?.type === 'assistant' && own(event.payload) && event.created_at === history.native_started_at
    && (event.payload.message?.content || []).some(block => block.type === 'tool_use' && block.name === 'ReadNotifications'));
  const sdk = ID.test(opening?.payload.session_id || '') ? opening.payload.session_id : '';
  if (!opening || !sdk) return { rows, children: [] };
  const tools = new Map();
  for (const event of events) {
    const p = event.payload;
    if (sequence(event) === null || sequence(event) < sequence(opening) || event.source !== 'worker' || !own(p) || p.session_id !== sdk) continue;
    const record = content[event.event_id];
    if (p.type === 'assistant') {
      if (record?.text) rows.push(stamp(event, { kind: 'note', text: clampBlock(record.text, CAPS.noteText), cowork_part: 'note' }));
      for (const block of p.message?.content || []) {
        if (block.type !== 'tool_use' || !ID.test(block.id || '') || !block.name || tools.has(block.id)) continue;
        tools.set(block.id, block.name);
        rows.push(stamp(event, { kind: 'tool_start', name: block.name, detail: record?.tools?.[block.id]?.detail || '',
          cowork_tool_id: block.id, cowork_part: `start:${block.id}` }));
      }
    } else if (p.type === 'user') {
      for (const block of p.message?.content || []) {
        if (block.type !== 'tool_result' || !tools.has(block.tool_use_id)) continue;
        rows.push(stamp(event, { kind: 'tool_end', name: tools.get(block.tool_use_id),
          detail: clamp(record?.results?.[block.tool_use_id]?.text || '', CAPS.detail), ok: block.is_error !== true,
          cowork_tool_id: block.tool_use_id, cowork_part: `end:${block.tool_use_id}` }));
        tools.delete(block.tool_use_id);
      }
    } else if (p.type === 'result') {
      if (event.event_id === history.native_terminal_event_id && ['done', 'cancelled'].includes(history.native_state))
        rows.push(stamp(event, { kind: 'stop', text: record?.result ? clampBlock(record.result, CAPS.stopText) : '', cowork_part: 'stop' }));
      break;
    }
  }
  return { rows, children: [] };
}
function desktopAgentResultForTask(history, task, tool) {
  if (history.content_optin !== true || task.native_status !== 'completed' || task.is_backgrounded !== false
    || task.parent_id !== null || tool?.query !== task.query_id || tool.parent !== null || tool.sdk !== task.session_id) return null;
  // A second return for the Agent call makes ownership ambiguous, even if that return has no scalar sidecar.
  const results = history.events.filter(event => event.source === 'worker' && event.payload.type === 'user'
    && event.payload.message?.content?.some(block => block.type === 'tool_result' && block.tool_use_id === task.tool_id));
  if (results.length !== 1) return null;
  const [event] = results;
  const p = event.payload, sequence = Number(event.sequence_num);
  const stated = cleanDesktopAgentResult(history.content?.[event.event_id]?.desktop_agent_result, event);
  if (!stated || p.invalid_attribution || stated.task_id !== task.task_id || stated.tool_id !== task.tool_id
    || stated.sdk_session_id !== task.session_id || !Number.isSafeInteger(sequence)
    || sequence <= task.started_sequence || sequence < task.terminal_sequence
    || p.user_message_uuid != null && p.user_message_uuid !== task.query_id
    || p.user_message_uuids?.some(id => id !== task.query_id)
    || !Number.isFinite(Date.parse(event.created_at))) return null;
  const provenance = {
    source: 'structured-agent-tool-use-result', native_session_id: history.session_id,
    query_id: task.query_id, sdk_session_id: task.session_id, native_task_id: task.task_id,
    tool_id: task.tool_id, started_sequence: String(task.started_sequence),
    result_event_id: event.event_id, result_sequence: String(event.sequence_num), stated_at: event.created_at,
  };
  return {
    model: stated.model, model_source: 'native-agent-result-resolved-model',
    model_label: 'Native reported resolved child model', model_semantics: 'native-reported-resolved-child-model',
    model_provenance: provenance,
    reported_turn_duration_ms: stated.duration_ms, reported_turn_duration_source: 'native-own-child-reported-turn-duration',
    reported_turn_duration_semantics: 'native-reported-turn-interval', reported_turn_duration_provenance: provenance,
  };
}

function desktopChildContextForTask(history, task, started, terminal) {
  if (!history.desktop_child_contexts?.size) return null;
  const record = history.events.findLast(event => {
    const p = event.payload, seq = Number(event.sequence_num);
    return event.source === 'worker' && p.type === 'assistant' && p.parent_tool_use_id === task.tool_id
      && p.session_id === task.session_id && p.uuid === event.event_id && !p.invalid_attribution
      && Number.isSafeInteger(seq) && seq >= task.started_sequence
      && (task.terminal_sequence == null || seq <= task.terminal_sequence)
      && (p.user_message_uuid == null || p.user_message_uuid === task.query_id)
      && !p.user_message_uuids?.some(id => id !== task.query_id);
  });
  const used = history.desktop_child_contexts.get(record?.event_id)?.value;
  const at = Date.parse(record?.created_at);
  const end = task.terminal_sequence == null ? Infinity : Date.parse(terminal?.created_at);
  if (!Number.isSafeInteger(used) || used <= 0 || !(Date.parse(started?.created_at) <= at && at <= end)) return null;
  return { context_used_tokens: used, source: 'claude-desktop-cowork-native-child-context', stated_at: record.created_at };
}

function coworkContentRows(history, { nativeTaskState = false, retainedWindow = false } = {}) {
  const events = history?.events || [], content = history?.content || {};
  const query = history?.native_turn_id;
  if (!query) return {rows:[],children:[]};
  if(history.native_turn_kind==='notification')return nativeTaskState===true?browserWakeContentRows(history):{rows:[],children:[]};
  const rows = [], childModelRows = [], children = new Map(), tools = new Map(), gates = new Map(), active = new Set();
  // The current query's resumes (a browser Cowork history, reduceCoworkEvents `browserCowork`: the session's own woken
  // worker turns after the query settled done). A resume's own root records (no query named, its SDK, from its opening
  // through its settle) are this query's, so its notes and tools are served on this turn, and its settle is its own stop.
  const resumes = nativeTaskState === true && Array.isArray(history.native_resumes) ? history.native_resumes.filter(r => r
    && /^\d{1,20}$/.test(String(r.opened_sequence)) && ID.test(r.sdk_session_id || '')
    && (r.terminal_sequence === '' || /^\d{1,20}$/.test(String(r.terminal_sequence)))) : [];
  const resumeOf = (event, p) => event.source === 'worker' && !p.parent_tool_use_id
    && !Object.hasOwn(p, 'user_message_uuid') && !Object.hasOwn(p, 'user_message_uuids')
    && /^\d{1,20}$/.test(String(event.sequence_num)) && resumes.find(r => p.session_id === r.sdk_session_id
      && BigInt(event.sequence_num) >= BigInt(r.opened_sequence)
      && (r.terminal_sequence === '' || BigInt(event.sequence_num) <= BigInt(r.terminal_sequence))) || null;
  const queryStarts = new Map();
  const nativeChildQueries = new Map();
  const taskLists = new Map();
  const desktopCowork = history.source_kind === 'claude-desktop-cowork-chrome';
  const todoSource = desktopCowork ? 'cowork-desktop-sdk-plan' : 'cowork-browser-sdk-plan';
  const todoQueryStart = nativeTaskState ? events.findIndex(event => nativeQueryId(event) === query) : -1;
  const todoInits = todoQueryStart >= 0 ? events.slice(todoQueryStart + 1).filter(event => {
    const p = event.payload;
    return event.source === 'worker' && p?.type === 'system' && p.subtype === 'init' && !p.invalid_attribution
      && !p.parent_tool_use_id && ID.test(p.session_id || '') && Array.isArray(p.user_message_uuids) && p.user_message_uuids.length === 1
      && p.user_message_uuids[0] === query && (!p.user_message_uuid || p.user_message_uuid === query);
  }) : [];
  // The Desktop worker can initialize the same SDK and query again after an
  // AskUserQuestion answer. It continues that SDK's checklist.
  const firstTodoInit = todoInits[0];
  const conflictingTodoInit = desktopCowork && todoInits.find(event => event.payload.session_id !== firstTodoInit.payload.session_id);
  const todoInit = firstTodoInit && (desktopCowork || todoInits.length === 1) && (history.native_sdk_session_id == null
    || history.native_sdk_session_id === firstTodoInit.payload.session_id) ? firstTodoInit : null;
  const nativeCloudQuestions = history.source_kind === 'claude-cowork-native-disk-tree'
    && history.source_available === true && history.lifecycle_available === false
    && history.native_current_typed_query_complete === true;
  // Browser Cowork publishes the same native SDK task lifecycle envelopes as
  // Code. Reuse the exact structural joins, never Code's body/metadata source.
  // Cloud/legacy callers remain on their separately qualified source contract.
  // A bound /chat page's sessionless PerformAction query is its session's own (the store admitted the history only
  // from pages showing this session, by their route or binding): before 2026-11-06 the joins refused it, so every child
  // task of a /chat turn stayed unjoined and its lane was served unknown with its own rows withheld.
  // `retainedWindow` is a capture replay's only (lib/claude_web_recording.js coworkChildLanes: the armed log's history may
  // open after sequence 1). The adapter's own serving (pump below) passes no option: its joins read the store's retained
  // history from sequence 1, as before.
  const taskOptions = { conversationId: history.session_id, parentState: history.native_state,
    sourceAvailable: history.source_available === true, historyLimit: 5000, sessionlessQueries: true,
    ...(retainedWindow === true ? { retainedWindow: true } : {}) };
  const native = nativeTaskState ? desktopCowork
    ? require('./claude_desktop_cowork_stop').reduceDesktopCoworkTaskFacts(events, taskOptions, history)
    : require('./claude_code_browser_background_tasks').reduceCodeBrowserBackgroundTasks(events, taskOptions) : null;
  const nativeTasks = new Map();
  for (const task of native?.task_generations || []) if (task.task_type === 'local_agent' && task.query_id === query)
    nativeTasks.set(task.child_id, task);
  const typedHints = new Set(nativeTaskState ? events.filter(event => event.payload?.type === 'system'
    && event.payload.subtype === 'task_started' && event.payload.task_type === 'local_agent')
    .map(event => event.payload.tool_use_id).filter(id => ID.test(id || '')) : []);
  const stamp = (event, row, owner) => ({ ...row, abs_ms: Date.parse(event.created_at || '') || 0,
    cowork_session: history.session_id, cowork_seq: String(event.sequence_num), cowork_event_id: event.event_id,
    cowork_query: query, ...(nativeTaskState ? { cowork_browser_adapter: true } : {}), ...(history.lifecycle_available === false ? { cowork_lifecycle_available: false, cowork_native_state_scope: 'retained_history' }
      : history.native_state_scope === 'open_native_stream' ? { cowork_lifecycle_available: true, cowork_native_state_scope: 'open_native_stream' } : {}),
    ...(nativeCloudQuestions ? { cowork_cloud_native_content: true, cowork_cloud_native_sdk: history.native_sdk_session_id,
      ...(row.kind === 'todo' ? { cowork_cloud_native_todo: true } : {}) } : {}),
    ...(owner ? { agent_id: owner.id, agent_type: 'Agent', ...(owner.name ? { agent_name: owner.name } : {}) } : {}),
    ...(nativeTaskState && owner && nativeTasks.has(owner.id) ? {
      cowork_browser_native_child: true, cowork_native_task_id: nativeTasks.get(owner.id).task_id,
      cowork_native_task_tool_id: nativeTasks.get(owner.id).tool_id,
      cowork_native_sdk_session: nativeTasks.get(owner.id).session_id,
      cowork_native_task_started_sequence: String(nativeTasks.get(owner.id).started_sequence),
    } : {}) });
  const finishChild = (event, child) => {
    if (nativeTaskState && (typedHints.has(child.id) || nativeTasks.has(child.id))) return;
    if (!child.terminal || child.open.size) return;
    child.state = history.native_state === 'cancelled' && !child.terminal.ok ? 'cancelled' : 'done';
    rows.push(stamp(event, { kind: 'stop', text: child.terminal.text || '', cowork_part: `child-stop:${child.id}` }, child));
    child.terminal = null;
  };
  for (const event of events) {
    const p = event.payload, record = content[event.event_id];
    if (!p || p.invalid_attribution) continue;
    if (event === conflictingTodoInit) {
      rows.push(stamp(event, { kind: 'meta', native_todo_cleared: true,
        native_todo_source: todoSource, native_todo_query_id: query, cowork_part: 'todo-root-conflict' }));
    }
    const progress = record?.native_child_progress;
    if (nativeCloudQuestions && progress && event.source === 'worker' && p.type === 'system' && p.subtype === 'task_progress') {
      const child = children.get(progress.tool_id), tool = tools.get(progress.tool_id);
      if (child && !child.parent && tool?.name === 'Agent' && tool.open && tool.query === query
        && tool.sdk === history.native_sdk_session_id && p.session_id === tool.sdk
        && progress.query_id === query && progress.sdk_session_id === tool.sdk
        && progress.event_id === event.event_id && progress.sequence === String(event.sequence_num)
        && progress.stated_at === event.created_at && ID.test(progress.child_id || '')
        && typeof progress.description === 'string' && progress.description.trim()) {
        rows.push(stamp(event, { kind: 'note', text: `Native task progress · ${clampBlock(progress.description, CAPS.noteText - 24)}`,
          cowork_native_task_progress: true, cowork_native_progress_source: 'native-task-progress-description',
          cowork_native_progress_task_id: progress.child_id, cowork_native_progress_stated_at: progress.stated_at,
          cowork_part: `native-progress:${progress.tool_id}` }, child));
      }
      continue;
    }
    if (p.type === 'native_permission_request') {
      const question = record?.native_question, tool = tools.get(p.tool_id);
      if (!nativeCloudQuestions || event.native_kind !== 'permission_request' || event.native_clock_field !== 'request.createdAt'
        || !question || !tool?.open || tool.parent || tool.name !== 'AskUserQuestion' || tool.query !== query
        || p.query_id !== query || p.sdk_session_id !== history.native_sdk_session_id || tool.sdk !== p.sdk_session_id
        || question.request_id !== p.request_id || question.tool_id !== p.tool_id
        || String(event.sequence_num) !== p.request_sequence
        || Date.parse(event.created_at) !== p.native_request_created_ms) continue;
      const questions = projectQuestions(question.questions);
      if (!questions.length || gates.has(p.request_id)) continue;
      gates.set(p.request_id, { tool, owner: null, native: p, questions });
      rows.push(stamp(event, { kind: 'gate_open', gate_kind: 'question', tool_name: tool.name, questions,
        cowork_native_permission_request: true, cowork_native_clock_field: event.native_clock_field,
        cowork_native_request_created_ms: p.native_request_created_ms, cowork_native_request_raised_ms: p.native_request_raised_ms,
        cowork_tool_id: tool.id, cowork_native_request_id: p.request_id, cowork_part: `gate:${p.request_id}` }));
      continue;
    }
    // A client user row, or a merged-transport turn handoff (its control request is the turn's query).
    const queryId = event.source === 'client' && p.type === 'user' && p.shouldQuery !== false && p.uuid
      || event.source === 'client' && p.type === 'control_request' && nativeQueryId(event);
    if (queryId) {
      active.add(queryId); queryStarts.set(queryId, String(event.sequence_num));
      if (queryId === query && record?.text) rows.push(stamp(event, { kind: 'prompt', text: clamp(record.text, CAPS.promptText),
        full_prompt: record.text, prompt_origin: 'human', cowork_part: 'prompt' }));
      continue;
    }
    if (nativeCloudQuestions && event.source === 'worker' && p.type === 'user'
      && p.parent_tool_use_id && p.session_id === history.native_sdk_session_id && ID.test(p.uuid || '')
      && children.get(p.parent_tool_use_id)?.query === query) {
      const ownChildQuery = nativeChildQueries.get(p.parent_tool_use_id) || new Set();
      ownChildQuery.add(p.uuid); nativeChildQueries.set(p.parent_tool_use_id, ownChildQuery);
    }
    const explicitQuery = p.user_message_uuid;
    if (desktopCowork && event.source === 'worker' && p.type === 'control_cancel_request') {
      const gate = gates.get(p.request_id);
      if (gate?.owner && gate.tool.query === query && matchesDesktopCoworkChildTool(p, gate.tool)) gates.delete(p.request_id);
      continue;
    }
    const ownedChildQuery = nativeCloudQuestions && p.parent_tool_use_id
      && p.session_id === history.native_sdk_session_id
      && nativeChildQueries.get(p.parent_tool_use_id)?.has(explicitQuery);
    const inferredTools = new Set((p.message?.content || []).filter(b => b.type === 'tool_result')
      .map(b => tools.get(b.tool_use_id)).filter(t => t && t.parent === (p.parent_tool_use_id || null)).map(t => t.query));
    const requestTool = tools.get(p.request?.tool_use_id), answeredGate = gates.get(p.response?.request_id);
    const knownQuery = children.get(p.parent_tool_use_id)?.query || requestTool?.query || answeredGate?.tool.query
      || (inferredTools.size === 1 ? [...inferredTools][0] : '');
    const attributedQuery = (ownedChildQuery ? knownQuery : explicitQuery) || knownQuery || (active.size === 1 ? [...active][0] : '')
      || (resumeOf(event, p) ? query : '');
    if (p.type === 'result' && !p.parent_tool_use_id && event.source === 'worker') {
      const named = new Set([p.user_message_uuid, ...(p.user_message_uuids || [])].filter(Boolean));
      for (const q of named) active.delete(q);
      // The query's own settle (a resume opens only after it settled done), then each resume's own. A woken turn that made no
      // model request (the absorbed task-notification turn after a background agent's hand-back, live 2026-11-07 merged-BG4
      // 113/114: success, no terminal_reason, stop_reason null, no text) ends its hold in the store, but it is no reply: it states
      // no stop row, so the turn's last reply stays its final text (until 2026-11-08 its blank stop left the turn with none).
      const absorbed = !record?.result && p.subtype === 'success' && p.is_error === false
        && (!Object.hasOwn(p, 'terminal_reason') || p.terminal_reason === null) && p.stop_reason === null;
      if (history.native_terminal_event_id === event.event_id
        && (['done', 'cancelled'].includes(history.native_state) || resumes.length)
        || !absorbed && resumes.some(r => r.terminal_event_id === event.event_id && String(r.terminal_sequence) === String(event.sequence_num)
          && ['done', 'cancelled'].includes(r.state))) {
        rows.push(stamp(event, { kind: 'stop', text: record?.result ? clampBlock(record.result, CAPS.stopText) : '',
          cowork_part: 'stop' }));
      }
      continue;
    }
    if (attributedQuery !== query || !queryStarts.has(query)) continue;
    const parent = Object.hasOwn(p, 'parent_tool_use_id') ? p.parent_tool_use_id || null
      : p.type === 'control_request' ? requestTool?.parent || null
        : p.type === 'control_response' ? answeredGate?.tool.parent || null : null;
    const owner = parent ? children.get(parent) : null;
    if (parent && !owner) continue;
    const ownTask = owner && nativeTasks.get(owner.id);
    if (nativeTaskState && owner && typedHints.has(owner.id) && !ownTask) continue;
    if (ownTask && Object.hasOwn(p, 'session_id') && p.session_id !== ownTask.session_id) continue;
    if (event.source === 'worker' && p.type === 'assistant') {
      const ownModel = event.stats?.model;
      if (owner && typeof ownModel === 'string' && /^[A-Za-z][A-Za-z0-9_.\[\]-]{0,159}$/.test(ownModel)) { owner.model = ownModel; rows.push(stamp(event, { kind: 'meta', model: ownModel, cowork_part: 'model' }, owner)); }
      if (record?.text) rows.push(stamp(event, { kind: 'note', text: clampBlock(record.text, CAPS.noteText), cowork_part: 'note' }, owner));
      for (const block of p.message?.content || []) {
        if (block.type !== 'tool_use' || !ID.test(block.id || '') || !block.name || tools.has(block.id)) continue;
        const tool = { id: block.id, name: block.name, parent, query, open: true, sdk: p.session_id, sequence: event.sequence_num,
          taskInput: record?.tools?.[block.id]?.task_input };
        if (desktopCowork && AGENT_TOOLS.has(block.name) && block.effort_refused !== true
          && DESKTOP_COWORK_EFFORT.test(block.effort || '')) tool.requestedEffort = block.effort;
        tools.set(block.id, tool); owner?.open.add(block.id);
        const body = record?.tools?.[block.id];
        rows.push(stamp(event, { kind: 'tool_start', name: block.name, detail: body?.detail || '',
          cowork_tool_id: block.id, cowork_part: `start:${block.id}` }, owner));
        if (AGENT_TOOLS.has(block.name) && children.size < 100) {
          const child = { id: block.id, parent, name: body?.name || '', state: 'working', open: new Set(), query, native_admission_ms: Date.parse(event.created_at) || 0 };
          children.set(block.id, child);
          if (body?.prompt) rows.push(stamp(event, { kind: 'prompt', text: body.prompt, full_prompt: body.prompt,
            prompt_origin: 'child', cowork_part: `child-prompt:${block.id}` }, child));
          // child_effort (2026-11-16): the call's own stated effort input (the structural block's effort,
          // cowork-watch-signals.js agentEffortFields), served on the child's lane as its lifecycle.effort, the field and
          // display the Code and CLI routes serve a child's effort by. A call that states none states no row: never the
          // parent's level, a default, or a value the child's own records state. The browser route's adapter only
          // (nativeTaskState): the cloud Cowork and Code Desktop Cloud histories keep the same structure (lib/browser_cowork.js
          // structuralEvent), and their child_effort rows are their own routes' decisions.
          if (nativeTaskState && !desktopCowork && typeof block.effort === 'string' && block.effort) rows.push(stamp(event, { kind: 'meta', effort: block.effort,
            cowork_child_effort_source: CHILD_EFFORT_SOURCE, cowork_part: `${CHILD_EFFORT_PART}${block.id}` }, child));
        }
      }
    } else if (event.source === 'worker' && p.type === 'user') {
      for (const block of p.message?.content || []) {
        const tool = tools.get(block.tool_use_id);
        if (block.type !== 'tool_result' || !tool?.open || tool.parent !== parent || tool.query !== query) continue;
        const childTask = nativeTasks.get(tool.id);
        if (desktopCowork && owner && !matchesDesktopCoworkChildTool(p, tool)) continue;
        if (nativeTaskState && tool.sdk && p.session_id !== tool.sdk) continue;
        if (nativeTaskState && childTask && p.session_id !== childTask.session_id) continue;
        tool.open = false; owner?.open.delete(tool.id);
        const text = record?.results?.[tool.id]?.text || '';
        rows.push(stamp(event, { kind: 'tool_end', name: tool.name, detail: clamp(text, CAPS.detail), ok: block.is_error !== true,
          cowork_tool_id: tool.id, cowork_part: `end:${tool.id}` }, owner));
        const nativeAnswer = record?.native_question_answer, nativeGate = gates.get(nativeAnswer?.request_id);
        if (nativeCloudQuestions && !parent && tool.name === 'AskUserQuestion' && block.is_error !== true
          && nativeGate?.native && nativeGate.tool === tool && nativeAnswer.tool_id === tool.id
          && nativeAnswer.query_id === query && nativeAnswer.sdk_session_id === tool.sdk && p.session_id === tool.sdk
          && nativeAnswer.answer_sequence === String(event.sequence_num)
          && nativeAnswer.native_answer_event_ms === Date.parse(event.created_at)
          && nativeAnswer.request_sequence === nativeGate.native.request_sequence
          && nativeAnswer.native_resolution_ms === nativeGate.native.native_resolution_ms) {
          const answers = projectQuestionAnswers(nativeAnswer.answers, nativeGate.questions);
          if (answers) {
            gates.delete(nativeAnswer.request_id);
            rows.push(stamp(event, { kind: 'gate_answered', answers, cowork_native_permission_request: true,
              cowork_native_answer_source: 'structured-sdk-tool-use-result', cowork_native_request_id: nativeAnswer.request_id,
              cowork_native_resolution_ms: nativeAnswer.native_resolution_ms, cowork_native_answer_event_ms: nativeAnswer.native_answer_event_ms,
              cowork_tool_id: tool.id, cowork_part: `answer:${nativeAnswer.request_id}` }));
          }
        }
        if (desktopCowork && owner) {
          // The attributed worker result ends this child's wait even when there was no user response.
          for (const [requestId, gate] of gates) {
            if (gate.tool === tool && gate.owner === owner) gates.delete(requestId);
          }
        }
        if (block.is_error !== true && ['TaskCreate', 'TaskUpdate'].includes(tool.name)) {
          if (!parent && todoInit && tool.sdk !== todoInit.payload.session_id) continue;
          const laneKey = parent || 'root';
          if (!taskLists.has(laneKey)) taskLists.set(laneKey, {});
          const rootSdk = !parent && todoInit && [todoInit.sequence_num, tool.sequence, event.sequence_num]
            .every(value => /^\d{1,20}$/.test(String(value))) && BigInt(tool.sequence) > BigInt(todoInit.sequence_num)
            && BigInt(event.sequence_num) > BigInt(tool.sequence) ? tool.sdk : null;
          if (desktopCowork && !parent && (!rootSdk || conflictingTodoInit && BigInt(event.sequence_num) >= BigInt(conflictingTodoInit.sequence_num))) continue;
          const todo = sdkTaskTodoEvent(taskLists.get(laneKey), Date.parse(event.created_at) || 0,
            tool.name, tool.taskInput, record?.results?.[tool.id]?.task_result, rootSdk);
          if (todo) rows.push(stamp(event, { ...todo, cowork_part: `todo:${tool.id}`,
            ...(rootSdk && (todo.native_todo_sha256 || todo.native_todo_cleared) ? {
              native_todo_source: todoSource, native_todo_query_id: query, native_todo_call_id: tool.id,
            } : {}) }, owner));
        }
        const child = children.get(tool.id);
        const model = record?.native_child_resolved_model;
        if (nativeCloudQuestions && child && child.parent === parent && !parent && tool.name === 'Agent'
          && block.is_error !== true && model?.tool_id === tool.id && model.query_id === query
          && model.sdk_session_id === tool.sdk && model.result_sequence === String(event.sequence_num)
          && model.result_event_id === event.event_id && model.stated_at === event.created_at) {
          rows.push(stamp(event, { kind: 'meta', model: model.model,
            model_source: 'native-agent-result-resolved-model', model_semantics: 'native-reported-resolved-child-model',
            model_label: 'Native reported resolved child model',
            model_provenance: { ...model }, cowork_native_child_resolved_model: true,
            cowork_part: `resolved-model:${tool.id}` }, child));
        }
        if (child && child.parent === parent) child.terminal = { ok: block.is_error !== true, text: clampBlock(text, CAPS.stopText) };
        if (child) finishChild(event, child);
        if (owner) finishChild(event, owner);
      }
    } else if (event.source === 'worker' && p.type === 'control_request' && p.request?.subtype === 'can_use_tool'
      && p.request.requires_user_interaction !== false) {
      const tool = tools.get(p.request.tool_use_id);
      if (!tool?.open || tool.name !== p.request.tool_name || tool.parent !== parent || !p.request_id) continue;
      const previous = gates.get(p.request_id);
      if (desktopCowork && (owner || previous?.owner) && (previous || !matchesDesktopCoworkChildTool(p, tool))) continue;
      gates.set(p.request_id, { tool, owner, at: Date.parse(event.created_at) || 0,
        questions: projectQuestions(record?.tools?.[tool.id]?.questions) });
      if (owner) owner.state = 'blocked';
      rows.push(stamp(event, { kind: 'gate_open', gate_kind: tool.name === 'AskUserQuestion' ? 'question' : 'permission',
        tool_name: tool.name, ...(record?.tools?.[tool.id]?.detail ? { command: record.tools[tool.id].detail } : {}),
        ...(tool.name === 'AskUserQuestion' && record?.tools?.[tool.id]?.questions?.length
          ? { questions: projectQuestions(record.tools[tool.id].questions) } : {}),
        cowork_part: `gate:${p.request_id}` }, owner));
    } else if (p.type === 'control_response' && p.response?.subtype === 'success') {
      const gate = gates.get(p.response.request_id), answer = p.response.response;
      if (!gate || gate.tool.id !== answer?.toolUseID || gate.tool.name !== answer.tool_name || !['allow', 'deny'].includes(answer.behavior)) continue;
      if (Object.hasOwn(p, 'parent_tool_use_id') && parent !== gate.tool.parent) continue;
      if (desktopCowork && gate.owner && !matchesDesktopCoworkChildTool(p, gate.tool)) continue;
      gates.delete(p.response.request_id);
      if (gate.owner && ![...gates.values()].some(g => g.owner?.id === gate.owner.id)) gate.owner.state = 'working';
      const selected = gate.tool.name === 'AskUserQuestion' && record?.question_answers?.tool_use_id === gate.tool.id
        ? projectQuestionAnswers(record.question_answers.answers, gate.questions) : null;
      rows.push(stamp(event, { kind: 'gate_answered', permission_behavior: answer.behavior,
        ...(selected ? { answers: selected } : gate.tool.name !== 'AskUserQuestion' ? { answers: [answer.behavior] } : {}),
        waited_ms: Math.max(0, (Date.parse(event.created_at) || 0) - gate.at), cowork_part: `answer:${p.response.request_id}` }, gate.owner));
    }
  }
  for (const child of children.values()) if (nativeTaskState && (typedHints.has(child.id) || nativeTasks.has(child.id))) {
    const task = nativeTasks.get(child.id);
    child.native_task_observed = true;
    // A recognized but unjoined native task never falls back to an Agent ack.
    if (!task || history.source_available !== true || task.state === 'unknown') { child.state = 'unknown'; continue; }
    child.native_task_id = task.task_id;
    child.native_started_sequence = task.started_sequence;
    child.native_task_tool_id = task.tool_id;
    child.native_sdk_session = task.session_id;
    const terminal = task.terminal_sequence == null ? null : events.find(event => Number(event.sequence_num) === task.terminal_sequence);
    const childGates = [...gates.values()].filter(gate => gate.owner === child);
    let waiting = childGates.length > 0;
    if (desktopCowork) {
      let toolCount = 0;
      for (const tool of tools.values()) {
        const sequence = Number(tool.sequence);
        if (tool.parent === child.id && tool.sdk === task.session_id && sequence >= task.started_sequence
          && (task.terminal_sequence == null || sequence <= task.terminal_sequence)) toolCount += 1;
      }
      const started = events.find(event => Number(event.sequence_num) === task.started_sequence);
      const startedMs = Date.parse(started?.created_at);
      const waitClocks = childGates.filter(gate => gate.tool.sdk === task.session_id
        && Number(gate.tool.sequence) >= task.started_sequence && gate.at >= startedMs).map(gate => gate.at);
      waiting = waitClocks.length > 0;
      const usage = desktopChildContextForTask(history, task, started, terminal);
      const launch = tools.get(task.tool_id);
      const requestedEffort = launch?.sdk === task.session_id && launch.query === task.query_id
        && launch.parent === task.parent_id && Number(launch.sequence) < task.started_sequence ? launch.requestedEffort : null;
      child.desktop_lifecycle = {
        tool_count: toolCount,
        started_ms: startedMs,
        terminal_ms: Date.parse(terminal?.created_at),
        ...(waiting ? { waiting_since_ms: Math.min(...waitClocks) } : {}),
        ...(usage ? { usage } : {}),
        ...(requestedEffort ? { effort: requestedEffort, effort_source: 'desktop-cowork-native-agent-call-input' } : {}),
      };
      if (terminal && task.state === 'done') child.desktop_result_metrics = desktopAgentResultForTask(history, task, launch);
    }
    child.state = task.state === 'done' ? 'done' : ['killed', 'stopped', 'cancelled'].includes(task.state)
      ? 'cancelled' : task.state === 'running' ? (waiting ? 'blocked' : 'working') : 'unknown';
    const final = child.state === 'done' ? require('./cowork_browser_child_final').coworkBrowserChildFinal(history, native, task) : null;
    const resolvedModel = final ? require('./cowork_browser_child_final').coworkBrowserChildResolvedModel(history, native, task) : null;
    const modelResult = resolvedModel && events.find(event => event.event_id === resolvedModel.model_provenance.result_event_id
      && String(event.sequence_num) === resolvedModel.model_provenance.result_sequence
      && event.created_at === resolvedModel.model_provenance.stated_at);
    if (modelResult) childModelRows.push(stamp(modelResult, { kind: 'meta', ...resolvedModel,
      cowork_native_task_id: task.task_id, cowork_native_task_started_sequence: String(task.started_sequence),
      cowork_part: `browser-resolved-model:${task.tool_id}:${task.started_sequence}` }, child));
    if (terminal && ['done', 'cancelled'].includes(child.state)) rows.push(stamp(terminal, {
      kind: 'stop', text: '', cowork_browser_native_task: true,
      ...(final || {}),
      cowork_native_task_id: task.task_id, cowork_native_task_status: task.native_status,
      cowork_native_task_started_sequence: String(task.started_sequence),
      cowork_part: `native-child-stop:${task.task_id}:${task.started_sequence}:${task.terminal_sequence}`,
    }, child));
    // Native task state does not certify the parent's wrapped result as final prose.
  }
  return { rows, ...(childModelRows.length ? { child_model_rows: childModelRows } : {}), children: [...children.values()].map(({ id, name, state, model, native_admission_ms, native_task_id, native_started_sequence, native_task_observed, native_task_tool_id, native_sdk_session, desktop_lifecycle, desktop_result_metrics }) => {
    const clocks = rows.filter(row => row.agent_id === id && Number.isFinite(row.abs_ms) && row.abs_ms > 0).map(row => row.abs_ms);
    const lastMs = clocks.length ? Math.max(...clocks) : native_admission_ms;
    for (const row of rows) if (row.agent_id === id && row.cowork_browser_native_child) {
      row.cowork_native_authority_ms = lastMs;
      row.cowork_native_authority_state = state;
    }
    return { id, name, type: 'Agent', state, ...(model ? { model } : {}),
      ...(native_task_observed ? { native_task_observed: true } : {}),
      ...(native_task_id ? { native_task_id, native_started_sequence, native_task_tool_id, native_sdk_session } : {}),
      ...(desktop_lifecycle ? { desktop_lifecycle } : {}),
      ...(desktop_result_metrics ? { desktop_result_metrics } : {}),
      ...(clocks.length ? { abs_ms: Math.max(...clocks), cowork_native_first_ms: Math.min(...clocks) }
        : native_admission_ms > 0 ? { abs_ms: native_admission_ms, cowork_native_first_ms: native_admission_ms } : {}),
      ...(history.lifecycle_available === false ? { cowork_lifecycle_available: false, cowork_native_state_scope: 'retained_history' }
        : history.native_state_scope === 'open_native_stream' ? { cowork_lifecycle_available: true, cowork_native_state_scope: 'open_native_stream' } : {}),
      cowork_session: history.session_id, cowork_query: query };
  }) };
}

// This guard belongs only to the new body-consented browser model lease.
// Existing final/body/lifecycle callers retain their independently qualified contract.
const COWORK_MODEL_WATCH_GROUPS = {
  session: ['session_id','sessionId','native_session_id','nativeSessionId','cse_id','cseId','frontend_session_id','frontendSessionId',
    'conversation_id','conversationId','conversation_uuid','conversationUuid','conversationUUID'],
  query: ['query_id','queryId','native_query_id','nativeQueryId','native_turn_id','user_message_uuid','userMessageUuid',
    'current_query_id','currentQueryId','parent_query_id','parentQueryId','query_uuid','queryUuid'],
  sdk: ['sdk_session_id','sdkSessionId','worker_session_id','workerSessionId'],
  task: ['agent_id','agentId','subagent_id','subagentId','task_id','taskId','child_id','childId','native_agent_id','nativeAgentId',
    'native_child_id','nativeChildId','agent_uuid','agentUuid','subagent_uuid','subagentUuid','child_uuid','childUuid'],
  tool: ['tool_use_id','toolUseId','toolUseID','tool_id','toolId','task_tool_use_id','taskToolUseId'],
  parent: ['parent_tool_use_id','parentToolUseId','parentToolUseID','parent_id','parentId'],
};
const COWORK_MODEL_WATCH_HOSTS = ['host','execution_host','executionHost','source_host','sourceHost'];
const COWORK_MODEL_WATCH_REMOTE = ['remote_host','remoteHost'];
const COWORK_MODEL_WATCH_MODES = ['execution_mode','executionMode','source_kind','sourceKind','origin_source','originSource'];
const COWORK_MODEL_WATCH_EXECUTION = ['execution_source','executionSource'];
const COWORK_MODEL_WATCH_FLAGS = ['invalid_attribution','is_error','isReplay','is_replay','replay','isSidechain','isSideChain',
  'is_sidechain','sidechain','is_background_agent','isBackgroundAgent'];
const COWORK_MODEL_WATCH_CONTAINERS = ['identity','owner','attribution','metadata','context','origin','execution','ownership','actor',
  'source_identity','sourceIdentity','execution_context','executionContext'];
const COWORK_MODEL_WATCH_ACCOUNTS = ['sent_by_account_id','account_id','accountId','account_uuid','accountUuid','org_id','orgId',
  'org_uuid','orgUuid','organization_id','organizationId'];
const COWORK_MODEL_WATCH_VERSIONS = ['claude_code_version','claudeCodeVersion','sdk_version','sdkVersion'];
const COWORK_MODEL_WATCH_FIELDS = [...new Set(['kind','provider','source','surface','url','linked_at','stream_optin','source_available',
  'stream_signals','metadata_optin','stats_optin','hostname','user_message_uuids','resume','resume_id','resumeId',
  ...Object.values(COWORK_MODEL_WATCH_GROUPS).flat(),...COWORK_MODEL_WATCH_HOSTS,...COWORK_MODEL_WATCH_REMOTE,
  ...COWORK_MODEL_WATCH_MODES,...COWORK_MODEL_WATCH_EXECUTION,...COWORK_MODEL_WATCH_FLAGS,
  ...COWORK_MODEL_WATCH_CONTAINERS,...COWORK_MODEL_WATCH_ACCOUNTS,...COWORK_MODEL_WATCH_VERSIONS])];
function coworkModelWatchSignature(watch) {
  try {
    if (!watch || COWORK_MODEL_WATCH_FIELDS.some(key => {
      const property = Object.getOwnPropertyDescriptor(watch,key); return property && (property.get || property.set);
    })) return null;
    const signature = JSON.stringify(COWORK_MODEL_WATCH_FIELDS.map(key => [Object.hasOwn(watch,key),watch[key]]));
    return signature.length <= 32768 ? signature : null;
  } catch { return null; }
}
function coworkModelWatchOwner(watch, row) {
  const p = row?.model_provenance;
  if (!p || !watch || watch.kind !== 'browser_chat' || watch.provider !== 'claude' || watch.stream_optin !== true
    || watch.source_available === false || watch.source != null && !['local','browser'].includes(watch.source)) return false;
  const expected = { session: row.cowork_session, query: row.cowork_query, sdk: p.sdk_session_id,
    task: p.native_task_id, tool: p.tool_id, parent: null };
  const visited = new Set(); let valid = true;
  function scan(object, depth=0, nested=false) {
    if (!object || typeof object !== 'object' || Array.isArray(object) || depth>3 || visited.has(object)) { valid=false;return; }
    visited.add(object); if (visited.size>80) {valid=false;return;}
    for (const key of Object.keys(object)) { const property=Object.getOwnPropertyDescriptor(object,key);if(property.get||property.set){valid=false;return;} }
    for (const[group,keys]of Object.entries(COWORK_MODEL_WATCH_GROUPS)) for(const key of keys)
      if(Object.hasOwn(object,key)&&object[key]!==expected[group])valid=false;
    if(Object.hasOwn(object,'user_message_uuids')&&(!Array.isArray(object.user_message_uuids)||!object.user_message_uuids.length
      ||object.user_message_uuids.length>512||object.user_message_uuids.some(value=>value!==expected.query)))valid=false;
    for(const key of COWORK_MODEL_WATCH_HOSTS)if(Object.hasOwn(object,key)&&![null,'','local'].includes(object[key]))valid=false;
    for(const key of COWORK_MODEL_WATCH_REMOTE)if(Object.hasOwn(object,key)&&![null,''].includes(object[key]))valid=false;
    if(Object.hasOwn(object,'hostname')&&object.hostname!=='claude.ai')valid=false;
    if(object!==watch&&Object.hasOwn(object,'source')&&object.source!==(watch.source||'local'))valid=false;
    for(const key of COWORK_MODEL_WATCH_MODES)if(Object.hasOwn(object,key)&&object[key]!=='browser')valid=false;
    for(const key of COWORK_MODEL_WATCH_EXECUTION)if(Object.hasOwn(object,key)&&object[key]!== (watch.source||'local'))valid=false;
    for(const key of COWORK_MODEL_WATCH_FLAGS)if(Object.hasOwn(object,key)&&object[key]!==false)valid=false;
    for(const key of COWORK_MODEL_WATCH_ACCOUNTS)if(Object.hasOwn(object,key)&&object[key]!==null)valid=false;
    // A build the watch states must be the one the model's own init stated (a recorded fact, never a list; 2026-11-06).
    for(const key of COWORK_MODEL_WATCH_VERSIONS)if(Object.hasOwn(object,key)&&(object[key]!==p.sdk_version||!coworkWorkerBuild(p.sdk_version)))valid=false;
    for(const key of ['resume','resume_id','resumeId'])if(Object.hasOwn(object,key))valid=false;
    for(const key of COWORK_MODEL_WATCH_CONTAINERS)if(Object.hasOwn(object,key))scan(object[key],depth+1,true);
    if(nested)for(const[key,value]of Object.entries(object))if(!COWORK_MODEL_WATCH_CONTAINERS.includes(key)&&key!=='user_message_uuids'&&value&&typeof value==='object')scan(value,depth+1,true);
  }
  scan(watch);return valid;
}

// A browser-Cowork row's native identity within its session/query/binding: the event, the part of it, its native
// sequence, its lane and its kind (lib/live_turn_ring.js restoreCoworkBrowserSourceEvents matches the same tuple).
const rowIdentity = row => JSON.stringify([row.cowork_event_id, row.cowork_part, row.cowork_seq, row.agent_id ?? null, row.kind]);
// The rows that seam restores: the adapter's own event rows and a child's own model level or its call's stated effort, not
// the turn's prompt (restoreCoworkBrowserSourcePrompt), a native task terminal or a resolved child model (their own seams).
const childLevelRow = row => row.kind === 'meta' && !!row.agent_id
  && (row.cowork_part === 'model' || row.cowork_part === `${CHILD_EFFORT_PART}${row.agent_id}`);
const restorableRow = row => row.cowork_browser_adapter === true && ['prompt', 'note', 'tool_start', 'tool_end', 'todo', 'stop',
  'gate_open', 'gate_answered', 'meta'].includes(row.kind) && !(row.kind === 'prompt' && !row.agent_id)
  && !(row.kind === 'meta' && !childLevelRow(row))
  && row.cowork_browser_native_task !== true && row.cowork_browser_native_child_resolved_model !== true;
const withdrawnRow = row => row.generated_source_revoked === true || row.cowork_native_task_withheld === true;
const ROW_BODY = ['text', 'detail', 'command', 'active', 'agent_name', 'task', 'questions', 'answers'];
const bodiedRow = row => ROW_BODY.some(key => { const v = row[key];
  return typeof v === 'string' ? v !== '' : Array.isArray(v) ? v.length > 0 : v && typeof v === 'object' ? Object.keys(v).length > 0 : v != null; });
const canonicalRow = value => JSON.stringify(value, (_key, v) => v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
// An earlier query's own rows, as the adapter served them while that query was current: the history up to the next
// turn's opening, reduced as that query (its own terminal and state), projected by coworkContentRows. The next turn opens
// at the next query, or earlier at a client queued_notification after it: a scheduled wake the browser store reads as its
// own native turn (reduceCoworkEvents `browserCowork`, the notification rule). Each such delivery is tried in order, then
// the next query, and the first window that reduces as the query settled is the query's: a delivery queued while the query
// still ran ends nothing. The query's own settle decides, not the state its resume gives the window's end: a window whose
// query reduces done or cancelled, or whose terminal stands with resumes after it (the next turn opened during a resume,
// open or read unknown; a resume opens only after the query settled done, lib/browser_cowork.js), is settled. Only rows the
// restore seam takes for an earlier query: its human prompt and its parent (or legacy child) rows, never a native child's,
// whose task authority a query change retires. [] when the history no longer holds the query or no later turn opened. The
// window is reduced as the browser store reduces it, so its resumes' rows are the query's own. Until 2026-11-07 the window
// ran to the next query alone, so a query a scheduled wake followed reduced as that wake's turn and its rows never returned
// after a page reload (the merged wake e2e's reload).
function earlierQueryRows(history, query) {
  const events = Array.isArray(history?.events) ? history.events : [];
  const start = query ? events.findIndex(event => nativeQueryId(event) === query) : -1;
  const next = start < 0 ? -1 : events.findIndex((event, i) => i > start && nativeQueryId(event) && nativeQueryId(event) !== query);
  if (start < 0) return [];
  const ends = [...events.flatMap((event, i) => i > start && (next < 0 || i < next) && event.source === 'client'
    && event.payload?.type === 'queued_notification' ? [i] : []), ...(next < 0 ? [] : [next])];
  const { reduceCoworkEvents } = require('./browser_cowork');
  // The window states only what its own reduction states: the current turn's kind (a scheduled wake's 'notification'),
  // resumes and hold are the current turn's, never the earlier query's (until 2026-11-07 a current wake's kind leaked into
  // every earlier window, which then projected as that wake and returned no row).
  const { native_turn_kind: _kind, native_resumes: _resumes, task_resume_hold: _hold, ...base } = history;
  // Reduced with the session the store keys the history by (lib/browser_cowork.js reduceCoworkEvents `sessionId`), exactly
  // as the store reduces it: without it a bound page's turn handoff at a wake's opening read as uncertain here (independent
  // batch review, 2026-11-08).
  for (const end of ends) {
    const window = events.slice(0, end), reduced = reduceCoworkEvents(window, { browserCowork: true, sessionId: history.session_id });
    const settled = ['done', 'cancelled'].includes(reduced.native_state)
      || !!reduced.native_terminal_event_id && Array.isArray(reduced.native_resumes) && reduced.native_resumes.length > 0;
    if (reduced.native_turn_kind || reduced.native_turn_id !== query || !settled) continue;
    return coworkContentRows({ ...base, events: window, ...reduced }, { nativeTaskState: true }).rows
      .filter(row => row.cowork_query === query && row.cowork_browser_native_child !== true && (restorableRow(row)
        || row.kind === 'prompt' && !row.agent_id && row.prompt_origin === 'human' && row.cowork_part === 'prompt'));
  }
  return [];
}

function createCoworkContentFeedAdapter({ ring, browserStore, cloudTracker, desktopTracker, contentAllowed, getSourceConsent, now = Date.now } = {}) {
  const bindings = new Map();
  const authorityKey = value => JSON.stringify([value.session_id, value.query_id, value.binding,
    value.agent_id, value.native_task_id, value.tool_id, value.sdk_session_id, String(value.started_sequence)]);
  function archivedRows(taskId) {
    return [...new Map([...(ring?.threadSnapshot?.(taskId)?.events || []), ...(ring?.snapshot?.(taskId)?.events || [])]
      .map(row => [row.seq, row])).values()];
  }
  function recoverAuthorities(taskId, seen) {
    const archive = ring?.exportTask?.(taskId);
    const clocks = new Map((archive?.thread_events || []).map(row => [row.event?.seq, row.abs_ms]));
    const observations = new Map((archive?.subagents || []).map(child => [child.id, child]));
    for (const row of archivedRows(taskId)) {
      if (row.cowork_browser_native_child !== true || row.cowork_browser_native_child_resolved_model === true
        || row.cowork_session !== seen.sessionId || row.cowork_binding !== seen.key || row.manual === true || row.source != null
        || row.generated_source_revoked === true || row.cowork_native_task_withheld === true) continue;
      const observation = observations.get(row.agent_id), oldClock = clocks.get(row.seq);
      const legacy = !Object.hasOwn(row, 'cowork_native_authority_ms') && !Object.hasOwn(row, 'cowork_native_authority_state')
        && Number.isFinite(oldClock) && oldClock > 0;
      const legacyOwnState = legacy && observation?.last_ms === oldClock
        && observation.cowork_session === row.cowork_session && observation.cowork_query === row.cowork_query
        && observation.cowork_binding === row.cowork_binding && observation.current_independent_observation !== true
        && !observation.independent_source;
      if (!Number.isFinite(row.cowork_native_authority_ms) && !legacy) continue;
      const scope = { session_id: row.cowork_session, query_id: row.cowork_query, binding: row.cowork_binding,
        agent_id: row.agent_id, native_task_id: row.cowork_native_task_id, tool_id: row.cowork_native_task_tool_id,
        sdk_session_id: row.cowork_native_sdk_session, started_sequence: row.cowork_native_task_started_sequence,
        authority_ms: legacy ? oldClock : row.cowork_native_authority_ms,
        authority_state: legacy ? legacyOwnState ? observation.state : 'unknown' : row.cowork_native_authority_state,
        ...(legacy ? { authority_row_seq: row.seq } : {}) };
      const key = authorityKey(scope);
      const currentAuthority = observation?.last_ms === scope.authority_ms && observation.state === scope.authority_state
        && observation.cowork_session === scope.session_id && observation.cowork_query === scope.query_id
        && observation.cowork_binding === scope.binding && observation.current_independent_observation !== true && !observation.independent_source;
      const previous = seen.authorities.get(key);
      if (!previous || currentAuthority && (previous.scope.authority_ms !== scope.authority_ms || previous.scope.authority_state !== scope.authority_state))
        seen.authorities.set(key, { scope, observation: null, ownerEntry: null });
    }
  }
  function withdrawParents(taskId, seen, keepQuery = null) {
    for (const row of archivedRows(taskId)) if (row.cowork_browser_adapter === true && row.cowork_browser_native_child !== true
      && row.cowork_session === seen.sessionId && row.cowork_binding === seen.key && row.manual !== true && row.source !== 'manual')
      seen.parentScopes.set(row.cowork_query, { session_id: seen.sessionId, query_id: row.cowork_query, binding: seen.key });
    for (const [query, scope] of seen.parentScopes) {
      if (query === keepQuery) continue;
      const entry = ring.ensure?.(taskId), turn = entry?.turn_id;
      ring.withdrawCoworkBrowserSource?.(taskId, scope, { ringEntry: entry, turnId: turn, parent_content: true,
        current: () => ring.ensure?.(taskId) === entry && entry?.turn_id === turn });
      for (const row of archivedRows(taskId)) if (row.cowork_browser_adapter === true && row.cowork_browser_native_child !== true && row.cowork_session === scope.session_id
        && row.cowork_query === query && row.cowork_binding === scope.binding) seen.rows.delete(`${row.cowork_event_id}:${row.cowork_part}`);
      seen.parentScopes.delete(query);
    }
  }
  function withdrawAuthorities(taskId, seen, keep = new Set()) {
    recoverAuthorities(taskId, seen);
    for (const [key, authority] of seen.authorities) {
      if (keep.has(key)) continue;
      const entry = ring.ensure?.(taskId), turn = entry?.turn_id;
      const owned = archivedRows(taskId).filter(row => row.cowork_session === authority.scope.session_id
        && row.cowork_query === authority.scope.query_id && row.cowork_binding === authority.scope.binding
        && row.agent_id === authority.scope.agent_id && row.cowork_native_task_id === authority.scope.native_task_id);
      ring.withdrawCoworkBrowserSource?.(taskId, authority.scope, { ringEntry: entry, turnId: turn,
        observation: authority.ownerEntry === entry ? authority.observation : null, current: () => ring.ensure?.(taskId) === entry && entry?.turn_id === turn });
      for (const row of owned) seen.rows.delete(`${row.cowork_event_id}:${row.cowork_part}`);
      seen.authorities.delete(key);
    }
  }
  function revoke(taskId, watch) {
    let seen = bindings.get(taskId);
    const sessionId = seen?.sessionId || watch?.conversation_id || watch?.session_id;
    const desktop = seen?.desktop === true
      || require('./claude_desktop_cowork_tracker').isDesktopCoworkChromeWatch(watch);
    const browser = seen?.browser === true || watch?.kind === 'browser_chat' && watch.provider === 'claude'
      && (() => { try { const url = new URL(watch.url); return url.origin === 'https://claude.ai'
        && url.pathname.replace(/\/$/, '') === `/cowork/${sessionId}`; } catch { return false; } })();
    if (browser && !seen && watch) seen = { browser: true, sessionId,
      key: `${sessionId}:${watch.linked_at || ''}:${watch.host || watch.remote_host || 'local'}`,
      rows: new Set(), authorities: new Map(), parentScopes: new Map() };
    if (browser && seen) {
      withdrawAuthorities(taskId, seen); withdrawParents(taskId, seen);
      ring.withdrawCoworkBrowserChildModels?.(taskId, { session_id: sessionId, binding: seen.key });
      const entry = ring.ensure?.(taskId), turn = entry?.turn_id;
      for (const query of new Set(archivedRows(taskId).filter(row => row.cowork_session === sessionId && row.cowork_binding === seen.key)
        .map(row => row.cowork_query))) ring.withdrawCoworkBrowserLegacyBody?.(taskId, { session_id: sessionId, query_id: query, binding: seen.key },
        { ringEntry: entry, turnId: turn, body_revoked: true, current: () => ring.ensure?.(taskId) === entry && entry?.turn_id === turn });
    }
    if (!browser && /^(?:cse_|session_)[A-Za-z0-9]{1,160}$/.test(sessionId || '')) {
      const scope = { session_id: sessionId };
      if (desktop) {
        scope.source_kind = 'claude-desktop-cowork-chrome';
        scope.binding = seen?.key || `${sessionId}:${watch.linked_at || ''}:local`;
      }
      ring?.clearGeneratedSourceContent?.(taskId, scope);
    }
    bindings.delete(taskId);
  }
  function pump(taskId, wt, nowMs = now(), task = null) {
    const sessionId = wt?.conversation_id || wt?.session_id;
    if (!taskId || !/^(?:cse_|session_)[A-Za-z0-9]{1,160}$/.test(sessionId || '') || wt.source === 'ssh' || wt.remote_host) { revoke(taskId); return 0; }
    const browser = wt.kind === 'browser_chat' && wt.provider === 'claude' && !['code', 'design'].includes(wt.surface)
      && (() => { try { const u = new URL(wt.url); return u.origin === 'https://claude.ai' && (u.pathname.replace(/\/$/, '') === `/cowork/${sessionId}`
        // Merged transport: the /chat page this watch is bound from shows the same session.
        || require('./browser_cowork').boundChatUrl(wt.url, sessionId, wt.chat_conversation_id)); } catch { return false; } })();
    const modelWatchPin = browser ? coworkModelWatchSignature(wt) : null;
    const modelWatchCurrent = row => modelWatchPin !== null && coworkModelWatchOwner(wt,row)
      && coworkModelWatchSignature(wt) === modelWatchPin;
    const cloud = wt.kind === 'ide_agent' && wt.provider === 'claude_cowork' && wt.execution_mode === 'cloud'
      && ['desktop', 'cowork'].includes(wt.surface);
    if (!browser && !cloud) { revoke(taskId); return 0; }
    const desktop = cloud && desktopTracker && require('./claude_desktop_cowork_tracker').isDesktopCoworkChromeWatch(wt);
    const optedIn = browser || desktop ? wt.stream_optin === true
      : typeof contentAllowed === 'function' ? contentAllowed() === true : wt.stream_optin === true;
    if (cloud && !desktop && typeof cloudTracker?.setContentOptin === 'function') cloudTracker.setContentOptin(sessionId, optedIn);
    let consent = null;
    try {
      consent = desktop ? desktopTracker.contentConsent(wt) : getSourceConsent?.(null, wt);
    } catch { /* fail closed */ }
    if (!optedIn || !ring || /^(?:0|false|off|no)$/i.test(String(process.env.ORCHESTRA_LIVEFEED_COWORK_CONTENT || ''))
      || (desktop || typeof getSourceConsent === 'function') && (!consent || consent.allowed !== true
        || !['string','number'].includes(typeof consent.epoch) || !consent.source_key)) { revoke(taskId, wt); return 0; }
    const history = desktop ? desktopTracker.history(wt)
      : browser ? browserStore?.coworkHistory?.(sessionId) : cloudTracker?.history?.(sessionId);
    if (!history || history.session_id !== sessionId || history.source_available !== true || !history.content_optin) { revoke(taskId, wt); return 0; }
    const key = `${sessionId}:${wt.linked_at || ''}:${wt.host || wt.remote_host || 'local'}`;
    const finalWatch = () => JSON.stringify(['kind','provider','surface','conversation_id','session_id','url','linked_at','host','remote_host','source_kind',
      'source','execution_mode','stream_optin','source_available'].map(field => wt[field]));
    const finalWatchPin = finalWatch(), finalEntry = browser ? ring.ensure?.(taskId) : null, finalTurn = finalEntry?.turn_id;
    const consentKey = consent ? JSON.stringify([consent.source_key, consent.epoch]) : '';
    let seen = bindings.get(taskId);
    if (seen && (seen.key !== key || seen.consentKey !== consentKey)) { revoke(taskId); seen = null; }
    if (cloud && seen && seen.query !== history.native_turn_id
      && history.source_kind === 'claude-cowork-native-disk-tree') { revoke(taskId); seen = null; }
    if (!seen || seen.key !== key) {
      seen = { key, sessionId, consentKey, browser, desktop: !!desktop, query: history.native_turn_id,
        rows: new Set(), authorities: new Map(), parentScopes: new Map() };
      for (const row of ring.threadSnapshot?.(taskId)?.events || []) if (row.cowork_session === sessionId && row.cowork_binding === key && !row.generated_source_revoked && !row.cowork_native_task_withheld)
        seen.rows.add(`${row.cowork_event_id}:${row.cowork_part}`);
      bindings.set(taskId, seen);
      while (bindings.size > 200) revoke(bindings.keys().next().value);
    }
    const projected = coworkContentRows(history, { nativeTaskState: browser || desktop }), rows = [];
    const ownedRow = row => {
      const result = { ...row, cowork_binding: key };
      if (desktop) {
        delete result.cowork_browser_adapter;
        result.source_kind = wt.source_kind;
      }
      return result;
    };
    let rootReacquisitionBlocked=false;
    const finalLease = row => {
      if(rootReacquisitionBlocked)return false;
      const modelLease = row.cowork_browser_native_child_resolved_model === true;
      if (modelLease && !modelWatchCurrent(row)) return false;
      if (!browser || finalWatch() !== finalWatchPin || wt.stream_optin !== true || wt.source_available === false
        || wt.host && wt.host !== 'local' || wt.remote_host || wt.source && !['local','browser'].includes(wt.source)
        || wt.execution_mode && wt.execution_mode !== 'browser' || bindings.get(taskId) !== seen) return false;
      let currentConsent = null, currentHistory;
      try {
        currentConsent = getSourceConsent?.(null, wt);
        currentHistory = browserStore?.coworkHistory?.(sessionId);
      } catch { return false; }
      if (typeof getSourceConsent === 'function' && (currentConsent?.allowed !== true
        || JSON.stringify([currentConsent.source_key, currentConsent.epoch]) !== consentKey)
        || !currentHistory?.content_optin || currentHistory.source_available !== true || currentHistory.session_id !== sessionId
        || currentHistory.native_turn_id !== history.native_turn_id) return false;
      const currentProjection = coworkContentRows(currentHistory, { nativeTaskState: true });
      const current = (row.cowork_browser_native_child_resolved_model ? currentProjection.child_model_rows || [] : currentProjection.rows).find(candidate => candidate.cowork_event_id === row.cowork_event_id
        && candidate.cowork_part === row.cowork_part && candidate.agent_id === row.agent_id);
      const entry = ring.ensure?.(taskId);
      let lastHistory;
      try { lastHistory = browserStore?.coworkHistory?.(sessionId); } catch { return false; }
      return entry === finalEntry && entry?.turn_id === finalTurn && finalWatch() === finalWatchPin
        && lastHistory?.source_available === true && lastHistory.content_optin === true
        && lastHistory.session_id === sessionId && lastHistory.native_turn_id === history.native_turn_id
        && JSON.stringify(lastHistory.content) === JSON.stringify(currentHistory.content)
        && bindings.get(taskId) === seen && (!modelLease || modelWatchCurrent(row))
        && (row.cowork_browser_native_child_resolved_model
          ? current?.cowork_browser_native_child_resolved_model === true && current.model === row.model
            && JSON.stringify(current.model_provenance) === JSON.stringify(row.model_provenance)
          : current?.cowork_native_child_final === true && current.text === row.text
            && current.cowork_native_child_final_event_id === row.cowork_native_child_final_event_id
            && current.cowork_native_child_final_sequence === row.cowork_native_child_final_sequence);
    };
    const withheldReacquiredPrompts = new Set();
    // The current turn's own prompt row returns in place after a consent revision (the checkpoint reload's new page
    // document): the human's, or a scheduled wake's native system placeholder (browserWakeContentRows), which states no
    // consented body. Until 2026-11-07 the placeholder was appended again beside its withdrawn row, and that prompt row
    // opened a new served turn for the same settled wake (the merged wake e2e's reload).
    const ownPrompt = row => row.kind === 'prompt' && !row.agent_id && (row.prompt_origin === 'human'
      || history.native_turn_kind === 'notification' && row.prompt_origin === 'native_system' && row.cowork_part === 'prompt'
        && row.cowork_query === history.native_turn_id && row.full_prompt === null);
    if (desktop) for (const row of projected.rows.filter(ownPrompt)) {
      const entry = ring.ensure?.(taskId), turn = entry?.turn_id, old = entry?.turn_prompt;
      if (old?.generated_source_revoked !== true || old.source_kind !== wt.source_kind
        || old.cowork_session !== sessionId || old.cowork_binding !== key || old.cowork_query !== row.cowork_query
        || old.cowork_event_id !== row.cowork_event_id) continue;
      const sourcePrompt = ownedRow(row);
      const current = () => {
        try {
          const grant = desktopTracker.contentConsent(wt), currentHistory = desktopTracker.history(wt);
          if (grant?.allowed !== true || JSON.stringify([grant.source_key, grant.epoch]) !== consentKey
            || currentHistory?.source_available !== true || currentHistory.content_optin !== true
            || currentHistory.session_id !== sessionId || currentHistory.native_turn_id !== history.native_turn_id
            || wt.stream_optin !== true || finalWatch() !== finalWatchPin || bindings.get(taskId) !== seen
            || /^(?:0|false|off|no)$/i.test(String(process.env.ORCHESTRA_LIVEFEED_COWORK_CONTENT || ''))) return false;
          const own = coworkContentRows(currentHistory, { nativeTaskState: true }).rows.find(candidate =>
            ownPrompt(candidate) && candidate.cowork_event_id === row.cowork_event_id && candidate.cowork_part === row.cowork_part);
          return own?.text === row.text && own.full_prompt === row.full_prompt && own.abs_ms === row.abs_ms;
        } catch { return false; }
      };
      const signatureKey = `${row.cowork_event_id}:${row.cowork_part}`;
      if (ring.restoreCoworkBrowserSourcePrompt?.(taskId, sourcePrompt,
        { ringEntry: entry, turnId: turn, current, sourceKind: wt.source_kind }) === true) seen.rows.add(signatureKey);
      else { withheldReacquiredPrompts.add(signatureKey); rootReacquisitionBlocked = true; }
    }
    if(browser) for(const row of projected.rows.filter(ownPrompt)) {
      const sourcePrompt={...row,cowork_binding:key}, entry=ring.ensure?.(taskId), turn=entry?.turn_id;
      if(typeof ring.restoreCoworkBrowserSourcePrompt!=='function' || entry?.turn_prompt?.generated_source_revoked!==true
        || entry.turn_prompt.cowork_query!==row.cowork_query || entry.turn_prompt.cowork_session!==sessionId
        || entry.turn_prompt.cowork_binding!==key || entry.turn_prompt.cowork_event_id!==row.cowork_event_id)continue;
      const rootSdk=history.events.filter(event=>event.source==='worker'&&event.payload?.type==='system'&&event.payload.subtype==='init'
        && Number(event.sequence_num)>Number(history.native_turn_sequence)).at(-1)?.payload.session_id;
      const signature=modelWatchPin;
      const owner={cowork_session:sessionId,cowork_query:history.native_turn_id,
        model_provenance:{sdk_session_id:rootSdk,native_task_id:null,tool_id:null}};
      const current=()=>{
        try {
          const before=browserStore?.coworkHistory?.(sessionId), consentNow=getSourceConsent?.(null,wt);
          const own=!/^(?:0|false|off|no)$/i.test(String(process.env.ORCHESTRA_LIVEFEED_COWORK_CONTENT||''))
            &&before?.source_available===true&&before.content_optin===true&&before.session_id===sessionId
            &&before.native_turn_id===history.native_turn_id&&coworkModelWatchOwner(wt,owner)
            &&signature!==null&&coworkModelWatchSignature(wt)===signature
            &&(typeof getSourceConsent!=='function'||consentNow?.allowed===true
              &&JSON.stringify([consentNow.source_key,consentNow.epoch])===consentKey);
          if(!own)return false;
          const match=coworkContentRows(before,{nativeTaskState:true}).rows.find(candidate=>candidate.kind==='prompt'&&!candidate.agent_id
            &&candidate.cowork_event_id===row.cowork_event_id&&candidate.cowork_seq===row.cowork_seq&&candidate.cowork_part==='prompt');
          const after=browserStore?.coworkHistory?.(sessionId);
          return match?.text===row.text&&match.full_prompt===row.full_prompt&&match.abs_ms===row.abs_ms
            &&ring.ensure?.(taskId)===entry&&entry?.turn_id===turn&&bindings.get(taskId)===seen
            &&after?.source_available===true&&after.content_optin===true&&after.native_turn_id===history.native_turn_id
            &&JSON.stringify(after.content)===JSON.stringify(before.content)&&coworkModelWatchOwner(wt,owner)
            &&coworkModelWatchSignature(wt)===signature;
        }catch{return false;}
      };
      const signatureKey=`${row.cowork_event_id}:${row.cowork_part}`;
      if(ring.restoreCoworkBrowserSourcePrompt(taskId,sourcePrompt,{ringEntry:entry,turnId:turn,current})===true)
        seen.rows.add(signatureKey);
      else {withheldReacquiredPrompts.add(signatureKey);rootReacquisitionBlocked=true;}
    }
    // Models require an opaque source-owned ring seam. Generic append must never
    // certify a retained native model or let an old mutable row survive consent.
    if (browser) {
      ring.reconcileCoworkBrowserChildModels?.(taskId, { session_id: sessionId, binding: key,
        current: row => finalLease(row) });
      for (const row of projected.child_model_rows || []) if (finalLease(row))
        ring.publishCoworkBrowserChildModel?.(taskId, { ...row, cowork_binding: key }, {
          ringEntry: finalEntry, turnId: finalTurn, current: () => finalLease(row) });
    }
    // This body-specific publication lease is separate from the existing task
    // lifecycle contract. A changed source/consent cannot publish an old body.
    if (browser) for (const row of projected.rows) if (row.cowork_native_child_final && !finalLease(row)) {
      row.text = ''; for (const field of Object.keys(row)) if (field.startsWith('cowork_native_child_final')) delete row[field];
    }
    if (browser) {
      const entry = ring.ensure?.(taskId), turn = entry?.turn_id;
      const retained = archivedRows(taskId);
      const expected = { ringEntry: entry, turnId: turn, source_available: history.source_available === true,
        content_optin: history.content_optin === true, current: () => ring.ensure?.(taskId) === entry && entry?.turn_id === turn };
      const enroll = (row, obsolete = false) => {
        const matches = retained.filter(old => old.cowork_session === sessionId && old.cowork_query === history.native_turn_id
          && old.cowork_binding === key && old.cowork_event_id === row.cowork_event_id && old.cowork_part === row.cowork_part);
        if (matches.length !== 1) return;
        const seam = row.agent_id ? ring.adoptCoworkBrowserChildEvent : ring.adoptCoworkBrowserParentEvent;
        const child = row.agent_id && projected.children.find(child => child.id === row.agent_id && child.native_task_id);
        seam?.(taskId, matches[0].seq, { ...expected, ...(child ? { native_child: child } : {}),
          ...(obsolete ? { obsolete_terminal: true } : {}) }, { ...row, cowork_binding: key });
      };
      // Old released caches can contain a wrapped Agent result as a child stop.
      // Match the exact legacy body to readable native source, then qualify its
      // task/SDK join separately before retiring only that obsolete row.
      for (const row of coworkContentRows(history).rows) if (row.agent_id && row.kind === 'stop') {
        const child = projected.children.find(child => child.id === row.agent_id && child.native_task_id);
        const source = history.events.find(event => event.event_id === row.cowork_event_id)?.payload;
        if (!child || source?.session_id !== child.native_sdk_session
          || !source.message?.content?.some(block => block.type === 'tool_result' && block.tool_use_id === child.native_task_tool_id)) continue;
        enroll({ ...row, cowork_browser_adapter: true, cowork_browser_native_child: true,
          cowork_native_task_id: child.native_task_id, cowork_native_task_tool_id: child.native_task_tool_id,
          cowork_native_sdk_session: child.native_sdk_session, cowork_native_task_started_sequence: String(child.native_started_sequence),
          cowork_native_authority_ms: child.abs_ms, cowork_native_authority_state: child.state }, true);
      }
      for (const row of projected.rows) if (!row.agent_id || row.cowork_browser_native_child === true) enroll(row);
    }
    if (browser) {
      const keep = new Set(projected.children.filter(child => child.native_task_id).map(child => authorityKey({
        session_id: sessionId, query_id: history.native_turn_id, binding: key, agent_id: child.id,
        native_task_id: child.native_task_id, tool_id: child.native_task_tool_id, sdk_session_id: child.native_sdk_session,
        started_sequence: child.native_started_sequence })));
      if (seen.query !== history.native_turn_id) withdrawAuthorities(taskId, seen);
      else withdrawAuthorities(taskId, seen, keep);
      // An earlier query's own parent rows stay served while this binding's consent, document and source hold, as the
      // Code route serves an earlier turn's. Until 2026-11-06 every pump withdrew them once the next query was current
      // (the happy-path-again and canceled checkpoints of a bound /chat page then had no previous prompt or final to
      // witness), and withdrew them again on each later pump, resetting the delivered content every poll. They are
      // withdrawn with the binding's other rows only by revoke (a consent revision, a retired page document, source
      // loss or a relink), whose scopes are kept here. A child's native task authority is still retired above.
      seen.parentScopes.set(history.native_turn_id, { session_id: sessionId, query_id: history.native_turn_id, binding: key });
      while (seen.parentScopes.size > 1200) seen.parentScopes.delete(seen.parentScopes.keys().next().value);
      seen.query = history.native_turn_id;
    }
    if (browser) {
      const keep = new Set(projected.rows.filter(row => row.cowork_browser_native_task)
        .map(row => `${row.agent_id}:${row.cowork_event_id}:${row.cowork_part}`));
      const typed = new Set(projected.children.filter(child => child.native_task_observed).map(child => child.id));
      for (const old of ring.snapshot?.(taskId)?.events || []) {
        if (old.cowork_session !== sessionId || old.cowork_query !== history.native_turn_id || old.cowork_binding !== key
          || old.kind !== 'stop' || !old.agent_id || old.manual === true || old.source === 'manual') continue;
        const tagged = old.cowork_browser_native_task === true;
        const legacy = typed.has(old.agent_id) && old.cowork_part === `child-stop:${old.agent_id}`;
        if (!tagged && !legacy || tagged && keep.has(`${old.agent_id}:${old.cowork_event_id}:${old.cowork_part}`)) continue;
        ring.updateEvent?.(taskId, old.seq, { kind: 'meta', text: '', cowork_native_task_withheld: true });
        seen.rows.delete(`${old.cowork_event_id}:${old.cowork_part}`);
      }
    }
    // One served row per native event (live 2026-11-05: a bound /chat page reloaded after a settled turn served each of
    // its tool/todo/note/stop rows twice). A new document, consent revision or source loss withdraws the adapter's rows
    // (revoke above) and a new binding no longer counts them as published, so the current consent's projection of the
    // same event used to be appended beside its withdrawn row. A projected row the ring already holds -- withdrawn, or
    // live without the body it now has -- returns to that row in place (ring.restoreCoworkBrowserSourceEvents), and is
    // never appended again: its body comes back only from this consent's own current projection, which the lease
    // re-reads around publication. Withheld while the turn's own prompt cannot be reacquired.
    const heldRows = new Set();
    // The restore lease: this watch, binding, ring turn, content opt-in and consent revision, and the same history before
    // and after an identical re-projection (`reproject`) of every row in the batch.
    const restoreLease = (entry, turn, batch, reproject) => () => {
      try {
        if (finalWatch() !== finalWatchPin || wt.stream_optin !== true || wt.source_available === false
          || wt.host && wt.host !== 'local' || wt.remote_host || wt.source && !['local', 'browser'].includes(wt.source)
          || wt.execution_mode && wt.execution_mode !== (desktop ? 'cloud' : 'browser') || bindings.get(taskId) !== seen
          || ring.ensure?.(taskId) !== entry || entry?.turn_id !== turn
          || /^(?:0|false|off|no)$/i.test(String(process.env.ORCHESTRA_LIVEFEED_COWORK_CONTENT || ''))) return false;
        const consentNow = desktop ? desktopTracker.contentConsent(wt) : getSourceConsent?.(null, wt);
        if ((desktop || typeof getSourceConsent === 'function') && (consentNow?.allowed !== true
          || JSON.stringify([consentNow.source_key, consentNow.epoch]) !== consentKey)) return false;
        const currentHistory = () => desktop ? desktopTracker.history(wt) : browserStore?.coworkHistory?.(sessionId);
        const before = currentHistory();
        if (before?.source_available !== true || before.content_optin !== true || before.session_id !== sessionId
          || before.native_turn_id !== history.native_turn_id) return false;
        const reprojected = new Map(reproject(before).map(row => [rowIdentity(row), row]));
        const after = currentHistory();
        return after?.source_available === true && after.content_optin === true && after.session_id === sessionId
          && after.native_turn_id === history.native_turn_id && JSON.stringify(after.content) === JSON.stringify(before.content)
          && batch.every(row => reprojected.has(rowIdentity(row))
            && canonicalRow(ownedRow(reprojected.get(rowIdentity(row)))) === canonicalRow(row));
      } catch { return false; }
    };
    const sameSource = row => desktop ? row.source_kind === wt.source_kind && row.cowork_browser_adapter !== true
      : row.cowork_browser_adapter === true;
    const sourceKind = desktop ? wt.source_kind : undefined;
    if ((browser || desktop) && typeof ring.restoreCoworkBrowserSourceEvents === 'function') {
      const own = new Map();
      for (const old of archivedRows(taskId)) if (old.cowork_session === sessionId && old.cowork_query === history.native_turn_id
        && old.cowork_binding === key && sameSource(old) && old.manual !== true && old.source == null) {
        const rowsOf = own.get(rowIdentity(old)) || [];
        own.set(rowIdentity(old), [...rowsOf, old]);
      }
      const batch = [];
      for (const row of projected.rows) {
        const signature = `${row.cowork_event_id}:${row.cowork_part}`, held = own.get(rowIdentity(row));
        if (!held || !restorableRow(row) || withheldReacquiredPrompts.has(signature)) continue;
        heldRows.add(signature);
        if (held.length === 1 && !withdrawnRow(held[0]) && (bodiedRow(held[0]) || !bodiedRow(row))) seen.rows.add(signature);
        else batch.push(ownedRow(row));
      }
      if (batch.length && !rootReacquisitionBlocked) {
        const entry = ring.ensure?.(taskId), turn = entry?.turn_id;
        const lease = restoreLease(entry, turn, batch, before => coworkContentRows(before, { nativeTaskState: true }).rows);
        const status = ring.restoreCoworkBrowserSourceEvents(taskId, batch,
          { ringEntry: entry, turnId: turn, current: lease, sourceKind }) || [];
        batch.forEach((row, index) => {
          const signature = `${row.cowork_event_id}:${row.cowork_part}`;
          if (status[index] === 'live') seen.rows.add(signature);
          else if (status[index] === 'absent') heldRows.delete(signature);
        });
      }
    }
    // An earlier query's own rows return the same way. They stay served across query changes (above), so only a
    // revoke withdraws them, and the current document's re-post (the checkpoint reload's) re-supplies their content:
    // each held row of a settled earlier query takes back, in place, that query's own projection under this consent
    // (earlierQueryRows), its human prompt included; nothing is appended for an earlier query. Tried once per change of
    // the history (seen.earlier), only for a query with a withdrawn row whose prompt content the current source holds.
    if ((browser || desktop) && !rootReacquisitionBlocked && typeof ring.restoreCoworkBrowserSourceEvents === 'function') {
      const earlier = new Map();
      for (const old of archivedRows(taskId)) if (old.cowork_session === sessionId && old.cowork_binding === key
        && typeof old.cowork_query === 'string' && old.cowork_query !== history.native_turn_id && sameSource(old)
        && old.cowork_browser_native_child !== true && old.manual !== true && old.source == null) {
        if (!earlier.has(old.cowork_query)) earlier.set(old.cowork_query, []);
        earlier.get(old.cowork_query).push(old);
      }
      const mark = JSON.stringify([history.events.length, history.events.at(-1)?.sequence_num ?? null, Object.keys(history.content || {}).length]);
      seen.earlier ||= new Map();
      for (const [query, held] of earlier) {
        if (!held.some(withdrawnRow) || seen.earlier.get(query) === mark) continue;
        seen.earlier.set(query, mark);
        while (seen.earlier.size > 1200) seen.earlier.delete(seen.earlier.keys().next().value);
        const opening = history.events.find(event => nativeQueryId(event) === query);
        if (!opening || typeof history.content?.[opening.event_id]?.text !== 'string') continue;
        const own = new Set(held.map(rowIdentity));
        const rowsOf = source => earlierQueryRows(source, query).filter(row => own.has(rowIdentity(row)));
        const batch = rowsOf(history).map(ownedRow);
        if (!batch.length) continue;
        const entry = ring.ensure?.(taskId), turn = entry?.turn_id;
        ring.restoreCoworkBrowserSourceEvents(taskId, batch, { ringEntry: entry, turnId: turn, earlier_query: true, sourceKind,
          current: restoreLease(entry, turn, batch, rowsOf) });
      }
    }
    // Retained bodies remain readable after the live native opener closes.
    // Refresh observation scope without changing source clocks or answering gates.
    if (history.lifecycle_available === false || history.native_state_scope === 'open_native_stream') {
      for (const old of ring.snapshot?.(taskId)?.events || []) if (old.cowork_session === sessionId && old.cowork_query === history.native_turn_id && old.cowork_binding === key) {
        ring.updateEvent?.(taskId, old.seq, { cowork_lifecycle_available: history.lifecycle_available !== false,
          cowork_native_state_scope: history.lifecycle_available === false ? 'retained_history' : 'open_native_stream' });
      }
    }
    for (const row of projected.rows) {
      const signature = `${row.cowork_event_id}:${row.cowork_part}`;
      if(withheldReacquiredPrompts.has(signature))continue;
      // A late structured result enriches the already published native stop.
      // Only this adapter's exact current task generation may change its body;
      // the ring keeps seq/time/turn immutable. Foreign/manual rows are omitted.
      if (browser && row.cowork_browser_native_task && seen.rows.has(signature)) {
        const matching = (ring.snapshot?.(taskId)?.events || []).filter(old => old.kind === 'stop'
          && old.cowork_browser_native_task === true && old.cowork_browser_native_child === true
          && old.cowork_session === sessionId && old.cowork_query === history.native_turn_id && old.cowork_binding === key
          && old.cowork_event_id === row.cowork_event_id && old.cowork_part === row.cowork_part
          && old.agent_id === row.agent_id && old.cowork_native_task_id === row.cowork_native_task_id
          && old.cowork_native_task_tool_id === row.cowork_native_task_tool_id && old.cowork_native_sdk_session === row.cowork_native_sdk_session
          && old.cowork_native_task_started_sequence === row.cowork_native_task_started_sequence
          && old.manual !== true && old.source == null && !old.generated_source_revoked && !old.cowork_native_task_withheld);
        const old = matching.length === 1 ? matching[0] : null;
        if (old && (old.text === '' || old.cowork_native_child_final === true) && old.text !== row.text
          && (!row.cowork_native_child_final || finalLease(row)))
          ring.updateEvent?.(taskId, old.seq, { text: row.text, cowork_native_child_final: row.cowork_native_child_final === true,
            cowork_native_child_final_source: row.cowork_native_child_final_source || '',
            cowork_native_child_final_event_id: row.cowork_native_child_final_event_id || '',
            cowork_native_child_final_sequence: row.cowork_native_child_final_sequence || '',
            cowork_native_child_final_stated_at: row.cowork_native_child_final_stated_at || '',
            cowork_native_child_final_sdk_version: row.cowork_native_child_final_sdk_version || '' });
      }
      if (seen.rows.has(signature) || heldRows.has(signature)) continue;
      // Exact current native generation only; source timestamps can precede link
      // for the retained history of that conversation, never a foreign session.
      seen.rows.add(signature);
      rows.push(ownedRow(row));
    }
    if (browser) for (const row of rows) if (row.cowork_native_child_final && !finalLease(row)) {
      row.text = ''; for (const field of Object.keys(row)) if (field.startsWith('cowork_native_child_final')) delete row[field];
    }
    const count = rows.length ? ring.append(taskId, rows) : 0;
    // A root prompt replay can roll the ring. Restore an exact withheld terminal
    // only after append, against the surviving current query/binding/row identity.
    if (browser) for (const row of projected.rows.filter(row => row.cowork_browser_native_task)) {
      const withheld = (ring.snapshot?.(taskId)?.events || []).find(old =>
        old.cowork_native_task_withheld === true && old.cowork_browser_native_task === true
        && old.cowork_session === sessionId && old.cowork_query === history.native_turn_id && old.cowork_binding === key
        && old.cowork_event_id === row.cowork_event_id && old.cowork_part === row.cowork_part
        && old.agent_id === row.agent_id && old.kind === 'meta' && old.manual !== true && old.source !== 'manual');
      if (withheld) {
        const restored = { ...row };
        if (row.cowork_native_child_final && !finalLease(row)) {
          restored.text = ''; for (const field of Object.keys(restored)) if (field.startsWith('cowork_native_child_final')) delete restored[field];
        }
        ring.updateEvent?.(taskId, withheld.seq, { ...restored, cowork_binding: key,
          cowork_native_task_withheld: false, generated_source_revoked: false });
      }
    }
    for (const child of projected.children) {
      const observation = ring.observeSubagent(taskId, { ...child, cowork_binding: key, abs_ms: child.abs_ms || nowMs });
      if (browser && child.native_task_id && observation?.cowork_session === sessionId
        && observation.cowork_query === history.native_turn_id && observation.cowork_binding === key
        && observation.last_ms === child.abs_ms && observation.current_independent_observation !== true) {
        const scope = { session_id: sessionId, query_id: history.native_turn_id, binding: key, agent_id: child.id,
          native_task_id: child.native_task_id, tool_id: child.native_task_tool_id, sdk_session_id: child.native_sdk_session,
          started_sequence: child.native_started_sequence, authority_ms: observation.last_ms, authority_state: observation.state };
        seen.authorities.set(authorityKey(scope), { scope, observation, ownerEntry: ring.ensure?.(taskId) });
      }
    }
    return count;
  }
  // hold-v2's running indicator and "wakes at" on this route (lib/browser_cowork_hold_policy.js), served beside the row whatever its
  // state: the linked session's background work, from its own task records of the latest query's window (the task joins the store's
  // hold reads) and each earlier turn's background task still running (its start in the retained history, no end after it:
  // earlierBackgroundRunning, which the store's hold reads too), served as the census (lib/browser_code_background_census.js, source
  // cowork-native-task-records, each task under its owning lane where its launch states one; 'unavailable', still listing what it saw,
  // when the window's records do not join), and the session's pending send_later calls, whichever turn or agent made them, as
  // native_schedules (lib/browser_code_scheduled_wakes.js over the retained history): "wakes at" the call's own receipt time under the
  // watch's current body consent (the bound page sends the receipt in its consented content, as the Code page does: live merged-BG2's
  // {fire_at, now, trigger_id}), its time not stated otherwise. A census entry states no command or description. Null for any other
  // watch, a session with nothing open, and a source not current.
  function coworkWindow(wt) {
    const desktop = desktopTracker && require('./claude_desktop_cowork_tracker').isDesktopCoworkChromeWatch(wt);
    if (!desktop && (!browserStore || typeof browserStore.coworkHistory !== 'function' || wt?.kind !== 'browser_chat' || wt.provider !== 'claude'
      || wt.surface !== 'cowork' || wt.source === 'ssh' || wt.host || wt.remote_host)) return null;
    const sessionId = desktop ? wt.session_id : wt.conversation_id;
    const history = desktop ? desktopTracker.history(wt) : browserStore.coworkHistory(sessionId);
    const snapshot = desktop ? desktopTracker.snapshot(sessionId) : browserStore.findSnapshot?.('claude', sessionId) || null;
    if (!history || !Array.isArray(history.events) || !history.events.length || !snapshot || snapshot.source_available !== true) return null;
    const { nativeQueryId } = require('../extensions/chat-watch/cowork-watch-signals');
    const opening = [...history.events].reverse().find(event => nativeQueryId(event));
    const events = opening ? history.events.filter(event => BigInt(event.sequence_num) >= BigInt(opening.sequence_num)) : [];
    return { events, history, from: opening ? Number(opening.sequence_num) : NaN, snapshot, sessionId, desktop };
  }
  function coworkBrowserBackground(taskId, wt, nowMs) {
    try {
      const w = taskId && coworkWindow(wt);
      if (!w || !w.events.length) return null;
      const taskOptions = { conversationId: w.sessionId, parentState: 'done', historyLimit: 5000,
        sessionlessQueries: true, retainedWindow: true };
      const lifecycle = w.desktop
        ? require('./claude_desktop_cowork_stop').reduceDesktopCoworkTaskFacts(w.events, taskOptions, w.snapshot)
        : require('./claude_code_browser_background_tasks').reduceCodeBrowserBackgroundTasks(w.events, taskOptions);
      // An earlier turn's job still running is served beside the window's own, with its own start record (its started_at).
      const earlier = require('./browser_cowork_hold_policy').earlierBackgroundRunning(w.history.events, w.from).filter(t => t.task_type !== 'local_agent');
      const starts = new Set(earlier.map(t => t.started_sequence));
      // "N running" counts background jobs, the processes that are not agents (Kaj, 2026-11-10, as the Code route serves it): a
      // background sub-agent is in flight, served as its own lane with the row working, never an entry here. A window whose only open
      // launches are sub-agents serves no census (no keys), as a session that launched no background work.
      const jobStarts = w.events.filter(e => !(e?.source === 'worker' && e.payload?.type === 'system' && e.payload.subtype === 'task_started'
        && e.payload.task_type === 'local_agent'));
      const { codeBrowserBackgroundCensus, COWORK_SOURCE } = require('./browser_code_background_census');
      const census = codeBrowserBackgroundCensus({ events: [...w.history.events.filter(e => starts.has(Number(e.sequence_num))), ...jobStarts], content: {},
        task_lifecycle: earlier.length ? { ...lifecycle, tasks: [...earlier, ...(Array.isArray(lifecycle.tasks) ? lifecycle.tasks : [])] } : lifecycle },
        { snapshot: { source_available: true, source_observed_at: w.desktop ? w.history.source_observed_at : w.snapshot.updated_at }, bodyAllowed: false,
          nowMs: Number.isFinite(nowMs) ? nowMs : now(), source: COWORK_SOURCE });
      return census ? { ...census, tasks: census.tasks.filter(task => task.kind !== 'agent') } : null;
    } catch {
      return null; // an unreadable census is never served as an empty one
    }
  }
  function coworkBrowserScheduledWakes(taskId, wt) {
    try {
      const w = taskId && coworkWindow(wt);
      if (!w || !w.events.length) return null;
      // The receipt's fire time is body content: read under the same current body consent as the pump's own content rows.
      let consent = null;
      try { consent = w.desktop ? desktopTracker.contentConsent(wt) : getSourceConsent?.(null, wt); } catch { consent = null; }
      const bodyAllowed = wt.stream_optin === true && w.history.content_optin === true
        && (typeof getSourceConsent !== 'function' || consent?.allowed === true && ['string', 'number'].includes(typeof consent.epoch) && !!consent.source_key);
      const { codeBrowserScheduledWakes, COWORK_SOURCE, COWORK_PLATFORM } = require('./browser_code_scheduled_wakes');
      return codeBrowserScheduledWakes({ events: w.history.events, content: bodyAllowed && w.history.content && typeof w.history.content === 'object' ? w.history.content : {} },
        { source: COWORK_SOURCE, platform: COWORK_PLATFORM });
    } catch {
      return null;
    }
  }
  function desktopCoworkStructuralChildren(watch) {
    if (!desktopTracker || !require('./claude_desktop_cowork_tracker').isDesktopCoworkChromeWatch(watch)) return null;
    const sessionId = watch.session_id;
    const linkedAt = watch.linked_at;
    const grant = desktopTracker.contentConsent(watch);
    const history = desktopTracker.history(watch);
    if (history?.source_available !== true || history.session_id !== sessionId || !history.native_turn_id
      || watch.native_turn_id !== history.native_turn_id || watch.native_source_state !== 'observed') return null;
    const bodyAllowed = history.content_optin === true && watch.stream_optin === true
      && grant?.allowed === true && typeof grant.epoch === 'string' && !!grant.epoch
      && !/^(?:0|false|off|no)$/i.test(String(process.env.ORCHESTRA_LIVEFEED_COWORK_CONTENT || ''));
    const { children, rows } = coworkContentRows(bodyAllowed ? history : { ...history, content_optin: false, content: {} }, { nativeTaskState: true });
    const current = desktopTracker.snapshot(sessionId);
    if (current?.source_available !== true || current.native_turn_id !== history.native_turn_id
      || watch.session_id !== sessionId || watch.linked_at !== linkedAt
      || watch.native_turn_id !== history.native_turn_id || watch.native_source_state !== 'observed') return null;
    const consent = desktopTracker.contentConsent(watch);
    const bodyEpoch = bodyAllowed && consent?.allowed === true && consent.epoch === grant.epoch
      && consent.source_key === grant.source_key ? consent.epoch : null;
    const childRows = new Map();
    if (bodyEpoch) for (const row of rows) {
      if (!row.agent_id || row.cowork_browser_native_child !== true) continue;
      if (!childRows.has(row.agent_id)) childRows.set(row.agent_id, []);
      childRows.get(row.agent_id).push(row);
    }
    return {
      sessionId, query: history.native_turn_id, binding: `${sessionId}:${linkedAt || ''}:local`,
      bodyEpoch,
      children: children.filter(child => child.native_task_id).map(({ id, state, name, desktop_lifecycle, desktop_result_metrics }) => ({
        id, state, desktop_lifecycle, ...(bodyEpoch ? { name, bodyRows: childRows.get(id) || [], desktop_result_metrics } : {}),
      })),
    };
  }
  // Full Thread can introduce previously unserved earlier rows without
  // opening them in the live ring or persisting their bodies.
  function desktopCoworkFullThread(watch, existing) {
    if (!desktopTracker || !require('./claude_desktop_cowork_tracker').isDesktopCoworkChromeWatch(watch)
      || watch.stream_optin !== true || watch.native_source_state !== 'observed'
      || /^(?:0|false|off|no)$/i.test(String(process.env.ORCHESTRA_LIVEFEED_COWORK_CONTENT || ''))) return null;
    const grant = desktopTracker.contentConsent(watch);
    if (grant?.allowed !== true || !grant.source_key || typeof grant.epoch !== 'string' || !grant.epoch) return null;
    const title = desktopTracker.titleForWatch?.(watch) || null;
    if (!Array.isArray(existing)) return { epoch: grant.epoch, title };
    const history = desktopTracker.history(watch);
    if (history?.source_available !== true || history.content_optin !== true || history.session_id !== watch.session_id
      || history.native_turn_id !== watch.native_turn_id || !/^[01]$/.test(history.events?.[0]?.sequence_num || '')) return null;
    const binding = `${watch.session_id}:${watch.linked_at || ''}:local`;
    const own = row => row?.source_kind === watch.source_kind && row.cowork_binding === binding
      && row.cowork_session === watch.session_id && row.cowork_browser_adapter !== true;
    const byPart = row => JSON.stringify([row.cowork_query, row.cowork_event_id, row.cowork_part]);
    const present = new Set(existing.filter(own).map(byPart));
    const openings = new Map();
    for (const event of history.events) {
      const query = nativeQueryId(event);
      if (query && query !== history.native_turn_id && !openings.has(query)) openings.set(query, event);
    }
    const earlier = [...openings].slice(-8);
    const missing = [];
    for (const [query, opening] of earlier) {
      if (typeof history.content?.[opening.event_id]?.text !== 'string') continue;
      for (const row of earlierQueryRows(history, query)) {
        const key = byPart(row);
        if (row.agent_id || present.has(key)) continue;
        present.add(key);
        const { cowork_browser_adapter, ...body } = row;
        missing.push({ ...body, source_kind: watch.source_kind, cowork_binding: binding, history_only: true });
      }
    }
    const finalGrant = desktopTracker.contentConsent(watch);
    if (finalGrant?.allowed !== true || finalGrant.epoch !== grant.epoch || finalGrant.source_key !== grant.source_key
      || watch.native_turn_id !== history.native_turn_id) return null;
    if (!missing.length) return { epoch: grant.epoch, events: existing, title };
    // Full Thread's private sequence range does not participate in the live
    // cursor. Insert before the next owned native row, preserving unrelated
    // history and the ring's ordering among its own rows.
    const events = existing.slice();
    const earlierRows = missing.slice(-MAX_CONTENT_EVENTS);
    for (let index = 0; index < earlierRows.length; index++) {
      const row = earlierRows[index];
      const next = events.findIndex(event => own(event) && /^\d{1,20}$/.test(event.cowork_seq || '')
        && BigInt(event.cowork_seq) > BigInt(row.cowork_seq));
      const relative = Date.parse(openings.get(row.cowork_query)?.created_at || '');
      const entry = { ...row, seq: index - earlierRows.length,
        t: Number.isFinite(relative) ? Math.max(0, row.abs_ms - relative) : 0 };
      events.splice(next < 0 ? events.length : next, 0, entry);
    }
    return { epoch: grant.epoch, events, title };
  }
  return { pump, coworkBrowserBackground, coworkBrowserScheduledWakes, desktopCoworkFullThread,
    desktopCoworkStructuralChildren,
    desktopCoworkPublicationAuthority: watch => desktopTracker?.publicationAuthority?.(watch) };
}

module.exports = { matchesDesktopCoworkChildTool, projectCoworkContent, cleanCoworkContentRecord, cleanCoworkChildTaskReport, boundedCoworkContent,
  coworkContentRows, earlierQueryRows, createCoworkContentFeedAdapter, sdkTaskTodoEvent, agreedFinalIdentity, richerFinalSource, MAX_CONTENT_EVENTS };
