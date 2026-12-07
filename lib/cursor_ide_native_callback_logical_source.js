'use strict';

const object = value => value && typeof value === 'object' && !Array.isArray(value);

// New native project/voice/inter-agent roles must survive bounded SQL selection.
// This ordinary profile grants none of those roles human or callback authority.
const BOOLEAN_ROLES = Object.freeze(['isProjectSessionMessage','isWorkerTurnNote','hasSentMessage','sentByVoiceCall',
  'sent_by_voice_call','duringVoiceCall','during_voice_call','inheritsVoiceCall','inherits_voice_call',
  'voiceCallsReadUtterances','voice_calls_read_utterances']);
const STRING_ROLES = Object.freeze(['projectSessionMessageSenderId','sentMessageReplyTo','replyTo','reply_to',
  'replyToToolCallId','reply_to_tool_call_id','replyAudience','reply_audience',
  'sentByAgentId','sent_by_agent_id','summarizedToolCallId','summarized_tool_call_id']);
const OBJECT_ROLES = Object.freeze(['sender','voiceCallNotes','voice_call_notes']);
const ATTRIBUTION_ROLES = Object.freeze([...BOOLEAN_ROLES,...STRING_ROLES,...OBJECT_ROLES]);
const proxy = require('node:util').types.isProxy;
function ordinaryCursorAttribution(value) {
  try {
    if (!object(value) || proxy(value) || ![Object.prototype,null].includes(Object.getPrototypeOf(value))) return false;
    const descriptors=Object.getOwnPropertyDescriptors(value);
    const neutral=(key,v)=>v===null || BOOLEAN_ROLES.includes(key) && v===false
      || STRING_ROLES.includes(key) && v==='';
    for(const key of ATTRIBUTION_ROLES) {
      const d=descriptors[key];if(d && (!Object.hasOwn(d,'value') || !neutral(key,d.value)))return false;
    }
    for(const field of ['native_attribution','header_attribution']) {
      const d=descriptors[field];if(!d)continue;
      if(!Object.hasOwn(d,'value') || !object(d.value) || proxy(d.value) || ![Object.prototype,null].includes(Object.getPrototypeOf(d.value)))return false;
      for(const [key,entry] of Object.entries(Object.getOwnPropertyDescriptors(d.value))) {
        if(!ATTRIBUTION_ROLES.includes(key)||!Object.hasOwn(entry,'value')||!object(entry.value)||proxy(entry.value))return false;
        const ds=Object.getOwnPropertyDescriptors(entry.value);
        if(Reflect.ownKeys(ds).length!==2||!ds.type||!ds.value||!Object.hasOwn(ds.type,'value')||!Object.hasOwn(ds.value,'value'))return false;
        const type=ds.type.value,v=ds.value.value;
        if(!(type==='null'&&v===null || BOOLEAN_ROLES.includes(key)&&type==='false'&&v===0
          || STRING_ROLES.includes(key)&&type==='text'&&v===''))return false;
      }
    }
    return true;
  } catch { return false; }
}
function cursorAttributionSql(expression) {
  return `(SELECT json_group_object(a.key,json_object('type',a.type,'value',a.value)) FROM json_each(${expression}) a WHERE a.key IN (${ATTRIBUTION_ROLES.map(k=>"'"+k+"'").join(',')}))`;
}

module.exports = {
  ordinaryCursorAttribution, cursorAttributionSql, ATTRIBUTION_ROLES
};
