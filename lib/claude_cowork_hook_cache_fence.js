'use strict';

// An inert, opt-in implementation candidate. No IO and no production wiring.
// cache_epoch_sha256 must fingerprint stable physical cache identity (e.g. root
// device/inode), not the reader's changing whole-receipt source_epoch digest.
// Supplied receipt clocks/digests are caller provenance, not an IO attestation.
// A retained terminal can describe only the exact latest OBSERVED hook prompt;
// this cannot establish that an unseen/unflushed newer native turn does not exist.
const {createHash}=require('node:crypto');
const {types}=require('node:util');
const {validateHubTree}=require('./claude_hub_disk_cache');
const UUID=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i,HASH=/^[a-f0-9]{64}$/,ID=/^[A-Za-z0-9_.:-]{1,200}$/;
const SCOPE='latest_observed_hook_prompt';
const sha=x=>createHash('sha256').update(x).digest('hex');
const fail=why=>{throw Error(why);};
const plain=x=>x&&typeof x==='object'&&!Array.isArray(x)&&!types.isProxy(x)&&[Object.prototype,null].includes(Object.getPrototypeOf(x));
function exact(x,keys){return plain(x)&&Reflect.ownKeys(x).length===keys.length&&keys.every(k=>{const d=Object.getOwnPropertyDescriptor(x,k);return d&&Object.hasOwn(d,'value')&&d.enumerable;});}
const positive=n=>Number.isSafeInteger(n)&&n>0;
const sequence=n=>typeof n==='string'&&/^[1-9][0-9]{0,19}$/.test(n);
function inert(value){let count=0,bytes=0;function visit(x,depth){if(++count>100000||depth>40||types.isProxy(x))fail('native_metadata_bound');if(x===undefined||x===null||typeof x==='boolean'||typeof x==='number'&&Number.isFinite(x))return x;if(typeof x==='string'){bytes+=Buffer.byteLength(x);if(bytes>2*1024*1024)fail('native_metadata_bound');return x;}if(!Array.isArray(x)&&!plain(x))fail('native_inert_data_required');const ds=Object.getOwnPropertyDescriptors(x);if(Reflect.ownKeys(x).some(k=>typeof k!=='string')||Object.values(ds).some(d=>!Object.hasOwn(d,'value')))fail('native_inert_data_required');if(Array.isArray(x)){if(x.length>10000||Object.keys(ds).some(k=>k!=='length'&&!/^(0|[1-9][0-9]*)$/.test(k)))fail('native_metadata_bound');return Array.from({length:x.length},(_,i)=>visit(ds[i]?.value,depth+1));}return Object.fromEntries(Object.entries(ds).map(([k,d])=>[k,visit(d.value,depth+1)]));}return visit(value,0);}
function validateObservation(o){if(!exact(o,['read_started_at_ms','read_completed_at_ms','native_entry_sequence','native_value_sha256','cache_epoch_sha256'])||!positive(o.read_started_at_ms)||!positive(o.read_completed_at_ms)||o.read_completed_at_ms<o.read_started_at_ms||!sequence(o.native_entry_sequence)||!HASH.test(o.native_value_sha256)||!HASH.test(o.cache_epoch_sha256))fail('native_read_observation_invalid');}
function textFingerprint(m){const block=m.content[0],keys=['type','text',...(block&&Object.hasOwn(block,'stopped')?['stopped']:[]),...(block&&Object.hasOwn(block,'citations')?['citations']:[])];if(m.content.length!==1||!exact(block,keys)||block.type!=='text'||!block.text||Object.hasOwn(block,'stopped')&&typeof block.stopped!=='boolean'||Object.hasOwn(block,'citations')&&block.citations!==undefined) return null;for(const k of ['attachments','files','files_v2','sync_sources'])if(Object.hasOwn(m,k)&&(!Array.isArray(m[k])||m[k].length))return null;return sha(m.content[0].text);}
function projectClaudeCoworkHookCacheRecord({record,conversation_id,cache_owner_sha256,observation}){
  const r=inert(record),o=inert(observation);validateObservation(o);
  if(!UUID.test(conversation_id)||!HASH.test(cache_owner_sha256))fail('native_binding_invalid');
  const graph=validateHubTree(r,conversation_id,o.read_completed_at_ms),owner=sha(JSON.stringify([r.accountUuid,r.orgUuid]));if(owner!==cache_owner_sha256)fail('native_owner_changed');
  const roots=new Map(),tools=new Map(),messages=[],humans=[];
  for(const m of graph.tree.messages){const root=m.sender==='human'?m.uuid:roots.get(m.parent_message_uuid);roots.set(m.uuid,root);if(m.sender==='human')humans.push({message_id:m.uuid,prompt_sha256:textFingerprint(m)});
    const calls=[],results=[];for(const b of m.content){if(b.type==='tool_use'){const call={tool_use_id:b.id,tool_name:b.name,input_sha256:sha(JSON.stringify(canonical(b.input)))};tools.set(b.id,{...call,root_id:root,message_id:m.uuid});calls.push(call);}if(b.type==='tool_result'){if(Object.hasOwn(b,'cancelled')&&typeof b.cancelled!=='boolean')fail('native_cancel_flag_invalid');results.push({tool_use_id:b.tool_use_id,tool_name:tools.get(b.tool_use_id).tool_name,cancelled:b.cancelled===true,is_error:b.is_error});}}
    messages.push({message_id:m.uuid,parent_message_id:m.parent_message_uuid,root_id:root,sender:m.sender,stop_reason:m.stop_reason==='user_canceled'?'user_canceled':m.stop_reason==='end_turn'?'end_turn':'other',calls,results});}
  return {conversation_id,cache_owner_sha256:owner,latest_human_id:graph.latestHuman.uuid,humans,messages,record_projection_sha256:sha(JSON.stringify({humans,messages})),observation:o};
}
function canonical(x){if(Array.isArray(x))return x.map(canonical);if(plain(x))return Object.fromEntries(Object.keys(x).sort().map(k=>[k,canonical(x[k])]));return x;}
function createClaudeCoworkHookCacheFence(binding,{maxReadMs=2000,maxBaselineAgeMs=75000}={}){
  if(!positive(maxReadMs)||maxReadMs>60000||!positive(maxBaselineAgeMs)||maxBaselineAgeMs>300000)fail('cache_fence_options_invalid');
  if(!exact(binding,['conversation_id','cache_owner_sha256','session_id'])||!UUID.test(binding.conversation_id)||!UUID.test(binding.session_id)||!HASH.test(binding.cache_owner_sha256))fail('cache_fence_binding_invalid');
  const b={...binding};let current=null,baseline=null,lastRead=null,retired=false,emitted=false;
  const result=(reason,extra={})=>({state_candidate:'unknown',reason,scope:SCOPE,currentness_claim:false,...(current?{session_id:b.session_id,prompt_id:current.prompt_id,source_epoch:current.source_epoch,prompt_sequence:current.sequence}:{}),...extra});
  function invalidate(reason='source_lost'){if(!['source_lost','binding_changed','observer_restarted'].includes(reason))fail('cache_fence_invalidation_invalid');baseline=null;lastRead=null;retired=true;return result(reason);}
  function identityConflict(reason){baseline=null;lastRead=null;retired=true;return result(reason);}
  function submit(input){if(!exact(input,['session_id','prompt_id','prompt_sha256','source_epoch','at_ms','sequence'])||input.session_id!==b.session_id||!UUID.test(input.prompt_id)||!HASH.test(input.prompt_sha256)||!HASH.test(input.source_epoch)||!positive(input.at_ms)||!sequence(input.sequence))return invalidate('binding_changed');
    if(current&&input.at_ms<current.at_ms)return invalidate('observer_restarted');
    if(current&&BigInt(input.sequence)<=BigInt(current.sequence))return result('submit_not_newer');
    if(current&&input.prompt_id===current.prompt_id){if(input.prompt_sha256!==current.prompt_sha256||input.source_epoch!==current.source_epoch){baseline=null;lastRead=null;retired=true;return result('prompt_identity_conflict');}return result('duplicate_prompt');}
    current={...input};baseline=null;lastRead=null;retired=false;emitted=false;return result('fresh_baseline_required');}
  function read(input,asBaseline){if(!current||retired)return result(retired?'source_lost':'prompt_not_observed');let p;
    try{if(!exact(input,['record','observation']))fail('native_read_input_invalid');const suppliedObservation=inert(input.observation);validateObservation(suppliedObservation);if(suppliedObservation.read_started_at_ms<current.at_ms)fail('read_predates_observed_submit');p=projectClaudeCoworkHookCacheRecord({...input,conversation_id:b.conversation_id,cache_owner_sha256:b.cache_owner_sha256});const o=p.observation;
      if(o.read_completed_at_ms-o.read_started_at_ms>maxReadMs)fail('native_read_observation_too_slow');
      if(o.read_started_at_ms<current.at_ms)fail('read_predates_observed_submit');
      if(lastRead&&(o.read_started_at_ms<lastRead.read_completed_at_ms||o.cache_epoch_sha256!==lastRead.cache_epoch_sha256||BigInt(o.native_entry_sequence)<BigInt(lastRead.native_entry_sequence)))fail('native_read_epoch_or_sequence_regressed');
      if(lastRead&&o.native_entry_sequence===lastRead.native_entry_sequence&&(o.native_value_sha256!==lastRead.native_value_sha256||p.record_projection_sha256!==lastRead.record_projection_sha256))fail('native_entry_sequence_conflict');
    }catch(e){baseline=null;lastRead=null;retired=true;return result(/^[a-z_]+$/.test(e.message)?e.message:'native_record_invalid');}
    const o=p.observation;lastRead={...o,record_projection_sha256:p.record_projection_sha256};
    if(asBaseline&&emitted)return result('cancellation_already_consumed');
    if(asBaseline){baseline={projection:p,submit_sequence:current.sequence,consumed:false};return result('baseline_captured',{baseline_read_at_ms:o.read_completed_at_ms,baseline_projection_sha256:p.record_projection_sha256});}
    if(!baseline||baseline.submit_sequence!==current.sequence)return result('fresh_baseline_required');
    if(o.read_completed_at_ms-baseline.projection.observation.read_completed_at_ms>maxBaselineAgeMs){baseline=null;retired=true;return result('baseline_observation_window_expired');}
    for(const old of baseline.projection.messages){const now=p.messages.find(m=>m.message_id===old.message_id);if(now&&(now.sender!==old.sender||now.parent_message_id!==old.parent_message_id||now.root_id!==old.root_id))return identityConflict('native_message_identity_changed');for(const call of old.calls){const next=p.messages.flatMap(m=>m.calls).find(c=>c.tool_use_id===call.tool_use_id);if(next&&(next.tool_name!==call.tool_name||next.input_sha256!==call.input_sha256))return identityConflict('native_invocation_changed');}}
    for(const old of baseline.projection.humans){const now=p.humans.find(h=>h.message_id===old.message_id);if(now&&now.prompt_sha256!==old.prompt_sha256)return identityConflict('native_message_identity_changed');}
    const matched=p.humans.filter(h=>h.prompt_sha256===current.prompt_sha256);
    if(matched.length!==1)return result(matched.length?'native_prompt_ambiguous':'native_prompt_not_joined');
    const human=matched[0];if(human.message_id!==p.latest_human_id){baseline=null;retired=true;return result('native_cache_different_latest_human');}
    const turn=p.messages.filter(m=>m.root_id===human.message_id),tail=turn.at(-1);if(!tail||tail.sender!=='assistant'||tail.stop_reason!=='user_canceled')return result('own_root_cancellation_not_retained');
    const cancelled=turn.flatMap(m=>m.results.filter(r=>r.cancelled).map(r=>({message:m,result:r})));if(cancelled.length!==1)return result('own_cancelled_tool_ambiguous_or_missing');
    const terminal=cancelled[0];if(terminal.message.message_id!==tail.message_id)return result('cancelled_tool_not_in_root_terminal');
    const call=turn.flatMap(m=>m.calls.map(c=>({...c,message_id:m.message_id}))).find(c=>c.tool_use_id===terminal.result.tool_use_id);if(!call||!ID.test(call.tool_name))return result('own_cancelled_tool_not_joined');
    const projection={human_id:human.message_id,assistant_id:tail.message_id,tool_use_id:call.tool_use_id,tool_name:call.tool_name,input_sha256:call.input_sha256,stop_reason:'user_canceled',tool_cancelled:true};
    const old=baseline.projection.messages.find(m=>m.message_id===tail.message_id),oldCall=baseline.projection.messages.flatMap(m=>m.calls).find(c=>c.tool_use_id===call.tool_use_id),oldResult=old?.results.find(r=>r.tool_use_id===call.tool_use_id);
    if(oldCall&&oldCall.input_sha256!==call.input_sha256)return identityConflict('native_invocation_changed');
    if(old?.stop_reason==='user_canceled'&&oldResult?.cancelled===true)return result('cancellation_already_in_baseline');
    if(BigInt(o.native_entry_sequence)<=BigInt(baseline.projection.observation.native_entry_sequence))return result('no_new_native_entry');
    if(emitted||baseline.consumed)return result('cancellation_already_consumed');baseline.consumed=true;emitted=true;
    return {state_candidate:'cancelled',reason:'new_exact_own_retained_cancellation',scope:SCOPE,currentness_claim:false,session_id:b.session_id,prompt_id:current.prompt_id,source_epoch:current.source_epoch,prompt_sequence:current.sequence,...projection,terminal_projection_sha256:sha(JSON.stringify(projection)),baseline_projection_sha256:baseline.projection.record_projection_sha256,native_value_sha256:o.native_value_sha256,native_entry_sequence:o.native_entry_sequence,observed_at_ms:o.read_completed_at_ms};}
  return {submit,baseline:input=>read(input,true),observe:input=>read(input,false),invalidate};
}
module.exports={SCOPE,projectClaudeCoworkHookCacheRecord,createClaudeCoworkHookCacheFence};
