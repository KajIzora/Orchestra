'use strict';
// Consent continuity only. No hook/receipt boolean admits a native source. The
// pending transaction has NO grant until a real direct helper and physical USER
// independently match. Parent calls nativeRearm only from its authenticated hook
// route, and finalizeFromHelper only after the integration's real helper parse.
const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const { dataSignature } = require('./claude_plugin_context_window_protocol');
const { localProcess, ownedFile } = require('./claude_context_window_producer');
const { readOwnedNativeFile, readClaudeDesktopContextSource } = require('./claude_desktop_context_window_source');
const { discoverClaudeDesktopContextSource } = require('./claude_desktop_context_window_discovery');
const { classifyClaudePromptOrigin, isClaudeTaskNotificationBody } = require('./done_detection');
const GUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const EPOCH = 'claude_desktop_context_source_epoch';
const WATCH_SLOTS = ['watch_tracking', 'cursor_tracking', 'paused_watch_tracking', 'completed_watch_tracking'];
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const copy = value => JSON.parse(dataSignature(value));
const slot = (value,key) => Object.getOwnPropertyDescriptor(value,key)?.value;
const same = (a,b) => dataSignature(a) === dataSignature(b);
const local = value => value == null || ['', 'local', 'localhost'].includes(value);
function headers(value, watch, prompt, physicalUser = false) {
  function walk(v, depth=0) {
    if (!v || typeof v !== 'object') return true;
    if (depth > 6) return false;
    for (const [key, x] of Object.entries(v)) {
      if (key==='message') { if(x&&typeof x==='object'){const head={...x};delete head.content;if(!walk(head,depth+1))return false;}continue; }
      if (['content','prompt','prompt_preview','last_user_preview'].includes(key)) continue;
      const k=key.toLowerCase().replace(/[_-]/g,'');
      const hostBase=k.endsWith('ids')?k.slice(0,-3):k.endsWith('s')?k.slice(0,-1):'';
      if (['host','hostname','remotehost','sourcehost','originhost','executionhost','sshtarget','sshhost'].includes(hostBase)
        && x != null && (!Array.isArray(x)||x.some(y=>!local(y)))) return false;
      if (['sessionid','parentsessionid'].includes(k) && x != null && x !== watch.session_id) return false;
      if (['promptid','nativepromptid','queryid'].includes(k) && x != null && x !== prompt) return false;
      if (['transcriptpath','sessionpath'].includes(k) && x != null && x !== watch.transcript_path) return false;
      if (['cwd','workspacepath'].includes(k) && x != null && x !== watch.workspace_path) return false;
      if (['eventname','hookeventname'].includes(k) && x != null && x !== 'UserPromptSubmit') return false;
      if (['host','hostid','hostname','remotehost','remotehostid','sourcehost','sourcehostid','originhost','originhostid','executionhost','executionhostid','sshtarget','sshhost'].includes(k) && !local(x)) return false;
      if (['remotehosts','sourcehosts','sourcehostids','originhosts','originhostids','executionhosts','executionhostids'].includes(k)
        && x != null && (!Array.isArray(x) || x.some(y=>!local(y)))) return false;
      if (['source','executionsource','originsource','executionmode','executionkind','executionroute'].includes(k) && x != null && !['','local'].includes(x)) return false;
      if (['agentid','subagentid','childid','parentagentid','parenttaskid','parenttooluseid','teamname'].includes(k) && x != null && x !== '') return false;
      if (['ismeta','isvirtual','isreplay','issidechain','background','scheduled'].includes(k) && x != null && x !== false) return false;
      if (['surface','nativesurface'].includes(k) && x != null && !['desktop','claude-code-desktop'].includes(x)) return false;
      // Physically persisted Desktop human USERs name their transport as sdk.
      // This is allowed only at the acquired USER's top-level header; callback,
      // watch, snapshot and nested identity headers retain their human guard.
      if (k==='promptsource' && x != null && !['human','user'].includes(x)
        && !(physicalUser && depth===0 && x==='sdk')) return false;
      if (k==='turnorigin' && x != null && !['human','user'].includes(x)) return false;
      if (k==='origin' && x?.kind != null && !['human','user'].includes(x.kind)) return false;
      if (!walk(x,depth+1)) return false;
    }
    return true;
  }
  return walk(value);
}
function expectedResume(before, watchBefore, linkedAt) {
  const w=copy(watchBefore), t=copy(before);
  Object.assign(w,{clear_gate:null,clear_reason:null,clear_signal_at:null,clear_event_name:null,clear_tool_use_id:null,
    clear_session_id:null,clear_cancelled:false,clear_cancelled_at:null,ask_question_hint:false,ask_question_hint_at:null,
    hook_completion_hint:false,hook_completion_hint_at:null,completion_hint_at:null});
  // The stock re-arm keeps the link's own instant just before linked_at moves (lib/watch_link_epoch.js, Megalist O47),
  // in the same key order: the task signature compares bytes.
  require('./watch_link_epoch').keepWatchFirstLink(w);
  w.linked_at=linkedAt;
  for(const key of ['cursor_child_permission_pause','cursor_child_permission_clear','codex_child_gate_agent_id',
    'clear_cancel_source','producer_gone','agy_done_basis','codex_done_turn_id','hook_hint_floor_at']) delete w[key];
  for(const key of ['watch_tracking','cursor_tracking','paused_watch_tracking','completed_watch_tracking']) if (before[key] && same(before[key],watchBefore)) t[key]=w;
  // Canonical resume (watch_tracker.resumeWatchTracking, 0ea5428ed) retires the old
  // completion and its clear for every status; only a non-done task moves to waiting.
  // The same resume first drops the user's Deep flag (kept only across a needs-input resume) and ends a
  // hold (Waiting set over a finished chat), in this key order.
  if(!before.watch_finished?.needs_input)t.deep=false;
  t.on_hold_since=null;
  if(t.status!=='done')t.status='waiting';
  t.completed_watch_tracking=null;t.last_watch_clear=null;
  Object.assign(t,{watch_tracking:w,cursor_tracking:null,paused_watch_tracking:null,watch_finished:null});
  // buildApp's stock auto-context observer synchronously invalidates its old
  // finish and cancels pending summary work on rearm. Preserve every other
  // summary field; these exact bookkeeping effects grant no source authority.
  if (t.auto_context && typeof t.auto_context==='object') {
    if (t.auto_context.finished_binding_hash) t.auto_context.finished_binding_hash='';
    if (t.auto_context.pending) delete t.auto_context.pending;
    if (t.auto_context.text && !t.auto_context.out_of_date) t.auto_context.out_of_date=true;
  }
  return t;
}
function createClaudeDesktopContextWindowRearm({registry,broker,getCurrentTask,now=Date.now,
  home=os.homedir(),inspectProcess=localProcess,discoverSource=discoverClaudeDesktopContextSource,handoffTtlMs=5000}={}) {
  if (!registry || !broker || typeof broker.revokeWatch !== 'function' || typeof getCurrentTask !== 'function'
    || typeof now !== 'function' || typeof inspectProcess !== 'function' || typeof discoverSource !== 'function'
    || !Number.isSafeInteger(handoffTtlMs) || handoffTtlMs<1 || handoffTtlMs>10000) throw TypeError('bounded Desktop handoff adapters required');
  const pending=new Map(); let closed=false;
  function cancel(p) { if(p){registry.cancelDesktopRearm(p.ticket);if(pending.get(p.id)===p)pending.delete(p.id);} }
  function passive(p,at) { try { const d=Object.getOwnPropertyDescriptor(p.task,EPOCH), t=copy(p.task);
    if (!d || !Object.hasOwn(d,'value') || d.writable!==true || slot(p.task,'watch_tracking')!==p.watch) return false;
    // A stock watch poll advances only its observation clock while the same
    // physical helper is starting. That clock conveys no consent or identity.
    // Keep every other task/watch byte and the original watch references exact.
    const seen=slot(p.watch,'last_seen_at'), stamp=typeof seen==='string'?Date.parse(seen):NaN;
    const canonical=Number.isFinite(stamp)&&new Date(stamp).toISOString()===seen;
    if (seen!=null && (!canonical || stamp>at)) return false;
    if (p.lastSeenAt!=null && (!canonical || stamp<p.lastSeenAt)) return false;
    const original=slot(p.after.watch_tracking,'last_seen_at');
    if (seen!==original && (!canonical || stamp<p.at)) return false;
    for (const key of p.watchSlots) {
      if (slot(p.task,key)!==p.watch) return false;
      if (Object.hasOwn(p.after[key],'last_seen_at')) t[key].last_seen_at=p.after[key].last_seen_at;
      else delete t[key].last_seen_at;
    }
    if (!same(t,p.after)) return false;
    if (canonical) p.lastSeenAt=stamp;
    return true;
  } catch { return false; } }
  function current(p,at) {
    try{const t=copy(p.task);copy(p.watch);return !closed && Number.isSafeInteger(at) && at>=p.at && at<p.expires && pending.get(p.id)===p
      && getCurrentTask(p.id)===p.task && t.id===p.id && t.created_at===p.created
      && passive(p,at) && registry.inspectDesktopRearm(p.ticket)!==null;}catch{return false;}
  }
  function nativeRearm(task,watch,body,snapshot,resume) {
    if(typeof resume!=='function')throw TypeError('stock resume callback required');let ran=false,p=null;
    const run=()=>{if(ran)return;ran=true;return resume();};
    try{
      const at=now(),t=copy(task),w=copy(watch),b=copy(body),s=copy(snapshot),prompt=b.prompt_id||b.promptId;
      const seenAt=typeof w.last_seen_at==='string'?Date.parse(w.last_seen_at):NaN;
      if(w.last_seen_at!=null && (!Number.isFinite(seenAt)||new Date(seenAt).toISOString()!==w.last_seen_at||seenAt>at))return false;
      if(closed||!Number.isSafeInteger(at)||getCurrentTask(t.id)!==task||!GUID.test(prompt||'')
        ||w.kind!=='ide_agent'||w.provider!=='claude'||w.surface!=='claude-code-desktop'||!['',undefined,'local'].includes(w.source)
        ||!local(w.host)||!local(w.remote_host)||!path.isAbsolute(w.workspace_path||'')||!GUID.test(w.session_id||'')
        ||!Number.isFinite(Date.parse(w.linked_at))||!headers(w,w,prompt)||!headers(b,w,prompt)||!headers(s,w,prompt)
        ||!(b.event_name||b.hook_event_name)||s.event_name!=='UserPromptSubmit'||s.generating!==true
        ||b.session_id!==w.session_id||b.transcript_path!==w.transcript_path||s.session_id!==w.session_id||s.transcript_path!==w.transcript_path
        ||s.last_human_prompt_id!==prompt||s.prompt_origin_query!==prompt||typeof b.prompt!=='string'||!b.prompt||Buffer.byteLength(b.prompt)>1024*1024
        ||isClaudeTaskNotificationBody(b)||classifyClaudePromptOrigin(b,s.prompt_origin_crons||[]).origin!=='human'
        ||/^\s*<task-notification(?:\s|>)/i.test(b.prompt)
        ||require('./request_interrupted_preview').isUserRequestInterruptedPreview(b.prompt)
        ||!Number.isFinite(Date.parse(s.updated_at))||at-Date.parse(s.updated_at)<0||at-Date.parse(s.updated_at)>5000
        ||slot(task,'completed_watch_tracking')!==watch||slot(task,'watch_tracking')||slot(task,'paused_watch_tracking')||slot(task,'cursor_tracking')
        ||!t.watch_finished||t.watch_finished.needs_input||w.clear_cancelled||w.clear_gate||s.completion_callback_pending
        ||t.watch_finished.cancelled===true||t.watch_finished.gate_kind||s.gate_tool_name||b.tool_name
        ||!Number.isFinite(Date.parse(t.watch_finished.at))||Date.parse(t.watch_finished.at)>at
        // The hook store carries the completed turn's Stop attention into
        // the next human Submit. The open-gate census still vetoes consent.
        ||s.permission_gates?.length||s.attention_reason&&s.attention_reason!=='stop'
        ||!['todo','done'].includes(t.status))return false;
      const epoch=Object.getOwnPropertyDescriptor(task,EPOCH);
      if(!epoch||!Object.hasOwn(epoch,'value')||epoch.writable!==true||typeof epoch.value!=='string')return false;
      for(const old of pending.values())if(at<old.at||at>=old.expires)cancel(old);
      if(pending.has(t.id))cancel(pending.get(t.id));
      if(pending.size>=64)cancel(pending.values().next().value);
      const ticket=registry.captureDesktopRearm({broker,task,watch,bindingEpoch:epoch.value});if(!ticket)return false;
      p={ticket,task,watch,id:t.id,created:t.created_at,at,expires:at+handoffTtlMs,prompt,promptHash:sha(b.prompt),priorLink:Date.parse(w.linked_at),finishedAt:Date.parse(t.watch_finished.at),attempts:0};
      broker.revokeWatch(watch);run();
      const linked=watch.linked_at;
      if(typeof linked!=='string'||new Date(linked).toISOString()!==linked||Date.parse(linked)<=p.priorLink
        ||Date.parse(linked)<at-1000||Date.parse(linked)>now()||getCurrentTask(t.id)!==task
        ||!same(task,expectedResume(t,w,linked))||!registry.stageDesktopRearm(ticket,{task,watch})){cancel(p);return false;}
      p.after=copy(task);p.watchSlots=WATCH_SLOTS.filter(key=>slot(task,key)===watch);
      p.lastSeenAt=Number.isFinite(seenAt)?seenAt:null;pending.set(p.id,p);return true;
    }catch{cancel(p);return false;}finally{if(!ran)run();}
  }
  // Candidate PID is supplied by parent AFTER the real integration helper parse.
  // It supplies no trusted flags: files, ancestry, root identity and USER bytes
  // are acquired and checked below, with real defaults. Injected kernel/source
  // adapters exist solely for constructed tests, never native qualification.
  function rootFromHelper(p,helperPid,installation,pins,at) {
    const helper=inspectProcess(helperPid),sdk=helper&&inspectProcess(helper.parent_pid),wrapper=sdk&&inspectProcess(sdk.parent_pid),app=wrapper&&inspectProcess(wrapper.parent_pid);
    if(!helper||helper.pid!==helperPid||!sdk||sdk.executable!==installation.native_executable
      ||wrapper?.executable!=='/Applications/Claude.app/Contents/Helpers/disclaimer'||app?.executable!=='/Applications/Claude.app/Contents/MacOS/Claude')return null;
    const sdkStart=Date.parse(sdk.process_start),helperStart=Date.parse(helper.process_start);
    if(!Number.isFinite(sdkStart)||!Number.isFinite(helperStart)||sdkStart>helperStart||helperStart>at)return null;
    const configPath=path.join(installation.directory,'source-private.json'),configFile=ownedFile(configPath,256*1024,true);
    if(configFile.sha256!==pins.config)return null;const c=JSON.parse(configFile.bytes);
    if(helper.executable!==c.node_path||helper.args!==[c.node_path,c.helper_path,'--config',c.config_path].join(' '))return null;
    const native={id:p.watch.session_id,surface:'desktop',version:installation.native_version,cwd:p.watch.workspace_path,root:p.watch.workspace_path};
    const descriptors=discoverSource({home,native,process:sdk,watches:[p.watch],nativeConfigHome:c.native_config_home});
    if(!Array.isArray(descriptors)||descriptors.length!==1)return null;const d=descriptors[0];
    if(d.sdk_pid!==sdk.pid||d.sdk_process_start!==sdk.process_start||d.sdk_session_id!==native.id||d.native_version!==native.version
      ||d.remote_host!==''||d.transcript_path!==p.watch.transcript_path||d.cwd!==native.cwd||d.root!==native.root)return null;
    const source=readClaudeDesktopContextSource({sessionPath:d.session_path,transcriptPath:d.transcript_path,desktopSessionId:d.desktop_session_id,
      sdkSessionId:native.id,cwd:native.cwd,nativeVersion:native.version,nowMs:at});
    if(!source||source.root!==native.root||source.prompt_id!==p.prompt||source.user_sha256!==p.promptHash
      ||source.user_at<=p.priorLink||source.user_at<=p.finishedAt||source.user_at>p.at+1000||p.at-source.user_at>5000)return null;
    const transcript=readOwnedNativeFile(d.transcript_path,16*1024*1024),metadata=readOwnedNativeFile(d.session_path,1024*1024);
    if(!transcript||!metadata||transcript.identity!==source.transcript_file_identity||metadata.identity!==source.session_file_identity)return null;
    const users=transcript.bytes.toString('utf8').split('\n').filter(Boolean).map(JSON.parse).filter(x=>x.uuid===source.user_uuid);
    if(users.length!==1)return null;const row=users[0];
    if(!row||row.type!=='user'||row.message?.role!=='user'||!headers(row,p.watch,p.prompt,true))return null;
    const again=readClaudeDesktopContextSource({sessionPath:d.session_path,transcriptPath:d.transcript_path,desktopSessionId:d.desktop_session_id,
      sdkSessionId:native.id,cwd:native.cwd,nativeVersion:native.version,nowMs:at});
    const afterTranscript=readOwnedNativeFile(d.transcript_path,16*1024*1024),afterMetadata=readOwnedNativeFile(d.session_path,1024*1024);
    if(!again||!same(again,source)||afterTranscript?.sha256!==transcript.sha256||afterMetadata?.sha256!==metadata.sha256)return null;
    return ()=>{
      const a=readOwnedNativeFile(d.transcript_path,16*1024*1024),b=readOwnedNativeFile(d.session_path,1024*1024);
      return !!a&&!!b&&a.identity===transcript.identity&&b.identity===metadata.identity&&a.sha256===transcript.sha256&&b.sha256===metadata.sha256
        &&same(inspectProcess(helperPid),helper)&&same(inspectProcess(sdk.pid),sdk)&&same(inspectProcess(wrapper.pid),wrapper)&&same(inspectProcess(app.pid),app);
    };
  }
  function finalizeFromHelper(task,watch,helperPid) {
    let p;
    try{
      if(!Number.isSafeInteger(helperPid)||helperPid<=1)return false;
      const t=copy(task);p=pending.get(t.id);const at=now();if(!p||p.task!==task||p.watch!==watch||!current(p,at)){cancel(p);return false;}
      if(++p.attempts>20){cancel(p);return false;}const state=registry.inspectDesktopRearm(p.ticket);if(!state){cancel(p);return false;}
      const sourceCurrent=rootFromHelper(p,helperPid,state.installation,state.pins,at);if(!sourceCurrent)return false;
      const epoch=crypto.randomBytes(32).toString('hex');
      const result=registry.commitDesktopRearm(p.ticket,{task,watch,bindingEpoch:epoch,current:()=>current(p,now())&&sourceCurrent()&&passive(p,now())});
      if(!result.ok){cancel(p);return false;}task[EPOCH]=epoch;pending.delete(p.id);return true;
    }catch{cancel(p);return false;}
  }
  return Object.freeze({nativeRearm,finalizeFromHelper,drop(id){cancel(pending.get(id));},close(){closed=true;for(const p of pending.values())cancel(p);},
    pendingFor(task,watch){try{const p=pending.get(copy(task).id);if(!p||p.task!==task||p.watch!==watch)return false;if(!current(p,now())){cancel(p);return false;}return true;}catch{return false;}}});
}
module.exports={createClaudeDesktopContextWindowRearm,expectedResume};
