'use strict';

const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { bindingAcceptsEvidence } = require('./hook_host_scope');
const { subagentIdentityFromBody } = require('./live_turn_normalizer');
const { claudeTaskNotification, classifyClaudePromptOrigin, isTaskNotification } = require('./done_detection');
const { isUserRequestInterruptedPreview } = require('./request_interrupted_preview');
const { canonicalBackgroundTaskId, completeClaudeBackgroundCensus } = require('./claude_background_tasks');

function desktopCancellationWatch(watch) {
  return watch?.kind === 'ide_agent' && watch.provider === 'claude'
    && ['desktop', 'claude-code-desktop'].includes(watch.surface)
    && !watch.source_kind && !!watch.session_id && !!watch.workspace_path && watch.transcript_path?.endsWith('.jsonl')
    && (watch.source === 'local' ? !watch.host && !watch.remote_host && !watch.remoteHost && !watch.source_host
      && (!watch.execution_mode || watch.execution_mode === 'local')
      : false);
}

function desktopCancellationHookOwns(watch, body) {
  // SSH tracking was cut (2026-11-18): an SSH watch owns no Desktop hook.
  if (!body || watch.source === 'ssh') return false;
  const host = '';
  return bindingAcceptsEvidence(watch, body) && body.session_id === watch.session_id
    && (!body.sessionId || body.sessionId === watch.session_id)
    && body.transcript_path === watch.transcript_path && (!body.transcriptPath || body.transcriptPath === watch.transcript_path)
    && (body.cwd || body.workspace_path) === watch.workspace_path
    && (!body.cwd || body.cwd === watch.workspace_path) && (!body.workspace_path || body.workspace_path === watch.workspace_path)
    && ['host', 'remote_host', 'remoteHost', 'source_host'].every(key => !body[key] || body[key] === host)
    && (!body.source || body.source === watch.source);
}

// SDK child handback is distinct from the host's Stop/cancellation protocol.
// A local plug-in Stop can still census its own child as running until the
// parent receives the native completed task notification.
function childHandbackWatch(watch) {
  return desktopCancellationWatch(watch) || localPluginBackgroundWatch(watch);
}

function desktopOwnChildStop(watch, body, childId) {
  if (!childHandbackWatch(watch) || !desktopCancellationHookOwns(watch, body)
    || (body.hook_event_name || body.event_name) !== 'SubagentStop' || body.agent_id !== childId
    || !/^[A-Za-z0-9_-]{1,200}$/.test(childId) || !body.prompt_id
    || (body.promptId && body.promptId !== body.prompt_id)
    || !Array.isArray(body.background_tasks)) return false;
  const ownPath = childTranscriptPath(watch, childId);
  const safePath = /^~\/\.signal-bank\/replay\/path_[a-f0-9]{12}\.jsonl$/;
  return body.agent_transcript_path === ownPath || /^(?:id|agent)_[a-f0-9]{12}$/.test(childId)
    && safePath.test(watch.transcript_path) && safePath.test(body.agent_transcript_path)
    && body.agent_transcript_path !== watch.transcript_path;
}

function desktopPendingChildHandback(watch, body, childId) {
  return desktopOwnChildStop(watch, body, childId)
    && body.background_tasks.some(job => job?.type === 'subagent' && job.id === childId && job.status === 'running');
}

function desktopChildHandbackNotice(watch, body) {
  if (!childHandbackWatch(watch) || !desktopCancellationHookOwns(watch, body)
    || (body.hook_event_name || body.event_name) !== 'UserPromptSubmit' || subagentIdentityFromBody(body)
    || !body.prompt_id || (body.promptId && body.promptId !== body.prompt_id)) return null;
  const notice = claudeTaskNotification(body);
  return notice && ['completed', 'failed'].includes(notice.status) ? notice : null;
}

// The Desktop SDK can deliver a child's notification within the root query
// that launched it. The query alone does not identify the return: the native
// envelope names both the original Agent call and its exact output file.
function desktopNativeChildOutputFile(watch, childId, file) {
  return typeof file === 'string' && file.length <= 4096 && !/[\r\n\0]/u.test(file)
    && (path.isAbsolute(file) && file.endsWith(`/${watch.session_id}/tasks/${childId}.output`)
      || /^~\/\.signal-bank\/replay\/path_[a-f0-9]{12}\.output$/u.test(file));
}

function desktopHandbackIdentity(watch, body) {
  if (!desktopCancellationWatch(watch) || !desktopCancellationHookOwns(watch, body)
    || (body.hook_event_name || body.event_name) !== 'UserPromptSubmit'
    || subagentIdentityFromBody(body) || !body.prompt_id || body.promptId && body.promptId !== body.prompt_id) return null;
  const notice = claudeTaskNotification(body);
  if (!notice) return null;
  const header = /^<task-notification>\s*<task-id>[^<]+<\/task-id>\s*<tool-use-id>([^<]+)<\/tool-use-id>\s*<output-file>([^<]+)<\/output-file>/u
    .exec(body.prompt || '');
  const retained = !header && /^\[redacted:\d+\]$/u.test(body.prompt || '') ? body.task_notification : null;
  const toolUseId = header?.[1] || retained?.tool_use_id;
  const outputFile = header?.[2] || retained?.output_file;
  if (!/^[A-Za-z0-9_.:-]{1,200}$/u.test(toolUseId || '')
    || !desktopNativeChildOutputFile(watch, notice.id, outputFile)) return null;
  return { ...notice, toolUseId, outputFile };
}

