'use strict';
const {nativeVersion:validNativeVersion}=require('./claude_plugin_context_source_identity');
const crypto=require('node:crypto');
const {isProxy}=require('node:util').types;
const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
const hash=s=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s);
function dataSignature(value){
 let count=0,seen=new Set();
 function walk(v,depth){if(depth>8||++count>256)throw Error('owner bound');if(v===null||['string','boolean'].includes(typeof v))return v;if(typeof v==='number'&&Number.isFinite(v))return v;if(typeof v!=='object'||isProxy(v)||seen.has(v))throw Error('nondata owner');seen.add(v);const out=Array.isArray(v)?[]:Object.create(null);for(const [k,d]of Object.entries(Object.getOwnPropertyDescriptors(v))){if(!Object.hasOwn(d,'value'))throw Error('owner accessor');out[k]=walk(d.value,depth+1)}seen.delete(v);return out}
 return JSON.stringify(walk(value,0));
}

function watchSignature(watch){
 const copy=JSON.parse(dataSignature(watch));
 if(!copy||typeof copy!=='object'||Array.isArray(copy))throw Error('watch data required');
 // watch_tracker refreshes these observation clocks during polling/completion
 // (including its busy-hold cap). They do not define link or consent generations.
 // Only validated own top-level clocks are omitted; every other field stays bound.
 for(const key of ['last_seen_at','completion_hint_at','busy_hold_cap_cleared_at'])if(Object.hasOwn(copy,key)){
  const clock=copy[key];
  if(clock!==null&&(typeof clock!=='string'||!Number.isFinite(Date.parse(clock))||new Date(clock).toISOString()!==clock))throw Error('watch observation clock');
  delete copy[key];
 }
 return dataSignature(copy);
}
function taskSignature(task){
 const copy=JSON.parse(dataSignature(task));
 for(const key of ['watch_tracking','cursor_tracking','paused_watch_tracking','completed_watch_tracking'])if(copy[key])copy[key]=JSON.parse(watchSignature(copy[key]));
 return dataSignature(copy);
}

function deepFreeze(v){if(v&&typeof v==='object'){for(const x of Object.values(v))deepFreeze(x);Object.freeze(v)}return v}
function aliases(watch,expected){
 const groups={"sessionid":"session","sessionuuid":"session","nativesessionid":"session","sdksessionid":"session","nativesdksessionid":"session","workersessionid":"session","queryid":"query","queryuuid":"query","nativequeryid":"query","nativequeryuuid":"query","usermessageuuid":"query","queryids":"queries","usermessageuuids":"queries","agentid":"actor","nativeagentid":"actor","subagentid":"actor","nativechildid":"actor","childid":"actor","taskid":"actor","nativetaskid":"actor","parentagentid":"actor","parentchildid":"actor","parentsessionid":"actor","parenttooluseid":"actor","tooluseid":"actor","agentids":"actors","subagentids":"actors","nativechildids":"actors","taskids":"actors","host":"host","hostname":"host","remotehost":"host","sourcehost":"host","executionhost":"host","originhost":"host","sshtarget":"host","source":"source","executionsource":"source","executionmode":"source","sourceavailable":"allowed","sourceenabled":"allowed","metadataenabled":"allowed","metadataallowed":"allowed","metadataconsent":"allowed","sourcerefused":"refused","sourceepoch":"epoch","metadatasourceepoch":"epoch","isreplay":"falseflag","issidechain":"falseflag","iscontrol":"falseflag","isapierrormessage":"falseflag","isbackgroundagent":"falseflag","invalidattribution":"falseflag","partial":"falseflag","truncated":"falseflag","nativesessionuuid":"session","sdksessionuuid":"session","nativesdksessionuuid":"session","workersessionuuid":"session","sessionids":"sessions","nativesessionids":"sessions","sdksessionids":"sessions","nativesdksessionids":"sessions","workersessionids":"sessions","frontendsessionid":"actor","conversationid":"actor","conversationuuid":"actor","cseid":"actor","parentsessionuuid":"actor","parenttaskid":"actor","parentinvocationid":"actor","invocationid":"actor"};
 let n=0;const seen=new Set();function visit(v,d){if(v===null||typeof v!=='object')return true;if(isProxy(v)||++n>128||d>8||seen.has(v))return false;seen.add(v);for(const [key,ds]of Object.entries(Object.getOwnPropertyDescriptors(v))){if(!Object.hasOwn(ds,'value'))return false;const x=ds.value,g=groups[key.toLowerCase().replace(/[_-]/g,'')];if(g){
 if(g==='sessions'&&x!=null&&(!Array.isArray(x)||x.length>64||x.some(y=>y!==expected.sessionId))||g==='actors'&&x!=null&&(!Array.isArray(x)||x.length>0)||g==='queries'&&x!=null&&(!Array.isArray(x)||x.length>64||x.some(y=>y!==expected.queryId))||g==='actor'&&x!=null&&x!==''||g==='session'&&x!=null&&x!==expected.sessionId||g==='query'&&x!=null&&x!==expected.queryId||g==='channel'&&x!=null&&x!==expected.channelId||g==='host'&&x!=null&&!['','local','localhost'].includes(x)||g==='source'&&x!=null&&!['','local'].includes(x)||g==='allowed'&&x!==true||g==='refused'&&x!==false||g==='falseflag'&&x!==false||g==='epoch'&&x!=null&&x!==expected.epoch)return false
 }if(!visit(x,d+1))return false}seen.delete(v);return true}return visit(watch,0);
 }

