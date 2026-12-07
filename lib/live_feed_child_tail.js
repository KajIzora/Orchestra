'use strict';


/*
 * live_feed_child_tail.js — SubagentFeedParity Lane 1 (Item 2) shared LIVE per-child transcript tail.
 *
 * The LIVE analog of the offline createChildTranscriptReplayAdapter (lib/live_feed_child_transcript.js).
 * It is SOURCE PLUMBING, not new serving logic: an offset-tracked forward file tail, LRU-bounded,
 * debounced per child, fail-safe and path-allowlisted. It honors an enabled() off-switch and feeds
 * the shared extractors and applyChildFacts. Modeled on the Codex per-child worker-rollout tail (live_feed_codex_notes.js
 * childStates/pumpChildren), generalized so claude/agy (and any transcript-writing child platform)
 * share ONE tail parameterized by a platform `discover(taskId, wt)` + `extract(entries, meta)` + `mode`.
 *
 * INCREMENTAL BY CONSTRUCTION: each poll reads only a child's NEW records (byte-offset forward from
 * the start, so the header records at the top are never skipped) and feeds ONLY those to the extractor.
 * A child's header/model records appear once (top of file → first batch), notes appear once (new bytes
 * only), and done fires once (the terminal record's batch) — so applyChildFacts, which is otherwise a
 * one-shot, composes correctly across polls (empty header/notes on later polls ⇒ no re-emit; the
 * stop/observe guards prevent doubling). Reuses readChildRolloutForward (the codex forward reader).
 *
 * The two live adapters exported here:
 *   - createClaudeChildLiveTail: ENRICH. Discovers ring/roster-corroborated child ids, derives each
 *     child transcript (subagents/agent-<id>.jsonl) + sibling meta.json from the parent watch's own
 *     transcript_path (Lane 0's documented layout), and tails them. The corroboration guard stays the
 *     single authority — an uncorroborated id is never tailed and never served.
 *   - createAgyChildLiveTail: ADMIT. Discovers children from the parent's INVOKE_SUBAGENT tree
 *     (lib/antigravity_subagents.parseSubAgentChildren), resolves each child's brain-dir
 *     transcript_full.jsonl, and tails it. The child's own on-disk transcript is the authority (agy
 *     hooks carry no agent_id). The summaries-db is FALSIFIED and referenced nowhere.
 */

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');

const { wrapNonOverlapping } = require('./poll_guard');
const { readChildRolloutForward } = require('./live_feed_codex_notes');
const { applyChildFacts, claudeBootstrapPrompt, claudeChildFactsFromRecords, agyChildFactsFromRecords, agyChildQueryFingerprint, agyChildCompletionAt, agyChildSnapshotAt, agyChildActivityState, agyChildPermissionClosedAt, agyChildQuestionEventsFromHookRows, rememberAgyChildQuestionSource, agyParentMessage, agyParentOpenedChildTurn, rememberAgyChildNativeModelSource, agyChildNativeModelFromHookRows } = require('./live_feed_child_transcript');
const { genericChildReceiptDeclarations, parseSubAgentChildren } = require('./antigravity_subagents');
const { clampBlock, clamp, CAPS, rawEventMatchesWatch, rawEventName, stripUserRequestXml } = require('./live_turn_normalizer');
const { agyNativeTerminalText } = require('./live_agy_tail_adapter');
const { agyStepOrderedRecords } = require('./agy_transcript_order');
const { nativeRange } = require('./agy_native_tool_completion');
const { captureAgyChildQuestionContinuity, restoreAgyChildQuestionContinuity, agySubagentDeclarations } = require('./agy_child_question_continuity');
const { normalizeAgyHookBody } = require('./antigravity_hook_signals');
const { DEFAULT_MAX: HOOK_JOURNAL_MAX } = require('./hook_event_log');
const { agyDataRootFromPath, agyLocalWatchFrontendKind } = require('./agy_frontend');
const { agyBackgroundScope, agyChildCensusScopes, agyWatchReceiptTranscript, agyWatchLinkEpoch } = require('./agy_background_tasks');
const { nativeDigest } = require('./agy_parent_invocation_reconciliation');
const {
  AGY_APP_PARENT_TRAJECTORY_SOURCES, AGY_APP_CHILD_TRAJECTORY_SOURCES,
  appPermissionDbStamp, readAppPermissionDbRows, readAppPermissionTrajectorySource,
} = require('./agy_app_permission_db');
const { agyAppPermissionRowSignal, agyPayloadToolCall, agyPermissionEpisodeId, readAgyDbRowsWithImmutableFallback } = require('./antigravity_cli_tracker');
const { AGY_TERMINAL_STEP_STATUSES, AGY_USER_INPUT_STEP_TYPE } = require('./agy_browser_subagent_gate');

const clampStop = (t) => clampBlock(String(t || ''), CAPS.stopText);

const DEFAULT_TTL_MS = 1000; // per-child debounce inside the ~2s poll cadence (codex parity)
const DEFAULT_MAX_DELTA_BYTES = 512 * 1024; // per-poll forward read cap
const DEFAULT_MAX_TASKS = 100; // LRU base (× 8 for the per-child map — a task can host several kids)
// How long a resumed child question gate waits for its own answer row (W63; live B02 wrote it about 4 s late).
const AGY_CHILD_ANSWER_WAIT_MS = 10 * 60 * 1000;

/** Record → abs-ms: claude uses `timestamp`, agy uses `created_at`; tolerate `t_iso`. 0 when absent. */
function defaultRecordTime(record) {
  const t = Date.parse((record && (record.timestamp || record.created_at || record.t_iso)) || '');
  return Number.isFinite(t) ? t : 0;
}