function desktopSameQueryChildHandback(watch, body, stopAt, rows) {
  const notice = desktopHandbackIdentity(watch, body);
  if (notice?.status !== 'completed') return false;
  const matches = rows.filter(({ body: launch, t_ms }) => {
    if (!Number.isFinite(t_ms) || t_ms >= stopAt || !desktopCancellationHookOwns(watch, launch)
      || subagentIdentityFromBody(launch) || launch.prompt_id !== body.prompt_id
      || launch.promptId && launch.promptId !== body.prompt_id) return false;
    const agent = desktopAsyncChildLaunch(launch);
    return agent?.id === notice.id && agent.tool_use_id === notice.toolUseId
      && launch.tool_response.outputFile === notice.outputFile;
  });
  return matches.length === 1;
}

const DESKTOP_ORDERED_CHILD_VARIANT = 'desktop-ordered-20261113';
const DESKTOP_ORDERED_CHILD_VARIANTS = Object.freeze([DESKTOP_ORDERED_CHILD_VARIANT, 'desktop-ordered-5-11492-5']);
const DESKTOP_CURRENT_CANCELLATION_VARIANT = 'desktop-cancellation-5-11492-5';
const DESKTOP_CANCELLATION_VARIANTS = Object.freeze([
  'desktop-cancellation-20261112', DESKTOP_CURRENT_CANCELLATION_VARIANT,
]);

function desktopOrderedChildRecording(rec) {
  const watch = rec?.watch_link;
  if (rec?.provider !== 'claude' || rec.source !== 'local' || watch?.source !== 'local'
    || rec.served_information_route !== 'claude-code-desktop' || rec.claude_hold_policy !== 'hold-v2'
    || !['basic-sub-agent', 'robust-sub-agent'].includes(rec.scenario) || !desktopCancellationWatch(watch)) return false;
  const starts = new Map(), stops = new Map(), returns = new Map();
  const hooks = (rec.hook_events || []).filter(({body}) => desktopCancellationHookOwns(watch, body));
  for (const {body, t_ms: at} of hooks) {
    const event = body.hook_event_name || body.event_name;
    const id = body.agent_id;
    if (!Number.isSafeInteger(at) || at < 0 || !body.prompt_id || body.promptId && body.promptId !== body.prompt_id) continue;
    if (event === 'SubagentStart' && /^[A-Za-z0-9_-]{1,200}$/.test(id || '') && !starts.has(id)) starts.set(id, { at, query: body.prompt_id });
    if (desktopPendingChildHandback(watch, body, id) && !stops.has(id)) stops.set(id, { at, query: body.prompt_id });
    const notice = desktopChildHandbackNotice(watch, body);
    if (notice?.status === 'completed' && !returns.has(notice.id)) returns.set(notice.id, { at, query: body.prompt_id, body });
  }
  const origin = Date.parse(rec.recorded_at);
  const children = Object.entries(rec.subagent_child_transcripts || {});
  if (!Number.isFinite(origin) || children.length !== 2 || starts.size !== 2) return false;
  const { desktopSdkPrefix, ownRecord } = require('./claude_child_handback');
  const episodes = [];
  for (const [id, rows] of children) {
    const start = starts.get(id), stop = stops.get(id), handback = returns.get(id);
    if (!start || !stop || !handback || start.query !== stop.query
      || stop.query === handback.query && !desktopSameQueryChildHandback(watch, handback.body, stop.at, hooks)
      || start.at >= stop.at || stop.at >= handback.at || !Array.isArray(rows)) return false;
    const context = { childId: id, parentSessionId: watch.session_id, watchTracking: watch };
    const first = rows[0]?.record;
    if (!desktopSdkPrefix(first, context) || !ownRecord(first, context) || first.cwd !== watch.workspace_path) return false;
    const own = rows.filter(({record}) => ownRecord(record, context) && record.cwd === watch.workspace_path
      && record.entrypoint === 'claude-desktop' && record.isApiErrorMessage !== true).map(({record}) => record);
    const used = own.some(record => record.type === 'assistant' && record.message?.content?.some?.(block => block.type === 'tool_use'
      && hooks.some(({body,t_ms:at}) => at > start.at && at < stop.at && body.agent_id === id
        && body.prompt_id === start.query && (body.hook_event_name || body.event_name) === 'PostToolUse'
        && body.tool_use_id === block.id && body.tool_name === block.name && body.is_error !== true)));
    const terminal = own.some(record => record.type === 'assistant' && record.message.stop_reason === 'end_turn'
      && Date.parse(record.timestamp) > origin + start.at && Date.parse(record.timestamp) <= origin + stop.at
      && record.message.content?.some?.(block => block.type === 'text' && block.text));
    if (!used || !terminal) return false;
    episodes.push({ id, start, handback });
  }
  episodes.sort((a,b) => a.start.at - b.start.at);
  const [first, second] = episodes;
  return first.handback.at < second.start.at && first.handback.query === second.start.query
    && rec.live_feed_rows?.some(({row,t_ms:at}) => at >= second.handback.at && row?.session_key === watch.session_id
      && row.state === 'done' && episodes.every(({id}) => row.agents?.some(a => a.id === id && a.state === 'done')));
}

