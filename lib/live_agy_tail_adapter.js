'use strict';

/*
 * live_agy_tail_adapter.js — Phase-2b agy/gemini transcript-tail adapter (Lane C §5 Seam B).
 *
 * WHY A TAIL AT ALL (the Phase-2b reconciliation): agy PreToolUse hooks DO carry the full
 * ask_question payload (`toolCall.args.questions` incl. `is_multi_select`) — that is genuine
 * PRODUCTION hook data (proven: gemini_hook_script.js:62 logs agy's RAW stdin to hook-debug.log
 * and forwards the SAME stdin to /api/gemini-hooks/event; tail_to_signal_recording.js:290-316
 * builds the recording body straight from that PAYLOAD line, never merging the transcript). So the
 * live-feed's T3 question payload flows from HOOKS (live_turn_normalizer.js normalizeGeminiEvent),
 * NOT this tail — the "agy hooks are lifecycle-only" claim in the older writeups was about the
 * lossy gemini_hook_STORE, not the raw hook body the live feed reads.
 *
 * WHAT THE HOOK BODY GENUINELY LACKS (and this adapter supplies from transcript_full.jsonl):
 *   - prompt text .......... agy PreInvocation carries no prompt → real turn boundaries (USER_INPUT)
 *   - note ................. mid-turn assistant chat text (PLANNER_RESPONSE `content`)
 *   - tool PURPOSE ......... `toolSummary`/`toolAction` — present in the transcript tool_call args,
 *                            ABSENT from the hook toolCall (the hook carries only args.questions for
 *                            ask_question / bare args for other tools) → detail enrichment
 *   - question ANSWERS ..... ASK_QUESTION step (`A1:/A2:/…`, empty line = skipped) → the hook's
 *                            gate_answered ships waited_ms only; the tail adds the picked answers
 *
 * NOT supplied here (deliberate, honesty over coverage):
 *   - permission gate_open: transcript_full.jsonl shows a run_command/write_to_file tool only as a
 *     DONE (or background-RUNNING) step — there is NO "awaiting permission" record. The real
 *     agy-cli permission gate is a TRANSIENT conversation-DB row (step_type=21/5/8, status=9;
 *     antigravity_cli_tracker.js), which the production watch pipeline already reads to set
 *     watch_finished.gate_kind='permission'. So the task-level blocked/permission STILL reports;
 *     only the per-event gate_open is out of this tail's honest reach (it would need the DB tail).
 *   - stop text without terminal native evidence: per-invocation Stops remain blank. The optional
 *     authenticated raw-hook tap can qualify a completed no-tool invocation against its own
 *     PLANNER_RESPONSE and an already retained fullyIdle Stop; it never creates a Stop.
 *
 * INTEGRATION (endpoint wiring is Phase-2b/3, not this module): each parsed unit is an ENTRY
 * `{ event, step_index, role }` (a tool_start entry also carries `call_step`, the native step its
 * call runs at, and `call_args`, its decoded arguments). `event` is a clean LiveTurnEvent ({abs_ms, kind, ...payload}) —
 * NO merge metadata leaks into the served payload (the ring copies payload verbatim). `role` tells
 * the fill layer how to reconcile against the hook events already in the ring:
 *   - 'exclusive' (prompt, note)         → always append; hooks never emit these.
 *   - 'supersede' (gate_answered+answers)→ append AND drop the hook's bare gate_answered for the turn
 *                                          (the tail's is a strict superset: answers + waited_ms).
 *   - 'enrich'    (tool_start w/ purpose)→ copy `detail` onto the hook's matching tool_start
 *                                          (its own native step `call_step` first, else by name,
 *                                          in order); append only if hooks degraded.
 *   - 'fallback'  (gate_open question)   → append ONLY if no hook gate_open exists this turn
 *                                          (hooks are authoritative per the reconciliation);
 *                                          a strictly joined late hook replaces its provisional tail gate.
 * `deriveAgyTailEvents().events` is the flat clean stream (entries.map(e=>e.event)) for standalone /
 * hooks-degraded use and for the unit fixtures.
 *
 * FAIL-SAFE: every disk read is bounded + try/catch (a cold/rotated/truncated transcript yields an
 * empty result, never a throw — the cell degrades to the hook tier, never blocks the endpoint), and
 * the reader is debounced via poll_guard.wrapShortTtlMemo. Reads are incremental (byte offset per
 * file); a trailing partial line is held back so a half-written record is never parsed.
 */

const fsp = require('fs/promises');
const fs = require('node:fs');
const path = require('path');
const os = require('os');
const crypto = require('node:crypto');

const {
  CAPS,
  clamp,
  clampBlock,
  summarizeToolInput,
  normalizeQuestions,
  stripUserRequestXml,
  providerLogKey,
  rawEventName,
  rawEventMatchesWatch,
  restateAgyTurnMeta,
} = require('./live_turn_normalizer');
const { isAntigravityTranscriptPath } = require('./antigravity_hook_signals');
const { isTaskNotification } = require('./done_detection');
const { wrapShortTtlMemo, wrapNonOverlapping } = require('./poll_guard');
const { rememberAgyEntry } = require('./agy_parent_invocation_reconciliation');
const { modelFromAgyAppTerminalTurn } = require('./agy_app_model');
const { agyDoneDecision, AGY_APP_NATIVE_DONE_BASIS: APP_IDLE_BASIS,
  AGY_APP_NATIVE_IDLE_TRANSCRIPT_MAX_BYTES, AGY_APP_NATIVE_SPAWN_SOURCE } = require('./agy_done_basis');
const { agyStepOrderedRecords, agyWithoutTrailingBookkeeping } = require('./agy_transcript_order');
const { rememberAgyFullPrompt, agyRetainedPromptMatches } = require('./agy_full_prompt_binding');
// The only Done basis under which a partial own Stop becomes terminal (lib/agy_done_basis.js).
const ORCHESTRA_IDLE_BASIS = 'idle-quiescence-db-verified';

const AGY_TAIL_TTL_MS = 1500; // debounce window for the disk tail (< the 2s live-feed poll)
const MAX_TAIL_READ_BYTES = 512 * 1024; // bounded incremental read per tick (SSH byte discipline)
const TRANSCRIPT_FULL_SUFFIX = path.join('.system_generated', 'logs', 'transcript_full.jsonl');
const AGY_TERMINAL_TEXT_SOURCE = 'agy-native-terminal-planner';
const APP_IDLE_CLOCK = 'agy-native-summaries-row-terminal';
const sourceHash = value => crypto.createHash('sha256').update(value).digest('hex');

function terminalHookRows(rows,tracking) {
  if(!Array.isArray(rows)||rows.length>5000)return null;
  const transcript=agyTranscriptFullPath(tracking,'');
  return rows.filter(row=>row?.body?.source_kind!=='scan'&&row?.body?.event_source_kind!=='scan'
    &&[row?.body,row?.body?.payload].some(body=>body&&typeof body==='object'
    &&(['conversationId','conversation_id','session_id','sessionId'].some(k=>body[k]===tracking.session_id)
      ||['transcriptPath','transcript_path'].some(k=>body[k]===transcript))));
}

/**
 * A pathless body the permission reconciliation tap (agy_app_signal_channel.js
 * agyAppSignalToGeminiHookBody) logs for this exact conversation: the `Notification`
 * ToolPermission request (agy_permission_pending:true) or the `PostToolUse` resolution echo.
 * Neither is a native hook: no transcript path, invocation cursor, model or tool call.
 */
function isAgyPermissionTapBody(body, layers, ids, paths, cid) {
  if (paths.length || !ids.length || ids.some(id => id !== cid) || typeof body.agy_permission_pending !== 'boolean'
    || layers.some(v => ['modelName','initialNumSteps','invocationNum','toolCall','stepIdx'].some(k => Object.hasOwn(v,k)))) return false;
  const name = rawEventName(body);
  return name === 'PostToolUse'
    || name === 'Notification' && body.agy_permission_pending === true && body.notification_type === 'ToolPermission';
}

/**
 * No text becomes a final without the native invocation and an existing own Stop.
 * The own Stop is terminal when it says fullyIdle:true, or, for a partial (fullyIdle:false)
 * NO_TOOL_CALL Stop, when Orchestra's own terminal Done decision for this exact watch
 * (options.orchestraIdleDecision: at_ms, the watch_finished clock, at/after that Stop) rests on
 * genuine idleness: basis 'idle-quiescence-db-verified' (lib/agy_done_basis.js: the quiet window
 * with the conversation's step DB read and no blocking/RUNNING step or unreleased in-flight tool),
 * e.g. the app leaves a hidden LOW-priority notice undelivered after a kill. A Done released by the
 * 5-minute in-flight cap, the transcript fallback or an unknown basis never qualifies the turn's
 * latest planner text: the agent may still be waiting on its own work. The label
 * 'orchestra-idle-decision' names what was checked (Orchestra's own idle decision), not a native
 * idle state. Every other binding rule is the same for both.
 */
