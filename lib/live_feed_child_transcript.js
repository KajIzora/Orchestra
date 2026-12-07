'use strict';

/*
 * live_feed_child_transcript.js — SubagentFeedParity Lane 1 (Stage B) shared SERVING of the
 * `subagent_child_transcripts` channel ({ childId: [{t_ms, record}] }) + `subagent_child_meta`
 * ({ childId: meta }). This is the serving-side sibling of Lane 0's recorder channel and the
 * generalization of Stage A's codex worker-rollout serving: one adapter, pluggable per-platform
 * `extract(entries, meta) -> facts`, driving the PRODUCTION ring/observeSubagent (no fork).
 *
 * TWO JOIN MODES (the guard distinction the brief makes explicit):
 *   - 'enrich' (claude): the phantom/corroboration guard is the SINGLE authority. Only children the
 *     ring/roster already corroborate are served; the transcript ENRICHES them (notes, model, header,
 *     per-child done/stop-text) — it NEVER admits a new id. A transcript for an uncorroborated id is
 *     ignored (a phantom SubagentStop path must never paint a child).
 *   - 'admit' (cursor-ide / cursor-cli / agy / grok): hookless platforms have no ring entry to
 *     corroborate against, and no phantom-stop channel — the child's own on-disk transcript IS the
 *     authority. Each childId in the channel becomes a served child row.
 *
 * Absent-honest: a corroborated child with no transcript, or a platform with no channel, serves
 * exactly as before (the committed bank carries no child-transcript channel yet — Lane 4 recaptures).
 */

const { clampBlock, CAPS, rawEventMatchesWatch, normalizeQuestions, rawEventName, stripUserRequestXml } = require('./live_turn_normalizer');
const { isAgyStopDone, normalizeAgyHookBody } = require('./antigravity_hook_signals');
const { agyTranscriptToolDetail, parseAskQuestionContent } = require('./live_agy_tail_adapter');

const str = (v) => (typeof v === 'string' ? v.trim() : '');
const num = (v) => (Number.isFinite(v) ? v : (Number.isFinite(Number(v)) ? Number(v) : undefined));

/**
 * claude child extractor. Child transcript = standard claude jsonl:
 *   { type:'assistant', message:{ model, role, content:[{type:'text',text},{type:'tool_use',name}] } }
 *   { type:'turn_ended', status:'completed' }
 * Header facts come from the sibling meta.json ({ agentType, description, model, reasoning_effort,
 * spawnDepth }); description/generated_title are redacted in-bank → name falls back to agentType.
 */
function claudeBootstrapPrompt(bootstrap) {
  const text = clampBlock(bootstrap.text, CAPS.promptText);
  return text ? {
    abs_ms: bootstrap.abs_ms,
    text,
    prompt_origin: 'child',
    native_child_query: true,
    native_prompt_id: bootstrap.record.promptId,
    native_child_query_uuid: bootstrap.record.uuid,
  } : null;
}

function claudeChildFactsFromRecords(entries, meta, source, forkSource) {
  const notes = [];
  const prompts = [];
  const metadataEvents = [];
  const childSource = require('./claude_child_handback');
  if (source && meta?.toolUseId) source.parentToolUseId = meta.toolUseId;
  const completeEntries=forkSource?.entries || entries;
  const desktopSdk=forkSource?.desktopSdk===true||source&&childSource.desktopSdkPrefix(completeEntries[0]?.record,source);
  const local317=childSource.local317Metadata(completeEntries,source);
  if(local317===false){childSource.collect([],source,completeEntries);return null;}
  const md = meta && typeof meta === 'object' ? meta : {};
  const metadata = event => {
    Object.defineProperty(event,'nativeRound',{value:source?.claudeMetadataRound || ''});
    return event;
  };
  const forkPrompt = require('./claude_cli310_child_prompt').ownBootstrap(forkSource?.entries || entries, forkSource?.meta || md, source);
  let model = '';
  let effort = str(md.reasoning_effort);
  let ownsEffort = false;
  const ownModelMatches = native => !str(md.model) || str(md.model) === native
    || ['opus', 'sonnet', 'haiku'].some(family => str(md.model) === family && native.startsWith(`claude-${family}-`));
  let stopText = '';
  let done = false;
  for (const e of Array.isArray(entries) ? entries : []) {
    const record = e && typeof e === 'object' ? e.record : null;
    if (!record || typeof record !== 'object') continue;
    if(childSource.local317Diagnostic(record,local317))continue;
    const absMs = Number.isFinite(e.absMs) ? e.absMs : Date.parse(record.timestamp || '') || 0;
    if (source && childSource.ownRecord(record,source) && record.type==='user'
      && !(Array.isArray(record.message.content) && record.message.content.some(b=>b?.type==='tool_result'))
      && str(record.promptId) && record.promptId!==source.claudeMetadataRound) {
      source.claudeMetadataRound=record.promptId;delete source.claudeCwd;
    }
    const cwd = childSource.cwdFromRecord(record, source);
    if (cwd && source.claudeCwd !== cwd && !str(record.message?.model)) metadataEvents.push(metadata({ abs_ms: absMs, cwd }));
    if (cwd) source.claudeCwd = cwd;
    if (record.type === 'user' && record.isMeta !== true && record.isCompactSummary !== true) {
      const content = record.message?.content;
      const blocks = Array.isArray(content) ? content : typeof content === 'string' ? [{type:'text',text:content}] : [];
      if (forkPrompt && require('node:util').isDeepStrictEqual(forkPrompt.record,record)) {
        const prompt = claudeBootstrapPrompt({ ...forkPrompt, abs_ms: absMs });
        if (prompt) prompts.push(prompt);
      } else if (!blocks.some(block => block?.type === 'tool_result')) {
        const text = clampBlock(blocks.filter(block => block?.type === 'text').map(block => str(block.text)).filter(Boolean).join('\n'),CAPS.promptText);
        if (text) prompts.push({abs_ms:absMs,text,prompt_origin:'child',native_child_query:true});
      }
    } else if (record.type === 'assistant') {
      const m = record.message && typeof record.message === 'object' ? record.message : {};
      if (record.isApiErrorMessage === true || m.model === '<synthetic>') continue;
      if (str(m.model)) {
        model = str(m.model); // per-child model — INDEPENDENT of the parent
        const ownsLevel = Object.hasOwn(record, 'effort') || Object.hasOwn(record, 'perTurnEffort');
        const perTurn = record.perTurnEffort;
        const nativeLevel = perTurn == null || typeof perTurn === 'boolean' ? record.effort : perTurn;
        // Native perTurnEffort defaults to null (no override); record.effort is the sent level.
        // An explicit record.effort:null still clears, never borrowing an earlier/parent level.
        // A sibling knob is valid only for its own model; legacy metadata may omit model.
        if (ownsLevel || !ownModelMatches(model)) ownsEffort = true;
        effort = ownsLevel ? str(nativeLevel) : (!ownsEffort && ownModelMatches(model) ? str(md.reasoning_effort) : '');
        metadataEvents.push(metadata({ abs_ms: absMs, model, ...(cwd ? {cwd} : {}), ...(effort ? { effort } : { effort_cleared: true }) }));
      }
      const content = Array.isArray(m.content)
        ? m.content
        : (str(m.content) ? [{ type: 'text', text: m.content }] : []);
      for (const b of content) {
        if (!b || b.type !== 'text' || !str(b.text)) continue;
        const text = clampBlock(b.text, CAPS.noteText);
        if (!text) continue;
        notes.push(absMs ? { abs_ms: absMs, text } : { text });
        stopText = clampBlock(b.text, CAPS.stopText); // the LAST assistant text = the child's stop-text
      }
    } else if (record.type === 'turn_ended') {
      const s = str(record.status);
      if (s === 'completed' || s === '') done = true;
    }
  }
  const name = str(md.description) || str(md.subagent_type) || str(md.agentType) || '';
  const type = str(md.agentType) || str(md.subagent_type) || '';
  if (!model) model = str(md.model);
  // An ordinary317 bootstrap is an own USER, not the inherited310 fork.
  // Its full validated graph can carry a typed handback for content enrichment.
  // The scoped Desktop SDK publishes its fields through the complete-prefix
  // reader. The generic timeline must not re-expose a refused record.
  return { notes, prompts, name, type, model:desktopSdk?'':model, effort:desktopSdk?'':effort,
    ownsEffort, metadataEvents:desktopSdk?[]:metadataEvents, stopText, done,
    handbacks: forkPrompt && (forkSource?.meta || md).isFork === true ? [] : childSource.collect(entries, source, completeEntries) };
}

