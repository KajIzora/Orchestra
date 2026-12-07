'use strict';

// Native browser observation only. Metadata cannot certify tool input/result
// bodies, child model/effort, a served child collection, or a child question.
const crypto = require('node:crypto');
const { invalidAttribution, taskLifecycleFields, cleanResponseWitness } = require('../extensions/chat-watch/cowork-watch-signals');
const SCENARIO = 'native-ordered-child-permission-browser';
const SOURCE_PINS = Object.freeze({
  'resume-cowork-child-arm.json': '87926ffda2d0da97f321809fcb41e86b1e070c517bcc94cbf5bcc9a38825b549',
  'resume-cowork-child-send-bounds.json': '8859f9acd917f71c63d6ce8c89d82486f429283453ae8961d2219998ce0df353',
  'resume-cowork-child-approval-bounds.json': 'ccb060389d18c65b6cb9cedc8e86f6e87d6664ceb8a455dfd8961a92f2087c58',
  'resume-cowork-child-fixture.json': '8acf061ee446dad26da5df53575757b68944b03965c7fdc9bd0aa743670eba54',
  'resume-cowork-child-flags.json': '1b6314647d72b7475b66a84e66f9a7f05978828514baf9b7485c7a58d9b7784d',
  'resume-cowork-child-source-final.json': 'c467d8c6a97858a117ef56e520432a20d6ce0c2ca9a677fb0ef2f7edd4af7f7c',
  'resume-cowork-child-permission-gate.txt': 'c7a434038fcae7d15e5337221efac118f1d28fa29fc1afea6eed19a9281f5c97',
  'resume-cowork-child-permission-gate-reload.txt': '9e4c9dc38cf76a13a5264df0ec16960670882194edb8b01e35f525a87e1efba0',
  'resume-cowork-child-gate-now.txt': '73d88e3ebbc772ad6583bca0bc73965adaff29b6e3cf8ed9156438c1335c81ba',
  'resume-cowork-child-approved.txt': 'a6447aa42f2d33a216cfb7c2de6ff97ede790643ba9c8fc8fe91cf18d6f8adaf',
  'resume-cowork-child-final-full.txt': '6e1f55d815dc7895f4a804e44457c5d38dc3a4c20e5e4c88a220e73197816d3b',
  'resume-cowork-child-cards.txt': '97856f7b333070e26f4a3ed27a3f4f0164aa985888a4d60150514681999d4697',
  'resume-cowork-child-verifier.txt': 'fe689f1fdf25883e9440b7cec96608522ca1c1455816f95dc0a1d0fc2012c7a0',
  'resume-cowork-child-rows-final.json': 'e2c9bbe40704528b48bb3bf6ce13dd9866dcfd06735bc04678b8d72dba9767b4',
  'resume-cowork-both-private-reload-rows.json': '9dc1af0bf4952a64e3500083a6f535f230cbae51bf1e0e72fed72983d791c897',
});
const SOURCE_NAMES = Object.freeze(Object.keys(SOURCE_PINS));
const UNRELATED_ROOT_SHA256 = 'c1162e744482048db6b75182a257e84ac03997b89963a7a547fc153424643634';
const ID = /^[A-Za-z0-9_.:-]{1,200}$/, SHA = /^[a-f0-9]{64}$/, SESSION = /^cse_[A-Za-z0-9]{1,160}$/;
const NAMES = ['P25 browser folder helper', 'P25 browser ordered verifier'];
const PERMISSION = 'mcp__remote-devices__device_request_folder_access';
const REASON = 'Disposable Orchestra browser child permission test; synthetic text only';
const MARKER = 'P25-BROWSER-ORDERED-CHILDREN-DONE';
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && same(Object.keys(value).sort(), [...keys].sort());
const fail = reason => { throw new Error(`Cowork browser ordered child permission refusal: ${reason}`); };
const one = (items, label) => { if (items.length !== 1) fail(`one ${label} required`); return items[0]; };
const pinsDigest = pins => hash(SOURCE_NAMES.map(name => `${name}\0${pins[name]}\n`).join(''));
function consumedSourceDigest(files) {
  if (!exact(files, SOURCE_NAMES) || SOURCE_NAMES.some(name => !Buffer.isBuffer(files[name]))) fail('exact source bytes required');
  return pinsDigest(Object.fromEntries(SOURCE_NAMES.map(name => [name, hash(files[name])])));
}

function assertAttribution(event, sdk, query, owner, requireSDK = true) {
  const p = event.payload;
  if (!p || invalidAttribution(event) || invalidAttribution(p) || event.event_id !== p.uuid || event.event_type !== p.type
    || requireSDK && p.session_id !== sdk) fail(`native UUID/role/refusal/SDK differs at ${event.sequence_num}`);
  for (const [key, value] of Object.entries({ session_id: sdk, user_message_uuid: query,
    user_message_uuids: [query], parent_tool_use_id: owner })) {
    if (Object.hasOwn(p, key) && !same(p[key], value)) fail('stated native query/SDK/owner differs');
    if (Object.hasOwn(p, 'patch')) {
      if (!p.patch || typeof p.patch !== 'object' || Array.isArray(p.patch) || invalidAttribution(p.patch)) fail('invalid native patch');
      if (Object.hasOwn(p.patch, key) && !same(p.patch[key], value)
        || Object.hasOwn(p, key) && Object.hasOwn(p.patch, key) && !same(p[key], p.patch[key])) fail('native patch join conflict');
    }
  }
  if (p.patch && Object.hasOwn(p.patch, 'uuid') && p.patch.uuid !== event.event_id) fail('native patch UUID conflict');
  if (p.patch && (Object.hasOwn(p.patch, 'type') && p.patch.type !== p.type
    || Object.hasOwn(p.patch, 'subtype') && p.patch.subtype !== p.subtype
    || Object.hasOwn(p.patch, 'source') && p.patch.source !== event.source)) fail('native patch role conflict');
  for (const v of [p.request, p.response, p.response?.response].filter(Boolean)) {
    if (invalidAttribution(v)) fail('native nested control refusal');
    for (const [key, value] of Object.entries({ uuid: event.event_id, session_id: sdk,
      user_message_uuid: query, user_message_uuids: [query], parent_tool_use_id: owner }))
      if (Object.hasOwn(v, key) && !same(v[key], value)) fail('native nested control attribution differs');
  }
}

