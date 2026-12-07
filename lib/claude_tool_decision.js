'use strict';

const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
// Private receipt shared by native ingress and metadata continuity. Serialized
// flags/DTOs are never receipts. Issuance requires a T-born closed invocation
// capability and the validated store's retained owner fence.
const permissionHistories=new WeakMap(),nativeInvocations=new WeakSet();
function bindNativePermissionHistory(call,body,observedAt,current){
  const at=Date.parse(body?.decision_at||'');
  if(!nativeInvocations.has(call)||!call.closed||call.ambiguous||typeof current!=='function'||!current()
    ||!Number.isSafeInteger(observedAt)||!Number.isSafeInteger(at)||at<=0||at>observedAt||new Date(at).toISOString()!==body.decision_at
    ||body?.permission_history_only!==true||body.signal_source!=='claude_code_otel'||body.decision!=='accept'
    ||body.session_id!==call.session_id||body.tool_use_id!==call.tool_use_id||body.tool_name!==call.tool_name||(body.agent_id||'')!==call.agent_id)return null;
  const proof=Object.freeze({});permissionHistories.set(proof,{body:Object.freeze({...body}),observedAt,current});return proof;
}
function nativePermissionHistory(proof){const h=permissionHistories.get(proof);try{return h&&h.current()?{body:{...h.body},observed_at_ms:h.observedAt}:null;}catch{return null;}}

const OTEL_PATH = '/api/claude-hooks/otel/v1/logs';
const SOURCES = new Set(['config', 'hook', 'user_permanent', 'user_temporary', 'user_abort', 'user_reject']);
const text = value => typeof value === 'string' && value.trim() === value && value.length > 0 ? value : '';

function alias(body, keys, optional = false) {
  const values = keys.filter(key => Object.hasOwn(body, key)).map(key => text(body[key]));
  if (!values.length) return optional ? '' : null;
  return values.every(value => value && value === values[0]) ? values[0] : null;
}

function identity(body) {
  const session_id = alias(body, ['session_id', 'sessionId']);
  const agent_id = alias(body, ['agent_id', 'agentId', 'subagent_id', 'subagentId'], true);
  const tool_name = text(body.tool_name);
  return session_id && agent_id !== null && tool_name ? { session_id, agent_id, tool_name } : null;
}

const decisionHeaderKey = key => key.replace(/[_-]/g, '').toLowerCase();
const scopeClaims = /^(?:source|metadatasource|metadataowner|metadataepoch|execution|remote|ssh|owner|origin|provenance|producer|native(?:source|owner|epoch|route|host|run|transcript))/;
const existingSourceAliases = new Set([
  'source', 'sourcekind', 'sourcehost', 'sourcehostid', 'originsource', 'originhost', 'originhostid',
  'executionsource', 'executionmode', 'executionkind', 'executionroute', 'executionhost', 'executionhostid',
  'remotehost', 'remotehostid', 'sshtarget', 'sshhost',
]);
const resultOutcome = /^(?:error|iserror|interrupted|isinterrupted|cancelled|iscancelled|canceled|iscanceled|isapierrormessage)$/;