/**
 * agy (Antigravity) child extractor. The child brain transcript is agy records:
 *   { step_index, source, type:'PLANNER_RESPONSE'|'RUN_COMMAND'|'USER_INPUT', status, content,
 *     thinking, tool_calls:[{name, status, args}] }
 * Narration = PLANNER_RESPONSE `content`; child tools = native planner or legacy RUN_COMMAND
 * `tool_calls[].name` (start-only —
 * outcomes are not paired in this channel). Header facts (Role/Prompt) ride the agy HOOK Subagents[]
 * body, NOT this transcript, and child model is inherit-default (documented) — both are absent-honest
 * here (name → the ordinal "Subagent N", model omitted). `conversation_summaries.db` is FALSIFIED and
 * referenced NOWHERE. Step DONE is not conversation completion: even USER_INPUT and a planner
 * yielding to background work carry it. Whole-child completion comes from its native idle hook.
 */
function nativeChildCallHash(call) { const stable=v=>Array.isArray(v)?v.map(stable):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])])):v;return require('node:crypto').createHash('sha256').update(JSON.stringify(stable(call))).digest('hex'); }
function agyChildFactsFromRecords(entries, { parentCid = '' } = {}) {
  const notes = [];
  const prompts = [];
  const tools = [];
  let stopText = '';
  // Preserve explicit killed/drained cancellation separately. Step status can update that marker,
  // but successful whole-child completion requires the native idle hook below.
  const DONE_RE = /^(done|completed|complete|success|finished|failed|error)$/i;
  const CANCELLED_RE = /^(cancelled|canceled|aborted|killed|drained)$/i;
  let lastTerminal = ''; // 'done' | 'cancelled'
  for (const e of Array.isArray(entries) ? entries : []) {
    const record = e && typeof e === 'object' ? e.record : null;
    if (!record || typeof record !== 'object') continue;
    const absMs = Number.isFinite(e.absMs) ? e.absMs : 0;
    const type = str(record.type);
    if (type === 'USER_INPUT' && (record.source === 'USER_EXPLICIT' || !record.source)) {
      const text = clampBlock(stripUserRequestXml(record.content || ''),CAPS.promptText);
      if (text) prompts.push({abs_ms:absMs,text,prompt_origin:'child',native_child_query:true});
    }
    // The app 2.22 child has no USER_INPUT: its own query is the delegating parent's message that opens its turn, the
    // child's step 0 whose own header names exactly the watched parent (agyParentMessage, the W54 opening rule). Only
    // that step-0 opening is the child's prompt: a later parent message (a re-invocation) is never a new prompt, and a
    // message from any other sender (a sibling, another conversation, a task notification) never matches. Without the
    // parent's id (the banked replay adapter) nothing is read here.
    if (parentCid && type === 'SYSTEM_MESSAGE' && record.step_index === 0) {
      const delegated = agyParentMessageContent(record, parentCid);
      const text = delegated === null ? '' : clampBlock(stripUserRequestXml(delegated), CAPS.promptText);
      if (text) prompts.push({abs_ms:absMs,text,prompt_origin:'child',agy_child_prompt_source:'agy-native-parent-opening-message'});
    }
    if (type === 'PLANNER_RESPONSE') {
      const text = clampBlock(str(record.content), CAPS.noteText);
      if (text) {
        notes.push(absMs ? { abs_ms: absMs, text } : { text });
        stopText = clampBlock(str(record.content), CAPS.stopText);
      }
    }
    // Current native AGY emits the call on a MODEL planner step and its result on a
    // separate GENERIC step. Preserve the older command shape, but do not treat
    // user text or a generic result as a new tool call or whole-child completion.
    if (type === 'RUN_COMMAND' || (type === 'PLANNER_RESPONSE' && record.source === 'MODEL')) {
      for (const c of Array.isArray(record.tool_calls) ? record.tool_calls : []) {
        const nm = str(c && c.name);
        if (nm) tools.push({ abs_ms: absMs, name: nm, detail: agyTranscriptToolDetail(c) });
      }
    }
    const status = str(record.status);
    if (CANCELLED_RE.test(status)) lastTerminal = 'cancelled';
    else if (DONE_RE.test(status)) lastTerminal = 'done';
  }
  // This transcript has no model field. Own native hook metadata is projected separately;
  // a parent default is never a child statement.
  return {
    notes, prompts, tools, name: '', type: '', model: '', effort: '', stopText,
    done: false, cancelled: lastTerminal === 'cancelled',
  };
}

// Native indices join the hook invocation to the child's own USER segment. The
// receipt clock orders the hook stream; it is never a native model statement time.
// The query of a child with no USER_INPUT (app 2.22): its parent's step-0 opening message (agyParentMessage), kind
// 'parent-message', its clock the message header's own sending time. A later parent message makes that query
// ambiguous (the W54 rule: a second parent message is not a new turn), so no model is stated for it.
function agyChildQueryFingerprint(record) {
  return require('node:crypto').createHash('sha256').update(JSON.stringify([record.step_index,record.type,record.source || '',
    record.created_at || '',record.content || ''])).digest('hex');
}
function rememberAgyChildNativeModelSource(entries, state = {}, { parentCid = '' } = {}) {
  const hash = value => require('node:crypto').createHash('sha256').update(value).digest('hex');
  for (const entry of Array.isArray(entries) ? entries : []) {
    const record = entry?.record, step = record?.step_index;
    if (!record || !Number.isSafeInteger(step) || step < 0) continue;
    if (record.type === 'USER_INPUT' && (record.source === 'USER_EXPLICIT' || !record.source)) {
      const fingerprint = hash(JSON.stringify([step,record.type,record.source || '',record.created_at || '',record.content || '']));
      if (state.queryStep != null && step < state.queryStep && state.queryKind !== 'parent-message') continue;
      if (state.queryHash !== fingerprint) {
        state.queryStep = step; state.queryHash = fingerprint; state.maxStep = step;
      }
      delete state.queryKind; delete state.querySentAt;
    } else if (parentCid && record.type === 'SYSTEM_MESSAGE') {
      const message = agyParentMessage(record, parentCid);
      if (message && step === 0 && state.queryHash == null && !state.queryAmbiguous) {
        state.queryStep = 0; state.queryHash = agyChildQueryFingerprint(record); state.maxStep = Math.max(state.maxStep ?? 0, 0);
        state.queryKind = 'parent-message'; state.querySentAt = message.sentAt;
      } else if (message && step > 0 && state.queryKind === 'parent-message') {
        state.queryAmbiguous = true; delete state.queryHash; delete state.queryStep; delete state.queryKind; delete state.querySentAt;
      }
    }
    if (Number.isSafeInteger(state.queryStep) && step >= state.queryStep) state.maxStep = Math.max(state.maxStep,step);
  }
  return state;
}