function agyNativeTerminalText(records, rows, tracking, entry, fileIdentity = '', options = {}) {
  if (!entry || !tracking || !Array.isArray(records) || !records.length || records.length > 5000
    || !Array.isArray(rows) || rows.length > 5000) return null;
  const cid = tracking.session_id, transcript = agyTranscriptFullPath(tracking, '');
  const host = tracking.source === 'ssh' ? tracking.host : '';
  const brain=transcript.endsWith('/'+TRANSCRIPT_FULL_SUFFIX.replaceAll(path.sep,'/'))
    ?transcript.slice(0,-('/'+TRANSCRIPT_FULL_SUFFIX.replaceAll(path.sep,'/')).length):'';
  if (typeof cid !== 'string' || !/^[A-Za-z0-9_-]+$/.test(cid) || !transcript
    || !transcript.endsWith(`/brain/${cid}/.system_generated/logs/transcript_full.jsonl`)
    || (tracking.source != null && !['local','ssh'].includes(tracking.source))
    || (host ? [tracking.host,tracking.remote_host].filter(v=>v!=null&&v!=='').some(v=>v!==host)
      : !!(tracking.host || tracking.remote_host))) return null;
  if(['transcript_path','transcriptPath','transcript_full_path'].some(k=>Object.hasOwn(tracking,k)
    &&agyTranscriptFullPath({transcript_full_path:tracking[k]},'')!==transcript))return null;
  // Native step order, not write order: AGY can append a tool step before the planner that issued
  // it (lib/agy_transcript_order.js). Indexes stay unique and every USER keeps its file position.
  const ordered = agyStepOrderedRecords(records);
  if (!ordered) return null;
  for (const record of records) {
    for (const key of ['conversationId','conversation_id','session_id','sessionId'])
      if (Object.hasOwn(record,key) && record[key] !== cid) return null;
    if(['agent_id','child_id','subagent_id'].some(k=>Object.hasOwn(record,k)&&record[k]))return null;
  }
  // The terminal planner is both the highest step and the last record written: nothing,
  // not even a late lower step, was appended after it. R12-3: except context-compaction
  // bookkeeping (a SYSTEM CHECKPOINT, lib/agy_transcript_order.js) written after it, at a higher
  // step (IDE 2.5.5 "Resuming from a compaction", 2-3 s after the final planner) or a lower one
  // (July app 3bad8b1e: CHECKPOINT 84 after planner 87). That record is neither model output nor
  // user input, so it neither unbinds nor replaces the final; any other record written after the
  // planner (a new model step, notice or USER) still does.
  const core = agyWithoutTrailingBookkeeping(records);
  if (!core.length) return null;
  const coreSet = new Set(core);
  const coreOrdered = ordered.filter(record=>coreSet.has(record));
  if (core.at(-1) !== coreOrdered.at(-1)) return null;
  const lastStep = coreOrdered.at(-1).step_index;
  const user = coreOrdered.findLast(record=>record.type==='USER_INPUT');
  if (!user || user.source!=='USER_EXPLICIT' || user.status!=='DONE' || typeof user.content!=='string' || !recordAbsMs(user)) return null;
  const primary = entry.events.filter(event=>event.kind==='prompt'&&!event.agent_id).at(-1);
  const nativePrompt = stripUserRequestXml(user.content);
  if (!primary || primary.text !== clamp(nativePrompt,CAPS.promptText)) return null;
  // A display prefix cannot identify the terminal query. Retained private
  // evidence must belong to this exact current prompt sequence and contain
  // the entire native USER text; a4000-character capped value is incomplete.
  // A prompt of 4,000 characters or more is retained capped (lib/live_turn_ring.js), so the prefix alone never identifies
  // it: the whole-prompt binding this adapter remembered for this same prompt event must equal this transcript's
  // (lib/agy_full_prompt_binding.js; live app/cli background-sub-agent-robust: 5,997 and 5,706-character prompts).
  if(!agyRetainedPromptMatches(entry,primary,nativePrompt,{displayCap:CAPS.promptText}))return null;
  const own = [], permissionTap = [];
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index], body = row?.body;
    if (!body || typeof body!=='object') continue;
    if(body.source_kind==='scan'||body.event_source_kind==='scan')continue;
    const layers = [body,body.payload].filter((v,i,a)=>v&&typeof v==='object'&&!Array.isArray(v)&&a.indexOf(v)===i);
    const ids = layers.flatMap(v=>['conversationId','conversation_id','session_id','sessionId'].filter(k=>Object.hasOwn(v,k)).map(k=>v[k]));
    const paths = layers.flatMap(v=>['transcriptPath','transcript_path'].filter(k=>Object.hasOwn(v,k)).map(k=>v[k]));
    if (!ids.includes(cid) && !paths.includes(transcript)) continue;
    if(layers.some(v=>['agent_id','child_id','subagent_id'].some(k=>Object.hasOwn(v,k)&&v[k])
      ||['artifactDirectoryPath','artifact_directory_path'].some(k=>Object.hasOwn(v,k)&&v[k]!==brain)))return null;
    // The permission reconciliation tap (agyAppSignalToGeminiHookBody) also retains its bare
    // request Notification and resolution echo. They carry no native invocation/path/model and
    // cannot qualify final text, but a gate answered earlier in the turn (or conversation) must not
    // withhold the final either. Only a request still unresolved after the own Stop does.
    if(isAgyPermissionTapBody(body,layers,ids,paths,cid)){
      if(Number.isFinite(row.t_ms))permissionTap.push({at:row.t_ms,index,pending:body.agy_permission_pending});
      continue;
    }
    const at = row.t_ms;
    if (!ids.length || !paths.length || ids.some(id=>id!==cid) || paths.some(p=>p!==transcript)
      || !Number.isFinite(at) || at<=0 || !rawEventMatchesWatch('gemini',body,tracking)
      || layers.some(v=>v.source_kind==='scan'||v.event_source_kind==='scan'
        || ['host','remote_host'].some(k=>Object.hasOwn(v,k)&&v[k]!==host)
        || Object.hasOwn(v,'source')&&v.source!==(host?'ssh':'local'))
      || host&&!layers.some(v=>v.host===host||v.remote_host===host)) return null;
    if(layers.some(v=>Object.hasOwn(v,'model')&&v.model!==layers.find(w=>Object.hasOwn(w,'modelName'))?.modelName))return null;
    const exact = (key, validator) => {
      const values=layers.filter(v=>Object.hasOwn(v,key)).map(v=>v[key]);
      return values.length&&values.every(v=>v===values[0]&&validator(v))?values[0]:undefined;
    };
    own.push({body,layers,at,index,name:rawEventName(body),
      cursor:exact('initialNumSteps',v=>Number.isSafeInteger(v)&&v>=0),
      invocation:exact('invocationNum',v=>Number.isSafeInteger(v)&&v>=0),
      step:(()=>{const steps=layers.flatMap(v=>[v.stepIdx,v.toolCall?.stepIdx]).filter(v=>v!==undefined);
        return steps.length&&steps.every(v=>Number.isSafeInteger(v)&&v===steps[0])?steps[0]:undefined;})(),
      model:exact('modelName',v=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/.test(v)),
      idle:exact('fullyIdle',v=>typeof v==='boolean'),
      reason:exact('terminationReason',v=>typeof v==='string'),
      clockProvided:layers.some(v=>Object.hasOwn(v,'agy_hook_source_observed_ms')||Object.hasOwn(v,'agy_hook_clock_source')),
      clock:exact('agy_hook_source_observed_ms',v=>Number.isSafeInteger(v)&&v>0),
      clockSource:exact('agy_hook_clock_source',v=>v==='hook-process-wall-clock')});
  }
  own.sort((a,b)=>a.at-b.at||a.index-b.index);
  const terminal = own.findLast(row=>row.name==='Stop');
  const pre = own.findLast(row=>row.name==='PreInvocation');
  const decision = options && options.orchestraIdleDecision;
  const nativeIdle = !!terminal && terminal.idle===false && !!decision && Number.isFinite(decision.at_ms)
    && decision.at_ms>=terminal.at && decision.basis===ORCHESTRA_IDLE_BASIS;
  if (!terminal || !pre || pre.at>=terminal.at || (terminal.idle!==true && !nativeIdle) || terminal.reason!=='NO_TOOL_CALL'
    || !Number.isSafeInteger(pre.cursor) || !Number.isSafeInteger(pre.invocation)
    || pre.cursor<=user.step_index || pre.cursor>lastStep
    || !pre.model || terminal.model!==pre.model || tracking.model&&tracking.model!==pre.model) return null;
  if(terminal.layers.some(v=>Object.hasOwn(v,'error')&&v.error!=null&&v.error!==''))return null;
  permissionTap.sort((a,b)=>a.at-b.at||a.index-b.index);
  if(permissionTap.filter(row=>row.at>=terminal.at).at(-1)?.pending===true)return null;
  const linkedAt=Date.parse(tracking.linked_at||'');
  if(Number.isFinite(linkedAt)&&terminal.at<linkedAt)return null;
  const post = own.findLast(row=>row.name==='PostInvocation'&&row.at>pre.at);
  if (!post || post.cursor!==pre.cursor || post.invocation!==pre.invocation || post.model!==pre.model
    || own.some(row=>row.at>terminal.at&&['PreInvocation','PreToolUse'].includes(row.name))) return null;
  const invocationRecords = coreOrdered.filter(record=>record.step_index>=pre.cursor);
  const planner = invocationRecords.at(-1);
  // Native CLI inserts a SYSTEM_MESSAGE at the invocation cursor before its
  // planner response. That bracket is not prose or a model response. The same invocation may also run
  // tools before its final reply (live agy-cli background-sub-agent-robust-01: two run_command steps, then the
  // final planner, all in one invocation): the model's own DONE steps before the final planner are allowed when
  // every PreToolUse of the invocation has its own PostToolUse before the Stop and every tool step precedes the
  // final planner's step. A USER_INPUT or any other record still unbinds the final.
  const before = invocationRecords.slice(0,-1);
  const modelStep = record=>record.source==='MODEL'&&record.status==='DONE'&&record.type!=='USER_INPUT';
  const systemStep = record=>record.type==='SYSTEM_MESSAGE'&&record.source==='SYSTEM'&&record.status==='DONE';
  const window = own.filter(row=>row.at>=pre.at&&row.at<=terminal.at);
  const pres = window.filter(row=>row.name==='PreToolUse'), posts = window.filter(row=>row.name==='PostToolUse');
  const toolsClosed = pres.every(p=>Number.isSafeInteger(p.step)&&p.step<planner?.step_index
    &&posts.some(q=>q.step===p.step&&(q.at>p.at||q.at===p.at&&q.index>p.index)));
  // CLI can recover inside one invocation: an empty failed planner, its
  // native error notice, and then the successful final from that same invocation.
  const failure = before.at(-2), notice = before.at(-1);
  const hasText = value => typeof value==='string' && !!value.trim();
  const recovered = !host && tracking.surface==='cli' && terminal.idle===true && !pres.length && !posts.length
    && before.length===3 && systemStep(before[0]) && before[0].step_index===pre.cursor
    && failure?.type==='PLANNER_RESPONSE' && failure.source==='MODEL' && failure.status==='ERROR'
    && !Object.hasOwn(failure,'content') && !Object.hasOwn(failure,'tool_calls') && hasText(failure.error)
    && notice?.type==='ERROR_MESSAGE' && notice.source==='SYSTEM' && notice.status==='DONE'
    && !Object.hasOwn(notice,'tool_calls') && hasText(notice.content) && hasText(notice.error)
    && before[0].step_index+1===failure.step_index && failure.step_index+1===notice.step_index
    && notice.step_index+1===planner?.step_index;
  if (!planner || (!recovered && before.some(record=>!systemStep(record)&&!modelStep(record)))
    || planner.step_index<pre.cursor || planner.type!=='PLANNER_RESPONSE' || planner.source!=='MODEL'
    || planner.status!=='DONE' || !recordAbsMs(planner)
    || Object.hasOwn(planner,'tool_calls')&&(!Array.isArray(planner.tool_calls)||planner.tool_calls.length)
    || (before.some(modelStep) ? !toolsClosed : pres.length)) return null;
  const text = String(planner.content || '').replace(/\r\n?/g,'\n').trim();
  if (typeof planner.content!=='string'||!text || text.length>CAPS.stopText) return null;
  // Native transcript dates are on the execution host. A remote hook receipt
  // cannot bracket them unless its producer carries the source-host clock.
  // Second-only native dates describe that whole second, not a fabricated .000.
  const nativeRange=record=>{
    if(typeof record.created_at!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(record.created_at))return null;
    const at=recordAbsMs(record);
    if(at==null||new Date(at).toISOString().slice(0,19)!==record.created_at.slice(0,19))return null;
    return[at,at+(/:\d\dZ$/.test(record.created_at)?999:0)];
  };
  const userRange=nativeRange(user),plannerRange=nativeRange(planner);
  const bracket=[pre,post,terminal];
  if(bracket.some(row=>row.clockProvided&&(row.clock==null||row.clockSource!=='hook-process-wall-clock'
    ||!host&&row.clock>row.at))||host&&bracket.some(row=>!row.clockProvided))return null;
  const preClock=pre.clockProvided?pre.clock:pre.at,postClock=post.clockProvided?post.clock:post.at,
    stopClock=terminal.clockProvided?terminal.clock:terminal.at;
  if(!userRange||!plannerRange||preClock>=postClock||preClock>=stopClock
    ||userRange[0]>preClock||plannerRange[1]<preClock
    ||plannerRange[0]>postClock||plannerRange[0]>stopClock||plannerRange[1]<userRange[0])return null;
  if (recovered) {
    const failureRange=nativeRange(failure),noticeRange=nativeRange(notice);
    if (!failureRange || !noticeRange || failureRange[1]<preClock || noticeRange[1]<failureRange[0]
      || noticeRange[0]>plannerRange[1] || noticeRange[0]>postClock || noticeRange[0]>stopClock) return null;
  }
  const stops = entry.events.filter(event=>event.kind==='stop'&&!event.agent_id);
  const stop = stops.at(-1);
  if (!stop || (entry.event_abs_ms.get(stop.seq)??entry.t0_abs_ms+stop.t)!==terminal.at
    || stop.text&&stop.agy_terminal_text_source!==AGY_TERMINAL_TEXT_SOURCE) return null;
  const query_sha256 = sourceHash(JSON.stringify([user.step_index,user.source || '',user.created_at,user.content || '']));
  const binding = sourceHash(JSON.stringify([tracking.kind,tracking.provider,tracking.surface||'',tracking.source||'local',
    host,cid,transcript,tracking.linked_at||'',pre.model,query_sha256,pre.cursor,pre.invocation,terminal.at,
    preClock,postClock,stopClock,sourceHash(JSON.stringify(planner)),fileIdentity,
    ...(recovered?['cli-invocation-recovery',sourceHash(JSON.stringify([failure,notice]))]:[]),
    ...(nativeIdle?['orchestra-idle-decision',decision.at_ms]:[])]));
  return {seq:stop.seq,text,binding,query_sha256,native_invocation_cursor:pre.cursor,
    native_planner_step_index:planner.step_index,source:AGY_TERMINAL_TEXT_SOURCE,
    source_observed_ms:terminal.at,native_planner_created_at:planner.created_at,
    source_host_hook_clock_ms:stopClock,source_host_hook_clock_source:terminal.clockProvided
      ?'hook-process-wall-clock':'same-host-hook-receipt',
    terminal_path:nativeIdle?'orchestra-idle-decision':'fully-idle-stop'};
}

/**
 * Reacquire an already-qualified final from the native transcript alone, for a turn whose own hook rows
 * are gone (an Orchestra restart, or the in-memory hook tap aged them out after an hour). `held` is the
 * statement the live hook bracket qualified (agyNativeTerminalText's projection, kept by the adapter or
 * restored from the archive by the ring, live_turn_ring agyRetainedTerminalText). The transcript must
 * still hold that exact query (the same USER record digest), the same invocation shape and, as its last
 * record (trailing bookkeeping aside), the same planner step with the same creation time and text, and
 * the ring's current own Stop must be that statement's Stop. It never qualifies a final the hook bracket
 * did not: any later native record (a new invocation, notice or USER) or another text refutes it.
 * Returns the projection to keep or republish, or null.
 */
function agyRetainedTerminalTextFromRecords(records, held, tracking, entry) {
  if (!held || held.source !== AGY_TERMINAL_TEXT_SOURCE || !entry || !tracking || !Array.isArray(records)
    || !records.length || records.length > 5000) return null;
  const cid = tracking.session_id, transcript = agyTranscriptFullPath(tracking, '');
  const host = tracking.source === 'ssh' ? tracking.host : '';
  if (typeof cid !== 'string' || !/^[A-Za-z0-9_-]+$/.test(cid) || !transcript
    || !transcript.endsWith(`/brain/${cid}/.system_generated/logs/transcript_full.jsonl`)
    || (tracking.source != null && !['local','ssh'].includes(tracking.source))
    || (host ? [tracking.host,tracking.remote_host].filter(v=>v!=null&&v!=='').some(v=>v!==host)
      : !!(tracking.host || tracking.remote_host))) return null;
  const ordered = agyStepOrderedRecords(records);
  if (!ordered) return null;
  for (const record of records) {
    for (const key of ['conversationId','conversation_id','session_id','sessionId'])
      if (Object.hasOwn(record,key) && record[key] !== cid) return null;
    if(['agent_id','child_id','subagent_id'].some(k=>Object.hasOwn(record,k)&&record[k]))return null;
  }
  const core = agyWithoutTrailingBookkeeping(records);
  if (!core.length) return null;
  const coreSet = new Set(core);
  const coreOrdered = ordered.filter(record=>coreSet.has(record));
  if (core.at(-1) !== coreOrdered.at(-1)) return null;
  const planner = coreOrdered.at(-1), user = coreOrdered.findLast(record=>record.type==='USER_INPUT');
  if (!user || user.source!=='USER_EXPLICIT' || user.status!=='DONE' || typeof user.content!=='string' || !recordAbsMs(user)) return null;
  const query_sha256 = sourceHash(JSON.stringify([user.step_index,user.source || '',user.created_at,user.content || '']));
  // The query digest binds the whole native USER record; the display prompt only confirms that the ring's
  // current turn is that query's turn (a restored entry has no private full prompt).
  const primary = entry.events.filter(event=>event.kind==='prompt'&&!event.agent_id).at(-1);
  if (query_sha256 !== held.query_sha256 || !primary
    || primary.text !== clamp(stripUserRequestXml(user.content),CAPS.promptText)) return null;
  const cursor = held.native_invocation_cursor;
  if (!Number.isSafeInteger(cursor) || cursor<=user.step_index || planner.step_index!==held.native_planner_step_index
    || cursor>planner.step_index || planner.type!=='PLANNER_RESPONSE' || planner.source!=='MODEL' || planner.status!=='DONE'
    || planner.created_at!==held.native_planner_created_at || !recordAbsMs(planner)
    || Object.hasOwn(planner,'tool_calls')&&(!Array.isArray(planner.tool_calls)||planner.tool_calls.length)) return null;
  // The invocation shape the live rule admitted: between the cursor and the final planner only the model's
  // own DONE steps and the native SYSTEM_MESSAGE bracket.
  const modelStep = record=>record.source==='MODEL'&&record.status==='DONE'&&record.type!=='USER_INPUT';
  const systemStep = record=>record.type==='SYSTEM_MESSAGE'&&record.source==='SYSTEM'&&record.status==='DONE';
  if (coreOrdered.filter(record=>record.step_index>=cursor).slice(0,-1)
    .some(record=>!systemStep(record)&&!modelStep(record))) return null;
  const text = String(planner.content || '').replace(/\r\n?/g,'\n').trim();
  if (typeof planner.content!=='string' || !text || text.length>CAPS.stopText || text!==held.text) return null;
  const stop = entry.events.filter(event=>event.kind==='stop'&&!event.agent_id).at(-1);
  if (!stop || stop.seq!==held.seq
    || stop.text && (stop.text!==text || stop.agy_terminal_text_source!==AGY_TERMINAL_TEXT_SOURCE)) return null;
  return {seq:stop.seq,text,binding:held.binding,query_sha256,native_invocation_cursor:cursor,
    native_planner_step_index:planner.step_index,source:AGY_TERMINAL_TEXT_SOURCE,
    source_observed_ms:held.source_observed_ms,native_planner_created_at:planner.created_at,
    terminal_path:'retained-native-transcript'};
}

/* --------------------------------------------------------------- record parse */

/**
 * Parse transcript_full.jsonl TEXT into records, tolerating a trailing partial (un-newlined) line.
 * Returns { records, consumedBytes } — consumedBytes is the byte length up to and including the
 * last COMPLETE line's newline, so a byte-offset caller can resume without re-reading or splitting
 * a half-written record. Malformed lines are skipped (best-effort), never thrown.
 */
function parseAgyTranscriptRecords(text) {
  const raw = typeof text === 'string' ? text : '';
  const records = [];
  let validRecords = true;
  if (!raw) return { records, consumedBytes: 0, validRecords };
  // The last line is "complete" only if the text ends with a newline; otherwise hold it back.
  const endsComplete = /\n$/.test(raw);
  const lines = raw.split('\n');
  const lastIdx = lines.length - 1;
  let consumedChars = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const isTrailingPartial = i === lastIdx && !endsComplete;
    if (isTrailingPartial) break; // hold the partial line for the next read
    // account for this line + its '\n' toward consumedChars (the final complete line has a '\n')
    consumedChars += line.length + 1;
    const trimmed = line.trim();
    if (!trimmed) continue;
    let rec;
    try {
      rec = JSON.parse(trimmed);
    } catch {
      validRecords = false;
      continue; // malformed / truncated mid-object — skip
    }
    if (rec && typeof rec === 'object' && !Array.isArray(rec)) records.push(rec);
    else validRecords = false;
  }
  // consumedBytes in UTF-8 (offsets are byte offsets); cap at the text's byte length.
  const consumedBytes = Math.min(
    Buffer.byteLength(raw, 'utf8'),
    Buffer.byteLength(raw.slice(0, consumedChars), 'utf8'),
  );
  return { records, consumedBytes, validRecords };
}

