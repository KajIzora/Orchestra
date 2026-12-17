'use strict';
const { hostScopeOf } = require('./hook_host_scope');
const { isDeepStrictEqual: equal } = require('node:util');
const { createHash } = require('node:crypto');

// Shared by the serving path, transcript reconstruction and explicit current-policy replay.
// This reducer does no I/O. A transcript proves a launch, never current process liveness.
const BACKGROUND_POLICY = 'independent-v1';
// Hold policy v2 (owner decision 2026-11-07), the policy live serving uses:
//   P1 a running sub-agent holds the parent with no timer (completion_subagent_pending);
//   P2 any other running background work (shells, monitors, unidentified) holds only the ordinary
//      15 s stop settle, then Done beside the served census;
//   P3 a self-scheduled wake-up does not hold where the row serves native_schedules; Done after the
//      same settle beside that indicator (claudeWakeupHoldDropped).
// Recordings stamped `claude_hold_policy: 'hold-v2'` replay under it; older recordings keep the
// policy they were captured under (claudeRecordingHoldPolicy).
const HOLD_POLICY = 'hold-v2';
// The policy a recording replays under. New captures stamp HOLD_POLICY explicitly; an unstamped
// app-backed recording keeps independent-v1 and every other one the legacy holds.
// P3 drops the self-wake-up hold only for a watch whose row serves the native-schedule indicator
// (CLI and Desktop, each local and over SSH). Local plug-in drops it only for an
// exact source-proven schedule at the completion gate.
function claudeWakeupHoldDropped(policy, watch) {
  return policy === HOLD_POLICY && !!watch && watch.surface !== 'plugin'
    && require('./claude_native_schedules').selected(watch) === true;
}
function claudeRecordingHoldPolicy(rec) {
  if (rec?.claude_hold_policy === HOLD_POLICY) return HOLD_POLICY;
  return rec?.background_usage_required === true ? BACKGROUND_POLICY : 'legacy';
}
// The P3 answer a recording replays with, so replay drops the wake-up hold exactly where its capture
// served it dropped. A hold-v2 capture stamps its decision (claude_wakeup_hold_dropped); a hold-v2
// recording without that stamp falls back to the recorded watch's shape: a sanitized bank watch has a
// pseudonymous session_id and a ~/ transcript_path, which selected() refuses, so the shape is checked
// with placeholder identity. Recordings under any older policy keep the wake-up hold (false).
const SHAPE_SESSION_ID = '00000000-0000-4000-8000-000000000000';
function claudeRecordingWakeupHoldDropped(rec) {
  if (claudeRecordingHoldPolicy(rec) !== HOLD_POLICY) return false;
  if (typeof rec.claude_wakeup_hold_dropped === 'boolean') return rec.claude_wakeup_hold_dropped;
  const watch = rec.watch_link;
  if (!watch || typeof watch !== 'object' || Array.isArray(watch)) return false;
  // Old unstamped Desktop recordings predate the Desktop schedule reader.
  if (watch.surface !== 'cli') return false;
  if (claudeWakeupHoldDropped(HOLD_POLICY, watch)) return true;
  if (typeof watch.session_id !== 'string' || !watch.session_id || typeof watch.transcript_path !== 'string' || !watch.transcript_path) return false;
  const shape = { ...watch, session_id: SHAPE_SESSION_ID, transcript_path: '/recorded/transcript.jsonl' };
  delete shape.sessionId; delete shape.transcriptPath;
  return claudeWakeupHoldDropped(HOLD_POLICY, shape);
}
const FRESHNESS_MS = 30000;
const clean = value => typeof value === 'string' ? value.trim() : '';
// Native task IDs are opaque exact identities. A whitespace alias must not
// validate as one key and then reconcile/prune as a different normalized key.
const canonicalBackgroundTaskId = value => typeof value === 'string' && value !== '' && value === clean(value) ? value : '';
const lower = value => clean(value).toLowerCase();
const identityOf = value => ({ session_id: clean(value?.session_id), source_host: value?.source === 'local' ? '' : clean(value?.source_host || value?.remote_host || value?.host) });
const sameIdentity = (a, b) => a.session_id === b.session_id && a.source_host === b.source_host;
function responseOf(body) {
  const raw = body.tool_response ?? body.tool_result ?? {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  try { const parsed = JSON.parse(raw); return parsed && typeof parsed === 'object' ? parsed : {}; } catch { return {}; }
}
function stopKind(task, previous) {
  const type = lower(task?.type);
  if (type === 'subagent') return null;
  if (type === 'monitor' && !clean(task.server)) return previous?.kind === 'monitor' ? 'monitor' : null;
  if (type === 'monitor') return 'monitor';
  if (!type || type === 'shell') return previous?.kind || 'shell';
  return type;
}
// One complete-census rule for parent and child stops. A skipped, malformed
// or contradictory member cannot be reinterpreted as an absent owned job.
function completeClaudeBackgroundCensus(body, knownTasks = []) {
  const rows = body?.background_tasks;
  if (!Array.isArray(rows)) return false;
  const known = new Map(knownTasks.map(t => [t.id,t])), ids = new Set();
  for (const task of rows) {
    const id = canonicalBackgroundTaskId(task?.id);
    if (!task || typeof task !== 'object' || Array.isArray(task) || !id
      || lower(task.status) !== 'running' || ids.has(id)) return false;
    ids.add(id);
    const prior = known.get(id);
    if (Object.hasOwn(task,'type') && !clean(task.type) || !Object.hasOwn(task,'type') && !prior) return false;
    if (clean(task.type) && !['shell','monitor','subagent'].includes(lower(task.type))) return false;
    const kind = stopKind(task,prior);
    if (prior?.kind && (!kind || kind !== prior.kind)) return false;
    if (prior?.command && Object.hasOwn(task,'command') && clean(task.command) !== prior.command) return false;
  }
  return true;
}
function claudeBackgroundStopPolicy(body = {}, policy = BACKGROUND_POLICY, knownMonitorIds = new Set()) {
  const running = (Array.isArray(body.background_tasks) ? body.background_tasks : []).filter(task => lower(task?.status) === 'running');
  const independent_shells = running.length > 0 && running.every(task => clean(task.id) && !knownMonitorIds.has(clean(task.id)) && (!lower(task.type) || lower(task.type) === 'shell'));
  const has_other_work = running.some(task => lower(task?.type) !== 'subagent');
  return { policy, independent_shells: (policy === BACKGROUND_POLICY || policy === HOLD_POLICY) && independent_shells,
    // The stop settle alone governs non-agent background work: identified shells under
    // independent-v1, all of it (monitors and unidentified work included) under hold-v2.
    short_hold: policy === HOLD_POLICY ? has_other_work : policy === BACKGROUND_POLICY && independent_shells,
    has_running_subagents: running.some(task => lower(task.type) === 'subagent'),
    has_other_background: running.some(task => lower(task.type) && lower(task.type) !== 'shell') };
}
function reduceClaudeBackgroundTasks(state, event = {}, options = {}) {
  const identity = identityOf(options.identity || state?.identity);
  if (state?.identity && !sameIdentity(state.identity, identity)) return state;
  const body = event.body && typeof event.body === 'object' ? event.body : event;
  const incoming = identityOf(body);
  if (incoming.session_id && incoming.session_id !== identity.session_id || incoming.source_host && incoming.source_host !== identity.source_host) return state || { identity, tasks: [] };
  const name = event.name || event.event_name || body.hook_event_name || body.event_name;
  const at = Number.isFinite(options.nowMs) ? options.nowMs : 0;
  const source = options.source || 'hook';
  const tasks = new Map((state?.tasks || []).map(task => [task.id, { ...task }]));
  const ended = new Map((state?.ended || []).map(item => [item.id, item.observed_ms]));
  const result = () => ({ identity, tasks: [...tasks.values()], ended: [...ended].slice(-1000).map(([id, observed_ms]) => ({ id, observed_ms })) });
  const owner = clean(body.agent_id);
  const put = (id, fields) => {
    if (!id || ended.has(id) && ended.get(id) >= at) return;
    const old = tasks.get(id);
    if (old && old.observed_ms > at) return;
    // A proven launch cannot lend its owner to a later unpaired result or a
    // census that rewrites the displayed job. The ordinary reducer still
    // reconciles that input on its original clock.
    if (old?.launch_owner_observed === true && (fields.kind !== old.kind || fields.command !== old.command
      || fields.description !== old.description
      || name === 'PostToolUse' && options.launch_owner_observed !== true)) {
      fields = { ...fields, launch_owner_observed: false };
    }
    tasks.set(id, { ...old, ...fields, id, session_id: identity.session_id, source_host: identity.source_host,
      agent_id: fields.agent_id ?? old?.agent_id ?? owner,
      started_ms: old?.started_ms ?? at, observed_ms: at,
      confirmed_ms: source === 'hook' ? at : old?.confirmed_ms ?? null,
      source_clock_basis: source === 'transcript' ? 'native-transcript-timestamp' : 'same-host-hook-receipt',
      source, source_status: source === 'transcript' ? 'historical' : 'available',
      observation_state: source === 'transcript' ? 'last_observed' : 'confirmed_running',
      confirmed_running: source !== 'transcript' });
  };
  const remove = id => {
    if (!id || tasks.get(id)?.observed_ms > at) return;
    tasks.delete(id); ended.set(id, Math.max(ended.get(id) || 0, at));
  };
  if (name === 'SourceRestored' && body.background_state && sameIdentity(identityOf(body.background_state.identity), identity)) {
    for (const item of body.background_state.ended || []) if (item?.id && Number.isFinite(item.observed_ms)) ended.set(item.id, item.observed_ms);
    for (const task of body.background_state.tasks || []) {
      if (!task?.id || task.session_id !== identity.session_id || task.source_host !== identity.source_host) continue;
      // A restored task carries historical state without live launch custody.
      const { launch_owner_observed, ...restored } = task;
      tasks.set(task.id, { ...restored, confirmed_running: false, observation_state: 'last_observed', source_status: 'historical' });
    }
  } else if (name === 'PostToolUse' && body.is_error !== true) {
    const response = responseOf(body), input = body.tool_input || {};
    if (response.is_error === true || response.error) return result();
    const shell = clean(response.backgroundTaskId);
    const monitor = body.tool_name === 'Monitor' ? clean(response.taskId) : '';
    const id = shell || monitor;
    const previous = tasks.get(id);
    // Production records this receipt only for an exact plug-in Pre/Post pair.
    // A census may keep an observed owner, but cannot grant or transfer it.
    const ownership = options.launch_owner_observed === true ? {
      launch_owner_observed: owner === '' && (previous?.agent_id ?? '') === '' && previous?.launch_owner_observed !== false,
    } : {};
    if (id) put(id, { ...ownership, kind: body.tool_name === 'Monitor' ? 'monitor' : 'shell',
      description: clean(input.description), command: clean(input.command),
      expires_ms: body.tool_name === 'Monitor' && response.persistent !== true && Number(response.timeoutMs) > 0 ? at + Number(response.timeoutMs) : null });
    if (body.tool_name === 'TaskStop' || body.tool_name === 'KillShell') remove(clean(response.task_id) || clean(input.task_id) || clean(input.shell_id));
  } else if (name === 'UserPromptSubmit' || name === 'TaskNotification') {
    // A native child notification can settle only that child's own launch.
    // A same-session sibling or a parent quotation is not its completion.
    // A command that exits at once has its completion written before its launch: remember the id so the
    // launch that follows never adds it (ids are never reused). Only the session's own notification does this.
    const removeOwned = id => {
      if (tasks.has(id)) { if (tasks.get(id).agent_id === owner) remove(id); } else if (id && !owner) ended.set(id, Number.MAX_SAFE_INTEGER);
    };
    if (body.task_notification && typeof body.task_notification === 'object') {
      const { id, status } = body.task_notification;
      if (['completed', 'complete', 'failed', 'killed', 'cancelled', 'canceled', 'stopped'].includes(lower(status))) removeOwned(clean(id));
    }
    for (const note of String(body.prompt || body.content || '').match(/<task-notification>[\s\S]*?<\/task-notification>/g) || []) {
      const id = clean((/<task-id>([^<]+)<\/task-id>/.exec(note) || [])[1]);
      const status = lower((/<status>([^<]+)<\/status>/.exec(note) || [])[1]);
      if (['completed', 'complete', 'failed', 'killed', 'cancelled', 'canceled', 'stopped'].includes(status)) removeOwned(id);
    }
  } else if ((name === 'Stop' || name === 'SubagentStop' && owner) && Array.isArray(body.background_tasks)) {
    // The stop census is global. For a child, confirm/prune only launches
    // already attributed to it by a successful native tool result; never
    // assign an unknown sibling job to the child whose stop carried the list.
    if (!completeClaudeBackgroundCensus(body,[...tasks.values()])) return result();
    const listed = new Set();
    for (const task of body.background_tasks) {
      if (!task || lower(task.status) !== 'running') continue;
      const id = canonicalBackgroundTaskId(task.id), kind = stopKind(task, tasks.get(id));
      if (!id || !kind) continue;
      if (owner && tasks.get(id)?.agent_id !== owner) continue;
      listed.add(id);
      put(id, { kind, description: clean(task.description) || tasks.get(id)?.description || '',
        command: clean(task.command) || tasks.get(id)?.command || '', expires_ms: tasks.get(id)?.expires_ms ?? null });
    }
    // An explicit complete census settles this owner's admitted jobs. Keep
    // the historical standalone Monitor path separate from root shell census.
    for (const [id, task] of tasks) {
      if (task.agent_id === owner && (task.kind === 'shell' || owner && task.kind === 'monitor')
        && !listed.has(id) && task.observed_ms <= at) remove(id);
    }
  } else if (name === 'SourceObservation') {
    // The acquisition layer must already bind this snapshot to the same host + session.
    const open = new Set(Array.isArray(body.open_ids) ? body.open_ids : []);
    const ended = new Set(Array.isArray(body.ended_ids) ? body.ended_ids : []);
    for (const [id, task] of tasks) {
      if (!['shell', 'monitor'].includes(task.kind) || task.observed_ms > at) continue;
      // Its native completion, read from the transcript because no hook carried it. A subagent's shells
      // too: Claude queues their completion in the parent's transcript, and a finished subagent sends no census.
      if (task.kind === 'shell' && ended.has(id) && !open.has(id)) { remove(id); continue; }
      // A shell launched before this machine last booted cannot still be running. A crash or
      // reboot leaves no end in the transcript, so without this it would show as last observed forever.
      if (body.available === true && Number.isFinite(body.booted_ms) && Number.isFinite(task.started_ms)
        && task.started_ms < body.booted_ms && !open.has(id)) { remove(id); continue; }
      // A Monitor's end is written nowhere Orchestra reads: it is gone once its timeout passes, or once
      // its session's Claude process is found without it.
      if (task.kind === 'monitor') {
        if (Number.isFinite(task.expires_ms) && at >= task.expires_ms
          || body.monitors_available === true && !open.has(id)) { remove(id); continue; }
        if (body.monitors_available !== true) {
          if (!(task.source === 'hook' && task.confirmed_running === true && at - task.observed_ms <= FRESHNESS_MS && at >= task.observed_ms))
            tasks.set(id, { ...task, source_status: 'unavailable', confirmed_running: false, observation_state: 'last_observed' });
          continue;
        }
      }
      if ((body.available === true || task.kind === 'monitor') && open.has(id)) {
        tasks.set(id, { ...task, observed_ms: at, confirmed_ms: at, source: 'process', source_clock_basis: identity.source_host ? 'ssh-process-observation-local-request-clock' : 'same-host-process-observation', source_status: 'available',
          process_confirmed: true, confirmed_running: true, observation_state: 'confirmed_running' });
      } else if (task.source === 'hook' && task.confirmed_running === true && at - task.observed_ms <= FRESHNESS_MS && at >= task.observed_ms) {
        tasks.set(id, { ...task, corroboration_available: body.available === true });
      } else tasks.set(id, { ...task, source_status: body.available === true ? 'historical' : 'unavailable',
        confirmed_running: false, observation_state: 'last_observed' });
    }
  }
  return result();
}
function snapshotClaudeBackgroundTasks(state, nowMs, options = {}) {
  const freshnessMs = Number.isFinite(options.freshnessMs) ? options.freshnessMs : FRESHNESS_MS;
  return (state?.tasks || []).filter(task => task.expires_ms == null || nowMs < task.expires_ms).map(task => {
    const stale = task.confirmed_running && (nowMs < task.observed_ms || nowMs - task.observed_ms > freshnessMs);
    return { ...task, ...(stale ? { confirmed_running: false, observation_state: 'last_observed', source_status: 'stale' } : {}) };
  }).sort((a, b) => a.started_ms - b.started_ms || a.id.localeCompare(b.id));
}

// Owning a background job and running it in the background are separate facts.
function claudeBackgroundRootOwner(body) {
  return Object.entries(body).every(([key, value]) =>
    key.replace(/[_-]/g, '').toLowerCase() !== 'ownedbysubagent' || value === false);
}

// Native Monitor command tasks are serialized as shell in Stop.background_tasks.
// Only an observed same-root Pre -> successful Post can distinguish them from
// independent Bash shells; descriptions, command text and serialized flags cannot.
function createClaudeMonitorLaunchTracker({ ttlMs = 60 * 60 * 1000 } = {}) {
  const bindings = new Map();
  const key = body => {
    const sid = clean(body?.session_id || body?.sessionId), tp = clean(body?.transcript_path || body?.transcriptPath), cwd = clean(body?.cwd);
    const same = (keys, value) => keys.every(k => !Object.hasOwn(body,k) || clean(body[k]) === value);
    const hostKeys=['source_host','remote_host','remoteHost','host','hostname'],scope=hostScopeOf(body),wantedHost=scope.startsWith('ssh:')?scope.slice(4):'';
    const hosts=hostKeys.filter(k=>clean(body?.[k])).map(k=>clean(body[k]));
    if (!body || !sid || !tp || !cwd || !same(['session_id','sessionId'],sid) || !same(['transcript_path','transcriptPath'],tp)
      || scope==='ssh:' || hostKeys.some(k=>body[k]!=null&&typeof body[k]!=='string') || hosts.some(v=>v!==wantedHost&&!(scope===''&&v==='local'))
      || ['agent_id','agentId','subagent_id','subagentId','parentToolUseID','parentToolUseId','parent_tool_use_id','parent_agent_id','parent_task_id'].some(k => body[k] != null && body[k] !== '')
      || Object.hasOwn(body,'isSidechain') && body.isSidechain !== false || !claudeBackgroundRootOwner(body)) return null;
    return JSON.stringify([sid,tp,cwd,scope]);
  };
  const benign = body => ['is_error','interrupted'].every(k => !Object.hasOwn(body,k) || body[k] === false)
    && (!Object.hasOwn(body,'error') || body.error === null || body.error === '');
  const tuple = body => {
    const v = body.tool_input;
    return v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).every(k => ['command','description','timeout_ms'].includes(k))
      && typeof v.command === 'string' && v.command.length > 0 && typeof v.description === 'string' && v.description.length > 0
      && (!Object.hasOwn(v,'timeout_ms') || Number.isSafeInteger(v.timeout_ms) && v.timeout_ms >= 1000 && v.timeout_ms <= 3600000)
      ? [v.command,v.description,Object.hasOwn(v,'timeout_ms') ? v.timeout_ms : null] : null;
  };
  const prune = at => { for (const [binding,state] of bindings) if (at - state.lastAt > ttlMs) bindings.delete(binding); };
  const invalidate = (state,id) => { const pre=state.calls.get(id); if (pre) pre.invalid=true; for (const job of state.jobs.values()) if (job.call===id) job.invalid=true; };
  return {
    observe(name, body, at) {
      if (!['PreToolUse','PostToolUse','Stop'].includes(name) || !Number.isFinite(at)) return;
      prune(at); const binding=key(body); if (!binding) return; let state=bindings.get(binding);
      if (name==='Stop') {
        if (!state) return; state.lastAt=Math.max(state.lastAt,at);
        if (Array.isArray(body.background_tasks)) {
          const listed=new Set(body.background_tasks.filter(t=>lower(t?.status)==='running').map(t=>clean(t.id)));
          for (const id of state.jobs.keys()) if (!listed.has(id)) state.jobs.delete(id);
          const liveCalls=new Set([...state.jobs.values()].map(v=>v.call)); for (const id of state.calls.keys()) if (!liveCalls.has(id)) state.calls.delete(id);
          if (!state.calls.size && !state.jobs.size) bindings.delete(binding);
        }
        return;
      }
      if (body.tool_name!=='Monitor') return; const id=clean(body.tool_use_id),input=tuple(body); if (!id) return;
      const aliasesMatch=['toolUseId','toolUseID','tool_call_id'].every(k=>!Object.hasOwn(body,k)||body[k]===body.tool_use_id)
        && (!Object.hasOwn(body,'toolName')||body.toolName===body.tool_name) && (!Object.hasOwn(body,'toolInput')||equal(body.toolInput,body.tool_input));
      if (!state) { if (name!=='PreToolUse' || !input || !aliasesMatch || !benign(body) || bindings.size>=1000) return; state={calls:new Map(),jobs:new Map(),lastAt:at}; bindings.set(binding,state); }
      state.lastAt=Math.max(state.lastAt,at); const pre=state.calls.get(id);
      if (!input || !aliasesMatch || !benign(body)) { invalidate(state,id); return; }
      if (name==='PreToolUse') {
        if (pre) { if (JSON.stringify(pre.input)!==JSON.stringify(input)) invalidate(state,id); return; }
        if (state.calls.size<100) state.calls.set(id,{input,at,job:null,invalid:false}); return;
      }
      const response=responseOf(body),requested=input[2] ?? 300000;
      const responseAliasesMatch=['tool_response','toolResponse','tool_result'].filter(k=>Object.hasOwn(body,k)).every(k=>{let v=body[k];if(typeof v==='string')try{v=JSON.parse(v);}catch{return false;}return equal(v,response);});
      if (!pre || pre.invalid) return;
      if (!responseAliasesMatch || at<pre.at || JSON.stringify(pre.input)!==JSON.stringify(input) || Object.keys(response).length!==3
        || Object.keys(response).some(k=>!['taskId','timeoutMs','persistent'].includes(k)) || !/^[A-Za-z0-9_-]{1,128}$/.test(response.taskId || '')
        || ![Math.min(requested,600000),Math.min(requested,1800000)].includes(response.timeoutMs) || response.persistent!==false) { invalidate(state,id); return; }
      if (pre.job && pre.job!==response.taskId) { invalidate(state,id); return; }
      const old=state.jobs.get(response.taskId);
      if (old && old.call!==id) { invalidate(state,old.call); invalidate(state,id); return; }
      pre.job=response.taskId; if (!old && state.jobs.size<100) state.jobs.set(response.taskId,{call:id,at});
    },
    forStop(body,at) { prune(at); const state=bindings.get(key(body)); return new Set(state ? [...state.jobs].filter(([,v])=>!v.invalid && v.at<=at).map(([id])=>id) : []); },
  };
}

