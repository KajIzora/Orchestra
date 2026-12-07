'use strict';
// First-party language-server GetUserStatus({}): native per-model remainingFraction/resetTime and
// the userTier AI-credit balance. Account quotas are not conversation context. Credit balances never
// become percentages, money or task cost. Each frontend reads only its own language server:
//   agy-app    Antigravity.app 'language_server --standalone' (trajectory source CASCADE_CLIENT)
//   agy-ide    Antigravity IDE main-process 'language_server_macos_arm --app_data_dir antigravity-ide
//              --subclient_type ide' (no --enable_lsp; trajectory source CASCADE_CLIENT)
//   agy-plugin Cursor extension hub '~/.gemini/bin/agy --hub --app_data_dir=antigravity' (source VSCODE)
const crypto=require('node:crypto'),https=require('node:https'),{execFile}=require('node:child_process');
const APP_LS='/Applications/Antigravity.app/Contents/Resources/bin/language_server';
const ROUTE='/exa.language_server_pb.LanguageServerService/GetUserStatus';
const TRAJECTORY_ROUTE='/exa.language_server_pb.LanguageServerService/GetCascadeTrajectory';
const STEPS_ROUTE='/exa.language_server_pb.LanguageServerService/GetCascadeTrajectorySteps';
const GENERATORS_ROUTE='/exa.language_server_pb.LanguageServerService/GetCascadeTrajectoryGeneratorMetadata';
const MAX_BYTES=2*1024*1024,MAX_AGE_MS=75000,MAX_MODELS=128,MAX_PAGES=32,MAX_PAGED_BYTES=8*1024*1024;
const SHA=/^[a-f0-9]{64}$/,ID=/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;
// The bundle path may contain spaces but never an argv flag; discovery separately binds the parent
// Electron executable and the bundle identifier.
const IDE_LS=/^\/(?:(?!\s--)[^\0\n])*\/Antigravity IDE\.app\/Contents\/Resources\/app\/extensions\/antigravity\/bin\/language_server_macos_arm /;
const PLUGIN_HUB=home=>home+'/.gemini/bin/agy ';
// Native trajectory creator per frontend (decoded CortexTrajectorySource; agentapi 19 stays refused).
const FRONTEND_SOURCE=Object.freeze({'agy-app':'CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT',
 'agy-ide':'CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT','agy-plugin':'CORTEX_TRAJECTORY_SOURCE_VSCODE'});
const frontendOf=v=>v===undefined?'agy-app':Object.hasOwn(FRONTEND_SOURCE,v)?v:null;
const arg=(command,name)=>{const all=[...command.matchAll(new RegExp('(?:^|\\s)--'+name+'[= ]([^\\s]+)','g'))];return all.length===1?all[0][1]:null;};
/** Exact first-party language-server argv for one frontend; the path alone never decides. */
function languageServerCommandMatches(frontend,command,home=require('node:os').homedir()){
 if(typeof command!=='string')return false;
 if(frontend==='agy-app')return command.startsWith(APP_LS+' ')&&command.includes('--standalone');
 if(frontend==='agy-ide')return IDE_LS.test(command)&&arg(command,'app_data_dir')==='antigravity-ide'
  &&arg(command,'subclient_type')==='ide'&&!/(?:^|\s)--(?:enable_lsp|standalone|hub)(?:[\s=]|$)/.test(command);
 if(frontend==='agy-plugin')return command.startsWith(PLUGIN_HUB(home))&&/(?:^|\s)--hub(?:\s|$)/.test(command)
  &&arg(command,'app_data_dir')==='antigravity'&&!/(?:^|\s)--(?:standalone|enable_lsp)(?:[\s=]|$)/.test(command);
 return false;
}
function languageServerCsrf(frontend,command){
 const token=frontend==='agy-app'?command.match(/--csrf_token\s+([^\s]+)/)?.[1]:arg(command,'csrf_token');
 return typeof token==='string'&&/^[A-Za-z0-9_-]{16,200}$/.test(token)?token:null;
}
// The decoded Credits enum names only GOOGLE_ONE_AI; native CLI/hub surfaces label it "AI Credits".
const CREDIT_TYPES=Object.freeze({GOOGLE_ONE_AI:'Available AI credits'});
const CREDIT_FIELD='userStatus.userTier.availableCredits.creditAmount';
function int64(v){
 const n=typeof v==='string'&&/^(?:0|[1-9]\d{0,15})$/.test(v)?Number(v):v;
 return Number.isSafeInteger(n)&&n>=0?n:null;
}
/** userTier.availableCredits → explicit native balances. proto3 JSON omits zero, so an omitted
 * creditAmount is unknown rather than zero; an explicit 0 is served as a legitimate zero. */
