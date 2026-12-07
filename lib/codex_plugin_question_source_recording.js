'use strict';
// Recording only. Neither serialized refs nor this module's handles authorize a task.
const {types}=require('node:util'),{createHash}=require('node:crypto');
const recording=require('./production_recording');
const KIND='codex-plugin-question-interruption-v1',CONTRACT='codex-plugin-question-capture-v1';
const scopes=new WeakMap();
const entries=new WeakMap(),tickets=new WeakMap(),active=new WeakMap(),counts=new WeakMap(),operations=new WeakMap(),attempts=new WeakMap();
const hash=b=>createHash('sha256').update(b).digest('hex');
const own=(o,k)=>o&&typeof o==='object'&&!types.isProxy(o)?Object.getOwnPropertyDescriptor(o,k)?.value:undefined;
function plain(o){return !!o&&typeof o==='object'&&!types.isProxy(o)&&!Array.isArray(o)&&[Object.prototype,null].includes(Object.getPrototypeOf(o))&&Reflect.ownKeys(o).every(k=>typeof k==='string'&&Object.hasOwn(Object.getOwnPropertyDescriptor(o,k),'value'));}
function closed(o,keys){return plain(o)&&Object.keys(o).every(k=>keys.includes(k));}
function observer(options){try{return typeof options.questionRecordingObserver==='function'?options.questionRecordingObserver():null;}catch{return null;}}
function partial(c){try{recording.markCodexQuestionRecordingPartial(c?.observer);}catch{}}
function current(c){try{return !c.closed&&c.owner.current()&&recording.productionRecordingMembership(c.observer,c.id)?.writing===false&&!c.busy;}catch{return false;}}
function emit(c,phase,data={}){const terminal=(['consume-attempt','consume-result','adapter-result','entry-closed','reducer-output'].includes(phase)||(c.committed&&(['clock','reducer-input','guard-input','operation-end','factory-return','postcommit-stop','source-result'].includes(phase)||ownerDiagnostic(phase,data))))&&!c.closed&&recording.productionRecordingMembership(c.observer,c.id)?.writing===false&&!c.busy;if(!current(c)&&!terminal){partial(c);return false;}const before=recording.productionRecordingMembership(c.observer,c.id);try{
 c.busy=true;recording.observeCodexQuestionRecording(c.observer,{task_id:c.id,source_kind:KIND,capture_contract:CONTRACT,phase,entry_ref:c.ref,...data,native_authority:false,mapper_supported:false},()=>!c.closed&&(terminal||c.owner.current()));
 }catch{partial(c);return false;}finally{c.busy=false;}
 const after=recording.productionRecordingMembership(c.observer,c.id);if(!after||after.remaining_rows>=before.remaining_rows||(!current(c)&&!terminal)){partial(c);return false;}return true;}
function genuine(entry,route){try{return route==='local'?require('./codex_plugin_background_source').isCodexPluginQuestionCaptureEntry(entry):false;}catch{return false;}}

