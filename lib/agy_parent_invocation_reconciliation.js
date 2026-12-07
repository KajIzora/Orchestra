'use strict';

// Private reconciliation provenance. Nothing in these WeakMaps is copied to a
// LiveTurnEvent, persisted ring row, or JSON response. Digests cover complete
// native arguments; rendered summaries/questions are never identity keys.
const crypto = require('node:crypto');
const { rawEventMatchesWatch, stripUserRequestXml, clamp, CAPS } = require('./live_turn_normalizer');
const { agyStepOrderedRecords } = require('./agy_transcript_order');
const { agyLocalWatchFrontendKind } = require('./agy_frontend');
const MAX_NATIVE_USER_BYTES = 16 * 1024 * 1024;
const nativePrompts = new WeakMap(), promptEntries = new WeakMap();
const entries = new WeakMap();
const histories = new WeakMap();
const recordDigests = new WeakMap();
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const plain = value => value && typeof value === 'object' && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const integer = value => Number.isSafeInteger(value) && value >= 0;
// Native exporter structural vocabulary, never arbitrary prose fields. Unknown
// future values keep legacy wire parsing intact but withhold this typed join.
const nativeTypes = new Set(['USER_INPUT','PLANNER_RESPONSE','ASK_QUESTION','RUN_COMMAND',
  'CODE_ACTION','VIEW_FILE','GENERIC','CHECKPOINT','CONVERSATION_HISTORY','SYSTEM_MESSAGE']);
const nativeSources = new Set(['MODEL','USER_EXPLICIT','SYSTEM']);
const nativeStatuses = new Set(['DONE','RUNNING']);
const entryRoles = new Set(['exclusive','enrich','fallback','supersede']);
const entryKinds = new Set(['prompt','note','tool_start','gate_open','gate_answered']);
const laneAliases = ['agent_id','agentId','child_id','childId','subagent_id','subagentId',
  'parent_session_id','parentSessionId','parent_conversation_id','parentConversationId',
  'parent_id','parentId','parent_tool_use_id','parentToolUseId'];
const hasLane = value => laneAliases.some(k=>Object.hasOwn(value,k) && value[k]!=null && value[k]!=='');
const dataValue = (value, key) => {
  const descriptor = Object.getOwnPropertyDescriptor(value,key);
  return descriptor && Object.hasOwn(descriptor,'value') ? descriptor.value : undefined;
};
function nativeRecordMetadata(record) {
  if (!plain(record)) return null;
  const step = dataValue(record,'step_index'), type = dataValue(record,'type');
  const source = dataValue(record,'source'), status = dataValue(record,'status');
  if (!integer(step) || !nativeTypes.has(type) || !nativeSources.has(source) || !nativeStatuses.has(status)) return null;
  return Object.freeze({step_index:step,native_type:type,native_source:source,native_status:status});
}

function nativeDigest(value) {
  let count = 0;
  function canonical(v, depth) {
    if (++count > 10000 || depth > 24) throw Error('bound');
    if (v === null || typeof v === 'boolean') return JSON.stringify(v);
    if (typeof v === 'string') {
      if (v.length > 65536) throw Error('bound');
      return JSON.stringify(v);
    }
    if (typeof v === 'number' && Number.isFinite(v)) return JSON.stringify(v);
    if (Array.isArray(v)&&v.length>10000) throw Error('bound');
    if (Array.isArray(v)) return '[' + Array.from({length:v.length},(_,i)=>{
      const d=Object.getOwnPropertyDescriptor(v,String(i));
      if (!d||!Object.hasOwn(d,'value')) throw Error('accessor');
      return canonical(d.value,depth+1);
    }).join(',') + ']';
    if (!plain(v)) throw Error('shape');
    return '{' + Object.keys(v).sort().map(k => {
      const d=Object.getOwnPropertyDescriptor(v,k);
      if (!d || !Object.hasOwn(d,'value')) throw Error('accessor');
      return JSON.stringify(k) + ':' + canonical(d.value, depth + 1);
    }).join(',') + '}';
  }
  try {
    const text = canonical(value, 0);
    return Buffer.byteLength(text) <= 65536 ? sha(text) : null;
  } catch { return null; }
}