function desktopChildHandbacks(watch, query, rows, retained = {}) {
  const children = new Map(Object.entries(retained));
  for (const { body, t_ms: at } of rows) {
    if (!body || !Number.isFinite(at) || !desktopCancellationHookOwns(watch, body)) continue;
    const event = body.hook_event_name || body.event_name;
    const child = subagentIdentityFromBody(body);
    // The observed SubagentStop can still list the same child as running. In that case
    // the parent's matching task notification is the independent hand-back boundary.
    if (!child && event === 'UserPromptSubmit') {
      const notice = claudeTaskNotification(body);
      if (children.has(notice?.id)) children.set(notice.id, true);
    }
    if (body.prompt_id !== query || (body.promptId && body.promptId !== query)) continue;
    if (event === 'SubagentStart' && child && /^[a-zA-Z0-9_-]{1,200}$/.test(child.id) && !children.has(child.id)) {
      children.set(child.id, false);
    }
    if (!child && event === 'PostToolUse' && body.tool_name === 'Agent') {
      const result = body.tool_response;
      if (result?.isAsync === true && result.status === 'async_launched' && typeof result.agentId === 'string'
        && /^[a-zA-Z0-9_-]{1,200}$/.test(result.agentId) && !children.has(result.agentId)) children.set(result.agentId, false);
    }
    if (event === 'SubagentStop' && children.has(child?.id)
      && !body.background_tasks?.some?.(task => task?.type === 'subagent' && task.id === child.id && task.status === 'running')
      && body.agent_transcript_path === path.posix.join(watch.transcript_path.slice(0, -6), 'subagents', `agent-${child.id}.jsonl`)) {
      children.set(child.id, true);
    }
  }
  return Object.fromEntries(children);
}

function desktopKilledChildNotice(body) {
  const notice = claudeTaskNotification(body);
  if (notice?.status !== 'killed' || !/^[A-Za-z0-9_-]{1,200}$/.test(notice.id)) return null;
  const toolUseId = body.claude_prompt_classification && /^\[redacted:\d+\]$/.test(body.prompt)
    ? body.task_notification?.tool_use_id
    : /^<task-notification>\s*<task-id>[^<]+<\/task-id>\s*<tool-use-id>([^<]+)<\/tool-use-id>/.exec(body.prompt)?.[1];
  return /^[A-Za-z0-9_.:-]{1,200}$/.test(toolUseId || '') ? { ...notice, tool_use_id: toolUseId } : null;
}

function desktopAsyncChildLaunch(body) {
  const result = body.tool_response;
  if ((body.hook_event_name || body.event_name) !== 'PostToolUse' || body.tool_name !== 'Agent'
    || body.is_error === true || result?.isAsync !== true || result.status !== 'async_launched'
    || !/^[A-Za-z0-9_-]{1,200}$/.test(result.agentId || '')
    || !/^[A-Za-z0-9_.:-]{1,200}$/.test(body.tool_use_id || '')) return null;
  return { id: result.agentId, tool_use_id: body.tool_use_id };
}

