'use strict';

// Pure numeric interpretation of supplied native transcript bytes, NOT owner/capture authority.
// No filesystem, clocks, account reads, capabilities, serving or generic SAFE dispatch.
const { createHash } = require('node:crypto');
const { types: { isProxy } } = require('node:util');
const CLI_PROFILE = 'claude-cli310-typed-v1';
const CLI316_PROFILE = 'claude-cli316-typed-v1';
const CLI317_PROFILE = 'claude-cli317-typed-v1';
const CLI318_PROFILE = 'claude-cli318-typed-v1';
const CLI319_PROFILE = 'claude-cli319-typed-v1';
const CLI_RECORD_PROFILE = 'claude-cli-typed-v1';
// Historical labels remain valid wire aliases; they never select a native grammar.
const LEGACY_CLI_LABELS = Object.freeze({[CLI_PROFILE]:'2.1.310',[CLI316_PROFILE]:'2.1.316',[CLI317_PROFILE]:'2.1.317',[CLI318_PROFILE]:'2.1.318',[CLI319_PROFILE]:'2.1.319'});
const nativeBuild = value => value === undefined || typeof value === 'string' && value.length > 0 && value.length <= 128 && /^[A-Za-z0-9][A-Za-z0-9.+_-]*$/.test(value);
// Missing or malformed review metadata cannot suppress otherwise valid fields.
const sameBuild = (value, observed) => !nativeBuild(value) || !nativeBuild(observed) || value === undefined || observed === undefined || value === observed;
const isCliProfile = profile => typeof profile === 'string' && (profile === CLI_RECORD_PROFILE || Object.hasOwn(LEGACY_CLI_LABELS, profile));
// The build chooses only a historical display label, never reader acceptance.
const cliProfileForVersion = version => Object.keys(LEGACY_CLI_LABELS).find(p => LEGACY_CLI_LABELS[p] === version) || CLI_RECORD_PROFILE;
const CLI_ATTACHMENTS = ['hook_non_blocking_error','environment','model','deferred_tools_delta','mcp_instructions_delta','session_context','date','credential_org','remote_session_change','prompt_snapshot','deferred_tools_record','silent_turn_reminder'];
// Nonnumeric SDK310 transcript records: only these measured envelopes may be
// ignored. Their payloads are never quantity evidence and are omitted in SAFE.
const CLI_METADATA = {
 'ai-title':['aiTitle','sessionId'],
 'api-request':['base','cacheControl','id','keep','params','querySource','requestDigest','sessionId','shapeHash','tail','timestamp','version'],
 'api-request-blob':['hash','message','sessionId'],
 'api-request-shape':['sessionId','shape','shapeHash','timestamp','version'],
 'atis-latch':['atis','sessionId'],
 'file-history-snapshot':['isSnapshotUpdate','messageId','snapshot'],
 'last-prompt':['lastPrompt','leafUuid','sessionId'],
 'mode':['mode','sessionId'],
 'permission-mode':['permissionMode','sessionId'],
};
// Ordinary CLI317 capture, checked against the installed 2.1.317 writer. These
// envelopes carry no quantity authority; SAFE retains only their type.
const CLI317_METADATA = {...CLI_METADATA,
 'session-owner':['accountUuid','organizationUuid','sessionId'],
 'tools-used':['sessionId','tools'],
 'file-history-delta':['backup','messageId','snapshotMessageId','timestamp','trackingPath'],
};
const CLI317_ATTACHMENTS = [...CLI_ATTACHMENTS,'agent_listing_delta','skill_listing','edited_text_file'];
const CLI_PRIVATE_ATTACHMENT_TEXT = Object.freeze({
  sandbox_instructions: 'content',
  total_tokens_reminder: 'text',
});
// Native local /exit is a non-request transcript tail. Installed317 Gbe/Ufe
// supply these wrappers; gxt chooses one of four fixed farewell strings.
const CLI317_EXIT_CAVEAT = "<local-command-caveat>The command below was run directly in Claude Code, not sent to you as a request, and its output goes straight to the user. It's recorded here as context for later messages.</local-command-caveat>";
const CLI317_EXIT_COMMAND = '<command-name>/exit</command-name>\n            <command-message>exit</command-message>\n            <command-args></command-args>';
const CLI317_EXIT_OUTPUTS = ['Goodbye!','See ya!','Bye!','Catch you later!'].map(x=>'<local-command-stdout>'+x+'</local-command-stdout>');
const isCliExitContent = text => typeof text==='string' && [CLI317_EXIT_CAVEAT,CLI317_EXIT_COMMAND,...CLI317_EXIT_OUTPUTS].includes(text);
const MAX = Number.MAX_SAFE_INTEGER;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const MODELS = ['claude-haiku-5-5', 'claude-sonnet-5-5'];
// Plug-in model IDs are native metadata, not a build/model admission catalog.
const nativeModel = value => typeof value==='string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/.test(value);
const COST_KEYS = ['type','sessionId','totalCostUSD','totalAPIDuration','totalAPIDurationWithoutRetries','totalToolDuration','totalLinesAdded','totalLinesRemoved','totalDuration','startTime','modelUsage','hasUnknownModelCost'];
const COST_INTS = ['totalAPIDuration','totalAPIDurationWithoutRetries','totalToolDuration','totalLinesAdded','totalLinesRemoved','totalDuration','startTime'];
const MODEL_INTS = ['inputTokens','outputTokens','thinkingTokens','cacheReadInputTokens','cacheCreationInputTokens','webSearchRequests'];
const MODEL_CACHE_LIFETIMES = ['cacheCreationEphemeral5mInputTokens','cacheCreationEphemeral1hInputTokens'];
const TOKEN_KEYS = ['input_tokens','output_tokens','cache_creation_input_tokens','cache_read_input_tokens'];
const USAGE_KEYS = [...TOKEN_KEYS,'output_tokens_details','server_tool_use','service_tier','cache_creation','inference_geo','iterations','speed','fallback_credit'];
const BASE_KEYS = ['type','uuid','parentUuid','sessionId','timestamp','version','isSidechain','userType','cwd','entrypoint','gitBranch','parent_tool_use_id','isApiErrorMessage'];
const USER_KEYS = [...BASE_KEYS,'message','origin','turnOrigin','turnPosition','promptSource','promptId','permissionMode','isMeta','toolUseResult','sourceToolAssistantUUID','permissionDecision','sandboxed','serverClassifierContext'];
const ASSISTANT_KEYS = [...BASE_KEYS,'message','advisorModel','apiBlockIndex','effort','perTurnEffort','requestId','requestRef','requestedModel','serverClassifierRequest','wireToolInputs'];
const ASSISTANT_DIAGNOSTICS = ['promptCacheRequested','toolInputStreamMs'];
const PLUGIN_ASSISTANT_DIAGNOSTICS = [...ASSISTANT_DIAGNOSTICS,'madeBy','thinkingDisplay','thinkingDurationMs'];
const PLUGIN_WRITER_DIAGNOSTICS = Object.freeze(['turnAttributionKey',...PLUGIN_ASSISTANT_DIAGNOSTICS]);
const MESSAGE_KEYS = ['id','type','role','content','model','stop_reason','stop_sequence','usage','container','context_management','diagnostics','input_transformations','stop_details','parent_tool_use_id'];
const ATTACHMENT_KEYS = [...BASE_KEYS,'attachment','rendered','renderedRole','renderedBesideToolResult'];
const fail = reason => { throw Error(reason); };
const hash = text => createHash('sha256').update(text).digest('hex');
const uint = n => Number.isSafeInteger(n) && n >= 0;
const money = n => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= MAX;
function data(v) {
  if (!v || typeof v !== 'object' || isProxy(v) || ![Object.prototype,null].includes(Object.getPrototypeOf(v))) return false;
  return Reflect.ownKeys(v).every(k => typeof k === 'string' && Object.hasOwn(Object.getOwnPropertyDescriptor(v,k),'value'));
}
function shape(v, allowed, required = allowed) {
  return data(v) && Object.keys(v).every(k => allowed.includes(k)) && required.filter(k => k !== 'version').every(k => Object.hasOwn(v,k));
}
function time(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(s)) fail('native-time');
  const n = Date.parse(s); if (!Number.isFinite(n) || new Date(n).toISOString() !== s) fail('native-time');
  return n;
}
function canonical(v) { return JSON.stringify(v, (k,x) => data(x) ? Object.fromEntries(Object.keys(x).sort().map(key=>[key,x[key]])) : x); }
// These writer diagnostics carry no request, quantity, or execution authority.
function assistantDiagnosticError(row, cacheIntervals = ['5m','1h']) {
  const assistant = row.type === 'assistant' && row.message?.role === 'assistant';
  if (Object.hasOwn(row, 'promptCacheRequested') && (!assistant || !cacheIntervals.includes(row.promptCacheRequested))) {
    return 'prompt cache diagnostic role';
  }
  if (Object.hasOwn(row, 'toolInputStreamMs')) {
    const hasToolCall = Array.isArray(row.message?.content) && row.message.content.some(block => block?.type === 'tool_use');
    if (!assistant || !uint(row.toolInputStreamMs) || !hasToolCall) return 'tool input stream diagnostic role';
  }
  return null;
}
// Shared closed Stop writer envelope; payload arrays are inert, never usage.
function validateStopHookSummary(r, cli=false) {
  const fields=['hookCount','hookInfos','hookErrors','hookAdditionalContext','preventedContinuation','stopReason','hasOutput','level','toolUseID'];
  if(!shape(r,[...BASE_KEYS,...(cli?['session_id']:[]),'subtype',...fields],['type','uuid','parentUuid','sessionId','timestamp','version','isSidechain','subtype',...fields])
    ||r.type!=='system'||r.subtype!=='stop_hook_summary'||!uint(r.hookCount)
    ||!['hookInfos','hookErrors','hookAdditionalContext'].every(k=>Array.isArray(r[k]))
    ||r.preventedContinuation!==false||r.stopReason!==''||typeof r.hasOutput!=='boolean'||r.level!=='suggestion'||!UUID.test(r.toolUseID)) fail('native-system-stop');
  time(r.timestamp);
}
function qualifyPluginWriterDiagnostics(row, query) {
  const attribution = Object.hasOwn(row,'turnAttributionKey');
  const hasAssistantDiagnostic = PLUGIN_ASSISTANT_DIAGNOSTICS.some(key=>Object.hasOwn(row,key));
  if (!attribution && !hasAssistantDiagnostic) return;
  if (row.entrypoint!=='claude-vscode' || row.sessionId!==query.sessionId || row.cwd!==query.cwd
    || row.isSidechain!==false || row.parent_tool_use_id!=null || row.isApiErrorMessage===true) fail('plugin-writer-diagnostic-owner');
  if (attribution && (row.type!=='user' || row.message?.role!=='user' || row.origin?.kind!=='human'
    || row.turnOrigin!=='human' || row.promptSource!=='sdk' || typeof row.turnAttributionKey!=='string'
    || !UUID.test(row.turnAttributionKey) || row.turnAttributionKey!==row.uuid)) fail('plugin-turn-attribution');
  if (hasAssistantDiagnostic) {
    const error = assistantDiagnosticError(row,['1h']);
    if (error) fail(error);
    if (Object.hasOwn(row,'thinkingDisplay') && (row.type!=='assistant' || row.message?.role!=='assistant' || row.thinkingDisplay!=='updates')
      || Object.hasOwn(row,'thinkingDurationMs') && (row.type!=='assistant' || row.message?.role!=='assistant' || !uint(row.thinkingDurationMs))) fail('plugin-thinking-diagnostic');
    if (Object.hasOwn(row,'madeBy') && (row.type!=='assistant' || row.message?.role!=='assistant' || row.madeBy!=='model')) fail('plugin-assistant-producer');
  }
}
function typedMetadata(r, cli=false) {
  if (cli) {
    const invalidDiagnostic = assistantDiagnosticError(r);
    if (invalidDiagnostic) fail(invalidDiagnostic);
  }
  if(cli && Object.hasOwn(r,'session_id') && (typeof r.session_id!=='string' || r.session_id!==r.sessionId)) fail('native-session-alias');
  if(Object.hasOwn(r,'userType') && r.userType!=='external' || Object.hasOwn(r,'entrypoint') && r.entrypoint!==(cli?'cli':'claude-vscode') || Object.hasOwn(r,'isApiErrorMessage') && typeof r.isApiErrorMessage!=='boolean' || Object.hasOwn(r,'isMeta') && r.isMeta!==false) fail('unmeasured-native-metadata');
}
function validateCliTurnPromptAlias(r) {
  if (Object.hasOwn(r, 'turnPromptId') && (!UUID.test(r.promptId) || r.turnPromptId !== r.promptId)) fail('cli-turn-prompt-alias');
}
function cliInertAttachment(attachment) {
  if (!data(attachment) || typeof attachment.type !== 'string') return false;
  if (!Object.hasOwn(CLI_PRIVATE_ATTACHMENT_TEXT, attachment.type)) return CLI317_ATTACHMENTS.includes(attachment.type);
  const field = CLI_PRIVATE_ATTACHMENT_TEXT[attachment.type], text = attachment[field];
  return shape(attachment, ['type', field]) && typeof text === 'string' && text.length > 0
    && Buffer.byteLength(text) <= 65536 && !text.includes('\0') && Buffer.from(text).toString() === text
    && (attachment.type !== 'total_tokens_reminder' || text === '[redacted]' || /^<total_tokens>[0-9]+ tokens left<\/total_tokens>$/.test(text));
}
function validateCliSandboxResult(row, parent) {
  if (!Object.hasOwn(row, 'sandboxViolations')) return;
  const blocks = row.message.content, result = row.toolUseResult;
  const matchingCalls = parent.message.content.filter(b => b.type === 'tool_use' && b.id === blocks[0].tool_use_id);
  if (row.sandboxed !== true || !Array.isArray(row.sandboxViolations) || row.sandboxViolations.length !== 0
    || blocks.length !== 1 || blocks[0].is_error !== false || matchingCalls.length !== 1 || matchingCalls[0].name !== 'Bash'
    || !shape(result, ['stdout', 'stderr', 'interrupted', 'isImage', 'noOutputExpected'])
    || typeof result.stdout !== 'string' || typeof result.stderr !== 'string' || result.interrupted !== false
    || typeof result.isImage !== 'boolean' || typeof result.noOutputExpected !== 'boolean') fail('cli-sandbox-result');
}
function human(q, sid, cli=false, version) {
  typedMetadata(q,cli);
  if(cli&&(typeof q.cwd!=='string'||!q.cwd.startsWith('/')))fail('cli-cwd');
  if (!shape(q,[...USER_KEYS,...(cli?['session_id','turnPromptId']:['turnAttributionKey'])],['type','uuid','parentUuid','sessionId','timestamp','version','isSidechain','message','origin','turnOrigin','promptSource','promptId']) || q.type!=='user' || q.sessionId!==sid || !sameBuild(q.version,version) || q.isSidechain!==false || q.isMeta===true || q.parent_tool_use_id!=null || !UUID.test(q.uuid) || !(q.parentUuid===null || UUID.test(q.parentUuid)) || !UUID.test(q.promptId) || !shape(q.origin,['kind']) || q.origin.kind!=='human' || q.turnOrigin!=='human' || q.promptSource!==(cli?'typed':'sdk') || !shape(q.message,['role','content']) || q.message.role!=='user') fail('human-query');
  if (cli) validateCliTurnPromptAlias(q);
  if (!(typeof q.message.content==='string' || Array.isArray(q.message.content) && q.message.content.length && q.message.content.every(c=>shape(c,['type','text']) && c.type==='text' && typeof c.text==='string'))) fail('human-content');
  time(q.timestamp);
}
function input(value) {
  const cli=data(value)&&Object.hasOwn(value,'profile');
  if (cli && !isCliProfile(value.profile)) fail('explicit-profile');
  if (!shape(value,['session_id','query_uuid','jsonl',...(cli?['profile']:[])]) || typeof value.session_id !== 'string' || typeof value.query_uuid !== 'string' || !UUID.test(value.session_id) || !UUID.test(value.query_uuid) || typeof value.jsonl !== 'string') fail('explicit-input');
  if (Buffer.byteLength(value.jsonl) > 128*1024*1024) fail('source-cap');
  // A final incomplete row must never look like a complete supplied prefix.
  if (!value.jsonl.endsWith('\n')) fail('incomplete-jsonl');
  const lines = value.jsonl.slice(0,-1).split('\n'); if (!lines.length || lines.length > 20000) fail('row-cap');
  const entries = lines.map((line,i) => {
    if (!line || Buffer.byteLength(line) > 8*1024*1024) fail('row-cap');
    let r; try { r=JSON.parse(line); } catch { fail('malformed-jsonl'); }
    if (!data(r)) fail('native-row');
    return { r, ref: { row:i+1, sha256:hash(line+'\n') } };
  });
  const found=entries.filter(e=>e.r.uuid===value.query_uuid); if(found.length!==1) fail('query-membership');
  const q=found[0].r;
  const builds = new Set();let malformedBuild=false;
  const queryIndex=entries.indexOf(found[0]),nextHuman=entries.findIndex((e,n)=>n>queryIndex&&e.r.type==='user'&&(e.r.origin?.kind==='human'||e.r.turnOrigin==='human'));
  const buildRows=cli?entries:entries.slice(queryIndex,nextHuman<0?undefined:nextHuman);
  for (const {r} of buildRows) if (Object.hasOwn(r, 'version')) {
    if (!nativeBuild(r.version)) malformedBuild=true;
    else if(r.version!==undefined)builds.add(r.version);
  }
  if (builds.size > 1) fail('native-build-conflict');
  const version = builds.values().next().value;
  human(q,value.session_id,cli,version);
  if (!cli) {
    // The SDK writer alias and assistant diagnostics never select a query or supply usage.
    for (const {r} of entries) qualifyPluginWriterDiagnostics(r,q);
  }
  const s={entries,q,cli,version,buildStatus:malformedBuild?'malformed-native-build':version===undefined?'missing-native-build':'observed',queryRef:found[0].ref,sid:value.session_id,source_sha256:hash(value.jsonl)};
  if(cli) qualifyCliNodes(s);
  return s;
}
function run(value, fn) { try { return fn(input(value)); } catch(e) { return { status:'refused', reason:e.message, native_authority:false }; } }
function validateCost(r, scope={}) {
  // The selected plug-in accepts a bounded native dictionary. CLI and older
  // direct helper callers retain their existing measured cost envelope.
  if (!shape(r,COST_KEYS) || r.type!=='cost-state' || !COST_INTS.every(k=>uint(r[k])) || !money(r.totalCostUSD) || typeof r.hasUnknownModelCost!=='boolean' || r.totalAPIDurationWithoutRetries>r.totalAPIDuration || !(scope.cli===false?data(r.modelUsage)&&Object.keys(r.modelUsage).length>0&&Object.keys(r.modelUsage).length<=32&&Object.keys(r.modelUsage).every(nativeModel):shape(r.modelUsage,MODELS,[])&&Object.keys(r.modelUsage).length>0)) fail('cost-schema');
  for (const model of Object.keys(r.modelUsage)) {
    // Optional cache lifetimes are subsets of the stated aggregate, on any build.
    // Their presence grants no execution or billing authority.
    const v=r.modelUsage[model], extra=MODEL_CACHE_LIFETIMES;
    if(!shape(v,[...MODEL_INTS,'costUSD',...extra],[...MODEL_INTS,'costUSD']) || !MODEL_INTS.every(k=>uint(v[k])) || !money(v.costUSD)) fail('cost-model-schema');
    // Native lifetime details are already included in the aggregate and may
    // undercount it (older turns or responses without a reported lifetime).
    if(extra.some(k=>Object.hasOwn(v,k)&&!uint(v[k])) || extra.reduce((n,k)=>n+(v[k]??0),0)>v.cacheCreationInputTokens) fail('cost-cache-lifetimes');
  }
}
/** SDK310 measured local session shape only. Even a known-model cost is cached/billing-unverified. */
function projectCachedSessionCost(value) { return run(value, s => {
  let prior=null, selected=null; const refs=[];
  for (const e of s.entries) {
    const r=e.r; if(r.type!=='cost-state') continue;
    if(r.sessionId!==s.sid) fail('foreign-cost-session'); validateCost(r,s);
    if(r.startTime>time(s.q.timestamp)) fail('cost-epoch-after-query');
    if(prior) {
      if(r.startTime!==prior.startTime) fail('cost-epoch-changed');
      if([...COST_INTS.filter(k=>k!=='startTime'),'totalCostUSD'].some(k=>r[k]<prior[k])) fail('cost-counter-decreased');
      if(Object.keys(prior.modelUsage).some(model=>!Object.hasOwn(r.modelUsage,model))) fail('cost-model-disappeared');
      for(const model of Object.keys(prior.modelUsage)) if([...MODEL_INTS,'costUSD'].some(k=>r.modelUsage[model][k]<prior.modelUsage[model][k])) fail('cost-model-counter-decreased');
      for(const model of Object.keys(prior.modelUsage)) for(const k of MODEL_CACHE_LIFETIMES) if(Object.hasOwn(prior.modelUsage[model],k)&&(!Object.hasOwn(r.modelUsage[model],k)||r.modelUsage[model][k]<prior.modelUsage[model][k])) fail('cost-model-counter-decreased');
    }
    prior=r;selected=e;refs.push(e.ref);
  }
  if(!selected) fail('cost-missing');
  const earlier=selected.ref.row<s.queryRef.row, unknown=selected.r.hasUnknownModelCost;
  return {native_version:s.buildStatus==='malformed-native-build'?null:s.version??null,native_version_status:s.buildStatus,status:unknown||earlier?'partial':'cached',profile:'claude-native-sdk310-cached-session-cost-v1',native_authority:false,scope:'native-session-cached-amount',session_id:s.sid,selection_query_uuid:s.q.uuid,source_sha256:s.source_sha256,query_ref:s.queryRef,source_refs:refs,value_usd:selected.r.totalCostUSD,unit:'USD',basis:'unstated',native_stated_at:null,execution_account_verified:false,billing_account_verified:false,partial_reasons:[...(unknown?['native-unknown-model-cost']:[]),...(earlier?['cost-precedes-selected-query']:[])],native_fields:structuredClone(selected.r),interval_or_latest_query_cost_claimed:false};
}); }
function cacheBreakdown(v, total) {
  if(!shape(v,['ephemeral_1h_input_tokens','ephemeral_5m_input_tokens']) || !Object.values(v).every(uint) || v.ephemeral_1h_input_tokens+v.ephemeral_5m_input_tokens!==total) fail('cache-breakdown');
}
function usage(u) {
  if(!shape(u,USAGE_KEYS,TOKEN_KEYS) || !TOKEN_KEYS.every(k=>uint(u[k]))) fail('usage-schema');
  if(u.output_tokens_details!==undefined && (!shape(u.output_tokens_details,['thinking_tokens']) || !uint(u.output_tokens_details.thinking_tokens))) fail('thinking-detail');
  if(u.server_tool_use!==undefined && (!shape(u.server_tool_use,['web_search_requests','web_fetch_requests']) || !Object.values(u.server_tool_use).every(uint))) fail('server-tool-detail');
  for(const [k,v] of [['service_tier','standard'],['inference_geo','global'],['speed','standard'],['fallback_credit',null]]) if(Object.hasOwn(u,k) && u[k]!==v) fail('unmeasured-usage-metadata');
  if(u.cache_creation!==undefined) cacheBreakdown(u.cache_creation,u.cache_creation_input_tokens);
  // The measured iteration is a redundant detail, not a second billable request.
  if(u.iterations!==undefined) {
    if(!Array.isArray(u.iterations) || u.iterations.length!==1) fail('iteration-profile');
    const a=u.iterations[0]; if(!shape(a,[...TOKEN_KEYS,'type','cache_creation'],[...TOKEN_KEYS,'type']) || a.type!=='message' || !TOKEN_KEYS.every(k=>a[k]===u[k])) fail('iteration-detail');
    if(a.cache_creation!==undefined) cacheBreakdown(a.cache_creation,a.cache_creation_input_tokens);
  }
  return structuredClone(u);
}
function mainNode(r,s) {
  typedMetadata(r,s.cli);
  if(r.cwd!==s.q.cwd || r.entrypoint!==s.q.entrypoint) fail('ancestry-location');
  if(r.sessionId!==s.sid || !sameBuild(r.version,s.version) || r.isSidechain!==false || r.parent_tool_use_id!=null || r.isApiErrorMessage===true) fail('foreign-or-ineligible-ancestry');
  if(!UUID.test(r.uuid) || !UUID.test(r.parentUuid)) fail('ancestry-id'); time(r.timestamp);
  if(r.type==='assistant') {
    // CLI 2.1.325 writes the plug-in's producer marker on assistant rows. It is
    // inert writer metadata: admitted only as the literal 'model', never usage.
    const diagnostics=s.cli?['session_id','thinkingDisplay','thinkingDurationMs','madeBy',...ASSISTANT_DIAGNOSTICS,...(s.interruptedPartials?.has(r.uuid)?['isAbortedMidStream']:[])]:PLUGIN_ASSISTANT_DIAGNOSTICS;
    if(!shape(r,[...ASSISTANT_KEYS,...diagnostics],['type','uuid','parentUuid','sessionId','timestamp','version','isSidechain','message'])) fail('assistant-schema');
    if(s.cli && (Object.hasOwn(r,'thinkingDisplay') && r.thinkingDisplay!=='updates' || Object.hasOwn(r,'thinkingDurationMs') && !uint(r.thinkingDurationMs))) fail('thinking-display');
    if(s.cli && Object.hasOwn(r,'madeBy') && (r.madeBy!=='model' || r.message?.role!=='assistant')) fail('cli-assistant-producer');
  } else if(r.type==='attachment') {
    if(Object.hasOwn(r,'renderedBesideToolResult') && typeof r.renderedBesideToolResult!=='boolean') fail('attachment-rendering-flag');
    if(!shape(r,s.cli?[...ATTACHMENT_KEYS,'session_id']:ATTACHMENT_KEYS,['type','uuid','parentUuid','sessionId','timestamp','version','isSidechain','attachment'])) fail('attachment-schema');
  } else if(r.type==='user') {
    // Current SDK Read results omit this optional flag. Quantity lineage never claims tool success.
    if(!shape(r,s.cli?[...USER_KEYS,'session_id','sandboxViolations']:USER_KEYS,['type','uuid','parentUuid','sessionId','timestamp','version','isSidechain','message','sourceToolAssistantUUID','promptId']) || r.promptId!==s.q.promptId || (!UUID.test(r.sourceToolAssistantUUID) || r.sourceToolAssistantUUID!==r.parentUuid) || !shape(r.message,['role','content']) || r.message.role!=='user' || !Array.isArray(r.message.content) || !r.message.content.length || !r.message.content.every(c=>shape(c,['type','content','is_error','tool_use_id'],['type','content','tool_use_id']) && c.type==='tool_result' && (!Object.hasOwn(c,'is_error') || typeof c.is_error==='boolean') && typeof c.tool_use_id==='string' && c.tool_use_id.length>0)) fail('non-tool-user-ancestry');
  } else fail('unmeasured-ancestry-type');
}
// The CLI profile is selected explicitly by the local owner, never inferred from
// a transcript alias. Every UUID node is measured and belongs to the same main
// ancestry, including nonnumeric hook/system tails which are not request usage.
// A recognized Escape episode is ancestry only for a later completed query.
// Its changing/partial usage is never aggregated or relabelled as end_turn.
function qualifyInterruptedCliHistory(s, nodes) {
  const markers=new Set(),partials=new Set(),queries=new Set();

  const humans=s.entries.filter(e=>e.r.type==='user'&&e.r.origin?.kind==='human');
  for(let n=0;n<humans.length-1;n++){
    const q=humans[n],next=humans[n+1];if(next.ref.row>s.queryRef.row)continue;
    const episode=s.entries.filter(e=>e.ref.row>q.ref.row&&e.ref.row<next.ref.row);
    const interrupted=episode.filter(e=>Object.hasOwn(e.r,'interruptedMessageId'));
    const aborted=episode.filter(e=>Object.hasOwn(e.r,'isAbortedMidStream'));
    if(!interrupted.length&&!aborted.length)continue;
    if(interrupted.length!==1||aborted.length!==1)fail('cli-interrupted-history-count');
    const end=interrupted[0],r=end.r,body=r.message;
    const allowed=[...BASE_KEYS,'session_id','message','promptId','interruptedMessageId','interruptedByShutdown'];
    const required=['type','uuid','parentUuid','sessionId','timestamp','version','isSidechain','message','promptId','interruptedMessageId','entrypoint','cwd'];
    if(!shape(r,allowed,required)||r.type!=='user'||r.promptId!==q.r.promptId
      ||Object.hasOwn(r,'interruptedByShutdown')&&r.interruptedByShutdown!==false
      ||!shape(body,['role','content'])||body.role!=='user'||!Array.isArray(body.content)||body.content.length!==1
      ||!shape(body.content[0],['type','text'])||body.content[0].type!=='text'||body.content[0].text!=='[Request interrupted by user]'
      ||typeof r.interruptedMessageId!=='string'||!/^msg_[A-Za-z0-9]{1,160}$/.test(r.interruptedMessageId))fail('cli-interrupted-history-marker');
    const assistants=episode.filter(e=>e.r.type==='assistant'),last=assistants.at(-1);
    if(!last||last!==aborted[0]||last.r.isAbortedMidStream!==true||r.parentUuid!==last.r.uuid
      ||end.ref.row<=last.ref.row||time(r.timestamp)<time(last.r.timestamp)||time(r.timestamp)>=time(next.r.timestamp)
      ||episode.some(e=>e.r.type==='user'&&e!==end)||episode.some(e=>e.ref.row>end.ref.row&&['user','assistant'].includes(e.r.type)))fail('cli-interrupted-history-order');
    const scope={...s,q:q.r,interruptedPartials:new Set([last.r.uuid])};
    for(const e of assistants){
      mainNode(e.r,scope);const m=e.r.message;
      if(!shape(m,MESSAGE_KEYS,['id','role','content','model','usage','stop_reason'])||m.role!=='assistant'
        ||m.id!==r.interruptedMessageId||m.model!=='claude-sonnet-5-5'||m.stop_reason!==null||m.parent_tool_use_id!=null
        ||!Array.isArray(m.content)||!m.content.length||m.content.some(b=>b?.type==='text'
          ?!shape(b,['type','text'])||typeof b.text!=='string'
          :!shape(b,['type','thinking','signature'])||b.type!=='thinking'||typeof b.thinking!=='string'||typeof b.signature!=='string')
        ||time(e.r.timestamp)<time(q.r.timestamp)||time(e.r.timestamp)>time(r.timestamp))fail('cli-interrupted-history-response');
      usage(m.usage); // structural units only: no quantities from this episode escape
      if(e===last&&(m.content.length!==1||m.content[0].type!=='text'||typeof m.content[0].text!=='string'||!m.content[0].text.trim()))fail('cli-interrupted-history-aborted-text');
      let at=e;const seen=new Set();
      while(at.r.uuid!==q.r.uuid){if(seen.has(at.r.uuid))fail('cli-interrupted-history-cycle');seen.add(at.r.uuid);
        const parent=nodes.get(at.r.parentUuid);if(!parent||parent.ref.row>=at.ref.row||parent.ref.row<q.ref.row)fail('cli-interrupted-history-ancestry');
        if(parent.r.type==='assistant'&&parent.r.message?.id!==r.interruptedMessageId)fail('cli-interrupted-history-foreign-response');
        if(parent.r.type==='user'&&parent.r.uuid!==q.r.uuid)fail('cli-interrupted-history-intervention');at=parent;}
    }
    markers.add(r.uuid);partials.add(last.r.uuid);queries.add(q.r.uuid);
  }
  return {markers,partials,queries};
}
function isHistoricalCliInterruption(value, queryUuid) {
  try{return input(value).interruptedQueries?.has(queryUuid)===true;}catch{return false;}
}

