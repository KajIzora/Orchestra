'use strict';

// Observation-only browser Cowork form and independent roots. Native origin stays
// desktop_app; the web renderer and client platform do not rewrite that identity.
const crypto=require('node:crypto');
const {invalidAttribution}=require('../extensions/chat-watch/cowork-watch-signals');
const SCENARIO='native-structured-question-parallel-browser';
const SOURCE_PINS=Object.freeze({
 'browser-cowork-a-native-session.json':'543164a750bc1beefb8a42bdb1f882cf97ebfec9726158605d1441d0bddd5117',
 'browser-cowork-b-native-session.json':'b739c5010d95a2dcd4443b22a7e3524d699b0713ddf58dbc26bc319efbc127eb',
 'browser-cowork-two-fields-final-native-history.json':'35f69e548a476be27d2509a35f8af1c0f11d6dd14b9d15f278ba9bff566aecb3',
 'browser-cowork-parallel-b-final-native-history.json':'281a0472c728c6a1f62ec36d0db4e6cafb6297c1270a6f02782d4d1b302c7bef',
 'browser-cowork-two-fields-native-history-bounds.json':'08601f98b0b5ea2d5b37e3695652da4580b8d4d3c6a1f834a0db20261c7bc2dc',
 'browser-cowork-parallel-b-native-history-bounds.json':'1224bed3abc8ff39f473f466d0bc1880889e1b54fd3dae15d0a2b6ee3a16af4b',
 'browser-cowork-two-fields-send-bounds.json':'afadb0c303fab81d0ef4a1be412f5dbda2826b1fdd78f1864f45015cea3ff1b9',
 'browser-cowork-parallel-b-send-bounds.json':'a26eec358df95c41aeb737c3e1bb19d72f73a773ee79c99fc433aa8ab7eb72a2',
 'browser-cowork-two-fields-answer-bounds.json':'93bf1536c450c2ad16d44f1f0c8d1cfb8a787eb976956de69de25ebbd61a5577',
 'browser-cowork-parallel-b-answer-bounds.json':'a65f5979dc834c06c2f982f219d7217cf8d419005b06f92ddf960e677fbb5a80',
 'browser-cowork-two-fields-arm.json':'6b3f7da02b88a2a573a06c32ca1bd2ba26d7c046e98d518044c4734290c4a434',
 'browser-cowork-source-log.json':'58495cab37ba03aa298d5d30459f645748229afb8f244bca1a4ee1e4da3dbc56',
 'browser-cowork-two-fields-before.txt':'86cce1ac41ee03d45f16de2540a383550ef4877efa8769c45ece721fc06c37ea',
 'browser-cowork-two-fields-sent.txt':'f8aa6324fb84dd6a78e82e8fd46ac1b0811e9cf8c08dfc8dc56584f8ee7f8cee',
 'browser-cowork-parallel-b-before.txt':'d2bd79a7b7f61f47bf12ffcdced0313f919d359b2c23338311a22f273817492d',
 'browser-cowork-parallel-b-sent.txt':'16d4e015371bd4c3914224b615e715e92c96e1c7a674ed8e5d28a94baca11780',
 'browser-cowork-parallel-both-a.txt':'7ec248d32167202cd4e454992d80d7cfa2752c077e636bca82ca108c9d1fd288',
 'browser-cowork-parallel-both-b.txt':'b909c32eac0ea4ce8547e1f70a8cafcf018b91b6e2bd88d695134d61beb7ce4e',
 'browser-cowork-two-fields-second-gate.txt':'25bc85c693308e381238ecb31f796864935ae2185d3645bc15e7af7d6e51e386',
 'browser-cowork-parallel-a-done.txt':'9a8ffbfdd3da31d08db47148f8ad3aff793dcf9cf1308e17be136e5780b191fd',
 'browser-cowork-parallel-b-still-pending.txt':'709166539857dd1111e881f0cff734a46ac692d60863f3b8be4e9535622479c7',
 'browser-cowork-two-fields-final-after-reload.txt':'73b85385d674fe3e89b4f11ea3e80fdf27a4ff6f0c243c5ad22216f7b8602ab6',
 'browser-cowork-parallel-b-final.txt':'de97608b1594a489ab125a364eb3e1361f46d167817ebffc6657f1fb4e7c25c2',
});
const SOURCE_NAMES=Object.freeze(Object.keys(SOURCE_PINS)),ID=/^[A-Za-z0-9_.:-]{1,200}$/,SHA=/^[a-f0-9]{64}$/;
const DEFINITIONS={
 A:{prompt:'P25-BROWSER-COWORK-TWO-FIELDS',done:'P25-BROWSER-COWORK-ANSWER Red, Circle',userOrdinal:8,title:'P25 disposable cloud cowork',questions:[
  {header:'Color',multiSelect:false,options:[{description:'Choose Red',label:'Red'},{description:'Choose Blue',label:'Blue'}],question:'Choose a disposable color'},
  {header:'Shape',multiSelect:false,options:[{description:'Choose Circle',label:'Circle'},{description:'Choose Square',label:'Square'}],question:'Choose a disposable shape'}],answers:{'Choose a disposable color':'Red','Choose a disposable shape':'Circle'}},
 B:{prompt:'P25-BROWSER-COWORK-PARALLEL-B',done:'P25-BROWSER-COWORK-B-ANSWER Left',userOrdinal:6,title:'P25 Cowork parallel root',questions:[
  {header:'Root B',multiSelect:false,options:[{description:'Left',label:'Left'},{description:'Right',label:'Right'}],question:'Choose a disposable direction'}],answers:{'Choose a disposable direction':'Left'}},
};
const KINDS=['query','init','question_tool','question_gate','client_answers','question_result','parent_terminal'],SOURCES=['client','worker','worker','worker','client','worker','worker'];
const LINK_IDS=['session_id','query_id','worker_id','tool_id','request_id'];
const fail=s=>{throw new Error(`Cowork browser structured parallel refusal: ${s}`);},hash=x=>crypto.createHash('sha256').update(x).digest('hex'),copy=x=>JSON.parse(JSON.stringify(x));
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b),exact=(o,ks)=>o&&typeof o==='object'&&!Array.isArray(o)&&same(Object.keys(o).sort(),[...ks].sort());
const digestPins=p=>hash(SOURCE_NAMES.map(n=>`${n}\0${p[n]}\n`).join(''));
function consumedSourceDigest(files){if(!exact(files,SOURCE_NAMES)||SOURCE_NAMES.some(n=>!Buffer.isBuffer(files[n])))fail('exact source bytes required');return digestPins(Object.fromEntries(SOURCE_NAMES.map(n=>[n,hash(files[n])])));}
function assertCommon(e,session,query,required=true){
 const p=e.payload;if(invalidAttribution(e)||invalidAttribution(p)||p.uuid!==e.event_id||e.event_type!==p.type||required&&p.session_id!==session
  ||Object.hasOwn(p,'session_id')&&p.session_id!==session||Object.hasOwn(p,'user_message_uuid')&&p.user_message_uuid!==query
  ||Object.hasOwn(p,'user_message_uuids')&&!same(p.user_message_uuids,[query])||Object.hasOwn(p,'parent_tool_use_id')&&p.parent_tool_use_id!==null)fail('native common UUID/SDK/query/owner attribution differs');
 if(Object.hasOwn(p,'patch')){const v=p.patch;if(!v||typeof v!=='object'||Array.isArray(v)||invalidAttribution(v))fail('native patch attribution refused');
  for(const [k,want]of Object.entries({uuid:e.event_id,session_id:session,user_message_uuid:query,user_message_uuids:[query],parent_tool_use_id:null}))
   if(Object.hasOwn(v,k)&&!same(v[k],want)||Object.hasOwn(p,k)&&Object.hasOwn(v,k)&&!same(v[k],p[k]))fail('native common patch/top conflict');}
}
function sourceProof(root,sessionFile,history,bounds,send,answer){
 const d=DEFINITIONS[root],s=sessionFile?.response_shape;
 if(!exact(sessionFile,['response_shape'])||!s||invalidAttribution(sessionFile)||invalidAttribution(s)||invalidAttribution(s.config)||invalidAttribution(s.bound_device)||s.environment_kind!=='anthropic_cloud'||s.config?.origin!=='desktop_app'||s.config.model!=='claude-sonnet-5'||s.config.effort_level!=='low'
  ||s.title!==d.title||!/^cse_[A-Za-z0-9]+$/.test(s.id||'')||!ID.test(s.environment_id||'')||!ID.test(s.bound_device_uuid||'')||s.bound_device?.id!==s.bound_device_uuid
  ||!Array.isArray(s.client_metadata?.remote_cowork?.userSelectedFolders)||!s.client_metadata.remote_cowork.userSelectedFolders.length)fail('native bound-device Cowork cloud/config qualification missing');
 if(!exact(send,['tab_id','session_id','send_at_ms','model','effort','profile','extension_instance'])||send.session_id!==s.id||!Number.isSafeInteger(send.tab_id)||!Number.isSafeInteger(send.send_at_ms)
  ||send.model!=='Sonnet 5'||send.effort!=='Low'||send.profile!=='Orchestra Test Account'||!ID.test(send.extension_instance||''))fail('owned operator send/model/profile-display context differs');
 if(!exact(bounds,['source','tab_id','session_id','request_id','request_method','path','send_at_ms','read_at_ms','transport_loading_finished_observed','transport_events_truncated','reloaded_idle_after_native_answer'])
  ||bounds.source!=='native_cua_cdp_observed_response'||bounds.tab_id!==send.tab_id||bounds.session_id!==s.id||bounds.send_at_ms!==send.send_at_ms||!ID.test(bounds.request_id||'')
  ||bounds.request_method!=='GET'||bounds.path!==`/v1/code/sessions/${s.id}/events?limit=100`||!Number.isSafeInteger(bounds.read_at_ms)||bounds.transport_loading_finished_observed!==false
  ||bounds.transport_events_truncated!==(root==='B')||bounds.reloaded_idle_after_native_answer!==true)fail('native GET history response bounds/provenance drift');
 if(!exact(answer,['answer_at_ms','selected'])||!Number.isSafeInteger(answer.answer_at_ms)||!(send.send_at_ms<answer.answer_at_ms&&answer.answer_at_ms<bounds.read_at_ms)
  ||!same(answer.selected,root==='A'?['Red','Circle']:'Left'))fail('native operator answer bounds drift');
 if(!exact(history,['data','next_cursor','resume_cursor'])||!Array.isArray(history.data)||history.data.length!==100)fail('native descending 100-event current-window page required');
 const seen=new Set();for(const [i,e]of history.data.entries()){
  if(!/^[1-9][0-9]*$/.test(e.sequence_num||'')||i&&Number(e.sequence_num)!==Number(history.data[i-1].sequence_num)-1||!ID.test(e.event_id||'')||seen.has(e.event_id)
   ||!['client','worker'].includes(e.source)||!e.payload||!Number.isFinite(Date.parse(e.created_at)))fail('native descending page gap/duplicate/identity drift');seen.add(e.event_id);
 }
 if(history.next_cursor!==history.data.at(-1).sequence_num||history.resume_cursor!==history.next_cursor)fail('native page cursor differs');
 const events=[...history.data].reverse(),one=(xs,label)=>{if(xs.length!==1)fail(`one ${label} required`);return xs[0];};
 const query=one(events.filter(e=>e.source==='client'&&e.payload.type==='user'&&e.payload.parent_tool_use_id===null&&Date.parse(e.created_at)>=send.send_at_ms),'owned current user query'),qp=query.payload;
 if(qp.shouldQuery===false||qp.session_id!==s.id||qp.client_platform!=='web_claude_ai'||typeof qp.message?.content!=='string'||!qp.message.content.startsWith(`${d.prompt}. `)
  ||Date.parse(query.created_at)-send.send_at_ms>5000)fail('native current Cowork web query drift');
 const current=events.filter(e=>Number(e.sequence_num)>=Number(query.sequence_num));
 if(current.some(e=>e!==query&&e.source==='client'&&e.payload.type==='user'||e.payload.type==='control_request'&&e.payload.request?.subtype==='interrupt'))fail('extra query/interrupt in current window');
 const tools=current.flatMap(e=>e.payload.type==='assistant'&&Array.isArray(e.payload.message?.content)?e.payload.message.content.filter(c=>c.type==='tool_use').map(c=>({e,c})):[]);
 const tool=one(tools,'current native question tool'),worker=tool.e.payload.session_id;
 if(tool.c.name!=='AskUserQuestion'||!ID.test(tool.c.id||'')||!ID.test(worker||'')||tool.e.payload.parent_tool_use_id!==null||tool.e.payload.user_message_uuid!==qp.uuid
  ||!same(tool.e.payload.user_message_uuids,[qp.uuid])||!exact(tool.c.input,['questions'])||!same(tool.c.input.questions,d.questions))fail('native question schema/root dispatch drift');
 if(Object.hasOwn(tool.e.payload,'wire_tool_inputs')&&(!exact(tool.e.payload.wire_tool_inputs,[tool.c.id])||!same(tool.e.payload.wire_tool_inputs[tool.c.id],tool.c.input)))fail('native question wire/input conflict');
 const gate=one(current.filter(e=>e.payload.type==='control_request'&&e.payload.request?.subtype==='can_use_tool'),'native question gate'),g=gate.payload;
 if(!ID.test(g.request_id||'')||!exact(g.request,['display_name','input','requires_user_interaction','subtype','tool_name','tool_use_id'])||g.request.display_name!=='AskUserQuestion'
  ||g.request.tool_name!=='AskUserQuestion'||g.request.tool_use_id!==tool.c.id||g.request.requires_user_interaction!==true||!same(g.request.input,tool.c.input))fail('native gate is not owned structured question');
 const clear=one(current.filter(e=>e.payload.type==='control_response'&&e.payload.response?.request_id===g.request_id),'actual client answer'),r=clear.payload.response;
 if(clear.source!=='client'||!exact(r,['request_id','response','subtype'])||r.subtype!=='success'||!exact(r.response,['behavior','toolUseID','tool_name','updatedInput'])
  ||r.response.behavior!=='allow'||r.response.toolUseID!==tool.c.id||r.response.tool_name!=='AskUserQuestion'||!same(r.response.updatedInput,{answers:d.answers,questions:d.questions}))fail('actual native answers do not bind the whole owned form');
 const result=one(current.filter(e=>e.payload.type==='user'&&Array.isArray(e.payload.message?.content)&&e.payload.message.content.some(c=>c.type==='tool_result'&&c.tool_use_id===tool.c.id)),'owned native question result');
 if(result.payload.message.content.filter(c=>c.type==='tool_result').length!==1||result.payload.parent_tool_use_id!==null||!same(result.payload.tool_use_result,{answers:d.answers,questions:d.questions})
  ||result.payload.message.content.some(c=>c.type==='tool_result'&&c.tool_use_id===tool.c.id&&c.is_error===true))fail('native question result does not preserve both actual answers');
 const terminal=one(current.filter(e=>e.payload.type==='result'&&e.payload.parent_tool_use_id==null),'current native parent terminal');
 if(terminal.payload.subtype!=='success'||terminal.payload.terminal_reason!=='completed'||terminal.payload.stop_reason!=='end_turn'||terminal.payload.is_error!==false
  // The observed anonymous post-question continuation states no producer
  // discriminator. Any stated origin, even malformed, defeats this binding.
  ||Object.hasOwn(terminal.payload,'origin')||Object.hasOwn(terminal.payload,'terminal_origin')
  ||Number(terminal.sequence_num)!==Number(current.at(-1).sequence_num)||Date.parse(terminal.created_at)>bounds.read_at_ms||Date.parse(clear.created_at)<answer.answer_at_ms)fail('complete current window first owned terminal/answer bounds drift');
 const init=one(current.filter(e=>e.payload.type==='system'&&e.payload.subtype==='init'&&Number(e.sequence_num)<Number(tool.e.sequence_num)),'current SDK init');
 if(init.payload.model!=='claude-sonnet-5'||init.payload.claude_code_version!=='2.1.285'||init.payload.permissionMode!=='default')fail('native current SDK/model/mode drift');
 const chain=[query,init,tool.e,gate,clear,result,terminal],ids={session_id:s.id,query_id:qp.uuid,worker_id:worker,tool_id:tool.c.id,request_id:g.request_id};
 for(const [i,e]of chain.entries()){
  if(e.source!==SOURCES[i])fail('native proof source differs');assertCommon(e,i===0?s.id:worker,qp.uuid,![3,4].includes(i));
  if(i&&(Number(e.sequence_num)<=Number(chain[i-1].sequence_num)||Date.parse(e.created_at)<Date.parse(chain[i-1].created_at)))fail('native question/gate/actual answer/result/terminal order drift');
 }
 return {root,ids,tab:send.tab_id,title:`${s.title} - Claude`,device_key:hash(s.bound_device_uuid),chain,
  proofs:chain.map((e,i)=>({kind:KINDS[i],sequence:Number(e.sequence_num),source:e.source,event_sha256:hash(e.event_id),...ids}))};
}
// Correlate only retained structure. Text, inputs, answer bodies and stats are
// deliberately excluded; an omitted projected field is not manufactured.
function assertProjectedProof(projected, native) {
 if(!projected||projected.event_id!==native.event_id||projected.sequence_num!==native.sequence_num||projected.source!==native.source
  ||invalidAttribution(projected)||invalidAttribution(projected.payload)||!projected.payload||typeof projected.payload!=='object'||Array.isArray(projected.payload))fail('selected HTTP/log event identity or refusal differs');
 for(const k of ['event_type','created_at'])if(Object.hasOwn(projected,k)&&!same(projected[k],native[k]))fail('selected HTTP/log event header differs');
 const p=projected.payload,n=native.payload;
 if(p.type==='unsupported'){
  if(!exact(p,['type'])||n.type!=='system'||n.subtype!=='init')fail('selected proof cannot be replaced by unsupported attribution');
  return;
 }
 if(p.type!==n.type)fail('selected HTTP/log native payload role differs');
 const fields=['type','subtype','uuid','session_id','user_message_uuid','user_message_uuids','parent_tool_use_id','request_id','terminal_reason','stop_reason','is_error','origin','terminal_origin','shouldQuery'];
 for(const k of fields)if(Object.hasOwn(p,k)&&!same(p[k],n[k]))fail('selected HTTP/log common SDK/query/owner/UUID/type differs');
 const retained=(a,b,keys)=>{
  if(!a||typeof a!=='object'||Array.isArray(a)||!b||typeof b!=='object'||Array.isArray(b)||invalidAttribution(a))fail('selected HTTP/log structural control malformed');
  for(const k of [...new Set([...fields,...keys])])if(Object.hasOwn(a,k)&&!same(a[k],b[k]))fail('selected HTTP/log tool/request/response/result structure differs');
 };
 if(Object.hasOwn(p,'request'))retained(p.request,n.request,['subtype','tool_name','tool_use_id','requires_user_interaction','display_name']);
 if(Object.hasOwn(p,'response')){
  retained(p.response,n.response,['subtype','request_id']);
  if(Object.hasOwn(p.response,'response'))retained(p.response.response,n.response?.response,['behavior','toolUseID','tool_name']);
 }
 if(Object.hasOwn(p,'message')){
  if(!p.message||invalidAttribution(p.message)||!Array.isArray(p.message.content)||!Array.isArray(n.message?.content))fail('selected HTTP/log message structure malformed');
  const types=['tool_use','tool_result'],a=p.message.content.filter(c=>types.includes(c.type)),b=n.message.content.filter(c=>types.includes(c.type));
  if(a.length!==b.length)fail('selected HTTP/log tool block count differs');
  for(let i=0;i<a.length;i++)retained(a[i],b[i],['type','id','name','tool_use_id','is_error']);
 }
 if(Object.hasOwn(p,'patch'))retained(p.patch,n.patch,fields);
}
function parseAX(text){
 if(typeof text!=='string'||!/^Browser tab: \d+, Title: "[^"]+", URL: "https:\/\/claude\.ai\/cowork\/cse_[A-Za-z0-9]+"\.\n/.test(text))fail('native Cowork browser text required');
 const rows=[],stack=[],ids=new Set();for(const line of text.split('\n')){const m=/^(\t*)(\d+) (.*)$/.exec(line);if(!m)continue;if(ids.has(m[2]))fail('duplicate AX node ID');ids.add(m[2]);const depth=m[1].length;while(stack.length&&rows[stack.at(-1)].depth>=depth)stack.pop();
  const parts=/^(AXWebArea|text entry area \(settable\)|text field \(settable\)|pop up button|checkbox|container|heading|button|link|text)(?: |$)(.*)$/.exec(m[3]),value=parts?.[2]||m[3];
  rows.push({depth,role:parts?.[1]||'other',value:value.replace(/^\((?:expanded|collapsed|disabled)\) /,'').replace(/^Description: /,'').replace(/, ID:.*$/,'').replace(/, Secondary Actions:.*$/,''),disabled:value.startsWith('(disabled) '),parent:stack.at(-1)??null});stack.push(rows.length-1);
 }return rows;
}
function subtree(rows,i){let end=i+1;while(end<rows.length&&rows[end].depth>rows[i].depth)end++;return {end,rows:rows.slice(i+1,end)};}
function unique(rows,role,value){const hits=rows.flatMap((r,i)=>r.role===role&&r.value===value?[i]:[]);if(hits.length!==1)fail(`one owned native ${role} required`);return hits[0];}
function uiProof(text,proof,phase,field=null){
 const d=DEFINITIONS[proof.root],header=`Browser tab: ${proof.tab}, Title: "${proof.title}", URL: "https://claude.ai/cowork/${proof.ids.session_id}".\n`;
 if(!text.startsWith(header))fail('native tab/title/Cowork route differs');const rows=parseAX(text),wi=unique(rows,'AXWebArea',`${proof.title}, URL: claude.ai/cowork/${proof.ids.session_id}`);
 if(wi!==0||rows[wi].depth!==0||rows[wi].parent!==null||rows.filter(r=>r.role==='AXWebArea').length!==1||subtree(rows,wi).end!==rows.length)fail('one owned AX root must own every native UI fact');
 const ci=unique(rows,'container','Chat messages'),chat=subtree(rows,ci),model=unique(rows,'pop up button','Model: Sonnet 5 Low');if(model>ci&&model<chat.end)fail('native model control cannot be transcript prose');
 const messages=rows.flatMap((r,i)=>i>ci&&i<chat.end&&r.role==='container'&&/^Message \d+ of \d+$/.test(r.value)?[{i,...r,n:Number(r.value.split(' ')[1]),total:Number(r.value.split(' ')[3])}]:[]),done=['done','done_reload'].includes(phase),before=phase==='before',userOrdinal=phase==='done_reload'&&proof.root==='A'?7:d.userOrdinal;
 const max=before?userOrdinal-1:done?userOrdinal+1:userOrdinal,total=before?max:userOrdinal+1;
 if(!messages.length||messages.at(-1).n!==max||messages.some(m=>m.n>max||m.total!==total)||new Set(messages.map(m=>m.n)).size!==messages.length)fail('native current Cowork numbered turn differs');
 if(before)return {root:proof.root,phase,snapshot_kind:'full_native_ax',owned_route:true,form_visible:false,field_index:null,root_terminal:false};
 const user=messages.filter(m=>m.n===userOrdinal);if(user.length!==1)fail('owned native user turn missing');const prompt=subtree(rows,user[0].i);unique(prompt.rows,'heading',`You said: ${d.prompt}., Value: 2`);
 if(!prompt.rows.some(r=>r.role==='text'&&r.value.startsWith(`${d.prompt}. `)))fail('owned native prompt text missing');
 if(phase==='done_reload'){if(rows.some(r=>r.role==='text'&&r.value==='Claude is responding'))fail('reloaded native UI still responding');}
 else unique(rows,'text',done?'Claude finished the response':'Claude is responding');
 const stops=rows.filter(r=>r.role==='button'&&r.value==='Stop response');if(stops.length!==(done?0:1))fail('native response control phase differs');
 if(done){
  const response=messages.filter(m=>m.n===userOrdinal+1);if(response.length!==1||response[0].i!==prompt.end||subtree(rows,response[0].i).end!==chat.end||rows.some(r=>r.role==='container'&&r.value==='Currently streaming message'))fail('owned native response terminal topology differs');
  unique(subtree(rows,response[0].i).rows,'text',d.done);
  if(rows.some(r=>r.role==='container'&&d.questions.some(q=>q.question===r.value)))fail('native question form did not clear');
 }else{
  const stream=unique(rows,'container','Currently streaming message');
  if(stream!==prompt.end||subtree(rows,stream).end!==chat.end||rows[stream].depth!==rows[user[0].i].depth||rows[stream].parent!==rows[user[0].i].parent)fail('native pending stream must immediately follow owned user inside Chat');
  const q=d.questions[field],card=unique(rows,'container',q.question);if(card<=stream||card<chat.end||rows[card].parent===null||rows[rows[card].parent].parent!==rows[ci].parent||rows[rows[card].parent].depth!==rows[ci].depth||rows[rows[card].parent].role!=='container'||rows[card].depth!==rows[rows[card].parent].depth+1)fail('native question card must be outside transcript in owned form wrapper');
  const body=subtree(rows,card).rows;unique(body,'text',q.question);for(const option of q.options)unique(body,'checkbox',`${option.label} ${option.description}, Value: 0`);
  if(body.filter(r=>r.role==='checkbox').length!==2)fail('native choice set differs');unique(body,'button','Skip');
  if(proof.root==='A'){
   unique(body,'text',`${field+1} of 2`);const prev=unique(body,'button','Previous question'),next=unique(body,'button','Next question');
   if(body[prev].disabled!==(field===0)||body[next].disabled!==(field===1))fail('native multi-field navigation differs');
  }
 }
 return {root:proof.root,phase,snapshot_kind:'full_native_ax',owned_route:true,form_visible:!done,field_index:done?null:field,root_terminal:done};
}
function sentDiffProof(text,before,proof){
 const d=DEFINITIONS[proof.root],header=`Browser tab: ${proof.tab}, Title: "${proof.title}", URL: "https://claude.ai/cowork/${proof.ids.session_id}".\n`;
 if(!text.startsWith(`${header}The following is a diff from the previous accessibility tree`)||!/^Removed element IDs: [0-9, -]+$/m.test(text))fail('native sent diff provenance missing');
 const entries=text.split('\n').filter(l=>/^[+~]\t/.test(l)),rows=parseAX(header+entries.map(l=>l.slice(1)).join('\n'));
 if(rows.some(r=>r.role==='AXWebArea'||r.depth<6))fail('native sent diff contains foreign root');
 const messages=rows.filter(r=>r.role==='container'&&/^Message \d+ of \d+$/.test(r.value));
 if(messages.length!==d.userOrdinal-1||messages.some((r,i)=>r.value!==`Message ${i+1} of ${d.userOrdinal}`))fail('native sent diff renumbered/extra turn');
 const stream=unique(rows,'container','Currently streaming message'),prompt=subtree(rows,stream),heading=unique(rows,'heading',`You said: ${d.prompt}., Value: 2`);
 if(rows[stream].depth!==8||rows[heading].parent!==stream||rows[heading].depth!==9||rows.filter(r=>r.role==='heading').length!==1
  ||!prompt.rows.some(r=>r.role==='text'&&r.value.startsWith(`${d.prompt}. `)))fail('native sent prompt stream ownership differs');
 unique(rows,'text','Claude is responding');unique(rows,'button','Stop response');
 const id=before.match(/^\t{10}(\d+) text entry area .*Description: Write your prompt to Claude, Value: /m);
 if(!id||!new RegExp(`^~\\t{10}${id[1]} text entry area .*Description: Write your prompt to Claude, Value: `,'m').test(text))fail('sent diff not bound to before composer');
 return {root:proof.root,phase:'sent',snapshot_kind:'native_diff_against_before',owned_route:true,form_visible:false,field_index:null,root_terminal:false};
}
function buildCoworkBrowserStructuredParallelCapture({sourceFiles,sourcePins=SOURCE_PINS}={}){
 consumedSourceDigest(sourceFiles);if(!exact(sourcePins,SOURCE_NAMES))fail('exact source pins required');for(const n of SOURCE_NAMES)if(!SHA.test(sourcePins[n])||hash(sourceFiles[n])!==sourcePins[n])fail(`native source byte pin differs: ${n}`);
 const json=i=>JSON.parse(sourceFiles[SOURCE_NAMES[i]].toString('utf8')),text=i=>sourceFiles[SOURCE_NAMES[i]].toString('utf8');
 const a=sourceProof('A',json(0),json(2),json(4),json(6),json(8)),b=sourceProof('B',json(1),json(3),json(5),json(7),json(9));
 if(a.ids.session_id===b.ids.session_id||a.tab===b.tab||a.device_key!==b.device_key||['query_id','worker_id','tool_id','request_id'].some(k=>a.ids[k]===b.ids[k]))fail('independent native root identities collide');
 const t=(p,i)=>Date.parse(p.chain[i].created_at);
 if(!(t(a,3)<t(b,0)&&t(b,3)<t(a,4)&&t(a,6)<t(b,4)&&t(a,6)<t(b,6)))fail('native parallel gate overlap and independent answer/terminal order not observed');
 const arm=json(10),log=json(11);if(!exact(arm,['ok','arm'])||arm.ok!==true||!exact(arm.arm,['surface','conversation_id','body_opt_in','armed_at_ms','expires_at_ms'])||arm.arm.surface!=='cowork'
  ||arm.arm.conversation_id!==a.ids.session_id||arm.arm.body_opt_in!==false||!Number.isSafeInteger(arm.arm.armed_at_ms)||!Number.isSafeInteger(arm.arm.expires_at_ms)
  ||arm.arm.armed_at_ms>json(6).send_at_ms||arm.arm.expires_at_ms<json(4).read_at_ms||!exact(log,['arm','envelopes'])||!same(log.arm,arm.arm)||!Array.isArray(log.envelopes)||!log.envelopes.length)fail('retained singleton A observer arm scope missing');
 const correlated=new Set();let previous=-Infinity;
 for(const row of log.envelopes){const at=Date.parse(row.serverTimestamp);if(invalidAttribution(row)||invalidAttribution(row.body)||!Number.isFinite(at)||at<=previous||row.surface!=='cowork'||!same(row.conversation_ids,[a.ids.session_id])
  ||row.body?.provider!=='claude'||row.body.tab_id!==a.tab||row.body.session_id!==a.ids.session_id||row.body.url!==`https://claude.ai/cowork/${a.ids.session_id}`||!Array.isArray(row.body.events))fail('singleton A source envelope scope drift');
  for(const native of a.chain){
   const overlaps=row.body.events.filter(e=>e.event_id===native.event_id||e.sequence_num===native.sequence_num);
   if(overlaps.length>1)fail('selected proof duplicated/ambiguous in metadata source');
   if(overlaps.length){assertProjectedProof(overlaps[0],native);correlated.add(native.event_id);}
  }
  previous=at;
 }
 if(correlated.size!==a.chain.length)fail('retained selected native proof correlation incomplete');
 const ui=[uiProof(text(12),a,'before'),sentDiffProof(text(13),text(12),a),uiProof(text(14),b,'before'),sentDiffProof(text(15),text(14),b),uiProof(text(16),a,'pending',0),uiProof(text(17),b,'pending',0),
  uiProof(text(18),a,'second_field',1),uiProof(text(19),a,'done'),uiProof(text(20),b,'pending',0),uiProof(text(21),a,'done_reload'),uiProof(text(22),b,'done')];
 const roots=[a,b].map(p=>({root:p.root,...p.ids,device_key:p.device_key,tab_key:hash(String(p.tab)),native_origin:'desktop_app',client_platform:'web_claude_ai',environment_kind:'anthropic_cloud',
  field_count:DEFINITIONS[p.root].questions.length,choice_counts:DEFINITIONS[p.root].questions.map(()=>2),selected_choice_indices:DEFINITIONS[p.root].questions.map(()=>0),single_select:true,
  terminal_binding:'same_sdk_first_terminal_after_current_answer_result',structural_proofs:p.proofs,transport_events_truncated:p.root==='B'}));
 const rec={version:1,capture_contract:1,provider:'claude',bank_provider:'claude-cowork-browser',scenario:SCENARIO,source:'local-browser',privacy:'private_compact',model:'claude-sonnet-5',effort:'low',
  recorded_at:new Date(Math.max(json(4).read_at_ms,json(5).read_at_ms)).toISOString(),raw_source_sha256:{...sourcePins},consumed_source_sha256:consumedSourceDigest(sourceFiles),roots,ui_phases:ui,
  structured_question_claim:true,parallel_roots_claim:true,both_gates_pending_observed:true,a_terminal_while_b_pending_observed:true,native_page_scope:'descending_100_complete_current_query_windows',
  transport_loading_finished_observed:false,singleton_A_arm_retained:true,B_arm_proof:false,prior_history_complete_claim:false,served_completion_claim:false,served_feed:false,
  raw_tool_arguments_verified:false,raw_tool_result_contents_verified:false,latency_claim:'none'};
 const result=replayCoworkBrowserStructuredParallelCapture(rec);if(!result.pass)fail(result.failures.join('; '));return rec;
}
function replayCoworkBrowserStructuredParallelCapture(rec){try{
 if(!exact(rec,['version','capture_contract','provider','bank_provider','scenario','source','privacy','model','effort','recorded_at','raw_source_sha256','consumed_source_sha256','roots','ui_phases',
  'structured_question_claim','parallel_roots_claim','both_gates_pending_observed','a_terminal_while_b_pending_observed','native_page_scope','transport_loading_finished_observed',
  'singleton_A_arm_retained','B_arm_proof','prior_history_complete_claim','served_completion_claim','served_feed','raw_tool_arguments_verified','raw_tool_result_contents_verified','latency_claim'])
  ||rec.version!==1||rec.capture_contract!==1||rec.provider!=='claude'||rec.bank_provider!=='claude-cowork-browser'||rec.scenario!==SCENARIO||rec.source!=='local-browser'||!['private_compact','sanitized_compact'].includes(rec.privacy)
  ||rec.model!=='claude-sonnet-5'||rec.effort!=='low'||!Number.isFinite(Date.parse(rec.recorded_at))||!exact(rec.raw_source_sha256,SOURCE_NAMES)||SOURCE_NAMES.some(n=>!SHA.test(rec.raw_source_sha256[n]))
  ||rec.consumed_source_sha256!==digestPins(rec.raw_source_sha256)||rec.native_page_scope!=='descending_100_complete_current_query_windows'||rec.latency_claim!=='none'
  ||['structured_question_claim','parallel_roots_claim','both_gates_pending_observed','a_terminal_while_b_pending_observed','singleton_A_arm_retained'].some(k=>rec[k]!==true)
  ||['transport_loading_finished_observed','B_arm_proof','prior_history_complete_claim','served_completion_claim','served_feed','raw_tool_arguments_verified','raw_tool_result_contents_verified'].some(k=>rec[k]!==false))fail('strict native capture schema/claim drift');
 if(!Array.isArray(rec.roots)||rec.roots.length!==2)fail('two independent root proof bundles required');
 for(const [i,p]of rec.roots.entries()){
  const root=i?'B':'A',fields=i?1:2;
  if(!exact(p,['root',...LINK_IDS,'device_key','tab_key','native_origin','client_platform','environment_kind','field_count','choice_counts','selected_choice_indices','single_select','terminal_binding','structural_proofs','transport_events_truncated'])
   ||p.root!==root||!/^cse_[A-Za-z0-9]+$/.test(p.session_id||'')||LINK_IDS.some(k=>!ID.test(p[k]||''))||new Set(LINK_IDS.map(k=>p[k])).size!==LINK_IDS.length||!SHA.test(p.device_key)||!SHA.test(p.tab_key)
   ||p.native_origin!=='desktop_app'||p.client_platform!=='web_claude_ai'||p.environment_kind!=='anthropic_cloud'||p.field_count!==fields||!same(p.choice_counts,Array(fields).fill(2))
   ||!same(p.selected_choice_indices,Array(fields).fill(0))||p.single_select!==true||p.terminal_binding!=='same_sdk_first_terminal_after_current_answer_result'||p.transport_events_truncated!==(i===1)
   ||!Array.isArray(p.structural_proofs)||p.structural_proofs.length!==7||p.structural_proofs.some((r,j)=>!exact(r,['kind','sequence','source','event_sha256',...LINK_IDS])||r.kind!==KINDS[j]||r.source!==SOURCES[j]
    ||!SHA.test(r.event_sha256)||!Number.isSafeInteger(r.sequence)||r.sequence<=0||LINK_IDS.some(k=>r[k]!==p[k])||j&&r.sequence<=p.structural_proofs[j-1].sequence)
   ||new Set(p.structural_proofs.map(r=>r.event_sha256)).size!==7)fail('native form/answer/current terminal proof bundle differs');
 }
 const [a,b]=rec.roots;if(a.device_key!==b.device_key||a.tab_key===b.tab_key||LINK_IDS.some(k=>a[k]===b[k]))fail('native roots collapse/alias');
 const phases=[['A','before',null],['A','sent',null],['B','before',null],['B','sent',null],['A','pending',0],['B','pending',0],['A','second_field',1],['A','done',null],['B','pending',0],['A','done_reload',null],['B','done',null]];
 if(!Array.isArray(rec.ui_phases)||rec.ui_phases.length!==phases.length||rec.ui_phases.some((r,i)=>!exact(r,['root','phase','snapshot_kind','owned_route','form_visible','field_index','root_terminal'])
  ||r.root!==phases[i][0]||r.phase!==phases[i][1]||r.field_index!==phases[i][2]||r.snapshot_kind!==(r.phase==='sent'?'native_diff_against_before':'full_native_ax')||r.owned_route!==true
  ||r.form_visible!==['pending','second_field'].includes(r.phase)||r.root_terminal!==['done','done_reload'].includes(r.phase)))fail('native UI root/form/independent terminal phases drift');
 return {pass:true,failures:[],native_structured_question_observed:true,native_parallel_roots_observed:true,native_both_roots_completed:true,served_completion_claim:false,served_feed:false,latency_claim:'none'};
 }catch(error){return {pass:false,failures:[error.message]};}}
