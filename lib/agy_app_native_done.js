'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { agyBackgroundScope } = require('./agy_background_tasks');
const { appPermissionDbStamp, readAppPermissionDbRows, readAppPermissionTrajectorySource,
  AGY_APP_PARENT_TRAJECTORY_SOURCES, AGY_APP_CHILD_TRAJECTORY_SOURCES } = require('./agy_app_permission_db');
const { readAgyDbRowsWithImmutableFallback } = require('./antigravity_cli_tracker');
const { AGY_USER_INPUT_STEP_TYPE, AGY_TERMINAL_STEP_STATUSES } = require('./agy_browser_subagent_gate');
const { agyStepOrderedRecords } = require('./agy_transcript_order');
const { genericChildReceiptDeclarations } = require('./antigravity_subagents');
const { agyParentMessage, agyParentOpenedChildTurn } = require('./live_feed_child_transcript');
const { agyResultHeader } = require('./agy_result_header');
const { nativeRange } = require('./agy_native_tool_completion');
const { rowModifiedMs, IDLE_STATUS } = require('./agy_child_summary_state');
const { AGY_APP_NATIVE_IDLE_TRANSCRIPT_MAX_BYTES, AGY_APP_NATIVE_SPAWN_CLOCK, AGY_APP_NATIVE_SPAWN_SOURCE } = require('./agy_done_basis');
const { agyAppSummaryWorkspaceMatches } = require('./agy_plugin_title');

const SOURCE = 'agy-app-native-idle';
const FRESH_QUERY_LINK_MS = 30_000;
const RETRY_MS = 750;
const APP_PLANNER_STEP_TYPE = 15;
const APP_TOOL_RESULT_STEP_TYPE = 132;
const SESSION = /^[a-zA-Z0-9_-]{1,128}$/;
const HASH = /^[a-f0-9]{64}$/;
const log = (root, cid, file) => path.join(root, 'brain', cid, '.system_generated', 'logs', file);
const fullLog = (root, cid) => log(root, cid, 'transcript_full.jsonl');
const hash = value => createHash('sha256').update(value).digest('hex');

function isAppNativeDoneWatch(watch) {
  const cid = watch?.session_id;
  return watch?.kind === 'ide_agent' && watch.provider === 'gemini' && watch.surface === 'desktop'
    && (watch.source || 'local') === 'local' && !watch.host && !watch.remote_host
    && typeof cid === 'string' && SESSION.test(cid)
    && (watch.conversation_id == null || watch.conversation_id === cid)
    && typeof watch.transcript_path === 'string' &&
      (watch.transcript_path.endsWith(`/.gemini/antigravity/brain/${cid}/.system_generated/logs/transcript.jsonl`)
        || watch.transcript_path.endsWith(`/.gemini/antigravity/brain/${cid}/.system_generated/logs/transcript_full.jsonl`));
}