function agyChildNativeModelFromHookRows(rows, snapshot, tracking, source = {}) {
  const at = agyChildSnapshotAt(snapshot, tracking);
  if (!Number.isFinite(at) || !Number.isSafeInteger(source.queryStep) || !Number.isSafeInteger(source.maxStep)
    || !/^[a-f0-9]{64}$/.test(source.queryHash || '') || snapshot.source_available === false
    || snapshot.native_source_state === 'unavailable') return null;
  const cid = str(tracking.session_id), transcript = str(tracking.transcript_path),host = tracking.source === 'ssh' ? str(tracking.host) : '';
  if (!host && (tracking.host || tracking.remote_host || snapshot.host || snapshot.remote_host)) return null;
  if (host && [tracking.host,tracking.remote_host,snapshot.host,snapshot.remote_host].filter(v=>v!=null&&v!=='').some(v=>v!==host)) return null;
  let newerOwnReceipt=false;
  const own = (Array.isArray(rows) ? rows : []).slice(-5000).map((row,index) => {
    const body = row?.body,meta = body && normalizeAgyHookBody(body),ms = row?.t_ms;
    if (!meta || !Number.isFinite(ms) || ms <= 0 || meta.conversationId !== cid || meta.transcriptPath !== transcript
      || !rawEventMatchesWatch('gemini',body,tracking) || body.source_kind === 'scan' || body.event_source_kind === 'scan') return null;
    const aliases = [body,meta.agy_payload].filter((v,i,a)=>v&&a.indexOf(v)===i);
    if (aliases.some(v=>['conversationId','conversation_id','session_id','sessionId'].some(k=>Object.hasOwn(v,k)&&v[k]!==cid)
      || ['transcriptPath','transcript_path'].some(k=>Object.hasOwn(v,k)&&v[k]!==transcript)
      || ['host','remote_host'].some(k=>Object.hasOwn(v,k)&&str(v[k])!==host)
      || Object.hasOwn(v,'source') && v.source !== (host ? 'ssh' : 'local'))) return null;
    if(ms>at){newerOwnReceipt=true;return null;}
    const invocation = aliases.filter(v=>Object.hasOwn(v,'invocationNum')).map(v=>v.invocationNum);
    if(invocation.some(v=>!Number.isSafeInteger(v)||v<0||v!==invocation[0]))return null;
    return {body,meta,ms,index,name:rawEventName(body),aliases,invocation:invocation[0]};
  }).filter(Boolean).sort((a,b)=>a.ms-b.ms||a.index-b.index);
  if(newerOwnReceipt)return null;
  const pre = own.findLast(row=>row.name==='PreInvocation');
  const cursor = pre?.meta.agy_initial_num_steps;
  // initialNumSteps is a COUNT at invocation start, not the USER step index. The parent's opening message is written
  // INTO the child's first invocation (initialNumSteps 0, live app-picker-si-B03), so that query admits its own cursor.
  if (!Number.isSafeInteger(cursor) || (source.queryKind === 'parent-message' ? cursor < source.queryStep : cursor <= source.queryStep)
    || cursor > source.maxStep+1
    || snapshot.agy_initial_num_steps !== cursor
    || snapshot.agy_invocation_num!=null && snapshot.agy_invocation_num!==pre.invocation
    || Number.isFinite(source.minimumPreReceipt) && pre.ms <= source.minimumPreReceipt) return null;
  const eligible = own.filter(row=>row.ms>=pre.ms && (()=>{
    if (row.name==='PreInvocation'||row.name==='PostInvocation') return row.meta.agy_initial_num_steps===cursor
      && row.invocation===pre.invocation;
    if (row.name==='PreToolUse'||row.name==='PostToolUse') {
      const steps = row.aliases.flatMap(v=>[v.stepIdx,v.toolCall?.stepIdx]).filter(v=>v!==undefined);
      return steps.length>0 && steps.every(v=>Number.isSafeInteger(v)&&v===steps[0]) && steps[0]>=cursor && steps[0]<=source.maxStep+1;
    }
    return row.name==='Stop';
  })());
  const last = eligible.at(-1); if (!last) return null;
  const models = last.aliases.filter(v=>Object.hasOwn(v,'modelName')).map(v=>v.modelName);
  const model = models[0];
  if (!models.length || models.some(v=>v!==model) || typeof model!=='string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/.test(model)
    || last.aliases.some(v=>Object.hasOwn(v,'model')&&v.model!==model)) return null;
  const effort = require('./live_feed_stats/agy').effortFromAgyModel(model);
  return {model,...(effort?{effort}:{effort_cleared:true}),model_source:'agy-native-child-hook',
    model_observed_at:new Date(last.ms).toISOString(),metadata_time_basis:'hook-receipt',
    hook_receipt_ms:last.ms,invocation_receipt_ms:pre.ms,hook_name:last.name,native_invocation_cursor:cursor,
    native_query_step:source.queryStep,native_query_sha256:source.queryHash,
    ...(source.queryKind === 'parent-message' ? {native_query_kind:'parent-message'} : {})};
}

// Shared live/replay completion boundary. The caller obtains a native hook-store snapshot for the
// already admitted child; a parent's idle hint, foreign host, or contradictory path cannot close it.
function agyChildSnapshotAt(snapshot, tracking) {
  if (!snapshot || !tracking || snapshot.event_source_kind === 'scan' || snapshot.source_kind === 'scan'
    || str(snapshot.session_id) !== str(tracking.session_id)
    || !str(tracking.session_id)) return null;
  if (str(tracking.transcript_path) && str(snapshot.transcript_path) !== str(tracking.transcript_path)) return null;
  if (!rawEventMatchesWatch('gemini', snapshot, tracking)) return null;
  const at = Date.parse(snapshot.updated_at || '');
  const linkedAt = Date.parse(tracking.linked_at || '') || 0;
  return Number.isFinite(at) && at >= linkedAt ? at : null;
}

function agyChildCompletionAt(snapshot, tracking) {
  const at = agyChildSnapshotAt(snapshot, tracking);
  if (!Number.isFinite(at) || snapshot.event_name !== 'Stop'
    || snapshot.generating !== false || snapshot.completion_hint !== true
    || !isAgyStopDone({ fullyIdle: snapshot.agy_fully_idle, terminationReason: snapshot.agy_termination_reason })) return null;
  return at;
}

// A missing snapshot is unknown, not a cleared gate. Return working only with an explicit
// same-child resolution or fresh-generation clock; callers reject observations older than a gate.
function agyChildActivityState(snapshot, tracking) {
  const at = agyChildSnapshotAt(snapshot, tracking);
  if (!Number.isFinite(at)) return null;
  if (snapshot.permission_pending === true || snapshot.question_pending === true) return { state: 'blocked', stateMs: at };
  if (snapshot.generating !== true) return null;
  const activeAt = Math.max(...['permission_resolved_at', 'question_resolved_at', 'agy_last_fresh_generation_at']
    .map(key => Date.parse(snapshot[key] || '') || 0));
  const linkedAt = Date.parse(tracking.linked_at || '') || 0;
  return activeAt > 0 && activeAt >= linkedAt && activeAt <= at ? { state: 'working', stateMs: activeAt } : null;
}

// The hook store retains the receipt for a child's specific permission close. A fresh-generation
// clock or the parent's re-arm is insufficient to release a child still waiting for approval.
function agyChildPermissionClosedAt(snapshot, tracking, opened, nowMs) {
  const observedAt = agyChildSnapshotAt(snapshot, tracking);
  if (!Number.isFinite(observedAt) || observedAt > nowMs || snapshot.provider !== 'gemini'
    || snapshot.host || snapshot.remote_host || snapshot.cancel_hint === true || snapshot.generating !== true
    || snapshot.permission_pending !== false || snapshot.question_pending !== false
    || opened.episode && snapshot.agy_permission_episode_id !== opened.episode) return null;
  const closedAt = Date.parse(snapshot.permission_resolved_at || '');
  return closedAt > opened.at && closedAt <= observedAt ? closedAt : null;
}


/* ------------------------------------------------------ agy child permission gates (serving)
 *
 * A delegated agy sub-agent's permission gate is NOT in its brain transcript (transcript_full.jsonl
 * shows a run_command/write_to_file only as a DONE step — there is no "awaiting-permission" record).
 * The gate is a SEPARATE signal the recorder ALREADY parses and stores in the recording:
 *   - agy-cli:  parseCliPermissionSignals over the language-server / cli-*.log subagent_manager.go
 *               lines ("added to queue: <convId> step N" / "sending approval for … (<convId>) step N")
 *               → { kind:'permission_requested'|'permission_granted', conversationId, step_index,
 *                   subagent:true, approved? }, banked as extra_signals[].body.body.source_signal.
 *   - agy-app:  readLocalAgyDbPermissionSignals over the CHILD conversation DB → the same source_signal
 *               shape (+ tool_type/detail), banked the same way (kind:'db').
 * This module CONSUMES that already-parsed output (no re-parse, no parser fork) and turns the
 * child-scoped signals into gate LiveTurnEvents stamped agent_id = the child conversationId, so the
 * child's own lane flips to `blocked` (gate_open) and clears (gate_answered) via the SAME
 * agentStateFromEvents machinery every other lane uses.
 *
 * RULE ZERO — three brief premises were falsified and corrected here (see the SubagentFeedParity
 * ledger continuation report): (1) `parseAppLanguageServerPermissionSignals` does not exist anywhere
 * in the repo (the real subagent-gate parser is parseCliPermissionSignals, cli-log only; the app side
 * is DB-derived); (2) agy recordings carry NO `main_logs` channel — `main_logs` is claude/cowork-only;
 * (3) the signals are therefore NOT read from `rec.main_logs` but from the recorder's parsed
 * `extra_signals[].body.body.source_signal`. The goal (child-attributed gates) is unchanged and
 * derivable from those banked bytes.
 */

