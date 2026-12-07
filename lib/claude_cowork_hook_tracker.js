'use strict';

// The hook SDK UUID identifies this source. It is not the hosted conversation
// UUID, and neither retained desktop history nor a guessed URL supplies authority.
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { isDeepStrictEqual, types } = require('node:util');
const lifecycleV2 = require('./claude_cowork_hook_lifecycle_v2');
const childrenV2 = require('./claude_cowork_hook_children_v2');
const oneShotCron = require('./claude_cowork_hook_one_shot_cron_v1');
const monitorWorkV1 = require('./claude_cowork_hook_monitor_work_v1');
const monitorStopCore = require('./claude_cowork_hook_monitor_stop_core');
const metadataV2 = require('./claude_cowork_hook_metadata_v2.cjs');
const commandFence = require('./claude_cowork_hook_command_cancel_fence');
const {copyCommandCancelScan,MAX_SCAN_BYTES} = require('./claude_cowork_hook_command_cancel_source');

const SOURCE = 'claude-cowork-cloud-hook-bridge';
const INITIALIZATION_COMMAND = "printf 'ORCHESTRA_COWORK_INITIALIZE_V1\\n'";
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const HASH = /^[a-f0-9]{64}$/;
const ID = /^[A-Za-z0-9_.:-]{1,200}$/;
const MAX_ROOTS = 100, MAX_ENROLLMENTS = 100, MAX_PROMPTS = 128, MAX_RECEIVERS = 16;
const MAX_FILE = 2 * 1024 * 1024, MAX_RECORDS = 20000;
const HOOK_KEYS = new Set(['event', 'native_session_id', 'prompt_id', 'agent_id', 'tool_use_id',
  'tool_name', 'parent_tool_use_id', 'agent_type', 'reason', 'command_sha256',
  'run_in_background', 'tool_display_name', 'background_kind']);
const EVENTS = new Set(['SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse',
  'PostToolUseFailure', 'Stop', 'StopFailure', 'SubagentStart', 'SubagentStop', 'PermissionRequest',
  'PermissionDenied', 'Notification', 'PreCompact', 'PostCompact', 'TaskCompleted', 'TeammateIdle',
  'Elicitation', 'ElicitationResult', 'TaskCreated', 'InstructionsLoaded', 'ConfigChange', 'WorktreeCreate',
  'WorktreeRemove', 'ToolDecision', 'Setup', 'MessageDisplay']);
const UNSUPPORTED = new Set(['StopFailure', 'SubagentStart', 'SubagentStop', 'PermissionRequest',
  'PermissionDenied', 'Elicitation', 'ElicitationResult', 'TaskCreated', 'TaskCompleted', 'PreCompact', 'PostCompact']);
const UNSUPPORTED_TOOLS = new Set(['Agent', 'Task', 'Monitor', 'AskUserQuestion', 'ExitPlanMode',
  'CronCreate', 'CronDelete', 'CronList']);
const REASONS = new Set(['clear', 'logout', 'prompt_input_exit', 'other', 'unknown', 'permission_prompt',
  'permission_request', 'idle_prompt', 'auth_success', 'elicitation_dialog', 'error', 'interrupted',
  'cancelled', 'canceled', 'stop_failure', 'session_end']);
const sha = value => createHash('sha256').update(value).digest('hex');
const INITIALIZATION_SHA256 = sha(INITIALIZATION_COMMAND);
const clone = value => structuredClone(value);
const plain = value => value && typeof value === 'object' && !Array.isArray(value)
  && !types.isProxy(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const exact = (value, keys) => plain(value) && Reflect.ownKeys(value).length === keys.length
  && keys.every(key => { const d = Object.getOwnPropertyDescriptor(value, key);
    return d && Object.hasOwn(d, 'value') && d.enumerable; });
const validId = value => value === undefined || value === '' || typeof value === 'string' && ID.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const fail = reason => { throw Error(reason); };
const rootPrompt = hook => hook?.event === 'UserPromptSubmit' && UUID.test(hook.native_session_id || '')
  && UUID.test(hook.prompt_id || '') && !hook.agent_id && !hook.parent_tool_use_id && !hook.agent_type
  && hook.run_in_background !== true && !hook.background_kind && hook.tool_display_name !== 'Monitor';

function normalizePolicy(value) {
  const completionFenceVersion = value?.completionFenceVersion;
  if (Object.hasOwn(value || {}, 'completionFenceVersion')) {
    if (completionFenceVersion !== 1 || value.mechanismPolicyVersion !== 2) fail('cowork_hook_completion_policy');
    value = Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'completionFenceVersion'));
  }
  const ttlKeys = ['workingTtlMs', 'receiverTtlMs', 'nativeTtlMs'];
  if ((!exact(value, ttlKeys) && !exact(value, [...ttlKeys, 'autoEnroll'])
      && !exact(value, [...ttlKeys, 'autoEnroll', 'closedChildStopIsDiagnostic'])
      && !exact(value, [...ttlKeys, 'autoEnroll', 'closedChildStopIsDiagnostic', 'mechanismPolicyVersion'])
      && !exact(value, [...ttlKeys, 'autoEnroll', 'closedChildStopIsDiagnostic', 'mechanismPolicyVersion', 'mechanismFeatures']))
    || !ttlKeys.every(key => positive(value[key]) && value[key] <= 24 * 60 * 60 * 1000)
    || Object.hasOwn(value, 'autoEnroll') && typeof value.autoEnroll !== 'boolean'
    || Object.hasOwn(value, 'closedChildStopIsDiagnostic') && typeof value.closedChildStopIsDiagnostic !== 'boolean'
    || Object.hasOwn(value, 'mechanismPolicyVersion') && value.mechanismPolicyVersion !== 2) fail('cowork_hook_options');
  // The pre-freeze six-field v2 policy was gates-only. Keep that meaning fixed;
  // future constructor defaults must never enable features during old replay.
  const features = value.mechanismPolicyVersion === 2
    ? normalizeMechanismFeatures(Object.hasOwn(value, 'mechanismFeatures') ? value.mechanismFeatures : ['gates']) : null;
  // Earlier captures intentionally retain the conservative behavior they served.
  // Only new constructors opt into the later closed-prompt terminal policy.
  return { ...value, ...(completionFenceVersion === 1 ? {completionFenceVersion:1} : {}), autoEnroll: value.autoEnroll === true,
    closedChildStopIsDiagnostic: value.closedChildStopIsDiagnostic === true,
    ...(features ? {mechanismFeatures:features} : {}) };
}

function normalizeMechanismFeatures(value) {
  if (!Array.isArray(value) || types.isProxy(value) || value.length < 1 || value.length > 10
    || Reflect.ownKeys(value).length !== value.length + 1) fail('cowork_hook_features');
  const seen = new Set();
  for (let i = 0; i < value.length; i++) {
    const d = Object.getOwnPropertyDescriptor(value, String(i));
    if (!d || !Object.hasOwn(d, 'value') || !d.enumerable
      || !['gates', 'children', 'background', 'cron', 'stable-gate-input', 'command-cancel-v1', 'fork-child-completion-v1', 'fork-background-v1', 'monitor-work-v1', 'monitor-stop-cache-v1', 'one-shot-cron-work-v1', 'hold-v2'].includes(d.value) || seen.has(d.value)) fail('cowork_hook_features');
    seen.add(d.value);
  }
  if (![['gates'],['gates','children'],['gates','stable-gate-input'],['gates','children','stable-gate-input'],['gates','stable-gate-input','command-cancel-v1'],
    ['gates','children','stable-gate-input','command-cancel-v1'],
    ['gates','children','stable-gate-input','fork-child-completion-v1'],
    ['gates','children','stable-gate-input','command-cancel-v1','fork-child-completion-v1'],
    ['gates','children','stable-gate-input','fork-child-completion-v1','fork-background-v1'],
    ['gates','children','stable-gate-input','command-cancel-v1','fork-child-completion-v1','fork-background-v1'],
    ['gates','children','stable-gate-input','fork-child-completion-v1','fork-background-v1','monitor-work-v1'],
    ['gates','children','stable-gate-input','command-cancel-v1','fork-child-completion-v1','fork-background-v1','monitor-work-v1'],
    ['gates','children','stable-gate-input','command-cancel-v1','fork-child-completion-v1','fork-background-v1','monitor-work-v1','monitor-stop-cache-v1'],
    ['gates','children','stable-gate-input','command-cancel-v1','fork-child-completion-v1','fork-background-v1','monitor-work-v1','monitor-stop-cache-v1','one-shot-cron-work-v1'],
    ['gates','children','stable-gate-input','command-cancel-v1','fork-child-completion-v1','fork-background-v1','monitor-work-v1','monitor-stop-cache-v1','one-shot-cron-work-v1','hold-v2']]
    .some(features => isDeepStrictEqual(features,value))) fail('cowork_hook_features_not_implemented');
  return [...value];
}

function isClaudeCoworkHookTracking(w) {
  return plain(w) && Reflect.ownKeys(w).every(key => { const d = Object.getOwnPropertyDescriptor(w, key);
    return typeof key === 'string' && d && Object.hasOwn(d, 'value') && d.enumerable; })
    && w.kind === 'ide_agent' && w.provider === 'claude_cowork'
    && w.source_kind === SOURCE && w.source === 'local' && w.surface === 'desktop'
    && w.execution_mode === 'cloud' && w.state_location === 'local'
    && UUID.test(w.session_id || '') && UUID.test(w.enrollment_id || '')
    && !w.host && !w.remote_host && !w.projects_root && !w.transcript_path && !w.audit_path && !w.session_dir
    && !w.workspace_path && (!w.working_folders || Array.isArray(w.working_folders) && w.working_folders.length === 0)
    && (!w.execution_kind || w.execution_kind === 'local');
}

function dataCopy(value, maxBytes = MAX_FILE, maxDepth = 16) {
  let count = 0;
  function check(v, depth) {
    if (++count > 500000 || depth > maxDepth) fail('cowork_hook_metadata_bound');
    if (v === null || typeof v === 'boolean') return;
    if (typeof v === 'number') { if (!Number.isFinite(v)) fail('cowork_hook_metadata_number'); return; }
    if (typeof v === 'string') { if (v.length > 1000) fail('cowork_hook_metadata_string'); return; }
    if (!Array.isArray(v) && !plain(v) || types.isProxy(v)) fail('cowork_hook_metadata_object');
    for (const key of Reflect.ownKeys(v)) {
      if (Array.isArray(v) && key === 'length') continue;
      const d = Object.getOwnPropertyDescriptor(v, key);
      if (typeof key !== 'string' || ['__proto__', 'prototype', 'constructor', 'command', 'prompt',
        'text', 'body', 'content', 'token', 'authorization'].includes(key.toLowerCase())
        || !d || !Object.hasOwn(d, 'value') || !d.enumerable) fail('cowork_hook_metadata_key');
      check(d.value, depth + 1);
    }
  }
  check(value, 0);
  if (Buffer.byteLength(JSON.stringify(value)) > maxBytes) fail('cowork_hook_metadata_bound');
  return clone(value);
}