function stampText(stat) {
  return [stat.dev, stat.ino, stat.birthtimeNs, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

function textStamp(file) {
  const stat = fs.lstatSync(file, { bigint: true });
  return stat.isFile() && stat.nlink === 1n && fs.realpathSync(file) === file ? stampText(stat) : null;
}

// Keep the same complete revision before opening, through the bounded read, and through the native DB reads.
async function readTranscript(file, cid) {
  const stamp = textStamp(file);
  if (!stamp) return null;
  const f = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  let bytes;
  try {
    const st = await f.stat({ bigint: true });
    if (stampText(st) !== stamp || st.size < 1n || st.size > BigInt(AGY_APP_NATIVE_IDLE_TRANSCRIPT_MAX_BYTES)) return null;
    bytes = Buffer.alloc(Number(st.size));
    const { bytesRead } = await f.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== bytes.length || stampText(await f.stat({ bigint: true })) !== stamp) return null;
  } finally { await f.close(); }
  const text = bytes.toString('utf8');
  if (Buffer.byteLength(text) !== bytes.length) return null;
  const owned = transcriptSource(text, cid);
  return owned && { ...owned, current: () => textStamp(file) === stamp };
}

function transcriptSource(text, cid) {
  if (typeof text !== 'string' || !text.endsWith('\n') || Buffer.byteLength(text) > AGY_APP_NATIVE_IDLE_TRANSCRIPT_MAX_BYTES) return null;
  const written = text.trimEnd().split('\n').map(line => JSON.parse(line));
  const records = agyStepOrderedRecords(written);
  if (!records || records.some(row => ['session_id', 'sessionId', 'conversationId', 'conversation_id']
    .some(k => Object.hasOwn(row, k) && row[k] !== cid) || row.host || row.remote_host || row.agent_id || row.child_id)) return null;
  return { records, writtenLast: written.at(-1), sha256: hash(text) };
}

const at = row => nativeRange(row?.created_at)?.min;
const calls = records => records.filter(r => r.type === 'PLANNER_RESPONSE' && r.source === 'MODEL')
  .flatMap(row => Array.isArray(row.tool_calls) ? row.tool_calls.map(call => ({ row, call })) : []);
const isFinal = row => row?.type === 'PLANNER_RESPONSE' && row.source === 'MODEL' && row.status === 'DONE'
  && typeof row.content === 'string' && !!row.content.trim()
  && (row.tool_calls == null || Array.isArray(row.tool_calls) && row.tool_calls.length === 0) && Number.isSafeInteger(at(row));

function rootSpawn(source, scope) {
  const records = source?.records;
  const user = records?.findLast(r => r.type === 'USER_INPUT');
  if (!user || user.source !== 'USER_EXPLICIT' || user.status !== 'DONE' || !Number.isSafeInteger(at(user))
    || typeof user.content !== 'string') return null;
  const current = records.filter(r => r.step_index > user.step_index);
  const tools = calls(current);
  if (tools.length !== 1 || tools[0].call?.name !== 'invoke_subagent') return null;
  const planner = tools[0].row, declaredAt = planner.step_index + 1;
  if (planner.status !== 'DONE') return null;
  const receipt = current.find(r => r.step_index === declaredAt);
  const declaration = genericChildReceiptDeclarations(receipt);
  if (declaration?.length !== 1) return null;
  const child = declaration[0].conversationId;
  if (child === scope.conversation_id || declaration[0].transcriptPath !== log(scope.root, child, 'transcript.jsonl')) return null;
  const header = agyResultHeader(receipt.content)?.pairs[0];
  const call = { planner_step_index: planner.step_index, started_at_ms: at(planner),
    result_started_at_ms: header?.created_ms, completed_at_ms: header?.completed_ms };
  if (!validSpawn(call, user.step_index) || at(user) > call.started_at_ms || !Number.isSafeInteger(at(receipt))
    || at(receipt) < call.started_at_ms || at(receipt) > call.completed_at_ms) return null;
  return { user, current, child, call };
}

function rootTurn(source, scope) {
  const spawn = rootSpawn(source, scope), final = source?.records.at(-1);
  if (!spawn || !isFinal(final) || final !== source.writtenLast || final.step_index <= spawn.call.planner_step_index + 1) return null;
  if (source.records.some(row => (genericChildReceiptDeclarations(row) || [])
    .some(declaration => declaration.conversationId !== spawn.child))) return null;
  const receipts = spawn.current.filter(r => r.step_index > spawn.call.planner_step_index + 1 && r.step_index < final.step_index)
    .map(row => agyParentMessage(row, spawn.child)).filter(Boolean);
  const handback = receipts.length === 1 && nativeRange(receipts[0].sentAt);
  if (!handback || handback.min > at(final) || spawn.call.completed_at_ms > at(final)) return null;
  return { ...spawn, final, handback };
}

function childFinal(source, root, handback) {
  const records = source?.records || [];
  const opening = agyParentOpenedChildTurn(records, root);
  const final = records.at(-1);
  if (!opening || !isFinal(final)) return null;
  const tools = calls(records);
  if (!tools.length || tools.some(({ call }) => !['run_command', 'write_file', 'send_message'].includes(call?.name))) return null;
  const report = tools.at(-1);
  if (report.call.name !== 'send_message' || tools.filter(({ call }) => call.name === 'send_message').length !== 1) return null;
  const claimed = report.call.args?.Recipient;
  if (claimed !== root && claimed !== JSON.stringify(root)) return null;
  const result = records.find(row => row.step_index === report.row.step_index + 1);
  if (result?.type !== 'GENERIC' || result.source !== 'MODEL' || result.status !== 'DONE') return null;
  const pair = agyResultHeader(result.content)?.pairs[0];
  const start = pair?.created_ms, end = pair?.completed_ms;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start
    || handback.min > end + 999 || handback.max < start || end > at(final) + 999) return null;
  return final;
}