// Desktop's own Stop in the background task row has no root interruption
// transcript. The root callback carries a killed child and its Agent call.
// Join both to the async launch and the parent's earlier Stop roster.
function desktopChildStopCancellation(watch, rows, nowMs, nativeStops = [], previous = null) {
  const linkedAt = Date.parse(watch.linked_at);
  if (!Number.isFinite(linkedAt) || !nativeStops.length && !previous?.stopped_children) return null;
  const byQuery = new Map(nativeStops.map(notice => [notice.query, notice]));
  let humanQuery = '', rootQuery = '', cancellation = null;
  let pendingCrons = [];
  const launched = new Map(), running = new Set();
  for (const {body, t_ms: at} of rows) {
    if (!Number.isFinite(at) || at > nowMs || !desktopCancellationHookOwns(watch, body)) continue;
    const event = body.hook_event_name || body.event_name;
    // A same-session re-arm is linked by the Submit itself, just after the
    // tap records it. Its query can identify post-link launch/Stop evidence.
    if (at < linkedAt && event !== 'UserPromptSubmit') continue;
    const query = body.prompt_id;
    if (typeof query !== 'string' || !query || body.promptId && body.promptId !== query) continue;
    const child = subagentIdentityFromBody(body);
    if (child) {
      if (event === 'SubagentStop'
        && !body.background_tasks?.some?.(task => task?.type === 'subagent' && task.id === child.id && task.status === 'running')
        && body.agent_transcript_path === path.posix.join(watch.transcript_path.slice(0, -6), 'subagents', `agent-${child.id}.jsonl`)) {
        running.delete(child.id);
      }
      continue;
    }
    if (event === 'UserPromptSubmit') {
      const notice = claudeTaskNotification(body);
      if (notice) {
        const killed = desktopKilledChildNotice(body);
        const native = byQuery.get(query);
        const joined = !!native && native.id === killed?.id && native.tool_use_id === killed?.tool_use_id
          && native.at >= linkedAt && native.at <= nowMs;
        const carried = !!killed && previous?.query === humanQuery && previous.stopped_children?.[killed.id] === at;
        if (at >= linkedAt && humanQuery && query !== rootQuery && killed && running.has(killed.id)
          && launched.get(killed.id) === killed.tool_use_id && (joined || carried)) {
          cancellation ||= { query: humanQuery, native_at: joined ? new Date(native.at).toISOString() : previous.native_at,
            stopped_children: Object.create(null) };
          cancellation.stopped_children[killed.id] = at;
        }
        if (notice.status !== 'killed' || joined || carried) running.delete(notice.id);
      } else if (!isUserRequestInterruptedPreview(body.prompt)
        && classifyClaudePromptOrigin(body, pendingCrons).origin === 'human'
        && (!body.claude_prompt_classification || body.claude_prompt_classification.kind === 'user_message')) {
        if (humanQuery === query) continue;
        humanQuery = query;
        cancellation = null;
        launched.clear();
        running.clear();
        pendingCrons = [];
      }
      rootQuery = query;
    } else if (query === rootQuery) {
      const launch = desktopAsyncChildLaunch(body);
      if (launch) launched.set(launch.id, launch.tool_use_id);
      if (event === 'Stop') {
        pendingCrons = Array.isArray(body.session_crons) ? body.session_crons : [];
        for (const task of Array.isArray(body.background_tasks) ? body.background_tasks : []) {
          if (task?.type === 'subagent' && task.status === 'running' && /^[A-Za-z0-9_-]{1,200}$/.test(task.id || '')) {
            running.add(task.id);
          }
        }
      }
    }
  }
  return cancellation && { ...cancellation, children: Object.fromEntries(
    [...running, ...Object.keys(cancellation.stopped_children)].map(id => [id, !running.has(id)])) };
}

// Desktop restarts the owner of a finite child shell before submitting the
// root hand-back. The current root Stop, its completed child notification and
// the child's own Bash result identify this resumed child.
function desktopBackgroundChildStart(watch, body, hooks, nowMs, doneAt = nowMs) {
  if (localPluginBackgroundWatch(watch)) {
    const carried = currentPluginBackgroundChildWake(watch,nowMs);
    return carried?.body === body ? carried : null;
  }
  if (!body || !desktopCancellationWatch(watch)
    || (body.hook_event_name || body.event_name) !== 'SubagentStart' || !desktopCancellationHookOwns(watch, body)) return null;
  const child = subagentIdentityFromBody(body);
  const query = body.prompt_id;
  if (!child || !query || (body.promptId && body.promptId !== query)) return null;
  const owned = hooks.filter(h => h.t_ms <= nowMs && desktopCancellationHookOwns(watch, h.body));
  const event = h => h.body.hook_event_name || h.body.event_name;
  const stop = owned.findLast(h => event(h) === 'Stop' && !subagentIdentityFromBody(h.body));
  const notice = owned.findLast(h => event(h) === 'UserPromptSubmit' && !subagentIdentityFromBody(h.body));
  if (!stop || !notice || notice.t_ms >= stop.t_ms || stop.t_ms > doneAt
    || stop.body.prompt_id !== query || notice.body.prompt_id !== query) return null;
  const handback = claudeTaskNotification(notice.body);
  if (handback?.id !== child.id || handback.status !== 'completed') return null;
  const jobs = stop.body.background_tasks;
  if (!Array.isArray(jobs)) return null;
  const running = new Set(jobs.filter(job => job?.type === 'shell' && job.status === 'running')
    .map(job => canonicalBackgroundTaskId(job.id)).filter(Boolean));
  const launch = owned.find(h => {
    const b = h.body, response = b.tool_response;
    return h.t_ms < notice.t_ms && event(h) === 'PostToolUse' && b.tool_name === 'Bash'
      && b.is_error !== true && b.agent_id === child.id && response?.interrupted !== true
      && response?.is_error !== true && !response?.error && running.has(response?.backgroundTaskId);
  });
  return launch ? { child, launch } : null;
}

// Re-arming advances linked_at. Pass the admitted hook's own clock to the
// child fold as long as the live watch still owns that same hook object.
const pluginChildResumes = new WeakMap();
const childToken = /^[A-Za-z0-9_-]{1,200}$/;
const callToken = /^[A-Za-z0-9_.:-]{1,200}$/;
const queryUuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const eventName = body => body?.hook_event_name || body?.event_name;

function currentPluginBackgroundChildWake(watch, nowMs) {
  const carried = localPluginBackgroundWatch(watch) && pluginChildResumes.get(watch);
  return carried && carried.at <= nowMs && pluginBackgroundHook(watch,carried.body,'SubagentStart',carried.prompt,carried.child.id)
    ? carried : null;
}

