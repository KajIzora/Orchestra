'use strict';

// Opt-in evidence from the running app, at its input/serving boundaries. This
// observes one disposable task (or, W44, an explicit set of disposable tasks for the
// two-root parallel mechanism capture); it never makes tracking or completion decisions.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
const codeScopes=new AsyncLocalStorage(),scopeCounters=new WeakMap(),productionObservers=new WeakMap(),agyActivities=new WeakMap(),codexQuestionActivities=new WeakMap(),desktopStatsActivities=new WeakMap();
// Private membership/capacity; writable observer properties are never custody.
function observeLocalNativeUsageRecording(observer,payload,guard){return productionObservers.get(observer)?.observeLocalNativeUsage(payload,guard);}
function productionRecordingMembership(observer,taskId){const own=productionObservers.get(observer);return own?.membership(taskId)||null;}
// Distinguish a custom sink from a registered sink which currently ignores this
// task. Only the existing private observer registry establishes that distinction.
function productionRecordingMembershipState(observer,taskId){const own=productionObservers.get(observer);return own?own.membership(taskId):undefined;}
function beginAgyRecordingActivity(observer,taskId){const own=productionObservers.get(observer);return own?.begin(taskId)||null;}
function endAgyRecordingActivity(ticket){const end=agyActivities.get(ticket);if(end){agyActivities.delete(ticket);end();}}
function markProductionRecordingIncomplete(observer,reason){if(reason==='agy-source-capture-unretained')productionObservers.get(observer)?.incomplete(reason);}
// Non-fatal partial evidence for offered-only windows or unretained model scope.
function markPluginModelRecordingPartial(observer){productionObservers.get(observer)?.partial('claude-plugin306-model-source-partial');}
function drainPluginModelRecording(observer,options){return productionObservers.get(observer)?.drainPluginModel(options)||Promise.resolve({complete:true});}
// Only this new call-input gap is partial; observer/cap/source errors stay fatal.
function markAgyCallBoundaryRecordingPartial(observer,taskId){const own=productionObservers.get(observer);if(own?.membership(taskId))own.partial('agy-source-call-boundary-partial');}
// Independent Codex capture tickets: they never authorize native inputs or task changes.
function observeCodexQuestionRecording(observer,payload,guard){return productionObservers.get(observer)?.observeQuestion(payload,guard);}
function beginCodexQuestionRecordingActivity(observer,id){return productionObservers.get(observer)?.beginCodexQuestion(id)||null;}
function endCodexQuestionRecordingActivity(ticket){const end=codexQuestionActivities.get(ticket);if(end){codexQuestionActivities.delete(ticket);end();}}
function markCodexQuestionRecordingPartial(observer){productionObservers.get(observer)?.partial('codex-plugin-question-capture-partial');}
// The closed Desktop stats component has a separate replay and privacy contract.
function desktopStatsRecordingMembership(observer, taskId) {
  const own = productionObservers.get(observer);
  return own?.desktopStats ? own.membership(taskId) : null;
}
function beginDesktopStatsRecordingActivity(observer, id) {
  const own = productionObservers.get(observer);
  return own?.desktopStats ? own.beginDesktopStats(id) : null;
}
function endDesktopStatsRecordingActivity(ticket){const end=desktopStatsActivities.get(ticket);if(end){desktopStatsActivities.delete(ticket);end();}}
function markDesktopStatsRecordingPartial(observer) {
  const own = productionObservers.get(observer);
  if (own?.desktopStats) own.desktopPartial();
}
function observeDesktopStatsRecording(observer, payload, guard) {
  const own = productionObservers.get(observer);
  if (own?.desktopStats) own.observeDesktopStats(payload, guard);
}
function cloudDesktopSettingsRecordingMembership(observer, taskId) {
  const own = productionObservers.get(observer);
  return !!own?.cloudDesktopSettings && own.wantsCloudDesktopSettings(taskId);
}
function observeCloudDesktopSettingsRecording(observer, payload, guard) {
  const own = productionObservers.get(observer);
  if (own?.cloudDesktopSettings) own.observeCloudDesktopSettings(payload,guard);
}
function codeSourceRecordingScope(observer,{task_id,kind},run){
  if(typeof observer!=='function')return run();
  if(!['acquisition','serving'].includes(kind)||typeof task_id!=='string'||!task_id||task_id.length>256)throw Error('Invalid Code recording scope');
  const count=(scopeCounters.get(observer)||0)+1;scopeCounters.set(observer,count);
  return codeScopes.run({observer,task_id,kind,id:'code-scope-'+count,operations:0},run);
}
function currentCodeSourceRecordingScope(observer){const scope=codeScopes.getStore();return scope&&(!observer||scope.observer===observer)?{kind:scope.kind,id:scope.id}:null;}
const KINDS = new Set(['claude-background-source', 'cowork-child-source-input', 'cowork-hook-content-input', 'background-input', 'background-served', 'background-native-source', 'financial-input', 'retained-source-input', 'retained-source-attempt', 'code-source-acquisition-start', 'code-source-acquisition-failed', 'code-source-snapshot-applied', 'code-source-check', 'served-row']);
const hash = value => createHash('sha256').update(value).digest('hex');