// Only carried Claude content proof reads a complete prefix, bounded to 2MiB per poll.
// No bytes persist in state: retain length+SHA only. Larger sources cannot carry Handback pairs.
const CLAUDE_HANDBACK_PREFIX_MAX_BYTES = 2 * 1024 * 1024;
async function claudeChildPrefix(file, length, identity) {
  if (!Number.isSafeInteger(length) || length<0 || length>CLAUDE_HANDBACK_PREFIX_MAX_BYTES) return null;
  const handle=await fsp.open(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
  try {
    const before=await handle.stat();
    if(!before.isFile() || `${before.dev}:${before.ino}`!==identity || before.size<length) return null;
    const bytes=Buffer.alloc(length);let offset=0;
    while(offset<length){const r=await handle.read(bytes,offset,length-offset,offset);if(!r.bytesRead)return null;offset+=r.bytesRead;}
    const after=await handle.stat(),current=await fsp.lstat(file);
    const stamp=s=>[s.dev,s.ino,s.size,s.mode,s.uid,s.mtimeMs,s.ctimeMs].join(':');
    if(stamp(before)!==stamp(after) || stamp(after)!==stamp(current))return null;
    return {bytes,sha256:require('node:crypto').createHash('sha256').update(bytes).digest('hex'),signature:stamp(after),size:after.size,before,after,pathAfter:current};
  } finally {await handle.close();}
}

/**
 * Generic LIVE per-child transcript tail. Options:
 *   ring        the shared live_turn_ring (append target)
 *   discover    (taskId, wt) => [{ childId, transcriptPath, metaPath? }]  (sync, fail-safe)
 *   extract     (entries:[{absMs,record}], meta) => facts  (the shared per-platform extractor)
 *   mode        'enrich' | 'admit'  (passed to applyChildFacts)
 *   assertPath  (p, homeDir, state) => resolvedPath  (path-allowlist; throw ⇒ that child is skipped)
 *   readMeta    (resolvedMetaPath, state) => Promise<meta>  (optional; claude sibling meta.json)
 *   readRemote  (resolvedPath, offset, { maxBytes, state }) => { lines, nextOffset } (optional)
 *   acceptRecord (record, state) => bool (optional identity filter before extraction)
 *   doneWhen    (path, state) => true | {doneMs} | {state, stateMs} | null (external lifecycle source)
 *   reanchor    (state, resolvedPath) => void (optional, local files only, before each read: a platform whose native
 *               writer rewrites its closing record when the same child is resumed re-anchors the offset and re-arms done)
 *   recordTime  (record) => absMs  (default: timestamp/created_at/t_iso)
 *   enabled     bool | () => bool  (default: env flag when `envFlag` given, else true)
 *   envFlag     env var name for the default off-switch
 *   homeDir, now, ttlMs, maxBytes, maxTasks
 */
function createChildTranscriptLiveTail(options = {}) {
  const ring = options.ring || null;
  const discover = typeof options.discover === 'function' ? options.discover : () => [];
  const extract = typeof options.extract === 'function' ? options.extract : null;
  const mode = options.mode === 'admit' ? 'admit' : 'enrich';
  const assertPath = typeof options.assertPath === 'function' ? options.assertPath : ((p) => p);
  const readMeta = typeof options.readMeta === 'function' ? options.readMeta : null;
  const readRemote = typeof options.readRemote === 'function' ? options.readRemote : null;
  const acceptRecord = typeof options.acceptRecord === 'function' ? options.acceptRecord : () => true;
  const doneWhen = typeof options.doneWhen === 'function' ? options.doneWhen : null; // external done (cursor turn_ended)
  const reanchor = typeof options.reanchor === 'function' ? options.reanchor : null; // resumed-child re-arm (cursor)
  const recordTime = typeof options.recordTime === 'function' ? options.recordTime : defaultRecordTime;
  const homeDir = options.homeDir || os.homedir();
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs >= 0 ? options.ttlMs : DEFAULT_TTL_MS;
  const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : DEFAULT_MAX_DELTA_BYTES;
  const maxTasks = Number.isInteger(options.maxTasks) && options.maxTasks > 0 ? options.maxTasks : DEFAULT_MAX_TASKS;
  const enabledOpt = options.enabled;
  const envFlag = typeof options.envFlag === 'string' ? options.envFlag : '';
  const metadataCapture = require('./claude_child_metadata_observation');
  const metadataObserver = typeof options.recordingObserver === 'function' ? options.recordingObserver : null;
  let metadataOperation = 0;

  function enabled() {
    if (typeof enabledOpt === 'function') return !!enabledOpt();
    if (typeof enabledOpt === 'boolean') return enabledOpt;
    if (envFlag) return !/^(0|false|no|off)$/i.test(String(process.env[envFlag] || '').trim());
    return true;
  }

  /** @type {Map<string, object>} `${taskId}\0${childId}` → per-child tail state. Map = LRU. */
  const childStates = new Map();
  const keyOf = (t, c) => `${String(t || '')}\0${String(c || '')}`;

  function evictLru() {
    while (childStates.size > maxTasks * 8) {
      const oldest = childStates.keys().next().value;
      if (oldest === undefined) break;
      childStates.delete(oldest);
    }
  }

  const watchIdentity = wt => JSON.stringify([wt && wt.kind, wt && wt.provider, wt && wt.source, wt && wt.host,
    wt && wt.session_id, wt && wt.transcript_path, wt && wt.projects_root, wt && wt.linked_at]);

  function ensureChild(taskId, child, watchKey = '', watchTracking = null, task = null) {
    const recordingTask=task,ownTaskBound=typeof options._agyOwnTaskBinding==='function'?options._agyOwnTaskBinding(watchTracking):options._agyOwnTaskBinding===true;
    if (extract !== claudeChildFactsFromRecords) task = null;
    const k = keyOf(taskId, child.childId);
    let s = childStates.get(k);
    const ringEntry = ring && ring.ensure(taskId);
    if (s && (s.path !== child.transcriptPath || s.nestedParentage?.binding !== child.nestedParentage?.binding || s.watchKey !== watchKey || s.ringEntry !== ringEntry || s.ringTurn !== ringEntry?.turn_id || s.task !== task || s.task && s.watchTracking !== watchTracking || ownTaskBound && (s.ownSourceTask!==recordingTask || s.watchTracking!==watchTracking))) {
      childStates.delete(k); s = null; // re-linked task/host/session/path → fresh
    }
    if (!s) {
      s = {
        taskId: String(taskId),
        ringTurn: ringEntry?.turn_id,
        childId: String(child.childId),
        host: child.host || '',
        parentSessionId: child.parentSessionId || '',
        parentTracking: child.parentTracking || null,
        nestedParentage: child.nestedParentage || null,
        completionTracking: child.completionTracking || null,
        watchKey,
        watchTracking,
        task, taskGeneration:task?.created_at,
        ownSourceTask:recordingTask, ownSourceBirth:recordingTask?.created_at,
        ringEntry,
        path: child.transcriptPath,
        metaPath: child.metaPath || '',
        offset: 0, // FORWARD from the start so the header is never skipped
        meta: null, // null = not read yet; undefined = read-attempted/none
        headerApplied: false, // header/model emitted once (later polls carry the same model per record)
        lastRecordMs: 0, // max record ts seen (the done anchor for an external-done platform)
        lastStopText: '', // most recent narration (the child's stop text when it closes)
        doneEmitted: false, // external-done (doneWhen) fired once
        lastExternalStateMs: -Infinity,
        lastReadAt: -Infinity,
        lastPumpAt: -Infinity,
        tail: null,
      };
      const run = wrapNonOverlapping(async () => {
        const count = await childTailOnce(taskId, child.childId);
        const request = currentPluginWakeRequest(s);
        if (!request?.retry || childStates.get(k) !== s) return count;
        request.retry = false;
        try { return count + await childTailOnce(taskId, child.childId); }
        finally { if (s.pendingPluginWake === request) delete s.pendingPluginWake; }
      });
      s.tail = () => {
        if (s.pending) return s.pending;
        const operation = run();s.pending = operation;
        const clear = () => { if (s.pending === operation) s.pending = null; };
        operation.then(clear, clear);
        return operation;
      };
      s.tail.isInFlight = run.isInFlight;
      childStates.set(k, s);
      evictLru();
    } else {
      childStates.delete(k);
      childStates.set(k, s); // LRU touch
    }
    if(typeof options._agyRecordingScopeFor==='function')try{s.agyRecordingScope=options._agyRecordingScopeFor(recordingTask,watchTracking)||null;}catch{s.agyRecordingScope=null;}
    return s;
  }

  async function childTailOnce(taskId, childId) {
    const s = childStates.get(keyOf(taskId, childId));
    if (!s || !ring || !extract) return 0;
    let agyRecordingActivity=null;
    try{agyRecordingActivity=options._agyRecordingBegin?.(s)||null;}catch{}
    try{
    let resolved;
    const isCurrent = () => enabled() && childStates.get(keyOf(taskId, childId)) === s && ring.ensure(taskId) === s.ringEntry && s.ringEntry?.turn_id === s.ringTurn && watchIdentity(s.watchTracking) === s.watchKey && (!s.task || s.task.created_at===s.taskGeneration && (s.task.watch_tracking||s.task.cursor_tracking||s.task.paused_watch_tracking||(s.task.watch_finished?s.task.completed_watch_tracking:null)||s.task.completed_watch_tracking?.clear_cancelled&&s.task.completed_watch_tracking)===s.watchTracking) && (!s.nestedParentage || options._agyNestedCurrent?.(s));
    if (!isCurrent()) return 0;
    currentPluginWakeRequest(s);
    try { resolved = assertPath(s.path, homeDir, s); } catch { return 0; }
    if (!resolved) return 0;
    // Sibling meta (claude) — read once, before the first header-bearing batch is applied.
    if (readMeta && s.meta === null) {
      if (s.metaPath) {
        try { s.meta = await readMeta(assertPath(s.metaPath, homeDir, s), s);delete s.claudeMetaMissing; }
        catch(error) { s.meta = undefined;s.claudeMetaMissing=error?.code==='ENOENT'
          &&require('./claude_cli310_fork_metadata').local(s.watchTracking); }
      } else {
        s.meta = undefined;
      }
    }
    let childFile;
    if (extract === claudeChildFactsFromRecords && !s.host) {
      try { childFile=await fsp.stat(resolved); } catch { return 0; }
      if (!isCurrent()) return 0;
      const identity=`${childFile.dev}:${childFile.ino}`;
      if (s.claudeFileIdentity && (identity!==s.claudeFileIdentity || childFile.size<s.offset)) {
        s.offset=0;delete s.claudeHandback;delete s.claudeHandbackPrefix;delete s.claudeMetadataRound;delete s.claudeCwd;delete s.metadataLevelKey;delete s.metadataReadReceipt;s.meta=null;s.headerApplied=false;
        delete s.forkBootstrapUuid;
      }
      s.claudeFileIdentity=identity;
    }
    if (reanchor && !s.host) {
      try { await reanchor(s, resolved); } catch { /* fail-safe: an unreadable source keeps the committed offset */ }
      if (!isCurrent()) return 0;
    }
    const readOffsetBefore=s.offset;
    let res,metadataPrefix;
    if (!isCurrent()) return 0;
    try {
      res = s.host
        ? (readRemote && await readRemote(resolved, s.offset, { maxBytes, state: s }))
        : s.nestedParentage ? options._agyNestedRead?.(resolved, s, maxBytes)
          : await readChildRolloutForward(resolved, s.offset, { maxBytes });
    } catch { return 0; }
    // A read can finish after relink/drop. Never append its bytes to a replacement binding.
    if (!res || !isCurrent()) return 0;
    if (childFile) {
      let after;try {after=await fsp.stat(resolved);}catch{return 0;}
      if (!isCurrent()) return 0;
      if (`${after.dev}:${after.ino}`!==s.claudeFileIdentity || after.size<childFile.size) {
        s.offset=0;delete s.claudeHandback;return 0;
      }
    }
    if (extract === claudeChildFactsFromRecords && res.nextOffset < s.offset) delete s.claudeHandback;
    if (extract===claudeChildFactsFromRecords) {
      const pendingWake=currentPluginWakeRequest(s);
      const forceWakePrefix=pendingWake?.forcePrefix===true;
      if (forceWakePrefix) pendingWake.forcePrefix=false;
      const wantsPrefix=s.forkMetadataSeen===true
        || forceWakePrefix || !!s.pluginWakeProbe
        || (res.lines || []).some(line=>String(line).trim())
        || s.claudeHandback?.completed.length && ring.subagentSnapshot(taskId).some(a=>a.id===childId&&a.state==='done')
          && !s.ringEntry.events.findLast(e=>e.agent_id===childId&&e.kind==='stop')?.text;
      if (wantsPrefix) {
        let prefix;
        try { prefix = await claudeChildPrefix(resolved, res.nextOffset, s.claudeFileIdentity); } catch { return 0; }
        if (!isCurrent()) return 0;
        if (!prefix) {
          if(res.nextOffset<=CLAUDE_HANDBACK_PREFIX_MAX_BYTES){
            s.offset=0;delete s.claudeHandback;delete s.claudeHandbackPrefix;return 0;
          }
          // Over-bound source retains legacy notes but cannot carry Handback text.
          s.claudeHandback={round:'',calls:new Map(),completed:[],invalid:new Set(),invalidSource:true};
          delete s.claudeHandbackPrefix;
        } else {
          const prior=s.claudeHandbackPrefix;
          const priorHash=prior && require('node:crypto').createHash('sha256')
            .update(prefix.bytes.subarray(0,prior.length)).digest('hex');
          if (prior && (prior.length>prefix.bytes.length || priorHash!==prior.sha256)) {
            s.offset=0;delete s.claudeHandback;delete s.claudeHandbackPrefix;
            delete s.claudeMetadataRound;delete s.claudeCwd;delete s.metadataLevelKey;delete s.metadataReadReceipt;s.meta=null;s.headerApplied=false;
            return 0; // next poll independently parses the complete replacement; never borrow old calls
          }
          res={...res,lines:prefix.bytes.subarray(s.offset).toString('utf8').split('\n')};
          s.claudeHandbackPrefix={length:prefix.bytes.length,sha256:prefix.sha256};
          metadataPrefix=prefix;
        }
      }
    }
    // Fallback stamp for timestamp-less records (cursor transcripts carry no per-record ts): the poll
    // time — the honest "observed now" for a live snapshot. Platforms with real record timestamps
    // (claude timestamp / agy created_at) never hit this.
    const fallbackMs = typeof now === 'function' ? now() : Date.now();
    const entries = [];
    for (const line of res.lines || []) {
      const t = typeof line === 'string' ? line.trim() : '';
      if (!t) continue;
      let record; try { record = JSON.parse(t); } catch { if(extract===claudeChildFactsFromRecords)entries.push({record:null,absMs:fallbackMs});continue; }
      if (!acceptRecord(record, s)) {if(extract===claudeChildFactsFromRecords)entries.push({record:null,absMs:fallbackMs});continue;}
      let absMs = recordTime(record);
      if (!Number.isFinite(absMs) || absMs <= 0) absMs = fallbackMs;
      if (absMs > s.lastRecordMs) s.lastRecordMs = absMs;
      entries.push({ absMs, record });
    }
    s.offset = res.nextOffset;
    let forkPromptEntries;
    if(metadataPrefix && s.task && metadataPrefix.size===metadataPrefix.bytes.length && isCurrent()) {
      const captured=metadataPrefix,stamp=st=>[st.dev,st.ino,st.size,st.mode,st.uid,st.mtimeMs,st.ctimeMs].join(':');
      const operationId='child-meta-'+(++metadataOperation),record=(input)=>metadataCapture.record(metadataObserver,s,input);
      let captureReady=false;
      const physicalCurrent = () => {
        let st=null,real=null,current=false;try{st=fs.lstatSync(resolved);if(isCurrent()&&st.isFile()&&!st.isSymbolicLink()&&st.uid===process.getuid()&&!(st.mode&0o022)){real=fs.realpathSync(resolved);current=real===resolved&&stamp(st)===captured.signature;
          // The admitted child Start can arrive just before its native USER is
          // appended. Reuse this exact physical check; an observed same-file
          // growth can request one early read, never a wake or a new source.
          const request=!current&&real===resolved&&st.dev===captured.after.dev&&st.ino===captured.after.ino
            &&st.size>captured.size&&currentPluginWakeRequest(s);
          if(request&&!request.retried)request.appendChanged=true;
        }}catch{/* original unavailable source */}if(captureReady)record({phase:'check',operation_id:operationId,at_ms:now(),stat:st?metadataCapture.stat(st):null,realpath:real,current});return current;};
      const acquiredAt = fallbackMs;
      const full=captured.bytes.toString('utf8').split('\n').filter(Boolean).map(line=>{try{return{record:JSON.parse(line),receivedAt:acquiredAt};}catch{return{record:null,receivedAt:acquiredAt};}});
      forkPromptEntries=full;
      const context={childId:s.childId,parentSessionId:s.parentSessionId,host:s.host,parentToolUseId:s.meta?.toolUseId};
      if (require('./claude_child_handback').desktopSdkPrefix(full[0]?.record, { ...context, watchTracking: s.watchTracking })) {
        s.desktopSdkPrefix = true;
      }
      let parentProof;
      if(full[0]?.record?.type==='fork-context-ref'||full[0]?.record?.type==='user'&&full[0].record.entrypoint==='cli'&&require('./claude_cli310_fork_metadata').local(s.watchTracking)) {
        s.forkMetadataSeen=true;
        const firstOwn=full[1]?.record;
        // An ENOENT before native spawn is not a permanent absence. Retry only
        // beside THIS complete physical prefix's measured local CLI310 fork.
        // Other errors/profiles keep their existing read-once behavior.
        if(readMeta&&s.meta===undefined&&s.claudeMetaMissing===true
          &&require('./claude_cli310_fork_metadata').local(s.watchTracking)
          &&full[0].record.agentId===s.childId&&full[0].record.parentSessionId===s.parentSessionId
          &&firstOwn?.type==='assistant'
          &&firstOwn.entrypoint==='cli'&&firstOwn.isSidechain===true&&firstOwn.agentId===s.childId
          &&firstOwn.sessionId===s.parentSessionId){
          try{s.meta=await readMeta(assertPath(s.metaPath,homeDir,s),s);delete s.claudeMetaMissing;if(s.meta){s.headerApplied=false;s.metaHeaderPending=true;}}
          catch(error){s.claudeMetaMissing=error?.code==='ENOENT';}
          if(!physicalCurrent())return 0;
        }
        parentProof=await require('./claude_child_fork_parent_source').acquire({task:s.task,watch:s.watchTracking,childId,homeDir,now,current:physicalCurrent,childLease:captured});
        if(!physicalCurrent())return 0;
      }
      const metadataAt=parentProof?now():acquiredAt;
      // The optional ordinary channel observes THIS production read, not an independent recorder poll.
      if(metadataObserver&&metadataCapture.local(s.watchTracking)&&full[0]?.record?.type==='user'&&full[0].record.entrypoint==='claude-vscode'){
        record({phase:'acquired',operation_id:operationId,at_ms:metadataAt,owner:metadataCapture.owner(s),prefix:{path:resolved,bytes:metadataCapture.bytes(captured.bytes),before:metadataCapture.stat(captured.before),after:metadataCapture.stat(captured.after),signature:captured.signature,at_ms:metadataAt},meta:s.metadataReadReceipt||{status:'uncaptured'},offset_before:readOffsetBefore,next_offset:res.nextOffset});captureReady=true;
      }
      delete s.parentText;delete s.observedAt;delete s.questionResume;
      const proof=require('./claude_child_native_metadata').acquire(full,context,{ring,task:s.task,watch:s.watchTracking,taskId,childId,acquiredAt:metadataAt,prefixSha256:captured.sha256,current:physicalCurrent,parentProof});
      const published=proof&&physicalCurrent()?ring.publishClaudeChildNativeMetadata?.(taskId,childId,proof,s.task,s.watchTracking):false;
      if(published===true&&full[0]?.record?.type==='fork-context-ref'&&full[1]?.record?.type==='assistant'&&full[1]?.record?.entrypoint==='cli'){
        const custody=require('./claude_child_fork_parent_source').cli310Custody(parentProof,{task:s.task,watch:s.watchTracking,childId,acquiredAt:metadataAt});
        if(custody&&physicalCurrent()){
          s.parentText=Buffer.from(custody.input.parent.bytes.base64,'base64').toString('utf8');s.observedAt=metadataAt;
          const resume=require('./claude_cli310_child_metadata').questionResume({ring,task:s.task,watch:s.watchTracking,childId});
          if(resume)s.questionResume=resume.value;
          if (!s.forkBootstrapUuid && Object.getOwnPropertyDescriptor(s.watchTracking, 'ordinary_content_optin')?.value === true) {
            const bootstrap = require('./claude_cli310_child_prompt').ownBootstrap(full, s.meta,
              { ...s, parentToolUseId: s.meta?.toolUseId });
            const prompt = bootstrap && Number.isSafeInteger(bootstrap.abs_ms) && bootstrap.abs_ms > 0
              ? claudeBootstrapPrompt(bootstrap) : null;
            if (prompt) {
              const alreadyEmitted = s.ringEntry.thread_events.some(event => event.turn_id === s.ringTurn
                && event.kind === 'prompt' && event.agent_id === childId && event.prompt_origin === 'child'
                && event.native_child_query === true && !event.manual && event.source !== 'manual'
                && s.ringEntry.event_abs_ms.get(event.seq) === prompt.abs_ms && event.text === prompt.text
                && event.native_prompt_id === prompt.native_prompt_id && event.native_child_query_uuid === prompt.native_child_query_uuid);
              const pendingInDelta = entries.some(entry => require('node:util').isDeepStrictEqual(entry.record, bootstrap.record));
              // The consumed bootstrap only became provable with this read. Show its
              // original preview without resetting a gate or the inherited ring clock.
              if (alreadyEmitted || (!pendingInDelta && physicalCurrent() && ring.append(taskId, [
                { ...prompt, kind: 'prompt', agent_id: childId, native_child_query_state_reset: false },
              ], undefined, { preserveKnownClock: true }))) s.forkBootstrapUuid = prompt.native_child_query_uuid;
            }
          }
        }
      }
      if(published===true&&s.metaHeaderPending){applyChildFacts(ring,taskId,childId,{name:clampBlock(s.meta.description||'',200),type:clampBlock(s.meta.agentType||'',200),notes:[]},{mode});delete s.metaHeaderPending;}
      if(captureReady)record({phase:'published',operation_id:operationId,at_ms:now(),published:published===true});
      // Same complete physically acquired prefix, separate background terminal facts.
      const attachment = require('./claude_child_background_attachment');
      s.backgroundNativeInputs={inputs:attachment.inputs(full,{...context,watchTracking:s.watchTracking,lastReadAt:acquiredAt}),current:physicalCurrent};
      if (s.pendingPluginWake || s.pluginWakeProbe) {
        const native = attachment.pluginShellWake(full,{...context,watchTracking:s.watchTracking,lastReadAt:acquiredAt});
        s.pluginWake = {native,current:physicalCurrent};
        deliverPluginChildWake(s);
      }
      // The scheduler's start precedes these completed asynchronous reads. Local
      // CLI317 validates the full prefix's receivedAt against lastReadAt; give it
      // this same physical acquisition's receipt, never an authored timestamp.
      // Keep the scheduling clock separate so successful reads do not move TTL.
      if (full[0]?.record?.type==='user'
        && full[0].record.entrypoint === 'cli' && Number.isSafeInteger(acquiredAt)
        && acquiredAt >= s.lastPumpAt && physicalCurrent()) s.lastReadAt = acquiredAt;
    }
    let noteCount = 0;
    if (entries.length) {
      let facts;
      try { facts = extract(entries, s.ownsEffort ? { ...s.meta, reasoning_effort: '' } : s.meta || undefined, s,
        {entries:forkPromptEntries,meta:s.meta,desktopSdk:s.desktopSdkPrefix}); } catch { facts = null; }
      if (facts) {
        if (facts.ownsEffort === true) s.ownsEffort = true;
        // Header/model are one-shot (each claude assistant record re-carries model; the sibling meta
        // is constant). Emit on the FIRST batch that has them; strip on later polls so applyChildFacts
        // never re-appends a duplicate. Notes/tools/done stay incremental (new records only).
        let toApply = facts;
        if (s.forkBootstrapUuid && Array.isArray(facts.prompts)) {
          toApply = { ...toApply, prompts: facts.prompts.filter(prompt => prompt.native_child_query_uuid !== s.forkBootstrapUuid) };
        }
        if (Array.isArray(facts.metadataEvents)) {
          const metadataEvents = facts.metadataEvents.filter(event => {
            const key = JSON.stringify([event.model || '', event.effort || '', event.effort_cleared === true, event.cwd || '', event.nativeRound || '']);
            if (key === s.metadataLevelKey) return false;
            s.metadataLevelKey = key;
            return true;
          });
          toApply = { ...toApply, metadataEvents };
        }
        if (s.headerApplied) toApply = { ...toApply, name: '', type: '', model: '', effort: '' };
        else if (facts.name || facts.type || facts.model || facts.effort) s.headerApplied = true;
        try { applyChildFacts(ring, taskId, childId, toApply, { mode }); } catch { /* fail-safe */ }
        if (facts.stopText) s.lastStopText = facts.stopText;
        noteCount = (facts.notes && facts.notes.length) || 0;
      }
    }
    if (typeof options.afterRead === 'function' && isCurrent()) {
      try { await options.afterRead(s, isCurrent); } catch { /* optional source is fail-safe */ }
    }
    if (!isCurrent()) return noteCount;
    // EXTERNAL done (cursor): the child transcript carries no turn_ended-as-done in the extractor
    // (facts.done stays false); done anchors on doneWhen (the on-disk closed marker — turn_ended),
    // NEVER quiet-derived. Checked even on an empty batch (the turn can end with no new content bytes)
    // but only until it fires or the provider proves a new child generation. The done ms = the child's last record time (its close), stop text = the
    // last narration (absent-honest otherwise).
    if (doneWhen && !s.doneEmitted) {
      let ended = null;
      try { ended = await doneWhen(resolved, s, isCurrent); } catch { ended = null; }
      if (!isCurrent()) return noteCount;
      if ((ended?.state === 'blocked' || ended?.state === 'working')
        && Number.isFinite(ended.stateMs) && ended.stateMs > s.lastExternalStateMs) {
        const observed = ring.subagentSnapshot(taskId).find(child => child.id === childId);
        if (observed && observed.state !== 'cancelled' && (!ended.acceptState || ended.acceptState(observed))) {
          const appended = !ended.gateEvent || ring.append(taskId, [
            { ...ended.gateEvent, abs_ms: ended.stateMs, agent_id: childId },
          ], ended.onGateAppended);
          if (appended && isCurrent()) {
            ring.observeSubagent(taskId, { id: childId, abs_ms: ended.stateMs, state: ended.state });
            s.lastExternalStateMs = ended.stateMs;
          }
        }
      }
      if (ended === true || (Number.isFinite(ended?.doneMs) && ended.doneMs > s.lastExternalStateMs)) {
        s.doneEmitted = true;
        const doneMs = Number.isFinite(ended?.doneMs) ? ended.doneMs
          : s.lastRecordMs || (typeof now === 'function' ? now() : Date.now());
        s.externalDoneMs = doneMs;
        // One stop per completed round: a re-armed (resumed) child's earlier rounds' stops do not count.
        const stopCount = ring.snapshot(taskId, null).events.filter((e) => e.agent_id === childId && e.kind === 'stop').length;
        const hasStop = stopCount > (Number.isInteger(s.stopFloor) ? s.stopFloor : 0);
        // An external end may be a cancel (the AGY hookless child's killed summaries row): the lane ends cancelled.
        ring.observeSubagent(taskId, { id: childId, abs_ms: doneMs, state: ended?.endState === 'cancelled' ? 'cancelled' : 'done' });
        if (!hasStop) {
          // An external source may time the stop event itself (the AGY child's own Stop stamp, stopAbsMs, never after
          // doneMs); the done decision and the lane state keep doneMs.
          const stamped = Number.isFinite(ended?.stopAbsMs) && ended.stopAbsMs <= doneMs;
          const stopMs = stamped ? ended.stopAbsMs : doneMs;
          // Stop fields that name a stamp the event does not sit at are never served (the receipt basis instead).
          const fields = ended?.stopFields && typeof ended.stopFields === 'object' ? ended.stopFields : null;
          const served = fields && !stamped && Object.hasOwn(fields, 'agy_hook_source_observed_ms')
            ? { agy_child_stop_clock: 'orchestra-hook-receipt' } : fields || {};
          ring.append(taskId, [{ abs_ms: stopMs, kind: 'stop', text: s.lastStopText ? clampStop(s.lastStopText) : '', agent_id: childId, ...served }]);
        }
      }
    }
    return noteCount;
    }finally{try{options._agyRecordingFinish?.(s,agyRecordingActivity);}catch{}}
  }

  /** Schedule a forward tail of every DISCOVERED child (debounced per child). Returns the promises. */
  function pumpChildren(taskId, wt, t, task = null, prepare = false, childIds = null) {
    const out = [];
    if (!ring) return out;
    try{options._agyRecordingPumpEffective?.(t);}catch{}
    const watchKey = watchIdentity(wt);
    const prefix = `${String(taskId || '')}\0`;
    for (const [key, state] of childStates) {
      if (key.startsWith(prefix) && state.watchKey !== watchKey) childStates.delete(key);
    }
    if (extract === claudeChildFactsFromRecords && wt?.source === 'ssh') return out;
    let children;
    try { children = discover(taskId, wt) || []; } catch { return out; }
    for (const child of children) {
      if (!child || !child.childId || !child.transcriptPath) continue;
      if (extract === claudeChildFactsFromRecords && child.host) continue;
      if (childIds && !childIds.has(child.childId)) continue;
      const s = ensureChild(taskId, child, watchKey, wt, task);
      // A publication joins the actual outstanding acquisition. It must not
      // serialize a stale/null draft merely because a background tick owns it.
      if (prepare && s.pending) { out.push(s.pending); continue; }
      const wake=!prepare&&!s.host&&wt?.source==='local'&&wt.surface==='plugin'&&currentPluginWakeRequest(s);
      const throttled=!prepare&&t-s.lastPumpAt<ttlMs;
      if(throttled&&wake&&!wake.retried&&!wake.appendChanged&&!s.pending)s.pluginWake?.current();
      const early=throttled&&!!wake&&wake.appendChanged===true&&!wake.retried&&!s.pending;
      if (throttled && !early) continue;
      if(early){wake.retried=true;wake.appendChanged=false;wake.forcePrefix=true;}
      s.lastPumpAt = t;
      s.lastReadAt = t;
      try { const p = s.tail(); if (p) out.push(p); } catch { /* per-child fail-safe */ }
    }
    return out;
  }

  /** Sync, non-blocking tailAdapters entry. */
  function dropTask(taskId) {
    const prefix = `${String(taskId || '')}\0`;
    for (const key of [...childStates.keys()]) if (key.startsWith(prefix)) {const old=childStates.get(key);if(extract===claudeChildFactsFromRecords&&old?.task)require('./claude_cli310_child_metadata').revokeQuestionResume(old.task);childStates.delete(key);}
  }

  function pump(taskId, wt, nowMs, task = null) {
    try {
      if (!enabled() || !ring || (wt?.source === 'ssh' && (extract === claudeChildFactsFromRecords || !readRemote))) {
        dropTask(taskId);
        return null;
      }
      pumpChildren(taskId, wt, Number.isFinite(nowMs) ? nowMs : now(), task);
      return null;
    } catch {
      return null; // never throw into the service's synchronous path
    }
  }

  function canPrepareClaudeChildMetadata(taskId, wt, task) {
    const F=require('./claude_cli310_fork_metadata');
    if (extract !== claudeChildFactsFromRecords || !task || !enabled()) return false;
    if (wt?.source === 'local' && require('./claude_desktop_cancellation').desktopCancellationWatch(wt)) {
      return ring.subagentSnapshot(taskId).some(child =>
        !ring.claudeChildNativeMetadata?.(taskId, child.id, task, wt)?.available);
    }
    if (require('./claude_child_metadata_observation').local(wt)) return true;
    // SSH tracking was removed: no child metadata is prepared for an SSH watch.
    if (wt?.source === 'ssh') return false;
    return F.selected(wt);
  }
  function pluginWakeReader(state, task, wt, episode) {
    const owned=state?.pluginWake;
    if (!owned || state.task !== task || state.watchTracking !== wt) return null;
    const { matchesPluginShellWake } = require('./claude_child_background_attachment');
    if (!matchesPluginShellWake(owned.native,episode)) return null;
    return (watch,candidate) => watch === wt && candidate.child.id === episode.child.id
      && matchesPluginShellWake(owned.native,candidate) && owned.current();
  }
  function currentPluginWakeRequest(state) {
    const request=state.pendingPluginWake;
    if (!request) return null;
    try { if (request.current()) return request; } catch { /* lost current watch source */ }
    delete state.pendingPluginWake;
    return null;
  }
  function deliverPluginChildWake(state) {
    const request=currentPluginWakeRequest(state);
    const reader=request && pluginWakeReader(state,request.task,request.watch,request.episode);
    if (!reader || !reader(request.watch,request.episode)) return;
    request.resumed=request.observe(reader) === true;
    if (!request.resumed && !request.retried && currentPluginWakeRequest(state) === request
      && !reader(request.watch,request.episode)) {
      // The same native child may append after the first lease check. Re-read
      // once on the same bounded tail while this hook still owns the request.
      request.retry=true;
      request.retried=true;
      request.forcePrefix=true;
    } else if (state.pendingPluginWake === request) delete state.pendingPluginWake;
  }
  return {
    pump,
    async prepareLocalPluginChildWake(task, wt, episode, at, observer = null) {
      if (!task || !wt || !episode?.child?.id || !enabled() || extract !== claudeChildFactsFromRecords
        || wt.source !== 'local' || wt.surface !== 'plugin') return null;
      const taskId=String(task.id), childId=episode.child.id;
      const pending=pumpChildren(taskId,wt,at,task,true,new Set([childId]));
      const state=childStates.get(keyOf(taskId,childId));
      if (!state || state.task !== task || state.watchTracking !== wt) return null;
      const request=typeof observer?.observe === 'function' && typeof observer.current === 'function'
        && {watch:wt,task,episode,observe:observer.observe,current:observer.current,forcePrefix:true};
      // The hook can be delivered before its transcript append. The normal
      // child tail can complete this same pending watch even after this read.
      if (request) state.pendingPluginWake=request;
      else state.pluginWakeProbe=true;
      await Promise.allSettled(pending);
      if (!request) {
        delete state.pluginWakeProbe;
        return pluginWakeReader(state,task,wt,episode);
      }
      return request.resumed === true;
    },
    canPrepareClaudeChildMetadata,
    async prepareClaudeChildMetadata(taskId, wt, at, task) {
      if (!canPrepareClaudeChildMetadata(taskId,wt,task)) return;
      await Promise.allSettled(pumpChildren(taskId, wt, at, task, true, null));
    },
    claudeChildBackgroundInputs(taskId,wt,_nowMs,task) {
      const attachment=require('./claude_child_background_attachment');
      if(extract!==claudeChildFactsFromRecords||!task||!attachment.localWatch(wt))return [];
      const out=[];
      for(const s of childStates.values())if(s.taskId===String(taskId)&&s.task===task&&s.watchTracking===wt
        &&s.backgroundNativeInputs?.current()===true)out.push(...s.backgroundNativeInputs.inputs);
      return out;
    },
    enabled,
    drop: dropTask,
    // test surface
    _childStates: childStates,
    _pumpChildren: pumpChildren,
    _childTailOnce: childTailOnce,
    _ensureChild: ensureChild,
  };
}

/* --------------------------------------------------------------- claude (ENRICH) */

// Env off-switch (default ON), mirroring the codex/agy tail flags.
const CLAUDE_CHILD_TAIL_FLAG_ENV = 'ORCHESTRA_LIVEFEED_CLAUDE_CHILD_TAIL';

/** A local claude ide_agent watch with a transcript_path (the parent transcript). */
function isLocalClaudeWatch(wt) {
  return !!(
    wt && typeof wt === 'object' && wt.kind === 'ide_agent' && wt.provider === 'claude' &&
    wt.source !== 'ssh' && typeof wt.transcript_path === 'string' && wt.transcript_path.trim()
  );
}

/**
 * Child transcript path from the parent transcript + child agent id — Lane 0's documented layout
 * (scripts/sessions/claude_code_signal_session.js deriveClaudeChildTranscriptPath): a parent
 * `<proj>/<uuid>.jsonl` → child `<proj>/<uuid>/subagents/agent-<id>.jsonl`. This is a path convention,
 * not a parser — it is intentionally identical to Lane 0's so live discovery matches the recorder.
 */
function claudeChildTranscriptPath(parentTranscriptPath, agentId) {
  const parent = String(parentTranscriptPath || '').trim();
  const id = String(agentId || '').trim();
  if (!parent || !id) return '';
  const base = parent.replace(/\.jsonl$/i, '');
  if (base === parent) return ''; // not a .jsonl parent — do not guess
  return `${base}/subagents/agent-${id}.jsonl`;
}

/** Sibling meta path: the child transcript with `.jsonl` → `.meta.json`. */
function claudeChildMetaPath(transcriptPath) {
  return String(transcriptPath || '').replace(/\.jsonl$/i, '.meta.json');
}

/** The corroborated child ids for a task: ring-observed children ∪ claude roster ids. */
function corroboratedChildIds(ring, taskId) {
  const ids = new Set();
  try { for (const a of ring.subagentSnapshot(taskId)) if (a && a.id) ids.add(a.id); } catch { /* */ }
  try {
    const rosterIds = ring.ensure(taskId).claude_roster && ring.ensure(taskId).claude_roster.ids;
    if (rosterIds) for (const id of rosterIds) ids.add(id);
  } catch { /* ensure never throws */ }
  return ids;
}

/**
 * LIVE claude per-child transcript tail (ENRICH). The corroboration guard is the single authority:
 * only children the ring/roster already corroborate are tailed — an uncorroborated (phantom-stop) id
 * is never touched. Header facts ride the sibling meta.json; per-child model rides the child's own
 * assistant records; per-child done rides the transcript's turn_ended ONLY when no hook stop already
 * terminated the child (applyChildFacts never doubles a stop).
 */
function createClaudeChildLiveTail(options = {}) {
  const { assertAllowedClaudeTranscriptPath } = require('./claude_tracker');
  const homeDir = options.homeDir || os.homedir();
  const readMeta = typeof options.readMeta === 'function' ? options.readMeta : async (metaPath, state) => {
    if(typeof options.recordingObserver==='function'&&require('./claude_child_metadata_observation').local(state.watchTracking)){
      const C=require('./claude_child_metadata_observation');let before=null;
      try{try{before=fs.lstatSync(metaPath);}catch{}const bytes=await fsp.readFile(metaPath);state.metadataReadReceipt={status:'uncaptured'};try{const after=fs.lstatSync(metaPath);if(before)state.metadataReadReceipt={status:'captured',file:{path:metaPath,bytes:C.bytes(bytes),before:C.stat(before),after:C.stat(after),signature:C.stamp(after),at_ms:typeof options.now==='function'?options.now():Date.now()}};}catch{}return JSON.parse(bytes.toString('utf8'));}
      catch(error){if(!state.metadataReadReceipt)state.metadataReadReceipt={status:error.code==='ENOENT'?'missing':'uncaptured'};throw error;}
    }
    const text = await fsp.readFile(metaPath, 'utf8');
    return JSON.parse(text);
  };
  // meta.json is not a .jsonl file, so it fails the transcript assertion; validate it is under
  // ~/.claude/projects (the child's sibling, derived from an already-validated transcript path).
  function assertMetaPath(p) {
    const resolved = path.resolve(String(p || ''));
    const root = path.resolve(path.join(homeDir, '.claude', 'projects'));
    const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
    if (resolved !== root && !resolved.startsWith(prefix)) throw new Error('meta path must be under ~/.claude/projects');
    return resolved;
  }
  return createChildTranscriptLiveTail({
    ...options,
    homeDir,
    mode: 'enrich',
    extract: claudeChildFactsFromRecords,
    recordTime: (r) => { const t = Date.parse((r && r.timestamp) || ''); return Number.isFinite(t) ? t : 0; },
    envFlag: options.envFlag || CLAUDE_CHILD_TAIL_FLAG_ENV,
    assertPath: p => p && p.endsWith('.jsonl') ? assertAllowedClaudeTranscriptPath(p, homeDir) : assertMetaPath(p),
    afterRead(state, isCurrent) {
      if (!isCurrent() || !state.claudeHandback) return;
      const obs=options.ring?.subagentSnapshot(state.taskId).find(a=>a.id===state.childId);
      if (obs?.state==='working') state.claudeHandback.completed=state.claudeHandback.completed.filter(p=>obs.last_ms<=p.resultAt);
      applyChildFacts(options.ring,state.taskId,state.childId,
        { notes:[],handbacks:state.claudeHandback.completed },{mode:'enrich'});
    },
    readMeta,
    acceptRecord(record, state) {
      // Preserve older rows without aliases and refuse contradictory identity.
      return record && ['sessionId', 'session_id'].every(key => !Object.hasOwn(record, key) || record[key] === state.parentSessionId)
        && ['agentId', 'agent_id', 'subagentId', 'subagent_id'].every(key => !Object.hasOwn(record, key) || record[key] === state.childId)
        && ['remote_host', 'host'].every(key => !Object.hasOwn(record, key) || !record[key]);
    },
    discover(taskId, wt) {
      if (!isLocalClaudeWatch(wt)) return [];
      const parentSessionId = path.basename(wt.transcript_path, '.jsonl');
      if (wt.session_id && wt.session_id !== parentSessionId) return [];
      const ids = corroboratedChildIds(options.ring, taskId);
      const out = [];
      for (const id of ids) {
        const tp = claudeChildTranscriptPath(wt.transcript_path, id);
        if (!tp) continue;
        out.push({ childId: id, transcriptPath: tp, metaPath: claudeChildMetaPath(tp), parentSessionId });
      }
      return out;
    },
  });
}

/* --------------------------------------------------------------- agy (ADMIT) */

const AGY_CHILD_TAIL_FLAG_ENV = 'ORCHESTRA_LIVEFEED_AGY_CHILD_TAIL';
const { providerLogKey } = require('./live_turn_normalizer');

/** A local agy/gemini ide_agent watch with a transcript_path (the parent brain transcript). */
function isLocalAgyWatch(wt) {
  return !!(
    wt && typeof wt === 'object' && wt.source !== 'ssh' &&
    providerLogKey(wt) === 'gemini' && typeof wt.transcript_path === 'string' && wt.transcript_path.trim()
  );
}

/**
 * Resolve a child's brain transcript_full.jsonl from the PARENT's transcript path + the child
 * conversationId. agy sub-agents get sibling `brain/<conversationId>/…/transcript_full.jsonl` dirs
 * (lib/antigravity_subagents.js), so the child's path is the parent's with its own `brain/<cid>/`
 * segment swapped for the child's. Falls back to the child's logAbsoluteUri transcript when the parent
 * path carries no brain segment. Returns '' when nothing resolvable (⇒ the child is skipped, fail-safe).
 */
function agyChildBrainTranscriptPath(parentTranscriptPath, parentCid, child) {
  const parent = String(parentTranscriptPath || '');
  const childCid = String((child && child.conversationId) || '');
  if (!childCid) return '';
  const pcid = String(parentCid || '');
  if (pcid && parent.includes(`/brain/${pcid}/`)) {
    return parent.replace(`/brain/${pcid}/`, `/brain/${childCid}/`);
  }
  const m = parent.match(/\/brain\/[^/]+\//);
  if (m) return parent.replace(m[0], `/brain/${childCid}/`);
  // No brain segment on the parent path: use the child's own transcript (logAbsoluteUri) if given.
  return String((child && child.transcriptPath) || '');
}

/**
 * Pure: the native clock of the child's current query record, or null: a USER_INPUT's own created_at, or (the app 2.22
 * child with no USER_INPUT, source.queryKind 'parent-message') the opening message header's own sending time, which the
 * child's first invocation never precedes (W65). Only the record whose fingerprint is the source's query counts.
 */
function agyChildQueryClock(record, source) {
  if (!record || !source?.queryHash) return null;
  const user = record.type === 'USER_INPUT' && (record.source === 'USER_EXPLICIT' || !record.source);
  const opening = source.queryKind === 'parent-message' && record.type === 'SYSTEM_MESSAGE' && record.step_index === source.queryStep;
  if (!user && !opening || agyChildQueryFingerprint(record) !== source.queryHash) return null;
  return { hash: source.queryHash, step: record.step_index, createdAt: opening ? source.querySentAt : record.created_at,
    ...(opening ? { kind: 'parent-message' } : {}) };
}

/**
 * The own hook clock of the exact child hook(s) Orchestra received at `receipt` (ms): every such row must be the
 * tracked child's own (conversation, transcript path, watch match) and, with `name`, that hook. A row carrying the hook
 * process's own wall clock (agy_hook_source_observed_ms + agy_hook_clock_source 'hook-process-wall-clock', every layer
 * agreeing) gives { ms: stamp, stamped: true }; a local row without one gives { ms: receipt, stamped: false }; a remote row
 * without one, a partial or contradictory stamp, or a local stamp after its own receipt gives null. Shared by the child
 * model's query clock and the child's own stop clock.
 */
function agyOwnHookClockAt(rows, tracking, receipt, { name = '', ingestLagMs = 0 } = {}) {
  const { normalizeAgyHookBody } = require('./antigravity_hook_signals');
  const host = tracking?.source === 'ssh' ? String(tracking.host || '') : '';
  const own = row => { const meta = normalizeAgyHookBody(row?.body);
    return meta?.conversationId === tracking.session_id && meta.transcriptPath === tracking.transcript_path
      && rawEventMatchesWatch('gemini',row.body,tracking); };
  const list = (Array.isArray(rows) ? rows : []).slice(-5000);
  let matches;
  if (ingestLagMs > 0) {
    // The store's receipt can trail the journal row (see AGY_STOP_INGEST_LAG_MS): the child's NEWEST own hook row journaled
    // at or before the receipt, within the lag, must itself be the named, fully-idle hook; anything after it is not ours.
    const last = list.filter(row => Number.isFinite(row?.t_ms) && row.t_ms <= receipt && own(row)).at(-1);
    matches = last && last.t_ms >= receipt - ingestLagMs && (!name || rawEventName(last.body) === name)
      && normalizeAgyHookBody(last.body)?.agy_fully_idle === true ? [last] : [];
  } else matches = list.filter(row => row?.t_ms === receipt && own(row) && (!name || rawEventName(row.body) === name));
  if (!matches.length) return null;
  const clocks = matches.map(row => {
    const body = row.body, meta = normalizeAgyHookBody(body);
    const layers = [body,meta.agy_payload].filter((v,i,a)=>v&&a.indexOf(v)===i);
    const provided = layers.some(v=>Object.hasOwn(v,'agy_hook_source_observed_ms')
      || Object.hasOwn(v,'agy_hook_clock_source'));
    if (!provided) return host ? null : { ms: receipt, stamped: false };
    const values = layers.filter(v=>Object.hasOwn(v,'agy_hook_source_observed_ms'))
      .map(v=>v.agy_hook_source_observed_ms);
    const sources = layers.filter(v=>Object.hasOwn(v,'agy_hook_clock_source'))
      .map(v=>v.agy_hook_clock_source);
    if (!values.length || !sources.length
      || values.some(v=>!Number.isSafeInteger(v)||v<=0||v!==values[0])
      || sources.some(v=>v!=='hook-process-wall-clock')
      || !host && values[0]>receipt) return null;
    return { ms: values[0], stamped: true };
  });
  return clocks.some(v=>v==null||v.ms!==clocks[0].ms) ? null : { ms: clocks[0].ms, stamped: clocks.every(v=>v.stamped) };
}

/**
 * The child's own stop clock at its completion (`doneMs`, the hook store's receipt of the child's own fully-idle Stop):
 * that Stop's own hook-process stamp when it carries one (the parent's stop clock rule: agy-hook-process-stop-clock), not
 * before the child's own current query; otherwise Orchestra's receipt (orchestra-hook-receipt). Only the tracked child's
 * own Stop received at exactly `doneMs` counts: a sibling's or an earlier turn's Stop never times this child. The lane's
 * stop event is placed at that stamp (its served elapsed_ms then ends there, lib/live_feed_service.js unchanged) and
 * states the basis as agy_child_stop_clock.
 */
// lib/agy_hook_delivery.js journals a hook (hookEventLog.push, its t_ms) and THEN awaits the host's previous ingest before the
// store ingests it (the snapshot's updated_at, the completion receipt): under concurrent children the receipt trails the
// journal row (live agy-app robust-sub-agent-01, child c959da4c: its stamped fully-idle Stop served on the receipt basis).
// The completion Stop is the child's newest own journaled row at most this long before the receipt.
const AGY_STOP_INGEST_LAG_MS = 5000;
// Reads a completion may wait for hook rows read against its own snapshot before the receipt basis is served.
const AGY_STOP_CLOCK_DEFERRALS = 2;
function agyChildStopClock(rows, tracking, doneMs, queryClock) {
  const own = agyOwnHookClockAt(rows, tracking, doneMs, { name: 'Stop', ingestLagMs: AGY_STOP_INGEST_LAG_MS });
  const queryMs = Date.parse(queryClock?.createdAt || '');
  const floor = Number.isFinite(queryMs) ? Math.floor(queryMs / 1000) * 1000 : NaN;
  // The stop event can only sit at a stamp no later than its own completion receipt (a remote clock ahead of this host
  // can stamp after it): such a stamp is never the served end, so the basis is the receipt.
  if (own?.stamped === true && Number.isFinite(floor) && own.ms >= floor && own.ms <= doneMs)
    return { agy_hook_source_observed_ms: own.ms, agy_child_stop_clock: 'agy-hook-process-stop-clock' };
  return { agy_child_stop_clock: 'orchestra-hook-receipt' };
}

// The native USER date belongs to the transcript's execution host. Only a
// same-host local receipt, or an explicit hook-process clock from that exact
// remote source, can establish that the model invocation followed this USER.
function agyChildModelQueryClockQualified(rows, tracking, model, query) {
  if (!model || !query || query.hash !== model.native_query_sha256
    || query.step !== model.native_query_step || typeof query.createdAt !== 'string'
    || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(query.createdAt)) return false;
  const userMs = Date.parse(query.createdAt);
  if (!Number.isFinite(userMs) || userMs <= 0
    || new Date(userMs).toISOString().slice(0,19) !== query.createdAt.slice(0,19)) return false;
  const host = tracking.source === 'ssh' ? String(tracking.host || '') : '';
  if (tracking.source !== 'local' && tracking.source !== 'ssh'
    || host && [tracking.host,tracking.remote_host].filter(v=>v!=null&&v!=='').some(v=>v!==host)
    || !host && (tracking.source === 'ssh' || tracking.host || tracking.remote_host)) return false;
  // The selected native statement already has a type. Two different hooks may
  // share a receipt millisecond without sharing their source-host clock.
  const typed = ['PreInvocation','PostInvocation','PreToolUse','PostToolUse','Stop'].includes(model.hook_name);
  // Legacy local callers retain their same-host receipt rule; an unnamed remote
  // DTO cannot select a native source clock. All production candidates are typed.
  if (!typed && (host || model.hook_name != null)) return false;
  const clockAt = (receipt,name) => agyOwnHookClockAt(rows, tracking, receipt,{name})?.ms ?? null;
  const pre = clockAt(model.invocation_receipt_ms,typed?'PreInvocation':''), statement = clockAt(model.hook_receipt_ms,typed?model.hook_name:'');
  return pre != null && statement != null && userMs <= pre && pre <= statement;
}

/**
 * The same child's next invocation-0 must be accepted by its own hook store.
 * Its header cursor then names the exact native parent message to verify.
 */
function agyChildRearmHeader(rows, snapshot, tracking, doneMs) {
  if (!Array.isArray(rows) || snapshot.cancel_hint === true) return null;
  const snapshotAt = agyChildSnapshotAt(snapshot, tracking);
  const wakeAt = Date.parse(snapshot.agy_last_wake_at || '');
  if (!(doneMs < wakeAt && wakeAt <= snapshotAt)
    || snapshot.agy_turn_opened_at !== snapshot.agy_last_wake_at) return null;
  const prior = agyOwnHookClockAt(rows, tracking, doneMs, { name: 'Stop', ingestLagMs: AGY_STOP_INGEST_LAG_MS });
  if (!prior) return null;
  const matches = [];
  for (const row of rows.slice(-5000)) {
    if (!(row?.t_ms > doneMs && row.t_ms <= wakeAt && wakeAt - row.t_ms <= AGY_STOP_INGEST_LAG_MS)
      || rawEventName(row.body) !== 'PreInvocation'
      || row.body?.source_kind === 'scan' || row.body?.event_source_kind === 'scan') continue;
    const meta = normalizeAgyHookBody(row.body);
    if (meta.conversationId !== tracking.session_id || meta.transcriptPath !== tracking.transcript_path
      || !rawEventMatchesWatch('gemini', row.body, tracking) || meta.agy_invocation_num !== 0
      || !Number.isSafeInteger(meta.agy_initial_num_steps) || meta.agy_initial_num_steps <= 0
      || meta.agy_tool_call || meta.agy_tool_step_idx !== null) continue;
    const clock = agyOwnHookClockAt(rows, tracking, row.t_ms, { name: 'PreInvocation' });
    if (clock && clock.ms > prior.ms) matches.push({ at: clock.ms, step: meta.agy_initial_num_steps });
  }
  return matches.length === 1 ? matches[0] : null;
}

const AGY_RETAINED_CHILD_COMPLETION_SOURCE = 'agy-native-retained-child-completion';
const agySourceHash = value => require('node:crypto').createHash('sha256').update(value).digest('hex');

// The app's child has no hook when this native step is waiting. Keep the SQLite
// read bounded and preserve all waiting row identities so a concurrent gate
// (including a question) makes the result ambiguous. Only known typed generic
// permissions are decoded. Release needs that call's approved blob or its
// positive native RUNNING status.
const AGY_APP_CHILD_PERMISSION_TOOLS = new Set([
  'run_command', 'read_file', 'view_file', 'write_file', 'edit_file',
  'write_to_file', 'replace_file_content', 'multi_replace_file_content',
]);
const AGY_APP_CHILD_GENERIC_STEP = 132;
const AGY_APP_CHILD_WAITING_STATUS = 9;
function appChildPermissionRows(db, openStep) {
  const step = Number.isSafeInteger(openStep) ? openStep : -1;
  return readAppPermissionDbRows(readAgyDbRowsWithImmutableFallback, db, `SELECT idx, step_type, status,
    coalesce(length(permissions), 0) AS permission_bytes,
    CASE WHEN step_type = ${AGY_APP_CHILD_GENERIC_STEP} AND length(permissions) <= 16384 THEN hex(permissions) END AS permissions_hex,
    CASE WHEN step_type = ${AGY_APP_CHILD_GENERIC_STEP} AND length(step_payload) <= 131072 THEN hex(step_payload) END AS payload_hex,
    (SELECT max(idx) FROM steps WHERE step_type = ${AGY_USER_INPUT_STEP_TYPE}) AS own_query
    FROM steps WHERE status = ${AGY_APP_CHILD_WAITING_STATUS} OR idx = ${step} ORDER BY idx DESC LIMIT 3;`,
  850 * 1024);
}

function appPermissionObservation(rows, openStep, conversationId) {
  if (!Array.isArray(rows) || rows.some(row => row.own_query !== null)) return null;
  const waiting = rows.filter(row => row.status === AGY_APP_CHILD_WAITING_STATUS);
  if (waiting.length > 1) return null;
  const row = openStep === undefined ? waiting[0] : rows.find(row => row.idx === openStep);
  if (row?.step_type !== AGY_APP_CHILD_GENERIC_STEP || !Number.isSafeInteger(row.idx) || row.idx <= 0
    || row.permission_bytes && !row.permissions_hex) return null;
  const call = agyPayloadToolCall(row.payload_hex, { includeCallId: true });
  if (!call || !AGY_APP_CHILD_PERMISSION_TOOLS.has(call.name)) return null;
  const signal = agyAppPermissionRowSignal(row, { conversationId });
  return {
    step: row.idx, status: row.status, waiting: waiting.length === 1,
    hasPermissions: row.permission_bytes !== 0, requested: signal?.status === 'requested',
    approved: signal?.approved === true, runCommand: call.name === 'run_command',
    callIdentity: agySourceHash(JSON.stringify([call.callId, call.name, call.argsText])),
    permissionIdentity: signal && agySourceHash(JSON.stringify([
      signal.tool_type === 'command' ? 'run_command' : signal.tool_type, signal.detail,
    ])),
    episode: agyPermissionEpisodeId({ conversationId, step_index: row.idx,
      permission_identity: `${row.idx}:${row.permissions_hex || 'unanswered'}` }),
  };
}

const agyChildSourceIdentity = (file, stat) =>
  JSON.stringify([file, ...[stat.dev, stat.ino, stat.mode, stat.uid, stat.gid].map(String)]);
const agyChildSourceSignature = (file, stat) =>
  [agyChildSourceIdentity(file, stat), stat.size, stat.mtimeNs, stat.ctimeNs, stat.nlink].map(String).join(':');

function readStableLocalAgyChildBytes(file, maxFileBytes, {
  requireSingleLink = false, expectedSignature, offset = 0, maxReadBytes = maxFileBytes,
} = {}) {
  const before = fs.lstatSync(file, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.size <= 0n || before.size > BigInt(maxFileBytes)
    || requireSingleLink && before.nlink !== 1n) return null;
  const realpath = fs.realpathSync(file);
  if (realpath !== path.resolve(file)) return null;
  const signature = agyChildSourceSignature(realpath, before);
  if (expectedSignature && expectedSignature !== signature) return null;
  const start = offset <= Number(before.size) ? offset : 0;
  const bytes = Buffer.alloc(Math.min(Number(before.size) - start, maxReadBytes));
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  try {
    const signatureOf = stat => agyChildSourceSignature(realpath, stat);
    if (signatureOf(fs.fstatSync(fd, { bigint: true })) !== signature) return null;
    if (fs.readSync(fd, bytes, 0, bytes.length, start) !== bytes.length
      || signatureOf(fs.fstatSync(fd, { bigint: true })) !== signature
      || signatureOf(fs.lstatSync(file, { bigint: true })) !== signature
      || fs.realpathSync(file) !== realpath) return null;
    return { bytes, start, signature, identity: agyChildSourceIdentity(realpath, before) };
  } finally { fs.closeSync(fd); }
}

// A cached USER prefix or a file's mtime cannot qualify a retained terminal
// invocation. That proof needs a complete bounded snapshot of the own source.
function readCompleteLocalAgyChildSource(file, maxBytes, requireSingleLink = false) {
  const source = readStableLocalAgyChildBytes(file, maxBytes, { requireSingleLink });
  if (!source) return null;
  const { bytes, signature, identity } = source;
  const text = bytes.toString('utf8');
  if (!text.endsWith('\n') || Buffer.byteLength(text) !== bytes.length) return null;
  return { text, digest: agySourceHash(bytes), signature, identity };
}

function appFileStamp(file) {
  try {
    const stat = fs.lstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || fs.realpathSync(file) !== file) return null;
    return { identity: agyChildSourceIdentity(file, stat), signature: agyChildSourceSignature(file, stat) };
  } catch (err) { return err?.code === 'ENOENT' ? undefined : null; }
}

function cachedAppTranscript(probe, key, file, stamp, derive) {
  if (probe[key]?.signature === stamp.signature) return probe[key].value;
  const source = readStableLocalAgyChildBytes(file, AGY_NESTED_LINEAGE_MAX_BYTES,
    { requireSingleLink: true, expectedSignature: stamp.signature });
  if (!source) return null;
  const text = source.bytes.toString('utf8');
  if (!text.endsWith('\n') || Buffer.byteLength(text) !== source.bytes.length) return null;
  let value;
  try { value = derive(text); } catch { return null; }
  probe[key] = { signature: stamp.signature, value };
  return value;
}

// An ancestor can retain many turns. The receipt snapshot is separately
// bounded from the per-poll leaf body delta, and reused by all three readers.
const AGY_NESTED_LINEAGE_MAX_BYTES = 4 * 1024 * 1024;
const AGY_NESTED_MAX_DESCENDANTS = 24;
const AGY_NESTED_MAX_DEPTH = 6;
const AGY_NESTED_SOURCE_UNAVAILABLE = Symbol('Antigravity native lineage unreadable');
const AGY_NESTED_CONVERSATION = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const agyBrainLog = (brain, id, leaf) => path.join(brain, id, '.system_generated', 'logs', leaf);
const agyFullLog = (brain, id) => agyBrainLog(brain, id, 'transcript_full.jsonl');

function agyNestedRoot(watch, homeDir) {
  const id = watch?.session_id || watch?.conversation_id;
  const file = watch?.transcript_path;
  if (!isLocalAgyWatch(watch) || (watch.source || 'local') !== 'local' || watch.host || watch.remote_host
    || watch.execution_mode === 'cloud' || !AGY_NESTED_CONVERSATION.test(id || '') || !path.isAbsolute(file)
    || ['session_id', 'conversation_id'].some(key => Object.hasOwn(watch, key) && watch[key] !== id)) return null;
  const { rootDir, rootKind } = agyDataRootFromPath(file);
  const roots = { cli: 'antigravity-cli', shared: 'antigravity' };
  if (!roots[rootKind] || rootDir !== path.join(homeDir, '.gemini', roots[rootKind])) return null;
  const brain = path.join(rootDir, 'brain');
  if (file !== agyFullLog(brain, id)) return null;
  if (rootKind === 'cli' && watch.surface && !['cli', 'agy-cli'].includes(watch.surface)) return null;
  if (rootKind === 'shared' && ((watch.surface && !['desktop', 'app', 'agy-app'].includes(watch.surface))
    || agyLocalWatchFrontendKind(watch) !== 'app')) return null;
  return { id, brain, file };
}

/** Follow exact sibling receipts and the child's own opening sender. Never enumerate the brain. */
function agyNestedChildren(root, readSource) {
  const { id: rootId, file, brain } = root;
  const unavailable = new Set();
  const rejected = new Set();
  const read = (id, sourceFile, parentId) => {
    const source = readSource(sourceFile, id, parentId);
    if (source !== AGY_NESTED_SOURCE_UNAVAILABLE) return source;
    unavailable.add(id);
    return null;
  };
  const first = read(rootId, file);
  if (!first) return { nodes: new Map(), unavailable, rejected };
  const claims = new Map();
  const rootNode = { id: rootId, chain: [rootId], source: first, binding: agySourceHash(file), file };
  const queue = [rootNode];
  const nodes = new Map([[rootId, rootNode]]);
  for (const parent of queue) {
    for (const declaration of parent.source.declarations) {
      const { conversationId: id, transcriptPath, digest } = declaration;
      if (!AGY_NESTED_CONVERSATION.test(id)) continue;
      const ancestor = parent.chain.indexOf(id);
      if (ancestor !== -1) {
        // A cycle through the watched root invalidates that branch alone.
        rejected.add(ancestor === 0 ? parent.chain[1] : id);
        continue;
      }
      const childFile = agyFullLog(brain, id);
      const expectedReceipt = agyBrainLog(brain, id, 'transcript.jsonl');
      const key = JSON.stringify([parent.id, transcriptPath, digest]);
      if (!claims.has(id)) claims.set(id, key);
      if (claims.size > AGY_NESTED_MAX_DESCENDANTS) return { nodes: new Map(), unavailable: new Set([rootId]), rejected };
      if (claims.get(id) !== key || transcriptPath !== expectedReceipt) rejected.add(id);
      if (rejected.has(id) || nodes.has(id) || parent.chain.length > AGY_NESTED_MAX_DEPTH) continue;
      const source = read(id, childFile, parent.id);
      if (!source?.openingDigest) continue;
      const chain = [...parent.chain, id];
      const binding = agySourceHash(JSON.stringify([parent.binding, digest, source.openingDigest]));
      const child = { id, file: childFile, parent, chain, source, binding, leafIdentity: source.identity };
      nodes.set(id, child);
      queue.push(child);
    }
  }
  const ownDescendants = queue.filter(node => node.chain.length > 2 && !node.chain.some(id => rejected.has(id)));
  return { nodes: new Map(ownDescendants.map(node => [node.id, node])), unavailable, rejected };
}

function agyNestedFileSignature(file) {
  const st = fs.lstatSync(file, { bigint: true });
  if (!st.isFile() || st.nlink !== 1n || st.isSymbolicLink() || fs.realpathSync(file) !== file) return '';
  return agyChildSourceSignature(file, st);
}

function createAgyNestedLineage() {
  const nestedSources = new Map();
  const nestedSource = (file, cid, parentId) => {
    try {
      const stamp = agyNestedFileSignature(file);
      if (!stamp) return null;
      const prior = nestedSources.get(file);
      if (prior?.stamp === stamp && prior.parentId === parentId) return prior.source;
      const bytes = readCompleteLocalAgyChildSource(file, AGY_NESTED_LINEAGE_MAX_BYTES, true);
      if (!bytes || bytes.signature !== stamp) return AGY_NESTED_SOURCE_UNAVAILABLE;
      const rows = bytes.text.split('\n').filter(Boolean).map(JSON.parse);
      if (!rows.length || rows.some(row => !row || typeof row !== 'object' || Array.isArray(row)
        || ['conversationId', 'conversation_id', 'session_id', 'sessionId', 'agent_id', 'child_id', 'subagent_id']
          .some(key => Object.hasOwn(row, key) && row[key] !== cid)
        || ['host', 'remote_host'].some(key => row[key]))) return null;
      const declarations = [], currentChildIds = new Set();
      const latestUser = rows.findLastIndex(row => row.type === 'USER_INPUT'
        && (row.source === 'USER_EXPLICIT' || !row.source));
      const queryStart = latestUser >= 0 ? latestUser
        : parentId && agyParentOpenedChildTurn(rows, parentId, { allowLater: true }) ? 0 : rows.length;
      for (const [index, row] of rows.entries()) {
        const children = row.type === 'INVOKE_SUBAGENT'
          ? parseSubAgentChildren(JSON.stringify(row)) : genericChildReceiptDeclarations(row) || [];
        const digest = children.length && agySourceHash(JSON.stringify(row));
        for (const { conversationId, transcriptPath } of children) {
          declarations.push({ conversationId, transcriptPath, digest });
          if (index >= queryStart) currentChildIds.add(conversationId);
        }
      }
      const firstRow = rows[0];
      const opening = parentId && agyParentOpenedChildTurn([firstRow], parentId);
      const openingDigest = opening && Number.isFinite(Date.parse(opening.sentAt))
        && Number.isFinite(Date.parse(firstRow.created_at))
        ? agySourceHash(JSON.stringify([firstRow.created_at, opening.sentAt, opening.delegated])) : '';
      const source = { identity: bytes.identity, signature: bytes.signature, openingDigest, declarations, currentChildIds };
      nestedSources.delete(file);
      nestedSources.set(file, { stamp, parentId, source });
      while (nestedSources.size > DEFAULT_MAX_TASKS * 8) nestedSources.delete(nestedSources.keys().next().value);
      return source;
    } catch (error) {
      return ['ENOENT', 'EACCES', 'EIO', 'EBUSY'].includes(error.code) ? AGY_NESTED_SOURCE_UNAVAILABLE : null;
    }
  };
  return (watch, homeDir) => {
    const root = agyNestedRoot(watch, homeDir);
    return root && !watch.clear_cancelled && !['unknown', 'unavailable'].includes(watch.native_source_state)
      ? agyNestedChildren(root, nestedSource) : { nodes: new Map(), unavailable: new Set(), rejected: new Set() };
  };
}

const defaultAgyNestedLineage = createAgyNestedLineage();

function agyNestedChildIds(watch) {
  if (process.env[AGY_CHILD_TAIL_FLAG_ENV] === '0') return [];
  return [...defaultAgyNestedLineage(watch, os.homedir()).nodes.keys()];
}

// The route of a retained-completion watch: '' local (no host at all), the host for SSH (every stated host equal),
// or null for anything else. Parent and child must share it.
function agyRetainedRouteHost(w) {
  if (!w || typeof w !== 'object') return null;
  if ((w.source || 'local') === 'local') return w.host || w.remote_host ? null : '';
  if (w.source !== 'ssh' || typeof w.host !== 'string' || !w.host) return null;
  return [w.host, w.remote_host].filter(v => v != null && v !== '').every(v => v === w.host) ? w.host : null;
}

/** Exact parent declaration + full child query + native idle invocation, on one route (local, or one SSH host). */
function agyLocalRetainedChildCompletion({ parentText, childText, rows, snapshot, parentTracking, childTracking, entry } = {}) {
  try {
    const p = parentTracking, c = childTracking, cid = c?.session_id;
    const route = agyRetainedRouteHost(p);
    if (!p || !c || route == null || agyRetainedRouteHost(c) !== route
      || p.kind !== 'ide_agent' || c.kind !== 'ide_agent' || p.provider !== 'gemini' || c.provider !== 'gemini'
      || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(cid || '') || cid === p.session_id
      || !p.transcript_path?.endsWith(`/brain/${p.session_id}/.system_generated/logs/transcript_full.jsonl`)
      || !c.transcript_path?.endsWith(`/brain/${cid}/.system_generated/logs/transcript_full.jsonl`)
      || typeof parentText !== 'string' || typeof childText !== 'string' || !parentText.endsWith('\n') || !childText.endsWith('\n')
      || Buffer.byteLength(parentText) > DEFAULT_MAX_DELTA_BYTES || Buffer.byteLength(childText) > DEFAULT_MAX_DELTA_BYTES
      || !entry || !Array.isArray(rows) || rows.length > 5000 || snapshot?.source_available === false
      || snapshot?.native_source_state === 'unavailable') return null;
    // Write order is kept for the child (its terminal planner must be the last record written);
    // native step order (lib/agy_transcript_order.js) is used for every step-based selection.
    const parse = (text, id) => {
      const written = text.split('\n').filter(Boolean).map(line => {
        const r = JSON.parse(line);
        if (!r || typeof r !== 'object' || Array.isArray(r) || !Number.isSafeInteger(r.step_index)
          || !nativeRange(r.created_at) || ['conversationId','conversation_id','session_id','sessionId']
            .some(k => Object.hasOwn(r,k) && r[k] !== id)
          || ['agent_id','child_id','subagent_id','host','remote_host'].some(k => r[k])) throw Error('native source');
        return r;
      });
      const ordered = agyStepOrderedRecords(written);
      if (!ordered) throw Error('native order');
      return { written, ordered };
    };
    const parentSource = parse(parentText,p.session_id), childSource = parse(childText,cid);
    const parents = parentSource.ordered, children = childSource.ordered;
    const parentUser = parents.findLast(r => r.type === 'USER_INPUT'), childUser = children.findLast(r => r.type === 'USER_INPUT');
    if (![parentUser,childUser].every(r => r?.source === 'USER_EXPLICIT' && r.status === 'DONE' && typeof r.content === 'string')) return null;
    const parentPrompt = stripUserRequestXml(parentUser.content), childPrompt = stripUserRequestXml(childUser.content);
    const primary = entry.events.findLast(e => e.kind === 'prompt' && !e.agent_id);
    const full = entry.latest_full_prompt;
    if (!primary || primary.text !== clamp(parentPrompt,CAPS.promptText)
      || (entry.event_abs_ms?.get(primary.seq) ?? entry.t0_abs_ms + primary.t) !== nativeRange(parentUser.created_at).min
      || (typeof full === 'string' && full.length ? entry.latest_full_prompt_seq !== primary.seq || full.length >= 4000 || full !== parentPrompt
        : parentPrompt.length > CAPS.promptText || primary.text !== parentPrompt)) return null;
    const currentParent = parents.filter(r => r.step_index > parentUser.step_index);
    const receipts = currentParent.filter(r => parseSubAgentChildren(JSON.stringify(r)).some(child => child.conversationId === cid
      && agyChildBrainTranscriptPath(p.transcript_path,p.session_id,child) === c.transcript_path));
    if (receipts.length !== 1 || receipts[0].source !== 'MODEL' || receipts[0].status !== 'DONE') return null;
    // The exact delegated prompt ties the child USER to this creation, including
    // same-index source replacement. Duplicate prompt candidates are ambiguous.
    // A call declares a batch (Subagents) or, the single-call form (AGY CLI 1.3.4 and 1.5.14, the app's new toolset),
    // exactly one child: lib/agy_child_question_continuity.js agySubagentDeclarations, the same reader as the question seam.
    const cli = agyDataRootFromPath(p.transcript_path).rootKind === 'cli';
    const declarations = currentParent.filter(r => r.step_index < receipts[0].step_index && r.type === 'PLANNER_RESPONSE' && r.source === 'MODEL')
      .flatMap(r => (r.tool_calls || []).filter(t => t.name === 'invoke_subagent').flatMap(t => agySubagentDeclarations(t.args, cli)))
      .filter(d => typeof d.Prompt === 'string' && d.Prompt === childPrompt);
    if (declarations.length !== 1 || nativeRange(childUser.created_at).min < nativeRange(parentUser.created_at).min) return null;
    const historical = { ...c, linked_at: new Date(0).toISOString() }, terminalMs = agyChildCompletionAt(snapshot,historical);
    const linkedMs = Date.parse(c.linked_at || '');
    if (!Number.isFinite(terminalMs) || !Number.isFinite(linkedMs) || terminalMs >= linkedMs) return null;
    const own = rows.filter(r => rawEventMatchesWatch('gemini',r?.body,historical));
    const terminal = own.findLast(r => rawEventName(r.body) === 'Stop');
    if (!terminal || terminal.t_ms !== terminalMs || own.some(r => r.t_ms > terminalMs)) return null;
    const userMs = nativeRange(childUser.created_at).min;
    const proofEntry = { events: [{ kind:'prompt', seq:1, text:clamp(childPrompt,CAPS.promptText) }, { kind:'stop', seq:2, text:'' }],
      t0_abs_ms:userMs, event_abs_ms:new Map([[1,userMs],[2,terminalMs]]), latest_full_prompt:childPrompt, latest_full_prompt_seq:1 };
    const terminalText = agyNativeTerminalText(childSource.written,own,historical,proofEntry,agySourceHash(childText));
    if (!terminalText) return null;
    const last = children.at(-1), lastMs = nativeRange(last.created_at).min;
    return { source:AGY_RETAINED_CHILD_COMPLETION_SOURCE, agent_id:cid, parent_session_id:p.session_id,
      parent_query_sha256:agySourceHash(JSON.stringify([parentUser.step_index,parentUser.source,parentUser.created_at,parentUser.content])),
      query_sha256:terminalText.query_sha256, parent_source_sha256:agySourceHash(parentText), source_sha256:agySourceHash(childText),
      native_started_ms:userMs, native_last_ms:lastMs, native_terminal_ms:terminalText.source_host_hook_clock_ms,
      native_terminal_source_ms:terminalText.source_host_hook_clock_ms, native_terminal_receipt_ms:terminalMs,
      native_clock_basis:terminalText.source_host_hook_clock_source, mode:'retained-history', stop_text:terminalText.text,
      native_planner_step_index:terminalText.native_planner_step_index, native_invocation_cursor:terminalText.native_invocation_cursor };
  } catch { return null; }
}

/**
 * LIVE agy per-child brain-transcript tail (ADMIT). Discovers children from the parent's
 * INVOKE_SUBAGENT tree (the authoritative parent→child link) and tails each child's own
 * transcript_full.jsonl (PLANNER_RESPONSE notes, RUN_COMMAND tool-start names, explicit cancellation).
 * Completion uses the exact child's native idle hook. Own model/effort ride raw native hooks,
 * joined by their invocation cursor to the exact child's latest native USER segment.
 * SSH discovery reuses the normal parent/child cache;
 * each child is read only from its bound remote brain. summaries-db is referenced nowhere.
 */
function createAgyChildLiveTail(options = {}) {
  const { isAntigravityTranscriptPath } = require('./antigravity_hook_signals');
  const homeDir = options.homeDir || os.homedir();
  const readParent = typeof options.readParent === 'function'
    ? options.readParent
    : (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } };
  const getSnapshot = typeof options.getSnapshot === 'function' ? options.getSnapshot : () => null;
  const ring = options.ring;
  // The lane's own folder and context reading (local agy-app / agy-cli, and agy-cli over SSH through this tail's runner;
  // lib/agy_child_own_metadata.js).
  const ownMetadata = require('./agy_child_own_metadata').createAgyChildOwnMetadataProducer({ ring, homeDir: options.homeDir });
  let tail;
  const metadataEpochs = new Map();
  const retainedCompletions = new Map();
  // Generic child scratch is reset on linked_at changes. This bounded private
  // receipt owns only an already appended gate, under its original enrollment.
  const questionContinuities = new Map();
  const recordContinuity = typeof options.recordingObserver === 'function' ? options.recordingObserver : null;
  const questionBindingKeys = ['kind','provider','surface','source','host','remote_host',
    'session_id','sessionId','conversation_id','conversationId','transcript_path','transcriptPath','transcript_full_path',
    'artifactDirectoryPath','artifact_directory_path','projects_root','workspace_path','state_location','linked_at'];
  const questionBinding = wt => JSON.stringify(Object.fromEntries(questionBindingKeys
    .filter(key => Object.hasOwn(wt || {},key) && wt[key] !== undefined).map(key => [key,wt[key]])));
  const questionKey = state => `${state.taskId}\0${state.childId}`;
  // Relink carry (follow-up "Carry AGY child open question across watch relink"; live agy-cli sub-agent-question-05
  // and -06 before their refusals were fixed). The generic tail rebuilds a child's state whenever the watch's
  // linked_at moves (a hook re-arm, a question pause's resume), and the child's open question lived only in that
  // state's parser scratch, so its own Post could no longer answer the gate and the lane stayed Blocked. The W63/W73
  // continuity proof stays primary: while it owns this child's gate the carry waits. Otherwise the rebuilt state of the
  // SAME child takes over the open entry (its question key and step) only when every watch binding field except
  // linked_at is unchanged, the same ring entry and turn still serve that exact gate open (no later answer, gate or
  // stop of this child), and the re-read child query clock is the one the gate opened under. The carry never opens,
  // answers or clears a gate: the unchanged parser answers it only on this child's own Post of the same step.
  const questionCarries = new Map();
  const carryBinding = wt => JSON.stringify(Object.fromEntries(questionBindingKeys
    .filter(key => key !== 'linked_at' && Object.hasOwn(wt || {},key) && wt[key] !== undefined).map(key => [key,wt[key]])));
  const carriedGateOpen = (carry, entry) => entry.events.some(e => e.seq === carry.gateSeq && e.kind === 'gate_open'
      && e.gate_kind === 'question' && e.agent_id === carry.childId)
    && !entry.events.some(e => e.agent_id === carry.childId && e.seq > carry.gateSeq
      && ['gate_answered','gate_open','stop'].includes(e.kind));
  const rememberQuestionCarry = state => {
    const key = questionKey(state), held = questionCarries.get(key), source = state.agyQuestionSource;
    const open = source?.open;
    if (held && held.state === state && held.open === open) return;
    if (!open) {if (held?.state === state) questionCarries.delete(key);return;}
    const gate = state.ringEntry?.events?.findLast(e => e.agent_id === state.childId && e.kind === 'gate_open'
      && e.gate_kind === 'question');
    questionCarries.delete(key);
    if (!gate || !Number.isFinite(source.queryMs) || !stateCurrent(state)) return;
    questionCarries.set(key,{state,open,childId:state.childId,gateSeq:gate.seq,queryMs:source.queryMs,
      entry:state.ringEntry,turn:state.ringTurn,binding:carryBinding(state.watchTracking),
      path:state.path,host:state.host,parentSessionId:state.parentSessionId});
    while (questionCarries.size > (options.maxTasks || DEFAULT_MAX_TASKS) * 8)
      questionCarries.delete(questionCarries.keys().next().value);
  };
  const adoptQuestionCarry = state => {
    const key = questionKey(state), carry = questionCarries.get(key), source = state.agyQuestionSource;
    if (!carry || carry.state === state) return;
    if (!tail.enabled() || !stateCurrent(state) || carry.entry !== state.ringEntry || carry.turn !== state.ringTurn
      || carry.path !== state.path || carry.host !== state.host || carry.parentSessionId !== state.parentSessionId
      || carry.binding !== carryBinding(state.watchTracking) || !carriedGateOpen(carry,state.ringEntry)) {
      questionCarries.delete(key);return;
    }
    // The proof owns the gate, the rebuilt state is not yet at the same child query, or it holds its own entry: wait.
    if (questionContinuities.has(key) || !source || source.open || source.queryMs !== carry.queryMs) return;
    source.open = {...carry.open};
    carry.state = state;carry.open = source.open;
  };
  const questionMaxBytes = Math.min(DEFAULT_MAX_DELTA_BYTES,Number.isFinite(options.maxBytes) && options.maxBytes > 0
    ? options.maxBytes : DEFAULT_MAX_DELTA_BYTES);
  const resumeFor = (id,wt) => {
    try {
      const proof = options.getPausedQuestionResume?.(id,wt);
      return proof && !proof.then && proof.taskId === id && proof.kind === 'agy-paused-parent-resume'
        && proof.needs_input === true && questionBinding(proof.after) === questionBinding(wt) ? proof : null;
    } catch { return null; }
  };
  // Poll normalization can replace the public watch and private wrapper while
  // preserving the same authenticated resume. Its opaque token stays stable.
  const sameResume = (a,b) => !!(a && b && a.token && a.token === b.token
    && questionBinding(a.before) === questionBinding(b.before)
    && questionBinding(a.after) === questionBinding(b.after));
  const hash = value => require('node:crypto').createHash('sha256').update(value).digest('hex');
  // W69 (recording only): a captured gate whose ownership ends OUTSIDE an attempt (withdrawn at a pump, its lane done or
  // gone, its snapshot lost, answered in place, evicted) writes one 'released' row with that reason and the polls skipped
  // since its last row. These ends were silent before: live app-picker-si-B04 withdrew its captured gate at the first
  // pump after the resume (the resume proof was refused) and its trace held no restore row at all.
  const releaseOwned = (key, owned, reason, watch = null) => {
    if (!recordContinuity || !owned?.receipt) return;
    try {
      const childId = key.slice(key.indexOf('\0') + 1), taskId = key.slice(0, key.indexOf('\0'));
      const skipped = owned.skippedUnchanged || 0; owned.skippedUnchanged = 0;
      recordContinuity('agy_child_question_continuity', {version:1,task_id:String(taskId),phase:'restore',outcome:'released',
        reason,child_sha256:hash(String(childId)),gate_seq:owned.receipt.gateSeq ?? null,
        original_linked_at:owned.originalChild?.linked_at ?? null,current_linked_at:watch?.linked_at ?? null,
        ask_pre_receipt_ms:null,ask_post_receipt_ms:null,question_resolved_at:null,snapshot_updated_at:null,
        skipped_unchanged:skipped,now_ms:Date.now()});
    } catch { /* recording never changes serving */ }
  };
  const releaseQuestion = (key, reason, watch = null) => {
    const owned = questionContinuities.get(key);
    if (!owned) return;
    questionContinuities.delete(key);
    releaseOwned(key, owned, reason, watch);
  };
  const metadataBinding = state => hash(JSON.stringify([state.watchTracking?.kind,state.watchTracking?.provider,
    state.watchTracking?.source,state.watchTracking?.host,state.watchTracking?.remote_host,
    state.watchTracking?.session_id,state.watchTracking?.conversation_id,state.watchTracking?.transcript_path,
    state.watchTracking?.projects_root,state.watchTracking?.linked_at,state.childId,state.path]));
  // The same binding without the link: equal across a re-arm of the same watch.
  const metadataScope = state => metadataBinding({...state,watchTracking:{...state.watchTracking,linked_at:null}});
  // Re-arm carry (independent review C5, 2026-10-27). A child gate answer resumes the paused parent watch with a later
  // linked_at and every other binding field unchanged (lib/watch_tracker.js resumeWatchTracking). The rebuilt child read
  // can state the child's model again only from a hook-store snapshot newer than that link: a finished child at once
  // (its completion snapshot), a waiting or working child only after its next own hook. Withdrawing the statement at the
  // re-arm served every AGY child's model and effort as null for one serving or up to 3 s after each child gate answer
  // (live A1b, A1c and C1-01/02/03). So the statement made under the earlier link of the same watch is carried, in the
  // same ring entry and turn, for the same child path, while the hook store still holds the child's snapshot under that
  // link, until the rebuilt read states it under the new link, which retires the carried rows. Any other end (source
  // loss, a changed query or source, a new turn, the tail off or dropped, a cancelled watch, any binding change other
  // than a later linked_at) withdraws it at once, as before. `${taskId}\0${childId}` -> the carried statement.
  const metadataCarries = new Map();
  const retireMetadataCarry = (state, current = '') => {
    const key = questionKey(state), carry = metadataCarries.get(key);
    if (!carry) return;
    metadataCarries.delete(key);
    if (carry.binding !== current && typeof ring.clearAgyChildMetadata === 'function')
      ring.clearAgyChildMetadata(state.taskId,{agent_id:state.childId,agy_child_metadata_binding:carry.binding,
        source:'agy-native-child-hook'},{ringEntry:state.ringEntry,turnId:state.ringTurn,current:()=>stateCurrent(state)});
  };
  // Whether this child's statement `binding` stays across this pump's watch change (see metadataCarries): its producer
  // state stated it under an earlier link of this same watch, or it is already carried from an earlier re-arm.
  const carryMetadata = (taskId, agentId, wt, entry, turn, binding) => {
    const key = `${taskId}\0${agentId}`, state = tail._childStates.get(key), held = metadataCarries.get(key);
    const source = held && held.binding === binding ? held
      : state && stateCurrent(state) && state.agyMetadataStamp && state.agyMetadataBinding === binding && state.agyMetadataScope
        ? {binding,scope:state.agyMetadataScope,linkedAt:state.agyMetadataLinkedAt,tracking:state.agyMetadataSourceTracking,
          entry:state.ringEntry,turn:state.ringTurn,path:state.path} : null;
    if (!source || !source.tracking || !tail.enabled() || !wt || wt.clear_cancelled || !state || state.path !== source.path
      || entry !== source.entry || turn !== source.turn || state.ringEntry !== entry || state.ringTurn !== turn
      || metadataScope({...state,watchTracking:wt}) !== source.scope
      || !(Date.parse(wt.linked_at || '') > Date.parse(source.linkedAt || ''))) return false;
    metadataCarries.delete(key);
    metadataCarries.set(key, source);
    while (metadataCarries.size > (options.maxTasks || DEFAULT_MAX_TASKS) * 8) metadataCarries.delete(metadataCarries.keys().next().value);
    return true;
  };
  // A re-armed child read with no snapshot under its new link yet: its carried statement holds while the hook store
  // still serves the child's snapshot under the link it was stated under.
  const carriedMetadataSourceHolds = async state => {
    const carry = metadataCarries.get(questionKey(state));
    if (!carry || carry.entry !== state.ringEntry || carry.turn !== state.ringTurn || carry.path !== state.path) return false;
    let prior;
    try { prior = await getSnapshot(carry.tracking); } catch { return false; }
    return !!prior && snapshotHostMatches(prior, state) && Number.isFinite(agyChildSnapshotAt(prior, carry.tracking));
  };
  const metadataWatchOwned = state => {
    if (state.nestedParentage) return nestedCurrent(state);
    const w=state.watchTracking,host=state.host || '';
    return !!(w && (w.source || 'local')===(host?'ssh':'local')
      && ['host','remote_host'].every(k=>!w[k] || w[k]===host)
      && ['session_id','conversation_id'].every(k=>!Object.hasOwn(w,k)||w[k]===state.parentSessionId)
      && String(w.transcript_path||'').includes(`/brain/${state.parentSessionId}/`)
      && String(state.path||'').includes(`/brain/${state.childId}/`));
  };
  const stateCurrent = state => !!(state && tail && tail._childStates.get(`${state.taskId}\0${state.childId}`)===state
    && ring.ensure(state.taskId)===state.ringEntry && state.ringEntry?.turn_id===state.ringTurn);
  // Permission resume can advance the row's linked_at without starting a new
  // watch or ring turn. Keep the verified child boundary for that link epoch.
  const childGenerations = new WeakMap();
  function currentGeneration(entry, wt, task, childId) {
    const proof = childGenerations.get(entry)?.get(childId);
    return proof?.task === task && proof?.turn === entry.turn_id && task?.created_at === proof.birth
      && proof.binding === carryBinding(wt) && proof.linkEpoch === agyWatchLinkEpoch(wt) ? proof : null;
  }

  function rearmChild(state, snapshot, rows, tracking, isCurrent) {
    if (state.host || !state.doneEmitted || !Number.isFinite(state.externalDoneMs)
      || !metadataWatchOwned(state) || !isCurrent()) return false;
    const header = agyChildRearmHeader(rows, snapshot, tracking, state.externalDoneMs);
    if (!header) return false;
    const signature = fileSignature(state.path);
    if (!signature || JSON.parse(signature).slice(0, 3).join('|') !== state.agyFileIdentity) return false;
    const { text, identity } = readCompleteLocalAgyChildSource(state.path, AGY_NESTED_LINEAGE_MAX_BYTES, true) || {};
    if (!text || fileSignature(state.path) !== signature) return false;
    const candidates = text.trimEnd().split('\n').map(line => JSON.parse(line))
      .filter(record => record?.step_index === header.step);
    const record = candidates[0];
    if (candidates.length !== 1 || ['conversationId', 'conversation_id', 'session_id', 'sessionId', 'agent_id']
      .some(key => Object.hasOwn(record, key) && record[key] !== state.childId)
      || record.host || record.remote_host) return false;
    const message = agyParentMessage(record, state.parentSessionId);
    const sent = nativeRange(message?.sentAt), created = nativeRange(record.created_at);
    if (!message?.content.trim() || !sent || !created || sent.max <= state.externalDoneMs
      || sent.min > header.at || created.min > header.at || created.max < sent.min || !isCurrent()) return false;
    const entry = state.ringEntry, task = state.ownSourceTask;
    let generations = childGenerations.get(entry);
    if (!generations) { generations = new Map(); childGenerations.set(entry, generations); }
    if (!generations.has(state.childId) && generations.size >= DEFAULT_MAX_TASKS * 8) return false;
    const { rootKind, rootDir } = agyDataRootFromPath(state.path);
    const prompt = rootKind === 'cli' && rootDir === agyDataRootFromPath(state.watchTracking.transcript_path).rootDir
      && agyLocalWatchFrontendKind(state.watchTracking) === 'cli' && created.min > state.externalDoneMs
      ? clampBlock(stripUserRequestXml(message.content), CAPS.promptText) : '';
    const nativeOpening = prompt ? { file: state.path, identity, signature, parentId: state.parentSessionId,
      recordHash: agyChildQueryFingerprint(record), at: created.min } : null;
    generations.set(state.childId, {
      at: header.at, step: header.step, task, birth: task?.created_at, turn: state.ringTurn,
      binding: carryBinding(state.watchTracking), linkEpoch: agyWatchLinkEpoch(state.watchTracking), nativeOpening,
    });
    if (nativeOpening) ring.append(state.taskId, [{ kind: 'prompt', agent_id: state.childId, text: prompt,
      abs_ms: nativeOpening.at, prompt_origin: 'child', agy_child_prompt_source: 'agy-native-parent-opening-message',
      agy_child_reopen_step: header.step }], undefined, { preserveKnownClock: true });
    state.doneEmitted = false;
    state.agyPermissionObservation = null;
    state.agyStopClockDeferred = null;
    ring.observeSubagent(state.taskId, { id: state.childId, state: 'working', abs_ms: header.at });
    return true;
  }

  function applyChildGeneration(state) {
    const proof = currentGeneration(state.ringEntry, state.watchTracking, state.ownSourceTask, state.childId);
    if (!proof || state.agyGenerationAt === proof.at) return;
    state.agyGenerationAt = proof.at;
    state.lastExternalStateMs = Math.max(state.lastExternalStateMs, proof.at);
    state.stopFloor = state.ringEntry.events.filter(event => event.kind === 'stop' && event.agent_id === state.childId
      && state.ringEntry.event_abs_ms.get(event.seq) < proof.at).length;
    const source = state.agyQuestionSource || (state.agyQuestionSource = {});
    source.queryMs = proof.at;
    source.answers = (source.answers || []).filter(answer => answer.step >= proof.step);
    delete source.agyParentOpening;
  }

  const ownQuestionRows = (rows,state) => Array.isArray(rows) ? rows.filter(row => [row?.body,row?.body?.payload]
    .some(body => body && (['session_id','sessionId','conversation_id','conversationId'].some(k => body[k] === state.childId)
      || ['transcript_path','transcriptPath','transcript_full_path'].some(k => body[k] === state.path)))) : null;
  const questionContinuityOnce = async (state,isCurrent,capture = false) => {
    const key = questionKey(state), retained = questionContinuities.get(key);
    if (state.nestedParentage || state.host || !isCurrent() || !tail.enabled() || !metadataWatchOwned(state)) return;
    const admitted = ring.subagentSnapshot(state.taskId).find(row => row.id === state.childId);
    if (!admitted || ['done','cancelled'].includes(admitted.state)) {
      releaseQuestion(key,!admitted ? 'lane-gone' : 'lane-done',state.watchTracking);return;
    }
    if (!capture && !retained?.resume) return;
    const ownership = capture ? {entry:state.ringEntry,turn:state.ringTurn,epoch:{},
      originalParent:{...state.parentTracking},originalChild:{...state.completionTracking},
      currentBinding:questionBinding(state.watchTracking)} : retained;
    if (capture) {
      questionContinuities.set(key,ownership);
      while (questionContinuities.size > (options.maxTasks || DEFAULT_MAX_TASKS) * 8)
        releaseQuestion(questionContinuities.keys().next().value,'evicted');
    }
    const bound = () => isCurrent() && tail.enabled() && metadataWatchOwned(state)
      && !state.watchTracking?.clear_cancelled
      && !['unavailable','unknown'].includes(state.watchTracking?.native_source_state)
      && questionContinuities.get(key) === ownership && ring.ensure(state.taskId) === ownership.entry
      && ownership.entry.turn_id === ownership.turn
      && !['done','cancelled'].includes(ring.subagentSnapshot(state.taskId).find(row => row.id === state.childId)?.state)
      && questionBinding(state.watchTracking) === ownership.currentBinding
      && (!ownership.resume || sameResume(resumeFor(state.taskId,state.watchTracking),ownership.resume));
    const discard = () => {if(questionContinuities.get(key) === ownership)questionContinuities.delete(key);};
    // W65 (recording only, never served): one row per continuity attempt while the production recorder is on.
    let snapshotSeen = null, rowsSeen = null;
    const record = (outcome, reason = null) => {
      if (!recordContinuity) return;
      try {
        const ask = name => (rowsSeen || []).filter(row => rawEventName(row?.body) === name
          && [row.body?.toolCall?.name, row.body?.payload?.toolCall?.name].includes('ask_question')).at(-1)?.t_ms ?? null;
        const gate = capture ? ring.snapshot(state.taskId,null).events.findLast(e => e.agent_id === state.childId && e.kind === 'gate_open')
          : null;
        const skipped = ownership.skippedUnchanged || 0; ownership.skippedUnchanged = 0;
        recordContinuity('agy_child_question_continuity', {version:1,task_id:String(state.taskId),phase:capture ? 'capture' : 'restore',
          outcome,reason,child_sha256:hash(String(state.childId)),gate_seq:capture ? gate?.seq ?? null : ownership.receipt?.gateSeq ?? null,
          original_linked_at:ownership.originalChild?.linked_at ?? null,current_linked_at:state.watchTracking?.linked_at ?? null,
          ask_pre_receipt_ms:ask('PreToolUse'),ask_post_receipt_ms:ask('PostToolUse'),
          question_resolved_at:snapshotSeen?.question_resolved_at || null,snapshot_updated_at:snapshotSeen?.updated_at || null,
          skipped_unchanged:skipped,now_ms:Date.now()});
      } catch { /* recording never changes serving */ }
    };
    // W63 (live app-picker-si-B02): the child's answer row can reach its transcript after the first poll that
    // follows the resume relink. A restore that cannot prove the answer yet keeps the receipt for later polls while
    // this exact ownership holds (bound(): same ring entry and turn, resume proof and binding, child admitted and not
    // done or cancelled), for at most AGY_CHILD_ANSWER_WAIT_MS from its first attempt. Every attempt re-validates the
    // whole receipt, so only this gate's own answer can close it. The capture path is unchanged.
    // An attempt whose inputs (both files' identity and size, the original child's snapshot, its own hook rows and
    // the ring) are those of the last failed attempt cannot succeed: it is skipped without reading the transcripts.
    const retryLater = (attempt = '', reason = 'exception') => {
      if (capture) {discard();record('capture-refused',reason);return;}
      if (!bound()) {discard();record('released','unbound');return;}
      if (!Number.isFinite(ownership.answerWaitUntil)) ownership.answerWaitUntil = Date.now() + AGY_CHILD_ANSWER_WAIT_MS;
      if (Date.now() > ownership.answerWaitUntil) {discard();record('released','wait-expired');return;}
      ownership.lastFailedAttempt = attempt;
      record('waiting',reason);
    };
    try {
      // The original link belongs to this captured gate. It is never inferred
      // from its Pre timestamp and never installed as a global parser floor.
      const snapshotTracking = capture ? state.completionTracking : ownership.originalChild;
      const snapshot = await getSnapshot(snapshotTracking);
      const rows = ownQuestionRows(await options.getChildHookRows(snapshotTracking,''),state);
      snapshotSeen = snapshot; rowsSeen = rows;
      if (!snapshot || ['unavailable','unknown'].includes(snapshot.native_source_state) || !rows || !bound()) {
        retryLater('', !snapshot || !rows ? 'snapshot-unavailable' : bound() ? 'source-unavailable' : 'unbound');return;
      }
      const signatureOf = (index, file) => fileSignature(file);
      const attempt = capture ? '' : JSON.stringify([signatureOf(0,state.parentTracking.transcript_path),signatureOf(1,state.path),
        snapshot.updated_at,snapshot.question_pending,snapshot.question_resolved_at,rows.length,rows.at(-1)?.t_ms ?? null,
        ring.ensure(state.taskId).next_seq]);
      if (attempt && attempt === ownership.lastFailedAttempt) {
        // Not an attempt: nothing it reads changed. Counted into the next recorded attempt; still bounded.
        if (!bound()) {discard();record('released','unbound');return;}
        if (Number.isFinite(ownership.answerWaitUntil) && Date.now() > ownership.answerWaitUntil) {discard();record('released','wait-expired');return;}
        ownership.skippedUnchanged = (ownership.skippedUnchanged || 0) + 1;return;
      }
      const [parent, child] = [readCompleteLocalAgyChildSource(state.parentTracking.transcript_path,questionMaxBytes),
          readCompleteLocalAgyChildSource(state.path,questionMaxBytes)];
      if (!parent || !child || !bound()) {retryLater(attempt,!parent || !child ? 'source-unreadable' : 'unbound');return;}
      const rowDigest = nativeDigest(rows);
      const current = () => {
        if (!bound()) return false;
        const latestSnapshot = getSnapshot(snapshotTracking), latestRows = options.getChildHookRows(snapshotTracking,'');
        if (latestSnapshot?.then || latestRows?.then) {
          Promise.resolve(latestSnapshot).catch(()=>{});Promise.resolve(latestRows).catch(()=>{});return false;
        }
        const latestParent = readCompleteLocalAgyChildSource(state.parentTracking.transcript_path,questionMaxBytes);
        const latestChild = readCompleteLocalAgyChildSource(state.path,questionMaxBytes);
        return latestSnapshot === snapshot && nativeDigest(ownQuestionRows(latestRows,state)) === rowDigest && bound()
          && latestParent?.signature === parent.signature && latestParent.digest === parent.digest
          && latestChild?.signature === child.signature && latestChild.digest === child.digest;
      };
      const input = {entry:state.ringEntry,bindingEpoch:ownership.epoch,parentTracking:state.parentTracking,
        childTracking:state.completionTracking,parentText:parent.text,childText:child.text,rows,snapshot,
        sourceLease:{complete:true,parentIdentity:parent.identity,childIdentity:child.identity,current}};
      const diagnostic = {};
      if (capture) {
        const receipt = captureAgyChildQuestionContinuity(input,diagnostic);
        if (receipt && current()) {ownership.receipt = receipt;record('captured');}
        else {discard();record('capture-refused',receipt ? 'source-changed' : diagnostic.reason || 'exception');}
        return;
      }
      const restored = restoreAgyChildQuestionContinuity({...input,receipt:ownership.receipt,
        resumeProof:{...ownership.resume,entry:ownership.entry,turn:ownership.turn,epoch:ownership.epoch}},diagnostic);
      if (!restored || !current()) {retryLater(attempt,restored ? 'source-changed' : diagnostic.reason || 'exception');return;}
      // Restore scratch before the existing native parser. The synchronous
      // final lease brackets its append; no continuity code fabricates events.
      // W73 (live app-picker-si-B06): the parser reads the snapshot with the tracking it was read under, the ORIGINAL
      // link (R34). With the resumed link, a poll that comes before the child's next hook (B06: 7 ms after the relink,
      // the snapshot last moved by the Post 1 ms before the new link) finds the snapshot older than its link and
      // returns no event: 'no-answer-event'. Only the floor differs; identity is the same child.
      const source = {...state.agyQuestionSource,...restored};
      const events = agyChildQuestionEventsFromHookRows(rows,snapshot,snapshotTracking,source);
      if (events.length === 1 && events[0].kind === 'gate_answered' && current()) {
        state.agyQuestionSource = source;
        ring.append(state.taskId,events);
        discard();
        record('answered');
      } else retryLater(attempt,'no-answer-event');
    } catch {retryLater();}
  };
  // keepCarry: a re-arm only (metadataCarries); the statement this child carries across it stays.
  const clearMetadata = (state, { keepCarry = false } = {}) => {
    if (!stateCurrent(state) || typeof ring.clearAgyChildMetadata!=='function') return;
    const binding = state.agyMetadataBinding || metadataBinding(state);
    if (!(keepCarry && metadataCarries.get(questionKey(state))?.binding === binding))
      ring.clearAgyChildMetadata(state.taskId,{agent_id:state.childId,
        agy_child_metadata_binding:binding,source:'agy-native-child-hook'},
        {ringEntry:state.ringEntry,turnId:state.ringTurn,current:()=>stateCurrent(state)});
    if (!keepCarry) retireMetadataCarry(state, binding);
    state.agyMetadataStamp='';
    state.agyMetadataSourceMemo=null;
  };
  const fileSignature = file => {try{const st=fs.lstatSync(file);return st.isFile()&&!st.isSymbolicLink()
    ? JSON.stringify([fs.realpathSync(file),st.dev,st.ino,st.size,st.mtimeMs,st.ctimeMs]) : '';}catch{return '';}};
  const nestedTurns = new WeakMap();
  const lineage = watch => defaultAgyNestedLineage(watch, homeDir);
  const nestedGraph = watch => lineage(watch).nodes;
  const nestedTurn = entry => {
    let known = nestedTurns.get(entry);
    if (!known || known.turn !== entry.turn_id) {
      known = { turn: entry.turn_id, lanes: new Map() };
      nestedTurns.set(entry, known);
    }
    return known.lanes;
  };
  const currentNestedNode = (state, graph = nestedGraph(state.watchTracking)) => {
    const enrolled = nestedTurn(state.ringEntry).get(state.childId);
    const live = graph.get(state.childId);
    if (enrolled?.binding === state.nestedParentage.binding && live?.binding === enrolled.binding
      && live.leafIdentity === state.nestedParentage.leafIdentity) return live;
    return null;
  };
  const nestedCurrent = (state, graph) => !!currentNestedNode(state, graph);
  const readNested = (file, state, maxReadBytes) => {
    const live = currentNestedNode(state);
    if (!live || file !== live.file) return null;
    // Consume only the next lines from the same physical revision whose
    // complete ancestry scan verified all receipt and owner records.
    const read = limit => readStableLocalAgyChildBytes(file, AGY_NESTED_LINEAGE_MAX_BYTES, {
      requireSingleLink: true, expectedSignature: live.source.signature, offset: state.offset, maxReadBytes: limit,
    });
    let slice = read(maxReadBytes);
    if (!slice) return null;
    let end = slice.bytes.lastIndexOf(0x0a) + 1;
    if (!end && slice.bytes.length) {
      // A verified complete native row can itself be wider than a body
      // batch. Consume only that one row so the offset can advance.
      slice = read(AGY_NESTED_LINEAGE_MAX_BYTES);
      if (!slice) return null;
      end = slice.bytes.indexOf(0x0a) + 1;
    }
    return { lines: slice.bytes.subarray(0, end).toString('utf8').split('\n'), nextOffset: slice.start + end };
  };
  const latestParentChildren = text => {
    if(typeof text!=='string'||Buffer.byteLength(text)>4*1024*1024)return [];
    const lines=text.split('\n').filter(Boolean);let last=-1;
    for(let i=0;i<lines.length;i++){try{const r=JSON.parse(lines[i]);if(r.type==='USER_INPUT'&&(r.source==='USER_EXPLICIT'||!r.source))last=i;}catch{}}
    return last < 0 ? [] : parseSubAgentChildren(lines.slice(last).join('\n'));
  };
  const appChildGates = new WeakMap();
  const appGateNow = typeof options.now === 'function' ? options.now : Date.now;
  function appPermissionGateCurrent(state, held, lane) {
    if (held.superseded || lane?.state !== 'blocked' || lane.last_ms !== held.at) return false;
    const supersedes = event => event.seq > held.seq && event.agent_id === state.childId
      && ['gate_open', 'gate_answered', 'stop'].includes(event.kind);
    held.superseded = state.ringEntry.events.some(supersedes)
      || state.ringEntry.thread_events.some(event => event.turn_id === state.ringTurn && supersedes(event));
    return !held.superseded;
  }
  async function appChildPermission(state, isCurrent) {
    if (options.appChildPermission !== true || state.host || state.nestedParentage) return null;
    const watch = state.watchTracking;
    const task = state.ownSourceTask;
    const current = () => isCurrent() && (!task || task.created_at === state.ownSourceBirth
      && (task.watch_tracking || task.paused_watch_tracking || task.completed_watch_tracking) === watch);
    const currentLane = () => ring.subagentSnapshot(state.taskId).find(row => row.id === state.childId);
    const lane = currentLane();
    if (!current() || !lane || !['working', 'blocked'].includes(lane.state) || watch.clear_cancelled
      || ['unavailable', 'unknown'].includes(watch.native_source_state) || !metadataWatchOwned(state)) return null;
    const link = agyWatchLinkEpoch(watch);
    const linkedMs = Date.parse(link || '');
    if (!Number.isFinite(linkedMs)) return null;
    const scope = agyBackgroundScope(watch, { homeDir });
    if (scope?.root !== path.resolve(homeDir, '.gemini', 'antigravity')) return null;
    let custody = appChildGates.get(state.ringEntry);
    if (custody?.turn !== state.ringTurn) {
      custody = { turn: state.ringTurn, gates: new Map() };
      appChildGates.set(state.ringEntry, custody);
    }
    let gate = custody.gates.get(state.childId);
    const binding = carryBinding(watch);
    if (gate) {
      if (gate.task !== task || gate.link !== link || gate.scope !== binding) return null;
      state.appPermissionSource = gate;
      if (gate.opened && !appPermissionGateCurrent(state, gate.opened, lane)) return null;
    }
    const receipt = agyWatchReceiptTranscript(watch, scope, { homeDir });
    const parent = receipt && appFileStamp(receipt), source = appFileStamp(state.path);
    const childScope = agyBackgroundScope({ ...state.completionTracking, artifact_directory_path: '', artifactDirectoryPath: '' }, { homeDir });
    if (!parent || !source || childScope?.root !== scope.root) return null;
    const db = childScope.db_path, parentDbPath = scope.db_path;
    const childDb = appPermissionDbStamp(db), parentDb = appPermissionDbStamp(parentDbPath);
    if (!childDb || !parentDb || gate && (gate.dbIdentity !== childDb.identity
      || gate.parentDbIdentity !== parentDb.identity || gate.sourceIdentity !== source.identity)) return null;

    const probe = state.appPermissionProbe || (state.appPermissionProbe = {});
    const child = cachedAppTranscript(probe, 'parentTranscript', receipt, parent,
      text => latestParentChildren(text).find(row => row.conversationId === state.childId));
    if (!child || agyChildBrainTranscriptPath(receipt, scope.conversation_id, child) !== state.path) return null;
    if (child.transcriptPath && ![state.path, state.path.replace(/transcript_full\.jsonl$/, 'transcript.jsonl')].includes(child.transcriptPath)) return null;
    const opening = cachedAppTranscript(probe, 'childTranscript', state.path, source, text => {
      const records = text.trimEnd().split('\n').map(line => JSON.parse(line));
      if (records.some(record => record.host || record.remote_host
        || ['conversationId', 'conversation_id', 'session_id'].some(key => Object.hasOwn(record, key) && record[key] !== state.childId))) return null;
      const turn = agyParentOpenedChildTurn(records, state.parentSessionId);
      const sent = nativeRange(turn?.sentAt);
      return sent && { sent, identity: agyChildQueryFingerprint(turn.opening) };
    });
    const now = appGateNow();
    if (!opening || opening.sent.max < linkedMs || opening.sent.min > now
      || gate && gate.openingIdentity !== opening.identity) return null;

    const snapshotCurrent = () => current() && carryBinding(watch) === binding
      && appPermissionDbStamp(parentDbPath)?.signature === parentDb.signature
      && appPermissionDbStamp(db)?.signature === childDb.signature
      && appFileStamp(receipt)?.signature === parent.signature && appFileStamp(state.path)?.signature === source.signature;
    const stepToRead = gate?.opened?.step;
    const revision = JSON.stringify([parentDb.signature, childDb.signature, stepToRead]);
    let row = probe.permission?.row;
    if (probe.permission?.revision !== revision) {
      try {
        const [parentOwn, childOwn, rows] = await Promise.all([
          probe.parentDb?.signature === parentDb.signature ? probe.parentDb.own
            : readAppPermissionTrajectorySource(readAgyDbRowsWithImmutableFallback, parentDbPath,
              state.parentSessionId, AGY_APP_PARENT_TRAJECTORY_SOURCES),
          probe.childDb?.signature === childDb.signature ? probe.childDb.own
            : readAppPermissionTrajectorySource(readAgyDbRowsWithImmutableFallback, db, state.childId,
              AGY_APP_CHILD_TRAJECTORY_SOURCES),
          appChildPermissionRows(db, stepToRead),
        ]);
        // Bind source verdicts and permission rows to the same physical revisions.
        if (!snapshotCurrent()) return null;
        probe.parentDb = { signature: parentDb.signature, own: parentOwn };
        probe.childDb = { signature: childDb.signature, own: childOwn };
        row = parentOwn && childOwn ? appPermissionObservation(rows, stepToRead, state.childId) : null;
        probe.permission = { revision, row, quiet: Array.isArray(rows) && !rows.some(
          entry => entry.status === AGY_APP_CHILD_WAITING_STATUS) };
      } catch { return null; }
    } else if (!snapshotCurrent()) return null;
    if (!probe.parentDb?.own || !probe.childDb?.own) return null;
    if (!gate) {
      if (!row || custody.gates.size >= AGY_NESTED_MAX_DESCENDANTS) return null;
      gate = { task, link, dbIdentity: childDb.identity, parentDbIdentity: parentDb.identity,
        sourceIdentity: source.identity, openingIdentity: opening.identity, scope: binding,
        opened: null, answered: new Set() };
      custody.gates.set(state.childId, gate);
      state.appPermissionSource = gate;
    }
    if (probe.permission?.quiet) state.appPermissionSourceQuiet = snapshotCurrent;
    if (!row) return null;
    if (!gate.opened) {
      if (row.status !== AGY_APP_CHILD_WAITING_STATUS || !row.requested
        || now <= state.lastExternalStateMs || now < lane.last_ms) return null;
      const episode = row.episode;
      return {
        state: 'blocked', stateMs: now, gateEvent: { kind: 'gate_open', gate_kind: 'permission',
          agy_native_step_index: row.step, agy_permission_episode_id: episode },
        acceptState: observed => !gate.opened && ['working', 'blocked'].includes(observed.state)
          && observed.last_ms <= now && snapshotCurrent(),
        onGateAppended: ({ seq }) => {
          // The display histories can evict the event while the native gate is still open.
          // Keep only the receipt of the event actually appended under this watch and turn.
          gate.opened = { at: now, seq, step: row.step, episode, callIdentity: row.callIdentity,
            permissionIdentity: row.permissionIdentity };
        },
      };
    }
    const held = gate.opened;
    const { at, step, episode } = held;
    if (row.waiting || row.callIdentity !== held.callIdentity) return null;
    const matchingPermission = row.hasPermissions && row.permissionIdentity === held.permissionIdentity;
    const gateCurrent = observed => gate.opened === held && appPermissionGateCurrent(state, held, observed) && snapshotCurrent();
    if ((!row.hasPermissions || matchingPermission) && AGY_TERMINAL_STEP_STATUSES.has(row.status))
      state.appPermissionIdleQualified = () => gateCurrent(currentLane());
    const approved = [2, 3].includes(row.status) && matchingPermission && row.approved;
    // 2.35.2 can execute a one-time-approved command without writing any
    // permissions blob. Only the exact command at RUNNING proves it left the
    // gate and is active. A blob-less DONE might never have executed.
    const executing = row.status === 2 && row.runCommand && !row.hasPermissions;
    if (now <= at || !(approved || executing)) return null;
    return {
      state: 'working', stateMs: now, gateEvent: { kind: 'gate_answered', waited_ms: now - at,
        agy_permission_episode_id: episode, agy_native_step_index: step },
      acceptState: gateCurrent,
      onGateAppended: () => {
        gate.answered.add(episode);
        // A retained pathless request remains recognizable as long as the
        // raw hook journal can still return it.
        while (gate.answered.size > HOOK_JOURNAL_MAX) gate.answered.delete(gate.answered.values().next().value);
        gate.opened = null;
      },
    };
  }
  const clearRetainedCompletion = state => {
    const key = `${state.taskId}\0${state.childId}`, projection = retainedCompletions.get(key);
    if (!projection || typeof ring.clearAgyRetainedChildCompletion !== 'function') return;
    const current = () => ring.ensure(state.taskId) === state.ringEntry && state.ringEntry?.turn_id === state.ringTurn;
    if (ring.clearAgyRetainedChildCompletion(state.taskId,projection,
      {ringEntry:state.ringEntry,turnId:state.ringTurn,current})) retainedCompletions.delete(key);
  };
  const retainedCompletionOnce = async state => {
    if (state.nestedParentage || typeof options.getChildHookRows !== 'function' || typeof ring.observeAgyRetainedChildCompletion !== 'function'
      || !stateCurrent(state) || !metadataWatchOwned(state) || state.host || !tail.enabled()) {
      clearRetainedCompletion(state); return;
    }
    const binding = metadataBinding(state), epoch = metadataEpochs.get(state.taskId);
    const bound = () => stateCurrent(state) && tail.enabled() && metadataWatchOwned(state)
      && metadataBinding(state) === binding && metadataEpochs.get(state.taskId) === epoch;
    try {
      const max = Math.min(DEFAULT_MAX_DELTA_BYTES,Number.isFinite(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : DEFAULT_MAX_DELTA_BYTES);
      const [parent, child] = [readCompleteLocalAgyChildSource(state.parentTracking.transcript_path,max), readCompleteLocalAgyChildSource(state.path,max)];
      if (!parent || !child || !bound()) {clearRetainedCompletion(state);return;}
      const historical = {...state.completionTracking,linked_at:new Date(0).toISOString()};
      const snapshot = await getSnapshot(historical);
      if (!bound()) return;
      const rows = await options.getChildHookRows(historical,'');
      if (!bound()) return;
      const projection = agyLocalRetainedChildCompletion({parentText:parent.text,childText:child.text,rows,snapshot,
        parentTracking:state.parentTracking,childTracking:state.completionTracking,entry:state.ringEntry});
      const minimum = state.agyModelSource?.minimumPreReceipt;
      const pre = (Array.isArray(rows) ? rows : []).filter(row => rawEventMatchesWatch('gemini',row?.body,historical))
        .findLast(row => rawEventName(row.body) === 'PreInvocation');
      if (!projection || Number.isFinite(minimum) && (!pre || pre.t_ms <= minimum)) {clearRetainedCompletion(state);return;}
      // Production exposes the shared provider journal. Only this child's exact
      // admitted rows can change its lease; another conversation's traffic is
      // independent of the retained native completion.
      const ownRowDigest = value => Array.isArray(value) && value.length <= 5000
        ? hash(JSON.stringify(value.filter(row => rawEventMatchesWatch('gemini',row?.body,historical)))) : null;
      const rowDigest = ownRowDigest(rows);
      // Acquire asynchronous inputs first; the final lease check is synchronous
      // and rereads both exact sources, not an earlier incremental prefix.
      if (await getSnapshot(historical) !== snapshot || !bound()) {if(bound())clearRetainedCompletion(state);return;}
      const current = () => {
        if (!bound()) return false;
        const latestSnapshot = getSnapshot(historical), latestRows = options.getChildHookRows(historical,'');
        if (latestSnapshot?.then || latestRows?.then) {
          Promise.resolve(latestSnapshot).catch(()=>{});Promise.resolve(latestRows).catch(()=>{});return false;
        }
        const latestParent = readCompleteLocalAgyChildSource(state.parentTracking.transcript_path,max);
        const latestChild = readCompleteLocalAgyChildSource(state.path,max);
        return latestSnapshot === snapshot && ownRowDigest(latestRows) === rowDigest && bound()
          && latestParent?.signature === parent.signature && latestParent.digest === parent.digest
          && latestChild?.signature === child.signature && latestChild.digest === child.digest;
      };
      projection.binding = binding;
      if (ring.observeAgyRetainedChildCompletion(state.taskId,projection,
        {ringEntry:state.ringEntry,turnId:state.ringTurn,current})) {
        retainedCompletions.set(`${state.taskId}\0${state.childId}`,projection);
      } else if (bound()) clearRetainedCompletion(state);
    } catch {if(bound())clearRetainedCompletion(state);}
  };
  const snapshotHostMatches = (snapshot, state) => {
    if (!state.host) return true;
    const hosts = ['remote_host', 'host'].map(key => String(snapshot?.[key] || '').trim()).filter(Boolean);
    return hosts.length > 0 && hosts.every(host => host === state.host)
      && (!snapshot.source || snapshot.source === 'ssh');
  };
  const recordMatchesChild = (record, state) => {
    if (!state.host) return true;
    for (const key of ['conversationId', 'conversation_id', 'session_id']) {
      if (Object.hasOwn(record, key) && record[key] !== state.childId) return false;
    }
    for (const key of ['host', 'remote_host']) {
      if (Object.hasOwn(record, key) && record[key] !== state.host) return false;
    }
    return true;
  };
  tail = createChildTranscriptLiveTail({
    ...options,
    homeDir,
    mode: 'admit',
    _agyNestedCurrent: nestedCurrent,
    _agyNestedRead: readNested,
    extract: (entries, _meta, state) => {
      state.agyQuestionSource = rememberAgyChildQuestionSource(entries, state.agyQuestionSource,
        { parentCid: state.parentSessionId });
      const oldQuery=state.agyModelSource?.queryHash,oldStep=state.agyModelSource?.queryStep;
      state.agyModelSource=rememberAgyChildNativeModelSource(entries,state.agyModelSource,{parentCid:state.parentSessionId});
      for (const entry of entries) {
        const clock = agyChildQueryClock(entry?.record, state.agyModelSource);
        if (clock) state.agyModelNativeQueryClock = clock;
      }
      if(oldQuery && oldQuery!==state.agyModelSource.queryHash) {
        if(state.agyModelSource.queryStep<=oldStep)state.agyModelSource.minimumPreReceipt=state.agyMetadataInvocationReceipt;
        else delete state.agyModelSource.minimumPreReceipt;
        clearMetadata(state);
      }
      // Recover the same-index replacement fence from a hydrated model row. A
      // restart must not make old hooks authoritative for different native USER text.
      const carried=metadataCarries.get(questionKey(state))?.binding;
      const prior=ring.snapshot(state.taskId).events.findLast(e=>e.agent_id===state.childId
        && e.agy_child_metadata_source==='agy-native-child-hook'
        && (e.agy_child_metadata_binding===metadataBinding(state) || !!carried && e.agy_child_metadata_binding===carried));
      if(prior && prior.agy_child_metadata_query_sha256!==state.agyModelSource.queryHash
        && prior.agy_child_metadata_query_step===state.agyModelSource.queryStep){
        state.agyModelSource.minimumPreReceipt=prior.agy_child_metadata_invocation_receipt_ms;
        clearMetadata(state);
      }
      return agyChildFactsFromRecords(entries, { parentCid: state.parentSessionId });
    },
    afterRead: async (state, isCurrent) => {
      if (!isCurrent()) return;
      await ownMetadata.observe(state, isCurrent);
      if (typeof options.getChildHookRows !== 'function') {clearMetadata(state);return;}
      await questionContinuityOnce(state,isCurrent);
      if (!isCurrent()) return;
      const sourceBinding=metadataBinding(state);
      const sourceEpoch=metadataEpochs.get(state.taskId);
      const modelCurrent=()=>isCurrent()&&metadataWatchOwned(state)&&metadataBinding(state)===sourceBinding
        && metadataEpochs.get(state.taskId)===sourceEpoch;
      let tracking=state.completionTracking,snapshot,rows;
      state.agyHookRowsSeen=null; // this read's own hook rows, for doneWhen's stop clock (never awaited there)
      state.agyHookRowsSnapshot=null; // the snapshot those rows were read against (unchanged across the read)
      // W73 (live B06): right after a resume relink the child has no hook since the new link, so its snapshot for that
      // link is momentarily absent. A resumed gate is judged against its original link by its own bounded attempts;
      // only a gate without an adopted resume is released here.
      const releaseUnresumed = () => {const key=questionKey(state);if(!questionContinuities.get(key)?.resume)releaseQuestion(key,'snapshot-unavailable',state.watchTracking);};
      try{snapshot=await getSnapshot(tracking);}catch{if(isCurrent()){clearMetadata(state);releaseUnresumed();}return;}
      if(!isCurrent())return;
      // A completed child may predate enrollment. Its native terminal source can
      // qualify metadata without pretending that enrollment began its generation.
      if(!snapshot){const historical={...tracking,linked_at:new Date(0).toISOString()};
        try{const prior=await getSnapshot(historical);if(Number.isFinite(agyChildCompletionAt(prior,historical))){tracking=historical;snapshot=prior;}}catch{}
      }
      if(!isCurrent())return;
      if(!snapshot||!snapshotHostMatches(snapshot,state)){
        // No snapshot at all: this read's own hook rows still say whether the child ever journalled a hook (the hookless
        // child's lane path in doneWhen needs that fact; it never reads the journal itself).
        if(!snapshot){try{const rows=await options.getChildHookRows(tracking,'');if(isCurrent())state.agyHookRowsSeen=Array.isArray(rows)?rows:null;}catch{}}
        // A re-armed watch with no hook under its new link yet keeps the statement it carries (metadataCarries).
        clearMetadata(state,{keepCarry:!snapshot&&isCurrent()&&await carriedMetadataSourceHolds(state)});
        if(snapshot)releaseQuestion(questionKey(state),'snapshot-unavailable',state.watchTracking);else releaseUnresumed();
        return;
      }
      try{rows=await options.getChildHookRows(tracking,'');}catch{if(isCurrent())clearMetadata(state);return;}
      state.agyHookRowsSeen=rows;
      if(!isCurrent())return;
      if(await getSnapshot(tracking)!==snapshot || !isCurrent()) {if(isCurrent())clearMetadata(state);return;}
      state.agyHookRowsSnapshot=snapshot;
      const parent = state.parentTracking;
      if (!parent) return;
      const nestedSource = () => currentNestedNode(state)?.parent.source;
      const parentSource = () => state.nestedParentage ? nestedSource() : readParent(parent.transcript_path);
      const verifiedParent = parentSource();
      const stillOwned = state.nestedParentage ? !!verifiedParent
        : parseSubAgentChildren(verifiedParent).some(child => child.conversationId === state.childId
          && agyChildBrainTranscriptPath(parent.transcript_path,state.parentSessionId,child) === state.path);
      if (!stillOwned || !isCurrent()) {if(isCurrent())clearMetadata(state);return;}
      let admitted = options.ring.subagentSnapshot(state.taskId).find(row => row.id === state.childId);
      if (!admitted) return;
      if (!isCurrent()) return;
      if (admitted.state === 'done' && rearmChild(state, snapshot, rows, tracking, isCurrent))
        admitted = options.ring.subagentSnapshot(state.taskId).find(row => row.id === state.childId);
      applyChildGeneration(state);
      const parentOwnsQuery = state.nestedParentage ? verifiedParent.currentChildIds.has(state.childId)
        : latestParentChildren(verifiedParent).some(child => child.conversationId === state.childId
          && agyChildBrainTranscriptPath(parent.transcript_path,state.parentSessionId,child) === state.path);
      const completeSource = state.agyReadFileSignature && state.agyReadFileSignature===fileSignature(state.path)
          && fs.statSync(state.path).size===state.offset;
      // A native export may replace an earlier USER prefix without changing the
      // inode, even while growing. Incremental body offsets cannot establish the
      // current metadata query in that case. Reacquire only a complete bounded
      // own source; this does not replay or replace its body/lifecycle rows.
      const readMetadataSource = async () => {
        const max=Math.min(512*1024,Number.isFinite(options.maxBytes)&&options.maxBytes>0?options.maxBytes:512*1024);
        let text='',signature='';
          signature=fileSignature(state.path);
          if(!signature||signature!==state.agyReadFileSignature||fs.statSync(state.path).size>max)return null;
          if(state.agyMetadataSourceMemo?.signature===signature)return state.agyMetadataSourceMemo;
          const fd=fs.openSync(state.path,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0)|(fs.constants.O_NONBLOCK||0));
          try{
            const stat=fs.fstatSync(fd),identity=JSON.parse(signature);
            if(!stat.isFile()||stat.size>max||stat.dev!==identity[1]||stat.ino!==identity[2])return null;
            const bytes=Buffer.alloc(stat.size+1),count=fs.readSync(fd,bytes,0,bytes.length,0);
            if(count!==stat.size||count>max||fs.fstatSync(fd).size!==stat.size)return null;
            text=bytes.subarray(0,count).toString('utf8');
            if(!text.endsWith('\n')||fileSignature(state.path)!==signature)return null;
          }finally{fs.closeSync(fd);}
        const entries=[];
        for(const line of text.split('\n').filter(Boolean)){
          const record=JSON.parse(line);
          if(!record||typeof record!=='object'||Array.isArray(record)
            || ['conversationId','conversation_id','session_id','sessionId','agent_id','child_id','subagent_id']
              .some(key=>Object.hasOwn(record,key)&&record[key]!==state.childId)
            || ['host','remote_host'].some(key=>Object.hasOwn(record,key)&&record[key]!==state.host))return null;
          entries.push({record});
        }
        const source=rememberAgyChildNativeModelSource(entries,{},{parentCid:state.parentSessionId});
        const clock=entries.map(({record})=>agyChildQueryClock(record,source)).filter(Boolean).at(-1)||null;
        // Cache only hashes/indices/native dates, never the full prompt or prose.
        const result={signature,digest:hash(text),source,clock};
        if(signature)state.agyMetadataSourceMemo=result;
        return result;
      };
      let metadataSource=null;
      if(parentOwnsQuery&&completeSource&&modelCurrent())try{metadataSource=await readMetadataSource();}catch{}
      if(!modelCurrent()){if(isCurrent())clearMetadata(state);return;}
      if(metadataSource){
        const old=state.agyModelSource,next={...metadataSource.source};
        if(next.queryHash===old?.queryHash)next.minimumPreReceipt=old.minimumPreReceipt;
        else if(old?.queryHash){
          if(next.queryStep<=old.queryStep)next.minimumPreReceipt=state.agyMetadataInvocationReceipt;
          clearMetadata(state);
        }
        state.agyModelSource=next;
        state.agyModelNativeQueryClock=metadataSource.clock;
      }
      let model=metadataSource&&parentOwnsQuery&&completeSource&&modelCurrent()?agyChildNativeModelFromHookRows(rows,snapshot,tracking,state.agyModelSource):null;
      if (model && !agyChildModelQueryClockQualified(rows,tracking,model,state.agyModelNativeQueryClock)) model=null;
      if(!model)clearMetadata(state);
      else {
        const binding=metadataBinding(state),stamp=JSON.stringify([binding,model.native_query_sha256,model.model,model.effort||'',model.hook_receipt_ms]);
        if(state.agyMetadataStamp!==stamp && modelCurrent()) {
          if(!modelCurrent() || await getSnapshot(tracking)!==snapshot || !modelCurrent()){if(isCurrent())clearMetadata(state);return;}
            // Recheck the actual parent query before publishing: a stale remote ID
            // cache cannot rescue a child declared only by an earlier parent USER.
            if(parentSource()!==verifiedParent || state.agyReadFileSignature!==fileSignature(state.path)){clearMetadata(state);return;}
            if(!modelCurrent()){if(isCurrent())clearMetadata(state);return;}
            ring.append(state.taskId,[{kind:'meta',agent_id:state.childId,abs_ms:model.hook_receipt_ms,
              model:model.model,...(model.effort?{effort:model.effort}:{effort_cleared:true}),model_source:model.model_source,
              model_observed_at:model.model_observed_at,metadata_time_basis:model.metadata_time_basis,
              agy_child_metadata_source:'agy-native-child-hook',agy_child_metadata_binding:binding,
              agy_child_metadata_query_sha256:model.native_query_sha256,agy_child_metadata_query_step:model.native_query_step,
              agy_child_metadata_invocation_receipt_ms:model.invocation_receipt_ms,
              agy_child_metadata_invocation_cursor:model.native_invocation_cursor,agy_child_metadata_hook_name:model.hook_name,
              agy_child_metadata_available:true}]);
            state.agyMetadataBinding=binding;state.agyMetadataStamp=stamp;state.agyMetadataInvocationReceipt=model.invocation_receipt_ms;
            // A later qualified re-arm carries this child's own statement.
            state.agyMetadataScope=metadataScope(state);state.agyMetadataLinkedAt=state.watchTracking?.linked_at;
            state.agyMetadataSourceTracking={...tracking};
            retireMetadataCarry(state,binding);
        }
      }
      if (admitted.state === 'done' || admitted.state === 'cancelled') {
        // W78 (R50-1): an answer held for its row is served before the lane's end stops this parser for good, labelled
        // if the row was read, unlabelled otherwise (as base served it); no gate opens on an ended lane.
        if (state.agyQuestionSource?.open) {
          const flushed = agyChildQuestionEventsFromHookRows(rows,snapshot,tracking,state.agyQuestionSource,{flush:true})
            .filter(event => event.kind === 'gate_answered');
          if (flushed.length) options.ring.append(state.taskId,flushed);
        }
        questionCarries.delete(questionKey(state));
        releaseQuestion(questionKey(state),'lane-done',state.watchTracking);return;
      }
      const questionSource = state.agyQuestionSource || (state.agyQuestionSource = {});
      if (options.ring.snapshot(state.taskId,null).events.some(event => event.kind === 'prompt' && !event.agent_id)) {
        questionSource.parentQueryMs = state.ringEntry.t0_abs_ms;
      }
      adoptQuestionCarry(state);
      const events = agyChildQuestionEventsFromHookRows(rows,snapshot,tracking,questionSource);
      if (events.length) options.ring.append(state.taskId,events);
      rememberQuestionCarry(state);
      if (events.length) {
        if(events.some(event => event.kind === 'gate_answered'))releaseQuestion(questionKey(state),'gate-answered',state.watchTracking);
        if(events.some(event => event.kind === 'gate_open'))await questionContinuityOnce(state,isCurrent,true);
      }
    },
    doneWhen: async (_resolved, state, isCurrent) => {
      state.appPermissionIdleQualified = null;
      state.appPermissionSourceQuiet = null;
      const tracking = state.completionTracking;
      const snapshot = await getSnapshot(tracking);
      if (snapshot && !snapshotHostMatches(snapshot, state)) return null;
      if (!Number.isFinite(agyChildSnapshotAt(snapshot, tracking))) {
        const permission = await appChildPermission(state, isCurrent);
        if (!isCurrent()) return null;
        if (permission) return permission;
      }
      // A child that emits no hooks (a custom define_subagent type: live agy-cli SSH robust-sub-agent attempt 02) never
      // gets a hook snapshot. Only a child with NO own journalled hook row is hookless (a hooked child whose snapshot is
      // momentarily absent, a W73 resume relink, keeps the hook path). Its lane ends on its own summaries row turning
      // terminal (fully idle: done; killed: cancelled), freshly read (never a stale or failed read), with that change
      // observed after the link (lib/agy_child_summary_state.js). The stop sits at the row's OWN last_modified_time, on
      // the same host clock as the child's records the lane started from (review fix: never a mixed-host interval), and
      // not before its last record. Seen running first, or a row already terminal at first observation whose own
      // modification is after the link: locally the row's clock is the link's; over ssh its remote write age is carried
      // onto the local clock (last_modified_local_ms, never later than the true moment), and without a usable remote
      // clock such a row never ends the lane (the parent's cascade hold stays bounded).
      // A pathless DB notice is not an absent hook. Treat it as compatible
      // with the independent summary only for an exact qualified episode and
      // a current committed source showing that permission is no longer waiting.
      const appPermissionNoLongerWaiting = episode => {
        const source = state.appPermissionSource;
        return !!episode && (source?.opened?.episode === episode && state.appPermissionIdleQualified?.()
          || source?.answered.has(episode) && state.appPermissionSourceQuiet?.());
      };
      const pathlessAppNotice = !snapshot?.transcript_path
        && appPermissionNoLongerWaiting(snapshot?.agy_permission_episode_id);
      if ((!snapshot || pathlessAppNotice) && typeof options.getHooklessChildState === 'function') {
        const rows = state.agyHookRowsSeen;
        const { normalizeAgyHookBody } = require('./antigravity_hook_signals');
        const journalled = !Array.isArray(rows) ? null : rows.some(row => {
          if (!row?.body || typeof row.body !== 'object') return false;
          const meta = normalizeAgyHookBody(row?.body);
          // Missing paths do not prove a matching ID's hook belongs elsewhere: it may be pending ingestion/relink.
          // Only an explicitly different path excludes it; inspect both native layers, as the shared ID matcher permits
          // a parent wrapper to carry its child's path and therefore does not impose exact paths when an ID is present.
          const paths = [meta?.transcriptPath, ...[row.body, row.body.payload].filter(v => v && typeof v === 'object')
            .flatMap(v => [v.transcriptPath, v.transcript_path])].filter(v => v != null && v !== '');
          const namesChild = meta?.conversationId === state.childId || [row.body, row.body.payload]
            .some(v => v && typeof v === 'object' && ['conversationId', 'conversation_id', 'session_id'].some(k => v[k] === state.childId));
          if (namesChild && !paths.length && row.body.agy_permission_batch_id
            && appPermissionNoLongerWaiting(row.body.agy_permission_episode_id)) return false;
          return namesChild && paths.every(v => typeof v === 'string' && v.trim() === tracking.transcript_path)
            && rawEventMatchesWatch('gemini', row?.body, tracking);
        });
        if (journalled === false) {
          let native = null;
          try { native = options.getHooklessChildState(tracking, state.childId); } catch { native = null; }
          const linkedMs = Date.parse(tracking?.linked_at || '');
          const endMs = native?.last_modified_ms;
          const appGate = state.appPermissionSource?.opened;
          const terminal = native?.available === true
            && (native.killed === true || native.idle === true && (!appGate || state.appPermissionIdleQualified?.()));
          const ordered = Number.isFinite(endMs) && endMs >= (state.lastRecordMs || 0)
            && Number.isFinite(native?.changed_ms) && Number.isFinite(linkedMs) && native.changed_ms >= linkedMs;
          const localEndMs = !state.host ? endMs : native?.last_modified_local_ms;
          const witnessed = native?.seen_running === true || (Number.isFinite(localEndMs) && localEndMs >= linkedMs);
          if (terminal && ordered && witnessed)
            return { doneMs: endMs, ...(native.killed === true ? { endState: 'cancelled' } : {}),
              stopFields: { agy_child_stop_clock: 'agy-native-summaries-row-terminal' } };
          return null;
        }
      }
      const at = agyChildCompletionAt(snapshot, tracking);
      if (Number.isFinite(at)) {
        // The stamp is judged only on hook rows read against this very completion snapshot (review fix: the ingest-lag
        // match must never pick a row from rows read before the snapshot changed). A completion seen after this read's
        // rows waits for the next read's, at most AGY_STOP_CLOCK_DEFERRALS reads, then serves the receipt basis.
        const sameRead = state.agyHookRowsSnapshot === snapshot;
        if (Number.isFinite(state.agyGenerationAt)) {
          const own = sameRead && agyOwnHookClockAt(state.agyHookRowsSeen, tracking, at,
            { name: 'Stop', ingestLagMs: AGY_STOP_INGEST_LAG_MS });
          // A freshly received, undated Stop could still be the previous
          // round's Stop delivered late. Its own source clock must order it.
          if (!own?.stamped || own.ms <= state.agyGenerationAt) return null;
          return { doneMs: at, stopAbsMs: own.ms,
            stopFields: { agy_hook_source_observed_ms: own.ms, agy_child_stop_clock: 'agy-hook-process-stop-clock' } };
        }
        if (!sameRead && typeof options.getChildHookRows === 'function') {
          const deferred = state.agyStopClockDeferred?.at === at ? state.agyStopClockDeferred.n : 0;
          if (deferred < AGY_STOP_CLOCK_DEFERRALS) { state.agyStopClockDeferred = { at, n: deferred + 1 }; return null; }
        }
        // The hook rows this read already obtained (afterRead): doneWhen never waits on the journal again.
        const stop = sameRead ? agyChildStopClock(state.agyHookRowsSeen, tracking, at, state.agyModelNativeQueryClock)
          : { agy_child_stop_clock: 'orchestra-hook-receipt' };
        return { doneMs: at, stopFields: stop, ...(stop.agy_hook_source_observed_ms != null ? { stopAbsMs: stop.agy_hook_source_observed_ms } : {}) };
      }
      const activity = agyChildActivityState(snapshot, tracking);
      if (activity) {
        state.agyPermissionObservation = activity.state === 'blocked'
          && snapshot.permission_pending === true && snapshot.question_pending === false
          ? { at: activity.stateMs, episode: snapshot.agy_permission_episode_id || '' } : null;
        clearRetainedCompletion(state);
        return activity;
      }
      if (!state.host) {await retainedCompletionOnce(state);return null;}
      return null;
    },
    recordTime: (r) => { const t = Date.parse((r && r.created_at) || ''); return Number.isFinite(t) ? t : 0; },
    envFlag: options.envFlag || AGY_CHILD_TAIL_FLAG_ENV,
    // Path guard: only tail agy transcript_full.jsonl paths (never an arbitrary file).
    assertPath: (p, _home, state) => {
      if(state.host)return '';
      if(!isAntigravityTranscriptPath(String(p||'')))return '';
      const signature=fileSignature(p);if(!signature){clearMetadata(state);return '';}
      const identity=JSON.parse(signature).slice(0,3).join('|');
      if(state.agyFileIdentity && state.agyFileIdentity!==identity){
        clearMetadata(state);state.agyModelSource={minimumPreReceipt:state.agyMetadataInvocationReceipt};state.offset=0;
      }
      state.agyFileIdentity=identity;state.agyReadFileSignature=signature;return String(p);
    },
    acceptRecord(record, state) {
      // Native brain records usually have no identity fields. The validated child path is the
      // authority; reject contradictory top-level aliases when a source does provide them.
      return recordMatchesChild(record, state);
    },
    discover(taskId, wt) {
      let host = '';
      let parentPath = wt?.transcript_path;
      const parentCid = String(wt?.session_id || wt?.conversation_id || '').trim();
      let children = [];
      // SSH tracking was removed: an SSH watch has no child lanes and is never read locally.
      if (wt?.source === 'ssh') return [];
      if (!isLocalAgyWatch(wt)) return [];
      try { children = parseSubAgentChildren(readParent(parentPath)); } catch { children = []; }
      const out = [];
      const entry = ring.ensure(taskId);
      const known = nestedTurn(entry);
      for (const child of children) {
        const tp = agyChildBrainTranscriptPath(parentPath, parentCid, child);
        if (!tp || known.has(child.conversationId)) continue;
        out.push({ childId: String(child.conversationId), transcriptPath: tp, host, parentSessionId: parentCid,
          parentTracking: { ...wt },
          completionTracking: { ...wt, provider: 'gemini', session_id: String(child.conversationId), conversation_id:String(child.conversationId), transcript_path: tp },
        });
      }
      const graph = children.length ? nestedGraph(wt) : new Map();
      for (const node of graph.values()) {
        // The direct route remains authoritative for IDs directly admitted on this turn.
        if (children.some(child => child.conversationId === node.id) || entry.subagents?.has(node.id) && !known.has(node.id)) continue;
        const nestedParentage = { binding: node.binding, leafIdentity: node.leafIdentity,
          parent_id: node.parent.id, chain: node.chain };
        if (known.has(node.id) && known.get(node.id).binding !== node.binding) continue;
        if (!known.has(node.id) && known.size >= AGY_NESTED_MAX_DESCENDANTS) continue;
        if (!ring.markAgyNestedChild(taskId, node.id)) continue;
        known.set(node.id, nestedParentage);
        const parentTracking = { ...wt, session_id: node.parent.id, conversation_id: node.parent.id,
          transcript_path: node.parent.file };
        out.push({ childId: node.id, transcriptPath: node.file, host, parentSessionId: node.parent.id,
          parentTracking, nestedParentage,
          completionTracking: { ...wt, provider: 'gemini', session_id: node.id, conversation_id: node.id,
            transcript_path: node.file },
        });
      }
      return out;
    },
  });

  function projectPermissionCloses(taskId, wt, nowMs, task) {
    if (!tail.enabled() || !isLocalAgyWatch(wt) || wt.host || wt.remote_host || wt.clear_cancelled
      || ['unavailable', 'unknown'].includes(wt.native_source_state)) return;
    const id = String(taskId), linkedAt = Date.parse(wt.linked_at || '');
    if (!Number.isFinite(linkedAt)) return;
    let admitted;
    for (const lane of ring.subagentSnapshot(id)) {
      if (lane.state !== 'blocked') continue;
      const state = tail._childStates.get(`${id}\0${lane.id}`), opened = state?.agyPermissionObservation;
      const nested = state?.nestedParentage;
      const parentWatch = nested ? state.watchTracking : state?.parentTracking;
      if (!opened || opened.at !== lane.last_ms || opened.at !== state.lastExternalStateMs
        || !stateCurrent(state) || state.doneEmitted || state.host || state.watchTracking !== wt
        || state.ownSourceTask !== task || task && task.created_at !== state.ownSourceBirth
        || !metadataWatchOwned(state) || carryBinding(parentWatch) !== carryBinding(wt)
        || !(Date.parse(state.parentTracking.linked_at || '') <= linkedAt)) continue;
      // A same-watch resume moves linked_at beyond the close that triggered it. The already
      // admitted child's original tracking still identifies that gate. A rebind does not.
      const tracking = state.completionTracking;
      const snapshot = getSnapshot(tracking);
      if (snapshot && typeof snapshot.then === 'function') {
        Promise.resolve(snapshot).catch(() => {});
        continue;
      }
      const closedAt = agyChildPermissionClosedAt(snapshot, tracking, opened, nowMs);
      if (!Number.isFinite(closedAt)) continue;
      if (!nested && !admitted) {
        const scope = agyBackgroundScope(wt, { homeDir });
        const receipt = agyWatchReceiptTranscript(wt, scope, { homeDir });
        if (!receipt) return;
        const children = agyChildCensusScopes(readParent(receipt), scope) || [];
        admitted = new Set(children.map(child => agyChildBrainTranscriptPath(receipt, scope.conversation_id,
          { conversationId: child.conversation_id })));
      }
      const signature = fileSignature(state.path);
      if ((!nested && !admitted.has(state.path))
        || !signature || JSON.parse(signature).slice(0, 3).join('|') !== state.agyFileIdentity) continue;
      const lastGate = state.ringEntry.events.findLast(event => event.agent_id === lane.id
        && ['gate_open', 'gate_answered', 'stop'].includes(event.kind));
      if (lastGate?.kind === 'gate_open') {
        const at = state.ringEntry.event_abs_ms.get(lastGate.seq);
        if (lastGate.gate_kind !== 'permission' || !opened.episode
          || lastGate.agy_permission_episode_id !== opened.episode || !(at <= opened.at)) continue;
        ring.append(id, [{ kind: 'gate_answered', agent_id: lane.id, abs_ms: closedAt, waited_ms: closedAt - at,
          agy_permission_episode_id: opened.episode, ...(Number.isSafeInteger(lastGate.agy_native_step_index)
            ? { agy_native_step_index: lastGate.agy_native_step_index } : {}) }]);
      }
      ring.observeSubagent(id, { id: lane.id, abs_ms: closedAt, state: 'working' });
      state.lastExternalStateMs = closedAt;
      state.agyPermissionObservation = null;
    }
  }

  const withdrawStale = (taskId,wt) => {
    const id=String(taskId),entry=ring.ensure(id),turn=entry?.turn_id;
    for (const [key,owned] of questionContinuities) {
      if (!key.startsWith(`${id}\0`)) continue;
      let reason = !tail.enabled() ? 'tail-off' : !wt ? 'dropped' : entry !== owned.entry || turn !== owned.turn ? 'turn-changed'
        : wt.clear_cancelled ? 'cancelled' : ['unavailable','unknown'].includes(wt.native_source_state) ? 'source-unavailable' : null;
      try {
        const binding = questionBinding(wt);
        if (!reason && binding !== owned.currentBinding) {
          const resume = resumeFor(id,wt);
          if (resume && questionBinding(resume.before) === owned.currentBinding
            && questionBinding(resume.before) === questionBinding(owned.originalParent)) {owned.resume = resume;owned.currentBinding = binding;}
          else reason = 'resume-unproven';
        }
        if (!reason && owned.resume && !sameResume(resumeFor(id,wt),owned.resume)) reason = 'resume-lost';
        if (!reason) {
          let parent, child, judge = true;
          if (owned.originalParent?.source === 'ssh') judge = false;
          else {
            parent = readCompleteLocalAgyChildSource(owned.originalParent.transcript_path,questionMaxBytes);
            child = readCompleteLocalAgyChildSource(owned.originalChild.transcript_path,questionMaxBytes);
          }
          const receipt = owned.receipt;
          // The child's query is its latest USER_INPUT, or with none the turn its parent's message opened (W54); a
          // later parent message does not end an open gate's turn (R29, the witness checks it follows the gate).
          const queryDigest = (text, parentCid) => {
            const rows = text.trim().split('\n').map(JSON.parse);
            return nativeDigest(parentCid && !rows.some(r => r.type === 'USER_INPUT')
              ? agyParentOpenedChildTurn(rows, parentCid, { allowLater: true })?.opening : rows.findLast(r => r.type === 'USER_INPUT'));
          };
          const originalParentCid = String(owned.originalParent.session_id || owned.originalParent.conversation_id || '').trim();
          if (reason || !judge) {/* released below, or not judged on this pass */}
          else if (!receipt || parent?.identity !== receipt.parentIdentity || child?.identity !== receipt.childIdentity
            || hash(Buffer.from(parent.text).subarray(0,receipt.parentPrefixBytes)) !== receipt.parentPrefixSha
            || hash(Buffer.from(child.text).subarray(0,receipt.childPrefixBytes)) !== receipt.childPrefixSha
            || queryDigest(parent.text) !== receipt.parentQuery
            || queryDigest(child.text, originalParentCid) !== receipt.childQuery) reason = 'source-changed';
          else if (!entry.events.some(e => e.seq === receipt.gateSeq && e.kind === 'gate_open')
            || entry.events.some(e => e.agent_id === owned.originalChild.session_id && e.seq > receipt.gateSeq
              && ['gate_answered','gate_open','stop'].includes(e.kind))) reason = 'gate-closed';
        }
      } catch {reason = reason || 'exception';}
      if (reason) {questionContinuities.delete(key);releaseOwned(key,owned,reason,wt);}
    }
    // A relink carry ends with its tail, watch, ring turn or cancel, or any binding change other than linked_at.
    for (const [key,carry] of questionCarries) {
      if (!key.startsWith(`${id}\0`)) continue;
      if (!tail.enabled() || !wt || entry !== carry.entry || turn !== carry.turn || wt.clear_cancelled
        || carryBinding(wt) !== carry.binding) questionCarries.delete(key);
    }
    // Cached tags describe past production ownership, never current source
    // proof. Clear that exact typed contribution before a cold revalidation;
    // untagged/manual stops and other child/provider sources remain untouched.
    if (typeof ring.clearAgyRetainedChildCompletion === 'function') {
      const seen = new Set(), cached = [...(ring.snapshot(id).events || []),...(ring.threadSnapshot?.(id).events || [])];
      for (const row of cached) {
        if (row.kind !== 'stop' || row.agy_child_terminal_source !== AGY_RETAINED_CHILD_COMPLETION_SOURCE
          || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(row.agent_id || '')
          || !/^[a-f0-9]{64}$/.test(row.agy_child_terminal_binding || '')
          || !/^[a-f0-9]{64}$/.test(row.agy_child_terminal_query || '')) continue;
        const key = `${id}\0${row.agent_id}`;
        if (seen.has(key)) continue;seen.add(key);
        const known = retainedCompletions.get(key), state = tail._childStates.get(key);
        if (tail.enabled() && wt && stateCurrent(state) && known?.binding === row.agy_child_terminal_binding
          && known.query_sha256 === row.agy_child_terminal_query
          && metadataBinding({...state,watchTracking:wt}) === known.binding) continue;
        ring.clearAgyRetainedChildCompletion(id,{source:AGY_RETAINED_CHILD_COMPLETION_SOURCE,agent_id:row.agent_id,
          parent_session_id:row.agy_child_parent_session,binding:row.agy_child_terminal_binding,
          query_sha256:row.agy_child_terminal_query,parent_query_sha256:row.agy_child_parent_query,
          source_sha256:row.agy_child_terminal_source_sha256,parent_source_sha256:row.agy_child_parent_source_sha256},
          {ringEntry:entry,turnId:turn,current:()=>ring.ensure(id)===entry && entry.turn_id===turn});
        retainedCompletions.delete(key);
      }
    }
    const key=JSON.stringify([wt?.kind,wt?.provider,wt?.source,wt?.host,wt?.remote_host,
      wt?.session_id,wt?.conversation_id,wt?.transcript_path,wt?.projects_root,wt?.linked_at,tail.enabled()]);
    const oldEpoch=metadataEpochs.get(id);
    if(!oldEpoch||oldEpoch.entry!==entry||oldEpoch.turn!==turn||oldEpoch.key!==key){
      const epoch={entry,turn,key};metadataEpochs.delete(id);metadataEpochs.set(id,epoch);
      while(metadataEpochs.size>DEFAULT_MAX_TASKS)metadataEpochs.delete(metadataEpochs.keys().next().value);
      const current=()=>metadataEpochs.get(id)===epoch&&ring.ensure(id)===entry&&entry?.turn_id===turn
        && JSON.stringify([wt?.kind,wt?.provider,wt?.source,wt?.host,wt?.remote_host,
          wt?.session_id,wt?.conversation_id,wt?.transcript_path,wt?.projects_root,wt?.linked_at,tail.enabled()])===key;
      // Hydrated rows have no live producer state. An old enrollment binding
      // must not survive source loss merely because the new binding cannot
      // reconstruct it. Retire only this producer's exact cached tuples.
      const seen=new Set(),rows=[...(ring.snapshot(id).events||[]),...(ring.threadSnapshot?.(id).events||[])];
      for(const row of rows){
        if(row.kind!=='meta'||row.agy_child_metadata_source!=='agy-native-child-hook'
          || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(row.agent_id||'')
          || !/^[a-f0-9]{64}$/.test(row.agy_child_metadata_binding||''))continue;
        const tuple=JSON.stringify([row.agent_id,row.agy_child_metadata_binding]);if(seen.has(tuple))continue;seen.add(tuple);
        const state=tail._childStates.get(`${id}\0${row.agent_id}`);
        if(tail.enabled()&&stateCurrent(state)&&state.agyMetadataStamp
          && state.agyMetadataBinding===row.agy_child_metadata_binding
          && metadataBinding({...state,watchTracking:wt})===row.agy_child_metadata_binding)continue;
        // A re-arm of the same watch carries the child's statement until it is stated again (metadataCarries).
        if(carryMetadata(id,row.agent_id,wt,entry,turn,row.agy_child_metadata_binding))continue;
        ring.clearAgyChildMetadata?.(id,{agent_id:row.agent_id,agy_child_metadata_binding:row.agy_child_metadata_binding,
          source:'agy-native-child-hook'},{ringEntry:entry,turnId:turn,current});
        if(state&&state.agyMetadataBinding===row.agy_child_metadata_binding){state.agyMetadataStamp='';state.agyMetadataSourceMemo=null;}
        const carryKey=`${id}\0${row.agent_id}`;
        if(metadataCarries.get(carryKey)?.binding===row.agy_child_metadata_binding)metadataCarries.delete(carryKey);
      }
    }
    let nested;
    for(const [stateKey,state] of tail._childStates)if(state.taskId===String(taskId)){
      if (state.nestedParentage && (!tail.enabled() || !wt || carryBinding(state.watchTracking) !== carryBinding(wt)
        || !nestedCurrent(state, nested ??= nestedGraph(wt)))) {
        clearRetainedCompletion(state);
        clearMetadata(state);
        questionCarries.delete(stateKey);
        releaseQuestion(stateKey, 'source-unavailable', wt);
        tail._childStates.delete(stateKey);
        continue;
      }
      // An SSH child's sources are not local files: its retained completion stands on its remote lease instead.
      if (!tail.enabled() || !wt || metadataBinding({...state,watchTracking:wt}) !== metadataBinding(state)
        || !state.host && (!fileSignature(state.path) || !fileSignature(state.parentTracking?.transcript_path))
        || state.host && retainedCompletions.has(`${state.taskId}\0${state.childId}`) && !state.agyRetainedRemoteLease?.current())
        clearRetainedCompletion(state);
      const lost=!tail.enabled() || !wt
        || !state.host && (!fileSignature(state.path)
          || !parseSubAgentChildren(readParent(state.parentTracking?.transcript_path)).some(c=>c.conversationId===state.childId));
      if(lost)clearMetadata(state);
      // A changed binding withdraws the statement, unless this pump's re-arm carries it (metadataCarries).
      else if(metadataBinding({...state,watchTracking:wt})!==(state.agyMetadataBinding||metadataBinding(state)))clearMetadata(state,{keepCarry:true});
    }
    if(!wt)for(const key of [...metadataCarries.keys()])if(key.startsWith(`${id}\0`))metadataCarries.delete(key);
    return {entry,turn}; // Reuse the original lookup; recording adds no ring/source read.
  };
  const pump=tail.pump,drop=tail.drop,pumpChildren=tail._pumpChildren;
  function recordedPump(kind,fn,id,wt,when,task){
    // The service snapshots the ring before the asynchronous transcript and journal reads finish.
    // Apply a permission close that the native hook store has already accepted on this serving.
    try { projectPermissionCloses(id, wt, Number.isFinite(when) ? when : Date.now(), task); } catch { /* fail-safe */ }
    withdrawStale(id,wt);
    return fn(id,wt,when,task);
  }
  tail.pump=(id,wt,when,task=null)=>recordedPump('tail-pump',pump,id,wt,when,task);
  tail.drop=id=>{withdrawStale(id,null);childGenerations.delete(ring.ensure(id));return drop(id);};
  tail.agyChildGenerationAt = (taskId, wt, task, childId) => {
    if (!tail.enabled() || !task || !isLocalAgyWatch(wt) || wt.clear_cancelled
      || ['unknown', 'unavailable'].includes(wt.native_source_state)) return null;
    const entry = ring.ensure(taskId);
    return currentGeneration(entry, wt, task, childId)?.at ?? null;
  };
  // A CLI planner uses the opening record's whole-second clock, while the hook
  // corroborating the restart can arrive later in that second. Keep the hook
  // boundary for state transitions, and the actual opening for displayed fields.
  tail.agyCliChildNativeOpeningAt = (taskId, wt, task, childId) => {
    const proof = currentGeneration(ring.ensure(taskId), wt, task, childId);
    const opening = proof?.nativeOpening;
    if (!tail.enabled() || !opening || !wt || wt.clear_cancelled
      || ['unknown', 'unavailable'].includes(wt.native_source_state)) return null;
    try {
      const signature = fileSignature(opening.file);
      if (signature && signature === opening.signature) return opening.at;
      const source = readCompleteLocalAgyChildSource(opening.file, AGY_NESTED_LINEAGE_MAX_BYTES, true);
      if (!signature || !source || source.identity !== opening.identity || signature !== fileSignature(opening.file)) return null;
      const records = source.text.trimEnd().split('\n').map(line => JSON.parse(line)).filter(r => r?.step_index === proof.step);
      const record = records[0];
      if (records.length !== 1 || !agyParentMessage(record, opening.parentId)
        || ['conversationId', 'conversation_id', 'session_id', 'sessionId', 'agent_id']
          .some(key => Object.hasOwn(record, key) && record[key] !== childId)
        || record.host || record.remote_host || agyChildQueryFingerprint(record) !== opening.recordHash) return null;
      opening.signature = signature;
      return opening.at;
    } catch { return null; }
  };
  // Include withdrawn IDs for the serving layer so old ring events cannot resurrect their lanes.
  tail.nestedChildParentage = (taskId, wt, task) => {
    const entry = ring.ensure(taskId);
    const known = nestedTurn(entry);
    const scope = task && (task.watch_tracking || task.paused_watch_tracking || task.completed_watch_tracking);
    const sameScope = !scope || carryBinding(scope) === carryBinding(wt);
    const graph = known.size && tail.enabled() && sameScope ? lineage(wt) : null;
    return new Map([...known].map(([id, proof]) => {
      const current = graph?.nodes.get(id)?.binding === proof.binding;
      const unavailable = !current && graph && proof.chain.some(cid => graph.unavailable.has(cid))
        && !proof.chain.some(cid => graph.rejected.has(cid));
      return [id, { parent_id: proof.parent_id, current, ...(unavailable ? { unavailable: true } : {}) }];
    }));
  };
  tail._pumpChildren=(id,wt,when,task=null)=>recordedPump('tail-pump-children',pumpChildren,id,wt,when,task);
  // Tests: resolves once the SSH children's own-metadata reads in flight have answered (they run beside the tail's reads).
  tail._ownMetadataSettled=()=>ownMetadata.settled();
  return tail;
}

module.exports = {
  createChildTranscriptLiveTail,
  defaultRecordTime,
  // claude
  createClaudeChildLiveTail,
  isLocalClaudeWatch,
  claudeChildTranscriptPath,
  claudeChildMetaPath,
  corroboratedChildIds,
  CLAUDE_CHILD_TAIL_FLAG_ENV,
  // agy
  createAgyChildLiveTail,
  agyNestedChildIds,
  isLocalAgyWatch,
  agyChildBrainTranscriptPath,
  agyChildModelQueryClockQualified,
  agyChildQueryClock,
  agyOwnHookClockAt,
  agyChildStopClock,
  agyLocalRetainedChildCompletion,
  agyRetainedRouteHost,
  AGY_RETAINED_CHILD_COMPLETION_SOURCE,
  AGY_CHILD_TAIL_FLAG_ENV,
  // constants
  DEFAULT_TTL_MS,
  DEFAULT_MAX_DELTA_BYTES,
  DEFAULT_MAX_TASKS,
};
