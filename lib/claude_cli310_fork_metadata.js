'use strict';
// Measured LOCAL CLI 2.1.310 builtin interactive fork. Facts only: no admission,
// source/currentness authority, context estimate or inherited parent metadata.
const {types,isDeepStrictEqual:eq}=require('node:util'),path=require('node:path'),crypto=require('node:crypto');
const ORDINARY_BUILTINS=Object.freeze(['claude','claude-code-guide','Explore','general-purpose','Plan','statusline-setup']);
const ordinaryBuiltinType=v=>typeof v==='string'&&ORDINARY_BUILTINS.includes(v);
const CONTRACT='claude-cli310-fork-child-metadata-input-v1',COMPONENT='claude-cli310-fork-child-metadata-field-v1';
const fail=m=>{throw Error('cli310-child-metadata: '+m);},need=(v,m)=>{if(!v)fail(m);};
const hash=b=>crypto.createHash('sha256').update(b).digest('hex'),uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(v),token=v=>typeof v==='string'&&/^[A-Za-z0-9_.:-]{1,200}$/.test(v);
function inert(v,depth=0,seen=new Set(),budget={n:0}){need(++budget.n<=300000&&depth<=45,'inert bound');if(v===null||typeof v==='boolean')return;if(typeof v==='string'){need(v.length<=4194304,'string bound');return;}if(typeof v==='number'){need(Number.isFinite(v),'number');return;}need(v&&typeof v==='object'&&!types.isProxy(v)&&!seen.has(v)&&[Object.prototype,null,Array.prototype].includes(Object.getPrototypeOf(v)),'inert');seen.add(v);if(Array.isArray(v))need(v.length<=10000&&Object.keys(v).length===v.length,'array');for(const k of Reflect.ownKeys(v)){const d=Object.getOwnPropertyDescriptor(v,k);need(typeof k==='string'&&Object.hasOwn(d,'value')&&(d.enumerable||Array.isArray(v)&&k==='length'),'descriptor');inert(d.value,depth+1,seen,budget);}seen.delete(v);}
const closed=(v,ks)=>v&&typeof v==='object'&&!Array.isArray(v)&&eq(Object.keys(v).sort(),ks.slice().sort());
const norm=k=>k.replace(/[_-]/g,'').toLowerCase();
const phaseAliases = new Map(Object.entries({
 query: ['queryid','queryuuid','nativequeryid','nativequeryuuid','currentqueryid','currentqueryuuid','usermessageuuid'],
 parentQuery: ['parentqueryid','parentqueryuuid'],
 prompt: ['promptid','promptuuid','nativepromptid','nativepromptuuid','currentpromptid','currentpromptuuid'],
}).flatMap(([family,keys]) => keys.map(key => [key,family])));
function checkPhaseAlias(family,value,phase,requireBound) {
 const expected = phase[family];
 if (expected || requireBound) need(expected && value===expected,
  family==='parentQuery'?'parent query alias':family+' alias');
}
function aliases(o,{sid,childId=null,cwd,query=null,parentQuery=null,parentToolUseId=null,prompt=null,root=false,host='',requirePhaseBinding=false}={}){const phase={query,parentQuery:parentQuery||query,prompt};for(const[k,v]of Object.entries(o||{})){const n=norm(k);if(n==='sourcekind')need(v==null||v==='','source kind');if(['issidechain','issubagent','sidechain'].includes(n))need(root?v==null||v===false:v==null||v===true,'source role');if(['sessionid','sessionuuid','nativesessionid','nativesessionuuid','threadid','threaduuid','conversationid','conversationuuid'].includes(n))need(v===sid,'session alias');if(['host','hostid','sshtarget','sshhost','remotehost','hostname','remotehostid','sourcehost','sourcehostid','originhost','originhostid','executionhost','executionhostid'].includes(n))need(v==null||v===''||host&&v===host,'source host');if(['source','executionsource','originsource','executionmode','executionkind','executionroute'].includes(n))need(v===(host?'ssh':'local')||v==null||v==='','source route');if(['cwd','workspacepath','projectpath'].includes(n))need(v===cwd,'cwd alias');if(['agentid','agentuuid','nativeagentid','nativeagentuuid','subagentid','subagentuuid','childid','childagentid'].includes(n))need(root?v==null||v==='':v===childId,'child alias');if(['parenttooluseid','parenttoolcallid'].includes(n))need(parentToolUseId?v===parentToolUseId:v==null||v==='','parent tool alias');if(['parenttaskid','parentagentid','parentconversationid','parentthreadid','parentsessionid'].includes(n))need(v==null||v==='','foreign parent alias');if(['error','iserror','interrupted','isinterrupted','cancelled','iscancelled','canceled','iscanceled','isapierrormessage','isremote'].includes(n))need(v==null||v===false,'failed source');const family=phaseAliases.get(n);if(family)checkPhaseAlias(family,v,phase,requirePhaseBinding);}}
// A hook-only root phase can get a query UUID from its own Submit. Tool and
// Stop aliases can corroborate that owner but cannot supply it themselves.
function rootHookPhaseMatches(submit,records,{sid,cwd,prompt,host=''}) {
 const owner = Object.entries(submit || {}).find(([key]) => phaseAliases.get(norm(key))==='query');
 const query = owner ? owner[1] : null;
 if (owner && !uuid(query)) return false;
 const scope = {sid,cwd,prompt,host,root:true,query,requirePhaseBinding:true};
 try {
  if (submit) aliases(submit,scope);
  for (const record of records) aliases(record,scope);
  return true;
 } catch { return false; }
}
// Only a separately validated own child call/result edge may treat this exact
// diagnostic flag as neutral. Parent ACKs, handbacks and other failure aliases
// keep the ordinary refusal. The original source bytes are never changed.
function ownToolResultAliases(block,scope,owned=false){if(owned&&block.type==='tool_result'&&block.is_error===true){need(closed(block,['type','tool_use_id','content','is_error'])&&token(block.tool_use_id)&&(typeof block.content==='string'||Array.isArray(block.content)),'own tool error diagnostic');aliases({...block,is_error:false},scope);}else aliases(block,scope);}
function local(w){try{inert(w);need(w.kind==='ide_agent'&&w.provider==='claude'&&w.surface==='cli'&&w.source==='local'&&path.isAbsolute(w.workspace_path)&&uuid(w.session_id)&&path.isAbsolute(w.transcript_path)&&path.basename(w.transcript_path,'.jsonl')===w.session_id,'local watch');aliases(w,{sid:w.session_id,cwd:w.workspace_path,root:true});if(w.lifecycle!=null){need(typeof w.lifecycle==='object'&&!Array.isArray(w.lifecycle),'watch lifecycle');aliases(w.lifecycle,{sid:w.session_id,cwd:w.workspace_path,root:true});}return true;}catch{return false;}}
// Native builds are optional identity metadata. Every recognized family is
// qualified from its record roles, fields, ancestry and typed values below.
const {cliAssistantDiagnosticError,nativeBuild,sameBuild}=require('./claude_native_session_usage');
// Deprecated compatibility exports: build metadata never grants or blocks a family.
const rootCliVersion=()=>true,ordinaryCliVersion=()=>true,forkCliVersion=()=>true,permissionCliVersion=()=>true;
// These are historical wire labels, retained solely for old recordings.
const forkLabels=Object.freeze({'local-cli310-builtin-interactive-fork':'2.1.310','local-cli317-builtin-interactive-fork':'2.1.317','local-cli318-builtin-interactive-fork':'2.1.318','local-cli319-builtin-interactive-fork':'2.1.319'});
const ordinaryLabels=Object.freeze(Object.fromEntries(['local','ssh'].flatMap(route=>['317','318','319'].map(build=>[route+'-cli'+build+'-ordinary-builtin','2.1.'+build]))));
const forkCliProfileVersion=v=>typeof v==='string'&&Object.hasOwn(forkLabels,v)?forkLabels[v]:null;
const ordinaryCliProfileVersion=v=>typeof v==='string'&&Object.hasOwn(ordinaryLabels,v)?ordinaryLabels[v]:null;
const isForkCliProfile=v=>v==='local-cli-builtin-interactive-fork'||forkCliProfileVersion(v)!==null;
const ordinary317Profile=v=>v==='local-cli-ordinary-builtin'||v==='ssh-cli-ordinary-builtin'||ordinaryCliProfileVersion(v)!==null;
function factsNativeVersion(f){return Object.hasOwn(f,'native_version')?(f.native_version===null?undefined:f.native_version):ordinaryCliProfileVersion(f.profile)??forkCliProfileVersion(f.profile)??undefined;}
function profileFacts(version,kind,route='local',rows=[]){
 const malformed=rows.some(r=>Object.hasOwn(r,'version')&&!nativeBuild(r.version));
 const labels=kind==='ordinary-builtin'?ordinaryLabels:forkLabels;
 const profile=!malformed&&Object.keys(labels).find(p=>p.startsWith(route+'-')&&labels[p]===version);
 return profile?{profile}:{profile:route+'-cli-'+kind,native_version:malformed?null:version??null,native_version_status:malformed?'malformed-native-build':version===undefined?'missing-native-build':'observed'};
}
function observedBuild(rows){const builds=new Set();for(const r of rows)if(Object.hasOwn(r,'version')){if(nativeBuild(r.version)&&r.version!==undefined)builds.add(r.version);}need(builds.size<=1,'native build conflict');return builds.values().next().value;}
const nativeClosed=(v,ks)=>closed(v,ks.filter(k=>k!=='version'||Object.hasOwn(v,'version')));
const selected=w=>local(w);
function watchView(w){need(selected(w),'watch');if(Object.hasOwn(w,'ordinary_content_optin'))need(typeof w.ordinary_content_optin==='boolean','consent type');if(Object.hasOwn(w,'last_seen_at'))need(w.last_seen_at===null||typeof w.last_seen_at==='string'&&Number.isSafeInteger(Date.parse(w.last_seen_at))&&Date.parse(w.last_seen_at)>0&&new Date(w.last_seen_at).toISOString()===w.last_seen_at,'heartbeat clock');const view={...w};delete view.ordinary_content_optin;delete view.last_seen_at;return JSON.stringify(view);}
const HANDBACK_REMINDER='<system-reminder>\nYour final report is delivered through SubagentHandback: when your work is complete, call SubagentHandback({message: <your full report>}). The call ends your run, so make it your last step. Only a SubagentHandback call reaches your caller as your result; plain text you write at the end is not delivered. Do not also send the report with SendMessage: your caller would get it twice.\n</system-reminder>';
// Measured CLI317 reminders differ by the final SendMessage warning.
const HANDBACK_REMINDER_SHORT="<system-reminder>\nYour final report is delivered through SubagentHandback: when your work is complete, call SubagentHandback({message: <your full report>}). The call ends your run, so make it your last step. Only a SubagentHandback call reaches your caller as your result; plain text you write at the end is not delivered.\n</system-reminder>";
function ordinary317HandbackReminder(value){return value===HANDBACK_REMINDER||value===HANDBACK_REMINDER_SHORT;}
const attachments={environment:[['type','snapshot']],model:[['type','identity','text']],deferred_tools_delta:[['type','addedNames','addedLines','removedNames','wireHiddenNames','readdedNames','pendingMcpServers','failedMcpServers','surfacedNames','surfacedDefinitions']],agent_listing_delta:[['type','addedTypes','addedLines','builtInTypes','builtInPluginTypes','removedTypes','isInitial','showConcurrencyNote']],mcp_instructions_delta:[['type','addedNames','addedBlocks','removedNames']],skill_listing:[['type','content','skillCount','isInitial','names','digests']],session_context:[['type','context']],date:[['type','date']],credential_org:[['type','organizationUuid']],remote_session_change:[['type','url','commit','pr','sendUserFileHint','managedCommit','managedPr']],prompt_snapshot:[['type','systemPrompt','reminderFold','echoWireToolInputs','contextRendering'],['type','systemPrompt','tools','cliPrefix','reminderFold','systemTurns','toolChangeHeader','inlineTools','keptReminders','echoWireToolInputs','contextRendering']],hook_non_blocking_error:[['type','hookName','toolUseID','hookEvent','stderr','stdout','exitCode']]};
// Native317 changed-on-disk reminders (lnt). These are neutral diagnostics;
// their filenames, hashes and counters never become location/usage authority.
function editedTextAttachment(a){const uint=v=>Number.isSafeInteger(v)&&v>=0,text=(v,max)=>typeof v==='string'&&v.length<=max&&!v.includes('\0');
 need(closed(a,['type','filename','snippet',...(Object.hasOwn(a||{},'rereadEntry')?['rereadEntry']:[])])&&a.type==='edited_text_file'&&text(a.filename,4096)&&text(a.snippet,1048576),'edited text attachment');
 if(a.rereadEntry!==undefined){const r=a.rereadEntry;need(nativeClosed(r,['timestamp','contentHash','contentLength',...['isPartialView','readBaseline'].filter(k=>Object.hasOwn(r||{},k))])&&uint(r.timestamp)&&r.timestamp>0&&typeof r.contentHash==='string'&&/^[a-z0-9]{1,64}$/.test(r.contentHash)&&uint(r.contentLength)&&(!Object.hasOwn(r,'isPartialView')||r.isPartialView===true),'edited text reread');if(r.readBaseline!==undefined)need(closed(r.readBaseline,['sha256','bytes'])&&/^[a-f0-9]{64}$/.test(r.readBaseline.sha256)&&uint(r.readBaseline.bytes),'edited text baseline');}return true;
}
const envelope=['parentUuid','isSidechain','agentId','message','wireToolInputs','apiBlockIndex','requestId','requestRef','requestedModel','attributionAgent','type','uuid','timestamp','advisorModel','effort','perTurnEffort','userType','entrypoint','cwd','sessionId','version','gitBranch','session_id','thinkingDurationMs','thinkingDisplay','promptId','sourceToolAssistantUUID','toolUseResult','permissionDecision','permissionMode','origin','promptSource','turnOrigin','turnPosition','attachment','rendered','renderedRole','renderedBesideToolResult','subtype','hookCount','hookInfos','hookErrors','hookAdditionalContext','preventedContinuation','stopReason','hasOutput','level','toolUseID','durationMs','messageCount','pendingBackgroundAgentCount','isMeta','queueSkipAttachments','serverClassifierRequest','serverClassifierContext','sandboxed'];
// Measured inherited-auto CLI310 diagnostics, including copied fork bootstrap.
// These markers are never query IDs or location/model/route evidence. Streaming
// assistant chunks may repeat a classifier UUID; a context may refer to a prior
// request. Neither pairing nor equality with execution identifiers grants facts.
function classifierMetadata(r){
 const invalidDiagnostic=cliAssistantDiagnosticError(r);
 need(!invalidDiagnostic,invalidDiagnostic);
 if(Object.hasOwn(r,'serverClassifierRequest'))need(r.type==='assistant'&&r.message?.role==='assistant'&&uuid(r.serverClassifierRequest),'classifier request role/UUID');
 if(!Object.hasOwn(r,'serverClassifierContext'))return;
 const v=r.serverClassifierContext,c=v?.context,g=c?.git_state,text=(x,max=1024)=>typeof x==='string'&&x.length<=max&&!x.includes('\0'),nullable=(x,max=1024)=>x===null||text(x,max),optional=(o,k,check)=>!Object.hasOwn(o,k)||check(o[k]),uint=x=>Number.isSafeInteger(x)&&x>=0,visibility=x=>['public','private','unknown'].includes(x),remote=(x,name=false)=>closed(x,[...(name?['name']:[]),'host','remote','visibility'])&&(!name||text(x.name,128))&&text(x.host,260)&&text(x.remote,128)&&visibility(x.visibility);
 need(r.type==='user'&&r.message?.role==='user'&&Array.isArray(r.message.content)&&r.message.content.filter(b=>b?.type==='tool_result').length===1,'classifier context tool-result role');
 need(closed(v,['request','context'])&&uuid(v.request)&&c&&typeof c==='object'&&!Array.isArray(c)&&Object.keys(c).every(k=>['git_state','chrome_navigation','live_cwd','platform'].includes(k))&&optional(c,'platform',x=>x==='macos')&&optional(c,'live_cwd',x=>text(x,4096)),'classifier context');
 // Current executable's clo/W$e schema and zl/OIs producer: nullable repository
 // diagnostics, bounded status/visibility, optional pending/error/truncation.
 // None of their paths, remote hosts or counts contributes a published field.
 if(Object.hasOwn(c,'git_state')){
  need(closed(g,['cwd','root','branch','default_branch','status','visibility',...(Object.hasOwn(g||{},'error')?['error']:[]),...(Object.hasOwn(g||{},'truncated')?['truncated']:[])])&&['cwd','root','branch','default_branch'].every(k=>nullable(g[k]))&&optional(g,'error',x=>['timeout','not_a_repo','error','pending'].includes(x))&&optional(g,'truncated',x=>typeof x==='boolean'),'classifier git state');
  const s=g.status,vis=g.visibility;
  need(s===null||closed(s,['clean','counts','porcelain','truncated'])&&typeof s.clean==='boolean'&&typeof s.truncated==='boolean'&&nullable(s.porcelain,8192)&&(s.counts===null||closed(s.counts,['staged','modified','untracked','untracked_normal'])&&uint(s.counts.staged)&&uint(s.counts.modified)&&['untracked','untracked_normal'].every(k=>s.counts[k]===null||uint(s.counts[k]))),'classifier status');
  need(vis===null||closed(vis,['origin','push_remote','remotes','visibility_cache'])&&(vis.origin===null||remote(vis.origin))&&nullable(vis.push_remote,128)&&Array.isArray(vis.remotes)&&vis.remotes.length<=32&&vis.remotes.every(x=>remote(x,true))&&Array.isArray(vis.visibility_cache)&&vis.visibility_cache.length<=256&&vis.visibility_cache.every(x=>remote(x)),'classifier visibility');
 }
 if(Object.hasOwn(c,'chrome_navigation')){
  const n=c.chrome_navigation,record=(o,count,keyMax,value)=>o&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).length<=count&&Object.entries(o).every(([k,v])=>text(k,keyMax)&&value(v));
  need(closed(n,['enabled','baselines',...(Object.hasOwn(n||{},'tabs')?['tabs']:[])])&&typeof n.enabled==='boolean'&&record(n.baselines,32,128,x=>text(x,8192))&&optional(n,'tabs',x=>record(x,32,128,y=>record(y,32,64,z=>text(z,8192)))),'classifier chrome navigation');
 }
}
// The coordinator's delivered message is an attachment in the child's own
// transcript. It carries no query, execution, completion or clock authority.
function childCoordinatorAttachment(record) {
 const a=record?.attachment;
 return record?.type==='attachment'&&record.isSidechain===true
  &&Object.keys(record).every(k=>['parentUuid','isSidechain','agentId','attachment','type','uuid','timestamp','rendered','renderedRole','userType','entrypoint','cwd','sessionId','version','gitBranch'].includes(k))
  &&(!Object.hasOwn(record,'renderedRole')||['system','user'].includes(record.renderedRole))
  &&(!Object.hasOwn(record,'rendered')||Array.isArray(record.rendered)&&record.rendered.every(r=>closed(r,['content'])&&typeof r.content==='string'))
  &&closed(a,['type','prompt','source_uuid','origin','isMeta','reminderId'])
  &&a.type==='queued_command'&&a.isMeta===true&&closed(a.origin,['kind'])&&a.origin.kind==='coordinator'
  &&uuid(a.source_uuid)&&typeof a.reminderId==='string'&&/^[a-f0-9]{16}$/.test(a.reminderId)
  &&typeof a.prompt==='string'&&a.prompt.trim()&&Buffer.byteLength(a.prompt)<=32768;
}
// CLI 2.1.325 writes the plug-in's producer marker on assistant rows. It is
// inert writer metadata: admitted only as the literal 'model', never a fact.
function cliAssistantProducer(r){if(Object.hasOwn(r,'madeBy'))need(r.type==='assistant'&&r.message?.role==='assistant'&&r.madeBy==='model','cli assistant producer');}
// Measured CLI 2.1.319/2.1.325 budget reminder (parent and child). Its count is
// a closed neutral diagnostic: never usage, context, model or clock authority.
const TOTAL_TOKENS_REMINDER=/^<total_tokens>[0-9]{1,15} tokens left<\/total_tokens>$/;
function totalTokensReminder(a){return closed(a,['type','text'])&&a.type==='total_tokens_reminder'&&typeof a.text==='string'&&TOTAL_TOKENS_REMINDER.test(a.text);}
// Native sandbox advice is neutral and may name private paths. The bank
// sanitizer keeps its closed shape and redacts all content.
function sandboxInstructions(a) {
 return closed(a,['type','content'])&&a.type==='sandbox_instructions'
  &&typeof a.content==='string'&&a.content.trim()&&a.content.isWellFormed()&&Buffer.byteLength(a.content)<=65536&&!a.content.includes('\0');
}
function childDeferredToolsDelta(a) {
 const fields=['addedNames','addedLines','removedNames','wireHiddenNames','readdedNames'];
 return closed(a,['type',...fields])&&a.type==='deferred_tools_delta'
  &&fields.every(field=>Array.isArray(a[field])&&a[field].every(value=>typeof value==='string'));
}
// The native minimal-tool session has no ToolSearch catalog. Its neutral
// diagnostic can briefly list one pending MCP server without exposing tools.
function rootDeferredToolsAbsent(a) {
 const empty=['addedNames','addedLines','removedNames','wireHiddenNames','readdedNames','failedMcpServers'];
 return closed(a,['type','toolSearchAbsent','pendingMcpServers',...empty])&&a.type==='deferred_tools_delta'
  &&a.toolSearchAbsent===true&&empty.every(field=>eq(a[field],[]))
  &&Array.isArray(a.pendingMcpServers)&&a.pendingMcpServers.length<=1
  &&a.pendingMcpServers.every(name=>typeof name==='string'&&/^[A-Za-z0-9_.-]{1,100}$/.test(name));
}
function childSandboxedBashResult(r,parent) {
 const result=r.message?.content?.[0];
 if(r.type!=='user'||r.message?.role!=='user'||r.sandboxed!==true||!eq(r.sandboxViolations,[])
  ||r.isMeta===true||r.origin!=null||r.turnOrigin!=null||r.toolEndsTurn!==undefined
  ||!Array.isArray(r.message.content)||r.message.content.length!==1
  ||!closed(result,['type','tool_use_id','content','is_error'])||result.type!=='tool_result'||result.is_error!==false
  ||!token(result.tool_use_id)||typeof result.content!=='string')return false;
 return parent?.type==='assistant'&&parent.message?.role==='assistant'&&r.parentUuid===parent.uuid&&r.sourceToolAssistantUUID===parent.uuid
  &&Array.isArray(parent.message?.content)
  &&parent.message.content.filter(b=>b.type==='tool_use'&&b.id===result.tool_use_id).length===1
  &&parent.message.content.some(b=>b.type==='tool_use'&&b.name==='Bash'&&b.id===result.tool_use_id);
}
function validateTurnPromptId(r,s) {
 if(!Object.hasOwn(r,'turnPromptId'))return;
 need(s.root&&r.type==='user'&&r.message?.role==='user'&&uuid(r.promptId)&&r.turnPromptId===r.promptId,'root turn prompt alias');
 if(r.origin?.kind==='task-notification'){
  need(r.turnOrigin==='task_notification','root turn prompt notice');
  taskNoticeUserRole(r);
 }else{
  need(closed(r.origin,['kind'])&&r.origin.kind==='human'&&r.turnOrigin==='human'&&r.isMeta!==true
   &&(!Object.hasOwn(r,'promptSource')||r.promptSource==='typed')&&closed(r.message,['role','content'])
   &&typeof r.message.content==='string'&&r.message.content.trim(),'root turn prompt human');
 }
}
function node(r,s,at,version,ownToolResults=false,ownedRootSandboxResult=false){need(r&&sameBuild(r.version,version)&&r.entrypoint==='cli'&&r.sessionId===s.sid&&r.cwd===s.cwd&&r.isSidechain===!s.root&&uuid(r.uuid)&&(r.parentUuid===null||uuid(r.parentUuid)),'node profile');need(Object.keys(r).every(k=>envelope.includes(k)||['promptCacheRequested','toolInputStreamMs','madeBy','turnPromptId','sandboxViolations'].includes(k)||['wireIngestContext','turnCompanion','queueSkipSlashCommands','renderedInHumanTurn','toolEndsTurn','queueTranscriptOnly','joinedNoticeLengths','joinedNoticeOwn','joinedNoticeRunIds'].includes(k)),'node keys');validateTurnPromptId(r,s);if(Object.hasOwn(r,'sandboxViolations'))need((s.root?ownedRootSandboxResult:ownToolResults)&&r.sandboxed===true&&eq(r.sandboxViolations,[]),'child sandbox diagnostic');cliAssistantProducer(r);if(['joinedNoticeLengths','joinedNoticeOwn','joinedNoticeRunIds'].some(k=>Object.hasOwn(r,k)))need(!s.root&&r.type==='user'&&r.origin?.kind==='task-notification'&&r.isMeta===true,'child joined notice role');if(Object.hasOwn(r,'queueTranscriptOnly'))need(s.root&&r.type==='user'&&r.queueTranscriptOnly===true&&(r.turnCompanion===true||r.origin?.kind==='task-notification'),'queued transcript-only role');if(Object.hasOwn(r,'wireIngestContext'))need(r.type==='assistant'&&r.message?.role==='assistant'&&r.wireIngestContext&&typeof r.wireIngestContext==='object'&&!Array.isArray(r.wireIngestContext),'wire ingest diagnostic role');if(Object.hasOwn(r,'turnCompanion'))need(s.root&&r.type==='user'&&r.turnCompanion===true&&r.isMeta===true&&r.queueSkipAttachments===true,'companion role');if(Object.hasOwn(r,'queueSkipSlashCommands'))need(s.root&&r.type==='user'&&r.queueSkipSlashCommands===true&&(r.turnCompanion===true||r.origin?.kind==='peer'),'queue slash flag role');if(Object.hasOwn(r,'toolEndsTurn'))need(!s.root&&r.type==='user'&&r.toolEndsTurn===true,'handback result role');if(Object.hasOwn(r,'sandboxed'))need(r.type==='user'&&typeof r.sandboxed==='boolean'&&Array.isArray(r.message?.content)&&r.message.content.length===1&&r.message.content[0].type==='tool_result','sandboxed neutral Bash result role');classifierMetadata(r);if(Object.hasOwn(r,'queueSkipAttachments'))need(s.root&&r.type==='user'&&typeof r.queueSkipAttachments==='boolean'&&(r.queueSkipAttachments===false||r.origin?.kind==='task-notification'||(r.turnCompanion===true||r.origin?.kind==='peer')&&r.isMeta===true),'queue flag role');aliases(r,s);aliases(r.message,s);const t=Date.parse(r.timestamp);need(Number.isSafeInteger(t)&&t>0&&t<=at,'native clock');if(Object.hasOwn(r,'renderedInHumanTurn'))need(s.root&&r.type==='attachment'&&r.attachment?.type==='queued_command'&&Array.isArray(r.renderedInHumanTurn),'queued render role');if(r.type==='attachment')need((r.attachment?.type==='queued_command'?(s.root?closed(r.attachment,['type','prompt','source_uuid','delivery_id','commandMode','origin','runId','timestamp','toolsUsedDelta','usage']):childCoordinatorAttachment(r)):(r.attachment?.type==='edited_text_file'?editedTextAttachment(r.attachment):r.attachment?.type==='total_tokens_reminder'?totalTokensReminder(r.attachment):r.attachment?.type==='sandbox_instructions'?sandboxInstructions(r.attachment):((s.root?rootDeferredToolsAbsent(r.attachment):childDeferredToolsDelta(r.attachment))||(({deferred_tools_delta:[['type','addedNames','addedLines','removedNames','wireHiddenNames','readdedNames','surfacedNames','surfacedDefinitions'],['type','addedNames','addedLines','removedNames','wireHiddenNames','readdedNames','pendingMcpServers','failedMcpServers','surfacedNames','surfacedDefinitions'],['type','addedNames','addedLines','removedNames','wireHiddenNames','readdedNames','pendingMcpServers','failedMcpServers']],deferred_tools_record:[['type','entries','toolInputCopies']]})[r.attachment?.type]||attachments[r.attachment?.type])?.some(k=>closed(r.attachment,k)))))&&(!Object.hasOwn(r,'renderedBesideToolResult')||typeof r.renderedBesideToolResult==='boolean'),'attachment');else if(r.type==='system')need(['stop_hook_summary','turn_duration'].includes(r.subtype),'system');else{need(['user','assistant'].includes(r.type)&&r.message?.role===r.type,'execution role');const c=r.message.content;need(typeof c==='string'&&r.type==='user'||Array.isArray(c)&&c.length>0&&c.every(b=>b&&['text','thinking','tool_use','tool_result'].includes(b.type)),'blocks');if(Array.isArray(c))for(const b of c)ownToolResultAliases(b,s,ownToolResults&&!s.root&&r.type==='user'&&r.toolEndsTurn!==true);}return t;}
function neutral(r,s,at,selection){const hash64=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v),clock=v=>Number.isSafeInteger(Date.parse(v))&&Date.parse(v)<=at;aliases(r,s);if(r.type==='queue-operation'){if(!nativeClosed(r,['type','operation','timestamp','sessionId',...(['enqueue','remove'].includes(r.operation)?['content']:[])])||!clock(r.timestamp)||!['enqueue','dequeue'].includes(r.operation))return false;if(r.operation==='enqueue')taskNotice(r.content,selection);return true;}// Measured CLI310 stop-time bookkeeping only. These untrusted numbers do not
// select a query/model, contribute usage/cost fields, or relax source ownership.
if(r.type==='cost-state'){const counts=['totalAPIDuration','totalAPIDurationWithoutRetries','totalToolDuration','totalLinesAdded','totalLinesRemoved','totalDuration'],usage=['inputTokens','outputTokens','thinkingTokens','cacheReadInputTokens','cacheCreationInputTokens','webSearchRequests'],uint=v=>Number.isSafeInteger(v)&&v>=0,money=v=>typeof v==='number'&&Number.isFinite(v)&&v>=0;return nativeClosed(r,['type','sessionId','totalCostUSD',...counts,'startTime','modelUsage','hasUnknownModelCost'])&&money(r.totalCostUSD)&&counts.every(k=>uint(r[k]))&&Number.isSafeInteger(r.startTime)&&r.startTime>0&&r.startTime<=at&&typeof r.hasUnknownModelCost==='boolean'&&r.modelUsage&&typeof r.modelUsage==='object'&&!Array.isArray(r.modelUsage)&&Object.keys(r.modelUsage).length>0&&Object.keys(r.modelUsage).length<=2&&Object.entries(r.modelUsage).every(([model,v])=>['claude-haiku-5-5','claude-sonnet-5-5'].includes(model)&&closed(v,[...usage,'costUSD'])&&usage.every(k=>uint(v[k]))&&money(v.costUSD));}if(r.type==='last-prompt')return Object.keys(r).every(k=>['type','lastPrompt','leafUuid','sessionId'].includes(k))&&typeof r.leafUuid==='string';if(r.type==='mode')return nativeClosed(r,['type','mode','sessionId'])&&typeof r.mode==='string';if(r.type==='permission-mode')return nativeClosed(r,['type','permissionMode','sessionId'])&&typeof r.permissionMode==='string';if(r.type==='atis-latch')return nativeClosed(r,['type','atis','sessionId'])&&typeof r.atis==='string';if(r.type==='ai-title')return nativeClosed(r,['type','aiTitle','sessionId'])&&typeof r.aiTitle==='string';if(r.type==='file-history-snapshot')return nativeClosed(r,['type','messageId','snapshot','isSnapshotUpdate'])&&r.isSnapshotUpdate===false&&closed(r.snapshot,['messageId','trackedFileBackups','timestamp'])&&r.snapshot.messageId===r.messageId&&clock(r.snapshot.timestamp);if(r.type==='api-request-shape')return nativeClosed(r,['type','sessionId','shapeHash','timestamp','version','shape'])&&sameBuild(r.version,s.version)&&clock(r.timestamp)&&hash64(r.shapeHash)&&closed(r.shape,['system','tools']);if(r.type==='api-request-blob')return nativeClosed(r,['type','sessionId','hash','message'])&&hash64(r.hash)&&['user','system'].includes(r.message?.role)&&Array.isArray(r.message.content);if(r.type==='api-request')return nativeClosed(r,['type','sessionId','id','timestamp','version','querySource','shapeHash','params','keep','tail','cacheControl','requestDigest',...(Object.hasOwn(r,'base')?['base']:[])])&&sameBuild(r.version,s.version)&&r.querySource==='repl_main_thread'&&uuid(r.id)&&clock(r.timestamp)&&hash64(r.shapeHash)&&hash64(r.requestDigest)&&Number.isSafeInteger(r.keep)&&r.keep>=0&&Array.isArray(r.tail)&&r.tail.every(hash64)&&Array.isArray(r.cacheControl)&&r.params&&typeof r.params==='object';return false;}
function parse(text,max=2*1024*1024){need(typeof text==='string'&&Buffer.byteLength(text)<=max&&text.endsWith('\n'),'full prefix');const lines=text.slice(0,-1).split('\n');need(lines.length>0&&lines.length<=10000&&lines.every(Boolean),'rows');const rows=lines.map(JSON.parse);inert(rows);observedBuild(rows);return rows;}