function nativeProof(log, arm, send, approval) {
  if (!exact(arm, ['ok', 'arm']) || arm.ok !== true || !exact(arm.arm,
    ['surface', 'conversation_id', 'body_opt_in', 'armed_at_ms', 'expires_at_ms'])
    || arm.arm.surface !== 'cowork' || arm.arm.conversation_id !== send.conversation_id || arm.arm.body_opt_in !== false
    || !Number.isSafeInteger(arm.arm.armed_at_ms) || !Number.isSafeInteger(arm.arm.expires_at_ms)
    || arm.arm.armed_at_ms > send.send_at_ms || !exact(log, ['arm', 'envelopes']) || !same(log.arm, arm.arm)
    || !Array.isArray(log.envelopes) || log.envelopes.length !== 51) fail('owned metadata arm/source scope differs');
  const bySequence = new Map(), byID = new Map(); let previous = -Infinity;
  for (const row of log.envelopes) {
    const b = row.body, at = Date.parse(row.serverTimestamp);
    if (invalidAttribution(row) || invalidAttribution(b) || !Number.isFinite(at) || at <= previous
      || at < arm.arm.armed_at_ms || at > arm.arm.expires_at_ms || row.surface !== 'cowork'
      || !same(row.conversation_ids, [send.conversation_id]) || b?.provider !== 'claude' || b.tab_id !== send.tab_id
      || b.session_id !== send.conversation_id || b.url !== `https://claude.ai/cowork/${send.conversation_id}`
      || typeof b.history !== 'boolean' || !Array.isArray(b.events)) fail('native source envelope identity/time differs');
    const witness = cleanResponseWitness(b.response_witness);
    if (b.events.length && (b.event_source !== `https://claude.ai/v1/code/sessions/${send.conversation_id}/events${b.history ? '' : '/stream'}`
      || !witness || witness.invalid_queries || witness.incomplete_source === true || witness.other_query_at !== null && witness.other_query_at >= send.send_at_ms
      || witness.through_sequence === null || b.events.some(e => BigInt(e.sequence_num) > BigInt(witness.through_sequence)))) fail('native endpoint/refusal witness differs');
    for (const e of b.events) {
      if (!ID.test(e.event_id || '') || !/^[1-9][0-9]*$/.test(e.sequence_num || '') || !['client', 'worker'].includes(e.source)
        || !Number.isFinite(Date.parse(e.created_at)) || Date.parse(e.created_at) < arm.arm.armed_at_ms || Date.parse(e.created_at) > at
        || invalidAttribution(e) || invalidAttribution(e.payload)) fail('invalid native source row/time');
      if (byID.has(e.event_id) && byID.get(e.event_id) !== e.sequence_num) fail('native event ID reused');
      const prior = bySequence.get(e.sequence_num);
      if (prior && !same(prior, e)) fail('conflicting repeated native sequence');
      bySequence.set(e.sequence_num, e); byID.set(e.event_id, e.sequence_num);
    }
    previous = at;
  }
  const all = [...bySequence.values()].sort((a, b) => Number(a.sequence_num) - Number(b.sequence_num));
  const query = one(all.filter(e => e.source === 'client' && e.payload.type === 'user' && e.payload.shouldQuery !== false), 'fresh native query');
  if (query.payload.shouldQuery === false || query.payload.parent_tool_use_id !== null || query.payload.session_id !== send.conversation_id
    || Date.parse(query.created_at) < send.send_at_ms || Date.parse(query.created_at) - send.send_at_ms > 5000) fail('fresh browser send/native query drift');
  assertAttribution(query, send.conversation_id, query.event_id, null);
  const events = all.filter(e => Number(e.sequence_num) >= Number(query.sequence_num));
  if (events.some((e, i) => i && Date.parse(e.created_at) < Date.parse(events[i - 1].created_at))) fail('native current event time order differs');
  const init = one(events.filter(e => e.payload.type === 'system' && e.payload.subtype === 'init'), 'current native init');
  const sdk = init.payload.session_id;
  if (!ID.test(sdk || '') || init.stats?.model !== 'claude-sonnet-5') fail('parent native model/SDK missing');
  const anchor = one(events.filter(e => e.payload.type === 'assistant' && e.payload.user_message_uuid === query.event_id
    && same(e.payload.user_message_uuids, [query.event_id])), 'explicit query/SDK anchor');
  if (!(+query.sequence_num < +init.sequence_num && +init.sequence_num < +anchor.sequence_num)) fail('native current query/SDK order differs');
  const tools = events.flatMap(e => Array.isArray(e.payload.message?.content)
    ? e.payload.message.content.filter(b => b.type === 'tool_use').map(block => ({ event: e, block })) : []);
  if (new Set(tools.map(t => t.block.id)).size !== tools.length) fail('native tool ID reused');
  const agents = tools.filter(t => t.block.name === 'Agent');
  if (agents.length !== 2 || agents.some(t => t.event.payload.parent_tool_use_id !== null)) fail('two root-owned Agent launches required');
  const permitted = ['Agent', 'ToolSearch', 'mcp__remote-devices__get_device_info', 'mcp__remote-devices__device_list_dir', PERMISSION];
  if (tools.some(t => !permitted.includes(t.block.name))) fail('unexpected command/question/background tool');
  const childIDs = agents.map(a => a.block.id), permissionTool = one(tools.filter(t => t.block.name === PERMISSION), 'child folder tool');
  if (permissionTool.event.payload.parent_tool_use_id !== childIDs[0]) fail('permission tool is not first child-owned');
  const gate = one(events.filter(e => e.payload.type === 'control_request' && e.payload.request?.subtype === 'can_use_tool'), 'native permission gate');
  const g = gate.payload, request = g.request;
  if (!ID.test(g.request_id || '') || request.tool_name !== PERMISSION || request.tool_use_id !== permissionTool.block.id
    || Object.hasOwn(request, 'requires_user_interaction') && request.requires_user_interaction !== true
    || +gate.sequence_num > +permissionTool.event.sequence_num
    || Date.parse(gate.created_at) >= approval.approval_at_ms || Date.parse(permissionTool.event.created_at) >= approval.approval_at_ms) fail('native gate/tool join differs');
  const clear = one(events.filter(e => e.payload.type === 'control_response' && e.payload.response?.request_id === g.request_id), 'actual native client allowance');
  const r = clear.payload.response;
  for (const layer of [clear.payload, r, r?.response])
    if (!layer || Object.hasOwn(layer, 'is_error') && layer.is_error !== false) fail('native allowance error/refusal flag differs');
  if (r.subtype !== 'success' || r.response?.behavior !== 'allow' || r.response.toolUseID !== permissionTool.block.id
    || r.response.tool_name !== PERMISSION || Date.parse(clear.created_at) < approval.approval_at_ms
    || Date.parse(clear.created_at) - approval.approval_at_ms > 5000) fail('native actual approval differs');
  const resultFor = tool => one(events.filter(e => e.payload.type === 'user' && Array.isArray(e.payload.message?.content)
    && e.payload.message.content.some(b => b.type === 'tool_result' && b.tool_use_id === tool)), 'native tool handback');
  const permissionResult = resultFor(permissionTool.block.id), childProofs = [];
  const chain = [query, init, anchor];
  for (const [i, agent] of agents.entries()) {
    const start = one(events.filter(e => e.payload.type === 'system' && e.payload.subtype === 'task_started'
      && e.payload.tool_use_id === agent.block.id), 'native Agent task start');
    const taskID = start.payload.task_id;
    if (!ID.test(taskID || '') || start.payload.task_type !== 'local_agent' || start.payload.is_backgrounded !== false) fail('native foreground Agent task differs');
    const inner = one(events.filter(e => e.payload.type === 'user' && e.payload.parent_tool_use_id === agent.block.id
      && Array.isArray(e.payload.message?.content) && e.payload.message.content.length === 0), 'native child dispatch');
    const updated = one(events.filter(e => e.payload.type === 'system' && e.payload.subtype === 'task_updated' && e.payload.task_id === taskID), 'native child task update');
    const notified = one(events.filter(e => e.payload.type === 'system' && e.payload.subtype === 'task_notification' && e.payload.task_id === taskID), 'native child task completion');
    for (const e of [start, updated, notified]) {
      // Only task_updated has an admitted native patch contract. A start or
      // notification patch must not hide contrary task lifecycle facts.
      if (e !== updated && Object.hasOwn(e.payload, 'patch')) fail('unsupported native start/notification patch');
      const flat = taskLifecycleFields(e.payload);
      if (!flat || invalidAttribution(flat) || flat.task_id !== taskID
        || Object.hasOwn(flat, 'tool_use_id') && flat.tool_use_id !== agent.block.id
        || Object.hasOwn(flat, 'task_type') && flat.task_type !== 'local_agent'
        || Object.hasOwn(flat, 'is_backgrounded') && flat.is_backgrounded !== false
        || e !== start && flat.status !== 'completed') fail('native task patch/terminal joins differ');
    }
    if (notified.payload.tool_use_id !== agent.block.id) fail('native task notification must bind Agent');
    const handback = resultFor(agent.block.id);
    if (handback.payload.parent_tool_use_id !== null) fail('native Agent result is not parent-owned');
    const childChain = [agent.event, start, inner, updated, notified, handback];
    if (childChain.some((e, n) => n && +e.sequence_num <= +childChain[n - 1].sequence_num)) fail('native Agent dispatch/handback order differs');
    childProofs.push({ child_id: agent.block.id, task_id: taskID, label: NAMES[i], start, handback, chain: childChain });
    chain.push(...childChain);
  }
  if (+childProofs[0].handback.sequence_num >= +childProofs[1].chain[0].sequence_num
    || childProofs[0].task_id === childProofs[1].task_id) fail('first child must close before second dispatch');
  const terminal = one(events.filter(e => e.payload.type === 'result'), 'current parent terminal');
  if (terminal.payload.subtype !== 'success' || terminal.payload.terminal_reason !== 'completed' || terminal.payload.stop_reason !== 'end_turn'
    || terminal.payload.is_error !== false || terminal.payload.terminal_origin !== 'human' || Object.hasOwn(terminal.payload, 'origin')
    || terminal.payload.user_message_uuid !== query.event_id || !same(terminal.payload.user_message_uuids, [query.event_id])
    || +terminal.sequence_num !== +events.at(-1).sequence_num || +terminal.sequence_num <= +childProofs[1].handback.sequence_num) fail('exact current native parent terminal differs');
  if (!(+childProofs[0].chain[2].sequence_num < +gate.sequence_num && +gate.sequence_num < +clear.sequence_num
    && +clear.sequence_num < +permissionResult.sequence_num && +permissionResult.sequence_num < +childProofs[0].chain[3].sequence_num)) fail('child permission lifecycle order differs');
  for (const e of events) {
    const p = e.payload, childOwned = p.parent_tool_use_id && childIDs.includes(p.parent_tool_use_id);
    const owner = e === gate || e === clear ? childIDs[0] : childOwned ? p.parent_tool_use_id : null;
    assertAttribution(e, e === query ? send.conversation_id : sdk, query.event_id, owner,
      e !== gate && p.type !== 'control_response' && e.source === 'worker');
    if (e.source !== (e === query || e === clear || p.type === 'control_request' && p.request?.subtype === 'mcp_set_servers' ? 'client' : 'worker')) fail('consumed native source role differs');
    if (p.parent_tool_use_id && !childIDs.includes(p.parent_tool_use_id)) fail('foreign child parent');
    for (const block of p.message?.content || []) {
      if (invalidAttribution(block) || !['tool_use', 'tool_result'].includes(block.type)
        || block.type === 'tool_use' && !exact(block, ['type', 'id', 'name'])
        || block.type === 'tool_result' && (!Object.keys(block).every(k => ['type', 'tool_use_id', 'is_error'].includes(k))
          || Object.hasOwn(block, 'is_error') && block.is_error !== false)) fail('native projected block/refusal/body differs');
      if (block.type === 'tool_result' && !tools.some(t => t.block.id === block.tool_use_id)) fail('unowned native tool result');
    }
    if (p.message?.content && new Set(p.message.content.map(b => b.id || b.tool_use_id)).size !== p.message.content.length) fail('duplicate native tool block');
    if (p.type === 'assistant' && tools.some(t => t.event === e && t.block.name !== 'Agent') && p.parent_tool_use_id !== childIDs[0]) fail('unexpected parent/second-child tool');
  }
  // Every retained inner tool must close with the same SDK and parent; no
  // foreground Agent launch acknowledgment can stand in for these closures.
  for (const t of tools) {
    const result = resultFor(t.block.id);
    if (+result.sequence_num <= +t.event.sequence_num || result.payload.parent_tool_use_id !== t.event.payload.parent_tool_use_id) fail('owned native tool close differs');
  }
  chain.push(gate, permissionTool.event, clear, permissionResult, terminal);
  const selected = [...new Map(chain.map(e => [e.event_id, e])).values()].sort((a, b) => +a.sequence_num - +b.sequence_num);
  return { query, sdk, childProofs, gate, clear, permissionTool, permissionResult, terminal,
    proofs: selected.map(e => ({ sequence: +e.sequence_num, event_sha256: hash(e.event_id), source: e.source, type: e.payload.type,
      subtype: e.payload.subtype || null, query_id: query.event_id, worker_id: sdk,
      task_id: e.payload.task_id || null,
      tool_id: e.payload.tool_use_id || e.payload.message?.content?.[0]?.id || e.payload.message?.content?.[0]?.tool_use_id
        || e.payload.request?.tool_use_id || e.payload.response?.response?.toolUseID || null,
      request_id: ['control_request', 'control_response'].includes(e.payload.type) ? e.payload.request_id || e.payload.response?.request_id || null : null,
      owner: e.payload.parent_tool_use_id || (e === gate || e === clear ? childIDs[0] : null) })) };
}

