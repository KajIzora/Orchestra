'use strict';
const {clamp,CAPS,normalizeQuestions}=require('./live_turn_normalizer');
const {browserChatLinkEpoch}=require('./browser_chat_link');
const {browserStreamBinding}=require('./browser_stream_adapter');
// A follow-up re-arm keeps the link epoch (lib/browser_chat_link.js): earlier chapters stay served, a new one opens.
const geminiHistoryBinding=wt=>JSON.stringify([wt.kind,wt.provider,wt.conversation_id,wt.tab_id,wt.url,browserChatLinkEpoch(wt)]);
function createBrowserGeminiHistoryAdapter({ring,store}={}) {
  const owners=new Map();
  function clear(taskId,scope){ring.clearBrowserStreamContent?.(taskId,{binding:scope.binding,provider:'gemini',conversation_id:scope.cid,tab_id:scope.tab});}
  function pump(taskId,wt){try{
    const old=owners.get(taskId),binding=geminiHistoryBinding(wt||{}),eligible=wt?.kind==='browser_chat'&&wt.provider==='gemini'&&(!wt.surface||wt.surface==='chat')
      &&wt.stream_optin===true&&!wt.host&&!wt.remote_host&&wt.source!=='ssh'&&Number.isInteger(wt.tab_id);
    if(old && (!eligible||old.binding!==binding||old.entry!==ring.ensure(taskId))){clear(taskId,old);owners.delete(taskId);}
    if(!eligible)return 0;
    const source=store.geminiHistory?.(wt.conversation_id,wt.tab_id,wt);
    if(!source){clear(taskId,old||{binding,cid:wt.conversation_id,tab:wt.tab_id});return 0;}
    const native=JSON.stringify([source.native_query_id,source.native_response_id,source.body_source_epoch,source.source_epoch,
      source.request_id,source.request_sequence,source.generation_sequence,source.request_started_at]);
    let owner=owners.get(taskId);
    if(owner&&owner.native!==native)clear(taskId,owner);
    const entry=ring.ensure(taskId),rows=ring.threadSnapshot(taskId).events;
    const own=rows.filter(e=>e.browser_stream_binding===binding&&e.gemini_native_query_id===source.native_query_id
      &&e.gemini_native_response_id===source.native_response_id&&e.browser_stream_epoch===source.body_source_epoch
      &&e.gemini_history_source_epoch===source.source_epoch&&e.gemini_history_request_id===source.request_id
      &&e.gemini_history_request_sequence===source.request_sequence&&e.gemini_history_generation_sequence===source.generation_sequence
      &&e.gemini_history_request_started_at===source.request_started_at&&!e.browser_stream_revoked);
    const stamp={browser_stream_binding:binding,browser_stream_content:true,browser_stream_provider:'gemini',
      browser_stream_conversation_id:wt.conversation_id,browser_stream_tab_id:wt.tab_id,browser_stream_epoch:source.body_source_epoch,
      browser_turn_id:'gemini-history:'+source.native_query_id+':'+source.native_response_id,gemini_native_query_id:source.native_query_id,
      gemini_native_response_id:source.native_response_id,gemini_history_source_epoch:source.source_epoch,history_only:true,lifecycle_available:false,
      gemini_history_request_id:source.request_id,gemini_history_request_sequence:source.request_sequence,
      gemini_history_generation_sequence:source.generation_sequence,gemini_history_request_started_at:source.request_started_at,
      t:null,clock_source:'retained-history-without-native-clock',gemini_native_final:source.native_final_qualified===true};
    const questions = source.native_final_qualified && source.native_question ? normalizeQuestions([source.native_question]) : null;
    const questionSource = 'gemini-browser-native-guided-quiz';
    const questionRows = questions && !own.some(event => event.question_source === questionSource)
      ? [{ ...stamp, kind: 'note', question_source: questionSource, questions, t: null }]
      : [];
    if (own.some(event => event.kind === 'prompt') && own.some(event => event.kind === 'note'))
      return questionRows.length ? ring.append(taskId, questionRows) : 0;
    const replyRows = [{ kind: 'note', text: source.text, ...stamp }, ...questionRows];
    const prompt={text:clamp(source.prompt,CAPS.promptText),full_prompt:source.prompt,prompt_origin:'human',...stamp};
    if(entry.turn_prompt){
      const prior=entry.turn_prompt,ownPrior=prior.history_only===true&&prior.lifecycle_available===false
        &&(prior.browser_stream_content===true||prior.browser_stream_revoked===true)
        &&prior.browser_stream_provider==='gemini'&&prior.browser_stream_conversation_id===wt.conversation_id
        &&prior.browser_stream_tab_id===wt.tab_id&&prior.browser_stream_binding===binding
        &&/^r_[0-9a-f]{16}$/.test(prior.gemini_native_query_id||'')&&/^rc_[0-9a-f]{16}$/.test(prior.gemini_native_response_id||'')
        &&/^\d{1,30}$/.test(prior.gemini_history_request_id||'')&&Number.isSafeInteger(prior.gemini_history_request_sequence)
        &&prior.gemini_history_request_sequence>0&&Number.isSafeInteger(prior.gemini_history_generation_sequence)
        &&prior.gemini_history_generation_sequence>=0&&Number.isFinite(prior.gemini_history_request_started_at);
      const sameDocument=prior.gemini_history_source_epoch===source.source_epoch&&prior.browser_stream_epoch===source.body_source_epoch
        &&source.request_sequence>prior.gemini_history_request_sequence
        &&source.generation_sequence>=prior.gemini_history_generation_sequence
        &&source.request_started_at>=prior.gemini_history_request_started_at;
      // Source counters belong to one MAIN document. Across reloads the exact
      // independently admitted new r/rc pair and new body document are the proof.
      const newDocument=prior.gemini_history_source_epoch!==source.source_epoch&&prior.browser_stream_epoch!==source.body_source_epoch;
      const newCohort=ownPrior&&prior.gemini_native_query_id!==source.native_query_id
        &&prior.gemini_native_response_id!==source.native_response_id&&prior.gemini_history_request_id!==source.request_id
        &&(sameDocument||newDocument);
      if(newCohort){owners.set(taskId,{binding,cid:wt.conversation_id,tab:wt.tab_id,entry,native});
        // A current independently admitted native r/rc pair opens only our own logical
        // history chapter. Source observer clocks never become native turn clocks.
        return ring.append(taskId,[{kind:'prompt',...prompt},...replyRows]);}
      const current=()=>{const s=store.geminiHistory?.(wt.conversation_id,wt.tab_id,wt);return !!s && ring.ensure(taskId)===entry
        &&s.native_query_id===source.native_query_id&&s.native_response_id===source.native_response_id
        &&s.body_source_epoch===source.body_source_epoch&&s.source_epoch===source.source_epoch&&s.request_id===source.request_id
        &&s.request_sequence===source.request_sequence&&s.generation_sequence===source.generation_sequence
        &&s.request_started_at===source.request_started_at;};
      const streamBinding=browserStreamBinding(wt),domTurnId='gemini-dom:'+source.native_query_id;
      const wasDom=prior.browser_turn_id===domTurnId&&prior.browser_stream_binding===streamBinding;
      if(!ring.restoreGeminiHistoryPrompt?.(taskId,prior.seq,prompt,{ringEntry:entry,turnId:entry.turn_id,current,binding,streamBinding,
        nativeQueryId:source.native_query_id,nativeResponseId:source.native_response_id,
        domTerminalObserved: source.native_final_qualified === true}))return 0;
      if(wasDom)ring.clearBrowserStreamContent?.(taskId,{binding:streamBinding,provider:'gemini',conversation_id:wt.conversation_id,
        tab_id:wt.tab_id,browser_turn_ids:[domTurnId]});
      owners.set(taskId,{binding,cid:wt.conversation_id,tab:wt.tab_id,entry,native});
      return ring.append(taskId,replyRows);
    }
    // A retained source may enroll an empty primary lane. Existing human/native generations remain owned by their producer.
    if(rows.some(e=>!e.agent_id&&['prompt','note','stop','tool_start','tool_end'].includes(e.kind)))return 0;
    owner={binding,cid:wt.conversation_id,tab:wt.tab_id,entry,native};owners.set(taskId,owner);
    while(owners.size>100){const id=owners.keys().next().value;clear(id,owners.get(id));owners.delete(id);}
    return ring.append(taskId,[{kind:'prompt',...prompt},...replyRows]);
  }catch(_){return 0;}}
  function geminiFinalText(taskId,wt){try{
    if(wt?.provider!=='gemini'||wt.kind!=='browser_chat'||wt.stream_optin!==true)return null;
    const source=store.geminiHistory?.(wt.conversation_id,wt.tab_id,wt),prompt=ring.ensure(taskId).turn_prompt;
    return source?.native_final_qualified===true&&prompt?.browser_stream_content===true&&!prompt.browser_stream_revoked
      &&prompt.browser_stream_binding===geminiHistoryBinding(wt)&&prompt.gemini_native_query_id===source.native_query_id
      &&prompt.gemini_native_response_id===source.native_response_id&&prompt.browser_stream_epoch===source.body_source_epoch
      &&prompt.gemini_history_source_epoch===source.source_epoch&&prompt.gemini_history_request_id===source.request_id
      &&prompt.gemini_history_request_sequence===source.request_sequence&&prompt.gemini_history_generation_sequence===source.generation_sequence
      &&prompt.gemini_history_request_started_at===source.request_started_at?source.text:null;
  }catch(_){return null;}}
  return {pump,geminiFinalText};
}
module.exports={createBrowserGeminiHistoryAdapter,geminiHistoryBinding};