const read = (db, sql) => readAppPermissionDbRows(readAgyDbRowsWithImmutableFallback, db, sql, 64 * 1024);
const exactDb = (root, cid) => path.join(root, 'conversations', cid + '.db');

async function steps(db, first, last, hasUser) {
  const rows = await read(db, `SELECT count(*) AS count, min(idx) AS first_idx, max(idx) AS last_idx,
    sum(CASE WHEN status = 3 THEN 0 ELSE 1 END) AS unfinished,
    (SELECT max(idx) FROM steps WHERE step_type = ${AGY_USER_INPUT_STEP_TYPE}) AS latest_user,
    EXISTS(SELECT 1 FROM steps WHERE idx < ${first}
      AND (status IS NULL OR status NOT IN (${[...AGY_TERMINAL_STEP_STATUSES].join(',')}))) AS earlier_unfinished
    FROM steps WHERE idx >= ${first};`);
  const row = rows?.length === 1 && rows[0];
  return row && row.count === last - first + 1 && row.first_idx === first && row.last_idx === last
    && row.unfinished === 0 && row.earlier_unfinished === 0 && row.latest_user === (hasUser ? first : null);
}

function idleSummary(row, cid, final, now) {
  if (row?.conversation_id !== cid || row.status !== IDLE_STATUS || row.not_fully_idle !== 0 || row.killed !== 0) return null;
  const when = rowModifiedMs(row.last_modified_time);
  return Number.isSafeInteger(when) && when >= at(final) && when <= now ? when : null;
}

async function readOwnAppIdle(watch, now, options) {
  const scope = agyBackgroundScope(watch, options);
  if (!scope || path.basename(scope.root) !== 'antigravity') return null;
  const cid = scope.conversation_id;
  const originalLink = Date.parse(watch.agy_first_linked_at || watch.linked_at || '');
  const linked = Date.parse(watch.linked_at || '');
  if (!Number.isFinite(originalLink) || !Number.isFinite(linked) || linked > now || originalLink > linked) return null;
  const root = await readTranscript(fullLog(scope.root, cid), cid);
  const turn = rootTurn(root, scope);
  if (!turn || at(turn.user) < originalLink - FRESH_QUERY_LINK_MS || at(turn.final) + 999 < linked) return null;
  const archive = watch.transcript_path.endsWith('/transcript_full.jsonl') ? root
    : await readTranscript(log(scope.root, cid, 'transcript.jsonl'), cid);
  const archivedTurn = archive === root ? turn : rootTurn(archive, scope);
  if (!archivedTurn || archivedTurn.child !== turn.child || JSON.stringify(archivedTurn.call) !== JSON.stringify(turn.call)
    || archivedTurn.user.step_index !== turn.user.step_index || archivedTurn.user.created_at !== turn.user.created_at
    || archivedTurn.user.content !== turn.user.content || archivedTurn.final.step_index !== turn.final.step_index
    || archivedTurn.final.created_at !== turn.final.created_at || archivedTurn.final.content !== turn.final.content) return null;
  const child = await readTranscript(fullLog(scope.root, turn.child), turn.child);
  const childEnd = childFinal(child, cid, turn.handback);
  if (!childEnd) return null;
  const childDb = exactDb(scope.root, turn.child), summaries = path.join(scope.root, 'conversation_summaries.db');
  const files = [scope.db_path, childDb, summaries];
  const before = files.map(appPermissionDbStamp);
  if (before.some(stamp => !stamp)) return null;
  const [rootOwner, childOwner, rootSteps, childSteps, rows] = await Promise.all([
    readAppPermissionTrajectorySource(readAgyDbRowsWithImmutableFallback, scope.db_path, cid, AGY_APP_PARENT_TRAJECTORY_SOURCES),
    readAppPermissionTrajectorySource(readAgyDbRowsWithImmutableFallback, childDb, turn.child, AGY_APP_CHILD_TRAJECTORY_SOURCES),
    steps(scope.db_path, turn.user.step_index, turn.final.step_index, true), steps(childDb, 0, childEnd.step_index, false),
    read(summaries, `SELECT conversation_id, parent_conversation_id, status, CAST(not_fully_idle AS INTEGER) not_fully_idle,
      CAST(killed AS INTEGER) killed, last_modified_time, last_user_input_time, last_user_input_step_index, workspace_uris FROM conversation_summaries
      WHERE conversation_id IN ('${cid}', '${turn.child}') OR parent_conversation_id IN ('${cid}', '${turn.child}') LIMIT 3;`),
  ]);
  const current = () => {
    try { return root.current() && archive.current() && child.current() && files.every((file, i) => appPermissionDbStamp(file)?.signature === before[i].signature); }
    catch { return false; }
  };
  if (!rootOwner || !childOwner || !rootSteps || !childSteps || rows?.length !== 2 || !current()) return null;
  const rootSummary = rows.find(row => row.conversation_id === cid);
  const childSummary = rows.find(row => row.conversation_id === turn.child);
  if (rootSummary?.parent_conversation_id || childSummary?.parent_conversation_id && childSummary.parent_conversation_id !== cid
    || !agyAppSummaryWorkspaceMatches(rootSummary?.workspace_uris, watch.workspace_path)) return null;
  const queryTime = nativeRange(turn.user.created_at);
  const summaryQueryTime = rowModifiedMs(rootSummary?.last_user_input_time);
  const summaryQueryIndex = rootSummary?.last_user_input_step_index;
  // App leaves the default -1 on the first user input at step zero.
  if (summaryQueryIndex !== turn.user.step_index && !(summaryQueryIndex === -1 && turn.user.step_index === 0)
    || !Number.isSafeInteger(summaryQueryTime) || summaryQueryTime < queryTime.min || summaryQueryTime > queryTime.max) return null;
  // Use the read-completion clock, not the poll start: a real commit can land while the reads are running.
  const observed = (options.now || Date.now)();
  const terminal = idleSummary(rootSummary, cid, turn.final, observed);
  const childTerminal = idleSummary(childSummary, turn.child, childEnd, observed);
  if (!terminal || !childTerminal || terminal <= linked || terminal < summaryQueryTime) return null;
  return { current, facts: { session_id: cid, child_session_id: turn.child,
    query_step_index: turn.user.step_index, final_step_index: turn.final.step_index,
    transcript_sha256: root.sha256, terminal_at_ms: terminal, settled_at_ms: Math.max(terminal, childTerminal),
    spawn: { ...turn.call, capture_sha256: archive.sha256 } } };
}