function recordStepIndex(rec) {
  const n = Number(rec && rec.step_index);
  return Number.isFinite(n) ? n : null;
}

function recordAbsMs(rec) {
  const t = Date.parse((rec && rec.created_at) || '');
  return Number.isFinite(t) ? t : null;
}

/** toolSummary/toolAction (transcript args OR hook toolCall level) → one-line detail; else args. */
/**
 * The compact sibling `transcript.jsonl` writes every tool-call argument as its JSON encoding in a
 * string (`"AbsolutePath":"\"/path/to/file\""`, `"WaitMsBeforeAsync":"500"`); `transcript_full.jsonl`
 * keeps native types. Same rows, same identity — only the argument encoding differs. When EVERY
 * argument of a call is a string holding valid JSON text and at least one encodes a string, array
 * or object, the call is in the compact encoding and is decoded. A native (full-transcript) value
 * such as "Starting background task 1" is not JSON text, so native args are returned unchanged.
 */
function decodeAgyCompactToolArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args;
  const entries = Object.entries(args);
  if (!entries.length || !entries.every(([, v]) => typeof v === 'string')) return args;
  let quoted = false;
  const out = {};
  for (const [k, v] of entries) {
    const text = v.trim();
    if (!text) return args;
    try {
      out[k] = JSON.parse(text);
    } catch {
      return args;
    }
    if (/^["[{]/.test(text)) quoted = true;
  }
  return quoted ? out : args;
}

function agyTranscriptToolDetail(toolCall) {
  const tc = toolCall && typeof toolCall === 'object' ? toolCall : {};
  const args = decodeAgyCompactToolArgs(tc.args && typeof tc.args === 'object' ? tc.args : {});
  const summary = args.toolSummary || args.toolAction || tc.toolSummary || tc.toolAction;
  if (typeof summary === 'string' && summary.trim()) return clamp(summary, CAPS.detail);
  return summarizeToolInput(args);
}

/**
 * The leading "Created At:" / "Completed At:" pairs of a completed GENERIC answer row, or null: the shared result header
 * (lib/agy_result_header.js, the same rule as the child-creation receipt: one pair, or the AGY CLI 1.5.14 doubled pair
 * whose second repeats the first or falls inside its span), every pair dated with its completion at or after its
 * creation, and no other header line later in the text (a relayed result answers no question).
 */
function agyResultHeaderPairs(content) {
  const header = require('./agy_result_header').agyResultHeader(content);
  if (!header) return null;
  const pairs = header.pairs.map(p => ({ created_ms: Date.parse(p.created.trim()), completed_ms: Date.parse(p.completed.trim()) }));
  if (pairs.some(p => !Number.isFinite(p.created_ms) || !Number.isFinite(p.completed_ms) || p.completed_ms < p.created_ms)) return null;
  if (String(content).slice(header.length).split('\n').some(line => /^(?:Created|Completed) At:/.test(line))) return null;
  return pairs;
}

/**
 * Parse an ASK_QUESTION step's `content` into positional answers + waited_ms.
 *   "Created At: <iso>\nCompleted At: <iso>\nA1: <answer>\nA2: <answer>\nA3: "
 * A blank answer (e.g. "A3: ") = the user SKIPPED that question → '' at that position (honest;
 * never fabricated). waited_ms = Completed − Created when both timestamps parse.
 * Returns { answers, waited_ms, answered_count } (answers is [] when the step named no A-lines).
 */
function parseAskQuestionContent(content) {
  const text = typeof content === 'string' ? content : '';
  const out = { answers: [], waited_ms: null, answered_count: 0 };
  if (!text) return out;
  const createdM = text.match(/^Created At:\s*(.+)$/m);
  const completedM = text.match(/^Completed At:\s*(.+)$/m);
  if (createdM && completedM) {
    const c = Date.parse(createdM[1].trim());
    const d = Date.parse(completedM[1].trim());
    if (Number.isFinite(c) && Number.isFinite(d) && d >= c) out.waited_ms = d - c;
  }
  const byIndex = new Map();
  let maxIdx = 0;
  const re = /^A(\d+):[ \t]?(.*)$/gm;
  let m;
  while ((m = re.exec(text)) !== null) {
    const idx = Number(m[1]);
    if (!Number.isFinite(idx) || idx < 1) continue;
    const value = clamp(m[2] || '', CAPS.answerValue);
    byIndex.set(idx, value);
    if (idx > maxIdx) maxIdx = idx;
  }
  if (maxIdx > 0) {
    const answers = [];
    for (let i = 1; i <= Math.min(maxIdx, CAPS.maxQuestions); i += 1) {
      const v = byIndex.has(i) ? byIndex.get(i) : '';
      answers.push(v);
      if (v) out.answered_count += 1;
    }
    out.answers = answers;
  }
  return out;
}

/* --------------------------------------------------------------- history calls (R25-4/R25-5) */

// The native calls a parsed AGY history read served: call step → { name, args }, keyed by the parse or
// history result object (lib/live_feed_provider_backfill.js). Private provenance, never served.
const agyHistoryCallMaps = new WeakMap();
function agyHistoryCallsFromEntries(entries) {
  const calls = new Map();
  for (const en of Array.isArray(entries) ? entries : []) {
    if (!en || en.role !== 'enrich' || !en.event || en.event.kind !== 'tool_start' || !Number.isSafeInteger(en.call_step)) continue;
    calls.set(en.call_step, { name: en.event.name,
      args: en.call_args && typeof en.call_args === 'object' && !Array.isArray(en.call_args) ? en.call_args : {} });
  }
  return calls;
}
function rememberAgyHistoryCalls(holder, calls) {
  if (holder && typeof holder === 'object' && calls instanceof Map) agyHistoryCallMaps.set(holder, calls);
  return holder;
}
function agyHistoryNativeCalls(holder) {
  return holder && typeof holder === 'object' ? agyHistoryCallMaps.get(holder) || null : null;
}

const stableJson = (value) => JSON.stringify(value, (_key, v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v));
/**
 * A raw AGY PreToolUse body that is the hook start of a call the history already served: the same
 * native step (every stepIdx alias agreeing), tool name and arguments. The arguments agree on every key
 * both state; the hook's may omit the toolSummary/toolAction the transcript adds.
 */
function agyHookIsHistoryCall(calls, body) {
  if (!(calls instanceof Map) || !calls.size || !body || typeof body !== 'object') return false;
  const layers = [body, body.payload].filter((v) => v && typeof v === 'object' && !Array.isArray(v));
  const toolCalls = layers.filter((v) => Object.hasOwn(v, 'toolCall')).map((v) => v.toolCall);
  if (!toolCalls.length || !toolCalls.every((tc) => tc && typeof tc === 'object' && !Array.isArray(tc)
    && typeof tc.name === 'string' && tc.name === toolCalls[0].name && stableJson(tc.args) === stableJson(toolCalls[0].args))) return false;
  const steps = [...layers, ...toolCalls].filter((v) => Object.hasOwn(v, 'stepIdx')).map((v) => v.stepIdx);
  if (!steps.length || !steps.every((v) => Number.isSafeInteger(v) && v >= 0 && v === steps[0])) return false;
  const call = calls.get(steps[0]);
  if (!call || call.name !== toolCalls[0].name.trim()) return false;
  const bare = (args) => {
    const decoded = decodeAgyCompactToolArgs(args && typeof args === 'object' && !Array.isArray(args) ? args : {});
    return Object.fromEntries(Object.entries(decoded || {}).filter(([k]) => k !== 'toolSummary' && k !== 'toolAction'));
  };
  const hookArgs = bare(toolCalls[0].args), callArgs = bare(call.args);
  const shared = Object.keys(hookArgs).filter((k) => Object.hasOwn(callArgs, k));
  if (!shared.length) return !Object.keys(hookArgs).length && !Object.keys(callArgs).length;
  return shared.every((k) => stableJson(hookArgs[k]) === stableJson(callArgs[k]));
}

/* --------------------------------------------------------------- record → entries */

/**
 * One transcript record → zero-or-more ENTRIES `{ event, step_index, role }`.
 * `event` is a clean LiveTurnEvent ({abs_ms, kind, ...payload}); `role` drives reconciliation
 * (see the file header). Emits NOTHING for records that are pure hook-covered lifecycle
 * (RUN_COMMAND/CODE_ACTION/VIEW_FILE/GENERIC/CHECKPOINT/CONVERSATION_HISTORY) — those are already
 * the hook stream's tool_end pings; the tail adds no content there.
 */
function recordToEntries(rec, absFallback, genericQuestion = false) {
  const stepIndex = recordStepIndex(rec);
  const absMs = recordAbsMs(rec) ?? absFallback ?? Date.now();
  const type = String((rec && rec.type) || '').trim();
  const entries = [];
  const push = (event, role, toolOrdinal = null, callArgs = null) => {
    const entry = { event, step_index: stepIndex, role };
    // A planner's calls run at the steps right after it, in call order: call i at step + 1 + i, the
    // stepIdx its PreToolUse hook carries (1,650 of 1,650 own hooks in the bank and the private AGY
    // app/CLI/IDE captures). The enrich pairing uses it, with the call's own arguments, to find the
    // call's own hook start.
    if (['enrich', 'fallback'].includes(role) && Number.isSafeInteger(stepIndex) && Number.isSafeInteger(toolOrdinal)) {
      entry.call_step = stepIndex + 1 + toolOrdinal;
      if (callArgs) entry.call_args = callArgs;
    }
    entries.push(rememberAgyEntry(entry, rec, role, toolOrdinal));
  };

  switch (type) {
    case 'USER_INPUT': {
      // Real turn boundary. agy wraps the prompt in <USER_REQUEST>…</USER_REQUEST>.
      const text = stripUserRequestXml(rec.content || '');
      const clamped = clamp(text, CAPS.promptText);
      if (clamped && !isTaskNotification(text)) {
        push({ abs_ms: absMs, kind: 'prompt', text: clamped, full_prompt: text.slice(0, 4000), prompt_origin: 'human' }, 'exclusive');
        // The ring keeps a 4,000-character prefix of the prompt; the entry (never the served event) keeps the WHOLE
        // native text so applyEntries binds it to the ring's prompt event (lib/agy_full_prompt_binding.js).
        entries.at(-1).full_prompt_text = text;
      }
      break;
    }
    case 'PLANNER_RESPONSE': {
      // Mid-turn assistant chat text → note (thinking is intentionally NOT surfaced — verbose
      // internal reasoning; the scope's note = PLANNER_RESPONSE text).
      const noteText = clampBlock(rec.content || '', CAPS.noteText);
      if (noteText) push({ abs_ms: absMs, kind: 'note', text: noteText }, 'exclusive');
      const toolCalls = Array.isArray(rec.tool_calls) ? rec.tool_calls : [];
      for (const [toolOrdinal, tc] of toolCalls.entries()) {
        if (!tc || typeof tc !== 'object') continue;
        const name = String(tc.name || '').trim();
        if (!name) continue;
        const detail = agyTranscriptToolDetail(tc);
        // tool_start carries the tail's UNIQUE contribution (purpose string) → enrich the hook's.
        push({ abs_ms: absMs, kind: 'tool_start', name, detail }, 'enrich', toolOrdinal,
          decodeAgyCompactToolArgs(tc.args && typeof tc.args === 'object' ? tc.args : {}));
        if (name === 'ask_question') {
          const args = decodeAgyCompactToolArgs(tc.args && typeof tc.args === 'object' ? tc.args : {});
          const questions = normalizeQuestions(Array.isArray(args.questions) ? args.questions : null);
          const gate = { abs_ms: absMs, kind: 'gate_open', gate_kind: 'question' };
          if (questions) gate.questions = questions;
          // FALLBACK: hooks are the authoritative question source (reconciliation verdict). The
          // fill layer appends this only when no hook gate_open exists for the turn.
          push(gate, 'fallback', toolOrdinal);
        }
      }
      break;
    }
    case 'GENERIC':
      if (!genericQuestion) break;
      // The original native type remains GENERIC in reconciliation provenance.
      // Only the exact own planner call/result join below admits this shape.
    case 'ASK_QUESTION': {
      // A native pending checkpoint can already contain this type-only marker.
      // Require actual answer/skip rows or a valid completed interval before
      // using the transcript as resolution authority; the type alone is not it.
      const parsed = parseAskQuestionContent(rec.content || '');
      if (!parsed.answers.length && parsed.waited_ms == null) break;
      const ev = { abs_ms: absMs, kind: 'gate_answered' };
      if (parsed.answers.length) ev.answers = parsed.answers;
      if (parsed.waited_ms != null) ev.waited_ms = parsed.waited_ms;
      push(ev, 'supersede');
      if (genericQuestion) entries.at(-1).question_result_step = stepIndex;
      break;
    }
    default:
      break; // hook-covered lifecycle / result records — no tail content
  }
  return entries;
}

// AGY can append a step after a higher one (a tool step before the planner that issued it, or an
// older build's late CHECKPOINT; lib/agy_transcript_order.js). The incremental reader therefore
// remembers which steps it applied instead of only the highest: a late planner read in a later
// slice is still applied once. Steps this far below the highest applied step count as applied
// (bounded memory; the retained transcripts displace a step by at most 20).
const AGY_LATE_STEP_WINDOW = 256;
// Calls per turn whose purpose waits for their own hook start (applyEntries; oldest dropped first).
const AGY_PENDING_DETAIL_CAP = 512;
// Transcript calls a tail remembers to recognise another call's hook start (oldest dropped first).
const AGY_KNOWN_CALL_CAP = 4096;
const genericQuestionScopeSafe = rec => !['session_id','sessionId','conversation_id','conversationId','thread_id','threadId',
  'agent_id','agentId','child_id','childId','parent_conversation_id','parentConversationId',
  'parent_thread_id','parentThreadId','parent_session_id','parentSessionId','thread_source','threadSource','role',
  'host','hostId','host_id','remote_host','remoteHost','source_host','execution_mode','executionMode','is_subagent','isSubagent','isReplay','replay']
  .some(k => rec?.[k] != null && rec[k] !== '' && rec[k] !== false);

/**
 * The details a call's own hook tool_start can carry (live_turn_normalizer.js normalizeGeminiEvent):
 * its arguments summary, with or without the toolSummary/toolAction the transcript adds (the hook's
 * arguments may omit them), the question count for ask_question, or the call's purpose once enriched.
 */
function agyCallHookDetails(en) {
  const ev = en.event;
  const details = new Set(ev.detail ? [ev.detail] : []);
  const args = en.call_args && typeof en.call_args === 'object' && !Array.isArray(en.call_args) ? en.call_args : null;
  if (!args) return details;
  if (ev.name === 'ask_question') {
    const questions = normalizeQuestions(Array.isArray(args.questions) ? args.questions : null);
    details.add(questions ? `${questions.length} question${questions.length === 1 ? '' : 's'}` : '');
    return details;
  }
  details.add(summarizeToolInput(args));
  details.add(summarizeToolInput(Object.fromEntries(Object.entries(args)
    .filter(([key]) => key !== 'toolSummary' && key !== 'toolAction'))));
  return details;
}

const agyCallViews = new WeakMap();
/** A tool_start entry's call: its native step, tool name and the details its own hook start can carry. */
function agyCallView(en) {
  if (!en || en.role !== 'enrich' || !en.event || en.event.kind !== 'tool_start' || !Number.isSafeInteger(en.call_step)) return null;
  let view = agyCallViews.get(en);
  if (!view) {
    view = { step: en.call_step, name: en.event.name, detail: en.event.detail, details: agyCallHookDetails(en) };
    agyCallViews.set(en, view);
  }
  return view;
}

/**
 * Mutable applied-step cursor for agyTailEntriesFromRecords({ cursor }): the highest step applied
 * (`last`), the applied steps inside the late window (`applied`) and the highest USER_INPUT step
 * applied (`user`, R12-1).
 */
function createAgyStepCursor() {
  return { last: -1, applied: new Set(), user: -1, questionUser: -1, questionUserAt: null, questionUserSignature: null, nativeCalls: new Map() };
}

/** An independent copy (a read commits its cursor only when it succeeds). */
function copyAgyStepCursor(cursor) {
  return { last: cursor.last, applied: new Set(cursor.applied), user: Number.isSafeInteger(cursor.user) ? cursor.user : -1,
    questionUser: Number.isSafeInteger(cursor.questionUser) ? cursor.questionUser : -1,
    questionUserAt: cursor.questionUserAt ?? null, questionUserSignature: cursor.questionUserSignature ?? null,
    nativeCalls: new Map(cursor.nativeCalls || []) };
}

/**
 * Records → { entries, lastStepIndex }. A read is processed in native step order when every record
 * carries a step_index (AGY may write a tool step before its planner); otherwise in file order.
 * Dedupe: with `options.cursor` (createAgyStepCursor) a step is skipped once applied, so a late
 * lower step is still processed; a late USER_INPUT is never applied (it would reset the turn), and
 * neither is any step below the highest USER_INPUT already applied (R12-1: it belongs to a previous
 * turn, and applied now it would land in the new turn: read 1 applies a turn's last steps, read 2 its
 * next USER_INPUT, read 3 a lower planner of the previous turn, which became a note and a tool_start
 * of the new turn; before W26 the step cursor dropped it).
 * Without a cursor, records are filtered to step_index > sinceStepIndex. Records with no
 * step_index are always processed (rare/legacy) but do not move the cursor. `lastStepIndex` = the
 * max step_index observed (>= sinceStepIndex).
 */
function agyTailEntriesFromRecords(records, options = {}) {
  const list = Array.isArray(records) ? records : [];
  const cursor = options.cursor && typeof options.cursor === 'object' && options.cursor.applied instanceof Set
    ? options.cursor : null;
  const sinceStepIndex = cursor ? cursor.last : Number.isFinite(options.sinceStepIndex) ? options.sinceStepIndex : -1;
  const stepped = list.every(rec => recordStepIndex(rec) != null);
  // R12-2: with a cursor, one step is applied once per read, from its LAST written copy. AGY appends; a
  // step written twice in one read is the same step re-written, and the later write is its current
  // content (every duplicate in the retained transcripts is byte-identical, so this changes no retained
  // read). The first copy used to win, so a rewritten step would have been served stale; the cursorless
  // path (history backfill) keeps every copy as before.
  const lastCopy = new Map();
  if (stepped && cursor) list.forEach((rec, index) => lastCopy.set(recordStepIndex(rec), index));
  const genericLatest = new Map(), genericShapes = new Map(), genericEmitted = new Set(), questionIdentities = new Map();
  if (stepped) for (const rec of list) {
    const step = recordStepIndex(rec); genericLatest.set(step, rec);
    const shapes = genericShapes.get(step) || new Set(); shapes.add(`${rec.type}:${rec.source}`); genericShapes.set(step, shapes);
    if (rec.type === 'PLANNER_RESPONSE' || rec.type === 'USER_INPUT') {
      const identities = questionIdentities.get(step) || new Set();
      identities.add(stableJson([rec.type,rec.source,rec.created_at,genericQuestionScopeSafe(rec),
        rec.type === 'PLANNER_RESPONSE' ? rec.tool_calls : rec.content])); questionIdentities.set(step, identities);
    }
  }
  const questionStepAmbiguous = step => genericShapes.get(step)?.size !== 1 || (questionIdentities.get(step)?.size || 0) > 1;
  const ordered = stepped
    ? list.map((rec, index) => ({ rec, index }))
      .filter(item => !cursor || lastCopy.get(recordStepIndex(item.rec)) === item.index)
      .sort((a, b) => recordStepIndex(a.rec) - recordStepIndex(b.rec) || a.index - b.index).map(item => item.rec)
    : list;
  const entries = [];
  const nativeCalls = cursor ? (cursor.nativeCalls ||= new Map()) : new Map();
  let nativeUser = cursor?.questionUser ?? -1;
  let nativeUserAt = cursor?.questionUserAt ?? null, nativeUserSignature = cursor?.questionUserSignature ?? null;
  let lastStepIndex = sinceStepIndex;
  let absFallback = Number.isFinite(options.baseAbsMs) ? options.baseAbsMs : Date.now();
  for (const rec of ordered) {
    const stepIndex = recordStepIndex(rec);
    const isUser = String(rec?.type || '').trim() === 'USER_INPUT';
    const userSignature = isUser ? crypto.createHash('sha256').update(stableJson([stepIndex,rec.source,rec.created_at,rec.content,genericQuestionScopeSafe(rec)])).digest('hex') : null;
    if (isUser && stepIndex === nativeUser && nativeUserSignature
      && (nativeUserSignature !== userSignature || !genericQuestionScopeSafe(rec) || questionStepAmbiguous(stepIndex))) {
      nativeCalls.clear(); nativeUser = -1; nativeUserAt = null; nativeUserSignature = null;
      if (cursor) Object.assign(cursor, { questionUser: -1, questionUserAt: null, questionUserSignature: null });
    }
    if (rec?.type === 'PLANNER_RESPONSE' && Number.isSafeInteger(stepIndex) && stepIndex > nativeUser && nativeUser >= 0) {
      const calls = rec.source === 'MODEL' && !questionStepAmbiguous(stepIndex) && genericQuestionScopeSafe(rec) && Number.isFinite(nativeUserAt)
        && typeof rec.created_at === 'string' && recordAbsMs(rec) >= nativeUserAt && Array.isArray(rec.tool_calls) ? rec.tool_calls : [];
      for (const [ordinal, call] of calls.entries()) {
        const target = stepIndex + ordinal + 1, args = decodeAgyCompactToolArgs(call?.args || {});
        const signature = crypto.createHash('sha256').update(stableJson([call ?? null,nativeUserSignature,rec.created_at])).digest('hex');
        const view = { planner: stepIndex, user: nativeUser, name: call?.name, signature,
          questions: Array.isArray(args.questions) ? args.questions.length : 0, abs_ms: recordAbsMs(rec) };
        const old = nativeCalls.get(target);
        nativeCalls.set(target, old && (old.ambiguous || old.signature !== signature || old.planner !== stepIndex || old.user !== nativeUser)
          ? { ambiguous: true } : view);
      }
      for (const [target, view] of nativeCalls) if (view.planner === stepIndex && (rec.source !== 'MODEL' || target > stepIndex + calls.length))
        nativeCalls.set(target, { ambiguous: true });
    }
    const applied = stepIndex != null && (cursor
      ? cursor.applied.has(stepIndex) || stepIndex <= cursor.last - AGY_LATE_STEP_WINDOW
        || stepIndex < cursor.last && isUser
        || stepIndex < (Number.isSafeInteger(cursor.user) ? cursor.user : -1)
      : stepIndex <= sinceStepIndex);
    if (applied) {
      if (stepIndex > lastStepIndex) lastStepIndex = stepIndex;
      continue;
    }
    if (isUser && Number.isSafeInteger(stepIndex) && stepIndex > nativeUser) {
      nativeCalls.clear(); nativeUser = rec.source === 'USER_EXPLICIT' && !questionStepAmbiguous(stepIndex) && genericQuestionScopeSafe(rec)
        && typeof rec.created_at === 'string' && Number.isFinite(Date.parse(rec.created_at)) ? stepIndex : -1;
      nativeUserAt = nativeUser >= 0 ? Date.parse(rec.created_at) : null; nativeUserSignature = nativeUser >= 0 ? userSignature : null;
      if (cursor) Object.assign(cursor, { questionUser: nativeUser, questionUserAt: nativeUserAt, questionUserSignature: nativeUserSignature });
    }
    const call = nativeCalls.get(stepIndex);
    const genericCandidate = rec?.type === 'GENERIC' && rec.source === 'MODEL' && genericQuestionScopeSafe(rec) && call && !call.ambiguous
      && call.user === nativeUser && call.name === 'ask_question' && call.questions > 0 && call.questions <= CAPS.maxQuestions;
    const answer = genericCandidate ? parseAskQuestionContent(rec.content || '') : null;
    const indices = genericCandidate ? [...String(rec.content || '').matchAll(/^A(\d+):[^\n]*$/gm)].map(m => Number(m[1])) : [];
    const genericQuestion = genericCandidate && rec.status === 'DONE' && answer.waited_ms != null
      && genericLatest.get(stepIndex) === rec && genericShapes.get(stepIndex)?.size === 1 && !genericEmitted.has(stepIndex)
      && recordAbsMs(rec) != null && call.abs_ms <= recordAbsMs(rec)
      && typeof rec.created_at === 'string' && Number.isFinite(Date.parse(rec.created_at))
      // Exported timestamps without a fraction retain only whole seconds.
      && (() => { const created = Date.parse(/^Created At:\s*(.+)$/m.exec(String(rec.content || ''))?.[1] || '');
        const precision = /\.\d/.test(rec.created_at) ? 1 : 1000;
        return Number.isFinite(created) && Math.floor(created / precision) === Math.floor(recordAbsMs(rec) / precision); })()
      && agyResultHeaderPairs(rec.content) !== null
      && answer.answers.length === call.questions && indices.length === call.questions
      && indices.every((n, i) => n === i + 1);
    const recEntries = recordToEntries(rec, absFallback, genericQuestion);
    // A tail-first question gate may later be joined to its own hook. Keep the
    // complete current native USER/call identity private; displayed text alone
    // never enrolls a provisional gate in that reconciliation.
    for (const entry of recEntries) if (entry.role === 'fallback' && entry.event.kind === 'gate_open') {
      const own = nativeCalls.get(entry.call_step);
      if (own && !own.ambiguous && own.user === nativeUser && nativeUserSignature
        && own.name === 'ask_question' && entry.event.questions?.length === own.questions)
        entry.question_call = { step: entry.call_step, user: nativeUser, userSignature: nativeUserSignature,
          signature: own.signature, questions: stableJson(entry.event.questions) };
    }
    if (genericQuestion) genericEmitted.add(stepIndex);
    for (const e of recEntries) {
      entries.push(e);
      if (Number.isFinite(e.event.abs_ms)) absFallback = e.event.abs_ms;
    }
    if (stepIndex != null && stepIndex > lastStepIndex) lastStepIndex = stepIndex;
    if (cursor && stepIndex != null) {
      // A native GENERIC question result is rewritten when answered. Retain the
      // call across incremental reads, without consuming its pending result.
      if (!genericCandidate || genericQuestion) cursor.applied.add(stepIndex);
      if (isUser && stepIndex > (Number.isSafeInteger(cursor.user) ? cursor.user : -1)) cursor.user = stepIndex;
    }
  }
  if (cursor) {
    cursor.last = Math.max(cursor.last, lastStepIndex);
    for (const step of cursor.applied) if (step <= cursor.last - AGY_LATE_STEP_WINDOW) cursor.applied.delete(step);
    for (const step of nativeCalls.keys()) if (step <= cursor.last - AGY_LATE_STEP_WINDOW) nativeCalls.delete(step);
  }
  while (nativeCalls.size > AGY_KNOWN_CALL_CAP) nativeCalls.delete(nativeCalls.keys().next().value);
  return { entries, lastStepIndex };
}

/**
 * Convenience: transcript TEXT → { entries, events, lastStepIndex }. `events` is the flat clean
 * LiveTurnEvent stream (for standalone/degraded use + unit fixtures); `entries` carries the
 * reconciliation roles for endpoint wiring.
 */
function deriveAgyTailEvents(options = {}) {
  const { records } = parseAgyTranscriptRecords(options.text || '');
  const { entries, lastStepIndex } = agyTailEntriesFromRecords(records, options);
  return { entries, events: entries.map((e) => e.event), lastStepIndex };
}

/* --------------------------------------------------------------- attribution / discovery */

function expandHome(p, homeDir = os.homedir()) {
  const s = typeof p === 'string' ? p.trim() : '';
  if (!s) return '';
  if (s === '~') return homeDir;
  if (s.startsWith('~/')) return path.join(homeDir, s.slice(2));
  return s;
}

/**
 * Resolve the transcript_full.jsonl path for a watch/hook body (attribution). Prefers an explicit
 * transcriptPath (the hook body carries one pointing at transcript_full.jsonl), then derives from
 * the artifact directory / conversation id (InFlight discovery pattern: convId = DB/brain basename).
 * Returns '' when nothing resolvable — the caller then omits the tail (fail-safe).
 */
function agyTranscriptFullPath(source, homeDir = os.homedir()) {
  const s = source && typeof source === 'object' ? source : {};
  const explicit =
    expandHome(s.transcript_full_path, homeDir) ||
    expandHome(s.transcriptPath, homeDir) ||
    expandHome(s.transcript_path, homeDir);
  if (explicit) {
    // A transcript.jsonl reference resolves to its sibling transcript_full.jsonl (the tail source).
    if (explicit.endsWith(`${path.sep}transcript.jsonl`)) {
      return explicit.replace(/transcript\.jsonl$/, 'transcript_full.jsonl');
    }
    return explicit;
  }
  const artifactDir = expandHome(s.artifactDirectoryPath || s.artifact_directory_path, homeDir);
  if (artifactDir) return path.join(artifactDir, TRANSCRIPT_FULL_SUFFIX);
  return '';
}

/* --------------------------------------------------------------- disk tail reader */

async function readFileTail(filePath, startOffset, maxBytes) {
  const st = await fsp.stat(filePath);
  const size = st.size;
  const from = Number.isFinite(startOffset) && startOffset >= 0 && startOffset <= size ? startOffset : 0;
  if (size <= from) return { text: '', size, from };
  const len = Math.min(size - from, maxBytes);
  // Read the TAIL window when the delta exceeds the budget (bounded SSH/byte discipline): resume
  // from (size - len) so we always see the freshest records, never an unbounded backlog.
  const readFrom = size - from > maxBytes ? size - len : from;
  const fh = await fsp.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(len);
    const { bytesRead } = await fh.read(buf, 0, len, readFrom);
    return { text: buf.slice(0, bytesRead).toString('utf8'), size, from: readFrom };
  } finally {
    await fh.close();
  }
}