// Each producer header must agree with the same watch and admitted human
// prompt. Tool inputs and the result carrier are decoded at their own phase.
function matchesClaudeBackgroundSourceHeaders(value, watch, { prompt, toolId, toolName, phase, childId, childTranscript }) {
  const { aliases } = require('./claude_cli310_fork_metadata');
  const { claudeBackgroundRootOwner } = require('./claude_background_tasks');
  const { isProxy } = require('node:util').types;
  // SSH tracking was cut (2026-11-18): an SSH watch owns no source header here.
  if (watch?.source === 'ssh') return false;
  const scope = { sid:watch.session_id, cwd:watch.workspace_path, prompt, root:!childId, childId,
    host:'', requirePhaseBinding:true };
  const binding = new Map([
    ['transcriptpath', watch.transcript_path], ['agenttranscriptpath', childTranscript || watch.transcript_path],
    ['workingdirectory', watch.workspace_path], ['sourceepoch', watch.source_epoch],
    ['metadatasourceepoch', watch.source_epoch], ['route', watch.source], ['sourceroute', watch.source],
    ['tooluseid', toolId], ['toolcallid', toolId], ['callid', toolId], ['toolname', toolName],
    ['provider', watch.provider], ['providerkind', watch.provider],
    ['entrypoint', 'claude-vscode'], ['surface', watch.surface], ['nativesurface', 'claude-vscode'],
  ]);
  const flags = new Map([
    ['sourceavailable', true], ['sourceenabled', true], ['metadataavailable', true],
    ['metadataenabled', true], ['metadataallowed', true], ['metadataconsent', true],
    ['sourcerefused', false], ['invalidattribution', false], ['partial', false], ['truncated', false],
    ['isreplay', false], ['iscontrol', false], ['isbackgroundagent', false],
  ]);
  const runAliases = new Set(['runid', 'runuuid', 'nativerunid', 'sourcerunid', 'executionrunid', 'originrunid']);
  const opaqueToolInput = new Set(['tool_input', 'toolInput']);
  const resultCarriers = new Set(['tool_response', 'tool_result', 'toolResponse']);
  let nodes = 0;
  function check(node, depth) {
    if (!node || typeof node !== 'object') return true;
    if (isProxy(node) || ++nodes > 128 || depth > 8
      || ![Object.prototype, null, Array.prototype].includes(Object.getPrototypeOf(node))) return false;
    const fields = Object.entries(Object.getOwnPropertyDescriptors(node)).filter(([key]) => !Array.isArray(node) || key !== 'length');
    if (fields.some(([, field]) => !Object.hasOwn(field, 'value'))) return false;
    const headers = Object.fromEntries(fields.map(([key, field]) => [key, field.value])
      .filter(([key]) => !(depth === 0 && phase === 'result-hook' && resultOutcome.test(decisionHeaderKey(key)))));
    aliases(headers, scope);
    if (!childId && !claudeBackgroundRootOwner(headers)) return false;
    return Object.entries(headers).every(([key, item]) => {
      const name = decisionHeaderKey(key);
      if (childId && name === 'ownedbysubagent') return item === true;
      if (binding.has(name)) return binding.get(name) != null && item === binding.get(name);
      if (flags.has(name)) return item === flags.get(name);
      if (runAliases.has(name)) return watch.run_id ? item === watch.run_id : item == null || item === '';
      if (scopeClaims.test(name) && !existingSourceAliases.has(name)) return item == null || item === '';
      if (depth === 0 && (phase === 'invocation' || phase === 'result-hook') && opaqueToolInput.has(key)) return true;
      if (depth === 0 && phase === 'result-hook' && resultCarriers.has(key)) return true;
      return check(item, depth + 1);
    });
  }
  try { return !!value && !Array.isArray(value) && typeof value === 'object' && check(value, 0); }
  catch { return false; }
}

function inputHash(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return '';
  const stable = value => value && typeof value === 'object'
    ? Array.isArray(value) ? value.map(stable) : Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]))
    : value;
  try { return createHash('sha256').update(JSON.stringify(stable(input))).digest('hex'); } catch { return ''; }
}

// Ephemeral native invocation index. Keep only identity and an input digest; no command bodies.
// Repeated identical hook delivery is harmless, conflicting ownership makes that ID unusable.
function observeClaudeToolUse(calls, body, name) {
  const id = text(body.tool_use_id), owner = identity(body);
  if (!id || !owner) return;
  const key = `${owner.session_id}\0${id}`;
  const old = calls.find(call => call.key === key);
  if (name === 'PostToolUse' || name === 'PostToolUseFailure') {
    if (old) old.closed = true;
    return;
  }
  if (name !== 'PreToolUse') return;
  const hash = inputHash(body.tool_input);
  if (!hash) return;
  const call = { key, ...owner, tool_use_id: id, input_hash: hash };
  if (old) {
    if (!isDeepStrictEqual({ ...old, ambiguous: undefined, closed: undefined }, { ...call, ambiguous: undefined, closed: undefined })) old.ambiguous = true;
  } else {
    nativeInvocations.add(call);
    calls.push(call);
    if (calls.length > 512) calls.shift();
  }
}

function permissionToolUseId(calls, body) {
  const owner = identity(body), hash = inputHash(body.tool_input);
  if (!owner || !hash) return '';
  const matches = calls.filter(call => !call.closed && !call.ambiguous
    && call.session_id === owner.session_id && call.agent_id === owner.agent_id
    && call.tool_name === owner.tool_name && call.input_hash === hash);
  return matches.length === 1 ? matches[0].tool_use_id : '';
}