/** A live App watch can see the end of its spawn call before the child finishes. */
async function readAppNativeSpawn(watch, options = {}) {
  if (!isAppNativeDoneWatch(watch)) return null;
  try {
    const scope = agyBackgroundScope(watch, options);
    if (!scope || path.basename(scope.root) !== 'antigravity') return null;
    const cid = scope.conversation_id, originalLink = Date.parse(watch.agy_first_linked_at || watch.linked_at || '');
    const root = await readTranscript(fullLog(scope.root, cid), cid);
    const spawn = rootSpawn(root, scope);
    if (!spawn || !Number.isFinite(originalLink) || at(spawn.user) < originalLink - FRESH_QUERY_LINK_MS
      || spawn.call.completed_at_ms > (options.now || Date.now)()) return null;
    const summary = path.join(scope.root, 'conversation_summaries.db');
    const files = [scope.db_path, summary], before = files.map(appPermissionDbStamp);
    if (before.some(stamp => !stamp)) return null;
    const plannerIndex = spawn.call.planner_step_index;
    const [owner, rows, stored] = await Promise.all([
      readAppPermissionTrajectorySource(readAgyDbRowsWithImmutableFallback, scope.db_path, cid, AGY_APP_PARENT_TRAJECTORY_SOURCES),
      read(summary, `SELECT conversation_id, parent_conversation_id, workspace_uris
        FROM conversation_summaries WHERE conversation_id = '${cid}' LIMIT 2;`),
      read(scope.db_path, `SELECT idx, step_type, status FROM steps WHERE idx IN (
        (SELECT max(idx) FROM steps WHERE step_type = ${AGY_USER_INPUT_STEP_TYPE}), ${plannerIndex}, ${plannerIndex + 1}) ORDER BY idx;`),
    ]);
    const current = () => {
      try { return root.current() && files.every((file, i) => appPermissionDbStamp(file)?.signature === before[i].signature); }
      catch { return false; }
    };
    const expected = [[spawn.user.step_index, AGY_USER_INPUT_STEP_TYPE], [plannerIndex, APP_PLANNER_STEP_TYPE],
      [plannerIndex + 1, APP_TOOL_RESULT_STEP_TYPE]];
    if (!owner || rows?.length !== 1 || rows[0].conversation_id !== cid || rows[0].parent_conversation_id
      || stored?.length !== expected.length || !stored.every((row, i) => row.idx === expected[i][0] && row.step_type === expected[i][1] && row.status === 3)
      || !agyAppSummaryWorkspaceMatches(rows[0].workspace_uris, watch.workspace_path) || !current()) return null;
    return { current, user: spawn.user, child: spawn.child, facts: spawn.call };
  } catch { return null; }
}

