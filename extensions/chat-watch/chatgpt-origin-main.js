/* The conversation's origin label, read by default (Chat Watch 0.9.52, and the public extension since 0.6.0; Kaj, 2026-11-10: "Read the
   Work marker by default"). A chatgpt.com conversation's own record (the page's GET backend-api/conversations/<id> of the conversation
   it shows) states the conversation's origin at its top level: 'tpp' on a Work-tab conversation (ChatGPT Work in the cloud), null on a
   Chat-tab one (chatgpt-history-signals.js projectOrigin). This page script reads that label, and nothing else, whatever the body
   opt-in: of each such response the page itself receives it reads, inside the page, only the record's top-level conversation_id and
   conversation_origin, and hands the origin to the extension's content script (content-chatgpt.js; content-watch.js in the public
   extension), which states it on that conversation's row. Messages, the title, the model and every other part of the record stay in the
   page here; they leave it only under their own consents (the body and metadata opt-ins, chatgpt-history-main.js). It sends no request
   of its own and retries nothing; a response over the history observer's size cap, one not read within 10 s, one of another
   conversation than the page shows, or one read after the page left that conversation states nothing. */
(function(){
 'use strict';
 const s=globalThis.__orchestraChatGptHistorySignals;
 if(!s||typeof s.projectOrigin!=='function'||!['https://chatgpt.com','https://chat.openai.com'].includes(location.origin)||window.top!==window)return;
 globalThis.__orchestraChatGptOriginCleanup?.();
 // The origins this document has read, by conversation (the latest read of each; a few conversations of one tab's navigations).
 const KEEP=32,kept=new Map(),readers=new Set();
 let disposed=false,fetchWrapped=null,xhrOpen=null,xhrSend=null,xhrNativeOpen=null,xhrNativeSend=null;
 const cancel=r=>{try{r.cancel()?.catch?.(()=>{});}catch(_){}};
 const shown=()=>s.page(location.href);
 // A read is about the conversation the page showed when its request was made, and counts only while the page still shows it.
 const current=o=>!disposed&&shown()?.cid===o.cid;
 function state(cid){const page=shown(),origin=kept.get(cid);if(disposed||!page||page.cid!==cid||typeof origin!=='string')return;
  window.dispatchEvent(new CustomEvent('chat-watch-chatgpt-origin',{detail:{provider:'chatgpt',conversation_id:cid,url:page.url,conversation_origin:origin}}));}
 function capture(raw,method){if(disposed)return null;const endpoint=s.endpoint(raw,method,location.href);return endpoint?{cid:endpoint.conversation_id}:null;}
 function consume(o,text){if(!current(o))return;let parsed;try{parsed=JSON.parse(text);}catch(_){return;}
  const origin=s.projectOrigin(parsed,o.cid);if(!origin)return;
  kept.delete(o.cid);kept.set(o.cid,origin.conversation_origin);while(kept.size>KEEP)kept.delete(kept.keys().next().value);state(o.cid);}
 async function observe(response,o){if(!current(o)||!response?.ok||response.url&&!s.endpoint(response.url,'GET',location.href))return;
  let reader,timer,timedOut=false;try{reader=response.clone().body?.getReader();if(!reader)return;readers.add(reader);let text='',size=0;
   const decode=new TextDecoder('utf-8',{fatal:true});timer=setTimeout(()=>{timedOut=true;cancel(reader);},10000);
   for(;;){const item=await reader.read();if(item.done)break;if(!current(o))return;size+=item.value.byteLength;if(size>s.CAPS.response)return;text+=decode.decode(item.value,{stream:true});}
   text+=decode.decode();if(!timedOut)consume(o,text);
  }catch(_){}finally{clearTimeout(timer);if(reader){readers.delete(reader);cancel(reader);}}}
 // The page's own requests, passed on unchanged (the same promise and response the page gets).
 const fetchNative=window.fetch;if(typeof fetchNative==='function')window.fetch=fetchWrapped=function(input,init){let url='';try{url=typeof input==='string'?input:input instanceof URL?input.href:input?.url||'';}catch(_){}
  const o=capture(url,init?.method||input?.method||'GET'),promise=fetchNative.apply(this,arguments);if(o)promise.then(r=>{void observe(r,o);},()=>{});return promise;};
 const XHR=window.XMLHttpRequest;if(XHR?.prototype){const open=xhrNativeOpen=XHR.prototype.open,send=xhrNativeSend=XHR.prototype.send;
  XHR.prototype.open=xhrOpen=function(method,url){this.__orchestraChatGptOrigin={method,url};return open.apply(this,arguments);};
  XHR.prototype.send=xhrSend=function(){const request=this.__orchestraChatGptOrigin,o=request&&capture(request.url,request.method);
   if(o)this.addEventListener('loadend',()=>{try{if(!current(o)||this.status<200||this.status>=300||this.responseType&&this.responseType!=='text'
     ||this.responseURL&&!s.endpoint(this.responseURL,'GET',location.href))return;const t=this.responseText;
    if(t.length<=s.CAPS.response&&new TextEncoder().encode(t).length<=s.CAPS.response)consume(o,t);}catch(_){}},{once:true});return send.apply(this,arguments);};}
 // The page can read its record before the content script loads (it runs at document idle): it asks for the origin already read for
 // the conversation the page shows, and gets it again.
 const sync=()=>{const page=shown();if(page)state(page.cid);};
 window.addEventListener('chat-watch-chatgpt-origin-sync',sync);
 function cleanup(){disposed=true;for(const r of readers)cancel(r);readers.clear();kept.clear();
  if(window.fetch===fetchWrapped)window.fetch=fetchNative;
  if(XHR?.prototype.open===xhrOpen)XHR.prototype.open=xhrNativeOpen;if(XHR?.prototype.send===xhrSend)XHR.prototype.send=xhrNativeSend;
  window.removeEventListener('chat-watch-chatgpt-origin-sync',sync);window.removeEventListener('pagehide',cleanup);}
 window.addEventListener('pagehide',cleanup);globalThis.__orchestraChatGptOriginCleanup=cleanup;
})();
