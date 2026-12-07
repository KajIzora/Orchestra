'use strict';
const crypto=require('node:crypto');
const {pageId}=require('../extensions/chat-watch/claude-browser-tool-signals');
const {claudeRequestAssociation}=require('./claude_browser_request_association');
const {browserChatLinkEpoch}=require('./browser_chat_link');
const digest=value=>crypto.createHash('sha256').update(value||'').digest('hex');
function createBrowserClaudeToolFeedAdapter({ring,store,now=Date.now}={}){
  const states=new Map();
  function clearBody(taskId,cid){if(!ring?.ensure)return;const entry=ring.ensure(taskId);let changed=false;const cleared=new Set();
    for(const e of entry.thread_events||[]){if(e.claude_tool_conversation_id!==cid||!Object.hasOwn(e,'claude_tool_content'))continue;
      cleared.add(e.seq);
      e.detail='';e.claude_tool_content=false;const current=entry.events.find(row=>row.seq===e.seq);if(current){current.detail='';current.claude_tool_content=false;}changed=true;}
    if(ring.clearRevokedClaudeToolReplayKeys?.(taskId,cleared,cid))changed=true;
    if(changed&&entry.events.length)ring.updateEvent?.(taskId,entry.events.at(-1).seq,{});
  }
  function pump(taskId,wt,nowMs=now()){
    const old=states.get(taskId),cid=wt?.conversation_id;
    const valid=wt?.kind==='browser_chat'&&wt.provider==='claude'&&(!wt.surface||wt.surface==='chat')&&pageId(wt.url)===cid
      &&Number.isInteger(wt.tab_id)&&wt.tab_id>0&&wt.source!=='ssh'&&!wt.host&&!wt.remote_host;
    if(!ring||!store||!taskId||!valid){if(old)clearBody(taskId,old.cid);states.delete(taskId);return 0;}
    // A follow-up re-arm keeps the link epoch (lib/browser_chat_link.js): no clear and no fence, so its own
    // request (which starts before the re-arm) is admitted and the earlier turns' tools stay served.
    const binding=JSON.stringify([cid,wt.tab_id,browserChatLinkEpoch(wt)]);let state=states.get(taskId);
    if(state&&state.binding!==binding){clearBody(taskId,state.cid);state={binding,cid,requests:new Map(),fence:Date.parse(wt.linked_at||'')||nowMs};states.set(taskId,state);}
    if(!state){state={binding,cid,requests:new Map(),fence:0};states.set(taskId,state);}
    const authority=typeof store.sourceConsent==='function'?store.sourceConsent('claude',cid,wt.tab_id):null;
    const sourceIdentity=authority?.allowed===true&&typeof authority.epoch==='string'&&typeof authority.source_key==='string' ? JSON.stringify([authority.epoch,authority.source_key]) : null;
    if(typeof store.sourceConsent==='function' && (!sourceIdentity || state.sourceIdentity && state.sourceIdentity!==sourceIdentity)) {
      clearBody(taskId,cid);state.requests.clear();
      if(!sourceIdentity)return 0;
    }
    state.sourceIdentity=sourceIdentity;
    const history=(store.claudeToolHistory||store.history)?.call(store,cid,wt.tab_id);
    if(wt.stream_optin!==true||!history?.source_available||!history.content_optin||typeof store.sourceConsent==='function'&&(history.body_source_epoch!==authority.epoch||history.body_source_key!==authority.source_key)){clearBody(taskId,cid);state.requests.clear();return 0;}
    if(history.conversation_id!==cid||history.tab_id!==wt.tab_id||pageId(history.url)!==cid
      ||history.request_started_at<state.fence
      ||wt.claude_tool_request_id&&wt.claude_tool_request_id!==history.request_id
      ||wt.claude_tool_source_epoch&&wt.claude_tool_source_epoch!==history.source_epoch)return 0;
    const snapshot=ring.snapshot(taskId,null);
    const prompt=[...snapshot.events].reverse().find(e=>e.kind==='prompt'&&!e.agent_id);
    const bodyBound=prompt?.browser_claude_request_bound===true
      ? claudeRequestAssociation({provider:'claude',source:prompt.browser_stream_source,conversation_id:cid,...prompt},cid):null;
    const joined=!!bodyBound&&bodyBound.claude_tool_source_epoch===history.source_epoch
      &&bodyBound.claude_tool_request_id===history.request_id
      &&bodyBound.claude_tool_request_started_at===history.request_started_at;
    // A browser body has established a query. No request may cross that boundary
    // by clock/prose similarity. Before a body exists, independently admitted
    // native tools can remain visible, then migrate only on this explicit join.
    if(prompt?.browser_turn_id&&!joined)return 0;
    const requestKey=JSON.stringify([cid,wt.tab_id,history.source_epoch,history.request_id]);
    let request=state.requests.get(requestKey);
    if(!request){request={tools:new Map(),turnId:snapshot.turn_id};for(const e of ring.threadSnapshot?.(taskId)?.events||[]){
      if(e.claude_tool_request_key!==requestKey||e.claude_tool_binding!==binding)continue;
      if(Number.isInteger(e.turn_id))request.turnId=e.turn_id;const key=`${e.claude_tool_message_id}:${e.claude_tool_id}`;
      if(e.kind==='tool_start')request.tools.set(key,{name:e.name,startSeq:e.seq,detailDigest:digest(e.detail),ended:false,endSeq:null});
      if(e.kind==='tool_end'&&request.tools.has(key)){request.tools.get(key).ended=true;request.tools.get(key).endSeq=e.seq;}
    }state.requests.set(requestKey,request);while(state.requests.size>32)state.requests.delete(state.requests.keys().next().value);}
    const moved=joined&&request.turnId!==snapshot.turn_id;
    let appended=0;
    for(const message of history.messages||[])for(const tool of message.tools||[]){
      if(tool.messageId!==message.id||wt.claude_tool_message_id&&wt.claude_tool_message_id!==message.id)continue;
      const key=`${message.id}:${tool.id}`;let prior=request.tools.get(key);
      const stamp=row=>({...row,claude_tool_conversation_id:cid,claude_tool_request_key:requestKey,claude_tool_binding:binding,
        claude_tool_source_epoch:history.source_epoch,claude_tool_request_id:history.request_id,claude_tool_message_id:message.id,
        claude_tool_id:tool.id,claude_tool_content:true,...(sourceIdentity?{body_source_epoch:authority.epoch,body_source_key:authority.source_key}:{})});
      if(!prior||moved&&!snapshot.events.some(e=>e.seq===prior.startSeq)){const previousStart=prior?.startSeq,previousEnd=prior?.endSeq;const count=ring.append(taskId,[stamp({kind:'tool_start',name:tool.name,detail:tool.detail||'',abs_ms:tool.at,...(previousStart?{replaces_seq:previousStart}:{})})]);appended+=count;
        const e=[...ring.snapshot(taskId,null).events].reverse().find(e=>e.kind==='tool_start'&&e.claude_tool_request_key===requestKey&&e.claude_tool_id===tool.id);
        prior={name:tool.name,startSeq:e?.seq,detailDigest:digest(tool.detail),ended:false,endSeq:null,replacedEndSeq:previousEnd};request.tools.set(key,prior);
      }
      if(prior.name!==tool.name)continue;
      if(prior.detailDigest!==digest(tool.detail)&&prior.startSeq){
        if(ring.updateEvent?.(taskId,prior.startSeq,{detail:tool.detail||'',claude_tool_content:true}))prior.detailDigest=digest(tool.detail);
      }
      if(tool.ended&&!prior.ended){appended+=ring.append(taskId,[stamp({kind:'tool_end',name:tool.name,detail:tool.output||'',abs_ms:tool.endAt,
        ...(typeof tool.ok==='boolean'?{ok:tool.ok}:{}),...(prior.replacedEndSeq?{replaces_seq:prior.replacedEndSeq}:{})})]);prior.ended=true;
        prior.endSeq=[...ring.snapshot(taskId,null).events].reverse().find(e=>e.kind==='tool_end'&&e.claude_tool_request_key===requestKey&&e.claude_tool_id===tool.id)?.seq;prior.replacedEndSeq=null;}
    }
    request.turnId=ring.snapshot(taskId,null).turn_id;
    while(states.size>200)states.delete(states.keys().next().value);
    return appended;
  }
  return{pump,clearBody,_states:states};
}
module.exports={createBrowserClaudeToolFeedAdapter};
