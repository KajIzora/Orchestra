'use strict';
// Source-bound metadata only. These private observations never admit a child or change lifecycle.
const crypto=require('node:crypto'),child=require('./claude_child_handback'),held=new WeakMap();
const digest=x=>crypto.createHash('sha256').update(JSON.stringify(x)).digest('hex'),token=x=>typeof x==='string'&&/^[A-Za-z0-9_.:-]{1,200}$/.test(x);
const nativeBuild=v=>typeof v==='string'&&v.length>0&&v.length<=200&&!/[\x00-\x20\x7f]/.test(v);
const sameBuild=(a,b)=>!nativeBuild(a)||!nativeBuild(b)||a===b;
const selected=t=>t?.watch_tracking||t?.cursor_tracking||t?.paused_watch_tracking||(t?.watch_finished?t.completed_watch_tracking:null)||(t?.completed_watch_tracking?.clear_cancelled?t.completed_watch_tracking:null);
function watchKey(w){return digest([w?.kind,w?.provider,w?.source,w?.host,w?.session_id,w?.transcript_path,w?.projects_root,w?.linked_at]);}
function peerFence(h,cutoff){return !!h?.cli310CompletedPeer&&h.cli310CompletedPeer.result_at_ms>=cutoff&&h.ring.subagentSnapshot(h.taskId).some(c=>c.id===h.childId&&c.state==='done')&&h.current()===true;}
function completedPeerFence(proof,entry,turn,cutoff){const h=held.get(proof);try{return !!h&&h.entry===entry&&h.turn===turn&&peerFence(h,cutoff);}catch{return false;}}
function cli317PeerPresentation(proof,scope){const h=held.get(proof);if(!current(h,scope)||!h.cli310CompletedPeer)return null;try{const role=require('./claude_cli310_fork_metadata').rootPromptRole(h.entry.turn_prompt,h.cli310Facts,Buffer.from(h.cli310Input.parent.bytes.base64,'base64').toString());return role.kind==='peer'?{peer_prompt_id:role.prompt_id,human_prompt_id:h.cli310Facts.native_prompt_id}:null;}catch{return null;}}
function current(h,{ring,task,watch,taskId,childId}){try{return h&&h.ring===ring&&h.task===task&&h.watch===watch&&h.taskId===String(taskId)&&h.childId===childId&&task?.id===taskId&&task.created_at===h.generation&&selected(task)===watch&&watchKey(watch)===h.watchKey&&ring.ensure(taskId)===h.entry&&h.entry.turn_id===h.turn&&ring.subagentSnapshot(taskId).some(c=>c.id===childId)&&(h.negativeOnly||h.excludedRound||h.round.at-h.clockOffset>(ring.claudeChildNativePriorDone?.(taskId,childId,watch)??-Infinity)||peerFence(h,ring.claudeChildNativePriorDone?.(taskId,childId,watch)??Infinity))&&h.current()===true;}catch{return false;}}
function bind(scope,round,level,extra={}){
 const {ring,task,watch,taskId,childId,prefixSha256,clockOffset}=scope,entry=ring.ensure(taskId);
 const h={ring,task,watch,taskId:String(taskId),childId,generation:task.created_at,entry,turn:entry.turn_id,watchKey:watchKey(watch),round,clockOffset,prefixSha256,current:scope.current,level,...extra};
 if(!current(h,{ring,task,watch,taskId,childId}))return null;const proof=Object.freeze({});held.set(proof,h);return proof;
}
// A selected CLI302 physical JSON read cannot contain active JavaScript values.
// Bound this check before the handback grammar reads any nested source fields.
function cli302Data(value){
 let count=0;const seen=new Set(),types=require('node:util').types;
 const visit=(v,depth=0)=>{
  if(++count>200000||depth>40)return false;
  if(v===null||typeof v==='boolean')return true;
  if(typeof v==='string')return v.length<=1048576;
  if(typeof v==='number')return Number.isFinite(v);
  if(!v||typeof v!=='object'||types.isProxy(v)||seen.has(v)||![Object.prototype,null,Array.prototype].includes(Object.getPrototypeOf(v)))return false;
  if(Array.isArray(v)&&(v.length>10000||Object.keys(v).length!==v.length))return false;
  seen.add(v);for(const k of Reflect.ownKeys(v)){const d=Object.getOwnPropertyDescriptor(v,k);if(typeof k!=='string'||!Object.hasOwn(d,'value')||!d.enumerable&&!(Array.isArray(v)&&k==='length')||!visit(d.value,depth+1))return false;}seen.delete(v);return true;
 };
 return visit(value);
}
// Installed317 response union (J0/mA), used ONLY for opaque request-replay
// diagnostics. lRt strips cache_control before the native blob writer copies it.
// None of these block bodies supplies model, effort, location, tools or usage.
const CLI317_OPAQUE_RESPONSE_TAGS=new Set(['server_tool_use','web_search_tool_result','web_fetch_tool_result','advisor_tool_result','code_execution_tool_result','bash_code_execution_tool_result','text_editor_code_execution_tool_result','tool_search_tool_result','mcp_tool_use','mcp_tool_result','container_upload','compaction','fallback']);
function cli317AssistantDiagnosticBlock(b){
 if(!b||typeof b!=='object'||Array.isArray(b))return false;
 const keys=(required,optional=[])=>required.every(k=>Object.hasOwn(b,k))&&Object.keys(b).every(k=>required.includes(k)||optional.includes(k));
 if(b.type==='text')return keys(['type','text'],['citations'])&&typeof b.text==='string'&&(!Object.hasOwn(b,'citations')||b.citations===null||Array.isArray(b.citations));
 if(b.type==='tool_use')return keys(['type','id','name','input'],['caller'])&&typeof b.id==='string'&&typeof b.name==='string'&&b.input&&typeof b.input==='object'&&!Array.isArray(b.input);
 if(b.type==='thinking')return keys(['type','thinking','signature'])&&typeof b.thinking==='string'&&typeof b.signature==='string';
 if(b.type==='redacted_thinking')return keys(['type','data'])&&typeof b.data==='string';
 return CLI317_OPAQUE_RESPONSE_TAGS.has(b.type);
}
// Native request replay also records USER tool-result bodies. They are opaque
// input diagnostics (including failed results), not execution/result authority.
function cli317InputDiagnosticBlock(b){
 if(!b||typeof b!=='object'||Array.isArray(b))return false;
 if(['text','tool_addition'].includes(b.type))return true;
 return b.type==='tool_result'&&['type','tool_use_id','content'].every(k=>Object.hasOwn(b,k))
  &&Object.keys(b).every(k=>['type','tool_use_id','content','is_error'].includes(k))&&typeof b.tool_use_id==='string'
  &&(typeof b.content==='string'||Array.isArray(b.content))&&(!Object.hasOwn(b,'is_error')||typeof b.is_error==='boolean');
}
// Metadata-only grammar for measured ordinary Plugin302 and local CLI317 children.
// It neither supplies a Handback completion nor admits a child to the ring.
function plugin302Metadata(entries,context,acquiredAt,cli317=false,builtinType='general-purpose'){
 const entrypoint=cli317?'cli':'claude-vscode';
 const {types,isDeepStrictEqual:eq}=require('node:util'),need=v=>{if(!v)throw Error('plugin302_child_metadata');},
  closed=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&eq(Object.keys(v).filter(k=>k!=='version'||!keys.includes('version')).sort(),keys.filter(k=>k!=='version').sort()),
  hash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v),uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(v);
 let nodes=0;function inert(v,depth=0,seen=new Set()){
  need(++nodes<=200000&&depth<=40);if(v==null||typeof v==='boolean')return;if(typeof v==='string'){need(v.length<=1048576);return;}if(typeof v==='number'){need(Number.isFinite(v));return;}
  need(typeof v==='object'&&!types.isProxy(v)&&!seen.has(v)&&[Object.prototype,null,Array.prototype].includes(Object.getPrototypeOf(v)));
  if(Array.isArray(v))need(v.length<=10000&&Object.keys(v).length===v.length);seen.add(v);for(const k of Reflect.ownKeys(v)){const d=Object.getOwnPropertyDescriptor(v,k);need(typeof k==='string'&&Object.hasOwn(d,'value')&&(d.enumerable||Array.isArray(v)&&k==='length'));inert(d.value,depth+1,seen);}seen.delete(v);
 }
 inert(entries);const version=entries.map(e=>e.record?.version).find(nativeBuild)??null;if(cli317)need(require('./claude_cli310_fork_metadata').ordinaryBuiltinType(builtinType));const first=entries[0]?.record;
 need(first?.type==='user'&&first.message?.role==='user'&&!Array.isArray(first.message.content)&&typeof first.message.content==='string'&&first.message.content.trim()
  &&first.isMeta!==true&&first.isCompactSummary!==true&&!Object.hasOwn(first,'origin')&&sameBuild(first.version,version)&&first.entrypoint===entrypoint&&uuid(first.uuid)&&uuid(first.promptId)&&first.parentUuid===null&&child.ownEnvelope(first,context)&&child.cwdFromRecord(first,context));
 const query=first.promptId,cwd=first.cwd,diagnostics=new Set(),handbacks=new Set(),graph=new Map(),calls=new Map(),results=new Set();
 const continuation=cli317?require('./claude_cli310_fork_metadata').childBackgroundContinuations(entries.map(e=>e.record),{
  sid:context.parentSessionId,childId:context.childId,cwd,allowPlainReturn:context.host==='',
 }):null;
 const pluginWake = !cli317 && require('./claude_child_background_attachment').pluginShellWake(entries,context);
 const pluginCallback = pluginWake && entries.map(entry=>entry.record).findLast(record=>
  record.type==='user' && !record.message?.content?.some?.(block=>block.type==='tool_result'));
 const callbackNodes = new Set();
 let phasePrompt=query;
 const attachmentKeys={hook_non_blocking_error:[['type','hookName','toolUseID','hookEvent','stderr','stdout','exitCode']],session_context:[['type','context']],deferred_tools_delta:[['type','addedNames','addedLines','removedNames','wireHiddenNames','readdedNames','surfacedNames','surfacedDefinitions'],['type','addedNames','addedLines','removedNames','wireHiddenNames','readdedNames','pendingMcpServers','needsAuthMcpServers','failedMcpServers']],environment:[['type','snapshot']],model:[['type','identity','text']],skill_listing:[['type','content','skillCount','isInitial','names'],['type','content','skillCount','isInitial','names','digests']],date:[['type','date']],credential_org:[['type','organizationUuid']],remote_session_change:[['type','url','commit','pr','sendUserFileHint','managedCommit','managedPr']],prompt_snapshot:[['type','systemPrompt','reminderFold','echoWireToolInputs','contextRendering'],['type','systemPrompt','tools','cliPrefix','reminderFold','systemTurns','toolChangeHeader','inlineTools','keptReminders','echoWireToolInputs','contextRendering']],agent_listing_delta:[['type','addedTypes','addedLines','builtInTypes','removedTypes','isInitial','showConcurrencyNote'],['type','addedTypes','addedLines','builtInTypes','builtInPluginTypes','removedTypes','isInitial','showConcurrencyNote']],mcp_instructions_delta:[['type','addedNames','addedBlocks','removedNames']],total_tokens_reminder:[['type','text']]};
 const cliGrammar=cli317?require('./claude_cli310_fork_metadata'):null;
 if(cli317){
  attachmentKeys.skill_listing=[['type','content','skillCount','isInitial','names','digests']];
  // Measured CLI 2.1.319/2.1.325 children also write the MCP-pending delta that
  // the CLI node grammar already admits; its server names are never facts.
  attachmentKeys.deferred_tools_delta=[['type','addedNames','addedLines','removedNames','wireHiddenNames','readdedNames','surfacedNames','surfacedDefinitions'],['type','addedNames','addedLines','removedNames','wireHiddenNames','readdedNames','pendingMcpServers','failedMcpServers']];
  attachmentKeys.agent_listing_delta=[['type','addedTypes','addedLines','builtInTypes','builtInPluginTypes','removedTypes','isInitial','showConcurrencyNote']];
  attachmentKeys.deferred_tools_record=[['type','entries','toolInputCopies']];
 }
 const normalized=k=>k.replace(/[_-]/g,'').toLowerCase();
 const queryAliases=new Set(['queryid','queryuuid','nativequeryid','nativequeryuuid','nativeturnid','currentqueryid','parentqueryid','usermessageuuid']),
  queryLists=new Set(['queryids','nativequeryids','usermessageuuids']);
 const queryHeaders=(o,handback=false)=>{for(const[k,v]of Object.entries(o||{})){const key=normalized(k);
  if(queryAliases.has(key))need(v===query);if(queryLists.has(key))need(eq(v,[query]));
  // Only the exact typed Handback result's native promptId is a separate namespace.
  if(key==='promptid')need(v===phasePrompt||handback&&k==='promptId');
 }};
 const noFailure=(o,root=false,ownToolError=false)=>{if(!o||typeof o!=='object')return;for(const[k,v]of Object.entries(o)){const key=normalized(k);
  if(ownToolError&&k==='is_error'&&v===true)continue;
  if(['error','iserror','interrupted','isinterrupted','cancelled','iscancelled','canceled','iscanceled'].includes(key))need(v===false);
  if(['parenttaskid','parentagentid'].includes(key))need(v==null);
  if(['source','executionsource','originsource'].includes(key))need(v===(context.host?'ssh':'local'));
  if(['executionmode','executionkind','executionroute'].includes(key))need(v===(context.host?'ssh':'local'));
  if(['host','remotehost','hostname','remotehostid','sourcehost','sourcehostid','originhost','originhostid','executionhost','executionhostid'].includes(key))need(v===(context.host||''));
 }if(!root)queryHeaders(o);};
 for(const e of entries){const r=e.record,observed=e.receivedAt??acquiredAt;
  if(!cli317 && r.type==='user' && r.origin?.kind==='task-notification')need(r===pluginCallback);
  if(pluginCallback && (r===pluginCallback || callbackNodes.has(r.parentUuid)))callbackNodes.add(r.uuid);
  phasePrompt=continuation?.promptByNode.get(r.uuid)||(callbackNodes.has(r.uuid)?pluginWake.query:query);need(Number.isSafeInteger(observed)&&observed<=acquiredAt&&r&&r.sessionId===context.parentSessionId&&r.agentId===context.childId);noFailure(r,true);
  const handbackResult=r.type==='user'&&r.toolEndsTurn===true&&Array.isArray(r.message?.content)&&r.message.content.length===1&&calls.has(r.message.content[0]?.tool_use_id);
  if(cli317&&Object.hasOwn(r,'toolEndsTurn'))need(handbackResult);
  if(cli317)require('./claude_cli310_fork_metadata').aliases(r,{sid:context.parentSessionId,childId:context.childId,cwd,host:context.host||'',query,prompt:handbackResult?r.promptId:phasePrompt,parentToolUseId:context.parentToolUseId});
  if(['api-request-shape','api-request-blob','api-request'].includes(r.type)){
   const shape=r.type==='api-request-shape';
   if(r.type==='api-request'){
    const keys=['type','sessionId','agentId','id','timestamp','version','querySource','shapeHash','params','keep','tail','cacheControl','requestDigest'];
    need(closed(r,[...keys,...(Object.hasOwn(r,'base')?['base']:[])])&&uuid(r.id)&&(!Object.hasOwn(r,'base')||uuid(r.base))&&sameBuild(r.version,version)&&r.querySource===(cli317?'agent:builtin:'+builtinType:'agent:builtin:general-purpose')&&hash(r.shapeHash)&&hash(r.requestDigest)&&Number.isSafeInteger(r.keep)&&r.keep>=0&&Array.isArray(r.tail)&&r.tail.length<=1000&&r.tail.every(hash)&&Array.isArray(r.cacheControl)&&r.params&&Object.getPrototypeOf(r.params)===Object.prototype);
   }else{
    need(closed(r,shape?['type','sessionId','agentId','shapeHash','timestamp','version','shape']:['type','sessionId','agentId','hash','message'])&&hash(r[shape?'shapeHash':'hash']));
    if(shape)need(sameBuild(r.version,version)&&closed(r.shape,['system','tools'])&&Array.isArray(r.shape.system)&&Array.isArray(r.shape.tools));
    else need(r.message&&(cli317?['user','system','assistant']:['user','system']).includes(r.message.role)&&Object.keys(r.message).every(k=>['role','content','output_config'].includes(k))&&Array.isArray(r.message.content)&&r.message.content.length<=1000&&r.message.content.every(b=>cli317?(r.message.role==='assistant'?cli317AssistantDiagnosticBlock(b):cli317InputDiagnosticBlock(b)):b&&['text','tool_addition'].includes(b.type)));
   }
   if(r.type!=='api-request-blob')need(Number.isSafeInteger(Date.parse(r.timestamp))&&Date.parse(r.timestamp)>=Date.parse(first.timestamp)&&Date.parse(r.timestamp)<=observed);
   need(Buffer.byteLength(JSON.stringify(r))<=1048576);diagnostics.add(r);continue;
  }
  need(child.ownEnvelope(r,context)&&sameBuild(r.version,version)&&r.entrypoint===entrypoint&&r.cwd===cwd&&uuid(r.uuid)&&!graph.has(r.uuid));graph.set(r.uuid,r);
  const prior=graph.get(r.parentUuid),ownToolResults=cli317&&r.type==='user'&&r!==first&&r.isMeta!==true
   &&r.origin==null&&r.turnOrigin==null&&r.toolEndsTurn!==true&&r.promptId===query&&r.sourceToolAssistantUUID===r.parentUuid
   &&prior?.type==='assistant'&&Array.isArray(r.message?.content)&&r.message.content.length>0
   &&r.message.content.every(b=>b.type==='tool_result'&&prior.message.content.some(call=>call.type==='tool_use'&&call.name!=='SubagentHandback'&&call.id===b.tool_use_id));
  need(['user','assistant','attachment'].includes(r.type));if(r.type==='attachment'){
   const attachment=r.attachment;
   const shapeMatches=cliGrammar&&attachment?.type==='queued_command'?cliGrammar.childCoordinatorAttachment(r)
    :cliGrammar&&attachment?.type==='edited_text_file'?cliGrammar.editedTextAttachment(attachment)
    :cliGrammar&&attachment?.type==='sandbox_instructions'?cliGrammar.sandboxInstructions(attachment)
    :cliGrammar?.childDeferredToolsDelta(attachment)||attachmentKeys[attachment?.type]?.some(keys=>closed(attachment,keys));
   need(Object.keys(r).every(k=>['parentUuid','isSidechain','agentId','attachment','type','uuid','timestamp','rendered','renderedRole','renderedBesideToolResult','userType','entrypoint','cwd','sessionId','version','gitBranch'].includes(k))&&shapeMatches&&(!Object.hasOwn(r,'renderedRole')||['system','user'].includes(r.renderedRole))&&(!Object.hasOwn(r,'rendered')||Array.isArray(r.rendered))&&(!Object.hasOwn(r,'renderedBesideToolResult')||r.attachment.type==='remote_session_change'&&r.renderedBesideToolResult===true));
  }else{need(r.message?.role===r.type);if(r.type==='user'&&r!==first&&!r.message.content?.some?.(b=>b?.type==='tool_result'))need(r.isMeta===true&&r.promptId===phasePrompt);noFailure(r.message);for(const b of Array.isArray(r.message.content)?r.message.content:[])noFailure(b,false,ownToolResults);}
  const blocks=Array.isArray(r.message?.content)?r.message.content:[];
  if(cli317){
   if(Object.hasOwn(r,'sandboxViolations'))need(cliGrammar.childSandboxedBashResult(r,prior));
   const scope={sid:context.parentSessionId,childId:context.childId,cwd,host:context.host||'',query,prompt:phasePrompt,parentToolUseId:context.parentToolUseId};
   require('./claude_cli310_fork_metadata').aliases(r.message,scope);
   for(const block of blocks)require('./claude_cli310_fork_metadata').ownToolResultAliases(block,scope,ownToolResults);
   // CLI317 now emits the same typed handback call/result as the SDK profile.
   // Its distinct callback prompt is checked by the call/result closure below.
   if(r.type==='user'&&r!==first&&r.isMeta!==true){const parent=graph.get(r.parentUuid);
    need(r.origin==null&&r.turnOrigin==null&&blocks.length>0&&r.sourceToolAssistantUUID===r.parentUuid
     &&parent?.type==='assistant'&&blocks.every(b=>b.type==='tool_result'&&(b.is_error!==true||ownToolResults)
      &&parent.message.content.some(call=>call.type==='tool_use'&&call.id===b.tool_use_id)));
   }
   if(r.type==='user'&&r.isMeta===true&&!continuation.notices.has(r.uuid)){
    need(closed(r,['parentUuid','isSidechain','promptId','agentId','type','message','isMeta','uuid','timestamp','userType','entrypoint','cwd','sessionId','version','gitBranch'])&&closed(r.message,['role','content'])
     &&require('./claude_cli310_fork_metadata').ordinary317HandbackReminder(r.message.content)&&r.promptId===query&&r.origin==null&&r.turnOrigin==null);
   }
  }
  for(const b of blocks)if(b.type==='tool_use'&&b.name==='SubagentHandback'){
   need(r.type==='assistant'&&token(b.id)&&!calls.has(b.id)&&closed(b,['type','id','name','input','caller'])&&eq(b.caller,{type:'direct'})&&closed(b.input,['message'])&&typeof b.input.message==='string'&&b.input.message.trim()&&Buffer.byteLength(b.input.message)<=32768&&eq(r.wireToolInputs,{[b.id]:b.input}));calls.set(b.id,r);
  }
  if(r.type==='user'&&blocks.some(b=>b.type==='tool_result')&&(r.promptId!==query||blocks.some(b=>calls.has(b.tool_use_id)))){
   const b=blocks[0],call=calls.get(b?.tool_use_id);need(blocks.length===1&&call&&!results.has(b.tool_use_id)&&Object.keys(b).every(k=>['type','tool_use_id','content','is_error'].includes(k))&&child.successfulResult(b)&&r.toolEndsTurn===true&&r.parentUuid===call.uuid&&r.sourceToolAssistantUUID===call.uuid&&uuid(r.promptId)&&!Object.hasOwn(r,'prompt_id')&&Date.parse(r.timestamp)>=Date.parse(call.timestamp));results.add(b.tool_use_id);handbacks.add(r.uuid);
  }
  queryHeaders(r,handbacks.has(r.uuid));
 }
 // CLI317 stamps neutral attachments independently of streamed execution rows
 // (actual child03: deferred_tools_record is +1ms after its child assistant).
 // Preserve original clocks and file ancestry; only execution ancestors constrain
 // execution time. An attachment never supplies query or timing authority.
 if(cli317){
  const positions=new Map([...graph.keys()].map((id,i)=>[id,i])),firstAt=Date.parse(first.timestamp);
  need(Number.isSafeInteger(firstAt)&&firstAt<=acquiredAt);
  for(const r of graph.values()){
   const at=Date.parse(r.timestamp);need(Number.isSafeInteger(at)&&at>=firstAt&&at<=acquiredAt);
   const seen=new Set();let current=r,executionAt=r.type==='attachment'?Infinity:at;
   while(current!==first){need(!seen.has(current.uuid));seen.add(current.uuid);const parent=graph.get(current.parentUuid);
    need(parent&&positions.get(parent.uuid)<positions.get(current.uuid));
    if(parent.type!=='attachment'){const prior=Date.parse(parent.timestamp);need(Number.isSafeInteger(prior)&&prior<=executionAt);executionAt=prior;}
    current=parent;
   }
  }
 }else{
  for(const r of graph.values())if(r!==first){
   const seen=new Set();let current=r,upper=acquiredAt;
   while(current!==first){
    need(!seen.has(current.uuid));seen.add(current.uuid);
    const parent=graph.get(current.parentUuid),at=Date.parse(current.timestamp),parentAt=Date.parse(parent?.timestamp);
    // Native hook errors can be stamped before their tool-result parent.
    // Their file ancestry stays exact and execution consumers bound that parent.
    const hookError=current.type==='attachment'&&current.attachment?.type==='hook_non_blocking_error';
    need(parent&&(parentAt<=at||hookError&&parentAt<=upper));
    upper=hookError?Math.max(at,parentAt):at;current=parent;
   }
  }
 }
 return {diagnostics,handbacks};
}

