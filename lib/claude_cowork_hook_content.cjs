'use strict';
// Shared receiver/server content contract. Metadata delivery always precedes bodies.
const {createHash}=require('node:crypto');
const CONTRACT='cowork-hook-owned-content-v1',MAX_BODY_BYTES=96000;
const hash=x=>createHash('sha256').update(x).digest('hex');
const plain=x=>x&&typeof x==='object'&&!Array.isArray(x)&&Object.getPrototypeOf(x)===Object.prototype;
const limits=Object.freeze({prompt_text:16000,tool_input_json:32000,tool_response_json:32000,last_assistant_message:16000,display_delta:16000,model:200,transcript_path:2048});
function literal(x){return typeof x!=='string'||!x.trim()||/^\$\{[^}]+\}$/.test(x.trim())||['undefined','null'].includes(x.trim());}
function projectContent(raw={},hook={}){
 if(hook.event==='MessageDisplay')return require('./claude_cowork_hook_metadata_v2.cjs').validCompletedMessage(hook.display_message)
   &&hook.display_message.delta_sha256&&!literal(raw.display_delta)&&Buffer.byteLength(raw.display_delta)<=limits.display_delta
   ?{display_delta:raw.display_delta}:null;
 const out={};
 for(const [key,max]of Object.entries(limits)){
  if(literal(raw[key])||Buffer.byteLength(raw[key])>max)continue;
  if(key==='display_delta')continue;
  if(key==='prompt_text'&&hook.event!=='UserPromptSubmit')continue;
  if(key==='tool_input_json'&&!['PreToolUse','PostToolUse','PostToolUseFailure','PermissionRequest'].includes(hook.event))continue;
  if(key==='tool_response_json'&&hook.event!=='PostToolUse')continue;
  if(key==='last_assistant_message'&&!['PreToolUse','PostToolUse','Stop'].includes(hook.event))continue;
  if(key==='model'&&!/^[A-Za-z0-9][A-Za-z0-9_.:/+-]{0,199}$/.test(raw[key]))continue;
  if(key.endsWith('_json')){try{const parsed=JSON.parse(raw[key]);if(!plain(parsed)&&!Array.isArray(parsed)&&!(key==='tool_response_json'&&typeof parsed==='string'))continue;}catch{continue;}}
  out[key]=raw[key];
 }
 const bytes=Buffer.from(JSON.stringify(out));
 return Object.keys(out).length&&bytes.length<=MAX_BODY_BYTES?out:null;
}
function contentManifest(body){if(!body)return null;const bytes=Buffer.from(JSON.stringify(body));return{contract:CONTRACT,sha256:hash(bytes),bytes:bytes.length};}
function validManifest(x){return plain(x)&&Object.keys(x).sort().join(',')==='bytes,contract,sha256'&&x.contract===CONTRACT&&/^[a-f0-9]{64}$/.test(x.sha256)&&Number.isSafeInteger(x.bytes)&&x.bytes>2&&x.bytes<=MAX_BODY_BYTES;}
function validateContent(body,hook,manifest){
 if(!plain(body)||!validManifest(manifest))return null;
 const selected=projectContent(body,hook);if(!selected||JSON.stringify(selected)!==JSON.stringify(body)||JSON.stringify(contentManifest(selected))!==JSON.stringify(manifest))return null;
 if(selected.prompt_text&&hash(selected.prompt_text)!==hook.prompt_sha256)return null;
 if(selected.tool_input_json&&require('./claude_cowork_hook_metadata_v2.cjs').canonicalInputSha256(selected.tool_input_json)!==hook.input_sha256)return null;
 if(selected.display_delta&&(hash(selected.display_delta)!==hook.display_message?.delta_sha256
   ||Buffer.byteLength(selected.display_delta)!==hook.display_message?.delta_bytes))return null;
 return selected;
}
// Raw transport admission is independent of the smaller selected-body budget.
// A long optional native result must not invalidate its metadata hook call.
function inputProperties(){return Object.fromEntries(Object.keys(limits).filter(k=>!['prompt_text','tool_input_json'].includes(k)).map(k=>[k,{type:'string',maxLength:require('./claude_cowork_hook_metadata_v2.cjs').MAX_RPC_BYTES}]));}
function hookInputs(event){if(event==='MessageDisplay')return{display_delta:'${delta}'};const out={model:'${model}',transcript_path:'${transcript_path}'};if(['PreToolUse','PostToolUse','Stop'].includes(event))out.last_assistant_message='${last_assistant_message}';if(event==='PostToolUse')out.tool_response_json='${tool_response}';return out;}
module.exports={CONTRACT,MAX_BODY_BYTES,limits,literal,projectContent,contentManifest,validManifest,validateContent,inputProperties,hookInputs};