/**
 * Stateful, fail-safe, debounced transcript-tail reader. Keeps a per-file byte offset + step cursor
 * so repeated ticks read only the appended slice and never re-emit a record. Every read is bounded
 * and wrapped so a cold/rotated/truncated file yields `{ entries: [], events: [] }` — never a throw.
 *
 *   const reader = createAgyTailReader();
 *   const { entries, events, lastStepIndex } = await reader.read(transcriptFullPath);
 */
function createAgyTailReader(options = {}) {
  const maxBytes = Number.isFinite(options.maxBytes) ? options.maxBytes : MAX_TAIL_READ_BYTES;
  const ttlMs = Number.isFinite(options.ttlMs) ? options.ttlMs : AGY_TAIL_TTL_MS;
  // state[filePath] = { offset, lastStepIndex, cursor }
  const state = new Map();
  const EMPTY = { entries: [], events: [], lastStepIndex: -1 };

  async function readOnce(filePath) {
    if (typeof filePath !== 'string' || !filePath) return EMPTY;
    const prev = state.get(filePath) || { offset: 0, lastStepIndex: -1, cursor: createAgyStepCursor() };
    let slice;
    try {
      slice = await readFileTail(filePath, prev.offset, maxBytes);
    } catch {
      return { entries: [], events: [], lastStepIndex: prev.lastStepIndex }; // cold/missing → omit
    }
    // Truncation / rotation guard: file shrank below our offset → restart from the read window
    // with a fresh applied-step cursor (re-derived from the records).
    const rotated = slice.from < prev.offset;
    const cursor = rotated ? createAgyStepCursor() : copyAgyStepCursor(prev.cursor);
    const { records, consumedBytes } = parseAgyTranscriptRecords(slice.text);
    const { entries, lastStepIndex } = agyTailEntriesFromRecords(records, { cursor });
    const nextOffset = slice.from + consumedBytes;
    state.set(filePath, {
      offset: nextOffset,
      lastStepIndex: rotated ? lastStepIndex : Math.max(prev.lastStepIndex, lastStepIndex),
      cursor,
    });
    return { entries, events: entries.map((e) => e.event), lastStepIndex };
  }

  // PER-FILE debounce: wrapShortTtlMemo shares one result across ALL args, so a single global memo
  // would hand task B's read task A's result. The endpoint reads many task transcripts per poll →
  // memoize per path (each a zero-arg reader, the shape wrapShortTtlMemo is built for).
  const memos = new Map();
  function read(filePath) {
    if (typeof filePath !== 'string' || !filePath) return Promise.resolve({ ...EMPTY });
    let memo = memos.get(filePath);
    if (!memo) {
      memo = wrapShortTtlMemo(() => readOnce(filePath), ttlMs);
      memos.set(filePath, memo);
    }
    return memo();
  }
  return {
    read,
    // undebounced (tests / one-shot): still fail-safe + offset-tracked.
    readNow: readOnce,
    reset: (filePath) => {
      if (filePath) {
        state.delete(filePath);
        memos.delete(filePath);
      } else {
        state.clear();
        memos.clear();
      }
    },
    _state: state,
  };
}

