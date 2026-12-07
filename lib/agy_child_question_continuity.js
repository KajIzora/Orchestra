'use strict';

// Private, pure continuity proof. The owner retains the receipt only while the
// same ring/turn, enrollment epoch and native files remain owned. Nothing here
// appends a gate, clears one, or changes a watch's linked_at floor.
const crypto = require('node:crypto');
const { nativeDigest } = require('./agy_parent_invocation_reconciliation');
const { nativeRange } = require('./agy_native_tool_completion');
const { parseSubAgentChildren } = require('./antigravity_subagents');
const { normalizeQuestions, stripUserRequestXml, clamp, CAPS } = require('./live_turn_normalizer');
const { rememberAgyChildQuestionSource, agyParentOpenedChildTurn, agyChildAnswerWithin } = require('./live_feed_child_transcript');
const { agyStepOrderedRecords } = require('./agy_transcript_order');
const { agyRetainedPromptMatches } = require('./agy_full_prompt_binding');
const { agyLocalWatchFrontendKind, agyDataRootFromPath, resolveAgyFrontend } = require('./agy_frontend');
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const integer = n => Number.isSafeInteger(n) && n >= 0;
const plain = v => v && typeof v === 'object' && !Array.isArray(v)
  && [Object.prototype, null].includes(Object.getPrototypeOf(v));
