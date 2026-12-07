 'use strict';
// A numeric report is data. It never grants native execution, prompt body or source authority.
const {types}=require('node:util'),crypto=require('node:crypto');
const CORE=require('./claude_native_session_usage');
// These historical names identify the unchanged numeric report grammar. The
// consumed native_input.profile carries the exact measured CLI source version.
const CLI_CONTRACT='claude-local-cli310-native-usage-v1',CLI_PROFILE=CORE.CLI_PROFILE;
const CONTRACT='claude-local-sdk310-native-usage-v1',ROLE='claude-local-sdk310-native-usage-source-v1';
// SSH tracking was cut (2026-11-18). The historical SSH source role stays named only so
// that a recording or trace claiming it is refused (lib/claude_local_native_usage_privacy.js).
const SSH_ROLE='claude-ssh-cli316-native-usage-source-v1';
// The compared MessageDisplay/Stop protocol keeps the same terminal echo join.
const isCliTerminalEchoProfile=CORE.isCliProfile;
const H=x=>crypto.createHash('sha256').update(x).digest('hex');
const fail=x=>{throw Error('ClaudeLocalNativeUsage: '+x);};
function plain(v){return v&&typeof v==='object'&&!types.isProxy(v)&&[Object.prototype,null].includes(Object.getPrototypeOf(v))&&Reflect.ownKeys(v).every(k=>typeof k==='string'&&Object.hasOwn(Object.getOwnPropertyDescriptor(v,k),'value'));}
function jsonData(v){if(v===null||typeof v==='string'||typeof v==='boolean'||typeof v==='number'&&Number.isFinite(v))return;if(Array.isArray(v)&&!types.isProxy(v)&&Reflect.ownKeys(v).every(k=>k==='length'||/^\d+$/.test(k)&&Object.hasOwn(Object.getOwnPropertyDescriptor(v,k),'value'))){for(const x of v)jsonData(x);return;}if(!plain(v))fail('inert JSON required');for(const v1 of Object.values(v))jsonData(v1);}
function closed(v,ks){if(!plain(v)||Reflect.ownKeys(v).length!==ks.length||ks.some(k=>!Object.hasOwn(v,k)))fail('closed shape');return v;}
const KEYS=['version','source','selection','task_id','task_created_at','linked_at','watch_binding_sha256','session_id','query_uuid','native_prompt_id','observed_at_ms','source_sha256','source_window','latest_request','cached_session_cost','current_execution_claimed'];
function numeric(input){const tokens=CORE.aggregateQueryRequestUsage(input),cost=CORE.projectCachedSessionCost(input);if(tokens.status==='refused')fail(tokens.reason);const r=tokens.requests.at(-1);return{...(input.profile===CORE.CLI_RECORD_PROFILE?{native_version:tokens.native_version,native_version_status:tokens.native_version_status}:{}),...(CORE.isCliProfile(input.profile)?{latest_query:{status:tokens.status,basis:'unique-native-requests-in-own-human-query',request_count:tokens.request_count,first_request_stated_at:tokens.requests[0].stated_at,terminal_request_stated_at:tokens.requests.at(-1).stated_at,...tokens.totals}}:{}),latest_request:{status:tokens.status,message_id:r.message_id,native_stated_at:r.stated_at,...Object.fromEntries(['input_tokens','output_tokens','cache_creation_input_tokens','cache_read_input_tokens'].map(k=>[k,r.native_usage[k]]))},cached_session_cost:cost.status==='refused'?{status:'unavailable',reason:cost.reason}:{status:cost.status,value_usd:cost.value_usd,unit:'USD',native_stated_at:null,basis:'unstated',execution_account_verified:false,billing_account_verified:false,has_unknown_model_cost:cost.native_fields.hasUnknownModelCost,session_epoch_start_time:cost.native_fields.startTime,partial_reasons:cost.partial_reasons,interval_or_latest_query_cost_claimed:false}};}
function validate(v){jsonData(v);const cli=v.source===CLI_CONTRACT;closed(v,[...KEYS,...(Object.hasOwn(v,'native_version')?['native_version','native_version_status']:[]),...(cli?['latest_query']:[])]);if(Object.hasOwn(v,'native_version')&&(!(v.native_version===null||typeof v.native_version==='string'&&CORE.nativeBuild(v.native_version))||!['observed','missing-native-build','malformed-native-build'].includes(v.native_version_status)))fail('native build metadata');if(v.version!==1||![CONTRACT,CLI_CONTRACT].includes(v.source)||!['retained-native-source-single-human','retained-native-source-latest-human'].includes(v.selection)||v.current_execution_claimed!==false)fail('report scope');for(const k of ['task_id','task_created_at','linked_at','session_id','query_uuid','native_prompt_id'])if(typeof v[k]!=='string'||!v[k]||v[k].length>512)fail('identity');for(const k of ['task_created_at','linked_at'])if(!Number.isFinite(Date.parse(v[k]))||new Date(Date.parse(v[k])).toISOString()!==v[k])fail('owner clock');if(!/^[a-f0-9]{64}$/.test(v.watch_binding_sha256))fail('watch binding');if(!Number.isSafeInteger(v.observed_at_ms)||v.observed_at_ms<0||!/^[a-f0-9]{64}$/.test(v.source_sha256))fail('source clock/hash');closed(v.source_window,['start_offset','end_offset','full_file_prefix','capped','complete_lines']);const w=v.source_window;if(w.start_offset!==0||!Number.isSafeInteger(w.end_offset)||w.end_offset<1||w.end_offset>4*1024*1024||w.full_file_prefix!==true||w.capped!==false||w.complete_lines!==true)fail('prefix');const l=v.latest_request;closed(l,['status','message_id','native_stated_at','input_tokens','output_tokens','cache_creation_input_tokens','cache_read_input_tokens']);if(l.status!=='terminal-observed'||typeof l.message_id!=='string'||!Number.isFinite(Date.parse(l.native_stated_at))||!['input_tokens','output_tokens','cache_creation_input_tokens','cache_read_input_tokens'].every(k=>Number.isSafeInteger(l[k])&&l[k]>=0))fail('latest native request');if(cli){const q=v.latest_query;closed(q,['status','basis','request_count','first_request_stated_at','terminal_request_stated_at','input_tokens','output_tokens','cache_creation_input_tokens','cache_read_input_tokens']);if(q.status!=='terminal-observed'||q.basis!=='unique-native-requests-in-own-human-query'||!Number.isSafeInteger(q.request_count)||q.request_count<1||q.request_count>512||!['first_request_stated_at','terminal_request_stated_at'].every(k=>typeof q[k]==='string'&&Number.isFinite(Date.parse(q[k]))&&new Date(Date.parse(q[k])).toISOString()===q[k])||Date.parse(q.first_request_stated_at)>Date.parse(q.terminal_request_stated_at)||q.terminal_request_stated_at!==l.native_stated_at||!['input_tokens','output_tokens','cache_creation_input_tokens','cache_read_input_tokens'].every(k=>Number.isSafeInteger(q[k])&&q[k]>=l[k]))fail('complete own query aggregate');}const c=v.cached_session_cost;if(c.status==='unavailable'){closed(c,['status','reason']);if(c.reason!=='cost-missing')fail('cost unavailable');}else{closed(c,['status','value_usd','unit','native_stated_at','basis','execution_account_verified','billing_account_verified','has_unknown_model_cost','session_epoch_start_time','partial_reasons','interval_or_latest_query_cost_claimed']);if(!['cached','partial'].includes(c.status)||typeof c.value_usd!=='number'||!Number.isFinite(c.value_usd)||c.value_usd<0||c.value_usd>Number.MAX_SAFE_INTEGER||c.unit!=='USD'||c.native_stated_at!==null||c.basis!=='unstated'||c.execution_account_verified!==false||c.billing_account_verified!==false||c.interval_or_latest_query_cost_claimed!==false||typeof c.has_unknown_model_cost!=='boolean'||!Number.isSafeInteger(c.session_epoch_start_time)||!Array.isArray(c.partial_reasons)||c.partial_reasons.some(x=>!['native-unknown-model-cost','cost-precedes-selected-query'].includes(x)))fail('cached scope');}return v;}
function build(input,owner,observed){const rows=input.jsonl.trimEnd().split('\n').map(JSON.parse),q=rows.find(r=>r.uuid===input.query_uuid),humans=rows.filter(r=>r.type==='user'&&(r.origin?.kind==='human'||r.turnOrigin==='human')),n=numeric(input);if(CORE.isCliProfile(input.profile)&&rows.some(r=>r.type==='user'&&CORE.isCliExitContent(r.message?.content)&&(!Number.isSafeInteger(observed)||Date.parse(r.timestamp)>observed)))fail('local exit after observation');if(!humans.length||humans.at(-1).uuid!==input.query_uuid)fail('retained-selection-query');if(Object.hasOwn(owner,'host'))fail('remote numeric owner');const selection=humans.length===1?'retained-native-source-single-human':'retained-native-source-latest-human';return validate({version:1,source:CORE.isCliProfile(input.profile)?CLI_CONTRACT:CONTRACT,selection,task_id:owner.task_id,task_created_at:owner.task_created_at,linked_at:owner.linked_at,watch_binding_sha256:owner.watch_binding_sha256,session_id:input.session_id,query_uuid:input.query_uuid,native_prompt_id:q.promptId,observed_at_ms:observed,source_sha256:H(input.jsonl),source_window:{start_offset:0,end_offset:Buffer.byteLength(input.jsonl),full_file_prefix:true,capped:false,complete_lines:true},...n,current_execution_claimed:false});}
function equalNumbers(a,b){return JSON.stringify([a.latest_query,a.latest_request.status,a.latest_request.native_stated_at,...['input_tokens','output_tokens','cache_creation_input_tokens','cache_read_input_tokens'].map(k=>a.latest_request[k]),a.cached_session_cost])===JSON.stringify([b.latest_query,b.latest_request.status,b.latest_request.native_stated_at,...['input_tokens','output_tokens','cache_creation_input_tokens','cache_read_input_tokens'].map(k=>b.latest_request[k]),b.cached_session_cost]);}
// Inspect only known serialized ownership/route aliases at the row and lifecycle
// levels. This data predicate cannot authorize a source read or native execution.
function localRoute(row,expected){
 if(!plain(row)||!plain(row.lifecycle)||!plain(expected))return false;
 const empty=v=>v===null||v===undefined||v==='';
 const equals=(v,w)=>empty(v)||typeof v==='string'&&v===w;
 const groups=[
  [['source','source_kind','execution_source','execution_mode','execution_route','watch_execution_mode'],v=>equals(v,'local')],
  [['host','remote_host','remoteHost','source_host','execution_host','origin_host','hostname','ssh_target'],v=>empty(v)||v==='local'||v==='localhost'],
  [['session_key','session_id','sessionId','conversation_id','conversationId','thread_id','threadId'],v=>equals(v,expected.session_id)],
  [['transcript_path','transcriptPath'],v=>equals(v,expected.transcript_path)],
  [['cwd','workspace_path','workspacePath'],v=>equals(v,expected.cwd)],
  [['provider','provider_kind'],v=>equals(v,'claude')],
  [['surface'],v=>equals(v,expected.surface||'plugin')],
 ];
 for(const value of [row,row.lifecycle])for(const[keys,accept]of groups)for(const key of keys){
  const descriptor=Object.getOwnPropertyDescriptor(value,key);
  if(descriptor&&!accept(descriptor.value))return false;
 }
 return true;
}