function hasMonitorFeatures(value,key='mechanism_features'){
  if(!plain(value))return false;const d=Object.getOwnPropertyDescriptor(value,key),v=d&&Object.hasOwn(d,'value')?d.value:null;
  return Array.isArray(v)&&!types.isProxy(v)&&v.length<=9&&Array.from({length:v.length},(_,i)=>Object.getOwnPropertyDescriptor(v,String(i))).some(d=>d&&Object.hasOwn(d,'value')&&d.value==='monitor-stop-cache-v1');
}
function copyClaudeCoworkHookRecording(records) {
  if (!Array.isArray(records) || records.length < 1 || records.length > MAX_RECORDS) fail('cowork_hook_recording_bound');
  const first=Object.getOwnPropertyDescriptor(records,'0')?.value,state=plain(first)?Object.getOwnPropertyDescriptor(first,'state')?.value:null;
  return dataCopy(records,16 * MAX_FILE,hasMonitorFeatures(state)?24:16);
}

function normalizeHook(hook) {
  if (!plain(hook) || Reflect.ownKeys(hook).length > HOOK_KEYS.size) return null;
  const out = {};
  for (const key of Reflect.ownKeys(hook)) {
    const d = Object.getOwnPropertyDescriptor(hook, key);
    if (!HOOK_KEYS.has(key) || !d || !Object.hasOwn(d, 'value') || !d.enumerable
      || (key === 'run_in_background' ? typeof d.value !== 'boolean' : typeof d.value !== 'string')) return null;
    out[key] = d.value;
  }
  if (!EVENTS.has(out.event) || !UUID.test(out.native_session_id || '')
    || !['prompt_id', 'agent_id', 'tool_use_id', 'tool_name', 'parent_tool_use_id', 'agent_type'].every(k => validId(out[k]))
    || out.prompt_id && !UUID.test(out.prompt_id)
    || out.command_sha256 !== undefined && !HASH.test(out.command_sha256)
    || out.command_sha256 && (!['PreToolUse', 'PostToolUse'].includes(out.event) || out.tool_name !== 'Bash')
    || out.reason !== undefined && out.reason.length > 500
    || out.tool_display_name !== undefined && out.tool_display_name.length > 200
    || out.background_kind !== undefined && out.background_kind !== 'monitor') return null;
  if (out.reason) out.reason = REASONS.has(out.reason) ? out.reason : 'unrecognized';
  // Native Bash descriptions may contain arbitrary prose. Only the supported
  // structural Monitor marker crosses this metadata boundary.
  if (out.tool_display_name) out.tool_display_name = /^monitor$/i.test(out.tool_display_name) ? 'Monitor' : 'other';
  return Object.fromEntries([...HOOK_KEYS].filter(key => Object.hasOwn(out, key)).map(key => [key, out[key]]));
}

function normalizeHookForPolicy(hook, policy) {
  if(hook?.event==='MessageDisplay'&&policy.mechanismPolicyVersion!==2)return null;
  if (policy.mechanismPolicyVersion !== 2) return normalizeHook(hook);
  const extras = metadataV2.normalizeProjectedExtrasV2(hook);
  if (!extras) return null;
  const rest = Object.fromEntries(Reflect.ownKeys(hook).filter(k => !metadataV2.PROJECTED_V2_KEYS.includes(k)).map(k => {
    const d = Object.getOwnPropertyDescriptor(hook, k);
    return [k, d && Object.hasOwn(d, 'value') ? d.value : undefined];
  }));
  const out = normalizeHook(rest);
  return out ? {...out, ...extras} : null;
}

function initialCommandCancel() {
  return {anchor:null,anchor_pending:null,submit:null,pre:null,cursor_sequence:'0',invalidated:true,
    binding:null,baseline:null,last_read:null,read_sequence:0,reason:'native_submit_required'};
}
function invalidateCommandCancel(c,reason) { c.invalidated=true;c.baseline=null;c.last_read=null;c.reason=reason; }
function validateCommandCancel(c,root,maximum) {
  const seq=v=>typeof v==='string'&&/^\d{1,20}$/.test(v)&&BigInt(v)<=BigInt(maximum);
  if(!exact(c,Object.keys(initialCommandCancel()))||!seq(c.cursor_sequence)||typeof c.invalidated!=='boolean'
    ||!Number.isSafeInteger(c.read_sequence)||c.read_sequence<0||typeof c.reason!=='string'||c.reason.length>100) return false;
  for(const a of [c.anchor,c.anchor_pending])if(a!==null&&(!exact(a,['command_sha256','prompt_id','tool_use_id','pre_sequence','post_sequence'])
    ||!HASH.test(a.command_sha256)||!UUID.test(a.prompt_id)||!ID.test(a.tool_use_id)||!seq(a.pre_sequence)||!seq(a.post_sequence)
    ||BigInt(a.pre_sequence)<=0n||a.post_sequence!=='0'&&BigInt(a.post_sequence)<=BigInt(a.pre_sequence)))return false;
  if(c.submit!==null&&(!exact(c.submit,['session_id','prompt_id','source_epoch','sequence','at_ms'])||c.submit.session_id!==root.session_id
    ||!UUID.test(c.submit.prompt_id)||!HASH.test(c.submit.source_epoch)||!seq(c.submit.sequence)||!positive(c.submit.at_ms)))return false;
  if(c.pre!==null&&(!c.submit||!exact(c.pre,['session_id','prompt_id','source_epoch','sequence','at_ms','tool_name','tool_use_id','tool_command_sha256','run_in_background'])
    ||c.pre.session_id!==root.session_id||c.pre.prompt_id!==c.submit.prompt_id||c.pre.source_epoch!==c.submit.source_epoch
    ||c.pre.tool_name!=='Bash'||!ID.test(c.pre.tool_use_id)||!HASH.test(c.pre.tool_command_sha256)||c.pre.run_in_background!==false
    ||!seq(c.pre.sequence)||BigInt(c.pre.sequence)<=BigInt(c.submit.sequence)||!positive(c.pre.at_ms)))return false;
  if(c.binding!==null&&(!exact(c.binding,['session_id','conversation_id','cache_owner_sha256'])||c.binding.session_id!==root.session_id
    ||!UUID.test(c.binding.conversation_id)||!HASH.test(c.binding.cache_owner_sha256)))return false;
  try {if(c.baseline!==null){const p=commandFence.copyClaudeCoworkCommandProjection(c.baseline);
    if(!c.pre||!c.binding||p.conversation_id!==c.binding.conversation_id||p.cache_owner_sha256!==c.binding.cache_owner_sha256)return false;}
    if(c.last_read!==null&&!exact(c.last_read,['observation','record_projection_sha256']))return false;
    if(c.last_read!==null){if(!HASH.test(c.last_read.record_projection_sha256)||!c.baseline)return false;
      commandFence.copyClaudeCoworkCommandProjection({...c.baseline,observation:c.last_read.observation});}
    if(c.pre&&(BigInt(c.cursor_sequence)<BigInt(c.pre.sequence)||c.pre.at_ms<c.submit.at_ms))return false;

  }catch{return false;}
  return true;
}

function newState(version = 1, features = ['gates']) {
  return { version, installation_id: randomUUID(), next_sequence: 0, last_at: 0,
    clock_error: false, receivers: {}, enrollments: {}, roots: {},
    ...(version === 2 ? {mechanism_features:[...features]} : {}),
    ...(version===2&&features.includes('command-cancel-v1')?{command_nonce_v1:{seen:{},overflow:false}}:{}) };
}

// Hold policy v2 (owner decision 2026-11-07), selected by the 'hold-v2' mechanism feature so
// recordings captured under earlier feature lists replay with their original holds:
//   P1 a pending child holds the root Working with no hook-evidence TTL; only receiver loss
//      (the binding stops being readable) serves Unknown;
//   P2 root background work (owned Monitor work, or background shells a Stop's complete census
//      states) holds the stopped root for the 15 s stop settle, then Done.
const HOLD_POLICY = 'hold-v2', HOLD_STOP_SETTLE_MS = 15000;
// The Stop that closed a root turn while native background shells still ran (P2). It settles only
// while its prompt is the root's current one (snapshot), so a stale record is inert, not invalid.
function validBackgroundSettle(value, root, maximum) {
  return value === null || exact(value, ['prompt_id', 'sequence', 'at', 'count']) && UUID.test(value.prompt_id)
    && positive(value.sequence) && value.sequence <= maximum && positive(value.at) && positive(value.count) && value.count <= 64;
}
function shellOnlyCensus(hook) {
  const bg = hook.background_census, cron = hook.cron_census;
  return bg?.complete === true && bg.count > 0 && bg.count === bg.items.length && bg.count <= 64
    && bg.items.every(i => i.type === 'shell' && i.status === 'running')
    && (!cron || cron.complete === true && cron.count === 0 && !cron.items.length);
}