const INPUT_CONTRACT='codex-plugin-question-postauth-inputs-v1';
// Only the root watch's existing nonpersisted gate-identity sidecar is omitted.
// It is not source authority or part of the JSON watch/ownership projection.
function gateSidecarDescriptor(d){
 if(!d||!Object.hasOwn(d,'value')||d.enumerable!==false||d.writable!==true||d.configurable!==true)return false;
 const v=d.value;if(v===null)return true;
 return plain(v)&&Object.keys(v).length===3&&closed(v,['tool_use_id','tool_use_id_at_ms','event_name'])
  &&typeof v.tool_use_id==='string'&&v.tool_use_id.length>0&&Buffer.byteLength(v.tool_use_id)<=256
  &&Number.isSafeInteger(v.tool_use_id_at_ms)&&v.tool_use_id_at_ms>=0
  &&['SessionStart','UserPromptSubmit','PreToolUse','PermissionRequest','PostToolUse','Stop','SubagentStart','SubagentStop'].includes(v.event_name);
}
function jsonInput(v,depth=0,budget={left:262144},rootWatch=false){
 budget.left-=typeof v==='string'?Buffer.byteLength(v):16;if(depth>24||budget.left<0)throw Error('question-input-bound');
 if(v===null||['string','boolean'].includes(typeof v)||typeof v==='number'&&Number.isFinite(v))return v;
 if(!v||typeof v!=='object'||types.isProxy(v)||![Object.prototype,Array.prototype,null].includes(Object.getPrototypeOf(v)))throw Error('question-input-shape');
 const out=Array.isArray(v)?[]:{};for(const k of Reflect.ownKeys(v)){if(Array.isArray(v)&&k==='length')continue;const d=Object.getOwnPropertyDescriptor(v,k);if(rootWatch&&depth===0&&k===require('./codex_hook_store').CODEX_GATE_IDENTITY_EVIDENCE){if(!gateSidecarDescriptor(d))throw Error('question-input-descriptor');continue;}if(typeof k!=='string'||['__proto__','constructor','prototype'].includes(k)||/^(?:token|authorization|api_key|access_token|refresh_token|cookie|secret)$/i.test(k)||!Object.hasOwn(d,'value'))throw Error('question-input-descriptor');out[k]=jsonInput(d.value,depth+1,budget);}return out;
}
function ref(c,v){if(v===undefined)return {type:'undefined'};if(v===null)return {type:'null'};if(typeof v!=='object')return {type:'scalar',value:jsonInput(v)};
 if(types.isProxy(v))throw Error('question-input-proxy');let n=c.refs.get(v);if(!n){n='r'+ ++c.refOrdinal;c.refs.set(v,n);}return {type:'ref',id:n};}
function arrayValues(v){if(!Array.isArray(v)||types.isProxy(v)||v.length>512)throw Error('question-input-array');const out=[];for(let i=0;i<v.length;i++){const d=Object.getOwnPropertyDescriptor(v,String(i));if(!d){out.push(null);continue;}if(!Object.hasOwn(d,'value'))throw Error('question-input-accessor');out.push(d.value);}return out;}
// Closed recording diagnostics only: never retain a dynamic key or private value.
const ownerInputFailures=new WeakMap();
function ownerFailure(error){return error&&typeof error==='object'&&ownerInputFailures.get(error)||{reason:'unexpected-input-error',path:'guard-digest'};}
function ownerDiagnostic(phase,data){return phase==='capture-refused'&&closed(data,['reason','owner_input_failure'])&&data.reason==='owner-input-not-retained'&&closed(data.owner_input_failure,['reason','path'])
 &&['bound','unsupported-value','descriptor-or-key','proxy','array-shape','project-shape','unexpected-input-error'].includes(data.owner_input_failure.reason)
 &&['projects','project','project-tasks','task-id','task-fields','watch','marker','hint','guard-digest'].includes(data.owner_input_failure.path);}