function matchesClaudeToolDecision(gate, body) {
  const owner = identity(body);
  return !!(owner && body.signal_source === 'claude_code_otel' && body.decision === 'accept'
    && SOURCES.has(body.source) && text(body.tool_use_id)
    && gate?.tool_name !== 'AskUserQuestion' && gate?.tool_use_id === body.tool_use_id
    && gate.session_id === owner.session_id && gate.agent_id === owner.agent_id
    && gate.tool_name === owner.tool_name);
}

// The measured CLI317/318 parent native decision. This is historical display
// metadata only; successful execution, policy/config decisions and unknown
// permission variants never imply a human choice.
function normalizeClaudePermissionDecision(value) {
  const F = require('./claude_cli310_fork_metadata');
  try {
    F.inert(value);
    return F.closed(value,['decision','source','grantScope','reasonCode'])
      && value.decision==='accept' && value.source==='user_temporary'
      && value.grantScope==='once' && value.reasonCode==='subcommandResults'
      ? {decision:'accept',source:'user_temporary',grantScope:'once',reasonCode:'subcommandResults'} : null;
  } catch { return null; }
}
const nativeBuildToken=v=>typeof v==='string'&&v.length<=128&&/^[A-Za-z0-9][A-Za-z0-9.+_-]*$/.test(v)?v:null;
function normalizeClaudePermissionHistory(value) {
  const F=require('./claude_cli310_fork_metadata');
  try {F.inert(value);const decision=normalizeClaudePermissionDecision(value?.decision);
    return F.closed(value,['tool_name','tool_use_id','native_prompt_id','native_version','decision'])
      &&value.tool_name==='Bash'&&/^[A-Za-z0-9_.:-]{1,200}$/.test(value.tool_use_id||'')
      &&/^(?:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|id_[a-f0-9]{12})$/i.test(value.native_prompt_id||'')
      &&decision?{...value,native_version:nativeBuildToken(value.native_version),decision}:null;
  }catch{return null;}
}