/* --------------------------------------------------------------- live pump adapter (2b wiring) */

// Env kill-switch (default ON, mirroring the codex rollout-notes flag). Local and SSH reads are bounded.
const AGY_TAIL_FLAG_ENV = 'ORCHESTRA_LIVEFEED_AGY_TRANSCRIPT_TAIL';
const DEFAULT_PUMP_TTL_MS = 1000; // debounce inside the 2s poll cadence (codex parity)
const DEFAULT_PUMP_MAX_TASKS = 100; // LRU cap on per-task tail state (codex parity)
// First-read floor grace: when a watch links MID-turn (ring already reconstructed from the hook
// replay), tail rows older than ring t0 minus this grace are a PRIOR turn's — dropped, so stale
// notes/prompts never pollute the in-progress turn. USER_INPUT precedes the first hook by <1s.
const FIRST_READ_FLOOR_GRACE_MS = 5000;

// Own hook rows a first read may carry into the rebuilt user turn (see hookReplaySegment). Prompts
// and notes come only from the transcript; meta is restated from the turn's own PreInvocation; todo,
// tool-completion and terminal-text rows belong to adapters that re-publish them per turn.
const HOOK_REPLAY_CARRIED_KINDS = new Set(['tool_start', 'tool_end', 'gate_open', 'gate_answered', 'stop']);

/**
 * First read of a ring that only a hook replay built: no primary prompt ever landed (no native
 * history, which local watches get from lib/agy_history_source_lease.js and SSH watches never do,
 * and no archive holding a prompt). That ring's turn boundaries are the promptless-provider guesses
 * of lib/live_turn_ring.js (a primary Stop, then the next tool_start or gate_open), and AGY ends
 * every execution with a Stop: the user's own and each SYSTEM_MESSAGE-opened invocation 0 (a task
 * notification, a sub-agent result, the agent's own wake-up timer), which continue the same user
 * turn. The transcript is the turn authority, as it is live: the current turn begins at the latest
 * human USER_INPUT (a task notification delivered as USER_INPUT makes no prompt entry and so starts
 * nothing). Returns that USER_INPUT's prompt entry, the entries from it on, and the replayed own rows
 * that belong to it: from the first row whose native step is at or after the USER_INPUT (back to the
 * start of its replayed turn, after any row of an earlier step), never a row of an earlier step. A
 * queued follow-up's earlier SYSTEM_MESSAGE run therefore stays with the turn it continues. A row with
 * no native step index proves nothing by itself (R17-8: a user cancel logs no Stop, so a cancelled
 * turn's step-less rows can share the replayed turn of its follow-up): it is carried after the first
 * step-proven row (its turn is then established by order), and before it only on the first-read time
 * floor measured from the USER_INPUT (FIRST_READ_FLOOR_GRACE_MS). Null when no replayed row proves
 * membership by its native step (the floor below then applies, unchanged).
 */
function hookReplaySegment(re, entries) {
  if (!re || re.seen_primary_prompt !== false || !Array.isArray(re.thread_events)) return null;
  const at = entries.findLastIndex(en => en?.event?.kind === 'prompt' && !en.event.agent_id
    && Number.isSafeInteger(en.step_index) && Number.isFinite(en.event.abs_ms));
  if (at < 0) return null;
  const user = entries[at].step_index;
  const replaced = new Set(re.thread_events.map(e => e.replaces_seq).filter(Number.isFinite));
  const own = re.thread_events.filter(e => e && !e.agent_id && HOOK_REPLAY_CARRIED_KINDS.has(e.kind)
    && !replaced.has(e.seq) && Number.isFinite(re.event_abs_ms.get(e.seq))
    && !Object.keys(e).some(k => k.startsWith('agy_tool_completion_') || k.startsWith('agy_terminal_')));
  const step = e => Number.isSafeInteger(e.agy_native_step_index) ? e.agy_native_step_index : null;
  const first = own.find(e => step(e) != null && step(e) >= user);
  if (!first) return null;
  const opening = own.filter(e => e.turn_id === first.turn_id && e.seq <= first.seq);
  const earlier = opening.findLast(e => step(e) != null && step(e) < user);
  const from = opening.find(e => !earlier || e.seq > earlier.seq).seq;
  const floor = entries[at].event.abs_ms - FIRST_READ_FLOOR_GRACE_MS;
  const carried = e => step(e) != null ? step(e) >= user : e.seq > first.seq || re.event_abs_ms.get(e.seq) >= floor;
  const rows = own.filter(e => e.seq >= from && carried(e)).map(e => {
    const { seq, t, turn_id, ...payload } = e;
    void t; void turn_id;
    return { ...payload, replaces_seq: seq, abs_ms: re.event_abs_ms.get(seq) };
  });
  return { prompt: entries[at], entries: entries.slice(at), rows };
}

/** Default flag state: ON unless the env var is explicitly a falsy-off token. */
function agyTailEnvFlagEnabled() {
  return !/^(0|false|no|off)$/i.test(String(process.env[AGY_TAIL_FLAG_ENV] || '').trim());
}

/**
 * Create the agy/gemini transcript_full.jsonl tail adapter for the live-feed service's
 * `tailAdapters` seam. `pump(taskId, wt, nowMs)` is SYNC and non-blocking: it schedules a
 * debounced, non-overlapping background tail whose events land on the task's ring for the next
 * poll. An SSH watch is never tailed; hooks remain authoritative for the question gate.
 *
 * RECONCILIATION (applies this module's entry roles against the live ring, where hook events
 * already flow — see the file header):
 *  - prompt (exclusive): a prompt APPEND resets the ring turn (wiping retained events), so it is
 *    appended ONLY when the ring's current turn holds content STRICTLY OLDER than the prompt
 *    (a previous turn is retained → a boundary is genuinely due) or holds no content at all.
 *    When all retained content is newer (a watch linked mid-turn: the hook replay already
 *    reconstructed THIS turn), the late prompt is suppressed — never destroy a served gate for a
 *    cosmetic row. A legit reset that wipes the first ~2s of new-turn hook rows self-heals: the
 *    same tail batch re-supplies tool_start (enrich-miss → append) and the question gate_open
 *    (fallback-miss → append); later hook events append normally. Exception, the first read of a
 *    ring only a hook replay built (no primary prompt ever seen; hookReplaySegment): the latest
 *    USER_INPUT's prompt opens the turn and the replayed rows of its segment are re-appended after
 *    it (replaces_seq), gates included, so a cold or late open serves the turn live serves.
 *  - note (exclusive): always append (hooks never carry mid-turn text).
 *  - tool_start (enrich): the call's own hook tool_start (agy_native_step_index = the entry's
 *    call_step, its detail fitting the call's own arguments or no other call's) when the ring holds
 *    it; otherwise the nth tail occurrence of a name maps to the nth ring tool_start of that name in
 *    the current turn, unless that row carries a native step (then it is left as is: R25-8); a call
 *    whose own start lands later gets its purpose then
 *    (applyPendingDetails). The target's `detail` is UPDATED IN PLACE with the
 *    tail's purpose string (toolSummary/toolAction; the hook body lacks it). No nth ring
 *    tool_start of that name (plain tools surface no content-bearing PreToolUse) → append the
 *    tail's own (that count alone decides an append). In-place
 *    updates reach full snapshots and new pollers; a delta client that already holds the row sees
 *    it on the next turn reset (documented residual).
 *  - gate_open question (fallback): skipped when the ring's current turn already has a question
 *    gate_open beyond the applied count (hooks authoritative per the §1 reconciliation); appended
 *    only when hooks degraded. NEVER a permission gate (recordToEntries never emits one).
 *  - gate_answered (supersede): the tail's answers are merged INTO the ring's bare hook
 *    gate_answered (answers set; hook waited_ms kept when present — it is the observed wall
 *    clock); no ring event → append the tail's own.
 *
 * FAIL-SAFE: pump never throws; a missing/rotated/truncated transcript yields no events and the
 * cell keeps serving the hook tier. All reads are bounded (maxBytes window) + offset-incremental.
 *
 * @param {object} options
 * @param {object} options.ring       the live-feed service's ring (append/enrich target)
 * @param {boolean|Function} [options.enabled]  static bool or predicate; default = env flag
 * @param {string} [options.homeDir]  home for ~ expansion in transcript paths (tests inject)
 * @param {Function} [options.now]    clock (tests)
 * @param {number} [options.ttlMs]    pump debounce (default 1000ms)
 * @param {number} [options.maxBytes] per-pass read window (default MAX_TAIL_READ_BYTES)
 * @param {number} [options.maxTasks] LRU cap on per-task state (default 100)
 */