function sanitizeCoworkBrowserStructuredParallelCapture(rec){
 if(rec?.privacy!=='private_compact'||!replayCoworkBrowserStructuredParallelCapture(rec).pass)fail('valid private native capture required');const out=copy(rec),secret=crypto.randomBytes(32),alias=(k,v)=>crypto.createHmac('sha256',secret).update(`${k}\0${v}`).digest('hex');
 out.privacy='sanitized_compact';out.recorded_at=out.recorded_at.slice(0,10);for(const root of out.roots){for(const k of LINK_IDS)root[k]=`${k==='session_id'?'cse':'id'}_${alias(k,root[k]).slice(0,24)}`;
  root.device_key=alias('device',root.device_key);root.tab_key=alias('tab',root.tab_key);const start=root.structural_proofs[0].sequence;for(const p of root.structural_proofs){p.sequence-=start-1;p.event_sha256=alias('event',p.event_sha256);for(const k of LINK_IDS)p[k]=root[k];}}
 for(const n of SOURCE_NAMES)out.raw_source_sha256[n]=alias('source',out.raw_source_sha256[n]);out.consumed_source_sha256=digestPins(out.raw_source_sha256);if(!replayCoworkBrowserStructuredParallelCapture(out).pass)fail('sanitized capture refused');return out;
}
module.exports={SOURCE_NAMES,SOURCE_PINS,SCENARIO,consumedSourceDigest,sourceProof,parseAX,uiProof,sentDiffProof,buildCoworkBrowserStructuredParallelCapture,replayCoworkBrowserStructuredParallelCapture,sanitizeCoworkBrowserStructuredParallelCapture};
