'use strict';
const {clamp,CAPS,normalizeQuestions}=require('./live_turn_normalizer');
const {browserChatLinkEpoch}=require('./browser_chat_link');
const {normalizeNativeElapsedClock}=require('../extensions/chat-watch/chatgpt-history-signals');
const {browserStreamBinding,chatgptTypedPrompt}=require('./browser_stream_adapter');
// A follow-up re-arm keeps the link epoch (lib/browser_chat_link.js): earlier chapters stay served, a new one opens.
const binding=wt=>JSON.stringify(['chatgpt-native-history',wt?.kind,wt?.conversation_id,wt?.tab_id,wt?.url,browserChatLinkEpoch(wt)]);
function createBrowserChatGptHistoryAdapter({ring,store}={}){
 const owners=new Map();
 function clear(id,o){ring.clearBrowserStreamContent?.(id,{binding:o.binding,provider:'chatgpt',conversation_id:o.cid,tab_id:o.tab});}
 function pump(id,wt){try{
  const eligible=wt?.kind==='browser_chat'&&wt.provider==='chatgpt'&&(!wt.surface||wt.surface==='chat')&&wt.stream_optin===true&&!wt.host&&!wt.remote_host&&wt.source!=='ssh'&&Number.isInteger(wt.tab_id);
  const old=owners.get(id),key=binding(wt);if(old&&(!eligible||old.binding!==key||old.entry!==ring.ensure(id))){clear(id,old);owners.delete(id);}
  if(!eligible)return 0;const source=store.chatgptHistory?.(wt.conversation_id,wt.tab_id,wt);
  if(!source){clear(id,old||{binding:key,cid:wt.conversation_id,tab:wt.tab_id});return 0;}
  // The record states its prompt up to 10000 characters; the ring serves a prompt's first 4000 (lib/live_turn_ring.js, as the stream
  // adapter caps it): a longer record prompt is served truncated to them, its preview from the same text, on every path below. It is
  // the typed prompt: the research chip's leading mention is left out as the stream adapter leaves it out (chatgptTypedPrompt).
  const fullPrompt=chatgptTypedPrompt(String(source.prompt||'').trim()).slice(0,4000),promptText=clamp(fullPrompt,CAPS.promptText);
  const entry=ring.ensure(id),prompt=entry.turn_prompt,nativeKey=JSON.stringify([source.native_working_turn_id,source.native_message_id,source.native_user_message_id,source.native_request_id,source.source_epoch,source.body_source_epoch]);
  if(old?.nativeKey&&old.nativeKey!==nativeKey)clear(id,old);
  const rows=ring.threadSnapshot(id).events;
  const stamp={browser_stream_provider:'chatgpt',browser_stream_conversation_id:wt.conversation_id,browser_stream_tab_id:wt.tab_id,browser_stream_binding:key,
   browser_stream_content:true,browser_stream_epoch:source.body_source_epoch,browser_turn_id:'chatgpt-history:'+source.native_working_turn_id+':'+source.native_message_id,
   chatgpt_native_message_id:source.native_message_id,chatgpt_native_user_message_id:source.native_user_message_id,chatgpt_native_request_id:source.native_request_id,
   chatgpt_native_working_turn_id:source.native_working_turn_id,chatgpt_history_source_epoch:source.source_epoch,history_only:true,lifecycle_available:false,
   // The retained event rows carry no offsets. The owned final's interval is projected separately.
   native_final_qualified:source.native_final_qualified,acquisition:source.acquisition,clock_source:'retained-history-without-native-clock'};
  const ownsTurn = row => row?.browser_stream_binding === key && row.browser_turn_id === stamp.browser_turn_id
    && row.chatgpt_native_user_message_id === source.native_user_message_id
    && row.chatgpt_native_request_id === source.native_request_id
    && row.chatgpt_history_source_epoch === source.source_epoch
    && row.browser_stream_epoch === source.body_source_epoch && !row.browser_stream_revoked;
  // A completed tool from retained history has neither an observed start nor an end clock.
  // A second read may add the fact; it never turns an unstated tool list into an empty one.
  const tool = source.native_tools?.[0];
  const tools = tool?.state === 'completed'
    && !rows.some(row => row.kind === 'tool_end' && row.chatgpt_history_tool_id && ownsTurn(row))
    ? [{ ...stamp, kind: 'tool_end', name: tool.name, ok: true, t: null, chatgpt_history_tool_id: tool.id }]
    : [];
  const questions = source.native_final_qualified && source.native_question ? normalizeQuestions([source.native_question]) : null;
  const questionSource = 'chatgpt-browser-native-fixed-choice';
  const questionRows = questions && !rows.some(row => row.question_source === questionSource && ownsTurn(row))
    ? [{ ...stamp, kind: 'gate_open', gate_kind: 'question', gate_id: 'chatgpt-browser:' + source.native_message_id,
      async_question: true, question_blocking: false, question_source: questionSource, questions, t: null }]
    : [];
  const additions = [...tools, ...questionRows];
  if (rows.some(row => row.kind === 'prompt' && ownsTurn(row)) && rows.some(row => row.kind === 'note' && ownsTurn(row))) {
    if (!additions.length || !ownsTurn(prompt)) return 0;
    owners.set(id, { binding: key, cid: wt.conversation_id, tab: wt.tab_id, entry, nativeKey });
    return ring.append(id, additions);
  }
  const replyRows = [...tools, { kind: 'note', text: source.text, ...stamp }, ...questionRows];
  // D2: the page's own record of the current turn takes over that turn's own stream prompt row (the body adapter's, keyed by the
  // stream's native turn id), in place on its ring turn: after a reload withdrew the earlier document's stream rows, the record is
  // the turn's prompt and reply (lib/live_turn_ring.js adoptChatGptStreamPrompt).
  const streamTurnId=String(source.native_turn_exchange_id||source.native_working_turn_id||'').toLowerCase();
  if(prompt&&!prompt.agent_id&&prompt.browser_stream_provider==='chatgpt'&&prompt.browser_stream_binding===browserStreamBinding(wt)
    &&streamTurnId&&String(prompt.browser_turn_id||'').toLowerCase()===streamTurnId&&!Object.hasOwn(prompt,'chatgpt_native_working_turn_id')){
    const current=()=>{const p=store.chatgptHistory?.(wt.conversation_id,wt.tab_id,wt);return ring.ensure(id)===entry&&p?.native_working_turn_id===source.native_working_turn_id&&p.native_message_id===source.native_message_id&&p.native_user_message_id===source.native_user_message_id&&p.native_request_id===source.native_request_id&&p.source_epoch===source.source_epoch&&p.body_source_epoch===source.body_source_epoch;};
    if(!ring.adoptChatGptStreamPrompt?.(id,prompt.seq,{text:promptText,full_prompt:fullPrompt,prompt_origin:'human',...stamp},{ringEntry:entry,turnId:entry.turn_id,current,binding:key,
      streamBinding:browserStreamBinding(wt),streamTurnId,nativeWorkingTurnId:source.native_working_turn_id,nativeMessageId:source.native_message_id,nativeUserMessageId:source.native_user_message_id,nativeRequestId:source.native_request_id}))return 0;
    owners.set(id,{binding:key,cid:wt.conversation_id,tab:wt.tab_id,entry,nativeKey});return ring.append(id,replyRows);}
  if(prompt){
    const ownPrior=prompt.history_only===true&&prompt.lifecycle_available===false&&(prompt.browser_stream_content===true||prompt.browser_stream_revoked===true)
      &&prompt.browser_stream_provider==='chatgpt'&&prompt.browser_stream_conversation_id===wt.conversation_id&&prompt.browser_stream_tab_id===wt.tab_id&&prompt.browser_stream_binding===key
      &&[prompt.chatgpt_native_user_message_id,prompt.chatgpt_native_message_id,prompt.chatgpt_native_working_turn_id,prompt.chatgpt_native_request_id].every(v=>/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(v||''));
    const newCohort=ownPrior&&prompt.chatgpt_native_user_message_id!==source.native_user_message_id&&prompt.chatgpt_native_working_turn_id!==source.native_working_turn_id
      &&prompt.chatgpt_native_request_id!==source.native_request_id&&prompt.chatgpt_native_message_id!==source.native_message_id;
    // The store has independently admitted the current DOM/structural query. Only our own prior
    // history lane may open another logical history chapter; no absolute clock or prompt callback.
    if(newCohort){owners.set(id,{binding:key,cid:wt.conversation_id,tab:wt.tab_id,entry,nativeKey});
      return ring.append(id,[{kind:'prompt',text:promptText,full_prompt:fullPrompt,prompt_origin:'human',...stamp},...replyRows]);}
    const current=()=>{const p=store.chatgptHistory?.(wt.conversation_id,wt.tab_id,wt);return ring.ensure(id)===entry&&p?.native_working_turn_id===source.native_working_turn_id&&p.native_message_id===source.native_message_id&&p.native_user_message_id===source.native_user_message_id&&p.native_request_id===source.native_request_id&&p.source_epoch===source.source_epoch&&p.body_source_epoch===source.body_source_epoch;};
    if(!ring.restoreChatGptHistoryPrompt?.(id,prompt.seq,{text:promptText,full_prompt:fullPrompt,prompt_origin:'human',...stamp},{ringEntry:entry,turnId:entry.turn_id,current,binding:key,nativeWorkingTurnId:source.native_working_turn_id,nativeMessageId:source.native_message_id,nativeUserMessageId:source.native_user_message_id,nativeRequestId:source.native_request_id}))return 0;
    owners.set(id,{binding:key,cid:wt.conversation_id,tab:wt.tab_id,entry,nativeKey});return ring.append(id,replyRows);}
  if(rows.some(e=>!e.agent_id&&['prompt','note','stop','tool_start','tool_end'].includes(e.kind)))return 0;
  owners.set(id,{binding:key,cid:wt.conversation_id,tab:wt.tab_id,entry,nativeKey});while(owners.size>100){const first=owners.keys().next().value;clear(first,owners.get(first));owners.delete(first);}
  return ring.append(id,[{kind:'prompt',text:promptText,full_prompt:fullPrompt,prompt_origin:'human',...stamp},...replyRows]);
 }catch(_){return 0;}}
 function ownedFinal(id,wt){
  if(wt?.kind!=='browser_chat'||wt.provider!=='chatgpt'||wt.stream_optin!==true)return null;
  const source=store.chatgptHistory?.(wt.conversation_id,wt.tab_id,wt),p=ring.ensure(id).turn_prompt;
  return source?.native_final_qualified===true&&p?.browser_stream_content===true&&!p.browser_stream_revoked&&p.browser_stream_binding===binding(wt)
   &&p.chatgpt_native_working_turn_id===source.native_working_turn_id&&p.chatgpt_native_message_id===source.native_message_id
   &&p.chatgpt_native_user_message_id===source.native_user_message_id&&p.browser_stream_epoch===source.body_source_epoch
   &&p.chatgpt_history_source_epoch===source.source_epoch?{source,p}:null;
 }
 // The Done-only final overlay: the record's selected final. A turn that ran a deep research (the record states its research tool message,
 // extensions/chat-watch/chatgpt-history-signals.js) ends at its research's end and its final text is the research's report, which the
 // record states inside that tool message; its selected final is the research's intro, served as its note. A research the record states
 // with no completed report gives no final text (never the intro).
 function finalText(id,wt){try{
  const source=ownedFinal(id,wt)?.source;
  return source?(source.native_research===true?source.research_report_text||null:source.text):null;
 }catch(_){return null;}}
 function elapsed(id,wt){try{
  if(wt?.chatgpt_conversation_origin!=='')return null;
  const owned=ownedFinal(id,wt);
  if(!owned||owned.source.native_research||!owned.source.native_request_id||owned.p.chatgpt_native_request_id!==owned.source.native_request_id)return null;
  const clock=normalizeNativeElapsedClock(owned.source.native_elapsed_clock);
  return clock?clock.completed_ms-clock.started_ms:null;
 }catch(_){return null;}}
 return{pump,chatgptFinalText:finalText,chatgptElapsed:elapsed,chatgptMetadata:(id,wt)=>store.chatgptHistory?.(wt?.conversation_id,wt?.tab_id,wt)};
}
function applyChatGptHistoryTitle(task,store){
 const wt=task?.watch_tracking||task?.paused_watch_tracking||task?.completed_watch_tracking,old=task?.chatgpt_history_title;
 const clearOwned=()=>{if(old?.source!=='native-plural-history-conversation-title'||typeof old.binding!=='string'||typeof old.text!=='string')return false;
   // A new independently owned native overlay may legitimately have the same text.
   if(task.live_chat_title===old.text&&task.browser_native_title?.text!==task.live_chat_title)task.live_chat_title='';
   delete task.chatgpt_history_title;return true;};
 if(wt?.kind!=='browser_chat'||wt.provider!=='chatgpt'||wt.surface&&wt.surface!=='chat'||wt.host||wt.remote_host||wt.source==='ssh'||!Number.isInteger(wt.tab_id))return clearOwned();
 const source=wt.stream_optin===true?store.chatgptHistory?.(wt.conversation_id,wt.tab_id,wt):null,key=binding(wt);
 const title=source?.native_title?.trim().slice(0,500)||'';
 if(title){const changed=task.live_chat_title!==title||old?.binding!==key;task.live_chat_title=title;task.chatgpt_history_title={binding:key,text:title,source:'native-plural-history-conversation-title'};return changed;}
 return clearOwned();
}
module.exports={createBrowserChatGptHistoryAdapter,applyChatGptHistoryTitle};