function inspectRecordedPluginWindowProtocol(recordsBytes,o){
 const nativeVersion=o.nativeVersion??'2.1.291';if(!validNativeVersion(nativeVersion))throw Error('native version metadata');
 if(!Buffer.isBuffer(recordsBytes)||recordsBytes.length>8*1024*1024)throw Error('source bound');
 const lines=recordsBytes.toString('utf8').trim().split('\n');if(lines.length>128)throw Error('frame count');const decoded=[];let last=-Infinity;
 const text=r=>{const c=r.message?.content;return typeof c==='string'?c:Array.isArray(c)&&c.length<=128&&c.every(b=>b.type==='text'&&typeof b.text==='string')?c.map(b=>b.text).join('\n'):null};
 for(const x of lines.map(x=>JSON.parse(x))){
  if(x.kind!=='native-sdk-frame'||!['stdin','stdout'].includes(x.direction)||typeof x.raw_hex!=='string'||x.raw_hex.length%2||!/^[a-f0-9]+$/.test(x.raw_hex)||x.raw_hex.length>4*1024*1024||!Number.isFinite(x.observed_at)||x.observed_at<last)throw Error('frame/hash/clock');last=x.observed_at;
  if(!aliases(x,o))throw Error('record envelope owner alias');
  const raw=Buffer.from(x.raw_hex,'hex');if(sha(raw)!==x.raw_sha256)throw Error('frame hash');const r=JSON.parse(raw);if(!r||!['user','system','assistant','result'].includes(r.type)||r.parent_tool_use_id!=null||r.parent_agent_id!=null||r.agentId!=null||r.agent_id!=null||r.isSidechain===true)throw Error('native owner/type');
  const blank=x.direction==='stdin'&&r.type==='user'&&r.session_id==='';const replay=x.direction==='stdout'&&r.type==='user'&&r.isReplay===true;
  if(!blank&&r.session_id!=null&&r.session_id!==o.sessionId)throw Error('native session');
  const checked={...r};for(const key of ['message','modelUsage','tools','agents','mcp_servers','plugins','output','result','permission_denials','content'])delete checked[key];if(blank)delete checked.session_id;if(replay){delete checked.isReplay;if(Object.hasOwn(checked,'is_replay')){if(checked.is_replay!==true)throw Error('conflicting replay flag');delete checked.is_replay}}
  if(!aliases(checked,o))throw Error('native known owner alias');if(r.message&&typeof r.message==='object'){const msg={...r.message};delete msg.content;if(!aliases(msg,o))throw Error('native message owner alias')}
  decoded.push({direction:x.direction,row:r,at:x.observed_at*1000});
 }
 const one=(t,d,sub)=>{const xs=decoded.filter(x=>x.direction===d&&x.row.type===t&&(!sub||x.row.subtype===sub));if(xs.length!==1)throw Error('unique native row');return xs[0]},init=one('system','stdout','init'),q=one('user','stdin'),a=one('assistant','stdout'),r=one('result','stdout');
 // Literal recordings describe one direct-text query. Metadata recordings
 // independently retain the existing closed tool-result projections.
 if(decoded.some(x=>{
  const m=x.row.message,c=m?.content;
  if(x.row.type==='assistant'&&(m?.role!=='assistant'||!Array.isArray(c)))return true;
  // Unknown text-block structure cannot hide native owner aliases. These
  // closed blocks qualify direct text only; tool/paste variants stay refused.
  return Array.isArray(c)&&c.some(b=>!b||typeof b!=='object'||Array.isArray(b)
   ||Object.keys(b).sort().join(',')!=='text,type'||b.type!=='text'||typeof b.text!=='string');
 }))throw Error('direct text query required');
 const replays=decoded.filter(x=>x.direction==='stdout'&&x.row.type==='user');if(replays.length>1)throw Error('duplicate USER replay');const u=replays[0];
 if(init.row.session_id!==o.sessionId||(o.directTextOnly===true||init.row.claude_code_version!=null)&&init.row.claude_code_version!==nativeVersion||o.cwd&&init.row.cwd!=null&&init.row.cwd!==o.cwd||q.row.uuid!==o.queryId||q.row.message?.role!=='user'||text(q.row)!==o.fullUserText||a.row.session_id!==o.sessionId||a.row.message?.model!==o.model||r.row.session_id!==o.sessionId||r.row.user_message_uuid!==o.queryId||!Number.isSafeInteger(r.row.num_turns)||r.row.num_turns<1||!Number.isSafeInteger(r.row.modelUsage?.[o.model]?.contextWindow)||r.row.modelUsage[o.model].contextWindow<1)throw Error('literal own model/query');
 if(o.directTextOnly===true&&(!u||u.row.isReplay!==true||u.row.uuid!==q.row.uuid||u.row.session_id!==o.sessionId||u.row.message?.role!=='user'||text(u.row)!==text(q.row)||!(decoded.indexOf(init)<decoded.indexOf(u)&&decoded.indexOf(q)<decoded.indexOf(u)&&decoded.indexOf(u)<decoded.indexOf(a))))throw Error('qualified native replay join');
 if(q.row.session_id===''){if(!u||u.row.isReplay!==true||u.row.uuid!==q.row.uuid||u.row.session_id!==o.sessionId||u.row.message?.role!=='user'||text(u.row)!==text(q.row)||!(decoded.indexOf(q)<decoded.indexOf(init)&&decoded.indexOf(init)<decoded.indexOf(u)&&decoded.indexOf(u)<decoded.indexOf(a)))throw Error('blank input requires exact initial native replay join')}
 else if(u&&(u.row.uuid!==q.row.uuid||u.row.session_id!==o.sessionId||text(u.row)!==text(q.row)))throw Error('foreign USER replay');
 if(!aliases(r.row.modelUsage[o.model],o))throw Error('native value owner alias');
 if(!(decoded.indexOf(init)<decoded.indexOf(a)&&decoded.indexOf(q)<decoded.indexOf(a)&&decoded.indexOf(a)<decoded.indexOf(r)))throw Error('native order');
 const uuids=[init.row.uuid,a.row.uuid,r.row.uuid].filter(x=>x!=null);if(uuids.some(x=>typeof x!=='string'||!x||x===q.row.uuid)||new Set(uuids).size!==uuids.length)throw Error('native row UUID conflict');
 return deepFreeze({history_only:true,current_source:false,nativeObservedAtMs:r.at,init:init.row,query_input:q.row,query_replay:u?.row||null,assistant:a.row,result:r.row,query_sha256:sha(Buffer.from(o.fullUserText)),raw_sha256:sha(recordsBytes)});
}


module.exports={inspectRecordedPluginWindowProtocol,aliases,dataSignature,watchSignature,taskSignature,deepFreeze};
