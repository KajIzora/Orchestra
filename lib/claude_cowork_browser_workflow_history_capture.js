'use strict';

// Historical native Workflow execution, retrieved by the owned browser history UI.
// Typed child state is lifecycle evidence; neither result previews nor the later UI prove success.
const crypto = require('node:crypto');
const SCENARIO = 'native-workflow-child-background-browser';
const SOURCE_PINS = Object.freeze({
  'resume-cowork-workflow-history-http-65406.10915.json': 'f52b172037083775a54fcb9a8538972017e79a0aade73dca2889aed06a8900e6',
  'resume-cowork-stream-history-http.json': 'b025d21fe937b22365fa92c582cfe3c56cafb256c2b88577863951c14f7c946b',
  'resume-cowork-workflow-history-network.json': '83d99e8448d230a233efb5771c8ca68ca0fe54c6537188b1c0a2ada382d3dce8',
  'resume-cowork-stream-history-network.json': '32c0eeb602390be07356f6a6465f0c48b8fb77d94efb91f2bb2ae69141874214',
  'resume-cowork-workflow-history-before.txt': '8c53af444ffc397c85e916b044eae7053d1154b4425a3fca9dd6230c26f0eb96',
  'resume-cowork-workflow-history-read-scope.json': '848bbf6d8b090ebe0fb775ddc6320a368f815b475eb1b5fadfd2f70841bba14e',
});
const SOURCE_NAMES = Object.freeze(Object.keys(SOURCE_PINS)), SHA = /^[a-f0-9]{64}$/;
const isDigest = value => typeof value === 'string' && SHA.test(value);
// The test account's native identities are pinned by their SHA-256, never shipped as text: a value is admitted where the
// native record states it only when its digest matches, and the private compact record carries the values read from the
// consumed sources.
const OWN_SHA256 = Object.freeze({
  session_id: 'c1162e744482048db6b75182a257e84ac03997b89963a7a547fc153424643634',
  query_id: '129490041e0c53eced46a73405dce11312c7a0de5738f4520576c620781f947c',
  sdk_id: 'cc1c1f409d272a98d161ec2a357849803e929db98cc56f8cb7a732e130652463',
  task_id: '72a9220d60fe00423cdaefec3cc1818a885f79f0a65ee770240c2353a36f2d75',
  tool_id: 'c3c3acb8e46d151946dc26a82aae27aa1f02a22c1e933e97e0c56dc4bad1a2b1',
  skill_id: 'c70fe02c04cb57b47ee2ba629a6ea9a698b5fefe687dca3b7bc8eeaf8c8db7c8',
  run_id: '7526666a5df5eba85595a2a8a1ec687b21d93093b155e2fdff99495d3920bb04',
});
const OWN_KEYS = Object.freeze(Object.keys(OWN_SHA256));
// [SHA-256 of the native agent id, label]
const CHILDREN = [['f57ef1c09558129171b66efd3b61f1506d3eb7ef5f621ce9e8f545adeb59caf7', 'child-A-weather'],
  ['bcabec9abc8d5f2676b2b510c2d0f91c84b216b6651c38ae17f149ea69ed4428', 'child-B-squares']];
const EXTENSION_INSTANCE_SHA256 = '853a362a5ee0705dd8320421d0d56deac9cdcc9f0364ad2ac075b3ced2dd53fa';
const SCRIPT_SHA = 'd3ac6c5c97eed4645d32323391a523708dff640f067f7398189a266dd84738bf';
const REFERENCE_SHA = '21a07b0a0ae6dd279f1a98e7723e3eb4325489a1a2232cbb7b9c727fadc0e195';
const MODEL = 'claude-sonnet-5';
const CLAIMS = Object.freeze({ observation_only: true, retrospective_browser_history: true,
  child_background_work_observed: true, parent_early_done_observed: true,
  child_identity_kind: 'native_workflow_agent', child_terminal_kind: 'typed_workflow_agent_state',
  child_duration_semantics: 'native_reported_not_terminal_edge',
  original_execution_frontend: 'unproven', current_browser_issued_execution_claim: false,
  original_client_platform: 'desktop_app',
  model_source: 'native_metadata', effective_model_claim: false, original_effort_claim: false,
  current_ui_effort_transferred: false, child_a_requested_task_success: false, child_b_math_verified: false,
  served_children_claim: false, served_completion_claim: false, served_feed: false,
  continuous_source_claim: false, raw_bodies_published: false, streamed_monitoring_claim: false,
  timeout_claim: 'unknown', independent_ui_terminal_clock_claim: false, latency_claim: 'none' });