function projectCredits(user){
 const tier=user?.userTier;
 if(tier==null||!own(tier,'availableCredits'))return[];
 if(typeof tier!=='object'||!Array.isArray(tier.availableCredits)||tier.availableCredits.length>16)return null;
 const out=[],seen=new Set();
 for(const row of tier.availableCredits){
  const type=row?.creditType;
  if(!row||typeof row!=='object'||typeof type!=='string'||!/^[A-Z][A-Z0-9_]{0,63}$/.test(type)||seen.has(type))return null;
  seen.add(type);if(!Object.hasOwn(CREDIT_TYPES,type)||!own(row,'creditAmount'))continue;
  const balance=int64(row.creditAmount),minimum=own(row,'minimumCreditAmountForUsage')?int64(row.minimumCreditAmountForUsage):undefined;
  if(balance==null||minimum===null)return null;
  out.push({credit_type:type,balance,...(minimum===undefined?{}:{minimum_for_usage:minimum})});
 }
 return out;
}
const hash=v=>crypto.createHash('sha256').update(v).digest('hex');
const own=(v,k)=>Object.prototype.hasOwnProperty.call(v||{},k);
function accountBinding(user){
 const email=user?.email;
 return typeof email==='string'&&email.length<=320&&/^[^\s@]+@[^\s@]+$/.test(email)?hash(JSON.stringify({email:email.trim().toLowerCase()})):null;
}
function projectUserStatusResponse(response){
 const user=response?.userStatus,account=accountBinding(user),raw=user?.cascadeModelConfigData?.clientModelConfigs;
 if(!account||!Array.isArray(raw)||raw.length>MAX_MODELS)return null;
 const models=[],seen=new Set();
 for(const row of raw){
  const id=row?.modelId,alias=row?.modelOrAlias?.model,label=row?.label;
  if(typeof id!=='string'||!ID.test(id)||seen.has(id)||typeof alias!=='string'||!ID.test(alias)
    ||typeof label!=='string'||!label.trim()||label.length>120)return null;
  seen.add(id);const quota=row.quotaInfo;
  // Preserve absence, including omitted proto-default zero, rather than inventing 0%.
  if(!quota||!own(quota,'remainingFraction')||typeof quota.remainingFraction!=='number'||!Number.isFinite(quota.remainingFraction)
    ||quota.remainingFraction<0||quota.remainingFraction>1||typeof quota.resetTime!=='string'
    ||!/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d\d:\d\d)$/.test(quota.resetTime)||!Number.isFinite(Date.parse(quota.resetTime)))continue;
  models.push({model_id:id,model_alias:alias,label:label.trim(),remaining_fraction:quota.remainingFraction,resets_at:quota.resetTime});
 }
 // Malformed credits withhold credits only; they never invalidate the separately validated quota.
 const credits=projectCredits(user);
 return{account_binding_sha256:account,models,...(credits?.length?{credits}:{})};
}
/** Pure snapshot→one exact native model quota. expected account must come from an independent binding. */
function projectAgyNativeAccountLimits(snapshot,expected,nowMs=Date.now()){
 if(!snapshot||!expected||!SHA.test(expected.account_binding_sha256||'')||snapshot.account_binding_sha256!==expected.account_binding_sha256
  ||!SHA.test(expected.native_source_binding_sha256||'')||snapshot.source_binding_sha256!==expected.native_source_binding_sha256
  ||!['local'].includes(expected.source)||snapshot.source!==expected.source
  ||!!(expected.host||expected.remote_host||snapshot.host||snapshot.remote_host)
  ||!Number.isFinite(nowMs)||!Number.isFinite(snapshot.acquired_at_ms)||snapshot.acquired_at_ms>nowMs+2000||nowMs-snapshot.acquired_at_ms>MAX_AGE_MS
  ||!Array.isArray(snapshot.models)||snapshot.models.length>MAX_MODELS||!SHA.test(snapshot.source_binding_sha256||''))return null;
 const id=expected.native_model_id,alias=expected.native_model_alias;
 if(!(ID.test(id||'')||ID.test(alias||''))||id!==undefined&&!ID.test(id)||alias!==undefined&&!ID.test(alias))return null;
 const matches=snapshot.models.filter(row=>(!id||row?.model_id===id)&&(!alias||row?.model_alias===alias));
 if(matches.length!==1)return null;const row=matches[0];
 if(!ID.test(row.model_id||'')||!ID.test(row.model_alias||'')||typeof row.label!=='string'||!row.label.trim()||row.label.length>120
  ||typeof row.remaining_fraction!=='number'||!Number.isFinite(row.remaining_fraction)||row.remaining_fraction<0||row.remaining_fraction>1
  ||typeof row.resets_at!=='string'||!Number.isFinite(Date.parse(row.resets_at)))return null;
 return{limits:[{label:row.label,used_percent:Number(((1-row.remaining_fraction)*100).toFixed(8)),resets_at:row.resets_at,source:'agy-native-user-status'}],
  model_id:row.model_id,model_alias:row.model_alias,scope:'native-account-model-quota',acquired_at_ms:snapshot.acquired_at_ms};
}
const USER_INPUT='CORTEX_STEP_TYPE_USER_INPUT',SYSTEM_MESSAGE='CORTEX_STEP_TYPE_SYSTEM_MESSAGE';
// Every reason projectAgyNativeAppIdentity refuses, in check order (the four from 'query-model-id-unstated' on come
// from one walk, wakeUpModelId). The recording-only diagnostic's identity_refusal (readAgyNativeUserStatus) is the
// first check a trajectory fails; there is no catch-all.
const IDENTITY_REFUSALS=Object.freeze(['request-invalid','trajectory-missing','trajectory-binding','trajectory-source',
 'no-steps','partial-steps','no-generators','partial-generators','too-large','no-user-input','query-step-invalid',
 'query-mismatch','query-step-foreign','query-generator-unbound','no-own-generator','query-generator-tie',
 'query-model-alias','query-model-id-unstated','wakeup-unbound','wakeup-model-mismatch','wakeup-model-id-unstated',
 'query-model-id-invalid','model-mismatch']);