function parseAX(text, diff = false) {
  if (typeof text !== 'string') fail('AX source missing');
  const rows = [], stack = [], ids = new Set();
  for (const raw of text.split('\n')) {
    const line = diff && /^[+~]/.test(raw) ? raw.slice(1) : raw;
    const m = /^(\t*)(\d+) (.*)$/.exec(line); if (!m) continue;
    if (ids.has(m[2])) fail('duplicate AX node identity'); ids.add(m[2]);
    const depth = m[1].length;
    while (stack.length && rows[stack.at(-1)].depth >= depth) stack.pop();
    const match = /^(AXWebArea|pop up button|tab group|tab|text entry area|container|button|heading|text)(?: |$)(.*)$/.exec(m[3]);
    const rawValue = match?.[2] || m[3], value = rawValue.replace(/^\([^)]*\) /, '').replace(/^Description: /, '')
      .replace(/, ID:.*$/, '').replace(/, Secondary Actions:.*$/, '');
    rows.push({ id: m[2], depth, role: match?.[1] || 'other', value, rawValue, parent: stack.at(-1) ?? null }); stack.push(rows.length - 1);
  }
  return rows;
}
function unique(rows, role, value) { return one(rows.map((r, i) => ({ ...r, i })).filter(r => r.role === role && r.value === value), `owned AX ${role} ${value}`); }
function endOf(rows, i) { let end = i + 1; while (end < rows.length && rows[end].depth > rows[i].depth) end++; return end; }
function inside(rows, node, parent) { return node.i > parent.i && node.i < endOf(rows, parent.i); }
function header(text, send, title = 'P25 Cowork parallel root - Claude') {
  if (!text.startsWith(`Browser tab: ${send.tab_id}, Title: "${title}", URL: "https://claude.ai/cowork/${send.conversation_id}".\n`)) fail('owned browser AX tab/title/route differs');
}
function fullAX(text, send, title) {
  header(text, send, title); if (text.includes('The following is a diff')) fail('full native AX required');
  // During the retained reload the browser title is briefly "Claude" while
  // the AX root already identifies the exact owned task.
  const rows = parseAX(text), root = unique(rows, 'AXWebArea', `P25 Cowork parallel root - Claude, URL: claude.ai/cowork/${send.conversation_id}`);
  if (root.i !== 0 || root.depth !== 0 || endOf(rows, 0) !== rows.length || rows.filter(r => r.role === 'AXWebArea').length !== 1) fail('one AX root must own all consumed facts');
  return rows;
}
function diffAX(text, send) {
  header(text, send);
  if (!text.includes('The following is a diff from the previous accessibility tree') || !/^Removed element IDs: [0-9, -]+$/m.test(text)) fail('native diff provenance missing');
  const rows = parseAX(text, true);
  if (!rows.length || rows.some(r => r.depth < 5 || r.role === 'AXWebArea')) fail('foreign AX root in native diff');
  return rows;
}
function gateAX(rows, send, fixture, diff = false) {
  const chat = unique(rows, 'container', 'Chat messages'), current = unique(rows, 'container', 'Message 17 of 18');
  const prompt = unique(rows, 'text', send.prompt), stream = unique(rows, 'container', 'Currently streaming message');
  if (!inside(rows, current, chat) || !inside(rows, prompt, current) || stream.i !== endOf(rows, current.i)
    || stream.depth !== current.depth || rows[stream.i].parent !== rows[current.i].parent || endOf(rows, stream.i) !== endOf(rows, chat.i)) fail('gate UI current-turn/stream ancestry differs');
  for (const [role, value] of [['button', NAMES[0]], ['button', `${NAMES[0]} 4 steps`]]) {
    if (!inside(rows, unique(rows, role, value), stream)) fail('pending named child not owned by current stream');
  }
  if (rows.some(r => r.role === 'tab' && r.value.includes(NAMES[1]) || r.role === 'button' && r.value === NAMES[1])) fail('second child already present before allowance');
  const form = unique(rows, 'text', 'Claude would like to add this folder to the session:');
  const folder = unique(rows, 'text', fixture.path), reason = unique(rows, 'text', REASON);
  const add = unique(rows, 'button', 'Add folder'), decline = unique(rows, 'button', 'Not now');
  for (const row of [form, folder, reason, add, decline]) {
    if (row.i < endOf(rows, chat.i) || row.depth !== chat.depth || row.parent !== chat.parent) fail('real folder approval controls must be outside transcript, with exact common owner');
  }
  if (!(form.i < folder.i && folder.i < reason.i && reason.i < decline.i && decline.i < add.i)) fail('native permission form order differs');
  for (const value of ['Model: Sonnet 5 Low', 'Manual']) if (inside(rows, unique(rows, 'pop up button', value), chat)) fail('model/permission control cannot be transcript content');
  unique(rows, 'button', 'Stop response');
  if (!diff) unique(rows, 'text', 'Claude Desktop (macOS), Connected');
  return { add, chat, stream };
}