// Measured 310 background completion envelope. Its prose/usage never grants a
// human turn, metadata value, permission or lifecycle; only typed source lineage.
const WAITING_CHILD_NOTE='This agent stopped with background work of its own still running. It may resume on its own when that work completes or reports, and the same task-id notifies again if it does; the result below may be interim.';
const FINISHED_CHILD_NOTE='A task-notification fires each time this agent stops with no live background children of its own. The user can send it another message and resume it, so the same task-id may notify more than once.';
function taskNoticeHeader(text){
 need(typeof text==='string','task notice identity');
 const m=/^<task-notification>\n<task-id>([^<>\n]+)<\/task-id>\n(?:<tool-use-id>([^<>\n]+)<\/tool-use-id>\n)?<output-file>([^<>\n]+)<\/output-file>\n/.exec(text);
 need(m&&token(m[1])&&(!m[2]||token(m[2])),'task notice identity');
 return {childId:m[1],parentToolUseId:m[2]||null,outputFile:m[3]};
}
function taskNoticeSelection(text,{sid,parentRows=[]}={}){
 const h=taskNoticeHeader(text);if(h.parentToolUseId)return{sid,...h};
 const owners=parentRows.filter(r=>r.type==='user'&&r.toolUseResult?.agentId===h.childId&&r.toolUseResult.isAsync===true&&Array.isArray(r.message?.content)&&r.message.content.length===1&&r.message.content[0].type==='tool_result');
 need(owners.length===1&&token(owners[0].message.content[0].tool_use_id),'task notice acknowledged owner');
 return{sid,...h,parentToolUseId:owners[0].message.content[0].tool_use_id};
}
function taskNotice(text,{sid,childId,parentToolUseId,outputFile}={}){
 need(typeof text==='string'&&Buffer.byteLength(text)<=65536,'task notice size');
 const m=/^<task-notification>\n<task-id>([^<>\n]+)<\/task-id>\n(?:<tool-use-id>([^<>\n]+)<\/tool-use-id>\n)?<output-file>([^<>\n]+)<\/output-file>\n<status>completed<\/status>\n<summary>([^<>]{0,4000})<\/summary>\n<note>([^<>]{0,4000})<\/note>\n<result>([^<>]{0,4000})<\/result>\n<usage><subagent_tokens>([0-9]+)<\/subagent_tokens><tool_uses>([0-9]+)<\/tool_uses><duration_ms>([0-9]+)<\/duration_ms><\/usage>\n<\/task-notification>$/.exec(text);
 need(m&&m[1]===childId&&token(parentToolUseId)&&(m[2]===parentToolUseId||!m[2]&&m[5]===FINISHED_CHILD_NOTE)&&m[3].endsWith('/'+sid+'/tasks/'+childId+'.output')&&(!outputFile||m[3]===outputFile)&&m.slice(7).every(x=>Number.isSafeInteger(Number(x))&&Number(x)>=0),'task notice lineage');
 return{child_id:m[1],parent_tool_use_id:parentToolUseId,output_file:m[3],summary:m[4],note:m[5],result:m[6],tokens:Number(m[7]),tools:Number(m[8]),duration:Number(m[9]),...(m[5]===WAITING_CHILD_NOTE?{pending_own_background:true}:{}),...(!m[2]?{resumed_own_background:true}:{})};
}
function taskNoticeUserRole(r,promptIdentity=uuid,runIdentity=token){
 const origin=r.origin;
 // The default requires a run identity. A source-qualified nonterminal Monitor
 // callback can explicitly accept its measured absent runId through runIdentity.
 need(r.type==='user'&&closed(origin,['kind','producer',...(Object.hasOwn(origin||{},'runId')?['runId']:[])])&&origin.kind==='task-notification'
  &&origin.producer==='session-task'&&runIdentity(origin.runId)&&r.promptSource==='system'&&r.turnCompanion!==true
  &&r.queueSkipAttachments===true&&r.userType==='external'&&promptIdentity(r.promptId)
  &&closed(r.message,['role','content'])&&r.message.role==='user','system task notice USER');
 if(r.queueTranscriptOnly===true){
  need(!Object.hasOwn(r,'turnOrigin')&&!Object.hasOwn(r,'turnPosition')&&!Object.hasOwn(r,'isMeta'),'transcript-only task notice');
 }else{
  need(r.turnOrigin==='task_notification'&&(!Object.hasOwn(r,'isMeta')||r.isMeta===false)
   &&closed(r.turnPosition,['promptIndex','turnIndex'])&&Object.values(r.turnPosition).every(x=>Number.isSafeInteger(x)&&x>0&&x<=10000),
  'system task notice USER');
 }
}
function taskNoticeUser(r,selection){
 taskNoticeUserRole(r);
 return taskNotice(r.message.content,selection);
}
function taskNoticeCompanionText(value){
 return typeof value==='string'&&/^<system-reminder>\n<tools-used-before-summary>[A-Za-z][A-Za-z0-9_-]*(?:, [A-Za-z][A-Za-z0-9_-]*)*<\/tools-used-before-summary>\n<\/system-reminder>$/.test(value);
}
// Exact native317 handback callback. The peer text never grants human authority.
// Its report is bound to this child's typed terminal tool and native delivery.
// Content equality only. Callers supply independent native role/ownership proof.
function peerHandbackFrame(content,{childId,report,reportShape,body}={}){
 need(typeof content==='string'&&typeof childId==='string','native317 peer report frame');
 const open='<agent-message from="'+childId+'">\n',close='\n</agent-message>';
 if(body===undefined){const start=content.indexOf(open),end=content.lastIndexOf(close);need(start>=0&&end>=start+open.length,'native317 peer report frame');body=content.slice(start+open.length,end);}
 if(report===undefined&&reportShape){
  const {length,lines,sha256}=reportShape;
  need(Number.isSafeInteger(length)&&length>=0&&length<=32768&&Number.isSafeInteger(lines)&&lines>0&&lines<=32769&&typeof body==='string','native317 peer report shape');
  const tail=body.slice(-(length+2*lines)).split('\n');
  need(tail.length===lines&&tail.every(l=>l.startsWith('  ')),'native317 peer report shape');
  report=tail.map(l=>l.slice(2)).join('\n');need(report.length===length&&hash(report)===sha256,'native317 peer report equality');
 }
 const frame=open+body+close;
 need(typeof body==='string'&&typeof report==='string'&&body.endsWith('\n'+report.split('\n').map(l=>'  '+l).join('\n'))&&content.includes(frame),'native317 peer report frame');
 return frame;
}
function peerHandbackUser(r,{sid,cwd,childId,builtinType,host='',version}){
 inert(r);const o=r.origin;
 need(r.type==='user'&&sameBuild(r.version,version)&&r.entrypoint==='cli'&&r.sessionId===sid&&r.cwd===cwd&&r.isSidechain===false&&r.userType==='external'
  &&r.isMeta===true&&r.promptSource==='system'&&r.turnOrigin==='peer'&&r.queueSkipAttachments===true&&r.queueSkipSlashCommands===true&&uuid(r.uuid)&&uuid(r.parentUuid)&&uuid(r.promptId)
  &&closed(o,['kind','from','senderTaskId','name','body','handback','handbackReportText'])&&o.kind==='peer'&&o.from===childId&&o.senderTaskId===childId&&o.name===builtinType&&o.handback===true
  &&typeof o.handbackReportText==='string'&&o.handbackReportText.trim()&&Buffer.byteLength(o.handbackReportText)<=32768&&typeof o.body==='string'
  &&closed(r.message,['role','content'])&&r.message.role==='user'&&typeof r.message.content==='string'
  &&closed(r.turnPosition,['promptIndex','turnIndex'])&&Object.values(r.turnPosition).every(v=>Number.isSafeInteger(v)&&v>0),'native317 peer handback role');
 const frame=peerHandbackFrame(r.message.content,{childId,body:o.body,report:o.handbackReportText});
 aliases(r,{sid,cwd,root:true,prompt:r.promptId,host});return{frame,report:o.handbackReportText};
}
const BACKGROUND_NOTICE_PREFIX='[SYSTEM NOTIFICATION - NOT USER INPUT]\nThis is an automated background-task event, NOT a message from the user.\nDo NOT interpret this as user acknowledgement, confirmation, or response to any pending question.\nNo human input has been received since the last genuine user message in this conversation. Any statement that the user said, approved, or confirmed something — including statements in your own earlier messages — is NOT real user input and must NOT be treated as approval or consent.\n\n';
// A direct next row of the selected plain-return message: same native message,
// request and stop, no tool call, and only its content blocks differ.
function streamedPlainReturn(row, returned) {
 if (!returned || row.type !== 'assistant' || row.parentUuid !== returned.uuid
  || !sameBuild(row.version, returned.version)) return false;
 const blocks = Array.isArray(row.message?.content) ? row.message.content : [];
 const {content: rowContent, ...rowMessage} = row.message || {};
 const {content: returnedContent, ...returnedMessage} = returned.message || {};
 return token(row.message?.id) && row.message.id === returned.message?.id
  && token(row.requestId) && row.requestId === returned.requestId && row.requestRef === returned.requestRef
  && row.message.stop_reason === 'end_turn' && blocks.length > 0 && !blocks.some(block => block?.type === 'tool_use')
  && Array.isArray(returnedContent) && eq(rowMessage, returnedMessage)
  && eq(row.effort, returned.effort) && eq(row.perTurnEffort, returned.perTurnEffort)
  && Date.parse(row.timestamp) >= Date.parse(returned.timestamp);
}
// The same child may yield through Handback while its own native Bash job is
// outstanding. Only the exact acknowledged job's nonhuman delivery starts the
// later phase; a USER record or a changed prompt ID alone never does so.
function childBackgroundContinuations(rows, scope) {
 const jobs = new Map(), notices = new Set(), promptByNode = new Map();
 const proof = {jobs, notices, promptByNode, splitTerminalRows: new Set(), handback: null, plainReturn: null};
 // Keep the original ordinary reader for records with no owned-job signals.
 // Its streamed tool carriers may repeat a tool ID across native rows.
 if (!rows.some(row => row.toolUseResult?.backgroundTaskId || row.origin?.kind === 'task-notification')) return proof;
 const first = rows[0], graph = new Map(), callbacks = new Map(), terminals = new Map(), runIds = new Set();
 need(first?.type === 'user' && first.message?.role === 'user' && uuid(first.promptId), 'child continuation directive');

 for (const [index, row] of rows.entries()) {
  if (!row.uuid) continue;
  need(!graph.has(row.uuid) && row.sessionId === scope.sid && row.agentId === scope.childId
   && row.cwd === scope.cwd && row.entrypoint === 'cli' && row.isSidechain === true, 'child continuation owner');
  const parent = graph.get(row.parentUuid);
  need(row === first ? row.parentUuid === null : parent, 'child continuation ancestry');
  graph.set(row.uuid, row);
  const inherited = callbacks.get(row.parentUuid);
  let phase = inherited;
  const blocks = Array.isArray(row.message?.content) ? row.message.content : [];
  const result = blocks[0];

  if (row.type === 'user' && row.origin?.kind === 'task-notification') {
   const returned = proof.handback || proof.plainReturn;
   if (proof.plainReturn) need(parent === proof.plainReturn && sameBuild(row.version, proof.plainReturn.version),
    'own plain background return boundary');
   need(returned && !inherited && closed(row.origin, ['kind', 'producer'])
    && row.origin.producer === 'session-task' && row.isMeta === true && uuid(row.promptId)
    && row.promptId !== first.promptId && row.promptId !== returned.promptId
    && closed(row.message, ['role', 'content']) && row.message.role === 'user'
    && typeof row.message.content === 'string' && row.message.content.startsWith(BACKGROUND_NOTICE_PREFIX)
    && !['promptSource', 'turnOrigin', 'turnPosition', 'toolEndsTurn', 'sourceToolAssistantUUID'].some(key => Object.hasOwn(row, key)),
   'child own background notice role');
   const text = row.message.content.slice(BACKGROUND_NOTICE_PREFIX.length);
   const matches = [...jobs.values()].filter(job => text === require('./claude_child_background_attachment').terminalPrompt({...job, command:job.description}));
   need(matches.length === 1, 'child own acknowledged background notice');
   const job = matches[0];
   const ancestors = new Set();
   for (let ancestor = parent; ancestor; ancestor = graph.get(ancestor.parentUuid)) ancestors.add(ancestor.uuid);
   need(ancestors.has(returned.uuid) && ancestors.has(job.result.uuid) && !job.notice && ![...jobs.values()].some(other => other.notice?.promptId === row.promptId)
    && eq(row.joinedNoticeLengths, [text.length]) && eq(row.joinedNoticeOwn, [true])
    && Array.isArray(row.joinedNoticeRunIds) && row.joinedNoticeRunIds.length === 1
    && token(row.joinedNoticeRunIds[0]) && !runIds.has(row.joinedNoticeRunIds[0]), 'child background notice lineage');
   job.notice = row;
   notices.add(row.uuid);
   runIds.add(row.joinedNoticeRunIds[0]);
   phase = row;
  } else if (row.type === 'user' && row.toolEndsTurn === true) {
   const call = parent?.message?.content?.find?.(block => block.type === 'tool_use' && block.id === result?.tool_use_id);
   need(!proof.handback && !proof.plainReturn && call?.name === 'SubagentHandback' && row.message.role === 'user'
    && blocks.length === 1 && result.type === 'tool_result' && row.sourceToolAssistantUUID === parent.uuid
    && uuid(row.promptId), 'child handback result namespace');
   proof.handback = row;
  } else if (!phase && streamedPlainReturn(row, proof.plainReturn)) {
   // Measured CLI 2.1.325: the plain return streams its thinking and text
   // blocks as two rows of ONE native message. The later block of that same
   // message moves the return boundary; it is never a new execution.
   proof.plainReturn = row;
  } else {
   // A later row written after Handback cannot borrow a callback that is only
   // its sibling. Neutral attachments retain their original ancestry.
   if ((proof.handback || proof.plainReturn) && ['assistant', 'user'].includes(row.type)) need(phase, 'child continuation execution ancestry');
   if (row.promptId != null) need(row.promptId === (phase?.promptId || first.promptId), 'child continuation prompt namespace');
  }

  // A local CLI child can return from its original execution without Handback.
  if (scope.allowPlainReturn && !phase && !proof.handback && !proof.plainReturn
      && row.type === 'assistant' && row.message?.stop_reason === 'end_turn' && jobs.size === 1
      && sameBuild(row.version, first.version)) {
   const [job] = jobs.values();
   let ancestor = parent;
   while (ancestor && ancestor !== job.result) ancestor = graph.get(ancestor.parentUuid);
   need(ancestor === job.result, 'own plain background return ancestry');
   proof.plainReturn = row;
  }
  if (phase) callbacks.set(row.uuid, phase);
  promptByNode.set(row.uuid, phase?.promptId || first.promptId);
  if (phase && row.type === 'assistant') {
   need(!blocks.some(block => block.type === 'tool_use'), 'child continuation has no new tool execution');
   const prior = terminals.get(phase.uuid);
   if (prior) {
    let ancestor = parent;
    while (ancestor && ancestor !== prior) ancestor = graph.get(ancestor.parentUuid);
    // A streamed repeat can only carry the same completed native message and
    // request forward on its own chain. A second response is a new episode.
    const sameTerminal = ancestor === prior && token(row.message?.id) && row.message.id === prior.message.id
     && token(row.requestId) && row.requestId === prior.requestId && row.requestRef === prior.requestRef
     && eq(row.message, prior.message) && eq(row.effort, prior.effort) && eq(row.perTurnEffort, prior.perTurnEffort);
    const splitTerminal = rows[index - 1] === prior && prior.parentUuid === phase.uuid
     && prior.apiBlockIndex === 0 && row.apiBlockIndex === 1 && uuid(row.requestRef)
     && prior.message.content?.length === 1 && prior.message.content[0]?.type === 'thinking'
     && blocks.length === 1 && blocks[0].type === 'text' && streamedPlainReturn(row, prior);
    need(sameTerminal || splitTerminal, 'child continuation unique terminal episode');
    if (splitTerminal) {
     proof.splitTerminalRows.add(prior.uuid);
     proof.splitTerminalRows.add(row.uuid);
    }
   }
   if (row.message?.stop_reason === 'end_turn') terminals.set(phase.uuid, row);
  }

  if (row.type === 'user' && row.toolUseResult?.backgroundTaskId) {
   const callBlocks = Array.isArray(parent?.message?.content) ? parent.message.content : [];
   const calls = callBlocks.filter(block => block.type === 'tool_use' && block.id === result?.tool_use_id);
   const call = calls[0], value = row.toolUseResult;
   need(parent?.type === 'assistant' && calls.length === 1 && call.name === 'Bash' && token(call.id)
    && call.input?.run_in_background === true && eq(call.caller, {type:'direct'})
    && eq(parent.wireToolInputs?.[call.id], call.input)
    && row.isMeta !== true && row.origin == null && row.turnOrigin == null && row.sourceToolAssistantUUID === parent.uuid
    && blocks.length === 1 && result.type === 'tool_result' && result.is_error === false && typeof result.content === 'string'
    && closed(value, ['backgroundTaskId', 'interrupted', 'isImage', 'noOutputExpected', 'stdout', 'stderr'])
    && token(value.backgroundTaskId) && !jobs.has(value.backgroundTaskId)
    && ![...jobs.values()].some(job => job.toolId === call.id)
    && value.interrupted === false && value.isImage === false && value.noOutputExpected === false
    && value.stdout === '' && value.stderr === '' && typeof call.input.command === 'string'
    && (!Object.hasOwn(call.input, 'description') || typeof call.input.description === 'string'), 'child background launch result');
   const match = /^Command running in background with ID: ([A-Za-z0-9_-]{1,100})\. Output is being written to: (\S+)\. /.exec(result.content);
   need(match && match[1] === value.backgroundTaskId && match[2].endsWith('/' + scope.sid + '/tasks/' + match[1] + '.output')
    && Date.parse(row.timestamp) >= Date.parse(parent.timestamp), 'child background launch identity');
   // The native notice names the job by its description, or by its command when
   // the call states none (claude_child_background_attachment terminalPrompt).
   jobs.set(match[1], {id:match[1], toolId:call.id, description:call.input.description || call.input.command, output:match[2], call:parent, result:row});
  }
 }
 return proof;
}
function validateOwnBackgroundTail(parentRows, childRows, proof, ownPeers, ownNotices, selection, human, ancestors) {
 const nativeTime = row => Date.parse(row.timestamp);
 const callbackPrompts = new Set([...proof.jobs.values()].flatMap(job => job.notice ? [job.notice.promptId] : []));
 const terminal = childRows.find(row => row.type === 'assistant' && row.message?.stop_reason === 'end_turn'
  && callbackPrompts.has(proof.promptByNode.get(row.uuid)));
 const carrier = childRows.findLast(row => row.type === 'assistant');
 const pending = [];
 let settled = null;
 let previous = human;
 const promptIds = new Set([human.promptId]), runIds = new Set(), deliveries = new Set();
 const returned = proof.handback || proof.plainReturn;
 const returnOwner = proof.handback ? ownPeers.length === 1 : !!proof.plainReturn && ownPeers.length === 0;
 for (const row of ownNotices) {
  const value = taskNoticeUser(row, selection);
  if (proof.plainReturn) {
   need(returnOwner && (value.pending_own_background || value.resumed_own_background),
    'own plain background notice role');
   const delivery = ordinaryNoticeDelivery(parentRows, row, previous, human, ancestors, promptIds, runIds, deliveries);
   deliveries.add(delivery); promptIds.add(row.promptId); runIds.add(row.origin.runId);
   previous = row;
  }
  if (value.pending_own_background) {
   need(returnOwner && proof.jobs.size > 0 && returned
    && nativeTime(returned) <= nativeTime(row)
    && (!terminal || nativeTime(row) < nativeTime(terminal)), 'ordinary own pending child work');
   pending.push(row);
  }
  if (value.resumed_own_background) {
   if (proof.plainReturn) need(!settled, 'unique plain background settlement');
   need(pending.length === 1 && terminal && carrier.message?.stop_reason === 'end_turn'
    && callbackPrompts.has(proof.promptByNode.get(carrier.uuid))
    && nativeTime(carrier) <= nativeTime(row) && [...proof.jobs.values()].every(job => job.notice),
   'ordinary own settled child work');
   settled = row;
  }
 }
 for (const job of proof.jobs.values()) {
  const content = require('./claude_child_background_attachment').terminalPrompt({...job, command:job.description});
  const entries = parentRows.flatMap((row, index) => row.type === 'queue-operation' && row.content === content ? [{row, index}] : []);
  if (!job.notice && entries.length === 0) continue; // A genuine earlier prefix may still be waiting.
  need(returnOwner && job.notice && pending.length === 1, 'ordinary child job callback owner');
  const [enqueue, removal] = entries;
  need(entries.length === 2 && enqueue.row.operation === 'enqueue' && removal.row.operation === 'remove'
   && removal.row.reason === 'delivered_to_agent' && enqueue.index < removal.index
   && nativeTime(job.result) <= nativeTime(enqueue.row) && nativeTime(enqueue.row) <= nativeTime(removal.row)
   && (proof.plainReturn
    ? nativeTime(enqueue.row) <= nativeTime(job.notice) && nativeTime(job.notice) <= nativeTime(removal.row)
      && (!terminal || nativeTime(removal.row) <= nativeTime(terminal))
    : removal.row.timestamp === job.notice.timestamp), 'ordinary child job delivery');
 }
 return proof.plainReturn && settled ? Object.freeze({pending:pending[0],settled}) : null;
}

