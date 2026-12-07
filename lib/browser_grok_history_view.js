'use strict';
// Retained native content is served anew from its live consent/source lease.
// It never enters ring/archive state or creates a lifecycle transition.
function createBrowserGrokHistoryView({store}={}) {
 return {grokRetainedHistory(_taskId,watch){try{return store?.grokHistory?.(watch?.conversation_id,watch?.tab_id,watch)||null;}catch{return null;}}};
}
module.exports={createBrowserGrokHistoryView};