function createAgyAppNativeDoneReader(options = {}) {
  const attempted = new Map(), clock = options.now || Date.now;
  return async (watch, { task_id } = {}) => {
    if (!isAppNativeDoneWatch(watch) || !task_id) return null;
    const now = clock(), key = `${task_id}\0${watch.session_id}\0${watch.linked_at}`;
    if (now - (attempted.get(key) ?? -Infinity) < RETRY_MS) return null;
    attempted.delete(key);
    attempted.set(key, now);
    while (attempted.size > 256) attempted.delete(attempted.keys().next().value);
    try { return await readOwnAppIdle(watch, now, options); } catch { return null; }
  };
}

function validSpawn(spawn, query) {
  return Number.isSafeInteger(spawn?.planner_step_index) && spawn.planner_step_index > query
    && Number.isSafeInteger(spawn.started_at_ms) && spawn.started_at_ms >= 0
    && Number.isSafeInteger(spawn.result_started_at_ms) && spawn.result_started_at_ms >= spawn.started_at_ms
    && Number.isSafeInteger(spawn.completed_at_ms) && spawn.completed_at_ms >= spawn.result_started_at_ms;
}

function nativeDoneFacts(body) {
  if (!body || !SESSION.test(body.session_id || '') || !SESSION.test(body.child_session_id || '')
    || body.session_id === body.child_session_id || !HASH.test(body.transcript_sha256 || '')
    || !Number.isSafeInteger(body.query_step_index) || body.query_step_index < 0
    || !Number.isSafeInteger(body.final_step_index) || body.final_step_index <= body.query_step_index
    || !Number.isSafeInteger(body.terminal_at_ms) || body.terminal_at_ms < 0
    || !Number.isSafeInteger(body.settled_at_ms) || body.settled_at_ms < body.terminal_at_ms) return null;
  const { session_id, child_session_id, transcript_sha256, query_step_index, final_step_index, terminal_at_ms, settled_at_ms } = body;
  const facts = { session_id, child_session_id, transcript_sha256, query_step_index, final_step_index, terminal_at_ms, settled_at_ms };
  if (body.spawn != null) {
    if (!validSpawn(body.spawn, query_step_index) || body.spawn.planner_step_index + 1 >= final_step_index
      || body.spawn.completed_at_ms > terminal_at_ms || !HASH.test(body.spawn.capture_sha256 || '')
      || body.spawn.safe_sha256 != null && !HASH.test(body.spawn.safe_sha256)) return null;
    const { planner_step_index, started_at_ms, result_started_at_ms, completed_at_ms, capture_sha256, safe_sha256 } = body.spawn;
    facts.spawn = { planner_step_index, started_at_ms, result_started_at_ms, completed_at_ms, capture_sha256,
      ...(safe_sha256 ? { safe_sha256 } : {}) };
    if (body.anchor_ms != null) {
      if (!Number.isSafeInteger(body.anchor_ms) || body.anchor_ms < 0) return null;
      facts.anchor_ms = body.anchor_ms;
    }
  }
  return facts;
}

