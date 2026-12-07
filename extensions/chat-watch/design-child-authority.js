/* Recheck captured Design request authority without restamping its epochs. */
(function(root,factory){const api=factory(typeof module==='object'&&module.exports?require('./design-child-wire'):root.OrchestraDesignChildWire);if(typeof module==='object'&&module.exports)module.exports=api;else root.OrchestraDesignChildAuthority=api;})(typeof globalThis==='object'?globalThis:this,wire=>{
  'use strict';
  const EPOCH=/^[A-Za-z0-9_-]{8,100}:(0|[1-9]\d{0,15})$/;
  const KEYS=['project_id','chat_id','conversation_id','query_id','task_id','parent_tool_id','instance_id','viewport_key','source_epoch','request_id','request_started_at','body_source_epoch','metadata_source_epoch','fork_turn_id'];
  function owner(value){return {...Object.fromEntries(KEYS.filter(key=>Object.hasOwn(value||{},key)).map(key=>[key,value[key]])),source_available:value?.source_available===true};}
  function tuple(value){return JSON.stringify(KEYS.map(key=>value?.[key]??null));}
  function gate(value,current,{tab=false,now=Date.now()}={}){
    const p=wire?.normalize(value,{tab,now}),page=wire?.page(current?.page_url);
    if(!p||!page||page.project_id!==p.project_id||p.source_available && current?.request_owner?.source_available!==true||tuple(current?.request_owner)!==tuple(p)
      ||typeof current.body_consent!=='boolean'||typeof current.metadata_consent!=='boolean'
      ||!EPOCH.test(current.body_source_epoch||'')||!EPOCH.test(current.metadata_source_epoch||''))return null;
    // A past captured request can lose each permission independently. Neither
    // permission nor a newer epoch can authorize an older captured value.
    const body=p.source_available&&p.stream_optin&&current.body_consent&&p.body_source_epoch===current.body_source_epoch;
    const metadata=p.source_available&&p.metadata_enabled&&current.metadata_consent&&p.metadata_source_epoch===current.metadata_source_epoch;
    return wire.normalize({...p,stream_optin:!!body,metadata_enabled:!!metadata},{tab,now});
  }
  return{tuple,owner,gate};
});