const ids = ['session_id','sessionId','conversation_id','conversationId'];
const paths = ['transcript_path','transcriptPath','transcript_full_path'];
const hosts = ['host','remote_host'];
const lanes = ['agent_id','agentId','child_id','childId','subagent_id','subagentId'];
const parentIds = ['parent_session_id','parentSessionId','parent_conversation_id','parentConversationId','parent_id','parentId'];
const alias = (layers, keys, valid) => {
  const values = layers.flatMap(v => keys.filter(k => Object.hasOwn(v,k)).map(k => v[k]));
  return values.length && values.every(valid) && new Set(values).size === 1 ? values[0] : null;
};
// Admitted parents: the app and CLI frontends, resolved (lib/agy_frontend.js data root +
// conversation-DB source), never read from the display surface (the production picker stamps the
// app 'desktop'). A child shares its parent's data root (bound in witness) and inherits that
// decision. The plugin additionally requires its own local shared-root source22
// DB; a surface, hook hint or historical replay stamp cannot supply that proof.
const CONTINUITY_FRONTENDS = Object.freeze(['app','cli']);
// SSH (child question continuity over SSH): only the agy-cli frontend, decided by its own data root
// (~/.gemini/antigravity-cli on the host; no DB is read). The shared root over SSH is the Cursor
// plugin, whose child conversations are not served over SSH (held for a child-custody decision), so
// no SSH plugin parent is admitted here. Every stated host must be the watch's one host.
function sshRouteHost(w) {
  if (!plain(w) || w.source !== 'ssh' || typeof w.host !== 'string' || !w.host || w.host.length > 200) return '';
  return hosts.every(k => !Object.hasOwn(w,k) || w[k] == null || w[k] === '' || w[k] === w.host) ? w.host : '';
}
function agyChildQuestionContinuityFrontendAllowed(w) {
  if (w?.source === 'ssh') {
    if (!sshRouteHost(w) || w.kind !== 'ide_agent' || w.provider !== 'gemini') return false;
    const parsed = agyDataRootFromPath(w.transcript_path);
    return parsed.rootKind === 'cli' && parsed.conversationId === w.session_id
      && ['', undefined, null, 'cli', 'agy-cli'].includes(w.surface);
  }
  const kind = agyLocalWatchFrontendKind(w);
  if (CONTINUITY_FRONTENDS.includes(kind)) return true;
  if (kind !== 'plugin') return false;
  const parsed = agyDataRootFromPath(w?.transcript_path), cid = w?.session_id;
  if (parsed.rootKind !== 'shared' || parsed.conversationId !== cid
    || ['hostId','host_id','remoteHost','parent_thread_id','parentThreadId','parent_session_id','parentSessionId','parent_conversation_id','parentConversationId','parent_id','parentId','is_subagent','isSubagent','isReplay','replay'].some(k => w[k])
    || ['sessionId','conversation_id','conversationId','thread_id','threadId'].some(k => w[k] != null && w[k] !== cid)
    || ['execution_mode','executionMode'].some(k => w[k] && w[k] !== 'local')
    || ['source_host','sourceHost'].some(k => w[k] != null && !['','local'].includes(w[k]))
    || w.workspacePath != null && w.workspacePath !== w.workspace_path
    || ['thread_source','threadSource','role'].some(k => w[k] != null && !['root','user'].includes(w[k]))
    || w.agy_agent_kind != null && !['','plugin'].includes(w.agy_agent_kind)) return false;
  const native = resolveAgyFrontend({ path: w.transcript_path, conversationId: cid });
  return native.kind === 'plugin' && native.rootKind === 'shared' && native.source === 22 && native.basis === 'trajectory_source';
}
function admittedParent(w, path) {
  if (!agyChildQuestionContinuityFrontendAllowed({...w, transcript_path: path})) throw Error('watch frontend');
}
// A watch's route: '' local (no stated host), or its one SSH host (sshRouteHost).
function routeHost(w) {
  if (!plain(w)) throw Error('watch');
  if ((w.source || 'local') === 'local') { if (hosts.some(k => w[k])) throw Error('watch'); return ''; }
  const host = sshRouteHost(w);
  if (!host) throw Error('watch');
  return host;
}
function watch(w) {
  const host = plain(w) ? routeHost(w) : null;
  if (!plain(w) || w.kind !== 'ide_agent' || w.provider !== 'gemini' || host == null
    || [...lanes,...parentIds].some(k => w[k])) throw Error('watch');
  const cid = alias([w],ids,v => typeof v === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(v));
  const path = alias([w],paths,v => typeof v === 'string' && v.startsWith('/') && v.length <= 4096 && !/[\0\r\n]/.test(v));
  const suffix = '/.system_generated/logs/transcript_full.jsonl';
  if (!cid || !path?.endsWith('/brain/'+cid+suffix) || !nativeRange(w.linked_at)) throw Error('watch aliases');
  const brain = path.slice(0,-suffix.length);
  if (['artifactDirectoryPath','artifact_directory_path'].some(k => w[k] != null && w[k] !== '' && w[k] !== brain)) throw Error('watch directory');
  const relevant = ['kind','provider','surface','source',...hosts,...ids,...paths,'artifactDirectoryPath','artifact_directory_path',
    'projects_root','workspace_path','state_location','linked_at'];
  const selected = Object.fromEntries(relevant.filter(k => Object.hasOwn(w,k) && w[k] !== undefined).map(k => [k,w[k]]));
  const binding = nativeDigest(selected); delete selected.linked_at;
  if (!binding || !nativeDigest(selected)) throw Error('watch shape');
  return { cid,path,brain,host,binding,withoutLink:nativeDigest(selected),linkedMs:Date.parse(w.linked_at) };
}
// A MODEL step may end in ERROR (live agy-cli sub-agent-question-06, AGY CLI 1.3.4: the child's manage_task kill of a
// finished task, GENERIC/MODEL/ERROR, six steps before its question). Such a row is an ordinary native step; every row
// the proof binds to (queries, openings, receipts, declarations, planners) still requires DONE where it is read.
function records(text, w, parent) {
  if (typeof text !== 'string' || !text.endsWith('\n') || Buffer.byteLength(text) > 512*1024) throw Error('full source');
  const written = text.split('\n').filter(Boolean).map(line => {
    const r = JSON.parse(line);
    if (!plain(r) || !integer(r.step_index) || !nativeRange(r.created_at)
      || ids.some(k => Object.hasOwn(r,k) && r[k] !== w.cid)
      || paths.some(k => Object.hasOwn(r,k) && r[k] !== w.path)
      || hosts.some(k => r[k]) || lanes.some(k => r[k])
      || parentIds.some(k => Object.hasOwn(r,k) && r[k] !== parent)
      || !['MODEL','SYSTEM','USER_EXPLICIT'].includes(r.source)
      || !(['DONE','RUNNING'].includes(r.status) || r.status === 'ERROR' && r.source === 'MODEL')) throw Error('native record');
    return r;
  });
  // Native step order, not write order: AGY can append a tool step before the planner that issued
  // it (lib/agy_transcript_order.js). Indexes stay unique and every USER keeps its file position.
  const ordered = agyStepOrderedRecords(written);
  if (!ordered) throw Error('native order');
  return ordered;
}
// Over SSH (c.host) every own row must state the watch's host and only it, and must carry the hook process's own
// stamp (agy_hook_source_observed_ms, hook-process-wall-clock, the host's clock): the receipt is this host's clock
// and is never compared with a native time. An unstamped own row withholds the continuity ('hook source clock').
function ownHooks(rows, c, p, at) {
  if (!Array.isArray(rows) || rows.length > 5000) throw Error('hook bound');
  const own = [];
  for (const row of rows) {
    if (!plain(row?.body) || !Number.isFinite(row.t_ms) || row.t_ms <= 0 || row.t_ms > at) continue;
    const b = row.body, layers = [b,...(plain(b.payload) ? [b.payload] : [])];
    // Ignore foreign traffic, but a path-only or conflicting own row is not a
    // native receipt. It cannot rescue or replace an exact Pre/Post pair.
    if (!layers.some(v => ids.some(k => v[k] === c.cid) || paths.some(k => v[k] === c.path))) continue;
    // Orchestra's own permission reconciliation tap (agyAppSignalToGeminiHookBody: an id, no path, no native
    // invocation, step or call) is not a native hook: it neither qualifies nor refuses a continuity, as in
    // agyNativeTerminalText. Live SSH witness 2026-10-18: the CLI's remote gate reader taps a child's question gate.
    // Deliberately on both routes (review agy-merge L11): the local DB permission poll taps a child's question gate
    // the same way, and before this skip such a local tap refused the capture. It changes no banked AGY grade
    // (every agy-cli, agy-plugin, agy-app and agy-ide bank replay and the mechanism re-grade are identical with the
    // skip gated on the host), and the capture still needs the exact native Pre and invocation.
    const tapIds = layers.flatMap(v => ids.filter(k => Object.hasOwn(v,k)).map(k => v[k]));
    const tapPaths = layers.flatMap(v => ['transcriptPath','transcript_path'].filter(k => Object.hasOwn(v,k)).map(k => v[k]));
    if (require('./live_agy_tail_adapter').isAgyPermissionTapBody(b, layers, tapIds, tapPaths, c.cid)) continue;
    const statedHosts = layers.flatMap(v => hosts.filter(k => v[k]).map(k => v[k]));
    if (alias(layers,ids,v => typeof v === 'string') !== c.cid || alias(layers,paths,v => typeof v === 'string') !== c.path
      || (c.host ? !statedHosts.length || statedHosts.some(h => h !== c.host) : statedHosts.length)
      || layers.some(v => lanes.some(k => Object.hasOwn(v,k) && v[k] !== c.cid)
        || parentIds.some(k => Object.hasOwn(v,k) && v[k] !== p.cid)
        || ['artifactDirectoryPath','artifact_directory_path'].some(k => Object.hasOwn(v,k) && v[k] !== c.brain)
        || v.source_kind === 'scan' || v.event_source_kind === 'scan'
        || Object.hasOwn(v,'source') && !(c.host ? ['ssh','hook'] : ['local','hook']).includes(v.source))) throw Error('hook aliases');
    const name = alias(layers,['hook_event_name','event_name','hookEventName'],v => typeof v === 'string');
    if (!name) throw Error('hook name');
    const clockKeys = ['agy_hook_source_observed_ms','agy_hook_clock_source'];
    const stamped = layers.some(v => clockKeys.some(k => Object.hasOwn(v,k)));
    const clock = alias(layers,['agy_hook_source_observed_ms'],v => integer(v) && v > 0);
    if ((stamped || c.host) && (clock == null || alias(layers,['agy_hook_clock_source'],v => v === 'hook-process-wall-clock') == null)) throw Error('hook source clock');
    if (row.t_iso != null && Date.parse(row.t_iso) !== row.t_ms) throw Error('hook receipt clock');
    const calls = layers.filter(v => Object.hasOwn(v,'toolCall')).map(v => v.toolCall);
    const callDigest = calls.length && calls.every(plain) && calls.every(v => nativeDigest(v) === nativeDigest(calls[0])) ? nativeDigest(calls[0]) : null;
    if (calls.length && !callDigest) throw Error('hook calls');
    const step = alias([...layers,...calls],['stepIdx','step_index'],integer);
    if (['PreToolUse','PostToolUse'].includes(name) && calls.length && step == null) throw Error('hook step');
    own.push({ms:row.t_ms,sourceMs:stamped?clock:row.t_ms,name,step,call:calls[0],callDigest,rawDigest:nativeDigest([row.t_ms,b]),
      cursor:alias(layers,['initialNumSteps'],integer),invocation:alias(layers,['invocationNum'],integer)});
  }
  return own.sort((a,b) => a.ms-b.ms);
}
const abs = (entry,event) => entry.event_abs_ms?.get(event.seq) ?? (Number.isFinite(event.abs_ms) ? event.abs_ms : entry.t0_abs_ms+event.t);
function query(records) {
  const r = records.findLast(r => r.type === 'USER_INPUT');
  if (!r || r.source !== 'USER_EXPLICIT' || r.status !== 'DONE' || typeof r.content !== 'string'
    || !stripUserRequestXml(r.content).trim() || !nativeDigest(r)) throw Error('query');
  return r;
}
// The child's own query: its latest USER_INPUT (older shape, unchanged) or, with none, the turn its parent's
// message opened (W54, app 2.22.0; the K-CHILD kit's rule). `text` is the delegated query either way. A later parent
// message does not end the turn of a gate that was already open (R29): the witness tolerates later parent messages
// only after the gate's own question step (laterSteps), and the restored clock opens no new gate.
function childQuery(records, parentCid) {
  if (records.some(r => r.type === 'USER_INPUT')) {
    const r = query(records);
    return { record: r, text: stripUserRequestXml(r.content), parentOpened: false, laterSteps: [] };
  }
  const opened = agyParentOpenedChildTurn(records, parentCid, { allowLater: true });
  if (!opened || !opened.delegated.trim() || !nativeDigest(opened.opening)) throw Error('query');
  return { record: opened.opening, text: opened.delegated, parentOpened: true, laterSteps: opened.laterSteps,
    sent: nativeRange(opened.sentAt) };
}
// The AGY CLI (1.3.4, live sub-agent-question-05) writes each tool-call argument VALUE as its own JSON text in the
// transcript (invoke_subagent {Prompt:'"..."', Role:'"..."', TypeName:'"self"'} with no Subagents array; ask_question
// {questions:'[...]'}), while its hook's toolCall carries the decoded values. A value that is not JSON text is kept.
function agyCliToolArgs(args) {
  if (!plain(args)) return null;
  return Object.fromEntries(Object.entries(args).map(([k,v]) => {
    if (typeof v !== 'string') return [k,v];
    try { return [k,JSON.parse(v)]; } catch { return [k,v]; }
  }));
}
// The invoke_subagent declarations of one call: the old toolset's batch Subagents:[{Prompt}] form; the service-delivered
// new toolset's single-call form (every AGY app and CLI conversation since about 2026-10-20, independent of the client
// build: invoke_subagent{Prompt, Role, TypeName, Model, Workspace} with no Subagents list, one child per call; native in
// agy-cli 1.3.4 10dbe6c7 and the 2026-10-26 C1-02 parent transcript_full rows), as exactly that one declaration; and, on
// the CLI data root only, its encoded form (an encoded Subagents list, or the call's own single Prompt as JSON text).
// Outside the CLI root only the native single form counts: a JSON-text Prompt is never decoded there. Exact text
// equality stays the caller's.
function agySubagentDeclarations(args, cli) {
  if (Array.isArray(args?.Subagents)) return args.Subagents;
  if (!cli) return plain(args) && !Object.hasOwn(args,'Subagents') && typeof args.Prompt === 'string' ? [args] : [];
  const decoded = agyCliToolArgs(args);
  if (!decoded) return [];
  if (Object.hasOwn(decoded,'Subagents')) return Array.isArray(decoded.Subagents) ? decoded.Subagents : [];
  return typeof decoded.Prompt === 'string' ? [decoded] : [];
}
function witness(input, { linkFloorMs } = {}) {
  const {entry,bindingEpoch,sourceLease,parentText,childText,snapshot} = input;
  if (!entry || !integer(entry.turn_id) || !Array.isArray(entry.events) || !bindingEpoch
    || typeof bindingEpoch !== 'object' || !sourceLease || typeof sourceLease.current !== 'function'
    || sourceLease.current() !== true || sourceLease.complete !== true
    || typeof sourceLease.parentIdentity !== 'string' || !sourceLease.parentIdentity
    || typeof sourceLease.childIdentity !== 'string' || !sourceLease.childIdentity) throw Error('source lease');
  const p = watch(input.parentTracking), c = watch(input.childTracking);
  admittedParent(input.parentTracking, p.path);
  if (p.cid === c.cid || p.withoutLink === c.withoutLink || p.path.replace('/'+p.cid+'/', '/'+c.cid+'/') !== c.path
    || p.linkedMs !== c.linkedMs || p.host !== c.host) throw Error('parent-child binding');
  // Over SSH a native time (the host's clock) is compared only with own hook stamps (the host's clock), never with a
  // receipt, a snapshot or a ring gate time (this host's clock).
  const remote = !!c.host;
  const at = Date.parse(snapshot?.updated_at || '');
  const snapshotHosts = hosts.filter(k => snapshot?.[k]).map(k => snapshot[k]);
  if (!plain(snapshot) || alias([snapshot],ids,v => typeof v === 'string') !== c.cid
    || alias([snapshot],paths,v => typeof v === 'string') !== c.path
    || (remote ? !snapshotHosts.length || snapshotHosts.some(h => h !== c.host) : snapshotHosts.length)
    || parentIds.some(k => Object.hasOwn(snapshot,k) && snapshot[k] !== p.cid)
    || lanes.some(k => Object.hasOwn(snapshot,k) && snapshot[k] !== c.cid)
    || snapshot.source_available === false || snapshot.native_source_state === 'unavailable'
    || snapshot.source_kind === 'scan' || snapshot.event_source_kind === 'scan'
    || snapshot.source && !(remote ? ['ssh','hook'] : ['local','hook']).includes(snapshot.source)
    || !nativeRange(snapshot.updated_at) || !Number.isFinite(at)
    || at < (Number.isFinite(linkFloorMs) ? linkFloorMs : c.linkedMs)) throw Error('snapshot');
  const pr = records(parentText,p,''), cr = records(childText,c,p.cid), pq = query(pr), child = childQuery(cr,p.cid), cq = child.record;
  const parentMs = nativeRange(pq.created_at).min, childMs = nativeRange(cq.created_at).min;
  const prompt = entry.events.findLast(e => e.kind === 'prompt' && !e.agent_id);
  const nativePrompt = stripUserRequestXml(pq.content);
  // A parent prompt at the 4,000-character cap binds only through the tail's whole-prompt binding (lib/agy_full_prompt_binding.js).
  if (!prompt || abs(entry,prompt) !== parentMs || prompt.text !== clamp(nativePrompt,CAPS.promptText)
    || !agyRetainedPromptMatches(entry, prompt, nativePrompt, { displayCap: CAPS.promptText })) throw Error('parent ring query');
  // The child's own prompt: its USER_INPUT request, or (a parent-opened child, served since 2026-10-13) the delegated
  // text of its step-0 opening (lib/live_feed_child_transcript.js agyChildFactsFromRecords), at that row's own time.
  // A ring restored from before a parent-opened prompt was served holds none; any prompt it holds must be exactly that.
  const childPrompt = entry.events.findLast(e => e.kind === 'prompt' && e.agent_id === c.cid);
  const promptText = clamp(child.parentOpened ? stripUserRequestXml(child.text) : child.text, CAPS.promptText);
  if ((child.parentOpened && !childPrompt ? false
    : !childPrompt || abs(entry,childPrompt) !== childMs || childPrompt.text !== promptText)
    || childMs < parentMs || !remote && childMs > at) throw Error('child ring query');
  const segment = pr.filter(r => r.step_index > pq.step_index);
  const receipts = segment.filter(r => parseSubAgentChildren(JSON.stringify(r)).some(d => d.conversationId === c.cid
    && d.transcriptPath.replace(/transcript\.jsonl$/, 'transcript_full.jsonl') === c.path));
  if (receipts.length !== 1 || receipts[0].source !== 'MODEL' || receipts[0].status !== 'DONE') throw Error('creation receipt');
  const cli = agyDataRootFromPath(p.path).rootKind === 'cli';
  const declarations = segment.filter(r => r.step_index < receipts[0].step_index && r.type === 'PLANNER_RESPONSE' && r.source === 'MODEL' && r.status === 'DONE')
    .flatMap(r => (r.tool_calls || []).filter(t => t.name === 'invoke_subagent').flatMap(t => agySubagentDeclarations(t.args, cli)))
    .filter(d => d.Prompt === child.text);
  if (declarations.length !== 1 || nativeRange(receipts[0].created_at).min > childMs) throw Error('delegated query');
  const gates = entry.events.filter(e => e.agent_id === c.cid && e.kind === 'gate_open');
  if (gates.length !== 1 || gates[0].gate_kind !== 'question') throw Error('unique current gate');
  const gate = gates[0], ms = abs(entry,gate);
  if (!Number.isFinite(ms) || !remote && ms < childMs || entry.events.some(e => e.agent_id === c.cid && e.seq > gate.seq
    && ['gate_answered','stop','gate_open'].includes(e.kind))) throw Error('closed gate');
  const hooks = ownHooks(input.rows,c,p,at);
  const pres = hooks.filter(r => r.name === 'PreToolUse' && r.call?.name === 'ask_question');
  const pre = pres.find(r => r.ms === ms);
  if (!pre || pres.length !== 1 || nativeDigest(normalizeQuestions(pre.call.args?.questions)) !== nativeDigest(gate.questions)
    || remote && pre.sourceMs < childMs) throw Error('exact gate Pre');
  if (child.laterSteps.some(step => step <= pre.step)) throw Error('parent message before the gate');
  const invocation = hooks.filter(r => r.name === 'PreInvocation' && r.ms < ms).at(-1);
  // The parent's message that opens the child sits at its first invocation's cursor (initialNumSteps 0, app
  // 2.22.0); that invocation's planner is the next step. Every other invocation's planner is at its cursor.
  const opening = child.parentOpened && invocation?.cursor === cq.step_index;
  const plannerStep = opening ? cq.step_index+1 : invocation?.cursor;
  const planner = cr.find(r => r.step_index === plannerStep);
  const calls = planner?.tool_calls?.filter(call => nativeDigest(call) === pre.callDigest
    || cli && plain(call) && nativeDigest({...call,args:agyCliToolArgs(call.args)}) === pre.callDigest);
  // W65 (live app-picker-si-B03): the invocation that delivers the parent's opening message starts BEFORE that
  // message and its planner are written into the child (initialNumSteps 0; B03: the PreInvocation stamp 08:08:38.929,
  // both rows created_at 08:08:39, whole seconds). Its own clock is the message's sending (its header timestamp):
  // the invocation never starts before the parent sent the message. Every other invocation follows its query.
  // W68 (R37): native created_at and header times are whole seconds, truncated (Go RFC3339), and a planner is written
  // just after its invocation's PreInvocation stamp, so a second boundary between them is normal (R37: 2 of 25 native
  // invocations in B01-B03, e.g. stamp x.988 and planner x+1). Any invocation's planner is written in the second of its
  // stamp or the next one, never after its own call, and after its query in step order (a planner is owned by the
  // invocation whose cursor it sits at; the one-second window never reaches another invocation's planner, whose step
  // differs). The opening's rows are written within a second of its stamp, either way (R37-3); with no valid header
  // (unparseable or impossible, R37-2) the opening is judged by its rows alone: the invocation starts no earlier than
  // the second before them.
  const sent = child.sent, created = planner && nativeRange(planner.created_at), opened = nativeRange(cq.created_at);
  const plannerWritten = !!created && created.min <= invocation?.sourceMs + 1000 && created.min <= pre.sourceMs
    && plannerStep > cq.step_index;
  // Over SSH the receipt (invocation.ms) is not on the native clock: only the stamp is compared.
  const receiptAtLeast = floor => remote || invocation.ms >= floor;
  const ordered = opening
    ? plannerWritten && !!opened && opened.max + 1000 >= invocation.sourceMs && created.max + 1000 >= invocation.sourceMs
      && (sent ? receiptAtLeast(sent.min) && invocation.sourceMs >= sent.min
        : receiptAtLeast(opened.min - 1000) && invocation.sourceMs >= opened.min - 1000)
    : invocation && receiptAtLeast(childMs) && invocation.sourceMs >= childMs && plannerWritten;
  if (!invocation || invocation.invocation == null || hooks.filter(r => r.name === 'PreInvocation' && r.cursor === invocation.cursor).length !== 1
    || !ordered || pre.sourceMs < invocation.sourceMs
    || pre.step !== plannerStep+1 || planner?.type !== 'PLANNER_RESPONSE' || planner.source !== 'MODEL'
    || planner.status !== 'DONE' || calls?.length !== 1) throw Error('native invocation');
  if (hooks.some(r => r.ms > ms && (r.name === 'UserPromptSubmit' || r.name === 'PreInvocation' && r.cursor <= cq.step_index))) throw Error('later query');
  if (sourceLease.current() !== true) throw Error('source changed');
  return {p,c,pq,cq,gate,ms,pre,invocation,hooks,cr,parentMs,childMs,laterSteps:child.laterSteps,
    creation:nativeDigest(receipts[0]),delegation:nativeDigest(declarations[0])};
}