function nativeCall(call) {
  if (!plain(call)) return null;
  const name=dataValue(call,'name'), args=dataValue(call,'args');
  if (typeof name !== 'string' || !/^[A-Za-z0-9_.:-]{1,160}$/.test(name) || !plain(args)) return null;
  const args_sha256 = nativeDigest(args);
  if (!args_sha256) return null;
  const ids = ['id', 'tool_use_id', 'toolCallId'].filter(k => Object.hasOwn(call, k)).map(k => dataValue(call,k));
  if (ids.some(v => typeof v !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(v)) || new Set(ids).size > 1) return null;
  return Object.freeze({ name, args_sha256, call_id: ids[0] || null });
}

// Only complete typed native USER sources can enroll this private prompt identity.
function promptData(value) {
  let count=0; const seen=new Set();
  function visit(v,depth) {
    if (++count>10000 || depth>24) return false;
    if (v===null || ['string','number','boolean'].includes(typeof v)) return typeof v!=='number'||Number.isFinite(v);
    if ((!plain(v)&&!Array.isArray(v)) || seen.has(v) || Array.isArray(v)&&v.length>10000) return false;
    seen.add(v);
    for (const key of Object.getOwnPropertyNames(v)) {
      const d=Object.getOwnPropertyDescriptor(v,key);
      if (!d||!Object.hasOwn(d,'value')||!visit(d.value,depth+1)) return false;
    }
    seen.delete(v);return true;
  }
  return visit(value,0);
}
const promptLaneAliases = new Set([...laneAliases,
  'agentID','agentUUID','agent_uuid','native_agent_id','nativeAgentId','nativeAgentID',
  'childID','native_child_id','nativeChildId','nativeChildID','subagentID',
  'native_subagent_id','nativeSubagentId','nativeSubagentID','worker_id','workerId','workerID',
  'native_task_id','nativeTaskId','nativeTaskID','task_id','taskId','taskID',
  'parentSessionID','parentConversationID','parentConversationUUID','parentToolUseID',
  'root_parent_id','rootParentId','rootParentID','root_parent_session_id','rootParentSessionId','rootParentSessionID',
  'root_parent_conversation_id','rootParentConversationId','rootParentConversationID',
  'parent_request_id','parentRequestId','root_parent_request_id','rootParentRequestId',
  'parent_generation_id','parentGenerationId','parent_query_id','parentQueryId',
  'root_parent_tool_use_id','rootParentToolUseId','rootParentToolUseID']);
const promptSourceAliases = new Set(['source_kind','sourceKind','event_source_kind','eventSourceKind',
  'execution_source','executionSource','execution_mode','executionMode']);
const promptHostAliases = new Set(['host','hostname','remote_host','remoteHost','source_host','sourceHost',
  'execution_host','executionHost','origin_host','originHost']);
const promptPluralLanes = new Set(['agent_ids','agentIds','agentIDs','child_ids','childIds','childIDs',
  'subagent_ids','subagentIds','subagentIDs','native_agent_ids','nativeAgentIds','worker_ids','workerIds']);
const promptInvalidFlags = new Set(['isSidechain','isSideChain','is_sidechain','isReplay','is_replay','replay',
  'invalid_attribution','invalidAttribution','is_subagent','isSubagent','is_parallel_worker','isParallelWorker']);
