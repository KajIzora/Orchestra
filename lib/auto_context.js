'use strict';

const { createHash } = require('node:crypto');
const { buildAutoContextDigest, fallbackSummary } = require('./auto_context_digest');
const { liveFeedWatchBinding } = require('./live_feed_service');
const { runSummary } = require('./auto_context_backends');
const { isBrowserDesign } = require('./browser_design');
const { isBrowserCode } = require('./browser_code');

const DEBOUNCE_MS = 5000;
const NO_FEED_REASON = 'No live feed text is available for this task.';
// One queue is shared by all coordinators constructed in this process.
const queue = [];
const running = new Set();
const runningTasks = new Set();
let queueOrdinal = 0;
function pumpQueue() {
  while (running.size < 3) {
    const ready = queue.filter(job => !runningTasks.has(job.task) && !job.cancelled
      && (job.tool !== 'cursor' || ![...running].some(active => active.tool === 'cursor')));
    if (!ready.length) return;
    ready.sort((a, b) => (b.priority() - a.priority()) || (a.ordinal - b.ordinal));
    const job = ready[0];
    queue.splice(queue.indexOf(job), 1);
    running.add(job); runningTasks.add(job.task);
    Promise.resolve().then(() => job.start()).catch(() => job.fail?.()).finally(() => {
      running.delete(job); runningTasks.delete(job.task); pumpQueue();
    });
  }
}
// Auto TODO shares this queue's limit and Cursor exclusivity. Its jobs use their own task key, so
// an Auto Context cancel (which drops queued jobs by task) never discards one without settling it.
function enqueueSummaryJob(job) {
  job.ordinal = ++queueOrdinal;
  job.cancelled = false;
  queue.push(job);
  pumpQueue();
}
function runQueuedTest({ tool, model, digest, runBackend = runSummary, onCall = () => {} }) {
  return new Promise(resolve => {
    const job = {
      task: {}, tool, ordinal: ++queueOrdinal, cancelled: false, priority: () => 2,
      start: async () => {
        let recorded = false;
        const recordOnce = record => {
          if (recorded) return;
          recorded = true;
          try { onCall(record, { trigger: 'test', mode: 'finished',
            digest_chars: digest.length, output_chars: record?.output_chars ?? null,
            started_at: record?.started_at, finished_at: record?.finished_at }); }
          catch { /* optional recorder */ }
        };
        let result;
        try { result = await runBackend({ tool, model, digest, mode: 'finished', onCall: recordOnce }); }
        catch { result = { ok: false, status: 'error', error: 'The selected tool could not complete the test.' }; }
        if (!recorded) recordOnce(result?.record || { tool, model, status: result?.ok ? 'success' : 'error',
          duration_ms: 0, usage: result?.usage || null, cost_usd: null });
        resolve(result || { ok: false, status: 'error', error: 'The selected tool could not complete the test.' });
      },
      fail: () => resolve({ ok: false, status: 'error', error: 'The selected tool could not complete the test.' }),
    };
    queue.push(job);
    pumpQueue();
  });
}
function noFeedReason(task) {
  const wt = liveFeedWatchBinding(task) || task?.completed_watch_tracking;
  if (wt?.kind === 'browser_chat') return wt.stream_optin === true
    ? 'No reply text is available for this turn.'
    : 'Turn on reply streaming in the extension to get summaries.';
  return NO_FEED_REASON;
}

function bindingKey(wt) {
  if (!wt) return '';
  return JSON.stringify([
    wt.kind, wt.provider, wt.source, wt.host || wt.remote_host, wt.session_id,
    wt.conversation_id, wt.thread_id, wt.transcript_path, wt.run_id, wt.pid,
    wt.linked_at,
  ]);
}
// Whether a watch still has the binding a generation request was made for (Auto TODO's first and manual requests). The
// same key, or that key with only its transcript path filled in after the link: the stock Cursor picker links a fresh
// cursor-agent run before its transcript exists (empty path) and the tracker sets the SAME conversation's path seconds
// later (cursor-agent 2026.10.22, run h27-combo4). That requires a stable identity (session, conversation, thread or run
// id) equal on both sides; any other difference, a replaced non-empty path or a relink's linked_at is a changed watch.
const BINDING_PATH = 7, BINDING_IDS = [4, 5, 6, 8];
function sameWatchBinding(bound, current) {
  if (!bound || !current) return false;
  if (bound === current) return true;
  let a, b;
  try { a = JSON.parse(bound); b = JSON.parse(current); } catch { return false; }
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length <= BINDING_PATH) return false;
  if (a[BINDING_PATH] || !b[BINDING_PATH]) return false;
  if (!BINDING_IDS.some(i => typeof a[i] === 'string' && a[i])) return false;
  return a.every((v, i) => i === BINDING_PATH || JSON.stringify(v) === JSON.stringify(b[i]));
}
function bindingHash(key) {
  return key ? createHash('sha256').update(key).digest('hex') : '';
}