// W65 (recording only): the refusal reason enum a diagnostic may carry. Witness codes are the fixed messages
// thrown above; anything else (an unexpected exception) is 'exception'. Never text, ids or values.
const WITNESS_REFUSALS = new Set(['child ring query','closed gate','creation receipt','delegated query','exact gate Pre',
  'full source','hook aliases','hook bound','hook calls','hook name','hook receipt clock','hook source clock','hook step',
  'later query','native invocation','native order','native record','parent message before the gate','parent ring query',
  'parent-child binding','query','snapshot','source changed','source lease','unique current gate','watch','watch aliases',
  'watch directory','watch frontend','watch shape']);
const refusal = error => WITNESS_REFUSALS.has(error?.message) ? error.message.replace(/ /g, '-').toLowerCase() : 'exception';
const refuse = (diagnostic, reason) => { if (diagnostic && typeof diagnostic === 'object') diagnostic.reason = reason; return null; };

/** Capture ONLY after the normal current hook parser has opened the ring gate. `diagnostic` (optional) gets a refusal reason. */
function captureAgyChildQuestionContinuity(input = {}, diagnostic = null) {
  try {
    const w = witness(input);
    if (w.ms < w.c.linkedMs || input.snapshot.question_pending !== true || input.snapshot.agy_inflight_tool_step !== w.pre.step
      || w.hooks.some(r => r.name === 'PostToolUse' && r.step === w.pre.step && r.ms >= w.ms)) return refuse(diagnostic, 'capture-state');
    return Object.freeze({entry:input.entry,turn:input.entry.turn_id,epoch:input.bindingEpoch,gateSeq:w.gate.seq,
      parentBinding:w.p.binding,childBinding:w.c.binding,parentWithoutLink:w.p.withoutLink,childWithoutLink:w.c.withoutLink,
      parentQuery:nativeDigest(w.pq),childQuery:nativeDigest(w.cq),creation:w.creation,delegation:w.delegation,
      parentIdentity:input.sourceLease.parentIdentity,childIdentity:input.sourceLease.childIdentity,
      parentPrefixBytes:Buffer.byteLength(input.parentText),parentPrefixSha:hash(input.parentText),
      childPrefixBytes:Buffer.byteLength(input.childText),childPrefixSha:hash(input.childText),
      preDigest:w.pre.callDigest,preRawDigest:w.pre.rawDigest,invocationRawDigest:w.invocation.rawDigest,
      open:Object.freeze({key:JSON.stringify([w.c.cid,w.c.path,w.pre.step,w.ms]),ms:w.ms,step:w.pre.step})});
  } catch (error) {return refuse(diagnostic, refusal(error));}
}

