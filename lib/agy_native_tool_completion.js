'use strict';
// A cold artifact contains tool intentions, not result events. Only the native
// own-query Pre/Post pair may supply a missing end; no Stop or quiet inference.
const crypto = require('crypto');
const { CAPS, clamp, stripUserRequestXml, rawEventName, summarizeToolInput } = require('./live_turn_normalizer');
const { agyStepOrderedRecords } = require('./agy_transcript_order');
const { agyRetainedPromptMatches } = require('./agy_full_prompt_binding');
const SOURCE = 'agy-native-own-tool-hook-pair';
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const stable = value => Array.isArray(value) ? value.map(stable) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(k => [k, stable(value[k])])) : value;
const digest = value => hash(JSON.stringify(stable(value)) ?? '[undefined]');
function nativeRange(value) {
  const m = typeof value === 'string' && value.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/);
  const at = m && Date.parse(value);
  if (!Number.isFinite(at) || at <= 0) return null;
  const d = new Date(at);
  if (![d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()]
    .every((v, i) => v === Number(m[i + 1]))) return null;
  return { min: at, max: at + (m[7] ? 0 : 999) };
}
function projectAgyNativeToolCompletions(records, rows, tracking, entry, { transcriptPath, fileIdentity = '' } = {}) {
  if (!entry || !tracking || !Array.isArray(records) || !records.length || records.length > 5000
    || !Array.isArray(rows) || rows.length > 5000 || typeof transcriptPath !== 'string') return [];
  const cid = tracking.session_id, source = tracking.source || 'local', host = source === 'ssh' ? tracking.host : '';
  const suffix = '/.system_generated/logs/transcript_full.jsonl', brain = transcriptPath.endsWith(suffix) ? transcriptPath.slice(0, -suffix.length) : '';
  if (tracking.kind !== 'ide_agent' || !['gemini','gemini_cli'].includes(tracking.provider)
    || ['conversation_id','conversationId','sessionId','run_id'].some(k => Object.hasOwn(tracking,k) && tracking[k] !== cid)
    || typeof cid !== 'string' || !/^[A-Za-z0-9_-]+$/.test(cid) || !['local','ssh'].includes(source)
    || !transcriptPath.endsWith(`/brain/${cid}${suffix}`) || !brain
    || (host ? [tracking.host,tracking.remote_host].filter(v => v != null && v !== '').some(v => v !== host)
      : !!(tracking.host || tracking.remote_host)) || source === 'ssh' && (typeof host !== 'string' || !host)) return [];
  const recordIds = ['conversationId','conversation_id','session_id','sessionId'];
  for (const record of records) {
    if (!record || typeof record !== 'object'
      || recordIds.some(k => Object.hasOwn(record,k) && record[k] !== cid)
      || ['agent_id','child_id','subagent_id'].some(k => record[k])
      || ['host','remote_host'].some(k => Object.hasOwn(record,k) && (host ? record[k] !== host : !!record[k]))) return [];
  }
  // Native step order, not write order: AGY can append a tool step before the planner that issued
  // it (lib/agy_transcript_order.js). Indexes stay unique and every USER keeps its file position.
  records = agyStepOrderedRecords(records);
  if (!records) return [];
  const previous = records.at(-1).step_index;
  const user = records.findLast(r => r.type === 'USER_INPUT');
  const userRange = user && nativeRange(user.created_at);
  if (!userRange || user.source !== 'USER_EXPLICIT' || user.status !== 'DONE' || typeof user.content !== 'string') return [];
  const primary = entry.events.filter(e => e.kind === 'prompt' && !e.agent_id).at(-1);
  const primaryAbs = primary && (entry.event_abs_ms?.get(primary.seq) ?? entry.t0_abs_ms + primary.t);
  const nativePrompt = stripUserRequestXml(user.content);
  if (!primary || primaryAbs !== userRange.min || primary.text !== clamp(nativePrompt, CAPS.promptText)) return [];
  // The display prefix is not a query identity. The private retained prompt
  // belongs to this exact prompt sequence; a value at its 4000-character cap
  // establishes the full source query only with the tail's whole-prompt binding
  // (lib/agy_full_prompt_binding.js). Without that private value, only an
  // untruncated display prompt can corroborate the entire native text.
  if (!agyRetainedPromptMatches(entry, primary, nativePrompt, { displayCap: CAPS.promptText })) return [];
  const query = hash(JSON.stringify([user.step_index,user.source,user.created_at,user.content]));
  const own = [];
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index], body = row?.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) continue;
    const layers = [body,body.payload].filter(v => v && typeof v === 'object' && !Array.isArray(v));
    const ids = layers.flatMap(v => recordIds.filter(k => Object.hasOwn(v,k)).map(k => v[k]));
    const paths = layers.flatMap(v => ['transcriptPath','transcript_path'].filter(k => Object.hasOwn(v,k)).map(k => v[k]));
    if (!ids.includes(cid) && !paths.includes(transcriptPath)) continue;
    const names = layers.flatMap(v => ['hook_event_name','event_name'].filter(k => Object.hasOwn(v,k)).map(k => v[k]));
    if (names.some(v => typeof v !== 'string' || v !== rawEventName(body))) return [];
    // The permission DB emits a pathless request Notification and resolution
    // echo, not native tool callbacks. They supply no tool identity or
    // completion and are never used; an answered gate cannot withhold ends.
    if (!paths.length && ids.length && ids.every(v => v === cid) && typeof body.agy_permission_pending === 'boolean'
      && (rawEventName(body) === 'PostToolUse' || rawEventName(body) === 'Notification'
        && body.agy_permission_pending === true && body.notification_type === 'ToolPermission')
      && !layers.some(v => ['modelName','initialNumSteps','invocationNum','toolCall','stepIdx'].some(k => Object.hasOwn(v,k)))) continue;
    if (Object.hasOwn(body,'payload') && (!body.payload || typeof body.payload !== 'object' || Array.isArray(body.payload))
      || !ids.length || ids.some(v => v !== cid) || !paths.length || paths.some(v => v !== transcriptPath)
      || !Number.isFinite(row.t_ms) || row.t_ms <= 0 || layers.some(v => v.source_kind === 'scan' || v.event_source_kind === 'scan'
        || ['agent_id','child_id','subagent_id'].some(k => v[k])
        || ['artifactDirectoryPath','artifact_directory_path'].some(k => Object.hasOwn(v,k) && v[k] !== brain)
        || Object.hasOwn(v,'source') && v.source !== source
        || ['host','remote_host'].some(k => Object.hasOwn(v,k) && (host ? v[k] !== host : !!v[k])))
      || host && !layers.some(v => v.host === host || v.remote_host === host)) return [];
    const exact = (key, check) => {
      const values = layers.filter(v => Object.hasOwn(v,key)).map(v => v[key]);
      return values.length && values.every(v => digest(v) === digest(values[0]) && check(v)) ? values[0] : undefined;
    };
    const model = exact('modelName', v => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/+ -]{0,199}$/.test(v));
    if (layers.some(v => Object.hasOwn(v,'model') && v.model !== model)) return [];
    const providedClock = layers.some(v => Object.hasOwn(v,'agy_hook_source_observed_ms') || Object.hasOwn(v,'agy_hook_clock_source'));
    const clock = exact('agy_hook_source_observed_ms', v => Number.isSafeInteger(v) && v > 0);
    const clockSource = exact('agy_hook_clock_source', v => v === 'hook-process-wall-clock');
    if (providedClock && (clock == null || clockSource == null) || host && !providedClock) return [];
    const observation = providedClock ? { min:clock, max:clock }
      : body.hook_debug_at && Date.parse(body.hook_debug_at) === row.t_ms ? nativeRange(body.hook_debug_at)
        : { min:row.t_ms, max:row.t_ms };
    if (!observation) return [];
    const call = exact('toolCall', v => v === null || v && typeof v === 'object' && !Array.isArray(v));
    const steps = [...layers,call].filter(v => v && typeof v === 'object' && Object.hasOwn(v,'stepIdx')).map(v => v.stepIdx);
    const step = steps.length && steps.every(v => Number.isSafeInteger(v) && v >= 0 && v === steps[0]) ? steps[0] : null;
    // An explicitly contradictory step alias cannot qualify an older matching row.
    if (steps.length && step == null) return [];
    own.push({ row, index, name:rawEventName(body), model, call, step, observation,
      cursor:exact('initialNumSteps', v => Number.isSafeInteger(v) && v >= 0),
      invocation:exact('invocationNum', v => Number.isSafeInteger(v) && v >= 0),
      error:exact('error', v => typeof v === 'string'), clockBasis:providedClock ? 'hook-process-wall-clock' : 'same-host-hook-observation' });
  }
  own.sort((a,b) => a.row.t_ms - b.row.t_ms || a.index - b.index);
  // A newer native invocation whose count exceeds these source bytes means
  // the apparent latest USER may be stale. Wait for the corresponding source.
  if (own.some(r => r.name === 'PreInvocation' && (!Number.isSafeInteger(r.cursor)
    || !Number.isSafeInteger(r.invocation) || !r.model || r.cursor > previous + 1))) return [];
  const output = [];
  for (const pre of own.filter(r => r.name === 'PreToolUse' && r.step > user.step_index)) {
    if (!pre.call || typeof pre.call.name !== 'string' || !pre.call.name || pre.call.name === 'ask_question'
      || !pre.call.args || typeof pre.call.args !== 'object' || Array.isArray(pre.call.args) || JSON.stringify(pre.call.args).length > 131072) continue;
    const candidates = own.filter(r => r.step === pre.step && ['PreToolUse','PostToolUse'].includes(r.name));
    const pres = candidates.filter(r => r.name === 'PreToolUse'), posts = candidates.filter(r => r.name === 'PostToolUse');
    // Duplicate native delivery is safe only when every identity and clock agrees.
    const unique = list => [...new Map(list.map(r => [digest([r.name,r.step,r.model,r.call,r.error,r.observation]),r])).values()];
    if (unique(pres).length !== 1 || unique(posts).length !== 1) continue;
    const post = posts[0];
    if (!post || !post.call || digest(post.call) !== digest(pre.call) || !pre.model || post.model !== pre.model
      || typeof post.error !== 'string' || post.observation.min < pre.observation.min) continue;
    const invokes = own.filter(r => r.name === 'PreInvocation' && Number.isSafeInteger(r.cursor) && Number.isSafeInteger(r.invocation)
      && r.cursor > user.step_index && r.cursor <= pre.step && r.observation.min <= pre.observation.max);
    const invocation = invokes.at(-1);
    if (!invocation || invocation.model !== pre.model || userRange.min > invocation.observation.max
      || records.filter(r => r.type === 'USER_INPUT' && r.step_index < invocation.cursor).at(-1) !== user) continue;
    const next = own.find(r => r.name === 'PreInvocation' && r.index > invocation.index && r.cursor > invocation.cursor);
    // A background tool may complete after later model invocations; its
    // exact native execution step still belongs to this latest USER segment.
    if (next && pre.step >= next.cursor) continue;
    const execution = records.find(r => r.step_index === pre.step), executionRange = execution && nativeRange(execution.created_at);
    if (!executionRange || executionRange.max < invocation.observation.min || executionRange.min > post.observation.max) continue;
    const planners = records.filter(r => r.type === 'PLANNER_RESPONSE' && r.source === 'MODEL' && r.step_index >= invocation.cursor
      && r.step_index < pre.step && Array.isArray(r.tool_calls)).flatMap(r => r.tool_calls
        .filter(c => c?.name === pre.call.name && digest(c.args) === digest(pre.call.args)).map(c => ({record:r,call:c})));
    if (planners.length !== 1) continue;
    const planner = planners[0], range = nativeRange(planner.record.created_at);
    if (!range || range.max < invocation.observation.min || range.min > pre.observation.max) continue;
    const starts = entry.events.filter(e => !e.agent_id && e.kind === 'tool_start' && e.name === pre.call.name
      && ((entry.event_abs_ms?.get(e.seq) ?? entry.t0_abs_ms + e.t) === range.min
        || e.agy_native_step_index === pre.step));
    if (starts.length !== 1) continue;
    const start = starts[0], at = post.observation.min;
    // Starts may carry the hook's args summary or the artifact's native
    // purpose summary. An unrelated later detail edit is not tool evidence.
    const nativeDetail = (call, transcript) => {
      const args = call.args;
      const summary = transcript ? args.toolSummary || args.toolAction || call.toolSummary || call.toolAction
        : call.toolSummary || call.toolAction;
      return typeof summary === 'string' && summary.trim() ? clamp(summary, CAPS.detail) : summarizeToolInput(args);
    };
    const allowedDetails = [nativeDetail(planner.call, true), nativeDetail(pre.call, false)];
    if (!allowedDetails.includes(start.detail || '')) continue;
    if (entry.events.some(e => !e.agent_id && e.kind === 'tool_end' && e.name === pre.call.name && e.agy_native_step_index === pre.step
      && e.ok === !post.error.trim() && e.agy_tool_completion_source !== SOURCE)) continue;
    const binding = digest([source,host,cid,tracking.linked_at || '',tracking.model || '',transcriptPath,fileIdentity,query,
      invocation.cursor,invocation.invocation,pre.step,pre.model,pre.call,pre.observation,post.observation,post.error]);
    output.push({ source:SOURCE,binding,query_sha256:query,native_user_step_index:user.step_index,native_tool_step_index:pre.step,
      expected_start_seq:start.seq,expected_start_abs_ms:entry.event_abs_ms?.get(start.seq) ?? entry.t0_abs_ms + start.t,
      expected_start_name:start.name,expected_start_detail:start.detail || '',event:{kind:'tool_end',abs_ms:at,name:start.name,
        detail:start.detail || '',ok:!post.error.trim(),agy_native_step_index:pre.step,agy_tool_completion_source:SOURCE,
        agy_tool_completion_binding:binding,agy_tool_completion_query_sha256:query,agy_tool_pre_observed_ms:pre.observation.min,
        agy_tool_post_observed_ms:post.observation.min,agy_tool_clock_basis:post.clockBasis} });
  }
  return [...new Map(output.map(p => [p.native_tool_step_index,p])).values()];
}
module.exports = { SOURCE, nativeRange, projectAgyNativeToolCompletions };
