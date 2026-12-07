'use strict';
// Content enrichment only. Native hook/roster admission and terminal state remain independent.
const nativeBuild=v=>typeof v==='string'&&v.length>0&&v.length<=200&&!/[\x00-\x20\x7f]/.test(v);
const sameBuild=(a,b)=>!nativeBuild(a)||!nativeBuild(b)||a===b;
const text = v => typeof v === 'string' && v.trim() === v && v.length > 0 ? v : '';
const blocks = r => Array.isArray(r?.message?.content) ? r.message.content : [];
const sameAliases = (r, keys, expected) => keys.some(k => Object.hasOwn(r, k))
  && keys.every(k => !Object.hasOwn(r, k) || r[k] === expected);
function ownEnvelope(r, context) {
  return !!(r && context?.childId && context?.parentSessionId
    && sameAliases(r, ['agentId','agent_id','subagentId','subagent_id'], context.childId)
    && sameAliases(r, ['sessionId','session_id'], context.parentSessionId)
    && (!Object.hasOwn(r,'parent_tool_use_id') || r.parent_tool_use_id === context.parentToolUseId)
    && r.isSidechain === true && Number.isFinite(Date.parse(r.timestamp))
    && (!Number.isFinite(context.lastReadAt) || Date.parse(r.timestamp)<=context.lastReadAt)
    && ['host','remote_host'].every(k => !Object.hasOwn(r,k) || r[k] === (context.host || '')));
}
function ownRecord(r, context) { return ownEnvelope(r,context) && ['user','assistant'].includes(r.type) && r.message?.role===r.type; }
function cwdFromRecord(r, context) {
  const cwd = r?.cwd;
  return ownRecord(r,context) && typeof cwd === 'string' && (cwd.startsWith('/') || /^~\/\.signal-bank\/replay\/path_[0-9a-f]{12}$/.test(cwd))
    && cwd.length <= 4096 && !/[\x00-\x1f\x7f]/.test(cwd) ? cwd : '';
}
function successfulResult(b) {
  if (b?.type !== 'tool_result' || Object.hasOwn(b,'is_error') && b.is_error !== false) return false;
  const c = typeof b.content === 'string' ? b.content
    : Array.isArray(b.content) && b.content.length === 1 && b.content[0]?.type === 'text'
      && Object.keys(b.content[0]).every(k => ['type','text'].includes(k)) ? b.content[0].text : null;
  try { const p=JSON.parse(c); return p?.success===true && p.message==='Report delivered to your caller.'
    && Object.keys(p).length===2; } catch { return false; }
}
// Identity spellings already recognized by the Claude source/privacy readers.
// Normalize spelling, never values; opaque content is not recursively inspected.
function scopeAliasKind(key) {
  const k=key.replace(/[_-]/g,'').toLowerCase();
  if(['sessionid','parentsessionid'].includes(k))return 'sess';
  if(['agentid','subagentid','childid'].includes(k))return 'agent';
  if(k==='parenttooluseid')return 'tool';
  if(['host','hostid','sshtarget','sshhost','remotehost','hostname','remotehostid','sourcehost','sourcehostid','originhost','originhostid','executionhost','executionhostid'].includes(k))return 'host';
  if(['source','executionsource','originsource','executionmode','executionkind','executionroute'].includes(k))return 'route';
  if(['parentagentid','parenttaskid'].includes(k))return 'unresolved';
  return '';
}
function scopeAliasesValid(record,context) {
  return Object.entries(record).every(([key,value])=>{
    const kind=scopeAliasKind(key);
    if(!kind)return true;
    const expected=kind==='sess'?context.parentSessionId:kind==='agent'?context.childId
      :kind==='tool'?context.parentToolUseId:kind==='host'?context.host:kind==='route'?'ssh':undefined;
    // A present caller alias requires independently bound caller authority.
    return typeof expected==='string'&&expected.length>0&&value===expected;
  });
}
// SDK300 records API request diagnostics alongside execution rows. Their hashes
// are opaque labels, never execution/content authority; only the measured closed
// envelope may be ignored. Foreign or execution-shaped records still poison the pair.
function selectedSshCli(context,state) {
  const w = context.watchTracking;
  return state.entrypoint === 'sdk-cli' && !!context.host
    && w?.kind === 'ide_agent' && w.provider === 'claude' && w.source === 'ssh' && w.surface === 'cli'
    && w.session_id === context.parentSessionId && w.host === context.host;
}
function selectedLocalDesktop(context,state) {
  const w=context.watchTracking;
  return state.entrypoint==='claude-desktop'&&!context.host
    && w?.kind==='ide_agent'&&w.provider==='claude'&&['desktop','claude-code-desktop'].includes(w.surface)
    && w.source==='local'&&!w.host&&!w.remote_host&&!w.remoteHost&&!w.source_host
    && !w.source_kind&&w.stream_optin!==false
    && ['',null,undefined,'local'].includes(w.execution_mode)&&w.session_id===context.parentSessionId;
}
function desktopSdkPrefix(first, context) {
  return selectedLocalDesktop(context,first||{})&&first.type==='user'
    && Object.hasOwn(first,'parentUuid')&&!!context.watchTracking.workspace_path;
}
function leasedDesktopMetadata(first, context, stamp) {
  const w = context.watchTracking;
  return first?.entrypoint === 'claude-desktop' && first.type === 'user'
    && Object.hasOwn(first, 'parentUuid') && !!w?.workspace_path
    && w.kind === 'ide_agent' && w.provider === 'claude' && ['desktop', 'claude-code-desktop'].includes(w.surface)
    && w.source === 'ssh' && typeof w.host === 'string' && w.host === context.host && w.host === stamp?.host
    && ['remote_host', 'remoteHost', 'source_host'].every(key => !w[key] || w[key] === w.host)
    && !w.source_kind && w.stream_optin !== false && ['', null, undefined, 'local', 'ssh'].includes(w.execution_mode)
    && w.session_id === context.parentSessionId;
}
function sdkRequestMetadata(r, context, state) {
  // Only these frontend/source families may ignore the exact closed neutral
  // envelopes; their observed build is optional writer identity metadata.
  const localDesktop = selectedLocalDesktop(context,state) || leasedDesktopMetadata(state.metadataRoot, context, state.metadataStamp);
  const w=context.watchTracking,localPlugin=state.entrypoint==='claude-vscode'&&!context.host
    &&(!w||w.kind==='ide_agent'&&w.provider==='claude'&&w.source==='local'&&w.surface==='plugin'&&w.session_id===context.parentSessionId);
  if (!r || !(localPlugin || localDesktop) || !['api-request-shape','api-request-blob','api-request'].includes(r.type)
    || r.sessionId !== context.parentSessionId || r.agentId !== context.childId) return false;
  if (r.type==='api-request') {
    const keys=['type','sessionId','agentId','id','timestamp','version','querySource','shapeHash','params','keep','tail','cacheControl','requestDigest'];
    const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(v);
    const hash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
    return Object.keys(r).every(k=>keys.includes(k)||k==='base') && keys.every(k=>k==='version'||Object.hasOwn(r,k))
      && uuid(r.id) && (!Object.hasOwn(r,'base')||uuid(r.base))
      && sameBuild(r.version,state.version) && r.querySource==='agent:builtin:general-purpose'
      && Number.isFinite(Date.parse(r.timestamp)) && (!localDesktop || Date.parse(r.timestamp)>=state.roundAt)
      && (!Number.isFinite(context.lastReadAt)||Date.parse(r.timestamp)<=context.lastReadAt)
      && hash(r.shapeHash)&&hash(r.requestDigest)&&Number.isSafeInteger(r.keep)&&r.keep>=0
      && Array.isArray(r.tail)&&r.tail.length<=1000&&r.tail.every(hash)&&Array.isArray(r.cacheControl)
      && r.params&&Object.getPrototypeOf(r.params)===Object.prototype
      && Buffer.byteLength(JSON.stringify(r))<=1024*1024;
  }
  const shape=r.type==='api-request-shape', keys=shape
    ? ['type','sessionId','agentId','shapeHash','timestamp','version','shape']
    : ['type','sessionId','agentId','hash','message'];
  if (Object.keys(r).filter(k=>k!=='version'||!keys.includes('version')).length!==keys.filter(k=>k!=='version').length || keys.some(k=>k!=='version'&&!Object.hasOwn(r,k))
    || !/^[a-f0-9]{64}$/.test(r[shape?'shapeHash':'hash'] || '')) return false;
  if (shape) return sameBuild(r.version,state.version) && Number.isFinite(Date.parse(r.timestamp))
    && (!localDesktop || Date.parse(r.timestamp)>=state.roundAt)
    && (!Number.isFinite(context.lastReadAt)||Date.parse(r.timestamp)<=context.lastReadAt)
    && r.shape && Object.keys(r.shape).length===2 && Array.isArray(r.shape.system) && Array.isArray(r.shape.tools);
  const m=r.message;
  return m && ['user','system'].includes(m.role) && Object.keys(m).every(k=>['role','content','output_config'].includes(k))
    && Array.isArray(m.content) && m.content.length<=1000
    && m.content.every(b=>b && ['text','tool_addition'].includes(b.type))
    && Buffer.byteLength(JSON.stringify(m))<=1024*1024;
}
function desktopRequestDiagnostics(entries, context) {
  const first=entries[0]?.record;
  if(!desktopSdkPrefix(first,context)||!ownRecord(first,context)
    ||first.parentUuid!==null||first.cwd!==context.watchTracking.workspace_path)return new Set();
  const state={entrypoint:first.entrypoint,version:first.version,roundAt:Date.parse(first.timestamp)};
  return new Set(entries.map(e=>e?.record).filter(r=>sdkRequestMetadata(r,context,state)));
}

