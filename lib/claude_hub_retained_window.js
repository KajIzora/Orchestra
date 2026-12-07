'use strict';
// Separate opt-in retained-suffix ABI. Never upgrades a native window to full history.
const {createHash}=require('node:crypto'),{types}=require('node:util');
const native=require('./claude_cloud_cowork_disk_cache');
const UUID=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i,ID=/^[A-Za-z0-9_.:-]{1,200}$/;
const ROOT=new Set(['00000000-0000-0000-0000-000000000000','00000000-0000-4000-8000-000000000000']);
const sha=x=>createHash('sha256').update(x).digest('hex'),fail=s=>{throw Error(s);};
const plain=x=>x&&typeof x==='object'&&!Array.isArray(x)&&!types.isProxy(x)&&[Object.prototype,null].includes(Object.getPrototypeOf(x));
const exact=(x,keys)=>plain(x)&&Reflect.ownKeys(x).length===keys.length&&keys.every(k=>{const d=Object.getOwnPropertyDescriptor(x,k);return d&&Object.hasOwn(d,'value')&&d.enumerable;});
function inert(value){let count=0,bytes=0;function visit(x,depth){if(++count>100000||depth>40||types.isProxy(x))fail('retained_native_bound');if(x===undefined||x===null||typeof x==='boolean'||typeof x==='number'&&Number.isFinite(x))return x;if(typeof x==='string'){bytes+=Buffer.byteLength(x);if(bytes>2*1024*1024)fail('retained_native_bound');return x;}if(!Array.isArray(x)&&!plain(x))fail('retained_native_data');const ds=Object.getOwnPropertyDescriptors(x);if(Reflect.ownKeys(x).some(k=>typeof k!=='string')||Object.values(ds).some(d=>!Object.hasOwn(d,'value')))fail('retained_native_data');if(Array.isArray(x)){if(x.length>10000||Reflect.ownKeys(x).length!==x.length+1||Array.from({length:x.length},(_,i)=>ds[i]).some(d=>!d||!d.enumerable))fail('retained_native_data');return Array.from({length:x.length},(_,i)=>visit(ds[i].value,depth+1));}return Object.fromEntries(Object.entries(ds).map(([k,d])=>[k,visit(d.value,depth+1)]));}return visit(value,0);}
const stamp=x=>typeof x==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(x)&&Number.isFinite(Date.parse(x))&&new Date(Date.parse(x)).toISOString().slice(0,19)===x.slice(0,19);
const nanos=x=>BigInt(Date.parse(x))*1000000n+BigInt(((x.match(/\.(\d+)Z$/)||[])[1]||'').padEnd(9,'0').slice(3));
function validateHubRetainedWindow(record,id,nowMs){
 const r=inert(record);if(!plain(r)||r.conversationUuid!==id||r.product!=='hub'||r.v!=='2.2.hub'||!UUID.test(r.accountUuid||'')||!UUID.test(r.orgUuid||'')||typeof r.sessionMarker!=='string'||!/^\d{1,30}$/.test(r.sessionMarker)||![r.fetchedAt,r.writtenAt,r.conversationUpdatedAt].every(n=>Number.isSafeInteger(n)&&n>0)||r.writtenAt<r.fetchedAt||r.fetchedAt<r.conversationUpdatedAt||r.writtenAt>nowMs)fail('retained_record_identity');
 const t=r.tree,w=t?.historyWindow,floor=w?.mode==='full'?0:w?.floorIndex;
 if(!plain(t)||t.kind!=='hub_transcript'||t.v!==2||t.conversationUuid!==id||!Array.isArray(t.messages)||!t.messages.length||t.messages.length>native.LIMITS.events||!Number.isSafeInteger(t.treeSize)||t.treeSize>native.LIMITS.events||!Number.isSafeInteger(floor)||floor<0||t.treeSize!==floor+t.messages.length||r.messageCount!==t.messages.length||!(exact(w,['mode'])&&w.mode==='full'||exact(w,['mode','floorIndex'])&&w.mode==='windowed'))fail('retained_tree_schema');
 const messages=new Map(),roots=new Map(),tools=new Map(),results=new Set();let latestHuman=null;
 for(const [i,m] of t.messages.entries()){
  const boundaryMissing=i===0&&floor>0&&m?.sender==='human'&&['nOptions','selectedOption','siblingUuids'].every(k=>m[k]===undefined);
  if(!plain(m)||!UUID.test(m.uuid||'')||messages.has(m.uuid)||!['human','assistant'].includes(m.sender)||m.index!==floor+i||!stamp(m.created_at)||!stamp(m.updated_at)||Date.parse(m.created_at)>r.fetchedAt||Date.parse(m.updated_at)>r.fetchedAt||nanos(m.updated_at)<nanos(m.created_at)||!Array.isArray(m.content)||m.content.length>256||!boundaryMissing&&(!Number.isSafeInteger(m.nOptions)||m.nOptions<1||m.nOptions>128||!Number.isSafeInteger(m.selectedOption)||m.selectedOption<0||m.selectedOption>=m.nOptions||!Array.isArray(m.siblingUuids)||m.siblingUuids.length!==m.nOptions||new Set(m.siblingUuids).size!==m.siblingUuids.length||!m.siblingUuids.every(v=>UUID.test(v||''))||m.siblingUuids[m.selectedOption]!==m.uuid))fail('retained_message_identity');
  if(i?m.parent_message_uuid!==t.messages[i-1].uuid:!UUID.test(m.parent_message_uuid||'')||floor===0&&!ROOT.has(m.parent_message_uuid)||floor>0&&ROOT.has(m.parent_message_uuid))fail('retained_message_graph');
  const root=m.sender==='human'?m.uuid:roots.get(m.parent_message_uuid)||null;if(floor===0&&root===null)fail('retained_message_graph');if(m.sender==='human')latestHuman=m;
  if(root&&Object.hasOwn(m,'rowKey')&&m.rowKey!==root+'-hub-reply')fail('retained_message_graph');
  for(const b of m.content){if(!plain(b)||!['text','thinking','tool_use','tool_result'].includes(b.type))fail('retained_content_schema');
   if(b.type==='text'&&(typeof b.text!=='string'||Object.hasOwn(b,'stopped')&&typeof b.stopped!=='boolean')||b.type==='thinking'&&Object.hasOwn(b,'thinking')&&typeof b.thinking!=='string')fail('retained_content_schema');
   if(b.type==='tool_use'){if(m.sender!=='assistant'||!ID.test(b.id||'')||!ID.test(b.name||'')||tools.has(b.id)||!plain(b.input))fail('retained_tool_identity');tools.set(b.id,{root,name:b.name,message_id:m.uuid});}
   if(b.type==='tool_result'){const c=tools.get(b.tool_use_id);if(!ID.test(b.tool_use_id||'')||results.has(b.tool_use_id)||typeof b.is_error!=='boolean'||Object.hasOwn(b,'cancelled')&&typeof b.cancelled!=='boolean'||root&&(!c||c.root!==root)||c&&Object.hasOwn(b,'name')&&b.name!==c.name||Object.hasOwn(b,'name')&&!ID.test(b.name||''))fail('retained_tool_result');if(c){let ancestor=m;while(ancestor&&ancestor.uuid!==c.message_id)ancestor=messages.get(ancestor.parent_message_uuid);if(!ancestor)fail('retained_tool_result');}results.add(b.tool_use_id);}
  }
  messages.set(m.uuid,m);roots.set(m.uuid,root);
 }
 if(t.messages.some(m=>m.uuid===t.messages[0].parent_message_uuid))fail('retained_message_graph');
 const coverage={selector:'retained-native-branch-v1',mode:w.mode,floor_index:floor,tree_size:t.treeSize,retained_count:t.messages.length,prefix_complete:floor===0,first_parent_message_id:t.messages[0].parent_message_uuid,boundary_options:t.messages[0].nOptions===undefined?'absent':'present'};
 return{record:r,coverage,roots,tools,latestHuman};
}
function selectHubRetainedWindow(read,id,nowMs){const entries=read.selected.filter(e=>e.name===id),trees=entries.filter(e=>e.tuple.store===1),meta=entries.filter(e=>e.tuple.store===2);if(entries.length!==2||trees.length!==1||meta.length!==1||entries.some(e=>e.type!==1))fail('retained_live_roles_required');const owners=new Set();let selected;for(const entry of entries){const record=native.decodeNativeValue(entry.value).value;if(!plain(record)||record.conversationUuid!==id||record.product!=='hub'||!UUID.test(record.accountUuid||'')||!UUID.test(record.orgUuid||''))fail('retained_owner_identity');owners.add(sha(JSON.stringify([record.accountUuid,record.orgUuid])));if(entry.tuple.store===1)selected={entry,...validateHubRetainedWindow(record,id,nowMs)};else if(Object.hasOwn(record,'tree'))fail('retained_store_schema');}if(owners.size!==1)fail('retained_owner_conflict');return selected;}

module.exports={validateHubRetainedWindow,selectHubRetainedWindow};
