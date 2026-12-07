/* Early current-document consent only; no content, credentials or native API requests. */
(function(){'use strict';
 if(!['https://chatgpt.com','https://chat.openai.com'].includes(location.origin)||window.top!==window)return;
 globalThis.__orchestraChatGptConsentCleanup?.();
 let disposed=false,bodyRevision=0,metadataRevision=0,body=false,metadata=false,knownBody=false,knownMetadata=false,lastPage='';
 const BODY='taskAppChatWatchStreamBody',MD='taskAppChatWatchSendMetadata';
 const bodyState=globalThis.__orchestraBrowserBodySource||(globalThis.__orchestraBrowserBodySource={id:crypto.randomUUID(),revision:0,allowed:false,scope:'',known:false});
 const metadataState=globalThis.__orchestraBrowserMetadataSource||(globalThis.__orchestraBrowserMetadataSource={id:crypto.randomUUID(),revision:0,allowed:false,scope:'',known:false});
 // A new chat's draft address (/c/local-chatgpt%3A<uuid>, /c/web:<id> before) names no conversation yet: it is the new-chat page's
 // own scope, so the epochs hold from / to the conversation the new chat takes (an unknown scope taking a known one keeps them;
 // the content script reads the draft the same way).
 function authority(state,allowed){
  const u=new URL(location.href),cid=u.pathname.match(/^\/c\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/?$/i)?.[1]||'',draft=/^\/c\/(?:web|local-chatgpt)(?::|%3a)[^/]+\/?$/i.test(u.pathname),scope='chatgpt:'+(cid||(draft?'/':u.pathname)),known=!!cid;
  if(state.allowed!==allowed||state.scope&&state.scope!==scope&&(state.known||!known))state.revision++;
  Object.assign(state,{allowed,scope,known});return state.id+':'+state.revision;}
 function publish(){if(disposed)return;lastPage=location.origin+location.pathname;globalThis.__orchestraChatGptBootstrapState={page:lastPage,bodyEnabled:body,metadataEnabled:metadata,knownBody,knownMetadata};
  const detail={bodyEnabled:knownBody&&body,body_consent:knownBody&&body,body_source_epoch:authority(bodyState,knownBody&&body),metadata_consent:knownMetadata&&metadata,metadata_source_epoch:authority(metadataState,knownMetadata&&metadata)};
  window.dispatchEvent(new CustomEvent('chat-watch-stream-config',{detail}));}
 function changed(changes,area){if(area!=='local'||disposed)return;if(!changes[BODY]&&!changes[MD])return;
  if(changes[BODY])bodyRevision++;if(changes[MD])metadataRevision++;
  if(changes[BODY]){body=changes[BODY].newValue===true;knownBody=true;}if(changes[MD]){metadata=changes[MD].newValue===true;knownMetadata=true;}publish();}
 chrome.storage.onChanged.addListener(changed);const capturedBody=bodyRevision,capturedMetadata=metadataRevision;
 try{chrome.storage.local.get([BODY,MD],stored=>{if(disposed)return;if(chrome.runtime.lastError){publish();return;}if(capturedBody===bodyRevision){body=stored?.[BODY]===true;knownBody=true;}if(capturedMetadata===metadataRevision){metadata=stored?.[MD]===true;knownMetadata=true;}publish();});}catch(_){publish();}
 const timer=setInterval(()=>{if(lastPage!==location.origin+location.pathname)publish();},250);
 function cleanup(){disposed=true;clearInterval(timer);chrome.storage.onChanged.removeListener(changed);window.removeEventListener('pagehide',cleanup);}
 globalThis.__orchestraChatGptConsentCleanup=cleanup;window.addEventListener('pagehide',cleanup);
})();