function promptSourceSafe(value) {
  let count=0; const seen=new Set(),empty=v=>v===null||v==='';
  function visit(v,depth,root=false) {
    if(++count>10000||depth>24)return false;
    if(v===null||typeof v!=='object')return true;
    if((!plain(v)&&!Array.isArray(v))||seen.has(v)||Array.isArray(v)&&v.length>10000)return false;
    seen.add(v);
    for(const key of Object.getOwnPropertyNames(v)) {
      const d=Object.getOwnPropertyDescriptor(v,key);if(!d||!Object.hasOwn(d,'value'))return false;
      const x=d.value;
      if(promptLaneAliases.has(key)&&!empty(x))return false;
      if(promptSourceAliases.has(key)&&!['local','native-transcript'].includes(x))return false;
      if(promptHostAliases.has(key)&&!empty(x))return false;
      if(['provider','provider_kind','providerKind'].includes(key)&&!['gemini','gemini_cli'].includes(x))return false;
      if(promptPluralLanes.has(key)&&(!Array.isArray(x)||x.some(v=>!empty(v))))return false;
      if(promptInvalidFlags.has(key)&&x!==false)return false;
      if(!root&&key==='source'&&!['local','native-transcript'].includes(x))return false;
      // Arrays and unknown bounded wrappers are data containers too, never an alias escape.
      if(!visit(x,depth+1))return false;
    }
    seen.delete(v);return true;
  }
  return plain(value)&&visit(value,0,true);
}
function promptEvent(value) {
  const event=plain(value)?dataValue(value,'event'):null;
  return plain(event)?event:plain(value)&&dataValue(value,'kind')==='prompt'?value:null;
}
function promptRecordIdentity(record,event) {
  const metadata=nativeRecordMetadata(record),content=plain(record)?dataValue(record,'content'):null;
  if(metadata?.native_type!=='USER_INPUT'||metadata.native_source!=='USER_EXPLICIT'||metadata.native_status!=='DONE'
    ||typeof content!=='string'||Buffer.byteLength(content)>MAX_NATIVE_USER_BYTES||!plain(event)
    ||!promptData(record)||!promptData(event)||!promptSourceSafe(record)||!promptSourceSafe(event)
    ||dataValue(event,'kind')!=='prompt'||dataValue(event,'prompt_origin')!=='human'
    ||Object.hasOwn(event,'manual')&&dataValue(event,'manual')!==false
    ||Object.hasOwn(event,'source')&&!['local','native-transcript'].includes(dataValue(event,'source')))return null;
  const normalized=stripUserRequestXml(content);
  if(!normalized||Buffer.byteLength(normalized)>MAX_NATIVE_USER_BYTES
    ||dataValue(event,'text')!==clamp(normalized,CAPS.promptText)
    ||dataValue(event,'full_prompt')!==normalized.slice(0,4000))return null;
  const digest=nativeDigest(event);if(!digest)return null;
  return Object.freeze({ring_user_sha256:sha(normalized),native_user_step_index:metadata.step_index,event_sha256:digest});
}
function agyNativePromptIdentity(event) {
  const held=nativePrompts.get(event);
  if(!held)return null;
  const current=promptRecordIdentity(held.record,event);
  if(current&&current.ring_user_sha256===held.identity.ring_user_sha256
    &&current.native_user_step_index===held.identity.native_user_step_index
    &&current.event_sha256===held.identity.event_sha256)return held.identity;
  nativePrompts.delete(event);return null;
}

function rememberAgyEntry(entry, record, role, toolOrdinal = null) {
  entries.delete(entry);
  const prior=promptEntries.get(entry),event=promptEvent(entry);
  if(prior)nativePrompts.delete(prior);
  if(event)nativePrompts.delete(event);
  promptEntries.delete(entry);
  const metadata = nativeRecordMetadata(record);
  if (!metadata || !entryRoles.has(role) || toolOrdinal != null && !integer(toolOrdinal)) return entry;
  const call = toolOrdinal == null ? null : nativeCall(record.tool_calls?.[toolOrdinal]);
  if (toolOrdinal != null && !call) return entry;
  if (!recordDigests.has(record)) recordDigests.set(record, nativeDigest(record));
  entries.set(entry, Object.freeze({ ...metadata, role, tool_ordinal: toolOrdinal,
    call, record_sha256: recordDigests.get(record) }));
  if(role==='exclusive'&&toolOrdinal==null&&event) {
    const identity=promptRecordIdentity(record,event);
    if(identity){nativePrompts.set(event,{identity,record});promptEntries.set(entry,event);}
  }
  return entry;
}
function agyEntryProvenance(entry) { return entries.get(entry) || null; }
function copyAgyEntryProvenance(from, to) {
  const value = entries.get(from);
  if (value) entries.set(to, value);
  else entries.delete(to);
  const source=promptEvent(from),target=promptEvent(to),identity=source&&agyNativePromptIdentity(source),held=source&&nativePrompts.get(source);
  const prior=promptEntries.get(to);
  if(prior&&prior!==source)nativePrompts.delete(prior);
  promptEntries.delete(to);
  if(target&&target!==source)nativePrompts.delete(target);
  if(identity&&target&&promptData(target)&&nativeDigest(target)===identity.event_sha256) {
    nativePrompts.set(target,held);promptEntries.set(to,target);
  }
  return to;
}

