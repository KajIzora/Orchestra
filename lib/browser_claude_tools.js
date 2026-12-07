'use strict';
const signals=require('../extensions/chat-watch/claude-browser-tool-signals');
const SOURCE_STALE_MS=75000,MAX_SCOPES=100,MAX_MESSAGES=32;
function createBrowserClaudeToolStore({now=Date.now,staleMs=SOURCE_STALE_MS,getSourceConsent=null}={}){
  const scopes=new Map(),tabScopes=new Map(),fences=new Map();
  const key=(cid,tab)=>`${tab}:${cid}`,requestKey=p=>`${p.source_epoch}:${p.request_id}`;
  function redact(scope){if(!scope)return;for(const m of scope.messages.values())for(const tool of m.tools.values()){tool.detail='';tool.output='';}scope.contentOptin=false;scope.fingerprint='';}
  function retire(scope){redact(scope);scope.closed.add(scope.requestKey);while(scope.closed.size>64)scope.closed.delete(scope.closed.values().next().value);}
  function ingest(raw){
    const p=signals.normalizePacket(raw,{requireTab:true});if(!p)return{ok:false,error:'Exact native Claude tool packet required'};
    const clock=now();if(p.t>clock+2000||clock-p.t>staleMs||p.request_started_at>p.t+2000)return{ok:false,error:'Stale Claude tool source'};
    const id=key(p.conversation_id,p.tab_id),priorKey=tabScopes.get(p.tab_id);let scope=scopes.get(id);
    if(!p.stream_optin||!p.source_available){
      if(scope&&requestKey(p)===scope.requestKey){retire(scope);scope.lastSeen=p.t;scope.available=false;scope.fence=Math.max(scope.fence,p.request_started_at);}
      return{ok:true,revoked:true};
    }
    const authority = typeof getSourceConsent==='function' ? getSourceConsent('claude',p.conversation_id,p.tab_id) : null;
    if(typeof getSourceConsent==='function' && (authority?.allowed!==true || typeof authority.epoch!=='string'
      || typeof authority.source_key!=='string' || !authority.source_key || p.body_source_epoch!==authority.epoch)) {
      if(scope && scope.requestKey===requestKey(p)) redact(scope);
      return{ok:false,error:'Current exact Claude tool body consent epoch required'};
    }
    if(scope && scope.requestKey===requestKey(p) && scope.bodySourceEpoch && scope.bodySourceEpoch!==p.body_source_epoch)
      return{ok:false,error:'Claude tool request cannot cross body source epochs'};
    if(priorKey&&priorKey!==id){const prior=scopes.get(priorKey);if(prior){retire(prior);fences.set(priorKey,Math.max(fences.get(priorKey)||0,prior.startedAt));}}
    if(!scope){
      if(clock-p.request_started_at>staleMs||p.request_started_at<=(fences.get(id)||0)||!p.native_message_start)return{ok:false,error:'Fresh native Claude message boundary required'};
      scope={conversationId:p.conversation_id,tabId:p.tab_id,url:p.url,requestKey:requestKey(p),sourceEpoch:p.source_epoch,requestId:p.request_id,
        bodySourceEpoch:p.body_source_epoch||null,bodySourceKey:authority?.source_key||null,startedAt:p.request_started_at,lastSeen:p.t,sequence:0n,fingerprint:'',messages:new Map(),closed:new Set(),fence:0,available:true,contentOptin:true};
      scopes.set(id,scope);
    }else if(scope.requestKey!==requestKey(p)){
      if(scope.closed.has(requestKey(p))||p.request_started_at<=Math.max(scope.startedAt,scope.fence,fences.get(id)||0)
        ||clock-p.request_started_at>staleMs||!p.native_message_start)return{ok:false,error:'Closed or ambiguous Claude tool request'};
      retire(scope);scope.messages.clear();scope.requestKey=requestKey(p);scope.sourceEpoch=p.source_epoch;scope.requestId=p.request_id;
      scope.bodySourceEpoch=p.body_source_epoch||null;scope.bodySourceKey=authority?.source_key||null;scope.startedAt=p.request_started_at;scope.sequence=0n;scope.fingerprint='';
    }else if(scope.closed.has(requestKey(p))||scope.startedAt!==p.request_started_at)return{ok:false,error:'Revoked or changed Claude tool request'};
    if(p.t<scope.lastSeen)return{ok:false,error:'Older Claude tool source clock'};
    const sequence=BigInt(p.sequence),fingerprint=JSON.stringify(p);
    if(sequence<scope.sequence)return{ok:true,ignored:true};
    if(sequence===scope.sequence){if(fingerprint===scope.fingerprint)return{ok:true,duplicate:true};retire(scope);scope.available=false;return{ok:false,error:'Conflicting Claude tool packet'};}
    if(sequence!==scope.sequence+1n){retire(scope);scope.available=false;return{ok:false,error:'Missing Claude tool source packet'};}
    let message=scope.messages.get(p.message_id);
    if(!message){if(!p.native_message_start)return{ok:false,error:'Unowned native Claude message'};
      message={id:p.message_id,tools:new Map()};scope.messages.set(message.id,message);}
    let accepted=0;
    for(const event of p.events){
      let tool=message.tools.get(event.tool_id);
      if(event.kind==='tool_start'){
        const collision=[...scope.messages.values()].some(m=>m.id!==message.id&&m.tools.has(event.tool_id));
        if(collision){for(const m of scope.messages.values())if(m.tools.has(event.tool_id))m.tools.get(event.tool_id).conflict=true;continue;}
        if(tool){if(tool.name!==event.name||tool.index!==event.index)tool.conflict=true;continue;}
        if(message.tools.size>=signals.CAPS.tools)continue;
        tool={id:event.tool_id,name:event.name,index:event.index,messageId:message.id,detail:event.detail,output:'',ended:false,at:p.t,sequence:p.sequence};message.tools.set(tool.id,tool);accepted++;
      }else{
        if(!tool||tool.conflict||tool.name!==event.name||tool.index!==event.index)continue;
        if(event.kind==='tool_input'&&!tool.ended){tool.detail=event.detail;tool.inputSequence=p.sequence;accepted++;}
        if(event.kind==='tool_end'&&!tool.ended&&scope.messages.has(event.result_message_id)){
          tool.ended=true;tool.output=event.output;tool.ok=event.ok;tool.endAt=p.t;tool.endSequence=p.sequence;accepted++;
        }
      }
    }
    scope.sequence=sequence;scope.fingerprint=fingerprint;scope.lastSeen=p.t;scope.contentOptin=true;scope.available=true;
    while(scope.messages.size>MAX_MESSAGES)scope.messages.delete(scope.messages.keys().next().value);
    tabScopes.set(p.tab_id,id);scopes.delete(id);scopes.set(id,scope);
    while(scopes.size>MAX_SCOPES){const oldest=scopes.keys().next().value,old=scopes.get(oldest);fences.set(oldest,old.startedAt);scopes.delete(oldest);if(tabScopes.get(old.tabId)===oldest)tabScopes.delete(old.tabId);}
    while(fences.size>MAX_SCOPES*2)fences.delete(fences.keys().next().value);
    return{ok:true,accepted};
  }
  function history(cid,tabId){const scope=scopes.get(key(cid,tabId));if(!scope)return null;
    const authority=typeof getSourceConsent==='function'?getSourceConsent('claude',cid,Number(tabId)):null;
    const permitted=typeof getSourceConsent!=='function'||authority?.allowed===true&&authority.epoch===scope.bodySourceEpoch&&authority.source_key===scope.bodySourceKey;
    if(!permitted) { retire(scope);scope.available=false; }
    const available=permitted&&scope.available&&now()-scope.lastSeen<=staleMs&&tabScopes.get(Number(tabId))===key(cid,tabId);
    if(!available)redact(scope);
    return{conversation_id:cid,tab_id:scope.tabId,url:scope.url,source_epoch:scope.sourceEpoch,request_id:scope.requestId,
      body_source_epoch:scope.bodySourceEpoch,body_source_key:scope.bodySourceKey,request_started_at:scope.startedAt,source_observed_at:scope.lastSeen,source_available:available,content_optin:available&&scope.contentOptin,
      sequence:String(scope.sequence),messages:available&&scope.contentOptin?[...scope.messages.values()].map(m=>({id:m.id,tools:[...m.tools.values()].filter(t=>!t.conflict).map(t=>({...t}))})):[]};
  }
  function revoke(cid,tabId){const scope=scopes.get(key(cid,tabId));if(scope){retire(scope);scope.available=false;scope.fence=scope.startedAt;}}
  function removeTab(tabId){for(const [id,scope]of scopes)if(scope.tabId===Number(tabId)){retire(scope);fences.set(id,scope.startedAt);scopes.delete(id);}tabScopes.delete(Number(tabId));while(fences.size>MAX_SCOPES*2)fences.delete(fences.keys().next().value);}
  function pruneMissingTabs(ids){const keep=new Set(ids.map(Number));for(const [id,scope]of scopes)if(!keep.has(scope.tabId)){fences.set(id,scope.startedAt);scopes.delete(id);tabScopes.delete(scope.tabId);}while(fences.size>MAX_SCOPES*2)fences.delete(fences.keys().next().value);}
  return{ingest,history,revoke,removeTab,pruneMissingTabs,_scopes:scopes};
}
module.exports={createBrowserClaudeToolStore,SOURCE_STALE_MS,MAX_SCOPES};
