'use strict';
const wire=require('../extensions/chat-watch/design-usage-wire'),{parseDesignIdentity}=require('./browser_design');
function createBrowserDesignUsageStore({now=Date.now,snapshotFor=()=>null}={}){
 const tabs=new Map(),retired=new Map();
 function ingest(raw){const body=wire.normalize(raw,{tab:true,now:now()});if(!body)return {ok:false,error:'Invalid exact Design native metadata'};
  if(retired.get(body.tab_id)?.has(body.source_epoch))return {ok:false,error:'Retired Design metadata source'};
  const old=tabs.get(body.tab_id);
  if(old&&Date.parse(body.observed_at)<Date.parse(old.observed_at))return {ok:true};
  if(old&&old.source_epoch!==body.source_epoch){const r=retired.get(body.tab_id)||new Set();r.add(old.source_epoch);while(r.size>32)r.delete(r.values().next().value);retired.set(body.tab_id,r);}
  if(old&&old.source_epoch===body.source_epoch&&(old.project_id!==body.project_id||old.organization_uuid!==body.organization_uuid||old.native_tab_id!==body.native_tab_id))return {ok:false,error:'Design native metadata owner changed without source epoch'};
  if(old&&body.source_epoch===old.source_epoch&&body.observed_at===old.observed_at&&body.source_available&&JSON.stringify(body)!==JSON.stringify(old))return {ok:false,error:'Conflicting same-clock Design metadata'};
  if(!body.metadata_enabled){const r=retired.get(body.tab_id)||new Set();r.add(body.source_epoch);while(r.size>32)r.delete(r.values().next().value);retired.set(body.tab_id,r);}
  tabs.delete(body.tab_id);tabs.set(body.tab_id,body);while(tabs.size>200)tabs.delete(tabs.keys().next().value);return {ok:true};
 }
 function records(cid,tabId){const id=parseDesignIdentity(cid),body=tabs.get(tabId),clock=now();if(!id||!body?.source_available||!body.metadata_enabled||body.project_id!==id.project_id||clock-Date.parse(body.source_observed_at)>wire.MAX_AGE_MS)return [];
  const snapshot=snapshotFor(cid,tabId);if(!snapshot?.source_available||snapshot.project_id!==id.project_id||snapshot.chat_id!==id.chat_id)return [];
  const context=body.contexts.find(c=>c.chat_id===id.chat_id&&c.native_user_message_id===snapshot.native_query_id&&c.native_assistant_message_id===snapshot.native_metadata_assistant_id);
  const row={kind:'design_native_metadata',source:wire.SOURCE};
  if(context&&clock-Date.parse(body.contexts_observed_at)<=wire.MAX_AGE_MS){row.context_used_tokens=context.context_used_tokens;row.context_stated_at=context.native_timestamp;row.context_source=context.context_source;}
  if(body.usage&&clock-Date.parse(body.usage_observed_at)<=wire.MAX_AGE_MS){row.account_limits=body.usage.limits;row.account_observed_at=body.usage_observed_at;}
  return row.context_used_tokens||row.account_limits?.length?[row]:[];
 }
 function removeTab(tab){const old=tabs.get(tab);if(old){const r=retired.get(tab)||new Set();r.add(old.source_epoch);retired.set(tab,r);}tabs.delete(tab);}
 return {ingest,records,removeTab,pruneMissingTabs(ids){const keep=new Set(ids.map(Number));for(const tab of tabs.keys())if(!keep.has(tab))removeTab(tab);},_tabs:tabs};
}
module.exports={createBrowserDesignUsageStore};
