'use strict';

// Explicitly started, bounded local IO for the opt-in command cancellation
// feature. Raw native values exist only during this acquisition; only the
// closed projection crosses into the tracker or its metadata journal.
const {types}=require('node:util');
const path=require('node:path'),os=require('node:os'),{createHash}=require('node:crypto');
const native=require('./claude_cloud_cowork_disk_cache');
const {selectHub}=require('./claude_hub_disk_cache');
const {projectClaudeCoworkCommandCacheRecord,copyClaudeCoworkCommandProjection}=require('./claude_cowork_hook_command_cancel_fence');
const HASH=/^[a-f0-9]{64}$/,UUID=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const MAX_SCAN_BYTES=512*1024,MAX_HISTORIES=100;
const COMMAND_DATABASE_SELECTION=Object.freeze({origin:'https_claude.ai_0@1',name:'claude-conversation-store',stores:Object.freeze(['trees','meta'])});
const sha=x=>createHash('sha256').update(x).digest('hex');
const exact=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&!types.isProxy(v)
 &&[Object.prototype,null].includes(Object.getPrototypeOf(v))&&Reflect.ownKeys(v).length===keys.length
 &&keys.every(k=>{const d=Object.getOwnPropertyDescriptor(v,k);return d&&Object.hasOwn(d,'value')&&d.enumerable;});
