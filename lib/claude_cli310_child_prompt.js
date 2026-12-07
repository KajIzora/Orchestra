'use strict';
// Content facts only. The existing child roster, source lease and consent remain
// admission/currentness/disclosure authority. Never read a parent's prompt here.
const F=require('./claude_cli310_fork_metadata'),H=require('./claude_child_handback');
function sourceView(source){F.need(source&&typeof source==='object'&&!require('node:util').types.isProxy(source),'ordinary inert source');const view={};for(const key of ['host','watchTracking','parentText','observedAt','childId','parentSessionId','parentToolUseId','ringEntry','ringTurn','permissionResume','questionResume','wakeResume']){const d=Object.getOwnPropertyDescriptor(source,key);F.need(!d||Object.hasOwn(d,'value'),'ordinary source accessor');if(d){if(key==='ringEntry'&&d.value){const e=d.value,turn=Object.getOwnPropertyDescriptor(e,'turn_id'),prompt=Object.getOwnPropertyDescriptor(e,'turn_prompt');F.need(turn&&Object.hasOwn(turn,'value')&&prompt&&Object.hasOwn(prompt,'value'),'ordinary ring descriptors');view[key]={turn_id:turn.value,turn_prompt:prompt.value};}else view[key]=d.value;}}F.inert(view);return view;}
// Ordinary317 has an own initial USER, not the310 inherited fork prefix.
// Require the same fully checked parent declaration/query/async ACK as metadata;
// a child-shaped string or metadata row alone never authorizes a full body.
function ordinaryBootstrap(entries,meta,source){
 try{
  F.inert(entries);F.inert(meta);source=sourceView(source);const w=source.watchTracking;
  F.need(source&&(!source.host&&F.local(w))&&typeof source.parentText==='string'&&Number.isSafeInteger(source.observedAt)&&w&&source.childId&&source.parentSessionId===w.session_id&&source.parentToolUseId,'ordinary own parent source');
  const rs=entries.map(e=>e.record),facts=F.facts({parentText:source.parentText,childText:rs.map(JSON.stringify).join('\n')+'\n',metaText:JSON.stringify(meta),watch:w,childId:source.childId,parentToolUseId:source.parentToolUseId,observedAt:source.observedAt,permissionResume:source.permissionResume,wakeResume:source.wakeResume});
  F.need(F.ordinary317Profile(facts.profile),'ordinary own profile');
  const p=source.ringEntry?.turn_prompt;if(source.ringEntry)F.need(!Object.hasOwn(source,'ringTurn')||source.ringEntry.turn_id===source.ringTurn,'current root turn');if(source.ringEntry)F.rootPromptRole(p,facts,source.parentText);
  const first=rs[0];return{record:first,text:first.message.content,abs_ms:entries[0].absMs??Date.parse(first.timestamp)};
 }catch{return null;}
}
function ownBootstrap(entries,meta,source){
 try{F.inert(meta);source=sourceView(source);}catch{return null;}
 if(meta?.isBuiltIn===true&&meta?.isFork!==true)return ordinaryBootstrap(entries,meta,source);
 try{
  F.inert(entries);F.inert(meta);if(!source||source.host||!source.childId||!source.parentSessionId)return null;
  const rs=entries.map(e=>e?.record),ref=rs[0],inherited=rs[1],user=rs[2];
  // The newly measured local317 inherited prefix uses the same full native
  // parent/query/ACK proof as metadata; a copied bootstrap cannot disclose it.
  if(typeof source.parentText==='string'&&ref?.type==='fork-context-ref'&&inherited?.type==='assistant'&&inherited.entrypoint==='cli'){
    const w=source.watchTracking;
    F.need(F.local(w)&&typeof source.parentText==='string'&&Number.isSafeInteger(source.observedAt),'fork317 own parent custody');
    const facts=F.facts({parentText:source.parentText,childText:rs.map(JSON.stringify).join('\n')+'\n',metaText:JSON.stringify(meta),watch:w,childId:source.childId,parentToolUseId:source.parentToolUseId,observedAt:source.observedAt,questionResume:source.questionResume});
    F.need(F.isForkCliProfile(facts.profile),'fork source profile');
    if(source.ringEntry){F.need(!Object.hasOwn(source,'ringTurn')||source.ringEntry.turn_id===source.ringTurn,'current root turn');F.rootPromptRole(source.ringEntry.turn_prompt,facts,source.parentText);}
    return {record:user,text:inherited.message.content[0].input.prompt,abs_ms:entries[2].absMs??Date.parse(user.timestamp)};
  }
  F.need(F.closed(ref,['type','agentId','parentSessionId','parentLastUuid','contextLength'])&&ref.type==='fork-context-ref'&&ref.agentId===source.childId&&ref.parentSessionId===source.parentSessionId&&typeof ref.parentLastUuid==='string'&&ref.parentLastUuid&&Number.isSafeInteger(ref.contextLength)&&ref.contextLength>0&&ref.contextLength<=10000,'own fork ref');
  const w=source.watchTracking;if(w)F.need(w.kind==='ide_agent'&&w.provider==='claude'&&w.surface==='cli'&&w.source==='local'&&w.session_id===source.parentSessionId,'selected local CLI');
  F.need(F.closed(meta,['agentType','isFork','isBuiltIn','description','toolUseId','spawnDepth','requestShape','requestNonInteractive','model',...(Object.hasOwn(meta||{},'finished')?['finished']:[])])&&(!Object.hasOwn(meta,'finished')||typeof meta.finished==='boolean')&&meta?.agentType==='fork'&&meta.isFork===true&&meta.isBuiltIn===true&&meta.requestNonInteractive===false&&meta.requestShape==='background'&&meta.spawnDepth===1&&meta.model==='inherit'&&typeof meta.toolUseId==='string'&&meta.toolUseId.length>0&&meta.toolUseId===source.parentToolUseId,'own fork meta');
  const scope={sid:source.parentSessionId,childId:source.childId,cwd:inherited?.cwd,root:false};
  F.need(typeof scope.cwd==='string'&&(scope.cwd.startsWith('/')||/^~\/\.signal-bank\/replay\/path_[0-9a-f]{12}$/.test(scope.cwd))&&scope.cwd.length<=4096&&!/[\x00-\x1f\x7f]/.test(scope.cwd),'own cwd');
  if(w){F.aliases(w,{...scope,root:true});F.need(Number.isFinite(Date.parse(w.linked_at))&&Date.parse(w.linked_at)<=Date.parse(user?.timestamp),'watch epoch');}
  for(const r of [inherited,user]){F.need(H.ownRecord(r,source)&&require('./claude_native_session_usage').sameBuild(r.version,inherited.version)&&r.entrypoint==='cli'&&r.userType==='external'&&(!Object.hasOwn(r,'isMeta')||r.isMeta===false)&&(!Object.hasOwn(r,'isCompactSummary')||r.isCompactSummary===false)&&(!Object.hasOwn(r,'queueSkipAttachments')||r.queueSkipAttachments===false)&&r.origin==null&&r.turnOrigin==null&&!Object.hasOwn(r,'promptSource')&&typeof r.uuid==='string'&&r.uuid,'own CLI row');F.aliases(r,scope);F.aliases(r.message,scope);if(w?.workspace_path)F.need(r.cwd===w.workspace_path,'workspace');}
  F.need(inherited.type==='assistant'&&inherited.parentUuid===null&&user.type==='user'&&user.parentUuid===inherited.uuid&&user.uuid!==inherited.uuid&&typeof user.promptId==='string'&&user.promptId&&Date.parse(user.timestamp)>=Date.parse(inherited.timestamp),'bootstrap ancestry');
  const p=source.ringEntry?.turn_prompt;if(source.ringEntry)F.need(p?.kind==='prompt'&&!p.agent_id&&p.prompt_origin==='human'&&p.native_prompt_id===user.promptId&&(!Object.hasOwn(source,'ringTurn')||source.ringEntry.turn_id===source.ringTurn),'current root query');
  for(const r of [w,inherited,inherited.message,user,user.message])for(const[k,v]of Object.entries(r||{})){const n=k.replace(/[_-]/g,'').toLowerCase();
    if(['promptid','promptuuid','nativepromptid','nativepromptuuid','currentpromptid','currentpromptuuid'].includes(n))F.need(v===user.promptId,'prompt namespace');
    // The child prefix does not state the genuine root USER.uuid. Never
    // confuse that unbound query UUID namespace with native promptId.
    if(['queryid','queryuuid','nativequeryid','nativequeryuuid','currentqueryid','currentqueryuuid','nativeturnid','parentqueryid','usermessageuuid','queryids','nativequeryids','usermessageuuids'].includes(n))F.need(false,'unbound root query namespace');
  }
  const blocks=inherited.message.content,bs=user.message.content;F.need(Array.isArray(blocks)&&blocks.length===1&&Array.isArray(bs)&&bs.length===2,'bootstrap blocks');const call=blocks[0];
  F.need(F.closed(call,['type','id','name','input','caller'])&&call.type==='tool_use'&&call.name==='Agent'&&call.id===meta.toolUseId&&F.closed(call.caller,['type'])&&call.caller.type==='direct'&&F.closed(call.input,['description','subagent_type','prompt'])&&call.input.subagent_type==='fork'&&call.input.description===meta.description&&typeof call.input.prompt==='string'&&call.input.prompt.trim()&&require('node:util').isDeepStrictEqual(inherited.wireToolInputs,{[call.id]:call.input}),'inherited declaration');
  const result=bs[0],text=bs[1];F.need(F.closed(result,['type','tool_use_id','content',...(Object.hasOwn(result,'is_error')?['is_error']:[])])&&result.type==='tool_result'&&result.tool_use_id===call.id&&(!Object.hasOwn(result,'is_error')||result.is_error===false)&&require('node:util').isDeepStrictEqual(result.content,[{type:'text',text:'Fork started — that fork is you.'}])&&F.closed(text,['type','text'])&&text.type==='text'&&typeof text.text==='string'&&text.text.startsWith('<fork-boilerplate>\n'),'fork acknowledgment');
  const separator='</fork-boilerplate>\n\nYour directive: ',end=text.text.indexOf(separator);F.need(end>0,'directive delimiter');const directive=text.text.slice(end+separator.length);F.need(directive===call.input.prompt,'own directive correspondence');
  return {record:user,text:directive,abs_ms:entries[2].absMs??Date.parse(user.timestamp)};
 }catch{return null;}
}
module.exports={ownBootstrap};
