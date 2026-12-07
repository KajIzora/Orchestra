'use strict';
// Syntax only. A projection is not a native source capability. Factories retain
// their own private source/lease/owner and one-use handoff authority.
const {isDeepStrictEqual,types}=require('node:util');
const crypto=require('node:crypto');
const KIND='codex-plugin-question-interruption-v1';
const object=x=>!!x&&typeof x==='object'&&!Array.isArray(x);
const digest=x=>crypto.createHash('sha256').update(JSON.stringify(x)).digest('hex');
const uuid=x=>typeof x==='string'&&/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(x);
function questions(value){
 if(!Array.isArray(value)||!value.length||value.length>16)return null;
 const seen=new Set(),out=[];
 for(const q of value){
  if(!object(q)||Object.keys(q).some(k=>!['id','header','question','options','isOther','isSecret'].includes(k))
   ||typeof q.id!=='string'||!q.id||q.id.length>256||seen.has(q.id)||typeof q.header!=='string'||q.header.length>256
   ||typeof q.question!=='string'||!q.question||q.question.length>16384||!Array.isArray(q.options)||q.options.length>32
   ||['isOther','isSecret'].some(k=>Object.hasOwn(q,k)&&typeof q[k]!=='boolean'))return null;
  seen.add(q.id);const options=[];
  for(const o of q.options){if(!object(o)||Object.keys(o).some(k=>!['label','description'].includes(k))||typeof o.label!=='string'||o.label.length>1024||typeof o.description!=='string'||o.description.length>4096)return null;options.push({label:o.label,description:o.description});}
  out.push({id:q.id,header:q.header,question:q.question,options});
 }
 return Buffer.byteLength(JSON.stringify(out))<=65536?out:null;
}
// codex_hook_store.truncateDeep serializes each depth-four option object.
// Decode only that measured hook view; the native IPC grammar stays object-only.
function hookQuestions(value){
 if(!Array.isArray(value)||value.length>16)return null;
 const out=[];
 for(const q of value){
  if(!object(q)||!Array.isArray(q.options))return null;
  const options=[];
  for(const o of q.options){
   if(typeof o!=='string'){options.push(o);continue;}
   if(Buffer.byteLength(o)>8192)return null;
   try{const parsed=JSON.parse(o);if(JSON.stringify(parsed)!==o)return null;options.push(parsed);}catch{return null;}
  }
  out.push({...q,options});
 }
 return questions(out);
}
function watchKey(w){return JSON.stringify(['kind','provider','source','surface','host','remote_host','remoteHost','session_id','sessionId','thread_id','threadId','conversation_id','conversationId','transcript_path','transcriptPath','linked_at','stream_optin','workspace_path','workspacePath','execution_mode','executionMode'].map(k=>w?.[k]??null));}
function ownLayers(rows,thread,turn){
 const layers=[...rows];
 for(let i=0;i<layers.length;i++){
  const row=layers[i];if(!object(row))return false;
  for(const k of ['metadata','internal_chat_message_metadata_passthrough'])if(Object.hasOwn(row,k)){
   if(!object(row[k])||layers.length>=16)return false;layers.push(row[k]);
  }
  if(['session_id','sessionId','thread_id','threadId','conversation_id','conversationId'].some(k=>Object.hasOwn(row,k)&&row[k]!==thread)
   ||['turn_id','turnId','root_turn_id','rootTurnId'].some(k=>Object.hasOwn(row,k)&&row[k]!==turn))return false;
 }
 return true;
}
function createQuestionHistory(){
 let pending=null,epoch=null,lastRevision=null,lastQuestionState=null,broken=false;
 const clear=()=>{pending=null;epoch=null;lastRevision=null;lastQuestionState=null;broken=false;};
 function observe(state,binding,revision,observed){
  try{
   if(broken)return null;
   if(lastRevision!==null&&revision<lastRevision){pending=null;broken=true;return null;}
   if(binding.child||!Number.isSafeInteger(revision)||revision<0||!Number.isFinite(observed)||state.id!==binding.thread||state.sessionId!==binding.thread
    ||state.hostId!=='local'||state.source!=='vscode'||state.originator!=='codex_vscode'||state.cwd!==binding.cwd||state.rolloutPath!==binding.path
    ||['parent_thread_id','parentThreadId'].some(k=>state[k]!=null&&state[k]!=='')||state.isSubagent===true||state.is_subagent===true)throw Error('root');
   const h=state.turnHistory?.kind==='canonical'&&state.turnHistory.history;
   if(!h||h.isComplete!==true||!Number.isSafeInteger(h.generation)||h.generation<0||h.islands?.length!==1||!object(h.entitiesByKey)||!Array.isArray(state.requests)||state.requests.length>32)throw Error('history');
   const island=h.islands[0],entries=island.entries;
   if(!Array.isArray(entries)||!entries.length||entries.length>2000||island.olderBoundary?.status!=='exhausted'||island.newerBoundary?.status!=='exhausted')throw Error('index');
   const keys=entries.map(e=>e?.value);if(keys.some(k=>typeof k!=='string')||new Set(keys).size!==keys.length||Object.keys(h.entitiesByKey).some(k=>!keys.includes(k)))throw Error('index');
   const key=keys.at(-1),turn=h.entitiesByKey[key];
   if(!object(turn)||!uuid(turn.turnId)||turn.params?.threadId!==binding.thread||!Number.isFinite(turn.turnStartedAtMs)||turn.turnStartedAtMs<=0||turn.turnStartedAtMs>observed||!Array.isArray(turn.items)||turn.items.length>4096)throw Error('turn');
   if(!ownLayers([state,turn,turn.params],binding.thread,turn.turnId))throw Error('alias');
   const nextEpoch=JSON.stringify([h.generation,key,turn.turnId,turn.turnStartedAtMs]);
   // Source snapshots may repeat a revision. Only identical QUESTION state can
   // repeat: a changed request/response/status is not an advancing transition.
   // Other command/census metadata remains under its existing source policy.
   const reqs=state.requests.filter(r=>r?.method==='item/tool/requestUserInput');
   const questionResponses=turn.items.filter(i=>i?.type==='userInputResponse');
   const questionState=reqs.length||questionResponses.length
    ? {epoch:nextEpoch,requests:state.requests,responses:questionResponses,status:turn.status} : null;
   if(lastRevision!==null&&revision===lastRevision&&!isDeepStrictEqual(questionState,lastQuestionState)){
    pending=null;broken=true;return null;
   }
   lastQuestionState=structuredClone(questionState);
   if(epoch!==nextEpoch||lastRevision!==null&&revision<lastRevision){pending=null;epoch=nextEpoch;}
   lastRevision=revision;
   if(reqs.length>1)throw Error('ambiguous');
   const responseFor=id=>turn.items.filter(i=>i?.type==='userInputResponse'&&i.requestId===id);
   if(reqs.length){if(state.requests.length!==1)throw Error('mixed-requests');const r=reqs[0],q=r.params,qs=questions(q?.questions);
    if(!Number.isSafeInteger(r.id)||r.id<0||!object(q)||q.threadId!==binding.thread||q.turnId!==turn.turnId
     ||!/^call_[A-Za-z0-9_-]{1,200}$/.test(q.itemId||'')||q.isBlocking!==true||q.autoResolutionMs!==null||!qs||turn.status!=='inProgress')throw Error('request');
    if(!ownLayers([r,q],binding.thread,turn.turnId))throw Error('request-alias');
    const responses=responseFor(r.id),answer=responses[0];
    if(responses.length!==1||!ownLayers([answer],binding.thread,turn.turnId)||answer.id!==`user-input-response-${r.id}`||answer.turnId!==turn.turnId||answer.completed!==false||!object(answer.answers)||Object.keys(answer.answers).length||!isDeepStrictEqual(questions(answer.questions),qs))throw Error('response');
    const value={session_id:binding.thread,turn_id:turn.turnId,call_id:q.itemId,request_id:r.id,history_key:key,history_generation:h.generation,native_turn_started_at_ms:turn.turnStartedAtMs??null,questions_sha256:digest(qs),pending_observed_at_ms:observed,pending_revision:revision};
    if(!pending||!isDeepStrictEqual({...pending,pending_observed_at_ms:observed,pending_revision:revision},value))pending=value;
    return null;
   }
   if(!pending||state.requests.length!==0)return null;
   const responses=responseFor(pending.request_id),answer=responses[0];
   if(responses.length!==1||!ownLayers([answer],binding.thread,turn.turnId)||answer.id!==`user-input-response-${pending.request_id}`||answer.turnId!==pending.turn_id
    ||digest(questions(answer.questions))!==pending.questions_sha256||!object(answer.answers)||Object.keys(answer.answers).length)throw Error('response-lost');
   if(answer.completed!==true||turn.status!=='interrupted')return null;
   return Object.freeze({...pending,interrupted_observed_at_ms:observed,interrupted_revision:revision});
  }catch{clear();return null;}
 }
 return {observe,clear};
}
// Descriptor-only scan of typed roles, including serialized/Unicode JSON layers.
// Ordinary prose mentioning the marker is not a source record.
function candidate(input){const protectedFields=['codex-plugin-retained-completed-ssh-fields-v1','codex-plugin-retained-fields-component-v1'];
 // Routing refusal only. A missing marker cannot send complete private source
 // files through the generic recording spread. Never read getters or proxies.
 const value=(o,k)=>{if(!o||typeof o!=='object'||types.isProxy(o))return undefined;const d=Object.getOwnPropertyDescriptor(o,k);return d&&'value'in d?d.value:undefined;};
 const file=o=>typeof value(o,'text')==='string';
 const retained=o=>{const n=value(o,'native'),c=value(o,'captures');if(file(value(n,'root'))||file(value(n,'child')))return true;if(!Array.isArray(c)||types.isProxy(c))return false;return Object.values(Object.getOwnPropertyDescriptors(c)).some(d=>'value'in d&&(typeof value(d.value,'traceText')==='string'||typeof value(d.value,'httpText')==='string'));};
 const queue=[input],seen=new WeakSet(),strings=new Set();while(queue.length){const v=queue.pop();
 if(typeof v==='string'){if(strings.has(v)||!/^\s*[\[{\"]/.test(v)||!(v.includes(KIND)||protectedFields.some(x=>v.includes(x))||v.includes('native')&&v.includes('text')&&(v.includes('root')||v.includes('child'))||v.includes('captures')&&(v.includes('traceText')||v.includes('httpText'))||/\\u[0-9a-f]{4}/i.test(v)))continue;strings.add(v);try{queue.push(JSON.parse(v));}catch{};continue;}
 if(!v||typeof v!=='object'||types.isProxy(v)||seen.has(v))continue;seen.add(v);
 const descriptors=Object.getOwnPropertyDescriptors(v);const role=descriptors.source_kind;if(role&&'value'in role&&role.value===KIND)return true;
 for(const key of ['component','capture_family']){const d=descriptors[key];if(d&&'value'in d&&protectedFields.includes(d.value))return true;}
 if(retained(v))return true;
 for(const d of Object.values(descriptors))if('value'in d)queue.push(d.value);
 }return false;}
module.exports={KIND,questions,hookQuestions,watchKey,createQuestionHistory,candidate};
