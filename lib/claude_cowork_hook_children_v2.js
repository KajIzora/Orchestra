'use strict';

// Opt-in foreground children. A launch is not a child identity; an exact
// SubagentStart establishes the agent, with ambiguous launch ownership rejected.
const gates = require('./claude_cowork_hook_lifecycle_v2');
const {isDeepStrictEqual} = require('node:util');
const ID = /^[A-Za-z0-9_.:-]{1,200}$/;
const MAX_ROUNDS = 64;
const initial = () => ({launches:{}, rounds:{}, pending_stop:null});
const launchKey = (prompt, tool) => 'launch:' + prompt + ':' + tool;
const roundKey = sequence => 'round:' + sequence;
const rootTool = h => !h.agent_id && !h.parent_tool_use_id && !h.agent_type;
const terminalReason = h => ['interrupted','cancelled','canceled','error','stop_failure'].includes(h.reason);
const exact = (v, keys) => v && typeof v === 'object' && !Array.isArray(v)
  && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v,k));
const map = v => v && typeof v === 'object' && !Array.isArray(v)
  && [Object.prototype,null].includes(Object.getPrototypeOf(v));
const date = v => typeof v === 'string' && Number.isFinite(Date.parse(v));
// A fork's Agent result may acknowledge an asynchronous task. Only its own
// terminal plus a later root completion census can confirm that lifecycle. A
// foreground completed result instead confirms the child after its clean Stop.
const emptyCensus = c => c?.complete === true && c.count === 0 && c.items.length === 0;
const forkState = () => ({async_ack_sequence:0,self_stop_sequence:0,root_confirmation_sequence:0,
  completed_ack_sequence:0,empty_stop_sequence:0});
const completedForeground = f => f.completed_ack_sequence > (f.empty_stop_sequence || 0)
  && f.empty_stop_sequence > 0;
const forkEnabled = (child,options) => options?.forkChildCompletion === true && child.agent_type === 'fork';
const openCalls = child => Object.values(child.lifecycle_v2.calls).some(c => !c.closed);
const ownEndingCensus = (hook,child) => hook.background_census?.complete === true
  && hook.background_census.count === 1 && hook.background_census.items.length === 1
  && hook.background_census.items[0].id === child.agent_id
  && hook.background_census.items[0].type === 'subagent' && hook.background_census.items[0].status === 'running'
  && emptyCensus(hook.cron_census);