function ownerInput(c,b,state,hint,activeOwner=false){
 let reached='projects';try{
 const projects=arrayValues(own(state,'projects'));if(projects.length>128)throw Error('question-project-bound');
 const rows=projects.map(p=>{reached='project';if(!plain(p))throw Error('question-project');reached='project-tasks';const tasks=own(p,'tasks'),row={project:ref(c,p),tasks_array:ref(c,tasks)};row.tasks=arrayValues(tasks).map(t=>{reached='task-id';return t===null?null:{task:ref(c,t),id:ref(c,own(t,'id'))};});return row;});
 reached='task-fields';const fields={};for(const k of ['id','created_at','status','watch_tracking','paused_watch_tracking','completed_watch_tracking','cursor_tracking','watch_finished'])fields[k]=ref(c,own(b.task,k));
 const graph={contract:INPUT_CONTRACT,projects:rows,bound_project:ref(c,b.project),task:ref(c,b.task),task_fields:fields,watch:ref(c,b.watch)};
 reached='watch';graph.watch_value=jsonInput(b.watch,0,{left:262144},true);reached='marker';graph.marker=ref(c,b.marker);graph.marker_value=activeOwner?null:jsonInput(b.marker);reached='hint';graph.hint=jsonInput(hint);return graph;
 }catch(error){const message=error&&typeof error==='object'?Object.getOwnPropertyDescriptor(error,'message')?.value:null;
 const reasons={'question-input-bound':'bound','question-project-bound':'bound','question-input-shape':'unsupported-value','question-input-descriptor':'descriptor-or-key','question-input-proxy':'proxy','question-input-array':'array-shape','question-input-accessor':'descriptor-or-key','question-project':'project-shape'};
 const failure={reason:Object.hasOwn(reasons,message)?reasons[message]:'unexpected-input-error',path:reached};const e=Error('question-owner-input-not-retained');ownerInputFailures.set(e,Object.freeze(failure));throw e;}
}
function interested(scope){const c=scopes.get(scope);return !!c&&!c.closed;}
function guardInput(token){const input=require('./watch_tracker').takeCodexPluginQuestionGuardInput(token);if(!input)return;const c=scopes.get(input.scope);if(!c)return;
 if(input.kind==='reducer-output'){const task=input.task,completed=own(task,'completed_watch_tracking');stageOutcome(c,'reducer-output',{task_id:own(task,'id'),status:own(task,'status'),paused_watch_present:own(task,'paused_watch_tracking')!=null,watch_finished_present:own(task,'watch_finished')!=null,completed_session_id:own(completed,'session_id')??null,completed_cancelled:own(completed,'clear_cancelled')===true,completed_reason:own(completed,'clear_reason')??null});return;}
 try{const graph=ownerInput(c,input.bound,input.state,input.hint);for(const key of ['watch_value','marker_value','hint']){graph[key+'_sha256']=hash(Buffer.from(JSON.stringify(graph[key])));delete graph[key];}
  stage(c,'guard-input',{ordinal:++c.guardOrdinal,input:graph,context:input.recordingContext,expected_current:input.result});}catch(error){partial(c);stage(c,'capture-refused',{reason:'owner-input-not-retained',owner_input_failure:ownerFailure(error)});}}
function factoryInput(entry,kind,data){const c=entries.get(entry);if(!c)return;
 try{
  if(kind==='factory-context')stage(c,'factory-input',{input_contract:INPUT_CONTRACT,path:data.context.path,meta:jsonInput(data.context.meta),home:data.home||null});
  else if(kind==='local-qualified')stage(c,'environment-input',{input_contract:INPUT_CONTRACT,slot:'qualified',value:jsonInput(data.value)});
  else if(kind==='local-socket')stage(c,'environment-input',{input_contract:INPUT_CONTRACT,slot:'socket',value:Object.fromEntries(['dev','ino','uid','mode'].map(k=>[k,own(data.value,k)]))});
  else if(kind==='local-producer')stage(c,'environment-input',{input_contract:INPUT_CONTRACT,slot:'producer',value:jsonInput(data.value)});
  else if(kind==='local-chunk'){if(!Buffer.isBuffer(data.original))throw Error('chunk');stage(c,'transport-chunk',{input_contract:INPUT_CONTRACT,bytes:data.original.length,sha256:hash(data.original)});}
  else if(kind==='local-coverage')stage(c,'transport-coverage',{input_contract:INPUT_CONTRACT,messages:data.messages,bytes:data.bytes,buffer_bytes:data.buffer_bytes,stage:data.stage});
  else throw Error('unknown input');
 }catch{partial(c);}
}