function copyCommandCancelScan(value){
 // Every nested history passes the accessor/proxy-safe closed validator before
 // any supplied digest, identity or graph contributes to a decision.
 if(!(exact(value,['version','complete','source_receipts_sha256','histories'])||exact(value,['version','complete','source_receipts_sha256','histories','database_binding']))||value.version!==1||value.complete!==true
  ||typeof value.source_receipts_sha256!=='string'||!HASH.test(value.source_receipts_sha256)
  ||!Array.isArray(value.histories)||types.isProxy(value.histories)||!value.histories.length||value.histories.length>MAX_HISTORIES
  ||Reflect.ownKeys(value.histories).length!==value.histories.length+1
  ||Array.from({length:value.histories.length},(_,i)=>Object.getOwnPropertyDescriptor(value.histories,i)).some(d=>!d||!Object.hasOwn(d,'value')||!d.enumerable))throw Error('command_scan_schema');
 const histories=value.histories.map(copyClaudeCoworkCommandProjection),seen=new Set();
 for(const p of histories){const key=p.conversation_id;
  if(seen.has(key))throw Error('command_scan_ambiguous');seen.add(key);
  const o=p.observation,first=histories[0].observation;
  if(o.read_started_at_ms!==first.read_started_at_ms||o.read_completed_at_ms!==first.read_completed_at_ms
   ||o.cache_epoch_sha256!==first.cache_epoch_sha256)throw Error('command_scan_observation');}
 const out={version:1,complete:true,source_receipts_sha256:value.source_receipts_sha256,histories,
  ...(Object.hasOwn(value,'database_binding')?{database_binding:copyCommandCancelDatabaseBinding(value.database_binding)}:{})};
 if(Buffer.byteLength(JSON.stringify(out))>MAX_SCAN_BYTES)throw Error('command_scan_bound');return out;
}
function copyCommandCancelDatabaseBinding(value){
 const binding=native.copyNativeDatabaseBinding(value);
 if(binding.origin!==COMMAND_DATABASE_SELECTION.origin||binding.name!==COMMAND_DATABASE_SELECTION.name||binding.stores.length!==2
  ||binding.stores.some((store,i)=>store.name!==COMMAND_DATABASE_SELECTION.stores[i]))throw Error('command_scan_database_binding');
 return binding;
}
function projectCommandCancelScan(read,started,completed){
 if(!read||!Array.isArray(read.selected)||!Array.isArray(read.receipts)||typeof read.root_signature!=='string')throw Error('command_scan_source');
 const binding=copyCommandCancelDatabaseBinding(read.database_binding),storeIds=new Map(binding.stores.map((store,i)=>[store.store_id,i+1]));
 // Catalogue names establish the physical store roles. selectHub uses its
 // existing logical trees=1/meta=2 ABI; no physical database/store ID is pinned.
 const selected=read.selected.map(entry=>{
  if(!entry?.tuple||entry.tuple.database!==binding.database_id||entry.tuple.index!==binding.index_id||!storeIds.has(entry.tuple.store))throw Error('command_scan_database_scope');
  if(!UUID.test(entry.name)&&!/^(?:cowork|code):cse_[A-Za-z0-9]{1,160}$/.test(entry.name))throw Error('command_scan_native_key_scope');
  if(UUID.test(entry.name)&&entry.type===1&&(!Buffer.isBuffer(entry.value)||sha(entry.value)!==entry.value_sha256))throw Error('command_scan_value_digest');
  return {...entry,tuple:{...entry.tuple,store:storeIds.get(entry.tuple.store)}};
 });
 const hubRead={...read,selected};
 const physical=read.root_signature.split(':').slice(0,2);
 if(physical.length!==2||physical.some(v=>!/^\d+$/.test(v)))throw Error('command_scan_physical_identity');
 const ids=[...new Set(selected.filter(e=>e.type===1&&UUID.test(e.name)).map(e=>e.name))].sort();
 if(!ids.length||ids.length>MAX_HISTORIES||ids.some(id=>!UUID.test(id)))throw Error('command_scan_bound');
 const histories=ids.map(id=>{const {record,entry}=selectHub(hubRead,id,completed);
  if(!Buffer.isBuffer(entry.value)||sha(entry.value)!==entry.value_sha256)throw Error('command_scan_value_digest');
  return projectClaudeCoworkCommandCacheRecord({record,conversation_id:id,cache_owner_sha256:sha(JSON.stringify([record.accountUuid,record.orgUuid])),
   observation:{read_started_at_ms:started,read_completed_at_ms:completed,native_entry_sequence:String(entry.sequence),
    native_value_sha256:entry.value_sha256,cache_epoch_sha256:sha(JSON.stringify({device:physical[0],inode:physical[1]}))}});});
 return copyCommandCancelScan({version:1,complete:true,source_receipts_sha256:sha(JSON.stringify(read.receipts)),histories,database_binding:binding});
}
function createClaudeCoworkCommandCancelSource({tracker,root=path.join(os.homedir(),'Library','Application Support','Claude','IndexedDB','https_claude.ai_0.indexeddb.leveldb'),
 readNativeIndexedDb=native.readNativeIndexedDb,now=Date.now,intervalMs=2000}={}){
 if(typeof root!=='string'||!path.isAbsolute(root)||path.basename(root)!=='https_claude.ai_0.indexeddb.leveldb'
  ||!tracker||typeof tracker.commandCancelRequests!=='function'||typeof tracker.commandCancelRead!=='function'
  ||typeof readNativeIndexedDb!=='function'||typeof now!=='function'||!Number.isInteger(intervalMs)||intervalMs<250||intervalMs>60000)throw Error('command_source_options');
 let closed=false,running=null,timer=null,readSequence=0;
 async function acquire(){const requests=tracker.commandCancelRequests();if(closed||!requests.length)return [];
  const started=now();let scan=null;
  try{const read=await readNativeIndexedDb(root,{acceptName:()=>true,databaseSelection:COMMAND_DATABASE_SELECTION});scan=projectCommandCancelScan(read,started,now());}catch{/* A read failure is explicit metadata, never a partial census. */}
  if(closed)return [];
  return requests.map(request=>tracker.commandCancelRead({version:1,request,read_sequence:++readSequence,
   ...(scan?{scan}:{error:'native_read_unavailable'})}));
 }
 function tick(){if(closed)return Promise.resolve([]);if(running)return running;
  running=acquire().finally(()=>{running=null;});return running;}
 return {tick,start(){if(!closed&&!timer){timer=setInterval(()=>{tick().catch(()=>{});},intervalMs);timer.unref?.();}},
  async settled(){return running?await running:[];},close(){if(closed)return;
   const requests=tracker.commandCancelRequests();
   for(const request of Array.isArray(requests)?requests:[])tracker.commandCancelRead({version:1,request,read_sequence:++readSequence,error:'source_closed'});
   closed=true;if(timer)clearInterval(timer);timer=null;}};
}
module.exports={MAX_SCAN_BYTES,COMMAND_DATABASE_SELECTION,copyCommandCancelDatabaseBinding,copyCommandCancelScan,projectCommandCancelScan,createClaudeCoworkCommandCancelSource};