/** A generator's own model enum: every value it states agrees (the planner's requested model, and its plan model
 * when asked, exist only while it keeps planner_config; the chat model and its model_enum metadata always). */
function generatorModelAlias(g,withPlanModel=false){
 const planner=g?.plannerConfig;
 const stated=[planner?.requestedModel?.model,withPlanModel?planner?.planModel:undefined,g?.chatModel?.model,
  g?.chatModel?.customMetadata?.model_enum].filter(x=>x!==undefined);
 return stated.length&&stated.every(x=>ID.test(x||'')&&x===stated[0])?stated[0]:null;
}
/** The language server keeps planner_config, the only statement of the model id, on a trajectory's newest
 * generator alone: every older gen_metadata row is rewritten without it. A SYSTEM_MESSAGE wake-up (a background
 * task's completion notice, a scheduled check-in, a sub-agent's message) can open a new native execution in the
 * same conversation without a USER_INPUT; the newest generator is then the wake-up's, and the query's own newest
 * generator states its model only as the model enum (W62: live mech/ide-c1-happy-path-02 refused every read after
 * its first wake-up). The query's model id is then read from that newest generator, only when the rest of the turn
 * is this conversation's own continuation on the query's model:
 *   - after the query's own steps, each further execution opens with this conversation's own SYSTEM_MESSAGE, was
 *     never seen before (no earlier turn's, no interleaved and no resumed execution) and runs contiguously;
 *   - every one of its steps states this cascade and trajectory at its exact position (provenance required);
 *   - every generator of those executions names only its own execution's steps of this turn, and no other
 *     execution's generator names a step of this turn;
 *   - every model those steps and generators state, planner plan and requested models included, is the query
 *     generator's own model enum (never mix models).
 * The newest generator must be one of them and state the model id. {id} or {refusal}. */
function wakeUpModelId(t,userIndex,query,alias){
 const tail=sameTurnWakeUps(t,userIndex,query,alias);
 if(tail.refusal)return tail;
 if(!tail.wakeUps.size)return{refusal:'query-model-id-unstated'};
 const newest=t.generatorMetadata[t.generatorMetadata.length-1],id=newest?.plannerConfig?.modelName;
 return tail.wakeUps.has(newest?.executionId)&&ID.test(id||'')?{id}:{refusal:'wakeup-model-id-unstated'};
}
/** The rest of the turn after the user's query as the conversation's own continuation on the query's model (the
 * rules above): {wakeUps} (the SYSTEM_MESSAGE-opened executions, an empty Set when none follows) or {refusal}. Shared
 * with the agy-app native TODO admission (lib/agy_native_todo.js, W79). */
