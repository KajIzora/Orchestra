/* Passive native history observer: never fetches, starts a generation, or declares completion. */
(function () {
  'use strict';
  const signals=globalThis.__orchestraGeminiHistorySignals;
  if (!signals || location.origin !== 'https://gemini.google.com' || window.top !== window) return;
  let allowed=false,epoch='',ordinal=0,generation=0,page=signals.pageId(location.href),binding=null,blocked=false,active=null,disposed=false;
  const sourceEpoch=crypto.randomUUID(),readers=new Set();
  const requestForm=/^application\/x-www-form-urlencoded(?:\s*;\s*charset=utf-8)?$/i;
  let pendingRequest=null;
  let generationStarted=false,relayStopAcknowledgement=false,pendingStop=null;
  const acknowledgedStops=new Map();
  function cancelReader(reader){try{reader.cancel()?.catch?.(()=>{});}catch(_){}}
  const current=owner=>!disposed && allowed && owner.epoch===epoch && owner.page===signals.pageId(location.href)
    && owner.generation===generation && (owner.kind!=='history' || !blocked || !!binding);
  function send(owner,eventKind,content=null) {
    if (!owner) return;
    const p={provider:'gemini',surface:'chat',source:signals.SOURCE,conversation_id:owner.page,url:owner.identity.page_url,
      source_epoch:sourceEpoch,body_source_epoch:owner.epoch,request_id:owner.identity.request_id,request_sequence:owner.ordinal,
      generation_sequence:owner.generation,request_started_at:owner.started,t:Date.now(),event_kind:eventKind,
      stream_optin:eventKind!=='source_loss',body_consent:true,source_available:eventKind!=='source_loss',history_only:true,lifecycle_available:false,...(content||{})};
    if (signals.normalizePacket(p)) window.dispatchEvent(new CustomEvent('chat-watch-gemini-history',{detail:p}));
  }
  function discardPending(owner=pendingRequest) {
    if(!owner || pendingRequest!==owner)return;
    pendingRequest=null;
    if(owner.requestReader)cancelReader(owner.requestReader);
    if(owner.responseReader)cancelReader(owner.responseReader);
    owner.responseText=null;
  }
  function withdraw() { discardPending();if(active)send(active,'source_loss');active=null;for(const r of readers)cancelReader(r);readers.clear(); }
  function admit(owner) {
    withdraw();owner.ordinal=++ordinal;active=owner;send(owner,'request_start');return owner;
  }
  function clearPendingStop() {
    if(pendingStop?.requestReader)cancelReader(pendingStop.requestReader);
    if(pendingStop?.responseReader)cancelReader(pendingStop.responseReader);
    pendingStop=null;
  }
  function resetStopScope() { clearPendingStop();acknowledgedStops.clear();generationStarted=false; }
  function syncPage() { const next=signals.pageId(location.href);if(next!==page){withdraw();resetStopScope();page=next;binding=null;blocked=false;generation++;}return next; }
  function config(e) { const d=e?.detail||{},next=d.bodyEnabled===true,nextEpoch=/^[A-Za-z0-9_-]{8,100}:(0|[1-9]\d{0,15})$/.test(d.body_source_epoch||'')?d.body_source_epoch:'';
    if(next!==allowed || nextEpoch!==epoch){withdraw();resetStopScope();}
    const relay=d.geminiStopAcknowledgements===true;
    if(relay!==relayStopAcknowledgement)clearPendingStop();
    allowed=next&&!!nextEpoch;relayStopAcknowledgement=relay;epoch=nextEpoch;syncPage(); }
  window.addEventListener('chat-watch-stream-config',config);
  function capture(url,method,body) {
    syncPage();
    if(signals.generationEndpoint(url,method,location.href)) {
      withdraw();clearPendingStop();generation++;binding=null;blocked=true;generationStarted=allowed;
      return allowed ? {kind:'generation',epoch,page,generation} : null;
    }
    if(!allowed || blocked && !binding)return null;
    const identity=signals.requestIdentity(url,method,body,location.href);if(!identity)return null;
    return admit({kind:'history',identity,page:identity.conversation_id,epoch,generation,started:Date.now()});
  }
  function captureStop(url,method,body,input,init) {
    if(pendingStop || !relayStopAcknowledgement && (!allowed || !generationStarted))return null;
    const route=signals.stopRoute(url,method,location.href);
    if(!route)return null;
    const identity=signals.stopIdentity(url,method,body,location.href);
    let requestReader=null;
    if(!identity){
      if(typeof Request!=='function' || !(input instanceof Request) || init?.body!==undefined
        || init?.method!==undefined || init?.headers!==undefined || input.bodyUsed
        || !requestForm.test(input.headers.get('content-type')||''))return null;
      try { requestReader=input.clone().body?.getReader(); } catch (_) { return null; }
      if(!requestReader)return null;
    }
    pendingStop={kind:'stop',identity,route,url,method,epoch,page,generation,requestReader,responseReader:null};
    return pendingStop;
  }
  const currentStop=owner=>pendingStop===owner && !disposed && owner.epoch===epoch
    && owner.page===signals.pageId(location.href) && owner.generation===generation;
  function consumeStop(owner,text) {
    if(!currentStop(owner) || !owner.identity || (binding && binding.native_query_id!==owner.identity.native_query_id)
      || !signals.stopAcknowledged(text))return;
    // Stop activity needs only the typed acknowledgement's owner. It never forwards the response body.
    const ack=relayStopAcknowledgement && signals.normalizeStopAck(owner.identity);
    if(ack)window.dispatchEvent(new CustomEvent('chat-watch-gemini-stop-ack',{detail:ack}));
    if(allowed && generationStarted){
      const queryId=owner.identity.native_query_id;
      acknowledgedStops.delete(queryId);
      acknowledgedStops.set(queryId,owner.generation);
      if(acknowledgedStops.size>signals.CAPS.entries)acknowledgedStops.delete(acknowledgedStops.keys().next().value);
    }
  }
  function captureRequest(input,init,url,method,started) {
    if(!allowed || blocked && !binding || typeof Request!=='function' || !(input instanceof Request)
      || init?.body!==undefined || init?.method!==undefined || init?.headers!==undefined) return null;
    const identity=signals.requestRoute(url,method,location.href);
    if(!identity)return null;
    try {
      if(!requestForm.test(input.headers.get('content-type')||'') || input.bodyUsed)return null;
      const requestReader=input.clone().body?.getReader();
      if(!requestReader)return null;
      discardPending();
      pendingRequest={kind:'history',identity,page:identity.conversation_id,epoch,generation,started,requestReader,responseReader:null,responseText:null};
      return pendingRequest;
    } catch (_) { return null; }
  }
  async function qualifyRequest(owner,url,method) {
    const reader=owner.requestReader;
    const pending=()=>pendingRequest===owner&&current(owner);
    try {
      const text=await readBounded(reader,signals.CAPS.request,pending);
      if(text===null || !pending())return;
      const identity=signals.requestIdentity(url,method,text,location.href);
      if(!identity)return;
      // Transfer only this proven owner's response branch before withdrawing older reads.
      const responseText=owner.responseText;
      owner.responseText=null;
      owner.identity=identity;
      pendingRequest=null;
      admit(owner);
      if(owner.responseReader){
        if(active===owner&&current(owner))readers.add(owner.responseReader);
        else cancelReader(owner.responseReader);
      }
      if(responseText!==null)consume(owner,responseText);
    } catch (_) {} finally {
      cancelReader(reader);owner.requestReader=null;discardPending(owner);
    }
  }
  function consume(owner,text) {
    if(!current(owner) || owner.kind==='history' && active!==owner)return;
    if(owner.kind==='generation') {
      const next=signals.decodeGenerationBinding(text,owner.page);
      if(next){
        if(acknowledgedStops.get(next.native_query_id)<owner.generation)acknowledgedStops.delete(next.native_query_id);
        binding=next;blocked=false;
      }
      return;
    }
    // Only a distinct bound head in this consented document may carry its
    // known stopped ancestors. A reused query loses its earlier acknowledgement.
    const browserStoppedQueryIds=new Set();
    if(binding)for(const [queryId,atGeneration] of acknowledgedStops){
      if(atGeneration<owner.generation && queryId!==binding.native_query_id)browserStoppedQueryIds.add(queryId);
    }
    const content=signals.decodeHistory(text,owner.identity,{browserStoppedQueryIds,currentBinding:binding});
    if(!content || binding && (content.native_query_id!==binding.native_query_id || content.native_response_id!==binding.native_response_id)) {send(owner,'source_loss');active=null;return;}
    send(owner,'history_response',content);
  }
  async function readBounded(reader,cap,stillCurrent) {
    let size=0,text='',timedOut=false;
    const decoder=new TextDecoder('utf-8',{fatal:true});
    const timer=setTimeout(()=>{timedOut=true;cancelReader(reader);},10000);
    try {
      while(stillCurrent()){
        const item=await reader.read();
        if(timedOut || !stillCurrent())return null;
        if(item.done)return text+decoder.decode();
        size+=item.value.byteLength;
        if(size>cap)return null;
        text+=decoder.decode(item.value,{stream:true});
      }
      return null;
    } finally { clearTimeout(timer); }
  }
  // Attach the response clone before the caller can consume the original. A provisional
  // branch stays bounded and cannot be decoded or published before its own request proves.
  async function observe(response,owner,fromRequest=false) {
    const live=()=>current(owner)&&(owner.kind==='generation'||active===owner||fromRequest&&pendingRequest===owner);
    if(!response?.ok || !live())return;
    if(response.url && (owner.kind==='history' ? (fromRequest
      ? signals.requestRoute(response.url,'POST',owner.identity.page_url)?.request_id!==owner.identity.request_id
      : !signals.responseMatches(response.url,owner.identity))
      : !signals.generationEndpoint(response.url,'POST',location.href)))return;
    let reader;
    try {
      reader=response.clone().body?.getReader();if(!reader)return;
      if(fromRequest)owner.responseReader=reader;
      if(!fromRequest || active===owner)readers.add(reader);
      const text=await readBounded(reader,signals.CAPS.response,live);
      if(text===null || !live())return;
      if(fromRequest && pendingRequest===owner)owner.responseText=text;
      else consume(owner,text);
    } catch (_) { if(owner.kind==='history' && active===owner){send(owner,'source_loss');active=null;} }
    finally {
      if(fromRequest)owner.responseReader=null;
      if(reader){readers.delete(reader);cancelReader(reader);}
    }
  }
  function stopResponseMatches(owner,url) {
    return signals.stopRoute(url,'POST',owner.route.page_url)?.request_id===owner.route.request_id;
  }
  async function observeStop(response,owner) {
    const live=()=>currentStop(owner);
    try {
      if(!live() || response?.status!==200 || !stopResponseMatches(owner,response.url))return;
      owner.responseReader=response.clone().body?.getReader();
      if(!owner.responseReader)return;
      const form=owner.requestReader ? readBounded(owner.requestReader,signals.STOP_CAP,live) : null;
      const [body,text]=await Promise.all([form,readBounded(owner.responseReader,signals.STOP_CAP,live)]);
      if(owner.requestReader)owner.identity=signals.stopIdentity(owner.url,owner.method,body,owner.route.page_url);
      consumeStop(owner,text);
    } catch (_) {} finally { if(pendingStop===owner)clearPendingStop(); }
  }
  const nativeFetch=window.fetch;
  if(typeof nativeFetch==='function')window.fetch=function(input,init){
    const started=Date.now();
    let url='';try{url=typeof input==='string'?input:input instanceof URL?input.href:input?.url||'';}catch(_){}
    const method=init?.method||input?.method||'GET',owner=capture(url,method,init?.body);
    const stop=owner?null:captureStop(url,method,init?.body,input,init);
    const candidate=owner||stop?null:captureRequest(input,init,url,method,started);
    let promise;
    try { promise=nativeFetch.apply(this,arguments); }
    catch(error) { if(candidate)discardPending(candidate);if(stop && pendingStop===stop)clearPendingStop();throw error; }
    if(stop)promise.then(response=>{void observeStop(response,stop);},()=>{if(pendingStop===stop)clearPendingStop();});
    const observed=owner||candidate;
    if(observed)promise.then(response=>{void observe(response,observed,!!candidate);},()=>{
      if(candidate)discardPending(candidate);
      if(active===observed){send(observed,'source_loss');active=null;}
    });
    if(candidate)void qualifyRequest(candidate,url,method);
    return promise;
  };
  const XHR=window.XMLHttpRequest;
  if(XHR?.prototype){const open=XHR.prototype.open,sendNative=XHR.prototype.send;
    XHR.prototype.open=function(method,url){this.__orchestraGeminiHistoryRequest={method,url};return open.apply(this,arguments);};
    XHR.prototype.send=function(body){const request=this.__orchestraGeminiHistoryRequest,owner=request&&capture(request.url,request.method,body);
      const stop=!owner&&request&&captureStop(request.url,request.method,body);
      if(stop)this.addEventListener('loadend',()=>{try{if(currentStop(stop) && this.status===200
        && (!this.responseType||this.responseType==='text') && stopResponseMatches(stop,this.responseURL))consumeStop(stop,this.responseText);
      }catch(_){}finally{if(pendingStop===stop)clearPendingStop();}},{once:true});
      if(owner)this.addEventListener('loadend',()=>{try{if(!current(owner) || owner.kind==='history' && active!==owner)return;
        if(this.status>=200&&this.status<300&&(!this.responseType||this.responseType==='text')
        && (!this.responseURL || (owner.kind==='history'?signals.responseMatches(this.responseURL,owner.identity):signals.generationEndpoint(this.responseURL,'POST',location.href)))){
        const text=this.responseText;if(text.length<=signals.CAPS.response && new TextEncoder().encode(text).length<=signals.CAPS.response)consume(owner,text);
      }else if(active===owner){send(owner,'source_loss');active=null;}}catch(_){if(active===owner){send(owner,'source_loss');active=null;}}},{once:true});
      return sendNative.apply(this,arguments);};
  }
  const timer=setInterval(syncPage,1000);
  function cleanup(){withdraw();resetStopScope();disposed=true;clearInterval(timer);window.removeEventListener('chat-watch-stream-config',config);window.removeEventListener('pagehide',cleanup);}
  window.addEventListener('pagehide',cleanup);globalThis.__orchestraGeminiHistoryCleanup=cleanup;
})();