// Structural parent-only native continuation grammar. The sets/maps below are
// ephemeral interpretation, not a source receipt or quantity authority. Child
// transcripts and task-notification <usage> values never enter aggregation.
function qualifyCliContinuations(s,nodes){
  // A human starts a new ownership window; it does not clear the native
  // session's tool context. Only a fully qualified earlier callback window
  // may carry names forward. The returned notices still belong to s.q only.
  if(!s.cli)return qualifyCliContinuationEpoch(s,nodes,{});
  const ancestors=new Set();let at=nodes.get(s.q.uuid);
  while(at){if(ancestors.has(at.r.uuid))fail('cli-callback-history-cycle');ancestors.add(at.r.uuid);if(at.r.parentUuid===null)break;const parent=nodes.get(at.r.parentUuid);if(!parent||parent.ref.row>=at.ref.row)fail('cli-callback-history-ancestry');at=parent;}
  if(s.entries.some(e=>e.ref.row<s.queryRef.row&&e.r.uuid&&!ancestors.has(e.r.uuid)))fail('cli-callback-noncanonical-history');
  const history={knownTools:new Set(),nativeTools:new Set(),phaseIds:new Set(),runIds:new Set(),noticeCount:0};let result;
  const queries=s.entries.filter(e=>e.r.type==='user'&&e.r.origin?.kind==='human'&&e.ref.row<=s.queryRef.row);
  for(const e of queries){
    human(e.r,s.sid,true,s.version);
    result=qualifyCliContinuationEpoch({...s,q:e.r,queryRef:e.ref},nodes,history);
    if(e.r.uuid===s.q.uuid)return result;
  }
  fail('cli-callback-query');
}
function qualifyCliContinuationEpoch(s,nodes,history){
  const out={active:false,notices:new Set(),companions:new Set(),queueRows:new Set(),promptByNode:new Map(),phaseByNode:new Map(),resumedAfter:new Map(),knownToolsBeforeNotice:new Map(),pending:false};
  if(!s.cli)return out;
  const start=s.entries.findIndex(e=>e.r.uuid===s.q.uuid);if(start<0)fail('cli-callback-query');
  const end=s.entries.findIndex((e,n)=>n>start&&e.r.type==='user'&&(e.r.origin?.kind==='human'||e.r.turnOrigin==='human'));
  const es=s.entries.slice(start,end<0?undefined:end),has=r=>r.type==='queue-operation'||r.turnCompanion===true||r.origin?.kind==='task-notification'||r.toolUseResult?.isAsync===true||Object.hasOwn(r,'pendingBackgroundAgentCount');
  if(!es.some(e=>has(e.r)))return out;out.active=true;
  const q=s.q,pos=q.turnPosition,token=v=>typeof v==='string'&&/^[A-Za-z0-9_.:-]{1,200}$/.test(v),toolName=v=>typeof v==='string'&&/^[A-Za-z][A-Za-z0-9_.:/-]{0,159}$/.test(v);
  if(!shape(pos,['promptIndex','turnIndex'])||!Object.values(pos).every(v=>uint(v)&&v>0))fail('cli-callback-human-position');
  const header=r=>{if(!UUID.test(r.uuid)||!UUID.test(r.parentUuid)||r.sessionId!==s.sid||r.session_id!=null&&r.session_id!==s.sid||!sameBuild(r.version,s.version)||r.cwd!==q.cwd||r.entrypoint!=='cli'||r.userType!=='external'||r.isSidechain!==false||r.parent_tool_use_id!=null||r.isApiErrorMessage===true)fail('cli-callback-owner');time(r.timestamp);};
  const calls=new Map(),children=new Set(),pending=new Map(),nativeTools=new Set(history.nativeTools),knownTools=new Set(history.knownTools),phaseIds=new Set(history.phaseIds),runIds=new Set(history.runIds),responsePhases=new Map();
  if(phaseIds.has(q.promptId))fail('cli-callback-replayed-human-prompt');phaseIds.add(q.promptId);
  let prompt=q.promptId,phase=q.uuid,phaseAt=time(q.timestamp),turn=pos.turnIndex,terminal=null,close=null,queued=null,companion=null,phaseMessages=new Set();
  const closeShape=r=>{header(r);const common=[...BASE_KEYS,'session_id','subtype'];if(r.subtype==='turn_duration'){
    if(!shape(r,[...common,'durationMs','messageCount','isMeta','pendingBackgroundAgentCount'],['type','uuid','parentUuid','sessionId','timestamp','version','isSidechain','subtype','durationMs','messageCount','isMeta'])||r.isMeta!==false||!uint(r.durationMs)||!uint(r.messageCount)||Object.hasOwn(r,'pendingBackgroundAgentCount')&&(!uint(r.pendingBackgroundAgentCount)||r.pendingBackgroundAgentCount<1))fail('cli-callback-duration');
  }else if(r.subtype==='stop_hook_summary'){
    try{validateStopHookSummary(r,true);}catch{fail('cli-callback-stop');}
  }else fail('cli-callback-close');};
  function notice(text){const matches=[];for(const c of pending.values())try{const n=require('./claude_cli310_fork_metadata').taskNotice(text,{sid:s.sid,childId:c.child,parentToolUseId:c.tool,outputFile:c.result.outputFile});matches.push({c,n});}catch{}if(matches.length!==1)fail('cli-callback-notice-owner');return matches[0];}
  for(const e of es.slice(1)){
    const r=e.r;
    if(r.type==='tools-used'){
      if(!shape(r,['type','sessionId','tools'])||r.sessionId!==s.sid||!Array.isArray(r.tools)||r.tools.length>128||!r.tools.every(toolName)||new Set(r.tools).size!==r.tools.length||[...nativeTools].some(n=>!r.tools.includes(n)))fail('cli-callback-tools');
      nativeTools.clear();for(const n of r.tools)nativeTools.add(n);continue;
    }
    if(r.type==='queue-operation'){
      if(r.sessionId!==s.sid||!['enqueue','dequeue'].includes(r.operation)||!shape(r,['type','operation','timestamp','sessionId',...(r.operation==='enqueue'?['content']:[])]))fail('cli-callback-queue');
      const at=time(r.timestamp);
      if(!pending.size||at<phaseAt)fail('cli-callback-queue-boundary');
      // A sibling can finish while the parent handles an earlier callback.
      // The dequeue row can precede the close row in the file. The consumed
      // notification below joins the native times to the exact parent close.
      if(r.operation==='enqueue'){
        if(queued||companion)fail('cli-callback-queue-overlap');
        const match=notice(r.content);
        if(at<match.c.ackAt)fail('cli-callback-queue-boundary');
        // A child with its own live background work needs its child-side
        // settlement evidence before an ordinary cohort can drain.
        if(match.n.pending_own_background)fail('cli-callback-child-still-pending');
        queued={...match,content:r.content,enqueue_at:at,dequeue_at:null};
      }
      else {if(!queued||queued.dequeue_at!==null||at<queued.enqueue_at)fail('cli-callback-dequeue');queued.dequeue_at=at;}
      out.queueRows.add(e.ref.row);continue;
    }
    if(!r.uuid)continue;
    header(r);out.promptByNode.set(r.uuid,prompt);out.phaseByNode.set(r.uuid,phase);
    if(r.type==='user'&&isCliExitContent(r.message?.content))continue;
    if(r.type==='user'&&r.turnCompanion===true){
      if(!queued||queued.dequeue_at===null||!close||companion||!shape(r,[...BASE_KEYS,'session_id','promptId','message','isMeta','turnCompanion','queueSkipAttachments'],['type','uuid','parentUuid','sessionId','timestamp','version','isSidechain','promptId','message','isMeta','turnCompanion','queueSkipAttachments'])||r.isMeta!==true||r.queueSkipAttachments!==true||!UUID.test(r.promptId)||phaseIds.has(r.promptId)||r.parentUuid!==close.uuid||!shape(r.message,['role','content'])||r.message.role!=='user'||typeof r.message.content!=='string'||time(r.timestamp)<queued.dequeue_at)fail('cli-callback-companion');
      const m=/^<system-reminder>\n<tools-used-before-summary>([^<>\n]+)<\/tools-used-before-summary>\n<\/system-reminder>$/.exec(r.message.content),names=m?m[1].split(', '):[];
      if(!names.length||names.length>128||!names.every(toolName)||new Set(names).size!==names.length||names.join(', ')!==[...names].sort().join(', ')||names.some(n=>!nativeTools.has(n)||knownTools.has(n)))fail('cli-callback-companion-tools');
      companion={r,names};out.companions.add(r.uuid);continue;
    }
    if(r.type==='user'&&r.origin?.kind==='task-notification'){
      const allowed=[...USER_KEYS,'session_id','queueSkipAttachments','turnPromptId'];if(!shape(r,allowed,['type','uuid','parentUuid','sessionId','timestamp','version','isSidechain','message','promptId','origin','promptSource','turnOrigin','turnPosition','queueSkipAttachments']))fail('cli-callback-user');
      if(!queued||queued.dequeue_at===null||!close||!terminal||nodes.get(close.parentUuid)?.r.parentUuid!==terminal.uuid
        ||queued.dequeue_at<time(close.timestamp)
        ||r.message?.content!==queued.content||!UUID.test(r.promptId)||phaseIds.has(r.promptId)
        ||r.parentUuid!==(companion?.r.uuid||close.uuid)||time(r.timestamp)<queued.dequeue_at
        ||companion&&(r.promptId!==companion.r.promptId||time(r.timestamp)<time(companion.r.timestamp)))fail('cli-callback-user-boundary');
      require('./claude_cli310_fork_metadata').taskNoticeUser(r,{sid:s.sid,childId:queued.c.child,parentToolUseId:queued.c.tool,outputFile:queued.c.result.outputFile});
      validateCliTurnPromptAlias(r);
      if(r.turnPosition.promptIndex!==pos.promptIndex||r.turnPosition.turnIndex!==turn+1||runIds.has(r.origin.runId))fail('cli-callback-user-position');
      if(!companion&&(!out.notices.size&&!history.noticeCount||[...nativeTools].some(n=>!knownTools.has(n))))fail('cli-callback-companion-missing');
      out.knownToolsBeforeNotice.set(r.uuid,new Set(knownTools));
      if(companion)for(const n of companion.names)knownTools.add(n);
      out.resumedAfter.set(terminal.message.id||terminal.uuid,r.uuid);out.notices.add(r.uuid);pending.delete(queued.c.child);runIds.add(r.origin.runId);phaseIds.add(r.promptId);turn=r.turnPosition.turnIndex;prompt=r.promptId;phase=r.uuid;phaseAt=time(r.timestamp);
      out.promptByNode.set(r.uuid,prompt);out.phaseByNode.set(r.uuid,phase);terminal=null;close=null;queued=null;companion=null;phaseMessages=new Set();continue;
    }
    if(r.type==='assistant'){
      if(!shape(r.message,MESSAGE_KEYS,['role','content'])||r.message.role!=='assistant'||!Array.isArray(r.message.content))fail('cli-callback-assistant');
      if(r.message.id){if(responsePhases.has(r.message.id)&&responsePhases.get(r.message.id)!==phase)fail('cli-callback-replayed-response');responsePhases.set(r.message.id,phase);}
      const messageId=r.message.id||r.uuid;if(terminal&&!phaseMessages.has(messageId))fail('cli-callback-unowned-resume');phaseMessages.add(messageId);
      for(const b of r.message.content)if(b?.type==='tool_use'){
        if(!token(b.id)||typeof b.name!=='string')fail('cli-callback-tool');knownTools.add(b.name);
        if(b.name==='Agent'){
          if(!shape(b,['type','id','name','input','caller'],['type','id','name','input'])||Object.hasOwn(b,'caller')&&(!shape(b.caller,['type'])||b.caller.type!=='direct'))fail('cli-callback-agent-block');
          const typed=shape(b.input,['description','subagent_type','prompt','model','effort'],['description','subagent_type','prompt'])
            &&b.input.subagent_type==='general-purpose';
          // An omitted subtype preserves callback ownership through the closed
          // wire declaration and later native acknowledgment. It supplies no type claim.
          const wire=shape(r.wireToolInputs,[b.id])?r.wireToolInputs[b.id]:null;
          const defaults=shape(b.input,['description','prompt'])&&shape(wire,['description','prompt'])
            &&wire.description===b.input.description&&wire.prompt===b.input.prompt;
          if(!(typed||defaults)||!['description','prompt'].every(k=>typeof b.input[k]==='string'&&b.input[k].length>0&&b.input[k].length<=65536)
            ||Object.hasOwn(b.input,'model')&&!['sonnet','haiku','opus','fable'].includes(b.input.model)
            ||Object.hasOwn(b.input,'effort')&&!['low','medium','high','xhigh','max'].includes(b.input.effort))fail('cli-callback-agent-input');
          const old=calls.get(b.id);
          if(old){
            if(old.phase!==phase||old.messageId!==messageId||JSON.stringify(old.input)!==JSON.stringify(b.input))fail('cli-callback-agent-duplicate');
          }else{
            // A cohort can add siblings within its own execution phase.
            // A later callback can open a new cohort once the earlier one drains.
            if(pending.size&&pending.values().next().value.phase!==phase)fail('cli-callback-cohort-pending');
            calls.set(b.id,{tool:b.id,input:b.input,assistant:r,phase,messageId,child:null,result:null});
          }
        }
      }
      if(r.message.stop_reason==='end_turn')terminal=r;
    }else if(r.type==='user'&&r.toolUseResult?.isAsync===true){
      const result=r.toolUseResult,parent=nodes.get(r.parentUuid)?.r,blocks=r.message?.content;
      if(!shape(result,['isAsync','status','agentId','description','resolvedModel','prompt','outputFile','canReadOutputFile','canContinueAgent'])||result.status!=='async_launched'||!token(result.agentId)||typeof result.resolvedModel!=='string'||!/^claude-(?:sonnet|haiku|opus|fable)-[0-9]+(?:-[0-9]+)*$/.test(result.resolvedModel)||result.canReadOutputFile!==true||typeof result.canContinueAgent!=='boolean'||!Array.isArray(blocks)||blocks.length!==1||blocks[0].type!=='tool_result'||blocks[0].is_error===true||!parent||parent.type!=='assistant'||r.sourceToolAssistantUUID!==parent.uuid||r.promptId!==prompt)fail('cli-callback-agent-result');
      const c=calls.get(blocks[0].tool_use_id),ackAt=time(r.timestamp);
      if(!c||c.phase!==phase||c.assistant.uuid!==parent.uuid||c.child||children.has(result.agentId)||close
        ||time(c.assistant.timestamp)<phaseAt||ackAt<time(c.assistant.timestamp)
        ||result.description!==c.input.description||result.prompt!==c.input.prompt
        ||typeof result.outputFile!=='string'||!result.outputFile.endsWith('/'+s.sid+'/tasks/'+result.agentId+'.output'))fail('cli-callback-agent-lineage');
      c.child=result.agentId;c.result=result;c.ackAt=ackAt;children.add(c.child);pending.set(c.child,c);
    }else if(r.type==='system'){
      closeShape(r);if(r.subtype==='turn_duration'){
        const stop=nodes.get(r.parentUuid)?.r,closeAt=time(r.timestamp);
        // File order can differ from native time, but a close cannot count
        // an outstanding child whose native acknowledgment is still ahead.
        if(!terminal||!stop||stop.type!=='system'||stop.subtype!=='stop_hook_summary'||stop.parentUuid!==terminal.uuid
          ||time(stop.timestamp)<time(terminal.timestamp)||closeAt<time(stop.timestamp)
          ||(r.pendingBackgroundAgentCount??0)!==pending.size
          ||[...pending.values()].some(child=>child.ackAt>closeAt))fail('cli-callback-close-lineage');
        close=r;
      }
    }
  }
  out.pending=!!(pending.size||[...calls.values()].some(c=>!c.child)||queued||companion||!terminal||!close||nodes.get(close.parentUuid)?.r.parentUuid!==terminal.uuid);
  if(end>=0&&out.pending)fail('cli-callback-human-with-pending');
  history.knownTools=knownTools;history.nativeTools=nativeTools;history.phaseIds=phaseIds;history.runIds=runIds;history.noticeCount=(history.noticeCount||0)+out.notices.size;return out;
}