function validateState(value) {
  const state = dataCopy(value,MAX_FILE,hasMonitorFeatures(value)?24:16);
  if (!exact(state, ['version', 'installation_id', 'next_sequence', 'last_at', 'clock_error', 'receivers', 'enrollments', 'roots',
      ...(state.version === 2 && Object.hasOwn(state, 'mechanism_features') ? ['mechanism_features'] : []),
      ...(Object.hasOwn(state, 'completion_fence_version') ? ['completion_fence_version'] : []),
      ...(state.version===2&&Array.isArray(state.mechanism_features)&&state.mechanism_features.includes('command-cancel-v1')?['command_nonce_v1']:[])])
    || ![1, 2].includes(state.version) || !UUID.test(state.installation_id) || !Number.isSafeInteger(state.next_sequence)
    || state.next_sequence < 0 || !Number.isSafeInteger(state.last_at) || state.last_at < 0
    || typeof state.clock_error !== 'boolean' || !plain(state.receivers) || !plain(state.enrollments) || !plain(state.roots)
    || Object.keys(state.receivers).length > MAX_RECEIVERS || Object.keys(state.enrollments).length > MAX_ENROLLMENTS
    || Object.keys(state.roots).length > MAX_ROOTS) fail('cowork_hook_state_schema');
  if (Object.hasOwn(state, 'completion_fence_version') && (state.version !== 2 || state.completion_fence_version !== 1)) fail('cowork_hook_completion_state');
  if (state.version === 2) state.mechanism_features = normalizeMechanismFeatures(
    Object.hasOwn(state, 'mechanism_features') ? state.mechanism_features : ['gates']);
  const childrenEnabled = state.version === 2 && state.mechanism_features.includes('children');
  const stableGateInput = state.version === 2 && state.mechanism_features.includes('stable-gate-input');
  const forkChildCompletion = state.version === 2 && state.mechanism_features.includes('fork-child-completion-v1');
  const forkBackground = state.version === 2 && state.mechanism_features.includes('fork-background-v1');
  const monitorWork = state.version === 2 && state.mechanism_features.includes('monitor-work-v1');
  const cronWork = state.version === 2 && state.mechanism_features.includes('one-shot-cron-work-v1');
  const monitorStopCache = state.version === 2 && state.mechanism_features.includes('monitor-stop-cache-v1');
  const commandCancelEnabled = state.version === 2 && state.mechanism_features.includes('command-cancel-v1');
  const holdV2 = state.version === 2 && state.mechanism_features.includes('hold-v2');
  if(commandCancelEnabled){const n=state.command_nonce_v1;
    if(!exact(n,['seen','overflow'])||!plain(n.seen)||typeof n.overflow!=='boolean'||Object.keys(n.seen).length>100
      ||Object.entries(n.seen).some(([sid,hashes])=>!UUID.test(sid)||!Array.isArray(hashes)||hashes.length>32
        ||new Set(hashes).size!==hashes.length||hashes.some(h=>typeof h!=='string'||!HASH.test(h))))fail('cowork_hook_command_nonce_state');
  }
  for (const [id, r] of Object.entries(state.receivers)) {
    if (!UUID.test(id) || !exact(r, ['receiver_id', 'epoch', 'active', 'at', 'last_seq', 'seen'])
      || r.receiver_id !== id || !HASH.test(r.epoch) || typeof r.active !== 'boolean'
      || !Number.isSafeInteger(r.at) || !Number.isSafeInteger(r.last_seq) || r.last_seq < 0
      || !plain(r.seen) || Object.keys(r.seen).length > 256
      || Object.entries(r.seen).some(([seq, digest]) => !/^\d+$/.test(seq) || !HASH.test(digest))) fail('cowork_hook_receiver_schema');
  }
  for (const [id, e] of Object.entries(state.enrollments)) {
    const legacyKeys = ['enrollment_id', 'receiver_id', 'epoch', 'command_sha256', 'at', 'invalid', 'pair', 'session_id'];
    const auto = exact(e, [...legacyKeys, 'binding_kind']) && e.binding_kind === 'native_root_prompt';
    if (!UUID.test(id) || !exact(e, legacyKeys) && !auto
      || e.enrollment_id !== id || !UUID.test(e.receiver_id) || !HASH.test(e.epoch) || !HASH.test(e.command_sha256)
      || !Number.isSafeInteger(e.at) || typeof e.invalid !== 'boolean' || e.session_id && !UUID.test(e.session_id)) fail('cowork_hook_enrollment_schema');
    if (auto && (e.command_sha256 !== INITIALIZATION_SHA256 || !UUID.test(e.session_id) || e.pair !== null)) fail('cowork_hook_auto_binding_schema');
    if (e.pair !== null && (!exact(e.pair, ['session_id', 'tool_use_id', 'prompt_id', 'pre_sequence'])
      || !UUID.test(e.pair.session_id) || !ID.test(e.pair.tool_use_id) || !UUID.test(e.pair.prompt_id)
      || !positive(e.pair.pre_sequence))) fail('cowork_hook_pair_schema');
  }
  for (const [id, root] of Object.entries(state.roots)) {
    if (!UUID.test(id) || !exact(root, ['session_id', 'enrollment_id', 'receiver_id', 'source_epoch', 'state', 'prompt_id',
      'turn_sequence', 'sequence', 'terminal_id', 'terminal_at', 'at', 'error', 'unsupported', 'prompts',
      ...(state.version === 2 ? ['lifecycle_v2'] : []), ...(childrenEnabled ? ['children_v2'] : []), ...(commandCancelEnabled ? ['command_cancel_v1'] : []), ...(monitorWork ? ['monitor_work_v1'] : []), ...(cronWork ? ['one_shot_cron_v1'] : []), ...(holdV2 ? ['background_settle_v2'] : [])])
      || root.session_id !== id || !UUID.test(root.enrollment_id) || !state.enrollments[root.enrollment_id]
      || !UUID.test(root.receiver_id) || !HASH.test(root.source_epoch)
      || !(commandCancelEnabled ? ['unknown','working','needs_input','done','cancelled'] : state.version === 2 ? ['unknown', 'working', 'needs_input', 'done'] : ['unknown', 'working', 'done']).includes(root.state)
      || root.prompt_id && !UUID.test(root.prompt_id)
      || !Number.isSafeInteger(root.turn_sequence) || root.turn_sequence < 0 || !positive(root.sequence)
      || root.sequence > state.next_sequence || typeof root.terminal_id !== 'string' || root.terminal_id.length > 80
      || typeof root.terminal_at !== 'string' || !Number.isSafeInteger(root.at)
      || typeof root.error !== 'string' || root.error.length > 100 || typeof root.unsupported !== 'boolean'
      || !plain(root.prompts) || Object.keys(root.prompts).length > MAX_PROMPTS
      || state.version === 2 && !lifecycleV2.validate(root.lifecycle_v2, state.next_sequence,{stableGateInput})) fail('cowork_hook_root_schema');
    for (const [prompt, p] of Object.entries(root.prompts)) if (!UUID.test(prompt)
      || !exact(p, ['sequence', 'closed',...(forkBackground ? ['generation_closed'] : [])])
      || !positive(p.sequence) || typeof p.closed !== 'boolean'
      || forkBackground && typeof p.generation_closed !== 'boolean') fail('cowork_hook_prompt_schema');
    if (childrenEnabled && !childrenV2.validate(root.children_v2,root,state.next_sequence,{stableGateInput,forkChildCompletion,forkBackground,completionFence:state.completion_fence_version === 1})) fail('cowork_hook_children_state_schema');
    if(monitorStopCache)monitorStopCore.migrateLegacy(root);
    if(cronWork&&!oneShotCron.validate(root.one_shot_cron_v1,root,state.next_sequence))fail('cowork_hook_one_shot_cron_state_schema');
    if(holdV2&&!validBackgroundSettle(root.background_settle_v2,root,state.next_sequence))fail('cowork_hook_background_settle_state_schema');
    if (monitorWork && !monitorWorkV1.validate(root.monitor_work_v1,root,state.next_sequence,{monitorStopCache})) fail('cowork_hook_monitor_work_state_schema');
    if (commandCancelEnabled && (!validateCommandCancel(root.command_cancel_v1,root,state.next_sequence)
      ||[root.command_cancel_v1.anchor,root.command_cancel_v1.anchor_pending].some(a=>a&&!state.command_nonce_v1.seen[id]?.includes(a.command_sha256)))) fail('cowork_hook_command_cancel_state');
    const gateCount = state.version === 2 ? childrenEnabled ? childrenV2.pendingGates(root).length : Object.keys(root.lifecycle_v2.gates).length : 0;
    if (state.version === 2 && (Object.values(root.lifecycle_v2.calls).some(c => !root.prompts[c.prompt_id])
      || root.state === 'needs_input' && !gateCount
      || ['working', 'done'].includes(root.state) && gateCount)) fail('cowork_hook_gate_state_schema');
  }
  return state;
}

