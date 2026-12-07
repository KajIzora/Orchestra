/* Passive Design verifier request projection. Request configuration is not execution evidence. */
(function(root,factory){const api=factory();if(typeof module==='object'&&module.exports)module.exports=api;else root.OrchestraDesignChildWire=api;})(typeof globalThis==='object'?globalThis:this,()=>{
 'use strict';
 const UUID=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i,ID=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/,EPOCH=/^[A-Za-z0-9_-]{8,100}:(0|[1-9]\d{0,15})$/;
 const MAX_BYTES=512*1024,MAX_WIRE_BYTES=128*1024,MAX_AGE_MS=75000,SERVICE='/design/anthropic.omelette.api.v1alpha.OmeletteService/Chat';
 function page(v){try{const u=new URL(v),p=u.pathname.match(/^\/design\/p\/([0-9a-f-]{36})\/?$/i)?.[1];const query=!u.search||(u.searchParams.size===1&&u.searchParams.has('file')&&/^[A-Za-z0-9._/ -]{1,300}$/.test(u.searchParams.get('file')||''));return u.origin==='https://claude.ai'&&!u.username&&!u.password&&query&&!u.hash&&UUID.test(p||'')?{url:u.href,project_id:p.toLowerCase()}:null;}catch{return null;}}
 function fields(bytes){if(!(bytes instanceof Uint8Array)||bytes.length>MAX_BYTES)return null;let at=0;const out=[];
  function varint(){let n=0n,s=0n;for(let i=0;i<10;i++){if(at>=bytes.length)throw Error('truncated');const b=bytes[at++];n|=BigInt(b&127)<<s;if(!(b&128))return n;s+=7n;}throw Error('varint');}
  try{while(at<bytes.length){if(out.length>=64)throw Error('field cap');const tag=varint(),field=Number(tag>>3n),type=Number(tag&7n);if(!field)throw Error('field');let value;
   if(type===0){varint();}else if(type===2){const length=Number(varint());if(!Number.isSafeInteger(length)||length<0||at+length>bytes.length)throw Error('length');value=bytes.subarray(at,at+length);at+=length;}else if(type===1||type===5){at+=type===1?8:4;if(at>bytes.length)throw Error('fixed');}else throw Error('type');out.push({field,type,value});}return out;}catch{return null;}}
 function decodeRequest(bytes){if(!(bytes instanceof Uint8Array)||bytes.length<5||bytes.length>MAX_BYTES||bytes[0]!==0)return null;
  const size=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength).getUint32(1);if(size!==bytes.length-5)return null;
  const f=fields(bytes.subarray(5));if(!f)return null;const str=n=>{const a=f.filter(x=>x.field===n);if(a.length!==1||a[0].type!==2)return null;try{return new TextDecoder('utf-8',{fatal:true}).decode(a[0].value);}catch{return null;}};
  const project=str(1),json=str(2),viewport=str(3);if(!UUID.test(project||'')||!json||!viewport)return null;
  try{const request=JSON.parse(json);return request&&typeof request==='object'&&!Array.isArray(request)?{project_id:project.toLowerCase(),viewport_key:viewport,request}:null;}catch{return null;}}
 function projectRequest(decoded,owner,{metadata=false,body=false}={}){
  const r=decoded?.request,ref=owner?.ref;if(!r||decoded.project_id!==owner?.project_id||decoded.viewport_key!==ref?.viewport_key
   ||ref.viewport_key!==ref.chat_id+'::verifier'||ref.tool_name!=='fork_verifier_agent'||ref.status!=='pending'||ref.viewport_active!==true
   ||!UUID.test(ref.chat_id||'')||![ref.id,ref.query_message_id,ref.parent_tool_id,ref.instance_id].every(x=>ID.test(x||''))
   ||!Array.isArray(r.messages)||r.messages.length<2||r.messages.length>500)return null;
  // Native fork clones the exact parent tool invocation and result, then appends
  // its incoming instruction. A tool inventory/label cannot establish this join.
  let call=-1,result=-1,incoming=null,calls=0,results=0;for(let i=0;i<r.messages.length;i++)for(const b of Array.isArray(r.messages[i]?.content)?r.messages[i].content:[]){
   if(r.messages[i].role==='assistant'&&b?.type==='tool_use'&&b.id===ref.parent_tool_id&&['ready_for_verification','fork_verifier_agent'].includes(b.name)){call=i;calls++;}
   if(r.messages[i].role==='user'&&b?.type==='tool_result'&&b.tool_use_id===ref.parent_tool_id){result=i;incoming=b.content;results++;}}
  if(call<0||result<=call||calls!==1||results!==1)return null;
  const out={};if(metadata){if(!/^claude-[A-Za-z0-9._-]{1,100}$/.test(r.model||'')||!['low','medium','high','max'].includes(r.output_config?.effort))return null;out.model=r.model;out.effort=r.output_config.effort;}
  if(body){let prompt;
   // Audited sb fork ABI replaces the own parent's tool_result.content with
   // r.roleMessage (+optional preload), rather than adding a plain user prompt.
   if(typeof incoming==='string')prompt=incoming;else if(Array.isArray(incoming)&&incoming.length>0&&incoming.length<=20&&incoming.every(b=>b?.type==='text'&&typeof b.text==='string'||b?.type==='image'&&b.source?.type==='base64'&&typeof b.source.data==='string'&&/^image\/(png|jpeg|webp|gif)$/.test(b.source.media_type||'')))prompt=incoming.filter(b=>b.type==='text').map(b=>b.text).join('\n');
   if(typeof prompt!=='string'||!prompt.trim()||prompt.length>16000)return null;out.prompt=prompt.trim();out.prompt_origin='native-verifier-incoming-instruction';}
  return out;
 }
 function normalize(v,{tab=false,now=Date.now()}={}){const p=page(v?.page_url),at=Date.parse(v?.request_started_at||'');
  if(!p||v.provider!=='claude'||v.surface!=='design'||v.project_id!==p.project_id||!UUID.test(v.chat_id||'')||v.conversation_id!==`design:${p.project_id}:${v.chat_id}`
   ||![v.query_id,v.task_id,v.parent_tool_id,v.instance_id,v.source_epoch,v.request_id].every(x=>ID.test(x||''))||v.viewport_key!==v.chat_id+'::verifier'
   ||!EPOCH.test(v.body_source_epoch||'')||!EPOCH.test(v.metadata_source_epoch||'')||typeof v.stream_optin!=='boolean'||typeof v.metadata_enabled!=='boolean'
   ||typeof v.source_available!=='boolean'||v.response_source_available!==undefined&&typeof v.response_source_available!=='boolean'||!Number.isFinite(at)||at>now+2000||now-at>MAX_AGE_MS||v.host||v.remote_host
   ||tab&&(!Number.isInteger(v.tab_id)||v.tab_id<=0))return null;
  const out={provider:'claude',surface:'design',page_url:p.url,project_id:p.project_id,chat_id:v.chat_id,conversation_id:v.conversation_id,
   query_id:v.query_id,task_id:v.task_id,parent_tool_id:v.parent_tool_id,instance_id:v.instance_id,viewport_key:v.viewport_key,source_epoch:v.source_epoch,
   request_id:v.request_id,request_started_at:v.request_started_at,body_source_epoch:v.body_source_epoch,metadata_source_epoch:v.metadata_source_epoch,
   stream_optin:v.stream_optin,metadata_enabled:v.metadata_enabled,source_available:v.source_available,configuration_source:'native-verifier-chat-request',...(tab?{tab_id:v.tab_id}:{})};
  if(v.response_source_available!==undefined)out.response_source_available=v.response_source_available;
  if(v.fork_turn_id!==undefined){if(!UUID.test(v.fork_turn_id))return null;out.fork_turn_id=v.fork_turn_id;}
  if(v.source_available&&v.metadata_enabled){if(!/^claude-[A-Za-z0-9._-]{1,100}$/.test(v.model||'')||!['low','medium','high','max'].includes(v.effort))return null;out.model=v.model;out.effort=v.effort;}
  if(v.source_available&&v.stream_optin){if(typeof v.prompt!=='string'||!v.prompt.trim()||v.prompt.length>16000||v.prompt_origin!=='native-verifier-incoming-instruction')return null;out.prompt=v.prompt;out.prompt_origin=v.prompt_origin;}
  if(v.response_sequence!==undefined){
   const observed=Date.parse(v.response_observed_at||'');
   if(!Number.isSafeInteger(v.response_sequence)||v.response_sequence<1||v.response_sequence>500
    ||!Number.isFinite(observed)||observed<at||observed>now+2000||now-observed>15000
    ||!Array.isArray(v.response_events)||v.response_events.length>20)return null;
   const events=v.response_events.map(normalizeResponseEvent);if(events.some(e=>!e)||JSON.stringify(events).length>32000)return null;
   if(v.source_available&&v.stream_optin&&v.response_source_available!==false){out.response_sequence=v.response_sequence;out.response_observed_at=v.response_observed_at;out.response_events=events;}
  }
  return out;
 }
 // Audited uy/xy raw event ABI, after the native protobuf reader has decoded
 // ChatResponse.event. Kept separate until a response-byte witness establishes
 // that transport's field map. None of these events proves tool execution end
 // or terminal child state; the native task registry remains authoritative.
 function projectDecodedNativeResponse(v,{body=false}={}) {
  if(!body||!v||typeof v!=='object'||Array.isArray(v))return null;
  try{if(JSON.stringify(v).length>32000)return null;}catch{return null;}
  if(v.type==='text_block'&&Number.isSafeInteger(v.index)&&v.index>=0&&v.index<100&&typeof v.text==='string'&&v.text.length<=8000)
    return {source:'native-model-response',kind:'response_text',native_event:v.type,index:v.index,text:v.text};
  const tool=b=>{if(!ID.test(b?.id||'')||!ID.test(b?.name||'')||!b.input||typeof b.input!=='object'||Array.isArray(b.input))return null;
    const detail=JSON.stringify(b.input);return detail.length<=4000?{id:b.id,name:b.name,input_json:detail}:null;};
  if(v.type==='tool_block_complete'){const t=tool(v);return t?{source:'native-model-response',kind:'tool_invocation',native_event:v.type,...t}:null;}
  if(!['done','iteration'].includes(v.type)||!Array.isArray(v.message?.content)||v.message.content.length>100)return null;
  const out={source:'native-model-response',kind:'response_message',native_event:v.type,text:'',tool_invocations:[]},ids=new Set();
  for(const b of v.message.content){if(b?.type==='text'&&typeof b.text==='string')out.text+=b.text;
    else if(b?.type==='tool_use'){const t=tool(b);if(!t||ids.has(t.id))return null;ids.add(t.id);out.tool_invocations.push(t);}}
  return out.text.length<=8000?out:null;
 }
 function normalizeResponseEvent(v){
  if(v?.source!=='native-model-response')return null;
  if(v.kind==='response_text')return projectDecodedNativeResponse({type:v.native_event,index:v.index,text:v.text},{body:true});
  const tool=t=>{if(!ID.test(t?.id||'')||!ID.test(t?.name||'')||typeof t.input_json!=='string'||t.input_json.length>4000)return null;
   try{const input=JSON.parse(t.input_json);return input&&typeof input==='object'&&!Array.isArray(input)?{id:t.id,name:t.name,input}:null;}catch{return null;}};
  if(v.kind==='tool_invocation'){const t=tool(v);return t?projectDecodedNativeResponse({...t,type:v.native_event},{body:true}):null;}
  if(v.kind!=='response_message'||!['done','iteration'].includes(v.native_event)||typeof v.text!=='string'||v.text.length>8000
   ||!Array.isArray(v.tool_invocations)||v.tool_invocations.length>100)return null;
  const calls=v.tool_invocations.map(tool);if(calls.some(x=>!x))return null;
  return projectDecodedNativeResponse({type:v.native_event,message:{content:[{type:'text',text:v.text},...calls.map(x=>({...x,type:'tool_use'}))]}},{body:true});
 }
 // Descriptor SHA f8cec55a…: ChatResponse.raw=6, ChatRaw.event_type=1,
 // data=2. Exactly one descriptor-known oneof arm; no guessed fallback fields.
 function decodeResponse(bytes){const f=fields(bytes);if(!f||f.length!==1||f[0].type!==2||![1,2,3,4,5,6,8,9].includes(f[0].field))return null;
  if(f[0].field!==6)return{ignored:true};const raw=fields(f[0].value);if(!raw||raw.length!==2||raw.some(x=>x.type!==2))return null;
  const type=raw.filter(x=>x.field===1),data=raw.filter(x=>x.field===2);if(type.length!==1||data.length!==1||data[0].value.length>32000)return null;
  try{const dec=new TextDecoder('utf-8',{fatal:true}),event=dec.decode(type[0].value),payload=JSON.parse(dec.decode(data[0].value));
   if(!payload||typeof payload!=='object'||Array.isArray(payload)||event.length>80)return null;
   const projected=projectDecodedNativeResponse({...payload,type:event},{body:true});return projected?{event:projected}:{ignored:true};}catch{return null;}
 }
 return{decodeRequest,projectRequest,normalize,page,projectDecodedNativeResponse,normalizeResponseEvent,decodeResponse,MAX_BYTES,MAX_WIRE_BYTES,MAX_AGE_MS,SERVICE};
});