function fork302Metadata(entries,context,acquiredAt,parent){
 const eq=require('node:util').isDeepStrictEqual,need=v=>{if(!v)throw Error('fork302_metadata');},keys=(v,ks)=>v&&typeof v==='object'&&!Array.isArray(v)&&eq(Object.keys(v).filter(k=>k!=='version'||!ks.includes('version')).sort(),ks.filter(k=>k!=='version').sort());
 let count=0;const inert=(v,depth=0,seen=new Set())=>{need(++count<200000&&depth<40);if(v==null||typeof v==='boolean'||typeof v==='string')return;if(typeof v==='number'){need(Number.isFinite(v));return;}need(typeof v==='object'&&!require('node:util').types.isProxy(v)&&!seen.has(v)&&[Object.prototype,null,Array.prototype].includes(Object.getPrototypeOf(v)));seen.add(v);for(const k of Reflect.ownKeys(v)){const d=Object.getOwnPropertyDescriptor(v,k);need(typeof k==='string'&&Object.hasOwn(d,'value')&&(d.enumerable||Array.isArray(v)&&k==='length'));inert(d.value,depth+1,seen);}seen.delete(v);};inert(entries);inert(parent);
 const rows=entries.map(e=>e.record),ref=rows[0],meta=parent.meta,ps=parent.rows;
 need(keys(ref,['type','agentId','parentSessionId','parentLastUuid','contextLength'])&&ref.type==='fork-context-ref'&&ref.agentId===context.childId&&ref.parentSessionId===context.parentSessionId&&Number.isSafeInteger(ref.contextLength)&&ref.contextLength>0);
 need(keys(meta,['agentType','isFork','description','toolUseId','spawnDepth','requestShape','requestNonInteractive','model',...(Object.hasOwn(meta,'finished')?['finished']:[])])&&(!Object.hasOwn(meta,'finished')||typeof meta.finished==='boolean')&&meta.toolUseId===context.parentToolUseId&&meta.agentType==='fork'&&meta.isFork===true&&meta.spawnDepth===1&&meta.requestShape==='background'&&meta.requestNonInteractive===true&&meta.model==='inherit'&&token(meta.toolUseId));
 const safe=(o,root=false)=>{for(const[k,v]of Object.entries(o||{})){const n=k.replace(/[_-]/g,'').toLowerCase();
  if(['error','iserror','interrupted','isinterrupted','cancelled','iscancelled','canceled','iscanceled','isapierrormessage'].includes(n))need(v===false||v==null);
  if(['source','executionsource','originsource','executionmode','executionkind','executionroute'].includes(n))need(v==='local');
  if(['host','remotehost','hostname','remotehostid','sourcehost','sourcehostid','originhost','originhostid','executionhost','executionhostid'].includes(n))need(v==null||v==='');
  if(root&&['sessionid','sessionuuid','nativesessionid','nativesessionuuid','threadid','threaduuid','conversationid','conversationuuid'].includes(n))need(v===context.parentSessionId);
  if(['parenttaskid','parentagentid'].includes(n)||root&&['agentid','agentuuid','nativeagentid','nativeagentuuid','subagentid','subagentuuid','childid','childagentid','parenttooluseid','parenttoolcallid','parentconversationid','parentthreadid','parentsessionid'].includes(n))need(v==null||v==='');
 }};
 const goodResult=b=>b?.type==='tool_result'&&(!Object.hasOwn(b,'is_error')||b.is_error===false)&&Object.keys(b).every(k=>['type','tool_use_id','content','is_error'].includes(k))&&(typeof b.content==='string'||Array.isArray(b.content)&&b.content.every(z=>keys(z,['type','text'])&&z.type==='text'&&typeof z.text==='string'));
 const inherited=rows[1],user=rows[2],version=rows.map(r=>r?.version).find(nativeBuild)??null,blocks=r=>Array.isArray(r?.message?.content)?r.message.content:[],pcalls=[];
 need(inherited?.type==='assistant'&&inherited.parentUuid===null&&blocks(inherited).length===1);const call=blocks(inherited)[0];
 need(keys(call,['type','id','name','input','caller'])&&call.type==='tool_use'&&call.name==='Agent'&&call.id===meta.toolUseId&&eq(call.caller,{type:'direct'})&&keys(call.input,['description','prompt','subagent_type'])&&call.input.subagent_type==='fork'&&call.input.description===meta.description&&typeof call.input.prompt==='string'&&call.input.prompt.trim()&&eq(inherited.wireToolInputs,{[call.id]:call.input}));
 const neutral=r=>{
  const hash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v),clock=v=>Number.isSafeInteger(Date.parse(v))&&Date.parse(v)>0&&Date.parse(v)<=parent.at;
  if(r.type==='queue-operation')return keys(r,['type','operation','timestamp','sessionId',...(Object.hasOwn(r,'content')?['content']:[])])&&['enqueue','dequeue'].includes(r.operation)&&clock(r.timestamp)&&(!Object.hasOwn(r,'content')||typeof r.content==='string');
  if(r.type==='file-history-snapshot')return keys(r,['type','messageId','snapshot','isSnapshotUpdate'])&&typeof r.messageId==='string'&&r.isSnapshotUpdate===false&&keys(r.snapshot,['messageId','trackedFileBackups','timestamp'])&&r.snapshot.messageId===r.messageId&&clock(r.snapshot.timestamp)&&r.snapshot.trackedFileBackups&&typeof r.snapshot.trackedFileBackups==='object';
  if(r.type==='atis-latch')return keys(r,['type','atis','sessionId'])&&typeof r.atis==='string';
  if(r.type==='last-prompt')return keys(r,['type','lastPrompt','leafUuid','sessionId'])&&typeof r.lastPrompt==='string'&&typeof r.leafUuid==='string';
  if(r.type==='ai-title')return keys(r,['type','aiTitle','sessionId'])&&typeof r.aiTitle==='string';
  if(r.type==='api-request-blob')return keys(r,['type','sessionId','hash','message'])&&hash(r.hash)&&r.message&&['user','system'].includes(r.message.role)&&Object.keys(r.message).every(k=>['role','content','output_config'].includes(k))&&Array.isArray(r.message.content)&&r.message.content.every(b=>b&&['text','tool_addition'].includes(b.type));
  if(r.type==='api-request-shape')return keys(r,['type','sessionId','shapeHash','timestamp','version','shape'])&&sameBuild(r.version,version)&&clock(r.timestamp)&&hash(r.shapeHash)&&keys(r.shape,['system','tools'])&&Array.isArray(r.shape.system)&&Array.isArray(r.shape.tools);
  if(r.type==='api-request')return keys(r,['type','sessionId','id','timestamp','version','querySource','shapeHash','params','keep','tail','cacheControl','requestDigest',...(Object.hasOwn(r,'base')?['base']:[])])&&sameBuild(r.version,version)&&clock(r.timestamp)&&r.querySource==='sdk'&&token(r.id)&&hash(r.shapeHash)&&hash(r.requestDigest)&&Number.isSafeInteger(r.keep)&&r.keep>=0&&Array.isArray(r.tail)&&r.tail.every(hash)&&Array.isArray(r.cacheControl)&&r.params&&typeof r.params==='object';
  return false;
 };
 const attachments={environment:[['type','snapshot']],model:[['type','identity','text']],deferred_tools_delta:[['type','addedNames','addedLines','removedNames','wireHiddenNames','readdedNames','pendingMcpServers','needsAuthMcpServers','failedMcpServers','surfacedNames','surfacedDefinitions']],agent_listing_delta:[['type','addedTypes','addedLines','builtInTypes','removedTypes','isInitial','showConcurrencyNote']],mcp_instructions_delta:[['type','addedNames','addedBlocks','removedNames']],skill_listing:[['type','content','skillCount','isInitial','names']],total_tokens_reminder:[['type','text']],session_context:[['type','context']],date:[['type','date']],credential_org:[['type','organizationUuid']],remote_session_change:[['type','url','commit','pr','sendUserFileHint','managedCommit','managedPr']],prompt_snapshot:[['type','systemPrompt','reminderFold','echoWireToolInputs','contextRendering'],['type','systemPrompt','tools','cliPrefix','reminderFold','systemTurns','toolChangeHeader','inlineTools','keptReminders','echoWireToolInputs','contextRendering']]};
 const typed=r=>['user','assistant'].includes(r.type)?r.message?.role===r.type:r.type==='system'?r.subtype==='stop_hook_summary':r.type==='attachment'&&attachments[r.attachment?.type]?.some(k=>keys(r.attachment,k));
 const graph=new Map();for(const[i,r]of ps.entries()){if(!r||typeof r!=='object')throw Error('parent_record');if(r.uuid){need(typed(r)&&!graph.has(r.uuid)&&r.sessionId===context.parentSessionId&&sameBuild(r.version,version)&&r.entrypoint==='claude-vscode'&&r.isSidechain===false&&r.cwd===inherited.cwd&&['agentId','agent_id','subagent_id','subagentId','parent_tool_use_id','parentToolUseId'].every(k=>r[k]==null||r[k]==='')&&['session_id','sessionID'].every(k=>!Object.hasOwn(r,k)||r[k]===context.parentSessionId)&&Number.isSafeInteger(Date.parse(r.timestamp))&&Date.parse(r.timestamp)>0&&Date.parse(r.timestamp)<=parent.at);safe(r,true);safe(r.message,true);for(const b of blocks(r))safe(b,true);graph.set(r.uuid,{r,i});}else{if(Object.hasOwn(r,'sessionId'))need(r.sessionId===context.parentSessionId);need(neutral(r));}for(const b of blocks(r))if(b.type==='tool_use'&&b.id===call.id)pcalls.push({r,b,i});}
 need(pcalls.length===1&&eq(pcalls[0].b,call)&&eq(pcalls[0].r.wireToolInputs,{[call.id]:call.input})&&pcalls[0].r.timestamp===inherited.timestamp);
 const referenced=graph.get(ref.parentLastUuid);need(referenced&&referenced.i+1===ref.contextLength&&referenced.i<pcalls[0].i);
 const walk=r=>{const seen=new Set();while(r.parentUuid!=null){need(!seen.has(r.uuid));seen.add(r.uuid);const p=graph.get(r.parentUuid);need(p&&p.i<graph.get(r.uuid).i&&Date.parse(p.r.timestamp)<=Date.parse(inherited.timestamp));r=p.r;}return r;};
 const human=walk(referenced.r);need(walk(pcalls[0].r)===human&&human.type==='user'&&human.message?.role==='user'&&human.isMeta!==true&&human.isCompactSummary!==true&&keys(human.origin,['kind'])&&human.origin.kind==='human'&&typeof human.promptId==='string'&&human.promptId&&blocks(human).every(b=>b.type==='text')||false);
 const query=human.promptId;need(user?.type==='user'&&user.message?.role==='user'&&user.parentUuid===inherited.uuid&&user.promptId===query&&blocks(user).length===2&&blocks(user)[0].type==='tool_result'&&blocks(user)[0].tool_use_id===call.id&&goodResult(blocks(user)[0])&&blocks(user)[1].type==='text'&&typeof blocks(user)[1].text==='string'&&blocks(user)[1].text.endsWith('Your directive: '+call.input.prompt));
 const results=ps.filter(r=>r.type==='user'&&r.parentUuid===pcalls[0].r.uuid&&r.sourceToolAssistantUUID===pcalls[0].r.uuid&&blocks(r).length===1&&blocks(r)[0].type==='tool_result'&&blocks(r)[0].tool_use_id===call.id);need(results.length===1);const result=results[0],a=result.toolUseResult;need(goodResult(blocks(result)[0])&&keys(a,['isAsync','status','agentId','description','resolvedModel','prompt','outputFile','canReadOutputFile','canContinueAgent'])&&typeof a.resolvedModel==='string'&&a.isAsync===true&&a.status==='async_launched'&&a.agentId===context.childId&&a.description===call.input.description&&a.prompt===call.input.prompt&&a.canReadOutputFile===true&&a.canContinueAgent===true&&typeof a.outputFile==='string'&&a.outputFile.endsWith('/'+context.parentSessionId+'/tasks/'+context.childId+'.output')&&Date.parse(result.timestamp)>=Date.parse(user.timestamp));safe(a);
 need(!ps.slice(pcalls[0].i+1).some(r=>r.type==='user'&&r.isMeta!==true&&r.isCompactSummary!==true&&!blocks(r).some(b=>b.type==='tool_result')&&!(keys(r.origin,['kind','producer','runId'])&&r.origin.kind==='task-notification'&&r.origin.producer==='session-task'&&typeof r.origin.runId==='string'&&r.promptSource==='system'&&r.turnOrigin==='task_notification')));
 const aliases=o=>{for(const[k,v]of Object.entries(o||{})){const n=k.replace(/[_-]/g,'').toLowerCase();if(['promptid','queryid','queryuuid','nativequeryid','nativequeryuuid','nativeturnid','currentqueryid','parentqueryid','usermessageuuid'].includes(n))need(v===query);if(['queryids','nativequeryids','usermessageuuids'].includes(n))need(eq(v,[query]));}};
 for(const r of ps.slice(0,ps.indexOf(result)+1)){aliases(r);aliases(r.message);for(const b of blocks(r))aliases(b);}
 let previous=null,last=-Infinity,model=null;const seen=new Set();for(let i=1;i<rows.length;i++){const r=rows[i],clock=Date.parse(r?.timestamp),observed=entries[i].receivedAt??acquiredAt;need(r&&child.ownEnvelope(r,context)&&['assistant','user','attachment'].includes(r.type)&&r.sessionId===context.parentSessionId&&r.agentId===context.childId&&sameBuild(r.version,version)&&r.entrypoint==='claude-vscode'&&r.userType==='external'&&r.isSidechain===true&&r.cwd===inherited.cwd&&token(r.uuid)&&!seen.has(r.uuid)&&r.parentUuid===previous&&Number.isSafeInteger(clock)&&clock>0&&clock>=last&&clock<=observed&&observed<=acquiredAt);seen.add(r.uuid);previous=r.uuid;last=clock;safe(r);aliases(r);if(r.message){need(r.message.role===r.type);safe(r.message);aliases(r.message);}for(const b of blocks(r)){safe(b);aliases(b);}if(r.type==='attachment')need(r.attachment&&['prompt_snapshot','total_tokens_reminder'].includes(r.attachment.type)&&attachments[r.attachment.type].some(k=>keys(r.attachment,k))&&!Object.hasOwn(r,'message'));if(i>2&&r.type==='user')need(blocks(r).length===1&&blocks(r)[0].type==='tool_result'&&goodResult(blocks(r)[0]));if(i>2&&r.type==='assistant'){const effort=r.perTurnEffort??r.effort;need(typeof r.message.model==='string'&&/^claude-[A-Za-z0-9_.[\]-]{1,150}$/.test(r.message.model)&&[null,undefined,'low','medium','high','xhigh','max'].includes(effort));model={value:r.message.model,effort:effort??null,at:clock,observed};}}
 return{round:{id:query,uuid:user.uuid,at:Date.parse(user.timestamp),version,entrypoint:'claude-vscode',cwd:inherited.cwd},model,acknowledgementUuid:result.uuid};
}

