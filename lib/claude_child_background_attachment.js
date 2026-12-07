'use strict';
// SDK299 child source only. These facts close an already-observed own background
// launch; they never admit a child, create a job, or infer process liveness.
const child = require('./claude_child_handback');
const { isDeepStrictEqual } = require('node:util');
const nativeBuild=v=>typeof v==='string'&&v.length>0&&v.length<=200&&!/[\x00-\x20\x7f]/.test(v);
const sameBuild=(a,b)=>!nativeBuild(a)||!nativeBuild(b)||a===b;
const token = x => typeof x === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(x);
const plain = x => x && typeof x === 'object' && !Array.isArray(x);
const exact = (x, keys) => plain(x) && Object.keys(x).length === keys.length && keys.every(k => Object.hasOwn(x,k));
const localWatch = w => w?.kind==='ide_agent'&&w.provider==='claude'&&w.surface==='desktop'&&w.source==='local'
  &&['host','remote_host','remoteHost','hostname','source_host'].every(k=>!Object.hasOwn(w,k)||w[k]===''||(k==='host'&&w[k]===null));
const blocks = r => Array.isArray(r?.message?.content) ? r.message.content : [];
const escape = x => x.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
function terminalPrompt(p) {
  return `<task-notification>\n<task-id>${p.id}</task-id>\n<tool-use-id>${p.toolId}</tool-use-id>\n<output-file>${p.output}</output-file>\n<status>completed</status>\n<summary>Background command "${escape(p.command)}" completed (exit code 0)</summary>\n</task-notification>`;
}
// Desktop now delivers a child-owned shell result as a system USER row.
function desktopShellNoticeText(row) {
  const origin = row?.origin;
  const value = row?.message?.content;
  if (row?.type !== 'user' || row.isMeta !== true || !exact(origin, ['kind', 'producer'])
    || origin.kind !== 'task-notification' || origin.producer !== 'session-task'
    || row.message?.role !== 'user' || typeof value !== 'string'
    || !token(row.promptId) || !token(row.uuid) || !token(row.parentUuid)) return null;
  const prefix = require('./claude_cli310_fork_metadata').BACKGROUND_NOTICE_PREFIX;
  if (!value.startsWith(prefix)) return null;
  const text = value.slice(prefix.length);
  return Array.isArray(row.joinedNoticeLengths) && row.joinedNoticeLengths.length === 1
    && row.joinedNoticeLengths[0] === text.length
    && Array.isArray(row.joinedNoticeOwn) && row.joinedNoticeOwn.length === 1 && row.joinedNoticeOwn[0] === true
    && Array.isArray(row.joinedNoticeRunIds) && row.joinedNoticeRunIds.length === 1
    && token(row.joinedNoticeRunIds[0]) ? text : null;
}
function launchedResult(p) { return `Command running in background with ID: ${p.id}. Output is being written to: ${p.output}. `; }