function originalAcquisition(entry,route){return route==='local'?require('./codex_plugin_background_source').takeCodexPluginQuestionOriginalAcquisition(entry):false;}
function beginEntry(entry,scope,id,watch,options,route){
 // Consume first-acquisition admission before any observer callback, including
 // the absent/off case. A later refresh cannot enroll an uncaptured warm entry.
 const existing=entries.get(entry),original=!existing&&originalAcquisition(entry,route);
 const obs=observer(options);if(!recording.productionRecordingMembership(obs,id))return null;
 if(!genuine(entry,route)){recording.markCodexQuestionRecordingPartial(obs);return null;}
 if(!existing&&!original){recording.markCodexQuestionRecordingPartial(obs);return null;}
 const tracker=require('./watch_tracker'),paused=tracker.codexPluginQuestionRecordingContext(scope),acquisition=!paused&&tracker.codexPluginQuestionAcquisitionContext(scope);
 const owner=paused||acquisition;
 const snap=paused?.snapshot.watch||acquisition?.snapshot.watch;
 const thread=paused?.snapshot.hook.session_id||snap?.session_id;
 if(!owner||owner.watch!==watch||(owner.task_id||owner.id)!==id||own(watch,'stream_optin')!==true||entry.binding?.child===true
  ||entry.binding?.thread!==thread||entry.binding?.path!==snap?.transcript_path
  ||(entry.binding?.host||'')!==(snap.source==='ssh'?(snap.host||snap.remote_host):'')){recording.markCodexQuestionRecordingPartial(obs);return null;}
 let c=entries.get(entry);
 if(c?.acquisition){
  if(c.closed||c.observer!==obs||c.acquisition.watch!==watch||!c.acquisition.current()){partial(c);recording.markCodexQuestionRecordingPartial(obs);return null;}
  if(acquisition)return acquisition===c.acquisition&&current(c)?true:(partial(c),null);
  if(c.scope===scope)return current(c)?true:(partial(c),null);
  // Only the later genuine hook scope on the same held factory entry and exact
  // original Task/watch/project/state may attach. No pending history is lent.
  const a=c.acquisition,inputs=paused.inputs;
  if(c.scope||!current(c)||inputs.task!==a.task||inputs.watch!==a.watch||inputs.project!==a.project||inputs.state!==a.state
    ||paused.snapshot.created_at!==a.created){partial(c);return null;}
  let checkpoint;try{checkpoint=ownerInput(c,inputs,inputs.state,inputs.hint);}catch(error){partial(c);stage(c,'capture-refused',{reason:'owner-input-not-retained',owner_input_failure:ownerFailure(error)});return null;}
  c.owner=paused;c.scope=scope;scopes.set(scope,c);
  if(!emit(c,'question-context-attached',{owner:paused.snapshot,replay_owner:checkpoint})){partial(c);return null;}
  return true;
 }
 if(c&&c.scope===scope&&c.observer===obs&&current(c))return true;
 if(c){endEntry(entry,'scope-replaced');recording.markCodexQuestionRecordingPartial(obs);return null;}const n=(counts.get(obs)||0)+1;counts.set(obs,n);
 c={observer:obs,id,owner,scope:paused?scope:null,acquisition:acquisition||null,ref:'question-entry-'+n,route,closed:false,busy:false,queue:[],queuedBytes:0,ordinal:0,operations:new Set(),receipts:new Set(),refs:new WeakMap(),refOrdinal:0,guardOrdinal:0};entries.set(entry,c);if(paused)scopes.set(scope,c);
 let checkpoint=null,failure=null;try{checkpoint=ownerInput(c,owner.inputs,owner.inputs.state,owner.inputs.hint,!!acquisition);}catch(error){partial(c);failure=ownerFailure(error);}
 emit(c,acquisition?'active-owner-checkpoint':'owner-checkpoint',{route,owner:owner.snapshot,qualification:'post-auth-inputs-only',cold_qualified:false,replay_owner:checkpoint,...(failure?{owner_input_failure:failure}:{})});if(Number.isFinite(entry.attempt))stage(c,'clock',{slot:'entry-attempt',value:entry.attempt});return true;
}
function attachEntry(entry,scope,id,watch,options,route){return entries.get(entry)?.acquisition?beginEntry(entry,scope,id,watch,options,route):null;}

