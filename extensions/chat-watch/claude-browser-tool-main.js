/* Minimal public Claude tool observer; no visibility or general provider instrumentation. */
(()=>{
  'use strict';if(window.top!==window)return;
  const signals=globalThis.__orchestraClaudeBrowserToolSignals;if(!signals)return;
  globalThis.__orchestraClaudeBrowserToolCleanup?.();
  let bodyEnabled=false,revision=0,disposed=false,epoch=crypto.randomUUID(),bodySourceEpoch='';
  const active=new Set(),original=window.fetch;
  let quotaEnabled=false,metadataSourceEpoch='',metadataRevision=0;const quotas=new Set(),latestQuota=new Map();
  function quotaSend(packet){try{window.dispatchEvent(new CustomEvent('chat-watch-claude-limits',{detail:packet}));}catch(_){}}
  function clearQuotas(){for(const owner of quotas){for(const packet of owner.collector.loss())quotaSend({...packet,metadata_consent:false});owner.collector.clear();owner.reader?.cancel().catch(()=>{});}quotas.clear();latestQuota.clear();}
  function send(detail){try{window.dispatchEvent(new CustomEvent('chat-watch-claude-tools',{detail}));}catch(_){} }
  function revoke(){for(const owner of active){send({provider:'claude',surface:'chat',source:'claude_completion_sse',conversation_id:owner.collector.conversationId,
    source_epoch:owner.collector.sourceEpoch,...(owner.collector.bodySourceEpoch?{body_source_epoch:owner.collector.bodySourceEpoch}:{}),request_id:owner.collector.requestId,request_started_at:owner.collector.startedAt,
    stream_optin:false,events:[],t:Date.now()});owner.collector.clear();owner.text?.clear();owner.reader?.cancel().catch(()=>{});}active.clear();}
  const config=event=>{const metadata=event?.detail?.quotaMetadataEnabled===true,metaEpoch=event?.detail?.metadata_source_epoch||'';if(metadata!==quotaEnabled||metaEpoch!==metadataSourceEpoch){metadataRevision++;clearQuotas();}quotaEnabled=metadata;metadataSourceEpoch=metaEpoch;const next=event?.detail?.bodyEnabled===true;const nextEpoch=/^[A-Za-z0-9_-]{8,100}:(0|[1-9]\d{0,15})$/.test(event?.detail?.body_source_epoch||'')?event.detail.body_source_epoch:'';if(next!==bodyEnabled||nextEpoch!==bodySourceEpoch){revision++;epoch=crypto.randomUUID();revoke();}bodyEnabled=next;bodySourceEpoch=nextEpoch;};
  window.addEventListener('chat-watch-stream-config',config);
  // One bounded native text lane from the same HTTP collector as tools. This
  // emits no task terminal; EOF can flush a known prefix, never final:true.
  function textLane(collector,isCurrent,capturedBodyEpoch) {
    let buffer='',dropping=false,message='',identity=null,text='',prompt='',lastSent='',lastPrompt='',lastAt=0;
    const blocks=new Set(),MAX_FRAME=65536,MAX_TEXT=8000;
    const owned=v=>[v,v?.message,v?.content_block,v?.delta].filter(x=>x&&typeof x==='object').every(x=>
      !x.host&&!x.remote_host&&!x.parent_tool_use_id&&!x.agent_id&&!x.invalid_attribution&&!x.invalidAttribution
      &&['conversation_id','conversationId','conversation_uuid'].every(k=>!Object.hasOwn(x,k)||String(x[k]).toLowerCase()===collector.conversationId));
    function publish(force=false) {
      if(!isCurrent()||!text&&!prompt||text===lastSent&&prompt===lastPrompt||!force&&Date.now()-lastAt<1500)return;
      lastSent=text;lastPrompt=prompt;lastAt=Date.now();
      try { window.dispatchEvent(new CustomEvent('chat-watch-stream-body',{detail:{provider:'claude',
        body_source_epoch:capturedBodyEpoch,conversation_id:collector.conversationId,turn_id:'',source:'stream',text,...(prompt?{prompt}:{}),final:false,t:Date.now(),
        claude_tool_source_epoch:collector.sourceEpoch,claude_tool_request_id:collector.requestId,
        claude_tool_request_started_at:collector.startedAt}})); } catch(_){}
    }
    function frame(raw) {
      const body=raw.split('\n').filter(l=>l.startsWith('data:')).map(l=>l.slice(5).replace(/^ /,'')).join('\n');
      let d;try{d=JSON.parse(body);}catch(_){return;}
      if(!d||typeof d!=='object'||Array.isArray(d)||!owned(d)){message='';identity=null;blocks.clear();return;}
      if(d.type==='message_start') {
        const m=d.message;identity=m?.role==='assistant'?signals?.messageIdentity(m):null;
        message=identity?.key||'';
        blocks.clear();return;
      }
      if(!message||!signals?.messageMatches(d,identity))return;
      if(d.type==='content_block_start'&&Number.isSafeInteger(d.index)&&d.index>=0&&d.content_block?.type==='text') {
        if(blocks.has(d.index))return;blocks.add(d.index);
        if(typeof d.content_block.text==='string')text=(text+d.content_block.text).slice(0,MAX_TEXT);
      } else if(d.type==='content_block_delta'&&blocks.has(d.index)&&d.delta?.type==='text_delta'&&typeof d.delta.text==='string') {
        text=(text+d.delta.text).slice(0,MAX_TEXT);
      } else if(d.type==='content_block_stop')blocks.delete(d.index);
      else if(d.type==='message_stop'){blocks.clear();message='';identity=null;}
    }
    function push(chunk) {
      for(let off=0;off<chunk.length;off+=32768){buffer=(buffer+chunk.slice(off,off+32768)).replace(/\r\n/g,'\n');
        for(;;){const at=buffer.indexOf('\n\n');if(at<0)break;const row=buffer.slice(0,at);buffer=buffer.slice(at+2);
          if(dropping||row.length>MAX_FRAME){dropping=false;message='';identity=null;blocks.clear();continue;}frame(row);}
        if(buffer.length>MAX_FRAME){buffer=buffer.endsWith('\n')?'\n':'';dropping=true;message='';identity=null;blocks.clear();}
      }
      publish();
    }
    return {push,clear(){buffer='';message='';identity=null;text='';prompt='';lastSent='';lastPrompt='';blocks.clear();},flush:()=>publish(true),setPrompt:value=>{if(value){prompt=value;publish(true);}}};
  }
  async function observe(response,url,capturedRevision,startedAt,capturedEpoch,promptRead,capturedBodyEpoch,requestId){
    const cid=signals.endpointId(url);
    if(disposed||!bodyEnabled||revision!==capturedRevision||signals.pageId(location.href)!==cid||!response?.ok
      ||response.url&&signals.endpointId(response.url)!==cid)return;
    let clone;try{clone=response.clone();}catch(_){return;}if(!clone.body)return;
    const collector=signals.createCollector({url,sourceEpoch:capturedEpoch,requestId,startedAt,bodySourceEpoch:capturedBodyEpoch});if(!collector)return;
    const owner={collector,reader:null};active.add(owner);
    const isCurrent=()=>!disposed&&bodyEnabled&&/^[A-Za-z0-9_-]{8,100}:(0|[1-9]\d{0,15})$/.test(capturedBodyEpoch||'')&&capturedBodyEpoch===bodySourceEpoch&&revision===capturedRevision&&active.has(owner)&&signals.pageId(location.href)===cid;
    const text=textLane(collector,isCurrent,capturedBodyEpoch);owner.text=text;
    const promptReady=Promise.resolve(promptRead).then(value=>{if(isCurrent())text.setPrompt(value);});
    try{owner.reader=clone.body.getReader();const decoder=new TextDecoder();for(;;){const {value,done}=await owner.reader.read();
      if(disposed||!bodyEnabled||revision!==capturedRevision||signals.pageId(location.href)!==cid){collector.clear();owner.reader.cancel().catch(()=>{});return;}
      if(done){await promptReady;if(isCurrent())text.flush();break;}const chunk=typeof value==='string'?value:decoder.decode(value,{stream:true});
      for(const frame of collector.push(chunk))send(frame);text.push(chunk);
    }}catch(_){}finally{collector.clear();active.delete(owner);try{owner.reader?.releaseLock();}catch(_){}}
  }
  async function observeQuota(response,owner) {
    const collector=owner.collector,cid=collector.conversationId;
    const current=()=>!disposed&&quotaEnabled&&owner.revision===metadataRevision&&collector.metadataSourceEpoch===metadataSourceEpoch
      &&latestQuota.get(cid)===owner&&signals.pageId(location.href)===cid;
    if(!current()||!response?.ok||response.url&&signals.endpointId(response.url)!==cid){for(const packet of collector.loss())quotaSend(packet);collector.clear();quotas.delete(owner);return;}
    let clone;try{clone=response.clone();}catch(_){return;}if(!clone.body)return;
    try{owner.reader=clone.body.getReader();const decoder=new TextDecoder('utf-8',{fatal:true});for(;;){const value=await owner.reader.read();
      if(!current()){collector.clear();owner.reader.cancel().catch(()=>{});return;}
      if(value.done){for(const packet of collector.finish())quotaSend(packet);break;}
      for(const packet of collector.push(decoder.decode(value.value,{stream:true})))quotaSend(packet);
    }}catch(_){if(current())for(const packet of collector.loss())quotaSend(packet);}finally{collector.clear();quotas.delete(owner);try{owner.reader?.releaseLock();}catch(_){}}
  }
  function fetch(input,init){let url='';try{url=typeof input==='string'?input:input?.url||'';}catch(_){}
    const cid=signals.endpointId(url),method=String(init?.method||input?.method||'GET').toUpperCase();
    if(disposed||!bodyEnabled&&!quotaEnabled||method!=='POST'||!cid||signals.pageId(location.href)!==cid)return original.apply(this,arguments);
    const capturedRevision=revision,startedAt=Date.now(),capturedEpoch=epoch,capturedBodyEpoch=bodySourceEpoch;
    const requestId=crypto.randomUUID();
    const quota=quotaEnabled?signals.createLimitCollector({url,sourceEpoch:capturedEpoch,requestId,startedAt,metadataSourceEpoch}):null;
    const owner=quota?{collector:quota,revision:metadataRevision,reader:null}:null;
    if(owner){latestQuota.set(cid,owner);quotas.add(owner);if(quotas.size>100){const old=quotas.values().next().value;for(const packet of old.collector.loss())quotaSend(packet);old.collector.clear();old.reader?.cancel().catch(()=>{});quotas.delete(old);}for(const packet of quota.begin())quotaSend(packet);while(latestQuota.size>100)latestQuota.delete(latestQuota.keys().next().value);}
    const promptRead=bodyEnabled?signals.readCompletionPrompt(url,init?.body):null;
    return original.apply(this,arguments).then(response=>{observe(response,url,capturedRevision,startedAt,capturedEpoch,promptRead,capturedBodyEpoch,requestId).catch(()=>{});if(owner)observeQuota(response,owner).catch(()=>{});return response;},error=>{if(owner){for(const packet of owner.collector.loss())quotaSend(packet);owner.collector.clear();quotas.delete(owner);}throw error;});
  }
  if(typeof original==='function')window.fetch=fetch;
  function cleanup(){if(disposed)return;disposed=true;revision++;revoke();metadataRevision++;clearQuotas();if(window.fetch===fetch)window.fetch=original;
    window.removeEventListener('chat-watch-stream-config',config);window.removeEventListener('pagehide',cleanup);}
  window.addEventListener('pagehide',cleanup);globalThis.__orchestraClaudeBrowserToolCleanup=cleanup;
})();