function localPluginBackgroundWatch(watch) {
  return watch?.kind === 'ide_agent' && watch.provider === 'claude' && watch.surface === 'plugin'
    && watch.source === 'local' && !watch.source_kind
    && ['host','remote_host','remoteHost','source_host','sourceHost','hostname'].every(key => !watch[key])
    && (watch.native_source_state == null || watch.native_source_state === 'observed')
    && watch.source_available !== false && watch.lifecycle_available !== false
    && (!watch.execution_mode || watch.execution_mode === 'local') && !!watch.session_id && !!watch.workspace_path
    && path.posix.isAbsolute(watch.transcript_path || '') && watch.transcript_path.endsWith('.jsonl');
}

function pluginBackgroundHook(watch, body, name, prompt, childId) {
  if (!body || body.manual === true || body.cwd !== watch.workspace_path || body.prompt_id !== prompt
    || !queryUuid.test(prompt || '') || !desktopCancellationHookOwns(watch, body)
    || (childId ? body.agent_id !== childId : !!body.agent_id)
    || eventName(body) !== name
    || ['hook_event_name', 'event_name', 'hookEventName'].some(key => Object.hasOwn(body,key) && body[key] !== name)) return false;
  const result = name === 'PostToolUse' || name === 'PostToolUseFailure';
  const tool = name === 'PreToolUse' || result;
  const { background_tasks, ...header } = body;
  const { matchesClaudeBackgroundSourceHeaders } = require('./claude_tool_decision');
  const scope = {
    prompt, childId, childTranscript: childId && childTranscriptPath(watch, childId),
    toolId:tool ? body.tool_use_id : undefined, toolName:tool ? body.tool_name : undefined,
    phase:result ? 'result-hook' : tool ? 'invocation' : 'prompt',
  };
  return matchesClaudeBackgroundSourceHeaders(header, watch, scope)
    && (background_tasks === undefined || Array.isArray(background_tasks)
      && background_tasks.every(item => matchesClaudeBackgroundSourceHeaders(item, watch, scope)));
}

function childTranscriptPath(watch, id) {
  return path.posix.join(watch.transcript_path.slice(0, -6), 'subagents', `agent-${id}.jsonl`);
}

function pluginBackgroundChildStop(watch, row, episode) {
  const { body, t_ms:at, seq } = row;
  const { child, job, prompt, at:startedAt } = episode;
  return Number.isSafeInteger(seq) && seq > episode.seq && at >= startedAt && eventName(body) === 'SubagentStop'
    && body.agent_type === child.type
    && body.agent_transcript_path === childTranscriptPath(watch, child.id)
    && pluginBackgroundHook(watch, body, 'SubagentStop', prompt, child.id)
    && completeClaudeBackgroundCensus(body)
    && !body.background_tasks.some(item => canonicalBackgroundTaskId(item.id) === job);
}

function stoppedPluginJob(watch, rows, {child, initial, prompt, job, command}) {
  const { observeClaudeBackgroundTool } = require('./claude_background_tasks');
  const { matchesClaudeBackgroundSourceHeaders } = require('./claude_tool_decision');
  const scopes = new Map();
  for (const {body,t_ms:at} of rows) {
    const name=eventName(body), owner=body.agent_id || undefined, query=body.prompt_id;
    if (!['TaskStop','KillShell'].includes(body.tool_name) || owner && (owner !== child.id
      || body.agent_type != null && body.agent_type !== child.type)
      || query !== initial && query !== prompt || !['PreToolUse','PostToolUse','PostToolUseFailure'].includes(name)
      || !pluginBackgroundHook(watch,body,name,query,owner)) continue;
    const key=JSON.stringify([owner,query]);
    if (!scopes.has(key)) scopes.set(key,new Map());
    const stop=observeClaudeBackgroundTool(scopes.get(key),name,body,at,response=>
      matchesClaudeBackgroundSourceHeaders(response,watch,{prompt:query,childId:owner,
        toolId:body.tool_use_id,toolName:body.tool_name,phase:'result'}));
    if (stop?.stop === job && stop.command === command) return true;
  }
  return false;
}