// Local317 diagnostics are neutral only inside the complete, independently
// checked ordinary-child prefix. In particular a clockless blob never gets an
// execution timestamp, and its nested request/response bodies supply no facts.
// null means another profile; false means a selected317 prefix was refused.
function local317Metadata(entries, context) {
  const F=require('./claude_cli310_fork_metadata'),w=context?.watchTracking;
  if(context?.host||!F.local(w)||!Array.isArray(entries)||!entries.length)return null;
  const item=Object.getOwnPropertyDescriptor(entries,'0')?.value;
  if(!item||require('node:util').types.isProxy(item))return false;
  const descriptor=Object.getOwnPropertyDescriptor(item,'record');
  if(!descriptor||!Object.hasOwn(descriptor,'value')||require('node:util').types.isProxy(descriptor.value))return false;
  const first=descriptor.value;if(!first||typeof first!=='object')return null;
  const version=Object.getOwnPropertyDescriptor(first,'version'),entrypoint=Object.getOwnPropertyDescriptor(first,'entrypoint');
  if(version&&!Object.hasOwn(version,'value')||entrypoint&&!Object.hasOwn(entrypoint,'value'))return false;
  if(entrypoint?.value!=='cli')return null;
  try {
    F.inert(entries);
    if(!entries.some(e=>['api-request-shape','api-request-blob','api-request'].includes(e.record?.type)))return null;
    if(context.parentSessionId!==w.session_id||first.cwd!==w.workspace_path||!Number.isSafeInteger(context.lastReadAt))return false;
    return require('./claude_child_native_metadata').sourceOrdinary317Facts(entries,context,context.lastReadAt,'general-purpose',version.value);
  } catch {return false;}
}