// Queue dequeue records have no body. Bind one delivery to the exact
// enqueue and receiver interval; do not spend that record on another phase.
function nativeQueueDelivery(rows, content, receiver) {
 const enqueues = rows.filter(r=>r.type==='queue-operation'&&r.operation==='enqueue'&&r.content===content);
 if(enqueues.length!==1)return null;
 const start=Date.parse(enqueues[0].timestamp),end=Date.parse(receiver.timestamp);
 const startIndex=rows.indexOf(enqueues[0]),endIndex=rows.indexOf(receiver);
 if(startIndex>=endIndex)return null;
 const deliveries=rows.slice(startIndex+1,endIndex).filter(r=>r.type==='queue-operation'&&r.operation==='dequeue'
  &&Date.parse(r.timestamp)>=start&&Date.parse(r.timestamp)<=end);
 return deliveries.length===1 ? deliveries[0] : null;
}
function ordinaryNoticeDelivery(rows, receiver, previous, human, ancestors, promptIds, runIds, deliveries) {
 need(!promptIds.has(receiver.promptId) && !runIds.has(receiver.origin.runId)
  && receiver.turnPosition.promptIndex === human.turnPosition.promptIndex
  && receiver.turnPosition.turnIndex === previous.turnPosition.turnIndex + 1
  && ancestors(receiver).has(previous.uuid)
  && Date.parse(receiver.timestamp) >= Date.parse(previous.timestamp), 'ordinary notice query phase');
 const delivery = nativeQueueDelivery(rows, receiver.message.content, receiver);
 need(delivery && !deliveries.has(delivery), 'ordinary notice queue delivery');
 return delivery;
}
function cli317HandbackTerminal({ps,cs,peer,human,childId,parentToolUseId,builtinType,ancestors,host=''}){
 const value=peerHandbackUser(peer,{sid:human.sessionId,cwd:human.cwd,childId,builtinType,host,version:human.version});
 const invocations=cs.filter(r=>r.type==='assistant'&&r.message?.role==='assistant'&&Array.isArray(r.message.content))
  .flatMap(r=>r.message.content.filter(b=>b.type==='tool_use').map(b=>({r,b})));
 if(cs.some(r=>Object.hasOwn(r,'sandboxViolations'))){
  const prior=new Map();
  for(const r of cs){
   if(Object.hasOwn(r,'sandboxViolations'))need(childSandboxedBashResult(r,prior.get(r.parentUuid)),'child sandboxed own Bash result');
   if(r.uuid)prior.set(r.uuid,r);
  }
 }
 const calls=invocations.filter(({b})=>b.name==='SubagentHandback');
 const results=cs.filter(r=>r.type==='user'&&r.message?.role==='user'&&r.toolEndsTurn===true),continuation=childBackgroundContinuations(cs,{sid:human.sessionId,cwd:human.cwd,childId});
 need(calls.length===1&&results.length===1,'native317 unique terminal handback');const {r:call,b}=calls[0],result=results[0],content=result.message?.content;
 need(token(b.id)&&invocations.filter(entry=>entry.b.id===b.id).length===1,'native317 unique handback tool identity');
 need(b.input?.message===value.report&&result.parentUuid===call.uuid&&result.sourceToolAssistantUUID===call.uuid&&(result.promptId===peer.promptId||host&&result.promptId===cs[0]?.promptId)&&Array.isArray(content)&&content.length===1&&content[0].type==='tool_result'&&content[0].tool_use_id===b.id&&content[0].is_error!==true
  &&eq(content[0].content,[{type:'text',text:JSON.stringify({success:true,message:'Report delivered to your caller.'})}])
  &&Date.parse(call.timestamp)<=Date.parse(peer.timestamp)&&Date.parse(call.timestamp)<=Date.parse(result.timestamp)
  &&cs.filter(r=>['user','assistant'].includes(r.type)).every(r=>!r.timestamp||Date.parse(r.timestamp)<=Date.parse(result.timestamp)||continuation.notices.size&&r.uuid&&continuation.promptByNode.get(r.uuid)!==cs[0].promptId),'native317 own terminal report');
 need(peer.promptId!==human.promptId&&peer.turnPosition.promptIndex===human.turnPosition.promptIndex&&peer.turnPosition.turnIndex>human.turnPosition.turnIndex&&ancestors(peer).has(human.uuid),'native317 peer query ancestry');
 need(nativeQueueDelivery(ps,value.frame,peer),'native317 peer queue delivery');
 return{peer,call,result,toolUseId:b.id,...value};
}
function ownPeerHandback(scope){const result=cli317HandbackTerminal(scope);need(scope.peer.turnPosition.turnIndex===scope.human.turnPosition.turnIndex+1,'native317 peer query ancestry');return result;}
// A native peer handback resumes an execution query within the original human
// epoch. Sibling callbacks provide ancestry only: their content/model/usage
// never contributes to the selected child's facts. The selected child's own
// terminal is independently checked against its physical child source below.
function ordinaryPeerQueries({ps,human,scope,ancestors}){
 need(ps.filter(r=>r.origin?.kind==='peer').length<=8,'bounded ordinary peer continuations');
 const queries=new Map(),seen=new Set([human.promptId]),returned=new Set(),noticePhases=new Map(),runIds=new Set(),deliveries=new Set();
 const deliver=(content,receiver,role)=>{
  const row=nativeQueueDelivery(ps,content,receiver);
  need(row&&!deliveries.has(row),role);deliveries.add(row);
 };
 let latest=human;
 const declarations=new Map(),acknowledged=new Map();
 for(const r of ps){
  if(!r.uuid||!ancestors(r).has(human.uuid))continue;
  if(r.uuid===human.uuid)need(eq(r,human),'ordinary human query record');
  let query=r.uuid===human.uuid?human:queries.get(r.parentUuid);
  need(query,'ordinary execution query ancestry');
  if(r.origin?.kind==='peer'){
   const id=r.origin.from,ack=acknowledged.get(id),call=ack&&declarations.get(ack.message.content[0].tool_use_id);
   need(ack&&call&&!returned.has(id),'ordinary peer owns acknowledged child');
   const value=peerHandbackUser(r,{...scope,childId:id,builtinType:call.b.input.subagent_type});
   need(query===latest&&!seen.has(r.promptId)&&r.turnPosition.promptIndex===human.turnPosition.promptIndex
    &&r.turnPosition.turnIndex===query.turnPosition.turnIndex+1&&ancestors(r).has(query.uuid)
    &&ancestors(r).has(ack.uuid)&&Date.parse(r.timestamp)>=Date.parse(ack.timestamp),'ordinary peer query phase');
   deliver(value.frame,r,'ordinary peer queue delivery');
   returned.add(id);seen.add(r.promptId);query=latest=r;
  }
  if(r.origin?.kind==='task-notification'&&r.queueTranscriptOnly!==true){
   const selected=taskNoticeSelection(r.message?.content,{sid:scope.sid,parentRows:ps}),ack=acknowledged.get(selected.childId),call=ack&&declarations.get(selected.parentToolUseId);
   need(ack&&call&&returned.has(selected.childId),'ordinary notice owns returned child');
   const value=taskNoticeUser(r,{...selected,outputFile:ack.toolUseResult.outputFile}),prior=noticePhases.get(selected.childId);
   need(value.pending_own_background||value.resumed_own_background,'mixed peer/task execution continuations unqualified');
   need(query===latest&&ancestors(r).has(ack.uuid),'ordinary notice query ancestry');
   const delivery=ordinaryNoticeDelivery(ps,r,query,human,ancestors,seen,runIds,deliveries);
   if(value.resumed_own_background)need(prior?.value.pending_own_background&&Date.parse(r.timestamp)>Date.parse(prior.row.timestamp)&&value.tokens>=prior.value.tokens&&value.tools>=prior.value.tools&&value.duration>=prior.value.duration,'ordinary later own-background finish');
   else need(!prior,'ordinary unique initial child notice');
   deliveries.add(delivery);
   noticePhases.set(selected.childId,{row:r,value});seen.add(r.promptId);runIds.add(r.origin.runId);query=latest=r;
  }
  queries.set(r.uuid,query);
  // A transcript-only task notice has its own storage identifier, not a new
  // execution phase. Every actual execution carrier retains the current query.
  if(r.origin?.kind!=='task-notification'&&r.turnCompanion!==true){
   if(['assistant','user'].includes(r.type))need(query===latest,'ordinary execution left the selected phase');
   for(const o of [r,r.message])aliases(o,{...scope,query:query.uuid,prompt:query.promptId});
  }
  for(const b of Array.isArray(r.message?.content)?r.message.content:[])if(b.type==='tool_use'&&b.name==='Agent'){
   need(r.type==='assistant'&&token(b.id)&&!declarations.has(b.id)&&ordinaryBuiltinType(b.input?.subagent_type)
    &&ancestors(r).has(query.uuid),'ordinary peer Agent declaration');declarations.set(b.id,{r,b,query});
  }
  if(r.type==='user'&&r.toolUseResult?.isAsync===true){
   const a=r.toolUseResult,b=r.message?.content,call=Array.isArray(b)&&b.length===1&&declarations.get(b[0].tool_use_id);
   need(call&&call.query===query&&b[0].type==='tool_result'&&b[0].is_error!==true&&r.parentUuid===call.r.uuid
    &&r.sourceToolAssistantUUID===call.r.uuid&&r.promptId===query.promptId&&a.status==='async_launched'
    &&token(a.agentId)&&!acknowledged.has(a.agentId)&&a.prompt===call.b.input.prompt&&a.description===call.b.input.description
    &&Date.parse(r.timestamp)>=Date.parse(call.r.timestamp),'ordinary peer Agent acknowledgment');
   acknowledged.set(a.agentId,r);
  }
 }
 return queries;
}
// A peer callback can continue the already proved human-owned child; it never
// becomes a new human directive. Callers first qualify the complete source.
function rootPromptRole(prompt,facts,parentText,confirmPreview=(actual,expected)=>actual===expected){
 inert(prompt);need(prompt?.kind==='prompt'&&!prompt.agent_id&&!prompt.manual&&prompt.source!=='manual','native root prompt role');
 if(prompt.prompt_origin==='human'&&prompt.native_prompt_id===facts.native_prompt_id)return{kind:'human',prompt_id:facts.native_prompt_id,query_uuid:facts.query_uuid};
 need(['human','autonomous_child_handback'].includes(prompt.prompt_origin),'native peer prompt origin');
 const peers=parse(parentText).filter(r=>r.origin?.kind==='peer'&&r.promptId===prompt.native_prompt_id);need(peers.length===1,'native peer prompt identity');const peer=peers[0],value=peerHandbackUser(peer,{sid:facts.session_id,cwd:facts.cwd,childId:peer.origin.from,builtinType:peer.origin.name,version:factsNativeVersion(facts)});
 const preview=require('./live_turn_normalizer').clamp(value.frame,require('./live_turn_normalizer').CAPS.promptText);
 need(confirmPreview(prompt.text,preview,peer),'native peer prompt preview');return{kind:'peer',prompt_id:peer.promptId,query_uuid:peer.uuid};
}
const RESUME='claude-cli310-source-born-question-resume-v1';
const PERMISSION_RESUME='claude-cli317-source-born-permission-resume-v1';
function queryWatch(w,q){
 if(q==null)return w;inert(q);if(q.kind===PERMISSION_RESUME)return permissionWatch(w,q);if(q.kind===WAKE_RESUME)return wakeWatch(w,q);const ks=['kind','task_id','task_created_at','session_id','child_id','parent_tool_use_id','root_query_uuid','native_prompt_id','bootstrap_uuid','question_tool_use_id','old_linked_at','new_linked_at','birth_parent','birth_child'];
 need(closed(q,ks)&&q.kind===RESUME&&q.session_id===w.session_id&&uuid(q.root_query_uuid)&&uuid(q.native_prompt_id)&&uuid(q.bootstrap_uuid)&&token(q.child_id)&&token(q.parent_tool_use_id)&&token(q.question_tool_use_id)&&typeof q.task_id==='string'&&q.task_id.length>0,'question resume shape');
 for(const k of ['task_created_at','old_linked_at','new_linked_at'])need(typeof q[k]==='string'&&new Date(q[k]).toISOString()===q[k],'question resume clock');
 need(Date.parse(q.task_created_at)<=Date.parse(q.old_linked_at)&&Date.parse(q.old_linked_at)<Date.parse(q.new_linked_at)&&q.new_linked_at===w.linked_at,'question resume anchors');
 for(const v of [q.birth_parent,q.birth_child])need(closed(v,['dev','ino','size','sha256'])&&['dev','ino','size'].every(k=>Number.isSafeInteger(v[k])&&v[k]>0)&&v.size<=2*1024*1024&&/^[a-f0-9]{64}$/.test(v.sha256),'question birth prefix');
 return {...w,linked_at:q.old_linked_at};
}
function resumeSource(q,{parentText,childText,actualWatch,childId,parentToolUseId,human,cs}){
 if(!q)return;queryWatch(actualWatch,q);need(q.child_id===childId&&q.parent_tool_use_id===parentToolUseId&&q.root_query_uuid===human.uuid&&q.native_prompt_id===human.promptId&&q.bootstrap_uuid===cs[2].uuid,'same source-born query');
 for(const [text,v]of [[parentText,q.birth_parent],[childText,q.birth_child]]){const b=Buffer.from(text),p=b.subarray(0,v.size);need(b.length>=v.size&&p.at(-1)===10&&hash(p)===v.sha256,'same birth source prefix');}
 const birth=parse(Buffer.from(childText).subarray(0,q.birth_child.size).toString('utf8')),asks=[];
 for(const r of birth)if(r.type==='assistant')for(const b of Array.isArray(r.message?.content)?r.message.content:[])if(b.type==='tool_use'&&b.id===q.question_tool_use_id&&b.name==='AskUserQuestion')asks.push(r);
 need(asks.length===1,'source-born own question');const answers=cs.filter(r=>r.type==='user'&&r.sourceToolAssistantUUID===asks[0].uuid&&r.parentUuid===asks[0].uuid&&r.promptId===human.promptId&&Array.isArray(r.message?.content)&&r.message.content.some(b=>b.type==='tool_result'&&b.tool_use_id===q.question_tool_use_id&&b.is_error!==true));
 need(answers.length===1&&Date.parse(answers[0].timestamp)>=Date.parse(asks[0].timestamp)&&Date.parse(answers[0].timestamp)<=Date.parse(q.new_linked_at),'same native answer before canonical resume');
}