/**
 * Pull the child-scoped agy permission signals out of a recording's `extra_signals`. Returns the
 * recorder's OWN parsed `source_signal` objects (kind permission_requested/granted) paired with the
 * entry's `t_ms`. Tolerates both the `body.body.source_signal` (banked) and `body.source_signal`
 * (streamed) nestings. Never throws.
 * @returns {Array<{t_ms:number, signal:object}>}
 */
function agyGateSignalsFromExtraSignals(extraSignals) {
  const out = [];
  for (const e of Array.isArray(extraSignals) ? extraSignals : []) {
    if (!e || typeof e !== 'object') continue;
    const b1 = e.body && typeof e.body === 'object' ? e.body : null;
    const inner = b1 && b1.body && typeof b1.body === 'object' ? b1.body : b1;
    const sig = inner && typeof inner === 'object' ? inner.source_signal : null;
    if (!sig || typeof sig !== 'object') continue;
    const kind = str(sig.kind);
    if (kind !== 'permission_requested' && kind !== 'permission_granted') continue;
    if (!str(sig.conversationId)) continue;
    out.push({ t_ms: Number.isFinite(e.t_ms) ? e.t_ms : (Number(e.t_ms) || 0), signal: sig });
  }
  return out;
}


// W71 (live app-picker-si-B05): a child's answer row states its own completion only as "Completed At", an RFC3339 time
// in whole seconds (truncated, with the local offset; its created_at is the time the question was ASKED). The language
// server stamps that completion just AFTER the answer's PostToolUse hook runs: B05's Post hook stamped 09:51:38.986 and
// its row says 02:51:39-07:00 (09:51:39), so "completed no later than the Post" refused the gate's own answer at every
// poll. An answer belongs to its gate when its completion second contains or follows the gate's opening and is the
// Post's own second or the next one. Ownership stays with the caller: the gate's own question step, the child's own
// transcript, the A<n>: answer form.
const AGY_CHILD_ANSWER_COMPLETION_SLACK_MS = 1000;
const AGY_CHILD_ANSWER_ROW_HOLD_POLLS = 3; // W78: passes a seen Post waits for its own answer row
function agyNativeTimeRange(text) {
  const m = typeof text === 'string'
    && /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/.exec(text.trim());
  const ms = m ? Date.parse(text.trim()) : NaN;
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return { min: ms, max: ms + (m[7] ? 0 : 999) };
}
function agyChildAnswerWithin(answer, openMs, postMs) {
  const min = answer?.completedMs, max = Number.isFinite(answer?.completedMaxMs) ? answer.completedMaxMs : min;
  return Number.isFinite(min) && Number.isFinite(openMs) && Number.isFinite(postMs)
    && max >= openMs && min <= postMs + AGY_CHILD_ANSWER_COMPLETION_SLACK_MS;
}

// Raw hooks own the gate episode; transcript invocation alone never opens a child gate.
// Native times (the child's query, its parent's query, an answer's completion second) are compared with each hook's
// `native` time: its receipt. Receipts also order hooks and time the wait.
function agyChildQuestionEventsFromHookRows(rows, snapshot, tracking, state = {}, { flush = false } = {}) {
  const at = agyChildSnapshotAt(snapshot, tracking);
  if (!Number.isFinite(at)) return [];
  const cid = str(tracking?.session_id), transcript = str(tracking?.transcript_path);
  const ownHooks = (Array.isArray(rows) ? rows : []).slice(-5000).map(row => {
    const body = row?.body, meta = body && normalizeAgyHookBody(body), ms = Number(row?.t_ms);
    if (!body || !meta || !Number.isFinite(ms) || ms <= 0 || ms > at
      || meta.conversationId !== cid || meta.transcriptPath !== transcript
      || !rawEventMatchesWatch('gemini', body, tracking)) return null;
    // A matching path must never rescue contradictory native identity aliases.
    const aliases = [body, meta.agy_payload].filter(Boolean);
    const host = tracking.source === 'ssh' ? str(tracking.host) : '';
    if (aliases.some(b => ['conversationId','conversation_id','session_id','sessionId'].some(k => Object.hasOwn(b,k) && b[k] !== cid)
      || ['transcriptPath','transcript_path'].some(k => Object.hasOwn(b,k) && str(b[k]) !== transcript)
      || ['remote_host','host'].some(k => Object.hasOwn(b,k) && str(b[k]) !== host))) return null;
    const stepAliases = aliases.flatMap(b => [Object.hasOwn(b,'stepIdx') ? b.stepIdx : undefined,
      b.toolCall && Object.hasOwn(b.toolCall,'stepIdx') ? b.toolCall.stepIdx : undefined]).filter(step => step !== undefined);
    // W78 (R50-1): every hook of this child (Stop and invocation hooks carry no step) ends a held answer; only hooks with
    // one consistent native step take part in the gate episode itself.
    const stepped = !!stepAliases.length && !stepAliases.some(step => !Number.isSafeInteger(step) || step < 0 || step !== stepAliases[0]);
    return { body, meta, ms, native: ms, name: rawEventName(body), stepped };
  }).filter(Boolean);
  // The snapshot cannot predate the parent's query (by its receipt).
  if (Number.isFinite(state.parentQueryMs) && at < state.parentQueryMs) return [];
  const own = ownHooks.filter(r => r.stepped).sort((a,b) => a.ms-b.ms).slice(-256);
  const events = [], closed = state.closed || (state.closed = new Map());
  const questionPres = own.filter(r => r.name === 'PreToolUse' && r.meta.agy_tool_call?.name === 'ask_question'
    && Number.isSafeInteger(r.meta.agy_tool_step_idx) && r.meta.agy_tool_step_idx >= 0);
  const candidate = questionPres.at(-1);
  const matchingPost = candidate && own.find(r => r.ms >= candidate.ms && r.name === 'PostToolUse'
    && r.meta.agy_tool_call?.name === 'ask_question' && r.meta.agy_tool_step_idx === candidate.meta.agy_tool_step_idx);
  const key = candidate ? JSON.stringify([cid,transcript,candidate.meta.agy_tool_step_idx,candidate.ms]) : '';
  if (matchingPost) closed.set(key,matchingPost.ms);
  const openPost = state.open && own.find(r => r.ms >= state.open.ms && r.name === 'PostToolUse'
    && r.meta.agy_tool_call?.name === 'ask_question' && r.meta.agy_tool_step_idx === state.open.step);
  // W78 (reviews R41, R44): the answer row (the gate's own question step, "A<n>: <label>") is written about 15-90 ms
  // after the Post hook runs, and the Post is received about 70-80 ms after its stamp, so a poll can see the Post
  // before the row. gate_answered is served once and complete: an event already served is never re-sent to an
  // incremental client (the live feed's `since`), so a label patched in later would stay invisible. While no row of
  // the gate's own step has been read and the Post is still the child's latest own hook, the answer waits (the gate
  // stays served open) for at most AGY_CHILD_ANSWER_ROW_HOLD_POLLS parser passes; any later hook of this child, with
  // or without a native step (its next tool, invocation or Stop: the native row was written before it), answers at
  // once (R50-1). The passes are the tail's polls: with no client polling there is no wall-clock bound, and the lane
  // stays served blocked meanwhile. `flush` (the lane has ended, live_feed_child_tail.js) answers a held gate at once
  // and opens none. The label is this child's, its gate's own step, and exactly one
  // distinct row in the W71 window; a row outside it, two different rows or a row that never lands serve the answer
  // without a label, as before.
  if (state.open && openPost) {
    const atStep = (state.answers || []).filter(a => a.step === state.open.step);
    const held = state.open.answerHeld || 0;
    const laterOwnHook = ownHooks.some(r => r.ms > openPost.ms);
    if (!flush && !atStep.length && held < AGY_CHILD_ANSWER_ROW_HOLD_POLLS && !laterOwnHook) {
      state.open.answerHeld = held + 1;
    } else {
      closed.set(state.open.key,openPost.ms);
      const event = { abs_ms: openPost.ms, kind:'gate_answered', gate_kind:'question',
        agent_id:cid, waited_ms:Math.max(0,openPost.ms-state.open.ms) };
      const openPre = own.find(r => r.ms === state.open.ms && r.name === 'PreToolUse' && r.meta.agy_tool_step_idx === state.open.step);
      const openNative = Number.isFinite(state.open.nativeMs) ? state.open.nativeMs : openPre ? openPre.native : state.open.ms;
      const matches = new Map(atStep.filter(a => agyChildAnswerWithin(a, openNative, openPost.native))
        .map(a => [JSON.stringify([a.completedMs, a.completedMaxMs ?? a.completedMs, a.answers]), a]));
      const answer = matches.size === 1 ? [...matches.values()][0] : null;
      if (answer?.answers?.length) event.answers = answer.answers;
      events.push(event); state.open = null;
    }
  }
  if (flush) return events;
  // Positive current pending + exact native in-flight step are required. Settled history,
  // unanswered invocations and a missing snapshot are never new question episodes.
  if (candidate && !state.open && !closed.has(key) && snapshot.question_pending === true
    && snapshot.agy_inflight_tool_step === candidate.meta.agy_tool_step_idx
    && Number.isFinite(state.queryMs) && candidate.native >= state.queryMs
    && (!Number.isFinite(state.parentQueryMs) || candidate.native >= state.parentQueryMs)
    && !own.some(r => r.ms > candidate.ms && r.name === 'PreToolUse')
    && !own.some(r => r.ms > candidate.ms && (r.name === 'UserPromptSubmit'
      || r.name === 'PreInvocation' && str(r.body.prompt)))) {
    const questions = normalizeQuestions(candidate.meta.agy_tool_call.args?.questions);
    if (questions) {
      events.push({abs_ms:candidate.ms,kind:'gate_open',gate_kind:'question',agent_id:cid,questions});
      state.open = {key,ms:candidate.ms,step:candidate.meta.agy_tool_step_idx,
        ...(candidate.native !== candidate.ms ? {nativeMs:candidate.native} : {})};
    }
  }
  while (closed.size > 64) closed.delete(closed.keys().next().value);
  return events;
}

