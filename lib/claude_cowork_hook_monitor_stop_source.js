'use strict';
// Explicit local read-only IO. No server route, timer or native read starts on import.
const path=require('node:path'),os=require('node:os'),{createHash}=require('node:crypto'),{types,isDeepStrictEqual}=require('node:util');
const {Worker}=require('node:worker_threads');
const {selectHubRetainedWindow}=require('./claude_hub_retained_window');
const {MAX_SCAN_BYTES,COMMAND_DATABASE_SELECTION,copyCommandCancelDatabaseBinding}=require('./claude_cowork_hook_command_cancel_source');
const {projectClaudeCoworkMonitorStopCacheRecord,copyClaudeCoworkMonitorStopProjection}=require('./claude_cowork_hook_monitor_stop_fence');
const sha=x=>createHash('sha256').update(x).digest('hex'),HASH=/^[a-f0-9]{64}$/;
const exact=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&!types.isProxy(v)&&[Object.prototype,null].includes(Object.getPrototypeOf(v))&&Reflect.ownKeys(v).length===keys.length&&keys.every(k=>{const d=Object.getOwnPropertyDescriptor(v,k);return d&&Object.hasOwn(d,'value')&&d.enumerable;});
function copyMonitorStopScan(value){
 if(!exact(value,['version','complete','source_receipts_sha256','histories','database_binding'])||value.version!==2||value.complete!==true||typeof value.source_receipts_sha256!=='string'||!HASH.test(value.source_receipts_sha256)
  ||!Array.isArray(value.histories)||types.isProxy(value.histories)||value.histories.length<1||value.histories.length>100||Reflect.ownKeys(value.histories).length!==value.histories.length+1
  ||Array.from({length:value.histories.length},(_,i)=>Object.getOwnPropertyDescriptor(value.histories,i)).some(d=>!d||!Object.hasOwn(d,'value')||!d.enumerable))throw Error('monitor_stop_scan_schema');
 const histories=value.histories.map(copyClaudeCoworkMonitorStopProjection),seen=new Set();
 for(const p of histories){const c=p.command_projection,o=c.observation,first=histories[0].command_projection.observation;
  if(seen.has(c.conversation_id))throw Error('monitor_stop_scan_ambiguous');seen.add(c.conversation_id);
  if(o.read_started_at_ms!==first.read_started_at_ms||o.read_completed_at_ms!==first.read_completed_at_ms||o.cache_epoch_sha256!==first.cache_epoch_sha256)throw Error('monitor_stop_scan_observation');}
 const out={version:2,complete:true,source_receipts_sha256:value.source_receipts_sha256,histories,database_binding:copyCommandCancelDatabaseBinding(value.database_binding)};
 if(Buffer.byteLength(JSON.stringify(out))>MAX_SCAN_BYTES)throw Error('monitor_stop_scan_bound');return out;
}
function projectMonitorStopScan(read,started,completed){
 if(!read||!Array.isArray(read.selected)||!Array.isArray(read.receipts)||typeof read.root_signature!=='string')throw Error('monitor_stop_scan_source');
 const binding=copyCommandCancelDatabaseBinding(read.database_binding),roles=new Map(binding.stores.map((s,i)=>[s.store_id,i+1]));
 const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
 const selected=read.selected.map(e=>{if(!e?.tuple||e.tuple.database!==binding.database_id||e.tuple.index!==binding.index_id||!roles.has(e.tuple.store))throw Error('monitor_stop_scan_database_scope');
  if(!uuid.test(e.name)&&!/^(?:cowork|code):cse_[A-Za-z0-9]{1,160}$/.test(e.name))throw Error('monitor_stop_scan_native_key_scope');
  if(uuid.test(e.name)&&e.type===1&&(!Buffer.isBuffer(e.value)||sha(e.value)!==e.value_sha256))throw Error('monitor_stop_scan_value_digest');
  return{...e,tuple:{...e.tuple,store:roles.get(e.tuple.store)}};});
 const physical=read.root_signature.split(':').slice(0,2);if(physical.length!==2||physical.some(v=>!/^\d+$/.test(v)))throw Error('monitor_stop_scan_physical_identity');
 // complete covers current live Hub histories in the same named catalogue.
 // Histories with no live row are retired, not an all-historical namespace claim.
 // Any live role requires its matching live role; mixed deletion/absence refuses.
 const ids=[...new Set(selected.filter(e=>e.type===1&&uuid.test(e.name)).map(e=>e.name))].sort();if(!ids.length||ids.length>100)throw Error('monitor_stop_scan_bound');
 const histories=ids.map(id=>{const {record,entry}=selectHubRetainedWindow({...read,selected},id,completed);return projectClaudeCoworkMonitorStopCacheRecord({record,conversation_id:id,cache_owner_sha256:sha(JSON.stringify([record.accountUuid,record.orgUuid])),observation:{read_started_at_ms:started,read_completed_at_ms:completed,native_entry_sequence:String(entry.sequence),native_value_sha256:entry.value_sha256,cache_epoch_sha256:sha(JSON.stringify({device:physical[0],inode:physical[1]}))}});});
 return copyMonitorStopScan({version:2,complete:true,source_receipts_sha256:sha(JSON.stringify(read.receipts)),histories,database_binding:binding});
}
function createClaudeCoworkMonitorStopSource({tracker,root=path.join(os.homedir(),'Library','Application Support','Claude','IndexedDB','https_claude.ai_0.indexeddb.leveldb'),readNativeIndexedDb,now=Date.now,intervalMs=2000,workerDeadlineMs=650}={}){
 if(typeof root!=='string'||!path.isAbsolute(root)||path.basename(root)!=='https_claude.ai_0.indexeddb.leveldb'||!tracker||typeof tracker.monitorStopRequests!=='function'||typeof tracker.monitorStopRead!=='function'||readNativeIndexedDb!==undefined&&typeof readNativeIndexedDb!=='function'||typeof now!=='function'||!Number.isInteger(intervalMs)||intervalMs<250||intervalMs>60000||!Number.isInteger(workerDeadlineMs)||workerDeadlineMs<25||workerDeadlineMs>1000)throw Error('monitor_stop_source_options');
 let closed=false,running=null,timer=null,sequence=0,roundRobin=0,abortWorker=null,activeRequest=null;
 function workerScan(){return new Promise(resolve=>{let worker,deadline,finished=false;const finish=async scan=>{if(finished)return;finished=true;clearTimeout(deadline);abortWorker=null;worker?.removeAllListeners();try{await worker?.terminate();}catch{}resolve(scan);};try{worker=new Worker(require.resolve('./claude_cowork_hook_monitor_stop_worker'),{workerData:{root}});abortWorker=()=>void finish(null);deadline=setTimeout(()=>void finish(null),workerDeadlineMs);worker.once('message',message=>{try{if(!exact(message,['ok','scan_json'])||message.ok!==true||typeof message.scan_json!=='string'||Buffer.byteLength(message.scan_json)>MAX_SCAN_BYTES)throw Error('worker_output');void finish(copyMonitorStopScan(JSON.parse(message.scan_json)));}catch{void finish(null);}});worker.once('error',()=>void finish(null));worker.once('exit',()=>void finish(null));}catch{void finish(null);}});}
 async function acquire(selection){const requests=tracker.monitorStopRequests();if(closed||!Array.isArray(requests)||!requests.length)return[];if(requests.length>100)throw Error('monitor_stop_request_bound');const preferred=selection?.session_id===undefined?requests:requests.filter(r=>r.session_id===selection.session_id);if(!preferred.length)return[];const request=preferred[selection?.session_id===undefined?roundRobin++%preferred.length:0];activeRequest=structuredClone(request);let scan=null;
  if(readNativeIndexedDb){ // Explicit test-only dependency injection; production always uses the worker.
   const started=now();try{scan=projectMonitorStopScan(await readNativeIndexedDb(root,{acceptName:()=>true,databaseSelection:COMMAND_DATABASE_SELECTION}),started,now());}catch{}
  }else scan=await workerScan();
  if(closed)return[];return[tracker.monitorStopRead({version:1,request,read_sequence:++sequence,...(scan?{scan}:{error:'native_read_unavailable'})})];}
 function tick(selection){if(selection!==undefined&&(!exact(selection,['session_id'])||typeof selection.session_id!=='string'||selection.session_id.length>200))return Promise.reject(Error('monitor_stop_tick_selection'));if(closed)return Promise.resolve([]);if(running&&selection?.session_id!==undefined){let current;try{const requests=tracker.monitorStopRequests();if(!Array.isArray(requests)||requests.length>100)throw Error('monitor_stop_request_bound');current=requests.find(r=>r.session_id===selection.session_id);}catch(error){return Promise.reject(error);}if(!current)return Promise.resolve([]);if(!isDeepStrictEqual(activeRequest,current))return running.then(()=>tick(selection));}if(!running)running=acquire(selection).finally(()=>{running=null;activeRequest=null;});return running;}
 return{tick,start(){if(!closed&&!timer){timer=setInterval(()=>void tick().catch(()=>{}),intervalMs);timer.unref?.();}},async settled(){return running?await running:[];},close(){if(closed)return;closed=true;clearInterval(timer);timer=null;abortWorker?.();const requests=tracker.monitorStopRequests();for(const request of Array.isArray(requests)?requests:[])tracker.monitorStopRead({version:1,request,read_sequence:++sequence,error:'source_closed'});}};
}
module.exports={MAX_SCAN_BYTES,COMMAND_DATABASE_SELECTION,copyMonitorStopScan,projectMonitorStopScan,createClaudeCoworkMonitorStopSource};
