'use strict';
// Headers of a root CLI human prompt, not prompt/answer contents. Source-host
// aliases are exact on SSH and local; child and synthetic identities fail closed.
const { dataSignature } = require('./claude_plugin_context_window_protocol');
const { classifyClaudePromptOrigin, isClaudeTaskNotificationBody } = require('./done_detection');
const GUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
function rootHeaders(value, watch, prompt) {
  const host = watch.source === 'ssh' ? watch.host || watch.remote_host : '';
  function walk(row, depth = 0) {
    if (!row || typeof row !== 'object') return true;
    if (depth > 8) return false;
    for (const [key, x] of Object.entries(row)) {
      if (['prompt', 'prompt_preview', 'last_user_preview'].includes(key)) continue;
      const k = key.toLowerCase().replace(/[_-]/g, '');
      if (['agentids','nativeagentids','subagentids','childids','taskids'].includes(k) && x != null && (!Array.isArray(x) || x.length)) return false;
      if (['hostids','hosts','remotehosts','sourcehosts','executionhosts'].includes(k) && x != null
        && (!Array.isArray(x) || x.some(v => host ? v !== host : !['','local','localhost'].includes(v)))) return false;
      if (['sessionids','sessionuuids','nativesessionids'].includes(k) && x != null && (!Array.isArray(x) || x.some(v => v !== watch.session_id))) return false;
      if (['queryids','promptids'].includes(k) && x != null && (!Array.isArray(x) || x.some(v => v !== prompt))) return false;
      if (['sessionid','sessionuuid','nativesessionid','sdksessionid'].includes(k) && x != null && x !== watch.session_id) return false;
      if (['promptid','nativepromptid','queryid','promptoriginquery','lasthumanpromptid'].includes(k) && x != null && x !== prompt) return false;
      if (['host','hostname','remotehost','sourcehost','originhost','executionhost','sshtarget','sshhost'].includes(k)
        && x != null && (host ? x !== host : !['','local','localhost'].includes(x))) return false;
      if (['source','executionsource','originsource','executionmode','executionroute'].includes(k)
        && x != null && (host ? x !== 'ssh' : !['','local'].includes(x))) return false;
      if (['transcriptpath','sessionpath'].includes(k) && x != null && x !== watch.transcript_path) return false;
      if (['cwd','workspacepath','root'].includes(k) && x != null && x !== watch.workspace_path) return false;
      if (['eventname','hookeventname'].includes(k) && x != null && x !== 'UserPromptSubmit') return false;
      if (['agentid','nativeagentid','subagentid','childid','parentagentid','parenttaskid','parentsessionid','parenttooluseid','teamname'].includes(k) && x != null && x !== '') return false;
      if (['ismeta','isvirtual','isreplay','issidechain','background','scheduled','isbackgroundagent'].includes(k) && x != null && x !== false) return false;
      if (['sourceavailable','metadataenabled','metadataallowed','metadataconsent'].includes(k) && x !== true) return false;
      if (k === 'sourcerefused' && x !== false) return false;
      if (['promptsource','turnorigin'].includes(k) && x != null && !['human','user','typed'].includes(x)) return false;
      if (k === 'origin' && x?.kind != null && !['human','user'].includes(x.kind)) return false;
      if (!walk(x, depth + 1)) return false;
    }
    return true;
  }
  return walk(value);
}
function nativeRootPrompt(watch, body, snapshot) {
  try {
    // Reject getters/proxies before inspecting or copying any supplied headers.
    dataSignature(watch); dataSignature(body); dataSignature(snapshot);
    const prompt = body.prompt_id || body.promptId;
    return GUID.test(prompt || '') && GUID.test(watch.session_id || '')
      && rootHeaders(watch, watch, prompt) && rootHeaders(body, watch, prompt) && rootHeaders(snapshot, watch, prompt)
      && (body.event_name || body.hook_event_name) === 'UserPromptSubmit'
      && snapshot.event_name === 'UserPromptSubmit' && snapshot.generating === true && snapshot.source_available !== false
      && body.session_id === watch.session_id && snapshot.session_id === watch.session_id
      && body.transcript_path === watch.transcript_path && snapshot.transcript_path === watch.transcript_path
      && (body.cwd || body.workspace_path) === watch.workspace_path
      && snapshot.last_human_prompt_id === prompt && snapshot.prompt_origin_query === prompt
      && typeof body.prompt === 'string' && body.prompt.length > 0 && Buffer.byteLength(body.prompt) <= 1024 * 1024
      && !body.tool_name && !snapshot.gate_tool_name && !snapshot.completion_callback_pending
      && !isClaudeTaskNotificationBody(body) && classifyClaudePromptOrigin(body, snapshot.prompt_origin_crons || []).origin === 'human';
  } catch { return false; }
}
function resumedWatch(watch, linkedAt) {
  const next = JSON.parse(dataSignature(watch));
  Object.assign(next, { clear_gate: null, clear_reason: null, clear_signal_at: null, clear_event_name: null,
    clear_tool_use_id: null, clear_session_id: null, clear_cancelled: false, clear_cancelled_at: null,
    ask_question_hint: false, ask_question_hint_at: null, hook_completion_hint: false,
    hook_completion_hint_at: null, completion_hint_at: null });
  // The stock re-arm keeps the link's own instant just before linked_at moves (lib/watch_link_epoch.js, Megalist O47),
  // in the same key order: the signature compares bytes.
  require('./watch_link_epoch').keepWatchFirstLink(next);
  next.linked_at = linkedAt;
  for (const k of ['cursor_child_permission_pause','cursor_child_permission_clear','codex_child_gate_agent_id',
    'clear_cancel_source','producer_gone','agy_done_basis','codex_done_turn_id','hook_hint_floor_at']) delete next[k];
  return next;
}
module.exports = { nativeRootPrompt, resumedWatch };