function uiProofs(files, send, fixture) {
  const text = name => files[name].toString('utf8');
  const gateRows = fullAX(text('resume-cowork-child-permission-gate.txt'), send); gateAX(gateRows, send, fixture);
  // The post-reload gate is an explicitly disclosed diff, not a second full AX.
  fullAX(text('resume-cowork-child-permission-gate-reload.txt'), send, 'Claude');
  const gateNow = gateAX(diffAX(text('resume-cowork-child-gate-now.txt'), send), send, fixture, true);
  const approved = text('resume-cowork-child-approved.txt'); header(approved, send);
  if (!approved.includes('The following is a diff from the previous accessibility tree')
    || !approved.endsWith(`The focused UI element is ${gateNow.add.id} button Add folder`)) fail('real approval focus/control binding differs');
  if (parseAX(approved, true).some(r => r.depth < 5 || r.role === 'AXWebArea')) fail('foreign approval AX root');
  const rows = fullAX(text('resume-cowork-child-final-full.txt'), send), chat = unique(rows, 'container', 'Chat messages');
  const current = unique(rows, 'container', 'Message 17 of 18'), response = unique(rows, 'container', 'Message 18 of 18');
  if (!inside(rows, current, chat) || !inside(rows, unique(rows, 'text', send.prompt), current)
    || response.i !== endOf(rows, current.i) || response.depth !== current.depth || response.parent !== current.parent
    || endOf(rows, response.i) !== endOf(rows, chat.i)) fail('final current native response ancestry differs');
  const group = unique(rows, 'button', 'Ran 2 agents');
  if (!inside(rows, group, response) || !inside(rows, unique(rows, 'text', MARKER), response)
    || rows.some(r => r.role === 'button' && r.value === 'Stop response' || r.role === 'container' && r.value === 'Currently streaming message'
      || r.role === 'button' && r.value === 'Add folder')) fail('native final phase differs');
  for (const value of ['Model: Sonnet 5 Low', 'Manual']) if (inside(rows, unique(rows, 'pop up button', value), chat)) fail('final model/permission control cannot be transcript content');
  const cards = diffAX(text('resume-cowork-child-cards.txt'), send), changed = unique(cards, 'button', 'Ran 2 agents');
  if (changed.id !== group.id || changed.depth !== group.depth || !changed.rawValue.startsWith('(expanded) ')) fail('grouped native card diff not tied to final response');
  const panel = one(cards.map((r, i) => ({ ...r, i })).filter(r => r.role === 'container' && r.depth === group.depth), 'owned group panel');
  if (panel.i !== changed.i + 1) fail('group panel topology differs');
  const tabs = unique(cards, 'tab group', 'Parallel agents'), first = unique(cards, 'tab', `${NAMES[0]} 4 steps, Value: 0`), second = unique(cards, 'tab', `${NAMES[1]} Done, Value: 0`);
  if (cards.filter((r, i) => r.role === 'tab' && i > panel.i && i < endOf(cards, panel.i)).length !== 2) fail('owned native Agent group must contain exactly two child tabs');
  if (!inside(cards, tabs, panel) || !inside(cards, first, tabs) || !inside(cards, second, tabs)
    || first.depth !== second.depth || first.parent !== second.parent || first.i >= second.i) fail('named ordered child tabs not owned by current group');
  const verifier = text('resume-cowork-child-verifier.txt'); header(verifier, send);
  if (!verifier.includes('The following is a diff from the previous accessibility tree')) fail('native verifier diff missing');
  const vr = parseAX(verifier, true), selected = unique(vr, 'tab', `${NAMES[1]} Done, Value: 1`), body = unique(vr, 'container', `${NAMES[1]} Done`);
  if (vr.some(r => r.depth < 5 || r.role === 'AXWebArea')) fail('foreign verifier AX root');
  if (selected.id !== second.id || selected.depth !== second.depth || !selected.rawValue.startsWith('(selected, ')
    || body.depth !== panel.depth + 1 || !verifier.endsWith(`The focused UI element is ${second.id} tab (selected, settable, boolean) ${NAMES[1]} Done, Value: 1`)) fail('same named second-child selection differs');
  return ['permission_full_native_ax', 'permission_diff_after_owned_reload', 'operator_add_folder_focus',
    'parent_final_full_native_ax', 'grouped_named_cards_diff', 'same_second_child_selected_done'];
}

