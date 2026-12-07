'use strict';
// Supplementary identity for one observed local CLI Ask invocation. No source,
// task, currentness, native execution or body permission is minted here.
const { observeClaudeToolUse, permissionToolUseId } = require('./claude_tool_decision');
const F = require('./claude_cli310_fork_metadata');
const states = new WeakMap();
const ids = ['tool_use_id','toolUseId','toolUseID','tool_call_id','call_id'];
const token = v => typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(v);
const norm = k => k.replace(/[_-]/g,'').toLowerCase();
function scope(body, watch, currentPromptId) {
  try {
    F.inert(body); F.inert(watch);
    if (watch.kind !== 'ide_agent' || watch.provider !== 'claude' || watch.source !== 'local'
      || watch.surface !== 'cli' || !token(watch.session_id) || !token(body.agent_id)
      || !token(body.prompt_id) || currentPromptId !== body.prompt_id || typeof watch.workspace_path !== 'string' || !watch.workspace_path
      || typeof watch.transcript_path !== 'string' || !watch.transcript_path
      || body.session_id !== watch.session_id || body.cwd !== watch.workspace_path
      || body.transcript_path !== watch.transcript_path || watch.clear_cancelled) return null;
    F.aliases(watch,{sid:watch.session_id,cwd:watch.workspace_path,root:true,prompt:body.prompt_id});
    F.aliases(body,{sid:watch.session_id,childId:body.agent_id,cwd:watch.workspace_path,prompt:body.prompt_id});
    if(watch.lifecycle!=null){if(typeof watch.lifecycle!=='object'||Array.isArray(watch.lifecycle))return null;F.aliases(watch.lifecycle,{sid:watch.session_id,cwd:watch.workspace_path,root:true,prompt:body.prompt_id});}
    if(Object.hasOwn(body,'lifecycle') || Object.entries(body).some(([k,v])=>['tooluseid','toolcallid','callid'].includes(norm(k))&&v!==body.tool_use_id)) return null;
    if(Object.entries(body).some(([k,v])=>norm(k)==='toolname'&&v!=='AskUserQuestion'
      || norm(k)==='toolinput'&&k!=='tool_input'&&!require('node:util').isDeepStrictEqual(v,body.tool_input)))return null;
    if(Object.hasOwn(body,'provider')&&!['claude','claude-code'].includes(body.provider)||Object.hasOwn(body,'surface')&&body.surface!=='cli')return null;
    // A hook prompt ID is not a native USER UUID or an Agent call ID. Those
    // unmeasured hook namespaces cannot be guessed from the prompt string.
    if (Object.keys(body).some(k => ['queryid','queryuuid','nativequeryid','nativequeryuuid',
      'currentqueryid','currentqueryuuid','usermessageuuid','parentqueryid'].includes(norm(k)))) return null;
    const stable={...watch};
    // Delivery housekeeping and consent never change invocation identity. Body
    // consent/currentness is still checked independently at final publication.
    for(const k of ['last_seen_at','ordinary_content_optin','clear_gate','clear_event_name','clear_signal_at']) delete stable[k];
    return JSON.stringify([stable,body.agent_id,body.prompt_id]);
  } catch { return null; }
}
function questionHookIdentity(state,body,name,at,watch,explicitId,currentPromptId) {
  if (!state || typeof state !== 'object') return explicitId;
  if (name === 'UserPromptSubmit' || name === 'SessionStart') { states.delete(state); return explicitId; }
  const relevant=['PreToolUse','PermissionRequest','PostToolUse','PostToolUseFailure'].includes(name);
  if (!relevant) return explicitId;
  if (body.tool_name !== 'AskUserQuestion') {
    const old=states.get(state);
    if(old){observeClaudeToolUse(old.calls,body,name);if(name==='PermissionRequest')old.pending=null;}
    return explicitId;
  }
  const key=scope(body,watch,currentPromptId), validClock=Number.isSafeInteger(at)&&at>=0;
  let value=states.get(state);
  if (!key || !validClock) {
    const inferred=!!value?.pending;states.delete(state);
    return inferred&&name==='PostToolUse' ? '' : explicitId;
  }
  if (!value || value.watch!==watch || value.key!==key) {
    const inferred=!!value?.pending;
    value={watch,key,calls:[],first:new Map(),pending:null};states.set(state,value);
    if(inferred&&name==='PostToolUse') return '';
  }
  if(name==='PreToolUse') {
    // Only an actual native ID on an accepted preceding PreToolUse enters this
    // private index; a copied scratch DTO cannot restore it.
    if(explicitId && Object.keys(body.tool_input||{}).length===1 && Object.hasOwn(body.tool_input,'questions')
      && Buffer.byteLength(JSON.stringify(body.tool_input))<=65536) {
      observeClaudeToolUse(value.calls,body,name);
      if(!value.first.has(explicitId))value.first.set(explicitId,at);
      for(const id of value.first.keys())if(!value.calls.some(call=>call.tool_use_id===id))value.first.delete(id);
    }
    return explicitId;
  }
  if(name==='PermissionRequest') {
    value.pending=null;
    if(explicitId || ids.some(k=>Object.hasOwn(body,k))) return explicitId;
    const id=permissionToolUseId(value.calls,body),first=value.first.get(id);
    if(!id || !Number.isSafeInteger(first) || first>at) return '';
    value.pending={id,at};return id;
  }
  const pending=value.pending;
  // Native PostToolUse includes the invocation's questions plus result-only
  // answers/annotations. The native ID, own scope and preceding selected call
  // must all agree; result fields never identify a call by themselves.
  let matched=false;
  if(pending && name==='PostToolUse' && explicitId===pending.id && at>=pending.at
    && body.tool_input && Object.keys(body.tool_input).every(k=>['questions','answers','annotations'].includes(k))) {
    matched=permissionToolUseId(value.calls,{...body,tool_input:{questions:body.tool_input.questions}})===pending.id;
  }
  observeClaudeToolUse(value.calls,body,name);value.pending=null;
  return pending ? matched ? explicitId : '' : explicitId;
}
module.exports={questionHookIdentity};