function nativeClaudeCliPermissionDecision(records, result, watch) {
  const F=require('./claude_cli310_fork_metadata');
  try {
    F.inert(result);
    const decision=normalizeClaudePermissionDecision(result?.permissionDecision);
    if(!decision||!Array.isArray(records)||records.length>10000||watch?.surface!=='cli'
      ||watch.provider!=='claude'||watch.source!=='local')return null;
    const host='';
    const projected=/^sess_[a-f0-9]{12}$/.test(watch.session_id||'')
      && /^~\/\.signal-bank\/replay\/path_[a-f0-9]{12}(?:\.[A-Za-z0-9._-]+)?$/.test(watch.transcript_path||'');
    const id=v=>typeof v==='string'&&(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(v)||projected&&/^id_[a-f0-9]{12}$/.test(v));
    if(!id(result.uuid)||!id(result.promptId))return null;
    const builds=new Set();const rememberBuild=v=>{const b=nativeBuildToken(v);if(b)builds.add(b);if(builds.size>1)throw Error('native build conflict');};rememberBuild(result.version);
    const by=new Map(),indexes=new Map();
    for(const [i,r]of records.entries())if(r.uuid){if(by.has(r.uuid))return null;by.set(r.uuid,r);indexes.set(r.uuid,i);}
    const query=result.promptId,humans=records.filter(r=>r.type==='user'&&r.origin?.kind==='human'&&r.promptId===query);
    if(humans.length!==1)return null;
    const scope={sid:watch.session_id,cwd:watch.workspace_path,prompt:query,query:humans[0].uuid,root:true,host};
    F.inert(watch);F.aliases(watch,scope);
    const headers=(v,opaque=[])=>{
      if(!v||typeof v!=='object')return;
      F.aliases(v,scope);
      for(const k of ['source_epoch','sourceEpoch'])if(Object.hasOwn(v,k)&&v[k]!==watch.source_epoch)throw Error('source epoch');
      for(const k of ['transcript_path','transcriptPath'])if(Object.hasOwn(v,k)&&v[k]!==watch.transcript_path)throw Error('transcript');
      for(const k of ['sdk_version','sdkVersion','claude_code_version','native_version'])if(Object.hasOwn(v,k))rememberBuild(v[k]);
      for(const k of ['isReplay','isCompactSummary','owned_by_subagent'])if(Object.hasOwn(v,k)&&v[k]!==false)throw Error('source role');
      for(const [k,x]of Object.entries(v))if(!opaque.includes(k)&&x&&typeof x==='object')headers(x,['content','input','arguments','stdout','stderr']);
    };
    const chain=[],seen=new Set();let r=result,human;
    const neutral=new Set(['environment','model','deferred_tools_delta','agent_listing_delta','mcp_instructions_delta','skill_listing','session_context','date','credential_org','remote_session_change','prompt_snapshot']);
    while(r&&!seen.has(r.uuid)){
      F.inert(r);headers(r,['message','wireToolInputs','permissionDecision','toolUseResult','origin','attachment','rendered']);
      rememberBuild(r.version);
      if(!id(r.uuid)||r.entrypoint!=='cli'||r.isSidechain!==false
        ||r.sessionId!==watch.session_id||r.cwd!==watch.workspace_path||r.userType!=='external'||r.isMeta===true
        ||!Number.isSafeInteger(Date.parse(r.timestamp)))return null;
      seen.add(r.uuid);chain.push(r);
      if(r.message)headers(r.message,['content']);
      if(r.type==='user'&&r.origin?.kind==='human'){
        if(r.promptId!==query||r.turnOrigin!=='human'||r.promptSource!=='typed'
          ||!F.closed(r.origin,['kind'])||r.message?.role!=='user'||typeof r.message.content!=='string'||!r.message.content.trim())return null;
        human=r;break;
      }
      if(r.type==='attachment'){if(!neutral.has(r.attachment?.type))return null;headers(r.attachment,['content','prompt','text','body']);}
      else if(!['user','assistant'].includes(r.type))return null;
      const parent=by.get(r.parentUuid);
      if(!parent||indexes.get(parent.uuid)>=indexes.get(r.uuid)
        ||r.type!=='attachment'&&parent.type!=='attachment'&&Date.parse(parent.timestamp)>Date.parse(r.timestamp))return null;
      r=parent;
    }
    if(!human||records.filter(r=>r.type==='user'&&r.origin?.kind==='human'&&r.promptId===query).length!==1)return null;
    const call=by.get(result.sourceToolAssistantUUID),blocks=result.message?.content,tools=call?.message?.content;
    if(!chain.includes(call)||result.parentUuid!==call.uuid||call.type!=='assistant'||call.message?.role!=='assistant'
      ||!Array.isArray(tools)||tools.length!==1||tools[0].type!=='tool_use'||tools[0].name!=='Bash'
      ||!text(tools[0].id)||!(/^[A-Za-z0-9_.:-]{1,200}$/).test(tools[0].id)||!tools[0].input||!Array.isArray(blocks)||blocks.length!==1
      ||result.origin!=null||result.turnOrigin!=null||result.message.role!=='user'||blocks[0].type!=='tool_result'||blocks[0].tool_use_id!==tools[0].id
      ||blocks[0].is_error!==false||result.toolUseResult?.interrupted!==false
      ||Date.parse(call.timestamp)>Date.parse(result.timestamp))return null;
    const tool=tools[0];
    if(!F.closed(tool.input,['command','description'])||typeof tool.input.command!=='string'||!tool.input.command.trim()
      ||tool.input.command.length>32768||typeof tool.input.description!=='string'||tool.input.description.length>4000)return null;
    if(['toolUseId','toolUseID','tool_use_id','tool_call_id','call_id'].some(k=>Object.hasOwn(tool,k)&&tool[k]!==tool.id)
      ||['toolUseId','toolUseID','tool_call_id','call_id'].some(k=>Object.hasOwn(blocks[0],k)&&blocks[0][k]!==tool.id))return null;
    headers(tool,['input']);headers(blocks[0],['content']);headers(result.toolUseResult,['stdout','stderr','content']);
    if(Object.hasOwn(tool,'caller')&&!F.closed(tool.caller,['type'])||tool.caller&&tool.caller.type!=='direct')return null;
    if(call.wireToolInputs&&(!F.closed(call.wireToolInputs,[tool.id])||!isDeepStrictEqual(call.wireToolInputs[tool.id],tool.input)))return null;
    if(records.filter(r=>r.type==='assistant'&&Array.isArray(r.message?.content)&&r.message.content.some(b=>b.type==='tool_use'&&b.id===tool.id)).length!==1
      ||records.filter(r=>r.type==='user'&&Array.isArray(r.message?.content)&&r.message.content.some(b=>b.type==='tool_result'&&b.tool_use_id===tool.id)).length!==1)return null;
    return {decision,chain,call,tool,human,native_version:[...builds][0]??null};
  } catch { return null; }
}

