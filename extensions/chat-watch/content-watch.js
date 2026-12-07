'use strict';

(function initializeOrchestraChatWatchContent() {
  const runtime = globalThis.OrchestraChatWatchRuntime;
  if (!runtime) return;

  if (typeof globalThis.__orchestraChatWatchDispose === 'function') {
    globalThis.__orchestraChatWatchDispose();
  }

  const provider = runtime.providerFromUrl(location.href);
  const STOP_LABEL = /\b(stop generating|stop response|stop research|cancel response)\b/i;
  const SEND_LABEL = /\b(send message|send prompt|submit)\b/i;
  const NEEDS_INPUT_LABEL = /^(continue|confirm|allow|approve|choose|select)(\b|$)/i;
  const FAILURE_TEXT = /\b(something went wrong|response failed|unable to generate|network error)\b/i;
  const CHATGPT_RESPONSE_ACTION_LABELS = Object.freeze([
    'Copy response',
    'Good response',
    'Bad response',
  ]);
  const STATE_DEBOUNCE_MS = 350;
  const CONTENT_EMIT_MS = 1200;
  let disposed = false;
  let observer = null;
  let stateTimer = null;
  let lastGenerating = false;
  let lastCompletedTurn = null;
  let trackedConversationId = '';
  let lastSignature = '';
  let cancelPending = false;
  let submissionArmed = false;
  const earlyChatGptConsent=globalThis.__orchestraChatGptBootstrapState||globalThis.__orchestraGrokBootstrapState;
  const ownEarlyChatGptConsent=earlyChatGptConsent?.page===location.origin+location.pathname;
  let streamingEnabled = ownEarlyChatGptConsent&&earlyChatGptConsent.knownBody===true&&earlyChatGptConsent.bodyEnabled===true;
  let streamingChanged = false;
  let metadataEnabled = ownEarlyChatGptConsent&&earlyChatGptConsent.knownMetadata===true&&earlyChatGptConsent.metadataEnabled===true;
  let metadataChanged = false;
  let lastContent = '';
  let lastContentAt = 0;

  const chatgptHistorySignals=globalThis.__orchestraChatGptHistorySignals;
  let chatgptHistoryOwner=null,chatgptHistoryPending=null;
  const chatgptHistoryTuple=p=>JSON.stringify([p.source_epoch,p.body_source_epoch,p.request_id,p.request_sequence,p.request_started_at,p.generation_sequence]);
  function nativeChatGptHumanId(){
    if(!chatgptHistorySignals?.page(location.href))return '';
    const users=Array.from(document.querySelectorAll('[data-message-author-role="user"]')).slice(-1000),id=users.at(-1)?.getAttribute('data-message-id')||'';
    // The 2026-11-09 thread states no message role on its nodes: its latest exchange's key is that exchange's user message id, once
    // the exchange states a turn state and shows its user part (as the private build reads it, content-chatgpt.js).
    if(!users.length){const turn=chatgptHistorySignals.projectDOMTurn?.(document);return turn&&turn.stated&&turn.user>0?turn.key:'';}
    return /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)&&users.filter(e=>e.getAttribute('data-message-id')===id).length===1?id.toLowerCase():'';
  }
  function chatgptHistoryAuthority(){const authority=runtime.bodySource(streamingEnabled,location.href),metadata=runtime.metadataSource(metadataEnabled,location.href);
    const pair=chatgptHistorySignals?.projectDOMPair(document,location.href);
    return {...authority,...metadata,page_url:location.href,native_user_message_id:pair?.user_message_id||'',native_message_id:pair?.chatgpt_current_message_id||'',native_message_pair_source:pair?.chatgpt_message_pair_source||'',
      ...(chatgptHistoryOwner&&chatgptHistoryOwner.body_source_epoch===authority.body_source_epoch
        ? Object.fromEntries(['source_epoch','request_id','request_sequence','request_started_at','generation_sequence'].map(k=>[k,chatgptHistoryOwner[k]])):{}),
      history_source_available:chatgptHistoryOwner?.source_available===true};
  }
  function forwardChatGptHistory(event){try{
    if(disposed||!chatgptHistorySignals)return;
    let p=chatgptHistorySignals.normalizePacket(event?.detail);const authority=runtime.bodySource(streamingEnabled,location.href),metadata=runtime.metadataSource(metadataEnabled,location.href);
    if(!p||chatgptHistorySignals.page(location.href)?.cid!==p.conversation_id||authority.body_consent!==true||p.body_source_epoch!==authority.body_source_epoch)return;
    const old=chatgptHistoryOwner;
    if(p.event_kind==='request_start'){if(old&&old.body_source_epoch===p.body_source_epoch&&(old.source_epoch!==p.source_epoch||p.request_sequence<=old.request_sequence||p.generation_sequence<old.generation_sequence))return;}
    else if(!old||chatgptHistoryTuple(old)!==chatgptHistoryTuple(p)||old.retired===true&&p.event_kind!=='source_loss')return;
    if(metadata.metadata_consent!==true||p.metadata_source_epoch!==metadata.metadata_source_epoch){const{model,native_effort,metadata_source,metadata_source_epoch,...safe}=p;p={...safe,metadata_consent:false};}
    if(p.event_kind==='history_response'){const pair=chatgptHistorySignals.projectDOMPair(document,location.href);if(p.native_user_message_id!==pair?.user_message_id||p.native_message_id!==pair?.chatgpt_current_message_id){chatgptHistoryPending={payload:p,expires:Date.now()+10000};return;}chatgptHistoryPending=null;}else chatgptHistoryPending=null;
    chatgptHistoryOwner={...Object.fromEntries(['source_epoch','body_source_epoch','request_id','request_sequence','request_started_at','generation_sequence','source_available'].map(k=>[k,p[k]])),retired:p.event_kind==='source_loss'};
    chrome.runtime.sendMessage({type:'CHATGPT_NATIVE_HISTORY',payload:p},()=>{try{void chrome.runtime.lastError;}catch(_){}});
  }catch(_){}}
  window.addEventListener('chat-watch-chatgpt-history',forwardChatGptHistory);
  const chatgptHistoryHydrationTimer=chatgptHistorySignals?.page(location.href)&&typeof setInterval==='function'?setInterval(()=>{const pending=chatgptHistoryPending;if(!pending)return;const consent=runtime.bodySource(streamingEnabled,location.href);if(disposed||pending.expires<Date.now()||consent.body_consent!==true||consent.body_source_epoch!==pending.payload.body_source_epoch||chatgptHistoryTuple(chatgptHistoryOwner||{})!==chatgptHistoryTuple(pending.payload)){chatgptHistoryPending=null;return;}const pair=chatgptHistorySignals.projectDOMPair(document,location.href);if(pair?.user_message_id===pending.payload.native_user_message_id&&pair.chatgpt_current_message_id===pending.payload.native_message_id)forwardChatGptHistory({detail:pending.payload});},200):null;
  const chatgptHistoryLeaseTimer=chatgptHistorySignals?.page(location.href)&&typeof setInterval==='function'?setInterval(()=>{if(!disposed&&runtime.bodySource(streamingEnabled,location.href).body_consent===true&&chatgptHistorySignals.projectDOMPair(document,location.href))emitSnapshot(true);},30000):null;
  // The conversation's origin label, as the page's own record states it (chatgpt-origin-main.js): 'tpp' a Work-tab conversation
  // (ChatGPT Work in the cloud), '' a Chat-tab one. It is a label of the conversation, not its content, so it is stated whatever
  // the two switches say, as the development build states it. Kept for the conversation it was read for (this document's latest
  // read of each) and stated on that conversation's row while the page shows it; a page view that has read no record of its
  // conversation states none.
  const chatgptOrigins=new Map();
  function chatgptOriginFor(cid){const origin=cid&&chatgptHistorySignals?.page(location.href)?.cid===cid?chatgptOrigins.get(cid):undefined;
    return typeof origin==='string'?{chatgpt_conversation_origin:origin}:{};}
  function noteChatGptOrigin(event){try{
    if(disposed||!chatgptHistorySignals)return;const d=event?.detail||{},cid=chatgptHistorySignals.page(location.href)?.cid||'';
    if(d.provider!=='chatgpt'||!cid||d.conversation_id!==cid||typeof d.conversation_origin!=='string'||!/^[a-z_]{0,32}$/.test(d.conversation_origin))return;
    const changed=chatgptOrigins.get(cid)!==d.conversation_origin;
    chatgptOrigins.delete(cid);chatgptOrigins.set(cid,d.conversation_origin);
    while(chatgptOrigins.size>32)chatgptOrigins.delete(chatgptOrigins.keys().next().value);
    if(changed)scheduleSnapshot(true);
  }catch(_){}}
  window.addEventListener('chat-watch-chatgpt-origin',noteChatGptOrigin);
  // The page can read its record before this script loads (it runs at document idle): the page script states again what it read.
  function requestChatGptOrigin(){try{if(!disposed&&chatgptHistorySignals?.page(location.href))window.dispatchEvent(new CustomEvent('chat-watch-chatgpt-origin-sync'));}catch(_){}}

  const grokHistorySignals=globalThis.__orchestraGrokHistorySignals;
  let grokHistoryOwner=null,grokHistoryPending=null,grokHistoryQueue=Promise.resolve();
  const grokHistoryTuple=p=>JSON.stringify([p.source_epoch,p.body_source_epoch,p.request_id,p.request_sequence,p.request_started_at,p.generation_sequence]);
  function grokHistoryDOM(){const permission=runtime.bodySource(streamingEnabled,location.href),pair=permission.body_consent===true?grokHistorySignals?.projectDOMPair(document,location.href):null;
    return {grok_native_dom_pair:pair||null,grok_history_document_epoch:grokHistoryOwner?.source_epoch||'',
      grok_history_source_available:grokHistoryOwner?.source_available===true&&grokHistoryOwner.retired!==true};}
  function grokHistoryAuthority(){return {...runtime.bodySource(streamingEnabled,location.href),...runtime.metadataSource(metadataEnabled,location.href),page_url:location.href,...grokHistoryDOM(),
    ...(grokHistoryOwner?Object.fromEntries(['source_epoch','request_id','request_sequence','request_started_at','generation_sequence','source_available'].map(k=>[k,grokHistoryOwner[k]])):{} )};}
  function forwardGrokHistory(event){try{
    if(disposed||!grokHistorySignals)return;let p=grokHistorySignals.normalizePacket(event?.detail),authority=runtime.bodySource(streamingEnabled,location.href),md=runtime.metadataSource(metadataEnabled,location.href);
    if(!p||grokHistorySignals.page(location.href)?.url!==p.url||authority.body_consent!==true||p.body_source_epoch!==authority.body_source_epoch)return;
    const old=grokHistoryOwner;
    if(p.event_kind==='request_start'){if(old&&old.body_source_epoch===p.body_source_epoch&&(old.source_epoch!==p.source_epoch||p.request_sequence<=old.request_sequence||p.generation_sequence<old.generation_sequence))return;}
    else if(!old||grokHistoryTuple(old)!==grokHistoryTuple(p)||old.retired&&p.event_kind!=='source_loss')return;
    if(md.metadata_consent!==true||md.metadata_source_epoch!==p.metadata_source_epoch){const{reported_response_model,native_requested_model,native_requested_effort,native_request_metadata_alias,metadata_source,metadata_source_epoch,...safe}=p;p={...safe,metadata_consent:false};}
    if(p.event_kind==='history_response'){const pair=grokHistorySignals.projectDOMPair(document,location.href);
      if(pair?.native_query_id!==p.native_query_id||pair.native_response_id!==p.native_response_id||pair.native_prompt!==p.prompt){grokHistoryPending={payload:p,expires:Date.now()+10000};return;}}
    grokHistoryPending=null;grokHistoryOwner={...Object.fromEntries(['source_epoch','body_source_epoch','request_id','request_sequence','request_started_at','generation_sequence','source_available'].map(k=>[k,p[k]])),retired:p.event_kind==='source_loss'};
    // Snapshot acknowledgement orders independent DOM receipt ahead of the history
    // POST; a history response never supplies its own current-query fallback.
    grokHistoryQueue=grokHistoryQueue.catch(()=>{}).then(async()=>{
      if(disposed||grokHistoryTuple(grokHistoryOwner||{})!==grokHistoryTuple(p)||runtime.bodySource(streamingEnabled,location.href).body_source_epoch!==p.body_source_epoch)return;
      const snap=collectSnapshot(),payload={url:location.href,title:snap.title||'',provider:'grok',conversation_id:p.conversation_id,
        ...runtime.bodySource(streamingEnabled,location.href),...runtime.metadataSource(metadataEnabled,location.href),...grokHistoryDOM(),generating:!!snap.generating,failure_signal:!!snap.failure_signal};
      const ok=await new Promise(resolve=>chrome.runtime.sendMessage({type:'CHAT_WATCH_STATE',payload},r=>{try{resolve(!chrome.runtime.lastError&&r?.ok===true);}catch(_){resolve(false);}}));
      if(!ok||disposed||grokHistoryTuple(grokHistoryOwner||{})!==grokHistoryTuple(p)||runtime.bodySource(streamingEnabled,location.href).body_source_epoch!==p.body_source_epoch)return;
      return new Promise(resolve=>chrome.runtime.sendMessage({type:'GROK_NATIVE_HISTORY',payload:p},()=>{try{void chrome.runtime.lastError;}catch(_){}resolve();}));
    });
  }catch(_){}}
  window.addEventListener('chat-watch-grok-history',forwardGrokHistory);
  const grokHistoryHydrationTimer=grokHistorySignals?.page(location.href)&&typeof setInterval==='function'?setInterval(()=>{
    const pending=grokHistoryPending;if(!pending)return;if(disposed||pending.expires<Date.now()||runtime.bodySource(streamingEnabled,location.href).body_source_epoch!==pending.payload.body_source_epoch||grokHistoryTuple(grokHistoryOwner||{})!==grokHistoryTuple(pending.payload)){grokHistoryPending=null;return;}
    const pair=grokHistorySignals.projectDOMPair(document,location.href);if(pair?.native_query_id===pending.payload.native_query_id&&pair.native_response_id===pending.payload.native_response_id&&pair.native_prompt===pending.payload.prompt)forwardGrokHistory({detail:pending.payload});},200):null;
  const grokHistoryLeaseTimer=grokHistorySignals?.page(location.href)&&typeof setInterval==='function'?setInterval(()=>{if(!disposed&&runtime.bodySource(streamingEnabled,location.href).body_consent===true&&grokHistorySignals.projectDOMPair(document,location.href))emitSnapshot(true);},30000):null;
  if(grokHistorySignals?.page(location.href))window.dispatchEvent(new CustomEvent('chat-watch-grok-history-ready',{detail:{}}));

  const geminiHistorySignals=globalThis.__orchestraGeminiHistorySignals;
  const GEMINI_HISTORY_HYDRATION_MS=10000, GEMINI_HISTORY_MAX_SOURCE_AGE_MS=75000;
  let geminiHistoryOwner=null;

  const geminiUsageHeartbeat = globalThis.__orchestraGeminiUsageBridge?.createHeartbeat({
    currentUrl: () => location.href,
    metadataEnabled: () => metadataEnabled,
    snapshot: () => emitSnapshot(true),
  });
  const geminiHistoryLeaseTimer=geminiHistorySignals&&location.origin==='https://gemini.google.com'&&typeof setInterval==='function'?setInterval(()=>{if(!disposed&&runtime.bodySource(streamingEnabled,location.href).body_consent===true&&geminiHistorySignals.projectDOMCompletion(document,location.href))emitSnapshot(true);},30000):null;
  const geminiHistoryTuple=p=>JSON.stringify([p.source_epoch,p.body_source_epoch,p.request_id,p.request_sequence,p.request_started_at,p.generation_sequence]);
  const geminiHistoryConsent=()=>runtime.bodySource(streamingEnabled, location.href);

  function nativeGeminiQueryId(){
    if(!geminiHistorySignals?.pageId(location.href))return '';
    const elements=Array.from(document.querySelectorAll('[id^="message-content-id-r_"]')).slice(-1000);
    const id=elements.at(-1)?.getAttribute('id')||'';
    return /^message-content-id-r_[0-9a-f]{16}$/.test(id)?id.slice('message-content-id-'.length):'';
  }
  function geminiHistoryAuthority(){
    const authority=geminiHistoryConsent(),owner=geminiHistoryOwner;
    const owned=owner && owner.packet.body_source_epoch===authority.body_source_epoch
      && geminiHistorySignals?.pageId(location.href)===owner.packet.conversation_id;
    return {...authority,page_url:location.href,native_query_id:nativeGeminiQueryId(),
      ...(geminiHistorySignals?.projectDOMCompletion(document,location.href)||{}),
      ...(owned ? Object.fromEntries(['source_epoch','request_id','request_sequence','request_started_at','generation_sequence'].map(k=>[k,owner.packet[k]])) : {}),
      history_source_available:!!owned && !owner.retired};
  }

  function geminiHistoryCurrent(owner){
    if(disposed || geminiHistoryOwner!==owner || owner.retired)return false;
    const authority=geminiHistoryConsent(),packet=owner.packet;
    return authority.body_consent===true && packet.body_source_epoch===authority.body_source_epoch
      && geminiHistorySignals.pageId(location.href)===packet.conversation_id;
  }

  function retireGeminiHistory(owner=geminiHistoryOwner){
    if(!owner)return;
    owner.retired=true;
    owner.start=null;
    owner.response=null;
  }

  function sendGeminiHistoryMessage(type,payload){
    return new Promise(resolve=>{
      try {
        chrome.runtime.sendMessage({type,payload},response=>{
          try { resolve(!chrome.runtime.lastError && response?.ok === true && (type === 'CHAT_WATCH_STATE'
            ? response.gemini_history_snapshot_accepted === true : response.gemini_history_forwarded === true)); }
          catch (_) { resolve(false); }
        });
      } catch (_) { resolve(false); }
    });
  }

  function currentGeminiHistoryPair(){
    const pair=geminiHistorySignals?.projectDOMCompletion(document,location.href);
    return pair && pair.gemini_completion_query_id===nativeGeminiQueryId() ? pair : null;
  }

  function geminiHistoryPairMatches(pair,query,response){
    return !!pair && pair.gemini_completion_query_id===query && pair.gemini_completion_response_id===response;
  }

  function acknowledgeGeminiHistorySnapshot(packet,pair){
    const snapshot=collectSnapshot();
    if(snapshot.provider!=='gemini' || snapshot.conversation_id!==packet.conversation_id || snapshot.generating
      || snapshot.failure_signal || !geminiHistoryPairMatches(snapshot,pair.gemini_completion_query_id,pair.gemini_completion_response_id))return null;
    return sendGeminiHistoryMessage('CHAT_WATCH_STATE',{...snapshot,gemini_history_snapshot_receipt_requested:true});
  }

  // A cold history read can precede the page's ready snapshot. Its own reply
  // cannot establish the current turn: wait for the independent DOM pair and
  // acknowledge a snapshot before each history packet. Keep the native clocks.
  async function hydrateGeminiHistory(){
    const owner=geminiHistoryOwner;
    if(!owner || owner.retired || !owner.start && !owner.response)return;
    if(!geminiHistoryCurrent(owner)){retireGeminiHistory(owner);return;}
    const now=Date.now();
    if(owner.response && now-owner.response.t>GEMINI_HISTORY_HYDRATION_MS)owner.response=null;
    const packet=owner.start || owner.response;
    if(!packet || owner.sending || owner.retryAt>now)return;
    if(packet.t>now || now-packet.t>GEMINI_HISTORY_HYDRATION_MS
      || now-packet.request_started_at>GEMINI_HISTORY_MAX_SOURCE_AGE_MS){retireGeminiHistory(owner);return;}
    const pair=currentGeminiHistoryPair();
    if(!pair)return;
    const starting=packet.event_kind==='request_start';
    if(!starting && !geminiHistoryPairMatches(pair,packet.native_query_id,packet.native_response_id))return;

    owner.sending=true;
    let started=false;
    try {
      const receipt=acknowledgeGeminiHistorySnapshot(packet,pair);
      if(!receipt)return; // An ordinary busy or still-loading pane can become ready.
      if(!await receipt){owner.retryAt=Date.now()+500;return;}
      if(!geminiHistoryCurrent(owner))return;
      const current=starting ? owner.start : owner.response;
      const age=Date.now()-packet.t;
      if(current!==packet || age<0 || age>GEMINI_HISTORY_HYDRATION_MS || Date.now()-packet.request_started_at>GEMINI_HISTORY_MAX_SOURCE_AGE_MS)return;
      if(!geminiHistoryPairMatches(currentGeminiHistoryPair(),pair.gemini_completion_query_id,pair.gemini_completion_response_id))return;
      const accepted=await sendGeminiHistoryMessage('GEMINI_NATIVE_HISTORY',packet);
      if(!geminiHistoryCurrent(owner))return;
      if(!accepted){retireGeminiHistory(owner);return;}
      if(starting){owner.start=null;started=true;}
      else owner.response=null;
    } catch (_) { retireGeminiHistory(owner); }
    finally { owner.sending=false; }
    if(started && owner.response)void hydrateGeminiHistory();
  }

  function forwardGeminiHistory(event){
    if(disposed || !geminiHistorySignals)return;
    try {
      const packet=geminiHistorySignals?.normalizePacket(event?.detail),authority=geminiHistoryConsent();
      if(!packet || geminiHistorySignals.pageId(location.href)!==packet.conversation_id
        || authority.body_consent!==true || packet.body_source_epoch!==authority.body_source_epoch)return;
      const owner=geminiHistoryOwner,old=owner?.packet;
      if(packet.event_kind==='request_start'){
        if(old && old.body_source_epoch===packet.body_source_epoch && (old.source_epoch!==packet.source_epoch
          || packet.request_sequence<=old.request_sequence || packet.generation_sequence<old.generation_sequence))return;
        retireGeminiHistory(owner);
        geminiHistoryOwner={packet,start:packet,response:null,sending:false,retired:false,responseSeen:false};
      }else{
        if(!old || geminiHistoryTuple(old)!==geminiHistoryTuple(packet))return;
        if(packet.event_kind==='source_loss'){
          retireGeminiHistory(owner);
          void sendGeminiHistoryMessage('GEMINI_NATIVE_HISTORY',packet);
          return;
        }
        if(owner.retired || owner.responseSeen)return;
        owner.responseSeen=true;
        owner.response=packet;
      }
      void hydrateGeminiHistory();
    } catch (_) {}
  }
  const geminiHistoryHydrationTimer=geminiHistorySignals&&location.origin==='https://gemini.google.com'
    && typeof setInterval==='function' ? setInterval(hydrateGeminiHistory,200) : null;
  window.addEventListener('chat-watch-gemini-history',forwardGeminiHistory);

  function isVisible(element) {
    if (!element || !element.isConnected) return false;
    const style = getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function accessibleLabel(element) {
    return [
      element.getAttribute('aria-label'),
      element.getAttribute('title'),
      element.textContent,
    ]
      .filter((value) => typeof value === 'string')
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 160);
  }

  function visibleElements(selector) {
    return Array.from(document.querySelectorAll(selector)).filter(isVisible);
  }

  // ChatGPT's own Stop control, shown from the send until the reply ends (2026-11-09: aria-label "Stop"; earlier "Stop streaming"),
  // as the private build reads it (content-chatgpt.js chatgptStopShown): a visible button in the thread's composer
  // (form[data-chatgpt-composer]) stating data-testid stop-button or one of those labels, never one inside an exchange (a reply's own
  // action bar, such as a playing Read aloud) or a dialog (the floating chat); a page with no composer form reads any such button
  // outside those.
  const CHATGPT_STOP_LABEL = /^stop(?: (?:generating|streaming|response|answering))?$/i;
  function chatGptComposers() {
    return Array.from(document.querySelectorAll('[data-chatgpt-composer]')).filter((composer) => !composer.closest('[role="dialog"], dialog'));
  }
  function chatGptStopControl(button, composers = chatGptComposers()) {
    if (!button || !isVisible(button) || button.closest('[role="dialog"], dialog') || button.closest('[data-turn-key]')) return false;
    if (composers.length && !composers.some((composer) => composer.contains(button))) return false;
    const label = String(button.getAttribute('aria-label') || button.textContent || button.getAttribute('title')
      || button.getAttribute('data-testid') || '').replace(/\s+/g, ' ').trim();
    return button.getAttribute('data-testid') === 'stop-button' || CHATGPT_STOP_LABEL.test(label);
  }
  function chatGptStopShown() {
    const composers = chatGptComposers();
    return (composers.length ? composers.flatMap((composer) => Array.from(composer.querySelectorAll('button')))
      : Array.from(document.querySelectorAll('button'))).some((button) => chatGptStopControl(button, composers));
  }
  // The latest exchange of the 2026-11-09 thread (chatgpt-history-signals.js projectDOMTurn), or null on any other page.
  function chatGptStatedTurn() {
    if (provider?.id !== 'chatgpt') return null;
    const turn = chatgptHistorySignals?.projectDOMTurn?.(document);
    return turn && turn.stated ? turn : null;
  }

  function detectGenerating() {
    if (visibleElements('[aria-busy="true"], [role="progressbar"], progress').length) return true;
    // ChatGPT: its Stop control, or the 2026-11-09 thread's latest exchange stating in_progress (the reply in flight, even at a
    // moment the page shows no Stop).
    if (provider?.id === 'chatgpt' && (chatGptStatedTurn()?.state === 'in_progress' || chatGptStopShown())) return true;
    return visibleElements('button').some((button) => STOP_LABEL.test(accessibleLabel(button)));
  }

  function detectNeedsInput(generating) {
    if (generating) return false;
    return visibleElements('[role="dialog"] button, [role="alertdialog"] button')
      .some((button) => NEEDS_INPUT_LABEL.test(accessibleLabel(button)));
  }

  function detectFailure() {
    return visibleElements('[role="alert"], [aria-live="assertive"]')
      .some((element) => FAILURE_TEXT.test(accessibleLabel(element)));
  }

  function chatGptTurnAnchors() {
    if (!provider || provider.id !== 'chatgpt') {
      return { latestTurn: null, completedTurn: null };
    }
    const turns = visibleElements('[data-testid^="conversation-turn-"]')
      .map((element) => {
        const match = String(element.getAttribute('data-testid') || '')
          .match(/^conversation-turn-(\d+)$/i);
        return {
          element,
          turn: match ? Number.parseInt(match[1], 10) : null,
          assistant: Boolean(element.querySelector('[data-message-author-role="assistant"]')),
        };
      })
      .filter((item) => Number.isInteger(item.turn));
    const latestTurn = turns.reduce(
      (latest, item) => Math.max(latest, item.turn),
      -1
    );
    const latestAssistant = [...turns]
      .reverse()
      .find((item) => item.assistant && item.turn === latestTurn);
    if (!latestAssistant) {
      return {
        latestTurn: latestTurn >= 0 ? latestTurn : null,
        completedTurn: null,
      };
    }
    const labels = new Set(
      Array.from(latestAssistant.element.querySelectorAll('button'))
        .filter(isVisible)
        .map((button) =>
          String(
            button.getAttribute('aria-label') ||
            button.textContent ||
            button.getAttribute('title') ||
            ''
          ).replace(/\s+/g, ' ').trim()
        )
    );
    const completed = CHATGPT_RESPONSE_ACTION_LABELS.every((label) => labels.has(label));
    return {
      latestTurn,
      completedTurn: completed ? latestAssistant.turn : null,
    };
  }

  function assistantText(snapshot) {
    if (!streamingEnabled || !provider) return '';
    if (provider.id === 'chatgpt' && Number.isInteger(snapshot && snapshot.latest_turn)) {
      const currentTurn = document.querySelector(
        `[data-testid="conversation-turn-${snapshot.latest_turn}"]`
      );
      const currentAssistant =
        currentTurn && currentTurn.querySelector('[data-message-author-role="assistant"]');
      if (!currentAssistant || !isVisible(currentAssistant)) return '';
      return String(currentAssistant.innerText || currentAssistant.textContent || '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 100000);
    }
    const selectors = {
      chatgpt: '[data-message-author-role="assistant"]',
      claude: '[data-is-streaming], [data-testid*="assistant"], [data-message-author-role="assistant"]',
      gemini: 'message-content, .model-response-text',
      grok: '.response-content-markdown, [data-testid*="assistant"]',
    };
    const nodes = visibleElements(selectors[provider.id] || '');
    const node = nodes[nodes.length - 1];
    if (!node) return '';
    return String(node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 100000);
  }

  function currentUserPrompt() {
    if (!streamingEnabled || !provider) return '';
    const selectors = {
      chatgpt: '[data-message-author-role="user"]',
      claude: '[data-testid*="user"], [data-message-author-role="user"]',
      gemini: 'user-query, [data-message-author-role="user"]',
      grok: '[data-testid*="user"], [data-message-author-role="user"]',
    };
    const nodes = visibleElements(selectors[provider.id] || '');
    const node = nodes[nodes.length - 1];
    if (!node) return '';
    return String(node.innerText || node.textContent || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 10000);
  }

  function sendMessage(message) {
    if (disposed) return;
    try {
      chrome.runtime.sendMessage(message, () => {
        try {
          if (chrome.runtime.lastError && /context invalidated/i.test(chrome.runtime.lastError.message || '')) {
            dispose();
          }
        } catch (_) {
          dispose();
        }
      });
    } catch (_) {
      dispose();
    }
  }

  const geminiDOMBody = geminiHistorySignals?.createDOMBodyReader(document, isVisible);
  function maybeSendAssistantContent(snapshot, final) {
    if (!streamingEnabled || !provider) return;
    const now = Date.now();
    if (provider.id === 'gemini' && geminiDOMBody) {
      const research = snapshot.gemini_research_active || snapshot.gemini_research_complete;
      const relative = geminiDOMBody.read({ page: location.href, epoch: snapshot.body_source_epoch, generating: snapshot.generating,
        failure: snapshot.failure_signal, cancelled: snapshot.cancel_signal, research });
      if (relative.modern) {
        const sendBody = relative.body && (relative.body.final
          || relative.body.text !== lastContent && now - lastContentAt >= CONTENT_EMIT_MS);
        if (relative.began || sendBody) {
          sendMessage({ type: 'CHAT_WATCH_STATE', payload: { ...snapshot, gemini_response_id: relative.query,
            ...(snapshot.generating ? { gemini_dom_working: true } : {}) } });
        }
        if (sendBody) {
          lastContent = relative.body.text;
          lastContentAt = now;
          sendMessage({ type: 'CHAT_WATCH_STREAM_BODY', payload: { provider: 'gemini', body_source_epoch: snapshot.body_source_epoch,
            conversation_id: snapshot.conversation_id, url: 'https://gemini.google.com/app/' + snapshot.conversation_id,
            ...relative.body, source: 'dom', t: now } });
        }
        return;
      }
    }
    const text = assistantText(snapshot);
    if (!final && (!text || text === lastContent || now - lastContentAt < CONTENT_EMIT_MS)) return;
    if (!text && !final) return;
    lastContent = text;
    lastContentAt = now;
    sendMessage({
      type: 'CHAT_WATCH_STREAM_BODY',
      payload: {
        provider: provider.id,
        ...runtime.bodySource(streamingEnabled, location.href),
        conversation_id: snapshot.conversation_id,
        turn_id: Number.isInteger(snapshot.latest_turn) ? String(snapshot.latest_turn) : '',
        prompt: currentUserPrompt(),
        text,
        final,
        source: 'dom',
        t: now,
      },
    });
  }

  function collectSnapshot() {
    const supported = Boolean(provider);
    const generating = supported && detectGenerating();
    const needsInput = supported && detectNeedsInput(generating);
    const failure = supported && detectFailure();
    const conversationId = supported
      ? runtime.conversationIdFromUrl(provider.id, location.href)
      : '';
    const turnAnchors = chatGptTurnAnchors();
    if (conversationId !== trackedConversationId) {
      const newChatAcquiredId =
        !trackedConversationId &&
        Number.isInteger(lastCompletedTurn) &&
        lastCompletedTurn === 0;
      if (!newChatAcquiredId) lastCompletedTurn = null;
      trackedConversationId = conversationId;
    }
    const completionAdvanced =
      !generating &&
      submissionArmed &&
      Number.isInteger(lastCompletedTurn) &&
      Number.isInteger(turnAnchors.completedTurn) &&
      turnAnchors.completedTurn > lastCompletedTurn;
    // The 2026-11-09 thread states its own finish (the private build's DOM finish, content-chatgpt.js): its latest exchange complete
    // with its reply part, nothing in it busy and no Stop shown. A reply that stops running without it (the send shows the new
    // exchange complete with the user's part only) is no finish. Other pages keep the rule below unchanged.
    const statedTurn = generating ? null : chatGptStatedTurn();
    const threadFinished = !statedTurn
      || (statedTurn.state === 'complete' && statedTurn.assistant > 0 && !statedTurn.busy && !chatGptStopShown());
    const effort = metadataEnabled && conversationId && provider
      ? provider.id === 'chatgpt'
        ? runtime.chatGptComposerEffort(document, location.href, isVisible)
        : provider.id === 'claude'
          ? runtime.claudeComposerEffort(document, location.href, isVisible) : ''
      : '';
    const model = metadataEnabled && conversationId && provider
      ? provider.id === 'chatgpt' ? runtime.chatGptComposerModel(document, location.href, isVisible)
        : provider.id === 'claude' ? runtime.claudeComposerModel(document, location.href, isVisible)
          : provider.id === 'gemini' ? runtime.geminiComposerModel(document, location.href, isVisible)
            : provider.id === 'grok' ? runtime.grokComposerModel(document, location.href, isVisible) : null
      : null;
    const geminiScope = provider?.id === 'gemini' && geminiHistorySignals?.currentModelResponse(document);
    const geminiResearch = geminiScope && (visibleElements('button[aria-label="Stop research"]').length > 0
      || Array.from(geminiScope.response?.querySelectorAll('gem-processing-card') || []).some(card =>
        card.querySelector('[data-mat-icon-name="travel_explore"]')));
    return { ...runtime.sanitizeSnapshot({
      url: location.href,
      gemini_response_id:provider?.id==='gemini'?nativeGeminiQueryId():'',
      ...(provider?.id==='chatgpt'?chatgptHistorySignals?.projectDOMPair(document,location.href)||{user_message_id:nativeChatGptHumanId()}:{}),
      ...(provider?.id==='chatgpt'?chatgptOriginFor(conversationId):{}),
      ...(provider?.id==='gemini'?geminiHistorySignals?.projectDOMCompletion(document,location.href)||{}:{}),
      // Gemini's conversation title is the tab's own title: page text, so only while Live reply streaming is on.
      ...(provider?.id==='gemini'&&streamingEnabled?{title:String(document.title||'')}:{}),
      ...runtime.bodySource(streamingEnabled, location.href), ...runtime.metadataSource(metadataEnabled,location.href),
      provider: supported ? provider.id : '',
      conversation_id: conversationId,
      generating,
      needs_input: needsInput,
      completion_signal:
        !cancelPending &&
        !failure &&
        threadFinished &&
        (
          (lastGenerating && !generating) ||
          completionAdvanced
        ),
      cancel_signal: lastGenerating && !generating && cancelPending,
      failure_signal: failure,
      failure_reason: failure ? 'provider-response-error' : '',
      latest_turn: turnAnchors.latestTurn,
      completion_turn: turnAnchors.completedTurn,
      ...(effort ? { effort } : {}),
      ...(model || {}),
    }), ...(provider?.id==='grok'?{...grokHistoryDOM(),url:location.href}:{}),
      ...(geminiResearch ? generating ? { gemini_research_active: true } : { gemini_research_complete: true } : {}) };
  }

  // Claude Design and Claude Cowork pages are watched by their own page scripts
  // (claude-web-relay.js), which read the task's own history; Claude Code pages (claude.ai/code)
  // are not watched at all (since 2026-11-18). A generic snapshot from
  // such a page would carry no conversation id and could overwrite that tab's native row, so
  // these pages send no snapshot and no reply text from here (every Design page counts, the start
  // page included; see claudeWebSurfaceFromUrl).
  function onNativeClaudeWebPage() {
    return Boolean(provider && provider.id === 'claude' && runtime.claudeWebSurfaceFromUrl(location.href));
  }

  // A claude.ai/chat page bound to its Cowork session (cowork-chat-main.js, through claude-web-relay.js, which holds the binding)
  // is that session's page: its DOM states nothing, not even while it loads, so its row stays the Cowork row and only the
  // session's own events move it. Each change seen here sends the relay's keep-alive instead (an empty batch with the binding that
  // states the page's current Live reply streaming switch), as the development build does.
  function boundClaudeChat() {
    return Boolean(provider && provider.id === 'claude' && typeof globalThis.__orchestraClaudeBoundChat === 'function'
      && globalThis.__orchestraClaudeBoundChat(location.href) === true);
  }
  let lastBoundSignature = '';

  function emitSnapshot(force) {
    if (disposed) return;
    geminiUsageHeartbeat?.sync();
    if (onNativeClaudeWebPage()) {
      lastSignature = '';
      lastGenerating = false;
      cancelPending = false;
      submissionArmed = false;
      return;
    }
    if (boundClaudeChat()) {
      const boundSignature = JSON.stringify(collectSnapshot());
      if (force || boundSignature !== lastBoundSignature) globalThis.__orchestraClaudeBoundChatKeepAlive?.(location.href);
      lastBoundSignature = boundSignature;
      lastSignature = '';
      lastGenerating = false;
      cancelPending = false;
      submissionArmed = false;
      return;
    }
    lastBoundSignature = '';
    const snapshot = collectSnapshot();
    const signature = JSON.stringify(snapshot);
    const completed = snapshot.completion_signal || snapshot.cancel_signal || snapshot.failure_signal;
    if (force || signature !== lastSignature) {
      sendMessage({ type: 'CHAT_WATCH_STATE', payload: snapshot });
      lastSignature = signature;
    }
    maybeSendAssistantContent(snapshot, completed);
    lastGenerating = snapshot.generating;
    if (Number.isInteger(snapshot.completion_turn)) {
      lastCompletedTurn = snapshot.completion_turn;
    } else if (lastCompletedTurn == null && provider && provider.id === 'chatgpt') {
      lastCompletedTurn = 0;
    }
    if (completed) submissionArmed = false;
    if (!snapshot.generating) cancelPending = false;
  }

  function scheduleSnapshot(force) {
    clearTimeout(stateTimer);
    stateTimer = setTimeout(() => emitSnapshot(force === true), force ? 0 : STATE_DEBOUNCE_MS);
  }

  function handleClick(event) {
    const button = event.target && event.target.closest ? event.target.closest('button') : null;
    if (!button) return;
    if (SEND_LABEL.test(accessibleLabel(button))) submissionArmed = true;
    if (!lastGenerating) return;
    if (STOP_LABEL.test(accessibleLabel(button)) || (provider?.id === 'chatgpt' && chatGptStopControl(button))) {
      cancelPending = true;
      if (provider?.id === 'gemini' && event.isTrusted) geminiDOMBody?.stop();
    }
  }

  function handleKeyDown(event) {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
    const target = event.target;
    if (!target || !target.closest) return;
    if (target.closest('textarea, [contenteditable="true"]')) submissionArmed = true;
  }

  function pushChatGptHistoryConfig(){if(!['chatgpt','grok'].includes(provider?.id))return;if(!streamingEnabled){chatgptHistoryPending=null;grokHistoryPending=null;}try{window.dispatchEvent(new CustomEvent('chat-watch-stream-config',{detail:{bodyEnabled:streamingEnabled,...runtime.bodySource(streamingEnabled,location.href),...runtime.metadataSource(metadataEnabled,location.href)}}));}catch(_){}}

  function applyStreamingSetting(stored) {
    streamingEnabled = runtime.isStreamingEnabled(stored);
    runtime.bodySource(streamingEnabled, location.href);
    if(provider?.id==='gemini')window.dispatchEvent(new CustomEvent('chat-watch-stream-config',{detail:{bodyEnabled:streamingEnabled,...runtime.bodySource(streamingEnabled,location.href)}}));
    pushChatGptHistoryConfig();
    scheduleSnapshot(true);
    if (!streamingEnabled) {
      retireGeminiHistory();
      lastContent = '';
      lastContentAt = 0;
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    geminiUsageHeartbeat?.stop();
    window.removeEventListener('chat-watch-gemini-history',forwardGeminiHistory);
    if(geminiHistoryHydrationTimer!=null)clearInterval(geminiHistoryHydrationTimer);
    retireGeminiHistory();
    window.removeEventListener('chat-watch-chatgpt-history',forwardChatGptHistory);
    window.removeEventListener('chat-watch-chatgpt-origin',noteChatGptOrigin);chatgptOrigins.clear();
    window.removeEventListener('chat-watch-grok-history',forwardGrokHistory);
    if(grokHistoryLeaseTimer!=null)clearInterval(grokHistoryLeaseTimer);if(grokHistoryHydrationTimer!=null)clearInterval(grokHistoryHydrationTimer);grokHistoryPending=null;
    if(chatgptHistoryHydrationTimer!=null&&typeof clearInterval==='function')clearInterval(chatgptHistoryHydrationTimer);
    if(chatgptHistoryLeaseTimer!=null&&typeof clearInterval==='function')clearInterval(chatgptHistoryLeaseTimer);if(geminiHistoryLeaseTimer!=null&&typeof clearInterval==='function')clearInterval(geminiHistoryLeaseTimer);chatgptHistoryPending=null;
    clearTimeout(stateTimer);
    if (observer) observer.disconnect();
    document.removeEventListener('click', handleClick, true);
    document.removeEventListener('keydown', handleKeyDown, true);
    document.removeEventListener('change', handleModeChange, true);
    window.removeEventListener('popstate', handleNavigation);
    window.removeEventListener('hashchange', handleNavigation);
    try {
      chrome.runtime.onMessage.removeListener(handleRuntimeMessage);
      chrome.storage.onChanged.removeListener(handleStorageChange);
    } catch (_) {
      // An extension update can invalidate the old content context before cleanup runs.
    }
    if (globalThis.__orchestraChatWatchDispose === dispose) {
      delete globalThis.__orchestraChatWatchDispose;
    }
    if (globalThis.__orchestraChatWatchRefresh === refreshSnapshot) {
      delete globalThis.__orchestraChatWatchRefresh;
    }
  }

  // The claude.ai relay asks for a fresh snapshot when the page becomes bound to a Cowork session or its binding is withdrawn.
  function refreshSnapshot() {
    if (!disposed) scheduleSnapshot(true);
  }

  function handleNavigation() {
    void hydrateGeminiHistory();
    lastSignature = '';
    lastGenerating = false;
    cancelPending = false;
    scheduleSnapshot(true);
  }

  function handleModeChange(event) {
    if (provider?.id === 'claude' && event.target?.matches?.('input[type="radio"]')) {
      scheduleSnapshot(true);
    }
  }

  function handleRuntimeMessage(message, sender, sendResponse) {
    if (message?.type === 'CHAT_WATCH_GEMINI_USAGE_SOURCE' && !disposed) return globalThis.__orchestraGeminiUsageBridge?.readDocument({
      message, sender, extensionId: chrome.runtime.id, document, metadataSource: () => runtime.metadataSource(metadataEnabled, location.href),
      signals: globalThis.__orchestraGeminiUsageSignals,
    }, sendResponse) === true;
    if (message?.type === 'CHAT_WATCH_METADATA_SOURCE') { sendResponse({...runtime.metadataSource(metadataEnabled,location.href),page_url:location.href});return false; }
    if(message?.type==='CHAT_WATCH_GROK_SOURCE'){sendResponse(grokHistoryAuthority());return false;} if (message?.type==='CHAT_WATCH_CHATGPT_SOURCE'){sendResponse(chatgptHistoryAuthority());return false;} if (message?.type === 'CHAT_WATCH_GEMINI_SOURCE') {sendResponse(geminiHistoryAuthority());return false;}
    if (message?.type === 'CHAT_WATCH_BODY_SOURCE') { sendResponse({ ...runtime.bodySource(streamingEnabled, location.href), page_url: location.href }); return false; }
    if (!message || message.type !== 'CHAT_WATCH_RUNTIME_PING') return false;
    sendResponse({ revision: runtime.RUNTIME_REVISION });
    return false;
  }

  function handleStorageChange(changes, areaName) {
    if (disposed || areaName !== 'local') return;
    if (changes[runtime.STREAM_BODY_KEY]) {
      streamingChanged = true;
      applyStreamingSetting({ [runtime.STREAM_BODY_KEY]: changes[runtime.STREAM_BODY_KEY].newValue });
    }
    if (changes[runtime.SEND_METADATA_KEY]) {
      metadataChanged = true;
      metadataEnabled = changes[runtime.SEND_METADATA_KEY].newValue === true;
      pushChatGptHistoryConfig();
    }
    if (!changes[runtime.STREAM_BODY_KEY] && !changes[runtime.SEND_METADATA_KEY]) return;
    scheduleSnapshot(true);
  }

  globalThis.__orchestraChatWatchDispose = dispose;
  globalThis.__orchestraChatWatchRefresh = refreshSnapshot;
  chrome.runtime.onMessage.addListener(handleRuntimeMessage);
  chrome.storage.onChanged.addListener(handleStorageChange);
  document.addEventListener('click', handleClick, true);
  document.addEventListener('keydown', handleKeyDown, true);
  document.addEventListener('change', handleModeChange, true);
  window.addEventListener('popstate', handleNavigation);
  window.addEventListener('hashchange', handleNavigation);

  try {
    chrome.storage.local.get([runtime.STREAM_BODY_KEY, runtime.SEND_METADATA_KEY], (stored) => {
      if (disposed) return;
      if (!streamingChanged) applyStreamingSetting(chrome.runtime.lastError ? {} : stored || {});
      if (!metadataChanged) metadataEnabled = !chrome.runtime.lastError && runtime.isMetadataEnabled(stored || {});
      pushChatGptHistoryConfig();
      scheduleSnapshot(true);
    });
  } catch (_) {
    // The default is OFF; a newer notification, if any, still owns the setting.
    scheduleSnapshot(true);
  }
  requestChatGptOrigin();

  observer = new MutationObserver(() => {
    void hydrateGeminiHistory();
    scheduleSnapshot(false);
  });
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['aria-busy', 'aria-label', 'aria-live', 'disabled', 'data-state',
      'data-chatgpt-composer', 'data-codex-intelligence-trigger', 'data-composer-navigation-target',
      'data-selected-reasoning-effort', 'data-cds', 'data-testid', 'contenteditable',
      'checked', 'role', 'class', 'style', 'hidden',
      // The 2026-11-09 ChatGPT thread's turn state, roles and message ids (a state flip alone is an attribute change).
      'data-talvt-turn-state', 'data-conversation-role', 'data-turn-key', 'data-dil-message-id',
      'data-chatgpt-selection-message-id', 'data-chatgpt-search-message-ids'],
  });
})();
