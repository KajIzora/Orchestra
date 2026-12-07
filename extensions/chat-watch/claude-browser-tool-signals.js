/* Opt-in Claude completion tool bodies. This parser supplies no task terminal. */
(function(root){
  'use strict';
  const UUID=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i,ID=/^[A-Za-z0-9_.:-]{1,200}$/;
  const CAPS={frame:65536,input:65536,tools:128,detail:200,output:2000,events:256,packet:65536,request:262144,prompt:10000};
  const cut=(v,n)=>typeof v==='string'?v.trim().slice(0,n):'';
  function endpointId(raw,base='https://claude.ai'){
    try{const u=new URL(raw,base);if(u.origin!=='https://claude.ai')return'';
      const m=/^\/(?:api\/organizations\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\/)?chat_conversations\/([^/]+)\/completion\/?$/i.exec(u.pathname);
      return m&&UUID.test(m[1])?m[1].toLowerCase():'';
    }catch(_){return'';}
  }
  function pageId(raw){try{const u=new URL(raw);if(u.origin!=='https://claude.ai')return'';const m=/^\/chat\/([^/]+)\/?$/i.exec(u.pathname);return m&&UUID.test(m[1])?m[1].toLowerCase():'';}catch(_){return'';}}
  function exactId(value,keys){const stated=keys.filter(k=>Object.hasOwn(value||{},k));if(!stated.length)return'';const id=value[stated[0]];return typeof id==='string'&&ID.test(id)&&stated.every(k=>value[k]===id)?id:'';}
  // Native message.id (completion ID) and message.uuid (conversation message UUID) are
  // different namespaces. Preserve both; tool identifiers still use exact alias equality.
  function messageIdentity(value){
    if(!value||typeof value!=='object'||Array.isArray(value))return null;
    const stated=['id','uuid'].filter(k=>Object.hasOwn(value,k));
    if(!stated.length||stated.some(k=>typeof value[k]!=='string'||!ID.test(value[k])))return null;
    return{id:Object.hasOwn(value,'id')?value.id:'',uuid:Object.hasOwn(value,'uuid')?value.uuid:'',key:value.id||value.uuid};
  }
  function messageMatches(data,identity){
    if(!identity)return false;
    const refs=[data,data?.delta,data?.content_block].filter(v=>v&&typeof v==='object');
    if(refs.some(v=>Object.hasOwn(v,'message_id')&&v.message_id!==(identity.id||identity.key)
      ||Object.hasOwn(v,'message_uuid')&&v.message_uuid!==(identity.uuid||identity.key)))return false;
    if(data?.message){
      const next=messageIdentity(data.message);
      if(!next||Object.hasOwn(data.message,'id')&&next.id!==(identity.id||identity.key)
        ||Object.hasOwn(data.message,'uuid')&&next.uuid!==(identity.uuid||identity.key))return false;
    }
    return true;
  }
  function detail(value){if(typeof value==='string')return cut(value,CAPS.detail);if(!value||typeof value!=='object')return'';try{return cut(JSON.stringify(value),CAPS.detail);}catch(_){return'';}}
  function output(value){if(typeof value==='string')return cut(value,CAPS.output);if(Array.isArray(value))return cut(value.filter(b=>b?.type==='text'&&typeof b.text==='string').map(b=>b.text).join('\n\n'),CAPS.output);try{return cut(JSON.stringify(value),CAPS.output);}catch(_){return'';}}
  // Read only a bounded, already supplied completion POST body. Request.body streams
  // are deliberately unsupported: cloning/teeing them could change the native request.
  function readCompletionPrompt(url,body){
    const cid=endpointId(url);if(!cid)return Promise.resolve('');
    let snapshot;
    try{
      if(typeof body==='string'){
        if(body.length>CAPS.request)return Promise.resolve('');snapshot=body;
      }else if(typeof ArrayBuffer!=='undefined'&&ArrayBuffer.isView(body)){
        if(body.byteLength>CAPS.request)return Promise.resolve('');snapshot=new Uint8Array(body.buffer,body.byteOffset,body.byteLength).slice();
      }else if(Object.prototype.toString.call(body)==='[object ArrayBuffer]'){
        if(body.byteLength>CAPS.request)return Promise.resolve('');snapshot=new Uint8Array(body.slice(0));
      }else if(typeof Blob!=='undefined'&&body instanceof Blob){
        if(body.size>CAPS.request)return Promise.resolve('');snapshot=body.slice();
      }else return Promise.resolve('');
    }catch(_){return Promise.resolve('');}
    let timer,reader;
    const work=(async()=>{
      let text;
      if(typeof snapshot==='string'){
        if(new TextEncoder().encode(snapshot).byteLength>CAPS.request)return'';text=snapshot;
      }else{
        const bytes=snapshot instanceof Uint8Array?snapshot:new Uint8Array(await snapshot.arrayBuffer());
        if(bytes.length>CAPS.request)return'';
        if(bytes[0]===0x1f&&bytes[1]===0x8b){
          if(typeof DecompressionStream==='undefined'||typeof Blob==='undefined')return'';
          reader=new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
          const parts=[];let total=0;
          for(;;){const {value,done}=await reader.read();if(done)break;total+=value.byteLength;
            if(total>CAPS.request){reader.cancel().catch(()=>{});return'';}parts.push(value);}
          const decoded=new Uint8Array(total);let at=0;for(const part of parts){decoded.set(part,at);at+=part.byteLength;}
          text=new TextDecoder('utf-8',{fatal:true}).decode(decoded);
        }else text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
      }
      const value=JSON.parse(text);
      if(!value||typeof value!=='object'||Array.isArray(value)||typeof value.prompt!=='string'
        ||value.host||value.remote_host||value.agent_id||value.parent_tool_use_id||value.invalid_attribution||value.invalidAttribution
        ||['conversation_id','conversationId','conversation_uuid'].some(k=>Object.hasOwn(value,k)&&(typeof value[k]!=='string'||value[k].toLowerCase()!==cid)))return'';
      return value.prompt.trim().slice(0,CAPS.prompt);
    })().catch(()=> '');
    const timeout=new Promise(resolve=>{timer=setTimeout(()=>{reader?.cancel().catch(()=>{});resolve('');},1000);});
    return Promise.race([work,timeout]).finally(()=>clearTimeout(timer));
  }
  function createCollector({url,sourceEpoch,requestId,startedAt,bodySourceEpoch,now=Date.now}={}){
    const bodyEpoch = typeof bodySourceEpoch==='string' && /^[A-Za-z0-9_-]{8,100}:(0|[1-9]\d{0,15})$/.test(bodySourceEpoch) ? bodySourceEpoch : '';
    const cid=endpointId(url);if(!cid||!ID.test(sourceEpoch||'')||!ID.test(requestId||'')||!Number.isFinite(startedAt)||startedAt<=0)return null;
    let buffer='',dropping=false,message='',identity=null,sequence=0,stopped=false,limited=false;
    const blocks=new Map(),tools=new Map();
    const owned=data=>[data,data?.message,data?.content_block,data?.delta].filter(v=>v&&typeof v==='object').every(v=>
      !v.invalid_attribution&&!v.invalidAttribution&&!v.host&&!v.remote_host&&!v.parent_tool_use_id&&!v.agent_id
      && (!Object.hasOwn(v,'_isSubagentBlock')||v._isSubagentBlock===false)
      && (!Object.hasOwn(v,'_parentToolUseId')||v._parentToolUseId===null)
      && ['conversation_id','conversationId','conversation_uuid'].every(k=>!Object.hasOwn(v,k)||String(v[k]).toLowerCase()===cid));
    function event(data){
      if(!data||typeof data!=='object'||Array.isArray(data))return[];
      if(!owned(data)){
        // A refused message boundary cannot leave a previous parent identity
        // available to attribute later unmarked frames. This emits no lifecycle.
        if(data.type==='message_start'){message='';identity=null;blocks.clear();}
        else if(Number.isSafeInteger(data.index)){
          const tool=blocks.get(data.index);
          if(tool){tool.json='';tool.inputInvalid=true;blocks.delete(data.index);}
        }
        return[];
      }
      if(data.type==='message_start'){
        const next=data.message?.role==='assistant'?messageIdentity(data.message):null;if(!next){message='';identity=null;blocks.clear();return[];}
        identity=next;message=next.key;blocks.clear();return[{kind:'message_start',message_id:message}];
      }
      if(!message)return[];
      if(!messageMatches(data,identity))return[];
      const index=data.index,block=data.content_block;
      const emit=(tool,kind,more={})=>({kind,tool_id:tool.id,index:tool.index,name:tool.name,message_id:tool.message,...more});
      const result=(value)=>{
        const id=exactId(value,['tool_use_id','tool_use_uuid']),tool=tools.get(id);
        if(!tool||tool.conflict||tool.ended||!Object.hasOwn(value,'content')||value.content===null||value.content===undefined)return[];
        if(Object.hasOwn(value,'name')&&value.name!==tool.name)return[];
        tool.ended=true;
        return[emit(tool,'tool_end',{output:output(value.content),...(typeof value.is_error==='boolean'?{ok:!value.is_error}:{}),result_message_id:message,native_result_type:'tool_result'})];
      };
      if(data.type==='content_block_start'){
        if(!Number.isSafeInteger(index)||index<0||index>10000||!block)return[];
        if(block.type==='tool_result')return result(block);
        if(!['tool_use','server_tool_use'].includes(block.type))return[];
        const id=exactId(block,['id','uuid']);
        if(!id||typeof block.name!=='string'||!ID.test(block.name)||blocks.has(index))return[];
        const existing=tools.get(id);
        if(existing){if(existing.message!==message||existing.index!==index||existing.name!==block.name)existing.conflict=true;return[];}
        if(tools.size>=CAPS.tools){limited=true;return[];}
        const tool={id,name:block.name,index,message,json:'',inputInvalid:false,ended:false};tools.set(id,tool);blocks.set(index,tool);
        const input=block.input&&typeof block.input==='object'&&!Array.isArray(block.input)?block.input:null;
        const start=emit(tool,'tool_start',{detail:input&&Object.keys(input).length?detail(input):''});
        return[start];
      }
      if(data.type==='content_block_delta'&&data.delta?.type==='input_json_delta'){
        const tool=blocks.get(index),part=data.delta.partial_json;
        if(!tool||tool.conflict||tool.inputInvalid||typeof part!=='string')return[];
        if(tool.json.length+part.length>CAPS.input){tool.inputInvalid=true;tool.json='';limited=true;return[];}
        tool.json+=part;return[];
      }
      if(data.type==='content_block_stop'){
        const tool=blocks.get(index);blocks.delete(index);
        if(!tool||tool.conflict||tool.inputInvalid||!tool.json)return[];
        let input;try{input=JSON.parse(tool.json);}catch(_){return[];}finally{tool.json='';}
        if(!input||typeof input!=='object'||Array.isArray(input))return[];
        const value=detail(input);return value?[emit(tool,'tool_input',{detail:value})]:[];
      }
      if(data.type==='tool_result')return result(data);
      if(data.type==='message_stop'){blocks.clear();message='';identity=null;}
      return[];
    }
    function push(chunk){
      if(stopped)return[];const events=[];
      const input=typeof chunk==='string'?chunk:'';
      for(let offset=0;offset<input.length;offset+=32768){
        buffer=(buffer+input.slice(offset,offset+32768)).replace(/\r\n/g,'\n');
        for(;;){const at=buffer.indexOf('\n\n');if(at<0)break;const frame=buffer.slice(0,at);buffer=buffer.slice(at+2);
          if(dropping||frame.length>CAPS.frame){dropping=false;limited=true;continue;}
          const lines=frame.split('\n').filter(l=>l.startsWith('data:')).map(l=>l.slice(5).replace(/^ /,''));
          if(!lines.length)continue;try{events.push(...event(JSON.parse(lines.join('\n'))));}catch(_){}
        }
        if(buffer.length>CAPS.frame){buffer=buffer.endsWith('\n')?'\n':'';dropping=true;limited=true;}
      }
      if(!events.length)return[];
      const packets=[];let batch=[],size=0;
      const flush=()=>{if(!batch.length)return;packets.push({provider:'claude',surface:'chat',conversation_id:cid,
        ...(bodyEpoch?{body_source_epoch:bodyEpoch}:{}),source:'claude_completion_sse',source_epoch:sourceEpoch,request_id:requestId,request_started_at:startedAt,
        message_id:batch[0].message_id,sequence:String(++sequence),stream_optin:true,t:now(),events:batch,...(limited?{limited:true}:{})});batch=[];size=0;};
      for(const row of events){if(row.kind==='message_start'){flush();packets.push({provider:'claude',surface:'chat',conversation_id:cid,...(bodyEpoch?{body_source_epoch:bodyEpoch}:{}),source:'claude_completion_sse',source_epoch:sourceEpoch,request_id:requestId,request_started_at:startedAt,message_id:row.message_id,native_message_start:true,sequence:String(++sequence),stream_optin:true,t:now(),events:[]});continue;}const bytes=JSON.stringify(row).length;
        if(batch.length&&(batch[0].message_id!==row.message_id||batch.length>=CAPS.events||size+bytes>CAPS.packet-2048))flush();
        batch.push(row);size+=bytes;}
      flush();return packets;
    }
    function clear(){stopped=true;buffer='';message='';identity=null;blocks.clear();tools.clear();}
    return{push,clear,conversationId:cid,requestId,sourceEpoch,startedAt,bodySourceEpoch:bodyEpoch};
  }

  function normalizePacket(value,{requireTab=false}={}){
    if(!value||value.provider!=='claude'||value.surface!=='chat'||value.source!=='claude_completion_sse'
      ||Object.hasOwn(value,'body_source_epoch')&&!/^[A-Za-z0-9_-]{8,100}:(0|[1-9]\d{0,15})$/.test(value.body_source_epoch||'')
      ||Object.hasOwn(value,'body_consent')&&typeof value.body_consent!=='boolean'
      ||!UUID.test(value.conversation_id||'')||!ID.test(value.source_epoch||'')||!ID.test(value.request_id||'')
      ||!Number.isFinite(value.request_started_at)||value.request_started_at<=0||!Number.isFinite(value.t)||value.t<=0
      ||value.host||value.remote_host||value.parent_tool_use_id||value.agent_id||value.invalid_attribution||value.invalidAttribution
      ||requireTab&&(!Number.isInteger(value.tab_id)||value.tab_id<=0||pageId(value.url)!==value.conversation_id)
      ||typeof value.stream_optin!=='boolean'||!Array.isArray(value.events)||value.events.length>CAPS.events)return null;
    const out={provider:'claude',surface:'chat',source:'claude_completion_sse',conversation_id:value.conversation_id,
      source_epoch:value.source_epoch,request_id:value.request_id,request_started_at:value.request_started_at,t:value.t,
      stream_optin:value.stream_optin,source_available:value.source_available!==false,
      ...(typeof value.body_source_epoch==='string'?{body_source_epoch:value.body_source_epoch}:{}),
      ...(typeof value.body_consent==='boolean'?{body_consent:value.body_consent}:{}),
      ...(requireTab?{tab_id:value.tab_id,url:value.url}:{})};
    if(!value.stream_optin||value.source_available===false)return value.events.length?null:{...out,events:[]};
    if(!ID.test(value.message_id||'')||!/^([1-9][0-9]{0,19})$/.test(String(value.sequence||'')))return null;
    const events=[];
    for(const row of value.events){
      if(!row||!['tool_start','tool_input','tool_end'].includes(row.kind)||row.message_id!==value.message_id
        ||!ID.test(row.tool_id||'')||!ID.test(row.name||'')||!Number.isSafeInteger(row.index)||row.index<0||row.index>10000
        ||row.host||row.remote_host||row.parent_tool_use_id||row.agent_id)return null;
      const event={kind:row.kind,tool_id:row.tool_id,name:row.name,index:row.index,message_id:row.message_id};
      if(row.kind==='tool_end'){
        if(row.native_result_type!=='tool_result'||!ID.test(row.result_message_id||'')||typeof row.output!=='string')return null;
        event.output=cut(row.output,CAPS.output);event.native_result_type='tool_result';event.result_message_id=row.result_message_id;
        if(typeof row.ok==='boolean')event.ok=row.ok;
      }else{if(typeof row.detail!=='string')return null;event.detail=cut(row.detail,CAPS.detail);}
      events.push(event);
    }
    if(!events.length&&value.native_message_start!==true)return null;
    const packet={...out,message_id:value.message_id,sequence:String(value.sequence),events,
      ...(value.native_message_start===true?{native_message_start:true}:{}),...(value.limited===true?{limited:true}:{})};
    return JSON.stringify(packet).length<=CAPS.packet?packet:null;
  }
  const LIMIT_SOURCE='claude-browser-message-limit',META_EPOCH=/^[A-Za-z0-9_-]{8,100}:(0|[1-9]\d{0,15})$/;
  // Claude first-party asset 75.js (2026-10-02 captured ABI) kk(e) reads
  // messageLimit.windows -> Dx -> status.utilization * 100. Its Ok labels
  // explicitly name the 5h/7d windows. Credits/overage remain excluded.
  const LIMIT_WINDOWS={'5h':{minutes:300,label:'Session limit',name:''},'7d':{minutes:10080,label:'Weekly · all models',name:''},
    '7d_opus':{minutes:10080,label:'Weekly · Opus',name:'Opus'},'7d_sonnet':{minutes:10080,label:'Weekly · Sonnet',name:'Sonnet'},
    '7d_oi':{minutes:10080,label:'Weekly · Design',name:'Design'},'7d_cowork':{minutes:10080,label:'Weekly · Cowork',name:'Cowork'}};
  function nativeLimits(value,at){
    if(!value||typeof value!=='object'||Array.isArray(value)||!value.windows||typeof value.windows!=='object'||Array.isArray(value.windows))return null;
    const out=[];
    for(const [key,abi] of Object.entries(LIMIT_WINDOWS)){
      if(!Object.hasOwn(value.windows,key))continue;const limit=value.windows[key];
      if(!limit||typeof limit!=='object'||Array.isArray(limit)||typeof limit.utilization!=='number'||!Number.isFinite(limit.utilization)
        ||limit.utilization<0||limit.utilization>10||!Number.isSafeInteger(limit.resets_at)||limit.resets_at<100000000||limit.resets_at>100000000000)return null;
      // Remove representation noise from the unit conversion (0.14 -> 14),
      // retaining the precision of the native numeric value.
      out.push({label:abi.label,window_minutes:abi.minutes,used_percent:Number((limit.utilization*100).toPrecision(15)),
        resets_at:new Date(limit.resets_at*1000).toISOString(),stated_at:new Date(at).toISOString(),source:LIMIT_SOURCE,
        quota_scope:'exact-native-browser-request-account',native_kind:key,native_group:key,...(abi.name?{name:abi.name}:{}),execution_account_verified:false});
    }
    return out.length?out:null;
  }
  function normalizeLimitPacket(value,{requireTab=false}={}){
    if(!value||value.provider!=='claude'||value.surface!=='chat'||value.source!==LIMIT_SOURCE
      ||!UUID.test(value.conversation_id||'')||!ID.test(value.source_epoch||'')||!ID.test(value.request_id||'')
      ||!META_EPOCH.test(value.metadata_source_epoch||'')||typeof value.metadata_consent!=='boolean'
      ||typeof value.source_available!=='boolean'||!Number.isFinite(value.request_started_at)||value.request_started_at<=0
      ||!Number.isFinite(value.t)||value.t<=0||value.request_started_at>value.t+2000
      ||value.host||value.remote_host||value.agent_id||value.parent_tool_use_id||value.invalid_attribution||value.invalidAttribution
      ||requireTab&&(!Number.isInteger(value.tab_id)||value.tab_id<=0||pageId(value.url)!==value.conversation_id)
      ||!['request_start','message_start','limits','source_loss'].includes(value.event_kind)||!/^([1-9][0-9]{0,19})$/.test(String(value.sequence||''))
      ||!ID.test(value.message_id||'')||!Array.isArray(value.limits)||value.limits.length>8)return null;
    const out={provider:'claude',surface:'chat',source:LIMIT_SOURCE,conversation_id:value.conversation_id,
      source_epoch:value.source_epoch,request_id:value.request_id,request_started_at:value.request_started_at,
      metadata_source_epoch:value.metadata_source_epoch,metadata_consent:value.metadata_consent,source_available:value.source_available,
      event_kind:value.event_kind,sequence:String(value.sequence),message_id:value.message_id,t:value.t,
      ...(requireTab?{tab_id:value.tab_id,url:value.url}:{})};
    if(!out.metadata_consent||!out.source_available||out.event_kind!=='limits')return value.limits.length?null:{...out,limits:[]};
    const limits=[],seen=new Set();for(const raw of value.limits){
      if(!raw||raw.source!==LIMIT_SOURCE||raw.quota_scope!=='exact-native-browser-request-account'
        ||typeof raw.label!=='string'||!raw.label||raw.label.length>200||!ID.test(raw.native_kind||'')||!ID.test(raw.native_group||'')
        ||typeof raw.used_percent!=='number'||!Number.isFinite(raw.used_percent)||raw.used_percent<0||raw.used_percent>1000
        ||typeof raw.resets_at!=='string'||!Number.isFinite(Date.parse(raw.resets_at)))return null;
      const limit={label:raw.label,used_percent:raw.used_percent,resets_at:new Date(Date.parse(raw.resets_at)).toISOString(),
        stated_at:new Date(out.t).toISOString(),source:LIMIT_SOURCE,quota_scope:raw.quota_scope,native_kind:raw.native_kind,
        native_group:raw.native_group,execution_account_verified:false};
      const abi=LIMIT_WINDOWS[raw.native_kind];if(!abi||seen.has(raw.native_kind)||raw.native_group!==raw.native_kind||raw.window_minutes!==abi.minutes||raw.label!==abi.label||(raw.name||'')!==abi.name)return null;seen.add(raw.native_kind);limit.window_minutes=abi.minutes;
      if(typeof raw.name==='string'&&raw.name.trim()&&raw.name.length<=100)limit.name=raw.name.trim();limits.push(limit);
    }
    return limits.length?{...out,limits}:null;
  }
  function createLimitCollector({url,sourceEpoch,requestId,startedAt,metadataSourceEpoch,now=Date.now}={}){
    const cid=endpointId(url);if(!cid||!ID.test(sourceEpoch||'')||!ID.test(requestId||'')||!META_EPOCH.test(metadataSourceEpoch||''))return null;
    let buffer='',identity=null,sequence=0,stopped=false,lost=false,begun=false;
    const packet=(kind,limits=[],available=true)=>({provider:'claude',surface:'chat',source:LIMIT_SOURCE,conversation_id:cid,
      source_epoch:sourceEpoch,request_id:requestId,request_started_at:startedAt,metadata_source_epoch:metadataSourceEpoch,
      metadata_consent:true,source_available:available,event_kind:kind,sequence:String(++sequence),message_id:identity?.key||'pending:'+requestId,t:now(),limits});
    const loss=()=>{if(lost)return[];lost=true;buffer='';return begun||identity?[packet('source_loss',[],false)]:[];};
    function begin(){if(stopped||lost||begun)return[];begun=true;return[packet('request_start')];}
    function push(chunk){if(stopped||lost)return[];const out=begin();
      for(let i=0;i<chunk.length;i+=32768){buffer=(buffer+chunk.slice(i,i+32768)).replace(/\r\n/g,'\n');
        for(;;){const pos=buffer.indexOf('\n\n');if(pos<0)break;const frame=buffer.slice(0,pos);buffer=buffer.slice(pos+2);if(frame.length>CAPS.frame)return out.concat(loss());
          const data=frame.split('\n').filter(l=>l.startsWith('data:')).map(l=>l.slice(5).replace(/^ /,''));if(!data.length)continue;
          let d;try{d=JSON.parse(data.join('\n'));}catch(_){return out.concat(loss());}
          if(!d||typeof d!=='object'||Array.isArray(d))return out.concat(loss());
          const owned=[d,d.message,d.delta,d.content_block].filter(v=>v&&typeof v==='object').every(v=>!v.host&&!v.remote_host&&!v.agent_id&&!v.parent_tool_use_id&&!v.invalid_attribution&&!v.invalidAttribution
            &&['conversation_id','conversationId','conversation_uuid'].every(k=>!Object.hasOwn(v,k)||String(v[k]).toLowerCase()===cid));
          if(!owned)return out.concat(loss());
          if(d.type==='message_start'){const next=d.message?.role==='assistant'?messageIdentity(d.message):null;if(!next)return out.concat(loss());identity=next;out.push(packet('message_start'));}
          else if(d.type==='message_limit'){if(!identity||!messageMatches(d,identity))return out.concat(loss());const limits=nativeLimits(d.message_limit,now());if(!limits)return out.concat(loss());out.push(packet('limits',limits));}
          else if(identity&&!messageMatches(d,identity))return out.concat(loss());
        }
        if(buffer.length>CAPS.frame)return out.concat(loss());
      }return out;
    }
    function clear(){stopped=true;buffer='';identity=null;}
    return{push,begin,finish:()=>buffer.trim()?loss():[],clear,loss,conversationId:cid,sourceEpoch,requestId,startedAt,metadataSourceEpoch};
  }

  const api={CAPS,endpointId,pageId,messageIdentity,messageMatches,readCompletionPrompt,createCollector,normalizePacket,LIMIT_SOURCE,LIMIT_WINDOWS,nativeLimits,normalizeLimitPacket,createLimitCollector};
  if(typeof module==='object'&&module.exports)module.exports=api;
  else root.__orchestraClaudeBrowserToolSignals=api;
})(typeof globalThis!=='undefined'?globalThis:this);