// OTLP HTTP/JSON logs. Only native decision identity/timing survives into the hook tap.
function parseClaudeToolDecisions(payload) {
  const decisions = [];
  for (const resource of Array.isArray(payload?.resourceLogs) ? payload.resourceLogs : []) {
    for (const scope of Array.isArray(resource?.scopeLogs) ? resource.scopeLogs : []) {
      for (const record of Array.isArray(scope?.logRecords) ? scope.logRecords : []) {
        if (record?.body?.stringValue !== 'claude_code.tool_decision') continue;
        const attrs = {};
        let invalid = false;
        for (const attribute of Array.isArray(record.attributes) ? record.attributes : []) {
          if (!['event.name', 'event.timestamp', 'session.id', 'tool_use_id', 'tool_name', 'decision', 'source'].includes(attribute?.key)) continue;
          if (Object.hasOwn(attrs, attribute.key) || !text(attribute.value?.stringValue)) { invalid = true; break; }
          attrs[attribute.key] = attribute.value.stringValue;
        }
        const at = Date.parse(attrs['event.timestamp']);
        if (invalid || attrs['event.name'] !== 'tool_decision' || !text(attrs['session.id'])
          || !text(attrs.tool_use_id) || !text(attrs.tool_name) || !Number.isFinite(at)
          || !['accept', 'reject'].includes(attrs.decision) || !SOURCES.has(attrs.source)) continue;
        decisions.push({ event_name: 'ToolDecision', signal_source: 'claude_code_otel',
          session_id: attrs['session.id'], tool_use_id: attrs.tool_use_id, tool_name: attrs.tool_name,
          decision: attrs.decision, source: attrs.source, decision_at: new Date(at).toISOString() });
      }
    }
  }
  return decisions;
}

const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '[::1]'];
// Explicit startup opt-in only. Return a conflict instead of redirecting someone else's telemetry; the installer
// replaces only lines Orchestra itself wrote for another board address that is not running now (prepareInstall).
function claudeToolDecisionBaseEnv(apiBase) {
  let url;
  try { url = new URL(apiBase); } catch { return { ok: false, reason: 'invalid-api-base' }; }
  if (url.protocol !== 'http:' || !LOOPBACK_HOSTS.includes(url.hostname)
    || url.username || url.password || !['', '/'].includes(url.pathname) || url.search || url.hash) {
    return { ok: false, reason: 'loopback-api-required' };
  }
  const desired = {
    CLAUDE_CODE_ENABLE_TELEMETRY: '1', OTEL_LOGS_EXPORTER: 'otlp',
    OTEL_METRICS_EXPORTER: 'none', OTEL_TRACES_EXPORTER: 'none',
    OTEL_LOG_USER_PROMPTS: '0', OTEL_LOG_ASSISTANT_RESPONSES: '0',
    OTEL_LOG_TOOL_DETAILS: '0', OTEL_LOG_TOOL_CONTENT: '0', OTEL_LOG_RAW_API_BODIES: '0',
    OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: 'http/json',
    OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: `${url.origin}${OTEL_PATH}`,
    OTEL_LOGS_EXPORT_INTERVAL: '1000', OTEL_METRICS_INCLUDE_SESSION_ID: 'true',
  };
  return { ok: true, env: desired };
}

function isTelemetrySetting(key) {
  return key.startsWith('OTEL_') || key.startsWith('ANT_OTEL_') || [
    'CLAUDE_CODE_ENABLE_TELEMETRY', 'CLAUDE_CODE_ENHANCED_TELEMETRY_BETA',
    'ENABLE_ENHANCED_TELEMETRY_BETA', 'ENABLE_BETA_TRACING_DETAILED', 'BETA_TRACING_ENDPOINT',
  ].includes(key);
}

function telemetryConflicts(env, desired) {
  return Object.keys(env).filter(key => isTelemetrySetting(key)
    && (!Object.hasOwn(desired, key) || env[key] !== desired[key]));
}

