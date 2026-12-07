'use strict';
// Shared, inert metadata contract. No raw tool input/result is returned or persisted.
const { createHash } = require('node:crypto');
const { types } = require('node:util');
const MAX_RPC_BYTES = 2 * 1024 * 1024, MAX_PROJECTED_BYTES = 12 * 1024;
const BACKGROUND_LIMIT = 32, CRON_LIMIT = 16;
const QUESTION_INPUT_PROJECTION = 'ask-question-definition-v1';
const VISIBLE_QUESTION_PROJECTION = 'ask-visible-single-question-v1';
const TASK_INPUT_PROJECTION = 'native-task-definition-v1';
const CRON_INPUT_PROJECTION = 'cron-create-definition-v1';
const PROJECTED_V2_KEYS = Object.freeze(['metadata_version', 'input_sha256', 'question_input_projection', 'question_input_sha256', 'question_visible_projection', 'question_visible_sha256', 'task_input_projection', 'task_input_sha256', 'tool_command_sha256', 'prompt_sha256', 'notification_type', 'is_interrupt',
  'background_census', 'cron_census', 'tool_result', 'tool_target', 'task_id', 'parent_task_id', 'task_status',
  'elicitation_id', 'action', 'prompt_source', 'question_shape', 'cron_input_projection', 'cron_input', 'display_message']);
const BASE_KEYS = new Set(['event', 'native_session_id', 'prompt_id', 'agent_id', 'tool_use_id', 'tool_name',
  'parent_tool_use_id', 'agent_type', 'reason', 'command_sha256', 'run_in_background', 'background_kind', 'tool_display_name']);
const STATUSES = new Set(['pending', 'running', 'working', 'in_progress', 'completed', 'failed', 'killed', 'stopped', 'cancelled', 'canceled', 'paused', 'success', 'succeeded', 'error', 'queued', 'deleted', 'async_launched', 'remote_launched']);
const TASK_TYPES = new Set(['shell', 'subagent', 'monitor', 'workflow', 'MCP task', 'teammate', 'dream', 'auto-mode scan', 'memory import', 'cloud session',
  'local_bash', 'local_agent', 'monitor_mcp', 'mcp_task', 'local_workflow', 'in_process_teammate', 'remote_agent', 'monitor_ws', 'auto_mode_scan', 'local_memory_import']);
const PROMPT_SOURCES = new Set(['user', 'sdk', 'system', 'loop_wakeup', 'schedule_wakeup', 'poll_event']);
const NOTIFICATIONS = new Set(['permission_prompt', 'permission_request', 'idle_prompt', 'auth_success', 'elicitation_dialog', 'agent_needs_input', 'agent_completed', 'plugin_notification', 'computer_use_exit']);
const ACTIONS = new Set(['accept', 'decline', 'cancel']);
const TOOL_NAMES = new Set(['Bash', 'Monitor', 'Agent', 'Task', 'TaskCreate', 'TaskUpdate', 'TaskGet', 'GetTask', 'TaskList', 'TaskOutput', 'TaskStop', 'CronCreate', 'CronDelete', 'CronList', 'ScheduleWakeup', 'SendMessage', 'AskUserQuestion']);
const RESULT_IDS = ['id', 'task_id', 'agent_id', 'parent_task_id', 'background_task_id'];
const RESULT_BOOLS = ['interrupted', 'backgrounded_by_user', 'backgrounded_by_turn_abort', 'backgrounded_to_deliver_message', 'background_ends_with_final_response'];
const RESULT_KEYS = new Set([...RESULT_IDS, ...RESULT_BOOLS, 'status', 'timed_out_after_ms', 'answer_count']);
const TARGET_KEYS = new Set(['task_id', 'agent_id', 'parent_task_id', 'status']);
const plain = v => !!v && typeof v === 'object' && !Array.isArray(v) && !types.isProxy(v)
  && [Object.prototype, null].includes(Object.getPrototypeOf(v));