// W54 (live app-picker-si-B01, Antigravity app 2.22.0): a sub-agent's turn can open with no USER_INPUT. The
// delegating parent's own message is the child's first native step, a SYSTEM/DONE SYSTEM_MESSAGE in the provider's
// wrapper ("<preamble>\n<SYSTEM_MESSAGE>\n[Message] timestamp=<iso> sender=<parent cid> priority=<p>
// content=<delegated prompt>\n</SYSTEM_MESSAGE>"). The same opening rule as the K-CHILD witness kit
// (lib/signal_session/agy_app_native_checkpoints.js parentOpenedChildTurn and, R27-3, systemMessageSender; re-declared
// here, production never imports the kit): only the FIRST "[Message]" line of the content is read, in its fixed
// "timestamp=<t> sender=<s> priority=" order, and its whole sender token must equal the watched parent id exactly. A
// "sender=" later on that line (the message body) or on a later "[Message]" line (a quoted message) never counts; a
// "<cid>/task-<n>" task notification or another conversation never matches. Stricter than the kit, the content must
// also be the whole provider wrapper with that header opening its first message block, as lib/agy_app_auto_flow.js
// matches for sender=system; the delegated text is that header's content up to the wrapper's close.
const AGY_SYSTEM_MESSAGE_PREAMBLE = 'The following is a <SYSTEM_MESSAGE> not actually sent by the user.';
const AGY_SYSTEM_MESSAGE_OPEN = '\n<SYSTEM_MESSAGE>\n';
const AGY_MESSAGE_HEADER_LINE = /^\[Message\][^\n]*/m;
const AGY_MESSAGE_HEADER = /^\[Message\] timestamp=(\S+) sender=(\S+) priority=\S+ content=/;
const AGY_SYSTEM_MESSAGE_CLOSE = /\n<\/SYSTEM_MESSAGE>\s*$/;
const AGY_CONVERSATION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Pure: { content, sentAt } of one native message whose own header's sender is exactly `parentCid`, else null. */
function agyParentMessage(record, parentCid) {
  const parent = str(parentCid);
  if (!record || record.type !== 'SYSTEM_MESSAGE' || record.source !== 'SYSTEM' || record.status !== 'DONE'
    || typeof record.content !== 'string' || !AGY_CONVERSATION_ID.test(parent)) return null;
  const content = record.content;
  const header = AGY_MESSAGE_HEADER_LINE.exec(content);
  const opened = content.indexOf(AGY_SYSTEM_MESSAGE_OPEN);
  if (!content.startsWith(AGY_SYSTEM_MESSAGE_PREAMBLE) || !header || opened < 0
    || header.index !== opened + AGY_SYSTEM_MESSAGE_OPEN.length) return null;
  const m = AGY_MESSAGE_HEADER.exec(header[0]), close = AGY_SYSTEM_MESSAGE_CLOSE.exec(content);
  if (!m || m[2] !== parent || !close || close.index < header.index + m[0].length) return null;
  return { content: content.slice(header.index + m[0].length, close.index), sentAt: m[1] };
}
/** Pure: the delegated text of one native message whose own header's sender is exactly `parentCid`, else null. */
function agyParentMessageContent(record, parentCid) {
  return agyParentMessage(record, parentCid)?.content ?? null;
}

/**
 * Pure (W54): the turn a parent's message opened, for a complete child source with no USER_INPUT. The first row is a
 * message from the parent at step 0. By default it must be the only one (as the kit): anything else (none, several,
 * rows before it or a USER_INPUT anywhere) is null, never a guess. `allowLater` (the continuity of a gate that is
 * already open, R29) also accepts later parent messages at later native steps and returns their steps; the caller
 * decides which of them it can tolerate. Returns { opening, delegated, sentAt (its header's own timestamp), laterSteps }.
 */
function agyParentOpenedChildTurn(records, parentCid, { allowLater = false } = {}) {
  const rows = Array.isArray(records) ? records : [];
  if (rows.some(r => r?.type === 'USER_INPUT')) return null;
  const opens = rows.filter(r => agyParentMessageContent(r, parentCid) !== null);
  if (!opens.length || !allowLater && opens.length !== 1 || rows[0] !== opens[0] || opens[0].step_index !== 0
    || opens.slice(1).some(r => !Number.isSafeInteger(r.step_index) || r.step_index <= 0)) return null;
  const message = agyParentMessage(opens[0], parentCid);
  return { opening: opens[0], delegated: message.content, sentAt: message.sentAt, laterSteps: opens.slice(1).map(r => r.step_index) };
}

// The child question clock. A child's own USER_INPUT starts it (the older shape). With no USER_INPUT, the parent's
// message that opens the child turn starts it (W54): the first row, step 0, sender exactly `parentCid`. A later
// parent message is not a new turn: like the kit, several parent messages leave the turn unknown, so the clock is
// withdrawn and no new child gate opens from it; an open gate still closes only on its own exact PostToolUse.
function rememberAgyChildQuestionSource(entries, state = {}, { parentCid = '' } = {}) {
  for (const e of Array.isArray(entries) ? entries : []) {
    const r = e?.record, ms = Number(e?.absMs);
    if (!r || !Number.isFinite(ms) || ms <= 0) continue;
    const firstRow = !state.agyRowSeen;
    state.agyRowSeen = true;
    if (r.type === 'USER_INPUT' && (r.source === 'USER_EXPLICIT' || !r.source)
      && str(stripUserRequestXml(r.content || ''))) {
      if (!Number.isFinite(state.queryMs) || ms > state.queryMs || state.agyParentOpening) {
        if (state.open) {
          const closed = state.closed || (state.closed = new Map());
          closed.set(state.open.key,ms);
          state.open = null;
          while (closed.size > 64) closed.delete(closed.keys().next().value);
        }
        state.queryMs = ms; state.answers = [];
        delete state.agyParentOpening;
      }
    }
    if (agyParentMessageContent(r, parentCid) !== null) {
      const opening = state.agyParentOpening;
      if (firstRow && r.step_index === 0 && !Number.isFinite(state.queryMs)) {
        state.agyParentOpening = { ms, step: 0 };
        state.queryMs = ms; state.answers = [];
      } else if (opening && !opening.ambiguous && r.step_index !== opening.step) {
        opening.ambiguous = true;
        delete state.queryMs;
      }
    }
    if (!['GENERIC','ASK_QUESTION'].includes(r.type) || r.source !== 'MODEL'
      || !Number.isSafeInteger(r.step_index) || typeof r.content !== 'string') continue;
    const completed = /^Completed At:\s*(.+)$/m.exec(r.content);
    const completedMs = completed ? Date.parse(completed[1].trim()) : NaN;
    // The native whole-second form is a range (W71); any other parseable form stays an exact instant.
    const completedRange = completed ? agyNativeTimeRange(completed[1]) : null;
    const parsed = parseAskQuestionContent(r.content);
    if (parsed.answers.length && Number.isFinite(completedMs)) {
      const list = state.answers || (state.answers = []);
      list.push({step:r.step_index,completedMs,completedMaxMs:completedRange ? completedRange.max : completedMs,answers:parsed.answers});
      if (list.length > 64) list.splice(0,list.length-64);
    }
  }
  return state;
}