// The installer's shell quoting of the headers helper's words.
const quoteWord = value => "'" + value.replace(/'/g, "'\\''") + "'";
// A board address exactly as the installer writes it: http, a loopback host, an optional port, nothing else.
function isLoopbackOrigin(value) {
  if (typeof value !== 'string' || !value) return false;
  let url;
  try { url = new URL(value); } catch { return false; }
  return url.protocol === 'http:' && LOOPBACK_HOSTS.includes(url.hostname) && url.origin === value;
}
// The board address in the logs endpoint an earlier install wrote, or '' when the endpoint is not Orchestra's.
function ownEndpointOrigin(value) {
  if (typeof value !== 'string' || !value.endsWith(OTEL_PATH)) return '';
  const origin = value.slice(0, -OTEL_PATH.length);
  return isLoopbackOrigin(origin) ? origin : '';
}
// The board address in the helper an earlier install wrote: an absolute Orchestra Claude hook script, '--otel-headers',
// a loopback board address, an absolute token file and, from a remote install, a host label; each word in the
// installer's quoting. '' when the helper is anyone else's.
function ownHelperOrigin(value) {
  if (typeof value !== 'string') return '';
  const words = [...value.matchAll(/'((?:[^']|'\\'')*)'/g)].map(match => match[1].replace(/'\\''/g, "'"));
  if (words.map(quoteWord).join(' ') !== value || (words.length !== 4 && words.length !== 5)) return '';
  const path = require('node:path'), [script, flag, origin, tokenFile, remoteHost] = words;
  return !!text(script) && path.isAbsolute(script) && path.basename(script) === 'task-app-claude-hook.sh'
    && flag === '--otel-headers' && isLoopbackOrigin(origin) && !!text(tokenFile) && path.isAbsolute(tokenFile)
    && (remoteHost === undefined || (!!text(remoteHost) && !/[\r\n\0]/.test(remoteHost))) ? origin : '';
}
// One board on this Mac is one port; the loopback spelling (127.0.0.1, localhost, [::1]) may differ between installs.
const boardPort = origin => new URL(origin).port || '80';

// Session-scoped launches may carry their selected instance's token in memory. The environment they start from is
// not a file Orchestra wrote and the launch only adds to it, so any differing telemetry value still refuses here.
function claudeToolDecisionEnv({ apiBase, token, env = process.env } = {}) {
  const config = claudeToolDecisionBaseEnv(apiBase);
  if (!config.ok) return config;
  if (!text(token)) return { ok: false, reason: 'hook-token-required' };
  const desired = { ...config.env, OTEL_EXPORTER_OTLP_LOGS_HEADERS: `x-claude-hook-token=${encodeURIComponent(token)}` };
  const conflicts = telemetryConflicts(env, desired);
  if (conflicts.length) return { ok: false, reason: 'existing-telemetry-configuration', conflicts };
  return { ok: true, env: { ...env, ...desired } };
}

// Ordinary sessions load this non-secret configuration through Claude's existing user settings.
// The helper reads the existing instance token at runtime; settings never contain a token copy.
// Telemetry lines Orchestra itself wrote for another board address (an earlier port, dev versus stable, a forwarded
// port from a remote install) are its own to replace: only its logs endpoint and headers helper differ, and each is
// recognisably Orchestra's. Any other differing value, any extra telemetry key or any other helper belongs to someone
// else and still refuses. Approval events go where the logs endpoint points, so `boards` holds that address when it is
// another board's: a headers helper naming another board takes nothing from it (the helper withholds that board's key
// unless the endpoint is that board's too) and is replaced without asking.
function prepareInstall(settings, { apiBase, hookScript, tokenFile, remoteHost = '' } = {}) {
  const object = value => value && typeof value === 'object' && !Array.isArray(value);
  if (!object(settings) || (Object.hasOwn(settings, 'env') && (!object(settings.env)
    || Object.values(settings.env).some(value => typeof value !== 'string')))
    || (Object.hasOwn(settings, 'hooks') && (!object(settings.hooks)
      || Object.values(settings.hooks).some(groups => !Array.isArray(groups) || groups.some(group =>
        !object(group) || !Array.isArray(group.hooks) || group.hooks.some(hook => !object(hook))))))) {
    return { ok: false, reason: 'malformed-claude-settings' };
  }
  const config = claudeToolDecisionBaseEnv(apiBase);
  if (!config.ok) return config;
  if (![hookScript, tokenFile].every(value => text(value) && require('node:path').isAbsolute(value))) {
    return { ok: false, reason: 'absolute-helper-paths-required' };
  }
  if (typeof remoteHost !== 'string' || remoteHost.trim() !== remoteHost || /[\r\n\0]/.test(remoteHost)) {
    return { ok: false, reason: 'invalid-remote-host' };
  }
  const command = [hookScript, '--otel-headers', new URL(apiBase).origin, tokenFile,
    ...(remoteHost ? [remoteHost] : [])].map(quoteWord).join(' ');
  const env = settings.env || {};
  const conflicts = telemetryConflicts(env, config.env);
  if (Object.hasOwn(settings, 'otelHeadersHelper') && settings.otelHeadersHelper !== command) conflicts.push('otelHeadersHelper');
  const origins = conflicts.map(key => key === 'otelHeadersHelper' ? ownHelperOrigin(settings.otelHeadersHelper)
    : key === 'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT' ? ownEndpointOrigin(env[key]) : '');
  if (!origins.every(Boolean)) return { ok: false, reason: 'existing-telemetry-configuration', conflicts };
  const endpointBoard = origins[conflicts.indexOf('OTEL_EXPORTER_OTLP_LOGS_ENDPOINT')] || '';
  const boards = endpointBoard && boardPort(endpointBoard) !== boardPort(apiBase) ? [endpointBoard] : [];
  return { ok: true, conflicts, boards, settings: { ...settings, env: { ...env, ...config.env }, otelHeadersHelper: command } };
}

// Whether Claude settings hold Orchestra's own approval-telemetry lines for another board than the one at apiBase:
// { board, line: 'endpoint' } when the logs endpoint sends the events there, { board, line: 'helper' } when only the
// headers helper names it (the events then reach no board with a usable key); null otherwise.
function claudeTelemetryElsewhere(settings, apiBase) {
  let port;
  try { port = boardPort(apiBase); } catch { return null; }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return null;
  const env = settings.env && typeof settings.env === 'object' && !Array.isArray(settings.env) ? settings.env : {};
  const endpoint = ownEndpointOrigin(env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT);
  if (endpoint && boardPort(endpoint) !== port) return { board: endpoint, line: 'endpoint' };
  const helper = ownHelperOrigin(settings.otelHeadersHelper);
  if (helper && boardPort(helper) !== port) return { board: helper, line: 'helper' };
  return null;
}

// The other board addresses whose lines this install would replace; the caller asks each one whether an Orchestra
// board runs there right now (lib/orchestra_board_probe.js) and passes the answers on as boardStates.
function claudeTelemetryBoardsToCheck(settings, options) {
  const prepared = prepareInstall(settings, options);
  return prepared.ok ? prepared.boards : [];
}

// Another board's lines are replaced only when that board is not running now: boardStates[address] is 'absent'
// (nothing listens) or 'other' (something that is not Orchestra answers). A running Orchestra board keeps its
// approval events; an address nobody checked, or whose check could not tell, refuses too.
function claudeToolDecisionInstallSettings(settings, options = {}) {
  const prepared = prepareInstall(settings, options);
  if (!prepared.ok) return prepared;
  const states = options.boardStates && typeof options.boardStates === 'object' ? options.boardStates : {};
  const state = origin => Object.hasOwn(states, origin) ? states[origin] : 'unknown';
  const running = prepared.boards.find(origin => state(origin) === 'orchestra');
  if (running) return { ok: false, reason: 'telemetry-owned-by-running-board', board: running, conflicts: prepared.conflicts };
  const unconfirmed = prepared.boards.find(origin => !['absent', 'other'].includes(state(origin)));
  if (unconfirmed) return { ok: false, reason: 'telemetry-board-unconfirmed', board: unconfirmed, conflicts: prepared.conflicts };
  return { ok: true, settings: prepared.settings };
}

module.exports = { matchesClaudeBackgroundSourceHeaders, normalizeClaudePermissionHistory, normalizeClaudePermissionDecision, nativeClaudeCliPermissionDecision, bindNativePermissionHistory, nativePermissionHistory, OTEL_PATH, inputHash, observeClaudeToolUse, permissionToolUseId, matchesClaudeToolDecision,
  parseClaudeToolDecisions, claudeToolDecisionEnv, claudeToolDecisionInstallSettings, claudeTelemetryBoardsToCheck,
  claudeTelemetryElsewhere };