// A replayable observation only: these scalars never authorize a read or prove
// current execution. The live source separately holds original ring references.
const RING='claude-retained-primary-stop-v1';
const data=(v,k)=>Object.getOwnPropertyDescriptor(v,k)?.value;
function ringRows(value){
 if(!Array.isArray(value)||types.isProxy(value)||value.length>1202||Reflect.ownKeys(value).some(k=>k!=='length'&&(!/^\d+$/.test(k)||!Object.hasOwn(Object.getOwnPropertyDescriptor(value,k),'value'))))fail('retained ring rows');
 const rows=[];for(let i=0;i<value.length;i++){const d=Object.getOwnPropertyDescriptor(value,String(i));if(!d||!plain(d.value))fail('retained ring row');rows.push(d.value);}return rows;
}
function primary(row){return ['agent_id','agentId','subagent_id','parent_agent_id','parent_tool_use_id'].every(k=>data(row,k)==null||data(row,k)==='')&&data(row,'isSidechain')!==true;}
function validateRetainedRing(v){
 closed(v,['source','turn_id','native_prompt_id','prompt_seq','prompt_t_ms','stop_seq','stop_t_ms','head_seq']);
 if(v.source!==RING||!Number.isSafeInteger(v.turn_id)||v.turn_id<1||typeof v.native_prompt_id!=='string'||!(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(v.native_prompt_id)||/^id_[a-f0-9]{12}$/.test(v.native_prompt_id))||!Number.isSafeInteger(v.prompt_seq)||v.prompt_seq<1||!Number.isSafeInteger(v.stop_seq)||v.stop_seq<=v.prompt_seq||!Number.isSafeInteger(v.prompt_t_ms)||v.prompt_t_ms<0||!Number.isSafeInteger(v.stop_t_ms)||v.stop_t_ms<v.prompt_t_ms||!Number.isSafeInteger(v.head_seq)||v.head_seq<v.stop_seq)fail('retained ring proof');return v;
}
function retainedRing(turn,events,prompt,scope){
 const rows=ringRows(events===undefined?[]:events);
 if(turn===0&&prompt==null&&rows.length===0)return null;
 if(!Number.isSafeInteger(turn)||turn<1||!plain(scope)||typeof scope.cwd!=='string')fail('retained ring turn');
 const prompts=rows.filter(e=>data(e,'kind')==='prompt'&&primary(e));
 if(prompt===undefined){if(prompts.length!==1)fail('retained ring prompt count');prompt=prompts[0];}
 if(!plain(prompt)||data(prompt,'kind')!=='prompt'||!primary(prompt)||data(prompt,'prompt_origin')!=='human'||data(prompt,'manual')===true||data(prompt,'source')==='manual'||data(prompt,'generated_source_revoked')===true||typeof data(prompt,'native_prompt_id')!=='string'||!Number.isSafeInteger(data(prompt,'seq'))||data(prompt,'seq')<1||!Number.isSafeInteger(data(prompt,'t'))||data(prompt,'t')<0||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(data(prompt,'native_prompt_id')||'')||prompts.some(p=>data(p,'seq')!==data(prompt,'seq')||data(p,'native_prompt_id')!==data(prompt,'native_prompt_id')||data(p,'prompt_origin')!=='human'||data(p,'t')!==data(prompt,'t')))fail('retained ring human');
 let previous=0,stop=null;
 for(const e of rows){const seq=data(e,'seq'),t=data(e,'t');if(!Number.isSafeInteger(seq)||seq<=previous||!Number.isSafeInteger(t)||t<0||data(e,'turn_id')!==undefined&&data(e,'turn_id')!==turn)fail('retained ring ordering');previous=seq;if(data(e,'kind')==='stop'&&primary(e)&&seq>data(prompt,'seq')){if(data(e,'manual')===true||data(e,'source')==='manual'||data(e,'generated_source_revoked')===true)fail('retained ring stop');stop=e;}}
 if(!stop)fail('retained ring stop required');
 for(const e of rows)if(data(e,'seq')>data(stop,'seq')){
  // CLI317 question01: native Stop can precede the final MessageDisplay
  // fragment. The normalizer retains its completed note; the existing stock
  // formatter hides this exact terminal duplicate (withoutRedundantTerminalNote),
  // including when already-qualified primary metadata follows it.
  // It adds no request, human epoch or lifecycle authority.
  if(scope.terminal_echo_profile===CORE.CLI317_PROFILE&&e===rows.findLast(row=>data(row,'kind')==='note')&&data(e,'kind')==='note'&&primary(e)
    &&Object.keys(e).every(k=>['seq','t','turn_id','kind','text'].includes(k))
    &&typeof data(stop,'text')==='string'&&data(stop,'text').length>0
    &&data(e,'text')===data(stop,'text')&&data(e,'t')>=data(stop,'t'))continue;
  if(data(e,'kind')!=='meta'||!primary(e)||Object.keys(e).some(k=>!['seq','t','turn_id','kind','model','effort','cwd','remote_host'].includes(k))||['model','effort'].some(k=>data(e,k)!==undefined&&(typeof data(e,k)!=='string'||!data(e,k)||data(e,k).length>512))||data(e,'cwd')!==undefined&&data(e,'cwd')!==scope.cwd||data(e,'remote_host')!=null&&data(e,'remote_host')!==''&&data(e,'remote_host')!==scope.host)fail('retained ring activity after stop');
 }
 return validateRetainedRing({source:RING,turn_id:turn,native_prompt_id:data(prompt,'native_prompt_id'),prompt_seq:data(prompt,'seq'),prompt_t_ms:data(prompt,'t'),stop_seq:data(stop,'seq'),stop_t_ms:data(stop,'t'),head_seq:previous});
}