function sameTurnWakeUps(t,userIndex,query,alias){
 const steps=t.steps,gens=t.generatorMetadata,seen=new Set(),wakeUps=new Set();
 const own=(step,i,execution)=>{const info=step?.metadata?.sourceTrajectoryStepInfo;
  return step?.metadata?.executionId===execution&&info?.cascadeId===t.cascadeId&&info?.trajectoryId===t.trajectoryId
   &&(info.stepIndex??0)===i;};
 for(let i=0;i<=userIndex;i++)seen.add(steps[i]?.metadata?.executionId);
 let current=query;
 for(let i=userIndex+1;i<steps.length;i++){
  const step=steps[i],execution=step?.metadata?.executionId;
  if(execution!==current){
   if(!ID.test(execution||'')||seen.has(execution)||wakeUps.has(execution)||step?.type!==SYSTEM_MESSAGE)return{refusal:'wakeup-unbound'};
   wakeUps.add(execution);current=execution;
  }
  if(execution===query)continue;
  if(!own(step,i,execution))return{refusal:'wakeup-unbound'};
  const stated=step.metadata.generatorModel;if(stated!==undefined&&stated!==alias)return{refusal:'wakeup-model-mismatch'};
 }
 if(!wakeUps.size)return{wakeUps};
 for(const g of gens){
  const execution=g?.executionId,indices=g?.stepIndices;
  if(execution===query)continue;
  if(!wakeUps.has(execution)){
   if(Array.isArray(indices)&&indices.some(i=>!Number.isInteger(i)||i>userIndex))return{refusal:'wakeup-unbound'};
   continue;
  }
  if(!Array.isArray(indices)||!indices.length||indices.some(i=>!Number.isInteger(i)||i<=userIndex||i>=steps.length
   ||!own(steps[i],i,execution)))return{refusal:'wakeup-unbound'};
  if(generatorModelAlias(g,true)!==alias)return{refusal:'wakeup-model-mismatch'};
 }
 return{wakeUps};
}
/** First-party complete app trajectory→exact last native query/model, or the first check it fails (an
 * IDENTITY_REFUSALS enum). No display-name join. The query's own newest generator states the model; its model
 * id comes from that generator's planner_config, or after a same-turn wake-up from wakeUpModelId. */