/**
 * W44: an explicit set of task ids (two or more distinct, non-empty) for the parallel mechanism capture.
 * Returns the frozen list, or throws. A single task keeps the original `taskId` contract exactly.
 */
function recordingTaskSet(taskIds) {
  const list = Array.isArray(taskIds) ? taskIds : [];
  if (list.length < 2 || list.some(id => typeof id !== 'string' || !id) || new Set(list).size !== list.length)
    throw new Error('Production recording task set requires two or more distinct exact task identities');
  return Object.freeze([...list]);
}

function createProductionRecordingObserver({ file, taskId, taskIds, now = Date.now,
  maxBytes = 32 * 1024 * 1024, maxRows = 20000, maxRowBytes = 512 * 1024, codeSnapshotApplications = false,
  desktopStats = true, cloudDesktopSettings = false } = {}) {
  if(typeof codeSnapshotApplications!=='boolean')throw new Error('Invalid Code application clock recording option');
  if (typeof desktopStats !== 'boolean') throw new Error('Invalid Desktop stats recording option');
  if (typeof cloudDesktopSettings !== 'boolean' || cloudDesktopSettings && taskIds !== undefined)
    throw new Error('Cloud desktop settings recording requires one exact task');
  // Exactly one identity form: one task (unchanged) or an explicit set (each row keeps its own task id).
  if (taskIds !== undefined && taskId) throw new Error('Production recording takes one task or one explicit task set, not both');
  const set = taskIds !== undefined ? recordingTaskSet(taskIds) : null;
  if (!file || (!set && !taskId)) throw new Error('Production recording requires a file and exact task identity');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const fd = fs.openSync(file, 'wx', 0o600);
  const statusFile = file + '.status.json';
  let rows = 0, bytes = 0, lastHash = null, error = null, closed = false, codeCheckOrdinal=0,observing=0,pendingAgy=0,pendingCodexQuestion=0,pendingDesktopStats=0,pendingPluginModel=0,partialReason=null;
  let cloudSettingsPublished = false;
  const pluginModelPublications=new Map(),pluginModelWaiters=new Set();
  const pluginModelChanged=()=>{for(const resolve of pluginModelWaiters)resolve();pluginModelWaiters.clear();};
  async function drainPluginModel({timeoutMs=15000}={}){
    const deadline=performance.now()+Math.max(0,Math.min(15000,Number(timeoutMs)||0));
    while(pendingPluginModel&&!closed&&!error){
      const left=deadline-performance.now();if(left<=0)return {complete:false,reason:'acquisition-drain-timeout'};
      await new Promise(resolve=>{let timer;const done=()=>{clearTimeout(timer);pluginModelWaiters.delete(done);resolve();};pluginModelWaiters.add(done);timer=setTimeout(done,left);});
    }
    return pendingPluginModel||pluginModelPublications.size||error?{complete:false,reason:'acquisition-drain-failed'}:{complete:true};
  }
  const status = () => ({ version: 1, ...(set ? { task_ids: [...set] } : { task_id: taskId }), rows, bytes, last_sha256: lastHash,
    closed, complete: closed && !error && !partialReason, error:error||partialReason, limits: { max_bytes:maxBytes, max_rows:maxRows, max_row_bytes:maxRowBytes } });
  const saveStatus = () => fs.writeFileSync(statusFile, JSON.stringify(status()) + '\n', { mode: 0o600 });
  saveStatus();
  const owned = set ? new Set(set) : null;
  const observe = (kind, payload, codexGuard = null,guardReason='codex-plugin-question-capture-partial') => {
    if (closed || error || !KINDS.has(kind) || (owned ? !owned.has(payload?.task_id) : payload?.task_id !== taskId)) return;
    try {
      observing++;
      // SSH tracking was removed (2026-11-18): no SSH plug-in model publication is recorded, so a served plug-in row
      // that carries an SSH registered header always leaves the recording partial.
      if(kind==='served-row'&&payload.row?.provider==='claude'&&payload.row.surface==='plugin'&&payload.registered_task_header?.source==='ssh'){
        if(!partialReason)partialReason='claude-plugin306-model-source-partial';
      }
      if(['retained-source-input','retained-source-attempt','served-row','code-source-acquisition-start','code-source-acquisition-failed','code-source-check'].includes(kind)){
        const scope=codeScopes.getStore(),own=scope?.task_id===payload.task_id;
        if(kind==='code-source-acquisition-start'){payload={...payload,operation_scope:own?{kind:scope.kind,id:scope.id}:null};}
        else if(kind==='code-source-check'){payload={...payload,check_ordinal:++codeCheckOrdinal,operation_scope:own?{kind:scope.kind,id:scope.id,ordinal:++scope.operations}:null};}
        else if(own)payload={...payload,operation_scope:{kind:scope.kind,id:scope.id,operations:scope.operations}};
      }
      const body = JSON.stringify({ version: 1, seq: rows + 1, kind,
        observed_at_ms: now(), task_id: owned ? payload.task_id : taskId, payload });
      if(codexGuard&&(closed||error||!codexGuard())){if(!partialReason)partialReason=guardReason;saveStatus();return;}
      const line = JSON.stringify({ ...JSON.parse(body), sha256: hash(body) }) + '\n';
      const size = Buffer.byteLength(line);
      if (rows >= maxRows || size > maxRowBytes || bytes + size > maxBytes) {
        error = 'recording-limit-exceeded'; saveStatus(); return;
      }
      fs.writeSync(fd, line);
      rows += 1; bytes += size; lastHash = hash(body);
    } catch (cause) {
      error = 'recording-write-failed';
      try { saveStatus(); } catch {}
    }finally{observing--;}
  };
  const observeCloudDesktopSettings = (payload, guard) => {
    if (cloudSettingsPublished || payload?.task_id !== taskId || typeof guard !== 'function') return;
    const before = rows;
    observe('retained-source-input',payload,guard,'claude-cloud-visible-settings-capture-partial');
    cloudSettingsPublished = rows === before + 1;
  };
  productionObservers.set(observe,{
    drainPluginModel,
    desktopStats,cloudDesktopSettings,observeCloudDesktopSettings,
    wantsCloudDesktopSettings:id=>!closed&&!error&&!cloudSettingsPublished&&id===taskId,observeLocalNativeUsage:(payload,guard)=>{if(typeof guard==='function')observe('retained-source-input',payload,guard,'claude-local-native-usage-capture-partial');},desktopPartial:()=>{if(!closed){if(!partialReason)partialReason='claude-desktop-local-stats-capture-partial';try{saveStatus();}catch{}}},observeDesktopStats:(payload,guard)=>{if(typeof guard==='function')observe('retained-source-input',payload,guard,'claude-desktop-local-stats-capture-partial');},beginDesktopStats:id=>{if(closed||error||(owned?!owned.has(id):id!==taskId))return null;const t=Object.freeze({});pendingDesktopStats++;desktopStatsActivities.set(t,()=>{pendingDesktopStats--;});return t;},observeQuestion:(payload,guard)=>{if(typeof guard==='function')observe('background-native-source',payload,guard);},beginCodexQuestion:id=>{if(closed||error||(owned?!owned.has(id):id!==taskId))return null;const t=Object.freeze({});pendingCodexQuestion++;codexQuestionActivities.set(t,()=>{pendingCodexQuestion--;});return t;},partial:reason=>{if(!partialReason)partialReason=reason;try{saveStatus();}catch{}},begin:id=>{if(closed||error||(owned?!owned.has(id):id!==taskId))return null;const ticket=Object.freeze({});pendingAgy++;agyActivities.set(ticket,()=>{pendingAgy--;});return ticket;},membership:id=>(!closed&&!error&&(owned?owned.has(id):id===taskId))
    ?Object.freeze({remaining_bytes:Math.max(0,maxBytes-bytes),remaining_rows:Math.max(0,maxRows-rows),max_row_bytes:maxRowBytes,writing:observing>0}):null,
    incomplete:reason=>{if(!error)error=reason;try{saveStatus();}catch{}}});
  observe.codeSourceChecks = true;
  observe.codeSourceApplications = codeSnapshotApplications;
  observe.status = status;
  observe.close = (options = {}) => {
    if (closed) return status();
    if(!options||typeof options!=='object'||Array.isArray(options)||require('node:util').types.isProxy(options)||Reflect.ownKeys(options).some(key=>key!=='incompleteReason')
      ||Object.hasOwn(options,'incompleteReason')&&!Object.hasOwn(Object.getOwnPropertyDescriptor(options,'incompleteReason'),'value'))throw new Error('Invalid production recording closure');
    const reason=Object.getOwnPropertyDescriptor(options,'incompleteReason')?.value;
    if(reason!==undefined&&!['acquisition-drain-timeout','acquisition-drain-failed','process-exit-before-drain','code-source-capture-unretained','agy-source-capture-unretained'].includes(reason))throw new Error('Invalid production recording closure reason');
    if(reason&&!error)error=reason;
    if(pendingAgy&&!error)error='agy-source-capture-unretained';
    if(pendingCodexQuestion&&!error)error='codex-plugin-question-capture-unretained';
    if(pendingDesktopStats&&!error)error='claude-desktop-local-stats-capture-unretained';
    if((pendingPluginModel||pluginModelPublications.size)&&!error)error='claude-plugin-model-capture-unretained';
    closed = true;pluginModelChanged();
    try { fs.closeSync(fd); } catch { error = 'recording-close-failed'; }
    try { saveStatus(); } catch { error = 'recording-status-write-failed'; }
    return status();
  };
  return observe;
}