// The optional callback supplies authoritative settings/source epochs (including
// desktop cloud). Browser body consent is fail-closed even without that seam.
function generationSourceConsent(task, watch, ring, getSourceConsent, requireModelConsent = false) {
  const cloud = watch?.kind === 'ide_agent' && watch.execution_mode === 'cloud';
  const browserScope = { kind: watch?.kind, surface: watch?.surface, url: watch?.url,
    provider: watch?.provider, conversation_id: watch?.conversation_id, tab_id: watch?.tab_id };
  const clearBrowserScope = scope => {
    ring?.clearBrowserStreamContent?.(task?.id, scope);
    if (isBrowserDesign(scope)) ring?.clearDesignSourceContent?.(task?.id, scope);
    if (isBrowserCode(scope)) ring?.clearCodeSourceContent?.(task?.id, scope);
  };
  const clearBody = () => {
    if (watch?.kind === 'browser_chat') clearBrowserScope(browserScope);
    if (cloud) {
      const sid = watch.conversation_id || watch.session_id;
      ring?.clearGeneratedSourceContent?.(task?.id, { session_id: sid,
        binding: `${sid}:${watch.linked_at || ''}:${watch.host || watch.remote_host || 'local'}` });
    }
  };
  try {
    if (watch?.kind === 'browser_chat' && watch.stream_optin !== true) { clearBody(); return null; }
    if ((watch?.kind === 'browser_chat' || cloud) && requireModelConsent && typeof getSourceConsent !== 'function') { clearBody(); return null; }
    const state = typeof getSourceConsent === 'function' ? getSourceConsent(task, watch) : { allowed: true };
    if (!state || state.allowed !== true) { clearBody(); return null; }
    const epoch = state.epoch;
    if (epoch != null && !['string', 'number'].includes(typeof epoch)) { clearBody(); return null; }
    if (typeof epoch === 'number' && !Number.isFinite(epoch)) { clearBody(); return null; }
    if (typeof getSourceConsent === 'function' && (!['string', 'number'].includes(typeof epoch)
      || epoch === '' || typeof state.source_key !== 'string' || !state.source_key || state.source_key.length > 1024)) { clearBody(); return null; }
    const entry = ring?.ensure?.(task?.id);
    const authorityKey = JSON.stringify([state.source_key || '', epoch ?? '']);
    if (watch?.kind === 'browser_chat' && entry) {
      const previous = entry.generation_source_consent;
      if (previous && previous.key !== authorityKey) clearBrowserScope(
        { ...previous.scope, ...(previous.sourceKey === state.source_key ? { except_epoch: epoch } : {}) });
      entry.generation_source_consent = { key: authorityKey, sourceKey: state.source_key,
        scope: browserScope };
    }
    if (cloud && entry) {
      if (entry.generation_cloud_source_consent && entry.generation_cloud_source_consent !== authorityKey) clearBody();
      entry.generation_cloud_source_consent = authorityKey;
    }
    // Native Code's authority epoch already retires on opt-out or replacement.
    // Its disclosure cursor also advances while an unavailable body is hidden;
    // that reset must not turn the same recovered native reply into a new grant.
    const nativeCode = cloud && watch.source_kind === 'claude-code-cloud-native-cache';
    return JSON.stringify([state.source_key || '', epoch ?? '', watch?.stream_optin,
      watch?.native_turn_id || '', watch?.source_epoch || '', watch?.consent_epoch ?? '',
      watch?.tab_id ?? '', watch?.organization_id || '', watch?.execution_mode || '',
      nativeCode ? 0 : ring?.ensure?.(task?.id)?.browser_content_epoch || 0]);
  } catch { clearBody(); return null; }
}

function generatedConsentHash(consent) {
  try { const parts=JSON.parse(consent);return Array.isArray(parts) && parts[0] && parts[1] !== ''
    ? createHash('sha256').update(JSON.stringify(parts.slice(0,2))).digest('hex') : ''; }
  catch { return ''; }
}
function previousGeneratedSummary(task,watch,consent) {
  const privateBody=watch?.kind === 'browser_chat' || watch?.kind === 'ide_agent' && watch.execution_mode === 'cloud';
  if (privateBody && (!generatedConsentHash(consent) || task.auto_context?.source_consent_hash !== generatedConsentHash(consent))) return '';
  return task.auto_context?.text || '';
}