function apiProof(before, after, send, proof) {
  const get = (packet, cid) => one((packet?.items || []).filter(r => r.surface === 'cowork' && r.conversation_id === cid), 'exact observed API native root');
  const b = get(after, send.conversation_id), old = get(before, send.conversation_id);
  if (b.provider !== 'claude' || b.tab_id !== send.tab_id || b.url !== `https://claude.ai/cowork/${send.conversation_id}`
    || b.source_available !== true || b.native_state !== 'done' || b.native_turn_id !== proof.query.event_id
    || b.native_turn_sequence !== proof.query.sequence_num || b.native_sequence !== proof.terminal.sequence_num
    || b.native_terminal_event_id !== proof.terminal.event_id || b.open_tool_count !== 0 || !same(b.pending_gates, [])
    || b.completion_signal !== true || b.generating !== false || b.needs_input !== false || b.cancel_signal !== false
    || invalidAttribution(b) || old.provider !== 'claude' || old.tab_id !== send.tab_id || old.url !== b.url || old.source_available !== true
    || old.native_state !== 'done' || old.native_turn_id === b.native_turn_id || +old.native_sequence >= +proof.query.sequence_num) fail('API native root completion/current query differs');
  // The unrelated owned root (the test account's earlier Workflow conversation) is pinned by the SHA-256 of its session id,
  // never shipped as text.
  const pinnedRoot = packet => one((packet?.items || []).filter(r => r.surface === 'cowork' && typeof r.conversation_id === 'string'
    && hash(r.conversation_id) === UNRELATED_ROOT_SHA256), 'exact observed API native root');
  const a = pinnedRoot(before), finalA = pinnedRoot(after), aID = a.conversation_id;
  if (a.provider !== 'claude' || finalA.provider !== 'claude' || a.url !== `https://claude.ai/cowork/${aID}` || finalA.url !== a.url
    || invalidAttribution(a) || invalidAttribution(finalA) || a.tab_id === send.tab_id || finalA.tab_id !== a.tab_id || a.native_state !== 'done' || finalA.native_state !== 'done'
    || a.native_turn_id !== finalA.native_turn_id || a.native_sequence !== finalA.native_sequence
    || a.source_available !== true || finalA.source_available !== true || a.open_tool_count !== 0 || finalA.open_tool_count !== 0
    || !same(a.pending_gates, []) || !same(finalA.pending_gates, [])) fail('unrelated owned root did not stay independently done');
}