// The live delta and the physically checked complete prefix are separately
// parsed JSON. Neutrality belongs to the exact validated record, not its object
// identity; never ignore an unvalidated diagnostic-shaped record.
function local317Diagnostic(record, facts) {
  return !!facts && (facts.diagnostics.has(record) || [...facts.diagnostics].some(r=>JSON.stringify(r)===JSON.stringify(record)));
}

function collect(entries, context, completeEntries = entries, desktopMetadataStamp = null) {
  if (!context) return [];
  let s=context.claudeHandback;
  if (!s) s=context.claudeHandback={round:'',calls:new Map(),completed:[],invalid:new Set()};
  const metadataRoot = desktopMetadataStamp ? completeEntries[0]?.record : null;
  const local317=local317Metadata(completeEntries,context);
  if(local317===false){s.calls.clear();s.completed=[];s.invalidSource=true;return [];}
  for (const e of entries) {
    const r=e?.record;
    if(local317Diagnostic(r,local317))continue;
    if (sdkRequestMetadata(r,context,metadataRoot ? { ...s, metadataRoot, metadataStamp: desktopMetadataStamp } : s)) {if(nativeBuild(r.version)){if(nativeBuild(s.writerBuild)&&s.writerBuild!==r.version){s.calls.clear();s.completed=[];s.invalidSource=true;}else s.writerBuild=r.version;}continue;}
    if (!ownEnvelope(r,context)) { s.calls.clear();s.completed=[];s.invalidSource=true;continue; }
    if (s.invalidSource) continue;
    if(nativeBuild(r.version)){if(nativeBuild(s.writerBuild)&&s.writerBuild!==r.version){s.calls.clear();s.completed=[];s.invalidSource=true;continue;}s.writerBuild=r.version;}
    const execution=['user','assistant'].includes(r.type);
    if (execution && r.message?.role!==r.type) {s.calls.clear();s.completed=[];s.invalidSource=true;continue;}
    const at=Date.parse(r.timestamp)-(context.nativeClockOffset||0);
    // SSH tracking was cut (2026-11-18): an SDK-CLI child over SSH has no hand-back here.
    if (selectedSshCli(context,r)) {
      s.calls.clear();s.completed=[];s.invalidSource=true;continue;
    }
    if (r.type==='user' && !blocks(r).some(b=>b?.type==='tool_result') && text(r.promptId) && r.promptId!==s.round) {
      s.round=r.promptId;s.version=r.version;s.entrypoint=r.entrypoint;s.roundAt=Date.parse(r.timestamp);
      s.calls.clear();s.completed=[];s.invalid.clear();s.overflow=false;s.queryUuid=r.uuid;s.nodes=new Map();
    }
    if (execution && s.entrypoint==='claude-vscode' && (!sameBuild(r.version,s.version) || r.entrypoint!==s.entrypoint
      || Date.parse(r.timestamp)<s.roundAt)) {
      s.calls.clear();s.completed=[];s.invalidSource=true;continue;
    }
    if (!execution) continue; // own attachments can link ancestry, never a call/result
    if (s.overflow) continue;
    for (const b of blocks(r)) {
      if (b?.type==='tool_use' && b.name==='SubagentHandback') {
        const id=text(b.id);
        if (!id || s.calls.has(id) || s.invalid.has(id)) {s.calls.delete(id);s.completed=s.completed.filter(p=>p.id!==id);s.invalid.add(id);continue;}
        if (r.type!=='assistant' || !text(r.uuid) || !s.round || !cwdFromRecord(r,context)
          || Object.keys(b).some(k=>!['type','id','name','input','caller'].includes(k))
          || b.caller?.type!=='direct' || Object.keys(b.caller).length!==1
          || !b.input || Object.keys(b.input).length!==1 || !text(b.input.message) || Buffer.byteLength(b.input.message)>32768
          || ['agent_id','agentId','session_id','sessionId','parent_tool_use_id'].some(k=>Object.hasOwn(b,k))) continue;
        if(s.calls.size>=8){s.calls.clear();s.completed=[];s.invalid.clear();s.overflow=true;continue;}
        s.calls.set(id,{id,uuid:r.uuid,round:s.round,cwd:r.cwd,version:r.version,entrypoint:r.entrypoint,
          callAt:at,text:b.input.message});
      } else if (b?.type==='tool_result' && s.calls.has(b.tool_use_id)) {
        const p=s.calls.get(b.tool_use_id);
        if(p.resultAt!=null){s.completed=s.completed.filter(x=>x.id!==p.id);s.invalid.add(p.id);continue;}
        p.resultAt=at;
        if (r.type==='user' && r.toolEndsTurn===true && r.parentUuid===p.uuid
          && r.sourceToolAssistantUUID===p.uuid && (r.promptId===p.round || local317?.handbacks.has(r.uuid)) && s.round===p.round
          && r.cwd===p.cwd && sameBuild(r.version,p.version) && r.entrypoint===p.entrypoint
          && at>=p.callAt && Object.keys(b).every(k=>['type','tool_use_id','content','is_error'].includes(k)) && successfulResult(b)) s.completed.push(p);
        if(s.completed.length>8)s.completed.shift();
      }
    }
  }
  return s.completed.slice();
}
module.exports={ownEnvelope,ownRecord,cwdFromRecord,successfulResult,collect,scopeAliasKind,scopeAliasesValid,local317Metadata,local317Diagnostic,desktopSdkPrefix,sdkRequestMetadata,desktopRequestDiagnostics,leasedDesktopMetadata};