function claudeBackgroundToolFailed(value) {
  return Object.entries(value).some(([key, v]) => {
    const k = key.replace(/[_-]/g, '').toLowerCase();
    if (k === 'error') return v != null && v !== '' && v !== false;
    if (k === 'success' || k === 'ok') return v !== true;
    if (k === 'status') return typeof v !== 'string' || /^(error|failed|failure|refused|interrupted|cancelled|canceled)$/i.test(v.trim());
    return /^(iserror|interrupted|isinterrupted|cancelled|iscancelled|canceled|iscanceled|isapierrormessage)$/.test(k) && v !== false;
  });
}

// The feed scopes this index to an admitted native query. A result first
// needs its exact preceding invocation. The plug-in can then recognize a
// byte-identical retransmission of that same successful launch.
function observeClaudeBackgroundTool(calls, name, body, at, validateResult, { repeatExactLaunch = false } = {}) {
  const opaque = v => typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(v);
  const id = body.tool_use_id;
  if (!opaque(id)) return null;
  const kind = body.tool_name;
  const old = calls.get(id);
  const matchesAliases = ['toolUseId', 'toolUseID', 'tool_call_id'].every(k => !Object.hasOwn(body, k) || body[k] === id)
    && (!Object.hasOwn(body, 'toolName') || body.toolName === kind)
    && (!Object.hasOwn(body, 'toolInput') || equal(body.toolInput, body.tool_input));
  const { inputHash } = require('./claude_tool_decision');
  const digest = matchesAliases && inputHash(body.tool_input);
  if (name === 'PreToolUse') {
    if (old) {
      if (!digest || old.kind !== kind || old.digest !== digest) {
        old.closed = true;
        delete old.repeat;
      }
    } else if (calls.size < 512) {
      calls.set(id, { kind, digest, at, closed: !digest });
    }
    return null;
  }
  if (!old || !['PostToolUse', 'PostToolUseFailure'].includes(name)) return null;
  const fingerprint = () => createHash('sha256').update(JSON.stringify(body)).digest('hex');
  if (old.closed) {
    if (repeatExactLaunch && old.repeat && name === 'PostToolUse' && at >= old.repeat.at
      && old.repeat.fingerprint === fingerprint()) return old.repeat.proof;
    delete old.repeat;
    return null;
  }
  old.closed = true;
  const launch = id => {
    const proof = { launch: id };
    if (repeatExactLaunch) old.repeat = { proof, at, fingerprint: fingerprint() };
    return proof;
  };
  if (name !== 'PostToolUse' || old.at > at || kind !== old.kind || !digest || digest !== old.digest) return null;
  const response = responseOf(body);
  const responseAliasesMatch = ['tool_response', 'tool_result', 'toolResponse'].every(k => {
    if (!Object.hasOwn(body, k)) return true;
    let v = body[k];
    if (typeof v === 'string') try { v = JSON.parse(v); } catch { return false; }
    return equal(v, response);
  });
  if (!responseAliasesMatch || claudeBackgroundToolFailed(body) || claudeBackgroundToolFailed(response) || !validateResult(response)) return null;
  if (['tool_use_id', 'toolUseId', 'toolUseID', 'tool_call_id'].some(k => Object.hasOwn(response, k) && response[k] !== id)
    || ['tool_name', 'toolName'].some(k => Object.hasOwn(response, k) && response[k] !== kind)) return null;
  const input = body.tool_input;
  if (kind === 'Bash' && clean(input.command)
    && (!Object.hasOwn(input, 'run_in_background') || typeof input.run_in_background === 'boolean')
    && response.interrupted === false
    && (!Object.hasOwn(response, 'stdout') || typeof response.stdout === 'string')
    && (!Object.hasOwn(response, 'stderr') || typeof response.stderr === 'string')
    && (!Object.hasOwn(response, 'isImage') || response.isImage === false)
    && (!Object.hasOwn(response, 'noOutputExpected') || typeof response.noOutputExpected === 'boolean')) {
    const job = response.backgroundTaskId;
    const aliases = ['background_task_id', 'task_id', 'taskId'].every(k => !Object.hasOwn(response, k) || response[k] === job);
    return opaque(job) && aliases ? launch(job) : null;
  }
  if (kind === 'Monitor' && clean(input.command) && !Object.hasOwn(response, 'backgroundTaskId')
    && Number.isSafeInteger(response.timeoutMs) && response.timeoutMs > 0 && typeof response.persistent === 'boolean') {
    const job = response.taskId;
    return opaque(job) && (!Object.hasOwn(response, 'task_id') || response.task_id === job) ? launch(job) : null;
  }
  if (['TaskStop', 'KillShell'].includes(kind) && !Object.hasOwn(response, 'backgroundTaskId')) {
    const job = input.task_id ?? input.shell_id, command = response.command;
    // An echoed target also appears on native refusals. Only the explicit
    // successful native stop result can settle before the next own census.
    const aliases = ['taskId', 'shell_id', 'background_task_id'].every(k => !Object.hasOwn(response, k) || response[k] === job);
    return opaque(job) && response.task_id === job && aliases
      && (!Object.hasOwn(input, 'shell_id') || input.shell_id === job)
      && (!Object.hasOwn(response, 'status') || response.status === 'stopped')
      && response.task_type === 'local_bash' && typeof command === 'string' && clean(command) === command && command
      && response.message === `Successfully stopped task: ${job} (${command})` ? { stop: job, command } : null;
  }
  return null;
}