const SEQS = [397,400,402,403,404,405,408,412,413,415,417,420,429,435,436,438,439];
const fail = s => { throw new Error(`Cowork Workflow history refusal: ${s}`); };
const check = (ok,s) => { if (!ok) fail(s); };
const hash = x => crypto.createHash('sha256').update(x).digest('hex');
const pinned = (value, digest) => typeof value === 'string' && hash(value) === digest;
const own = (key, value) => pinned(value, OWN_SHA256[key]);
const childId = i => value => pinned(value, CHILDREN[i][0]);
const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
const plain = o => !!o && typeof o === 'object' && !Array.isArray(o)
  && [Object.prototype, null].includes(Object.getPrototypeOf(o));
const exact = (o,keys) => plain(o) && same(Object.keys(o).sort(), [...keys].sort());
const one = (xs,s) => { check(xs.length === 1,s); return xs[0]; };
const int = x => Number.isSafeInteger(x) && x >= 0;
function parseJSON(bytes) {
  const text = bytes.toString('utf8'), value = JSON.parse(text);
  // JSON.parse accepts duplicate members; reject them before using authenticated data.
  const tokens = text.match(/"(?:\\.|[^"\\])*"|[{}\[\],:]|true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g) || [];
  let i = 0;
  function walk() {
    const token = tokens[i++];
    if (token === '{') { const keys = new Set(); while (tokens[i] !== '}') {
      const key = JSON.parse(tokens[i++]); check(!keys.has(key),'duplicate JSON key'); keys.add(key); i++; walk();
      if (tokens[i] !== ',') break; i++;
    } i++; }
    else if (token === '[') { while (tokens[i] !== ']') { walk(); if (tokens[i] !== ',') break; i++; } i++; }
  } walk(); return value;
}
function consumedSourceDigest(files) {
  const h = crypto.createHash('sha256'); for (const n of SOURCE_NAMES) h.update(n).update('\0').update(files[n]).update('\0'); return h.digest('hex');
}
function pinSetDigest(pins) { return hash(Object.keys(pins).sort().map(n => `${n}\0${pins[n]}\0`).join('')); }
function refusalLayers(v, expected) {
  if (!v || typeof v !== 'object') return;
  if (Array.isArray(v)) { v.forEach(x => refusalLayers(x,expected)); return; }
  for (const k of ['invalid_attribution','invalidAttribution','is_error'])
    if (Object.hasOwn(v,k)) check(v[k] === false,`stated refusal ${k}`);
  for (const [k,want] of Object.entries(expected)) if (Object.hasOwn(v,k))
    check(typeof want === 'function' ? want(v[k]) : same(v[k],want),`foreign stated ${k}`);
  for (const x of Object.values(v)) refusalLayers(x,expected);
}
function event(e, source, sdkKey = 'sdk_id') {
  check(plain(e) && e.source === source && e.event_id === e.payload?.uuid
    && e.event_type === e.payload.type && Number.isFinite(Date.parse(e.created_at)), 'native role/UUID/clock');
  const sdk = v => own(sdkKey,v), query = v => own('query_id',v);
  refusalLayers(e, { session_id: sdk, sdk_session_id:sdk, user_message_uuid: query,
    user_message_uuids: v => Array.isArray(v) && v.length === 1 && query(v[0]), parent_tool_use_id: null });
  if (e.payload.session_id !== undefined) check(sdk(e.payload.session_id),'SDK');
  if (e.payload.message) check(e.payload.message.role === e.payload.type,'native message role');
}
function rootTool(e,name,key) {
  check(e.payload.parent_tool_use_id === null && e.payload.type === 'assistant','root dispatch');
  const b = one(e.payload.message?.content?.filter(b => b.type === 'tool_use') || [], 'single native tool'), id = b.id;
  check(own(key,id) && b.name === name && exact(b.caller,['type']) && b.caller.type === 'direct' && plain(b.input),'owned native tool');
  if (e.payload.wire_tool_inputs) check(exact(e.payload.wire_tool_inputs,[id]) && same(e.payload.wire_tool_inputs[id],b.input),'wire tool input');
  return b;
}
function rootResult(e,id) {
  check(e.payload.parent_tool_use_id === null && e.payload.type === 'user','root result');
  const b = one(e.payload.message?.content?.filter(b => b.type === 'tool_result') || [],'single native result');
  check(b.tool_use_id === id,'native result tool join'); return b;
}
function history(j, max, count) {
  const first = max-count+1;
  check(exact(j,first === 1 ? ['data','resume_cursor'] : ['data','next_cursor','resume_cursor']) && j.data.length === count
    && (first === 1 ? j.next_cursor === undefined : j.next_cursor === String(first)) && j.resume_cursor === String(first),'history bounds');
  const seen = new Set(); j.data.forEach((e,i) => { check(e.sequence_num === String(max-i) && typeof e.event_id === 'string'
    && !seen.has(e.event_id),'history sequence/identity'); seen.add(e.event_id); }); return j.data;
}
function nativeResponse(net,id,cursor) {
  check(Array.isArray(net.events),'native network events');
  const r = one(net.events.filter(e => e.method === 'Network.responseReceived' && e.params?.requestId === id),'native HTTP response');
  // Status is read before the URL, so a response record without a response still fails on its status, as it always has.
  const status = r.params.response.status, url = r.params.response.url;
  const session = typeof url === 'string' ? /^https:\/\/claude\.ai\/v1\/code\/sessions\/([^/?#]+)\/events\?/.exec(url)?.[1] : undefined;
  check(status === 200 && own('session_id',session) && url === `https://claude.ai/v1/code/sessions/${session}/events?limit=500&cursor=${cursor}`
    && Number.isFinite(r.params.timestamp),'native HTTP route/status'); return r;
}
function browserRead(scope,ax,net,pins) {
  const keys = ['receipt_written_at_ms','browser_id','tab_id','extension_instance','profile','profile_label','conversation_id','page_url',
    'read_action','action_reported_detached_element','action_effect_verified_by_native_history_response','source_file','source_sha256',
    'file_saved_at_ms','native_request_id','native_http_status','native_http_url','native_network_timestamp_monotonic',
    'native_original_execution_frontend','current_browser_issued_historical_execution_claim','original_effort_claim',
    'independent_ui_terminal_clock_claim','no_reconstructed_historical_clock'];
  check(exact(scope,keys) && scope.browser_id === '4' && scope.tab_id === 20364088 && scope.profile === 'Profile 6'
    && pinned(scope.extension_instance,EXTENSION_INSTANCE_SHA256) && scope.profile_label === 'Orchestra Test Account'
    && own('session_id',scope.conversation_id) && scope.page_url === `https://claude.ai/cowork/${scope.conversation_id}`
    && scope.read_action === 'Load earlier messages' && scope.action_reported_detached_element === true
    && scope.action_effect_verified_by_native_history_response === true && scope.source_file === SOURCE_NAMES[0]
    && scope.source_sha256 === pins[SOURCE_NAMES[0]] && scope.native_request_id === '65406.10915' && scope.native_http_status === 200
    && scope.native_original_execution_frontend === 'unproven' && scope.current_browser_issued_historical_execution_claim === false
    && scope.original_effort_claim === false && scope.independent_ui_terminal_clock_claim === false
    && scope.no_reconstructed_historical_clock === true && int(scope.file_saved_at_ms) && int(scope.receipt_written_at_ms)
    && scope.receipt_written_at_ms >= scope.file_saved_at_ms,'browser read scope');
  const response = nativeResponse(net,scope.native_request_id,419);
  check(response.params.timestamp === scope.native_network_timestamp_monotonic && response.params.response.url === scope.native_http_url,'read/network join');
  const request = one(net.events.filter(e => e.method === 'Network.requestWillBeSent' && e.params?.requestId === scope.native_request_id),'native request');
  check(request.params.request.method === 'GET' && request.params.request.url === scope.native_http_url
    && request.params.timestamp <= response.params.timestamp && Number.isFinite(request.params.wallTime)
    && request.params.wallTime*1000 <= scope.file_saved_at_ms,'native retrieval order');
  const first = ax.split('\n')[0], pages = [...ax.matchAll(/^(\t*)\d+ AXWebArea (.*)$/gm)];
  check(first === `Browser tab: ${scope.tab_id}, Title: "P25 disposable cloud cowork - Claude", URL: "${scope.page_url}".`
    && pages.length === 1 && pages[0][1] === '' && pages[0][2] === `P25 disposable cloud cowork - Claude, URL: claude.ai/cowork/${scope.conversation_id}`
    && /^\t+\d+ button Load earlier messages$/m.test(ax)
    && /^\t+\d+ pop up button \(collapsed\) Manual, Secondary Actions: Expand$/m.test(ax)
    && /^\t+\d+ pop up button \(collapsed\) Description: Model: Sonnet 5 Low, /m.test(ax),'owned native browser route/controls');
  return request.params.wallTime*1000;
}
function agents(e) {
  const p = e.payload;
  check(p.type === 'system' && p.subtype === 'task_progress' && own('task_id',p.task_id) && own('tool_id',p.tool_use_id)
    && Array.isArray(p.workflow_progress),'native Workflow progress owner');
  const entries = p.workflow_progress.filter(a => a.type === 'workflow_agent');
  check(entries.length === 2 && p.workflow_progress.length === 3 && p.workflow_progress[0].type === 'workflow_phase','exact two native agents');
  entries.forEach((a,i) => { check(a.label === CHILDREN[i][1] && a.index === i+1 && a.model === MODEL && a.phaseIndex === 1
    && a.phaseTitle === 'Generate' && (!Object.hasOwn(a,'agentId') || childId(i)(a.agentId))
    && (!Object.hasOwn(a,'attempt') || a.attempt === 1),'native child identity/model/phase'); });
  entries.forEach((a,i) => refusalLayers(a,{agent_id:childId(i),agentId:childId(i),
    task_id:v => own('task_id',v),tool_use_id:v => own('tool_id',v),source:'worker'}));
  return entries;
}
function taskLifecycle(e, subtype) {
  const p = e.payload;
  check(p.type === 'system' && p.subtype === subtype && own('task_id',p.task_id),'native lifecycle owner');
  check(subtype === 'task_updated' || !Object.hasOwn(p,'patch'),'unsupported lifecycle patch');
  const status = ['task_updated','task_notification'].includes(subtype) ? 'completed' : 'running';
  const task = v => own('task_id',v), tool = v => own('tool_id',v);
  refusalLayers(p,{task_id:task,taskId:task,tool_use_id:tool,toolUseID:tool,
    task_type:'local_workflow',taskType:'local_workflow',status,is_backgrounded:true});
}

function buildCoworkBrowserWorkflowHistoryCapture({ sourceFiles, sourcePins = SOURCE_PINS } = {}) {
  check(exact(sourceFiles,SOURCE_NAMES) && exact(sourcePins,SOURCE_NAMES),'exact consumed source set');
  const files = {};
  for (const n of SOURCE_NAMES) { check(Buffer.isBuffer(sourceFiles[n]) && isDigest(sourcePins[n])
    && hash(sourceFiles[n]) === sourcePins[n],`source byte pin ${n}`); files[n] = Buffer.from(sourceFiles[n]); }
  const json = n => parseJSON(files[n]);
  const initial = history(json(SOURCE_NAMES[0]),418,418), older = history(json(SOURCE_NAMES[1]),916,500);
  for (const seq of [417,418]) check(same(initial.find(e => +e.sequence_num === seq), older.find(e => +e.sequence_num === seq)),'history overlap differs');
  const all = new Map([...initial,...older].map(e => [+e.sequence_num,e]));
  const at = n => { const e = all.get(n); check(e,'missing native event'); return e; };
  const scope = json(SOURCE_NAMES[5]), net = json(SOURCE_NAMES[2]), oldNet = json(SOURCE_NAMES[3]);
  const readWall = Math.ceil(browserRead(scope,files[SOURCE_NAMES[4]].toString(),net,sourcePins));
  const priorResponse = nativeResponse(oldNet,'65406.9406',917);
  check(oldNet.truncated === true && net.truncated === false && priorResponse.params.timestamp < scope.native_network_timestamp_monotonic,'separate historical retrievals');
  const selected = SEQS.map(at), query = at(397), base = Date.parse(query.created_at);
  selected.forEach((e,i) => {
    event(e,i === 0 ? 'client' : 'worker',i === 0 ? 'session_id' : 'sdk_id');
    check(Date.parse(e.created_at) >= base && Date.parse(e.created_at) < readWall,'historical native clock');
    if (i) check(Date.parse(e.created_at) >= Date.parse(selected[i-1].created_at),'native event order');
    if (e.payload.type === 'assistant') check(e.payload.message.model === MODEL,'native parent metadata model');
  });
  check(own('query_id',query.event_id) && query.payload.parent_tool_use_id === null
    && query.payload.client_platform === 'desktop_app' && (!Object.hasOwn(query.payload,'shouldQuery') || query.payload.shouldQuery === true),'historical client query');
  check(at(400).payload.subtype === 'init' && at(400).payload.model === MODEL && own('sdk_id',at(400).payload.session_id),'native init');
  check(own('query_id',at(402).payload.user_message_uuid) && same(at(402).payload.user_message_uuids,[query.event_id]),'root query admission');
  const skill = rootTool(at(403),'Skill','skill_id');
  check(exact(skill.input,['skill']) && skill.input.skill === 'workflow-authoring','native skill request');
  rootResult(at(404),skill.id);
  check(exact(at(404).payload.tool_use_result,['commandName','success']) && at(404).payload.tool_use_result.commandName === 'workflow-authoring'
    && at(404).payload.tool_use_result.success === true,'native skill result');
  const ref = at(405).payload;
  check(ref.isSynthetic === true && ref.parent_tool_use_id === null && ref.message.content.length === 1
    && ref.message.content[0].type === 'text' && hash(ref.message.content[0].text) === REFERENCE_SHA,'native synthetic authoring reference');
  const workflow = rootTool(at(408),'Workflow','tool_id');
  check(exact(workflow.input,['script']) && hash(workflow.input.script) === SCRIPT_SHA,'exact native parallel script/model inheritance');
  const launched = at(412).payload;
  taskLifecycle(at(412),'task_started');
  check(launched.type === 'system' && launched.subtype === 'task_started' && own('task_id',launched.task_id)
    && launched.task_type === 'local_workflow' && launched.tool_use_id === workflow.id && launched.workflow_name === 'p25-two-child-probe','native Workflow launch');
  rootResult(at(413),workflow.id);
  const launch = at(413).payload.tool_use_result;
  check(own('run_id',launch?.runId) && launch.taskId === launched.task_id && launch.taskType === 'local_workflow'
    && launch.status === 'async_launched' && launch.workflowName === launched.workflow_name,'native asynchronous launch result');
  const started = agents(at(415)), both = agents(at(417)), later = agents(at(435)), done = agents(at(436));
  check(childId(0)(started[0].agentId) && started[0].state === 'start' && started[1].state === 'start','initial child entries');
  const stateRank = {start:0,progress:1,done:2}, lastRank = [0,0], firstDone = [0,0];
  for (let seq = 397; seq <= 439; seq++) {
    const e = at(seq), p = e.payload;
    check(!(e.source === 'client' && p.type === 'user' && seq !== 397),'intervening human query');
    if (p.type === 'assistant' && Array.isArray(p.message?.content))
      check(!p.message.content.some(b => b.type === 'tool_use' && ![403,408].includes(seq)),'extra native dispatch');
    if (p.subtype === 'task_started') check(seq === 412,'extra native task');
    if (p.subtype !== 'task_progress') continue;
    event(e,'worker'); taskLifecycle(e,'task_progress');
    check(own('task_id',p.task_id) && own('tool_id',p.tool_use_id),'intermediate task owner');
    if (!Object.hasOwn(p,'workflow_progress')) continue; // aggregate progress supplies no child state
    const entries = agents(e);
    entries.forEach((a,i) => {
      check(Object.hasOwn(stateRank,a.state) && stateRank[a.state] >= lastRank[i]
        && (seq < 417 || childId(i)(a.agentId) && a.startedAt === both[i].startedAt)
        && a.queuedAt === both[i].queuedAt && a.promptPreview === both[i].promptPreview
        && (!Object.hasOwn(a,'durationMs') || a.durationMs === [5907,22498][i]),'intermediate child lifecycle identity/state');
      lastRank[i] = stateRank[a.state];
      if (a.state === 'done' && !firstDone[i]) firstDone[i] = seq;
    });
  }
  const end = at(420).payload;
  check(end.type === 'result' && end.subtype === 'success' && end.is_error === false && end.terminal_reason === 'completed'
    && end.stop_reason === 'end_turn' && own('query_id',end.user_message_uuid) && exact(end.origin,['kind']) && end.origin.kind === 'human','first parent native terminal');
  check([...all.values()].filter(e => +e.sequence_num >= 397 && +e.sequence_num < 420 && e.payload?.type === 'result'
    && own('query_id',e.payload.user_message_uuid)).length === 0,'earlier root terminal');
  const parentEnd = Date.parse(at(420).created_at);
  const children = both.map((a,i) => {
    const d = done[i], l = later[i];
    check(childId(i)(a.agentId) && a.state === 'start' && d.agentId === a.agentId && d.state === 'done'
      && l.agentId === a.agentId && l.state === (i ? 'progress' : 'done') && int(a.startedAt) && int(d.durationMs) && d.durationMs > 0
      && d.startedAt === a.startedAt && l.startedAt === a.startedAt && int(a.queuedAt) && a.queuedAt <= a.startedAt
      && d.queuedAt === a.queuedAt && l.queuedAt === a.queuedAt && a.startedAt < parentEnd
      && d.durationMs === [5907,22498][i] && int(d.lastProgressAt) && d.lastProgressAt > parentEnd
      && d.lastProgressAt <= Date.parse(at(436).created_at) && l.lastProgressAt >= a.lastProgressAt
      && (i ? l.lastProgressAt > parentEnd : l.durationMs === d.durationMs),'independent child lifecycle/order');
    check(d.promptPreview === a.promptPreview && l.promptPreview === a.promptPreview,'child prompt identity');
    if (!i) check(typeof d.resultPreview === 'string' && d.resultPreview === l.resultPreview
      && d.resultPreview.includes('P25-COWORK-WORKFLOW-UNAVAILABLE') && d.lastToolName === 'ToolSearch','explicit child A failed requested task');
    return { agent_id:a.agentId, label:a.label, model:a.model, start_ms:a.startedAt-base, final_progress_ms:d.lastProgressAt-base,
      duration_ms:d.durationMs, terminal_observed_ms:Date.parse(at(firstDone[i]).created_at)-base,
      after_parent_state:l.state, after_parent_progress_ms:l.lastProgressAt-base, terminal_state:d.state };
  });
  check(same(firstDone,[429,436]),'first native child terminal observations');
  const updated = at(438).payload, notification = at(439).payload;
  taskLifecycle(at(438),'task_updated'); taskLifecycle(at(439),'task_notification');
  check(updated.subtype === 'task_updated' && own('task_id',updated.task_id) && exact(updated.patch,['end_time','status'])
    && updated.patch.status === 'completed' && updated.patch.end_time >= children[1].final_progress_ms+base
    && notification.subtype === 'task_notification' && own('task_id',notification.task_id) && own('tool_id',notification.tool_use_id)
    && notification.status === 'completed','independent aggregate Workflow completion');
  const rec = { version:1,capture_contract:1,provider:'claude',bank_provider:'claude-cowork-browser',scenario:SCENARIO,
    source:'local-browser',privacy:'private_compact',model:MODEL,effort:null,claims:{...CLAIMS},
    source_pins:{...sourcePins},source_pin_set_sha256:pinSetDigest(sourcePins),consumed_source_sha256:consumedSourceDigest(files),source_digest_kind:'name_nul_bytes_nul',
    root:{session_id:scope.conversation_id,query_id:query.event_id,sdk_id:at(400).payload.session_id,task_id:launched.task_id,
      tool_id:workflow.id,skill_id:skill.id,run_id:launch.runId},children,script_sha256:SCRIPT_SHA,reference_sha256:REFERENCE_SHA,
    proofs:selected.map(e => ({seq:+e.sequence_num,producer:e.source,type:e.event_type,event_id:e.event_id,t_ms:Date.parse(e.created_at)-base})),
    bounds:{initial_range:[1,418],later_range:[417,916],overlap:[417,418],history_response_status:200,
      earlier_history_network_truncated:true,initial_history_network_truncated:false,
      parent_terminal_ms:parentEnd-base,retrieval_ms:readWall-base,file_saved_ms:scope.file_saved_at_ms-base,receipt_written_ms:scope.receipt_written_at_ms-base},
  };
  check(replayCoworkBrowserWorkflowHistoryCapture(rec).pass,'built compact schema'); return rec;
}

const TOP = ['version','capture_contract','provider','bank_provider','scenario','source','privacy','model','effort','claims',
  'source_pins','source_pin_set_sha256','consumed_source_sha256','source_digest_kind','root','children','script_sha256','reference_sha256','proofs','bounds'];
function replayCoworkBrowserWorkflowHistoryCapture(rec) { try {
  check(exact(rec,TOP) && rec.version === 1 && rec.capture_contract === 1 && rec.provider === 'claude'
    && rec.bank_provider === 'claude-cowork-browser' && rec.scenario === SCENARIO && rec.source === 'local-browser'
    && ['private_compact','sanitized_compact'].includes(rec.privacy) && rec.model === MODEL && rec.effort === null && same(rec.claims,CLAIMS),'closed capture/claim boundary');
  const clean = rec.privacy === 'sanitized_compact', names = clean ? SOURCE_NAMES.map((_,i) => `source_${i+1}`) : SOURCE_NAMES;
  check(exact(rec.source_pins,names) && Object.values(rec.source_pins).every(isDigest)
    && isDigest(rec.source_pin_set_sha256) && pinSetDigest(rec.source_pins) === rec.source_pin_set_sha256 && isDigest(rec.consumed_source_sha256)
    && rec.source_digest_kind === (clean ? 'hmac_name_nul_bytes_nul' : 'name_nul_bytes_nul')
    && isDigest(rec.script_sha256) && isDigest(rec.reference_sha256),'source provenance boundary');
  const id = x => typeof x === 'string' && (clean ? /^id_[a-f0-9]{32}$/ : /^[A-Za-z0-9_.:-]{1,200}$/).test(x);
  check(exact(rec.root,OWN_KEYS) && Object.values(rec.root).every(id) && new Set(Object.values(rec.root)).size === OWN_KEYS.length
    && (clean || same(Object.keys(rec.root),OWN_KEYS) && OWN_KEYS.every(k => own(k,rec.root[k]))),'root identities');
  check(Array.isArray(rec.proofs) && rec.proofs.length === SEQS.length,'native proof count');
  const TYPES = ['user','system','assistant','assistant','user','user','assistant','system','user','system','system','result','system','system','system','system','system'];
  const eventIds = new Set(); rec.proofs.forEach((p,i) => { check(exact(p,['seq','producer','type','event_id','t_ms']) && p.seq === SEQS[i]
    && p.producer === (i ? 'worker' : 'client') && p.type === TYPES[i] && id(p.event_id) && !eventIds.has(p.event_id) && int(p.t_ms)
    && (!i ? p.t_ms === 0 && p.event_id === rec.root.query_id : p.t_ms >= rec.proofs[i-1].t_ms),'typed proof order/identity'); eventIds.add(p.event_id); });
  const b = rec.bounds;
  check(exact(b,['initial_range','later_range','overlap','history_response_status','earlier_history_network_truncated','initial_history_network_truncated',
    'parent_terminal_ms','retrieval_ms','file_saved_ms','receipt_written_ms']) && same(b.initial_range,[1,418]) && same(b.later_range,[417,916])
    && same(b.overlap,[417,418]) && b.history_response_status === 200 && b.earlier_history_network_truncated === true
    && b.initial_history_network_truncated === false && [b.parent_terminal_ms,b.retrieval_ms,b.file_saved_ms,b.receipt_written_ms].every(int)
    && b.parent_terminal_ms === rec.proofs[11].t_ms && b.retrieval_ms > rec.proofs.at(-1).t_ms
    && b.file_saved_ms >= b.retrieval_ms && b.receipt_written_ms >= b.file_saved_ms,'retrospective bounds');
  check(Array.isArray(rec.children) && rec.children.length === 2,'two distinct native children');
  const ids = new Set(); rec.children.forEach((c,i) => {
    check(exact(c,['agent_id','label','model','start_ms','final_progress_ms','duration_ms','terminal_observed_ms','after_parent_state','after_parent_progress_ms','terminal_state'])
      && id(c.agent_id) && id(c.label) && !ids.has(c.agent_id) && !Object.values(rec.root).includes(c.agent_id)
      && c.model === MODEL && c.terminal_state === 'done' && c.after_parent_state === (i ? 'progress' : 'done')
      && [c.start_ms,c.final_progress_ms,c.duration_ms,c.terminal_observed_ms,c.after_parent_progress_ms].every(int)
      && c.duration_ms === [5907,22498][i] && c.start_ms < b.parent_terminal_ms && c.final_progress_ms > b.parent_terminal_ms
      && c.start_ms <= rec.proofs[10].t_ms && c.terminal_observed_ms === rec.proofs[i ? 14 : 12].t_ms && c.terminal_observed_ms >= c.final_progress_ms
      && c.after_parent_progress_ms >= c.start_ms && c.after_parent_progress_ms <= rec.proofs[13].t_ms
      && (i ? c.after_parent_progress_ms > b.parent_terminal_ms : c.after_parent_progress_ms === c.final_progress_ms)
      && (clean || childId(i)(c.agent_id) && c.label === CHILDREN[i][1]),'child own lifecycle/order'); ids.add(c.agent_id);
  });
  check(rec.children[0].label !== rec.children[1].label,'distinct child labels');
  return {pass:true,failures:[],native_child_background_work_observed:true,native_parent_early_done_observed:true,
    retrospective_browser_history:true,served_children_claim:false,served_completion_claim:false,served_feed:false,latency_claim:'none'};
} catch(e) { return {pass:false,failures:[e.message]}; } }
function sanitizeCoworkBrowserWorkflowHistoryCapture(rec) {
  check(rec?.privacy === 'private_compact' && replayCoworkBrowserWorkflowHistoryCapture(rec).pass,'valid private compact required');
  const secret = crypto.randomBytes(32), hmac = (kind,v) => crypto.createHmac('sha256',secret).update(`${kind}\0${v}`).digest('hex'), aliases = new Map();
  for (const v of [...Object.values(rec.root),...rec.children.flatMap(c => [c.agent_id,c.label]),...rec.proofs.map(p => p.event_id)]) aliases.set(v,`id_${hmac('identity',v).slice(0,32)}`);
  const rewrite = v => typeof v === 'string' ? aliases.has(v) ? aliases.get(v) : isDigest(v) ? hmac('digest',v) : v
    : Array.isArray(v) ? v.map(rewrite) : plain(v) ? Object.fromEntries(Object.entries(v).map(([k,x]) => [k,rewrite(x)])) : v;
  const out = rewrite(rec); out.privacy = 'sanitized_compact'; out.source_digest_kind = 'hmac_name_nul_bytes_nul';
  out.source_pins = Object.fromEntries(SOURCE_NAMES.map((n,i) => [`source_${i+1}`,out.source_pins[n]]));
  out.source_pin_set_sha256 = pinSetDigest(out.source_pins);
  check(replayCoworkBrowserWorkflowHistoryCapture(out).pass,'sanitized replay'); return out;
}
module.exports = { SCENARIO,CLAIMS,SOURCE_NAMES,SOURCE_PINS,consumedSourceDigest,buildCoworkBrowserWorkflowHistoryCapture,
  replayCoworkBrowserWorkflowHistoryCapture,sanitizeCoworkBrowserWorkflowHistoryCapture };
