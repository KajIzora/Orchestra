'use strict';
// Internal buildApp composition only; no route, setter, enrollment or HTTP oracle.
const C=require('./browser_cowork_quota_capture_contract');
const {captureBrowserCoworkQuota}=require('./browser_cowork_quota_capture');
function createBrowserCoworkQuotaCaptureRoot({storage,browserChatStore,getMetadataEnabled,getTurnId,now=Date.now,apiBase,fetchImpl=fetch,token=''}={}){
 if(typeof storage?.getState!=='function'||typeof browserChatStore?.coworkQueryLimitsCaptureFacts!=='function'||typeof browserChatStore?.coworkQueryLimitsCaptureFactsCurrent!=='function'||typeof getMetadataEnabled!=='function'||typeof getTurnId!=='function')throw Error('actual root capture capabilities required');
 let closed=false;
 function select(id){const state=storage.getState();if(!Array.isArray(state?.projects))return null;let f=null;for(const project of state.projects){if(!Array.isArray(project?.tasks))return null;for(const task of project.tasks)if(task?.id===id){if(f)return null;const watch=task.watch_tracking||task.paused_watch_tracking||task.completed_watch_tracking;f={state,projects:state.projects,project,taskRegistry:project.tasks,task,watch};}}return f;}
 function frame(id,inspect){if(closed||typeof inspect!=='function'||inspect()!==true)return null;
  // All source callbacks complete first. Final clock/feature callbacks precede
  // actual Array-backed Task/watch selection, then only passive fields remain.
  const at=now(),metadata_enabled=getMetadataEnabled(),turn_id=getTurnId(id),f=select(id);if(!f)return null;
  return {...f,at,metadata_enabled,turn_id};
 }
 function readIndependentSourceFacts(id,expected){try{const frozen=C.copy(expected);if(closed)return null;const f=select(id);if(!f)return null;const row={task_id:id,session_key:f.watch?.conversation_id};return browserChatStore.coworkQueryLimitsCaptureFacts(f.task,f.watch,row,frozen,frame);}catch{return null;}}
 function currentIndependentSourceFacts(receipt){return !closed&&browserChatStore.coworkQueryLimitsCaptureFactsCurrent(receipt,frame)===true;}
 return Object.freeze({readIndependentSourceFacts,currentIndependentSourceFacts,capture:(input)=>captureBrowserCoworkQuota(input,{apiBase,fetchImpl,now,token,readIndependentSourceFacts,currentIndependentSourceFacts}),close(){closed=true;}});
}
module.exports={createBrowserCoworkQuotaCaptureRoot};