function acquire(entries,context,scope){
 if(require('node:util').types.isProxy(entries))return null;
 const {ring,task,watch,taskId,childId,acquiredAt,prefixSha256,current:sourceCurrent}=scope||{};
 // Retained SSH evidence requires an exact physical-prefix stamp from the watch's host.
 // The live reader supplies local physical reads.
 const stamp=scope?.remoteStamp,remote=watch?.source==='ssh';
 if(remote&&!(stamp&&typeof stamp==='object'&&token(watch.host)&&stamp.host===watch.host&&context?.host===watch.host
   &&(!watch.remote_host||watch.remote_host===watch.host)&&['dev','ino','size','mtime','mode','uid'].every(k=>Number.isSafeInteger(stamp[k]))))return null;
 if(!remote&&(stamp||context?.host))return null;
 if(!ring||!task||!watch||watch.provider!=='claude'||!token(childId)||context?.childId!==childId||context.parentSessionId!==watch.session_id||typeof sourceCurrent!=='function'||!Number.isSafeInteger(acquiredAt)||!/^[a-f0-9]{64}$/.test(prefixSha256||'')||!Array.isArray(entries)||!entries.length)return null;
 const offset=scope.clockOffset??context.nativeClockOffset??0;if(!Number.isSafeInteger(offset)||offset<0||offset!==0&&watch.linked_at!=null&&offset!==Date.parse(watch.linked_at)||context.nativeClockOffset!=null&&offset!==context.nativeClockOffset)return null;
 // Refused metadata in actual physically acquired owned bytes can only withdraw fields.
 const boundScope={...scope,clockOffset:offset},negative=()=>bind(boundScope,null,Object.freeze({negativeOnly:true}),{negativeOnly:true});
 if(entries.length>10000)return negative();
 const own={...context,lastReadAt:acquiredAt};delete own.claudeHandback;let plugin302=null;
 const firstEntry=Object.getOwnPropertyDescriptor(entries,'0');if(!firstEntry||!Object.hasOwn(firstEntry,'value')||require('node:util').types.isProxy(firstEntry.value))return negative();
 const recordDescriptor=Object.getOwnPropertyDescriptor(firstEntry.value||{},'record');if(!recordDescriptor||!Object.hasOwn(recordDescriptor,'value')||require('node:util').types.isProxy(recordDescriptor.value))return negative();
 const firstRecord=recordDescriptor.value,versionDescriptor=Object.getOwnPropertyDescriptor(firstRecord||{},'version'),entrypointDescriptor=Object.getOwnPropertyDescriptor(firstRecord||{},'entrypoint');
 if(versionDescriptor&&!Object.hasOwn(versionDescriptor,'value')||entrypointDescriptor&&!Object.hasOwn(entrypointDescriptor,'value'))return negative();
 if(!cli302Data(entries)||!firstRecord||typeof firstRecord!=='object'||Array.isArray(firstRecord))return negative();
 // Earlier Desktop transcripts lacked parentUuid. Retain their existing
 // reader, and select the native request/ancestry profile on its root record.
 const desktopRoute={...own,watchTracking:watch};
 const remoteDesktop=remote&&child.leasedDesktopMetadata(firstRecord,desktopRoute,stamp);
 const desktop=remoteDesktop||child.desktopSdkPrefix(firstRecord,desktopRoute);
 if(['desktop','claude-code-desktop'].includes(watch.surface)&&watch.stream_optin===false)return negative();
 if(desktop){
  if(Object.hasOwn(own,'watchTracking')&&own.watchTracking!==watch||firstRecord.type!=='user'
    ||firstRecord.isMeta===true||firstRecord.parentUuid!==null||firstRecord.cwd!==watch.workspace_path
    ||!child.ownRecord(firstRecord,own))return negative();
  own.watchTracking=watch;
 }
 const sshCli=remote&&watch.kind==='ide_agent'&&watch.surface==='cli'
  &&firstRecord.type==='user'&&entrypointDescriptor?.value==='sdk-cli';
 const plugin304=remote&&watch.kind==='ide_agent'&&watch.surface==='plugin'
  &&firstRecord.type==='user'&&entrypointDescriptor?.value==='claude-vscode';
 // SSH tracking was cut (2026-11-18): a CLI or plug-in child over SSH gets no metadata.
 if(plugin304||sshCli)return null;
 if(require('./claude_cli310_fork_metadata').local(watch)&&Object.getOwnPropertyDescriptor(firstRecord||{},'type')?.value==='fork-context-ref'){
  try{if(!cli302Data(entries))return negative();const F=require('./claude_cli310_fork_metadata'),helper=require('./claude_child_fork_parent_source'),proofScope={task,watch,childId,acquiredAt},parent=helper.readProof(scope.parentProof,proofScope),custody=helper.cli310Custody(scope.parentProof,proofScope);if(!parent||!custody)return negative();
   const parentToolUseId=parent.meta.toolUseId;if(context.parentToolUseId==null||context.parentToolUseId!==parentToolUseId)return negative();
   const input=custody.input,childText=Buffer.from(input.child.bytes.base64,'base64').toString('utf8');if(digest(entries.map(e=>e.record))!==digest(F.parse(childText))||input.child.bytes.sha256!==prefixSha256)return negative();
   const resume=require('./claude_cli310_child_metadata').questionResume({ring,task,watch,childId});const v=F.facts({parentText:Buffer.from(input.parent.bytes.base64,'base64').toString('utf8'),childText,metaText:Buffer.from(input.meta.bytes.base64,'base64').toString('utf8'),watch,childId,parentToolUseId,observedAt:acquiredAt,questionResume:resume?.value});
   const prompt=ring.ensure(taskId).turn_prompt;if(!prompt||prompt.kind!=='prompt'||prompt.agent_id||prompt.prompt_origin!=='human'||prompt.native_prompt_id!==v.native_prompt_id)return negative();
   const round={id:v.native_prompt_id,uuid:v.query_uuid,at:v.round_at},excluded=round.at-offset<=(ring.claudeChildNativePriorDone?.(taskId,childId,watch)??-Infinity);
   if(excluded)return negative();const provenance=Object.freeze({source:F.CONTRACT,model_stated_at:v.model_stated_at,model_observed_at:v.model_observed_at,cwd_stated_at:v.cwd_stated_at,cwd_observed_at:v.cwd_observed_at}),level=Object.freeze({model:v.model,effort:v.effort,cwd:v.cwd,usage:null,provenance});
   const proof=bind({...boundScope,current:()=>sourceCurrent()&&helper.current(scope.parentProof,proofScope)&&(!resume||resume.current())},round,level,{cli310:true,cli310QuestionResume:resume?.value,cli310ResumeCurrent:resume?.current,cli310Input:input,cli310Facts:v,cli310Passive:custody.passive,cli310WindowProof:custody.windowProof,cli310WatchView:F.watchView(watch)});
   if(proof&&!require('./claude_cli310_child_metadata').register(proof,{ring,task,watch,taskId,childId}))return negative();return proof;
  }catch{return negative();}
 }
 if(watch.surface==='plugin'&&Object.getOwnPropertyDescriptor(firstRecord||{},'type')?.value==='fork-context-ref'){
  try{const helper=require('./claude_child_fork_parent_source'),proofScope={task,watch,childId,acquiredAt},parent=helper.readProof(scope.parentProof,proofScope);if(!parent)return negative();const value=fork302Metadata(entries,own,acquiredAt,parent),m=value.model,excluded=value.round.at-offset<=(ring.claudeChildNativePriorDone?.(taskId,childId,watch)??-Infinity);
   const level=Object.freeze({model:excluded?null:m?.value??null,effort:excluded?null:m?.effort??null,cwd:excluded?null:value.round.cwd,usage:null,provenance:Object.freeze({source:'claude-native-own-child-source-level',model_stated_at:!excluded&&m?new Date(m.at).toISOString():null,model_observed_at:!excluded&&m?new Date(m.observed).toISOString():null,cwd_stated_at:!excluded?new Date(value.round.at).toISOString():null,cwd_observed_at:!excluded?new Date(acquiredAt).toISOString():null})});
   return bind({...boundScope,current:()=>sourceCurrent()&&helper.current(scope.parentProof,proofScope)},value.round,level,{excludedRound:excluded});
  }catch{return negative();}
 }
 // Ordinary317 built-in types use private parent/ACK/meta/child custody when
 // available; an explicitly configured window source requires it. JSON cannot mint it.
 if((process.env.ORCHESTRA_CLI310_STATUSLINE_ROOT||scope.parentProof)&&require('./claude_cli310_fork_metadata').selected(watch)&&firstRecord.type==='user'&&entrypointDescriptor?.value==='cli'){
  try{const F=require('./claude_cli310_fork_metadata'),helper=require('./claude_child_fork_parent_source'),proofScope={task,watch,childId,acquiredAt},parent=helper.readProof(scope.parentProof,proofScope),custody=helper.cli310Custody(scope.parentProof,proofScope);if(!parent||!custody)return negative();
   const parentToolUseId=parent.meta.toolUseId;if(context.parentToolUseId!=null&&context.parentToolUseId!==parentToolUseId)return negative();
   const input=custody.input,childText=Buffer.from(input.child.bytes.base64,'base64').toString('utf8');if(digest(entries.map(e=>e.record))!==digest(F.parse(childText))||input.child.bytes.sha256!==prefixSha256)return negative();
   const resume=remote?null:require('./claude_cli310_child_metadata').permissionResume({ring,task,watch,childId,input}),wake=remote||resume?null:require('./claude_cli310_child_metadata').wakeResume({ring,task,watch,childId});const v=F.facts({parentText:Buffer.from(input.parent.bytes.base64,'base64').toString('utf8'),childText,metaText:Buffer.from(input.meta.bytes.base64,'base64').toString('utf8'),watch,childId,parentToolUseId,observedAt:acquiredAt,permissionResume:resume?.value,wakeResume:wake?.value});
   const prompt=ring.ensure(taskId).turn_prompt,rootRole=F.rootPromptRole(prompt,v,Buffer.from(input.parent.bytes.base64,'base64').toString()),completedPeer=rootRole.kind==='peer'&&F.parse(Buffer.from(input.parent.bytes.base64,'base64').toString()).find(r=>r.uuid===rootRole.query_uuid)?.origin?.from===childId?{result_at_ms:Date.parse(F.parse(childText).find(r=>r.toolEndsTurn===true)?.timestamp)}:null;
   const round={id:v.native_prompt_id,uuid:v.query_uuid,at:v.round_at},cutoff=ring.claudeChildNativePriorDone?.(taskId,childId,watch)??-Infinity;if(round.at-offset<=cutoff&&!(completedPeer&&completedPeer.result_at_ms>=cutoff&&ring.subagentSnapshot(taskId).some(c=>c.id===childId&&c.state==='done')))return negative();
   const level=Object.freeze({model:v.model,effort:v.effort,cwd:v.cwd,usage:null,provenance:Object.freeze({source:F.CONTRACT,model_stated_at:v.model_stated_at,model_observed_at:v.model_observed_at,cwd_stated_at:v.cwd_stated_at,cwd_observed_at:v.cwd_observed_at})});
   const proof=bind({...boundScope,current:()=>sourceCurrent()&&helper.current(scope.parentProof,proofScope)&&(!resume||resume.current())&&(!wake||wake.current())},round,level,{cli310:true,cli310CompletedPeer:completedPeer,cli310PermissionResume:resume?.value,cli310PermissionCurrent:resume?.current,cli310WakeResume:wake?.value,cli310WakeCurrent:wake?.current,cli310Input:input,cli310Facts:v,cli310Passive:custody.passive,cli310WindowProof:custody.windowProof,cli310WatchView:F.watchView(watch)});
   if(proof&&completedPeer&&!ring.markClaudeCli317PeerHandback?.(taskId,childId,proof,task,watch))return negative();
   if(proof&&!require('./claude_cli310_child_metadata').register(proof,{ring,task,watch,taskId,childId}))return negative();return proof;
  }catch{return negative();}
 }
 // Metadata-only measured local317 ordinary child. Diagnostic payloads are
 // neutral envelopes, never Handback completion or inherited parent authority.
 const cli317=!remote&&require('./claude_cli310_fork_metadata').local(watch)
  &&firstRecord.type==='user'&&entrypointDescriptor?.value==='cli';
 if(cli317){try{plugin302=plugin302Metadata(entries,own,acquiredAt,true);}catch{return negative();}}
 else if(watch.surface==='plugin'&&firstRecord.type==='user'&&Object.hasOwn(firstRecord,'parentUuid')&&entrypointDescriptor?.value==='claude-vscode'){try{plugin302=plugin302Metadata(entries,{...own,watchTracking:watch},acquiredAt);}catch{return negative();}}
 else {child.collect(entries,own,entries,remoteDesktop?stamp:null);if(own.claudeHandback?.invalidSource)return negative();}
 let round=null,model=null,cwd=null,usage=null,invalidMetadata=false;
 let graph=null, desktopCallbacks;
 const pluginRound=()=>watch.surface==='plugin'&&!!round&&round.entrypoint==='claude-vscode';
 const graphRound=()=>pluginRound()||desktop&&!!round||cli317&&!!round&&sameBuild(round.version,versionDescriptor?.value)&&round.entrypoint==='cli';
 const bridge=(id,upper,visiting=new Set())=>{
  if(!graph){graph=new Map();for(const e of entries){const r=e?.record;if(!token(r?.uuid))continue;if(graph.has(r.uuid)){graph.invalid=true;break;}graph.set(r.uuid,e);}}
  if(graph.invalid||!Number.isSafeInteger(upper)||visiting.has(id)||visiting.size>128)return false;
  if(round.ancestors.has(id)&&graph.get(id)?.record?.type!=='attachment'){const at=Date.parse(graph.get(id)?.record?.timestamp||'');return Number.isSafeInteger(at)&&at<=upper;}
  const e=graph.get(id),r=e?.record,at=Date.parse(r?.timestamp||''),observed=e?.receivedAt??acquiredAt;
  if(r?.type!=='attachment'||!child.ownEnvelope(r,own)||!sameBuild(r.version,round.version)||r.entrypoint!==round.entrypoint||r.cwd!==round.cwd
   ||!Number.isSafeInteger(at)||!Number.isSafeInteger(observed)||at<round.at||!cli317&&at>upper||at>observed||observed>acquiredAt
   ||['promptId','prompt_id','query_id','user_message_uuid'].some(k=>Object.hasOwn(r,k)&&r[k]!=null&&r[k]!==round.id))return false;
  const parent=graph.get(r.parentUuid)?.record,parentAt=Date.parse(parent?.timestamp||'');
  // Desktop may stamp a neutral hook-error attachment before the timestamp
  // of its own tool-result parent. Both must precede the execution consumer.
  if(!parent||!Number.isSafeInteger(parentAt)
    ||!cli317&&parentAt>at&&!((desktop||pluginRound())&&r.attachment?.type==='hook_non_blocking_error'&&parentAt<=upper))return false;
  const ceiling=cli317?upper:(desktop||pluginRound())&&r.attachment?.type==='hook_non_blocking_error'?Math.max(at,parentAt):at;
  visiting.add(id);const valid=bridge(r.parentUuid,ceiling,visiting);visiting.delete(id);if(valid)round.ancestors.add(id);return valid;
 };
 for(const e of entries){const r=e?.record,observed=e?.receivedAt??acquiredAt;if(plugin302?.diagnostics.has(r))continue;if(!Number.isSafeInteger(observed)||observed>acquiredAt)return negative();
  // collect above validated the COMPLETE original source, including the closed
  // SDK diagnostic envelope. This exact clockless blob has already passed the
  // complete source's closed grammar; it is never an execution/model carrier.
  if(r?.type==='api-request-blob'&&!Object.hasOwn(r,'timestamp')
   &&pluginRound())continue;
  // Desktop emits the same owned request diagnostics as the plugin. The
  // reader already checks these envelopes for identity and shape in collect().
  if(desktop&&round&&child.sdkRequestMetadata(r,own,{
   entrypoint:round.entrypoint,version:round.version,roundAt:round.at,
   ...(remoteDesktop?{metadataRoot:firstRecord,metadataStamp:stamp}:{}),
  })){
   if(r.type!=='api-request-blob'&&Date.parse(r.timestamp)>observed)return negative();
   continue;
  }
  const at=Date.parse(r?.timestamp||'');if(!Number.isSafeInteger(at)||at>observed)return negative();
  if(desktop&&(!child.ownEnvelope(r,own)||r.entrypoint!=='claude-desktop'||r.cwd!==firstRecord.cwd
    ||!sameBuild(r.version,firstRecord.version)
    ||Object.hasOwn(r,'parent_uuid')&&r.parent_uuid!==r.parentUuid
    ||['isApiErrorMessage','interrupted','cancelled','is_error'].some(k=>r[k]===true)))return negative();
  if(!desktop&&r.type==='attachment'&&round&&at>=round.at&&token(r.uuid)
    &&(r.promptId==null||r.promptId===round.id)&&(r.prompt_id==null||r.prompt_id===round.id)
    &&round.ancestors.has(r.parentUuid)){round.ancestors.add(r.uuid);continue;}
  if(!child.ownRecord(r,own))continue;
  let desktopCallback = false;
  if (desktop && r.type === 'user' && r.isMeta === true && r.origin?.kind === 'task-notification') {
   desktopCallbacks ??= require('./claude_child_background_attachment').collect(entries,own);
   desktopCallback = desktopCallbacks.some(job => job.terminalUuid === r.uuid && job.terminalQuery === r.promptId);
  }
  if(r.type==='user'&&(desktopCallback||!desktop||r.isMeta!==true&&r.isCompactSummary!==true)
   &&(!Array.isArray(r.message.content)||!r.message.content.some(b=>b?.type==='tool_result'))){
   if(!token(r.promptId)||!token(r.uuid)||Object.hasOwn(r,'prompt_id')&&r.prompt_id!==r.promptId)return negative();
   round={id:r.promptId,uuid:r.uuid,at,version:r.version,entrypoint:r.entrypoint,cwd:r.cwd,ancestors:new Set([r.uuid])};model=null;cwd=null;usage=null;invalidMetadata=false;
   if(graphRound()){bridge(round.uuid,at);if(graph?.invalid)return negative();}
  }
  if(!round||at<round.at)continue;
  // Complete original attachment graph may bridge file-order diagnostics;
  // execution parents remain limited to the already observed current round.
  let parentCurrent=true;
  if(graphRound()&&r.uuid!==round.uuid&&(desktop||r.parentUuid!=null)){
   parentCurrent=token(r.parentUuid)&&bridge(r.parentUuid,at);if(graph?.invalid)return negative();
  }
  if(!parentCurrent||(r.promptId!=null&&r.promptId!==round.id&&!plugin302?.handbacks.has(r.uuid))||(r.prompt_id!=null&&r.prompt_id!==round.id)
    ||r.uuid!==round.uuid&&r.parentUuid!=null&&!round.ancestors.has(r.parentUuid)){
    // Exact current-round source proves withdrawal, never old generic model authority.
    invalidMetadata=true;model=null;cwd=null;usage=null;continue;
  }
  if(token(r.uuid))round.ancestors.add(r.uuid);
  if(invalidMetadata)continue;
  const directory=child.cwdFromRecord(r,own);if(directory)cwd={value:directory,at,observed};
  if(r.type!=='assistant')continue;
  usage=null; // the latest own assistant cannot inherit an older request's usage
  if(r.isApiErrorMessage===true||r.message.model==='<synthetic>')continue;
  if(!token(r.uuid)||typeof r.message.model!=='string'||!/^claude-[A-Za-z0-9_.[\]-]{1,150}$/.test(r.message.model))continue;
  const override=r.perTurnEffort,effort=override==null||typeof override==='boolean'?r.effort:override;
  if(effort!=null&&!['low','medium','high','xhigh','max'].includes(effort))return negative();
  model={value:r.message.model,effort:effort??null,at,observed,uuid:r.uuid,sha256:digest(r)};
  const u=r.message.usage;
  if(u&&typeof u==='object'&&!Array.isArray(u)&&['input_tokens','cache_creation_input_tokens','cache_read_input_tokens'].every(k=>Number.isSafeInteger(u[k])&&u[k]>=0)){
   const used=require('./live_feed_stats/claude').claudeContextUsedTokens(u);
   if(Number.isSafeInteger(used)&&used>0)usage={value:used,at,observed};
  }
 }
 if(!round)return negative();
 const excludedRound=round.at-offset<=(ring.claudeChildNativePriorDone?.(taskId,childId,watch)??-Infinity);
 if(excludedRound){model=null;cwd=null;usage=null;}
 const level=Object.freeze({model:model?.value??null,effort:model?.effort??null,cwd:cwd?.value??null,usage:usage?Object.freeze({context_used_tokens:usage.value,source:'claude-transcript',stated_at:new Date(usage.at).toISOString()}):null,provenance:Object.freeze({source:'claude-native-own-child-source-level',...(remote?{source_host:stamp.host}:{}),...(usage?{usage_observed_at:new Date(usage.observed).toISOString()}:{}),model_stated_at:model?new Date(model.at).toISOString():null,model_observed_at:model?new Date(model.observed).toISOString():null,cwd_stated_at:cwd?new Date(cwd.at).toISOString():null,cwd_observed_at:cwd?new Date(cwd.observed).toISOString():null})});
 return bind(boundScope,round,level,{excludedRound});
}
function read(proof,scope){const h=held.get(proof),valid=current(h,scope);return valid?h.level:null;}
// Pure grammar only; the returned facts cannot publish a private metadata capability.
function readLevel(proof,scope){const level=read(proof,scope);const value=level&&level.negativeOnly!==true?{available:true,...level}:{available:false};if(held.get(proof)?.cli310&&value.available)require('./claude_cli310_child_metadata').observeLevel(proof,value);return value;}
function cli310Binding(proof,scope){const h=held.get(proof);return h?.cli310&&current(h,scope)?{...h,input:h.cli310Input,facts:h.cli310Facts,passive:h.cli310Passive,watchView:h.cli310WatchView}:null;}
module.exports={completedPeerFence,cli317PeerPresentation,acquire,read,readLevel,cli310Binding,sourceForkMetadataFacts:fork302Metadata,sourceOrdinary317Facts:(entries,context,at,builtinType,version)=>plugin302Metadata(entries,context,at,true,builtinType,version)};