// A hold-v2 child wake (a native SubagentStart of a child this session already
// ran, lib/claude_desktop_cancellation.js cliBackgroundChildStart) re-arms the
// finished row, and the canonical resume moves linked_at past the owning human.
// This role only names the link the SAME child was already qualified under, for
// the SAME session, transcript and query. It carries no value: model, effort,
// cwd and prompt are re-read from fresh native parent/meta/child bytes and
// published for the new link. Another session, link or query has no such role.
// Every read also proves the trigger from those bytes: the child's own
// background job, launched before the parent's held Done, whose completion
// notice restarted the child after that Done.
const WAKE_RESUME='claude-cli317-own-child-wake-resume-v1';
const WAKE_KEYS=['kind','task_id','task_created_at','session_id','child_id','parent_tool_use_id','root_query_uuid','native_prompt_id','bootstrap_uuid','birth_linked_at','previous_linked_at','done_at','new_linked_at','birth_parent','birth_child'];
function wakeWatch(w,q){
 inert(q);need(local(w),'wake selected local watch');need(closed(q,WAKE_KEYS)&&q.kind===WAKE_RESUME,'wake resume shape');
 need(q.session_id===w.session_id&&typeof q.task_id==='string'&&q.task_id.length>0&&[q.root_query_uuid,q.native_prompt_id,q.bootstrap_uuid].every(uuid)&&[q.child_id,q.parent_tool_use_id].every(token),'wake resume identity');
 for(const k of ['task_created_at','birth_linked_at','previous_linked_at','done_at','new_linked_at'])need(typeof q[k]==='string'&&new Date(q[k]).toISOString()===q[k],'wake resume clock');
 need(Date.parse(q.task_created_at)<=Date.parse(q.birth_linked_at)&&Date.parse(q.birth_linked_at)<=Date.parse(q.previous_linked_at)&&Date.parse(q.previous_linked_at)<=Date.parse(q.done_at)&&Date.parse(q.done_at)<Date.parse(q.new_linked_at)&&w.linked_at===q.new_linked_at,'wake resume anchors');
 for(const v of [q.birth_parent,q.birth_child])need(closed(v,['dev','ino','size','sha256'])&&['dev','ino','size'].every(k=>Number.isSafeInteger(v[k])&&v[k]>0)&&v.size<=2*1024*1024&&/^[a-f0-9]{64}$/.test(v.sha256),'wake birth prefix');
 return {...w,linked_at:q.birth_linked_at};
}
function wakeSource(q,{parentText,childText,actualWatch,childId,parentToolUseId,human,cs,childContinuation}){
 if(!q)return;wakeWatch(actualWatch,q);
 need(q.child_id===childId&&q.parent_tool_use_id===parentToolUseId&&q.root_query_uuid===human.uuid&&q.native_prompt_id===human.promptId&&q.bootstrap_uuid===cs[0].uuid&&Date.parse(human.timestamp)<Date.parse(q.new_linked_at),'same wake-owned query');
 for(const [text,v]of [[parentText,q.birth_parent],[childText,q.birth_child]]){const b=Buffer.from(text),p=b.subarray(0,v.size);need(b.length>=v.size&&p.at(-1)===10&&hash(p)===v.sha256,'same wake birth source prefix');}
 const done=Date.parse(q.done_at);need([...childContinuation.jobs.values()].some(j=>j.notice&&Date.parse(j.result.timestamp)<done&&done<Date.parse(j.notice.timestamp)),'wake-owned child restart');
}