// Typed reconciliation is admitted for the app and CLI frontends. A local watch's frontend is
// resolved (lib/agy_frontend.js data root + conversation-DB source), never read from its display
// surface: the production picker stamps the app 'desktop' and an API or session-script link may
// state none. Not admitted: the IDE (its transcripts carry native records, such as
// KNOWLEDGE_ARTIFACTS, outside the typed vocabulary, so its relinks keep the untyped rebuild) and the
// unproven Cursor plugin. An SSH watch keeps its stated-surface rule: its history lease
// (lib/agy_history_source_lease.js loadRemoteAgyHistoryWithLease) is judged by the remote stat signature, and
// its frontend cannot be resolved from a local DB.
const RECONCILED_FRONTENDS = Object.freeze(['app', 'cli']);
function reconciledWatchFrontend(watch, transcriptPath = watch?.transcript_path) {
  if (!plain(watch)) return false;
  if (watch.source === 'ssh') return ['cli', 'app'].includes(watch.surface);
  return RECONCILED_FRONTENDS.includes(agyLocalWatchFrontendKind({ ...watch, transcript_path: transcriptPath }));
}

function watchBinding(watch) {
  if (!plain(watch) || watch.kind !== 'ide_agent' || watch.provider !== 'gemini' || hasLane(watch)) return null;
  const ids = ['session_id', 'conversation_id', 'conversationId'].filter(k => Object.hasOwn(watch, k)).map(k => watch[k]);
  if (!ids.length || typeof watch.session_id !== 'string'
    || ids.some(v => typeof v !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(v)) || new Set(ids).size !== 1) return null;
  const hosts = ['host', 'remote_host'].map(k => watch[k]).filter(v => v != null && v !== '');
  if (hosts.some(v => typeof v !== 'string' || v.length>200) || new Set(hosts).size > 1
    || !['local', 'ssh'].includes(watch.source || 'local') || (watch.source === 'ssh') !== !!hosts.length) return null;
  const paths = ['transcript_path', 'transcriptPath', 'transcript_full_path'].map(k => watch[k]).filter(v => v != null && v !== '');
  if (!paths.length || paths.some(v => typeof v !== 'string' || v.length>4096
    || !v.endsWith(`/brain/${ids[0]}/.system_generated/logs/transcript_full.jsonl`)) || new Set(paths).size !== 1) return null;
  if (watch.linked_at != null && (typeof watch.linked_at !== 'string' || watch.linked_at.length>100)) return null;
  if (!reconciledWatchFrontend(watch, paths[0])) return null;
  return sha(JSON.stringify([watch.kind, watch.provider, watch.surface, watch.source || 'local', hosts[0] || '', ids[0], paths[0], watch.linked_at || '']));
}

function attachAgyHistoryProvenance(history, { watch, records, parsedEntries, sourceText, malformedLines = 0 }) {
  histories.delete(history);
  const binding = watchBinding(watch);
  if (!binding || malformedLines || typeof sourceText !== 'string' || !sourceText.endsWith('\n')
    || !Array.isArray(records) || records.length > 100000) return history;
  let query = null;
  const queries = [];
  // Native step order, not write order: AGY can append a tool step before the planner that issued
  // it (lib/agy_transcript_order.js). Indexes stay unique and every USER keeps its file position.
  const ordered = records.every(record => nativeRecordMetadata(record)) ? agyStepOrderedRecords(records) : null;
  if (!ordered) return history;
  for (const record of ordered) {
    if (['session_id','sessionId','conversation_id','conversationId'].some(k => Object.hasOwn(record,k) && record[k] !== watch.session_id)
      || hasLane(record)) return history;
    if (record.type === 'USER_INPUT') {
      if (query) query.next_user_step = record.step_index;
      query = record.source === 'USER_EXPLICIT' && record.status === 'DONE'
        && typeof record.content === 'string' && nativeDigest(record)
        ? { user_step: record.step_index, user_sha256: nativeDigest(record), next_user_step: null, calls: [], entry_roles: [] } : null;
      if (query) queries.push(query);
    }
    if (query && record.type === 'PLANNER_RESPONSE' && record.source === 'MODEL'
      && record.status === 'DONE' && Array.isArray(record.tool_calls)) {
      for (let ordinal = 0; ordinal < record.tool_calls.length; ordinal++) {
        const call = nativeCall(record.tool_calls[ordinal]);
        if (!call) return history;
        query.calls.push({ planner_step: record.step_index, tool_ordinal: ordinal, ...call, event_orders: [] });
      }
    }
  }
  for (let order = 0; order < parsedEntries.length; order++) {
    const p = agyEntryProvenance(parsedEntries[order]);
    if (!p) continue;
    const eventKind = plain(parsedEntries[order].event) ? dataValue(parsedEntries[order].event,'kind') : undefined;
    if (!entryKinds.has(eventKind)) return history;
    const q = queries.find(q => p.step_index >= q.user_step && (q.next_user_step == null || p.step_index < q.next_user_step));
    if (q) q.entry_roles.push(Object.freeze({ event_order: order, step_index: p.step_index,
      role: p.role, native_type: p.native_type, native_source: p.native_source,
      native_status: p.native_status, event_kind: eventKind }));
    if (!p.call || !['enrich','fallback'].includes(p.role)) continue;
    const call = q?.calls.find(c => c.planner_step === p.step_index && c.tool_ordinal === p.tool_ordinal);
    if (call) call.event_orders.push(order);
  }
  const latestQuery = queries.at(-1);
  if (latestQuery && !parsedEntries.some(item => item.event?.kind === 'prompt'
    && agyEntryProvenance(item)?.step_index === latestQuery.user_step)) return history;
  const descriptor = { version: 1, binding, source_sha256: sha(String(sourceText || '')), queries };
  // Freeze nested data so a caller cannot turn a hold into a join by mutating it.
  for (const q of queries) {
    for (const c of q.calls) { Object.freeze(c.event_orders); Object.freeze(c); }
    Object.freeze(q.calls); Object.freeze(q.entry_roles); Object.freeze(q);
  }
  Object.freeze(queries); histories.set(history, Object.freeze(descriptor));
  return history;
}
function agyHistoryProvenance(history) { return histories.get(history) || null; }
function copyAgyHistoryProvenance(from, to) {
  const value = histories.get(from);
  if (value) histories.set(to, value);
  else histories.delete(to);
  return to;
}