function bindAgyNativeAppIdentity(response,expected){
 const refuse=refusal=>({identity:null,refusal});
 const t=response?.trajectory,steps=t?.steps,gens=t?.generatorMetadata;
 const frontend=expected&&frontendOf(expected.frontend);
 if(!expected||!frontend||expected.frontend!==frontend||expected.source!=='local'||expected.host||expected.remote_host
  ||!ID.test(expected.session_id||''))return refuse('request-invalid');
 if(!t||typeof t!=='object')return refuse('trajectory-missing');
 if(t.cascadeId!==expected.session_id||!ID.test(t.trajectoryId||''))return refuse('trajectory-binding');
 if(t.source!==FRONTEND_SOURCE[frontend]||t.trajectoryType!=='CORTEX_TRAJECTORY_TYPE_CASCADE')return refuse('trajectory-source');
 if(!Array.isArray(steps)||!steps.length)return refuse('no-steps');
 if(response.numTotalSteps!==steps.length)return refuse('partial-steps');
 if(!Array.isArray(gens)||!gens.length)return refuse('no-generators');
 if(response.numTotalGeneratorMetadata!==gens.length)return refuse('partial-generators');
 if(steps.length>512||gens.length>512)return refuse('too-large');
 let userIndex=-1;
 for(let i=0;i<steps.length;i++)if(steps[i]?.type===USER_INPUT)userIndex=i;
 if(userIndex<0)return refuse('no-user-input');
 const user=steps[userIndex],query=user?.metadata?.executionId,at=user?.metadata?.createdAt;
 if(!ID.test(query||'')||typeof at!=='string'||!Number.isFinite(Date.parse(at)))return refuse('query-step-invalid');
 if(expected.native_query_id&&query!==expected.native_query_id)return refuse('query-mismatch');
 const ownStep=step=>{const info=step?.metadata?.sourceTrajectoryStepInfo;
  return step?.metadata?.executionId===query&&(!info?.cascadeId||info.cascadeId===t.cascadeId)
   &&(!info?.trajectoryId||info.trajectoryId===t.trajectoryId);};
 if(!ownStep(user))return refuse('query-step-foreign');
 const candidates=[];
 for(const g of gens){
  if(g?.executionId!==query)continue;const indices=g.stepIndices;
  if(!Array.isArray(indices)||!indices.length||indices.some(i=>!Number.isInteger(i)||i<=userIndex||i>=steps.length||!ownStep(steps[i])))return refuse('query-generator-unbound');
  candidates.push({g,index:Math.max(...indices)});
 }
 if(!candidates.length)return refuse('no-own-generator');candidates.sort((a,b)=>b.index-a.index);
 if(candidates.length>1&&candidates[0].index===candidates[1].index)return refuse('query-generator-tie');
 const g=candidates[0].g,alias=generatorModelAlias(g);
 if(!alias)return refuse('query-model-alias');
 let id=g.plannerConfig?.modelName;
 if(id===undefined){const supplied=wakeUpModelId(t,userIndex,query,alias);if(supplied.refusal)return refuse(supplied.refusal);id=supplied.id;}
 if(!ID.test(id||''))return refuse('query-model-id-invalid');
 if(expected.native_model_id&&id!==expected.native_model_id||expected.native_model_alias&&alias!==expected.native_model_alias)return refuse('model-mismatch');
 return{identity:{session_id:t.cascadeId,native_trajectory_id:t.trajectoryId,native_query_id:query,native_query_at:at,
  native_model_id:id,native_model_alias:alias,frontend,source:'local'},refusal:null};
}
/** First-party complete app trajectory→exact last native query/model. No display-name join. */
function projectAgyNativeAppIdentity(response,expected){return bindAgyNativeAppIdentity(response,expected).identity;}
/** Diagnostic only: the first exact-identity check a refused trajectory fails (null when it binds). */
function agyNativeAppIdentityRefusal(response,expected){return bindAgyNativeAppIdentity(response,expected).refusal;}
/** Same-LS identity guard: the exact conversation/query on this frontend's own language server. */
function signInIdentity(snapshot,appSnapshot,expected,nowMs){
 const identity=appSnapshot?.app_identity,frontend=expected&&frontendOf(expected.frontend);
 if(expected?.quota_scope!=='current-local-native-sign-in'||!frontend||expected.frontend!==frontend||expected.source!=='local'
  ||frontendOf(appSnapshot?.frontend)!==frontend||frontendOf(snapshot?.frontend)!==frontend
  ||expected.host||expected.remote_host||!ID.test(expected.native_query_id||'')||!identity||identity.frontend!==frontend
  ||identity.source!=='local'||identity.session_id!==expected.session_id||identity.native_query_id!==expected.native_query_id
  ||appSnapshot.source!=='local'||appSnapshot.host||appSnapshot.remote_host
  ||appSnapshot.source_binding_sha256!==snapshot?.source_binding_sha256||appSnapshot.native_pid!==snapshot.native_pid||appSnapshot.native_port!==snapshot.native_port
  ||!Number.isInteger(snapshot.native_pid)||snapshot.native_pid<1||!Number.isInteger(snapshot.native_port)||snapshot.native_port<1
  ||!Number.isFinite(appSnapshot.acquired_at_ms)||nowMs-appSnapshot.acquired_at_ms>MAX_AGE_MS||appSnapshot.acquired_at_ms>nowMs+2000
  ||expected.native_model_id&&identity.native_model_id!==expected.native_model_id||expected.native_model_alias&&identity.native_model_alias!==expected.native_model_alias)return null;
 return identity;
}
/** Explicit current local sign-in scope. This does not assert the session's execution/billing account. */
function projectAgyNativeAppSignInLimits(snapshot,appSnapshot,expected,nowMs=Date.now()){
 const identity=signInIdentity(snapshot,appSnapshot,expected,nowMs);if(!identity)return null;
 const limits=projectAgyNativeAccountLimits(snapshot,{...expected,native_model_id:identity.native_model_id,native_model_alias:identity.native_model_alias},nowMs);
 return limits?{...limits,...identity,scope:'current-local-native-sign-in',execution_account_verified:false}:null;
}
/** Native AI-credit balance of the same frontend's current local sign-in, as served financial metadata.
 * Balance only: the native source states no allowance, consumption or billing period, so none is served. */
function projectAgyNativeSignInCredits(snapshot,appSnapshot,expected,nowMs=Date.now()){
 const identity=signInIdentity(snapshot,appSnapshot,expected,nowMs);
 if(!identity||!SHA.test(expected.account_binding_sha256||'')||snapshot.account_binding_sha256!==expected.account_binding_sha256
  ||!SHA.test(snapshot.source_binding_sha256||'')||snapshot.source_binding_sha256!==expected.native_source_binding_sha256
  ||!Number.isFinite(snapshot.acquired_at_ms)||snapshot.acquired_at_ms>nowMs+2000||nowMs-snapshot.acquired_at_ms>MAX_AGE_MS
  ||!Array.isArray(snapshot.credits)||!snapshot.credits.length||snapshot.credits.length>16)return null;
 const amounts=[],seen=new Set();
 for(const row of snapshot.credits){
  const label=Object.hasOwn(CREDIT_TYPES,row?.credit_type)?CREDIT_TYPES[row.credit_type]:null,balance=int64(row?.balance);
  const minimum=row&&own(row,'minimum_for_usage')?int64(row.minimum_for_usage):undefined;
  if(!label||seen.has(row.credit_type)||balance==null||minimum===null)return null;seen.add(row.credit_type);
  amounts.push({kind:'balance',native_kind:'ai-credits',credit_type:row.credit_type,label,native_field:CREDIT_FIELD,
   value:balance,unit:'credits',...(minimum===undefined?{}:{minimum_for_usage:minimum})});
 }
 const at=snapshot.acquired_at_ms;
 return{version:1,source:'agy-native-user-status',frontend:identity.frontend,quota_scope:'current-local-native-sign-in',
  execution_account_verified:false,observed_at:new Date(at).toISOString(),expires_at:new Date(at+MAX_AGE_MS).toISOString(),
  account_id_sha256:snapshot.account_binding_sha256,
  generation_sha256:hash(JSON.stringify([identity.frontend,snapshot.source_binding_sha256,snapshot.account_binding_sha256,at,amounts])),amounts};
}