// Capture capacity is explicit and bounded. These options change only how
// much original evidence can be retained; overflow still fails the recording.
const ENV_LIMITS = Object.freeze({
  ORCHESTRA_RECORDING_MAX_BYTES: { option:'maxBytes', fallback:32*1024*1024, ceiling:512*1024*1024 },
  ORCHESTRA_RECORDING_MAX_ROWS: { option:'maxRows', fallback:20000, ceiling:20000 },
  ORCHESTRA_RECORDING_MAX_ROW_BYTES: { option:'maxRowBytes', fallback:512*1024, ceiling:8*1024*1024 },
});
const DEFAULT_MAX_MIB = 32, MAX_MAX_MIB = 512;
function boundedRecordingLimit(env, key) {
  const { fallback, ceiling } = ENV_LIMITS[key], raw = env[key];
  if (raw === undefined) return fallback;
  if (typeof raw !== 'string' || !/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) <= 0 || Number(raw) > ceiling)
    throw new Error('Invalid bounded production recording limit: ' + key);
  return Number(raw);
}
// Both capacity spellings remain supported. Explicit settings must agree; neither silently overrides the other.
// An empty MAX_MIB retains its original meaning (unset), while MAX_BYTES keeps its stricter original validation.
function recordingMaxBytes(env = process.env) {
  const bytes = boundedRecordingLimit(env, 'ORCHESTRA_RECORDING_MAX_BYTES');
  const raw = env.ORCHESTRA_RECORDING_MAX_MIB;
  if (raw === undefined || raw === '') return bytes;
  const mib = Number(raw);
  if (!/^\d+$/.test(String(raw).trim()) || !Number.isSafeInteger(mib) || mib < DEFAULT_MAX_MIB || mib > MAX_MAX_MIB)
    throw new Error(`ORCHESTRA_RECORDING_MAX_MIB must be a whole number of MiB from ${DEFAULT_MAX_MIB} to ${MAX_MAX_MIB}`);
  const mibBytes = mib * 1024 * 1024;
  if (env.ORCHESTRA_RECORDING_MAX_BYTES !== undefined && bytes !== mibBytes)
    throw new Error('Conflicting production recording limits: ORCHESTRA_RECORDING_MAX_BYTES and ORCHESTRA_RECORDING_MAX_MIB must specify the same capacity');
  return mibBytes;
}
function recordingLimitsFromEnvironment(env) {
  for(const key of Object.keys(env))if(key.startsWith('ORCHESTRA_RECORDING_MAX_')&&key!=='ORCHESTRA_RECORDING_MAX_MIB'&&!Object.hasOwn(ENV_LIMITS,key))throw new Error('Unknown production recording limit: '+key);
  const limits = { maxBytes: recordingMaxBytes(env) };
  for (const [key, { option }] of Object.entries(ENV_LIMITS))
    if (option !== 'maxBytes') limits[option] = boundedRecordingLimit(env, key);
  if(limits.maxRowBytes>limits.maxBytes)throw new Error('Production recording row limit exceeds total limit');
  return limits;
}

