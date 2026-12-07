/* Same HTTP collector tuple, no DOM/time/prose association. */
(function(root,factory){const api=factory();if(typeof module==='object'&&module.exports)module.exports=api;else root.OrchestraClaudeBodyAssociation=api;})(typeof globalThis==='object'?globalThis:this,()=>{
 const keys=['claude_tool_source_epoch','claude_tool_request_id','claude_tool_request_started_at'];
 const id=v=>typeof v==='string'&&/^[A-Za-z0-9_.:-]{1,200}$/.test(v);
 function normalize(value){
  if(!keys.some(k=>Object.prototype.hasOwnProperty.call(value||{},k)))return {};
  if(value.provider!=='claude'||value.source!=='stream'||!id(value.claude_tool_source_epoch)||!id(value.claude_tool_request_id)
    ||!Number.isFinite(value.claude_tool_request_started_at)||value.claude_tool_request_started_at<=0
    ||typeof value.conversation_id!=='string'||!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value.conversation_id))return null;
  return Object.fromEntries(keys.map(k=>[k,value[k]]));
 }
 return {normalize};
});