const runFile=(file,args,options,run)=>new Promise(resolve=>{try{run(file,args,options,(err,out)=>resolve(err?null:String(out||'')));}catch(_){resolve(null);}});
function nativeRequest({port,csrf_token,timeoutMs,route=ROUTE,body={}}){
 if(![ROUTE,TRAJECTORY_ROUTE,STEPS_ROUTE,GENERATORS_ROUTE].includes(route))return Promise.resolve(null);
 return new Promise(resolve=>{
  let settled=false,timer;const finish=v=>{if(!settled){settled=true;clearTimeout(timer);resolve(v);}};
  const req=https.request({hostname:'127.0.0.1',port,path:route,method:'POST',rejectUnauthorized:false,
   headers:{'Content-Type':'application/json','Connect-Protocol-Version':'1','x-codeium-csrf-token':csrf_token}},res=>{
   if(res.statusCode!==200){res.destroy();finish(null);return;}let total=0,chunks=[];
   res.on('data',b=>{total+=b.length;if(total>MAX_BYTES){req.destroy();finish(null);}else chunks.push(b);});
   res.on('end',()=>{try{finish(JSON.parse(Buffer.concat(chunks).toString('utf8')));}catch(_){finish(null);}});res.on('error',()=>finish(null));
  });timer=setTimeout(()=>{req.destroy();finish(null);},timeoutMs);req.setTimeout(timeoutMs,()=>{req.destroy();finish(null);});req.on('error',()=>finish(null));req.end(JSON.stringify(body));
 });
}
// (cascadeId, totals) whose completion actually spent MAX_PAGES pages or exceeded MAX_PAGED_BYTES: later
// reads with the same totals skip paging until the totals change (the agy-app TODO adapter re-reads every
// 2 s). Nothing is predicted: uneven page sizes never refuse or suppress a completion that fits.
const overBudget=new Map();
const rememberOverBudget=key=>{overBudget.delete(key);overBudget.set(key,true);if(overBudget.size>128)overBudget.delete(overBudget.keys().next().value);};
// A paged step is this conversation's step at this position: its own provenance, when stated, names this
// cascade and trajectory, and its stepIndex (omitted for 0 by proto3 JSON) is its offset.
function ownPagedStep(row,position,cascadeId,trajectoryId){
 const info=row?.metadata?.sourceTrajectoryStepInfo;
 return !!row&&typeof row==='object'&&(info?.cascadeId===undefined||info.cascadeId===cascadeId)
  &&(info?.trajectoryId===undefined||info.trajectoryId===trajectoryId)&&(info?.stepIndex??0)===position;
}
// A paged generator at position p binds the steps it names: each names p as its metadataIndex (omitted
// for 0) and, when the generator states its execution, carries that execution. A step at or past the
// first response's total was written after it (a running generator grew); it is not checked here, and the
// identity and TODO projections still refuse a query generator that names a step they do not have.
function boundPagedGenerator(t,p,stepsTotal){
 const g=t.generatorMetadata[p],indices=g?.stepIndices===undefined?[]:g?.stepIndices;
 return !!g&&typeof g==='object'&&Array.isArray(indices)&&indices.every(i=>{
  if(Number.isInteger(i)&&i>=stepsTotal)return true;
  const m=Number.isInteger(i)?t.steps[i]?.metadata:null;
  return !!m&&(m.sourceTrajectoryStepInfo?.metadataIndex??0)===p&&(g.executionId===undefined||m.executionId===g.executionId);});
}
/** GetCascadeTrajectory may inline fewer steps or generator metadata than its numTotal counts (proto3
 * JSON drops an empty list). The first-party client (Antigravity IDE out/jetskiAgent/main.js
 * getCascadeTrajectory) then pages the rest with GetCascadeTrajectorySteps(stepOffset) and
 * GetCascadeTrajectoryGeneratorMetadata(generatorMetadataOffset). Complete the same way, never past the
 * first response's totals, within MAX_PAGES requests and MAX_PAGED_BYTES; every paged row must bind to
 * its position. The identity projection keeps its exact count checks on the result. null when a page is
 * missing, empty or unbound, or the budget is actually spent. diag gets counts and enums only. */