function engine(state, policy) {
  const completionFence = policy.completionFenceVersion === 1;
  if (completionFence !== (state.completion_fence_version === 1)) fail('cowork_hook_completion_policy_state');
  const version = policy.mechanismPolicyVersion === 2 ? 2 : 1;
  if (state.version !== version) fail('cowork_hook_policy_state_version');
  if (version === 2 && !isDeepStrictEqual(state.mechanism_features, policy.mechanismFeatures)) fail('cowork_hook_policy_state_features');
  const gatesEnabled = version === 2 && policy.mechanismFeatures.includes('gates');
  const childrenEnabled = version === 2 && policy.mechanismFeatures.includes('children');
  const stableGateInput = version === 2 && policy.mechanismFeatures.includes('stable-gate-input');
  const forkChildCompletion = version === 2 && policy.mechanismFeatures.includes('fork-child-completion-v1');
  const forkBackground = version === 2 && policy.mechanismFeatures.includes('fork-background-v1');
  const monitorWork = version === 2 && policy.mechanismFeatures.includes('monitor-work-v1');
  const cronWork = version === 2 && policy.mechanismFeatures.includes('one-shot-cron-work-v1');
  const monitorStopCache = version === 2 && policy.mechanismFeatures.includes('monitor-stop-cache-v1');
  const commandCancelEnabled = version === 2 && policy.mechanismFeatures.includes('command-cancel-v1');
  const holdV2 = version === 2 && policy.mechanismFeatures.includes(HOLD_POLICY);
  function clock(at) {
    if (!positive(at) || at < state.last_at) { state.clock_error = true; return false; }
    state.last_at = at; return !state.clock_error;
  }
  const health = (r, at) => r && r.active && at >= r.at && at - r.at < policy.receiverTtlMs;
  function withdraw(receiver, reason) {
    for (const root of Object.values(state.roots)) if (!receiver || root.receiver_id === receiver) {
      root.state = 'unknown'; root.error = reason;
      if (forkBackground && childrenV2.pendingCount(root) || monitorWork && monitorWorkV1.pendingCount(root) || cronWork&&oneShotCron.pendingCount(root)) root.unsupported=true;
      if(monitorStopCache)monitorStopCore.invalidate(root,reason);
      if(commandCancelEnabled){invalidateCommandCancel(root.command_cancel_v1,reason);root.command_cancel_v1.anchor_pending=null;}
    }
  }
  function snapshot(input, at, contentOnly = false) {
    const id = typeof input === 'string' ? input : input?.session_id;
    const root = UUID.test(id || '') ? state.roots[id] : null;
    const out = { session_id: UUID.test(id || '') ? id : '', source_kind: SOURCE,
      ...(completionFence ? {completion_fence_version:1} : {}),
      scope: forkBackground ? 'observed_sdk_work_set' : 'latest_observed_foreground_turn',
      ...(forkBackground ? {currentness_claim:false} : {}), source_available: false, lifecycle_available: false,
      native_state: 'unknown', source_error: 'sdk_not_enrolled',
      ...(stableGateInput ? {mechanism_features:[...policy.mechanismFeatures]} : {}) };
    if (typeof input !== 'string' && !isClaudeCoworkHookTracking(input)) return { ...out, source_error: 'invalid_hook_watch_binding' };
    if (!root) return out;
    Object.assign(out, { enrollment_id: root.enrollment_id, receiver_id: root.receiver_id,
      source_epoch: root.source_epoch, native_turn_id: root.prompt_id,
      native_turn_sequence: String(root.turn_sequence), native_sequence: String(root.sequence),
      native_terminal_event_id: root.terminal_id, native_terminal_at: root.terminal_at,
      updated_at: new Date(root.at).toISOString(), source_observed_at: new Date(at).toISOString(),
      last_native_at_ms: root.at, native_state: 'unknown' });
    if (gatesEnabled) Object.assign(out, lifecycleV2.snapshot(root));
    if (typeof input !== 'string' && input.enrollment_id !== root.enrollment_id)
      return { ...out, source_error: 'enrollment_binding_mismatch' };
    const r = state.receivers[root.receiver_id];
    // P1 (hold-v2): hook silence while a child is pending is the child working, not source loss.
    const childHold = holdV2 && childrenEnabled && !root.unsupported && ['working', 'needs_input'].includes(root.state)
      && childrenV2.pendingCount(root) > 0;
    // P2 (hold-v2): a stopped root whose only outstanding work is background work settles 15 s.
    const prompt = root.prompts[root.prompt_id];
    const monitorSettle = holdV2 && monitorWork && !root.unsupported && root.state === 'working'
      && prompt?.generation_closed === true && !prompt.closed && monitorWorkV1.pendingCount(root) > 0
      && !(childrenEnabled && childrenV2.pendingCount(root)) && !Object.keys(root.lifecycle_v2.gates).length
      && !Object.values(root.lifecycle_v2.calls).some(c => !c.closed);
    const shellSettle = holdV2 && !root.unsupported && root.state === 'done' && !!root.background_settle_v2
      && root.background_settle_v2.prompt_id === root.prompt_id
      && root.terminal_id === 'cowork-hook-event-' + root.background_settle_v2.sequence;
    const settleAt = monitorSettle ? root.at : shellSettle ? root.background_settle_v2.at : 0;
    const settled = !!settleAt && at - settleAt >= HOLD_STOP_SETTLE_MS;
    let error = state.enrollments[root.enrollment_id]?.invalid ? 'enrollment_invalidated'
      : state.clock_error ? 'observer_clock_regressed'
      : !health(r, at) ? 'receiver_unavailable'
        : r.epoch !== root.source_epoch ? 'receiver_epoch_changed'
          : at < root.at || !childHold && at - root.at >= policy.nativeTtlMs ? 'native_source_expired'
            : root.state === 'working' && !childHold && !(monitorSettle && settled) && at - root.at >= policy.workingTtlMs ? 'working_evidence_expired'
              : root.error;
    if (!error && (!root.prompt_id || !(commandCancelEnabled ? ['working','needs_input','done','cancelled'] : gatesEnabled ? ['working', 'needs_input', 'done'] : ['working', 'done']).includes(root.state))) error = 'native_prompt_not_observed';
    if(!error&&cronWork&&!oneShotCron.isFresh(root,at,policy))error='one_shot_cron_evidence_expired';
    if (!error && monitorWork && !(monitorSettle && settled) && !monitorWorkV1.isFresh(root,at,policy)) error='monitor_work_evidence_expired';
    if(!contentOnly&&monitorStopCache&&['receiver_unavailable','receiver_epoch_changed','native_source_expired','working_evidence_expired','observer_clock_regressed','enrollment_invalidated','monitor_work_evidence_expired'].includes(error))invalidateMonitorSource(root,error,at);
    if(!contentOnly&&commandCancelEnabled&&error)invalidateCommandCancel(root.command_cancel_v1,error);
    const current = !error;
    const served = !current ? 'unknown' : monitorSettle && settled ? 'done' : shellSettle && !settled ? 'working' : root.state;
    if (current && monitorSettle && settled) Object.assign(out, { native_terminal_event_id: 'cowork-hook-event-' + root.sequence,
      native_terminal_at: new Date(root.at).toISOString() });
    return { ...out, ...(childrenEnabled ? childrenV2.snapshot(root,current,policy.mechanismFeatures) : {}),
      ...(monitorWork ? monitorWorkV1.snapshot(root,current,at,policy) : {}), ...(cronWork?oneShotCron.snapshot(root,current,at,policy):{}), source_available: health(r, at) && !state.clock_error,
      lifecycle_available: current, native_state: served, source_error: error || '',
      ...(commandCancelEnabled ? {cancellation_scope:commandFence.SCOPE,currentness_claim:false,
        ...(root.state==='cancelled'?{scope:commandFence.SCOPE}:{})} : {}),
      lease_expires_at_ms: Math.min(r?.at + policy.receiverTtlMs || at,
        childHold ? Infinity : root.at + policy.nativeTtlMs,
        root.state === 'working' && !childHold && !(monitorSettle && settled) ? root.at + policy.workingTtlMs : Infinity,
        monitorWork && !(monitorSettle && settled) ? monitorWorkV1.leaseExpires(root,policy) : Infinity, cronWork?oneShotCron.leaseExpires(root,policy):Infinity) };
  }
  function row(root, at) {
    const value = snapshot(root.session_id, at);
    return { kind: 'ide_agent', provider: 'claude_cowork', source: 'local', surface: 'desktop',
      execution_mode: 'cloud', state_location: 'local', source_kind: SOURCE, session_id: root.session_id,
      enrollment_id: root.enrollment_id, title: '', last_user_preview: '', model: '',
      generating: value.native_state === 'working', completion_hint: value.native_state === 'done',
      needs_input: gatesEnabled && value.native_state === 'needs_input', mtime_ms: root.at, ...value };
  }
  function reduceBase(operation, input, at, allocation = {}) {
    const clockOk = clock(at);
    if (operation === 'snapshot') return snapshot(input, at);
    if (operation === 'discover') return Object.values(state.roots).sort((a, b) => b.at - a.at).map(r => row(r, at));
    if (operation === 'bind') {
      if (!exact(input, ['session_id', 'enrollment_id']) || !UUID.test(input.session_id) || !UUID.test(input.enrollment_id)) return null;
      const r = state.roots[input.session_id];
      return r && r.enrollment_id === input.enrollment_id ? row(r, at) : null;
    }
    if (!clockOk) return { ok: false, error: 'observer_clock_regressed' };
    if(monitorStopCache&&operation==='monitor_stop_requests')return monitorRequests(at);
    if(monitorStopCache&&operation==='monitor_stop_read')return monitorRead(input,at);
    if(commandCancelEnabled&&operation==='command_cancel_requests')return cancelRequests(at);
    if(commandCancelEnabled&&operation==='command_cancel_read')return cancelRead(input,at);
    if (operation === 'receiver') {
      if (!exact(input, ['receiver_id', 'action']) || !UUID.test(input.receiver_id)
        || !['hello', 'heartbeat', 'close'].includes(input.action)) return { ok: false, error: 'invalid_receiver' };
      const r = state.receivers[input.receiver_id];
      if (input.action === 'hello') {
        if (r) return { ok: false, error: 'receiver_id_reused' };
        if (!HASH.test(allocation.epoch || '')) return { ok: false, error: 'invalid_receiver_epoch' };
        for (const old of Object.values(state.receivers)) old.active = false;
        withdraw(null, 'receiver_epoch_changed');
        state.receivers[input.receiver_id] = { receiver_id: input.receiver_id, epoch: allocation.epoch,
          active: true, at, last_seq: 0, seen: {} };
        while (Object.keys(state.receivers).length > MAX_RECEIVERS) delete state.receivers[Object.keys(state.receivers)[0]];
        return { ok: true, receiver_id: input.receiver_id, source_epoch: allocation.epoch };
      }
      if (!r || !r.active) return { ok: false, error: 'receiver_not_connected' };
      if (input.action === 'close') { r.active = false; withdraw(input.receiver_id, 'receiver_closed'); return { ok: true }; }
      // A heartbeat after loss does not renew the source. A new process must hello
      // with a new identity; its next native Submit can reuse the enrolled SDK.
      if (!health(r, at)) { r.active = false; withdraw(input.receiver_id, 'receiver_expired'); return { ok: false, error: 'receiver_expired' }; }
      r.at = at; return { ok: true };
    }
    const r = state.receivers[input?.receiver_id];
    if (!r || !health(r, at)) return { ok: false, error: 'receiver_not_connected' };
    if (operation === 'enroll') {
      if (!exact(input, ['receiver_id']) || !UUID.test(allocation.enrollment_id || '') || !HASH.test(allocation.command_sha256 || '')
        || state.enrollments[allocation.enrollment_id]) return { ok: false, error: 'invalid_enrollment' };
      for (const [id, ticket] of Object.entries(state.enrollments)) if (!ticket.session_id
        && (ticket.invalid || at - ticket.at >= policy.nativeTtlMs)) delete state.enrollments[id];
      if (Object.keys(state.enrollments).length >= MAX_ENROLLMENTS) return { ok: false, error: 'enrollment_capacity' };
      state.enrollments[allocation.enrollment_id] = { ...allocation, receiver_id: input.receiver_id,
        epoch: r.epoch, at, invalid: false, pair: null, session_id: '' };
      return { ok: true, ...allocation };
    }
    if (operation !== 'event' || !exact(input, ['receiver_id', 'seq', 'hook']) || !positive(input.seq)) return { ok: false, error: 'invalid_event' };
    const hook = normalizeHookForPolicy(input.hook, policy);
    if (!hook) return { ok: false, error: 'invalid_hook_metadata' };
    const digest = sha(JSON.stringify(hook));
    if (input.seq <= r.last_seq) {
      if (r.seen[input.seq] === digest) return { ok: true, duplicate: true };
      r.active = false; withdraw(input.receiver_id, 'receiver_sequence_conflict');
      return { ok: false, error: 'receiver_sequence_conflict' };
    }
    if (input.seq !== r.last_seq + 1) {
      r.active = false; withdraw(input.receiver_id, 'receiver_sequence_gap');
      return { ok: false, error: 'receiver_sequence_gap' };
    }
    if (state.next_sequence >= Number.MAX_SAFE_INTEGER) return { ok: false, error: 'source_sequence_exhausted' };
    r.last_seq = input.seq; r.seen[input.seq] = digest;
    while (Object.keys(r.seen).length > 256) delete r.seen[Object.keys(r.seen)[0]];
    const sequence = ++state.next_sequence, sid = hook.native_session_id;
    let root = state.roots[sid];
    const child = !!(hook.agent_id || hook.parent_tool_use_id || hook.agent_type);
    const tickets = hook.command_sha256 ? Object.values(state.enrollments)
      .filter(e => !e.binding_kind && e.command_sha256 === hook.command_sha256) : [];
    const currentTicket = tickets.length === 1 && !tickets[0].invalid
      && tickets[0].receiver_id === input.receiver_id && tickets[0].epoch === r.epoch
      && at >= tickets[0].at && at - tickets[0].at < policy.nativeTtlMs;
    // Unique owned probe markers can corroborate an outer/native SDK relation
    // after automatic binding. They remain diagnostics, never binding authority.
    const diagnosticCommand = policy.autoEnroll && (hook.command_sha256 === INITIALIZATION_SHA256
      || state.enrollments[root?.enrollment_id]?.binding_kind === 'native_root_prompt' && !currentTicket);
    if (hook.command_sha256 && !diagnosticCommand) {
      const ticket = tickets.length === 1 ? tickets[0] : null;
      const bad = reason => { if (ticket) ticket.invalid = true;
        if (ticket?.session_id && state.roots[ticket.session_id]) {
          state.roots[ticket.session_id].state = 'unknown'; state.roots[ticket.session_id].error = reason;
        }
        return { ok: false, error: reason };
      };
      if (!ticket || ticket.invalid || ticket.receiver_id !== input.receiver_id || ticket.epoch !== r.epoch
        || at - ticket.at >= policy.nativeTtlMs || child || !ID.test(hook.tool_use_id || '') || !UUID.test(hook.prompt_id || '')) return bad('enrollment_not_current');
      const pair = { session_id: sid, tool_use_id: hook.tool_use_id, prompt_id: hook.prompt_id };
      if (ticket.pair && !isDeepStrictEqual(pair, { session_id: ticket.pair.session_id,
        tool_use_id: ticket.pair.tool_use_id, prompt_id: ticket.pair.prompt_id })) return bad('enrollment_identity_conflict');
      if (hook.event === 'PreToolUse') {
        if (!ticket.pair) ticket.pair = { ...pair, pre_sequence: sequence };
        return { ok: true, enrollment_pending: !ticket.session_id };
      }
      if (!ticket.pair || ticket.pair.pre_sequence >= sequence) return bad('enrollment_pre_missing');
      if (root && root.enrollment_id !== ticket.enrollment_id) return bad('sdk_already_enrolled');
      if (!root) {
        if (Object.keys(state.roots).length >= MAX_ROOTS) return bad('root_capacity');
        root = state.roots[sid] = { session_id: sid, enrollment_id: ticket.enrollment_id,
          receiver_id: input.receiver_id, source_epoch: r.epoch, state: 'unknown', prompt_id: '',
          turn_sequence: 0, sequence, terminal_id: '', terminal_at: '', at,
          error: 'native_prompt_not_observed', unsupported: false, prompts: {},
          ...(version === 2 ? {lifecycle_v2:lifecycleV2.initial()} : {}),
          ...(childrenEnabled ? {children_v2:childrenV2.initial()} : {}),
          ...(monitorWork ? {monitor_work_v1:monitorWorkV1.initial({monitorStopCache})} : {}),
          ...(cronWork?{one_shot_cron_v1:oneShotCron.initial()}:{}),
          ...(holdV2?{background_settle_v2:null}:{}),
          ...(commandCancelEnabled ? {command_cancel_v1:initialCommandCancel()} : {}) };
        ticket.session_id = sid;
      }
      return { ok: true, enrolled: true, session_id: sid, enrollment_id: root.enrollment_id, snapshot: snapshot(sid, at) };
    }
    if (!root && policy.autoEnroll && rootPrompt(hook)) {
      if (!UUID.test(allocation.auto_enrollment_id || '') || state.enrollments[allocation.auto_enrollment_id])
        return { ok: false, error: 'invalid_auto_enrollment' };
      for (const [id, ticket] of Object.entries(state.enrollments)) if (!ticket.session_id
        && (ticket.invalid || at - ticket.at >= policy.nativeTtlMs)) delete state.enrollments[id];
      if (Object.keys(state.enrollments).length >= MAX_ENROLLMENTS) return { ok: false, error: 'enrollment_capacity' };
      if (Object.keys(state.roots).length >= MAX_ROOTS) return { ok: false, error: 'root_capacity' };
      const enrollment_id = allocation.auto_enrollment_id;
      // This digest describes the fixed initialization instruction only. Native
      // Submit supplies SDK authority; it does not prove that command executed.
      state.enrollments[enrollment_id] = { enrollment_id, receiver_id: input.receiver_id,
        epoch: r.epoch, command_sha256: INITIALIZATION_SHA256, at, invalid: false,
        pair: null, session_id: sid, binding_kind: 'native_root_prompt' };
      root = state.roots[sid] = { session_id: sid, enrollment_id,
        receiver_id: input.receiver_id, source_epoch: r.epoch, state: 'unknown', prompt_id: '',
        turn_sequence: 0, sequence, terminal_id: '', terminal_at: '', at,
        error: 'native_prompt_not_observed', unsupported: false, prompts: {},
        ...(version === 2 ? {lifecycle_v2:lifecycleV2.initial()} : {}),
        ...(childrenEnabled ? {children_v2:childrenV2.initial()} : {}),
          ...(monitorWork ? {monitor_work_v1:monitorWorkV1.initial({monitorStopCache})} : {}),
          ...(cronWork?{one_shot_cron_v1:oneShotCron.initial()}:{}),
          ...(holdV2?{background_settle_v2:null}:{}),
          ...(commandCancelEnabled ? {command_cancel_v1:initialCommandCancel()} : {}) };
    }
    if (!root) return { ok: true, ignored: 'sdk_not_enrolled' };
    if (state.enrollments[root.enrollment_id]?.invalid)
      return { ok: true, ignored: 'enrollment_invalidated', snapshot: snapshot(sid, at, hook.event==='MessageDisplay') };
    if (policy.closedChildStopIsDiagnostic && hook.event === 'SubagentStop'
      && root.prompts[hook.prompt_id]?.closed === true) {
      // Live ordinary turns emit delayed child terminals without a preceding
      // native Agent/background episode. A terminal for a closed prompt is not
      // evidence of ongoing work, and cannot invalidate a later foreground turn.
      // Existing unsupported evidence remains sticky; nothing is cleared here.
      return { ok: true, ignored: 'closed_prompt_subagent_stop', snapshot: snapshot(sid, at) };
    }
    if (forkBackground && hook.event === 'Stop' && !child && hook.prompt_id !== root.prompt_id
      && root.prompts[hook.prompt_id]?.generation_closed)
      return {ok:true,ignored:'older_generation_stop',snapshot:snapshot(sid,at)};
    // SessionEnd was followed by native Submit under the same SDK in live proof.
    if (hook.event === 'SessionEnd') return { ok: true, ignored: 'session_end_not_terminal', snapshot: snapshot(sid, at) };
    if (root.receiver_id !== input.receiver_id || root.source_epoch !== r.epoch) {
      if (hook.event !== 'UserPromptSubmit' || child || !hook.prompt_id || root.prompts[hook.prompt_id])
        return { ok: true, ignored: 'fresh_root_prompt_required', snapshot: snapshot(sid, at, hook.event==='MessageDisplay') };
    }
    if(hook.event==='MessageDisplay'){
      const observed=snapshot(sid,at,true);
      if(child||hook.prompt_id!==root.prompt_id||!root.prompts[hook.prompt_id]||root.prompts[hook.prompt_id].closed
        ||!observed.source_available||!observed.lifecycle_available)
        return{ok:true,ignored:'completed_message_not_current',snapshot:observed};
      return{ok:true,ignored:'completed_message_observed',content_only:true,snapshot:observed};
    }
    if(cronWork){const result=oneShotCron.reduce(root,hook,sequence,at,{stableGateInput,policy});if(result)return {ok:true,...result,snapshot:snapshot(sid,at)};}
    if (monitorWork) {
      const result=monitorWorkV1.reduce(root,hook,sequence,at,{stableGateInput,monitorStopCache});
      if (result) return {ok:true,...result,snapshot:snapshot(sid,at)};
    }
    if (version === 2 && hook.event === 'Stop' && !child && hook.prompt_id === root.prompt_id
      && root.prompts[hook.prompt_id] && !root.prompts[hook.prompt_id].closed
      && (hook.background_census?.count > 0 || hook.background_census?.items.length > 0
        || hook.cron_census?.count > 0 || hook.cron_census?.items.length > 0)
      && !(forkBackground && childrenV2.ownedForkCensus(root,hook))
      && !(holdV2 && shellOnlyCensus(hook) && !(childrenEnabled && childrenV2.pendingCount(root)))) {
      Object.assign(root,{unsupported:true,state:'unknown',error:'unsupported_outstanding_work_census',sequence,at});
      return {ok:true,held:true,snapshot:snapshot(sid,at)};
    }
    if (forkBackground && !child && hook.event === 'PreToolUse' && hook.prompt_id === root.prompt_id
      && root.prompts[hook.prompt_id] && !root.prompts[hook.prompt_id].closed) root.prompts[hook.prompt_id].generation_closed=false;
    if (childrenEnabled) {
      const result=childrenV2.reduce(root,hook,sequence,at,{stableGateInput,forkChildCompletion,forkBackground,completionFence});
      if (result) return {ok:true,...result,snapshot:snapshot(sid,at)};
    }
    // hold-v2 admits a root background Bash as an ordinary call; the Stop's census then states it.
    const rootBackgroundShell = holdV2 && !child && hook.run_in_background === true && hook.tool_name === 'Bash'
      && !hook.background_kind && hook.tool_display_name !== 'Monitor'
      && ['PreToolUse', 'PostToolUse', 'PostToolUseFailure'].includes(hook.event);
    if (child || hook.run_in_background === true && !rootBackgroundShell || hook.background_kind === 'monitor' || hook.tool_display_name === 'Monitor'
      || UNSUPPORTED.has(hook.event) && !(gatesEnabled && hook.event === 'PermissionRequest')
      || hook.event === 'PreToolUse' && UNSUPPORTED_TOOLS.has(hook.tool_name)
        && !(gatesEnabled && hook.tool_name === 'AskUserQuestion')
      || hook.event === 'Notification' && ['permission_request', 'permission_prompt', 'elicitation_dialog'].includes(hook.reason)
        && !(gatesEnabled && Object.keys(root.lifecycle_v2.gates).length)) {
      root.unsupported = true; root.state = 'unknown'; root.error = 'unsupported_native_activity';
      root.sequence = sequence; root.at = at;
      return { ok: true, held: true, snapshot: snapshot(sid, at) };
    }
    if (gatesEnabled) {
      const result = lifecycleV2.reduce(root, hook, sequence, at,{stableGateInput});
      if (result) {
        if (childrenEnabled && !root.unsupported) childrenV2.reconcile(root,sequence,at);
        return {ok:true, ...result, snapshot:snapshot(sid, at)};
      }
    }
    if (hook.event === 'UserPromptSubmit') {
      if (!hook.prompt_id) return { ok: true, ignored: 'prompt_identity_missing', snapshot: snapshot(sid, at) };
      if (root.prompts[hook.prompt_id]) return { ok: true, ignored: 'prompt_already_observed', snapshot: snapshot(sid, at) };
      if (Object.keys(root.prompts).length >= MAX_PROMPTS) {
        root.state = 'unknown'; root.error = 'prompt_history_capacity'; root.sequence = sequence;
        return { ok: false, error: 'prompt_history_capacity', snapshot: snapshot(sid, at) };
      }
      if (forkBackground) childrenV2.retireCompletedPrompts(root);
      const overlap = Object.values(root.prompts).some(p => !p.closed && !(forkBackground && p.generation_closed))
        || forkBackground && (Object.values(root.lifecycle_v2.calls).some(c => !c.closed) || Object.keys(root.lifecycle_v2.gates).length > 0);
      if (gatesEnabled && !overlap) root.lifecycle_v2 = lifecycleV2.initial();
      if (childrenEnabled) root.children_v2.pending_stop=null;
      if (holdV2) root.background_settle_v2=null;
      // Only the selected background-fork policy carries an explicitly closed
      // generation's owned work. A Submit itself never proves old work ended;
      // unsupported activity and unclosed generation overlaps stay uncertain.
      const unsupported = root.unsupported || overlap;
      Object.assign(root, { receiver_id: input.receiver_id, source_epoch: r.epoch,
        state: unsupported ? 'unknown' : 'working', prompt_id: hook.prompt_id,
        turn_sequence: sequence, sequence, terminal_id: '', terminal_at: '', at,
        error: overlap ? 'overlapping_native_prompts' : unsupported ? 'unsupported_native_activity' : '', unsupported });
      root.prompts[hook.prompt_id] = { sequence, closed: false, ...(forkBackground ? {generation_closed:false} : {}) };
      if (forkBackground && !unsupported) childrenV2.reconcile(root,sequence,at);
      return { ok: true, snapshot: snapshot(sid, at) };
    }
    if (hook.event === 'Stop') {
      const seen = root.prompts[hook.prompt_id];
      if (!seen || seen.closed) return { ok: true, ignored: 'stop_without_open_prompt', snapshot: snapshot(sid, at) };
      if (gatesEnabled && hook.prompt_id === root.prompt_id && Object.keys(root.lifecycle_v2.gates).length
        && !['interrupted', 'cancelled', 'canceled', 'error', 'stop_failure'].includes(hook.reason)) {
        root.sequence = sequence; root.at = at;
        return {ok:true, ignored:'stop_with_pending_gate', snapshot:snapshot(sid, at)};
      }
      if (completionFence && hook.prompt_id === root.prompt_id
        && !['interrupted', 'cancelled', 'canceled', 'error', 'stop_failure'].includes(hook.reason)) {
        // Stop cannot retire a native invocation whose matching Post is missing.
        // Scoped child/Monitor/cron handlers above retain their own boundaries.
        if (Object.values(root.lifecycle_v2.calls).some(call => !call.closed)) {
          root.sequence = sequence; root.at = at;
          return {ok:true, ignored:'stop_with_open_tool', snapshot:snapshot(sid, at)};
        }
        const censuses = [hook.background_census, hook.cron_census];
        const shells = holdV2 && shellOnlyCensus(hook);
        if (censuses.some(c => c && !c.complete)
          || forkBackground && censuses.some(c => !c || !c.complete || (c.count !== 0 || c.items.length) && !(shells && c === hook.background_census))) {
          Object.assign(root, {unsupported:true, state:'unknown', error:'completion_census_unproved', sequence, at});
          return {ok:true, held:true, snapshot:snapshot(sid, at)};
        }
      }
      seen.closed = true;
      if (forkBackground) seen.generation_closed=true;
      if (hook.prompt_id !== root.prompt_id) return { ok: true, ignored: 'older_prompt_stop', snapshot: snapshot(sid, at) };
      if (['interrupted', 'cancelled', 'canceled', 'error', 'stop_failure'].includes(hook.reason)) {
        root.unsupported = true; root.error = 'native_stop_not_completion';
      }
      Object.assign(root, { state: root.unsupported ? 'unknown' : 'done', sequence, at,
        terminal_id: 'cowork-hook-event-' + sequence, terminal_at: new Date(at).toISOString(),
        error: root.unsupported ? root.error || 'unsupported_native_activity' : '' });
      if (holdV2) root.background_settle_v2 = !root.unsupported && shellOnlyCensus(hook)
        ? {prompt_id:hook.prompt_id, sequence, at, count:hook.background_census.count} : null;
      return { ok: true, snapshot: snapshot(sid, at) };
    }
    // Tool/SessionStart receipts are useful diagnostics, not proof that a pending
    // foreground episode started or finished. They do not renew lifecycle leases.
    return { ok: true, ignored: 'non_lifecycle_hook', snapshot: snapshot(sid, at) };
  }
  // F9 retains only already-qualified identity across a closed, empty idle
  // interval. Activity and terminal candidates still expire; every new Monitor
  // baseline independently re-proves the original anchor and native identity.
  function invalidateMonitorSource(root,reason,at) {
    const c=root.monitor_work_v1.cache,r=state.receivers[root.receiver_id],p=root.prompts[root.prompt_id];
    const preserve=cronWork&&['native_source_expired','working_evidence_expired','monitor_stop_source_expired'].includes(reason)
      &&!state.clock_error&&!state.enrollments[root.enrollment_id]?.invalid&&health(r,at)&&r.epoch===root.source_epoch
      &&at>=root.at&&(at-root.at>=policy.nativeTtlMs||at-root.at>=policy.workingTtlMs)
      &&!root.unsupported&&root.state==='done'&&p?.closed===true&&p.generation_closed===true
      &&!monitorWorkV1.pendingCount(root)&&!childrenV2.pendingCount(root)&&!oneShotCron.pendingCount(root)
      &&!Object.keys(root.lifecycle_v2.gates).length&&!Object.values(root.lifecycle_v2.calls).some(v=>!v.closed)
      &&!Object.values(root.children_v2.rounds).some(v=>v.state!=='done'||Object.keys(v.lifecycle_v2.gates).length||Object.values(v.lifecycle_v2.calls).some(c=>!c.closed))
      &&!Object.values(root.children_v2.launches).some(v=>!v.post_seen||!v.agent_id)
      &&c.submit&&c.anchor_baseline&&c.anchor&&c.anchor_proof&&!c.anchor_pending
      &&(!c.invalidated||c.reason==='monitor_idle_anchor_retained')
      &&!state.command_nonce_v1.overflow&&Object.values(state.command_nonce_v1.seen).filter(h=>h.includes(c.anchor.command_sha256)).length===1;
    monitorStopCore.invalidate(root,preserve?'monitor_idle_anchor_retained':reason,preserve);
  }
  function monitorHealthy(root,at) {
    const r=state.receivers[root.receiver_id];
    return !state.clock_error&&!state.enrollments[root.enrollment_id]?.invalid&&health(r,at)&&r.epoch===root.source_epoch
      &&at>=root.at&&at-root.at<policy.nativeTtlMs&&at-root.at<policy.workingTtlMs
      &&(!monitorWork||monitorWorkV1.isFresh(root,at,policy));
  }
  function monitorRequests(at) {
    const out=[];
    for(const root of Object.values(state.roots)) {
      if(!monitorHealthy(root,at)){invalidateMonitorSource(root,'monitor_stop_source_expired',at);continue;}
      if(root.unsupported)continue;
      const request=monitorStopCore.request(root,state);if(request)out.push(request);
    }
    return out;
  }
  function monitorRead(input,at) {
    if(!exact(input,['version','request','read_sequence',...(Object.hasOwn(input||{},'scan')?['scan']:['error'])])
      ||input.version!==1||!positive(input.read_sequence)||!plain(input.request))return {ok:false,error:'monitor_stop_input'};
    const root=state.roots[input.request.session_id];
    if(!root)return {ok:false,error:'monitor_stop_stale_read'};
    const result=monitorStopCore.read(root,state,input,at,monitorHealthy(root,at));
    return {...result,snapshot:snapshot(root.session_id,at)};
  }
  const cancelToken = root => ({session_id:root.session_id,enrollment_id:root.enrollment_id,source_epoch:root.source_epoch,
    prompt_id:root.prompt_id,pre_sequence:root.command_cancel_v1.pre.sequence,cursor_sequence:root.command_cancel_v1.cursor_sequence,
    anchor_command_sha256:root.command_cancel_v1.anchor.command_sha256});
  const anchorAmbiguous = c => state.command_nonce_v1.overflow
    || Object.values(state.command_nonce_v1.seen).filter(hashes=>hashes.includes(c.anchor.command_sha256)).length!==1;
  function cancelRequests(at) {
    const out=[];
    for(const root of Object.values(state.roots)) {
      const c=root.command_cancel_v1;
      if(cronWork&&oneShotCron.pendingCount(root)){invalidateCommandCancel(c,'one_shot_cron_outstanding');continue;}
      if(monitorWork&&monitorWorkV1.pendingCount(root)){invalidateCommandCancel(c,'monitor_work_outstanding');continue;}
      if(c.invalidated||!c.anchor||!c.pre||!c.submit)continue;
      const live=snapshot(root.session_id,at);
      if(!live.lifecycle_available||live.native_state!=='working'||root.unsupported) {invalidateCommandCancel(c,'native_source_unavailable');continue;}
      if(anchorAmbiguous(c)) {
        invalidateCommandCancel(c,'anchor_sdk_ambiguous');continue;
      }
      out.push(cancelToken(root));
    }
    return out;
  }
  function cancelRead(input,at) {
    if(!plain(input)||input.version!==1||!positive(input.read_sequence)||!plain(input.request)
      ||!exact(input,['version','request','read_sequence',...(Object.hasOwn(input,'scan')?['scan']:['error'])]))return {ok:false,error:'command_cancel_input'};
    const root=state.roots[input.request.session_id],c=root?.command_cancel_v1;
    if(c&&cronWork&&oneShotCron.pendingCount(root)){invalidateCommandCancel(c,'one_shot_cron_outstanding');return {ok:false,error:'one_shot_cron_outstanding'};}
    if(c&&monitorWork&&monitorWorkV1.pendingCount(root)){invalidateCommandCancel(c,'monitor_work_outstanding');return {ok:false,error:'monitor_work_outstanding'};}
    if(!c||c.invalidated||!c.pre||!c.anchor||!isDeepStrictEqual(input.request,cancelToken(root)))return {ok:false,error:'command_cancel_stale_read'};
    const refuse=reason=>{invalidateCommandCancel(c,reason);return {ok:false,error:reason};};
    if(!snapshot(root.session_id,at).lifecycle_available||root.state!=='working'||root.unsupported)return refuse('command_cancel_source_expired');
    if(input.read_sequence<=c.read_sequence)return refuse('command_cancel_read_regressed');
    c.read_sequence=input.read_sequence;
    if(Object.hasOwn(input,'error'))return ['native_read_unavailable','source_closed'].includes(input.error)
      ?refuse(input.error):refuse('command_cancel_input');
    let scan;try{scan=copyCommandCancelScan(input.scan);}catch{return refuse('command_cancel_projection_invalid');}
    const obs=scan.histories[0].observation;
    if(obs.read_completed_at_ms>at||obs.read_started_at_ms<c.pre.at_ms||obs.read_completed_at_ms-obs.read_started_at_ms>2000)
      return refuse('command_cancel_read_clock');
    if(anchorAmbiguous(c))
      return refuse('anchor_sdk_ambiguous');
    const matching=hash=>scan.histories.flatMap(p=>p.messages.flatMap(m=>m.calls.filter(t=>t.command_sha256===hash)
      .map(t=>({projection:p,message:m,call:t}))));
    const anchors=matching(c.anchor.command_sha256);
    if(anchors.length!==1)return refuse('command_cancel_anchor_ambiguous');
    if(anchors[0].call.tool_name!=='Bash'||anchors[0].call.unsupported||anchors[0].message.unsupported)
      return refuse('command_cancel_anchor_unsupported');
    const p=anchors[0].projection,binding={session_id:root.session_id,conversation_id:p.conversation_id,cache_owner_sha256:p.cache_owner_sha256};
    if(c.binding&&!isDeepStrictEqual(c.binding,binding))return refuse('command_cancel_owner_changed');
    c.binding=binding;
    const targets=matching(c.pre.tool_command_sha256);
    if(targets.length>1||targets.length===1&&(targets[0].projection.conversation_id!==p.conversation_id
      ||targets[0].projection.cache_owner_sha256!==p.cache_owner_sha256))return refuse('command_cancel_target_ambiguous');
    if(c.last_read){const old=c.last_read.observation,o=p.observation;
      if(o.cache_epoch_sha256!==old.cache_epoch_sha256||o.read_started_at_ms<old.read_completed_at_ms
        ||BigInt(o.native_entry_sequence)<BigInt(old.native_entry_sequence))return refuse('command_cancel_read_regressed');
      if(o.native_entry_sequence===old.native_entry_sequence&&(o.native_value_sha256!==old.native_value_sha256
        ||p.record_projection_sha256!==c.last_read.record_projection_sha256))return refuse('command_cancel_entry_conflict');
    }
    const fence=commandFence.createClaudeCoworkCommandCancelFence(binding,{maxReadMs:2000,maxBaselineAgeMs:75000});
    fence.knownSubmit(c.submit);fence.armPre(c.pre);
    let result;
    if(!c.baseline){
      result=fence.baselineProjected(p);
      if(result.reason==='baseline_captured'){
        if(Buffer.byteLength(JSON.stringify(state))+Buffer.byteLength(JSON.stringify(p))+MAX_SCAN_BYTES+16384>MAX_FILE)
          return refuse('command_cancel_capacity');
        c.baseline=p;
      }
    }else{
      const base=fence.baselineProjected(c.baseline);
      result=base.reason==='baseline_captured'?fence.observeProjected(p):base;
    }
    if(!c.baseline)return refuse(result.reason);
    c.last_read={observation:p.observation,record_projection_sha256:p.record_projection_sha256};c.reason=result.reason;
    if(result.state_candidate==='cancelled'){
      if(state.next_sequence>=Number.MAX_SAFE_INTEGER)return refuse('source_sequence_exhausted');
      root.state='cancelled';root.sequence=++state.next_sequence;root.error='';root.prompts[root.prompt_id].closed=true;
      root.terminal_id='cowork-command-cancel-'+root.sequence;root.terminal_at=new Date(result.observed_at_ms).toISOString();
      // This delta proves one observed tool terminal. Local reads never refresh
      // root.at or the receiver/native hook lease.
      invalidateCommandCancel(c,'cancellation_consumed');
      return {ok:true,cancellation:result,snapshot:snapshot(root.session_id,at)};
    }
    const retryable=['baseline_captured','native_command_not_flushed','own_assistant_cancellation_not_retained',
      'own_cancelled_result_not_joined','no_new_native_entry'];
    if(!retryable.includes(result.reason))return refuse(result.reason);
    return {ok:true,cancellation:result};
  }
  function observeAccepted(root,hook,sequence,at,result) {
    const c=root.command_cancel_v1;c.cursor_sequence=String(sequence);
    const clean=!hook.agent_id&&!hook.parent_tool_use_id&&!hook.agent_type;
    if(clean&&hook.tool_name==='Bash'&&hook.command_sha256&&hook.command_sha256!==INITIALIZATION_SHA256&&UUID.test(hook.prompt_id||'')&&ID.test(hook.tool_use_id||'')){
      if(!c.anchor&&hook.event==='PreToolUse')c.anchor_pending={command_sha256:hook.command_sha256,prompt_id:hook.prompt_id,
        tool_use_id:hook.tool_use_id,pre_sequence:String(sequence),post_sequence:'0'};
      if(!c.anchor&&hook.event==='PostToolUse'&&c.anchor_pending
        &&c.anchor_pending.command_sha256===hook.command_sha256&&c.anchor_pending.prompt_id===hook.prompt_id
        &&c.anchor_pending.tool_use_id===hook.tool_use_id){c.anchor={...c.anchor_pending,post_sequence:String(sequence)};c.anchor_pending=null;}
    }
    if(hook.event==='UserPromptSubmit'&&clean&&root.state==='working'&&result.ignored!=='prompt_already_observed'
      &&root.prompt_id===hook.prompt_id){
      c.submit={session_id:root.session_id,prompt_id:hook.prompt_id,source_epoch:root.source_epoch,sequence:String(sequence),at_ms:at};
      c.pre=null;c.baseline=null;c.last_read=null;c.read_sequence=0;c.invalidated=false;c.reason='tool_pre_required';return;
    }
    if(!c.submit||c.invalidated)return;
    if(hook.event==='PreToolUse'&&clean&&!c.pre&&hook.prompt_id===c.submit.prompt_id&&root.source_epoch===c.submit.source_epoch
      &&root.state==='working'&&!root.unsupported&&hook.tool_name==='Bash'&&hook.run_in_background===false&&HASH.test(hook.tool_command_sha256||'')){
      c.pre={...c.submit,sequence:String(sequence),at_ms:at,tool_name:'Bash',tool_use_id:hook.tool_use_id,
        tool_command_sha256:hook.tool_command_sha256,run_in_background:false};c.reason='fresh_baseline_required';return;
    }
    invalidateCommandCancel(c,'new_known_native_activity');
  }
  function reduce(operation,input,at,allocation={}) {
    // A displayed block cannot refresh, invalidate or reconcile lifecycle/Monitor
    // state. Receiver sequence/clock accounting in reduceBase remains independent.
    if(operation==='event'&&input?.hook?.event==='MessageDisplay')return reduceBase(operation,input,at,allocation);
    if(monitorStopCache&&operation==='event'){const root=state.roots[input?.hook?.native_session_id];
      if(root&&(!monitorHealthy(root,at)||!monitorWorkV1.isFresh(root,at,policy)))invalidateMonitorSource(root,'monitor_stop_source_expired',at);}
    const before=state.next_sequence,result=reduceBase(operation,input,at,allocation);
    if(commandCancelEnabled&&operation==='event'&&state.next_sequence>before){
      const hook=input.hook,n=state.command_nonce_v1;
      if(!hook.agent_id&&!hook.parent_tool_use_id&&!hook.agent_type&&hook.command_sha256&&hook.command_sha256!==INITIALIZATION_SHA256){
        const seen=n.seen[hook.native_session_id];
        if(!seen){if(Object.keys(n.seen).length>=100)n.overflow=true;else n.seen[hook.native_session_id]=[hook.command_sha256];}
        else if(!seen.includes(hook.command_sha256)){if(seen.length>=32)n.overflow=true;else seen.push(hook.command_sha256);}
      }
      const root=state.roots[input.hook.native_session_id],acceptedSequence=state.next_sequence;
      if(root){observeAccepted(root,input.hook,acceptedSequence,at,result);
        if(cronWork){oneShotCron.observe(root,input.hook,acceptedSequence,at);if(oneShotCron.pendingCount(root))invalidateCommandCancel(root.command_cancel_v1,'one_shot_cron_outstanding');}
        if(monitorWork&&monitorWorkV1.pendingCount(root))invalidateCommandCancel(root.command_cancel_v1,'monitor_work_outstanding');
        if(monitorStopCache&&!result.monitor_terminal_cleanup_diagnostic){monitorStopCore.observe(root,input.hook,acceptedSequence,result,at);monitorStopCore.finalize(root,state,monitorHealthy(root,at));}}
      result.native_event_sequence=String(acceptedSequence);
      if(result.snapshot)result.snapshot=snapshot(input.hook.native_session_id,at);
    }
    return result;
  }
  return { reduce, state };
}