function alias(layers, names, valid) {
  const values = layers.flatMap(v => names.filter(k => Object.hasOwn(v,k)).map(k => v[k]));
  return values.length && values.every(valid) && new Set(values).size === 1 ? values[0] : null;
}

/** Plan only: no mutation, normalizer calls, clocks, ring writes or gate answers.
 * The root service must replay admitted raw hooks once to seed normalizer scratch.
 * It may omit only joined history event orders; a hold is NOT hook coverage.
 */
function reconcileAgyParentInvocations({ history, rows, watch, enabled, sourceAvailable, current,
  expectedBinding, expectedSourceSha256, expectedQuerySha256, queryStep } = {}) {
  const hold = reason => ({ status: 'attribution-hold', reason, joins: [], suppress_history_event_orders: [] });
  const p = agyHistoryProvenance(history), binding = watchBinding(watch);
  if (enabled !== true || sourceAvailable !== true || typeof current !== 'function') return hold('source-or-consent-unproved');
  try { if (current() !== true) return hold('source-changed'); } catch { return hold('source-changed'); }
  if (!p || !binding || binding !== p.binding || expectedBinding !== binding) return hold('binding-unproved');
  const q = p.queries.at(-1);
  if (p.source_sha256 !== expectedSourceSha256) return hold('source-version-unproved');
  if (!q || q.next_user_step != null || queryStep !== q.user_step
    || q.user_sha256 !== expectedQuerySha256) return hold('current-query-unproved');
  if (!Array.isArray(rows) || rows.length > 10000) return hold('hook-bound');
  const own = [];
  let lastSeq = -1;
  for (const row of rows) {
    if (!plain(row) || !integer(row.seq) || row.seq <= lastSeq) return hold('journal-order');
    lastSeq = row.seq;
    const body = row.body;
    if (!plain(body) || !rawEventMatchesWatch('gemini', body, watch)) continue;
    const layers = [body, body.payload].filter(plain);
    const cid = alias(layers,['session_id','sessionId','conversation_id','conversationId'],v=>typeof v==='string' && v.length>0);
    const nativePath = alias(layers,['transcriptPath','transcript_path','transcript_full_path'],v=>typeof v==='string' && v.length>0);
    const watchedPath = watch.transcript_path || watch.transcriptPath || watch.transcript_full_path;
    // A legacy path-only hook may still serve independently, but cannot prove
    // the source-to-source native invocation join implemented here.
    if (cid !== watch.session_id || nativePath !== watchedPath) continue;
    if (layers.some(v => hasLane(v)
      || v.source_kind === 'scan' || v.event_source_kind === 'scan')) continue;
    const names = layers.flatMap(v => ['hook_event_name','event_name','hookEventName']
      .filter(k => Object.hasOwn(v,k)).map(k => v[k]));
    const name = alias(layers,['hook_event_name','event_name','hookEventName'],v => typeof v==='string' && v.length>0);
    if (names.length && name == null) return hold('native-event-alias-conflict');
    if (name === 'PreInvocation') {
      const cursor = alias(layers,['initialNumSteps'],integer), invocation = alias(layers,['invocationNum'],integer);
      own.push({ seq: row.seq, name, cursor, invocation });
    } else if (name === 'PreToolUse') {
      const step = alias([...layers, ...layers.map(v=>v.toolCall).filter(plain)], ['stepIdx','step_index'], integer);
      const calls = layers.filter(v => Object.hasOwn(v,'toolCall')).map(v => nativeCall(v.toolCall));
      const call = calls.length && calls.every(Boolean) && calls.every(c=>nativeDigest(c)===nativeDigest(calls[0])) ? calls[0] : null;
      own.push({ seq: row.seq, name, step, call });
    }
  }
  const joins = [], held = [];
  for (let i = 0; i < own.length; i++) {
    const tool = own[i];
    if (tool.name !== 'PreToolUse') continue;
    const pre = own.slice(0,i).findLast(v=>v.name === 'PreInvocation');
    if (!pre || pre.cursor == null || pre.invocation == null || !tool.call || tool.step == null
      || pre.cursor <= q.user_step || tool.step < pre.cursor
      || q.next_user_step != null && tool.step >= q.next_user_step) { held.push(tool.seq); continue; }
    const candidates = q.calls.filter(c => c.planner_step === pre.cursor && c.name === tool.call.name
      && c.args_sha256 === tool.call.args_sha256 && c.call_id === tool.call.call_id);
    // Repeated identical native calls or repeated Pre starts remain separate,
    // unknown invocations. Never collapse by their argument digest alone.
    const starts = own.filter(v => v.name === 'PreInvocation' && v.cursor === pre.cursor);
    const peers = own.filter((v,index) => v.name === 'PreToolUse' && v.call
      && own.slice(0,index).findLast(x=>x.name==='PreInvocation') === pre
      && nativeDigest(v.call) === nativeDigest(tool.call));
    const interveningPlanner = q.calls.some(c => c.planner_step > pre.cursor && c.planner_step <= tool.step);
    const nextPlanner = q.calls.filter(c=>c.planner_step>pre.cursor).reduce((n,c)=>Math.min(n,c.planner_step),Infinity);
    // An already answered native question retains its artifact contribution.
    // A late Pre must not reopen it. This is a conservative precedence hold,
    // never an inferred answer/result join or synthetic answered event.
    const answered = tool.call.name === 'ask_question' && q.entry_roles.some(e=>e.role==='supersede'
      && e.event_kind==='gate_answered' && e.step_index>pre.cursor && e.step_index<nextPlanner);
    if (candidates.length !== 1 || starts.length !== 1 || peers.length !== 1 || interveningPlanner || answered || !candidates[0].event_orders.length) {
      held.push(tool.seq); continue;
    }
    const c = candidates[0];
    joins.push({ hook_seq: tool.seq, invocation_seq: pre.seq, invocation_num: pre.invocation,
      planner_step: c.planner_step, tool_step: tool.step, tool_ordinal: c.tool_ordinal,
      history_event_orders: [...c.event_orders] });
  }
  try { if (current() !== true) return hold('source-changed'); } catch { return hold('source-changed'); }
  if (watchBinding(watch) !== binding || agyHistoryProvenance(history) !== p) return hold('source-changed');
  if (!joins.length) return hold('native-invocation-unjoined');
  return { status: held.length ? 'partial' : 'joined', reason: held.length ? 'native-invocation-unjoined' : null,
    joins, held_hook_seqs: held,
    suppress_history_event_orders: [...new Set(joins.flatMap(j=>j.history_event_orders))] };
}

module.exports = { MAX_NATIVE_USER_BYTES, agyNativePromptIdentity, nativeDigest, hasLane, rememberAgyEntry, agyEntryProvenance, copyAgyEntryProvenance,
  attachAgyHistoryProvenance, agyHistoryProvenance, copyAgyHistoryProvenance, watchBinding, reconciledWatchFrontend,
  reconcileAgyParentInvocations };