function buildCoworkBrowserOrderedChildPermissionCapture({ sourceFiles, sourcePins = SOURCE_PINS } = {}) {
  consumedSourceDigest(sourceFiles);
  if (!exact(sourcePins, SOURCE_NAMES) || SOURCE_NAMES.some(name => !SHA.test(sourcePins[name]) || hash(sourceFiles[name]) !== sourcePins[name])) fail('native source byte pin differs');
  const json = name => JSON.parse(sourceFiles[name].toString('utf8'));
  const send = json('resume-cowork-child-send-bounds.json'), approval = json('resume-cowork-child-approval-bounds.json'), fixture = json('resume-cowork-child-fixture.json');
  if (!exact(send, ['send_at_ms', 'tab_id', 'browser_id', 'extension_instance', 'conversation_id', 'model', 'effort', 'permission_mode', 'prompt'])
    || !SESSION.test(send.conversation_id || '') || !Number.isSafeInteger(send.tab_id) || !Number.isSafeInteger(send.send_at_ms)
    || !ID.test(send.browser_id || '') || !ID.test(send.extension_instance || '') || send.model !== 'Sonnet 5' || send.effort !== 'Low'
    || send.permission_mode !== 'Manual' || typeof send.prompt !== 'string' || !send.prompt.startsWith('Please delegate two small tests in order, using Sonnet 5 Low for both children. ')
    || !NAMES.every(name => send.prompt.includes(`"${name}"`)) || !send.prompt.includes(MARKER)) fail('owned browser send/model/permission bounds differs');
  if (!exact(fixture, ['path', 'file', 'sha256', 'disposable']) || fixture.disposable !== true || fixture.file !== 'synthetic.txt'
    || !/^\/Users\/(?!(?:\.|\.\.)\/)[A-Za-z0-9._-]+\/P25BrowserChildConsent-[A-Za-z0-9]+$/.test(fixture.path || '') || !SHA.test(fixture.sha256 || '') || !send.prompt.includes(fixture.path)) fail('exact disposable folder fixture differs');
  if (!exact(approval, ['approval_at_ms', 'tab_id', 'conversation_id', 'control', 'folder', 'scope', 'synthetic_only', 'model_command_card'])
    || approval.tab_id !== send.tab_id || approval.conversation_id !== send.conversation_id || approval.folder !== fixture.path || approval.control !== 'Add folder'
    || approval.scope !== 'this-session-only' || approval.synthetic_only !== true || approval.model_command_card !== false
    || !Number.isSafeInteger(approval.approval_at_ms) || approval.approval_at_ms <= send.send_at_ms) fail('real scoped folder approval bounds differs');
  const flags = json('resume-cowork-child-flags.json'), profile = one((flags.snapshots || []).filter(s => s.profile === 'Profile 6'), 'owned disposable browser profile flags');
  if (flags.ok !== true || flags.eligible_profile !== 'Profile 6' || profile.flags?.taskAppChatWatchApiBase !== 'http://127.0.0.1:47823'
    || profile.flags.taskAppChatWatchStreamBody !== false || profile.flags.taskAppChatWatchSendPromptPreviews !== false
    || profile.flags.taskAppChatWatchDriver !== false || profile.flags.taskAppChatWatchStreamSignals !== true || profile.flags.taskAppChatWatchDevOnly !== true) fail('private no-body native observer flags differ');
  const proof = nativeProof(json('resume-cowork-child-source-final.json'), json('resume-cowork-child-arm.json'), send, approval);
  const ui = uiProofs(sourceFiles, send, fixture);
  apiProof(json('resume-cowork-both-private-reload-rows.json'), json('resume-cowork-child-rows-final.json'), send, proof);
  const rec = { version: 1, capture_contract: 1, provider: 'claude', bank_provider: 'claude-cowork-browser', scenario: SCENARIO,
    source: 'local-browser', privacy: 'private_compact', model: 'claude-sonnet-5', effort: 'low', recorded_at: proof.terminal.created_at,
    raw_source_sha256: { ...sourcePins }, consumed_source_sha256: consumedSourceDigest(sourceFiles), session_id: send.conversation_id,
    query_id: proof.query.event_id, worker_id: proof.sdk, folder_sha256: hash(fixture.path), fixture_sha256: fixture.sha256,
    children: proof.childProofs.map(p => ({ child_id: p.child_id, task_id: p.task_id, label: p.label, task_type: 'local_agent', background: false,
      dispatch_sequence: +p.chain[0].sequence_num, task_start_sequence: +p.start.sequence_num, task_terminal_sequence: +p.chain[4].sequence_num,
      handback_sequence: +p.handback.sequence_num })),
    permission: { child_id: proof.childProofs[0].child_id, tool_id: proof.permissionTool.block.id, request_id: proof.gate.payload.request_id,
      tool_name: PERMISSION, gate_sequence: +proof.gate.sequence_num, tool_sequence: +proof.permissionTool.event.sequence_num,
      allowance_sequence: +proof.clear.sequence_num, result_sequence: +proof.permissionResult.sequence_num, scope: 'this-session-only', operator_control: 'Add folder' },
    structural_proofs: proof.proofs, parent_terminal_sequence: +proof.terminal.sequence_num, ui_phases: ui,
    basic_child_attribution_claim: true, ordered_children_claim: true, child_permission_claim: true,
    query_source: 'owned_browser_send_and_metadata_endpoint', source_scope: 'metadata_only_selected_native_events_with_gaps',
    current_query_http_claim: false, raw_tool_arguments_verified: false, raw_tool_result_contents_verified: false,
    child_model_effort_claim: false, child_question_claim: false, parent_early_done_claim: false, background_claim: false,
    api_native_root_done_observed: true, unrelated_root_stayed_done_observed: true, served_child_collection_claim: false,
    served_completion_claim: false, served_feed: false, latency_claim: 'none' };
  const replay = replayCoworkBrowserOrderedChildPermissionCapture(rec); if (!replay.pass) fail(replay.failures.join('; ')); return rec;
}