function persistence(dataDir) {
  if (dataDir == null) return { load: () => null, save() {}, journal() {}, close() {} };
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) fail('cowork_hook_data_directory');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const baseStat = fs.lstatSync(dataDir);
  if (!baseStat.isDirectory() || baseStat.isSymbolicLink()) fail('cowork_hook_data_directory');
  const directory = path.join(fs.realpathSync(dataDir), 'cowork-hook-bridge');
  fs.mkdirSync(directory, { mode: 0o700, recursive: true });
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() || stat.mode & 0o077) fail('cowork_hook_private_directory');
  const stateFile = path.join(directory, 'state.json'), journalFile = path.join(directory, 'events.jsonl');
  function fileCheck(file) {
    try { const st = fs.lstatSync(file);
      if (!st.isFile() || st.isSymbolicLink() || st.uid !== process.getuid() || st.mode & 0o077 || st.size > MAX_FILE) fail('cowork_hook_private_file');
      return st;
    } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  }
  return {
    load() { if (!fileCheck(stateFile)) return null;
      const fd = fs.openSync(stateFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try { return validateState(JSON.parse(fs.readFileSync(fd, 'utf8'))); } finally { fs.closeSync(fd); } },
    save(state) { const bytes = JSON.stringify(state) + '\n'; if (Buffer.byteLength(bytes) > MAX_FILE) fail('cowork_hook_state_bound');
      fileCheck(stateFile); const temp = path.join(directory, 'state-' + randomUUID() + '.tmp');
      try { fs.writeFileSync(temp, bytes, { mode: 0o600, flag: 'wx' }); fs.renameSync(temp, stateFile); }
      finally { try { fs.unlinkSync(temp); } catch {} } },
    journal(record, checkpoint) { const bytes = JSON.stringify(record) + '\n', st = fileCheck(journalFile);
      if (Buffer.byteLength(bytes) > MAX_FILE) fail('cowork_hook_record_bound');
      let prefix = '';
      if (st && (record.kind === 'cowork-hook-initial' || st.size + Buffer.byteLength(bytes) > MAX_FILE)) {
        const previous = path.join(directory, 'events.previous.jsonl'); fileCheck(previous);
        fs.renameSync(journalFile, previous);
        prefix = checkpoint ? JSON.stringify(checkpoint) + '\n' : '';
        if (Buffer.byteLength(prefix) + Buffer.byteLength(bytes) > MAX_FILE) fail('cowork_hook_checkpoint_bound');
      }
      const fd = fs.openSync(journalFile, fs.constants.O_CREAT | fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW, 0o600);
      try { fs.writeSync(fd, prefix + bytes); } finally { fs.closeSync(fd); } },
    close() {},
  };
}

