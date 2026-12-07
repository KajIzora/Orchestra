'use strict';
// Current local Antigravity sign-in quota and AI-credit balance, per frontend. It is not the
// session's billing account. Each frontend reads only its own running language server
// (lib/agy_native_information.js); a watch of one frontend never receives another frontend's reading.
const { execFile } = require('node:child_process');
const os = require('node:os');
const tls = require('node:tls');
const { MAX_AGE_MS, readAgyNativeAppInformation, languageServerCommandMatches, languageServerCsrf,
  projectAgyNativeAppSignInLimits, projectAgyNativeSignInCredits } = require('../agy_native_information');
const stats = require('../live_feed_stats');
const { registerStatsReader, normalizeUsage } = stats;
const { bindingKeyForWatch } = require('../live_feed_archive_store');
const { taskLiveState } = require('../signal_session/orchestra_live_poller');
const { producerForWatch } = require('../agy_hook_producer');
const { agyWatchLinkEpoch } = require('../agy_background_tasks');
const FRONTENDS = Object.freeze({
  'agy-app': { label: 'Current app sign-in' },
  'agy-ide': { label: 'Current IDE sign-in' },
  'agy-plugin': { label: 'Current Cursor plugin sign-in' },
});
const IDE_BUNDLE_ID = 'com.google.antigravity-ide';
const entries = new Map();
const run = (file,args,maxBuffer=1024*1024) => new Promise(resolve => {
  execFile(file,args,{encoding:'utf8',timeout:2000,maxBuffer},(error,text)=>resolve(error?null:text));
});
async function processRows(runner) {
  const text = await runner('/bin/ps',['-axo','pid=,ppid=,uid=,command=']);
  if (!text) return null;
  return text.split('\n').map(line=>line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/)).filter(Boolean)
    .map(m=>({pid:Number(m[1]),ppid:Number(m[2]),uid:Number(m[3]),command:m[4]}));
}
// Select the first-party HTTPS port named by that exact process, not its sibling bridge/hub
// listener. A zero/absent native port requests an ephemeral listener: identify TLS without
// sending a credential or HTTP request to any listener.
function tlsListener(p) {
  return new Promise(resolve=>{
    let done=false; const socket=tls.connect({host:'127.0.0.1',port:Number(p),rejectUnauthorized:false});
    const finish=value=>{if(done)return;done=true;socket.destroy();resolve(value);};
    socket.setTimeout(1000,()=>finish(null));socket.once('secureConnect',()=>finish(p));socket.once('error',()=>finish(null));
  });
}
async function selectHttpsPort(pid, command, runner, {requireNamedPort=false,probe=tlsListener}={}) {
  const sockets=await runner('/usr/sbin/lsof',['-nP','-a','-p',String(pid),'-iTCP','-sTCP:LISTEN','-Fn'],32768);
  const ports=[...new Set((sockets||'').split('\n').map(s=>s.match(/^n127\.0\.0\.1:(\d+)$/)?.[1]).filter(Boolean))];
  const port=command.match(/--https_server_port[\s=](\d+)(?:\s|$)/)?.[1];
  if (port && port!=='0') return ports.includes(port) ? Number(port) : null;
  // The app always names its port (0 = ephemeral); the IDE and hub never pass one.
  if (requireNamedPort && port!=='0' || !ports.length || ports.length>4) return null;
  const secure=(await Promise.all(ports.map(p=>probe(p)))).filter(Boolean);
  return secure.length===1 ? Number(secure[0]) : null;
}
async function discoverLocalAppOwner() {
  const text = await run('/bin/ps',['-axo','pid=,uid=,command=']);
  if (!text) return null;
  const matches = text.split('\n').map(line=>line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
    .filter(m=>m && Number(m[2])===process.getuid() && languageServerCommandMatches('agy-app',m[3]));
  if (matches.length!==1) return null;
  const m=matches[0],token=m[3].match(/--csrf_token\s+([A-Za-z0-9_-]{16,200})(?:\s|$)/)?.[1];
  if (!token) return null;
  const selected=await selectHttpsPort(m[1],m[3],run,{requireNamedPort:true});
  return selected ? {pid:Number(m[1]),port:selected,csrf_token:token,source:'local'} : null;
}
/** Antigravity IDE main-process language server: exactly one, parented by that bundle's Electron
 * executable, whose Info.plist names com.google.antigravity-ide. The workspace (--enable_lsp)
 * extension-host server is never selected. Copies on /Volumes and /Applications bind equally. */
async function discoverLocalIdeOwner({runner=run,home=os.homedir(),probe}={}) {
  const rows=await processRows(runner); if (!rows) return null;
  const matches=rows.filter(r=>r.uid===process.getuid() && languageServerCommandMatches('agy-ide',r.command,home));
  if (matches.length!==1) return null;
  const m=matches[0],bundle=m.command.match(/^(.*\/Antigravity IDE\.app)\/Contents\/Resources\/app\/extensions\/antigravity\/bin\/language_server_macos_arm /)?.[1];
  const parent=rows.find(r=>r.pid===m.ppid);
  if (!bundle || !parent || parent.uid!==m.uid || parent.command!==bundle+'/Contents/MacOS/Electron') return null;
  const id=await runner('/usr/bin/plutil',['-extract','CFBundleIdentifier','raw','-o','-',bundle+'/Contents/Info.plist'],4096);
  if (typeof id!=='string' || id.trim()!==IDE_BUNDLE_ID) return null;
  const token=languageServerCsrf('agy-ide',m.command); if (!token) return null;
  const port=await selectHttpsPort(m.pid,m.command,runner,{probe});
  return port ? {pid:m.pid,port,csrf_token:token,source:'local',frontend:'agy-ide'} : null;
}
/** Cursor extension hub: exactly one '~/.gemini/bin/agy --hub --app_data_dir=antigravity' whose
 * parent is Cursor's extension host and grandparent the Cursor executable. Its HTTP hub port is
 * excluded by the TLS identification; only its own HTTPS language-server listener is read. */
async function discoverLocalPluginOwner({runner=run,home=os.homedir(),probe,watch,producerReceipt,producerValidation,requireProducer=false}={}) {
  const rows=await processRows(runner); if (!rows) return null;
  const matches=rows.filter(r=>r.uid===process.getuid() && languageServerCommandMatches('agy-plugin',r.command,home));
  let selected=matches;
  let validateProducer=null;
  if (requireProducer || matches.length!==1 || producerReceipt) {
    validateProducer=()=>producerForWatch(producerReceipt,watch,{...producerValidation,home});
    const producer=validateProducer();
    if(!producer)return null;
    selected=matches.filter(row=>row.pid===producer.pid);
  }
  if(selected.length!==1)return null;
  const m=selected[0],host=rows.find(r=>r.pid===m.ppid),cursor=host&&rows.find(r=>r.pid===host.ppid);
  if (!host || host.uid!==m.uid || !/^Cursor Helper \(Plugin\): extension-host(?:\s|$)/.test(host.command)
    || !cursor || cursor.uid!==m.uid || !/^\/(?:(?!\s--)[^\0\n])*\/Cursor\.app\/Contents\/MacOS\/Cursor(?:\s|$)/.test(cursor.command)) return null;
  const token=languageServerCsrf('agy-plugin',m.command); if (!token) return null;
  const port=await selectHttpsPort(m.pid,m.command,runner,{probe});
  if(validateProducer&&!validateProducer())return null;
  return port ? {pid:m.pid,port,csrf_token:token,source:'local',frontend:'agy-plugin',
    ...(validateProducer?{validateProducer:()=>!!validateProducer()}: {})} : null;
}
const OWNERS = { 'agy-app': discoverLocalAppOwner, 'agy-ide': () => discoverLocalIdeOwner(), 'agy-plugin': options => discoverLocalPluginOwner(options) };
function targetKey(wt, frontend='agy-app') {
  if (!Object.hasOwn(FRONTENDS,frontend) || !wt || stats.platformIdForWatch(wt)!==frontend || wt.source==='ssh' || wt.host || wt.remote_host
    || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(wt.session_id||'')) return '';
  // The link epoch, not linked_at: a re-arm of the same watch keeps its reading (it vanished until the next read);
  // a new link starts empty (lib/agy_background_tasks.js agyWatchLinkEpoch).
  return JSON.stringify([frontend,bindingKeyForWatch(wt),agyWatchLinkEpoch(wt)||'']);
}
// R28-1 (recording only, never served): one row per account read, counts and enums only (no id, text
// or token). Buffered per watch while ORCHESTRA_RECORDING_PATH is set and emitted through the serve-time
// recorder (lib/live_feed_service.js usageForTask → trace kind 'financial-input', payload.source_kind
// 'agy_native_read_diagnostic'); age_ms is the delay from the read's end to that emission.
const DIAGNOSTIC_KIND='agy_native_read_diagnostic';
const diagnostics=new Map();
function bufferDiagnostic(key,value){
  if(!key || !process.env.ORCHESTRA_RECORDING_PATH) return;
  const list=diagnostics.get(key)||[];list.push(value);if(list.length>16)list.shift();
  diagnostics.delete(key);diagnostics.set(key,list);if(diagnostics.size>256)diagnostics.delete(diagnostics.keys().next().value);
}
function flushDiagnostics(key,now,observer){
  const list=diagnostics.get(key);if(!list)return;diagnostics.delete(key);
  for(const {finished_ms,...value} of list)try{observer(DIAGNOSTIC_KIND,{...value,age_ms:Math.max(0,now-finished_ms)});}catch{/* recording cannot affect serving */}
}
function currentStats(wt,now=Date.now(),frontend='agy-app',context={}) {
  if (/^(0|false|off)$/i.test(process.env.ORCHESTRA_LIVEFEED_AGY_ACCOUNT||'')) return null;
  const key=targetKey(wt,frontend);
  if(typeof context?.recordingObserver==='function')flushDiagnostics(key,now,context.recordingObserver);
  const row=entries.get(key);
  if (!row || row.frontend!==frontend || !row.current() || now-row.acquired_at_ms>MAX_AGE_MS || now<row.acquired_at_ms
    || (wt.model && wt.model!==row.model)) return null;
  // Opt-in app recording (lib/production_recording.js): the exact consumed GetUserStatus
  // generation and the balance served from it. Recording never changes what is served.
  if(typeof context?.recordingObserver==='function' && row.financial_input)try{context.recordingObserver('agy_user_status_snapshot',{
    input:JSON.parse(JSON.stringify(row.financial_input)),output:row.usage.financial?JSON.parse(JSON.stringify(row.usage.financial)):null,now_ms:now,
  });}catch{/* recording cannot affect serving */}
  return {usage:row.usage};
}
// Bounded, already-hashed projection inputs of one acquisition (no raw email, token or argv).
const financialInput=snapshot=>({frontend:snapshot.frontend,source:snapshot.source,native_pid:snapshot.native_pid,native_port:snapshot.native_port,
  source_binding_sha256:snapshot.source_binding_sha256,account_binding_sha256:snapshot.account_binding_sha256,acquired_at_ms:snapshot.acquired_at_ms,
  ...(Array.isArray(snapshot.credits)?{credits:snapshot.credits}:{}),app_identity:snapshot.app_identity});
for (const frontend of Object.keys(FRONTENDS))
  registerStatsReader(frontend,{name:frontend==='agy-app'?'agy-current-local-sign-in':frontend+'-current-local-sign-in',forWatch:(wt,context)=>currentStats(wt,Date.now(),frontend,context)});
// A read with no owner, no reading or no attributable native identity (the query's first generator is
// not written yet, or a same-turn SYSTEM_MESSAGE wake-up the trajectory projection cannot bind to this
// conversation's own turn and the query's model; a bindable wake-up keeps the query's identity, W62)
// is not evidence against this watch/turn/model's last valid reading: that entry keeps serving until
// MAX_AGE (currentStats) and the read is retried after retryMs, doubling up to intervalMs. A stamp change,
// a disabled reader, a foreign-frontend owner or an attributable reading with no quota and no credits
// still withdraws it at once, and so does a failed read whose discovered owner is another process or
// port than the reading's, or whose verified status names no signed-in account (R28-5).
//
// The turn's end (the task's served Done or cancel, taken from the task the live feed pumps with) also takes one
// reading when the last attempt is older than terminalFreshMs (R43-3). Reads come every intervalMs while the feed is
// read, and a reading serves for MAX_AGE, but a later read can fail (or the feed stop being read): then the end row
// would carry a reading stated up to intervalMs before the end, which expires MAX_AGE after it. With the end
// reading it states the account after the turn's own consumption and serves until MAX_AGE after the end, which a
// served-information witness after the post-done tail and the recording summary (about Done + 37 s) finds.
function createAgyAppAccountAdapter({ring,frontend='agy-app',discoverOwner=OWNERS[frontend],
  read=readAgyNativeAppInformation,getProducerReceipt,now=Date.now,intervalMs=60000,retryMs=5000,terminalFreshMs=15000,enabled=true}={}) {
  if (!Object.hasOwn(FRONTENDS,frontend)) throw new Error('unknown AGY frontend '+frontend);
  const states=new Map();
  const clearOwned=state=>{if(state && entries.get(state.key)?.owner===state) entries.delete(state.key);};
  const wait=state=>state.failures?Math.min(intervalMs,retryMs*2**(state.failures-1)):intervalMs;
  async function pump(taskId,wt,_nowMs,task) {
    const expectedWatch={...wt};
    const key=targetKey(wt,frontend),id=String(taskId||''),clock=now();
    const allowed=()=>enabled!==false && !/^(0|false|off)$/i.test(process.env.ORCHESTRA_LIVEFEED_AGY_ACCOUNT||'');
    const permitted=allowed();
    const old=states.get(id),turn=ring?.snapshot(id,null)?.turn_id;
    if (!key || !permitted) { clearOwned(old); states.delete(id); return; }
    const stamp=JSON.stringify([key,turn,wt.model||'']);
    let state=old;
    if (!state || state.stamp!==stamp) {
      clearOwned(old);
      state={key,stamp,last:0,pending:false,failures:0,ended:false,endReadDue:false}; states.set(id,state);
      while(states.size>100) {const [evicted,value]=states.entries().next().value;clearOwned(value);states.delete(evicted);}
    }
    // Once per entry into the turn's end; a re-armed turn (working again) can end again. Without a task the phase
    // is unknown and nothing changes.
    const phase=task&&typeof task==='object'?taskLiveState(task)?.phase:undefined;
    if (phase!==undefined) {
      const ended=phase==='done' || phase==='cancelled';
      if (ended && !state.ended) state.endReadDue=true;
      state.ended=ended;
    }
    if(state.pending) return;
    const endRead=state.endReadDue && clock-state.last>terminalFreshMs;
    state.endReadDue=false;
    if(!endRead && clock-state.last<wait(state)) return;
    state.pending=true;state.last=clock;
    const current=()=>states.get(id)===state && allowed() && targetKey(wt,frontend)===key
      && JSON.stringify([targetKey(wt,frontend),ring?.snapshot(id,null)?.turn_id,wt.model||''])===stamp
      && (frontend!=='agy-plugin'||!getProducerReceipt||getProducerReceipt(expectedWatch)===producerReceipt
        &&(!owner?.validateProducer||owner.validateProducer()));
    const unavailable=()=>{state.failures++;};
    const started=now(),readDiag={};let owner=null,producerReceipt=null,result='exception',clearReason=null,set=false;
    const own=()=>{const row=entries.get(key);return row?.owner===state?row:null;};
    const withdraw=reason=>{if(own())clearReason=reason;clearOwned(state);};
    const failed=()=>{unavailable();const row=own();if(!row)return;
      if(readDiag.reason==='status-no-account')withdraw('no-account');
      else if(Number.isInteger(owner?.pid) && Number.isInteger(owner?.port) && (owner.pid!==row.native_pid || owner.port!==row.native_port))withdraw('owner-changed');};
    try {
      producerReceipt=frontend==='agy-plugin'&&getProducerReceipt?getProducerReceipt(expectedWatch):null;
      owner=await discoverOwner({watch:expectedWatch,producerReceipt,
        requireProducer:frontend==='agy-plugin'&&typeof getProducerReceipt==='function'});
      if(!current()) {result='superseded';withdraw('superseded');return;}
      if(!owner) {result='no-owner';unavailable();return;}
      // An owner of another frontend (or an unlabelled one for a non-app frontend) is never read.
      if((owner.frontend===undefined?'agy-app':owner.frontend)!==frontend) {result='foreign-owner';withdraw('foreign-owner');return;}
      if(owner.validateProducer&&!owner.validateProducer()) {result='no-owner';withdraw('owner-changed');return;}
      const snapshot=await read(owner,{frontend,source:'local',session_id:expectedWatch.session_id,
        ...(expectedWatch.model?{native_model_id:expectedWatch.model}:{})},{diagnostic:readDiag});
      if(!current()) {result='superseded';withdraw('superseded');return;}
      if(owner.validateProducer&&!owner.validateProducer()) {result='no-owner';withdraw('owner-changed');return;}
      const identity=snapshot?.app_identity;
      if(!identity) {result='read-null';failed();return;}
      state.failures=0;
      const expected={...identity,quota_scope:'current-local-native-sign-in',account_binding_sha256:snapshot.account_binding_sha256,
        native_source_binding_sha256:snapshot.source_binding_sha256};
      const quota=projectAgyNativeAppSignInLimits(snapshot,snapshot,expected,now());
      const financial=projectAgyNativeSignInCredits(snapshot,snapshot,expected,now());
      if(!quota && !financial) {result='empty-reading';withdraw('empty-reading');return;}
      const acquired=snapshot.acquired_at_ms,at=new Date(acquired).toISOString();
      const usage=normalizeUsage({source:'agy-native-user-status',stated_at:at,
        limits:(quota?.limits||[]).map(limit=>({...limit,label:FRONTENDS[frontend].label+' · '+limit.label,stated_at:at,
          quota_scope:quota.scope,execution_account_verified:false})),
        ...(financial?{financial}:{})});
      result='reading';
      if(usage) {entries.set(key,{frontend,usage,model:identity.native_model_id,acquired_at_ms:acquired,owner:state,current,
        native_pid:snapshot.native_pid,native_port:snapshot.native_port,
        financial_input:JSON.parse(JSON.stringify(financialInput(snapshot)))});set=true;}
    } catch (_) {result='exception';failed();} finally {
      state.pending=false;
      bufferDiagnostic(key,{version:1,purpose:'account-read',frontend,result,reason:readDiag.reason??null,
        identity_refusal:readDiag.identity_refusal??null,trajectory:readDiag.trajectory?{...readDiag.trajectory}:null,
        entry:set?'set':clearReason?'cleared':own()?'kept':'none',clear_reason:clearReason,
        failures:state.failures,retry_in_ms:wait(state),duration_ms:Math.max(0,now()-started),finished_ms:now()});
    }
  }
  return {pump};
}
module.exports={FRONTENDS,IDE_BUNDLE_ID,discoverLocalAppOwner,discoverLocalIdeOwner,discoverLocalPluginOwner,selectHttpsPort,
  targetKey,currentStats,createAgyAppAccountAdapter};
