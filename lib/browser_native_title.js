'use strict';
// Native prose title admitted by the exact Code/Design/Cowork content source. This
// overlay cannot erase manual titles or a different conversation's header.
const {titleOwner}=require('../extensions/chat-watch/cowork-watch-signals');
// A callback/getter cannot change an already checked watch before publication.
// Preserve all own data fields, including non-ownership fields, in this fence.
function coworkTitleWatchSignature(watch) {
 const seen=new Set();let count=0;
 const capture=(v,depth=0)=>{
  if(v===null || ['string','boolean','undefined'].includes(typeof v))return v;
  if(typeof v==='number'){if(!Number.isFinite(v))throw Error('Invalid watch number');return v;}
  if(typeof v!=='object' || depth>4 || seen.has(v) || ++count>80)throw Error('Invalid watch data');
  if(!Array.isArray(v) && ![Object.prototype,null].includes(Object.getPrototypeOf(v)))throw Error('Unknown watch object');
  seen.add(v);const keys=Object.getOwnPropertyNames(v);if(keys.length>256 || Array.isArray(v)&&v.length>512)throw Error('Watch bound');
  const result=keys.map(k=>{const d=Object.getOwnPropertyDescriptor(v,k);if(d.get||d.set)throw Error('Watch accessor');return[k,capture(d.value,depth+1)];});
  seen.delete(v);return result;
 };
 try{const result=JSON.stringify(capture(watch));return result.length<=32768?result:null;}catch{return null;}
}
function applyBrowserNativeTitle(task,snapshot) {
 const watch=task?.watch_tracking||task?.paused_watch_tracking||task?.completed_watch_tracking;
 if(!watch||watch.kind!=='browser_chat'||watch.provider!=='claude'||!['code','design','cowork'].includes(watch.surface || (/^https:\/\/claude\.ai\/cowork\/cse_/.test(watch.url||'')?'cowork':''))
  ||!Number.isInteger(watch.tab_id))return false;
 const surface=watch.surface || 'cowork';
 if(surface!=='cowork' && (watch.source==='ssh'||watch.host||watch.remote_host))return false;
 const own=snapshot&&snapshot.provider==='claude'&&snapshot.surface===surface
  &&snapshot.conversation_id===watch.conversation_id&&snapshot.tab_id===watch.tab_id;
 if(snapshot&&!own)return false;
 const withdraw=()=>{const old=task.browser_native_title;if(!old)return false;try{if(JSON.parse(old.binding)[1]!=='cowork')return false;}catch{return false;}if(task.live_chat_title===old.text)task.live_chat_title='';delete task.browser_native_title;return true;};
 let watchPin=null;
 const watchCurrent=()=>{
  const active=task?.watch_tracking||task?.paused_watch_tracking||task?.completed_watch_tracking;
  if(active!==watch || watchPin===null || coworkTitleWatchSignature(watch)!==watchPin)return false;
  // The session's /cowork page, or (merged transport) the /chat page this watch is bound from.
  const page=v=>{try{const u=new URL(v);return !u.username&&!u.password&&u.origin==='https://claude.ai'&&(u.pathname.replace(/\/$/,'')===`/cowork/${watch.conversation_id}`
   ||require('./browser_cowork').boundChatUrl(v,watch.conversation_id,watch.chat_conversation_id));}catch{return false;}};
  return watch.kind==='browser_chat'&&watch.provider==='claude'&&(!watch.surface||watch.surface==='cowork')
    && Number.isInteger(watch.tab_id)&&watch.tab_id>0&&page(watch.url)&&(!snapshot||page(snapshot.url))
    && titleOwner(watch,watch.conversation_id);
 };
 if(surface==='cowork') {
  watchPin=coworkTitleWatchSignature(watch);
  if(!watchCurrent())return withdraw();
 }
 const binding=JSON.stringify([watch.provider,surface,watch.conversation_id,watch.tab_id,watch.linked_at||'']);
 // A watch bound from a /chat page (merged transport) is named by its chat's own name as that page read it
 // (native-chat-name, of the watch's own chat); its session's title only on an alias page (cowork-route-redirect),
 // never on an upgraded chat, whose session title is the site's placeholder (lib/browser_cowork.js).
 const boundPage=surface==='cowork'&&require('./browser_cowork').boundChatUrl(watch.url,watch.conversation_id,watch.chat_conversation_id);
 const expectedSources=surface==='design'?['native-chat-title']:!boundPage?['native-session-title']
  :['native-chat-name',...(own&&snapshot.chat_binding_basis==='cowork-route-redirect'?['native-session-title']:[])];
 const source=own?snapshot.title_source:'';
 const title=own&&(['cowork'].includes(surface)?snapshot.native_title_available===true
   && (!watch.linked_at || Number.isFinite(Date.parse(watch.linked_at)) && Date.parse(snapshot.title_observed_at)>=Date.parse(watch.linked_at)):snapshot.source_available===true)&&expectedSources.includes(source)
  &&(source!=='native-chat-name'||snapshot.title_chat_id===String(watch.chat_conversation_id||'').toLowerCase())
  &&typeof snapshot.title==='string'?snapshot.title.trim().slice(0,500):'';
 const old=task.browser_native_title;
 if(surface==='cowork'&&!watchCurrent())return withdraw();
 if(title){
  const changed=task.live_chat_title!==title||old?.binding!==binding||old?.text!==title;
  if(surface==='cowork'&&!watchCurrent())return withdraw();
  task.live_chat_title=title;task.browser_native_title={binding,text:title,source};return changed;
 }
 if(old?.binding!==binding){
  if(['cowork'].includes(surface) && old && task.live_chat_title===old.text){task.live_chat_title='';delete task.browser_native_title;return true;}
  return false;
 }
 if(task.live_chat_title===old.text)task.live_chat_title='';
 delete task.browser_native_title;return true;
}
module.exports={applyBrowserNativeTitle};