/** Reconstruct parser scratch, never an event. Missing/changed proof returns null. `diagnostic` (optional) gets a refusal reason. */
function restoreAgyChildQuestionContinuity(input = {}, diagnostic = null) {
  try {
    const receipt = input.receipt, proof = input.resumeProof;
    if (!receipt || receipt.entry !== input.entry || receipt.turn !== input.entry?.turn_id || receipt.epoch !== input.bindingEpoch
      || proof?.kind !== 'agy-paused-parent-resume' || proof.needs_input !== true
      || proof.entry !== input.entry || proof.turn !== receipt.turn || proof.epoch !== receipt.epoch) return refuse(diagnostic, 'resume-proof');
    // R34: production pushes and ingests this gate's own PostToolUse (the hook-log receipt and the hook store's
    // resolution stamp) BEFORE that request resumes the parent and sets the new link, so the Post, its resolution and
    // the original child snapshot are judged against the ORIGINAL link (proof.before), never the resumed one.
    const before = watch(proof.before), after = watch(proof.after), w = witness(input, { linkFloorMs: before.linkedMs });
    admittedParent(proof.before, before.path); admittedParent(proof.after, after.path);
    if (before.binding !== receipt.parentBinding || after.binding !== w.p.binding || after.linkedMs <= before.linkedMs
      || before.withoutLink !== after.withoutLink || w.p.withoutLink !== receipt.parentWithoutLink
      || w.c.withoutLink !== receipt.childWithoutLink || w.gate.seq !== receipt.gateSeq
      || w.pre.callDigest !== receipt.preDigest || w.pre.rawDigest !== receipt.preRawDigest
      || w.invocation.rawDigest !== receipt.invocationRawDigest || w.ms !== receipt.open.ms || w.pre.step !== receipt.open.step
      || nativeDigest(w.pq) !== receipt.parentQuery || nativeDigest(w.cq) !== receipt.childQuery
      || w.creation !== receipt.creation || w.delegation !== receipt.delegation
      || input.sourceLease.parentIdentity !== receipt.parentIdentity || input.sourceLease.childIdentity !== receipt.childIdentity
      || hash(Buffer.from(input.parentText).subarray(0,receipt.parentPrefixBytes)) !== receipt.parentPrefixSha
      || hash(Buffer.from(input.childText).subarray(0,receipt.childPrefixBytes)) !== receipt.childPrefixSha) return refuse(diagnostic, 'receipt-mismatch');
    const posts = w.hooks.filter(r => r.name === 'PostToolUse' && r.step === receipt.open.step && r.ms >= w.ms && r.callDigest === receipt.preDigest);
    // The resolution is this Post's own stamp: the store stamps it when it ingests the Post, at or after the Post's
    // receipt, with no other own hook in between.
    const resolvedMs = Date.parse(input.snapshot.question_resolved_at);
    if (posts.length !== 1 || posts[0].ms < before.linkedMs || posts[0].sourceMs < w.pre.sourceMs || input.snapshot.question_pending !== false
      || !nativeRange(input.snapshot.question_resolved_at) || resolvedMs < posts[0].ms
      || w.hooks.some(r => r.ms > posts[0].ms && r.ms <= resolvedMs)) return refuse(diagnostic, 'answer-post');
    const source = rememberAgyChildQuestionSource(w.cr.map(record => ({record,absMs:nativeRange(record.created_at).min})),{});
    // W71: the answer's own native completion second (its "Completed At"), against the gate and this Post (both its
    // receipt and its hook stamp; B05's completion second followed the Post's hook stamp by 14 ms).
    // Over SSH the answer's native second is judged against the gate's and the Post's own stamps (the host's clock).
    const answers = source.answers?.filter(a => a.step === receipt.open.step
      && (w.c.host ? agyChildAnswerWithin(a, w.pre.sourceMs, posts[0].sourceMs)
        : agyChildAnswerWithin(a, w.ms, Math.min(posts[0].ms, posts[0].sourceMs))));
    if (answers?.length !== 1 || input.sourceLease.current() !== true) return refuse(diagnostic, answers?.length !== 1 ? 'answer-row' : 'source-changed');
    // After a later parent message the live clock stays withdrawn: the restored scratch answers this gate only.
    return {open:{...receipt.open},...(w.laterSteps.length ? {} : {queryMs:w.childMs}),parentQueryMs:w.parentMs,
      answers:answers.map(a => ({...a,answers:[...a.answers]}))};
  } catch (error) {return refuse(diagnostic, refusal(error));}
}

module.exports = {agyChildQuestionContinuityFrontendAllowed,captureAgyChildQuestionContinuity,restoreAgyChildQuestionContinuity,
  agyCliToolArgs,agySubagentDeclarations};