function pluginBackgroundChildCandidate(watch, body, hooks, nowMs, doneAt) {
  if (!localPluginBackgroundWatch(watch)) return null;
  const id = body?.agent_id, prompt = body?.prompt_id;
  if (eventName(body) !== 'SubagentStart' || !childToken.test(id || '')
    || !pluginBackgroundHook(watch, body, 'SubagentStart', prompt, id)) return null;
  const child = subagentIdentityFromBody(body);
  if (child?.id !== id) return null;
  const rows = hooks.filter(row => Number.isSafeInteger(row.seq) && Number.isSafeInteger(row.t_ms)
    && row.t_ms <= nowMs && desktopCancellationHookOwns(watch, row.body));
  const wakeIndex = rows.findLastIndex(row => row.body === body);
  const wake = rows[wakeIndex];
  const linkedAt = Date.parse(watch.linked_at || '');
  if (!wake || wake.t_ms <= doneAt || !Number.isFinite(linkedAt) || wake.t_ms < linkedAt
    || rows.some((row,index) => index > 0 && row.seq <= rows[index-1].seq)
    || rows.slice(wakeIndex+1).some(row => row.body.agent_id === id
      && ['SubagentStart','SubagentStop','Stop'].includes(eventName(row.body))
      || eventName(row.body) === 'UserPromptSubmit' && !subagentIdentityFromBody(row.body))) return null;
  const before = rows.slice(0,wakeIndex);
  const root = before.filter(row => !subagentIdentityFromBody(row.body));
  const submit = root.filter(row => eventName(row.body) === 'UserPromptSubmit');
  const [human, handback] = submit.slice(-2);
  const stop = root.findLast(row => eventName(row.body) === 'Stop');
  const previous = before.findLast(row => row.body.agent_id === id
    && ['SubagentStart', 'SubagentStop', 'Stop'].includes(eventName(row.body)));
  if (!human || !handback || !stop || eventName(previous?.body) !== 'SubagentStop'
    || previous.t_ms >= handback.t_ms || handback.t_ms >= stop.t_ms || stop.t_ms > doneAt) return null;
  const initial = human.body.prompt_id;
  const priorStop = root.findLast(row => row.t_ms < human.t_ms && eventName(row.body) === 'Stop');
  if (initial === prompt || typeof human.body.prompt !== 'string' || !human.body.prompt.trim()
    || isTaskNotification(human.body.prompt) || human.body.task_notification || isUserRequestInterruptedPreview(human.body.prompt)
    || classifyClaudePromptOrigin(human.body, Array.isArray(priorStop?.body.session_crons) ? priorStop.body.session_crons : []).origin !== 'human'
    || !pluginBackgroundHook(watch, human.body, 'UserPromptSubmit', initial)
    || !pluginBackgroundHook(watch, handback.body, 'UserPromptSubmit', prompt)
    || !pluginBackgroundHook(watch, stop.body, 'Stop', prompt)
    || previous.body.agent_type !== child.type
    || previous.body.agent_transcript_path !== childTranscriptPath(watch, id)
    || !pluginBackgroundHook(watch, previous.body, 'SubagentStop', initial, id)) return null;

  const { taskNotice, taskNoticeHeader } = require('./claude_cli310_fork_metadata');
  let notice;
  try { notice = taskNotice(handback.body.prompt, { sid:watch.session_id, childId:id,
    parentToolUseId:taskNoticeHeader(handback.body.prompt).parentToolUseId }); }
  catch { return null; }
  if (!notice.pending_own_background || notice.result !== previous.body.last_assistant_message) return null;

  const episode = before.filter(row => row.t_ms > human.t_ms && row.t_ms < previous.t_ms);
  const childHooks = episode.filter(row => row.body.agent_id === id);
  const initialStarts = childHooks.filter(row => eventName(row.body) === 'SubagentStart');
  const [initialStart] = initialStarts;
  if (initialStarts.length !== 1 || childHooks.some(row => ['SubagentStop','Stop'].includes(eventName(row.body))
    && !isDeepStrictEqual(row.body,previous.body))
    || !initialStart.body.agent_type || initialStart.body.agent_type !== body.agent_type
    || !pluginBackgroundHook(watch, initialStart.body, 'SubagentStart', initial, id)) return null;
  const rootCall = notice.parent_tool_use_id;
  const agentHooks = episode.filter(row => row.body.tool_use_id === rootCall);
  const [agentPre, agentPost] = agentHooks;
  const result = agentPost?.body.tool_response;
  const { matchesClaudeBackgroundSourceHeaders } = require('./claude_tool_decision');
  const { observeClaudeBackgroundTool, claudeBackgroundToolFailed } = require('./claude_background_tasks');
  const input = agentPre?.body.tool_input;
  if (agentHooks.length !== 2 || !input || typeof input !== 'object' || Array.isArray(input)
    || agentPre.t_ms < linkedAt || agentPre.t_ms >= agentPost.t_ms
    // Native child startup and the Agent launch result can arrive in either order.
    // Both follow this exact parent call, joined below by its tool and child IDs.
    || agentPre.t_ms > initialStart.t_ms || eventName(agentPre.body) !== 'PreToolUse' || eventName(agentPost.body) !== 'PostToolUse'
    || agentPre.body.tool_name !== 'Agent' || agentPost.body.tool_name !== 'Agent' || input.subagent_type !== body.agent_type
    || !pluginBackgroundHook(watch, agentPre.body, 'PreToolUse', initial)
    || !pluginBackgroundHook(watch, agentPost.body, 'PostToolUse', initial)
    || !isDeepStrictEqual(agentPost.body.tool_input,input) || [agentPre,agentPost].some(({body})=>
      Object.hasOwn(body,'toolInput') && !isDeepStrictEqual(body.toolInput,input))
    || result?.agentId !== id || result.isAsync !== true
    || result.status !== 'async_launched' || result.outputFile !== notice.output_file
    || ['toolResponse', 'tool_result'].some(key => Object.hasOwn(agentPost.body,key) && !isDeepStrictEqual(agentPost.body[key],result))
    || claudeBackgroundToolFailed(agentPost.body) || claudeBackgroundToolFailed(result)
    || !matchesClaudeBackgroundSourceHeaders(result, watch, { prompt:initial, childId:id, toolId:rootCall, toolName:'Agent', phase:'result' })) return null;

  if (!completeClaudeBackgroundCensus(stop.body) || !completeClaudeBackgroundCensus(previous.body)) return null;
  const running = stop.body.background_tasks;
  if (running.length !== 1 || running[0].type !== 'shell') return null;
  const job = canonicalBackgroundTaskId(running[0].id);
  if (!callToken.test(job || '')
    || !previous.body.background_tasks.some(item => isDeepStrictEqual(item,running[0]))) return null;
  const bashHooks = childHooks.filter(row => row.t_ms > initialStart.t_ms && row.body.tool_name === 'Bash');
  const [pre, launch] = bashHooks;
  if (bashHooks.length !== 2 || pre.body.tool_input?.run_in_background !== true || pre.t_ms >= launch.t_ms
    || eventName(pre.body) !== 'PreToolUse' || eventName(launch.body) !== 'PostToolUse'
    || !pluginBackgroundHook(watch, pre.body, 'PreToolUse', initial, id)
    || !pluginBackgroundHook(watch, launch.body, 'PostToolUse', initial, id)
    || launch.body.tool_input?.command !== running[0].command) return null;
  const calls = new Map();
  observeClaudeBackgroundTool(calls, 'PreToolUse', pre.body, pre.t_ms);
  const proof = observeClaudeBackgroundTool(calls, 'PostToolUse', launch.body, launch.t_ms,
    response => matchesClaudeBackgroundSourceHeaders(response, watch, { prompt:initial, childId:id,
      toolId:pre.body.tool_use_id, toolName:'Bash', phase:'result' }));
  if (proof?.launch !== job || stoppedPluginJob(watch,rows.slice(rows.indexOf(launch)+1),{
    child,initial,prompt,job,command:launch.body.tool_input.command,
  })) return null;
  return { child, launch, job, prompt, parentPrompt:initial, at:wake.t_ms, seq:wake.seq, stopAt:stop.t_ms,
    interimText:notice.result, interimAt:previous.t_ms, body, plugin:true };
}