const dataObject = v => plain(v) && Reflect.ownKeys(v).every(k => {
  const d = Object.getOwnPropertyDescriptor(v, k); return typeof k === 'string' && d && Object.hasOwn(d, 'value') && d.enumerable;
});
const dataArray = (v, max) => Array.isArray(v) && !types.isProxy(v) && Object.getPrototypeOf(v) === Array.prototype && v.length <= max && Reflect.ownKeys(v).every(k => {
  if (k === 'length') return true;
  const d = Object.getOwnPropertyDescriptor(v, k);
  return typeof k === 'string' && /^(0|[1-9][0-9]*)$/.test(k) && Number(k) < v.length && d && Object.hasOwn(d, 'value') && d.enumerable;
}) && Object.keys(v).length === v.length;
const id = v => typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,96}$/.test(v) && !['__proto__', 'prototype', 'constructor'].includes(v);
const bool = v => v === true || v === 'true' ? true : v === false || v === 'false' ? false : undefined;
const integer = v => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 1000000 ? v
  : typeof v === 'string' && /^(0|[1-9][0-9]{0,6})$/.test(v) && Number(v) <= 1000000 ? Number(v) : null;
const schedule = v => typeof v === 'string' && v.length <= 100 && /^(?:[0-9*/,\-]+ +){4}[0-9*/,\-]+$/.test(v);
const exactly = (v, keys) => dataObject(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
// Only the measured completed index-zero callback is supported. Display turn
// identity is message provenance, never the root prompt/query identity.
function validCompletedMessage(v) {
  const keys=['message_id','display_turn_id','index','final'];
  if (!dataObject(v) || !UUID.test(v.message_id || '') || !UUID.test(v.display_turn_id || '')
    || v.index!==0 || v.final!==true) return false;
  if (Object.hasOwn(v,'delta_sha256') || Object.hasOwn(v,'delta_bytes')) {
    keys.push('delta_sha256','delta_bytes');
    if (!/^[a-f0-9]{64}$/.test(v.delta_sha256 || '') || !Number.isSafeInteger(v.delta_bytes)
      || v.delta_bytes<=0 || v.delta_bytes>MAX_RPC_BYTES) return false;
  }
  return exactly(v,keys);
}
function projectCompletedMessage(raw) {
  if (!UUID.test(raw.message_id || '') || !UUID.test(raw.display_turn_id || '')
    || raw.display_index!=='0' || raw.display_final!=='true') throw new Error('Invalid completed message metadata');
  const out={message_id:raw.message_id,display_turn_id:raw.display_turn_id,index:0,final:true};
  const delta=raw.display_delta;
  if(typeof delta==='string'&&delta.trim()&&!/^\$\{[^}]+\}$/.test(delta.trim())
    &&!['undefined','null'].includes(delta.trim())&&Buffer.byteLength(delta)<=MAX_RPC_BYTES)
    Object.assign(out,{delta_sha256:createHash('sha256').update(delta).digest('hex'),delta_bytes:Buffer.byteLength(delta)});
  return out;
}

