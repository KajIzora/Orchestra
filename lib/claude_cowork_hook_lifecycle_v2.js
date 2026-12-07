'use strict';

// Bounded invocation/gate state only. The bridge core owns SDK enrollment,
// receiver epochs, ordering, prompt boundaries, persistence and native leases.
const ID = /^[A-Za-z0-9_.:-]{1,200}$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const HASH = /^[a-f0-9]{64}$/;
const QUESTION_PROJECTION = 'ask-question-definition-v1';
const MAX_CALLS = 128;
const {isDeepStrictEqual} = require('node:util');
const {normalizeProjectedExtrasV2} = require('./claude_cowork_hook_metadata_v2.cjs');
const exact = (v, keys) => v && typeof v === 'object' && !Array.isArray(v)
  && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const key = id => 'call:' + id;
const initial = () => ({ calls: {}, gates: {} });
const optionalShape = (v, keys, stableGateInput = false) => !!v && typeof v === 'object'
  && exact(v, [...keys, ...(Object.hasOwn(v, 'question_shape') ? ['question_shape'] : []),
    ...(stableGateInput && Object.hasOwn(v, 'question_input_sha256') ? ['question_input_sha256'] : []),
    ...(stableGateInput && Object.hasOwn(v, 'question_input_projection') ? ['question_input_projection'] : [])])
  && (!Object.hasOwn(v, 'question_shape') || v.tool_name === 'AskUserQuestion'
    && normalizeProjectedExtrasV2({metadata_version:2, question_shape:v.question_shape}) !== null)
  && (!Object.hasOwn(v,'question_input_sha256') && !Object.hasOwn(v,'question_input_projection')
    || stableGateInput && v.tool_name === 'AskUserQuestion' && typeof v.question_input_sha256 === 'string'
      && HASH.test(v.question_input_sha256) && v.question_input_projection === QUESTION_PROJECTION);

function validate(value, maxSequence, {stableGateInput = false} = {}) {
  const order = n => Number.isSafeInteger(n) && n > 0 && n <= maxSequence;
  if (!exact(value, ['calls', 'gates']) || !exactMap(value.calls) || !exactMap(value.gates)
    || Object.keys(value.calls).length > MAX_CALLS || Object.keys(value.gates).length > MAX_CALLS) return false;
  for (const [k, call] of Object.entries(value.calls)) {
    if (!optionalShape(call, ['tool_use_id', 'tool_name', 'input_sha256', 'prompt_id', 'sequence', 'closed'],stableGateInput)
      || !ID.test(call.tool_use_id) || k !== key(call.tool_use_id) || !ID.test(call.tool_name)
      || call.input_sha256 !== '' && !HASH.test(call.input_sha256) || !UUID.test(call.prompt_id)
      || !order(call.sequence) || typeof call.closed !== 'boolean') return false;
  }
  for (const [k, gate] of Object.entries(value.gates)) {
    const call = value.calls[k];
    if (!optionalShape(gate, ['kind', 'request_id', 'tool_use_id', 'tool_name', 'prompt_id', 'sequence', 'at'])
      || !call || call.closed || gate.tool_use_id !== call.tool_use_id || gate.tool_name !== call.tool_name
      || gate.prompt_id !== call.prompt_id || !['question', 'permission'].includes(gate.kind)
      || gate.kind !== (call.tool_name === 'AskUserQuestion' ? 'question' : 'permission')
      || !order(gate.sequence) || gate.request_id !== 'cowork-hook-gate-' + gate.sequence
      || typeof gate.at !== 'string' || !Number.isFinite(Date.parse(gate.at))) return false;
  }
  return true;
}
function exactMap(v) { return !!v && typeof v === 'object' && !Array.isArray(v)
  && [Object.prototype, null].includes(Object.getPrototypeOf(v)); }

function snapshot(root) {
  const state = root.lifecycle_v2;
  const pending = Object.values(state.gates).sort((a, b) => a.sequence - b.sequence);
  return { mechanism_policy_version: 2,
    pending_gates: pending.map(({kind, request_id, tool_use_id, tool_name, at, question_shape}) =>
      ({kind, request_id, tool_use_id, tool_name, at, ...(question_shape ? {question_shape:structuredClone(question_shape)} : {})})),
    needs_gate_kind: pending[0]?.kind || '',
    open_tool_count: Object.values(state.calls).filter(call => !call.closed).length };
}

