/* Native conversation history source. No default model, hidden reasoning, lifecycle or clock projection: a packet states
   lifecycle_available false (no running state and no native clock). Its qualified final is read only as the current native
   turn's completion (lib/browser_chat.js chatgptRecordTurnDone). */
(function(root){
 'use strict';
 const SOURCE='chatgpt_plural_history_v1',UUID=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i,EPOCH=/^[A-Za-z0-9_-]{8,100}:(0|[1-9]\d{0,15})$/;
 const CAPS=Object.freeze({response:1048576,messages:500,text:10000,title:500});
 function page(raw){try{const u=new URL(raw),m=/^\/c\/([^/]+)\/?$/.exec(u.pathname);return ['https://chatgpt.com','https://chat.openai.com'].includes(u.origin)&&!u.username&&!u.password&&UUID.test(m?.[1]||'')?{cid:m[1].toLowerCase(),origin:u.origin,url:u.origin+'/c/'+m[1].toLowerCase()}:null;}catch(_){return null;}}
 function endpoint(raw,method,base){try{const p=page(base),u=new URL(raw,base),m=/^\/backend-api\/conversations\/([^/]+)$/.exec(u.pathname);
  return p&&String(method).toUpperCase()==='GET'&&u.origin===p.origin&&!u.username&&!u.password&&m?.[1].toLowerCase()===p.cid
   ?{conversation_id:p.cid,url:p.url}:null;}catch(_){return null;}}
 function singularEndpoint(raw,method,base){
  try{
   const p=page(base),u=new URL(raw,base);
   return p?.origin==='https://chatgpt.com'&&String(method).toUpperCase()==='GET'&&u.origin===p.origin
    &&!u.username&&!u.password&&!u.href.includes('#')&&u.pathname==='/backend-api/conversation/'+p.cid
    &&u.search==='?include_model_switcher_metadata=false'?{conversation_id:p.cid,url:p.url}:null;
  }catch(_){return null;}
 }
 function generationEndpoint(raw,method,base){try{const u=new URL(raw,base),p=new URL(base);return String(method).toUpperCase()==='POST'
  &&['https://chatgpt.com','https://chat.openai.com'].includes(p.origin)&&u.origin===p.origin&&!u.username&&!u.password
  &&/^\/backend-api\/(?:f\/)?conversation$/.test(u.pathname);}catch(_){return false;}}
 const attr=(n,k)=>{try{const v=n?.getAttribute?.(k);return v==null?null:String(v);}catch(_){return null;}};
 // The thread's main surface (the page's app shell): the one stated "browser" (the 2026-10-03 thread), else the only one stated at
 // all (the 2026-11-09 thread). Where several are stated, the one the page lays out: after a navigation the page keeps the page it
 // left as a second surface stated alike, with no box (live T0c 2026-11-09: the new-chat page beside the new conversation). None,
 // or several laid out, state no thread. The page's floating chat is not on it.
 const laidOut=n=>{try{const r=n.getBoundingClientRect?.();return !r||r.width>0||r.height>0;}catch(_){return false;}};
 function mainSurface(doc){const browser=Array.from(doc.querySelectorAll('[data-app-shell-main-surface="browser"]'));
  const shells=browser.length?browser:Array.from(doc.querySelectorAll('[data-app-shell-main-surface]'));if(shells.length<2)return shells[0]||null;
  const shown=shells.filter(laidOut);return shown.length===1?shown[0]:null;}
 // The 2026-11-09 thread (live D1, 2026-11-09): one [data-turn-key] element per exchange on the main surface, its key the exchange's
 // user message id, stating its own state (data-talvt-turn-state: complete at the send with the user's part only, in_progress while
 // the reply streams, complete with both parts at the reply's end) and its parts' roles (data-conversation-role: user, assistant).
 // The latest exchange is the thread's last one; one inside a dialog (a floating chat) is never the thread's. Read from the page's
 // attributes only, never text, visibility or a clock. `stated` is false where no turn states a known state (the 2026-10-03 thread
 // and older pages); a field the page does not state is empty. assistant_message_id is the exchange's one other message id: stated
 // only when every message id the exchange states is its key or that one id, and its user part states no other id.
 const TURN_STATES=Object.freeze(['complete','in_progress']);
 const MESSAGE_ID_ATTRS=Object.freeze(['data-chatgpt-selection-message-id','data-chatgpt-search-message-ids','data-dil-message-id','data-message-id']);
 const MESSAGE_ID_SELECTOR='[data-chatgpt-selection-message-id],[data-chatgpt-search-message-ids],[data-dil-message-id],[data-message-id]';
 function projectDOMTurn(doc){try{if(!doc?.querySelectorAll)return null;const main=mainSurface(doc);if(!main)return null;
  const turns=Array.from(main.querySelectorAll('[data-turn-key]')).filter(t=>!(typeof t.closest==='function'&&t.closest('[role="dialog"],dialog')));
  if(!turns.length||turns.length>500)return null;
  const turn=turns.at(-1),raw=String(attr(turn,'data-turn-key')||'').trim(),inTurn=sel=>[turn,...Array.from(turn.querySelectorAll(sel))];
  const key=UUID.test(raw)&&turns.filter(t=>String(attr(t,'data-turn-key')||'').trim()===raw).length===1?raw.toLowerCase():'';
  const states=inTurn('[data-talvt-turn-state]').map(n=>attr(n,'data-talvt-turn-state')).filter(v=>v!=null).map(v=>v.trim());
  const known=states.filter(v=>TURN_STATES.includes(v));
  const state=known.includes('in_progress')?'in_progress':known.length&&known.length===states.length?'complete':'';
  const roles=inTurn('[data-conversation-role]').map(n=>({n,role:String(attr(n,'data-conversation-role')||'').trim()})).filter(r=>r.role);
  const users=roles.filter(r=>r.role==='user').map(r=>r.n),assistants=roles.filter(r=>r.role==='assistant').map(r=>r.n);
  // The message ids the exchange states: each id attribute's own value (the search ids a space-separated list).
  const ids=[];let malformed=false;
  for(const n of inTurn(MESSAGE_ID_SELECTOR))for(const k of MESSAGE_ID_ATTRS){const v=attr(n,k);if(v==null)continue;
   for(const m of k==='data-chatgpt-search-message-ids'?v.trim().split(/\s+/).filter(Boolean):[v.trim()]){if(UUID.test(m))ids.push({id:m.toLowerCase(),n});else malformed=true;}}
  // The part an id is stated by: the role of its own or nearest role ancestor in the exchange, else of the one part it holds.
  const partOf=n=>{const up=typeof n.closest==='function'?n.closest('[data-conversation-role]'):null;
   if(up&&(up===turn||typeof turn.contains==='function'&&turn.contains(up)))return String(attr(up,'data-conversation-role')||'').trim();
   const holds=list=>list.some(x=>x!==n&&typeof n.contains==='function'&&n.contains(x)),u=holds(users),a=holds(assistants);
   return u&&!a?'user':a&&!u?'assistant':'';};
  const others=new Set(ids.map(x=>x.id));others.delete(key);
  const userOwn=ids.filter(x=>partOf(x.n)==='user').every(x=>x.id===key);
  return {key,state,stated:known.length>0,user:users.length,assistant:assistants.length,other_roles:roles.length-users.length-assistants.length,
   assistant_message_id:key&&!malformed&&userOwn&&others.size===1?[...others][0]:'',
   busy:attr(turn,'aria-busy')==='true'||!!turn.querySelector('[aria-busy="true"]'),turns:turns.length,element:turn,main};
 }catch(_){return null;}}
 // A selection's conversation id names this page's conversation: its own id, or the draft id a new chat states until the page is
 // loaded again (live T0d 2026-11-09: local-chatgpt:<uuid> on the new conversation's first turn, its own id after a reload). A
 // draft id names no server conversation, so it states no other one; the message ids must still be exactly the record's.
 const ownConversation=(v,cid)=>{const t=String(v??'').trim();return t.toLowerCase()===cid||/^local-chatgpt:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(t);};
 // The 2026-11-09 thread's pair: its latest exchange stated complete, with its user and assistant parts and no other role, nothing
 // busy, and exactly its key and one other message id (its reply's); a conversation id it states must be the page's own. The pair
 // source names the id family both app-shell threads state (the thread's search and selection message ids, the turn key).
 function turnStatePair(doc,active){const t=projectDOMTurn(doc);
  if(!t||!t.key||t.state!=='complete'||!t.user||!t.assistant||t.other_roles||t.busy||!t.assistant_message_id)return null;
  const stated=[t.element,...Array.from(t.element.querySelectorAll('[data-chatgpt-selection-conversation-id]'))]
   .map(n=>attr(n,'data-chatgpt-selection-conversation-id')).filter(v=>v!=null);
  if(stated.some(v=>!ownConversation(v,active.cid)))return null;
  return {user_message_id:t.key,chatgpt_current_message_id:t.assistant_message_id,chatgpt_message_pair_source:'native-thread-search-selection-ids'};}
 // Exact background-readable native message IDs, not text/count/observer-time joins.
 function projectDOMPair(doc,url){try{const active=page(url);if(!active||!doc?.querySelectorAll)return null;
  if(doc.querySelectorAll('[data-app-shell-main-surface="browser"]').length){const main=mainSurface(doc);if(!main)return null;
   const turns=Array.from(main.querySelectorAll('[data-turn-key]'));if(!turns.length||turns.length>500)return null;
   const turn=turns.at(-1),human=turn.getAttribute('data-turn-key');if(!UUID.test(human||'')||turns.filter(t=>t.getAttribute('data-turn-key')===human).length!==1)return null;
   const units=Array.from(turn.querySelectorAll('[data-chatgpt-search-unit-key][data-chatgpt-search-message-ids]'));if(!units.length||units.length>100)return turnStatePair(doc,active);
   const users=units.filter(u=>u.getAttribute('data-chatgpt-search-unit-key')?.endsWith(':user')&&u.querySelector('[data-user-message-bubble="true"]'));
   const ownIds=u=>Array.from(new Set(String(u.getAttribute('data-chatgpt-search-message-ids')||'').trim().split(/\s+/)));
   if(users.length!==1||ownIds(users[0]).length!==1||ownIds(users[0])[0]!==human)return turnStatePair(doc,active);
   const assistant=units.at(-1);if(!assistant.getAttribute('data-chatgpt-search-unit-key')?.endsWith(':assistant')||!assistant.querySelector('[data-conversation-role="assistant"]'))return turnStatePair(doc,active);
   const selections=Array.from(assistant.querySelectorAll('[data-chatgpt-selection-conversation-id][data-chatgpt-selection-message-id]'));
   if(selections.length!==1||!ownConversation(selections[0].getAttribute('data-chatgpt-selection-conversation-id'),active.cid))return turnStatePair(doc,active);
   const message=selections[0].getAttribute('data-chatgpt-selection-message-id'),ids=ownIds(assistant);
   // A turn that states itself in progress (the 2026-11-09 state) is not finished, whatever else it shows.
   if(!UUID.test(message||'')||ids.length!==1||ids[0]!==message||message===human||turn.querySelector('[aria-busy="true"]')
    ||attr(turn,'data-talvt-turn-state')==='in_progress'||turn.querySelector('[data-talvt-turn-state="in_progress"]'))return turnStatePair(doc,active);
   return {user_message_id:human.toLowerCase(),chatgpt_current_message_id:message.toLowerCase(),chatgpt_message_pair_source:'native-thread-search-selection-ids'};
  }
  const nodes=Array.from(doc.querySelectorAll('[data-message-author-role][data-message-id]'));if(!nodes.length)return turnStatePair(doc,active);if(nodes.length>1000)return null;
  const assistant=nodes.at(-1),users=nodes.filter(n=>n.getAttribute('data-message-author-role')==='user'),user=users.at(-1),human=user?.getAttribute('data-message-id'),message=assistant.getAttribute('data-message-id');
  if(assistant.getAttribute('data-message-author-role')!=='assistant'||!UUID.test(human||'')||!UUID.test(message||'')||human===message
   ||nodes.filter(n=>n.getAttribute('data-message-id')===human).length!==1||nodes.filter(n=>n.getAttribute('data-message-id')===message).length!==1)return null;
  const article=assistant.closest?.('[data-testid^="conversation-turn-"]');if(!article||article.querySelector('[aria-busy="true"]'))return null;
  const labels=new Set(Array.from(article.querySelectorAll('button')).map(b=>b.getAttribute('aria-label')||b.getAttribute('title')||''));
  if(!['Copy response','Good response','Bad response'].every(l=>labels.has(l)))return null;
  return {user_message_id:human.toLowerCase(),chatgpt_current_message_id:message.toLowerCase(),chatgpt_message_pair_source:'native-message-role-ids-completed-actions'};
 }catch(_){return null;}}
 function cohort(m){const x=m?.metadata;if(!x||!UUID.test(x.request_id||'')||!UUID.test(x.turn_exchange_id||'')||x.working_turn_id!==x.turn_exchange_id)return null;
  return [x.request_id,x.turn_exchange_id,x.working_turn_id].map(v=>v.toLowerCase());}
 function text(m){const c=m?.content;return c?.content_type==='text'&&Array.isArray(c.parts)&&c.parts.length>0&&c.parts.every(p=>typeof p==='string')
  ?c.parts.join(''):null;}
 const FIXED_CHOICE = /^<button block variant="outline" onClick=\{\(\)=>GenUI\.issueNewTurn\("([^"\\]*)"\)\}>([^<>]*)<\/button>$/;
 const QUESTION_MARKUP = /<(?:button|radio(?:-group)?|checkbox(?:-group)?)\b|\bGenUI\.issueNewTurn\b/i;
 function plainQuestionLabel(value, max) {
  return typeof value === 'string' && value.length > 0 && value.length <= max
   && value === value.trim() && !/[<>{}\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value);
 }
 function normalizeQuestion(value) {
  if (value?.multi !== false || !plainQuestionLabel(value.question, 300)
    || !Array.isArray(value.options) || value.options.length !== 2
    || !value.options.every(option => plainQuestionLabel(option, 120))
    || value.options[0] === value.options[1]) return null;
  return {question:value.question, options:[...value.options], multi:false};
 }
 // The selected Done reply in the owned Chat read contains one fixed-choice widget. Its two
 // button arguments must be plain labels, and its metadata constants independently list all
 // three strings. Read that literal form only. The compiled code and handlers never leave here.
 function fixedChoiceQuestion(message, answer) {
  const constants = message.metadata.model_dil_v2?.constants;
  if (!constants || typeof constants !== 'object' || Array.isArray(constants) || message.content.parts.length !== 1) return null;
  const lines = answer.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (lines.length !== 5 || lines[1] !== '<box gap={2}>' || lines[4] !== '</box>') return null;
  const options = [];
  for (const line of lines.slice(2, 4)) {
   const match = FIXED_CHOICE.exec(line);
   if (!match || match[1] !== match[2]) return null;
   options.push(match[2]);
  }
  const result = normalizeQuestion({question:lines[0], options, multi:false});
  const literals = Object.values(constants);
  if (!result || literals.length !== 3 || new Set(literals).size !== 3
    || ![result.question, ...result.options].every(label => literals.includes(label))) return null;
  return result;
 }
 const main=m=>m?.author?.role==='assistant'&&m.author.name==null&&m.recipient==='all'&&m.metadata?.is_visually_hidden_from_conversation!==true
  &&!m.metadata?.parent_tool_use_id&&!m.metadata?.agent_id;
 const WEB_TOOL='web.run';
 const isToolCall=m=>m.author?.role==='assistant'&&typeof m.recipient==='string'&&m.recipient!=='all';
 const isSearchQuery=value=>value?.type==='search_model_queries'&&Array.isArray(value.queries)
  &&value.queries.length>0&&value.queries.every(query=>typeof query==='string'&&query.trim());
 const isSearchResultGroup=value=>value?.type==='search_result_group'&&typeof value.domain==='string'&&value.domain.trim()
  &&Array.isArray(value.entries)&&value.entries.length>0&&value.entries.every(entry=>entry&&typeof entry==='object'&&!Array.isArray(entry));
 // Citation groups are JSON. Keep their array order, but ignore object member order.
 function sameJson(left,right){
  if(Object.is(left,right))return true;
  if(!left||!right||typeof left!=='object'||typeof right!=='object'||Array.isArray(left)!==Array.isArray(right))return false;
  const keys=Object.keys(left);
  return keys.length===Object.keys(right).length
   &&keys.every(key=>Object.prototype.hasOwnProperty.call(right,key)&&sameJson(left[key],right[key]));
 }
 // An ordinary Chat plural read can elide the result's parent. Qualify the result
 // by its own ID only when the selected final leads back to it and repeats its citations.
 function sparseWebResult(messages,byId,user,call,result,selected){
  const owner=selected.metadata,turn=owner.turn_id,resultIndex=messages.indexOf(result);
  const sameOwner=message=>message.metadata?.request_id===owner.request_id
   &&message.metadata?.turn_exchange_id===owner.turn_exchange_id&&message.metadata?.working_turn_id===owner.working_turn_id;
  const callParent=call.metadata.parent_id;
  if(typeof turn!=='string'||!UUID.test(turn)||call.metadata.turn_id!==turn||result.metadata.turn_id!==turn
   ||!sameOwner(user)||!sameOwner(call)||!sameOwner(result)||user.metadata.parent_tool_use_id||user.metadata.agent_id
   ||(callParent!=null&&(typeof callParent!=='string'||(callParent!==''&&!UUID.test(callParent))))
   ||call.metadata.is_complete!==true||call.metadata.finish_details?.type!=='stop'||result.end_turn!==null
   ||call.metadata.is_visually_hidden_from_conversation===true||result.metadata.is_visually_hidden_from_conversation===true
   ||messages[resultIndex-1]!==call
   ||(typeof callParent==='string'&&result.metadata.parent_id.toLowerCase()===callParent.toLowerCase())
   ||messages.some(m=>m!==call&&m!==result&&m.metadata?.turn_id===turn
    &&(m.author?.role==='tool'||(m.author?.role==='assistant'&&m.recipient!=='all')))
   ||!sameJson(selected.metadata.search_result_groups,result.metadata.search_result_groups))return false;
  let cursor=selected,index=messages.indexOf(cursor);
  while(index>resultIndex){
   const parentId=cursor.metadata.parent_id;
   if(typeof parentId!=='string'||!UUID.test(parentId))return false;
   const parent=byId.get(parentId.toLowerCase()),parentIndex=messages.indexOf(parent);
   if(parentIndex<resultIndex||parentIndex>=index||!sameOwner(parent)||parent.metadata.turn_id!==turn)return false;
   if(parent===result)return true;
   if(!main(parent)||parent.status!=='finished_successfully'||parent.end_turn!==false)return false;
   cursor=parent;index=parentIndex;
  }
  return false;
 }
 // On the retained Chat page, the search call and its result name the same request, exchange and
 // working turn. A separate query row or an exact direct link qualifies the call ID. A sparse
 // plural result qualifies only its own ID under the stricter selected-final proof above.
 // Leave incomplete or ambiguous episodes unstated, and never read the call or response text.
 function completedWebTool(messages,byId,user,selected,same,allowSparseWebResult){
  const rows=messages.filter(m=>same(m)&&(isToolCall(m)||m.author?.role==='tool'));
  if(rows.length!==2&&rows.length!==3)return null;
  const call=rows[0],result=rows.at(-1),resultGroups=result.metadata.search_result_groups;
  if(!isToolCall(call)||call.author.name!=null||call.recipient!==WEB_TOOL||call.end_turn!==false
   ||rows.slice(1).some(m=>m.author?.role!=='tool'||m.author.name!==WEB_TOOL||m.recipient!=='all')
   ||result.metadata.search_model_queries!==undefined
   ||!Array.isArray(resultGroups)||!resultGroups.length||!resultGroups.every(isSearchResultGroup))return null;
  let toolId=call.id;
  if(rows.length===2){
   const parentId=result.metadata.parent_id;
   if(typeof parentId!=='string'||!UUID.test(parentId))return null;
   const parent=byId.get(parentId.toLowerCase());
   if(parent!==call){
    if(parent||!allowSparseWebResult||!sparseWebResult(messages,byId,user,call,result,selected))return null;
    toolId=result.id;
   }
  }else{
   const query=rows[1],queryGroups=query.metadata.search_result_groups;
   if(!isSearchQuery(query.metadata.search_model_queries)
    ||(queryGroups!==undefined&&(!Array.isArray(queryGroups)||queryGroups.length!==0)))return null;
  }
  const first=messages.indexOf(user),last=messages.indexOf(selected);
  if(!rows.every(m=>{
   const index=messages.indexOf(m);
   if(index<=first||index>=last||m.status!=='finished_successfully'
    ||m.content?.content_type!=='text'||m.metadata.parent_tool_use_id||m.metadata.agent_id)return false;
   const parentId=m.metadata.parent_id;
   if(parentId==null||parentId==='')return true;
   if(!UUID.test(parentId))return false;
   const parent=byId.get(parentId.toLowerCase()),parentIndex=messages.indexOf(parent);
   // The plural record can retain the call's hidden system predecessor. Only the two-row
   // call/result shape may use it, and the exact result-to-call link above still applies.
   const hiddenCallParent=rows.length===2&&m===call&&parentIndex>first&&parentIndex===index-1
    &&parent.author?.role==='system'&&parent.author.name==null&&parent.recipient==='all'
    &&parent.status==='finished_successfully'&&parent.metadata?.is_visually_hidden_from_conversation===true
    &&!parent.metadata.parent_tool_use_id&&!parent.metadata.agent_id;
   return !parent||same(parent)&&parentIndex>=first&&parentIndex<index
    &&(parent===user||main(parent)||rows.includes(parent)||hiddenCallParent);
  }))return null;
  return {id:toolId.toLowerCase(),name:WEB_TOOL,state:'completed'};
 }
 // Deep research (live TR, TR2 2026-11-09): a turn that ran one states it as a tool message of its cohort (author tool, metadata.chatgpt_sdk
 // naming the research connector; channel commentary, content_type code), whose widget state (a JSON string) states the research's
 // status and, once completed, its report as a message of its own (report_message: an assistant message, channel final,
 // finished_successfully, end_turn, is_complete, finish stop, its text in string parts). The turn's selected final is then the
 // research's intro. A packet states native_research for such a turn and, for exactly one research completed with such a report, that
 // tool message's id and the report's text (research_report_text, body consent only): the turn's final text. Read from the record only.
 const RESEARCH_CONNECTOR='connector_openai_deep_research';
 const researchTool=m=>m?.author?.role==='tool'&&(m.metadata?.chatgpt_sdk?.attribution_id===RESEARCH_CONNECTOR
  ||m.metadata?.chatgpt_sdk?.resolved_pineapple_uri==='connectors://'+RESEARCH_CONNECTOR);
 function researchReport(m){try{if(m.channel!=='commentary'||m.content?.content_type!=='code')return null;
  const s=typeof m.metadata.chatgpt_sdk.widget_state==='string'?JSON.parse(m.metadata.chatgpt_sdk.widget_state):m.metadata.chatgpt_sdk.widget_state,r=s?.report_message;
  if(s?.status!=='completed'||r?.author?.role!=='assistant'||r.channel!=='final'||r.recipient!=='all'||r.status!=='finished_successfully'||r.end_turn!==true
   ||r.metadata?.is_complete!==true||r.metadata?.finish_details?.type!=='stop')return null;
  const t=text(r);return t!=null&&t.trim()&&t.length<=CAPS.text?t:null;}catch(_){return null;}}
 const secondsMs=value=>Number.isFinite(value)&&value>0?Math.round(value*1000):null;
 function normalizeNativeElapsedClock(clock){
  if(!clock||typeof clock!=='object'||Array.isArray(clock)||Object.keys(clock).length!==2)return null;
  const {started_ms,completed_ms}=clock;
  return Number.isSafeInteger(started_ms)&&started_ms>0&&Number.isSafeInteger(completed_ms)&&completed_ms>=started_ms
   ?{started_ms,completed_ms}:null;
 }
 function selectedElapsedClock(messages,user,selected,same){
  if(user.metadata?.agent_id||user.metadata?.parent_tool_use_id||![user.create_time,selected.create_time,selected.update_time].every(Number.isFinite)
   ||user.create_time<=0||selected.create_time<user.create_time||selected.update_time<selected.create_time)return null;
  const clock=normalizeNativeElapsedClock({started_ms:secondsMs(user.create_time),completed_ms:secondsMs(selected.update_time)});
  if(!clock)return null;
  // A later or clockless terminal in the same native cohort makes this interval ambiguous.
  const competing=messages.some(m=>m!==selected&&same(m)&&(m.metadata?.finish_details?.type==='interrupted'||main(m)&&m.channel==='final'&&m.end_turn===true)
   &&(!(Number.isFinite(m.create_time)&&m.create_time>0)||m.update_time!=null&&!Number.isFinite(m.update_time)
    ||Math.max(m.create_time,m.update_time??m.create_time)>=selected.update_time));
  return competing?null:clock;
 }
 function project(body,cid,{bodyAllowed=true,metadataAllowed=false,allowSparseWebResult=true,allowNativeElapsed=true}={}){try{
  if(!bodyAllowed||!body||typeof body!=='object'||body.conversation_id?.toLowerCase()!==cid||!UUID.test(body.current_node||'')
   ||!Array.isArray(body.messages)||!body.messages.length||body.messages.length>CAPS.messages
   ||body.page_info?.has_next_page!==false||typeof body.page_info?.has_previous_page!=='boolean'||body.context_truncation_continuation!=null)return null;
  // The page reads its latest ten turns (num_turns=10): a longer conversation's latest page states has_previous_page true. That
  // page holds the current node's whole turn; its selected cohort's user message must be in it (below), or nothing projects.
  const byId=new Map();for(const m of body.messages){if(!m||!UUID.test(m.id||'')||byId.has(m.id.toLowerCase()))return null;byId.set(m.id.toLowerCase(),m);}
  const selected=byId.get(body.current_node.toLowerCase()),bound=cohort(selected);
  if(!main(selected)||!bound||selected.channel!=='final'||selected.status!=='finished_successfully'||selected.end_turn!==true
    ||selected.metadata?.is_complete!==true||selected.metadata?.finish_details?.type!=='stop')return null;
  const same=m=>JSON.stringify(cohort(m))===JSON.stringify(bound);
  const users=body.messages.filter(m=>same(m)&&m.author?.role==='user'&&m.author.name==null&&m.recipient==='all'
    &&m.metadata?.is_visually_hidden_from_conversation!==true);
  if(users.length!==1||users[0].status!=='finished_successfully')return null;
  // This native DTO is sparse: intermediate parent nodes may be elided. Do not invent a path.
  // Its explicit selected node + unique native request/working-turn cohort is the admission join.
  if(UUID.test(selected.metadata.parent_id||'')){
   const parent=byId.get(selected.metadata.parent_id.toLowerCase());
   if(parent&&(!same(parent)||!(main(parent)||parent.id===users[0].id)))return null;
  }
  const prompt=text(users[0]),answer=text(selected);
  if(prompt==null||answer==null||!prompt.trim()||!answer.trim()||prompt.length>CAPS.text||answer.length>CAPS.text)return null;
  const out={conversation_id:cid,native_message_id:selected.id.toLowerCase(),native_user_message_id:users[0].id.toLowerCase(),native_request_id:bound[0],
    native_turn_exchange_id:bound[1],native_working_turn_id:bound[2],binding_basis:'selected-current-node-and-unique-native-request-cohort',
    native_final_qualified:true,history_only:true,lifecycle_available:false};
  out.prompt=prompt;
  // DIL also accompanies ordinary replies with citations or no controls.
  if(Object.hasOwn(selected.metadata,'model_dil_v2')&&QUESTION_MARKUP.test(answer)){
   const question=body.conversation_origin===null?fixedChoiceQuestion(selected,answer):null;
   if(!question)return null;
   out.native_question=question;out.text=question.question;
  }else out.text=answer;
  if(typeof body.title==='string'&&body.title.trim())out.native_title=body.title.trim().slice(0,CAPS.title);
  const webTool=completedWebTool(body.messages,byId,users[0],selected,same,allowSparseWebResult&&body.conversation_origin===null);
  if(webTool)out.native_tools=[webTool];
  const research=body.messages.filter(m=>same(m)&&researchTool(m));
  if(research.length){out.native_research=true;const report=research.length===1?researchReport(research[0]):null;
   if(report!=null&&bodyAllowed){out.native_research_message_id=research[0].id.toLowerCase();out.research_report_text=report;}}
  if(allowNativeElapsed&&body.conversation_origin===null&&!research.length){
   const clock=selectedElapsedClock(body.messages,users[0],selected,same);
   if(clock)out.native_elapsed_clock=clock;
  }
  if(metadataAllowed){const x=selected.metadata,model=x.resolved_model_slug,alias=x.model_slug;
   if(typeof model==='string'&&/^[A-Za-z0-9_.:-]{1,200}$/.test(model)&&alias===model)out.model=model;
   if(out.model&&typeof x.thinking_effort==='string'&&/^[a-z_]{1,30}$/.test(x.thinking_effort))out.native_effort=x.thinking_effort;
   if(out.model)out.metadata_source='native-selected-assistant-message-metadata';
  }
  return out;
 }catch(_){return null;}}
 // The singular fallback is a complete tree. Walk only the selected chain and require every
 // node identity and parent backlink on that chain. Never collect messages from sibling branches.
 function projectSingular(body,cid,options){
  const mapping=body?.mapping,selected=body?.current_node,rootNodeId='client-created-root';
  if(options?.bodyAllowed===false||body?.conversation_id!==cid||!UUID.test(cid||'')||body.conversation_origin!==null
   ||body.context_truncation_continuation!=null||Object.hasOwn(body,'messages')||typeof selected!=='string'||!UUID.test(selected)
   ||!mapping||typeof mapping!=='object'||Array.isArray(mapping))return null;
  const messages=[],seen=new Set();
  let id=selected,child=null;
  for(;;){
   if(seen.has(id)||!Object.hasOwn(mapping,id))return null;
   seen.add(id);
   const node=mapping[id];
   if(node?.id!==id||!Array.isArray(node.children)||child!==null&&node.children.filter(key=>key===child).length!==1)return null;
   if(id===rootNodeId){
    if(node.parent!==null||node.message!==null||!messages.length)return null;
    return project({conversation_id:cid,conversation_origin:body.conversation_origin,current_node:selected,title:body.title,
     messages:messages.reverse(),page_info:{has_previous_page:false,has_next_page:false}},cid,{...options,allowSparseWebResult:false,allowNativeElapsed:false});
   }
   if(messages.length>=CAPS.messages||typeof node.parent!=='string'||node.parent!==rootNodeId&&!UUID.test(node.parent)||node.message?.id!==id)return null;
   messages.push(node.message);
   child=id;
   id=node.parent;
  }
 }
 // The conversation's own origin, a conversation-level fact of the same record (live W1 2026-11-09): the record's top-level
 // conversation_origin is 'tpp' on a Work-tab conversation (ChatGPT Work in the cloud; ChatGPT.app's catalog states the same value
 // for the same conversation id) and null on a Chat-tab one (every retained chatgpt.com Chat read). It is read whatever the record's
 // final states (a Work turn's final states no is_complete or finish_details, so project() above refuses it), never from text.
 // null: this record states no origin of this conversation. '' is the Chat value; another token is stated as read (no route decides
 // by it).
 function projectOrigin(body,cid){try{
  if(!body||typeof body!=='object'||typeof body.conversation_id!=='string'||body.conversation_id.toLowerCase()!==cid||!Object.hasOwn(body,'conversation_origin'))return null;
  const o=body.conversation_origin;return o===null?{conversation_origin:''}:typeof o==='string'&&/^[a-z_]{1,32}$/.test(o)?{conversation_origin:o}:null;
 }catch(_){return null;}}
 function normalizePacket(p,{requireTab=false}={}){
  const scope=page(p?.url);
  if(p?.acquisition!==undefined&&!['passive-native-request','observer-retained-read'].includes(p.acquisition))return null;
  if(!scope||p.provider!=='chatgpt'||p.surface!=='chat'||p.source!==SOURCE||p.conversation_id!==scope.cid||p.host||p.remote_host
   ||p.history_only!==true||p.lifecycle_available!==false||p.final!==undefined||p.state!==undefined||p.native_clock!==undefined
   ||!UUID.test(p.source_epoch||'')||!UUID.test(p.request_id||'')||!EPOCH.test(p.body_source_epoch||'')||p.body_consent!==true
   ||!Number.isSafeInteger(p.request_sequence)||p.request_sequence<1||!Number.isSafeInteger(p.generation_sequence)||p.generation_sequence<0
   ||!Number.isFinite(p.request_started_at)||p.request_started_at<0||!Number.isFinite(p.t)||p.t<p.request_started_at
   ||!['request_start','history_response','source_loss'].includes(p.event_kind)||typeof p.source_available!=='boolean'
   ||requireTab&&(!Number.isInteger(p.tab_id)||p.tab_id<=0))return null;
  const out=Object.fromEntries(['provider','surface','source','conversation_id','source_epoch','body_source_epoch','body_consent','request_id',
   'request_sequence','generation_sequence','request_started_at','t','event_kind','source_available','history_only','lifecycle_available'].map(k=>[k,p[k]]));out.url=scope.url;out.acquisition=p.acquisition||'passive-native-request';
  if(Number.isInteger(p.tab_id)&&p.tab_id>0)out.tab_id=p.tab_id;
  if(p.event_kind==='history_response'){
   if(!p.source_available||p.native_final_qualified!==true||p.binding_basis!=='selected-current-node-and-unique-native-request-cohort'
    ||['native_message_id','native_user_message_id','native_request_id','native_turn_exchange_id','native_working_turn_id'].some(k=>!UUID.test(p[k]||''))
    ||p.native_turn_exchange_id!==p.native_working_turn_id||typeof p.prompt!=='string'||!p.prompt.trim()||p.prompt.length>CAPS.text
    ||typeof p.text!=='string'||!p.text.trim()||p.text.length>CAPS.text)return null;
   for(const k of ['native_message_id','native_user_message_id','native_request_id','native_turn_exchange_id','native_working_turn_id','binding_basis','native_final_qualified','prompt','text'])out[k]=p[k];
   if(p.native_elapsed_clock!==undefined){
    const clock=normalizeNativeElapsedClock(p.native_elapsed_clock);
    if(!clock||p.native_research!==undefined
     ||p.native_message_id.toLowerCase()===p.native_user_message_id.toLowerCase())return null;
    if(clock.completed_ms<=p.request_started_at)out.native_elapsed_clock=clock;
   }
   if(typeof p.native_title==='string')out.native_title=p.native_title.slice(0,CAPS.title);
   if(p.native_question!==undefined){
    const question=normalizeQuestion(p.native_question);
    if(!question||p.text!==question.question||p.native_message_id.toLowerCase()===p.native_user_message_id.toLowerCase())return null;
    out.native_question=question;
   }
   if(p.native_tools!==undefined){
    const tool=Array.isArray(p.native_tools)&&p.native_tools.length===1?p.native_tools[0]:null;
    if(!tool||typeof tool.id!=='string'||!UUID.test(tool.id)||tool.name!==WEB_TOOL||tool.state!=='completed')return null;
    const id=tool.id.toLowerCase();
    if(id===String(p.native_user_message_id).toLowerCase()||id===String(p.native_message_id).toLowerCase())return null;
    out.native_tools=[{id,name:WEB_TOOL,state:'completed'}];
   }
   // Deep research (project): native_research, and with it the research's id and its report's text, only together.
   if(p.native_research!==undefined){if(p.native_research!==true)return null;out.native_research=true;}
   if(p.native_research_message_id!==undefined||p.research_report_text!==undefined){
    if(out.native_research!==true||!UUID.test(p.native_research_message_id||'')||typeof p.research_report_text!=='string'||!p.research_report_text.trim()
     ||p.research_report_text.length>CAPS.text)return null;
    out.native_research_message_id=p.native_research_message_id.toLowerCase();out.research_report_text=p.research_report_text;}
   if(p.metadata_consent===true&&EPOCH.test(p.metadata_source_epoch||'')){out.metadata_consent=true;out.metadata_source_epoch=p.metadata_source_epoch;
    if(p.metadata_source==='native-selected-assistant-message-metadata'&&/^[A-Za-z0-9_.:-]{1,200}$/.test(p.model||'')){out.model=p.model;out.metadata_source=p.metadata_source;
     if(/^[a-z_]{1,30}$/.test(p.native_effort||''))out.native_effort=p.native_effort;}}
  }else if(p.prompt!==undefined||p.text!==undefined||p.model!==undefined||p.native_effort!==undefined||p.native_title!==undefined
   ||p.native_question!==undefined||p.native_tools!==undefined||p.native_research!==undefined||p.native_research_message_id!==undefined||p.research_report_text!==undefined||p.native_elapsed_clock!==undefined
   ||p.event_kind==='request_start'&&!p.source_available||p.event_kind==='source_loss'&&p.source_available)return null;
  return out;
 }
 const api={SOURCE,CAPS,page,endpoint,singularEndpoint,generationEndpoint,project,projectSingular,projectOrigin,projectDOMPair,projectDOMTurn,normalizePacket,normalizeNativeElapsedClock};
 if(typeof module==='object'&&module.exports)module.exports=api;else root.__orchestraChatGptHistorySignals=api;
})(typeof globalThis==='object'?globalThis:this);