function recordedAppNativeProof(rec) {
  if (rec.capture_origin !== 'app-recording-mech-v1' || rec.app_mechanism_capture?.route !== 'agy-app'
    || rec.watch_link?.surface !== 'desktop' || (rec.watch_link.source || 'local') !== 'local') return null;
  const found = (rec.extra_signals || []).filter(e => e.kind === 'db' && e.attribution === 'bound'
    && e.source_id === SOURCE && e.body?.type === SOURCE && e.body?.session_id === rec.watch_link.session_id);
  if (found.length !== 1) return null;
  const receipt = found[0], facts = nativeDoneFacts(receipt.body);
  if (!facts?.spawn || !Number.isSafeInteger(facts.anchor_ms) || !Number.isSafeInteger(receipt.t_ms)
    || !(rec.cascade?.sub_agents || []).includes(facts.child_session_id)) return null;
  const phase = (rec.transcript_phases || []).findLast(e => e.state === 'done' && e.t_ms <= receipt.t_ms);
  const text = phase && rec.transcripts?.[phase.transcript_ref];
  try {
    const source = transcriptSource(text, facts.session_id), safe = Boolean(facts.spawn.safe_sha256);
    if (!source || (safe
      ? rec.capture_contract !== 1 || rec.bank_provider !== 'agy-app' || safeAppNativeReceiptDigest(text, receipt.body) !== facts.spawn.safe_sha256
      : source.sha256 !== facts.spawn.capture_sha256)) return null;
    const user = source.records.findLast(r => r.type === 'USER_INPUT');
    const planner = source.records.find(r => r.step_index === facts.spawn.planner_step_index);
    const result = source.records.find(r => r.step_index === facts.spawn.planner_step_index + 1);
    const final = source.writtenLast, anchor = facts.anchor_ms;
    if (user?.step_index !== facts.query_step_index || user.source !== 'USER_EXPLICIT' || user.status !== 'DONE'
      || !Number.isSafeInteger(at(user)) || at(user) > at(planner)
      || planner?.type !== 'PLANNER_RESPONSE' || planner.source !== 'MODEL' || planner.status !== 'DONE'
      || !Array.isArray(planner.tool_calls) || planner.tool_calls.length !== 1 || planner.tool_calls[0]?.name !== 'invoke_subagent'
      || at(planner) - anchor !== facts.spawn.started_at_ms
      || result?.type !== 'GENERIC' || result.source !== 'MODEL' || result.status !== 'DONE'
      || !(at(result) >= at(planner) && at(result) - anchor <= facts.spawn.completed_at_ms)
      || final.step_index !== facts.final_step_index || !isFinal(final) || at(final) - anchor > facts.terminal_at_ms) return null;
    if (!safe) {
      const transcript = rec.watch_link.transcript_path;
      const suffix = `/brain/${facts.session_id}/.system_generated/logs/`;
      const root = typeof transcript === 'string' && transcript.slice(0, transcript.lastIndexOf(suffix));
      if (!root || !root.endsWith('/.gemini/antigravity') || !['transcript.jsonl', 'transcript_full.jsonl']
        .some(name => transcript === root + suffix + name)) return null;
      const turn = rootTurn(source, { root, conversation_id: facts.session_id });
      if (turn?.child !== facts.child_session_id || turn.call.started_at_ms - anchor !== facts.spawn.started_at_ms
        || turn.call.result_started_at_ms - anchor !== facts.spawn.result_started_at_ms
        || turn.call.completed_at_ms - anchor !== facts.spawn.completed_at_ms) return null;
    }
    return { facts, receipt, transcriptRef: phase.transcript_ref };
  } catch { return null; }
}

function safeAppNativeReceiptDigest(text, body) {
  const facts = nativeDoneFacts(body);
  if (!facts?.spawn) return null;
  const { safe_sha256: _digest, ...spawn } = facts.spawn;
  return hash(JSON.stringify([text, { ...facts, spawn }]));
}

function appNativeSpawnToolEnd(spawn) {
  return { kind: 'tool_end', name: 'invoke_subagent', ok: true, abs_ms: spawn.completed_at_ms,
    agy_native_step_index: spawn.planner_step_index + 1, agy_tool_completion_source: AGY_APP_NATIVE_SPAWN_SOURCE,
    agy_tool_pre_observed_ms: spawn.result_started_at_ms, agy_tool_post_observed_ms: spawn.completed_at_ms,
    agy_tool_clock_basis: AGY_APP_NATIVE_SPAWN_CLOCK };
}

module.exports = { SOURCE, isAppNativeDoneWatch, createAgyAppNativeDoneReader, readAppNativeSpawn, nativeDoneFacts,
  recordedAppNativeProof, safeAppNativeReceiptDigest, appNativeSpawnToolEnd };