function reduce(root, hook, sequence, at, {stableGateInput = false} = {}) {
  if (!['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest'].includes(hook.event)) return null;
  const state = root.lifecycle_v2;
  const held = error => {
    Object.assign(root, {unsupported:true, state:'unknown', error, sequence, at});
    return {held:true};
  };
  // Late receipts from closed prompts are diagnostics, never an onset or a gate
  // closure for the current prompt. Unknown prompt ownership remains fail-closed.
  if (root.prompts[hook.prompt_id]?.closed) return {ignored:'closed_prompt_tool_event'};
  if (!hook.prompt_id || hook.prompt_id !== root.prompt_id || !root.prompts[hook.prompt_id])
    return held('tool_prompt_identity_missing');
  if (root.unsupported) return {held:true};
  const call = hook.tool_use_id && state.calls[key(hook.tool_use_id)];
  const stableQuestion = stableGateInput && hook.tool_name === 'AskUserQuestion';
  const stableMatches = c => c && HASH.test(c.question_input_sha256 || '')
    && hook.question_input_sha256 === c.question_input_sha256 && c.question_input_projection === QUESTION_PROJECTION
    && hook.question_input_projection === c.question_input_projection
    && isDeepStrictEqual(c.question_shape,hook.question_shape);
  const matches = c => c && c.prompt_id === hook.prompt_id && c.tool_name === hook.tool_name
    && (stableQuestion && ['PostToolUse','PostToolUseFailure'].includes(hook.event) ? stableMatches(c)
      : (!hook.input_sha256 || !c.input_sha256 || hook.input_sha256 === c.input_sha256)
        && (!stableQuestion || !hook.question_input_sha256 || stableMatches(c)));
  const touch = () => { root.sequence = sequence; root.at = at; };
  const open = c => {
    const k = key(c.tool_use_id);
    if (state.gates[k]) return {ignored:'gate_already_observed'};
    state.gates[k] = {kind:c.tool_name === 'AskUserQuestion' ? 'question' : 'permission',
      request_id:'cowork-hook-gate-' + sequence, tool_use_id:c.tool_use_id, tool_name:c.tool_name,
      prompt_id:hook.prompt_id, sequence, at:new Date(at).toISOString(),
      ...(c.question_shape ? {question_shape:structuredClone(c.question_shape)} : {})};
    root.state = 'needs_input'; root.error = ''; touch();
    return {gate_opened:true};
  };
  if (hook.event === 'PreToolUse') {
    if (!hook.tool_use_id || !hook.tool_name) return hook.tool_name === 'AskUserQuestion'
      ? held('question_invocation_identity_missing') : {ignored:'tool_identity_missing'};
    if (stableQuestion && (!HASH.test(hook.question_input_sha256 || '') || hook.question_input_projection !== QUESTION_PROJECTION))
      return held('stable_question_input_missing');
    if (call) {
      if (!matches(call) || call.input_sha256 !== (hook.input_sha256 || '')
        || JSON.stringify(call.question_shape) !== JSON.stringify(hook.question_shape)) return held('tool_invocation_conflict');
      return {ignored:'tool_already_observed'};
    }
    if (Object.keys(state.calls).length >= MAX_CALLS) return held('tool_invocation_capacity');
    const created = {tool_use_id:hook.tool_use_id, tool_name:hook.tool_name,
      input_sha256:hook.input_sha256 || '', prompt_id:hook.prompt_id, sequence, closed:false,
      ...(hook.question_shape ? {question_shape:structuredClone(hook.question_shape)} : {}),
      ...(stableQuestion ? {question_input_sha256:hook.question_input_sha256,question_input_projection:hook.question_input_projection} : {})};
    state.calls[key(created.tool_use_id)] = created;
    return hook.tool_name === 'AskUserQuestion' ? open(created) : {ignored:'tool_invocation_observed'};
  }
  if (hook.event === 'PermissionRequest') {
    if (hook.tool_use_id) {
      if (!matches(call)) return held('gate_invocation_unattributed');
      return call.closed ? {ignored:'closed_invocation_gate'} : open(call);
    }
    if (stableQuestion && hook.question_input_sha256) {
      const candidates=Object.values(state.calls).filter(c => c.prompt_id === hook.prompt_id
        && c.tool_name === hook.tool_name && stableMatches(c));
      return candidates.length === 1 ? candidates[0].closed ? {ignored:'closed_invocation_gate'} : open(candidates[0])
        : held('gate_invocation_unattributed');
    }
    if (stableQuestion && hook.input_sha256) return held('stable_question_input_missing');
    if (!hook.input_sha256 && hook.tool_name === 'AskUserQuestion'
      && Object.values(state.gates).some(g => g.kind === 'question' && g.prompt_id === hook.prompt_id))
      return {ignored:'question_gate_notification'};
    // A digest is not an invocation ID. An earlier identical closed call makes
    // a late request ambiguous too; never attach it to whichever sibling is open.
    const candidates = hook.input_sha256 ? Object.values(state.calls).filter(c =>
      c.prompt_id === hook.prompt_id && c.tool_name === hook.tool_name && c.input_sha256 === hook.input_sha256) : [];
    return candidates.length === 1 ? candidates[0].closed ? {ignored:'closed_invocation_gate'} : open(candidates[0])
      : held('gate_invocation_unattributed');
  }
  if (!call) return {ignored:'post_without_invocation'};
  if (!matches(call)) return held('tool_invocation_conflict');
  if (call.closed) return {ignored:'tool_already_closed'};
  call.closed = true;
  const k = key(call.tool_use_id);
  if (!state.gates[k]) return {ignored:'tool_invocation_closed'};
  delete state.gates[k];
  root.state = Object.keys(state.gates).length ? 'needs_input' : 'working';
  root.error = ''; touch();
  return {gate_closed:true};
}

module.exports = { initial, validate, snapshot, reduce };