function qualifyCliNodes(s) {
  // Every historical human remains a distinct, strictly ordered native epoch.
  // This is CLI-only; the implicit plugin profile retains its original grammar.
  const prompts=new Set();let previous=-Infinity;
  for(const {r}of s.entries)if(r.type==='user'&&(r.origin?.kind==='human'||r.turnOrigin==='human')){
    human(r,s.sid,true,s.version);const at=time(r.timestamp);
    if(prompts.has(r.promptId)||at<=previous)fail('cli-human-epoch');
    prompts.add(r.promptId);previous=at;
  }
  const nodes=new Map();for(const e of s.entries)if(Object.hasOwn(e.r,'uuid')){if(!UUID.test(e.r.uuid)||nodes.has(e.r.uuid))fail('duplicate-row-uuid');nodes.set(e.r.uuid,e);}
  const continuation={active:false,notices:new Set(),companions:new Set(),queueRows:new Set(),promptByNode:new Map(),phaseByNode:new Map(),resumedAfter:new Map(),pendingQueries:new Set(),queries:new Set()};
  const history={knownTools:new Set(),nativeTools:new Set(),phaseIds:new Set(),runIds:new Set(),noticeCount:0};
  for(const e of s.entries.filter(e=>e.r.type==='user'&&e.r.origin?.kind==='human'&&e.ref.row<=s.queryRef.row)){
    const c=qualifyCliContinuationEpoch({...s,q:e.r,queryRef:e.ref},nodes,history);if(!c.active)continue;continuation.active=true;continuation.queries.add(e.r.uuid);if(c.pending)continuation.pendingQueries.add(e.r.uuid);
    for(const k of ['notices','companions','queueRows'])for(const v of c[k])continuation[k].add(v);for(const k of ['promptByNode','phaseByNode','resumedAfter'])for(const [a,b]of c[k])continuation[k].set(a,b);
  }s.continuations=continuation;
  for(const e of s.entries) {
    const r=e.r;if(Object.hasOwn(r,'uuid'))continue;
    if(r.type==='cost-state')continue; // Closed quantity grammar is checked separately.
    if(continuation.queueRows.has(e.ref.row))continue;
    const metadata=CLI317_METADATA;
    const keys=Object.hasOwn(metadata,r.type)?metadata[r.type]:null;
    if(!keys||!shape(r,['type',...keys],['type'])||Object.hasOwn(r,'sessionId')&&r.sessionId!==s.sid||Object.hasOwn(r,'version')&&!sameBuild(r.version,s.version))fail('unmeasured-cli-record');
  }
  const interrupted=qualifyInterruptedCliHistory(s,nodes);s.interruptedPartials=interrupted.partials;s.interruptedQueries=interrupted.queries;
  const exitNodes=qualifyCliExit(s,nodes);
  const roots=new Set();let node=nodes.get(s.q.uuid);
  while(node && node.r.uuid!==null) {
    if(roots.has(node.r.uuid)) fail('ancestry-cycle');roots.add(node.r.uuid);
    if(node.r.parentUuid===null) break;
    const parent=nodes.get(node.r.parentUuid);
    // Episode-only historical validation may begin with the explicit query.
    if(!parent && node.r.uuid===s.q.uuid) break;
    if(!parent||parent.ref.row>=node.ref.row) fail('missing-or-forward-ancestry');node=parent;
  }
  for(const e of nodes.values()) {
    const r=e.r;if(!exitNodes.has(r.uuid)&&!continuation.companions.has(r.uuid))typedMetadata(r,true);
    if(r.sessionId!==s.sid||r.cwd!==s.q.cwd||r.entrypoint!=='cli'||!sameBuild(r.version,s.version)||r.isSidechain!==false||r.parent_tool_use_id!=null||r.isApiErrorMessage===true) fail('foreign-or-ineligible-cli-node');
    time(r.timestamp);
    if(exitNodes.has(r.uuid)) {
      // Already checked as the closed three-row local /exit tail below. It
      // never enters human selection, tool results or request aggregation.
    } else if(interrupted.markers.has(r.uuid)) {
      // Exact native Escape marker checked above; no tool result/quantity authority.
    } else if(continuation.notices.has(r.uuid)||continuation.companions.has(r.uuid)) {
      // Closed own nonhuman callback rows: lineage only, never human/request usage.
    } else if(r.type==='user'&&(r.origin?.kind==='human'||r.turnOrigin==='human')) {
      human(r,s.sid,true,s.version);if(e.ref.row>s.queryRef.row) fail('newer-cli-human');
    } else if(r.type==='attachment') {
      if(!shape(r,[...ATTACHMENT_KEYS,'session_id'],['type','uuid','parentUuid','sessionId','timestamp','version','isSidechain','attachment'])||!cliInertAttachment(r.attachment)||Object.hasOwn(r,'renderedBesideToolResult')&&typeof r.renderedBesideToolResult!=='boolean') fail('cli-attachment-schema');
    } else if(r.type==='system') {
      const common=[...BASE_KEYS,'session_id','subtype'];
      if(r.subtype==='turn_duration') {
        if(!shape(r,[...common,'durationMs','messageCount','isMeta',...(continuation.active?['pendingBackgroundAgentCount']:[])],['type','uuid','parentUuid','sessionId','timestamp','version','isSidechain','subtype','durationMs','messageCount','isMeta'])||r.isMeta!==false||!uint(r.durationMs)||!uint(r.messageCount)||Object.hasOwn(r,'pendingBackgroundAgentCount')&&!uint(r.pendingBackgroundAgentCount)) fail('cli-system-duration');
      } else if(r.subtype==='stop_hook_summary') {
        try{validateStopHookSummary(r,true);}catch{fail('cli-system-stop');}
      } else fail('unmeasured-cli-system');
    } else {const prior=s.entries.filter(x=>x.ref.row<=e.ref.row&&x.r.type==='user'&&(x.r.origin?.kind==='human'||x.r.turnOrigin==='human')).at(-1),prompt=continuation.promptByNode.get(r.uuid);mainNode(r,prior?{...s,q:{...prior.r,...(prompt?{promptId:prompt}:{})}}:s);}
    if(r.type==='user'&&!r.origin?.kind&&!exitNodes.has(r.uuid)&&!interrupted.markers.has(r.uuid)&&!continuation.companions.has(r.uuid)){
      const parent=nodes.get(r.parentUuid)?.r;
      if(!r.message.content.every(c=>Array.isArray(parent?.message?.content)&&parent.message.content.some(b=>b?.type==='tool_use'&&b.id===c.tool_use_id)))fail('tool-result-identity');
      validateCliSandboxResult(r, parent);
    }
    if(e.ref.row<s.queryRef.row && !roots.has(r.uuid)) fail('noncanonical-cli-prefix');
    if(e.ref.row>s.queryRef.row) {
      let current=e;const seen=new Set();
      while(current.r.uuid!==s.q.uuid) {
        if(seen.has(current.r.uuid)) fail('ancestry-cycle');seen.add(current.r.uuid);
        const parent=nodes.get(current.r.parentUuid);
        if(!parent||parent.ref.row>=current.ref.row) fail('foreign-cli-node');current=parent;
      }
    }
  }
}
function qualifyCliExit(s,nodes) {
  const out=new Set();
  const starts=s.entries.filter(e=>e.r.type==='user'&&e.r.message?.content===CLI317_EXIT_CAVEAT);
  if(!starts.length)return out;
  if(starts.length!==1)fail('cli-local-exit');
  const first=starts[0],tail=s.entries.slice(first.ref.row-1,first.ref.row+2);
  const prior=[...nodes.values()].filter(e=>e.ref.row<first.ref.row).at(-1);
  const terminal=s.entries.filter(e=>e.ref.row<first.ref.row&&e.r.type==='assistant').at(-1);
  if(tail.length!==3||!prior||first.r.parentUuid!==prior.r.uuid||terminal?.r.message?.stop_reason!=='end_turn'||first.ref.row<=s.queryRef.row||time(first.r.timestamp)<time(terminal.r.timestamp)||s.entries.some(e=>e.ref.row>tail[2].ref.row&&Object.hasOwn(e.r,'uuid')))fail('cli-local-exit');
  const allowed=[...BASE_KEYS,'session_id','promptId','message','isMeta'];
  const required=['type','uuid','parentUuid','sessionId','timestamp','version','isSidechain','message','promptId','userType','entrypoint','cwd'];
  for(let n=0;n<3;n++) {
    const r=tail[n].r;
    if(!shape(r,allowed,required)||r.type!=='user'||r.userType!=='external'||!UUID.test(r.promptId)||r.promptId!==first.r.promptId)fail('cli-local-exit');
    // Command/output objects can be created before the caveat (ordinary03
    // records a 1ms reversal). Native source order and UUID ancestry order this
    // nonnumeric tail; each timestamp must still follow the completed request.
    if(time(r.timestamp)<time(terminal.r.timestamp))fail('cli-local-exit');
    if(n===0?r.isMeta!==true:Object.hasOwn(r,'isMeta')||r.parentUuid!==tail[n-1].r.uuid)fail('cli-local-exit');
    if(!shape(r.message,['role','content'])||r.message.role!=='user'||(n<2?r.message.content!==[CLI317_EXIT_CAVEAT,CLI317_EXIT_COMMAND][n]:!CLI317_EXIT_OUTPUTS.includes(r.message.content)))fail('cli-local-exit');
    if(Object.hasOwn(r,'session_id')&&r.session_id!==s.sid||Object.hasOwn(r,'isApiErrorMessage')&&r.isApiErrorMessage!==false)fail('cli-local-exit');
    if(s.entries.some(e=>(e.r.origin?.kind==='human'||e.r.turnOrigin==='human')&&e.r.promptId===r.promptId))fail('cli-local-exit');
    out.add(r.uuid);
  }
  return out;
}
/** Counts unique native requests under one explicit original human query, not context occupancy.
 * First-seen distinct request order selects context; identical repeats add refs only, never clocks.
 * cwd/entrypoint are optional consistency metadata, never physical frontend/owner proof. */
