/* Metadata-only Design transport allowlist. Native acquisition is separately guarded. */
(function(root,factory){const api=factory();if(typeof module==='object'&&module.exports)module.exports=api;else root.OrchestraDesignUsageWire=api;})(typeof globalThis==='object'?globalThis:this,()=>{
 'use strict';
 const MAX_AGE_MS=300000,UUID=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i,ID=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
 const SOURCE='design-native-usage-status',LABELS={'Session':300,'Weekly':10080,'Claude Design weekly':10080,'Opus weekly':10080,'Sonnet weekly':10080,'Cowork weekly':10080};
 const time=v=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}T/.test(v)&&Number.isFinite(Date.parse(v));
 function page(value){try{const u=new URL(value);const p=u.pathname.match(/^\/design\/p\/([0-9a-f-]{36})\/?$/i)?.[1];const query=!u.search||(u.searchParams.size===1&&u.searchParams.has('file')&&/^[A-Za-z0-9._/ -]{1,300}$/.test(u.searchParams.get('file')||''));return u.origin==='https://claude.ai'&&!u.username&&!u.password&&query&&!u.hash&&UUID.test(p||'')?{url:u.origin+u.pathname,project_id:p.toLowerCase()}:null}catch(_){return null}}
 function normalize(value,{tab=false,now=Date.now()}={}){
  const p=page(value?.page_url);if(!p||value.provider!=='claude'||value.project_id!==p.project_id||!UUID.test(value.source_epoch||'')
   ||!UUID.test(value.organization_uuid||'')||!UUID.test(value.native_tab_id||'')||typeof value.source_available!=='boolean'||typeof value.metadata_enabled!=='boolean'
   ||!time(value.observed_at)||Date.parse(value.observed_at)>now+2000||now-Date.parse(value.observed_at)>15000
   ||value.host||value.remote_host||value.agent_id||tab&&(!Number.isInteger(value.tab_id)||value.tab_id<=0))return null;
  const out={provider:'claude',project_id:p.project_id,page_url:p.url,source_epoch:value.source_epoch,organization_uuid:value.organization_uuid,native_tab_id:value.native_tab_id,
   source_available:value.source_available&&value.metadata_enabled,metadata_enabled:value.metadata_enabled,observed_at:value.observed_at,...(tab?{tab_id:value.tab_id}:{})};
  if(!out.source_available)return {...out,contexts:[]};
  if(!UUID.test(value.request_epoch||'')||!time(value.source_observed_at)||now-Date.parse(value.source_observed_at)>MAX_AGE_MS||Date.parse(value.source_observed_at)>now+2000)return null;
  out.request_epoch=value.request_epoch;out.source_observed_at=value.source_observed_at;
  if(value.usage!==undefined){
   if(!time(value.usage_observed_at)||now-Date.parse(value.usage_observed_at)>MAX_AGE_MS||Date.parse(value.usage_observed_at)>now+2000
    ||value.usage?.source!==SOURCE||!Array.isArray(value.usage.limits)||!value.usage.limits.length||value.usage.limits.length>6)return null;
   const labels=new Set(),limits=[];
   for(const l of value.usage.limits){if(!l||LABELS[l.label]!==l.window_minutes||labels.has(l.label)||l.source!==SOURCE||typeof l.used_percent!=='number'||!Number.isFinite(l.used_percent)||l.used_percent<0||l.used_percent>100||l.resets_at!==undefined&&!time(l.resets_at))return null;
    labels.add(l.label);const bucket={'Claude Design weekly':'Claude Design','Opus weekly':'Opus','Sonnet weekly':'Sonnet','Cowork weekly':'Cowork'}[l.label];
    limits.push({label:l.label,...(bucket?{name:bucket}:{}),window_minutes:l.window_minutes,used_percent:l.used_percent,source:SOURCE,...(l.resets_at?{resets_at:l.resets_at}:{})});}
   out.usage={source:SOURCE,limits};out.usage_observed_at=value.usage_observed_at;
  }
  if(!Array.isArray(value.contexts)||value.contexts.length>100)return null;
  const seen=new Set();out.contexts=[];
  if(value.contexts.length){if(!time(value.contexts_observed_at)||now-Date.parse(value.contexts_observed_at)>MAX_AGE_MS||Date.parse(value.contexts_observed_at)>now+2000)return null;out.contexts_observed_at=value.contexts_observed_at;}
  for(const c of value.contexts){if(!c||!UUID.test(c.chat_id||'')||seen.has(c.chat_id)||!ID.test(c.native_user_message_id||'')||!ID.test(c.native_assistant_message_id||'')
    ||!Number.isSafeInteger(c.context_used_tokens)||c.context_used_tokens<=0||c.context_source!=='native-last-iteration-input-context-tokens'||!time(c.native_timestamp)||Date.parse(c.native_timestamp)>now+2000)return null;
   seen.add(c.chat_id);out.contexts.push({chat_id:c.chat_id,native_user_message_id:c.native_user_message_id,native_assistant_message_id:c.native_assistant_message_id,context_used_tokens:c.context_used_tokens,native_timestamp:c.native_timestamp,context_source:c.context_source});}
  return JSON.stringify(out).length<=40000?out:null;
 }
 return {normalize,page,MAX_AGE_MS,SOURCE};
});