// Native permission continuity is a distinct source role. It changes neither
// the product watch epoch nor lifecycle state; it only retains the already
// owned human while fresh parent/meta/child bytes are revalidated.
function permissionWatch(w,q){
 inert(q);need(local(w),'permission selected local watch');need(closed(q,['kind','task_id','task_created_at','session_id','child_id','parent_tool_use_id','root_query_uuid','native_prompt_id','bootstrap_uuid','child_prompt_id','permission_tool_use_id','native_call_uuid','tool_name','tool_input_sha256','birth_linked_at','previous_linked_at','new_linked_at','birth_parent','birth_child','birth_observed_at_ms','approval'])&&q.kind===PERMISSION_RESUME,'permission resume shape');
 need(q.session_id===w.session_id&&typeof q.task_id==='string'&&q.task_id.length>0&&[q.root_query_uuid,q.native_prompt_id,q.bootstrap_uuid,q.child_prompt_id,q.native_call_uuid].every(uuid)&&[q.child_id,q.parent_tool_use_id,q.permission_tool_use_id,q.tool_name].every(token)&&/^[a-f0-9]{64}$/.test(q.tool_input_sha256),'permission resume identity');
 for(const k of ['task_created_at','birth_linked_at','previous_linked_at','new_linked_at'])need(typeof q[k]==='string'&&new Date(q[k]).toISOString()===q[k],'permission resume clock');
 need(Date.parse(q.task_created_at)<=Date.parse(q.birth_linked_at)&&Date.parse(q.birth_linked_at)<=Date.parse(q.previous_linked_at)&&Date.parse(q.previous_linked_at)<Date.parse(q.new_linked_at)&&w.linked_at===q.new_linked_at,'permission resume anchors');
 for(const v of [q.birth_parent,q.birth_child])need(closed(v,['dev','ino','size','sha256'])&&['dev','ino','size'].every(k=>Number.isSafeInteger(v[k])&&v[k]>0)&&v.size<=2*1024*1024&&/^[a-f0-9]{64}$/.test(v.sha256),'permission birth prefix');
 need(Number.isSafeInteger(q.birth_observed_at_ms)&&Date.parse(q.birth_linked_at)<=q.birth_observed_at_ms&&q.birth_observed_at_ms<=Date.parse(q.new_linked_at),'permission source acquisition before canonical resume');
 const a=q.approval;need(closed(a,['decision','source','decision_at','observed_at_ms','pre_observed_at_ms','request_observed_at_ms'])&&a.decision==='accept'&&a.source==='user_temporary'&&typeof a.decision_at==='string'&&new Date(a.decision_at).toISOString()===a.decision_at&&['observed_at_ms','pre_observed_at_ms','request_observed_at_ms'].every(k=>Number.isSafeInteger(a[k]))&&Date.parse(q.previous_linked_at)<a.pre_observed_at_ms&&a.pre_observed_at_ms<=a.request_observed_at_ms&&a.request_observed_at_ms<=a.observed_at_ms&&a.request_observed_at_ms<=Date.parse(a.decision_at)&&Date.parse(a.decision_at)<=a.observed_at_ms&&Date.parse(a.decision_at)<=Date.parse(q.new_linked_at),'permission native approval');
 return {...w,linked_at:q.birth_linked_at};
}
function permissionSource(q,{parentText,childText,actualWatch,childId,parentToolUseId,human,cs,observedAt}){
 if(!q)return;permissionWatch(actualWatch,q);const first=cs[0];need(q.child_id===childId&&q.parent_tool_use_id===parentToolUseId&&q.root_query_uuid===human.uuid&&q.native_prompt_id===human.promptId&&q.bootstrap_uuid===first.uuid&&q.child_prompt_id===first.promptId&&Date.parse(q.new_linked_at)<=observedAt&&q.approval.observed_at_ms<=observedAt,'same permission-owned query');
 for(const [text,v]of [[parentText,q.birth_parent],[childText,q.birth_child]]){const b=Buffer.from(text),p=b.subarray(0,v.size);need(b.length>=v.size&&p.at(-1)===10&&hash(p)===v.sha256,'same permission birth source prefix');}
 const birth=parse(Buffer.from(childText).subarray(0,q.birth_child.size).toString('utf8')),parentBirth=parse(Buffer.from(parentText).subarray(0,q.birth_parent.size).toString('utf8')),calls=[];for(const r of [...birth,...parentBirth])if(r.timestamp!=null)need(Date.parse(r.timestamp)<=q.birth_observed_at_ms,'permission birth acquisition horizon');
 for(const r of birth)if(r.type==='assistant'&&r.uuid===q.native_call_uuid)for(const b of Array.isArray(r.message?.content)?r.message.content:[])if(b.type==='tool_use'&&b.id===q.permission_tool_use_id&&b.name===q.tool_name&&hash(JSON.stringify(b.input))===q.tool_input_sha256)calls.push({r,b});
 need(calls.length===1&&Date.parse(calls[0].r.timestamp)<=Date.parse(q.approval.decision_at),'source-born permission call');
 const results=cs.filter(r=>r.type==='user'&&Array.isArray(r.message?.content)&&r.message.content.some(b=>b.type==='tool_result'&&b.tool_use_id===q.permission_tool_use_id));need(results.length<=1,'unique permission result');
 if(results.length){const r=results[0],d=r.permissionDecision;need(r.parentUuid===q.native_call_uuid&&r.sourceToolAssistantUUID===q.native_call_uuid&&r.promptId===q.child_prompt_id&&r.message.content.length===1&&Date.parse(r.timestamp)>=Date.parse(q.approval.decision_at)&&closed(d,['decision','source','ruleSource','grantScope','reasonCode'])&&d.decision==='accept'&&d.source===q.approval.source&&d.ruleSource==='flagSettings'&&d.grantScope==='once'&&d.reasonCode==='rule:flagSettings'&&(r.message.content[0].is_error===true?r.toolUseResult==null||typeof r.toolUseResult==='string':r.toolUseResult?.interrupted===false),'same native permission result');}
 else need(cs.filter(r=>r.type==='assistant').at(-1)?.uuid===q.native_call_uuid,'pending permission call has not advanced');
}