function warm(entry,scope,id,watch,options){if(entries.has(entry))return;const obs=observer(options);if(recording.productionRecordingMembership(obs,id)){recording.markCodexQuestionRecordingPartial(obs);try{obs('background-native-source',{task_id:id,source_kind:KIND,capture_contract:CONTRACT,phase:'capture-missing',reason:'uncaptured-warm-source',native_authority:false,mapper_supported:false});}catch{}}}
function note(entry,phase,data){const c=entries.get(entry);if(!c)return;const valid=phase==='source-result'?closed(data,['available'])&&typeof data.available==='boolean':phase==='control-timeout'&&closed(data,['method','request_id'])&&['initialize','thread-owner-discovery','thread-follower-load-complete-history'].includes(data.method)&&uuid(data.request_id);if(valid)stage(c,phase,data);else partial(c);}
function event(entry,phase,data){const c=entries.get(entry);if(c)emit(c,phase,data);}
function clock(entry,slot,value){const c=entries.get(entry);if(c){if(!Number.isFinite(value)||!['question-current','question-observed','native-observed','source-lease','refresh-before','refresh-age','source-retry','source-unavailable'].includes(slot)){partial(c);return value;}stage(c,'clock',{slot,value});}return value;}
function stage(c,phase,data){if(!current(c)&&!(c.committed&&!c.closed&&(['clock','reducer-input','guard-input','operation-end','factory-return','postcommit-stop','source-result'].includes(phase)||ownerDiagnostic(phase,data)))){partial(c);return;}let b;try{b=Buffer.byteLength(JSON.stringify(data));}catch{partial(c);return;}
 if(c.queue.length>=2000||c.queuedBytes+b>8*1024*1024){partial(c);c.queue=[];c.queuedBytes=0;return;}c.queue.push({phase,data});c.queuedBytes+=b;}
function flush(entry){const c=entries.get(entry);if(!c)return;const q=c.queue;c.queue=[];c.queuedBytes=0;for(const r of q){if(!emit(c,r.phase,r.data))break;}}
function operation(entry,label){const c=entries.get(entry);if(!c||!current(c))return null;if(!['local-open','local-refresh','ssh-refresh'].includes(label)||c.operations.size>=32){partial(c);return null;}const ticket=recording.beginCodexQuestionRecordingActivity(c.observer,c.id);if(!ticket){partial(c);return null;}const token=Object.freeze({}),op={c,ref:c.ref+':op:'+ ++c.ordinal,ticket,done:false};operations.set(token,op);c.operations.add(token);stage(c,'operation-start',{operation_ref:op.ref,label});return token;}
function settle(token,outcome){const op=operations.get(token);if(!op||op.done)return;op.done=true;stage(op.c,'operation-end',{operation_ref:op.ref,outcome:outcome==='settled'?'settled':'unsupported'});op.c.operations.delete(token);recording.endCodexQuestionRecordingActivity(op.ticket);}
const UUID=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const uuid=x=>typeof x==='string'&&UUID.test(x);
function control(raw,binding,method,direction){let m;try{m=JSON.parse(raw);}catch{return false;}if(!plain(m)||m.method!==method)return false;
 const optional=(k,f)=>!Object.hasOwn(m,k)||f(m[k]);
 if(direction==='send')return ['initialize','thread-owner-discovery','thread-follower-load-complete-history','thread-stream-following-changed'].includes(method)
  &&closed(m,['type','requestId','sourceClientId','version','method','params','targetClientId','targetClientIds','timeoutMs'])
  &&['request','broadcast'].includes(m.type)&&[0,1].includes(m.version)&&optional('requestId',x=>typeof x==='string'&&uuid(x))
  &&optional('targetClientId',x=>typeof x==='string'&&uuid(x))&&optional('targetClientIds',x=>Array.isArray(x)&&x.length===1&&uuid(x[0]))
  &&(m.sourceClientId==='uninitialized'||uuid(m.sourceClientId))&&optional('timeoutMs',x=>x===1500)&&plain(m.params)
  &&(method==='initialize'?closed(m.params,['clientType'])&&['orchestra-plugin-background-read','orchestra-plugin-background-ssh-read'].includes(m.params.clientType)
    :m.params.conversationId===binding.thread&&closed(m.params,['hostId','conversationId','following'])
     &&(!Object.hasOwn(m.params,'hostId')||m.params.hostId==='local')&&(!Object.hasOwn(m.params,'following')||typeof m.params.following==='boolean'));
 if(!closed(m,['type','requestId','method','handledByClientId','resultType','result','version'])||m.type!=='response'||!uuid(m.requestId)
  ||m.resultType!=='success'||!plain(m.result)||!optional('handledByClientId',x=>typeof x==='string'&&uuid(x))||!optional('version',x=>x===0||x===1))return false;
 return method==='initialize'?closed(m.result,['clientId'])&&uuid(m.result.clientId)
  :method==='thread-owner-discovery'?closed(m.result,['supportsUntrustedAppInput'])&&(!Object.hasOwn(m.result,'supportsUntrustedAppInput')||typeof m.result.supportsUntrustedAppInput==='boolean')
  :method==='thread-follower-load-complete-history'&&closed(m.result,['revision'])&&Number.isSafeInteger(m.result.revision)&&m.result.revision>=0;
}
function writeBytes(entry,role,raw,meta={}){const c=entries.get(entry);if(!c||!current(c))return;
 if(typeof raw!=='string'||Buffer.byteLength(raw)>8*1024*1024){partial(c);return;}
 const b=Buffer.from(raw),chunks=Math.max(1,Math.ceil(b.length/65536));const member=recording.productionRecordingMembership(c.observer,c.id);
 if(!member||member.remaining_rows<chunks+2||member.remaining_bytes<b.length*1.4+chunks*1500||member.max_row_bytes<90000){partial(c);return;}
 const ref=c.ref+':bytes:'+ ++c.ordinal,commit={bytes_ref:ref,role,bytes:b.length,sha256:hash(b),chunks,...meta};
 stage(c,'bytes-start',commit);for(let i=0;i<chunks;i++)stage(c,'bytes-chunk',{bytes_ref:ref,index:i,base64:b.subarray(i*65536,(i+1)*65536).toString('base64')});stage(c,'bytes-end',{bytes_ref:ref});}