function recordingObserverFromEnvironment(env = process.env) {
  if (!env.ORCHESTRA_RECORDING_PATH) return null;
  const data = path.resolve(env.ORCHESTRA_DATA_DIR || '');
  const stable = path.join(os.homedir(), '.orchestra', 'stable');
  const identity = file => { try { return fs.realpathSync(file); } catch { return path.resolve(file); } };
  if (!env.ORCHESTRA_DATA_DIR || identity(data) === identity(stable)
    || identity(data) === identity(path.join(os.homedir(), '.agent-task-tracker'))
    || String(env.PORT || '') === '47824'
    || !['127.0.0.1', 'localhost', '::1'].includes(env.HOST || '127.0.0.1')) {
    throw new Error('Production recording requires disposable data and a loopback non-stable server');
  }
  // The dedicated one-entry Desktop stats component cannot be projected by
  // the generic app trace reader. Leave its raw source observer off unless
  // the caller is capturing that component explicitly.
  const desktopStatsFlag = env.ORCHESTRA_RECORDING_DESKTOP_STATS;
  if (desktopStatsFlag !== undefined && !['0', '1'].includes(desktopStatsFlag)) {
    throw new Error('ORCHESTRA_RECORDING_DESKTOP_STATS must be 0 or 1');
  }
  const desktopStats = desktopStatsFlag === '1';
  const cloudDesktopSettingsFlag = env.ORCHESTRA_RECORDING_CLOUD_DESKTOP_SETTINGS;
  if (cloudDesktopSettingsFlag !== undefined && !['0', '1'].includes(cloudDesktopSettingsFlag)) {
    throw new Error('ORCHESTRA_RECORDING_CLOUD_DESKTOP_SETTINGS must be 0 or 1');
  }
  const cloudDesktopSettings = cloudDesktopSettingsFlag === '1';
  if (cloudDesktopSettings && (!env.ORCHESTRA_RECORDING_TASK_ID || env.ORCHESTRA_RECORDING_TASK_IDS !== undefined))
    throw new Error('Cloud desktop settings recording requires one exact task');
  // W44: ORCHESTRA_RECORDING_TASK_IDS=A,B records an explicit set (the parallel mechanism capture's two
  // pre-created tasks); it never combines with ORCHESTRA_RECORDING_TASK_ID.
  if (env.ORCHESTRA_RECORDING_TASK_IDS !== undefined) {
    if (env.ORCHESTRA_RECORDING_TASK_ID) throw new Error('Set ORCHESTRA_RECORDING_TASK_ID or ORCHESTRA_RECORDING_TASK_IDS, not both');
    return createProductionRecordingObserver({ file: path.resolve(env.ORCHESTRA_RECORDING_PATH),
      taskIds: String(env.ORCHESTRA_RECORDING_TASK_IDS).split(',').map(id => id.trim()),
      codeSnapshotApplications:true, desktopStats, ...recordingLimitsFromEnvironment(env) });
  }
  return createProductionRecordingObserver({ file: path.resolve(env.ORCHESTRA_RECORDING_PATH),
    taskId: env.ORCHESTRA_RECORDING_TASK_ID, codeSnapshotApplications:true, desktopStats, cloudDesktopSettings, ...recordingLimitsFromEnvironment(env) });
}

module.exports = { drainPluginModelRecording, cloudDesktopSettingsRecordingMembership, observeCloudDesktopSettingsRecording, observeLocalNativeUsageRecording, desktopStatsRecordingMembership, beginDesktopStatsRecordingActivity,endDesktopStatsRecordingActivity,markDesktopStatsRecordingPartial,observeDesktopStatsRecording, observeCodexQuestionRecording, beginCodexQuestionRecordingActivity, endCodexQuestionRecordingActivity, markCodexQuestionRecordingPartial, markAgyCallBoundaryRecordingPartial, markPluginModelRecordingPartial, beginAgyRecordingActivity, endAgyRecordingActivity, productionRecordingMembership, productionRecordingMembershipState, markProductionRecordingIncomplete, createProductionRecordingObserver, recordingObserverFromEnvironment, codeSourceRecordingScope, currentCodeSourceRecordingScope, recordingTaskSet, recordingMaxBytes, DEFAULT_MAX_MIB, MAX_MAX_MIB };