/**
 * Pure: parsed agy permission signals → per-child gate LiveTurnEvents (stamped agent_id =
 * conversationId). A `permission_requested` → `gate_open {gate_kind:'permission', command?}` (command
 * = the tool detail/type when the app side carries it; absent-honest for the cli 'sub_agent' label).
 * A `permission_granted` → `gate_answered {waited_ms?}` (waited_ms = grant − matching request t_ms by
 * (conversationId, step_index)). Payload shape mirrors the parent-gate precedent (gate_kind is the
 * distinguisher; there is no `gateType` on ring events). Never throws.
 */
function agyChildGateEventsFromSignals(gateSignals) {
  const openAt = new Map(); // `${cid}\0${step}` → request t_ms (for waited_ms)
  const events = [];
  for (const g of Array.isArray(gateSignals) ? gateSignals : []) {
    const sig = g && g.signal;
    if (!sig || typeof sig !== 'object') continue;
    const cid = str(sig.conversationId);
    if (!cid) continue;
    const tMs = Number.isFinite(g.t_ms) ? g.t_ms : (Number(g.t_ms) || 0);
    const step = num(sig.step_index);
    const key = `${cid}\0${step == null ? '' : step}`;
    if (str(sig.kind) === 'permission_requested') {
      openAt.set(key, tMs);
      const ev = { abs_ms: tMs, kind: 'gate_open', gate_kind: 'permission', agent_id: cid };
      const detail = str(sig.detail) || str(sig.tool_type);
      if (detail) ev.command = clampBlock(detail, CAPS.command);
      events.push(ev);
    } else if (str(sig.kind) === 'permission_granted') {
      const openMs = openAt.has(key) ? openAt.get(key) : null;
      const ev = { abs_ms: tMs, kind: 'gate_answered', agent_id: cid };
      if (Number.isFinite(openMs) && tMs >= openMs) ev.waited_ms = tMs - openMs;
      events.push(ev);
    }
  }
  return events;
}

/**
 * A recording-shaped tailAdapter that serves agy child permission gates from `extra_signals`. ENRICH
 * mode (the guard is the single authority): a gate is appended ONLY for a child the ring already
 * corroborates (admitted by the transcript adapter that runs before this one) — a gate NEVER admits a
 * new child. So on a bank with no child-transcript channel (the committed agy sub-agent-permission
 * slots today) this is INERT and the sweep stays byte-identical; on an aligned recording (child
 * transcript admitted under the SAME conversationId the gate carries) the child lane shows the gate.
 * Runs once per task inside buildTaskFeed's tailAdapters loop, AFTER the transcript admit adapter.
 */
function createAgyChildGateReplayAdapter({ extraSignals, ring, hookEvents } = {}) {
  // An AGY CLI 1.5.14 queued child step (awaits_own_tool) is a permission only when the child's own PreToolUse at that
  // step names a tool other than ask_question (lib/agy_cli_approval_queue.js); with no such hook it serves no gate.
  const kindOf = require('./agy_cli_approval_queue').agyQueuedStepKindsFromHookRows(hookEvents);
  const gateSignals = agyGateSignalsFromExtraSignals(extraSignals)
    .filter(({ signal }) => signal.awaits_own_tool !== true || kindOf(signal.conversationId, signal.step_index) === 'tool');
  const injected = new Set();
  return {
    pump(taskId) {
      if (!ring || injected.has(taskId) || !gateSignals.length) return null;
      injected.add(taskId);
      const corroborated = new Set(ring.subagentSnapshot(taskId).map((a) => a.id));
      if (!corroborated.size) return 0; // guard-authoritative: no admitted child → serve no gate
      const events = agyChildGateEventsFromSignals(gateSignals).filter((ev) => corroborated.has(ev.agent_id));
      if (events.length) ring.append(taskId, events);
      return events.length;
    },
  };
}

/**
 * Apply one child's extracted facts to the ring, stamped with childId → the child's own lane. Shared
 * by every platform's serving. `mode` gates admission (see the module header). Idempotent w.r.t. the
 * terminal stop (never doubles a hook-emitted child stop).
 */
function applyChildFacts(ring, taskId, childId, facts, { mode } = {}) {
  if (!ring || !childId || !facts) return;
  const t0 = ring.snapshot(taskId, null).t0_abs_ms || 0;
  const find = () => ring.subagentSnapshot(taskId).find((a) => a.id === childId) || null;
  let obs = find();
  // ADMIT (hookless): create the child if the ring has never seen it.
  if (mode === 'admit' && !obs) {
    const ownPrompt = Array.isArray(facts.prompts) && facts.prompts.find(prompt => Number.isFinite(prompt.abs_ms) && prompt.abs_ms > 0);
    const firstMs = ownPrompt ? ownPrompt.abs_ms : facts.notes.length && Number.isFinite(facts.notes[0].abs_ms) ? facts.notes[0].abs_ms : (t0 || undefined);
    ring.observeSubagent(taskId, {
      id: childId, name: facts.name || '', type: facts.type || '',
      abs_ms: firstMs, state: facts.done ? 'done' : facts.state === 'blocked' ? 'blocked' : 'working',
    });
    obs = find() || {};
  }
  if (!obs) return; // ENRICH mode + uncorroborated id → guard authoritative, serve nothing
  // Header: name/type (preserve timing/state — pass the child's own last_ms).
  if (facts.name || facts.type) {
    ring.observeSubagent(taskId, {
      id: childId, name: facts.name || obs.name || '', type: facts.type || obs.type || '',
      abs_ms: Number.isFinite(obs.last_ms) ? obs.last_ms : undefined,
    });
  }
  if (Array.isArray(facts.prompts) && facts.prompts.length) {
    ring.append(taskId,facts.prompts.map(prompt => ({...prompt,kind:'prompt',agent_id:childId})));
  }
  // model/effort via a child meta event (lifecycleForEvents folds it).
  if (Array.isArray(facts.metadataEvents) && facts.metadataEvents.length) {
    ring.append(taskId, facts.metadataEvents.map(event => ({ ...event, kind: 'meta', agent_id: childId })));
  } else if (facts.model || facts.effort) {
    ring.append(taskId, [{
      abs_ms: Number.isFinite(obs.first_ms) ? obs.first_ms : (t0 || Date.now()),
      kind: 'meta', agent_id: childId,
      ...(facts.model ? { model: facts.model } : {}),
      ...(facts.effort ? { effort: facts.effort } : {}),
    }]);
  }
  // notes (child narration).
  if (facts.notes.length) {
    ring.append(taskId, facts.notes.map((n) => ({ abs_ms: n.abs_ms, kind: 'note', text: n.text, agent_id: childId })));
  }
  // tool starts (NAMES only). For hookless platforms (cursor/agy) the child's tools live in its
  // transcript; claude/codex tools come from hooks (their extractors emit no tools → no double).
  // No tool_end is emitted here — cursor children have no tool_result ever (hard (c)); agy child tool
  // outcomes are not paired in this channel. Honest: a start-only tool row (see subagentsForTask
  // tool_count = max(starts, ends)).
  if (Array.isArray(facts.tools) && facts.tools.length) {
    ring.append(taskId, facts.tools.map((t) => ({ abs_ms: t.abs_ms, kind: 'tool_start', name: t.name, detail: clampBlock(t.detail || '', CAPS.detail), agent_id: childId,
      ...(Number.isSafeInteger(t.agy_native_call_step)&&/^[a-f0-9]{64}$/.test(t.agy_native_call_sha256||'')?
        {agy_native_call_step:t.agy_native_call_step,agy_native_call_sha256:t.agy_native_call_sha256}:{}) })));
  }
  const terminalMs = Number.isFinite(facts.doneMs) ? facts.doneMs : (facts.notes.length && Number.isFinite(facts.notes[facts.notes.length - 1].abs_ms)
    ? facts.notes[facts.notes.length - 1].abs_ms
    : (Number.isFinite(obs.last_ms) ? obs.last_ms : t0)) || t0;
  if (Array.isArray(facts.handbacks) && obs.state === 'done') {
    const entry = ring.ensure(taskId);
    const lane = entry.events.filter(e => e.agent_id === childId);
    const stop = lane.findLast(e => e.kind === 'stop');
    if (stop && !stop.text) {
      const stopAt = entry.event_abs_ms.get(stop.seq);
      const active = lane.findLast(e => e.seq < stop.seq && ['prompt','tool_start','tool_end','gate_open','gate_answered'].includes(e.kind));
      const previous = active && lane.findLast(e => e.kind === 'stop' && e.seq < active.seq);
      const previousAt = previous ? entry.event_abs_ms.get(previous.seq) : -Infinity;
      const candidates = facts.handbacks.filter(p => p.callAt <= stopAt && p.callAt > previousAt
        && (!active || p.resultAt >= entry.event_abs_ms.get(active.seq)));
      const final = candidates.at(-1);
      if (final) ring.enrichChildStop(taskId, childId, clampBlock(final.text, CAPS.stopText),
        { ringEntry: entry, turnId: entry.turn_id, stopSeq: stop.seq });
    }
  }
  // CANCELLED (decision 7): a killed/drained child is terminal-but-NOT-done — observe the distinct
  // `cancelled` state and emit NO done stop row (a cancelled child never gets a green terminal). Takes
  // precedence over done. The state passes through agentStateFromEvents unchanged (no stop, no gate).
  if (facts.cancelled) {
    ring.observeSubagent(taskId, { id: childId, abs_ms: terminalMs, state: 'cancelled' });
  } else if (facts.done) {
    // per-child done + stop-text (the transcript's turn_ended / final message). Only when the child is
    // not ALREADY terminated by a hook-emitted stop — never double a stop.
    const hasStop = ring.snapshot(taskId, null).events.some((ev) => ev.agent_id === childId && ev.kind === 'stop');
    if (!hasStop) {
      ring.observeSubagent(taskId, { id: childId, abs_ms: terminalMs, state: 'done' });
      ring.append(taskId, [{ abs_ms: terminalMs, kind: 'stop', text: facts.stopText ? clampBlock(facts.stopText, CAPS.stopText) : '', agent_id: childId }]);
    }
  }
}