// The local plug-in's callback is an own system USER in the same physically
// acquired child prefix, joined to the actual Bash use/result of its first turn.
function pluginShellWake(entries, context) {
  const watch = context.watchTracking;
  if (watch?.surface !== 'plugin' || watch.source !== 'local' || context.host || !Array.isArray(entries)
    || entries.length > 10000 || entries.some(entry => !entry?.record)) return null;
  const records = entries.map(entry => entry.record), indexed = new Map();
  for (const record of records) if (record.uuid) {
    if (!token(record.uuid) || indexed.has(record.uuid)) return null;
    indexed.set(record.uuid, record);
  }
  const { matchesClaudeBackgroundSourceHeaders } = require('./claude_tool_decision');
  const own = (record, prompt, notice = false) => {
    if (!child.ownEnvelope(record,context) || record.entrypoint !== 'claude-vscode'
      || record.cwd !== watch.workspace_path || record.userType !== 'external') return false;
    const { message, origin, sourceToolAssistantUUID, permissionDecision, attachment, ...headers } = record;
    if (origin != null && !notice) return false;
    if (sourceToolAssistantUUID != null && (record.type !== 'user' || sourceToolAssistantUUID !== record.parentUuid
      || !blocks(record).some(block => block.type === 'tool_result'))) return false;
    if (attachment != null && (record.type !== 'attachment' || !['hook_non_blocking_error','prompt_snapshot',
      'deferred_tools_delta','agent_listing_delta','mcp_instructions_delta'].includes(attachment.type))) return false;
    if (permissionDecision != null && (record.type !== 'user' || !exact(permissionDecision,['decision','source','reasonType','ruleSource'])
      || permissionDecision.decision !== 'accept')) return false;
    const scope = {prompt,childId:context.childId,phase:'result'};
    if (!matchesClaudeBackgroundSourceHeaders(headers, watch, scope)) return false;
    if (message === undefined) return true;
    if (!plain(message)) return false;
    const { content, ...messageHeaders } = message;
    return matchesClaudeBackgroundSourceHeaders(messageHeaders, watch, scope);
  };
  const first = records[0], callback = records.findLast(record => record.type === 'user' && !blocks(record).some(b => b.type === 'tool_result'));
  const initial = first?.promptId, query = callback?.promptId, text = desktopShellNoticeText(callback);
  if (!text || first?.type !== 'user' || first.message?.role !== 'user' || first.isMeta === true
    || !token(initial) || initial === query || !own(first,initial) || !own(callback,query,true)) return null;
  let header;
  try { header = require('./claude_cli310_fork_metadata').taskNoticeHeader(text); }
  catch { return null; }
  const {childId:job, parentToolUseId:toolId, outputFile:output} = header;
  if (!output.endsWith(`/${context.parentSessionId}/tasks/${job}.output`)) return null;
  const before = records.slice(0, records.indexOf(callback));
  const uses = before.flatMap(record => blocks(record).filter(block => block.type === 'tool_use' && block.id === toolId).map(block => ({record,block})));
  const results = before.flatMap(record => blocks(record).filter(block => block.type === 'tool_result' && block.tool_use_id === toolId).map(block => ({record,block})));
  if (uses.length !== 1 || results.length !== 1) return null;
  const [use] = uses, [result] = results;
  const { input, ...callHeaders } = use.block;
  const { content:resultText, ...resultHeaders } = result.block;
  const toolScope = {prompt:initial,childId:context.childId,toolId,toolName:'Bash',phase:'result'};
  if (use.record.type !== 'assistant' || use.record.message?.role !== 'assistant' || !own(use.record,initial)
    || use.block.name !== 'Bash' || !exact(use.block.caller,['type']) || use.block.caller.type !== 'direct'
    || !matchesClaudeBackgroundSourceHeaders(callHeaders,watch,toolScope)
    || input?.run_in_background !== true || typeof input.command !== 'string' || !input.command.trim()
    || result.record.type !== 'user' || result.record.message?.role !== 'user' || !own(result.record,initial)
    || result.record.promptId !== initial || result.record.parentUuid !== use.record.uuid
    || result.record.sourceToolAssistantUUID !== use.record.uuid || result.block.is_error !== false
    || !matchesClaudeBackgroundSourceHeaders(resultHeaders,watch,toolScope)
    || typeof resultText !== 'string' || !resultText.startsWith(launchedResult({id:job,output}))
    || text !== terminalPrompt({id:job,toolId,output,command:input.description || input.command})) return null;
  const positions = new Map(before.map((record,index)=>[record,index]));
  const callbackAt = Date.parse(callback.timestamp);
  let node = indexed.get(callback.parentUuid), interim = null, position = before.length;
  for (let seen = 0; node && seen < before.length; seen++) {
    const previous = positions.get(node);
    if (!own(node,initial) || previous == null || previous >= position) return null;
    if (node === result.record) return interim && Date.parse(node.timestamp) <= interim.interimAt
      && interim.interimAt < callbackAt ? {job,toolId,initial,query,input,at:callbackAt,...interim} : null;
    if (node.type === 'assistant' && node.message?.stop_reason === 'end_turn') {
      const [message] = blocks(node);
      if (interim || blocks(node).length !== 1 || !exact(message,['type','text']) || message.type !== 'text'
        || typeof message.text !== 'string' || !message.text.trim()) return null;
      interim = {interimText:message.text,interimAt:Date.parse(node.timestamp)};
    }
    node = indexed.get(node.parentUuid);
    position = previous;
  }
  return null;
}

