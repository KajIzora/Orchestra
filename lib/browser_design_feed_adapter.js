'use strict';
const { parseDesignIdentity, designProjectFromUrl } = require('./browser_design');
const { clamp, clampBlock, CAPS } = require('./live_turn_normalizer');
const { designNativeTodoEvent } = require('./browser_design_native_todo');

/** Parent Design content only. Native lifecycle, questions, ready and verifier
 * decisions remain in the structural observer/store. Body data cannot finish a task. */
function createBrowserDesignFeedAdapter({ ring, store, childRequestStore, now = Date.now } = {}) {
  const cursors = new Map(), childCursors = new Map();
  const requestCursors=new Map();
  function clearRequests(taskId){const old=requestCursors.get(taskId);if(old){ring?.clearDesignChildRequestContent?.(taskId,{conversation_id:old.cid,tab_id:old.tab});old.retired=new Set([...old.retired,...old.rows.keys()]);old.rows.clear();}return old;}
  function pumpRequests(taskId,wt,snapshot,nowMs){
    const binding=JSON.stringify([wt.conversation_id,wt.tab_id,wt.linked_at||'',snapshot?.source_epoch||'',snapshot?.native_query_id||'']);
    let cursor=requestCursors.get(taskId);
    if(!snapshot?.source_available||snapshot.conversation_id!==wt.conversation_id||snapshot.tab_id!==wt.tab_id){clearRequests(taskId);return 0;}
    if(cursor?.binding!==binding){const prior=clearRequests(taskId);cursor={binding,cid:wt.conversation_id,tab:wt.tab_id,rows:new Map(),retired:prior?.retired||new Set(),retiredBody:new Set(),tools:new Map()};requestCursors.set(taskId,cursor);}
    const ringTurn=ring.ensure(taskId).turn_id;if(cursor.turn!==ringTurn){cursor.tools.clear();cursor.turn=ringTurn;}
    const values=childRequestStore?.designChildRequests?.(wt.conversation_id,wt.tab_id)||[],seen=new Set(),rows=[];
    for(const v of values){const child=snapshot.native_children?.find(c=>c.id===v.task_id&&c.instance_id===v.instance_id);
      if(cursor.retired.has(v.request_id)||v.source_epoch!==snapshot.source_epoch||v.query_id!==snapshot.native_query_id||!child||child.parent_tool_id!==v.parent_tool_id)continue;
      seen.add(v.request_id);const metadata=v.metadata_enabled===true&&!!v.model&&!!v.effort,body=!cursor.retiredBody.has(v.request_id)&&wt.stream_optin===true&&v.stream_optin===true&&!!v.prompt;
      let prior=cursor.rows.get(v.request_id);
      if(prior?.body&&!body)cursor.retiredBody.add(v.request_id);
      if(prior && (prior.body&&!body||prior.metadata&&!metadata))ring.clearDesignChildRequestContent?.(taskId,{conversation_id:wt.conversation_id,tab_id:wt.tab_id,request_id:v.request_id,body:prior.body&&!body,metadata:prior.metadata&&!metadata});
      const turn=ring.ensure(taskId).turn_id;
      const stamp=row=>({...row,abs_ms:Date.parse(v.request_started_at),agent_id:v.task_id,agent_type:'Verifier',design_conversation_id:wt.conversation_id,design_tab_id:wt.tab_id,
        design_query_id:v.query_id,design_child_instance_id:v.instance_id,design_parent_tool_id:v.parent_tool_id,design_request_id:v.request_id,design_child_request:true,
        design_request_binding:binding,design_child_ring_turn:turn,design_body_epoch:v.body_source_epoch,design_metadata_epoch:v.metadata_source_epoch,
        ...(v.fork_turn_id?{design_fork_turn_id:v.fork_turn_id}:{})});
      if(metadata && (!prior?.metadata||prior.turn!==turn))rows.push(stamp({kind:'meta',model:v.model,effort:v.effort,model_source:'native-verifier-request-configuration',model_label:'Requested verifier model',effort_source:'native-verifier-request-configuration'}));
      if(body && (!prior?.body||prior.turn!==turn))rows.push(stamp({kind:'prompt',text:clampBlock(v.prompt,4000),prompt_origin:'child',native_child_query:true,native_child_query_state_reset:false,prompt_source:'native-verifier-incoming-instruction'}));
      const response=body&&v.response_source_available!==false;
      if(prior?.response&&!response){ring.clearDesignChildRequestContent?.(taskId,{conversation_id:wt.conversation_id,tab_id:wt.tab_id,request_id:v.request_id,body:false,metadata:false,response_only:true});
        prior.notes.clear();prior.tools.clear();prior.responseSequence=0;prior.finalText='';prior.finalEmitted=false;
        for(const [key,tool]of cursor.tools)if(tool.request===v.request_id){cursor.tools.delete(key);const nativeId=JSON.parse(key)[3];
          // A separately admitted later native request may have carried this
          // same exact call. Revisit its own history after removing the sole row.
          for(const other of cursor.rows.values())if(other!==prior&&other.tools.delete(nativeId))other.responseSequence=0;}}
      if(!prior||prior.turn!==turn)prior={notes:new Map(),tools:new Map(),responseSequence:0,finalText:'',finalEmitted:false};
      if(response){
        const responseStamp=(row,event)=>({...stamp(row),abs_ms:Date.parse(event.observed_at),design_child_response:true,
          design_response_sequence:event.response_sequence,design_response_clock_source:'native-response-receipt'});
        const calls=(list,event)=>{for(const call of list||[]){const previous=prior.tools.get(call.id),identity=JSON.stringify([v.task_id,v.instance_id,v.query_id,call.id]);
          if(previous)continue; // Native tool IDs, never a label/count join.
          const shared=cursor.tools.get(identity),existing=shared?.seq&&(ring.threadSnapshot?.(taskId)?.events||[]).find(e=>e.seq===shared.seq && e.design_child_response_revoked!==true);
          if(shared && (!shared.seq || existing)){prior.tools.set(call.id,{name:call.name,input:call.input_json});continue;}
          rows.push(responseStamp({kind:'tool_start',name:call.name,detail:clampBlock(call.input_json,CAPS.detail),
            design_response_tool_id:call.id,design_tool_invocation_phase:'requested',tool_source:'native-child-model-request'},event));
          prior.tools.set(call.id,{name:call.name,input:call.input_json});cursor.tools.set(identity,{request:v.request_id});}};
        const note=(key,text,event)=>{if(!text)return;const previous=prior.notes.get(key);if(previous?.text===text)return;
          if(previous?.seq&&ring.updateEvent?.(taskId,previous.seq,{text:clampBlock(text,CAPS.noteText)})){prior.notes.set(key,{text,seq:previous.seq});return;}
          rows.push(responseStamp({kind:'note',text:clampBlock(text,CAPS.noteText),design_response_note_key:key,note_source:'native-child-model-response'},event));prior.notes.set(key,{text});};
        for(const event of v.response_events||[]){if(event.response_sequence<=prior.responseSequence)continue;
          if(event.kind==='response_text')note('block:'+event.index,event.text,event);
          if(event.kind==='tool_invocation')calls([event],event);
          if(event.kind==='response_message'){calls(event.tool_invocations,event);note('message:'+event.native_event,event.text,event);
            if(event.native_event==='done'&&event.text)prior.finalText=event.text;}
          prior.responseSequence=Math.max(prior.responseSequence,event.response_sequence);
        }
        const ownRequests=values.filter(r=>r.task_id===v.task_id&&r.instance_id===v.instance_id&&r.query_id===v.query_id),latest=Math.max(...ownRequests.map(r=>Date.parse(r.request_started_at)));
        const unambiguousLatest=Date.parse(v.request_started_at)===latest&&ownRequests.filter(r=>Date.parse(r.request_started_at)===latest).length===1;
        if(prior.finalText&&child.status==='done'&&unambiguousLatest&&!prior.finalEmitted){const event=(v.response_events||[]).findLast(e=>e.kind==='response_message'&&e.native_event==='done');
          if(event){rows.push(responseStamp({kind:'stop',text:clampBlock(prior.finalText,CAPS.stopText),stop_text_source:'native-child-raw-done-and-registry-done',native_terminal_source:'native-task-registry'},event));prior.finalEmitted=true;}}
      }
      cursor.rows.set(v.request_id,{...prior,body,metadata,response,turn});
    }
    for(const requestId of [...cursor.rows.keys()])if(!seen.has(requestId)){ring.clearDesignChildRequestContent?.(taskId,{conversation_id:cursor.cid,tab_id:cursor.tab,request_id:requestId});cursor.rows.delete(requestId);cursor.retired.add(requestId);}
    while(cursor.retired.size>1000)cursor.retired.delete(cursor.retired.values().next().value);
    while(requestCursors.size>200)requestCursors.delete(requestCursors.keys().next().value);
    const appended=rows.length?ring.append(taskId,rows):0;
    for(const event of ring.snapshot?.(taskId)?.events||[]){const state=cursor.rows.get(event.design_request_id);if(state&&event.kind==='note'&&event.design_response_note_key&&event.design_child_request)
      {const note=state.notes.get(event.design_response_note_key);if(note?.text===event.text)note.seq=event.seq;}
      if(event.kind==='tool_start'&&event.design_child_response){const identity=JSON.stringify([event.agent_id,event.design_child_instance_id,event.design_query_id,event.design_response_tool_id]);const own=cursor.tools.get(identity);if(own&&own.request===event.design_request_id)own.seq=event.seq;}}
    while(cursor.tools.size>1000)cursor.tools.delete(cursor.tools.keys().next().value);
    return appended;
  }
  const childScopeBinding=(binding,id)=>JSON.stringify([...JSON.parse(binding),id]);
  function loseChildren(taskId){const old=childCursors.get(taskId);if(old)for(const id of old.states.keys()){
    ring?.clearDesignSourceContent?.(taskId,{conversation_id:old.cid,tab_id:old.tab,binding:childScopeBinding(old.binding,id)});
    ring?.observeSubagent?.(taskId,{id,type:'Verifier',state:'unknown'});
  }childCursors.delete(taskId);}
  function clearBody(taskId, conversationId) {
    if (ring?.clearDesignSourceContent) return ring.clearDesignSourceContent(taskId,{conversation_id:conversationId});
    if (!ring?.updateEvent) return;
    const entry = ring.ensure(taskId);
    let changed = false;
    for (const event of ring.threadSnapshot?.(taskId)?.events || []) {
      if (event.design_conversation_id !== conversationId || !event.design_content) continue;
      const patch = { text: '', detail: '', command: '', questions: [], answers: {}, design_content: false };
      if (event.seq === entry.latest_full_prompt_seq) { entry.latest_full_prompt = ''; entry.latest_full_prompt_seq = 0; }
      // updateEvent only reaches the current window. Explicit consent revocation
      // must also remove this adapter's bodies from the bounded older archive.
      for (const retained of entry.thread_events || []) if (retained.seq === event.seq) Object.assign(retained, patch);
      ring.updateEvent(taskId, event.seq, patch); changed = true;
    }
    if (changed && entry.events?.length) ring.updateEvent(taskId, entry.events.at(-1).seq, {});
  }
  function pump(taskId, wt, nowMs = now()) {
    const id = parseDesignIdentity(wt?.conversation_id);
    const old = cursors.get(taskId);
    if (old && old.conversation !== wt?.conversation_id) {
      clearBody(taskId, old.conversation); cursors.delete(taskId);
    }
    if (!ring || !store || !taskId || wt?.kind !== 'browser_chat' || wt.provider !== 'claude' || wt.surface !== 'design'
      || !id || designProjectFromUrl(wt.url) !== id.project_id || !Number.isInteger(wt.tab_id) || wt.tab_id <= 0
      || wt.source === 'ssh' || wt.host || wt.remote_host) {
      if (old) clearBody(taskId, old.conversation); loseChildren(taskId);clearRequests(taskId);cursors.delete(taskId); return 0;
    }
    const history = (store.designHistory || store.history)?.call(store, id.conversation_id, wt.tab_id);
    // Parent prompts establish the generation before native child rows.
    const pumpChildren=()=>{
    const childSnapshot=history?.snapshot;
    if(childSnapshot?.conversation_id!==id.conversation_id || childSnapshot?.tab_id!==wt.tab_id){loseChildren(taskId);clearRequests(taskId);return 0;}
    const childBinding=JSON.stringify([id.conversation_id,wt.tab_id,wt.linked_at||'',childSnapshot?.source_epoch||'',childSnapshot?.native_query_id||'']);
    let childCursor=childCursors.get(taskId);
    if(childCursor?.binding!==childBinding){loseChildren(taskId);childCursor={binding:childBinding,cid:id.conversation_id,tab:wt.tab_id,states:new Map(),progress:new Map(),final:new Set()};childCursors.set(taskId,childCursor);}
    const turn=ring.ensure?.(taskId)?.turn_id;
    if(childCursor.turn!==turn){childCursor.states.clear();childCursor.progress.clear();childCursor.final.clear();childCursor.turn=turn;}
    const childRows=[];
    const childBody=wt.stream_optin===true && history?.content_optin && childSnapshot?.source_available ? history.content : null;
    if(childCursor.bodyEpoch!==(childBody?.body_source_epoch||'')){childCursor.progress.clear();childCursor.final.clear();childCursor.bodyEpoch=childBody?.body_source_epoch||'';}
    const childAt=Date.parse(childSnapshot?.native_child_observed_at||'')||nowMs;
    const childStamp=(row,child,body=false)=>({...row,abs_ms:childAt,agent_id:child.id,agent_type:'Verifier',
      design_conversation_id:id.conversation_id,design_tab_id:wt.tab_id,design_binding:childScopeBinding(childBinding,child.id),
      design_body_epoch:childBody?.body_source_epoch||'',design_query_id:child.query_message_id,design_child_ring_turn:turn,
      design_parent_tool_id:child.parent_tool_id,design_child_task_id:child.id,design_child_clock_source:'native-task-observer',design_content:body});
    if(!childSnapshot?.source_available || childSnapshot.native_child_source_available!==true)loseChildren(taskId);
    else {
      const ids=new Set((childSnapshot.native_children||[]).map(child=>child.id));
      for(const oldId of childCursor.states.keys())if(!ids.has(oldId)){ring.clearDesignSourceContent?.(taskId,{conversation_id:id.conversation_id,tab_id:wt.tab_id,binding:childScopeBinding(childBinding,oldId)});childCursor.progress.delete(oldId);childCursor.progress.delete('name:'+oldId);childCursor.final.delete(oldId);ring.observeSubagent?.(taskId,{id:oldId,type:'Verifier',state:'unknown'});childCursor.states.set(oldId,'unknown');}
      for(const child of childSnapshot.native_children||[]){
      if(child.chat_id!==id.chat_id || child.query_message_id!==childSnapshot.native_query_id || child.source_kind!=='native-task-registry')continue;
      // A verifier the registry reports failed (status error) ended without a result: it is served
      // unknown, never done, so neither a stop row nor its error text as final text; the error text is
      // its own note (body consent). A stop row would fold the lane to done (live_feed_service).
      const state=child.status==='pending'?'working':child.status==='cancelled'?'cancelled':child.status==='done'?'done':'unknown';
      const terminal=state==='done'||state==='cancelled';
      const body=childBody?.children?.find(c=>c.id===child.id);
      if(childCursor.states.get(child.id)!==state){
        childRows.push(childStamp({kind:terminal?'stop':'meta',design_child_state:state,native_terminal_source:'native-task-registry',
          ...(state==='unknown'?{native_child_status:child.status}:{}),
          ...(terminal && body?.final_text?{stop_text_source:'native-task-result'}:{}),
          ...(terminal?{text:body?.final_text?clampBlock(body.final_text,CAPS.stopText):''}:{})},child,!!body?.final_text && terminal));
        childCursor.states.set(child.id,state);if(body?.final_text && terminal)childCursor.final.add(child.id);
      }
      ring.observeSubagent?.(taskId,{id:child.id,type:'Verifier',state,abs_ms:childAt});
      if(body?.name && childCursor.progress.get('name:'+child.id)!==body.name){
        childRows.push(childStamp({kind:'meta',agent_name:body.name,agent_name_source:'native-task-label',design_agent_name_content:true},child,true));
        ring.observeSubagent?.(taskId,{id:child.id,type:'Verifier',state,name:body.name,abs_ms:childAt});childCursor.progress.set('name:'+child.id,body.name);
      }
      if(body?.progress && childCursor.progress.get(child.id)!==body.progress){childRows.push(childStamp({kind:'note',text:clampBlock(body.progress,CAPS.noteText),note_source:'native-task-progress'},child,true));childCursor.progress.set(child.id,body.progress);}
      if(body?.final_text && terminal && !childCursor.final.has(child.id)){childRows.push(childStamp({kind:'stop',text:clampBlock(body.final_text,CAPS.stopText),native_terminal_source:'native-task-registry',stop_text_source:'native-task-result'},child,true));childCursor.final.add(child.id);}
      if(body?.final_text && state==='unknown' && !childCursor.final.has(child.id)){childRows.push(childStamp({kind:'note',text:clampBlock(body.final_text,CAPS.noteText),note_source:'native-task-error'},child,true));childCursor.final.add(child.id);}
    }
    }
    return (childRows.length?ring.append(taskId,childRows):0)+pumpRequests(taskId,wt,childSnapshot,nowMs);
    };
    if (wt.stream_optin !== true || !history?.content_optin || !history.snapshot?.source_available || !history.content
      || /^(0|false|off|no)$/i.test(String(process.env.ORCHESTRA_LIVEFEED_BROWSER_DESIGN || ''))) {
      clearBody(taskId, id.conversation_id); cursors.delete(taskId); return pumpChildren();
    }
    const { snapshot, content } = history;
    if (snapshot.conversation_id !== id.conversation_id || snapshot.tab_id !== wt.tab_id
      || content.conversation_id !== id.conversation_id || content.source_epoch !== snapshot.source_epoch
      || content.native_user_message_id !== snapshot.native_turn_id
      || content.observation_sequence !== String(snapshot.observation_sequence)) return 0;
    const binding = JSON.stringify([id.conversation_id, wt.tab_id, wt.linked_at || '', content.source_epoch,content.body_source_epoch||'']);
    let cursor = cursors.get(taskId);
    if (!cursor || cursor.binding !== binding) {
      if (cursor) clearBody(taskId, cursor.conversation);
      cursor = { binding, conversation: id.conversation_id, query: '', notes: new Map(), tools: new Map(), gates: new Map(), stop: '',todo:'' };
      const archived = ring.threadSnapshot?.(taskId)?.events || [];
      for (const event of archived) if (event.design_binding === binding && event.design_content) {
        cursor.query = event.design_query_id || cursor.query;
        if (event.kind === 'note') cursor.notes.set(event.design_message_id || 'stream', { text: event.text, seq: event.seq });
        if (event.kind === 'tool_start') cursor.tools.set(event.design_tool_id, { name: event.name, message: event.design_message_id, scope: event.design_scope, ended: false });
        if (event.kind === 'tool_end' && cursor.tools.has(event.design_tool_id)) cursor.tools.get(event.design_tool_id).ended = true;
        if (event.kind === 'gate_open' && event.design_gate_key) cursor.gates.set(event.design_gate_key, { opened: true, answered: false });
        if (event.kind === 'gate_answered' && event.design_gate_key && cursor.gates.has(event.design_gate_key)) cursor.gates.get(event.design_gate_key).answered = true;
        if (event.kind === 'stop') cursor.stop = event.design_message_id;
        if (event.kind === 'todo') cursor.todo=JSON.stringify([event.design_todo_tool_id,event.native_todo_items]);
      }
      cursors.set(taskId, cursor); while (cursors.size > 200) cursors.delete(cursors.keys().next().value);
    }
    const at = Date.parse(content.observed_at || '') || nowMs;
    const stamp = row => ({ ...row, abs_ms: at, design_conversation_id: id.conversation_id,
      design_binding: binding, design_tab_id:wt.tab_id,design_body_epoch:content.body_source_epoch||'', design_query_id: content.query_message_id, design_content: true });
    const rows = [];
    if (cursor.query !== content.query_message_id) {
      cursor.query = content.query_message_id; cursor.notes.clear(); cursor.tools.clear(); cursor.gates.clear(); cursor.stop = '';cursor.todo='';
      const prompt = content.messages.find(m => m.id === cursor.query && m.role === 'user');
      if (prompt?.text) rows.push(stamp({ kind: 'prompt', text: clamp(prompt.text, CAPS.promptText),
        full_prompt: clampBlock(prompt.text, 4000), prompt_origin: 'human', design_message_id: prompt.id }));
    }
    const note = (key, value) => {
      if (!value) return;
      const prior = cursor.notes.get(key);
      if (prior?.text === value) return;
      if (prior?.seq && ring.updateEvent?.(taskId, prior.seq, { text: value })) {
        cursor.notes.set(key, { text: value, seq: prior.seq }); return;
      }
      rows.push(stamp({ kind: 'note', text: value, design_message_id: key })); cursor.notes.set(key, { text: value });
    };
    for (const m of content.messages) if (m.role === 'assistant') note(m.id, clampBlock(m.text, CAPS.noteText));
    if (content.stream_text) note('stream', clampBlock(content.stream_text, CAPS.noteText));
    for (const tool of content.tools) {
      let prior = cursor.tools.get(tool.id);
      // Only the single streamed native tool may migrate to its committed message.
      if (prior && (prior.name !== tool.name || prior.message !== tool.message_id && !(prior.scope === 'streaming' && tool.scope === 'message'))) continue;
      if (!prior) {
        rows.push(stamp({ kind: 'tool_start', name: tool.name, detail: clamp(tool.detail, CAPS.detail),
          design_tool_id: tool.id, design_message_id: tool.message_id, design_scope: tool.scope }));
        prior = { name: tool.name, message: tool.message_id, scope: tool.scope, ended: false }; cursor.tools.set(tool.id, prior);
      } else if (tool.scope === 'message') { prior.message = tool.message_id; prior.scope = tool.scope; }
      if (tool.output && !prior.ended) {
        rows.push(stamp({ kind: 'tool_end', name: tool.name, detail: clamp(tool.output, CAPS.detail),
          design_tool_id: tool.id, design_message_id: tool.message_id, design_scope: tool.scope })); prior.ended = true;
      }
    }
    const todo=designNativeTodoEvent(content,snapshot,at);
    if(todo){const key=JSON.stringify([todo.design_todo_tool_id,todo.native_todo_items]);if(key!==cursor.todo){rows.push(stamp(todo));cursor.todo=key;}}
    for (const q of content.questions || []) {
      if (!q.questions?.length) continue;
      const answer = (content.receipts || []).find(a => a.record_id === q.message_id && a.question_id === q.question_id
        && a.round === q.round && a.ask_turn_id === q.ask_turn_id && a.order > q.order);
      const pending = snapshot.pending_gates?.some(g => g.kind === 'question' && g.question_id === q.question_id
        && g.round === q.round && g.ask_turn_id === q.ask_turn_id);
      // A historical invocation alone does not open a gate. Only the current
      // structural hold or this own native record's attributable receipt admits it.
      if (!pending && !answer) continue;
      const key = JSON.stringify([binding, content.query_message_id, q.message_id, q.question_id, q.round, q.ask_turn_id]);
      let prior = cursor.gates.get(key);
      const askedMs = Date.parse(q.asked_at || ''), answeredMs = Date.parse(answer?.answered_at || '');
      const timed = Number.isFinite(askedMs), answeredTimed = timed && Number.isFinite(answeredMs) && answeredMs >= askedMs;
      const identity = { gate_id: key, async_question: true, design_gate_key: key, design_question_id: q.question_id,
        design_question_round: q.round, design_ask_turn_id: q.ask_turn_id, design_question_record_id: q.message_id,
        native_gate_clock_available: timed, ...(timed ? { native_gate_opened_at: q.asked_at } : {}) };
      if (!prior) {
        rows.push({ ...stamp({ kind: 'gate_open', gate_kind: 'question', ...identity, questions: q.questions }),
          ...(timed ? { abs_ms: askedMs } : {}) });
        prior = { opened: true, answered: false }; cursor.gates.set(key, prior);
      }
      if (answer && !prior.answered) {
        rows.push({ ...stamp({ kind: 'gate_answered', gate_kind: 'question', ...identity,
          design_receipt_id: answer.message_id, answers: answer.answers }),
          native_gate_clock_available: answeredTimed, ...(answeredTimed ? { native_gate_answered_at: answer.answered_at } : {}),
          ...(answeredTimed ? { abs_ms: answeredMs, waited_ms: answeredMs - askedMs } : {}) });
        prior.answered = true;
      }
    }
    // The existing reducer alone names a confirmed terminal message. Text and
    // completed-looking tools cannot bypass its question/ready/verifier holds.
    const terminal = snapshot.native_terminal_assistant_id;
    if (['done','cancelled'].includes(snapshot.native_state) && terminal && cursor.stop !== terminal) {
      const message = content.messages.find(m => m.id === terminal && m.role === 'assistant');
      if (message?.text) {
        rows.push(stamp({ kind: 'stop', text: clampBlock(message.text, CAPS.stopText), design_message_id: terminal })); cursor.stop = terminal;
      }
    }
    const appended = rows.length ? ring.append(taskId, rows) : 0;
    for (const event of ring.snapshot(taskId, null).events) if (event.design_binding === binding && event.kind === 'note'
      && cursor.notes.get(event.design_message_id)?.text === event.text) cursor.notes.get(event.design_message_id).seq = event.seq;
    return appended+pumpChildren();
  }
  return { pump, clearBody, _cursors: cursors };
}
module.exports = { createBrowserDesignFeedAdapter };
