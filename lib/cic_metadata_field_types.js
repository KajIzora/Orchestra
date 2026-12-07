'use strict';
// Runtime-safe schema only. Source replay, private evidence and qualification
// tokens must never enter this leaf's dependency closure.
const {isDeepStrictEqual:equal}=require('node:util');
const MARKER='cic-sdk-metadata-subset-v1',PROPERTY='cic_sdk_metadata_field_contract',ACTIVATION_DATE='2026-11-04';
const MODEL_FIELDS=['model','model_source','model_semantics','model_observed_at','metadata_time_basis'];
const SUBSETS=Object.freeze({
 'native-sdk-session-configured-model':{field:'model',source:'native-session-configured-v1',fields:MODEL_FIELDS,fact:'cic_sdk_configured_model_observed'},
 'native-sdk-session-configured-effort':{field:'effort',source:'native-session-configured-v1',fields:['effort','effort_source','model'],fact:'cic_sdk_configured_effort_observed'},
 'native-sdk-current-request-context-used':{field:'context_used',source:'native-current-query-request-usage-v1',path:'usage',fields:['context_used_tokens','input_tokens','output_tokens','cache_creation_input_tokens','cache_read_input_tokens','token_scope','turn_tokens_stated_at','source','stated_at'],fact:'cic_sdk_current_request_context_observed'},
 'native-sdk-query-context-window':{field:'context_window',source:'native-current-query-request-usage-v1',path:'usage',fields:['context_window_tokens','context_window_stated_at','source'],fact:'cic_sdk_query_context_window_observed'},
 'native-sdk-query-assistant-model':{field:'model',source:'native-current-query-assistant-v1',fields:MODEL_FIELDS,fact:'cic_sdk_root_assistant_model_observed'},
});
const plain=x=>x&&typeof x==='object'&&!Array.isArray(x)&&[Object.prototype,null].includes(Object.getPrototypeOf(x));
const fieldsFor=id=>SUBSETS[id]?.fields||null;
const rule=id=>Object.fromEntries(['cic_sdk_metadata_source_available','cic_sdk_target_identity_current',SUBSETS[id]?.fact].filter(Boolean).map(k=>[k,{type:'boolean',equals:true}]));
function futureGrading(id){return {activation_date:ACTIVATION_DATE,phase:'any',max_age_ms:30000,conditions:rule(id),required_native_fields:[...SUBSETS[id].fields]};}
function subsetDefinitions(){return Object.fromEntries(Object.entries(SUBSETS).map(([id,s])=>[id,{field_id:s.field,disposition:'verified-served',mode:'event-updates',cic_sdk_metadata_binding:MARKER,native_fields:[...s.fields],future_grading:futureGrading(id)}]));}
function catalogProblems(row,field,subsetId,isSubset=true){
 const spec=SUBSETS[subsetId],future=row?.future_grading;
 return !spec||!isSubset||spec.field!==field||row.cic_sdk_metadata_binding!==MARKER||row.disposition!=='verified-served'||row.mode!=='event-updates'
  ||!equal(row.native_fields,spec.fields)||!equal(future,futureGrading(subsetId))||row.condition_transition!==undefined
  ?['invalid CIC SDK metadata subset contract']:[];
}
function valueValid(v,id,safe=false){
 const fields=fieldsFor(id);if(!fields||!plain(v)||Object.keys(v).sort().join()!==[...fields].sort().join())return false;
 if(safe)return fields.every(k=>plain(v[k])&&Object.keys(v[k]).join()==='sha256'&&/^[a-f0-9]{64}$/.test(v[k].sha256));
 const spec=SUBSETS[id];
 if(spec.path==='usage'){const numeric=k=>typeof v[k]==='number'&&Number.isSafeInteger(v[k])&&v[k]>=0;return v.source===spec.source&&fields.every(k=>['context_used_tokens','context_window_tokens','input_tokens','output_tokens','cache_creation_input_tokens','cache_read_input_tokens'].includes(k)?numeric(k):typeof v[k]==='string'&&v[k].length>0)&&(spec.field==='context_window'?v.context_window_tokens>0:v.token_scope==='latest-request'&&v.context_used_tokens===v.input_tokens+v.cache_creation_input_tokens+v.cache_read_input_tokens);}
 return fields.every(k=>typeof v[k]==='string'&&v[k].length>0)
  &&(spec.field==='effort'?v.effort_source===spec.source&&['low','medium','high','max'].includes(v.effort):v.model_source===spec.source)
  &&/^claude-[a-z0-9]+(?:-[a-z0-9]+){1,15}$/.test(v.model);
}
module.exports={MARKER,PROPERTY,ACTIVATION_DATE,SUBSETS,fieldsFor,rule,futureGrading,subsetDefinitions,catalogProblems,valueValid};