// Grading consumes only preceding original hook inputs, in their recorded order.
function hasIndependentClaudeShellStop(inputs, policy = BACKGROUND_POLICY) {
  const tracker = createClaudeMonitorLaunchTracker();
  for (const input of Array.isArray(inputs) ? inputs : []) {
    if (input?.options?.source !== 'hook' || !Number.isFinite(input.options.nowMs)) continue;
    const event = input.event || {}, name = event.name || event.event_name || event.body?.hook_event_name;
    const body = event.body || {};
    tracker.observe(name,body,input.options.nowMs);
    if (name === 'Stop' && claudeBackgroundStopPolicy(body,policy,tracker.forStop(body,input.options.nowMs)).independent_shells) return true;
  }
  return false;
}

module.exports = { hasIndependentClaudeShellStop, createClaudeMonitorLaunchTracker, BACKGROUND_POLICY, HOLD_POLICY, claudeRecordingHoldPolicy, claudeWakeupHoldDropped, claudeRecordingWakeupHoldDropped, FRESHNESS_MS, reduceClaudeBackgroundTasks, snapshotClaudeBackgroundTasks, claudeBackgroundStopPolicy, completeClaudeBackgroundCensus, canonicalBackgroundTaskId, observeClaudeBackgroundTool, claudeBackgroundRootOwner, claudeBackgroundToolFailed };