function localControl(entry,direction,raw,method){const c=entries.get(entry);if(!c)return;if(!control(raw,entry.binding,method,direction)){partial(c);stage(c,'capture-refused',{reason:'unsupported-control-shape',method,direction});return;}writeBytes(entry,'local-control-'+direction,raw,{method});}
function broadcast(entry,raw){const c=entries.get(entry);if(!c)return;let m;try{m=JSON.parse(raw);}catch{partial(c);return;}if(m.type!=='broadcast'||m.method!=='thread-stream-state-changed'||m.params?.conversationId!==entry.binding.thread||m.sourceClientId!==entry.owner){partial(c);return;}writeBytes(entry,'local-own-broadcast',raw);}
function acceptsInput(entry,kind){const c=entries.get(entry);if(!c)return false;if(c.committed&&!c.closed&&['local-stop','factory-return'].includes(kind))return true;const yes=current(c);if(!yes)partial(c);return yes;}
function input(token){const found=require('./codex_plugin_background_source').takeCodexPluginQuestionCaptureInput(token);if(!found)return;
 const {entry,route,kind}=found,c=entries.get(entry);if(!c)return;if(!genuine(entry,route)||c.route!==route){partial(c);return;}
 if(kind==='local-stop'){
  if(!Buffer.isBuffer(found.original)||typeof found.raw!=='string'||!Buffer.from(found.raw).equals(found.original)||!control(found.raw,entry.binding,'thread-stream-following-changed','send')||JSON.parse(found.raw).params.following!==false){partial(c);return;}
  if(c.committed)stage(c,'postcommit-stop',{raw:found.raw,sha256:hash(found.original)});else localControl(entry,'send',found.raw,'thread-stream-following-changed');
 }else if(kind==='factory-return'){stage(c,'factory-return',{available:found.available,revision:found.revision});flush(entry);
 }else if(kind==='local-control'||kind==='local-broadcast'){
  if(typeof found.raw!=='string'||!Buffer.isBuffer(found.original)||!Buffer.from(found.raw,'utf8').equals(found.original)){partial(c);stage(c,'capture-refused',{reason:'non-utf8-original-frame'});return;}
  if(kind==='local-control')localControl(entry,found.direction,found.raw,found.method);else broadcast(entry,found.raw);
 }
 else if(['factory-context','local-qualified','local-socket','local-producer','local-coverage','local-chunk'].includes(kind))factoryInput(entry,kind,found);
 else partial(c);
}
function refuseBytes(entry){const c=entries.get(entry);if(c){partial(c);stage(c,'capture-refused',{reason:'caller-supplied-source-bytes'});}}
function issue(entry,receipt,scope,fact){const c=entries.get(entry);if(!c||c.scope!==scope||!current(c))return;if(c.receipts.size>=256){partial(c);return;}const pending=recording.beginCodexQuestionRecordingActivity(c.observer,c.id);if(!pending){partial(c);return;}const t={c,receipt,ref:c.ref+':handoff:'+ ++c.ordinal,pending,spent:false};tickets.set(receipt,t);c.receipts.add(t);stage(c,'handoff-issued',{handoff_ref:t.ref,fact});}
function attempt(receipt,scope){const t=tickets.get(receipt);if(!t||t.spent)return null;t.spent=true;const token=Object.freeze({}),a={t,ref:t.ref+':attempt:'+ ++t.c.ordinal,previous:active.get(scope)};attempts.set(token,a);if(t.c.scope===scope)active.set(scope,token);stageOutcome(t.c,'consume-attempt',{handoff_ref:t.ref,attempt_ref:a.ref,scope_matches:t.c.scope===scope});return token;}
function attempted(token,result){const a=attempts.get(token);if(!a||a.done)return;a.done=true;const {t}=a;if(active.get(t.c.scope)===token){if(a.previous)active.set(t.c.scope,a.previous);else active.delete(t.c.scope);}if(result===true)t.c.committed=true;stageOutcome(t.c,'consume-result',{handoff_ref:t.ref,attempt_ref:a.ref,result:result===true});t.c.receipts.delete(t);}
function reducer(scope,slot,value){const a=attempts.get(active.get(scope));if(a){if(slot!=='reducer-now'||!Number.isFinite(value)){partial(a.t.c);return;}stage(a.t.c,'reducer-input',{handoff_ref:a.t.ref,attempt_ref:a.ref,slot,value});}}
function stageOutcome(c,phase,data){if(!c.closed&&recording.productionRecordingMembership(c.observer,c.id))c.queue.push({phase,data});else partial(c);}
function flushReceipt(receipt){const t=tickets.get(receipt);if(t){const q=t.c.queue;t.c.queue=[];t.c.queuedBytes=0;try{for(const r of q)if(!emit(t.c,r.phase,r.data))break;}finally{recording.endCodexQuestionRecordingActivity(t.pending);}}}
function outcome(receipt,result){const t=tickets.get(receipt);if(t){stageOutcome(t.c,'adapter-result',{handoff_ref:t.ref,result:result===true});flushReceipt(receipt);}}
function endEntry(entry,reason){const c=entries.get(entry);if(!c||c.closed||c.closing)return;c.closing=true;flush(entry);if(c.operations.size||c.receipts.size)partial(c);event(entry,'entry-closed',{reason});c.closed=true;for(const token of c.operations)recording.endCodexQuestionRecordingActivity(operations.get(token)?.ticket);for(const t of c.receipts)recording.endCodexQuestionRecordingActivity(t.pending);c.operations.clear();c.receipts.clear();}
module.exports={KIND,CONTRACT,INPUT_CONTRACT,isQuestionRecordingGateSidecar:gateSidecarDescriptor,interested,guardInput,beginEntry,attachEntry,clock,flush,operation,settle,acceptsInput,input,bytes:refuseBytes,issue,attempt,attempted,reducer,outcome,flushReceipt,endEntry,warm,note};