// Deltas may omit unchanged anchors. Their explicit consumed lease still names
// the full native terminal query and exact served turn/head; every present event
// must agree. This does not reconstruct a client cache or grant read authority.
function retainedRingRow(row,proof,scope){
 if(!plain(row))fail('retained ring served row');const events=ringRows(data(row,'events')===undefined?[]:data(row,'events'));
 if(proof===null)return data(row,'turn_id')===0&&events.length===0&&(data(row,'head_seq')===undefined||data(row,'head_seq')===0);
 validateRetainedRing(proof);const head=data(row,'head_seq')===undefined?data(events.at(-1)||{},'seq'):data(row,'head_seq');
 if(data(row,'turn_id')!==proof.turn_id||head!==proof.head_seq||!plain(scope)||typeof scope.cwd!=='string')fail('retained ring served identity');
 let previous=0;
 for(const e of events){const seq=data(e,'seq'),t=data(e,'t'),kind=data(e,'kind');if(!Number.isSafeInteger(seq)||seq<=previous||seq>head||!Number.isSafeInteger(t)||t<0||data(e,'turn_id')!==undefined&&data(e,'turn_id')!==proof.turn_id)fail('retained ring served order');previous=seq;
  if(seq===proof.prompt_seq||kind==='prompt'&&primary(e)){if(seq!==proof.prompt_seq||kind!=='prompt'||!primary(e)||data(e,'native_prompt_id')!==proof.native_prompt_id||data(e,'prompt_origin')!=='human'||t!==proof.prompt_t_ms||data(e,'manual')===true||data(e,'source')==='manual'||data(e,'generated_source_revoked')===true)fail('retained ring served prompt');}
  if(seq===proof.stop_seq){if(kind!=='stop'||!primary(e)||t!==proof.stop_t_ms||data(e,'manual')===true||data(e,'source')==='manual'||data(e,'generated_source_revoked')===true)fail('retained ring served stop');}
  if(seq>proof.stop_seq&&(kind!=='meta'||!primary(e)||Object.keys(e).some(k=>!['seq','t','turn_id','kind','model','effort','cwd','remote_host'].includes(k))||['model','effort'].some(k=>data(e,k)!==undefined&&(typeof data(e,k)!=='string'||!data(e,k)||data(e,k).length>512))||data(e,'cwd')!==undefined&&data(e,'cwd')!==scope.cwd||data(e,'remote_host')!=null&&data(e,'remote_host')!==''&&data(e,'remote_host')!==scope.host))fail('retained ring served activity');
 }
 return true;
}