function createClaudeCoworkHookTracker({ dataDir, now = Date.now, recordingObserver,
  workingTtlMs = 120000, receiverTtlMs = 30000, nativeTtlMs = 300000, autoEnroll = false,
  closedChildStopIsDiagnostic = true, mechanismPolicyVersion, mechanismFeatures, completionFenceVersion } = {}) {
  const policy = normalizePolicy({ workingTtlMs, receiverTtlMs, nativeTtlMs, autoEnroll, closedChildStopIsDiagnostic,
    ...(completionFenceVersion === undefined ? {} : {completionFenceVersion}),
    ...(mechanismPolicyVersion === undefined ? {} : {mechanismPolicyVersion}),
    ...(mechanismPolicyVersion === 2 ? {mechanismFeatures:mechanismFeatures === undefined ? ['gates'] : mechanismFeatures}
      : mechanismFeatures === undefined ? {} : {mechanismFeatures}) });
  if (typeof now !== 'function') fail('cowork_hook_options');
  const version = policy.mechanismPolicyVersion === 2 ? 2 : 1;
  const disk = persistence(dataDir), state = disk.load() || newState(version,policy.mechanismFeatures);
  // A one-way explicit opt-in preserves SDK enrollment identity, but never
  // converts old unsupported evidence into a proved resolved gate.
  if (state.version === 1 && version === 2) {
    state.version = 2;
    state.mechanism_features = [...policy.mechanismFeatures];
    if(policy.mechanismFeatures.includes('command-cancel-v1'))state.command_nonce_v1={seen:{},overflow:false};
    for (const root of Object.values(state.roots)) {
      root.lifecycle_v2 = lifecycleV2.initial();
      if(policy.mechanismFeatures.includes('one-shot-cron-work-v1'))root.one_shot_cron_v1=oneShotCron.initial();
      if (policy.mechanismFeatures.includes('children')) root.children_v2=childrenV2.initial();
      if (policy.mechanismFeatures.includes('monitor-work-v1')) root.monitor_work_v1=monitorWorkV1.initial({monitorStopCache:policy.mechanismFeatures.includes('monitor-stop-cache-v1')});
      if (policy.mechanismFeatures.includes('command-cancel-v1')) root.command_cancel_v1=initialCommandCancel();
      if (policy.mechanismFeatures.includes(HOLD_POLICY)) root.background_settle_v2=null;
    }
  }
  if (state.version !== version) fail('cowork_hook_policy_state_version');
  if (version === 2 && !isDeepStrictEqual(state.mechanism_features,policy.mechanismFeatures)
    && state.mechanism_features.every(feature => policy.mechanismFeatures.includes(feature))) {
    const addCommandCancel=!state.mechanism_features.includes('command-cancel-v1') && policy.mechanismFeatures.includes('command-cancel-v1');
    const addChildren=!state.mechanism_features.includes('children') && policy.mechanismFeatures.includes('children');
    const addForkCompletion=!state.mechanism_features.includes('fork-child-completion-v1') && policy.mechanismFeatures.includes('fork-child-completion-v1');
    const addCronWork=!state.mechanism_features.includes('one-shot-cron-work-v1')&&policy.mechanismFeatures.includes('one-shot-cron-work-v1');
    const addMonitorStopCache=!state.mechanism_features.includes('monitor-stop-cache-v1') && policy.mechanismFeatures.includes('monitor-stop-cache-v1');
    const addMonitorWork=!state.mechanism_features.includes('monitor-work-v1') && policy.mechanismFeatures.includes('monitor-work-v1');
    const addForkBackground=!state.mechanism_features.includes('fork-background-v1') && policy.mechanismFeatures.includes('fork-background-v1');
    const addHoldV2=!state.mechanism_features.includes(HOLD_POLICY)&&policy.mechanismFeatures.includes(HOLD_POLICY);
    state.mechanism_features=[...policy.mechanismFeatures];
    if(addCronWork)for(const root of Object.values(state.roots))root.one_shot_cron_v1=oneShotCron.initial();
    if(addHoldV2)for(const root of Object.values(state.roots))root.background_settle_v2=null;
    if (addChildren) for (const root of Object.values(state.roots)) root.children_v2=childrenV2.initial();
    if (addForkCompletion) for (const root of Object.values(state.roots)) {
      // The old policy did not retain the census/ack proof required by this
      // feature. Keep identity/history, but do not reinterpret an old terminal.
      root.children_v2.pending_stop=null;
      for (const child of Object.values(root.children_v2.rounds)) if (child.agent_type === 'fork') {
        Object.assign(child,{state:'unknown',stop_seen:false,completed_at:'',
          fork_completion_v1:{async_ack_sequence:0,self_stop_sequence:0,root_confirmation_sequence:0,completed_ack_sequence:0,empty_stop_sequence:0}});
      }
    }
    if (addForkBackground) for (const root of Object.values(state.roots))
      for (const prompt of Object.values(root.prompts)) prompt.generation_closed=false;
    if (addMonitorWork) for (const root of Object.values(state.roots)) root.monitor_work_v1=monitorWorkV1.initial({monitorStopCache:policy.mechanismFeatures.includes('monitor-stop-cache-v1')});
    if(addMonitorStopCache&&!addMonitorWork)for(const root of Object.values(state.roots)){
      if(monitorWorkV1.pendingCount(root))root.unsupported=true;
      root.monitor_work_v1=monitorWorkV1.initial({monitorStopCache:true});
      root.state='unknown';root.error='monitor_terminal_policy_changed';root.terminal_id='';root.terminal_at='';
    }
    if (addCommandCancel){state.command_nonce_v1={seen:{},overflow:false};
      for (const root of Object.values(state.roots)) root.command_cancel_v1=initialCommandCancel();}
  }
  if (state.completion_fence_version === 1 && policy.completionFenceVersion !== 1) fail('cowork_hook_completion_policy_downgrade');
  if (policy.completionFenceVersion === 1 && state.completion_fence_version !== 1) {
    state.completion_fence_version = 1;
    // Preserve old evidence as uncertain; an upgrade cannot certify a terminal
    // that the earlier policy accepted with a still-open child invocation.
    for (const root of Object.values(state.roots)) for (const child of Object.values(root.children_v2?.rounds || {})) {
      if (child.state === 'done' && Object.values(child.lifecycle_v2.calls).some(call => !call.closed)) {
        child.state = 'unknown'; child.completed_at = ''; child.unsupported = true;
        child.error = 'completion_policy_changed'; root.unsupported = true;
      }
    }
  }
  // Durable identities survive; durable current activity does not survive loss of
  // the receiver process. A fresh native Submit is required after restart.
  for (const r of Object.values(state.receivers)) r.active = false;
  for (const r of Object.values(state.roots)) { r.state = 'unknown'; r.error = 'tracker_restarted';
    if (policy.mechanismFeatures?.includes('fork-background-v1') && childrenV2.pendingCount(r)
      || policy.mechanismFeatures?.includes('monitor-work-v1') && monitorWorkV1.pendingCount(r)
      ||policy.mechanismFeatures?.includes('one-shot-cron-work-v1')&&oneShotCron.pendingCount(r)) r.unsupported=true;
    if(policy.mechanismFeatures?.includes('monitor-stop-cache-v1')){monitorStopCore.invalidate(r,'tracker_restarted');r.monitor_work_v1.cache.watermark=null;}
    if(r.command_cancel_v1){invalidateCommandCancel(r.command_cancel_v1,'tracker_restarted');r.command_cancel_v1.anchor_pending=null;} }
  // A new runtime begins a new local clock epoch, with every prior lifecycle
  // withdrawn. It still requires new receiver/native evidence before resuming.
  state.clock_error = false;
  state.last_at = 0;
  const core = engine(state, policy); let closed = false, persistenceError = false;
  function emit(kind, record) { try { recordingObserver?.(kind, clone(record)); } catch { /* Observation is not lifecycle authority. */ } }
  const initial = { version, at_ms: now(), state: clone(state), policy: clone(policy) };
  disk.save(state); disk.journal({ kind: 'cowork-hook-initial', ...initial }); emit('cowork-hook-initial', initial);
  function execute(operation, input, allocation = {}) {
    if (closed) return operation === 'discover' ? [] : operation === 'bind' ? null
      : operation === 'snapshot' ? { source_kind: SOURCE, session_id: typeof input === 'string' ? input : input?.session_id || '',
        source_available: false, lifecycle_available: false, native_state: 'unknown', source_error: 'tracker_closed' }
        : { ok: false, error: 'tracker_closed' };
    let safe;
    try { safe = dataCopy(input, ['command_cancel_read','monitor_stop_read'].includes(operation) ? MAX_SCAN_BYTES+8192 : 16384); } catch { return { ok: false, error: 'invalid_metadata' }; }
    if (operation === 'snapshot' && typeof safe !== 'string' && isClaudeCoworkHookTracking(safe)) {
      // Persist only the authority needed for this read. Incidental watch titles,
      // previews and other user text are not part of the metadata journal.
      const keys = ['kind', 'provider', 'source_kind', 'source', 'surface', 'execution_mode',
        'state_location', 'session_id', 'enrollment_id', 'execution_kind', 'task_id'];
      safe = Object.fromEntries(keys.filter(key => Object.hasOwn(safe, key)
        && (key !== 'task_id' || typeof safe[key] === 'string' && ID.test(safe[key]))).map(key => [key, safe[key]]));
    } else if (operation === 'snapshot' && typeof safe !== 'string') {
      safe = { session_id: UUID.test(safe?.session_id || '') ? safe.session_id : '' };
    }
    if (operation === 'event') {
      const hook = normalizeHookForPolicy(safe.hook, policy);
      if (!hook) return { ok: false, error: 'invalid_hook_metadata' };
      safe.hook = hook;
      if (policy.autoEnroll && !state.roots[hook.native_session_id] && rootPrompt(hook))
        allocation = { auto_enrollment_id: randomUUID() };
    }
    if(operation==='monitor_stop_read'){try{safe=monitorStopCore.copyReadInput(safe);}catch{return {ok:false,error:'invalid_metadata'};}}
    const at = now();
    if (persistenceError) return operation === 'discover' ? [] : operation === 'bind' ? null
      : { ok: false, source_kind: SOURCE, native_state: 'unknown', source_available: false,
        lifecycle_available: false, source_error: 'persistence_unavailable', error: 'persistence_unavailable' };
    if(['command_cancel_read','monitor_stop_read'].includes(operation) && Buffer.byteLength(JSON.stringify(state))+Buffer.byteLength(JSON.stringify(safe))+8192>MAX_FILE)
      return {ok:false,error:operation==='monitor_stop_read'?'monitor_stop_capacity':'command_cancel_capacity'};
    const checkpoint = { kind: 'cowork-hook-initial', version, at_ms: at,
      state: clone(state), policy: clone(policy) };
    const result = core.reduce(operation, safe, at, allocation);
    const record = { version, operation, input: safe, at_ms: at, allocation: clone(allocation), result: clone(result) };
    try { disk.save(state); disk.journal({ kind: 'cowork-hook-operation', ...record }, checkpoint); }
    catch { persistenceError = true; for (const r of Object.values(state.receivers)) r.active = false;
      return { ok: false, error: 'persistence_unavailable', native_state: 'unknown', source_available: false, lifecycle_available: false }; }
    emit('cowork-hook-operation', record); return result;
  }
  return {
    receiver(input) { return execute('receiver', input, input?.action === 'hello' ? { epoch: randomBytes(32).toString('hex') } : {}); },
    enroll(input) { const enrollment_id = randomUUID(), token = randomBytes(32).toString('hex');
      const command = "printf 'ORCHESTRA_COWORK_ENROLL_V1_" + token + "\\n'";
      const result = execute('enroll', input, { enrollment_id, command_sha256: sha(command) });
      return result?.ok ? { ...result, command } : result; },
    event: input => execute('event', input),
    monitorStopRequests: () => policy.mechanismFeatures?.includes('monitor-stop-cache-v1') ? execute('monitor_stop_requests',null) : [],
    monitorStopRead: input => policy.mechanismFeatures?.includes('monitor-stop-cache-v1') ? execute('monitor_stop_read',input) : {ok:false,error:'monitor_stop_not_enabled'},
    commandCancelRequests: () => policy.mechanismFeatures?.includes('command-cancel-v1') ? execute('command_cancel_requests',null) : [],
    commandCancelRead: input => policy.mechanismFeatures?.includes('command-cancel-v1') ? execute('command_cancel_read',input) : {ok:false,error:'command_cancel_not_enabled'},
    discover: () => execute('discover', null),
    bind: (session_id, enrollment_id) => execute('bind', { session_id, enrollment_id }),
    snapshot: input => execute('snapshot', input),
    close() { if (closed) return;
      for (const r of Object.values(state.receivers).filter(r => r.active)) execute('receiver', { receiver_id: r.receiver_id, action: 'close' });
      closed = true; disk.close(); },
  };
}