function validate(value, root, maximum, options) {
  const order = n => Number.isSafeInteger(n) && n > 0 && n <= maximum;
  if (!exact(value,['launches','rounds','pending_stop']) || !map(value.launches) || !map(value.rounds)
    || Object.keys(value.launches).length > MAX_ROUNDS || Object.keys(value.rounds).length > MAX_ROUNDS) return false;
  for (const [key, call] of Object.entries(value.launches)) {
    if (!exact(call,['tool_use_id','prompt_id','sequence','input_sha256','agent_id','post_seen'])
      || !ID.test(call.tool_use_id) || !root.prompts[call.prompt_id] || key !== launchKey(call.prompt_id,call.tool_use_id)
      || !order(call.sequence) || typeof call.input_sha256 !== 'string'
      || call.input_sha256 !== '' && !/^[a-f0-9]{64}$/.test(call.input_sha256)
      || call.agent_id !== '' && !ID.test(call.agent_id) || typeof call.post_seen !== 'boolean') return false;
  }
  for (const [key, child] of Object.entries(value.rounds)) {
    const call = value.launches[launchKey(child.prompt_id,child.parent_tool_use_id)];
    if (!exact(child,['agent_id','agent_type','parent_tool_use_id','prompt_id','round_sequence','launch_sequence',
      'ownership','state','sequence','at','started_at','completed_at','stop_seen','unsupported','error','lifecycle_v2',
      ...(forkEnabled(child,options) ? ['fork_completion_v1'] : [])])
      || !call || call.agent_id !== child.agent_id || !ID.test(child.agent_id)
      || child.agent_type !== '' && !ID.test(child.agent_type) || child.launch_sequence !== call.sequence
      || key !== roundKey(child.round_sequence) || !order(child.round_sequence) || !order(child.sequence)
      || child.round_sequence <= call.sequence || !['unique_pending_foreground_launch','explicit_parent_tool_use_id'].includes(child.ownership)
      || !['working','needs_input','done','unknown'].includes(child.state) || !Number.isSafeInteger(child.at)
      || !date(child.started_at) || child.completed_at !== '' && !date(child.completed_at)
      || typeof child.stop_seen !== 'boolean' || typeof child.unsupported !== 'boolean' || typeof child.error !== 'string'
      || !gates.validate(child.lifecycle_v2,maximum,options)
      || Object.values(child.lifecycle_v2.calls).some(c => c.prompt_id !== child.prompt_id)
      || child.state === 'done' && (!child.stop_seen || !call.post_seen || Object.keys(child.lifecycle_v2.gates).length
        || options?.completionFence && openCalls(child))
      || child.state === 'needs_input' && !Object.keys(child.lifecycle_v2.gates).length) return false;
    if (forkEnabled(child,options)) {
      const f=child.fork_completion_v1;
      if ((!exact(f,['async_ack_sequence','self_stop_sequence','root_confirmation_sequence'])
          && !exact(f,['async_ack_sequence','self_stop_sequence','root_confirmation_sequence','completed_ack_sequence','empty_stop_sequence']))
        || Object.values(f).some(n => n !== 0 && (!order(n) || n > child.sequence))
        || f.async_ack_sequence && (!call.post_seen || f.async_ack_sequence <= child.round_sequence)
        || child.stop_seen !== (f.self_stop_sequence > 0)
        || f.self_stop_sequence && f.self_stop_sequence <= child.round_sequence
        || f.root_confirmation_sequence && (!f.async_ack_sequence || !f.self_stop_sequence
          || f.root_confirmation_sequence <= Math.max(f.async_ack_sequence,f.self_stop_sequence))
        || f.completed_ack_sequence && (!call.post_seen || f.async_ack_sequence
          || !completedForeground(f) || f.empty_stop_sequence !== f.self_stop_sequence)
        || f.empty_stop_sequence && f.empty_stop_sequence !== f.self_stop_sequence
        || (child.state === 'done') !== (f.root_confirmation_sequence > 0 || completedForeground(f))
        || child.state === 'done' && openCalls(child)) return false;
    }
  }
  for (const call of Object.values(value.launches)) if (call.agent_id
    && Object.values(value.rounds).filter(c => c.launch_sequence === call.sequence).length !== 1) return false;
  return value.pending_stop === null || exact(value.pending_stop,['prompt_id','sequence','at'])
    && !!root.prompts[value.pending_stop.prompt_id] && order(value.pending_stop.sequence) && date(value.pending_stop.at);
}

const backgroundEnabled = root => Object.hasOwn(root.prompts[root.prompt_id] || {},'generation_closed');
const includedPrompt = (root,id) => id === root.prompt_id || backgroundEnabled(root)
  && root.prompts[id]?.generation_closed && !root.prompts[id].closed;