async function completeTrajectory(response,cascadeId,page,diag={},options={}){
 const t=response?.trajectory,steps=response?.numTotalSteps,gens=response?.numTotalGeneratorMetadata;
 const count=v=>Number.isSafeInteger(v)?v:null,total={steps,generatorMetadata:gens};
 if(t&&typeof t==='object')for(const key of ['steps','generatorMetadata'])
  if(t[key]===undefined&&Number.isSafeInteger(total[key])&&total[key]>0)t[key]=[];
 Object.assign(diag,{steps_inline:Array.isArray(t?.steps)?t.steps.length:null,steps_total:count(steps),
  generators_inline:Array.isArray(t?.generatorMetadata)?t.generatorMetadata.length:null,generators_total:count(gens),
  completion:'not-needed',pages:0,refusal:null,remembered:false});
 if(!t||!Array.isArray(t.steps)||!Array.isArray(t.generatorMetadata)||!Number.isSafeInteger(steps)||!Number.isSafeInteger(gens)
  ||t.steps.length>=steps&&t.generatorMetadata.length>=gens)return response;
 const key=JSON.stringify([cascadeId,steps,gens]);
 const over=()=>{diag.completion='over-budget';rememberOverBudget(key);return null;};
 const refuse=why=>{diag.completion='refused';diag.refusal=why;return null;};
 if(overBudget.has(key)){diag.completion='over-budget';diag.remembered=true;return null;}
 // Past the projection's 512-row limit: certain refusal without a page request (not remembered).
 if(steps>512||gens>512){diag.completion='over-budget';return null;}
 const inlineGenerators=t.generatorMetadata.length;let bytes=0;
 while(t.steps.length<steps||t.generatorMetadata.length<gens){
  if(diag.pages>=MAX_PAGES)return over();
  const short=t.steps.length<steps?'steps':'generatorMetadata',have=t[short].length;
  diag.pages++;
  const r=await(short==='steps'?page(STEPS_ROUTE,{cascadeId,trajectoryVerbosity:2,stepOffset:have})
   :page(GENERATORS_ROUTE,{cascadeId,generatorMetadataOffset:have}));
  const rows=r?.[short];
  if(!Array.isArray(rows))return refuse('page-missing');if(!rows.length)return refuse('page-empty');
  const take=rows.slice(0,total[short]-have);
  if(short==='steps'&&!take.every((row,k)=>ownPagedStep(row,have+k,cascadeId,t.trajectoryId)))return refuse('step-provenance');
  bytes+=Buffer.byteLength(JSON.stringify(take));if(bytes>MAX_PAGED_BYTES)return over();
  t[short].push(...take);
 }
 for(let p=inlineGenerators;p<t.generatorMetadata.length;p++)if(!boundPagedGenerator(t,p,steps))return refuse('generator-binding');
 diag.completion='complete';
 return response;
}
/** Bounded read of an already running, exact app-owned listener. Never starts a provider or changes auth.
 * An optional `diagnostic` object receives, for recording only, why a read returned null (`reason`, and
 * `identity_refusal` for a refused trajectory) and the trajectory completion counts: enums and counts,
 * never an id, text or token. It never changes what is read or returned. */