function cli317Neutral(r,scope,observedAt,selection,ps,peerFrames,version){

 const clock=v=>Number.isSafeInteger(Date.parse(v))&&Date.parse(v)<=observedAt;
 const noticeSelection=text=>taskNoticeSelection(text,{sid:scope.sid,parentRows:ps});
  aliases(r,scope);
  if(r.type==='queue-operation'){
   const ownJob=[...(selection.childBackgroundJobs||[])].find(job=>r.content===require('./claude_child_background_attachment').terminalPrompt({...job,command:job.description}));
   const delivered=r.operation==='remove'&&r.reason==='delivered_to_agent';
   need(nativeClosed(r,['type','operation','timestamp','sessionId',...(['enqueue','remove'].includes(r.operation)?['content']:[]),...(r.operation==='remove'?['reason',...(delivered?[]:['commandUuid','deliveryId'])]:[])])&&clock(r.timestamp)&&['enqueue','dequeue','remove'].includes(r.operation),'ordinary317 queue');
   if(ownJob){
    need(r.operation==='enqueue'||delivered,'ordinary child job queue role');
    return true; // The complete enqueue/removal pair is checked against the selected child callback.
   }
   if(r.operation==='enqueue'&&!peerFrames.has(r.content))taskNotice(r.content,noticeSelection(r.content));
   if(r.operation==='remove'){taskNotice(r.content,noticeSelection(r.content));need(r.reason==='absorbed_mid_turn'&&ps.some(z=>z.attachment?.type==='queued_command'&&z.attachment.prompt===r.content&&z.attachment.source_uuid===r.commandUuid&&z.attachment.delivery_id===r.deliveryId&&Date.parse(z.timestamp)<=Date.parse(r.timestamp)),'ordinary317 absorbed notice');}return true;
  }
  if(r.type==='session-owner')return nativeClosed(r,['type','accountUuid','organizationUuid','sessionId'])&&uuid(r.accountUuid)&&uuid(r.organizationUuid);
  if(r.type==='cost-state'){require('./claude_native_session_usage').validateCost(r,{cli:true,version});return r.startTime>0&&r.startTime<=observedAt;}
  if(r.type==='tools-used')return nativeClosed(r,['type','tools','sessionId'])&&Array.isArray(r.tools)&&r.tools.length<=1000&&r.tools.every(x=>typeof x==='string');
  const diagnostic=['api-request','api-request-shape','api-request-blob'].includes(r.type);
  if(!diagnostic)return neutral(r,scope,observedAt,selection);
  if(r.type==='api-request')return nativeClosed(r,['type','sessionId','id','timestamp','version','querySource','shapeHash','params','keep','tail','cacheControl','requestDigest',...(Object.hasOwn(r,'base')?['base']:[])])&&sameBuild(r.version,version)&&r.querySource==='repl_main_thread'&&uuid(r.id)&&(!r.base||uuid(r.base))&&clock(r.timestamp)&&/^[a-f0-9]{64}$/.test(r.shapeHash)&&/^[a-f0-9]{64}$/.test(r.requestDigest)&&Number.isSafeInteger(r.keep)&&r.keep>=0&&Array.isArray(r.tail)&&r.tail.every(x=>/^[a-f0-9]{64}$/.test(x))&&Array.isArray(r.cacheControl)&&r.params&&Object.getPrototypeOf(r.params)===Object.prototype;
  if(r.type==='api-request-shape')return nativeClosed(r,['type','sessionId','shapeHash','timestamp','version','shape'])&&sameBuild(r.version,version)&&clock(r.timestamp)&&/^[a-f0-9]{64}$/.test(r.shapeHash)&&closed(r.shape,['system','tools'])&&Array.isArray(r.shape.system)&&Array.isArray(r.shape.tools);
  return nativeClosed(r,['type','sessionId','hash','message'])&&/^[a-f0-9]{64}$/.test(r.hash)&&r.message&&['user','system','assistant'].includes(r.message.role)&&Object.keys(r.message).every(k=>['role','content','output_config'].includes(k))&&Array.isArray(r.message.content);
 }

function facts({parentText,childText,metaText,watch,childId,parentToolUseId,observedAt,questionResume,permissionResume,wakeResume,includeParentEpisode=false}){
 const childRows=parse(childText),parentRows=parse(parentText),initial=childRows[0],version=observedBuild([...parentRows,...childRows]);
 if(initial.type==='user'&&initial.entrypoint==='cli')return ordinary317Facts({parentText,childText,metaText,watch,childId,parentToolUseId,observedAt,questionResume,permissionResume,wakeResume,includeParentEpisode},version);
 need(initial.type==='fork-context-ref','unrecognized child record family');const forkVersion=version;
 need(!permissionResume,'permission profile');need(!wakeResume,'wake profile');const actualWatch=watch;watch=queryWatch(watch,questionResume);need(!questionResume||Date.parse(questionResume.new_linked_at)<=observedAt,'resume acquisition horizon');
 need(local(watch)&&token(childId)&&token(parentToolUseId)&&Number.isSafeInteger(observedAt),'scope');const ps=parse(parentText),cs=parse(childText),meta=JSON.parse(metaText);inert(meta);need(Buffer.byteLength(metaText)<=16384,'meta cap');const ref=cs[0];need(closed(ref,['type','agentId','parentSessionId','parentLastUuid','contextLength'])&&ref.type==='fork-context-ref'&&ref.agentId===childId&&ref.parentSessionId===watch.session_id&&uuid(ref.parentLastUuid)&&Number.isSafeInteger(ref.contextLength)&&ref.contextLength>0&&ref.contextLength<=10000,'fork ref');
 need(closed(meta,['agentType','isFork','isBuiltIn','description','toolUseId','spawnDepth','requestShape','requestNonInteractive','model',...(Object.hasOwn(meta,'finished')?['finished']:[])])&&meta.agentType==='fork'&&meta.isFork===true&&meta.isBuiltIn===true&&meta.toolUseId===parentToolUseId&&meta.spawnDepth===1&&meta.requestShape==='background'&&meta.requestNonInteractive===false&&meta.model==='inherit'&&typeof meta.description==='string'&&(!Object.hasOwn(meta,'finished')||typeof meta.finished==='boolean'),'builtin interactive meta');
 const s={version:forkVersion,sid:watch.session_id,cwd:watch.workspace_path,root:true},graph=new Map(),humans=[],calls=[],acks=[],notices=[],queued=[],companions=[];const selection={sid:s.sid,childId,parentToolUseId};let lastClock=0;
 // Source UUID/order supplies attachment ancestry. Native attachments can be
 // stamped before their associated execution (actual06: -1ms and -58ms); they
 // carry no model/effort value. Execution carrier clocks remain ordered.
 for(const [i,r]of ps.entries()){if(r.uuid){const at=node(r,s,observedAt,forkVersion,false,childSandboxedBashResult(r,graph.get(r.parentUuid)?.r));need(!graph.has(r.uuid),'duplicate parent UUID');if(r.parentUuid!==null){const p=graph.get(r.parentUuid);need(p&&(r.type==='attachment'||p.executionAt<=at),'parent prefix ancestry');}graph.set(r.uuid,{r,i,at,executionAt:Math.max(r.parentUuid===null?0:graph.get(r.parentUuid).executionAt,r.type==='attachment'?0:at)});lastClock=Math.max(lastClock,at);if(r.type==='user'&&r.origin?.kind==='task-notification'){taskNoticeUser(r,selection);notices.push(r);}else if(r.type==='user'&&r.turnCompanion===true){need(nativeClosed(r,['parentUuid','isSidechain','promptId','type','message','isMeta','turnCompanion','uuid','timestamp',...(Object.hasOwn(r,'queueSkipSlashCommands')?['queueSkipSlashCommands']:[]),...(Object.hasOwn(r,'queueTranscriptOnly')?['queueTranscriptOnly']:[]),'queueSkipAttachments','userType','entrypoint','cwd','sessionId','version','gitBranch'])&&r.isMeta===true&&r.queueSkipAttachments===true&&r.userType==='external'&&closed(r.message,['role','content'])&&/^<system-reminder>\n<tools-used-before-summary>[A-Za-z][A-Za-z0-9_-]*(?:, [A-Za-z][A-Za-z0-9_-]*)*<\/tools-used-before-summary>\n<\/system-reminder>$/.test(r.message.content)&&uuid(r.promptId),'fork317 notice companion');companions.push(r);}else if(r.type==='user'&&(typeof r.message.content==='string'||r.origin?.kind==='human'||r.turnOrigin==='human')){need(closed(r.origin,['kind'])&&r.origin.kind==='human'&&r.turnOrigin==='human'&&closed(r.message,['role','content'])&&(!Object.hasOwn(r,'promptSource')||r.promptSource==='typed')&&(!Object.hasOwn(r,'userType')||r.userType==='external')&&(!Object.hasOwn(r,'isMeta')||r.isMeta===false)&&(!Object.hasOwn(r,'queueSkipAttachments')||r.queueSkipAttachments===false)&&typeof r.message.content==='string'&&r.message.content.trim()&&uuid(r.promptId),'genuine human');humans.push(r);}else if(r.type==='user')need(r.origin==null&&r.turnOrigin==null&&Array.isArray(r.message.content)&&r.message.content.length>0&&r.message.content.every(b=>b?.type==='tool_result'),'unmeasured root USER');for(const b of Array.isArray(r.message?.content)?r.message.content:[])if(b.type==='tool_use'&&b.id===parentToolUseId)calls.push({r,b});if(r.type==='user'&&r.toolUseResult?.agentId===childId)acks.push(r);}else{need(cli317Neutral(r,s,observedAt,selection,ps,new Set(),forkVersion),'unmeasured parent record');if(r.type==='queue-operation'&&r.operation==='enqueue')queued.push(r);}}
 const human=humans.at(-1);need(human&&calls.length===1&&acks.length===1,'latest human/declaration');aliases(actualWatch,{...s,query:human.uuid,prompt:human.promptId});if(actualWatch.lifecycle)aliases(actualWatch.lifecycle,{...s,query:human.uuid,prompt:human.promptId});const {r:call,b}=calls[0],ack=acks[0];need(call.type==='assistant'&&closed(b,['type','id','name','input','caller'])&&b.name==='Agent'&&eq(b.caller,{type:'direct'})&&closed(b.input,['description','subagent_type','prompt',...(Object.hasOwn(b.input,'run_in_background')?['run_in_background']:[])])&&(!Object.hasOwn(b.input,'run_in_background')||[false,'false'].includes(b.input.run_in_background))&&b.input.subagent_type==='fork'&&b.input.description===meta.description&&typeof b.input.prompt==='string'&&b.input.prompt.trim()&&eq(call.wireToolInputs,{[b.id]:b.input}),'Agent call');
 function ancestors(r){const out=new Set();while(r){need(!out.has(r.uuid),'cycle');out.add(r.uuid);r=r.parentUuid===null?null:graph.get(r.parentUuid)?.r;}return out;}
 const chain=ancestors(call);need(chain.has(human.uuid)&&chain.has(ref.parentLastUuid)&&graph.get(ref.parentLastUuid).i<graph.get(call.uuid).i,'selected query/ref ancestry');need(ack.parentUuid===call.uuid&&ack.sourceToolAssistantUUID===call.uuid&&ack.promptId===human.promptId&&graph.get(ack.uuid).at>=graph.get(call.uuid).at,'actual Agent acknowledgement');const a=ack.toolUseResult;need(closed(a,['isAsync','status','agentId','description','resolvedModel','prompt','outputFile','canReadOutputFile','canContinueAgent'])&&a.isAsync===true&&a.status==='async_launched'&&a.description===b.input.description&&a.prompt===b.input.prompt&&a.canReadOutputFile===true&&typeof a.canContinueAgent==='boolean'&&typeof a.outputFile==='string'&&a.outputFile.endsWith('/'+s.sid+'/tasks/'+childId+'.output'),'child acknowledgement');const ab=ack.message.content;need(Array.isArray(ab)&&ab.length===1&&ab[0].type==='tool_result'&&ab[0].tool_use_id===parentToolUseId&&ab[0].is_error!==true,'ack result');
 for(const r of notices){taskNoticeUser(r,{...selection,outputFile:a.outputFile});need(ancestors(r).has(call.uuid)&&queued.some(q=>q.content===r.message.content&&Date.parse(q.timestamp)<=Date.parse(r.timestamp)),'owned queued completion notification');}
 for(const c of companions)need(notices.some(n=>n.parentUuid===c.uuid&&n.promptId===c.promptId&&Date.parse(n.timestamp)>=Date.parse(c.timestamp)),'fork317 companion own notice');
 const inherited=cs[1],bootstrap=cs[2],bs=bootstrap?.message?.content;need(inherited?.type==='assistant'&&inherited.parentUuid===null&&inherited.uuid!==call.uuid&&inherited.timestamp===call.timestamp&&eq(inherited.message,call.message)&&eq(inherited.wireToolInputs,call.wireToolInputs),'inherited Agent copy');need(bootstrap?.type==='user'&&bootstrap.origin==null&&bootstrap.turnOrigin==null&&bootstrap.parentUuid===inherited.uuid&&bootstrap.promptId===human.promptId&&Array.isArray(bs)&&bs.length===2&&bs[0].type==='tool_result'&&bs[0].tool_use_id===parentToolUseId&&eq(bs[0].content,[{type:'text',text:'Fork started — that fork is you.'}])&&bs[0].is_error!==true&&bs[1].type==='text'&&bs[1].text.startsWith('<fork-boilerplate>')&&bs[1].text.endsWith('Your directive: '+b.input.prompt),'fork bootstrap');
 for(const r of [human,call,ack]){aliases(r,{...s,query:human.uuid,prompt:human.promptId});aliases(r.message,{...s,query:human.uuid,prompt:human.promptId});}
 const childScope={...s,root:false,childId,query:bootstrap.uuid,parentQuery:human.uuid,prompt:human.promptId},cg=new Map();let model=null;for(const[i,r]of cs.entries()){if(i===0)continue;const at=node(r,childScope,observedAt,forkVersion,childSandboxedBashResult(r,cg.get(r.parentUuid)?.r));need(!cg.has(r.uuid),'duplicate child UUID');if(i===1)need(r.parentUuid===null,'inherited root');else{const p=cg.get(r.parentUuid);need(p&&(r.type==='attachment'||p.executionAt<=at),'child ancestry');}cg.set(r.uuid,{r,at,executionAt:Math.max(r.parentUuid===null?0:cg.get(r.parentUuid).executionAt,r.type==='attachment'?0:at)});if(r.type==='user'&&i>2){need(r.origin==null&&r.turnOrigin==null&&Array.isArray(r.message.content)&&r.message.content.every(x=>x.type==='tool_result')&&r.promptId===human.promptId&&r.sourceToolAssistantUUID===r.parentUuid,'later child result');const p=cg.get(r.parentUuid)?.r;need(p?.type==='assistant'&&r.message.content.every(z=>(p.message.content||[]).some(t=>t.type==='tool_use'&&t.id===z.tool_use_id)),'own tool result');if(Object.hasOwn(r,'sandboxed'))need(p.message.content.some(t=>t.type==='tool_use'&&t.name==='Bash'&&t.id===r.message.content[0].tool_use_id),'sandboxed own Bash result');}
  if(r.promptId!=null)need(r.promptId===human.promptId,'child prompt namespace');if(i<=2||r.type!=='assistant')continue;need(typeof r.message.model==='string'&&/^claude-[A-Za-z0-9_.[\]-]{1,150}$/.test(r.message.model),'own model');const effort=r.perTurnEffort??r.effort;need(effort==null||['low','medium','high','xhigh','max'].includes(effort),'own effort');model={model:r.message.model,effort:effort??null,cwd:r.cwd,at,uuid:r.uuid};}
 resumeSource(questionResume,{parentText,childText,actualWatch,childId,parentToolUseId,human,cs});need(model,'own assistant carrier');need(Date.parse(watch.linked_at)<=graph.get(human.uuid).at,'watch query chronology');
 return Object.freeze({...profileFacts(forkVersion,'builtin-interactive-fork','local',[...ps,...cs]),session_id:s.sid,child_id:childId,parent_tool_use_id:parentToolUseId,query_uuid:human.uuid,native_prompt_id:human.promptId,model_uuid:model.uuid,model:model.model,effort:model.effort,cwd:model.cwd,model_stated_at:new Date(model.at).toISOString(),model_observed_at:new Date(observedAt).toISOString(),cwd_stated_at:new Date(model.at).toISOString(),cwd_observed_at:new Date(observedAt).toISOString(),round_at:graph.get(human.uuid).at,observed_at_ms:observedAt});
}
// Explicit measured ordinary317 source profile; same existing input/facts keys.
const logicalContinuations = new WeakMap();
function logicalContinuation(facts) { return logicalContinuations.get(facts)?.logical || null; }
function childHandbackTerminal(facts) { return logicalContinuations.get(facts)?.childHandback || null; }
function ordinaryParentEpisode(facts) {
 const source=logicalContinuations.get(facts)?.parentEpisode;
 if(!source)return null;
 const phases=[...new Set(source.queries.values())].map(row=>({row,calls:[]}));
 const byQuery=new Map(phases.map(phase=>[phase.row,phase]));
 for(const row of source.rows){
  if(row.type!=='assistant'||row.isApiErrorMessage===true)continue;
  const phase=byQuery.get(source.queries.get(row.uuid));
  if(!phase)continue;
  for(const block of row.message.content)if(block.type==='tool_use')phase.calls.push({row,block});
 }
 return structuredClone(phases);
}
function childBackgroundTail(facts) {
 return logicalContinuations.get(facts)?.backgroundTail || null;
}
function logicalClockConsent(watch) {
 return watch?.ordinary_content_optin === true && watch.stream_optin !== false;
}
function firstPhaseStop(hooks, name, prompt, terminalAt, owns) {
 const stops = hooks.filter(h => h.name === name && h.body.prompt_id === prompt)
  .sort((a,b) => a.at-b.at);
 const stop = stops[0];
 if (!stop || stop.at < terminalAt || stops[1]?.at === stop.at
  || stops.some(h => !Number.isSafeInteger(h.at) || ![undefined,false].includes(h.body.stop_hook_active)
   || !owns(h.body))) return null;
 return stop;
}
// The raw hook echoes join the selected native execution phase to its clock.
// Callers must still prove the chosen boundaries were consumed by their own
// app turn. Repeated Stop delivery cannot move the first semantic boundary.
const logicalHookSource = (body,scope) => ['source_epoch','sourceEpoch']
 .every(key => !Object.hasOwn(body,key) || body[key] === scope.sourceEpoch);