const currentRounds = root => Object.values(root.children_v2.rounds).filter(c => includedPrompt(root,c.prompt_id));
// This census only admits identities already established by exact launch/start
// ownership. Absence never settles a child; all terminals remain independent.
function ownedForkCensus(root,hook) {
  const census=hook.background_census;
  if (!backgroundEnabled(root) || !emptyCensus(hook.cron_census) || census?.complete !== true
    || census.count !== census.items.length) return false;
  return census.items.every(item => item.type === 'subagent' && item.status === 'running'
    && currentRounds(root).filter(c => c.agent_id === item.id && c.agent_type === 'fork'
      && !c.unsupported && c.state !== 'done' && c.fork_completion_v1?.async_ack_sequence > 0).length === 1);
}
function retireCompletedPrompts(root) {
  for (const [id,prompt] of Object.entries(root.prompts)) if (prompt.generation_closed && !prompt.closed) {
    const launches=Object.values(root.children_v2.launches).filter(c => c.prompt_id === id);
    if (launches.length && launches.every(call => call.post_seen && Object.values(root.children_v2.rounds)
      .some(c => c.launch_sequence === call.sequence && c.state === 'done'))) prompt.closed=true;
  }
}
function pendingCount(root) {
  return Object.values(root.children_v2.launches).filter(call => includedPrompt(root,call.prompt_id)
    && (!call.post_seen || !currentRounds(root).some(c => c.launch_sequence === call.sequence && c.state === 'done'))).length;
}
function pendingGates(root) {
  const rows = Object.values(root.lifecycle_v2.gates).map(g => ({gate:g,agent_id:''}));
  for (const child of currentRounds(root)) for (const gate of Object.values(child.lifecycle_v2.gates))
    rows.push({gate,agent_id:child.agent_id});
  return rows.sort((a,b) => a.gate.sequence-b.gate.sequence).map(({gate:g,agent_id}) => ({kind:g.kind,
    request_id:g.request_id,tool_use_id:g.tool_use_id,tool_name:g.tool_name,at:g.at,
    ...(g.question_shape ? {question_shape:structuredClone(g.question_shape)} : {}), ...(agent_id ? {agent_id} : {})}));
}
function reconcile(root, sequence, at, touch = false) {
  if (root.unsupported || root.prompts[root.prompt_id]?.closed) return;
  root.state = pendingGates(root).length ? 'needs_input' : 'working';
  root.error = '';
  if (touch) { root.sequence=sequence; root.at=at; }
}
function snapshot(root, available, features = ['gates','children']) {
  const pending = pendingGates(root);
  return {mechanism_features:[...features], pending_gates:pending, needs_gate_kind:pending[0]?.kind || '',
    open_tool_count:Object.values(root.lifecycle_v2.calls).filter(c => !c.closed).length
      + currentRounds(root).reduce((n,c) => n+Object.values(c.lifecycle_v2.calls).filter(t => !t.closed).length,0),
    pending_child_count:pendingCount(root),
    native_children:currentRounds(root).sort((a,b) => a.round_sequence-b.round_sequence).map(c => ({agent_id:c.agent_id,
      launch_tool_use_id:c.parent_tool_use_id,prompt_id:c.prompt_id,round_sequence:String(c.round_sequence),
      launch_sequence:String(c.launch_sequence),native_sequence:String(c.sequence),native_state:available && !c.unsupported ? c.state : 'unknown',
      source_available:available && !c.unsupported,lifecycle_available:available && !c.unsupported,ownership:c.ownership,
      started_at:c.started_at,updated_at:new Date(c.at).toISOString(),completed_at:c.completed_at}))};
}