function createAgyTranscriptTailAdapter(options = {}) {
  const ring = options.ring || null;
  const homeDir = options.homeDir || os.homedir();
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs >= 0 ? options.ttlMs : DEFAULT_PUMP_TTL_MS;
  const maxBytes =
    Number.isFinite(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : MAX_TAIL_READ_BYTES;
  const maxTasks =
    Number.isInteger(options.maxTasks) && options.maxTasks > 0 ? options.maxTasks : DEFAULT_PUMP_MAX_TASKS;
  const enabledOpt = options.enabled;
  const getHookRows = typeof options.getHookRows === 'function' ? options.getHookRows : null;
  const toolCompletion = require('./agy_native_tool_completion');
  const { readAppNativeSpawn, isAppNativeDoneWatch, appNativeSpawnToolEnd } = require('./agy_app_native_done');

  function enabled() {
    if (typeof enabledOpt === 'function') return !!enabledOpt();
    if (typeof enabledOpt === 'boolean') return enabledOpt;
    return agyTailEnvFlagEnabled();
  }

  function isAgyWatch(wt) {
    return !!wt && typeof wt === 'object' && providerLogKey(wt) === 'gemini';
  }

  function currentBinding(wt) {
    if (!isAgyWatch(wt)) return '';
    return JSON.stringify([wt.kind, wt.provider, wt.surface || '', wt.source || 'local',
      wt.source === 'ssh' ? wt.host || '' : '', wt.session_id || '', wt.projects_root || '',
      agyTranscriptFullPath(wt, wt.source === 'ssh' ? '' : homeDir), wt.linked_at || '',wt.model || '',wt.remote_host || '',
      isAppNativeDoneWatch(wt) ? wt.workspace_path || '' : '']);
  }

  /** @type {Map<string, object>} taskId → per-task tail state. Map insertion order = LRU. */
  const states = new Map();

  function evictLru() {
    while (states.size > maxTasks) {
      const oldest = states.keys().next().value;
      if (oldest === undefined) break;
      clearToolCompletions(oldest,states.get(oldest));
      clearTerminalText(oldest,states.get(oldest));
      states.delete(oldest);
    }
  }

  function ensureState(taskId, transcriptPath, binding, host) {
    const key = String(taskId || '');
    let s = states.get(key);
    if (s && (s.path !== transcriptPath || s.binding !== binding || s.ringEntry !== ring.ensure(key))) {
      // Re-linked to a different conversation: fresh offsets, no stale carry-over.
      clearToolCompletions(key,s);
      clearTerminalText(key,s);
      states.delete(key);
      s = null;
    }
    if (!s) {
      s = {
        path: transcriptPath,
        host,
        binding,
        ringEntry: ring.ensure(key),
        offset: null, // null ⇒ first read (window-capped catch-up)
        lastStepIndex: -1,
        stepCursor: createAgyStepCursor(), // applied steps (a late lower step is still applied once)
        lastReadAt: -Infinity, // first pump always schedules, even with a 0 clock
        turn: null, // per-turn reconciliation counters {id, toolStartApplied, gateOpenApplied, gateAnsweredApplied}
        knownCalls: [], // transcript calls applied (agyCallView), to recognise each call's hook start
        knownCallSet: new Set(),
        tail: null,
        terminalText: null,
        toolCompletions: new Map(),
      };
      s.tail = wrapNonOverlapping(() => tailOnce(key));
      states.set(key, s);
      const watchHash = sourceHash(binding);
      for (const event of [...s.ringEntry.events, ...s.ringEntry.thread_events]) {
        if (event.kind === 'tool_end' && [toolCompletion.SOURCE, AGY_APP_NATIVE_SPAWN_SOURCE].includes(event.agy_tool_completion_source)
          && event.agy_tool_completion_watch_binding === watchHash
          && /^[a-f0-9]{64}$/.test(event.agy_tool_completion_binding || '')
          && /^[a-f0-9]{64}$/.test(event.agy_tool_completion_query_sha256 || ''))
          s.toolCompletions.set(event.agy_tool_completion_binding, { source:event.agy_tool_completion_source,
            binding:event.agy_tool_completion_binding,
            query_sha256:event.agy_tool_completion_query_sha256 });
      }
      evictLru();
    } else {
      states.delete(key);
      states.set(key, s); // LRU touch
    }
    return s;
  }

  function leaseCurrent(key,s,turnId) {
    return enabled()&&states.get(key)===s&&ring.ensure(key)===s.ringEntry
      &&s.ringEntry.turn_id===turnId&&currentBinding(s.watch)===s.binding;
  }

  // Withdrawal requires the old owner, not a readable source: ENOENT/OFF must clear too.
  function clearTerminalText(key,s) {
    if (!s?.terminalText || typeof ring.clearAgyTerminalText!=='function') return;
    const held=s.terminalText;
    ring.clearAgyTerminalText(key,{seq:held.seq,binding:held.binding,text_sha256:sourceHash(held.text)},
      {ringEntry:s.ringEntry,turnId:s.ringEntry.turn_id,current:()=>states.get(key)===s&&ring.ensure(key)===s.ringEntry});
    s.terminalText=null;
  }

  function clearToolCompletions(key, s, keep = new Set(), source = '') {
    if (!s?.toolCompletions || typeof ring.clearAgyToolCompletions !== 'function') return;
    for (const [binding, held] of s.toolCompletions) if ((!source || held.source === source) && !keep.has(binding)) {
      ring.clearAgyToolCompletions(key, { source:held.source, binding, query_sha256:held.query_sha256 },
        { ringEntry:s.ringEntry, turnId:s.ringEntry.turn_id,
          current:() => states.get(key) === s && ring.ensure(key) === s.ringEntry });
      s.toolCompletions.delete(binding);
    }
  }

  async function qualifyToolCompletions(key, s) {
    if (!getHookRows || typeof ring.observeAgyToolCompletion !== 'function') return 0;
    const turnId = s.ringEntry.turn_id;
    if (!leaseCurrent(key,s,turnId)) return 0;
    let raw, source, confirmation;
    try {
      raw = terminalHookRows(getHookRows(s.watch),s.watch);
      if (!raw) throw new Error('Unavailable native tool hooks');
      raw = structuredClone(raw);
      const posts = raw.filter(row => rawEventName(row.body) === 'PostToolUse'
        && [row.body,row.body?.payload].some(body => Number.isSafeInteger(body?.stepIdx) && body?.toolCall));
      if (!posts.length) {
        clearToolCompletions(key,s,undefined,toolCompletion.SOURCE); return 0;
      }
      source = await terminalSource(s);
      if (!leaseCurrent(key,s,turnId)) return 0;
      confirmation = await terminalSource(s);
    } catch {
      if (leaseCurrent(key,s,turnId)) clearToolCompletions(key,s,undefined,toolCompletion.SOURCE);
      return 0;
    }
    const rawDigest = sourceHash(JSON.stringify(raw));
    const current = () => {
      if (!leaseCurrent(key,s,turnId)) return false;
      try {
        const latest = terminalHookRows(getHookRows(s.watch),s.watch);
        return Array.isArray(latest) && sourceHash(JSON.stringify(latest)) === rawDigest
          && localFileIdentity(s.path) === source.identity;
      } catch { return false; }
    };
    if (!current() || source.digest !== confirmation.digest || source.identity !== confirmation.identity) {
      if (leaseCurrent(key,s,turnId)) clearToolCompletions(key,s,undefined,toolCompletion.SOURCE);
      return 0;
    }
    const projections = toolCompletion.projectAgyNativeToolCompletions(source.records,raw,s.watch,s.ringEntry,
      { transcriptPath:s.path, fileIdentity:source.identity });
    const keep = new Set(projections.map(p => p.binding));
    clearToolCompletions(key,s,keep,toolCompletion.SOURCE);
    let appended = 0;
    for (const p of projections) {
      if (s.toolCompletions.has(p.binding)) continue;
      p.event.agy_tool_completion_watch_binding = sourceHash(s.binding);
      if (!current()) break;
      if (ring.observeAgyToolCompletion(key,p,{ringEntry:s.ringEntry,turnId,current})) {
        s.toolCompletions.set(p.binding,{source:p.source,binding:p.binding,query_sha256:p.query_sha256}); appended++;
      }
    }
    return appended;
  }

  async function qualifyAppSpawn(key, s) {
    if (!s.watch?.workspace_path || !isAppNativeDoneWatch(s.watch) || typeof ring.observeAgyToolCompletion !== 'function') return 0;
    const entry = s.ringEntry, turnId = entry.turn_id;
    const replaced = new Set(entry.events.map(event => event.replaces_seq));
    const starts = entry.events.filter(event => event.kind === 'tool_start' && !event.agent_id
      && event.name === 'invoke_subagent' && !replaced.has(event.seq));
    const clear = keep => clearToolCompletions(key, s, keep, AGY_APP_NATIVE_SPAWN_SOURCE);
    if (starts.length !== 1) { clear(); return 0; }
    const reading = await readAppNativeSpawn(s.watch, { homeDir, now });
    if (!leaseCurrent(key, s, turnId)) return 0;
    if (!reading) { clear(); return 0; }
    const { facts, user } = reading;
    const prompt = entry.events.findLast(event => event.kind === 'prompt' && !event.agent_id);
    const nativePrompt = stripUserRequestXml(user.content);
    const start = starts[0], startMs = entry.event_abs_ms.get(start.seq), step = facts.planner_step_index + 1;
    if (!prompt || entry.event_abs_ms.get(prompt.seq) !== recordAbsMs(user)
      || !agyRetainedPromptMatches(entry, prompt, nativePrompt, { displayCap: CAPS.promptText })
      || startMs !== facts.started_at_ms || start.agy_native_step_index != null && start.agy_native_step_index !== step
      || entry.events.some(event => event.kind === 'tool_end' && !event.agent_id && event.name === start.name
        && event.agy_native_step_index === step && event.agy_tool_completion_source !== AGY_APP_NATIVE_SPAWN_SOURCE)) {
      clear(); return 0;
    }
    const source = AGY_APP_NATIVE_SPAWN_SOURCE;
    const query = sourceHash(JSON.stringify([user.step_index, user.created_at, user.content]));
    const binding = sourceHash(JSON.stringify([s.binding, query, reading.child, facts]));
    clear(new Set([binding]));
    if (s.toolCompletions.has(binding)) return 0;
    const detail = start.detail || '';
    const event = { ...appNativeSpawnToolEnd(facts), detail, agy_tool_completion_binding: binding, agy_tool_completion_query_sha256: query,
      agy_tool_completion_watch_binding: sourceHash(s.binding) };
    const projection = { source, binding, query_sha256: query, native_user_step_index: user.step_index, native_tool_step_index: step,
      expected_start_seq: start.seq, expected_start_abs_ms: startMs, expected_start_name: start.name, expected_start_detail: detail, event };
    const current = () => leaseCurrent(key, s, turnId) && reading.current();
    if (!ring.observeAgyToolCompletion(key, projection, { ringEntry: entry, turnId, current })) return 0;
    s.toolCompletions.set(binding, { source, binding, query_sha256: query });
    return 1;
  }

  function localFileIdentity(file) {
    const stat=fs.lstatSync(file);
    if(!stat.isFile()||stat.isSymbolicLink()||fs.realpathSync(file)!==path.resolve(file)) throw new Error('Non-native transcript file');
    return JSON.stringify([stat.dev,stat.ino,stat.size,stat.mtimeMs,stat.ctimeMs]);
  }

  async function terminalSource(s) {
    const cap=Math.min(maxBytes,MAX_TAIL_READ_BYTES);
    const before=localFileIdentity(s.path);
    const slice=await readFileTail(s.path,0,cap);
    const after=localFileIdentity(s.path);
    if(before!==after||!slice.text.endsWith('\n'))throw new Error('Changing/partial terminal source');
    if(Buffer.byteLength(slice.text)!==Math.min(slice.size,cap))throw new Error('Short terminal source read');
    if(slice.from>0)slice.text=slice.text.slice(slice.text.indexOf('\n')+1);
    const parsed=parseAgyTranscriptRecords(slice.text);
    if(parsed.records.length!==slice.text.split('\n').filter(line=>line.trim()).length)
      throw new Error('Malformed terminal source');
    return {records:parsed.records,digest:sourceHash(slice.text),identity:after};
  }

  // Orchestra's own terminal Done decision for exactly this watch binding: the watch completed
  // (not paused, not cancelled, not re-armed) with a parseable watch_finished clock, and the basis
  // that decision rests on (lib/agy_done_basis.js; 'unknown' when unrecorded).
  function terminalDecision(task,wt) {
    if(!isAgyWatch(wt)||!task||typeof task!=='object'||currentBinding(task.completed_watch_tracking)!==currentBinding(wt))return null;
    return agyDoneDecision(task);
  }

  function sameDecision(a,b) {return (a?a.at_ms:null)===(b?b.at_ms:null)&&(a?a.basis:null)===(b?b.basis:null);}

  function appIdleFinal(key, s, wt, decision) {
    const proof = wt.agy_native_idle;
    const turnId = s.ringEntry.turn_id;
    if (wt.source !== 'local' || wt.host || wt.remote_host || wt.surface !== 'desktop'
      || !proof || !/^[a-f0-9]{64}$/.test(proof.transcript_sha256 || '')
      || !Number.isSafeInteger(proof.query_step_index) || !Number.isSafeInteger(proof.final_step_index)
      || proof.query_step_index < 0 || proof.query_step_index >= proof.final_step_index
      || !Number.isSafeInteger(proof.terminal_at_ms) || proof.terminal_at_ms > decision.at_ms
      || !leaseCurrent(key, s, turnId) || s.binding !== currentBinding(wt)) return false;

    const entry = s.ringEntry;
    const prompt = entry.events.findLast(event => event.kind === 'prompt' && !event.agent_id) || entry.turn_prompt;
    if (!prompt) return false;
    const identity = localFileIdentity(s.path);
    const stamp = sourceHash(JSON.stringify([proof, turnId, prompt.seq, identity]));
    let final = s.appIdleFinal;
    if (final?.stamp !== stamp) {
      const fd = fs.openSync(s.path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      let bytes;
      try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size <= 0 || stat.size > AGY_APP_NATIVE_IDLE_TRANSCRIPT_MAX_BYTES) return false;
        bytes = Buffer.alloc(stat.size);
        if (fs.readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length
          || sourceHash(bytes) !== proof.transcript_sha256
          || identity !== localFileIdentity(s.path)) return false;
      } finally { fs.closeSync(fd); }
      const { records, consumedBytes, validRecords } = parseAgyTranscriptRecords(bytes.toString('utf8'));
      if (!validRecords || consumedBytes !== bytes.length) return false;
      const ordered = agyStepOrderedRecords(records);
      const user = ordered?.findLast(row => row.type === 'USER_INPUT');
      const planner = ordered?.at(-1);
      if (user?.step_index !== proof.query_step_index || user.source !== 'USER_EXPLICIT' || user.status !== 'DONE'
        || planner?.step_index !== proof.final_step_index || planner !== records.at(-1)
        || planner.type !== 'PLANNER_RESPONSE' || planner.source !== 'MODEL' || planner.status !== 'DONE'
        || planner.tool_calls != null && (!Array.isArray(planner.tool_calls) || planner.tool_calls.length)
        || typeof planner.content !== 'string' || typeof user.content !== 'string') return false;
      const started = recordAbsMs(user), plannerAt = recordAbsMs(planner);
      const nativePrompt = stripUserRequestXml(user.content);
      const text = planner.content.replace(/\r\n?/g, '\n').trim();
      if (!text || !started || !plannerAt || started >= plannerAt || plannerAt > proof.terminal_at_ms
        || prompt.text !== clamp(nativePrompt, CAPS.promptText)
        || !agyRetainedPromptMatches(entry, prompt, nativePrompt, { displayCap: CAPS.promptText })) return false;
      final = { stamp, text: text.length <= CAPS.stopText ? text : null,
        model: modelFromAgyAppTerminalTurn(ordered, user.step_index),
        elapsed_ms: proof.terminal_at_ms - started, source: APP_IDLE_BASIS };
      s.appIdleFinal = final;
    }
    if (!entry.events.some(event => event.kind === 'stop' && !event.agent_id && event.agy_stop_clock === APP_IDLE_CLOCK
      && event.agy_native_final_step_index === proof.final_step_index)) {
      ring.append(key, [{ kind: 'stop', abs_ms: proof.terminal_at_ms, agy_stop_clock: APP_IDLE_CLOCK,
        agy_native_final_step_index: proof.final_step_index }], null, { preserveKnownClock: true });
    }
    return final;
  }

  // Orchestra-idle-decision finals are qualified ahead of the decision (same double-read source and hook
  // digest), retained privately, and published synchronously by the service on the poll that
  // first serves Done, so the Done row already carries its final. Never published while Working.
  function promoteNativeIdleTerminalText(taskId,wt,task) {
    const key=String(taskId||''),s=states.get(key);
    try {
      if (s) {
        const decision = terminalDecision(task, wt);
        if (decision?.basis === APP_IDLE_BASIS) return appIdleFinal(key, s, wt, decision);
      }
      const held=s&&s.idleSource;
      if(!held||!getHookRows||typeof ring.enrichAgyTerminalText!=='function')return false;
      const turnId=s.ringEntry.turn_id;
      if(held.turnId!==turnId||!leaseCurrent(key,s,turnId)||currentBinding(wt)!==s.binding)return false;
      const decision=terminalDecision(task,wt);
      if(!decision)return false;
      const rows=terminalHookRows(getHookRows(s.watch),s.watch);
      if(!Array.isArray(rows)||sourceHash(JSON.stringify(rows))!==held.rowsDigest
        ||localFileIdentity(s.path)!==held.identity)return false;
      const projection=agyNativeTerminalText(held.records,structuredClone(rows),s.watch,s.ringEntry,held.identity,
        {orchestraIdleDecision:decision});
      if(!projection||projection.terminal_path!=='orchestra-idle-decision')return false;
      return publishTerminalText(key,s,turnId,projection,()=>{
        if(!leaseCurrent(key,s,turnId)||!sameDecision(terminalDecision(task,wt),decision))return false;
        try {
          const latest=terminalHookRows(getHookRows(s.watch),s.watch);
          return Array.isArray(latest)&&sourceHash(JSON.stringify(latest))===held.rowsDigest
            &&localFileIdentity(s.path)===held.identity;
        } catch {return false;}
      })>0;
    } catch {return false;}
  }

  function publishTerminalText(key,s,turnId,projection,current) {
    if(s.terminalQueryHash&&s.terminalQueryHash!==projection.query_sha256
      &&projection.source_observed_ms<=s.terminalQueryStopMs){clearTerminalText(key,s);return 0;}
    if(s.terminalText?.binding===projection.binding&&s.terminalText?.text===projection.text)return 0;
    clearTerminalText(key,s);
    if(!current())return 0;
    if(!ring.enrichAgyTerminalText(key,projection,{ringEntry:s.ringEntry,turnId,current}))return 0;
    s.terminalText=projection;
    s.terminalQueryHash=projection.query_sha256;
    s.terminalQueryStopMs=projection.source_observed_ms;
    return 1;
  }

  async function qualifyTerminalText(key,s) {
    if(!getHookRows||typeof ring.enrichAgyTerminalText!=='function')return 0;
    const turnId=s.ringEntry.turn_id;
    if(!leaseCurrent(key,s,turnId))return 0;
    const decision=terminalDecision(s.task,s.watch);
    s.idleSource=null;
    let raw,source,confirmation;
    try {
      raw=getHookRows(s.watch);
      raw=terminalHookRows(raw,s.watch);
      if(!raw)throw new Error('Unavailable native hooks');
      // Not one own hook row is left (an Orchestra restart, or the in-memory tap aged them out): that
      // absence is no evidence against a final already qualified for this turn (retainTerminalText).
      if(!raw.length)return await retainTerminalText(key,s,turnId,decision);
      raw=structuredClone(raw);
      const terminal=raw.findLast(row=>rawEventName(row.body)==='Stop');
      const pre=raw.findLast(row=>rawEventName(row.body)==='PreInvocation');
      if(!terminal||!pre||pre.t_ms>=terminal.t_ms){clearTerminalText(key,s);return 0;}
      source=await terminalSource(s);
      if(!leaseCurrent(key,s,turnId))return 0;
      confirmation=await terminalSource(s);
    } catch {
      if(leaseCurrent(key,s,turnId))clearTerminalText(key,s);
      return 0;
    }
    const digest=sourceHash(JSON.stringify(raw));
    const current=()=>{
      if(!leaseCurrent(key,s,turnId))return false;
      try {
        const rows=terminalHookRows(getHookRows(s.watch),s.watch);
        return Array.isArray(rows)&&sourceHash(JSON.stringify(rows))===digest
          &&localFileIdentity(s.path)===source.identity;
      } catch {return false;}
    };
    if(!current()){if(leaseCurrent(key,s,turnId))clearTerminalText(key,s);return 0;}
    const stable=source.digest===confirmation.digest&&source.identity===confirmation.identity;
    const projection=stable
      ?agyNativeTerminalText(source.records,raw,s.watch,s.ringEntry,source.identity,{orchestraIdleDecision:decision}):null;
    if(!projection){
      clearTerminalText(key,s);
      // A partial own Stop may become terminal at Orchestra's Done decision; hold the stable
      // source privately (local only) so that decision can publish it synchronously.
      if(stable&&!decision&&raw.findLast(row=>rawEventName(row.body)==='Stop')
        &&agyNativeTerminalText(source.records,raw,s.watch,s.ringEntry,source.identity,
          {orchestraIdleDecision:{at_ms:Number.MAX_SAFE_INTEGER,basis:ORCHESTRA_IDLE_BASIS}}))
        s.idleSource={turnId,rowsDigest:digest,identity:source.identity,records:source.records};
      return 0;
    }
    // Only an orchestra-idle-decision final depends on the Done decision it was qualified under.
    return publishTerminalText(key,s,turnId,projection,projection.terminal_path==='orchestra-idle-decision'
      ?()=>current()&&sameDecision(terminalDecision(s.task,s.watch),decision):current);
  }

  // No own hook row is left for a turn whose final the hook bracket qualified earlier (live: s.terminalText;
  // after a restart: the archived statement the ring holds, ring.agyRetainedTerminalText). Keep or adopt it
  // only while Orchestra has recorded this exact binding Done and the native transcript itself still states
  // it (agyRetainedTerminalTextFromRecords, from a stable double read); a refutation withdraws or drops it.
  // A transient read failure changes nothing: the next pass retries. A published final whose own local file
  // is unchanged since it was confirmed is not re-read.
  async function retainTerminalText(key,s,turnId,decision) {
    try {
      const live=s.terminalText;
      const held=live||(typeof ring.agyRetainedTerminalText==='function'?ring.agyRetainedTerminalText(key):null);
      if(!held)return 0;
      const refute=()=>{
        if(!leaseCurrent(key,s,turnId))return 0;
        if(live)clearTerminalText(key,s);
        else ring.dropAgyRetainedTerminalText?.(key,held.seq);
        return 0;
      };
      if(!decision)return refute();
      if(live&&s.retainedCheck&&s.retainedCheck.seq===live.seq&&s.retainedCheck.text===live.text
        &&s.retainedCheck.decisionMs===decision.at_ms&&(()=>{try{return localFileIdentity(s.path)===s.retainedCheck.identity;}catch{return false;}})())return 0;
      const source=await terminalSource(s);
      if(!leaseCurrent(key,s,turnId))return 0;
      const confirmation=await terminalSource(s);
      if(!leaseCurrent(key,s,turnId)||source.digest!==confirmation.digest||source.identity!==confirmation.identity)return 0;
      const projection=agyRetainedTerminalTextFromRecords(source.records,held,s.watch,s.ringEntry);
      if(!projection)return refute();
      s.retainedCheck={seq:projection.seq,text:projection.text,decisionMs:decision.at_ms,identity:source.identity,at:now()};
      if(live)return 0;
      return publishTerminalText(key,s,turnId,projection,()=>{
        if(!leaseCurrent(key,s,turnId)||!sameDecision(terminalDecision(s.task,s.watch),decision))return false;
        try {
          const rows=terminalHookRows(getHookRows(s.watch),s.watch);
          return Array.isArray(rows)&&!rows.length&&localFileIdentity(s.path)===source.identity;
        } catch {return false;}
      });
    } catch {return 0;}
  }

  // The tail's prompt resets the ring turn outside the hook normalizer, whose meta scratch would
  // otherwise dedupe the new turn's own (often identical) native modelName away: the new turn then
  // served no model. Restate it only from this turn's OWN native PreInvocation: same conversation,
  // received at/after the native USER_INPUT, naming an invocation cursor at/after that USER step.
  // None received yet: the scratch is cleared so the next own PreInvocation states it.
  function restateTurnMeta(taskId, s, en) {
    const entry = ring.ensure(taskId);
    if (!entry || !entry.norm_state || typeof entry.norm_state !== 'object') return;
    let pre = null;
    try {
      const rows = getHookRows ? terminalHookRows(getHookRows(s.watch), s.watch) : null;
      const promptMs = en.event.abs_ms;
      if (Array.isArray(rows) && Number.isFinite(promptMs) && Number.isSafeInteger(en.step_index)) {
        pre = rows.findLast(row => row?.body && Number.isFinite(row.t_ms) && row.t_ms >= promptMs
          && rawEventName(row.body) === 'PreInvocation' && rawEventMatchesWatch('gemini', row.body, s.watch)
          && [row.body, row.body.payload].every(v => !v || typeof v !== 'object'
            || ['agent_id', 'child_id', 'subagent_id'].every(k => !v[k]))
          && [row.body, row.body.payload].filter(v => v && typeof v === 'object' && Object.hasOwn(v, 'initialNumSteps'))
            .map(v => v.initialNumSteps).every((v, i, a) => Number.isSafeInteger(v) && v >= en.step_index && v === a[0])
          && [row.body, row.body.payload].some(v => v && typeof v === 'object' && Object.hasOwn(v, 'initialNumSteps'))) || null;
      }
    } catch {
      pre = null;
    }
    // Stated as the turn's opening level (its t=0, like the ring's promptless restateMeta): the
    // same hook's own meta may already sit, under its receipt clock, in the turn this prompt ended.
    const meta = restateAgyTurnMeta(entry.norm_state, pre ? pre.body : null, en.event.abs_ms);
    if (meta) ring.append(taskId, [meta]);
  }

  /**
   * Apply tail entries to the ring per their reconciliation role. Returns applied-change count.
   * `segment` (hookReplaySegment, first read only): its prompt opens the turn and carries the
   * replayed rows of its native segment instead of yielding to newer hook content.
   */
  // The whole native prompt, bound to the ring prompt event this adapter just appended (its seq and capped text); any other
  // prompt (another producer, a later turn) carries none and keeps the readers' plain rule.
  function rememberFullPrompt(s, re, en) {
    if (re && re.latest_full_prompt_seq === re.turn_prompt?.seq && re.latest_full_prompt === en?.event?.full_prompt)
      rememberAgyFullPrompt(re, re.latest_full_prompt_seq, en.full_prompt_text);
  }

  function applyEntries(taskId, entries, segment = null) {
    if (!ring || !entries.length) return 0;
    const s = states.get(String(taskId || ''));
    if (!s) return 0;
    let applied = 0;
    for (const en of entries) rememberCall(s, agyCallView(en));
    for (const en of entries) {
      const ev = en.event;
      if (!ev || typeof ev !== 'object') continue;
      const re = ring.ensure(taskId);
      if (!s.turn || s.turn.id !== re.turn_id) {
        s.turn = { id: re.turn_id, toolStartApplied: new Map(), gateOpenApplied: 0, gateAnsweredApplied: 0,
          pendingDetails: new Map(), provisionalStarts: new Map(), provisionalQuestions: new Map() };
      }
      if (ev.kind === 'prompt' && segment && en === segment.prompt) {
        ring.append(taskId, [ev]); // resets the turn; counters refresh on the next entry
        rememberFullPrompt(s, ring.ensure(taskId), en);
        if (segment.rows.length) ring.append(taskId, segment.rows);
        restateTurnMeta(taskId, s, en);
        applied += 1;
        continue;
      }
      if (ev.kind === 'prompt') {
        const content = re.events.filter((e) => e.kind !== 'meta');
        const hasOlder = content.some((e) => re.t0_abs_ms + e.t < ev.abs_ms);
        if (content.length && !hasOlder) { // late prompt for the in-progress turn: never wipe
          // The same native prompt already opened this turn (a backfill or an earlier read appended it): bind its whole text
          // to that event when it is this record's own (same native time, same retained capped text).
          const current = re.events.filter(e => e.kind === 'prompt' && !e.agent_id).at(-1);
          if (current && (re.event_abs_ms?.get(current.seq) ?? re.t0_abs_ms + current.t) === ev.abs_ms && current.text === ev.text)
            rememberFullPrompt(s, re, en);
          continue;
        }
        // A delayed native prompt must not discard already served hook tools
        // belonging to its exact transcript segment. Timestamp alone cannot
        // distinguish an old tool's delayed completion from the new query.
        const nextUserStep = entries.filter(other => other.event?.kind === 'prompt'
          && Number.isSafeInteger(other.step_index) && other.step_index > en.step_index)
          .reduce((end, other) => Math.min(end, other.step_index), Infinity);
        const retained = Number.isSafeInteger(en.step_index) ? content.filter(event => !event.agent_id
          && ['tool_start', 'tool_end', 'gate_open', 'gate_answered'].includes(event.kind)
          && Number.isSafeInteger(event.agy_native_step_index)
          && event.agy_native_step_index > en.step_index && event.agy_native_step_index < nextUserStep)
          .map(event => { const { seq, t, ...payload } = event; return { ...payload,
            replaces_seq: seq, abs_ms: re.event_abs_ms.get(seq) ?? re.t0_abs_ms + t }; }) : [];
        ring.append(taskId, [ev]); // resets the turn; counters refresh on the next entry
        rememberFullPrompt(s, ring.ensure(taskId), en);
        if (retained.length) ring.append(taskId, retained);
        restateTurnMeta(taskId, s, en);
        applied += 1;
        continue;
      }
      if (ev.kind === 'note') {
        ring.append(taskId, [ev]);
        applied += 1;
        continue;
      }
      if (ev.kind === 'tool_start') {
        const idx = s.turn.toolStartApplied.get(ev.name) || 0;
        // A start another start replaces (a provisional tail start, W54) is not served and is not counted (R29).
        const replaced = new Set(re.events.map((e) => e.replaces_seq).filter(Number.isFinite));
        // The parent's own starts only: a child lane's start (agent_id, the child tail's) is never this call's, however its
        // name or position matches (live agy-cli basic-sub-agent-02: the parent's view_file purpose overwrote the child's
        // first view_file and the parent's own start was never served).
        const matches = re.events.filter((e) => e.kind === 'tool_start' && !e.agent_id && e.name === ev.name && !replaced.has(e.seq));
        // The call's own hook start (its native step, en.call_step) wins over the nth-by-name pairing.
        // A local cold or late open's history already serves a step-less start for every call it read,
        // and the hook start of the latest one can still land beside it: the history covers hooks up to
        // 2 s after the newest planner's created_at, which precedes that planner's PreToolUse by 3-12 s
        // (live_feed_service.js hookRowsCoveredByHistory). That second start shifted every later
        // same-name pairing by one call: a hook start served the next call's purpose, and the last one
        // only its arguments (W49, mech/ide-parallel-01 and -02). An nth start whose native step names
        // another call is never given this call's purpose. Whether the tail appends its own start is
        // still decided by the nth-by-name count alone (of the starts not replaced), so no start is added or
        // removed: only details move. R25-1: a start at the predicted step is the call's own only if its detail fits the
        // call's own arguments, or at least fits no other known call. R25-8: a stepped nth start is
        // never given this call's purpose, even when its detail fits: a later call with the same tool
        // and arguments can already have its start in the ring before its planner is read.
        const view = agyCallView(en);
        const own = view ? ownHookStart(s, matches, view) : null;
        const nth = matches[idx];
        const target = own || (nth && (!view || !parentStepped(nth)) ? nth : null);
        if (target && ev.detail && target.detail !== ev.detail) {
          ring.updateEvent(taskId, target.seq, { detail: ev.detail });
          applied += 1;
        }
        if (!nth) {
          const seq = re.next_seq;
          // hooks carried no content PreToolUse for this call (yet)
          if (ring.append(taskId, [ev]) === 1 && view && !own) {
            // W54 (live app-picker-si-B01): the tail can read a planner before its call's PreToolUse
            // reaches the hook log. This start is then provisional: the call's own hook start, once
            // it lands at the call's native step, replaces it (replaceProvisionalStarts).
            const provisional = s.turn.provisionalStarts;
            provisional.delete(view);
            provisional.set(view, seq);
            if (provisional.size > AGY_PENDING_DETAIL_CAP) provisional.delete(provisional.keys().next().value);
          }
          applied += 1;
        }
        // The own hook start can land after its planner record was read: it gets this purpose then.
        if (!own && view && ev.detail) {
          const pending = s.turn.pendingDetails;
          pending.delete(view);
          pending.set(view, true);
          if (pending.size > AGY_PENDING_DETAIL_CAP) pending.delete(pending.keys().next().value);
        }
        s.turn.toolStartApplied.set(ev.name, idx + 1);
        continue;
      }
      if (ev.kind === 'gate_open') {
        if (ev.gate_kind !== 'question') continue; // defense-in-depth: tail never opens a permission gate
        const replaced = new Set(re.events.map(e => e.replaces_seq).filter(Number.isFinite));
        const matches = re.events.filter((e) => e.kind === 'gate_open' && e.gate_kind === 'question' && !e.agent_id && !replaced.has(e.seq)); // the parent's own
        if (matches.length > s.turn.gateOpenApplied) {
          s.turn.gateOpenApplied += 1; // hook gate present — authoritative, skip the tail copy
          continue;
        }
        const seq = re.next_seq;
        if (ring.append(taskId, [ev]) === 1 && en.question_call) {
          s.turn.provisionalQuestions.set(seq, en.question_call);
          if (s.turn.provisionalQuestions.size > AGY_PENDING_DETAIL_CAP)
            s.turn.provisionalQuestions.delete(s.turn.provisionalQuestions.keys().next().value);
        }
        s.turn.gateOpenApplied += 1;
        applied += 1;
        continue;
      }
      if (ev.kind === 'gate_answered') {
        const matches = re.events.filter((e) => e.kind === 'gate_answered' && !e.agent_id); // the parent's own
        if (matches.length > s.turn.gateAnsweredApplied) {
          const target = matches[s.turn.gateAnsweredApplied];
          if (Number.isSafeInteger(en.question_result_step) && target.agy_native_step_index !== en.question_result_step) continue;
          const patch = {};
          if (ev.answers) patch.answers = ev.answers;
          if (target.waited_ms == null && ev.waited_ms != null) patch.waited_ms = ev.waited_ms;
          if (Object.keys(patch).length) ring.updateEvent(taskId, target.seq, patch);
          s.turn.gateAnsweredApplied += 1;
          applied += 1;
          continue;
        }
        ring.append(taskId, [ev]);
        s.turn.gateAnsweredApplied += 1;
        applied += 1;
        continue;
      }
      ring.append(taskId, [ev]); // no other kinds are emitted today; append verbatim if one appears
      applied += 1;
    }
    return applied;
  }

  /**
   * A call whose own hook start was not yet in the ring when the tail applied its planner: once that
   * start (same name, its native step, this turn) lands, it gets the call's purpose. Details only;
   * nothing is appended. Returns applied-change count.
   */
  function applyPendingDetails(taskId, s) {
    const re = ring.ensure(taskId);
    if (!s.turn || s.turn.id !== re.turn_id || !s.turn.pendingDetails?.size) return 0;
    let applied = 0;
    for (const view of s.turn.pendingDetails.keys()) {
      const own = ownHookStart(s, re.events, view);
      if (!own) continue;
      if (own.detail !== view.detail) {
        ring.updateEvent(taskId, own.seq, { detail: view.detail });
        applied += 1;
      }
      s.turn.pendingDetails.delete(view);
    }
    return applied;
  }

  /**
   * W54: a provisional tail start (appended because its call's hook start had not landed) is replaced by
   * that call's own hook start once it lands: same name at the call's native step, chosen as for its
   * purpose (ownHookStart). The own start carries replaces_seq, so the served feed and its tool count
   * keep one start per call (live app-picker-si-B01: invoke_subagent served twice, tool_count 4 of 3).
   * Nothing is appended or removed; a provisional start whose call never gets a hook start stays.
   * Run synchronously at every pump (after the hook fill, before the served snapshot) and per pass.
   */
  function replaceProvisionalStarts(taskId, s) {
    const re = ring.ensure(taskId);
    if (!s.turn || s.turn.id !== re.turn_id || !s.turn.provisionalStarts?.size) return 0;
    let applied = 0;
    for (const [view, seq] of [...s.turn.provisionalStarts]) {
      const provisional = re.events.find((e) => e.seq === seq);
      if (!provisional || provisional.kind !== 'tool_start' || provisional.name !== view.name || parentStepped(provisional)
        || provisional.agent_id || re.events.some((e) => e.replaces_seq === seq)) {
        s.turn.provisionalStarts.delete(view);
        continue;
      }
      const own = ownHookStart(s, re.events, view);
      if (!own) continue;
      // The own start takes the provisional start's place and, in the same update, its call's purpose (as
      // applyPendingDetails would one pass later), so the served detail never falls back to the arguments.
      const patch = { replaces_seq: seq, ...(view.detail && own.detail !== view.detail ? { detail: view.detail } : {}) };
      if (own.seq > seq && !Number.isFinite(own.replaces_seq) && ring.updateEvent(taskId, own.seq, patch)) {
        applied += 1;
        s.turn.pendingDetails?.delete(view);
      }
      s.turn.provisionalStarts.delete(view);
    }
    return applied;
  }

  /** Replace only a tail-first question's exact own later hook gate. */
  function replaceProvisionalQuestions(taskId, s) {
    const re = ring.ensure(taskId), cursor = s.stepCursor;
    if (!s.turn || s.turn.id !== re.turn_id || !s.turn.provisionalQuestions?.size) return 0;
    let changed = 0;
    const replaced = new Set(re.events.map(e => e.replaces_seq).filter(Number.isFinite));
    for (const [seq, call] of [...s.turn.provisionalQuestions]) {
      const ownCall = cursor?.nativeCalls?.get(call.step);
      const provisional = re.events.find(e => e.seq === seq);
      if (!ownCall || ownCall.ambiguous || ownCall.signature !== call.signature
        || ownCall.user !== call.user || cursor.questionUser !== call.user || cursor.questionUserSignature !== call.userSignature
        || !provisional || provisional.kind !== 'gate_open' || provisional.gate_kind !== 'question'
        || provisional.agent_id || provisional.manual || provisional.source != null || parentStepped(provisional)
        || replaced.has(seq) || stableJson(provisional.questions) !== call.questions) {
        s.turn.provisionalQuestions.delete(seq); continue;
      }
      const own = re.events.filter(e => e.kind === 'gate_open' && e.gate_kind === 'question'
        && parentStepped(e) && e.agy_native_step_index === call.step && !e.manual && e.source == null
        && e.seq > seq && !replaced.has(e.seq) && !Number.isFinite(e.replaces_seq)
        && stableJson(e.questions) === call.questions);
      // A unique native hook start corroborates the gate's exact call and clock.
      const starts = re.events.filter(e => e.kind === 'tool_start' && e.name === 'ask_question'
        && parentStepped(e) && e.agy_native_step_index === call.step && !e.manual && e.source == null);
      if (own.length !== 1 || starts.length !== 1
        || !Number.isFinite(re.event_abs_ms.get(own[0].seq))
        || re.event_abs_ms.get(own[0].seq) < ownCall.abs_ms
        || re.event_abs_ms.get(own[0].seq) !== re.event_abs_ms.get(starts[0].seq)) continue;
      if (ring.updateEvent(taskId, own[0].seq, { replaces_seq: seq })) {
        changed++; s.turn.provisionalQuestions.delete(seq);
      }
    }
    return changed;
  }

  const parentStepped = (e) => !e.agent_id && Number.isSafeInteger(e.agy_native_step_index);
  const fitsCall = (e, view) => view.details.has(e.detail || '');

  /** Remember a transcript call this tail applied, to recognise its hook start later (bounded). */
  function rememberCall(s, view) {
    if (!view || s.knownCallSet.has(view)) return;
    s.knownCallSet.add(view);
    s.knownCalls.push(view);
    if (s.knownCalls.length > AGY_KNOWN_CALL_CAP) s.knownCallSet.delete(s.knownCalls.shift());
  }

  /** A start whose detail fits another known call of that name, not this one. */
  function startOfOtherCall(s, e, view) {
    return !fitsCall(e, view) && s.knownCalls.some((other) => other !== view && other.name === e.name && fitsCall(e, other));
  }

  /** The call's own hook start at its predicted native step: one that fits it, else one no other call claims. */
  function ownHookStart(s, events, view) {
    const atStep = events.filter((e) => e.kind === 'tool_start' && e.name === view.name && parentStepped(e)
      && e.agy_native_step_index === view.step);
    return atStep.find((e) => fitsCall(e, view)) || atStep.find((e) => !startOfOtherCall(s, e, view)) || null;
  }

  /** One background tail pass: bounded incremental read → entries → role-aware apply. Never throws. */
  async function tailOnce(taskId) {
    const key = String(taskId || '');
    const s = states.get(key);
    if (!s || !ring) return 0;
    const readTurn = s.ringEntry.turn_id;
    const isCurrent = () => enabled() && states.get(key) === s && ring.ensure(key) === s.ringEntry
      && s.ringEntry.turn_id === readTurn && currentBinding(s.watch) === s.binding;
    if (!isCurrent()) return 0;
    const prevOffset = s.offset;
    let slice;
    try {
      slice = await readFileTail(s.path, prevOffset == null ? 0 : prevOffset, maxBytes);
    } catch {
      s.questionSourceReadable = false;
      if(isCurrent()){clearToolCompletions(key,s);clearTerminalText(key,s);}
      return 0; // ENOENT / read error: fail safe — hook tier keeps serving, offset unchanged
    }
    if (!isCurrent()) return 0;
    const firstRead = prevOffset == null;
    const rotated = !firstRead && Number.isFinite(prevOffset) && slice.from < prevOffset;
    let records;
    let consumedBytes;
    let validRecords;
    let entries;
    let lastStepIndex;
    // Committed with the offset only: a failed parse leaves the applied steps unchanged.
    const stepCursor = firstRead || rotated ? createAgyStepCursor() : copyAgyStepCursor(s.stepCursor);
    try {
      ({ records, consumedBytes, validRecords } = parseAgyTranscriptRecords(slice.text));
      ({ entries, lastStepIndex } = agyTailEntriesFromRecords(records, { cursor: stepCursor }));
    } catch {
      s.questionSourceReadable = false;
      return 0;
    }
    // Bounded local and SSH reads can skip an unread prefix. That prefix may
    // contain a same-step USER/call rewrite, so the old cursor cannot prove a
    // question join until a full-read/reset re-establishes its source.
    const contiguous = firstRead || rotated || slice.from === prevOffset;
    s.questionSourceReadable = (firstRead || rotated || s.questionSourceReadable !== false) && validRecords && contiguous;
    s.offset = slice.from + consumedBytes;
    s.stepCursor = stepCursor;
    // Rotation/first read REPLACES the step cursor (a fresh conversation restarts at step 0 — a
    // max() would filter the new file's records forever); steady state only ratchets up.
    s.lastStepIndex = firstRead || rotated ? lastStepIndex : Math.max(s.lastStepIndex, lastStepIndex);
    let toApply = entries;
    let segment = null;
    if (firstRead) {
      try {
        const re = ring.ensure(key);
        // The floor protects CONTENT the hook replay reconstructed for the in-progress turn from
        // stale prior-turn tail rows. A meta-only (or empty) ring reconstructed nothing — let the
        // tail rebuild the whole current turn (prompt-cascade lands on the latest one).
        const hasContent = re.events.some((e) => e.kind !== 'meta');
        // A ring only the hook replay built: the latest USER_INPUT, not the replay's promptless
        // guesses, bounds the turn (hookReplaySegment). Earlier segments' entries are not applied.
        segment = hasContent ? hookReplaySegment(re, entries) : null;
        if (segment) toApply = segment.entries;
        else if (hasContent && re.t0_abs_ms) {
          const floor = re.t0_abs_ms - FIRST_READ_FLOOR_GRACE_MS;
          toApply = entries.filter((en) => !Number.isFinite(en.event.abs_ms) || en.event.abs_ms >= floor);
        }
      } catch {
        toApply = entries;
        segment = null;
      }
    }
    try {
      // Pending purposes first: a start that landed since the last pass is its own call's before the
      // nth-by-name fallback of a newer call can consider it.
      // Question replacement consumes the freshly read USER/call signatures,
      // never the cursor from a prior pump. A partial trailing native record
      // has not established a complete source boundary and withholds the join.
      const changed=applyPendingDetails(key,s)+replaceProvisionalStarts(key,s)+applyEntries(key,toApply,segment)
        +(s.questionSourceReadable && consumedBytes === Buffer.byteLength(slice.text) ? replaceProvisionalQuestions(key,s) : 0);
      return changed+await qualifyToolCompletions(key,s)+await qualifyAppSpawn(key,s)+await qualifyTerminalText(key,s);
    } catch {
      return 0;
    }
  }

  /**
   * Synchronous, non-blocking entry point the live-feed service calls per task after the hook
   * fill. Returns the scheduled tail promise (production ignores it; tests await it) or null when
   * skipped (disabled / no permitted source / no resolvable transcript / debounced / in flight).
   */
  function pump(taskId, wt, nowMs, task = null) {
    try {
      if (!enabled()) {
        clearToolCompletions(String(taskId||''),states.get(String(taskId||'')));
        clearTerminalText(String(taskId||''),states.get(String(taskId||'')));
        states.delete(String(taskId || ''));
        return null;
      }
      if (!isAgyWatch(wt) || wt.source === 'ssh') {
        clearToolCompletions(String(taskId||''),states.get(String(taskId||'')));
        clearTerminalText(String(taskId||''),states.get(String(taskId||'')));
        states.delete(String(taskId || ''));
        return null;
      }
      const host = '';
      const transcriptPath = agyTranscriptFullPath(wt, homeDir);
      if (!transcriptPath || !isAntigravityTranscriptPath(transcriptPath)) {
        clearToolCompletions(String(taskId||''),states.get(String(taskId||'')));
        clearTerminalText(String(taskId||''),states.get(String(taskId||'')));
        states.delete(String(taskId || ''));
        return null;
      }
      const binding = currentBinding(wt);
      const s = ensureState(taskId, transcriptPath, binding, host);
      s.watch = wt;
      s.task = task && typeof task === 'object' ? task : null;
      // The hook fill of this poll may have landed a provisional start's own hook start: replace it
      // before this poll's snapshot, so the call is never served twice (W54).
      try { replaceProvisionalStarts(String(taskId || ''), s); } catch { /* fail-safe */ }
      const t = Number.isFinite(nowMs) ? nowMs : now();
      if (t - s.lastReadAt < ttlMs) return null;
      s.lastReadAt = t;
      return s.tail(); // wrapNonOverlapping → null while a prior pass is in flight
    } catch {
      clearToolCompletions(String(taskId||''),states.get(String(taskId||'')));
        clearTerminalText(String(taskId||''),states.get(String(taskId||'')));
      states.delete(String(taskId || ''));
      return null; // never throw into the service's synchronous path
    }
  }

  return {
    pump,
    promoteNativeIdleTerminalText,
    enabled,
    drop: (taskId) => {const key=String(taskId||'');clearToolCompletions(key,states.get(key));clearTerminalText(key,states.get(key));return states.delete(key);},
    // test surface:
    _states: states,
    _tailOnce: tailOnce,
    _applyEntries: applyEntries,
  };
}

module.exports = {
  isAgyPermissionTapBody,
  AGY_TERMINAL_TEXT_SOURCE,
  agyNativeTerminalText,
  agyRetainedTerminalTextFromRecords,
  AGY_TAIL_TTL_MS,
  MAX_TAIL_READ_BYTES,
  AGY_TAIL_FLAG_ENV,
  parseAgyTranscriptRecords,
  agyTranscriptToolDetail,
  decodeAgyCompactToolArgs,
  parseAskQuestionContent,
  recordToEntries,
  agyTailEntriesFromRecords,
  createAgyStepCursor,
  AGY_LATE_STEP_WINDOW,
  deriveAgyTailEvents,
  agyTranscriptFullPath,
  createAgyTailReader,
  createAgyTranscriptTailAdapter,
  agyTailEnvFlagEnabled,
  agyHistoryCallsFromEntries,
  rememberAgyHistoryCalls,
  agyHistoryNativeCalls,
  agyHookIsHistoryCall,
};