function finishedChildWakeWatch(task, nowMs) {
  const watch = task?.completed_watch_tracking;
  const finished = task?.watch_finished;
  const doneAt = Date.parse(finished?.at);
  if (!watch || !finished || finished.needs_input || !['todo','done'].includes(task.status)
    || task.watch_tracking || task.paused_watch_tracking || watch.clear_cancelled || watch.claude_desktop_cancel
    || !Number.isFinite(doneAt) || nowMs <= doneAt) return null;
  return {watch,doneAt};
}

function preparePluginBackgroundChildWake(task, body, hooks, nowMs) {
  const finished = finishedChildWakeWatch(task, nowMs);
  const episode = finished && pluginBackgroundChildCandidate(finished.watch, body, hooks, nowMs, finished.doneAt);
  return episode ? {watch:finished.watch,episode} : null;
}

// A local Claude Code CLI watch (the hold-v2 CLI route, claude_hold_v2_phases); SSH was cut on 2026-11-18.
function cliChildResumeWatch(watch) {
  return watch?.kind === 'ide_agent' && watch.provider === 'claude' && watch.surface === 'cli'
    && !watch.source_kind && !!watch.session_id
    && watch.source !== 'ssh' && !watch.host && !watch.remote_host;
}

function cliChildResumeHookOwns(watch, body) {
  return !!body && body.manual !== true && bindingAcceptsEvidence(watch, body)
    && body.session_id === watch.session_id && (!body.sessionId || body.sessionId === watch.session_id)
    && (!watch.transcript_path || !body.transcript_path || body.transcript_path === watch.transcript_path)
    && (!watch.workspace_path || !body.cwd || body.cwd === watch.workspace_path);
}

// hold-v2 CLI: a handed-back child that its own background shell resumes starts again under the
// same agent_id (native SubagentStart) after the row went Done. That start is the resume the CLI
// ladder grades (claude_hold_v2_phases: "a SubagentStart re-starting a child this session already
// ran"). Record shape and IDs only: an owned SubagentStart whose agent_id an owned SubagentStart of
// the same watched session already started before that Done. A brand-new child, a redelivered
// start of one, or another session or machine never re-arms.
function cliBackgroundChildStart(watch, body, hooks, nowMs, doneAt) {
  if (!cliChildResumeWatch(watch) || eventName(body) !== 'SubagentStart' || !cliChildResumeHookOwns(watch, body)) return null;
  const child = subagentIdentityFromBody(body);
  if (!child || child.id !== body.agent_id || !childToken.test(child.id)) return null;
  const prior = (Array.isArray(hooks) ? hooks : []).find(h => h && h.body !== body && Number.isFinite(h.t_ms)
    && h.t_ms < doneAt && h.t_ms <= nowMs && eventName(h.body) === 'SubagentStart'
    && h.body.agent_id === child.id && cliChildResumeHookOwns(watch, h.body));
  return prior ? { child, prior } : null;
}