function reduce(root, hook, sequence, at, options) {
  const data=root.children_v2;
  const fail = error => { Object.assign(root,{unsupported:true,state:'unknown',error,sequence,at}); return {held:true}; };
  const relevant = ['SubagentStart','SubagentStop'].includes(hook.event) || !!(hook.agent_id || hook.parent_tool_use_id || hook.agent_type)
    || rootTool(hook) && hook.tool_name === 'Agent' && ['PreToolUse','PostToolUse','PostToolUseFailure'].includes(hook.event);
  if (!relevant) {
    if (options?.forkBackground && hook.event === 'Stop' && rootTool(hook)
      && hook.prompt_id === root.prompt_id && root.prompts[hook.prompt_id] && !root.prompts[hook.prompt_id].closed
      && !root.unsupported && !terminalReason(hook) && pendingCount(root)) {
      if (!ownedForkCensus(root,hook)) return fail('fork_background_census_unproved');
      if (!openCalls(root) && !Object.keys(root.lifecycle_v2.gates).length)
        root.prompts[hook.prompt_id].generation_closed=true;
    }
    if (options?.forkChildCompletion && hook.event === 'Stop' && rootTool(hook)
      && hook.prompt_id === root.prompt_id && root.prompts[hook.prompt_id] && !root.prompts[hook.prompt_id].closed
      && !root.unsupported && !terminalReason(hook)) {
      const forks=currentRounds(root).filter(c => forkEnabled(c,options) && c.state !== 'done');
      if (forks.length && emptyCensus(hook.background_census) && emptyCensus(hook.cron_census)
        && !openCalls(root) && !Object.keys(root.lifecycle_v2.gates).length) {
        for (const child of forks) {
          const f=child.fork_completion_v1;
          if (!child.unsupported && child.stop_seen && f.async_ack_sequence && f.self_stop_sequence
            && !openCalls(child) && !Object.keys(child.lifecycle_v2.gates).length) {
            f.root_confirmation_sequence=sequence; settle(root,child,sequence,at,options);
          }
        }
      }
    }
    if (hook.event === 'Stop' && hook.prompt_id === root.prompt_id && pendingCount(root)) {
      data.pending_stop={prompt_id:hook.prompt_id,sequence,at:new Date(at).toISOString()};
      if (!terminalReason(hook)) { reconcile(root,sequence,at,true); return {held:true,ignored:'stop_with_pending_children'}; }
    }
    return null;
  }
  // A closed generation cannot erase newly observed work by one of its
  // previously owned children. Only an exact known onset retry is diagnostic.
  if (options?.forkBackground && hook.event === 'PreToolUse' && hook.agent_id && root.prompts[hook.prompt_id]?.closed) {
    const owned=Object.values(data.rounds).filter(c => c.agent_id === hook.agent_id && c.prompt_id === hook.prompt_id);
    if (owned.length) {
      const child=owned.length === 1 ? owned[0] : null;
      const call=child?.lifecycle_v2.calls['call:' + hook.tool_use_id];
      const duplicate=call && /^[a-f0-9]{64}$/.test(call.input_sha256) && call.input_sha256 === hook.input_sha256
        && call.tool_name === hook.tool_name && (!hook.parent_tool_use_id || hook.parent_tool_use_id === child.parent_tool_use_id)
        && (!hook.agent_type || hook.agent_type === child.agent_type) && hook.run_in_background !== true && !hook.background_kind
        && hook.tool_display_name !== 'Monitor' && isDeepStrictEqual(call.question_shape,hook.question_shape)
        && call.question_input_projection === hook.question_input_projection && call.question_input_sha256 === hook.question_input_sha256;
      if (duplicate) return {ignored:'closed_child_onset_already_observed'};
      root.terminal_id='';root.terminal_at='';
      return fail('owned_child_activity_after_completion');
    }
  }
  if (root.prompts[hook.prompt_id]?.closed && ['SubagentStop','Stop','PostToolUse','PostToolUseFailure','PermissionRequest'].includes(hook.event))
    return {ignored:'closed_prompt_child_event'};
  if (!hook.prompt_id || !root.prompts[hook.prompt_id] || hook.prompt_id !== root.prompt_id
    && !(options?.forkBackground && includedPrompt(root,hook.prompt_id) && hook.agent_id)) return fail('child_prompt_identity_missing');
  if (root.prompts[hook.prompt_id].closed) return {ignored:'closed_prompt_child_event'};
  if (root.unsupported) return {held:true};
  if (rootTool(hook) && hook.tool_name === 'Agent') {
    const k=launchKey(hook.prompt_id,hook.tool_use_id), existing=data.launches[k];
    if (hook.event === 'PreToolUse') {
      if (!hook.tool_use_id || hook.run_in_background !== false) return fail('foreground_child_launch_unproved');
      if (existing) return existing.input_sha256 === (hook.input_sha256 || '') ? {ignored:'child_launch_already_observed'} : fail('child_launch_conflict');
      if (Object.keys(data.launches).length >= MAX_ROUNDS) return fail('child_round_capacity');
      const tracked=gates.reduce(root,hook,sequence,at,options);
      if (root.unsupported) return tracked;
      data.launches[k]={tool_use_id:hook.tool_use_id,prompt_id:hook.prompt_id,sequence,
        input_sha256:hook.input_sha256 || '',agent_id:'',post_seen:false};
      reconcile(root,sequence,at,true); return {child_launch_observed:true};
    }
    if (!existing || !existing.agent_id) return fail('child_start_missing');
    if (hook.event === 'PostToolUseFailure' || hook.is_interrupt === true || hook.tool_result?.interrupted === true
      || ['backgrounded_by_user','backgrounded_by_turn_abort','backgrounded_to_deliver_message','background_ends_with_final_response']
        .some(k => hook.tool_result?.[k] === true)
      || ['failed','error','cancelled','canceled','killed'].includes(hook.tool_result?.status)) return fail('child_result_not_completion');
    if (hook.tool_result?.agent_id && hook.tool_result.agent_id !== existing.agent_id) return fail('child_result_owner_conflict');
    if (existing.post_seen) return {ignored:'child_result_already_observed'};
    const tracked=gates.reduce(root,hook,sequence,at,options);
    if (root.unsupported) return tracked;
    existing.post_seen=true;
    const child=Object.values(data.rounds).find(c => c.launch_sequence === existing.sequence);
    if (forkEnabled(child,options)) {
      const f=child.fork_completion_v1,status=hook.tool_result?.status;
      if (!['async_launched','completed'].includes(status) || hook.tool_result?.agent_id !== child.agent_id)
        return fail('fork_launch_ack_unproved');
      if (status === 'completed') {
        if (hook.run_in_background !== false || !child.stop_seen || !f.empty_stop_sequence
          || openCalls(child) || Object.keys(child.lifecycle_v2.gates).length)
          return fail('fork_foreground_terminal_unproved');
        f.completed_ack_sequence=sequence;
      } else f.async_ack_sequence=sequence;
    }
    settle(root,child,sequence,at,options);
    reconcile(root,sequence,at,true); return {child_result_observed:true};
  }
  if (hook.event === 'SubagentStart') {
    if (!hook.agent_id || !ID.test(hook.agent_id)) return fail('child_identity_missing');
    if (hook.run_in_background === true || hook.background_kind || hook.tool_display_name === 'Monitor') return fail('foreground_child_launch_unproved');
    if (options?.forkBackground && currentRounds(root).some(c => c.agent_id === hook.agent_id
      && c.prompt_id !== hook.prompt_id && c.state !== 'done')) return fail('child_identity_conflict');
    const active=currentRounds(root).filter(c => c.agent_id === hook.agent_id && c.prompt_id === hook.prompt_id && c.state !== 'done');
    const unassigned=Object.values(data.launches).some(c => c.prompt_id === hook.prompt_id && !c.agent_id && !c.post_seen);
    if (active.length) return active.length === 1 && (hook.parent_tool_use_id || !unassigned)
      && (!hook.parent_tool_use_id || hook.parent_tool_use_id === active[0].parent_tool_use_id)
      && (!hook.agent_type || hook.agent_type === active[0].agent_type) ? {ignored:'child_start_already_observed'} : fail('child_identity_conflict');
    if (!hook.parent_tool_use_id && currentRounds(root).some(c => c.agent_id === hook.agent_id)) return fail('child_round_identity_ambiguous');
    const possible=Object.values(data.launches).filter(c => c.prompt_id === hook.prompt_id && !c.agent_id && !c.post_seen
      && (!hook.parent_tool_use_id || c.tool_use_id === hook.parent_tool_use_id));
    if (possible.length !== 1) return fail('child_launch_ambiguous');
    const launch=possible[0];
    if (Object.keys(data.rounds).length >= MAX_ROUNDS) return fail('child_round_capacity');
    launch.agent_id=hook.agent_id;
    data.rounds[roundKey(sequence)]={agent_id:hook.agent_id,agent_type:hook.agent_type || '',
      parent_tool_use_id:launch.tool_use_id,prompt_id:hook.prompt_id,round_sequence:sequence,launch_sequence:launch.sequence,
      ownership:hook.parent_tool_use_id ? 'explicit_parent_tool_use_id' : 'unique_pending_foreground_launch',
      state:'working',sequence,at,started_at:new Date(at).toISOString(),completed_at:'',stop_seen:false,
      unsupported:false,error:'',lifecycle_v2:gates.initial(),
      ...(options?.forkChildCompletion && hook.agent_type === 'fork' ? {fork_completion_v1:forkState()} : {})};
    reconcile(root,sequence,at,true);return {child_started:true};
  }
  const owners=currentRounds(root).filter(c => c.agent_id === hook.agent_id && c.prompt_id === hook.prompt_id && c.state !== 'done');
  if (owners.length !== 1) {
    const completed=currentRounds(root).some(c => c.agent_id === hook.agent_id && c.prompt_id === hook.prompt_id && c.state === 'done');
    return completed && ['SubagentStop','PostToolUse','PostToolUseFailure'].includes(hook.event)
      ? {ignored:'completed_child_event'} : fail('child_owner_unattributed');
  }
  const child=owners[0];
  if (!hook.parent_tool_use_id && currentRounds(root).filter(c => c.agent_id === hook.agent_id).length > 1)
    return fail('child_round_identity_ambiguous');
  if (hook.parent_tool_use_id && hook.parent_tool_use_id !== child.parent_tool_use_id) return fail('child_parent_identity_conflict');
  const forkTerminal=forkEnabled(child,options) && hook.event === 'SubagentStop';
  if (forkTerminal && !(options?.forkBackground ? ownedForkCensus(root,hook) : ownEndingCensus(hook,child)
    || emptyCensus(hook.background_census) && emptyCensus(hook.cron_census))) return fail('fork_terminal_census_unproved');
  if (hook.run_in_background === true || hook.background_kind || hook.tool_display_name === 'Monitor'
    || !forkTerminal && (hook.background_census?.count > 0 || hook.background_census?.items.length > 0)
    || hook.cron_census?.count > 0 || hook.cron_census?.items.length > 0
    || hook.event === 'PreToolUse' && ['Agent','Task','Monitor','CronCreate','CronDelete','CronList','ExitPlanMode'].includes(hook.tool_name))
    return fail('child_activity_not_implemented');
  if (forkEnabled(child,options) && hook.event === 'PostToolUseFailure') return fail('fork_child_tool_failure');
  if (forkEnabled(child,options) && child.stop_seen && hook.event === 'PreToolUse') return fail('fork_activity_after_terminal');
  if (hook.event === 'SubagentStop' || hook.event === 'Stop') {
    if (forkEnabled(child,options) && hook.event !== 'SubagentStop') return fail('fork_terminal_event_unproved');
    if (terminalReason(hook)) return fail('child_stop_not_completion');
    if (child.stop_seen) return {ignored:'child_stop_already_observed'};
    child.stop_seen=true;
    if (forkEnabled(child,options)) {
      const f=child.fork_completion_v1;f.self_stop_sequence=sequence;
      // Old WIP checkpoints have only the asynchronous fields. Admit no new
      // authority until an actually observed complete empty child census.
      f.completed_ack_sequence ||= 0;
      f.empty_stop_sequence=emptyCensus(hook.background_census) && emptyCensus(hook.cron_census) ? sequence : 0;
    }
    settle(root,child,sequence,at,options);reconcile(root,sequence,at,true);return {child_stop_observed:true};
  }
  if (hook.event === 'Notification' && Object.keys(child.lifecycle_v2.gates).length) return {ignored:'child_gate_notification'};
  if (hook.event === 'UserPromptSubmit') return {ignored:'child_prompt_already_observed'};
  const view={...child,prompts:{[child.prompt_id]:{sequence:child.launch_sequence,closed:false}}};
  const result=gates.reduce(view,hook,sequence,at,options);
  if (!result) return fail('child_activity_not_implemented');
  Object.assign(child,{state:view.state,unsupported:view.unsupported,error:view.error,sequence:view.sequence,at:view.at});
  if (child.unsupported) return fail(child.error);
  if (!result.ignored || ['tool_invocation_observed','tool_invocation_closed'].includes(result.ignored)) {
    child.sequence=sequence;child.at=at;settle(root,child,sequence,at,options);reconcile(root,sequence,at,true);
  }
  return {...result,child_event:true};
}

function settle(root, child, sequence, at, options) {
  const launch=root.children_v2.launches[launchKey(child.prompt_id,child.parent_tool_use_id)];
  child.sequence=sequence;child.at=at;
  if (child.stop_seen && launch.post_seen && !Object.keys(child.lifecycle_v2.gates).length
    && (!(options?.completionFence || forkEnabled(child,options)) || !openCalls(child))
    && (!forkEnabled(child,options) || child.fork_completion_v1.root_confirmation_sequence || completedForeground(child.fork_completion_v1))) {
    child.state='done';child.completed_at=new Date(at).toISOString();
  } else child.state=Object.keys(child.lifecycle_v2.gates).length ? 'needs_input' : 'working';
}

module.exports={initial,validate,pendingCount,pendingGates,reconcile,snapshot,reduce,ownedForkCensus,retireCompletedPrompts};