function canonicalInputSha256(raw) {
  if (typeof raw !== 'string' || !raw || Buffer.byteLength(raw) > MAX_RPC_BYTES) return undefined;
  let input; try { input = JSON.parse(raw); } catch { return undefined; }
  if (!plain(input)) return undefined;
  let nodes = 0;
  function canonical(v, depth = 0) {
    if (++nodes > 100000 || depth > 32) throw new Error('input bound');
    if (v === null || typeof v === 'string' || typeof v === 'boolean') return JSON.stringify(v);
    if (typeof v === 'number' && Number.isFinite(v)) return JSON.stringify(v);
    if (Array.isArray(v)) return '[' + v.map(item => canonical(item, depth + 1)).join(',') + ']';
    if (!dataObject(v)) throw new Error('input shape');
    return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canonical(v[k], depth + 1)).join(',') + '}';
  }
  try { return createHash('sha256').update(canonical(input)).digest('hex'); } catch { return undefined; }
}
function projectCensus(raw, prefix, limit, cron) {
  const count = integer(raw[prefix + '_count']), items = []; let complete = count !== null && count <= limit;
  const seen = new Set(), fields = cron ? ['id', 'schedule', 'recurring'] : ['id', 'type', 'status'];
  for (let i = 0; i < limit; i++) {
    const values = Object.fromEntries(fields.map(k => [k, raw[`${prefix}_${i}_${k}`]]));
    const present = fields.some(k => values[k] !== undefined && values[k] !== '');
    if (!present) { if (count !== null && i < count) complete = false; continue; }
    if (count === null || i >= count) complete = false;
    if (!id(values.id) || seen.has(values.id)) { complete = false; continue; }
    if (cron) {
      const recurring = bool(values.recurring);
      if (!schedule(values.schedule) || recurring === undefined) { complete = false; continue; }
      items.push({ id: values.id, schedule: values.schedule, recurring });
    } else {
      if (!TASK_TYPES.has(values.type) || !STATUSES.has(values.status)) { complete = false; continue; }
      items.push({ id: values.id, type: values.type, status: values.status });
    }
    seen.add(values.id);
  }
  if (items.length !== count) complete = false;
  return { complete, count, items };
}
function alias(raw, names, check) {
  const values = names.map(n => raw[n]).filter(v => v !== undefined && v !== '');
  if (!values.length || values.some(v => !check(v)) || values.some(v => v !== values[0])) return undefined;
  return values[0];
}
function projectTool(raw, prefix, result) {
  const out = {}, identifiers = result ? RESULT_IDS : ['task_id', 'agent_id', 'parent_task_id'];
  for (const key of identifiers) {
    const value = alias(raw, [`${prefix}_${key}`, `${prefix}_${key}_camel`], id); if (value !== undefined) out[key] = value;
  }
  const status = alias(raw, [`${prefix}_status`], v => STATUSES.has(v)); if (status !== undefined) out.status = status;
  if (result) {
    for (const key of RESULT_BOOLS) { const value = bool(raw[`${prefix}_${key}`]); if (value !== undefined) out[key] = value; }
    const ms = integer(raw[`${prefix}_timed_out_after_ms`]); if (ms !== null) out.timed_out_after_ms = ms;
    const count = integer(raw[`${prefix}_answer_count`]); if (count !== null && count <= 8) out.answer_count = count;
  }
  return Object.keys(out).length ? out : undefined;
}
function validQuestionShape(value) {
  return exactly(value, ['question_count', 'option_counts', 'multi_select']) && Number.isSafeInteger(value.question_count)
    && value.question_count >= 1 && value.question_count <= 8 && dataArray(value.option_counts, 8) && dataArray(value.multi_select, 8)
    && value.option_counts.length === value.question_count && value.multi_select.length === value.question_count
    && value.option_counts.every(v => Number.isSafeInteger(v) && v >= 0 && v <= 32)
    && value.multi_select.every(v => typeof v === 'boolean');
}
function projectQuestionInput(raw) {
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > MAX_RPC_BYTES) return undefined;
  let input; try { input = JSON.parse(raw); } catch { return undefined; }
  if (!plain(input) || !Array.isArray(input.questions) || input.questions.length < 1 || input.questions.length > 8) return undefined;
  const value = { question_count: input.questions.length, option_counts: [], multi_select: [] };
  for (const question of input.questions) {
    if (!plain(question) || !Array.isArray(question.options) || question.options.length > 32 || question.options.some(option => !plain(option))
      || question.multiSelect !== undefined && typeof question.multiSelect !== 'boolean') return undefined;
    value.option_counts.push(question.options.length); value.multi_select.push(question.multiSelect);
  }
  // Explicit projection: native frontend empty option descriptions and omission are
  // equivalent. Preserve every other original field; never infer a multiSelect default.
  const questions = input.questions.map(question => ({ ...question, options: question.options.map(option => {
    if (option.description !== '') return option;
    const { description, ...rest } = option; return rest;
  }) }));
  const hash = canonicalInputSha256(JSON.stringify({ questions }));
  return { shape: validQuestionShape(value) ? value : undefined, hash };
}
// A separate proof fingerprint for the single native question card. Hidden
// headers and mutable answers do not identify its displayed content. This does
// not replace the complete stable definition used by the lifecycle reducer.
function visibleQuestionInputSha256(input) {
  if(!dataObject(input)||!dataArray(input.questions,1)||input.questions.length!==1)return undefined;
  const q=input.questions[0],text=(v,max)=>typeof v==='string'&&v.length>0&&v.length<=max;
  if(!dataObject(q)||!Object.keys(q).every(k=>['question','header','options','multiSelect'].includes(k))
    ||!text(q.question,4096)||typeof q.multiSelect!=='boolean'
    ||q.header!==undefined&&typeof q.header!=='string'
    ||!dataArray(q.options,32)||q.options.length<2)return undefined;
  const options=[];
  for(const option of q.options){if(!dataObject(option)||!Object.keys(option).every(k=>['label','description'].includes(k))
    ||!text(option.label,1000)||option.description!==undefined&&(typeof option.description!=='string'||option.description.length>4096))return undefined;
    options.push({label:option.label,...(option.description?{description:option.description}:{})});}
  return canonicalInputSha256(JSON.stringify({question:q.question,options,selection_kind:q.multiSelect?'multiple':'single'}));
}
function projectVisibleQuestionInput(raw) {
  if(typeof raw!=='string'||Buffer.byteLength(raw)>MAX_RPC_BYTES)return undefined;
  let input;try{input=JSON.parse(raw);}catch{return undefined;}return visibleQuestionInputSha256(input);
}
function projectCommandHash(raw) {
  let input;
  if (typeof raw.tool_input_json === 'string' && Buffer.byteLength(raw.tool_input_json) <= MAX_RPC_BYTES) {
    try { input = JSON.parse(raw.tool_input_json); } catch { /* A direct command may still be available. */ }
  }
  const fromInput = plain(input) && typeof input.command === 'string' ? input.command : undefined;
  const direct = typeof raw.command === 'string' && raw.command !== '${tool_input.command}' ? raw.command : undefined;
  if (fromInput !== undefined && direct !== undefined && fromInput !== direct) return undefined;
  const command = fromInput ?? direct;
  return typeof command === 'string' && Buffer.byteLength(command) <= MAX_RPC_BYTES
    ? createHash('sha256').update(command, 'utf8').digest('hex') : undefined;
}
function taskInputSha256(input) {
  if (!dataObject(input) || !Object.hasOwn(input, 'description') || !Object.hasOwn(input, 'subagent_type')
    || typeof input.description !== 'string' || input.description.length < 1 || input.description.length > 2000
    || typeof input.subagent_type !== 'string' || input.subagent_type.length < 1 || input.subagent_type.length > 200) return undefined;
  // Match only fields exposed by the native task block. Omitted values, aliases,
  // prompts, and launch defaults never contribute an inferred definition.
  return canonicalInputSha256(JSON.stringify({ description: input.description, subagent_type: input.subagent_type }));
}
function projectTaskInput(raw) {
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > MAX_RPC_BYTES) return undefined;
  let input; try { input = JSON.parse(raw); } catch { return undefined; }
  return taskInputSha256(input);
}
function validCronInput(value) {
  return exactly(value,['schedule','recurring','prompt_sha256']) && schedule(value.schedule)
    && typeof value.recurring === 'boolean' && typeof value.prompt_sha256 === 'string' && /^[a-f0-9]{64}$/.test(value.prompt_sha256);
}
function projectCronInput(raw) {
  if(typeof raw !== 'string' || Buffer.byteLength(raw)>MAX_RPC_BYTES)return undefined;
  let input;try{input=JSON.parse(raw);}catch{return undefined;}
  if(!dataObject(input)||!Object.hasOwn(input,'cron')||!Object.hasOwn(input,'recurring')||!Object.hasOwn(input,'prompt')
    ||!schedule(input.cron)||typeof input.recurring!=='boolean'||typeof input.prompt!=='string'||!input.prompt.length||Buffer.byteLength(input.prompt)>65536)return undefined;
  return {schedule:input.cron,recurring:input.recurring,prompt_sha256:createHash('sha256').update(input.prompt,'utf8').digest('hex')};
}
function projectExtrasV2(raw, baseHook) {
  if (raw.metadata_version !== '2') return {};
  if(baseHook.event==='MessageDisplay'){
    const out={metadata_version:2,display_message:projectCompletedMessage(raw)};
    if(!normalizeProjectedExtrasV2({...baseHook,...out}))throw new Error('Invalid completed message metadata');
    return out;
  }
  const out = { metadata_version: 2 }, toolEvent = ['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest', 'PermissionDenied'].includes(baseHook.event);
  if (toolEvent) {
    const hash = canonicalInputSha256(raw.tool_input_json); if (hash) out.input_sha256 = hash;
    if (baseHook.tool_name === 'AskUserQuestion') {
      const value = projectQuestionInput(raw.tool_input_json);
      if (value?.shape) out.question_shape = value.shape;
      if (value?.hash) { out.question_input_projection = QUESTION_INPUT_PROJECTION; out.question_input_sha256 = value.hash; }
      const visible=projectVisibleQuestionInput(raw.tool_input_json);
      if(visible){out.question_visible_projection=VISIBLE_QUESTION_PROJECTION;out.question_visible_sha256=visible;}
    }
    // Diagnostic fingerprint only; distinct from the enrollment-only command_sha256.
    if (['Bash', 'Monitor'].includes(baseHook.tool_name)) { const hash = projectCommandHash(raw); if (hash) out.tool_command_sha256 = hash; }
    if (['Agent', 'Task'].includes(baseHook.tool_name)) {
      const hash = projectTaskInput(raw.tool_input_json);
      if (hash) { out.task_input_projection = TASK_INPUT_PROJECTION; out.task_input_sha256 = hash; }
    }
    if(baseHook.tool_name==='CronCreate' && out.input_sha256){
      const definition=projectCronInput(raw.tool_input_json);
      if(definition){out.cron_input_projection=CRON_INPUT_PROJECTION;out.cron_input=definition;}
    }
    if (TOOL_NAMES.has(baseHook.tool_name)) {
      const target = projectTool(raw, 'target', false); if (target) out.tool_target = target;
      if (baseHook.event === 'PostToolUse') { const result = projectTool(raw, 'result', true); if (result) out.tool_result = result; }
    }
  }
  if (baseHook.event === 'PostToolUseFailure') { const value = bool(raw.is_interrupt); if (value !== undefined) out.is_interrupt = value; }
  if (baseHook.event === 'Notification' && NOTIFICATIONS.has(raw.notification_type)) out.notification_type = raw.notification_type;
  if (baseHook.event === 'UserPromptSubmit' && PROMPT_SOURCES.has(raw.prompt_source)) out.prompt_source = raw.prompt_source;
  if (baseHook.event === 'UserPromptSubmit' && typeof raw.prompt_text === 'string' && raw.prompt_text.length > 0 && Buffer.byteLength(raw.prompt_text) <= MAX_RPC_BYTES) {
    out.prompt_sha256 = createHash('sha256').update(raw.prompt_text, 'utf8').digest('hex');
  }
  if (['Stop', 'SubagentStop'].includes(baseHook.event)) {
    out.background_census = projectCensus(raw, 'bg', BACKGROUND_LIMIT, false);
    out.cron_census = projectCensus(raw, 'cron', CRON_LIMIT, true);
  }
  for (const key of ['task_id', 'parent_task_id', 'elicitation_id']) if (id(raw[key])) out[key] = raw[key];
  if (STATUSES.has(raw.task_status)) out.task_status = raw.task_status;
  if (ACTIONS.has(raw.action)) out.action = raw.action;
  // Oversized metadata is explicitly incomplete, never a silently truncated census.
  while (Buffer.byteLength(JSON.stringify({ ...baseHook, ...out })) > MAX_PROJECTED_BYTES) {
    const census = out.background_census?.items.length ? out.background_census : out.cron_census?.items.length ? out.cron_census : null;
    if (!census) throw new Error('Projected metadata bound');
    census.complete = false; census.items.pop();
  }
  if (!normalizeProjectedExtrasV2({ ...baseHook, ...out })) throw new Error('Invalid projected metadata');
  return out;
}
function validCensus(v, limit, cron) {
  if (!exactly(v, ['complete', 'count', 'items']) || typeof v.complete !== 'boolean' ||
      v.count !== null && integer(v.count) !== v.count || !dataArray(v.items, limit)) return false;
  const seen = new Set();
  for (const item of v.items) {
    if (!exactly(item, cron ? ['id', 'schedule', 'recurring'] : ['id', 'type', 'status']) || !id(item.id) || seen.has(item.id)) return false;
    seen.add(item.id);
    if (cron ? !schedule(item.schedule) || typeof item.recurring !== 'boolean' : !TASK_TYPES.has(item.type) || !STATUSES.has(item.status)) return false;
  }
  return !v.complete || v.count !== null && v.count <= limit && v.items.length === v.count;
}
function validTool(v, result) {
  if (!dataObject(v) || !Object.keys(v).length) return false;
  for (const [key, value] of Object.entries(v)) {
    if (!(result ? RESULT_KEYS : TARGET_KEYS).has(key)) return false;
    if (RESULT_IDS.includes(key) ? !id(value) : key === 'status' ? !STATUSES.has(value)
      : key === 'timed_out_after_ms' ? integer(value) !== value : key === 'answer_count' ? integer(value) !== value || value > 8 : typeof value !== 'boolean') return false;
  }
  return true;
}
function normalizeProjectedExtrasV2(hook) {
  if (!dataObject(hook)) return null;
  const out = {};
  for (const key of Object.keys(hook)) {
    if (BASE_KEYS.has(key)) {
      if (key === 'run_in_background' ? typeof hook[key] !== 'boolean' : typeof hook[key] !== 'string' || hook[key].length > 1000) return null;
      continue;
    }
    if (!PROJECTED_V2_KEYS.includes(key)) return null;
    const value = hook[key];
    if (key === 'metadata_version' ? value !== 2
      : key === 'display_message' ? !validCompletedMessage(value)
      : ['input_sha256', 'question_input_sha256', 'question_visible_sha256', 'task_input_sha256', 'tool_command_sha256', 'prompt_sha256'].includes(key) ? typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)
        : key === 'question_input_projection' ? value !== QUESTION_INPUT_PROJECTION
          : key === 'question_visible_projection' ? value !== VISIBLE_QUESTION_PROJECTION
          : key === 'task_input_projection' ? value !== TASK_INPUT_PROJECTION
          : key === 'cron_input_projection' ? value !== CRON_INPUT_PROJECTION
          : key === 'cron_input' ? !validCronInput(value)
          : key === 'notification_type' ? !NOTIFICATIONS.has(value)
          : key === 'is_interrupt' ? typeof value !== 'boolean'
            : key === 'background_census' ? !validCensus(value, BACKGROUND_LIMIT, false)
              : key === 'cron_census' ? !validCensus(value, CRON_LIMIT, true)
                : key === 'tool_result' ? !validTool(value, true)
                  : key === 'tool_target' ? !validTool(value, false)
                    : key === 'task_status' ? !STATUSES.has(value)
                      : key === 'action' ? !ACTIONS.has(value)
                        : key === 'prompt_source' ? !PROMPT_SOURCES.has(value)
                          : key === 'question_shape' ? !validQuestionShape(value) : !id(value)) return null;
    out[key] = structuredClone(value);
  }
  if (Object.keys(out).length && out.metadata_version !== 2) return null;
  if(hook.event==='MessageDisplay' ? !out.display_message || Object.keys(out).length!==2
    || ['agent_id','agent_type','parent_tool_use_id','tool_use_id','tool_name','reason','command_sha256','run_in_background','background_kind','tool_display_name'].some(k=>hook[k]!==undefined&&hook[k]!=='')
    || !UUID.test(hook.native_session_id||'') || !UUID.test(hook.prompt_id||'') || out.display_message.display_turn_id===hook.prompt_id || out.display_message.message_id===hook.prompt_id
    : Object.hasOwn(out,'display_message'))return null;
  if (Object.hasOwn(out, 'question_input_sha256') !== Object.hasOwn(out, 'question_input_projection')) return null;
  if(Object.hasOwn(out,'question_visible_sha256')!==Object.hasOwn(out,'question_visible_projection')
    ||Object.hasOwn(out,'question_visible_sha256')&&hook.tool_name!=='AskUserQuestion')return null;
  if (Object.hasOwn(out, 'task_input_sha256') !== Object.hasOwn(out, 'task_input_projection')) return null;
  if (Object.hasOwn(out, 'task_input_sha256') && !['Agent', 'Task'].includes(hook.tool_name)) return null;
  if(Object.hasOwn(out,'cron_input')!==Object.hasOwn(out,'cron_input_projection')
    ||Object.hasOwn(out,'cron_input')&&(hook.tool_name!=='CronCreate'||!Object.hasOwn(out,'input_sha256')))return null;
  return Buffer.byteLength(JSON.stringify(hook)) <= MAX_PROJECTED_BYTES ? out : null;
}
const validateProjectedHookV2 = hook => normalizeProjectedExtrasV2(hook) !== null;
const EXTRA_EVENTS_V2 = Object.freeze(['PermissionDenied', 'Elicitation', 'ElicitationResult', 'TeammateIdle', 'PreCompact', 'PostCompact', 'MessageDisplay']);
function buildV2HookInput(event) {
  const out = { metadata_version: '2' }, ref = p => '${' + p + '}';
  if(event==='MessageDisplay')return {...out,message_id:ref('message_id'),display_turn_id:ref('turn_id'),display_index:ref('index'),display_final:ref('final')};
  if (['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest', 'PermissionDenied'].includes(event)) {
    out.tool_input_json = ref('tool_input');
    for (const [key, native] of Object.entries({ task_id: 'task_id', task_id_camel: 'taskId', agent_id: 'agent_id', agent_id_camel: 'agentId', parent_task_id: 'parent_task_id', parent_task_id_camel: 'parentTaskId', status: 'status' })) out['target_' + key] = ref('tool_input.' + native);
  }
  if (event === 'PostToolUse') {
    for (const [key, native] of Object.entries({ id: 'id', task_id: 'task_id', task_id_camel: 'taskId', agent_id: 'agent_id', agent_id_camel: 'agentId', parent_task_id: 'parent_task_id', parent_task_id_camel: 'parentTaskId', status: 'status',
      background_task_id: 'backgroundTaskId', interrupted: 'interrupted', backgrounded_by_user: 'backgroundedByUser', backgrounded_by_turn_abort: 'backgroundedByTurnAbort', backgrounded_to_deliver_message: 'backgroundedToDeliverMessage', background_ends_with_final_response: 'backgroundEndsWithFinalResponse', timed_out_after_ms: 'timedOutAfterMs', answer_count: 'answers.length' })) out['result_' + key] = ref('tool_response.' + native);
  }
  if (event === 'Notification') out.notification_type = ref('notification_type');
  if (event === 'PostToolUseFailure') out.is_interrupt = ref('is_interrupt');
  if (event === 'UserPromptSubmit') { out.prompt_source = ref('source'); out.prompt_text = ref('prompt'); }
  if (['Stop', 'SubagentStop'].includes(event)) {
    for (const [prefix, native, limit, keys] of [['bg', 'background_tasks', BACKGROUND_LIMIT, ['id', 'type', 'status']], ['cron', 'session_crons', CRON_LIMIT, ['id', 'schedule', 'recurring']]]) {
      out[prefix + '_count'] = ref(native + '.length');
      for (let i = 0; i < limit; i++) for (const key of keys) out[`${prefix}_${i}_${key}`] = ref(`${native}.${i}.${key}`);
    }
  }
  if (['TaskCreated', 'TaskCompleted', 'TeammateIdle'].includes(event)) {
    out.task_id = ref('task_id'); out.parent_task_id = ref('parent_task_id'); out.task_status = ref('status');
  }
  if (['Elicitation', 'ElicitationResult'].includes(event)) { out.elicitation_id = ref('elicitation_id'); out.action = ref('action'); }
  return out;
}
function v2InputProperties(events) {
  const names = new Set(events.flatMap(event => Object.keys(buildV2HookInput(event))));
  return Object.fromEntries([...names].map(key => [key, key === 'metadata_version' ? { type: 'string', enum: ['2'] }
    : { type: 'string', maxLength: ['tool_input_json', 'prompt_text'].includes(key) ? MAX_RPC_BYTES : 200 }]));
}
module.exports = { PROJECTED_V2_KEYS, QUESTION_INPUT_PROJECTION, TASK_INPUT_PROJECTION, CRON_INPUT_PROJECTION, MAX_RPC_BYTES, MAX_PROJECTED_BYTES, BACKGROUND_LIMIT, CRON_LIMIT,
  canonicalInputSha256, taskInputSha256, VISIBLE_QUESTION_PROJECTION, visibleQuestionInputSha256, validCompletedMessage, projectExtrasV2, normalizeProjectedExtrasV2, validateProjectedHookV2, EXTRA_EVENTS_V2, buildV2HookInput, v2InputProperties };