function replayClaudeCoworkHookRecording(records) {
  const errors = [], snapshots = [], results = [];
  try {
    const safe = copyClaudeCoworkHookRecording(records);
    const first = safe[0];
    if (![1, 2].includes(first.version) || first.kind && first.kind !== 'cowork-hook-initial'
      || !positive(first.at_ms)) fail('cowork_hook_replay_initial');
    const policy = normalizePolicy(first.policy);
    if (first.version !== (policy.mechanismPolicyVersion === 2 ? 2 : 1) || first.state?.version !== first.version)
      fail('cowork_hook_replay_version');
    const core = engine(validateState(first.state), policy);
    for (const [index, entry] of safe.slice(1).entries()) {
      if (entry.version !== first.version || entry.kind && entry.kind !== 'cowork-hook-operation'
        || !['receiver', 'enroll', 'event', 'snapshot', 'discover', 'bind',
          ...(policy.mechanismFeatures?.includes('command-cancel-v1') ? ['command_cancel_requests','command_cancel_read'] : []),
          ...(policy.mechanismFeatures?.includes('monitor-stop-cache-v1') ? ['monitor_stop_requests','monitor_stop_read'] : [])].includes(entry.operation)
        || !positive(entry.at_ms) || !plain(entry.allocation)) fail('cowork_hook_replay_operation');
      if(entry.operation==='monitor_stop_read')monitorStopCore.copyReadInput(entry.input);
      const result = core.reduce(entry.operation, entry.input, entry.at_ms, entry.allocation);
      results.push(clone(result));
      if (!isDeepStrictEqual(result, entry.result)) errors.push({ index: index + 1, error: 'recorded_result_mismatch' });
      const values = entry.operation === 'snapshot' ? [result] : result?.snapshot ? [result.snapshot]
        : entry.operation === 'discover' ? result : entry.operation === 'bind' && result ? [result] : [];
      for (const value of values) if (value?.source_kind === SOURCE) snapshots.push({ journal_index: index + 1, at_ms: entry.at_ms,
        session_id: value.session_id, snapshot: clone(value) });
    }
  } catch (e) { errors.push({ error: e.message }); }
  return { ok: errors.length === 0, snapshots, results, errors };
}

module.exports = { SOURCE, INITIALIZATION_COMMAND, isClaudeCoworkHookTracking, createClaudeCoworkHookTracker,
  copyClaudeCoworkHookRecording, replayClaudeCoworkHookRecording };
