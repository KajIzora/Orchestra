'use strict';
// Construction provenance for serving consumers, never native/source authority.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto'),{types,isDeepStrictEqual:equal}=require('node:util');
const CONTRACT='code-cloud-full-server-serving-v1',PROFILE='archive-agy3-agy-child-browser-code-v1';
const FACTORIES=Object.freeze(['server.js','live_feed_archive_store.js','live_feed_service.js','live_turn_ring.js','live_feed_stats/agy_account.js','live_feed_child_tail.js','browser_code_feed_adapter.js','cowork_content_feed.js']);
const archives=new WeakMap(),capabilities=new WeakMap();
const need=(ok,why)=>{if(!ok)throw Error('code_serving_replay_context_'+why)};
function descriptor(){return{contract:CONTRACT,version:1,profile:PROFILE,archive_initial:'absent-file-at-constructor-v1',factories:Object.fromEntries(FACTORIES.map(file=>[file,crypto.createHash('sha256').update(fs.readFileSync(file==='server.js'?path.join(__dirname,'..',file):path.join(__dirname,file))).digest('hex')]))};}
function createServerArchive(options){const store=require('./live_feed_archive_store').createLiveFeedArchiveStore(options);archives.set(store,{initialAbsent:!fs.existsSync(store.filePath)});return store;}
function createServerContext({ring,historyStore,tailAdapters}={}){
 need(ring&&archives.has(historyStore)&&Array.isArray(tailAdapters),'server_constructor');const state={ring,historyStore,tailAdapters,records:[],sealed:false,invalid:false,profile:descriptor()},capability=Object.freeze({});capabilities.set(capability,state);
 function construct(role,options,factory){need(options&&options.ring===ring,'ring');const adapter=factory(options);state.records.push({role,adapter});state.sealed=false;return adapter;}
 return Object.freeze({capability,
  createAgyAccount:options=>{need(['agy-app','agy-ide','agy-plugin'].includes(options?.frontend),'frontend');return construct(options.frontend,options,require('./live_feed_stats/agy_account').createAgyAppAccountAdapter);},
  createAgyChild:options=>construct('agy-child',options,require('./live_feed_child_tail').createAgyChildLiveTail),
  createBrowserCode:options=>construct('browser-code',options,require('./browser_code_feed_adapter').createBrowserCodeFeedAdapter),
  createCodeContentFeed:options=>construct('code-content',options,require('./cowork_content_feed').createCoworkContentFeedAdapter),
  complete:()=>{need(equal(state.profile,descriptor()),'construction_source_changed');const roles=['agy-app','agy-ide','agy-plugin','agy-child','browser-code','code-content'],positions=state.records.map(r=>tailAdapters.indexOf(r.adapter));state.sealed=equal(state.records.map(r=>r.role),roles)&&positions.every((n,i)=>n>=0&&tailAdapters.lastIndexOf(state.records[i].adapter)===n&&(!i||n>positions[i-1]));state.completeAdapters=tailAdapters.slice();return state.sealed;},
 });
}
function captureDescriptor(capability){if(capability==null)return null;const state=capabilities.get(capability);need(state,'capability');need(equal(state.profile,descriptor()),'construction_source_changed');if(!state.sealed||!archives.get(state.historyStore).initialAbsent)return null;need(state.tailAdapters.length===state.completeAdapters.length&&state.tailAdapters.every((a,i)=>a===state.completeAdapters[i]),'registration_changed');const positions=state.records.map(r=>state.tailAdapters.indexOf(r.adapter));need(positions.every((n,i)=>n>=0&&state.tailAdapters.lastIndexOf(state.records[i].adapter)===n&&(!i||n>positions[i-1])),'registration_changed');return structuredClone(state.profile);}
module.exports={CONTRACT,PROFILE,createServerArchive,createServerContext,captureDescriptor};