async function readAgyNativeUserStatus(owner,{run=execFile,request=nativeRequest,now=Date.now,timeoutMs=3000,appIdentity,home,diagnostic}={}){
 const diag=diagnostic&&typeof diagnostic==='object'?diagnostic:{};
 Object.assign(diag,{reason:null,identity_refusal:null,trajectory:null});
 const fail=reason=>{diag.reason=reason;return null;};
 const frontend=frontendOf(owner?.frontend);
 if(!frontend||!Number.isInteger(owner?.pid)||owner.pid<=0||!Number.isInteger(owner.port)||owner.port<1||owner.port>65535
  ||typeof owner.csrf_token!=='string'||!/^[A-Za-z0-9_-]{16,200}$/.test(owner.csrf_token)||owner.source&&owner.source!=='local'||owner.host||owner.remote_host)return fail('owner-invalid');
 const budget=Number.isFinite(timeoutMs)&&timeoutMs>0?Math.min(5000,Math.max(100,timeoutMs)):3000,deadline=now()+budget;
 const options=()=>({encoding:'utf8',timeout:Math.max(1,deadline-now()),maxBuffer:32768});
 async function inspect(){
  if(now()>=deadline)return null;
  const processText=await runFile('/bin/ps',['-p',String(owner.pid),'-o','uid=,command='],options(),run);if(!processText)return null;
  const match=processText.trim().match(/^(\d+)\s+(.*)$/s);if(!match||Number(match[1])!==(typeof globalThis.process.getuid==='function'?globalThis.process.getuid():Number(match[1])))return null;
  const command=match[2];if(!languageServerCommandMatches(frontend,command,home)||languageServerCsrf(frontend,command)!==owner.csrf_token)return null;
  const sockets=await runFile('/usr/sbin/lsof',['-nP','-a','-p',String(owner.pid),'-iTCP','-sTCP:LISTEN','-Fn'],options(),run);
  if(!sockets?.split('\n').includes('n127.0.0.1:'+owner.port))return null;
  return hash(JSON.stringify([Number(match[1]),owner.pid,owner.port,command]));
 }
 try{
  const before=await inspect();if(!before)return fail(now()>=deadline?'deadline':'source-unverified');if(now()>=deadline)return fail('deadline');
  // TODO admission reads only its own trajectory metadata. Account reads retain
  // their existing status+trajectory path and never receive artifact metadata.
  const todoOnly=appIdentity?.todo_artifact===true;
  if(todoOnly&&!['agy-app','agy-plugin'].includes(frontend))return fail('identity-request-invalid');
  if(todoOnly&&frontend==='agy-plugin'&&owner.validateProducer?.()!==true)return fail('source-unverified');
  const response=todoOnly?null:await request({port:owner.port,csrf_token:owner.csrf_token,timeoutMs:Math.max(1,deadline-now()),route:ROUTE});
  const value=todoOnly?{}:projectUserStatusResponse(response);
  if(!value)return fail(!response||typeof response!=='object'?'status-unavailable':accountBinding(response.userStatus)?'status-malformed':'status-no-account');
  if(now()>=deadline)return fail('deadline');
  if(appIdentity){
   if(appIdentity.frontend!==frontend||appIdentity.source!=='local'||appIdentity.host||appIdentity.remote_host||!ID.test(appIdentity.session_id||''))return fail('identity-request-invalid');
   const page=(route,body)=>now()>=deadline?null:request({port:owner.port,csrf_token:owner.csrf_token,timeoutMs:Math.max(1,deadline-now()),route,body});
   const first=await request({port:owner.port,csrf_token:owner.csrf_token,timeoutMs:Math.max(1,deadline-now()),route:TRAJECTORY_ROUTE,body:{cascadeId:appIdentity.session_id,trajectoryVerbosity:2}});
   if(!first||typeof first!=='object')return fail(now()>=deadline?'deadline':'trajectory-unavailable');
   const trajectory=await completeTrajectory(first,appIdentity.session_id,page,diag.trajectory={});
   if(!trajectory)return fail(diag.trajectory.completion==='over-budget'?'completion-over-budget':now()>=deadline?'deadline':'completion-refused');
   const bound=bindAgyNativeAppIdentity(trajectory,appIdentity);value.app_identity=bound.identity;
   if(!value.app_identity){diag.identity_refusal=bound.refusal;return fail('identity-refused');}
   if(todoOnly)value.todo_artifact_admission=require('./agy_native_todo').projectAgyNativeTodoAdmission(trajectory,appIdentity);
  }
  if(now()>=deadline)return fail('deadline');if(await inspect()!==before
    ||todoOnly&&frontend==='agy-plugin'&&owner.validateProducer?.()!==true)return fail('source-changed');
  return{...value,frontend,source:'local',native_pid:owner.pid,native_port:owner.port,source_binding_sha256:before,acquired_at_ms:now()};
 }catch(_){return fail('exception');}
}
const readAgyNativeAppInformation=(owner,expected,options={})=>readAgyNativeUserStatus(owner,{...options,appIdentity:expected});
module.exports={APP_LS,ROUTE,TRAJECTORY_ROUTE,STEPS_ROUTE,GENERATORS_ROUTE,MAX_AGE_MS,MAX_PAGES,MAX_PAGED_BYTES,FRONTEND_SOURCE,CREDIT_TYPES,IDENTITY_REFUSALS,accountBinding,languageServerCommandMatches,languageServerCsrf,
 projectUserStatusResponse,projectCredits,projectAgyNativeAccountLimits,projectAgyNativeAppIdentity,agyNativeAppIdentityRefusal,projectAgyNativeAppSignInLimits,projectAgyNativeSignInCredits,
 agyNativeSameTurnWakeUps:sameTurnWakeUps,
 readAgyNativeUserStatus,readAgyNativeAppInformation,completeAgyNativeTrajectory:completeTrajectory};