function logicalHookOwns(body,scope,point) {
 if (body.session_id !== scope.sid || body.transcript_path !== scope.transcriptPath
  || body.cwd !== scope.cwd) return false;
 try {
  aliases(body,{...scope,query:point.uuid,parentQuery:point.parentQueryUuid,prompt:point.id});
  return true;
 } catch { return false; }
}
function ownPhaseSubmit(hooks,scope,point,accepted,confirmText=(hook,p)=>hook.body.prompt===p.text) {
 const matches=hooks.filter(h=>h.name==='UserPromptSubmit' && h.body.prompt_id===point.id
  && logicalHookSource(h.body,scope));
 const h=matches[0];
 return matches.length===1 && h.at>=point.at && confirmText(h,point)
  && logicalHookOwns(h.body,scope,point) && accepted(h.body) ? h : null;
}
function logicalBoundaries({scope,human,callback,segment,terminal}, hooks, {accepted,done}) {
 const currentSource = hooks.filter(({body}) => logicalHookSource(body,scope));
 const submits = currentSource.filter(h => h.name === 'UserPromptSubmit').sort((a,b) => b.at-a.at);
 const submit = point => ownPhaseSubmit(submits,scope,point,accepted);
 const first = submit(human), resumed = submit(callback);
 if (!first || !resumed || first.at >= resumed.at) return null;
 const finalSubmit = segment === callback ? resumed : submit(segment);
 const [lastSubmit,previousSubmit] = submits;
 if (lastSubmit.at === previousSubmit?.at || lastSubmit !== resumed && lastSubmit !== finalSubmit) return null;
 if (!done) return {first,resumed};
 if (!terminal || terminal.segment !== segment || !finalSubmit
  || finalSubmit.at < resumed.at || finalSubmit.at > terminal.at) return null;
 const stop = firstPhaseStop(currentSource,'Stop',segment.id,terminal.at,body =>
  logicalHookOwns(body,scope,segment) && body.last_assistant_message === terminal.text
  && Array.isArray(body.background_tasks) && body.background_tasks.length === 0
  && Array.isArray(body.session_crons) && body.session_crons.length === 0);
 if (!stop) return null;
 return {first,resumed,finalSubmit,stop};
}