/**
 * A recording-shaped tailAdapter (the offline analog of the live per-child transcript tail) that
 * serves the `subagent_child_transcripts`/`_meta` channels through the production reducer. Runs inside
 * buildTaskFeed's tailAdapters loop (after fillRingFromHookLog), once per task.
 *
 * @param {object} opts
 * @param {object} opts.transcripts  { childId: [{t_ms, record}] }
 * @param {object} [opts.meta]       { childId: metaObject }
 * @param {Function} opts.extract    (entries:[{absMs,record}], meta) => facts
 * @param {object} opts.ring         the production live_turn_ring
 * @param {'enrich'|'admit'} [opts.mode='enrich']
 */
function createChildTranscriptReplayAdapter({ transcripts, meta, extract, ring, mode = 'enrich', availabilityHorizon, nativeClockOffset, legacyTerminalOnly = false, childStarts, parentSources } = {}) {
  const tx = transcripts && typeof transcripts === 'object' ? transcripts : null;
  const md = meta && typeof meta === 'object' ? meta : {};
  const injected = new Set();
  const frames = new Map();
  // Actual completed child observations outlive a parent generation, scoped to this exact binding.
  // They are exclusion fences only: they cannot admit a child or supply terminal content.
  const completedByBinding = new Map();
  const claude = mode === 'enrich' && extract === claudeChildFactsFromRecords
    && (typeof availabilityHorizon === 'function' || !legacyTerminalOnly);
  const timed = typeof availabilityHorizon === 'function';
  // Receipt clocks control when source exists; native clocks control event placement. This is an
  // internal replay context, never a serialized source/admission flag. Final historical callers may
  // omit the horizon, retaining their legacy terminal-only view and untimed sibling fallback.
  function pumpClaude(taskId, wt, task) {
    const horizon = timed ? availabilityHorizon() : Infinity;
    if (timed && !Number.isSafeInteger(horizon)) return null;
    const entry = ring.ensure(taskId), binding = JSON.stringify(wt || {});
    const historyKey=JSON.stringify([taskId,binding]);
    let completed=completedByBinding.get(historyKey);
    if(!completed){if(completedByBinding.size>=100)return null;completed=new Map();completedByBinding.set(historyKey,completed);}
    let frame = frames.get(taskId);
    if (!frame || frame.entry !== entry || frame.turn !== entry.turn_id || frame.binding !== binding
      || horizon < frame.horizon) {
      frame = { entry, turn: entry.turn_id, binding, horizon, children: new Map(),
        completedBefore:new Map(completed), lastChildren:new Map() };
      frames.set(taskId, frame);
      if (frames.size > 100) frames.delete(frames.keys().next().value);
    }
    frame.horizon = horizon;
    const rememberObservations=()=>{
      const observations=ring.subagentSnapshot(taskId);
      if(observations.length>256)completed.overflow=true;
      if(completed.overflow)return false;
      for(const child of observations){
        if(!frame.lastChildren.has(child.id)&&frame.lastChildren.size>=256){completed.overflow=true;return false;}
        const prior=frame.lastChildren.get(child.id);
        // A same-generation native resumed admission is also a new child episode. This keeps the
        // fence even when a historical/redacted parent preview does not create another root turn.
        if(child.state==='working'&&prior?.state==='done'&&child.last_ms>prior.last_ms)
          frame.completedBefore.set(child.id,Math.max(frame.completedBefore.get(child.id)??-Infinity,
            completed.get(child.id)??prior.last_ms));
        if(child.state==='done'&&Number.isFinite(child.last_ms)){
          if(!completed.has(child.id)&&completed.size>=256){completed.overflow=true;return false;}
          completed.set(child.id,Math.max(completed.get(child.id)??-Infinity,child.last_ms));
        }
        frame.lastChildren.set(child.id,{state:child.state,last_ms:child.last_ms});
      }
      return true;
    };
    // Evaluate Starts against the PRIOR completion before remembering a batched current Done.
    // Actual same-owner hook reveals can distinguish a new admission even when an old/redacted
    // parent preview folds to one root turn. These are negative old-content fences only.
    if(typeof childStarts==='function')for(const start of childStarts()){
      const done=completed.get(start?.childId);
      if(Number.isFinite(done)&&Number.isSafeInteger(start.at)&&start.at>done&&start.at<=horizon)
        frame.completedBefore.set(start.childId,Math.max(frame.completedBefore.get(start.childId)??-Infinity,done));
    }
    if(!rememberObservations())return null;
    const corroborated = new Set(ring.subagentSnapshot(taskId).map(a => a.id));
    if (entry.claude_roster?.ids) for (const id of entry.claude_roster.ids) corroborated.add(id);
    const anchor = Number.isFinite(nativeClockOffset) ? nativeClockOffset : Date.parse(wt?.linked_at || '');
    if(timed && wt?.linked_at && Date.parse(wt.linked_at)!==anchor)return null;
    for (const childId of Object.keys(tx).slice(0,256)) {
      if (!corroborated.has(childId)) continue; // an empty early pump consumes nothing
      const records = tx[childId];
      if (!Array.isArray(records) || !records.length || records.length > 10000) continue;
      let state = frame.children.get(childId);
      if (!state) { state = { cursor:0, prefix:'', context:{childId,
        parentSessionId:wt?.session_id || '',parentToolUseId:md[childId]?.toolUseId,host:wt?.source==='ssh' ? wt.host : '',
        nativeClockOffset:Number.isFinite(anchor) ? anchor : 0,watchTracking:wt,ringEntry:entry,ringTurn:entry.turn_id} }; frame.children.set(childId,state); }
      const consumed = JSON.stringify(records.slice(0,state.cursor));
      const digest = value => require('node:crypto').createHash('sha256').update(value).digest('hex');
      if (state.cursor > records.length || state.prefix && digest(consumed)!==state.prefix) {
        frame.children.delete(childId);continue; // replacement/rewind must independently parse next poll
      }
      let end = state.cursor;
      while (end < records.length && (!timed || Number.isSafeInteger(records[end]?.t_ms)
        && records[end].t_ms <= horizon)) end++;
      if (timed && (!Number.isFinite(anchor) || records.some((r,i)=>!Number.isSafeInteger(r?.t_ms)
        || i>0 && r.t_ms < records[i-1].t_ms))) { frame.children.delete(childId);continue; }
      const prefix = JSON.stringify(records.slice(0,end));
      if (timed && Buffer.byteLength(prefix)>2*1024*1024) { frame.children.delete(childId);continue; }
      const completeEntries=records.slice(0,end).map(x=>({record:x.record,...(timed?{receivedAt:anchor+x.t_ms}:{})}));
      const local317=timed?require('./claude_child_handback').local317Metadata(completeEntries,{...state.context,lastReadAt:anchor+horizon}):null;
      if(local317===false){frame.children.delete(childId);continue;}
      const desktopDiagnostics=timed?require('./claude_child_handback').desktopRequestDiagnostics(
        completeEntries,{...state.context,lastReadAt:anchor+horizon}):null;
      let invalidClock=false;
      const entries = records.slice(state.cursor,end).map(x=>{
        if((local317?.diagnostics.has(x.record)||desktopDiagnostics?.has(x.record))
          &&x.record.type==='api-request-blob')return{record:x.record};
        const native=Date.parse(x?.record?.timestamp || '');
        if (timed && (!Number.isFinite(native) || native>anchor+x.t_ms) && !(x===records[0]&&x.record?.type==='fork-context-ref')) invalidClock=true;
        return {absMs:timed ? native-anchor : Number(x?.t_ms)||0,record:x?.record};
      });
      if (invalidClock) { frame.children.delete(childId);continue; }
      state.cursor=end;state.prefix=digest(prefix);
      state.backgroundNativeInputs=timed&&!state.context.host?require('./claude_child_background_attachment').inputs(
        records.slice(0,end).map(x=>({record:x.record})),{...state.context,lastReadAt:anchor+horizon}):[];
      if(timed && task && !state.context.host) {
        const sourceEntries=records.slice(0,end).map(x=>({record:x.record,receivedAt:anchor+x.t_ms}));
        const sourceCurrent=()=>frames.get(taskId)===frame&&frame.children.get(childId)===state
          &&frame.entry===ring.ensure(taskId)&&frame.turn===frame.entry.turn_id&&JSON.stringify(wt||{})===binding
          &&digest(JSON.stringify(records.slice(0,end)))===state.prefix&&records.length>=end;
        let parentProof;
        if(sourceEntries[0]?.record?.type==='fork-context-ref'&&typeof parentSources==='function'){
          const p=parentSources(childId,horizon);if(p&&Number.isSafeInteger(p.t_ms)&&p.t_ms<=horizon){
            const signature=JSON.stringify(p);
            parentProof=require('./claude_child_fork_parent_source').replay({parentText:p.parent_text,metaText:p.meta_text,at:anchor+p.t_ms,task,watch:wt,childId,current:()=>sourceCurrent()&&JSON.stringify(parentSources(childId,horizon))===signature});
          }
        }
        const proof=require('./claude_child_native_metadata').acquire(sourceEntries,state.context,{ring,task,watch:wt,taskId,childId,acquiredAt:anchor+horizon,clockOffset:anchor,prefixSha256:state.prefix,current:sourceCurrent,parentProof});
        if(proof)ring.publishClaudeChildNativeMetadata?.(taskId,childId,proof,task,wt);
      }
      state.context.lastReadAt=timed ? anchor+horizon : Infinity;
      if (entries.length) {
        let facts;try {facts=extract(entries,timed ? undefined : md[childId],state.context,
          {entries:completeEntries,meta:md[childId]});}catch{continue;}
        if (!facts || timed && state.context.claudeHandback?.invalidSource) continue;
        const priorDone=frame.completedBefore.get(childId)??-Infinity;
        if(Array.isArray(facts.handbacks))facts={...facts,handbacks:facts.handbacks.filter(p=>p.callAt>priorDone)};
        if (Array.isArray(facts.metadataEvents)) facts={...facts,metadataEvents:facts.metadataEvents.filter(event=>{
          const key=JSON.stringify([event.model||'',event.effort||'',event.effort_cleared===true,event.cwd||'',event.nativeRound||'']);
          if(key===state.metadataLevelKey)return false;state.metadataLevelKey=key;return true;
        })};
        // Never use the generic header fallback to restamp a suppressed timed level at first_ms.
        if(timed)facts={...facts,model:'',effort:'',
          metadataEvents:(facts.metadataEvents||[]).filter(e=>e.abs_ms>priorDone),
          notes:(facts.notes||[]).filter(e=>e.abs_ms>priorDone),
          prompts:(facts.prompts||[]).filter(e=>e.abs_ms>priorDone),
          done:facts.done===true&&entries.some(e=>e.record?.type==='turn_ended'&&e.absMs>priorDone)};
        applyChildFacts(ring,taskId,childId,facts,{mode});
      } else if (state.context.claudeHandback?.completed.length) {
        applyChildFacts(ring,taskId,childId,{notes:[],handbacks:state.context.claudeHandback.completed.filter(p=>
          p.callAt>(frame.completedBefore.get(childId)??-Infinity))},{mode});
      }
    }
    rememberObservations();
    return null;
  }
  return {
    claudeChildBackgroundInputs(taskId,wt) {
      const frame=frames.get(taskId);
      if(!claude||!timed||!require('./claude_child_background_attachment').localWatch(wt)||!frame||frame.entry!==ring.ensure(taskId)
        ||frame.turn!==frame.entry.turn_id||frame.binding!==JSON.stringify(wt||{}))return [];
      return [...frame.children.entries()].flatMap(([id,s])=>require('node:crypto').createHash('sha256')
        .update(JSON.stringify((tx[id]||[]).slice(0,s.cursor))).digest('hex')===s.prefix?s.backgroundNativeInputs||[]:[]);
    },
    pump(taskId, wt, _nowMs, task) {
      if (claude) return tx && ring && typeof extract==='function' ? pumpClaude(taskId,wt,task) : null;
      if (!tx || !ring || typeof extract !== 'function' || injected.has(taskId)) return null;
      injected.add(taskId);
      // Corroboration set (enrich mode): ring-observed children ∪ claude roster ids.
      const corroborated = new Set(ring.subagentSnapshot(taskId).map((a) => a.id));
      try {
        const entry = ring.ensure(taskId);
        const rosterIds = entry && entry.claude_roster && entry.claude_roster.ids;
        if (rosterIds) for (const id of rosterIds) corroborated.add(id);
      } catch { /* ensure never throws */ }
      const ids = mode === 'admit' ? Object.keys(tx) : Object.keys(tx).filter((id) => corroborated.has(id));
      for (const childId of ids) {
        const records = tx[childId];
        if (!Array.isArray(records) || !records.length) continue;
        const entries = records.map((x) => ({ absMs: Number(x && x.t_ms) || 0, record: x && x.record }));
        let facts;
        try { facts = extract(entries, md[childId], { childId, parentSessionId: wt?.session_id || '', host: wt?.source === 'ssh' ? wt.host : '', nativeClockOffset: Date.parse(wt?.linked_at)||0 }); } catch { continue; }
        if (facts) applyChildFacts(ring, taskId, childId, facts, { mode });
      }
      return null;
    },
  };
}

module.exports = {
  claudeBootstrapPrompt,
  claudeChildFactsFromRecords,
  agyChildFactsFromRecords,
  agyChildQueryFingerprint,
  agyChildCompletionAt,
  agyChildSnapshotAt,
  agyChildActivityState,
  agyChildPermissionClosedAt,
  rememberAgyChildNativeModelSource,
  agyChildNativeModelFromHookRows,
  applyChildFacts,
  createChildTranscriptReplayAdapter,
  // agy child permission gates (serving)
  agyGateSignalsFromExtraSignals,
  agyChildGateEventsFromSignals,
  agyChildQuestionEventsFromHookRows,
  agyChildAnswerWithin,
  rememberAgyChildQuestionSource,
  agyParentMessage,
  agyParentOpenedChildTurn,
  createAgyChildGateReplayAdapter,
};