function matchesPluginShellWake(native, episode) {
  return !!native && native.job === episode.job && native.toolId === episode.launch?.body.tool_use_id
    && native.initial === episode.launch.body.prompt_id && native.query === episode.prompt
    && native.interimText === episode.interimText && native.interimAt <= episode.interimAt
    && native.at > episode.stopAt && native.at <= episode.at
    && isDeepStrictEqual(native.input, episode.launch.body.tool_input);
}
function collectKnown(entries, context, version, entrypoint) {
  // A remote child is accepted only with an explicit remote physical-prefix lease stamp of its own host.
  const host = context?.host || '';
  if (!context || host && (!token(host) || context.remoteStamp?.host !== host) || !host && context.remoteStamp
      || !token(context.childId) || !token(context.parentSessionId)
      || !Number.isSafeInteger(context.lastReadAt) || !Array.isArray(entries) || !entries.length || entries.length > 10000) return [];
  let round=null, calls=new Map(), invalid=new Set(), ancestors=new Set(), contextUuid=null;
  const desktop = entrypoint === 'claude-desktop';
  const seen = new Map();
  const terminals=[],invalidCompleted=new Set();
  const invalidate=id=>{invalid.add(id);if(round)invalidCompleted.add(round.id+'\0'+id);};
  for(const e of entries) {
    const r=e?.record, at=Date.parse(r?.timestamp||'');
    if (desktop && round && child.sdkRequestMetadata(r, context, {entrypoint,version,roundAt:round.at})) continue;
    if(!child.ownEnvelope(r,context) || !token(r?.uuid)
      || !Number.isSafeInteger(at) || at>context.lastReadAt || !sameBuild(r.version,version)
      || r.entrypoint!==entrypoint || r.userType!=='external'
      ||Object.hasOwn(r,'source_host')&&r.source_host!==host||Object.hasOwn(r,'source')&&r.source!==(host?'ssh':'local')
      ||['remoteHost','hostname'].some(k=>Object.hasOwn(r,k)&&r[k]!==host)
      ||['parentToolUseID','parentToolUseId'].some(k=>Object.hasOwn(r,k)
        &&(!token(context.parentToolUseId)||r[k]!==context.parentToolUseId))) return [];
    if(['user','assistant'].includes(r.type) && r.message?.role!==r.type) return [];
    if (desktop && r.type === 'user' && r.isMeta === true) {
      const text = desktopShellNoticeText(r);
      if (!text || !round || r.cwd !== round.cwd || r.promptId === round.id || !ancestors.has(r.parentUuid)) return [];
      const matches = [...calls.values()].filter(job => job.resultValid && !invalid.has(job.toolId)
        && text === terminalPrompt({...job, command:job.description || job.command}));
      if (matches.length !== 1) return [];
      const job = matches[0];
      let afterResult = false, afterHandback = false;
      for (let node = seen.get(r.parentUuid), remaining = seen.size; node && remaining > 0;
        node = seen.get(node.parentUuid), remaining--) {
        if (node.uuid === job.resultUuid) { afterResult = true; break; }
        if (node.type === 'assistant' && node.message?.stop_reason === 'end_turn') afterHandback = true;
      }
      if (!afterResult || !afterHandback || at < job.resultAt) return [];
      terminals.push({...job, terminalUuid:r.uuid, terminalAt:at, terminalQuery:r.promptId});
      round={id:r.promptId,cwd:r.cwd,at};calls=new Map();invalid=new Set();ancestors=new Set([r.uuid]);
      seen.set(r.uuid, r);
      continue;
    }
    if (seen.has(r.uuid)) return [];
    seen.set(r.uuid, r);
    const isHuman=r.type==='user'&&!blocks(r).some(b=>b?.type==='tool_result')&&!(entrypoint==='claude-vscode'&&r.isMeta===true);
    if(isHuman) {
      if(r.isMeta===true||r.isCompactSummary===true||!token(r.promptId)
        || Object.hasOwn(r,'prompt_id')&&r.prompt_id!==r.promptId) return [];
      round={id:r.promptId,cwd:r.cwd,at};calls=new Map();invalid=new Set();ancestors=new Set([r.uuid]);
      if(typeof round.cwd!=='string'||!child.cwdFromRecord(r,context))return [];
      continue;
    }
    if(entrypoint==='claude-vscode'&&round&&ancestors.size===1&&r.type==='attachment'&&r.attachment?.type==='session_context'
      &&exact(r.attachment,['type','context'])&&plain(r.attachment.context)&&r.cwd===round.cwd
      &&token(r.parentUuid)&&!Object.hasOwn(r,'message')&&!Object.hasOwn(r,'tool_use_id')&&!Object.hasOwn(r,'sourceToolAssistantUUID')){contextUuid=r.uuid;ancestors.add(r.uuid);continue;}
    if(!round||(['user','assistant'].includes(r.type)||r.attachment?.type==='queued_command')&&r.cwd!==round.cwd||(r.promptId!=null&&r.promptId!==round.id)
      ||(r.prompt_id!=null&&r.prompt_id!==round.id)||!ancestors.has(r.parentUuid)) return [];
    ancestors.add(r.uuid);
    if(r.type==='assistant') for(const block of blocks(r)) {
      if(block?.type!=='tool_use'||block.name!=='Bash'||block.input?.run_in_background!==true)continue;
      const id=block.id;
      if(!token(id)||calls.has(id)||invalid.has(id)){calls.delete(id);invalidate(id);continue;}
      if(calls.size>=256)return [];
      if(!exact(block.caller,['type'])||block.caller.type!=='direct'||!plain(block.input)
        ||typeof block.input.command!=='string'||!block.input.command.trim()||block.input.command.length>16384
        ||['agentId','agent_id','sessionId','session_id','parent_tool_use_id'].some(k=>Object.hasOwn(block,k)))continue;
      calls.set(id,{...(entrypoint==='claude-vscode'?{contextUuid}:{}),toolId:id,command:block.input.command,description:typeof block.input.description==='string'?block.input.description:'',cwd:round.cwd,callUuid:r.uuid,callAt:at,round:round.id});
    }
    if(r.type==='user') for(const block of blocks(r)) {
      const p=calls.get(block?.tool_use_id);
      if(block?.type!=='tool_result'||!p)continue;
      if(p.resultAt!=null){invalidate(p.toolId);continue;}
      p.resultAt=at;
      if(Object.hasOwn(block,'is_error')&&block.is_error!==false||typeof block.content!=='string'
        ||r.parentUuid!==p.callUuid||r.sourceToolAssistantUUID!==p.callUuid||r.promptId!==p.round||at<p.callAt)continue;
      const m=/^Command running in background with ID: ([A-Za-z0-9_-]{1,100})\. Output is being written to: (\S+)\. /.exec(block.content);
      if(!m)continue;
      if(!m[2].endsWith(`/${context.parentSessionId}/tasks/${m[1]}.output`)
        &&!/^~\/\.signal-bank\/replay\/path_[a-f0-9]{12}(?:\.output)?$/.test(m[2]))continue;
      Object.assign(p,{id:m[1],output:m[2],resultUuid:r.uuid,resultValid:true});
    }
    if(r.type!=='attachment'||r.attachment?.type!=='queued_command')continue;
    const a=r.attachment;
    if(a.commandMode!=='task-notification'||!exact(a.origin,['kind','producer'])
      ||a.origin.kind!=='task-notification'||a.origin.producer!=='session-task'
      ||r.renderedRole!=='system'||a.timestamp!==r.timestamp
      ||!token(a.source_uuid)||!token(a.delivery_id)||!token(a.runId)
      ||typeof a.prompt!=='string')continue;
    for(const p of calls.values()) {
      if(!p.resultValid||invalid.has(p.toolId)||at<p.resultAt||a.prompt!==terminalPrompt(p))continue;
      if(terminals.some(t=>t.round===p.round&&t.toolId===p.toolId)){invalidate(p.toolId);continue;}
      terminals.push({...p,terminalUuid:r.uuid,terminalAt:at});
    }
  }
  return terminals.filter(p=>!invalidCompleted.has(p.round+'\0'+p.toolId));
}
// Privacy projection only; runtime inputs retain their measured Desktop299 scope on local/leased SSH sources.
function collect(entries,context){const version=entries?.map(e=>e?.record?.version).find(nativeBuild);return collectKnown(entries,context,version,'claude-desktop');}
function collectForPrivacy(entries,context){
  const first=entries?.find(e=>e?.record?.type==='user')?.record;
  if(first?.entrypoint!=='claude-vscode')return collect(entries,context);
  // The measured SDK300 privacy envelope remains local; SSH runtime support is Desktop299 only.
  if(context?.host||context?.remoteStamp)return [];
  const checked={...context};child.collect(entries,checked);
  if(checked.claudeHandback?.invalidSource)return [];
  const own=[];
  for(const e of entries){const r=e?.record;
    if(!child.ownEnvelope(r,context)){
      if(!['api-request-shape','api-request-blob','api-request'].includes(r?.type))return [];
      continue; // The complete source above already validated each metadata envelope.
    }
    if(!['user','assistant','attachment'].includes(r.type))return [];
    if(r.type==='user'&&r.isMeta===true&&blocks(r).some(b=>b?.type!=='text'))return [];
    if(r.type==='attachment'&&r.attachment?.type==='queued_command'
      &&!exact(r.attachment,['type','prompt','source_uuid','delivery_id','commandMode','origin','runId','timestamp']))return [];
    for(const b of blocks(r))if(b?.type==='tool_use'&&b.name==='Bash'&&b.input?.run_in_background===true){
      const v=b.input;if(!plain(v)||Object.keys(v).some(k=>!['command','timeout','run_in_background','description'].includes(k))
        ||Object.hasOwn(v,'timeout')&&(!Number.isSafeInteger(v.timeout)||v.timeout<=0||v.timeout>600000)
        ||Object.hasOwn(v,'description')&&(typeof v.description!=='string'||v.description.length>512))return [];
    }
    own.push(e);
  }
  return collectKnown(own,context,own.map(e=>e.record?.version).find(nativeBuild),'claude-vscode');
}
function inputs(entries,context) {
  const offset=context?.nativeClockOffset||0;
  return collect(entries,context).flatMap(p=>{
    const nowMs=context.host?null:p.terminalAt-offset; // SSH was cut: a remote record has no local clock
    if(!Number.isFinite(nowMs))return [];
    return [{
    event:{name:'TaskNotification',body:{session_id:context.parentSessionId,source_host:context.host||'',agent_id:context.childId,
      task_notification:{id:p.id,status:'completed'}}},
    options:{nowMs,source:'transcript'},
    launch:{id:p.id,agent_id:context.childId,command:p.command},
  }];});
}
function matchesTask(input,task) {
  return !!(task&&input?.launch&&task.id===input.launch.id&&task.agent_id===input.launch.agent_id
    &&task.command===input.launch.command&&task.started_ms<=input.options.nowMs);
}
module.exports={collect,collectForPrivacy,inputs,matchesTask,terminalPrompt,launchedResult,localWatch,pluginShellWake,matchesPluginShellWake};