function createAutoContext({ getTask, projectForTask, buildTaskFeed, ring, save,
  isEnabled = () => false, setTimer = setTimeout, clearTimer = clearTimeout,
  now = Date.now, getBackend = () => null, runBackend = runSummary,
  onCall = () => {}, onSkip = () => {}, getSourceConsent } = {}) {
  const timers = new Map();
  const pending = new Map();
  const viewed = new Set();
  const acknowledgedFinishes = new Map();
  const persisted = () => { if (typeof save === 'function') save(); };
  const skip = (reason) => { try { onSkip(reason); } catch { /* optional recorder */ } };
  const callMetadata = (request, digest) => {
    const task = request.task;
    const project = typeof projectForTask === 'function' ? projectForTask(task) : null;
    return { project_id: project?.id, task_id: task?.id,
      task_label: String(task?.manual_title || task?.text || task?.title || '').slice(0, 100),
      task_platform: task?.provider_kind || task?.surface_kind || '',
      trigger: request.regenerate ? 'regenerate' : request.atSend ? 'sent' : digest.mode === 'blocked' ? 'blocked' : 'finished',
      mode: digest.mode, digest_chars: digest.text.length };
  };
  const enabled = (task) => !!isEnabled() && task?.auto_context_off !== true;
  const consentFor = task => generationSourceConsent(task,
    liveFeedWatchBinding(task) || task?.completed_watch_tracking, ring, getSourceConsent, !!getBackend()?.tool);
  const currentTask = (task) => typeof getTask === 'function' ? getTask(task) === task : true;
  const feedFor = (task, marker = null) => {
    if (!task || !buildTaskFeed) return null;
    // Observe settings/source epochs before an adapter can admit a fresh body.
    // Clearing afterward would also erase that newly authorized epoch.
    consentFor(task);
    // Only a finish marker backed by this coordinator's identity check may restore the feed after
    // acknowledgment. A completed binding alone can also belong to a newer generation.
    const view = marker && !task.watch_finished ? { ...task, watch_finished: marker } : task;
    try { return buildTaskFeed(view, {}, now(), true); } catch { return null; }
  };
  const digestFor = (task, feed, marker = null) => buildAutoContextDigest({
    task: marker && !task.watch_finished ? { ...task, watch_finished: marker } : task,
    project: typeof projectForTask === 'function' ? projectForTask(task) : null,
    feed,
    promptEvidence: ring?.promptForAutoContext
      ? ring.promptForAutoContext(task.id, feed?.turn_id) : undefined,
    fullPrompt: ring?.latestFullPrompt(task.id) || '',
    previous: previousGeneratedSummary(task,liveFeedWatchBinding(task) || task?.completed_watch_tracking,consentFor(task)),
    nowMs: now(),
  });
  const retainedMetadata = digest => digest.mode === 'retained' ? {
    source_scope: 'retained_history_only', current_activity: 'unknown',
    source_native_turn_id: digest.nativeTurnId || '', source_observed_at: digest.sourceObservedAt || '',
  } : {};
  const identity = (task, marker) => {
    const wt = liveFeedWatchBinding(task) || task.completed_watch_tracking;
    return { task, binding: bindingKey(wt), finishedAt: marker?.at || '',
      browserNativeTurnId: wt?.kind === 'browser_chat'
        ? String(wt.native_turn_id || '').toLowerCase() : '' };
  };
  const promptBeforeFinish = (request, absMs) => {
    const finishedMs = Date.parse(request.finishedAt);
    return Number.isFinite(finishedMs) && Number.isFinite(absMs) && absMs > 0 && absMs <= finishedMs;
  };
  const browserPromptRelation = (request, observation) => {
    if (observation?.prompt_time_basis !== 'ingestion' || !observation.browser_turn_id
      || !request.browserNativeTurnId) return '';
    return String(observation.browser_turn_id).toLowerCase() === request.browserNativeTurnId
      ? 'same' : 'other';
  };
  const hydratedFinishTurn = (request, feed, digest) => {
    if (!request.finishedAt || digest.turnId <= request.initialTurn) return false;
    const snap = ring?.snapshot(request.task.id, null);
    if (!snap || snap.turn_id !== digest.turnId) return false;
    const prompt = (feed?.events || []).find((event) => !event.agent_id && event.kind === 'prompt');
    const nativeBrowserTurn = browserPromptRelation(request, prompt) === 'same';
    // A browser body can be ingested after finish; its ring t0 is ingestion time. Exact native
    // turn identity replaces the native-clock comparison only for that body. Other sources still
    // require a prompt actually dated before finish and after the prior turn.
    if (!nativeBrowserTurn && !promptBeforeFinish(request, snap.t0_abs_ms)) return false;
    if (!nativeBrowserTurn && request.initialStart > 0 && snap.t0_abs_ms <= request.initialStart) return false;
    // The async Antigravity tail can add the prompt after a hook stop was put in the old ring
    // turn. The finish marker supplies completion; the current turn must supply its own prompt.
    return !!prompt;
  };
  const browserFinishHasCurrentFeed = (request, feed, digest) => {
    const wt = liveFeedWatchBinding(request.task) || request.task.completed_watch_tracking;
    if (wt?.kind !== 'browser_chat') return true;
    if (wt.stream_optin !== true) return false;
    const prompt = (feed?.events || []).find((event) => !event.agent_id && event.kind === 'prompt');
    // When the native turn token and streamed body both carry identity, they must describe the
    // same turn. A retained body from a previous turn is not evidence for this finish.
    if (wt.native_turn_id && prompt?.browser_turn_id
      && String(wt.native_turn_id).toLowerCase() !== String(prompt.browser_turn_id).toLowerCase()) return false;
    const previous = request.task.auto_context;
    // A watch that states its native turn token can tell a later finish of the summarized native
    // turn itself from a borrowed one: a question or permission card's summary is followed by that
    // same turn's own finish once the card is answered (the Code browser route keeps the answered
    // turn in one ring turn). New content of that native turn is its own evidence.
    if (request.browserNativeTurnId && previous?.source_hash !== digest.contentKey
      && String(previous?.source_native_turn_id || '').toLowerCase() === request.browserNativeTurnId) return true;
    // Some browser surfaces expose no native turn token. A second distinct finish on the same
    // binding cannot borrow a turn that was already summarized, even if the adapter still serves
    // its retained final body. Regenerate and acknowledgment have their own same-turn paths.
    return !(previous?.finished_at_key && previous.finished_at_key !== request.finishedAt
      && previous.source_binding_hash === bindingHash(request.binding)
      && Number.isInteger(previous.turn_id) && digest.turnId <= previous.turn_id);
  };
  const retainedFinish = (task) => {
    if (task.watch_finished || task.watch_tracking || task.cursor_tracking || task.paused_watch_tracking
      || !task.completed_watch_tracking || task.completed_watch_tracking.clear_cancelled) return null;
    const binding = bindingKey(task.completed_watch_tracking);
    const recent = acknowledgedFinishes.get(task);
    const summary = task.auto_context;
    const evidence = recent?.binding === binding ? recent
      : summary?.finished_binding_hash === bindingHash(binding)
        && ['finished', 'blocked', 'terminal'].includes(summary.mode)
        && summary.finished_at_key && summary.turn_id > 0
        ? { marker: { at: summary.finished_at_key, needs_input: summary.mode === 'blocked' },
          binding, turnId: summary.turn_id } : null;
    if (!evidence?.marker?.at || !evidence.turnId) return null;
    const feed = feedFor(task, evidence.marker);
    return feed?.turn_id === evidence.turnId ? evidence : null;
  };
  const identityCurrent = (request) => {
    const task = request.task;
    if (!currentTask(task) || !enabled(task)) return false;
    const watch = liveFeedWatchBinding(task) || task.completed_watch_tracking;
    const actual = bindingKey(watch);
    if (!actual || actual !== request.binding) return false;
    if (request.browserNativeTurnId && String(watch?.native_turn_id || '').toLowerCase() !== request.browserNativeTurnId) return false;
    const marker = task.watch_finished;
    // The finished marker may disappear only through acknowledgment. A re-arm is always observed
    // and clears the request; its active watch or changed linked_at also defeats this check.
    if (request.finishedAt && marker && marker.at !== request.finishedAt) return false;
    if (request.finishedAt && (task.watch_tracking || task.cursor_tracking)) return false;
    if (request.finishedAt && !marker && (!request.acknowledged || task.watch_tracking || task.paused_watch_tracking)) return false;
    return true;
  };
  const stillCurrent = request => identityCurrent(request) && !!request.sourceConsent
    && consentFor(request.task) === request.sourceConsent;
  const clearPending = (task) => {
    if (task.auto_context?.pending) {
      const { pending: ignored, ...rest } = task.auto_context;
      void ignored;
      task.auto_context = rest;
      persisted();
    }
  };
  const cancel = (task, stale = false, reason = 'queue-replaced') => {
    if (timers.has(task) || queue.some(job => job.task === task && !job.cancelled)) skip(reason);
    if (timers.has(task)) clearTimer(timers.get(task));
    timers.delete(task);
    pending.delete(task);
    for (const job of queue) if (job.task === task) job.cancelled = true;
    for (let i = queue.length - 1; i >= 0; i--) if (queue[i].cancelled) queue.splice(i, 1);
    clearPending(task);
    if (stale && task?.auto_context?.text && !task.auto_context.out_of_date) {
      task.auto_context.out_of_date = true;
      persisted();
    }
  };
  const setPending = (task, status) => {
    task.auto_context = { ...(task.auto_context || {}), pending: status };
    persisted();
  };
  const setUnavailable = (task, reason, request, digest) => {
    task.auto_context = { ...(task.auto_context || {}), unavailable_reason: reason,
      unavailable_turn_id: digest.turnId,
      unavailable_finished_at_key: request.finishedAt,
      unavailable_binding_hash: bindingHash(request.binding),
      unavailable_native_turn_id: request.browserNativeTurnId };
    persisted();
  };
  const reconcileAvailability = (task) => {
    const summary = task?.auto_context;
    const selected = liveFeedWatchBinding(task) || task?.completed_watch_tracking;
    if (summary?.unavailable_reason && currentTask(task) && enabled(task)
      && require('./claude_hub_tracker').isClaudeHubTracking(selected)) {
      const feed = feedFor(task), consent = consentFor(task);
      if (!consent || !digestFor(task, feed).hasText) return false;
      for (const key of ['unavailable_reason', 'unavailable_turn_id', 'unavailable_finished_at_key',
        'unavailable_binding_hash', 'unavailable_native_turn_id']) delete summary[key];
      persisted();
      return true;
    }
    if (!summary?.unavailable_reason || !currentTask(task) || !enabled(task)
      || !task.watch_finished || task.watch_tracking || task.cursor_tracking
      || task.paused_watch_tracking || task.completed_watch_tracking?.clear_cancelled) return false;
    const wt = liveFeedWatchBinding(task);
    const nativeTurnId = String(wt?.native_turn_id || '').toLowerCase();
    if (wt?.kind !== 'browser_chat' || wt.stream_optin !== true || !nativeTurnId
      || summary.unavailable_finished_at_key !== task.watch_finished.at
      || summary.unavailable_binding_hash !== bindingHash(bindingKey(wt))
      || summary.unavailable_native_turn_id !== nativeTurnId) return false;
    // The body may arrive after the 5 s timer has already recorded a no-feed reason. Read the
    // complete current service turn: retained earlier bodies and a prompt alone are insufficient.
    const feed = feedFor(task);
    if (!feed || feed.turn_id < (summary.unavailable_turn_id || 0)) return false;
    const matchesTurn = (event) => !event.agent_id
      && String(event.browser_turn_id || '').toLowerCase() === nativeTurnId;
    if (!feed.events?.some((event) => event.kind === 'prompt' && matchesTurn(event))
      || !feed.events.some((event) => (event.kind === 'note' || event.kind === 'stop')
        && String(event.text || '').trim() && matchesTurn(event))) return false;
    delete summary.unavailable_reason;
    delete summary.unavailable_turn_id;
    delete summary.unavailable_finished_at_key;
    delete summary.unavailable_binding_hash;
    delete summary.unavailable_native_turn_id;
    persisted();
    return true;
  };
  const generate = (request, { force = false } = {}) => {
    const task = request.task;
    if (pending.get(task) !== request) return { skipped: 'superseded' };
    if (!identityCurrent(request)) {
      cancel(task, true);
      skip('stale');
      return { skipped: 'stale' };
    }
    const currentConsent = consentFor(task);
    if (!currentConsent) {
      // Availability is metadata for this exact task/finish, not permission to
      // read a digest or generate. The denial already retracts cached bodies.
      cancel(task, true);
      setUnavailable(task, noFeedReason(task), request,
        { turnId: ring?.ensure?.(task.id)?.turn_id || request.initialTurn || 0 });
      skip('no-feed');
      return { skipped: 'no-feed' };
    }
    if (!request.sourceConsent || currentConsent !== request.sourceConsent) {
      cancel(task, true);
      skip('stale');
      return { skipped: 'stale' };
    }
    const feed = feedFor(task, request.marker);
    if (pending.get(task) !== request) return { skipped: 'superseded' };
    let digest = digestFor(task, feed, request.marker);
    if ((request.automatic || request.initialTurn > 0)
      && digest.turnId !== request.initialTurn
      && (!request.automatic || !hydratedFinishTurn(request, feed, digest))) {
      cancel(task, true);
      skip('turn-changed');
      return { skipped: 'turn-changed' };
    }
    if (request.automatic && !browserFinishHasCurrentFeed(request, feed, digest)) {
      cancel(task, true);
      setUnavailable(task, noFeedReason(task), request, digest);
      skip('no-feed');
      return { skipped: 'no-feed' };
    }
    if (!digest.hasText) {
      cancel(task);
      setUnavailable(task, noFeedReason(task), request, digest);
      skip('no-feed');
      return { skipped: 'no-feed' };
    }
    const prior = task.auto_context;
    const currentWatch = liveFeedWatchBinding(task) || task.completed_watch_tracking;
    const privateSource = currentWatch?.kind === 'browser_chat'
      || currentWatch?.kind === 'ide_agent' && currentWatch.execution_mode === 'cloud';
    if (!force && prior?.source_hash === digest.contentKey
      && prior.source_binding_hash === bindingHash(request.binding)
      && prior.turn_id === digest.turnId && prior.source_seq === digest.sourceSeq
      && (!privateSource || prior.source_consent_hash === generatedConsentHash(request.sourceConsent))
      && !prior.unavailable_reason) {
      cancel(task);
      // A second finish for this same source needs no summary work, but its marker is now the
      // one acknowledgment and a later restart must prove against.
      const finishHash = request.finishedAt ? bindingHash(request.binding) : '';
      if (task.auto_context.finished_at_key !== request.finishedAt
        || task.auto_context.finished_binding_hash !== finishHash || task.auto_context.out_of_date) {
        task.auto_context.finished_at_key = request.finishedAt;
        task.auto_context.finished_binding_hash = finishHash;
        task.auto_context.out_of_date = false;
        persisted();
      }
      skip('unchanged');
      return { skipped: 'unchanged' };
    }
    const backend = getBackend();
    if (backend?.tool && backend?.model) {
      const backendCurrent = () => getBackend()?.tool === backend.tool && getBackend()?.model === backend.model;
      request.digest = digest;
      let snapshot = callMetadata(request, digest);
      const metadataFor = record => ({ ...snapshot, output_chars: record?.output_chars ?? null,
        started_at: record?.started_at, finished_at: record?.finished_at });
      const job = {
        task, request, tool: backend.tool, ordinal: ++queueOrdinal, cancelled: false,
        callRecorded: false,
        priority: () => request.regenerate ? 2 : viewed.has(task) ? 1 : 0,
        fail: () => {
          if (pending.get(task) === request) {
            const { pending: ignored, ...prior } = task.auto_context || {};
            void ignored;
            task.auto_context = { ...prior, last_error: 'The summary failed. Try Regenerate.' };
            pending.delete(task);
            persisted();
          }
          if (!job.callRecorded) {
            job.callRecorded = true;
            try { onCall({ tool: backend.tool, model: backend.model, status: 'error',
              duration_ms: 0, usage: null, cost_usd: null }, metadataFor(null)); }
            catch { /* recorder is optional */ }
          }
        },
        start: async () => {
          if (pending.get(task) !== request || !stillCurrent(request) || !backendCurrent()) {
            if (digest.mode === 'retained' && pending.get(task) === request) cancel(task, true);
            skip('stale'); return;
          }
          // A working agent's feed advances every few seconds, so an in-flight summary is a snapshot
          // of its turn: it stays valid while that turn is still working. Finished and blocked
          // summaries describe a settled feed and must match it exactly.
          const sameSource = (latest) => latest.turnId === digest.turnId && (digest.mode === 'working'
            ? latest.mode === 'working'
            : latest.sourceSeq === digest.sourceSeq && latest.contentKey === digest.contentKey);
          const before = digestFor(task, feedFor(task, request.marker), request.marker);
          if (!sameSource(before)) { cancel(task, true); skip('turn-changed'); return; }
          if (digest.mode === 'working') {
            digest = before;
            request.digest = digest;
            snapshot = callMetadata(request, digest);
          }
          setPending(task, 'running');
          const isSuperseded = () => {
            if (pending.get(task) !== request || !stillCurrent(request) || !backendCurrent()) return true;
            return !sameSource(digestFor(task, feedFor(task, request.marker), request.marker));
          };
          let result;
          let recorded = false;
          const recordOnce = (record) => {
            if (recorded) return;
            recorded = true;
            job.callRecorded = true;
            try { onCall(record, metadataFor(record)); }
            catch { /* recorder is optional */ }
          };
          try {
            result = await runBackend({ ...backend, digest: digest.text, mode: digest.mode,
              terminalRunning: digest.mode === 'terminal' && !digest.finished,
              isSuperseded, onCall: recordOnce });
          } catch {
            result = { ok: false, error: 'The summary failed. Check the selected tool and try Regenerate.' };
            recordOnce({ tool: backend.tool, model: backend.model, status: 'error',
              duration_ms: 0, usage: null, cost_usd: null });
          }
          if (!recorded) recordOnce(result?.record || { tool: backend.tool, model: backend.model,
            status: result?.ok ? 'success' : 'error', duration_ms: 0,
            usage: result?.usage || null, cost_usd: null });
          if (isSuperseded()) {
            if (pending.get(task) === request) cancel(task, true);
            return;
          }
          const prior = task.auto_context || {};
          if (!result?.ok) {
            const fallback = prior.text ? '' : fallbackSummary(digest, '');
            const { pending: ignored, ...previous } = prior;
            void ignored;
            task.auto_context = { ...previous, ...(fallback ? {
              text: fallback, kind: 'fallback', mode: digest.mode,
              ...retainedMetadata(digest),
              generated_at: new Date(now()).toISOString(), source_seq: digest.sourceSeq,
              turn_id: digest.turnId, source_hash: digest.contentKey,
              source_binding_hash: bindingHash(request.binding),
              source_consent_hash: generatedConsentHash(request.sourceConsent),
              finished_at_key: request.finishedAt,
              finished_binding_hash: request.finishedAt ? bindingHash(request.binding) : '',
            } : {}), last_error: result?.error || 'The summary failed.',
              out_of_date: !!prior.text && prior.out_of_date === true };
          } else {
            task.auto_context = {
              text: result.text, kind: 'ai', mode: digest.mode,
              ...retainedMetadata(digest),
              generated_at: new Date(now()).toISOString(), source_seq: digest.sourceSeq,
              turn_id: digest.turnId, source_hash: digest.contentKey,
              source_binding_hash: bindingHash(request.binding),
              source_consent_hash: generatedConsentHash(request.sourceConsent),
              source_native_turn_id: digest.nativeTurnId || request.browserNativeTurnId,
              tool: backend.tool, model: result.model || backend.model, last_error: '',
              finished_at_key: request.finishedAt,
              finished_binding_hash: request.finishedAt ? bindingHash(request.binding) : '',
              out_of_date: false,
            };
          }
          pending.delete(task);
          persisted();
        },
      };
      queue.push(job);
      setPending(task, 'queued');
      pumpQueue();
      return { queued: true };
    }
    setPending(task, 'running');
    // Explicit phase-1 dev fallback remains synchronous for existing disposable tests.
    const summary = fallbackSummary(digest, previousGeneratedSummary(task,liveFeedWatchBinding(task) || task?.completed_watch_tracking,consentFor(task)));
    if (!stillCurrent(request) || pending.get(task) !== request) {
      cancel(task, true);
      skip('stale');
      return { skipped: 'stale' };
    }
    const latest = digestFor(task, feedFor(task, request.marker), request.marker);
    if (latest.turnId !== digest.turnId || latest.sourceSeq !== digest.sourceSeq || latest.contentKey !== digest.contentKey) {
      cancel(task, true);
      skip('turn-changed');
      return { skipped: 'source-changed' };
    }
    if (!summary.trim()) {
      cancel(task, true);
      setUnavailable(task, 'No captured prompt, final reply, or open question is available for the fallback.',
        request, digest);
      task.auto_context.out_of_date = !!task.auto_context.text;
      persisted();
      skip('no-feed');
      return { skipped: 'no-feed' };
    }
    task.auto_context = {
      text: summary,
      kind: 'fallback',
      mode: digest.mode,
      ...retainedMetadata(digest),
      generated_at: new Date(now()).toISOString(),
      source_seq: digest.sourceSeq,
      turn_id: digest.turnId,
      source_hash: digest.contentKey,
      source_binding_hash: bindingHash(request.binding),
      source_consent_hash: generatedConsentHash(request.sourceConsent),
      source_native_turn_id: digest.nativeTurnId || request.browserNativeTurnId,
      tool: '', model: '', last_error: '',
      finished_at_key: request.finishedAt,
      finished_binding_hash: request.finishedAt ? bindingHash(request.binding) : '',
      out_of_date: false,
    };
    pending.delete(task);
    persisted();
    return { ok: true, summary: task.auto_context };
  };
  const finished = (task) => {
    if (require('./claude_hub_tracker').isClaudeHubTracking(liveFeedWatchBinding(task) || task?.completed_watch_tracking)) {
      return { skipped: 'retained-current-activity-unavailable' };
    }
    if (!task?.watch_finished) return { skipped: 'off' };
    if (!enabled(task)) { skip('off'); return { skipped: 'off' }; }
    acknowledgedFinishes.delete(task);
    cancel(task);
    const marker = task.watch_finished;
    const request = { ...identity(task, marker), marker, automatic: true };
    if (!request.binding) { skip('no-feed'); return { skipped: 'unlinked' }; }
    // Pump once now. Transcript tails can finish asynchronously before the second read in 5 s.
    const first = feedFor(task, marker);
    request.initialTurn = first?.turn_id || 0;
    request.initialStart = ring?.snapshot(task.id, null)?.t0_abs_ms || 0;
    request.sourceConsent = consentFor(task);
    pending.set(task, request);
    setPending(task, 'queued');
    const timer = setTimer(() => {
      timers.delete(task);
      generate(request);
    }, DEBOUNCE_MS);
    timers.set(task, timer);
    return { queued: true };
  };
  // A sent prompt gets a working card at once: Goal, what you asked, and what the agent will do.
  // Called on both the prompt and the re-arm, since either can arrive first; it runs once both
  // hold. Once per sent prompt: a card for this turn, or one made after it started, already covers it.
  const atSend = (task) => {
    // The no-model fallback would only echo the prompt; send-time cards need a summary tool.
    if (!getBackend()?.tool || !enabled(task) || !currentTask(task) || task.watch_finished
      || !(task.watch_tracking || task.cursor_tracking)) return;
    // Browser and cloud bodies sit behind a consent epoch that a read here would advance and clear;
    // they keep the finish-only summary.
    const watch = liveFeedWatchBinding(task);
    // A Claude hub watch has retained history only, no current activity to describe.
    if (watch?.kind === 'browser_chat' || watch?.kind === 'ide_agent' && watch.execution_mode === 'cloud'
      || require('./claude_hub_tracker').isClaudeHubTracking(watch)) return;
    const request = { ...identity(task, null), marker: null, atSend: true };
    if (!request.binding) return;
    const feed = feedFor(task);
    const turnId = feed?.turn_id || 0;
    if (!turnId || !feed.events?.some((event) => event.kind === 'prompt' && !event.agent_id
      && (!event.prompt_origin || event.prompt_origin === 'human'))) return;
    if (pending.get(task)?.atSend && pending.get(task).initialTurn === turnId) return;
    const summary = task.auto_context;
    const sentAt = ring?.snapshot(task.id, null)?.t0_abs_ms || 0;
    if (summary?.text && summary.source_binding_hash === bindingHash(request.binding)
      && (summary.turn_id === turnId || (sentAt > 0 && Date.parse(summary.generated_at) >= sentAt))) return;
    request.sourceConsent = consentFor(task);
    if (!request.sourceConsent) return;
    cancel(task);
    request.initialTurn = turnId;
    pending.set(task, request);
    generate(request);
  };
  const regenerate = (task) => {
    if (!enabled(task)) { skip('off'); return { error: 'Auto context is off for this task or globally.' }; }
    const retained = retainedFinish(task);
    cancel(task);
    const marker = task.watch_finished || retained?.marker || null;
    const request = { ...identity(task, marker), marker, initialTurn: retained?.turnId || 0,
      acknowledged: !!retained, regenerate: true };
    if (!request.binding) { skip('no-feed'); return { error: 'Link a live feed to this task first.' }; }
    feedFor(task, marker);
    request.sourceConsent = consentFor(task);
    pending.set(task, request);
    setPending(task, 'queued');
    return generate(request, { force: true });
  };
  return {
    onPrimaryPrompt(task, observation) {
      const request = pending.get(task);
      // The same prompt can be observed twice (live, then native history); keep its queued card.
      if (request?.atSend && request.initialTurn === observation?.turn_id) return;
      observePrompt(task, observation, request);
      atSend(task);
    },
    onWatchEvent(event, task) {
      if (event === 'finished') return finished(task);
      if (event === 'rearmed' || event === 'cancelled') {
        acknowledgedFinishes.delete(task);
        if (task?.auto_context?.finished_binding_hash) {
          task.auto_context.finished_binding_hash = '';
          persisted();
        }
      }
      if (event === 'rearmed') { cancel(task, true, 'queue-cancelled'); atSend(task); }
      else if (event === 'cancelled') cancel(task, false, 'queue-cancelled');
      return { skipped: event };
    },
    finished, regenerate, cancel, reconcileAvailability,
    setViewed(task, value) { if (value) viewed.add(task); else viewed.delete(task); pumpQueue(); },
    onAcknowledge(task) {
      const request = pending.get(task);
      if (request && request.task === task && request.finishedAt === task.watch_finished?.at) request.acknowledged = true;
      if (!task?.watch_finished || !task.completed_watch_tracking?.kind) return;
      const binding = bindingKey(task.completed_watch_tracking);
      const turnId = feedFor(task, task.watch_finished)?.turn_id || 0;
      if (binding && turnId > 0) acknowledgedFinishes.set(task, {
        marker: { ...task.watch_finished }, binding, turnId,
      });
    },
    onTaskOff(task) { acknowledgedFinishes.delete(task); cancel(task, false, 'off'); },
    pendingCount: () => pending.size,
  };
  function observePrompt(task, observation, request) {
    const summary = task?.auto_context;
    const relation = request?.finishedAt ? browserPromptRelation(request, observation) : '';
    if (request?.finishedAt && relation === 'other') {
      // The adapter can replay an older retained body before the current one arrives. It is
      // neither this finish's prompt nor evidence that the human sent a new message.
      const wt = liveFeedWatchBinding(task) || task?.completed_watch_tracking;
      if (String(wt?.native_turn_id || '').toLowerCase() === request.browserNativeTurnId) return;
    }
    if (request?.finishedAt && relation !== 'same'
      && !promptBeforeFinish(request, observation?.abs_ms)) {
      cancel(task, true);
      return;
    }
    const wt = liveFeedWatchBinding(task) || task?.completed_watch_tracking;
    if (observation?.prompt_time_basis === 'ingestion' && observation.browser_turn_id
      && wt?.kind === 'browser_chat' && wt.native_turn_id
      && String(observation.browser_turn_id).toLowerCase() !== String(wt.native_turn_id).toLowerCase()) return;
    if (observation?.prompt_time_basis === 'ingestion' && summary?.source_native_turn_id
      && summary.source_binding_hash === bindingHash(bindingKey(wt))
      && String(observation.browser_turn_id || '').toLowerCase() === summary.source_native_turn_id) return;
    // A no-feed reason can outlive its turn. Only a newer human parent prompt that the
    // current service feed can serve restores the Regenerate control.
    if (summary?.unavailable_reason && currentTask(task) && enabled(task)
      && !task.watch_finished && (task.watch_tracking || task.cursor_tracking || task.paused_watch_tracking)
      && Number.isInteger(observation?.turn_id)
      && observation.turn_id > (summary.unavailable_turn_id ?? summary.turn_id ?? 0)
      && (!summary.unavailable_finished_at_key
        || (Number.isFinite(observation.abs_ms)
          && observation.abs_ms > Date.parse(summary.unavailable_finished_at_key)))) {
      const feed = feedFor(task);
      const currentPrompt = feed?.events?.find((event) => event.kind === 'prompt' && !event.agent_id
        && (!event.prompt_origin || event.prompt_origin === 'human'));
      if (feed?.turn_id === observation.turn_id && currentPrompt
        && ring?.promptForAutoContext?.(task.id, observation.turn_id)?.trim()) {
        delete summary.unavailable_reason;
        delete summary.unavailable_turn_id;
        delete summary.unavailable_finished_at_key;
        delete summary.unavailable_binding_hash;
        delete summary.unavailable_native_turn_id;
        persisted();
      }
    }
    const generatedAt = Date.parse(summary?.generated_at || '');
    const newerTurn = Number.isInteger(observation?.turn_id) && Number.isInteger(summary?.turn_id)
      && observation.turn_id > summary.turn_id;
    const laterPrompt = Number.isFinite(generatedAt) && Number.isFinite(observation?.abs_ms)
      && observation.abs_ms > generatedAt;
    const currentBinding = bindingHash(bindingKey(liveFeedWatchBinding(task) || task?.completed_watch_tracking));
    const changedBinding = !!summary?.source_binding_hash && !!currentBinding
      && summary.source_binding_hash !== currentBinding;
    if (!summary?.text || !(newerTurn || laterPrompt || changedBinding)) return;
    if (pending.has(task) && !request?.finishedAt) cancel(task, true);
    else if (!summary.out_of_date) {
      summary.out_of_date = true;
      persisted();
    }
  }
}
module.exports = { createAutoContext, runQueuedTest, enqueueSummaryJob, bindingKey, bindingHash, sameWatchBinding,
  generationSourceConsent, generatedConsentHash, previousGeneratedSummary, DEBOUNCE_MS, NO_FEED_REASON };