// Optional recording grades for metadata already stated by the consumed terminal
// request. This does not reinterpret the served lifecycle or grant live authority.
const RETAINED_FIELDS = Object.freeze(['model','effort','context_used']);
function retainedMetadata(input, report) {
 jsonData(input);validate(report);
 const n=numeric(input);if(!equalNumbers(n,report))fail('retained field request');
 const rows=input.jsonl.trimEnd().split('\n').map(JSON.parse),matches=rows.filter(r=>r.type==='assistant'&&r.isSidechain!==true&&r.message?.id===n.latest_request.message_id&&r.message.stop_reason==='end_turn');
 if(matches.length!==1)fail('retained field terminal request');
 const row=matches[0],stats=require('./live_feed_stats/claude').claudeTranscriptStatsFromRecords([row])||{},model=stats.model||'',effort=stats.effort||'';
 return {model,effort,context_used:n.latest_request.input_tokens+n.latest_request.cache_creation_input_tokens+n.latest_request.cache_read_input_tokens};
}
function validateRetainedFields(fields) {
 jsonData(fields);if(!Array.isArray(fields)||!fields.length||fields.length>RETAINED_FIELDS.length||new Set(fields).size!==fields.length||fields.some(k=>!RETAINED_FIELDS.includes(k)))fail('retained field selection');return fields;
}
module.exports={RETAINED_FIELDS,retainedMetadata,validateRetainedFields,isCliTerminalEchoProfile,CONTRACT,CLI_CONTRACT,SSH_ROLE,CLI_PROFILE,CLI_RECORD_PROFILE:CORE.CLI_RECORD_PROFILE,CLI317_PROFILE:CORE.CLI317_PROFILE,isCliProfile:CORE.isCliProfile,cliProfileForVersion:CORE.cliProfileForVersion,ROLE,H,plain,jsonData,closed,fail,numeric,validate,build,equalNumbers,localRoute,ringRows,retainedRing,validateRetainedRing,retainedRingRow};
