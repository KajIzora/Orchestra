/* Passive native GET observer; body opt-in is required even for native history metadata. With the lane relay on (native_read_relay,
   stated only by the private build's content script while its developer logging flag and the body opt-in are on) and the metadata
   opt-in on (the response states the model and effort), the page's own passive response is also relayed verbatim as LANENATIVE
   console lines: the lane's native read (lib/browser_chat_native_record.js; its bytes field is the body's UTF-16 length). */
(function(){
 'use strict';
 const s=globalThis.__orchestraChatGptHistorySignals;if(!s||!['https://chatgpt.com','https://chat.openai.com'].includes(location.origin)||window.top!==window)return;
 globalThis.__orchestraChatGptHistoryCleanup?.();
 const mainState=globalThis.__orchestraChatGptHistoryMainState||(globalThis.__orchestraChatGptHistoryMainState={source:crypto.randomUUID(),ordinal:0,generation:0,recoveryUsed:false,observed:null}),source=mainState.source;
 let body=false,relay=false,epoch='',metadata=false,metadataEpoch='',ordinal=mainState.ordinal,generation=mainState.generation,owner=null,plural=null,fallback=null,singularAllowed=true,disposed=false,page=s.page(location.href)?.cid||'',fetchWrapped=null,xhrOpen=null,xhrSend=null,xhrNativeOpen=null,xhrNativeSend=null;
 const valid=e=>/^[A-Za-z0-9_-]{8,100}:(0|[1-9]\d{0,15})$/.test(e||'');
 const cancel=r=>{try{r.cancel()?.catch?.(()=>{});}catch(_){}};
 const inScope=o=>!disposed&&body&&o.epoch===epoch&&s.page(location.href)?.cid===o.cid&&o.generation===generation;
 const current=o=>inScope(o)&&(o===plural||o===fallback);
 const stop=o=>{if(o?.reader)cancel(o.reader);o?.controller?.abort();};
 const withdraw=()=>{emit(owner,'source_loss');owner=null;};
 function emit(o,kind,projection){if(!o)return;const p={provider:'chatgpt',surface:'chat',source:s.SOURCE,conversation_id:o.cid,url:o.url,source_epoch:source,
  request_id:o.id,request_sequence:o.ordinal,generation_sequence:o.generation,request_started_at:o.started,t:Date.now(),body_source_epoch:o.epoch,body_consent:true,
  event_kind:kind,acquisition:o.acquisition,source_available:kind!=='source_loss',history_only:true,lifecycle_available:false,...(projection||{})};
  if(projection&&metadata&&o.metadataEpoch===metadataEpoch){p.metadata_consent=true;p.metadata_source_epoch=o.metadataEpoch;}
  const clean=s.normalizePacket(p);if(clean)window.dispatchEvent(new CustomEvent('chat-watch-chatgpt-history',{detail:clean}));}
 function clear(){withdraw();stop(plural);stop(fallback);plural=null;fallback=null;singularAllowed=true;}
 function syncPage(){const cid=s.page(location.href)?.cid||'';if(cid!==page){clear();page=cid;generation++;mainState.generation=generation;}}
 function config(e){const d=e?.detail||{},next=d.bodyEnabled===true&&valid(d.body_source_epoch);if(next!==body||d.body_source_epoch!==epoch)clear();
  body=next;epoch=valid(d.body_source_epoch)?d.body_source_epoch:'';metadata=d.metadata_consent===true&&valid(d.metadata_source_epoch);metadataEpoch=valid(d.metadata_source_epoch)?d.metadata_source_epoch:'';relay=next&&metadata&&d.native_read_relay===true;syncPage();}
 window.addEventListener('chat-watch-stream-config',config);
 function capture(raw,method,observer=false){if(disposed)return null;syncPage();if(s.generationEndpoint(raw,method,location.href)){clear();generation++;mainState.generation=generation;return null;}
  const native=s.endpoint(raw,method,location.href),endpoint=native||(!observer&&s.singularEndpoint(raw,method,location.href));if(!endpoint)return null;
  const request=new URL(raw,location.href).href;
  if(!body){if(native)mainState.observed={url:request,cid:endpoint.conversation_id,generation};return null;}
  mainState.observed=null;
  if(native||singularAllowed)withdraw();
  const o={cid:endpoint.conversation_id,url:endpoint.url,request,singular:!native,epoch,metadataEpoch:metadata?metadataEpoch:'',
   id:crypto.randomUUID(),generation,started:Date.now(),acquisition:observer?'observer-retained-read':'passive-native-request'};
  if(o.singular){
   stop(fallback);fallback=o;
   if(plural)o.pluralId=plural.id;
  }else{
   stop(plural);plural=o;singularAllowed=false;
   // A completed singular read or one already paired with another plural cannot serve this request.
   if(fallback&&(fallback.pluralId||fallback.projection)){stop(fallback);fallback=null;}
   if(fallback)fallback.pluralId=o.id;
  }
  return o;
 }
 function announce(o){
  if(owner===o)return;
  withdraw();owner=o;o.ordinal=++ordinal;mainState.ordinal=ordinal;
  emit(o,'request_start');
 }
 // Only a plural 404 can release an overlapping singular read. Announcing the plural
 // at that edge would make an older fallback fail the store's native clock fence.
 function publish(o){
  if(!current(o)||!o.projection||o.singular&&!singularAllowed)return;
  if(o===plural)stop(fallback);
  plural=null;fallback=null;announce(o);
  emit(o,'history_response',o.projection);
 }
 function fail(o,missingPlural=false){
  if(!current(o))return;
  if(owner===o)withdraw();
  if(o===fallback){fallback=null;return;}
  plural=null;singularAllowed=missingPlural;
  if(missingPlural){if(fallback?.pluralId===o.id&&fallback.projection)publish(fallback);}
  else{stop(fallback);fallback=null;}
 }
 // The page's own passive response, verbatim, for the lane (header): never Chat Watch's own retained read. Only a request made
 // under the current metadata opt-in, and in chunks that end on a code point boundary (no surrogate pair is split across lines).
 async function relayRead(o,status,text){try{if(o.singular||!relay||!metadata||o.metadataEpoch!==metadataEpoch||o.acquisition!=='passive-native-request'||typeof text!=='string'||!text)return;const at=Date.now();
  const sha=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text)))).map(b=>b.toString(16).padStart(2,'0')).join(''),u=new URL(o.request);
  if(!inScope(o)||!relay||!metadata||o.metadataEpoch!==metadataEpoch)return;
  const chunks=[];for(let i=0;i<text.length;){let j=Math.min(text.length,i+60000);const c=text.charCodeAt(j-1);if(j<text.length&&c>=0xD800&&c<=0xDBFF)j-=1;chunks.push(text.slice(i,j));i=j;}
  const id='nr'+at.toString(36)+Math.random().toString(36).slice(2,6),log=t=>window.dispatchEvent(new CustomEvent('chat-watch-console-log',{detail:{method:'info',text:t,timestamp:new Date().toISOString()}}));
  log('LANENATIVE '+id+' meta '+chunks.length+' '+JSON.stringify({provider:'chatgpt',conversation_id:o.cid,page_url:location.href,request_path:u.pathname+u.search,status,
   t_request_ms:o.started,t_response_ms:at,bytes:text.length,sha256:sha,acquisition:o.acquisition}));
  chunks.forEach((chunk,i)=>log('LANENATIVE '+id+' '+i+' '+chunk));}catch(_){}}
 function consume(o,text,status){if(!current(o))return;void relayRead(o,status,text);
  try{const parsed=JSON.parse(text),reader=o.singular?s.projectSingular:s.project;
   o.projection=reader(parsed,o.cid,{bodyAllowed:true,metadataAllowed:metadata&&o.metadataEpoch===metadataEpoch});
   if(o.projection){publish(o);return;}
  }catch(_){}
  fail(o);
 }
 function responseMatches(o,url){return url?!!(o.singular?s.singularEndpoint:s.endpoint)(url,'GET',location.href):!o.singular;}
 async function observe(response,o){if(!current(o))return;
  if(!response||!responseMatches(o,response.url)){fail(o);return;}
  if(!response.ok||o.singular&&response.status!==200){fail(o,!o.singular&&response.status===404);return;}
  if(!o.singular)announce(o);
  let reader,timer,timedOut=false;try{reader=response.clone().body?.getReader();if(!reader){fail(o);return;}o.reader=reader;let text='',size=0;const decode=new TextDecoder('utf-8',{fatal:true});
   timer=setTimeout(()=>{timedOut=true;cancel(reader);},10000);
   for(;;){const item=await reader.read();if(item.done)break;if(!current(o))return;size+=item.value.byteLength;if(size>s.CAPS.response){fail(o);return;}text+=decode.decode(item.value,{stream:true});}
   text+=decode.decode();if(timedOut)fail(o);else consume(o,text,response.status);
  }catch(_){fail(o);}finally{clearTimeout(timer);if(reader){o.reader=null;cancel(reader);}}}
 const fetchNative=window.fetch;if(typeof fetchNative==='function')window.fetch=fetchWrapped=function(input,init){let url='';try{url=typeof input==='string'?input:input instanceof URL?input.href:input?.url||'';}catch(_){}
  const o=capture(url,init?.method||input?.method||'GET'),promise=fetchNative.apply(this,arguments);
  if(o)promise.then(r=>{void observe(r,o);},()=>fail(o));return promise;};
 const XHR=window.XMLHttpRequest;if(XHR?.prototype){const open=xhrNativeOpen=XHR.prototype.open,send=xhrNativeSend=XHR.prototype.send;
  XHR.prototype.open=xhrOpen=function(method,url){this.__orchestraChatGptHistory={method,url};return open.apply(this,arguments);};
  XHR.prototype.send=xhrSend=function(){const request=this.__orchestraChatGptHistory,o=request&&capture(request.url,request.method);
   if(o)this.addEventListener('loadend',()=>{try{if(!current(o))return;
    if(!responseMatches(o,this.responseURL)){fail(o);return;}
    if(this.status<200||this.status>=300||o.singular&&this.status!==200){fail(o,!o.singular&&this.status===404);return;}
    if(this.responseType&&this.responseType!=='text'){fail(o);return;}
    if(!o.singular)announce(o);
    const t=this.responseText;if(t.length<=s.CAPS.response&&new TextEncoder().encode(t).length<=s.CAPS.response)consume(o,t,this.status);
    else fail(o);
   }catch(_){fail(o);}},{once:true});return send.apply(this,arguments);};}
 // A cold page can request history before known opt-in. At most one cookie-only retained read,
 // only to the already observed exact native endpoint and independently current DOM pair.
 function recover(){const seen=mainState.observed;if(disposed||!body||owner||plural||fallback||mainState.recoveryUsed||typeof fetchNative!=='function'||typeof AbortController!=='function'
   ||!seen||seen.cid!==s.page(location.href)?.cid||seen.generation!==generation||!s.endpoint(seen.url,'GET',location.href)||!s.projectDOMPair(globalThis.document,location.href))return;
  mainState.recoveryUsed=true;const o=capture(seen.url,'GET',true);if(!o)return;
  const controller=o.controller=new AbortController(),deadline=setTimeout(()=>controller.abort(),10000);
  // No native auth/header extraction, guessed endpoint, model turn or retry.
  let pending;try{pending=fetchNative.call(window,seen.url,{method:'GET',credentials:'same-origin',cache:'no-store',signal:controller.signal});}catch(_){clearTimeout(deadline);fail(o);return;}
  Promise.resolve(pending)
   .then(r=>observe(r,o),()=>fail(o)).finally(()=>{clearTimeout(deadline);o.controller=null;});
 }
 const timer=setInterval(()=>{syncPage();recover();},1000);function cleanup(){clear();disposed=true;clearInterval(timer);
  if(window.fetch===fetchWrapped)window.fetch=fetchNative;
  if(XHR?.prototype.open===xhrOpen)XHR.prototype.open=xhrNativeOpen;if(XHR?.prototype.send===xhrSend)XHR.prototype.send=xhrNativeSend;
  window.removeEventListener('chat-watch-stream-config',config);window.removeEventListener('pagehide',cleanup);}

 window.addEventListener('pagehide',cleanup);globalThis.__orchestraChatGptHistoryCleanup=cleanup;
})();