function desktopBackgroundChildRearm(task, body, hooks, nowMs, ownNativePluginWake) {
  const finished = finishedChildWakeWatch(task, nowMs);
  if (!finished) return null;
  const {watch,doneAt} = finished;
  if (cliChildResumeWatch(watch)) return cliBackgroundChildStart(watch, body, hooks, nowMs, doneAt) ? watch : null;
  if (!localPluginBackgroundWatch(watch)) return desktopBackgroundChildStart(watch, body, hooks, nowMs, doneAt) ? watch : null;
  const proof = pluginBackgroundChildCandidate(watch, body, hooks, nowMs, doneAt);
  if (!proof || ownNativePluginWake?.(watch, proof) !== true) return null;
  const { launch, ...resume } = proof;
  pluginChildResumes.set(watch, resume);
  return watch;
}

function desktopCancelledWatchMayRearm(watch, snapshot, body) {
  if (!desktopCancellationWatch(watch) || (!watch.clear_cancelled && !watch.claude_desktop_cancel)) return true;
  const cancelled = watch.claude_desktop_cancel;
  return desktopCancellationHookOwns(watch, body) && !subagentIdentityFromBody(body)
    && snapshot.root_prompt_origin === 'human' && !!body.prompt_id && body.prompt_id !== cancelled?.query
    && Date.parse(snapshot.updated_at) >= (Date.parse(cancelled?.observed_at || watch.clear_cancelled_at) || 0);
}

function desktopClaudeRearmWatch(task) {
  const active = task.watch_tracking;
  if (desktopCancellationWatch(active) && active.claude_desktop_cancel) return active;
  const paused = task.paused_watch_tracking;
  if (desktopCancellationWatch(paused) && paused.claude_desktop_cancel) return paused;
  return task.status !== 'waiting' ? task.completed_watch_tracking : null;
}

function desktopCompletionNeedsCancellationRead(watch, hint) {
  return !!watch.claude_desktop_cancel
    || ['task_notification', 'native_system', 'native_pending_cron_match'].includes(hint?.root_prompt_origin);
}

function desktopCancellationRecordingProblems(rec) {
  const watch = rec.watch_link;
  const checkpoints = rec.user_signals?.filter(s => s.type === 'cancel' && s.label === 'child_handback_after_stop') || [];
  if (!desktopCancellationWatch(watch) || checkpoints.length !== 1) return ['native child hand-back checkpoint required'];
  const linkedAt = Date.parse(watch.linked_at), origin = Date.parse(rec.recorded_at), at = checkpoints[0].t_ms;
  if (!Number.isFinite(linkedAt) || !Number.isFinite(origin) || !Number.isSafeInteger(at)) return ['native cancellation clocks required'];
  const hooks = (rec.hook_events || []).map(h => ({ body: h.body, t_ms: origin + h.t_ms }));
  const before = hooks.filter(h => h.t_ms < origin + at);
  const boundary = hooks.filter(h => h.t_ms === origin + at && h.body && desktopCancellationHookOwns(watch, h.body)
    && (h.body.hook_event_name || h.body.event_name) === 'UserPromptSubmit' && !subagentIdentityFromBody(h.body));
  const notification = boundary.length === 1 ? claudeTaskNotification(boundary[0].body) : null;
  if (!notification) return ['owned child hand-back hook required'];
  const { claudeDesktopTranscriptCompletion } = require('./claude_tracker');
  const snapshot = (rec.transcript_phases || []).findLast(p => p.t_ms < at && p.state === 'generating');
  const cancel = claudeDesktopTranscriptCompletion(rec.transcripts?.[snapshot?.transcript_ref], watch)?.interruption;
  const interruptedAt = Date.parse(cancel?.native_at);
  if (!Number.isFinite(interruptedAt) || interruptedAt >= origin + at) return ['owned root interruption before child hand-back required'];
  const atInterrupt = desktopChildHandbacks(watch, cancel.query, before.filter(h => h.t_ms <= interruptedAt));
  const open = desktopChildHandbacks(watch, cancel.query, before);
  const closed = desktopChildHandbacks(watch, cancel.query, [...before, ...boundary], open);
  if (atInterrupt[notification.id] !== false || open[notification.id] !== false || closed[notification.id] !== true
    || Object.values(closed).some(ended => !ended)) {
    return ['native child birth and hand-back required'];
  }
  return [];
}

module.exports = { desktopCancellationWatch, desktopCancellationHookOwns, desktopOwnChildStop, desktopPendingChildHandback,
  desktopChildHandbackNotice, desktopHandbackIdentity, desktopSameQueryChildHandback, desktopNativeChildOutputFile,
  DESKTOP_CURRENT_CANCELLATION_VARIANT, DESKTOP_CANCELLATION_VARIANTS,
  DESKTOP_ORDERED_CHILD_VARIANT, DESKTOP_ORDERED_CHILD_VARIANTS, desktopOrderedChildRecording,
  desktopChildHandbacks, desktopCancelledWatchMayRearm,
  desktopClaudeRearmWatch, desktopCompletionNeedsCancellationRead, desktopCancellationRecordingProblems,
  desktopAsyncChildLaunch, desktopKilledChildNotice, desktopChildStopCancellation,
  desktopBackgroundChildStart, cliBackgroundChildStart, desktopBackgroundChildRearm, preparePluginBackgroundChildWake, currentPluginBackgroundChildWake, pluginBackgroundChildStop };