const ROOT_KEYS = ['version', 'capture_contract', 'provider', 'bank_provider', 'scenario', 'source', 'privacy', 'model', 'effort', 'recorded_at',
  'raw_source_sha256', 'consumed_source_sha256', 'session_id', 'query_id', 'worker_id', 'folder_sha256', 'fixture_sha256', 'children', 'permission',
  'structural_proofs', 'parent_terminal_sequence', 'ui_phases', 'basic_child_attribution_claim', 'ordered_children_claim', 'child_permission_claim',
  'query_source', 'source_scope', 'current_query_http_claim', 'raw_tool_arguments_verified', 'raw_tool_result_contents_verified', 'child_model_effort_claim',
  'child_question_claim', 'parent_early_done_claim', 'background_claim', 'api_native_root_done_observed', 'unrelated_root_stayed_done_observed',
  'served_child_collection_claim', 'served_completion_claim', 'served_feed', 'latency_claim'];
function replayCoworkBrowserOrderedChildPermissionCapture(rec) {
  try {
    if (!exact(rec, ROOT_KEYS) || rec.version !== 1 || rec.capture_contract !== 1 || rec.provider !== 'claude' || rec.bank_provider !== 'claude-cowork-browser'
      || rec.scenario !== SCENARIO || rec.source !== 'local-browser' || !['private_compact', 'sanitized_compact'].includes(rec.privacy)
      || rec.model !== 'claude-sonnet-5' || rec.effort !== 'low' || !Number.isFinite(Date.parse(rec.recorded_at))
      || !exact(rec.raw_source_sha256, SOURCE_NAMES) || SOURCE_NAMES.some(n => !SHA.test(rec.raw_source_sha256[n]))
      || rec.consumed_source_sha256 !== pinsDigest(rec.raw_source_sha256) || !SESSION.test(rec.session_id || '')
      || !ID.test(rec.query_id || '') || !ID.test(rec.worker_id || '') || rec.query_id === rec.worker_id
      || !SHA.test(rec.folder_sha256 || '') || !SHA.test(rec.fixture_sha256 || '')
      || rec.query_source !== 'owned_browser_send_and_metadata_endpoint' || rec.source_scope !== 'metadata_only_selected_native_events_with_gaps'
      || rec.latency_claim !== 'none') fail('closed native capture identity/source schema differs');
    for (const key of ['basic_child_attribution_claim', 'ordered_children_claim', 'child_permission_claim', 'api_native_root_done_observed', 'unrelated_root_stayed_done_observed'])
      if (rec[key] !== true) fail('native observation claim missing');
    for (const key of ['current_query_http_claim', 'raw_tool_arguments_verified', 'raw_tool_result_contents_verified', 'child_model_effort_claim', 'child_question_claim',
      'parent_early_done_claim', 'background_claim', 'served_child_collection_claim', 'served_completion_claim', 'served_feed']) if (rec[key] !== false) fail('unsupported capture claim');
    if (!Array.isArray(rec.children) || rec.children.length !== 2) fail('two native children required');
    const sequence = x => Number.isSafeInteger(x) && x > 0;
    for (const [i, c] of rec.children.entries()) {
      if (!exact(c, ['child_id', 'task_id', 'label', 'task_type', 'background', 'dispatch_sequence', 'task_start_sequence', 'task_terminal_sequence', 'handback_sequence'])
        || !ID.test(c.child_id || '') || !ID.test(c.task_id || '') || c.child_id === c.task_id || c.label !== NAMES[i]
        || c.task_type !== 'local_agent' || c.background !== false || ![c.dispatch_sequence, c.task_start_sequence, c.task_terminal_sequence, c.handback_sequence].every(sequence)
        || !(c.dispatch_sequence < c.task_start_sequence && c.task_start_sequence < c.task_terminal_sequence && c.task_terminal_sequence < c.handback_sequence)) fail('native child task/handback schema differs');
    }
    const [a, b] = rec.children, p = rec.permission;
    if (a.child_id === b.child_id || a.task_id === b.task_id || a.handback_sequence >= b.dispatch_sequence || !sequence(rec.parent_terminal_sequence)
      || b.handback_sequence >= rec.parent_terminal_sequence || !exact(p, ['child_id', 'tool_id', 'request_id', 'tool_name', 'gate_sequence', 'tool_sequence', 'allowance_sequence', 'result_sequence', 'scope', 'operator_control'])
      || p.child_id !== a.child_id || !ID.test(p.tool_id || '') || !ID.test(p.request_id || '') || [a.child_id, b.child_id].includes(p.tool_id)
      || p.tool_name !== PERMISSION || p.scope !== 'this-session-only' || p.operator_control !== 'Add folder'
      || ![p.gate_sequence, p.tool_sequence, p.allowance_sequence, p.result_sequence].every(sequence)
      || !(a.task_start_sequence < p.gate_sequence && p.gate_sequence < p.tool_sequence && p.tool_sequence < p.allowance_sequence
        && p.allowance_sequence < p.result_sequence && p.result_sequence < a.task_terminal_sequence)) fail('native child permission/ordered parent joins differ');
    if (!Array.isArray(rec.structural_proofs) || rec.structural_proofs.length !== 20) fail('exact native structural proof chain required');
    const seen = new Set();
    for (const [i, e] of rec.structural_proofs.entries()) {
      if (!exact(e, ['sequence', 'event_sha256', 'source', 'type', 'subtype', 'query_id', 'worker_id', 'task_id', 'tool_id', 'request_id', 'owner']) || !sequence(e.sequence) || !SHA.test(e.event_sha256 || '') || seen.has(e.event_sha256)
        || !['client', 'worker'].includes(e.source) || !['user', 'system', 'assistant', 'control_request', 'control_response', 'result'].includes(e.type)
        || e.query_id !== rec.query_id || e.worker_id !== rec.worker_id
        || !(e.subtype === null || ID.test(e.subtype || '')) || !(e.owner === null || [a.child_id, b.child_id].includes(e.owner))
        || ['task_id', 'tool_id', 'request_id'].some(key => e[key] !== null && !ID.test(e[key] || ''))
        || i && rec.structural_proofs[i - 1].sequence >= e.sequence) fail('native proof identity/ordering differs');
      seen.add(e.event_sha256);
    }
    const requireProof = (seq, type, source, owner, subtype = null) => {
      const e = one(rec.structural_proofs.filter(v => v.sequence === seq), 'linked compact proof');
      if (e.type !== type || e.source !== source || e.owner !== owner || e.subtype !== subtype) fail('compact proof role/owner differs');
    };
    for (const c of rec.children) {
      requireProof(c.dispatch_sequence, 'assistant', 'worker', null);
      requireProof(c.task_start_sequence, 'system', 'worker', null, 'task_started');
      requireProof(c.task_terminal_sequence, 'system', 'worker', null, 'task_notification');
      requireProof(c.handback_sequence, 'user', 'worker', null);
    }
    requireProof(p.gate_sequence, 'control_request', 'worker', a.child_id);
    requireProof(p.tool_sequence, 'assistant', 'worker', a.child_id);
    requireProof(p.allowance_sequence, 'control_response', 'client', a.child_id);
    requireProof(p.result_sequence, 'user', 'worker', a.child_id);
    requireProof(rec.parent_terminal_sequence, 'result', 'worker', null, 'success');
    const pattern = [
      ['user', 'client', null, null], ['system', 'worker', null, 'init'], ['assistant', 'worker', null, null],
      ['assistant', 'worker', null, null], ['system', 'worker', null, 'task_started'], ['user', 'worker', a.child_id, null],
      ['control_request', 'worker', a.child_id, null], ['assistant', 'worker', a.child_id, null], ['control_response', 'client', a.child_id, null],
      ['user', 'worker', a.child_id, null], ['system', 'worker', null, 'task_updated'], ['system', 'worker', null, 'task_notification'],
      ['user', 'worker', null, null], ['assistant', 'worker', null, null], ['system', 'worker', null, 'task_started'],
      ['user', 'worker', b.child_id, null], ['system', 'worker', null, 'task_updated'], ['system', 'worker', null, 'task_notification'],
      ['user', 'worker', null, null], ['result', 'worker', null, 'success'],
    ];
    for (const [i, [type, source, owner, subtype]] of pattern.entries())
      requireProof(rec.structural_proofs[i].sequence, type, source, owner, subtype);
    const joins = [[null, null, null], [null, null, null], [null, null, null], [null, a.child_id, null],
      [a.task_id, a.child_id, null], [null, null, null], [null, p.tool_id, p.request_id], [null, p.tool_id, null],
      [null, p.tool_id, p.request_id], [null, p.tool_id, null], [a.task_id, null, null], [a.task_id, a.child_id, null],
      [null, a.child_id, null], [null, b.child_id, null], [b.task_id, b.child_id, null], [null, null, null],
      [b.task_id, null, null], [b.task_id, b.child_id, null], [null, b.child_id, null], [null, null, null]];
    for (const [i, values] of joins.entries()) if (!same(values, ['task_id', 'tool_id', 'request_id'].map(key => rec.structural_proofs[i][key]))) fail('compact task/tool/request join differs');
    const phases = ['permission_full_native_ax', 'permission_diff_after_owned_reload', 'operator_add_folder_focus', 'parent_final_full_native_ax', 'grouped_named_cards_diff', 'same_second_child_selected_done'];
    if (!same(rec.ui_phases, phases)) fail('owned native UI phase sequence differs');
    return { pass: true, failures: [], native_basic_child_attribution_observed: true, native_ordered_children_observed: true,
      native_child_permission_observed: true, child_question_claim: false, served_child_collection_claim: false, served_feed: false, latency_claim: 'none' };
  } catch (error) { return { pass: false, failures: [error.message] }; }
}
function sanitizeCoworkBrowserOrderedChildPermissionCapture(rec) {
  if (rec?.privacy !== 'private_compact' || !replayCoworkBrowserOrderedChildPermissionCapture(rec).pass) fail('valid private capture required');
  const out = JSON.parse(JSON.stringify(rec)), secret = crypto.randomBytes(32);
  const alias = (kind, value) => crypto.createHmac('sha256', secret).update(`${kind}\0${value}`).digest('hex');
  const children = new Map(out.children.map(c => [c.child_id, `id_${alias('child', c.child_id).slice(0, 24)}`]));
  const tasks = new Map(out.children.map(c => [c.task_id, `id_${alias('task', c.task_id).slice(0, 24)}`]));
  const tools = new Map([...children, [out.permission.tool_id, `id_${alias('tool_id', out.permission.tool_id).slice(0, 24)}`]]);
  const requestID = out.permission.request_id, requestAlias = `id_${alias('request_id', requestID).slice(0, 24)}`;
  out.privacy = 'sanitized_compact'; out.recorded_at = out.recorded_at.slice(0, 10);
  for (const key of ['session_id', 'query_id', 'worker_id']) out[key] = `${key === 'session_id' ? 'cse' : 'id'}_${alias(key, out[key]).slice(0, 24)}`;
  for (const key of ['folder_sha256', 'fixture_sha256']) out[key] = alias(key, out[key]);
  for (const c of out.children) { c.child_id = children.get(c.child_id); c.task_id = tasks.get(c.task_id); }
  out.permission.child_id = children.get(out.permission.child_id);
  out.permission.tool_id = tools.get(out.permission.tool_id); out.permission.request_id = requestAlias;
  const offset = out.structural_proofs[0].sequence - 1;
  for (const e of out.structural_proofs) {
    e.sequence -= offset; e.event_sha256 = alias('event', e.event_sha256);
    e.query_id = out.query_id; e.worker_id = out.worker_id; if (e.owner) e.owner = children.get(e.owner);
    if (e.task_id) e.task_id = tasks.get(e.task_id);
    if (e.tool_id) e.tool_id = tools.get(e.tool_id);
    if (e.request_id) e.request_id = e.request_id === requestID ? requestAlias : undefined;
  }
  for (const c of out.children) for (const key of ['dispatch_sequence', 'task_start_sequence', 'task_terminal_sequence', 'handback_sequence']) c[key] -= offset;
  for (const key of ['gate_sequence', 'tool_sequence', 'allowance_sequence', 'result_sequence']) out.permission[key] -= offset;
  out.parent_terminal_sequence -= offset;
  for (const n of SOURCE_NAMES) out.raw_source_sha256[n] = alias('source', out.raw_source_sha256[n]);
  out.consumed_source_sha256 = pinsDigest(out.raw_source_sha256);
  if (!replayCoworkBrowserOrderedChildPermissionCapture(out).pass) fail('sanitized capture refused'); return out;
}
module.exports = { SOURCE_PINS, SOURCE_NAMES, SCENARIO, consumedSourceDigest, buildCoworkBrowserOrderedChildPermissionCapture,
  replayCoworkBrowserOrderedChildPermissionCapture, sanitizeCoworkBrowserOrderedChildPermissionCapture };