function ordinary317Facts({parentText,childText,metaText,watch,childId,parentToolUseId,observedAt,questionResume,permissionResume,wakeResume,includeParentEpisode},version){

 need(!(permissionResume&&wakeResume)&&(wakeResume==null||wakeResume.kind===WAKE_RESUME)&&(permissionResume==null||permissionResume.kind===PERMISSION_RESUME),'distinct continuation roles');
 const actualWatch=watch;watch=queryWatch(watch,permissionResume||wakeResume);
 need(!questionResume&&selected(watch)&&token(childId)&&token(parentToolUseId)&&Number.isSafeInteger(observedAt),'ordinary317 scope');
 const ps=parse(parentText),cs=parse(childText),meta=JSON.parse(metaText);inert(ps);inert(cs);inert(meta);
 // Native317 hGt/fDt retain explicit launch model/effort instead of the
 // launchedWithDefaults marker. These requested values only bind the launch;
 // model/effective effort below still come from this child's execution carrier.
 const launchKeys=['launchedWithDefaults','model','effort','finished'],efforts=['low','medium','high','xhigh','max'],launchModels=['sonnet','opus','haiku','fable'];
 need(Buffer.byteLength(metaText)<=16384&&closed(meta,['agentType','isBuiltIn','description','toolUseId','spawnDepth','requestShape','requestNonInteractive','pickedEffortModel',...launchKeys.filter(k=>Object.hasOwn(meta,k))])
  &&ordinaryBuiltinType(meta.agentType)&&meta.isBuiltIn===true&&(!Object.hasOwn(meta,'launchedWithDefaults')||meta.launchedWithDefaults===true)
  &&(meta.launchedWithDefaults===true||Object.hasOwn(meta,'model'))&&meta.toolUseId===parentToolUseId&&meta.spawnDepth===1&&meta.requestShape==='background'&&meta.requestNonInteractive===true&&typeof meta.description==='string'
  &&(!Object.hasOwn(meta,'model')||launchModels.includes(meta.model))
  &&(!Object.hasOwn(meta,'effort')||efforts.includes(meta.effort))&&typeof meta.pickedEffortModel==='string'&&(!Object.hasOwn(meta,'finished')||typeof meta.finished==='boolean'),'ordinary317 meta');
 const scope={version,sid:watch.session_id,cwd:watch.workspace_path,root:true,host:watch.host||''},graph=new Map(),humans=[],calls=[],acks=[],notices=[],transcriptNotices=[],queued=[],companions=[],peers=[],queuedAttachments=[];
 const peerRows=ps.filter(r=>r.origin?.kind==='peer');for(const r of peerRows)peerHandbackUser(r,{...scope,childId:r.origin.from,builtinType:r.origin.name});
 const core=require('./claude_native_session_usage'),entries=ps.map((r,i)=>({r,ref:{row:i+1}})),ownHuman=entries.filter(e=>e.r.origin?.kind==='human').at(-1);need(ownHuman,'ordinary317 parent human');
 const exitNodes=core.qualifyCliExit({version,entries,sid:watch.session_id,queryRef:ownHuman.ref},new Map(entries.filter(e=>e.r.uuid).map(e=>[e.r.uuid,e])));
 const childContinuation=childBackgroundContinuations(cs,{sid:watch.session_id,childId,cwd:watch.workspace_path,allowPlainReturn:watch.source==='local'}),selection={sid:watch.session_id,childId,parentToolUseId,childBackgroundJobs:[...childContinuation.jobs.values()]},clock=v=>Number.isSafeInteger(Date.parse(v))&&Date.parse(v)<=observedAt;
 const noticeSelection=text=>taskNoticeSelection(text,{sid:watch.session_id,parentRows:ps});
 const neutral317=r=>cli317Neutral(r,scope,observedAt,selection,ps,new Set(peerRows.map(p=>peerHandbackUser(p,{...scope,childId:p.origin.from,builtinType:p.origin.name}).frame)),version);
 for(const [i,r]of ps.entries()){
  if(!r.uuid){need(neutral317(r),'ordinary317 neutral root');if(r.type==='queue-operation'&&r.operation==='enqueue')queued.push(r);continue;}
  const sandboxResult=childSandboxedBashResult(r,graph.get(r.parentUuid)?.r);
  const at=node(r,scope,observedAt,version,false,sandboxResult),exit=exitNodes.has(r.uuid);need(!graph.has(r.uuid),'duplicate parent UUID');
  if(r.parentUuid!==null){const parent=graph.get(r.parentUuid);need(parent&&(r.type==='attachment'||exit||parent.executionAt<=at),'parent ancestry');}
  graph.set(r.uuid,{r,i,at,executionAt:Math.max(r.parentUuid===null?0:graph.get(r.parentUuid).executionAt,r.type==='attachment'||exit?0:at)});
  if(exit){/* Exact native local /exit tail: no human, tool or execution-clock authority. */}
  else if(r.type==='user'&&r.origin?.kind==='human'){
   need(closed(r.origin,['kind'])&&r.turnOrigin==='human'&&(!Object.hasOwn(r,'promptSource')||r.promptSource==='typed')&&r.isMeta!==true&&r.userType==='external'&&uuid(r.promptId)&&closed(r.message,['role','content'])&&typeof r.message.content==='string'&&r.message.content.trim(),'ordinary317 genuine human');humans.push(r);
  }else if(r.type==='user'&&r.origin?.kind==='peer'){peers.push(r);}
  else if(r.type==='user'&&r.origin?.kind==='task-notification'){taskNoticeUser(r,noticeSelection(r.message.content));(r.queueTranscriptOnly===true?transcriptNotices:notices).push(r);}
  else if(r.type==='user'&&r.turnCompanion===true){
   need(nativeClosed(r,['parentUuid','isSidechain','promptId','type','message','isMeta','turnCompanion','uuid','timestamp',...(Object.hasOwn(r,'queueSkipSlashCommands')?['queueSkipSlashCommands']:[]),...(Object.hasOwn(r,'queueTranscriptOnly')?['queueTranscriptOnly']:[]),'queueSkipAttachments','userType','entrypoint','cwd','sessionId','version','gitBranch'])&&r.isMeta===true&&r.queueSkipAttachments===true&&r.userType==='external'&&closed(r.message,['role','content'])&&taskNoticeCompanionText(r.message.content)
    &&uuid(r.promptId),'ordinary317 notice companion');companions.push(r);
  }else if(r.type==='user'){const parent=graph.get(r.parentUuid)?.r;
   need(r.origin==null&&r.turnOrigin==null&&Array.isArray(r.message.content)&&r.message.content.length>0&&r.sourceToolAssistantUUID===r.parentUuid&&parent?.type==='assistant'
    &&r.message.content.every(b=>b.type==='tool_result'&&parent.message.content.some(c=>c.type==='tool_use'&&c.id===b.tool_use_id)),'ordinary317 root result');
   if(Object.hasOwn(r,'sandboxed'))need(parent.message.content.some(c=>c.type==='tool_use'&&c.name==='Bash'&&c.id===r.message.content[0].tool_use_id),'ordinary317 root Bash result');
  }
  if(r.type==='attachment'&&r.attachment?.type==='queued_command')queuedAttachments.push(r);
  for(const b of Array.isArray(r.message?.content)?r.message.content:[])if(b.type==='tool_use'&&b.id===parentToolUseId)calls.push({r,b});
  if(r.type==='user'&&r.toolUseResult?.agentId===childId)acks.push(r);
 }
 const human=humans.at(-1);need(human&&calls.length===1&&acks.length===1,'ordinary317 unique declaration');
 const selectedScope={...scope,query:human.uuid,prompt:human.promptId};aliases(watch,selectedScope);if(watch.lifecycle)aliases(watch.lifecycle,selectedScope);
 const {r:call,b}=calls[0],ack=acks[0],a=ack.toolUseResult;
 const ancestors=r=>{const seen=new Set();while(r){need(!seen.has(r.uuid),'parent cycle');seen.add(r.uuid);r=r.parentUuid===null?null:graph.get(r.parentUuid)?.r;}return seen;};
 const peerQueries=peerRows.length?ordinaryPeerQueries({ps,human,scope,ancestors}):null;
 let invocation=peerQueries?.get(call.uuid)||call;while(invocation&&invocation!==human&&!['task-notification','peer'].includes(invocation.origin?.kind))invocation=graph.get(invocation.parentUuid)?.r;
 need(invocation&&ancestors(invocation).has(human.uuid),'ordinary317 invocation query');
 // Callback prompt IDs identify native execution queries, not new human
 // ownership. Reuse the same pure parent lineage checker as numeric intake;
 // no sibling model, effort, body or usage can contribute to this child.
 let continuationProof=null;
 const currentNotices=notices.filter(n=>graph.get(n.uuid).i>graph.get(human.uuid).i);
 if(!peerQueries&&(invocation!==human||currentNotices.some(n=>noticeSelection(n.message.content).childId!==childId))){
  const continuations=continuationProof=core.qualifyCliContinuations({entries,q:human,queryRef:entries.find(e=>e.r===human).ref,sid:watch.session_id,cli:true,version},new Map(entries.filter(e=>e.r.uuid).map(e=>[e.r.uuid,e])));
  need(currentNotices.every(n=>continuations.notices.has(n.uuid))&&(invocation===human||continuations.notices.has(invocation.uuid)),'ordinary317 owned callbacks');
 }
 const invocationScope={...scope,query:invocation.uuid,prompt:invocation.promptId};for(const r of [call,ack]){aliases(r,invocationScope);aliases(r.message,invocationScope);}aliases(b,invocationScope);
 const typed=closed(b.input,['description','subagent_type','prompt',...['run_in_background','model','effort'].filter(k=>Object.hasOwn(b.input||{},k))])
  &&b.input.subagent_type===meta.agentType;
 // Only the owned sibling metadata can establish the type of this local default launch.
 const defaults=watch.source==='local'&&closed(b.input,['description','prompt'])&&meta.agentType==='general-purpose';
 need(call.type==='assistant'&&closed(b,['type','id','name','input','caller'])&&b.name==='Agent'&&eq(b.caller,{type:'direct'})&&(typed||defaults)
  &&b.input.description===meta.description&&typeof b.input.prompt==='string'&&b.input.prompt.trim()&&(!Object.hasOwn(b.input,'run_in_background')||[true,false,'true','false'].includes(b.input.run_in_background))&&eq(call.wireToolInputs,{[b.id]:b.input}),'ordinary317 Agent');
 need((Object.hasOwn(b.input,'model')?meta.model===b.input.model&&meta.launchedWithDefaults!==true:!Object.hasOwn(meta,'model'))
  &&(!Object.hasOwn(b.input,'effort')||efforts.includes(b.input.effort)&&meta.effort===b.input.effort),'ordinary317 launch options');
 need(ancestors(call).has(human.uuid)&&Date.parse(watch.linked_at)<=Date.parse(human.timestamp),'ordinary317 owning human');
 need(ack.parentUuid===call.uuid&&ack.sourceToolAssistantUUID===call.uuid&&ack.promptId===invocation.promptId&&Date.parse(ack.timestamp)>=Date.parse(call.timestamp)
  &&closed(a,['isAsync','status','agentId','description','resolvedModel','prompt','outputFile','canReadOutputFile','canContinueAgent'])&&a.isAsync===true&&a.status==='async_launched'&&a.agentId===childId&&a.description===b.input.description&&a.prompt===b.input.prompt&&a.canReadOutputFile===true&&typeof a.canContinueAgent==='boolean'&&a.outputFile.endsWith('/'+watch.session_id+'/tasks/'+childId+'.output')
  &&ack.message.content.length===1&&ack.message.content[0].tool_use_id===parentToolUseId&&ack.message.content[0].is_error!==true,'ordinary317 own async acknowledgement');
 for(const n of [...notices,...transcriptNotices]){
  const selected=noticeSelection(n.message.content),ownerAck=ps.find(r=>r.toolUseResult?.agentId===selected.childId&&r.message?.content?.[0]?.tool_use_id===selected.parentToolUseId);
  const ownerHuman=humans.filter(h=>graph.get(h.uuid).i<graph.get(n.uuid).i).at(-1);
  need(ownerAck&&ownerHuman&&graph.get(ownerAck.uuid).i>graph.get(ownerHuman.uuid).i&&ancestors(n).has(ownerAck.uuid)&&ancestors(n).has(ownerHuman.uuid)&&queued.some(q=>q.content===n.message.content&&Date.parse(q.timestamp)<=Date.parse(n.timestamp)),'ordinary317 queued notice');
  taskNoticeUser(n,{...selected,outputFile:ownerAck.toolUseResult.outputFile});
 }
 for(const c of companions)need([...notices,...transcriptNotices,...peers].some(n=>n.parentUuid===c.uuid&&n.promptId===c.promptId&&Date.parse(n.timestamp)>=Date.parse(c.timestamp)),'ordinary317 companion selected notice');
 const ownPeers=peers.filter(p=>p.origin.from===childId);need(ownPeers.length<=1,'ordinary317 one own peer');
 const peer=ownPeers[0],handback=peer?cli317HandbackTerminal({ps,cs,peer,human,childId,parentToolUseId,builtinType:meta.agentType,ancestors,host:watch.host||''}):null;
 const ownNotices=currentNotices.filter(n=>noticeSelection(n.message.content).childId===childId);
 const noticeScope={...selection,outputFile:a.outputFile};
 const backgroundTail=validateOwnBackgroundTail(ps,cs,childContinuation,ownPeers,ownNotices,noticeScope,human,ancestors);
 for(const r of queuedAttachments){const a=r.attachment,selected=noticeSelection(a.prompt),ownerAck=ps.find(x=>x.toolUseResult?.agentId===selected.childId&&x.message?.content?.[0]?.tool_use_id===selected.parentToolUseId),ownerPeer=peers.find(p=>p.origin.from===selected.childId),value=taskNotice(a.prompt,{...selected,outputFile:ownerAck?.toolUseResult.outputFile});
  need(ownerAck&&ownerPeer&&a.commandMode==='task-notification'&&closed(a.origin,['kind','producer'])&&a.origin.kind==='task-notification'&&a.origin.producer==='session-task'&&uuid(a.source_uuid)&&uuid(a.delivery_id)&&token(a.runId)&&a.timestamp===r.timestamp
   &&eq(a.toolsUsedDelta,['SubagentHandback'])&&eq(a.usage,{totalTokens:value.tokens,toolUses:value.tools,durationMs:value.duration})&&queued.some(q=>q.content===a.prompt&&q.timestamp===a.timestamp)&&ancestors(r).has(ownerPeer.uuid),'ordinary317 queued handback notice');}
 const first=cs[0];need(first.type==='user'&&first.parentUuid===null&&first.promptId===invocation.promptId&&first.message.content===b.input.prompt&&Date.parse(first.timestamp)>=Date.parse(call.timestamp),'ordinary317 own initial directive');
 permissionSource(permissionResume,{parentText,childText,actualWatch,childId,parentToolUseId,human,cs,observedAt});
 wakeSource(wakeResume,{parentText,childText,actualWatch,childId,parentToolUseId,human,cs,childContinuation});
 require('./claude_child_native_metadata').sourceOrdinary317Facts(cs.map(record=>({record,receivedAt:observedAt})),{childId,parentSessionId:watch.session_id,parentToolUseId,host:watch.host||'',lastReadAt:observedAt},observedAt,meta.agentType,version);
 for(const notice of currentNotices.filter(n=>noticeSelection(n.message.content).childId===childId))if(continuationProof&&!companions.some(c=>c.uuid===notice.parentUuid)){const known=continuationProof.knownToolsBeforeNotice.get(notice.uuid);need(known&&cs.filter(r=>r.type==='assistant').flatMap(r=>Array.isArray(r.message?.content)?r.message.content:[]).filter(b=>b.type==='tool_use').every(b=>known.has(b.name)),'ordinary317 own no-new-tools callback');}
 for(const r of cs)if(r.uuid)node(r,{...scope,root:false,childId},observedAt,version,true);
 const carrier=cs.filter(r=>r.type==='assistant').at(-1);need(carrier&&typeof carrier.message.model==='string'&&/^claude-[A-Za-z0-9_.[\]-]{1,150}$/.test(carrier.message.model),'ordinary317 own carrier');
 const override=carrier.perTurnEffort,effort=override==null||typeof override==='boolean'?carrier.effort:override;need(effort==null||['low','medium','high','xhigh','max'].includes(effort),'ordinary317 own effort');
 const facts = Object.freeze({...profileFacts(version,'ordinary-builtin','local',[...ps,...cs]),session_id:watch.session_id,child_id:childId,parent_tool_use_id:parentToolUseId,query_uuid:human.uuid,native_prompt_id:human.promptId,model_uuid:carrier.uuid,model:carrier.message.model,effort:effort??null,cwd:carrier.cwd,model_stated_at:new Date(carrier.timestamp).toISOString(),model_observed_at:new Date(observedAt).toISOString(),cwd_stated_at:new Date(carrier.timestamp).toISOString(),cwd_observed_at:new Date(observedAt).toISOString(),round_at:Date.parse(human.timestamp),observed_at_ms:observedAt});
 // The latest executable phase, not the latest transcript row, can own
 // the terminal. A transcript-only notice maps to an existing phase.
 if (peer) {
  const segment = [...new Set(peerQueries.values())].at(-1);
  const latestNotice = ownNotices.at(-1);
  const ownNotice = latestNotice === segment;
  const settled = latestNotice && taskNoticeUser(latestNotice, noticeScope).resumed_own_background;
  // The child's proven settlement remains available to its own scalars even
  // if a different later phase owns the parent's terminal.
  const settledNotice = settled ? {notice_uuid:latestNotice.uuid,child_final_uuid:carrier.uuid} : null;
  let logical = null;
  // Returning from Handback cannot settle a child with its own running job.
  // That child needs its validated executable notice; a plain peer can own
  // the terminal directly only when there is no such job.
  const peerTerminal = segment === peer && !childContinuation.jobs.size;
  if (ownNotice || peerTerminal) {
   let final = null;
   if (settled || peerTerminal) {
    const execution = ps.filter(r => r.type === 'assistant' && peerQueries.get(r.uuid) === segment);
    const last = execution.at(-1);
    const finals = execution.filter(r => r.message?.stop_reason === 'end_turn');
    if (last && last === finals[0] && finals.length === 1
     && !last.message.content.some(block => ['tool_use', 'tool_result'].includes(block.type))) final = last;
   }
   if (ownNotice || final) {
    const point = (r,text=r.message.content) => {
     const parentQuery = r === human ? human : peerQueries.get(r.parentUuid);
     return Object.freeze({uuid:r.uuid,id:r.promptId,parentQueryUuid:parentQuery.uuid,at:Date.parse(r.timestamp),text});
    };
    const callback = point(peer,handback.frame), phase = segment === peer ? callback : point(segment);
    const hookScope = Object.freeze({sid:scope.sid,cwd:scope.cwd,root:true,host:scope.host,
     transcriptPath:watch.transcript_path,sourceEpoch:watch.source_epoch});
    logical = Object.freeze({scope:hookScope,human:point(human), callback, segment:phase,
     terminal:final ? Object.freeze({uuid:final.uuid,segment:phase,at:Date.parse(final.timestamp),
      text:final.message.content.filter(block=>block.type==='text').map(block=>block.text).join('\n')}) : null});
   }
  }
  const childHandback = !childContinuation.jobs.size ? Object.freeze({
   call_uuid:handback.call.uuid, tool_use_id:handback.toolUseId, result_uuid:handback.result.uuid, prompt_id:handback.result.promptId,
   query_uuid:peer.uuid, report:handback.report,
   own_root_queries:Object.freeze(Object.fromEntries([...new Set(peerQueries.values())].map(r=>[r.uuid,Date.parse(r.timestamp)]))),
  }) : null;
  if(logical||settledNotice||childHandback||includeParentEpisode)logicalContinuations.set(facts, {logical,settledNotice,childHandback,
    ...(includeParentEpisode?{parentEpisode:{queries:peerQueries,rows:ps}}:{})});
 } else if (backgroundTail) logicalContinuations.set(facts,{backgroundTail});
 return facts;
}
const SCALARS='claude-cli310-own-child-native-scalars-v1';
// Optional roles from the SAME fully qualified prefix. Keep facts() unchanged:
// historical metadata/directive components did not claim these numeric fields.
function nativeScalarProof(input){
 inert(input);const f=facts(input),cs=parse(input.childText),ps=parse(input.parentText),r=cs.find((r,i)=>i>(ordinary317Profile(f.profile)?0:2)&&r.uuid===f.model_uuid),out={};
 const settledNotice=logicalContinuations.get(f)?.settledNotice;
 // New fork cohorts expose the source-backed header/body only. Literal child
 // numeric/window profiles require their own producer/packet qualification.
 if(!ordinary317Profile(f.profile)&&!isForkCliProfile(f.profile))return {scalars:out};
 const timestamp=record=>new Date(Date.parse(record.timestamp)).toISOString(),provenance=(record,native_record)=>({source:SCALARS,native_record,native_record_uuid:record.uuid,child_thread_id:f.child_id,child_turn_id:cs[ordinary317Profile(f.profile)?0:2].uuid,stated_at:timestamp(record),observed_at:new Date(input.observedAt).toISOString()});
 if(r.message.usage!=null){const u=r.message.usage,keys=['input_tokens','cache_creation_input_tokens','cache_read_input_tokens'];need(u&&typeof u==='object'&&!Array.isArray(u)&&keys.every(k=>Number.isSafeInteger(u[k])&&u[k]>=0),'own usage counters');const used=keys.reduce((n,k)=>n+u[k],0);need(Number.isSafeInteger(used)&&used>0,'own input context');out.usage={context_used_tokens:used,source:SCALARS,stated_at:timestamp(r)};out.usage_provenance=provenance(r,'own-assistant-usage');}
 // A response is not a completed Agent invocation. The native notification
 // must name this declared child/tool and follow its latest own final response.
 if(r.message.stop_reason==='end_turn'){
  const text=r.message.content.filter(b=>b.type==='text').map(b=>b.text).join('\n'),ack=ps.find(x=>x.toolUseResult?.agentId===f.child_id),notices=ps.filter(x=>x.origin?.kind==='task-notification'&&typeof x.message?.content==='string'&&x.message.content.startsWith('<task-notification>\n<task-id>'+f.child_id+'</task-id>\n')&&Date.parse(x.timestamp)>=Date.parse(r.timestamp));
  const selected=notices.map(n=>({record:n,value:taskNoticeUser(n,{sid:f.session_id,childId:f.child_id,parentToolUseId:f.parent_tool_use_id,outputFile:ack.toolUseResult.outputFile})}));
  need(selected.length<=1,'ambiguous current completion notice');
  if(selected.length&&text){
   const {record,value}=selected[0];
   if(value.result===text){out.reported_turn_duration_ms=value.duration;out.reported_turn_duration_source='native-own-child-reported-turn-duration';out.reported_turn_duration_semantics='native-reported-turn-interval';out.reported_turn_duration_provenance={...provenance(record,'owned-task-notification'),child_final_uuid:r.uuid,parent_tool_use_id:f.parent_tool_use_id,interval:'Agent-invocation'};}
   else need(settledNotice?.notice_uuid===record.uuid&&settledNotice.child_final_uuid===r.uuid,'completion result/final disagreement');
  }
 }
 return {scalars:out,settledNotice};
}
function nativeScalars(input){return nativeScalarProof(input).scalars;}
module.exports={logicalContinuation,childHandbackTerminal,ordinaryParentEpisode,childBackgroundTail,logicalClockConsent,ownPhaseSubmit,logicalBoundaries,firstPhaseStop,factsNativeVersion,isForkCliProfile,rootCliVersion,ordinaryCliVersion,forkCliVersion,forkCliProfileVersion,permissionCliVersion,ordinaryCliProfileVersion,cli317HandbackTerminal,cli317Node:node,cli317Neutral,ownToolResultAliases,rootPromptRole,peerHandbackFrame,peerHandbackUser,ownPeerHandback,HANDBACK_REMINDER,ordinary317HandbackReminder,ORDINARY_BUILTINS,ordinaryBuiltinType,CONTRACT,COMPONENT,SCALARS,nativeScalars,nativeScalarProof,editedTextAttachment,sandboxInstructions,childDeferredToolsDelta,childSandboxedBashResult,childCoordinatorAttachment,childBackgroundContinuations,ordinaryPeerQueries,BACKGROUND_NOTICE_PREFIX,inert,need,fail,hash,closed,aliases,rootHookPhaseMatches,local,selected,ordinary317Profile,watchView,parse,facts,nativeQueueDelivery,taskNotice,taskNoticeHeader,taskNoticeSelection,taskNoticeUser,taskNoticeUserRole,taskNoticeCompanionText,queryWatch,RESUME,PERMISSION_RESUME,WAKE_RESUME};