function aggregateQueryRequestUsage(value) { return run(value, s => {
  const nodes=new Map();for(const e of s.entries) if(e.r.uuid) {if(nodes.has(e.r.uuid)) fail('duplicate-row-uuid');nodes.set(e.r.uuid,e);}
  const queryAt=time(s.q.timestamp), requests=new Map(),refs=new Map([[s.queryRef.row,s.queryRef]]);let terminal=false,terminalEntry=null,lastAt=queryAt,lastContext=null,lastTimestamp=null,lastContextRef=null;
  let cliQueryModel;
  for(const e of s.entries) {
    const r=e.r;if(e.ref.row<=s.queryRef.row) continue;
    // A genuine later human episode is an explicit boundary; its usage is never borrowed.
    if(r.type==='user' && r.sessionId===s.sid && (r.origin?.kind==='human' || r.turnOrigin==='human')) {human(r,s.sid,s.cli,s.version);break;}
    if(r.type!=='assistant') continue;
    let current=e,seen=new Set();
    while(current.r.uuid!==s.q.uuid) {
      if(seen.has(current.r.uuid)) fail('ancestry-cycle');seen.add(current.r.uuid);
      const callback=s.continuations?.queries.has(s.q.uuid),nonrequest=callback&&(s.continuations.notices.has(current.r.uuid)||s.continuations.companions.has(current.r.uuid)||current.r.type==='system');
      if(!nonrequest){const prompt=callback?s.continuations.promptByNode.get(current.r.uuid):null;mainNode(current.r,prompt?{...s,q:{...s.q,promptId:prompt}}:s);}refs.set(current.ref.row,current.ref);
      const parent=nodes.get(current.r.parentUuid);if(!parent || parent.ref.row>=current.ref.row) fail('missing-or-forward-ancestry');
      if(current.r.type==='user'&&!nonrequest && !current.r.message.content.every(c=>Array.isArray(parent.r.message?.content) && parent.r.message.content.some(b=>b?.type==='tool_use' && b.id===c.tool_use_id))) fail('tool-result-identity');
      current=parent;
    }
    const m=r.message;if(!shape(m,MESSAGE_KEYS,['id','role','content','model','usage','stop_reason']) || m.role!=='assistant' || typeof m.id!=='string' || !/^msg_[A-Za-z0-9]{1,160}$/.test(m.id) || !(s.cli?MODELS.includes(m.model):nativeModel(m.model)) || m.parent_tool_use_id!=null || ![null,'tool_use','end_turn'].includes(m.stop_reason)) fail('assistant-message');
    if (s.cli) {
      // A selected CLI query and its owned callbacks retain one native model.
      cliQueryModel ??= m.model;
      if (m.model !== cliQueryModel) fail('assistant-message');
    }
    const at=time(r.timestamp);if(at<queryAt) fail('request-time-order');
    const u=usage(m.usage),fingerprint=canonical([m.model,u]);let req=requests.get(m.id);
    if(req) {if(req.fingerprint!==fingerprint || s.cli && req.stop_reason!==m.stop_reason) fail('conflicting-message-usage');req.source_refs.push(e.ref);}
    else {
      if(terminal){const notice=s.continuations?.resumedAfter.get(terminalEntry.r.message.id);if(!notice||s.continuations.phaseByNode.get(r.uuid)!==notice)fail('request-after-terminal');terminal=false;terminalEntry=null;}if(at<lastAt) fail('request-time-order');lastAt=at;
      req={...(s.cli?{stop_reason:m.stop_reason}:{}),message_id:m.id,model:m.model,stated_at:r.timestamp,native_usage:u,source_refs:[e.ref],fingerprint};requests.set(m.id,req);
      if(m.stop_reason==='end_turn') {terminal=true;terminalEntry=e;}
      const context=u.input_tokens+u.cache_creation_input_tokens+u.cache_read_input_tokens;if(!uint(context)) fail('context-overflow');
      lastContext=context;lastTimestamp=r.timestamp;lastContextRef=e.ref;
    }
  }
  if(s.cli&&terminalEntry){
    const ancestry=new Set();let node=terminalEntry;
    while(node.r.uuid!==s.q.uuid){if(node.r.type==='assistant')ancestry.add(node.r.message.id);node=nodes.get(node.r.parentUuid);}
    if([...requests.keys()].some(id=>!ancestry.has(id)))fail('nonterminal-request-branch');
  }
  if(!requests.size) fail('request-usage-missing');const total=Object.fromEntries(TOKEN_KEYS.map(k=>[k,0]));
  for(const q of requests.values()) for(const k of TOKEN_KEYS) {total[k]+=q.native_usage[k];if(!uint(total[k])) fail('aggregate-overflow');}
  const processed=total.input_tokens+total.cache_creation_input_tokens+total.cache_read_input_tokens;if(!uint(processed)) fail('aggregate-overflow');
  const pending=s.continuations?.pendingQueries.has(s.q.uuid);if(pending)terminal=false;
  return {native_version:s.buildStatus==='malformed-native-build'?null:s.version??null,native_version_status:s.buildStatus,status:terminal?'terminal-observed':'partial',partial_reasons:terminal?[]:[pending?'native-background-work-pending':'no-native-end-turn'],profile:'claude-native-sdk310-query-request-usage-v1',native_authority:false,capture_completeness_claimed:false,session_id:s.sid,query_uuid:s.q.uuid,source_sha256:s.source_sha256,source_refs:[...refs.values()].sort((a,b)=>a.row-b.row),request_count:requests.size,requests:[...requests.values()].map(({fingerprint,stop_reason,...q})=>q),totals:total,processed_input_tokens:processed,processed_input_includes_repeated_context:true,latest_context_used_tokens:lastContext,latest_context_stated_at:lastTimestamp,latest_context_source_ref:lastContextRef};
}); }
// Pure closed grammars shared by the child parent-prefix reader; no live authority.
module.exports={validateStopHookSummary,cliAssistantDiagnosticError:assistantDiagnosticError,PLUGIN_WRITER_DIAGNOSTICS,CLI_PRIVATE_ATTACHMENT_TEXT,validateCost,qualifyCliExit,qualifyCliContinuations,isHistoricalCliInterruption,CLI_RECORD_PROFILE,nativeBuild,sameBuild,CLI_PROFILE,CLI316_PROFILE,CLI317_PROFILE,CLI318_PROFILE,CLI319_PROFILE,isCliProfile,cliProfileForVersion,isCliExitContent,projectCachedSessionCost,aggregateQueryRequestUsage};
