/* Exact native Claude Code web identity; shared by MAIN, isolated world and Node. */
(function initCodeWatchSignals(root) {
  const cowork = typeof module === 'object' && module.exports
    ? require('./cowork-watch-signals') : root.__orchestraCoworkWatchSignals;
  const SUFFIX = /^[A-Za-z0-9]{1,160}$/;
  const ID = /^[A-Za-z0-9_.:-]{1,200}$/;
  // Opt-in content caps. The server clamps again; these bound the wire payload.
  const CONTENT_CAPS = { text: 8000, result: 8000, detail: 200, prompt: 200, name: 120, resultText: 2000, taskOutput: 2000, budget: 150000 };
  const AGENT_TOOLS = ['Agent', 'Task'];
  // Current SDK children end their run by calling this tool with their report (input `message`),
  // not with a final assistant text; the parent's Agent result then only points at the message.
  const HANDBACK_TOOL = 'SubagentHandback';
  function identity(value) {
    if (typeof value !== 'string') return null;
    const match = /^(session_|cse_)([A-Za-z0-9]+)$/.exec(value);
    if (!match || !SUFFIX.test(match[2])) return null;
    return { session_id: `cse_${match[2]}`, page_session_id: `session_${match[2]}` };
  }
  function pageIdentity(raw) {
    try {
      const url = new URL(raw);
      if (url.origin !== 'https://claude.ai') return null;
      const match = /^\/code\/(session_[A-Za-z0-9]+)\/?$/.exec(url.pathname);
      return match ? identity(match[1]) : null;
    } catch (_) { return null; }
  }
  function endpointIdentity(raw, base = 'https://claude.ai') {
    try {
      const url = new URL(raw, base);
      if (url.origin !== 'https://claude.ai') return null;
      // These are the metadata and durable-history routes observed on Code web.
      const match = /^\/v1\/code\/sessions\/(session_[A-Za-z0-9]+)(\/events)?\/?$/.exec(url.pathname);
      if (!match) return null;
      return { ...identity(match[1]), kind: match[2] ? 'events' : 'metadata' };
    } catch (_) { return null; }
  }
  function hasRemoteCowork(value) {
    return !!value && typeof value === 'object' && Object.hasOwn(value, 'remote_cowork');
  }
  function qualifySession(pageUrl, requestUrl, body) {
    const page = pageIdentity(pageUrl), endpoint = endpointIdentity(requestUrl, pageUrl);
    const session = body?.response_shape;
    if (!page || !endpoint || endpoint.kind !== 'metadata' || endpoint.session_id !== page.session_id
      || !session || session.id !== page.session_id || session.environment_kind !== 'anthropic_cloud'
      || session.config?.origin !== 'web_claude_ai' || hasRemoteCowork(session.client_metadata)
      || hasRemoteCowork(session.config.client_metadata)) return null;
    const sources = session.config.sources;
    if (!Array.isArray(sources) || sources.length !== 1 || sources[0]?.type !== 'git_repository') return null;
    let repository;
    try {
      const url = new URL(sources[0].url);
      if (url.origin !== 'https://github.com' || url.username || url.password || url.search || url.hash
        || !/^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/?$/.test(url.pathname)) return null;
      repository = url.origin + url.pathname.replace(/\/$/, '');
    } catch (_) { return null; }
    return { ...page, surface: 'code', environment_kind: 'anthropic_cloud', origin: 'web_claude_ai',
      environment_id: typeof session.environment_id === 'string' ? session.environment_id : '',
      model: typeof session.config.model === 'string' ? session.config.model : '', repository };
  }
  // The reasoning effort a Code session states, with the model it belongs to (U10). Code web's
  // turn-start (system/init) events name the model but no effort (live run 2026-09-26), so the only
  // place a Code session states its effort is its own session object: `config.effort_level` beside
  // `config.model` (observed 'xhigh' on a web_claude_ai session, 2026-09-12). Only the lowercased
  // level word and the model id cross; nothing else of the session object is read. Null when the
  // session states no effort (Haiku has none) or no model to own it.
  const LEVEL_WORD = /^[a-z][a-z0-9_-]{0,23}$/;
  const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:@[\]+-]{0,95}$/;
  function cleanLevel(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const effort = typeof value.effort === 'string' ? value.effort.toLowerCase() : '';
    const model = typeof value.model === 'string' ? value.model : '';
    if (!LEVEL_WORD.test(effort) || !MODEL_ID.test(model) || /@[^@]*\./.test(model)) return null;
    return { effort, model };
  }
  function sessionLevel(pageUrl, requestUrl, body) {
    if (!qualifySession(pageUrl, requestUrl, body)) return null;
    const config = body.response_shape.config;
    return cleanLevel({ effort: config.effort_level, model: config.model });
  }
  // Native session title is prose, distinct from document.title and the turn summary.
  function cleanSessionTitle(value, sessionId) {
    return value?.session_id === sessionId && value.source_kind === 'native-session-title'
      && typeof value.text === 'string' && value.text.trim()
      ? { session_id: sessionId, source_kind: 'native-session-title', text: value.text.trim().slice(0, 500) } : null;
  }
  function sessionTitle(pageUrl, requestUrl, body) {
    const q = qualifySession(pageUrl, requestUrl, body);
    return q ? cleanSessionTitle({ session_id: q.session_id, source_kind: 'native-session-title', text: body.response_shape.title }, q.session_id) : null;
  }
  // Join the native context reading to its own latest main SDK response and current human query.
  // last_event_at uses the native event clock; observer time never substitutes for this join.
  function cleanSessionInfo(value, sessionId, events) {
    if (!value || value.session_id !== sessionId || !Array.isArray(events) || !MODEL_ID.test(value.model || '')
      || !ID.test(value.query_id || '') || !ID.test(value.sdk_session_id || '') || !ID.test(value.event_id || '')
      || !/^\d{1,20}$/.test(value.event_sequence || '') || !Number.isFinite(Date.parse(value.stated_at))) return null;
    const ordered = events.slice().sort((a, b) => Number(a.sequence_num) - Number(b.sequence_num));
    const query = ordered.findLast(e => e.source === 'client' && e.payload?.type === 'user' && e.payload.shouldQuery !== false);
    const marker = ordered.findLast(e => e.source === 'worker' && ['assistant', 'result'].includes(e.payload?.type) && !e.payload.parent_tool_use_id);
    if (!query || query.payload.uuid !== value.query_id || identity(query.payload.session_id)?.session_id !== sessionId
      || !marker || marker.event_id !== value.event_id || marker.sequence_num !== value.event_sequence
      || marker.created_at !== value.stated_at || marker.payload.session_id !== value.sdk_session_id
      || Number(query.sequence_num) >= Number(marker.sequence_num)
      || marker.payload.invalid_attribution) return null;
    const named = [marker.payload.user_message_uuid, ...(Array.isArray(marker.payload.user_message_uuids) ? marker.payload.user_message_uuids : [])];
    if (!named.includes(value.query_id)) return null;
    const assistant = ordered.findLast(e => e.source === 'worker' && e.payload?.type === 'assistant' && !e.payload.parent_tool_use_id
      && Number(e.sequence_num) <= Number(marker.sequence_num));
    if (assistant && (assistant.payload.session_id !== value.sdk_session_id
      || ((assistant.stats?.model || assistant.payload.message?.model) && (assistant.stats?.model || assistant.payload.message?.model) !== value.model))) return null;
    const statedModel = ordered.findLast(e => !e.payload?.parent_tool_use_id && Number(e.sequence_num) <= Number(marker.sequence_num)
      && MODEL_ID.test(e.stats?.model || e.payload?.message?.model || e.payload?.model || ''));
    if (statedModel && (statedModel.stats?.model || statedModel.payload.message?.model || statedModel.payload.model) !== value.model) return null;
    const used = value.context_used_tokens, windowTokens = value.context_window_tokens;
    if (!Number.isSafeInteger(used) || used < 0 || !Number.isSafeInteger(windowTokens) || windowTokens <= 0 || used > windowTokens) return null;
    const effort = cleanLevel({ effort: value.effort, model: value.model });
    return { session_id: sessionId, query_id: value.query_id, sdk_session_id: value.sdk_session_id,
      event_id: value.event_id, event_sequence: value.event_sequence, stated_at: value.stated_at,
      model: value.model, ...(effort ? { effort: effort.effort } : {}), context_used_tokens: used, context_window_tokens: windowTokens };
  }
  function sessionInfo(pageUrl, requestUrl, body, events) {
    const q = qualifySession(pageUrl, requestUrl, body), native = body?.response_shape;
    if (!q || !Array.isArray(events)) return null;
    const ordered = events.slice().sort((a, b) => Number(a.sequence_num) - Number(b.sequence_num));
    const query = ordered.findLast(e => e.source === 'client' && e.payload?.type === 'user' && e.payload.shouldQuery !== false);
    const marker = ordered.findLast(e => e.source === 'worker' && ['assistant', 'result'].includes(e.payload?.type) && !e.payload.parent_tool_use_id);
    if (native.external_metadata?.last_served_model !== native.config.model || native.last_event_at !== marker?.created_at) return null;
    return cleanSessionInfo({ session_id: q.session_id, query_id: query?.payload.uuid, sdk_session_id: marker?.payload.session_id,
      event_id: marker?.event_id, event_sequence: marker?.sequence_num, stated_at: native.last_event_at,
      model: native.external_metadata.last_served_model, effort: native.config.effort_level,
      context_used_tokens: native.external_metadata.context_usage?.used_tokens,
      context_window_tokens: native.external_metadata.context_usage?.max_tokens }, q.session_id, ordered);
  }
  function projectEvents(pageUrl, requestUrl, qualification, input) {
    const page = pageIdentity(pageUrl), endpoint = endpointIdentity(requestUrl, pageUrl);
    if (!page || !endpoint || endpoint.kind !== 'events' || endpoint.session_id !== page.session_id
      || qualification?.surface !== 'code' || qualification.session_id !== page.session_id
      || qualification.page_session_id !== page.page_session_id || !cowork
      || !Array.isArray(input) || input.length > cowork.MAX_EVENTS) return { ok: false, events: [] };
    const output = [], builds = new Map(); // SDK session -> the build its newest root init states
    for (const raw of input) {
      const rp = raw?.payload;
      if (raw?.source === 'worker' && rp?.type === 'system' && rp.subtype === 'init' && rp.parent_tool_use_id == null
        && ID.test(rp.session_id || '')) builds.set(rp.session_id, typeof rp.claude_code_version === 'string' ? rp.claude_code_version : '');
      let event = cowork.projectEvent(raw, { browserRoute: true });
      // Init remains a statistics envelope; typed SDK tasks retain their exact
      // native identity/status so a launch acknowledgement cannot end an Agent.
      if (event && event.payload.type === 'system'
        && !['task_started', 'task_updated', 'task_notification'].includes(event.payload.subtype)
        && !event.cowork_native_child_progress_identity) event = null;
      if (!event) {
        if (!raw || !/^[A-Za-z0-9_.:-]{1,200}$/.test(raw.event_id || '')
          || !/^\d{1,20}$/.test(String(raw.sequence_num ?? '')) || !['client', 'worker'].includes(raw.source)
          || !/^[A-Za-z0-9_.:-]{1,200}$/.test(raw.payload?.type || '')) return { ok: false, events: [] };
        event = { event_id: raw.event_id, sequence_num: String(raw.sequence_num), source: raw.source, payload: { type: 'unsupported' } };
        const stats = cowork.projectEventStats ? cowork.projectEventStats(raw) : null;
        if (stats) event.stats = stats;
      }
      // The build seen (Chat Watch 0.9.35): a root init keeps its own claude_code_version, of the worker-build grammar, as
      // a plain recorded fact on its inert envelope, and a re-projected envelope keeps the one it states. No Code reader
      // interprets it (the envelope stays unsupported); the dashboard reads recordings' claude_code_version.
      if (event.payload.type === 'unsupported' && raw.source === 'worker' && rp?.subtype === 'init' && rp.parent_tool_use_id == null
        && ['system', 'unsupported'].includes(rp.type) && coworkWorkerBuild(rp.claude_code_version))
        event.payload = { type: 'unsupported', subtype: 'init', claude_code_version: rp.claude_code_version };
      if (event.source === 'client' && event.payload.type === 'user') {
        const native = identity(event.payload.session_id);
        if (!native || native.session_id !== page.session_id) return { ok: false, events: [] };
        event.payload.session_id = page.session_id;
      }
      if (event.source === 'worker' && event.payload.type === 'assistant'
        && raw.payload.message && Object.hasOwn(raw.payload.message, 'model'))
        event.stats = { ...event.stats, model: typeof raw.payload.message.model === 'string'
          && MODEL_ID.test(raw.payload.message.model) && !/@[^@]*\./.test(raw.payload.message.model)
          ? raw.payload.message.model : null };
      const agentResult = projectAgentResult(raw);
      if (agentResult) event.payload.code_agent_result = agentResult;
      const cost = projectResultCost(raw, builds.get(rp?.session_id) || '');
      if (cost) event.payload.code_result_cost = cost;
      output.push(event);
    }
    const frames = taskOutputFrames(input);
    for (const event of output) if (frames.has(event.event_id)) event.payload.code_task_output = frames.get(event.event_id);
    return { ok: true, events: output };
  }
  /* ---- Background task output the page itself requested (its Background tasks panel) ----
   * While the session's Background tasks panel shows a running task, the page asks the worker for that
   * task's output: a client control_request {subtype: get_task_output, task_id} about every 10 s, answered
   * by a worker control_response with the same request_id and {output: the whole output so far,
   * total_bytes, truncated}. After the task ended the panel reads the task's own output file: a client
   * control_request {subtype: read_file, path} on exactly the output_file the task's task_notification
   * states, answered by {absPath, contents, lossy}. Live 2026-11-04 on SDK 2.1.318 (lane discovery
   * m1x7f/m2x7f); with the panel closed the history holds no such record. The observer never sends one:
   * it projects only these records of the page's own history.
   * Structural (no body consent): `code_task_output` on the request names the task (get_task_output its own
   * task_id; read_file the task whose stated output_file the path is, never a path), and on the response its
   * native byte count and truncation flag (get_task_output) or lossy flag (read_file). A response is a frame
   * only as the answer to such a request, after it, with the native response shape of its kind. The text
   * itself is opt-in content (contentRecord task_output). Already-projected records (the worker, the server
   * and the capture log re-project the page's posts) keep their frame when it still joins: a get_task_output
   * request by its stated task, a read_file request when that task's own task_notification precedes it, a
   * response by its request's kind and task. Returns event_id -> frame. */
  const TASK_OUTPUT_KINDS = ['get_task_output', 'read_file'];
  function taskOutputFrames(input) {
    const frames = new Map();
    if (!Array.isArray(input)) return frames;
    const isObject = v => !!v && typeof v === 'object' && !Array.isArray(v);
    const seqOf = e => /^\d{1,20}$/.test(String(e?.sequence_num ?? '')) ? Number(e.sequence_num) : NaN;
    const stated = p => isObject(p?.code_task_output) ? p.code_task_output : null;
    // Each task's own task_notification: its stated output_file (raw only) and where it lands.
    const notified = new Map();
    for (const e of input) {
      const p = e?.payload;
      if (e?.source !== 'worker' || p?.type !== 'system' || p.subtype !== 'task_notification' || !ID.test(p.task_id || '')
        || p.invalid_attribution || !Number.isFinite(seqOf(e))) continue;
      const entry = notified.get(p.task_id) || { sequence: seqOf(e), files: new Set() };
      if (typeof p.output_file === 'string' && p.output_file) entry.files.add(p.output_file);
      entry.sequence = Math.min(entry.sequence, seqOf(e));
      notified.set(p.task_id, entry);
    }
    const requests = new Map(), refused = new Set();
    for (const e of input) {
      const p = e?.payload, kind = p?.request?.subtype;
      if (e?.source !== 'client' || p?.type !== 'control_request' || !TASK_OUTPUT_KINDS.includes(kind)
        || !ID.test(p.request_id || '') || !ID.test(e.event_id || '') || !Number.isFinite(seqOf(e))) continue;
      const own = stated(p), projected = own && own.role === 'request' && own.kind === kind && ID.test(own.task_id || '') ? own.task_id : '';
      let task = '';
      if (kind === 'get_task_output') {
        const native = Object.hasOwn(p.request, 'task_id') ? p.request.task_id : undefined;
        task = native === undefined ? projected : ID.test(native || '') && (!own || projected === native) ? native : '';
      } else if (typeof p.request.path === 'string') {
        const owners = [...notified].filter(([, n]) => n.sequence < seqOf(e) && n.files.has(p.request.path)).map(([id]) => id);
        task = owners.length === 1 && (!own || projected === owners[0]) ? owners[0] : '';
      } else task = projected && notified.get(projected)?.sequence < seqOf(e) ? projected : '';
      // One request id names one request: a restated id is no join.
      if (requests.has(p.request_id) || refused.has(p.request_id)) { requests.delete(p.request_id); refused.add(p.request_id); continue; }
      if (!task) { refused.add(p.request_id); continue; }
      requests.set(p.request_id, { kind, task, sequence: seqOf(e), event_id: e.event_id, path: kind === 'read_file' ? p.request.path : undefined });
    }
    for (const request of requests.values()) frames.set(request.event_id, { role: 'request', kind: request.kind, task_id: request.task });
    for (const e of input) {
      const p = e?.payload, r = p?.response;
      if (e?.source !== 'worker' || p?.type !== 'control_response' || !isObject(r) || r.subtype !== 'success'
        || !ID.test(e.event_id || '') || !Number.isFinite(seqOf(e))) continue;
      const request = requests.get(r.request_id);
      if (!request || request.sequence >= seqOf(e)) continue;
      const own = stated(p), body = isObject(r.response) ? r.response : null;
      let frame = null;
      if (request.kind === 'get_task_output') {
        const native = body && Object.hasOwn(body, 'output');
        const totalBytes = native ? body.total_bytes : own?.total_bytes, truncated = native ? body.truncated : own?.truncated;
        if ((native ? typeof body.output === 'string' : own?.role === 'response' && own.kind === request.kind && own.task_id === request.task)
          && Number.isSafeInteger(totalBytes) && totalBytes >= 0 && typeof truncated === 'boolean')
          frame = { role: 'response', kind: request.kind, task_id: request.task, total_bytes: totalBytes, truncated };
      } else {
        const native = body && Object.hasOwn(body, 'contents');
        const lossy = native ? body.lossy : own?.lossy;
        if ((native ? typeof body.contents === 'string' && (!Object.hasOwn(body, 'absPath') || body.absPath === request.path)
          : own?.role === 'response' && own.kind === request.kind && own.task_id === request.task) && typeof lossy === 'boolean')
          frame = { role: 'response', kind: request.kind, task_id: request.task, lossy };
      }
      if (frame && own && JSON.stringify(own) !== JSON.stringify(frame)) frame = null;
      if (frame) frames.set(e.event_id, frame);
    }
    return frames;
  }
  // The native output text a task-output response carries (get_task_output's output, read_file's contents).
  function taskOutputText(raw) {
    const r = raw?.payload?.response?.response;
    return r && typeof r === 'object' ? typeof r.output === 'string' ? r.output : typeof r.contents === 'string' ? r.contents : '' : '';
  }
  // The newest part of an output (the board shows its latest lines), never splitting a surrogate pair.
  function outputTail(text, max) {
    if (typeof text !== 'string' || text.length <= max) return typeof text === 'string' ? text : '';
    let start = text.length - max;
    const unit = text.charCodeAt(start);
    if (unit >= 0xdc00 && unit <= 0xdfff) start += 1;
    return text.slice(start);
  }
  function projectHistory(pageUrl, requestUrl, qualification, input) {
    if (!Array.isArray(input) || !input.length || input.length > 500) return { ok: false, events: [] };
    const ordered = input.slice().sort((a, b) => Number(a?.sequence_num) - Number(b?.sequence_num));
    const ids = new Set();
    for (let i = 0; i < ordered.length; i++) {
      if (String(ordered[i]?.sequence_num) !== String(i + 1) || ids.has(ordered[i]?.event_id)) return { ok: false, events: [] };
      ids.add(ordered[i]?.event_id);
    }
    return projectEvents(pageUrl, requestUrl, qualification, ordered);
  }

  /* ---- Opt-in content (privacy opt-in only; never part of lifecycle) ---- */
  const cut = (value, max) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';
  const cutBlock = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';
  // Native AskUserQuestion input, whitelisted into the serving UI's question shape.
  // Also accepts that projected shape so the receiving store can clamp it again.
  function projectQuestions(input) {
    if (!Array.isArray(input)) return [];
    const out = [];
    for (const value of input.slice(0, 12)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      const question = cut(value.question, 300);
      if (!question) continue;
      const entry = { question, options: [] };
      const header = cut(value.header, 80);
      if (header) entry.header = header;
      if (typeof value.id === 'string' && ID.test(value.id)) entry.id = value.id;
      for (const option of (Array.isArray(value.options) ? value.options : []).slice(0, 12)) {
        if (!option || typeof option !== 'object' || Array.isArray(option)) continue;
        const label = cut(option.label, 120), description = cut(option.description, 160);
        if (label) entry.options.push({ label, ...(description ? { description } : {}) });
      }
      if (typeof value.multiSelect === 'boolean') entry.multi = value.multiSelect;
      else if (typeof value.multi === 'boolean') entry.multi = value.multi;
      out.push(entry);
    }
    return out;
  }
  // Selected answers are body content, separate from permission allow/deny.
  function projectQuestionAnswers(input, questions) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
    const labels = Array.isArray(questions) ? projectQuestions(questions).map(q => q.question) : null;
    const allowed = labels ? new Set(labels) : null;
    if (labels && allowed.size !== labels.length) return null;
    const out = Object.create(null);
    for (const [key, value] of Object.entries(input).slice(0, 12)) {
      const question = cut(key, 300);
      if (!question || ['__proto__', 'constructor', 'prototype'].includes(question) || allowed && !allowed.has(question)) continue;
      if (Object.hasOwn(out, question)) return null;
      if (typeof value === 'string') out[question] = cut(value, 1200);
      else if (Array.isArray(value) && value.length <= 12 && value.every(v => typeof v === 'string')) out[question] = value.map(v => cut(v, 120));
    }
    return Object.keys(out).length ? out : null;
  }
  const TASK_STATUS = ['pending', 'in_progress', 'completed'];
  const taskId = value => (typeof value === 'string' || Number.isSafeInteger(value)) && ID.test(String(value)) ? String(value) : '';
  function projectTaskInput(name, input) {
    if (!['TaskCreate', 'TaskUpdate'].includes(name) || !input || typeof input !== 'object' || Array.isArray(input)) return null;
    const out = {};
    if (name === 'TaskUpdate') {
      const id = taskId(input.taskId);
      if (!id) return null;
      out.taskId = id;
      if (TASK_STATUS.includes(input.status)) out.status = input.status;
    } else {
      const subject = cut(input.subject, CONTENT_CAPS.detail);
      if (subject) out.subject = subject;
    }
    const active = cut(input.activeForm, CONTENT_CAPS.detail);
    if (active) out.activeForm = active;
    return Object.keys(out).length ? out : null;
  }
  function projectTaskResult(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
    const out = {}, id = taskId(input.task?.id), updateId = taskId(input.taskId);
    if (id) {
      const subject = cut(input.task.subject, CONTENT_CAPS.detail);
      out.task = { id, ...(subject ? { subject } : {}) };
    }
    if (updateId) out.taskId = updateId;
    if (typeof input.success === 'boolean') out.success = input.success;
    if (TASK_STATUS.includes(input.statusChange?.to)) out.statusChange = { to: input.statusChange.to };
    return id || updateId ? out : null;
  }
  // A trigger record in a tool result's text, on a Code or Cowork page (contentRecord, browserRoute): the worker's own trigger tools
  // answer with the trigger's whole record (live 2026-11-10: update_trigger's result is {"trigger":{id, name, cron_expression, enabled,
  // next_run_at, created_at, updated_at, persist_session, persistent_session_id, mcp_connections, creator, session_request, ...,
  // run_once_at, ended_reason, created_via, suspension_reason, derived_state, ...}}, and delete_trigger's is that record followed by a
  // line of prose). The record states the wake's message twice (session_request and derived_state), so with a message of about 390
  // characters it ran past CONTENT_CAPS.resultText and a reader got none of it. The page sends such a text as the record's id,
  // next_run_at, updated_at, enabled, ended_reason, suspension_reason and cron_expression only, each where the record states it in its
  // own type (an id or clock of its own grammar, a boolean, a short string), then the text that followed the record as it was: so a
  // reader gets the trigger's time and state at any length (lib/browser_code_scheduled_wakes.js triggerState), and its message, its
  // creator and its session never leave the page. Anything else (no record at the head, no trigger id, no next_run_at field) is null.
  const TRIGGER_CLOCK = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})$/;
  const TRIGGER_TEXT_MAX = 120;
  function projectTriggerRecord(text) {
    const head = typeof text === 'string' ? text.trimStart() : '';
    if (head[0] !== '{') return null;
    let value = null, rest = '';
    try { value = JSON.parse(head); } catch (_) {
      // A record followed by prose (a delete's): the record is the first line, as the native states it (one line of JSON).
      const end = head.indexOf('\n');
      if (end < 0) return null;
      try { value = JSON.parse(head.slice(0, end)); rest = head.slice(end); } catch (__) { return null; }
    }
    const record = value && typeof value === 'object' && !Array.isArray(value) ? value.trigger : null;
    if (!record || typeof record !== 'object' || Array.isArray(record) || typeof record.id !== 'string' || !ID.test(record.id)
      || !Object.prototype.hasOwnProperty.call(record, 'next_run_at')) return null;
    const out = { id: record.id };
    for (const key of ['next_run_at', 'updated_at']) if (typeof record[key] === 'string' && TRIGGER_CLOCK.test(record[key])) out[key] = record[key];
    if (typeof record.enabled === 'boolean') out.enabled = record.enabled;
    for (const key of ['ended_reason', 'suspension_reason', 'cron_expression'])
      if (typeof record[key] === 'string') out[key] = cut(record[key], TRIGGER_TEXT_MAX);
    return JSON.stringify({ trigger: out }) + rest;
  }
  // The client-injected head of a bound /chat send (projectContent below): attached context (its header element and artifact
  // view contexts), at most one other leading <system-reminder> element (the clock/timezone note), then attached context again.
  const ARTIFACT_VIEW_REMINDER = String.raw`\s*<system-reminder>\s*<artifact-view-context\b[^>]*>(?:(?!<\/artifact-view-context>)[\s\S])*<\/artifact-view-context>\s*<\/system-reminder>`;
  // The page's header for attached context (live merged-WB3, 2026-11-07: its own element, then the artifact view context).
  const ATTACHED_CONTEXT_HEADER = String.raw`\s*<system-reminder>Context the user's app attached to this message:<\/system-reminder>`;
  // The page's Research mode note (live 2026-11-12 merged-DR1/DR2, Research mode on in the composer: the send's served prompt row
  // read "<system-reminder>Advanced Research is enabled for this conversation. Follow the research_instructions: ..." in the place of
  // the human's text): one element the page injects, never typed (Chat Watch 0.9.66).
  const RESEARCH_MODE_REMINDER = String.raw`\s*<system-reminder>Advanced Research is enabled for this conversation\.(?:(?!<\/system-reminder>)[\s\S])*<\/system-reminder>`;
  const INJECTED_CONTEXT = `(?:${ATTACHED_CONTEXT_HEADER}|${ARTIFACT_VIEW_REMINDER}|${RESEARCH_MODE_REMINDER})`;
  const MERGED_SEND_INJECTED = new RegExp(`^${INJECTED_CONTEXT}*(?:\\s*<system-reminder>(?:(?!<\\/system-reminder>)[\\s\\S])*<\\/system-reminder>)?${INJECTED_CONTEXT}*\\s*`);
  function textOf(content) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content.filter(b => b && b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n\n');
  }
  // Only the single native Agent result envelope can state a completed
  // delegated result. Its content is body consent data, never lifecycle prose.
  // A completed result also states the child's own Agent-invocation interval (totalDurationMs, displayed
  // item child_duration), kept as total_duration_ms: a number, never prose.
  const durationMs = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
  function projectAgentResult(raw) {
    const p = raw?.payload;
    if (raw?.source !== 'worker' || p?.type !== 'user' || p.invalid_attribution) return null;
    const blocks = Array.isArray(p.message?.content) ? p.message.content.filter(b => b?.type === 'tool_result') : [];
    if (blocks.length !== 1 || !ID.test(blocks[0].tool_use_id || '')) return null;
    const native = p.tool_use_result, projected = p.code_agent_result;
    if (Object.hasOwn(p, 'tool_use_result')) {
      const duration = native?.status === 'completed' ? durationMs(native.totalDurationMs) : null;
      if (!native || typeof native !== 'object' || Array.isArray(native)
        || !ID.test(native.agentId || '') || !['completed', 'async_launched'].includes(native.status)
        || projected && (projected.tool_use_id !== blocks[0].tool_use_id || projected.status !== native.status
          || projected.native_agent_id !== native.agentId
          || Object.hasOwn(projected, 'total_duration_ms') && projected.total_duration_ms !== duration)) return null;
      return { tool_use_id: blocks[0].tool_use_id, native_agent_id: native.agentId, status: native.status,
        ...(duration !== null ? { total_duration_ms: duration } : {}) };
    }
    if (projected && typeof projected === 'object' && projected.tool_use_id === blocks[0].tool_use_id
      && ID.test(projected.native_agent_id || '') && ['completed', 'async_launched'].includes(projected.status)) {
      const duration = projected.status === 'completed' ? durationMs(projected.total_duration_ms) : null;
      return { tool_use_id: projected.tool_use_id, native_agent_id: projected.native_agent_id, status: projected.status,
        ...(duration !== null ? { total_duration_ms: duration } : {}) };
    }
    return null;
  }
  // A completed root result's own list-cost statement (displayed item session_cost; served as
  // usage.claude_reported_cost, public/claude_reported_cost.js): the SDK's cumulative total_cost_usd and the
  // result's model_usage_since_last_result cost, for the ONE first-party model both tables name, both on list
  // basis, with the build the root init of the same SDK session states. Two numbers, that model id and the build;
  // nothing else of the result. Any other shape states no cost: a second model, another provider or basis, a total
  // that is not that model's cost, a result that did not complete.
  // Record checks, never a build list (owner decision 2026-11-06, "a version is a review hint, never a gate";
  // until Chat Watch 0.9.35 only 2.1.317 and 2.1.318 stated a cost): the build is the one its root init states, of
  // the worker-build grammar (COWORK_WORKER_BUILD); both amounts are finite US dollars from 0 up to
  // RESULT_COST_MAX_USD; and the latest result's cost, a part of the SDK's cumulative total, is no larger than that
  // total (RESULT_COST_TOLERANCE_USD absorbs the SDK's own float sums). resultCostProblem names the check a
  // statement fails, for the reason served beside an unset cost (lib/browser_code_displayed_items.js).
  // RESULT_COST_MAX_USD: one browser session's list cost at the list prices of the dearest first-party model is far
  // below ten thousand dollars (a day of continuous Opus output is a few hundred), while an amount stated in cents or
  // micro-dollars instead of dollars lands above it.
  // The page projects the statement by its shape alone (cleanResultCostShape: the closed fields, a build string, a model
  // id, finite numbers), so a statement that fails a record check still reaches the reader, which leaves the cost unset
  // and states why (lib/browser_code_displayed_items.js cost_unset). cleanResultCost is the reader's check.
  const RESULT_COST_MAX_USD = 10000, RESULT_COST_TOLERANCE_USD = 1e-9;
  const usd = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= RESULT_COST_MAX_USD;
  const finite = value => typeof value === 'number' && Number.isFinite(value);
  function cleanResultCostShape(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).sort().join(',') !== 'cumulative_usd,latest_result_usd,model,sdk_version'
      || typeof value.sdk_version !== 'string' || value.sdk_version.length > 100 || typeof value.model !== 'string' || !MODEL_ID.test(value.model)
      || /@[^@]*\./.test(value.model) || !finite(value.cumulative_usd) || !finite(value.latest_result_usd)) return null;
    return { sdk_version: value.sdk_version, model: value.model, cumulative_usd: value.cumulative_usd, latest_result_usd: value.latest_result_usd };
  }
  function resultCostProblem(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).sort().join(',') !== 'cumulative_usd,latest_result_usd,model,sdk_version') return 'the cost statement is not the closed {sdk_version, model, cumulative_usd, latest_result_usd} shape';
    if (!coworkWorkerBuild(value.sdk_version)) return 'the root init of the result\'s SDK session states no build of the worker-build grammar';
    if (typeof value.model !== 'string' || !MODEL_ID.test(value.model) || /@[^@]*\./.test(value.model)) return 'the cost names no model id';
    for (const key of ['cumulative_usd', 'latest_result_usd']) if (!usd(value[key]))
      return `${key} ${typeof value[key] === 'number' ? value[key] : JSON.stringify(value[key])} is not a US dollar amount from 0 to ${RESULT_COST_MAX_USD}`;
    if (value.latest_result_usd > value.cumulative_usd + RESULT_COST_TOLERANCE_USD)
      return `the latest result's cost ${value.latest_result_usd} exceeds the cumulative total ${value.cumulative_usd} it is part of`;
    return null;
  }
  function cleanResultCost(value) {
    if (resultCostProblem(value)) return null;
    return { sdk_version: value.sdk_version, model: value.model, cumulative_usd: value.cumulative_usd, latest_result_usd: value.latest_result_usd };
  }
  function projectResultCost(raw, build = '') {
    const p = raw?.payload;
    if (raw?.source !== 'worker' || !p || p.type !== 'result' || p.parent_tool_use_id != null || p.invalid_attribution
      || p.subtype !== 'success' || p.is_error !== false || p.terminal_reason !== 'completed') return null;
    if (!Object.hasOwn(p, 'total_cost_usd')) return Object.hasOwn(p, 'code_result_cost') ? cleanResultCostShape(p.code_result_cost) : null;
    const only = table => table && typeof table === 'object' && !Array.isArray(table) && Object.keys(table).length === 1
      ? Object.entries(table)[0] : null;
    const total = only(p.modelUsage), since = only(p.model_usage_since_last_result);
    if (!total || !since || total[0] !== since[0] || !finite(p.total_cost_usd) || p.total_cost_usd !== total[1]?.costUSD) return null;
    for (const entry of [total[1], since[1]]) if (!entry || typeof entry !== 'object' || entry.canonicalModel !== total[0]
      || entry.provider !== 'firstParty' || entry.costBasis !== 'list' || !finite(entry.costUSD)) return null;
    return cleanResultCostShape({ sdk_version: build, model: total[0], cumulative_usd: p.total_cost_usd, latest_result_usd: since[1].costUSD });
  }
  // The page's metadata on a projected event, never its structure: the event's statistics (token counts and the
  // request's model), a completed root result's list cost (code_result_cost, which names the model too), a
  // completed Agent result's own interval (code_agent_result.total_duration_ms) and the child's own model that Agent
  // result's ownership fact states (withoutChildModel). While the page's metadata consent is not current the page and
  // the worker send none of them (code-watch-main.js publish, background.js stripCodeMetadata), and the capture log,
  // the store and the bank keep none from a packet that withheld it (lib/claude_web_capture_log.js filterBody,
  // lib/browser_code.js, lib/claude_web_recording.js). The Agent result's identity and status stay: they are the
  // child's lifecycle. withoutResultMetadata drops the cost and the interval only.
  function withoutResultMetadata(event) {
    const p = event && typeof event === 'object' && !Array.isArray(event) ? event.payload : null;
    if (!p || typeof p !== 'object' || Array.isArray(p)) return event;
    const agent = p.code_agent_result && typeof p.code_agent_result === 'object' && !Array.isArray(p.code_agent_result) ? p.code_agent_result : null;
    if (!Object.hasOwn(p, 'code_result_cost') && !(agent && Object.hasOwn(agent, 'total_duration_ms'))) return event;
    const { code_result_cost, ...payload } = p;
    if (agent) { const { total_duration_ms, ...own } = agent; payload.code_agent_result = own; }
    return { ...event, payload };
  }
  // The model claim of a completed Agent result's ownership fact (cowork_agent_final_identity: resolved_model, the
  // child's own resolvedModel, or resolved_model_refused when that claim was malformed or contradictory), projected
  // before 0.9.22. It is the page's metadata on a Code page; the fact's identity (kind, event, sequence, clock, SDK
  // session, tool, agent, aliases) stays. Cowork's child-model attribution (lib/cowork_browser_child_final.js) reads its
  // own route's packets, which never pass the Code-only strips that call this.
  function withoutChildModel(event) {
    const fact = event && typeof event === 'object' && !Array.isArray(event) ? event.cowork_agent_final_identity : null;
    if (!fact || typeof fact !== 'object' || Array.isArray(fact)
      || !Object.hasOwn(fact, 'resolved_model') && !Object.hasOwn(fact, 'resolved_model_refused')) return event;
    const { resolved_model, resolved_model_refused, ...identity } = fact;
    return { ...event, cowork_agent_final_identity: identity };
  }
  function withoutEventMetadata(event) {
    if (!event || typeof event !== 'object' || Array.isArray(event)) return event;
    const { stats, ...out } = event;
    return withoutResultMetadata(withoutChildModel(out));
  }
  function projectChildModel(raw) {
    const p = raw?.payload, stated = p?.message && Object.hasOwn(p.message, 'model')
      ? p.message : raw?.stats, model = stated?.model;
    if (raw?.source !== 'worker' || p?.type !== 'assistant' || p.invalid_attribution
      || !ID.test(p.parent_tool_use_id || '') || !ID.test(p.session_id || '')
      || !ID.test(raw.event_id || '') || !/^\d{1,20}$/.test(String(raw.sequence_num ?? ''))
      || !stated || !Object.hasOwn(stated, 'model')
      || model !== null && (typeof model !== 'string' || !MODEL_ID.test(model) || /@[^@]*\./.test(model))
      || typeof raw.created_at !== 'string' || raw.created_at.length > 40 || !Number.isFinite(Date.parse(raw.created_at))) return null;
    return { event_id: raw.event_id, sequence_num: String(raw.sequence_num), agent_id: p.parent_tool_use_id,
      sdk_session_id: p.session_id, model, observed_at: raw.created_at };
  }
  /** One-line summary of a tool's input for the feed's tool rows. */
  function summarizeToolInput(name, input) {
    const arg = input && typeof input === 'object' ? input : {};
    const pick = (...keys) => { for (const key of keys) if (typeof arg[key] === 'string' && arg[key].trim()) return arg[key]; return ''; };
    let detail = '';
    switch (name) {
      case 'Bash': detail = pick('command'); break;
      case 'Read': case 'Write': case 'Edit': case 'MultiEdit': case 'NotebookEdit': detail = pick('file_path', 'notebook_path', 'path'); break;
      case 'Glob': case 'Grep': detail = pick('pattern'); break;
      case 'WebFetch': detail = pick('url'); break;
      case 'WebSearch': detail = pick('query'); break;
      case 'Agent': case 'Task': detail = pick('description', 'subagent_type', 'prompt'); break;
      case 'AskUserQuestion': {
        const q = Array.isArray(arg.questions) ? arg.questions.find(x => x && typeof x.question === 'string') : null;
        detail = q ? q.question : pick('question'); break;
      }
      default: {
        const keys = Object.keys(arg);
        if (keys.length) { try { detail = JSON.stringify(arg); } catch (_) { detail = ''; } }
      }
    }
    return cut(detail, CONTENT_CAPS.detail);
  }
  // Cowork final-body ownership survives the body-free event projection. This
  // is deliberately independent of Code's Agent acknowledgments/lifecycle.
  // A worker build is a record fact. Check the grammar and reject contradictory
  // aliases. Carry a child's stated build for the init join.
  const COWORK_WORKER_BUILD = /^(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})(?:-ccs\.sha[0-9a-f]{7,40})?$/;
  const coworkWorkerBuild = value => typeof value === 'string' && COWORK_WORKER_BUILD.test(value);
  function projectCoworkAgentFinalSource(raw, options = {}) {
    const browserRoute = options?.browserRoute === true;
    const p = raw?.payload, has = (o, k) => Object.prototype.hasOwnProperty.call(o || {}, k);
    if (!p || raw.source !== 'worker' || !ID.test(raw.event_id || '') || p.uuid !== raw.event_id
      || !/^\d{1,20}$/.test(String(raw.sequence_num ?? '')) || !Number.isFinite(Date.parse(raw.created_at))) return null;
    let kind, tool = '', agent = '', prompt = '', text = '', resolvedModel = null, modelRefused = false, handback = false, objects = [raw, p, p.message];
    let agentTypeOmitted = false;
    const blocks = Array.isArray(p.message?.content) ? p.message.content : [];
    if (p.type === 'system' && p.subtype === 'init') kind = 'init';
    else if (p.type === 'assistant' && blocks.length === 1 && blocks[0]?.type === 'tool_use' && blocks[0].name === 'Agent') {
      kind = 'call'; const b = blocks.find(b => b?.type === 'tool_use' && b.name === 'Agent'); tool = b.id;
      const input = b.input, wire = p.wire_tool_inputs?.[tool];
      if (!input || typeof input !== 'object' || has(input, 'resume') || has(input, 'agent_id')
        || has(input, 'run_in_background') && input.run_in_background !== false
        || wire && (wire.prompt !== input.prompt || wire.subagent_type !== input.subagent_type)) return { refused: true };
      if (input.subagent_type !== 'general-purpose') {
        // The Cowork observer can retain a foreground call with an unstated type.
        // Only the progress reader can use it, after matching both typed child records.
        const typeKeys = ['agentType', 'agent_type', 'subagent_type', 'subagentType'];
        if (!browserRoute || options.coworkNotificationReport !== true || Array.isArray(input)
          || !has(p.wire_tool_inputs, tool) || !wire || typeof wire !== 'object' || Array.isArray(wire)
          || typeKeys.some(key => has(input, key) || has(wire, key))
          || !has(input, 'run_in_background') || input.run_in_background !== false
          || !has(wire, 'run_in_background') || wire.run_in_background !== false) return { refused: true };
        agentTypeOmitted = true;
      }
      prompt = input.prompt; objects.push(b, input, wire, b.caller);
    } else if (p.type === 'system' && p.subtype === 'task_started' && p.task_type === 'local_agent') {
      kind = 'start'; tool = p.tool_use_id; agent = p.task_id; prompt = p.prompt;
      if (p.spawn_depth !== 1 || p.is_backgrounded !== false || p.subagent_type !== 'general-purpose') return { refused: true };
    } else if (p.type === 'system' && p.subtype === 'task_notification') {
      kind = 'notification'; tool = p.tool_use_id; agent = p.task_id;
      if (p.status !== 'completed') return { refused: true };
    } else if (p.type === 'user' && ID.test(p.parent_tool_use_id || '') && blocks.length === 1 && blocks[0]?.type === 'text') {
      kind = 'child_user'; tool = p.parent_tool_use_id; prompt = blocks[0].text;
      if (p.subagent_type !== 'general-purpose') return { refused: true };
      objects.push(blocks[0]);
    } else if (p.type === 'user' && has(p, 'tool_use_result')) {
      kind = 'result'; const r = p.tool_use_result, b = blocks[0];
      if (blocks.length !== 1 || b?.type !== 'tool_result' || b.is_error === true || !r || Array.isArray(r)
        || r.status !== 'completed' || r.agentType !== 'general-purpose' || !ID.test(r.agentId || '')
        || !Array.isArray(r.content) || r.content.length !== 1 || r.content[0]?.type !== 'text'
        || has(p, 'code_agent_result')) return { refused: true };
      tool = b.tool_use_id; agent = r.agentId; prompt = r.prompt; text = r.content[0].text;
      // A child that handed its report back (SubagentHandback, 2.1.317 on) has an Agent result whose content is the SDK's
      // pointer to that report ("This agent's report was delivered to you as a message ..."), never the report: the
      // result states it with handback 'send' and the report as handbackReport { text }. The identity says so, and a
      // reader takes the report from the child's own handback call (lib/cowork_browser_child_final.js), never this text.
      // A handback member in another shape is a record this reader does not handle.
      if (browserRoute && (has(r, 'handback') || has(r, 'handbackReport'))) {
        if (r.handback !== 'send' || !r.handbackReport || typeof r.handbackReport !== 'object' || Array.isArray(r.handbackReport)
          || typeof r.handbackReport.text !== 'string') return { refused: true };
        handback = true;
      }
      // Literal resolvedModel belongs to this completed native Agent result.
      // A malformed or contradictory model withholds only the new model claim.
      if (has(r, 'resolvedModel')) {
        resolvedModel = typeof r.resolvedModel === 'string' && MODEL_ID.test(r.resolvedModel)
          && !/@[^@]*\./.test(r.resolvedModel) ? r.resolvedModel : null;
        modelRefused = resolvedModel === null;
      }
      for (const layer of [raw, p, p.message, b, r, r.content[0]])
        for (const key of ['resolvedModel', 'resolved_model']) if (has(layer, key)
          && (resolvedModel === null || layer[key] !== resolvedModel)) modelRefused = true;
      objects.push(b, r, r.content[0]);
    } else return null;
    if (!ID.test(p.session_id || '') || p.parent_tool_use_id !== (kind === 'child_user' ? tool : null)
      && !(kind === 'init' || kind === 'start' || kind === 'notification')
      || tool && !ID.test(tool) || agent && !ID.test(agent)
      || ['call','start','child_user','result'].includes(kind) && (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 8000)
      || kind === 'result' && (typeof text !== 'string' || !text.trim() || text.length > CONTENT_CAPS.result)) return { refused: true };
    const groups = {
      sdk: ['session_id','sessionId','sdk_session_id','sdkSessionId','worker_session_id','workerSessionId'],
      query: ['user_message_uuid','userMessageUuid','query_id','queryId','native_query_id','nativeQueryId',
        'current_query_id','currentQueryId','parent_query_id','parentQueryId','query_uuid','queryUuid'],
      parent: ['parent_tool_use_id','parentToolUseId','parentToolUseID','parent_id','parentId'],
      agent: ['agentId','agent_id','subagent_id','subagentId','task_id','taskId','child_id','childId',
        'native_agent_id','nativeAgentId','native_child_id','nativeChildId','agent_uuid','agentUuid',
        'subagent_uuid','subagentUuid','child_uuid','childUuid'],
      tool: ['tool_use_id','toolUseId','toolUseID','tool_id','toolId','task_tool_use_id','taskToolUseId'],
      conversation: ['conversation_id','conversationId','conversation_uuid','conversationUuid','conversationUUID',
        'cse_id','cseId','native_session_id','nativeSessionId','frontend_session_id','frontendSessionId'],
      event: ['event_id','eventId','event_uuid','eventUuid','uuid'],
    };
    const aliases = [], visited = new Set(), builds = new Set(); let refused = false;
    const containers = ['identity','owner','attribution','metadata','context','origin','execution','ownership','actor',
      'source_identity','sourceIdentity','execution_context','executionContext'];
    const scan = (o, depth = 0, ownershipContainer = false) => {
      if (!o || typeof o !== 'object' || Array.isArray(o)) {
        if (ownershipContainer) refused = true;
        return;
      }
      if (kind === 'result') for (const key of ['resolvedModel', 'resolved_model']) if (has(o, key)
        && (resolvedModel === null || o[key] !== resolvedModel)) modelRefused = true;
      if (visited.has(o)) return;
      visited.add(o); if (visited.size > 80 || depth > 3) { refused = true; return; }
      for (const [group, keys] of Object.entries(groups)) for (const key of keys) if (has(o, key)) {
        if (o[key] === null && group === 'parent') aliases.push([group, null]);
        else if (!ID.test(o[key])) refused = true; else aliases.push([group, o[key]]);
      }
      if (has(o, 'user_message_uuids')) {
        if (!Array.isArray(o.user_message_uuids) || !o.user_message_uuids.length || o.user_message_uuids.length > 100 || o.user_message_uuids.some(v => !ID.test(v))) refused = true;
        else for (const v of o.user_message_uuids) aliases.push(['query', v]);
      }
      for (const key of ['invalid_attribution','is_error','isReplay','is_replay','replay','isSidechain','isSideChain','is_sidechain','sidechain',
        'is_background_agent','isBackgroundAgent']) if (has(o, key) && o[key] !== false) refused = true;
      // Browser delivery has a local, exact claude.ai owner. Do not inherit a
      // DesktopCloud execution mode or an SSH host from the shared SDK shape.
      for (const key of ['host','remote_host','remoteHost','execution_host','executionHost','source_host','sourceHost'])
        if (has(o, key) && o[key] != null && o[key] !== '' && o[key] !== 'local') refused = true;
      if (has(o, 'hostname') && o.hostname !== 'claude.ai') refused = true;
      for (const key of ['executionSource','execution_source','source_kind','sourceKind','origin_source','originSource',
        'execution_mode','executionMode']) if (has(o, key) && o[key] !== 'browser') refused = true;
      for (const key of ['sent_by_account_id','account_id','accountId','account_uuid','accountUuid','org_id','orgId','org_uuid','orgUuid',
        'organization_id','organizationId']) if (has(o, key) && o[key] != null) refused = true;
      for (const key of ['resume','resume_id','resumeId']) if (has(o, key)) refused = true;
      if (has(o, 'shouldQuery') && o.shouldQuery !== true) refused = true;
      for (const key of ['agentType','agent_type','subagent_type','subagentType']) if (has(o, key) && o[key] !== 'general-purpose') refused = true;
      for (const key of ['claude_code_version','claudeCodeVersion','sdk_version','sdkVersion']) if (has(o, key)) {
        if (!coworkWorkerBuild(o[key])) refused = true;
        else builds.add(o[key]);
      }
      for (const key of ['spawn_depth','spawnDepth']) if (has(o, key) && o[key] !== 1) refused = true;
      for (const key of ['is_backgrounded','isBackgrounded','run_in_background','runInBackground']) if (has(o, key) && o[key] !== false) refused = true;
      for (const key of ['status','state']) if (has(o, key) && o[key] !== (['result','notification'].includes(kind) ? 'completed' : 'running')) refused = true;
      if (has(o, 'source') && o.source !== 'worker') refused = true;
      for (const key of containers) if (has(o, key)) scan(o[key], depth + 1, true);
      // The qualified native ownership container is an object tree. Arrays or
      // scalar containers are unsupported source shapes, never an absent owner.
      // Follow other object members inside it too, so another wrapper cannot
      // hide a known alias or an array beyond the named container boundary.
      if (ownershipContainer) for (const [key, value] of Object.entries(o))
        if (!containers.includes(key) && value && typeof value === 'object') scan(value, depth + 1, true);
    };
    objects.forEach(o => scan(o));
    if (refused || aliases.length > 128 || builds.size > 1) return { refused: true };
    return { kind, event_id: raw.event_id, sequence: String(raw.sequence_num), stated_at: raw.created_at,
      sdk: p.session_id, tool, agent, aliases,
      ...(agentTypeOmitted ? { agent_type_omitted: true } : {}),
      ...(kind === 'init' ? { version: p.claude_code_version || '' } : {}),
      ...(prompt ? { prompt } : {}), ...(kind === 'result' ? { text, ...(modelRefused ? { resolved_model_refused: true } : resolvedModel ? { resolved_model: resolvedModel } : {}),
        ...(handback ? { handback: true } : {}) } : {}),
      // Compare any stated child build with its own session's init.
      ...(kind !== 'init' && builds.size === 1 ? { version: [...builds][0] } : {}) };
  }
  function cleanCoworkAgentFinalIdentity(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    if (value.refused === true) return { refused: true };
    if (!['init','call','start','notification','child_user','result'].includes(value.kind)
      || !ID.test(value.event_id || '') || !/^\d{1,20}$/.test(value.sequence || '')
      || !Number.isFinite(Date.parse(value.stated_at)) || !ID.test(value.sdk || '')
      || value.tool && !ID.test(value.tool) || value.agent && !ID.test(value.agent)
      || !Array.isArray(value.aliases) || value.aliases.length > 128
      || value.aliases.some(a => !Array.isArray(a) || a.length !== 2
        || !['sdk','query','parent','agent','tool','conversation','event'].includes(a[0])
        || !(a[0] === 'parent' && a[1] === null) && !ID.test(a[1]))
      || Object.hasOwn(value, 'agent_type_omitted') && (value.kind !== 'call' || value.agent_type_omitted !== true)
      // A child record's own build statement is optional and of the worker-build grammar.
      || value.kind !== 'init' && Object.hasOwn(value, 'version') && !coworkWorkerBuild(value.version)) return { refused: true };
    return { kind: value.kind, event_id: value.event_id, sequence: value.sequence, stated_at: value.stated_at,
      sdk: value.sdk, tool: value.tool || '', agent: value.agent || '', aliases: value.aliases.map(a => [...a]),
      ...(value.agent_type_omitted === true ? { agent_type_omitted: true } : {}),
      ...(value.kind === 'result' ? (value.resolved_model_refused === true || Object.hasOwn(value, 'resolved_model')
        && (typeof value.resolved_model !== 'string' || !MODEL_ID.test(value.resolved_model) || /@[^@]*\./.test(value.resolved_model))
        ? { resolved_model_refused: true } : typeof value.resolved_model === 'string' ? { resolved_model: value.resolved_model } : {}) : {}),
      ...(value.kind === 'result' && value.handback === true ? { handback: true } : {}),
      ...(value.kind === 'init' ? { version: coworkWorkerBuild(value.version) ? value.version : '' }
        : Object.hasOwn(value, 'version') ? { version: value.version } : {}) };
  }
  // Native local-Agent progress (task_progress). Prose remains body-only; the
  // independent structural identity retains a digest, never the description.
  function progressDescriptionHash(text) {
    const bytes = [];
    for (const char of text) {
      const c = char.codePointAt(0);
      if (c >= 0xd800 && c <= 0xdfff) return null;
      if (c < 128) bytes.push(c);
      else if (c < 2048) bytes.push(192 | c >> 6, 128 | c & 63);
      else if (c < 65536) bytes.push(224 | c >> 12, 128 | c >> 6 & 63, 128 | c & 63);
      else bytes.push(240 | c >> 18, 128 | c >> 12 & 63, 128 | c >> 6 & 63, 128 | c & 63);
    }
    const bits = bytes.length * 8; bytes.push(128);
    while (bytes.length % 64 !== 56) bytes.push(0);
    bytes.push(0, 0, 0, 0, bits >>> 24, bits >>> 16 & 255, bits >>> 8 & 255, bits & 255);
    const k = [0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
      0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
      0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
      0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
      0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
      0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
      0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
      0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2];
    const h = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19];
    const rr = (v, n) => v >>> n | v << 32 - n;
    for (let offset = 0; offset < bytes.length; offset += 64) {
      const w = [];
      for (let i = 0; i < 16; i++) { const j = offset + i * 4; w[i] = bytes[j] << 24 | bytes[j+1] << 16 | bytes[j+2] << 8 | bytes[j+3]; }
      for (let i = 16; i < 64; i++) w[i] = (w[i-16] + (rr(w[i-15],7)^rr(w[i-15],18)^w[i-15]>>>3)
        + w[i-7] + (rr(w[i-2],17)^rr(w[i-2],19)^w[i-2]>>>10)) | 0;
      let [a,b,c,d,e,f,g,z] = h;
      for (let i = 0; i < 64; i++) {
        const t = (z + (rr(e,6)^rr(e,11)^rr(e,25)) + (e&f^~e&g) + k[i] + w[i]) | 0;
        const u = ((rr(a,2)^rr(a,13)^rr(a,22)) + (a&b^a&c^b&c)) | 0;
        z=g; g=f; f=e; e=(d+t)|0; d=c; c=b; b=a; a=(t+u)|0;
      }
      [a,b,c,d,e,f,g,z].forEach((v,i) => h[i] = (h[i]+v)|0);
    }
    return h.map(v => (v>>>0).toString(16).padStart(8,'0')).join('');
  }
  // A progress-only proof of the original human root. Legacy query/lifecycle
  // projection remains independent; refusal here cannot alter its state.
  function projectCoworkProgressRootIdentity(raw) {
    const has=(o,k)=>Object.prototype.hasOwnProperty.call(o,k),refused=()=>({refused:true});
    try {
      const ownData=o=>o&&typeof o==='object'&&!Array.isArray(o)
        &&(Object.getPrototypeOf(o)===null||Object.getPrototypeOf(Object.getPrototypeOf(o))===null)&&Object.getOwnPropertyNames(o).length<=256
        &&Object.getOwnPropertyNames(o).every(k=>{const d=Object.getOwnPropertyDescriptor(o,k);return !d.get&&!d.set;});
      if(!ownData(raw)||!ownData(raw.payload))return refused();
      const p=raw.payload;if(raw.source!=='client'||p.type!=='user'||p.parent_tool_use_id!=null||p.shouldQuery===false)return null;
      // A root row that names no session at all (the merged transport's PerformAction send, read from its own session's
      // events) states no owner: no identity, never a refusal. Any other owner statement it carries is still checked
      // (against a stand-in session), and a contradiction there is refused.
      if(!has(p,'session_id')&&ID.test(raw.event_id||'')&&p.uuid===raw.event_id){
        const probe=projectCoworkProgressRootIdentity({...raw,payload:{...p,session_id:'cse_SessionlessRootProbe'}});
        return probe&&!probe.refused&&!probe.aliases.some(a=>a[0]==='conversation'&&a[1]!=='session_id')?null:refused();
      }
      if(!ID.test(raw.event_id||'')||p.uuid!==raw.event_id||!/^cse_[A-Za-z0-9]{1,160}$/.test(p.session_id||'')
        ||!['string','number'].includes(typeof raw.sequence_num)||!/^\d{1,20}$/.test(String(raw.sequence_num??''))||typeof raw.created_at!=='string'||raw.created_at.length>40||!Number.isFinite(Date.parse(raw.created_at)))return refused();
      const groups={
        conversation:['session_id','sessionId','sessionID','native_session_id','nativeSessionId','nativeSessionID','cse_id','cseId','frontend_session_id','frontendSessionId','conversation_id','conversationId','conversationID','conversation_uuid','conversationUuid','conversationUUID'],
        query:['query_id','queryId','native_query_id','nativeQueryId','native_turn_id','user_message_uuid','userMessageUuid','current_query_id','currentQueryId','parent_query_id','parentQueryId','query_uuid','queryUuid'],
        event:['uuid','event_id','eventId','event_uuid','eventUuid'],
        sdk:['sdk_session_id','sdkSessionId','worker_session_id','workerSessionId','native_sdk_session_id','nativeSdkSessionId'],
        actor:['agent_id','agentId','agentID','agent_uuid','agentUuid','native_agent_id','nativeAgentId','subagent_id','subagentId','subagentID','subagent_uuid','subagentUuid','child_id','childId','childID','child_uuid','childUuid','native_child_id','nativeChildId','parent_tool_use_id','parentToolUseId','parentToolUseID','parent_tool_id','parentToolId','parent_id','parentId','parent_task_id','parentTaskId','task_id','taskId','taskID','native_task_id','nativeTaskId','native_task_tool_id','nativeTaskToolId','tool_use_id','toolUseId','toolUseID','tool_id','toolId','task_tool_use_id','taskToolUseId']};
      const containers=['identity','owner','attribution','metadata','context','origin','execution','ownership','actor','source_identity','sourceIdentity','execution_context','executionContext'];
      const aliases=[],seen=new Set();let bad=false;
      function scan(o,depth=0,envelope=false) {
        if(!ownData(o)||depth>5||seen.has(o)||seen.size>=128){bad=true;return;}seen.add(o);
        for(const[group,keys]of Object.entries(groups))for(const key of keys)if(has(o,key)){
          const v=o[key],expected=group==='conversation'?p.session_id:['query','event'].includes(group)?raw.event_id:null;
          if(group==='sdk'?(typeof v!=='string'||!ID.test(v)):v!==expected)bad=true;
          aliases.push([group,key,v]);
        }
        if(has(o,'user_message_uuids')){
          const a=o.user_message_uuids;if(!Array.isArray(a)||!a.length||a.length>100||a.some(v=>v!==raw.event_id))bad=true;
          else a.forEach(v=>aliases.push(['query','user_message_uuids',v]));
        }
        for(const key of ['host','execution_host','executionHost','source_host','sourceHost','origin_host','originHost'])if(has(o,key)&&![null,'','local'].includes(o[key]))bad=true;
        for(const key of ['remote_host','remoteHost'])if(has(o,key)&&![null,''].includes(o[key]))bad=true;
        if(has(o,'hostname')&&o.hostname!=='claude.ai')bad=true;
        if(has(o,'source')&&(envelope?o.source!=='client':!['local','browser'].includes(o.source)))bad=true;
        for(const key of ['execution_source','executionSource'])if(has(o,key)&&!['local','browser'].includes(o[key]))bad=true;
        for(const key of ['source_kind','sourceKind','origin_source','originSource','execution_mode','executionMode'])if(has(o,key)&&o[key]!=='browser')bad=true;
        for(const key of ['invalid_attribution','invalidAttribution','is_error','isError','isReplay','is_replay','replay','isSidechain','isSideChain','is_sidechain','sidechain','is_background_agent','isBackgroundAgent','is_backgrounded','isBackgrounded','run_in_background','runInBackground'])if(has(o,key)&&o[key]!==false)bad=true;
        for(const key of ['resume','resume_id','resumeId'])if(has(o,key))bad=true;
        if(has(o,'shouldQuery')&&o.shouldQuery!==true)bad=true;
        // A build this row states is a fact of the worker-build grammar (a review hint), never a list (2026-11-06).
        for(const key of ['claude_code_version','claudeCodeVersion','sdk_version','sdkVersion'])if(has(o,key)&&!coworkWorkerBuild(o[key]))bad=true;
        for(const key of ['sent_by_account_id','account_id','accountId','account_uuid','accountUuid','org_id','orgId','org_uuid','orgUuid','organization_id','organizationId'])if(has(o,key)&&o[key]!==null)bad=true;
        for(const key of containers)if(has(o,key)&&!ownData(o[key]))bad=true;
        for(const[key,v]of Object.entries(o)){
          if(key==='cowork_native_progress_root_identity'||key==='user_message_uuids')continue;
          if(v&&typeof v==='object'){
            if(Array.isArray(v)){if(containers.includes(key)||v.length>100)bad=true;else for(const item of v)if(item&&typeof item==='object')scan(item,depth+1);}
            else scan(v,depth+1);
          }
        }
      }
      scan(raw,0,true);if(bad||aliases.length>128)return refused();
      return {kind:'native-client-root-query-owner',event_id:raw.event_id,sequence:String(raw.sequence_num),stated_at:raw.created_at,
        conversation:p.session_id,query:p.uuid,aliases};
    }catch(_){return refused();}
  }
  function cleanCoworkProgressRootIdentity(value,event) {
    try{
      if(value?.refused===true)return {refused:true};
      const fields=['kind','event_id','sequence','stated_at','conversation','query','aliases'];
      if(!value||typeof value!=='object'||Array.isArray(value)||Object.getOwnPropertyNames(value).some(k=>!fields.includes(k)||Object.getOwnPropertyDescriptor(value,k).get||Object.getOwnPropertyDescriptor(value,k).set)
        ||fields.some(k=>!Object.hasOwn(value,k))||value.kind!=='native-client-root-query-owner'||value.query!==value.event_id
        ||!ID.test(value.event_id||'')||!/^cse_[A-Za-z0-9]{1,160}$/.test(value.conversation||'')
        ||!/^\d{1,20}$/.test(value.sequence||'')||typeof value.stated_at!=='string'||value.stated_at.length>40||!Number.isFinite(Date.parse(value.stated_at))
        ||!Array.isArray(value.aliases)||value.aliases.length>128
        ||Object.getOwnPropertyNames(value.aliases).some(k=>{const d=Object.getOwnPropertyDescriptor(value.aliases,k);return d.get||d.set;})
        ||[value.aliases,...value.aliases].some(a=>!Array.isArray(a)||Object.getOwnPropertyNames(a).some(k=>{const d=Object.getOwnPropertyDescriptor(a,k);return d.get||d.set;})))return {refused:true};
      const current=projectCoworkProgressRootIdentity(event);
      if(!current||current.refused||['kind','event_id','sequence','stated_at','conversation','query'].some(k=>current[k]!==value[k]))return {refused:true};
      const allowed={conversation:value.conversation,query:value.query,event:value.event_id,actor:null};
      for(const a of value.aliases)if(!Array.isArray(a)||a.length!==3||!['conversation','query','event','sdk','actor'].includes(a[0])||typeof a[1]!=='string'||!ID.test(a[1])
        ||(a[0]==='sdk'?(typeof a[2]!=='string'||!ID.test(a[2])):a[2]!==allowed[a[0]]))return {refused:true};
      if(!value.aliases.some(a=>a[0]==='conversation'&&a[1]==='session_id')||!value.aliases.some(a=>a[0]==='event'&&a[1]==='uuid'))return {refused:true};
      // Current aliases are independently validated; saved SDK statements remain
      // until the later own worker join can compare their exact SDK identity.
      const aliases=value.aliases.map(a=>[...a]);for(const a of current.aliases)if(a[0]==='sdk'&&!aliases.some(b=>JSON.stringify(a)===JSON.stringify(b)))aliases.push([...a]);
      if(aliases.length>128)return {refused:true};
      return Object.fromEntries(fields.map(k=>[k,k==='aliases'?aliases:value[k]]));
    }catch(_){return {refused:true};}
  }
  function projectCoworkChildProgressSource(raw) {
    const p = raw?.payload, has = (o,k) => Object.prototype.hasOwnProperty.call(o,k);
    if (p?.type !== 'system' || p.subtype !== 'task_progress') return null;
    if (raw.source !== 'worker' || !ID.test(raw.event_id || '') || p.uuid !== raw.event_id
      || !/^\d{1,20}$/.test(String(raw.sequence_num ?? '')) || !ID.test(p.session_id || '')
      || !ID.test(p.task_id || '') || !ID.test(p.tool_use_id || '') || p.subagent_type !== 'general-purpose'
      || has(p,'workflow_progress') || typeof p.description !== 'string' || !p.description.trim()
      || p.description.length > 2000 || typeof raw.created_at !== 'string' || raw.created_at.length > 40
      || !Number.isFinite(Date.parse(raw.created_at))) return {refused:true};
    const groups = {
      sdk:['session_id','sessionId','sdk_session_id','sdkSessionId','worker_session_id','workerSessionId'],
      query:['user_message_uuid','userMessageUuid','query_id','queryId','native_query_id','nativeQueryId','current_query_id','currentQueryId','parent_query_id','parentQueryId','query_uuid','queryUuid'],
      parent:['parent_tool_use_id','parentToolUseId','parentToolUseID','parent_id','parentId'],
      agent:['agentId','agent_id','subagent_id','subagentId','task_id','taskId','child_id','childId','native_agent_id','nativeAgentId','native_child_id','nativeChildId','agent_uuid','agentUuid','subagent_uuid','subagentUuid','child_uuid','childUuid'],
      tool:['tool_use_id','toolUseId','toolUseID','tool_id','toolId','task_tool_use_id','taskToolUseId'],
      conversation:['conversation_id','conversationId','conversation_uuid','conversationUuid','conversationUUID','cse_id','cseId','native_session_id','nativeSessionId','frontend_session_id','frontendSessionId'],
      event:['event_id','eventId','event_uuid','eventUuid','uuid']
    };
    const aliases=[], seen=new Set(), builds=new Set(); let refused=false;
    function scan(o, depth=0) {
      if (!o || typeof o !== 'object' || Array.isArray(o) || depth>5 || seen.has(o)) {refused=true;return;}
      seen.add(o); if(seen.size>128){refused=true;return;}
      for(const key of Object.keys(o)){const d=Object.getOwnPropertyDescriptor(o,key);if(d.get||d.set){refused=true;return;}}
      for(const [group,keys] of Object.entries(groups)) for(const key of keys) if(has(o,key)) {
        if(group==='parent'&&o[key]===null)aliases.push([group,null]);
        else if(!ID.test(o[key]))refused=true;else aliases.push([group,o[key]]);
      }
      if(has(o,'user_message_uuids')){
        const a=o.user_message_uuids;if(!Array.isArray(a)||!a.length||a.length>100||a.some(v=>!ID.test(v)))refused=true;
        else a.forEach(v=>aliases.push(['query',v]));
      }
      for(const key of ['description','task_description','taskDescription'])if(has(o,key)&&o[key]!==p.description)refused=true;
      for(const key of ['invalid_attribution','is_error','isReplay','is_replay','replay','isSidechain','isSideChain','is_sidechain','sidechain','is_background_agent','isBackgroundAgent'])if(has(o,key)&&o[key]!==false)refused=true;
      for(const key of ['host','remote_host','remoteHost','execution_host','executionHost','source_host','sourceHost'])if(has(o,key)&&![null,'','local'].includes(o[key]))refused=true;
      if(has(o,'hostname')&&o.hostname!=='claude.ai')refused=true;
      for(const key of ['executionSource','execution_source','source_kind','sourceKind','origin_source','originSource','execution_mode','executionMode'])if(has(o,key)&&o[key]!=='browser')refused=true;
      for(const key of ['sent_by_account_id','account_id','accountId','account_uuid','accountUuid','org_id','orgId','org_uuid','orgUuid','organization_id','organizationId'])if(has(o,key)&&o[key]!=null)refused=true;
      for(const key of ['resume','resume_id','resumeId'])if(has(o,key))refused=true;
      for(const key of ['agentType','agent_type','subagent_type','subagentType'])if(has(o,key)&&o[key]!=='general-purpose')refused=true;
      for (const key of ['claude_code_version','claudeCodeVersion','sdk_version','sdkVersion']) if (has(o, key)) {
        if (!coworkWorkerBuild(o[key]) || builds.size && !builds.has(o[key])) refused = true;
        else builds.add(o[key]);
      }
      for(const key of ['spawn_depth','spawnDepth'])if(has(o,key)&&o[key]!==1)refused=true;
      for(const key of ['is_backgrounded','isBackgrounded','run_in_background','runInBackground'])if(has(o,key)&&o[key]!==false)refused=true;
      for(const key of ['status','state'])if(has(o,key)&&o[key]!=='running')refused=true;
      if(has(o,'source')&&o.source!=='worker')refused=true;
      for(const [key,v] of Object.entries(o))if(key!=='user_message_uuids'&&v&&typeof v==='object')scan(v,depth+1);
    }
    try {scan(raw);}catch(_){return {refused:true};}
    const digest=progressDescriptionHash(p.description);
    if(refused||aliases.length>128||!digest)return {refused:true};
    return {kind:'native-local-agent-task-progress',event_id:raw.event_id,sequence:String(raw.sequence_num),stated_at:raw.created_at,
      sdk:p.session_id,tool:p.tool_use_id,agent:p.task_id,subagent_type:p.subagent_type,aliases,description_sha256:digest,...(builds.size===1?{version:[...builds][0]}:{}),description:p.description};
  }
  function projectCoworkChildProgressIdentity(raw) {
    const value=projectCoworkChildProgressSource(raw);if(!value||value.refused)return value;
    const {description,...identity}=value;return identity;
  }
  // Content-free identity survives every structural projection. Its digest is
  // compared with the consented sidecar later; it never grants lifecycle.
  function cleanCoworkChildProgressIdentity(value,event) {
    if(!value||typeof value!=='object'||Array.isArray(value)||value.refused===true)return null;
    const fields=['kind','event_id','sequence','stated_at','sdk','tool','agent','subagent_type','aliases','description_sha256'];
    // A build the progress record states (the worker-build grammar) is optional; the reader compares it with its init's.
    if(Object.hasOwn(value,'version')&&!coworkWorkerBuild(value.version))return null;
    if(Object.keys(value).some(k=>!fields.includes(k)&&k!=='version')||fields.some(k=>!Object.hasOwn(value,k))
      ||value.kind!=='native-local-agent-task-progress'||value.subagent_type!=='general-purpose'
      ||![value.event_id,value.sdk,value.tool,value.agent].every(v=>typeof v==='string'&&ID.test(v))
      ||!/^\d{1,20}$/.test(value.sequence||'')||typeof value.stated_at!=='string'||value.stated_at.length>40||!Number.isFinite(Date.parse(value.stated_at))
      ||typeof value.description_sha256!=='string'||!/^[a-f0-9]{64}$/.test(value.description_sha256)
      ||!Array.isArray(value.aliases)||value.aliases.length>128
      ||value.aliases.some(a=>!Array.isArray(a)||a.length!==2||!['sdk','query','parent','agent','tool','conversation','event'].includes(a[0])
        ||!(a[0]==='parent'&&a[1]===null)&&!(typeof a[1]==='string'&&ID.test(a[1]))))return null;
    const expected={sdk:value.sdk,tool:value.tool,agent:value.agent,event:value.event_id,parent:null};
    if(value.aliases.some(([k,v])=>Object.hasOwn(expected,k)&&expected[k]!==v)
      ||['sdk','tool','agent','event'].some(k=>!value.aliases.some(a=>a[0]===k&&a[1]===expected[k])))return null;
    const p=event?.payload;
    if(event?.source!=='worker'||p?.type!=='system'||p.subtype!=='task_progress'||p.uuid!==event.event_id||p.session_id!==value.sdk
      ||event.event_id!==value.event_id||String(event.sequence_num)!==value.sequence||event.created_at!==value.stated_at)return null;
    if(Object.hasOwn(p,'description')){
      const native=projectCoworkChildProgressIdentity(event);
      return native&&!native.refused&&JSON.stringify(native)===JSON.stringify(value)?native:null;
    }
    for(const[k,v]of [['task_id',value.agent],['tool_use_id',value.tool],['subagent_type','general-purpose']])if(Object.hasOwn(p,k)&&p[k]!==v)return null;
    const candidate={...event,payload:{...p,task_id:value.agent,tool_use_id:value.tool,subagent_type:'general-purpose',description:'Identity validation'}};
    delete candidate.cowork_native_child_progress_identity;delete candidate.cowork_agent_final_identity;
    const checked=projectCoworkChildProgressSource(candidate);
    if(!checked||checked.refused||checked.aliases.some(a=>!value.aliases.some(b=>a[0]===b[0]&&a[1]===b[1])))return null;
    return {...Object.fromEntries(fields.map(k=>[k,k==='aliases'?value.aliases.map(a=>[...a]):value[k]])),...(Object.hasOwn(value,'version')?{version:value.version}:{})};
  }
  function cleanCoworkChildProgressSource(value,event) {
    if(!value||typeof value!=='object'||Array.isArray(value)||value.refused===true)return null;
    const fields=['kind','event_id','sequence','stated_at','sdk','tool','agent','subagent_type','aliases','description_sha256','description'];
    if(Object.keys(value).some(k=>!fields.includes(k)&&k!=='version')||typeof value.description!=='string'||!value.description.trim()
      ||value.description.length>2000||typeof value.description_sha256!=='string'||!/^[a-f0-9]{64}$/.test(value.description_sha256)
      ||value.description_sha256!==progressDescriptionHash(value.description)||!/^\d{1,20}$/.test(value.sequence||'')
      ||typeof value.stated_at!=='string'||value.stated_at.length>40||!Number.isFinite(Date.parse(value.stated_at)))return null;
    const identity=cleanCoworkChildProgressIdentity(Object.hasOwn(event?.payload||{},'description')?projectCoworkChildProgressIdentity(event):event?.cowork_native_child_progress_identity,event);
    if(!identity||identity.refused||typeof identity!=='object'||Array.isArray(identity))return null;
    const {description,...supplied}=value;
    if(JSON.stringify(identity)!==JSON.stringify(supplied)||event.source!=='worker'||event.payload?.type!=='system'
      ||event.payload.subtype!=='task_progress'||event.payload.invalid_attribution||event.payload.uuid!==event.event_id
      ||value.event_id!==event.event_id||value.sequence!==String(event.sequence_num)||value.stated_at!==event.created_at
      ||value.sdk!==event.payload.session_id||value.kind!=='native-local-agent-task-progress'
      ||value.subagent_type!=='general-purpose'||![value.sdk,value.tool,value.agent,value.event_id].every(v=>ID.test(v))
      ||!Array.isArray(value.aliases)||value.aliases.length>128
      ||value.aliases.some(a=>!Array.isArray(a)||a.length!==2||!['sdk','query','parent','agent','tool','conversation','event'].includes(a[0])
        ||!(a[0]==='parent'&&a[1]===null)&&!ID.test(a[1])))return null;
    for(const [key,expected]of [['task_id',value.agent],['tool_use_id',value.tool],['subagent_type','general-purpose']])
      if(Object.hasOwn(event.payload,key)&&event.payload[key]!==expected)return null;
    // Structural sanitization may omit the task fields, but it cannot add a
    // contradictory alias after the original identity was admitted.
    const candidate={...event,payload:{...event.payload,task_id:value.agent,tool_use_id:value.tool,
      subagent_type:'general-purpose',description}};
    delete candidate.cowork_native_child_progress_identity;
    delete candidate.cowork_agent_final_identity;
    const checked=projectCoworkChildProgressSource(candidate);
    if(!checked||checked.refused||checked.aliases.some(a=>!value.aliases.some(b=>a[0]===b[0]&&a[1]===b[1])))return null;
    return {...supplied,aliases:value.aliases.map(a=>[...a]),description};
  }
  // A task_output content record (contentRecord below) as the worker and the server re-check it: the newest
  // part of the native text (at most CONTENT_CAPS.taskOutput characters) and that text's whole length.
  function cleanTaskOutput(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => k !== 'output' && k !== 'output_length')
      || typeof value.output !== 'string' || !value.output || value.output.length > CONTENT_CAPS.taskOutput
      || !Number.isSafeInteger(value.output_length) || value.output_length < value.output.length) return null;
    return { output: value.output, output_length: value.output_length };
  }
  function contentRecord(raw, bodyOptin = true, taskOutputFrame = null, options = {}) {
    const p = raw?.payload;
    if (!raw || !ID.test(raw.event_id || '') || !p || typeof p !== 'object') return null;
    const out = {};
    // A background task's output as the page's own panel request received it (taskOutputFrames): the newest
    // part of the whole native text, with that text's length.
    if (taskOutputFrame?.role === 'response' && raw.source === 'worker' && p.type === 'control_response') {
      const text = taskOutputText(raw);
      if (text) out.task_output = { output: outputTail(text, CONTENT_CAPS.taskOutput), output_length: text.length };
    }
    if (raw.source === 'client' && p.type === 'user') {
      // The page shows the human's own text. A merged-transport send (claude.ai's PerformAction row: a root row that
      // names no session at all, as projectCoworkProgressRootIdentity reads it) leads with client-injected
      // <system-reminder> elements -- its clock/timezone note, and with an artifact open in the side panel also an
      // <artifact-view-context> (live merged-WB1, 2026-11-07), and with Research mode on its Research note (live merged-DR2,
      // 2026-11-12) -- which are not part of it and must not use up the prompt cap: the one leading clock note, any element that
      // is exactly one <artifact-view-context> and the Research note are dropped; any other element after the note is the
      // human's typed text and kept (MERGED_SEND_INJECTED).
      // A /code or /cowork page's own row names its session and is kept as written.
      const typed = textOf(p.message?.content);
      const merged = !Object.prototype.hasOwnProperty.call(p, 'session_id') && p.parent_tool_use_id == null;
      const text = cutBlock(merged ? typed.replace(MERGED_SEND_INJECTED, '') : typed, CONTENT_CAPS.prompt);
      if (text) out.text = text;
    } else if (raw.source === 'worker' && p.type === 'assistant') {
      const text = cutBlock(textOf(p.message?.content), CONTENT_CAPS.text);
      if (text) out.text = text;
      const tools = {};
      for (const block of Array.isArray(p.message?.content) ? p.message.content.slice(0, 100) : []) {
        if (!block || block.type !== 'tool_use' || !ID.test(block.id || '') || typeof block.name !== 'string') continue;
        const entry = {};
        const detail = summarizeToolInput(block.name, block.input);
        if (detail) entry.detail = detail;
        if (block.name === 'AskUserQuestion') {
          const questions = projectQuestions(block.input?.questions);
          if (questions.length) entry.questions = questions;
        }
        const taskInput = projectTaskInput(block.name, block.input);
        if (taskInput) entry.task_input = taskInput;
        if (AGENT_TOOLS.includes(block.name)) {
          const arg = block.input && typeof block.input === 'object' ? block.input : {};
          const name = cut(typeof arg.description === 'string' ? arg.description : typeof arg.subagent_type === 'string' ? arg.subagent_type : '', CONTENT_CAPS.name);
          if (name) entry.name = name;
          const prompt = cut(typeof arg.prompt === 'string' ? arg.prompt : '', CONTENT_CAPS.prompt);
          if (prompt) entry.prompt = prompt;
        }
        // A child's report: the whole SubagentHandback message, block-preserved (the one-line detail
        // keeps only 200 characters of the input's JSON). Only on a child's own call.
        if (block.name === HANDBACK_TOOL && ID.test(p.parent_tool_use_id || '')
          && block.input && typeof block.input === 'object' && !Array.isArray(block.input)) {
          const report = cutBlock(block.input.message, CONTENT_CAPS.result);
          if (report) entry.handback = report;
        }
        if (Object.keys(entry).length) tools[block.id] = entry;
      }
      if (Object.keys(tools).length) out.tools = tools;
    } else if (raw.source === 'worker' && p.type === 'user') {
      const results = {};
      const blocks = (Array.isArray(p.message?.content) ? p.message.content.slice(0, 100) : []).filter(b => b?.type === 'tool_result');
      for (const block of blocks) {
        if (!block || block.type !== 'tool_result' || !ID.test(block.tool_use_id || '')) continue;
        // A trigger record is sent as the fields a reader of the wake reads, on the Code and Cowork pages (projectTriggerRecord).
        const native = textOf(block.content), record = options?.browserRoute === true ? projectTriggerRecord(native) : null;
        const text = cutBlock(record === null ? native : record, CONTENT_CAPS.resultText);
        // The SDK's structured response belongs to one exact result only. Never
        // guess from a plaintext status sentence or distribute it across results.
        const taskResult = block.is_error === true ? null : projectTaskResult(block.content)
          || (blocks.length === 1 ? projectTaskResult(p.tool_use_result) : null);
        const agent = projectAgentResult(raw);
        const childFinal = agent?.tool_use_id === block.tool_use_id && agent.status === 'completed'
          && block.is_error !== true ? cutBlock(textOf(p.tool_use_result?.content), CONTENT_CAPS.result) : '';
        if (text || taskResult || childFinal) results[block.tool_use_id] = {
          ...(text ? { text } : {}), ...(taskResult ? { task_result: taskResult } : {}) };
        if (childFinal) results[block.tool_use_id].child_final = childFinal;
      }
      if (Object.keys(results).length) out.results = results;
    } else if (raw.source === 'client' && p.type === 'control_response' && p.response?.subtype === 'success') {
      const answer = p.response.response;
      if (answer?.behavior === 'allow' && answer.tool_name === 'AskUserQuestion' && ID.test(answer.toolUseID || '')) {
        const answers = projectQuestionAnswers(answer.updatedInput?.answers, answer.updatedInput?.questions);
        if (answers) out.question_answers = { tool_use_id: answer.toolUseID, answers };
      }
    } else if (raw.source === 'worker' && p.type === 'result') {
      const text = cutBlock(typeof p.result === 'string' ? p.result : '', CONTENT_CAPS.result);
      if (text) out.result = text;
    } else if (raw.source === 'worker' && p.type === 'system' && p.subtype === 'task_started'
      && p.task_type === 'local_agent' && ID.test(p.tool_use_id || '')) {
      const task = cowork.taskLifecycleFields?.(p);
      const prompt = task && !task.invalid_attribution ? cut(p.prompt, CONTENT_CAPS.prompt) : '';
      if (prompt) out.tools = { [p.tool_use_id]: { prompt } };
    } else if (raw.source === 'worker' && p.type === 'control_request' && p.request?.subtype === 'can_use_tool'
      && ID.test(p.request.tool_use_id || '') && typeof p.request.tool_name === 'string') {
      const detail = summarizeToolInput(p.request.tool_name, p.request.input);
      const questions = p.request.tool_name === 'AskUserQuestion' ? projectQuestions(p.request.input?.questions) : [];
      if (detail || questions.length) out.tools = { [p.request.tool_use_id]: {
        ...(detail ? { detail } : {}), ...(questions.length ? { questions } : {}) } };
    }
    if (options?.coworkNotificationReport === true && bodyOptin) {
      const report = cowork.projectCoworkChildTaskReport(raw);
      if (report) out.cowork_child_task_report = report;
    }
    const finalSource = projectCoworkAgentFinalSource(raw, {
      browserRoute: options?.browserRoute === true, coworkNotificationReport: bodyOptin && options?.coworkNotificationReport === true,
    });
    if (finalSource) out.cowork_agent_final_source = finalSource;
    const progressSource = bodyOptin ? projectCoworkChildProgressSource(raw) : null;
    if (progressSource) out.cowork_native_child_progress_source = progressSource;
    return Object.keys(out).length ? out : null;
  }
  /**
   * Content records for durable events newer than `minSequence`, newest first until the budget is
   * spent. Returns an event_id-keyed object; empty when nothing qualifies. Callers only invoke this
   * while the explicit body opt-in is on.
   */
  function projectContent(input, options) {
    const min = typeof options?.minSequence === 'string' && /^\d{1,20}$/.test(options.minSequence) ? BigInt(options.minSequence) : 0n;
    const budget = Number.isFinite(options?.budget) ? options.budget : CONTENT_CAPS.budget;
    const rows = (Array.isArray(input) ? input : []).filter(raw => raw && /^\d{1,20}$/.test(String(raw.sequence_num ?? '')) && BigInt(String(raw.sequence_num)) > min)
      .sort((a, b) => Number(b.sequence_num) - Number(a.sequence_num));
    const out = {};
    let spent = 0;
    // Task-output frames join a response to its request and task across the whole history, not only above the floor.
    const frames = taskOutputFrames(input);
    for (const raw of rows) {
      const record = contentRecord(raw, options?.body_optin !== false && options?.stream_optin !== false && options?.bodyConsent !== false,
        frames.get(raw.event_id) || null, options);
      if (!record) continue;
      const size = JSON.stringify(record).length + raw.event_id.length + 8;
      if (spent + size > budget) continue;
      spent += size; out[raw.event_id] = record;
    }
    return out;
  }
  const CODE_USAGE_SOURCE = 'claude-code-browser-organization-usage';
  const CODE_USAGE_SCOPE = 'current-local-native-sign-in-organization';
  const DOC_EPOCH = /^[A-Za-z0-9_-]{8,100}:(0|[1-9]\d{0,15})$/;
  function organizationUsageIdentity(raw, base = 'https://claude.ai') {
    try {
      if(typeof raw!=='string' || raw.length>2048)return null;
      const u = new URL(raw, base), m = /^\/api\/organizations\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/usage\/?$/i.exec(u.pathname);
      if (u.origin !== 'https://claude.ai' || u.username || u.password || u.hash || !m
        || [...u.searchParams.keys()].some(k => !['skip_spend','source'].includes(k))
        || u.searchParams.has('skip_spend') && u.searchParams.get('skip_spend')!=='1'
        || u.searchParams.has('source') && !/^[A-Za-z0-9_-]{1,64}$/.test(u.searchParams.get('source'))) return null;
      return { organization_id: m[1].toLowerCase() };
    } catch (_) { return null; }
  }
  // The first-party usage hook maps limits[].percent directly to claim.utilization;
  // this ABI is distinct from completion message_limit.windows fractional utilization.
  function projectOrganizationUsage(value) {
    if (!value || !Array.isArray(value.limits) || value.limits.length > 100) return null;
    const out = [], seen = new Set();
    for (const raw of value.limits) {
      if (!raw || !['session','weekly_all','weekly_scoped'].includes(raw.kind)
        || typeof raw.percent !== 'number' || !Number.isFinite(raw.percent) || raw.percent < 0 || raw.percent > 100
        || !['session','weekly'].includes(raw.group) || raw.resets_at != null && !Number.isFinite(Date.parse(raw.resets_at))) return null;
      const scope = raw.scope;
      if (scope != null && (typeof scope !== 'object' || Array.isArray(scope))) return null;
      const model = scope?.model?.display_name, surface = scope?.surface?.display_name;
      if (model != null && (typeof model !== 'string' || !model.trim() || model.length > 120)
        || surface != null && (typeof surface !== 'string' || !surface.trim() || surface.length > 120)
        || raw.kind === 'weekly_scoped' && !model && !surface
        || raw.kind !== 'weekly_scoped' && (model || surface)
        || raw.kind === 'session' && raw.group !== 'session' || raw.kind !== 'session' && raw.group !== 'weekly') return null;
      const key = JSON.stringify([raw.kind,model||'',surface||'']); if (seen.has(key)) return null; seen.add(key);
      out.push({ label: raw.kind === 'session' ? 'Session' : raw.kind === 'weekly_all' ? 'Weekly · all models' : 'Weekly · ' + (model || surface),
        used_percent: raw.percent, ...(raw.resets_at != null ? {resets_at:raw.resets_at} : {}),
        source:CODE_USAGE_SOURCE,quota_scope:CODE_USAGE_SCOPE,native_kind:raw.kind,native_group:raw.group,
        ...(model ? {scope_model:model} : {}),...(surface ? {scope_surface:surface} : {}),execution_account_verified:false });
    }
    return out;
  }
  // The same page-owned reply also states the account's extra usage (usage credits) and its monthly spend, unless
  // the page asked with skip_spend (then both are null). Only the members Orchestra presents as the Claude CLI route
  // does (lib/claude_extra_usage.js): extra_usage is_enabled, used_credits, decimal_places and currency; spend
  // enabled and its used/limit money tuples. Booleans, non-negative integers and ISO currency codes only; no
  // percent, severity, cap, balance, top-up settings or prose. Null when the reply states neither member.
  function projectOrganizationSpend(value) {
    const plain = v => !!v && typeof v === 'object' && !Array.isArray(v);
    const count = (v, max) => Number.isSafeInteger(v) && v >= 0 && (max === undefined || v <= max);
    const currency = v => typeof v === 'string' && /^[A-Z]{3}$/.test(v);
    const money = v => plain(v) && Object.keys(v).length === 3 && count(v.amount_minor) && currency(v.currency) && count(v.exponent, 4)
      ? { amount_minor: v.amount_minor, currency: v.currency, exponent: v.exponent } : null;
    const extra = plain(value) ? value.extra_usage : null, spend = plain(value) ? value.spend : null, out = {};
    if (plain(extra) && typeof extra.is_enabled === 'boolean') out.extra_usage = { is_enabled: extra.is_enabled,
      ...(count(extra.used_credits) ? { used_credits: extra.used_credits } : {}),
      ...(count(extra.decimal_places, 4) ? { decimal_places: extra.decimal_places } : {}),
      ...(currency(extra.currency) ? { currency: extra.currency } : {}) };
    if (plain(spend) && typeof spend.enabled === 'boolean') {
      const used = money(spend.used), limit = money(spend.limit);
      out.spend = { enabled: spend.enabled, ...(used ? { used } : {}), ...(limit ? { limit } : {}) };
    }
    return Object.keys(out).length ? out : null;
  }
  function normalizeCodeUsage(value, {requireTab=false}={}) {
    if(!value || !Array.isArray(value.limits) || value.limits.length>100 || value.limits.some(l=>!l || typeof l!=='object' || Array.isArray(l)))return null;
    try {const u=new URL(value.url);if(u.username || u.password || value.url.length>2048)return null;}catch(_){return null;}
    const page = pageIdentity(value?.url);
    if(value.event_kind==='metadata_revoked') {
      if(!page || value.provider!=='claude' || value.surface!=='code' || value.session_id!==page.session_id
        || !ID.test(value.source_epoch||'') || !DOC_EPOCH.test(value.metadata_source_epoch||'')
        || value.metadata_consent!==false || value.source_available!==false || value.limits.length
        || !Number.isFinite(Date.parse(value.source_observed_at)) || value.host || value.remote_host || value.source==='ssh'
        || ['organization_id','request_url','request_observer_id','request_sequence','request_started_at_ms','usage_money'].some(k=>Object.hasOwn(value,k))
        || requireTab && (!Number.isInteger(value.tab_id) || value.tab_id<=0))return null;
      return {provider:'claude',surface:'code',session_id:page.session_id,url:value.url,source_epoch:value.source_epoch,
        metadata_source_epoch:value.metadata_source_epoch,metadata_consent:false,source_available:false,event_kind:'metadata_revoked',
        source_observed_at:value.source_observed_at,...(Number.isInteger(value.tab_id)?{tab_id:value.tab_id}:{}),limits:[]};
    }
    const org = organizationUsageIdentity(value?.request_url);
    if (!page || !org || value.provider !== 'claude' || value.surface !== 'code' || value.session_id !== page.session_id
      || value.organization_id !== org.organization_id || !ID.test(value.source_epoch || '') || !ID.test(value.request_observer_id || '')
      || !DOC_EPOCH.test(value.metadata_source_epoch || '') || typeof value.metadata_consent !== 'boolean'
      || typeof value.source_available !== 'boolean' || !['request_start','usage_response','source_loss'].includes(value.event_kind)
      || !/^([1-9]\d{0,15})$/.test(value.request_sequence || '') || !Number.isFinite(value.request_started_at_ms)
      || value.request_started_at_ms < 0 || !Number.isFinite(Date.parse(value.source_observed_at))
      || value.host || value.remote_host || value.source === 'ssh' || requireTab && (!Number.isInteger(value.tab_id) || value.tab_id <= 0)) return null;
    const limits = value.event_kind === 'usage_response' && value.source_available && value.metadata_consent
      ? projectOrganizationUsage({limits:(value.limits || []).map(l=>({kind:l.native_kind,group:l.native_group,percent:l.used_percent,resets_at:l.resets_at,
        scope:l.scope_model || l.scope_surface ? {model:l.scope_model?{display_name:l.scope_model}:null,surface:l.scope_surface?{display_name:l.scope_surface}:null}:null}))}) : [];
    const projected = limits?.map(l=>({...l,observed_at:value.source_observed_at}));
    if (!projected || !Array.isArray(value.limits) || projected.length !== value.limits.length
      || projected.some((l,i)=>Object.keys(l).some(k=>l[k]!==value.limits[i][k]) || Object.keys(value.limits[i]).some(k=>!Object.hasOwn(l,k)))) return null;
    // The reply's own extra usage and spend (projectOrganizationSpend), only beside the limits of that same reply.
    const canonical = v => Array.isArray(v) ? v.map(canonical) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical(v[k])])) : v;
    const money = Object.hasOwn(value, 'usage_money') && value.event_kind === 'usage_response' && value.source_available && value.metadata_consent
      ? projectOrganizationSpend(value.usage_money) : null;
    if (Object.hasOwn(value, 'usage_money') && (!money || JSON.stringify(canonical(money)) !== JSON.stringify(canonical(value.usage_money)))) return null;
    return {provider:'claude',surface:'code',session_id:page.session_id,url:value.url,source_epoch:value.source_epoch,
      organization_id:org.organization_id,request_url:value.request_url,request_observer_id:value.request_observer_id,
      request_sequence:value.request_sequence,request_started_at_ms:value.request_started_at_ms,source_observed_at:value.source_observed_at,
      metadata_source_epoch:value.metadata_source_epoch,metadata_consent:value.metadata_consent,source_available:value.source_available,event_kind:value.event_kind,
      ...(Number.isInteger(value.tab_id)?{tab_id:value.tab_id}:{}),limits:projected,...(money?{usage_money:money}:{})};
  }
  const cleanUsagePacket = (value, options={}) => normalizeCodeUsage(value, {requireTab:options.tab===true});
  const api = { cleanUsagePacket, CODE_USAGE_SOURCE, CODE_USAGE_SCOPE, organizationUsageIdentity, projectOrganizationUsage, projectOrganizationSpend, normalizeCodeUsage, identity, pageIdentity, endpointIdentity, qualifySession, sessionLevel, cleanLevel, sessionTitle, cleanSessionTitle, sessionInfo, cleanSessionInfo, projectEvents, projectHistory,
    projectContent, projectCoworkAgentFinalSource, cleanCoworkAgentFinalIdentity, COWORK_WORKER_BUILD, coworkWorkerBuild, projectCoworkChildProgressSource, projectCoworkChildProgressIdentity,
    projectCoworkProgressRootIdentity, cleanCoworkProgressRootIdentity, cleanCoworkChildProgressIdentity, cleanCoworkChildProgressSource, projectAgentResult, projectResultCost, cleanResultCost, cleanResultCostShape, resultCostProblem, RESULT_COST_MAX_USD, withoutEventMetadata, withoutResultMetadata, withoutChildModel, projectChildModel, projectQuestions, projectQuestionAnswers, projectTaskInput, projectTaskResult, projectTriggerRecord, summarizeToolInput,
    taskOutputFrames, cleanTaskOutput, TASK_OUTPUT_KINDS, CONTENT_CAPS, HANDBACK_TOOL };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.__orchestraCodeWatchSignals = api;
})(typeof globalThis !== 'undefined' ? globalThis : window);
