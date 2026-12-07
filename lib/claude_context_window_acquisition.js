'use strict';

// Trusted enrollment is performed by the source-host process owner, never by receipt contents.
// An enrollment must prove executable/PID/start, plugin admission, session, source epoch and host;
// isCurrentSource must recheck that lease at read time. The opaque receive capability stays in the
// owned plugin and its source-host transport. No disk reader, polling, SSH or provider call here.
const crypto = require('node:crypto');
const { bindingKeyForWatch } = require('./live_feed_archive_store');
const { decodeClaudeFunctionWindow, BINDING_KEYS } = require('./claude_context_window_source');
const SOURCE = 'claude-function-hook-context-observed';
const MAX_RECEIPT_BYTES = 64 * 1024;
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const iso = value => typeof value === 'string' && Number.isFinite(Date.parse(value))
  && new Date(Date.parse(value)).toISOString() === value;
const platform = wt => wt?.kind === 'ide_agent' && wt.provider === 'claude'
  ? (/plugin|vscode/.test(wt.surface || '') ? 'claude-code-plugin'
    : /desktop/.test(wt.surface || '') ? '' : 'claude-code') : '';

function watchMatches(wt, binding) {
  return platform(wt) === binding.platform && wt.session_id === binding.session_id
    && (wt.source === 'ssh' ? String(wt.host || wt.remote_host || '') : '') === binding.remote_host;
}

function createClaudeContextAcquisitionStore({ now = Date.now, maxAgeMs = 120000, maxSources = 200 } = {}) {
  if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0 || !Number.isSafeInteger(maxSources) || maxSources <= 0) {
    throw new TypeError('bounded acquisition timing and capacity required');
  }
  const leases = new Map();
  const tokens = new Map();
  function revoke(key) {
    const old = leases.get(key);
    if (old) tokens.delete(old.token);
    leases.delete(key);
  }
  function current(lease) {
    try { return lease.isCurrentSource(Object.freeze({ ...lease.binding })) === true; } catch { return false; }
  }
  function enroll({ watch, binding, verifyProducer, isCurrentSource, producerCapability, sourceNow = now,
    retainUnavailable = () => false }) {
    if (typeof verifyProducer !== 'function' || typeof isCurrentSource !== 'function' || typeof sourceNow !== 'function'
      || typeof retainUnavailable !== 'function'
      || !binding || !watchMatches(watch, binding) || binding.consent !== true
      || binding.source_available !== true || !Number.isSafeInteger(binding.process_id) || binding.process_id <= 0
      || !hash(binding.native_sha256)
      || !BINDING_KEYS.filter(key => !['query_id', 'query_sha256', 'process_id', 'remote_host'].includes(key))
        .every(key => typeof binding[key] === 'string' && binding[key].trim() === binding[key] && binding[key])) return null;
    const frozen = Object.freeze({ ...binding });
    // This callback is trusted server/process-owner code, not JSON's producer_verified boolean.
    try { if (verifyProducer(frozen, watch) !== true || isCurrentSource(frozen) !== true) return null; } catch { return null; }
    const key = bindingKeyForWatch(watch);
    revoke(key);
    if (producerCapability !== undefined && !hash(producerCapability)) return null;
    const token = producerCapability || crypto.randomBytes(32).toString('hex');
    if (tokens.has(token)) return null;
    const lease = { token, binding: frozen, isCurrentSource, sourceNow, retainUnavailable, query: null, observation: null, sequence: 0 };
    leases.set(key, lease); tokens.set(token, key);
    while (leases.size > maxSources) revoke(leases.keys().next().value);
    return Object.freeze({ capability: token, revoke: () => revoke(key) });
  }
  function receive(capability, raw) {
    const key = tokens.get(capability), lease = key && leases.get(key);
    if (!lease || !current(lease)) { if (key) revoke(key); return false; }
    if (typeof raw !== 'string' || Buffer.byteLength(raw) > MAX_RECEIPT_BYTES) return false;
    let row;
    try { row = JSON.parse(raw); } catch { return false; }
    let observationNow; try { observationNow = lease.sourceNow(lease.binding); } catch { return false; }
    if (!Number.isFinite(observationNow) || !row || row.source_id !== lease.binding.source_id || row.source_epoch !== lease.binding.source_epoch
      || row.remote_host !== lease.binding.remote_host || row.session_id !== lease.binding.session_id
      || !iso(row.observed_at) || Date.parse(row.observed_at) > observationNow
      || observationNow - Date.parse(row.observed_at) > maxAgeMs) return false;
    if (row.sequence !== undefined && (!Number.isSafeInteger(row.sequence) || row.sequence !== lease.sequence + 1)) return false;
    if (row.event_name === 'source.withdraw') {
      revoke(key); return true;
    }
    if (row.event_name === 'turn.start') {
      const query = row.turn_start;
      if (typeof query?.turnId !== 'string' || !query.turnId || !hash(query.text_sha256)) return false;
      if (lease.query && (Date.parse(row.observed_at) < lease.query.at
        || (Date.parse(row.observed_at) === lease.query.at && !Number.isSafeInteger(row.sequence)))) return false;
      lease.query = { id: query.turnId, digest: query.text_sha256, at: Date.parse(row.observed_at) };
      lease.observation = null; // a fresh query cannot show the previous window/used pair
      if (row.sequence !== undefined) lease.sequence = row.sequence;
      return true;
    }
    const loaded = row.event_name === 'session.context';
    if (loaded && (row.sequence !== 1 || lease.sequence !== 0
      || ['event', 'turn_id', 'turn_start', 'response_model'].some(key => Object.hasOwn(row, key)))) return false;
    if (loaded ? (lease.query || lease.observation) : (row.event_name !== 'turn.complete' || !lease.query || row.turn_id !== lease.query.id
      || Date.parse(row.observed_at) < lease.query.at || lease.observation)) return false;
    const binding = loaded ? { ...lease.binding } : { ...lease.binding, query_id: lease.query.id, query_sha256: lease.query.digest };
    const observation = { source_kind: row.source_kind, event_name: row.event_name,
      ...(loaded ? { context_scope: row.context_scope, startup: row.startup } : { event: row.event, turn_id: row.turn_id, turn_start: row.turn_start, response_model: row.response_model }),
      native_before: row.native_before, native_after: row.native_after, context: row.context,
      observed_at: row.observed_at, binding, raw_sha256: sha256(raw) };
    if (!decodeClaudeFunctionWindow(observation, binding, { nowMs: observationNow, maxAgeMs })) return false;
    // Keep only metadata; the collector does not emit prompt, answer, costs, or account figures.
    lease.observation = observation;
    if (row.sequence !== undefined) lease.sequence = row.sequence;
    return true;
  }
  function forWatch(wt, context = {}) {
    const key = bindingKeyForWatch(wt), lease = leases.get(key);
    if (!lease) return null;
    if (!watchMatches(wt, lease.binding)) { revoke(key); return null; }
    if (!current(lease)) {
      // A configured SSH owner may retain an unavailable bounded pair awaiting request-driven
      // verification. It remains unservable; known loss/expiry/relink still revokes it.
      let retain = false; try { retain = lease.retainUnavailable(lease.binding) === true; } catch {}
      if (!retain) revoke(key);
      return null;
    }
    if (!lease.observation) return null;
    let observationNow; try { observationNow = lease.sourceNow(lease.binding); } catch { return null; }
    const binding = lease.observation.event_name === 'session.context' ? { ...lease.binding }
      : { ...lease.binding, query_id: lease.query.id, query_sha256: lease.query.digest };
    const timing = { nowMs: observationNow, maxAgeMs };
    const output = decodeClaudeFunctionWindow(lease.observation, binding, timing);
    if (!output || leases.get(key) !== lease || !current(lease)) return null;
    if (typeof context.recordingObserver === 'function') {
      // Existing stats-reader input/output trace envelope. Record only the
      // actual decoder input, never capabilities, enrollment secrets or opaque
      // producer fields. This snapshot supplies no replay enrollment authority.
      const pick = (value, keys) => Object.fromEntries(keys.filter(k => Object.hasOwn(value || {}, k)).map(k => [k, value[k]]));
      const nativeKeys = ['id', 'model', 'surface', 'turns', 'version', 'cwd', 'root', 'root_user_sha256', 'has_root_assistant', 'messages_sha256', 'message_count'];
      const observed = lease.observation;
      const observation = { ...pick(observed, ['source_kind', 'event_name', 'turn_id', 'response_model', 'observed_at', 'raw_sha256', 'context_scope']),
        ...(observed.event_name === 'session.context' ? { startup: pick(observed.startup, ['cwd', 'surface', 'isInteractive']) } : {
          event: pick(observed.event, ['turnId', 'agentId', 'reason', 'isAborted']),
          turn_start: pick(observed.turn_start, ['turnId', 'text_sha256']) }),
        native_before: pick(observed.native_before, nativeKeys), native_after: pick(observed.native_after, nativeKeys),
        context: pick(observed.context, ['tokens', 'window']),
        binding: pick(binding, [...BINDING_KEYS, 'consent', 'source_available']) };
      const watch = pick(wt, ['kind', 'provider', 'surface', 'source', 'host', 'remote_host', 'session_id',
        'transcript_path', 'workspace_path', 'linked_at', 'source_epoch', 'execution_mode']);
      try { context.recordingObserver('claude_native_context_snapshot', JSON.parse(JSON.stringify({
        input: { watch, observation, binding: observation.binding, timing }, output,
      }))); } catch { /* recording cannot change the product value */ }
    }
    return leases.get(key) === lease && current(lease) ? output : null;
  }
  return Object.freeze({ enroll, receive, forWatch, revokeWatch: wt => revoke(bindingKeyForWatch(wt)),
    size: () => leases.size });
}

const defaultClaudeContextAcquisitionStore = createClaudeContextAcquisitionStore();

// Produces a self-contained native register(on) module. Launch/admission and transport remain with
// the process owner. Output is an owned bounded directory, with no global status-line/settings edit.
function buildClaudeContextCollector({ outputDir, capability, binding, maxWrites = 8 }) {
  if (typeof outputDir !== 'string' || !outputDir.startsWith('/') || !hash(capability)
    || !binding || !['claude-code', 'claude-code-plugin'].includes(binding.platform)
    || typeof binding.session_id !== 'string' || !binding.session_id
    || !Number.isSafeInteger(maxWrites) || maxWrites < 3 || maxWrites > 32) throw new TypeError('sealed collector configuration required');
  return `const sealed = ${JSON.stringify({ outputDir, capability, binding: {
    source_id: binding.source_id, source_epoch: binding.source_epoch, remote_host: binding.remote_host,
    session_id: binding.session_id, model: binding.model, native_surface: binding.native_surface,
    native_version: binding.native_version, cwd: binding.cwd, root: binding.root,
  }, maxWrites })};\n${nativeModuleBody(nativeCollector)}\n`;
}

// The native loader statically requires a top-level exported function declaration. An IIFE
// assigning register and an export alias imports in JavaScript but is NOT native admission.
function nativeModuleBody(fn) {
  const source = fn.toString();
  return source.slice(source.indexOf('{') + 1, source.lastIndexOf('}'))
    .replace('  register = function register(on) {', '  export function register(on) {')
    .replace(/\n  };\s*$/, '\n  }');
}

// This function is stringified for Claude's native sandbox; use only its documented globals/API.
function nativeCollector(sealed) {
  let writes = 0;
  let ownTurn = null;
  async function digest(text) {
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
  }
  async function identity($, withMessages) {
    const row = { id: await $.session.id(), model: await $.session.model(), surface: await $.session.surface(),
      turns: await $.session.turns(), version: (await $.session.version()).version,
      cwd: await $.session.cwd(), root: await $.session.root() };
    if (withMessages) {
      const messages = await $.session.messages(); // no agentId: root context only
      const user = [...messages].reverse().find(message => message.role === 'user' && !message.toolResults?.length);
      row.root_user_sha256 = typeof user?.text === 'string' ? await digest(user.text) : null;
      row.has_root_assistant = messages.at(-1)?.role === 'assistant';
    }
    return row;
  }
  function matches(row) {
    const b = sealed.binding;
    return row.id === b.session_id && row.model === b.model && row.surface === b.native_surface
      && row.version === b.native_version && row.cwd === b.cwd && row.root === b.root;
  }
  async function write($, row) {
    if (writes >= sealed.maxWrites) return;
    writes += 1;
    await $.fs.write(sealed.outputDir + '/native-context-' + writes + '.json', JSON.stringify({
      ...row, source_id: sealed.binding.source_id, source_epoch: sealed.binding.source_epoch,
      remote_host: sealed.binding.remote_host, session_id: sealed.binding.session_id,
      observed_at: new Date().toISOString(), capability: sealed.capability,
    }) + '\n');
  }
  register = function register(on) {
    on('turn.start', async ($, event, next) => {
      const result = await next(event);
      try {
        ownTurn = null;
        if (writes >= sealed.maxWrites) return result;
        if (writes >= sealed.maxWrites - 1 || !matches(await identity($, false))) {
          await write($, { event_name: 'source.withdraw' });
          return result;
        }
        if (typeof event.text === 'string' && typeof event.turnId === 'string') {
          ownTurn = { turnId: event.turnId, text_sha256: await digest(event.text) };
          await write($, { event_name: 'turn.start', turn_start: ownTurn });
        }
      } catch {
        ownTurn = null;
        try { await write($, { event_name: 'source.withdraw' }); } catch {}
      }
      return result;
    });
    on('turn.complete', async ($, event, next) => {
      const result = await next(event);
      try {
        if (writes >= sealed.maxWrites || event.agentId != null || event.agent_id != null
          || !ownTurn || ownTurn.turnId !== event.turnId) return result;
        if (writes >= sealed.maxWrites - 1) {
          await write($, { event_name: 'source.withdraw' }); ownTurn = null; return result;
        }
        const before = await identity($, true);
        if (!matches(before) || event.reason !== 'answer' || event.isAborted !== false
          || (event.usage?.model ?? result.usage?.model) !== sealed.binding.model) {
          await write($, { event_name: 'source.withdraw' }); ownTurn = null; return result;
        }
        const usage = await $.session.usage(); // no breakdown/token-count API/network request
        const after = await identity($, true);
        await write($, { source_kind: 'claude-function-hook', event_name: 'turn.complete',
          event: { turnId: event.turnId, agentId: event.agentId ?? null, reason: event.reason, isAborted: event.isAborted },
          turn_id: event.turnId, turn_start: ownTurn, response_model: event.usage?.model ?? result.usage?.model, native_before: before, native_after: after,
          context: { tokens: usage.context?.tokens, window: usage.context?.window } });
        ownTurn = null;
      } catch {
        ownTurn = null;
        try { await write($, { event_name: 'source.withdraw' }); } catch {}
      }
      return result;
    });
  };
}
function buildClaudeContextHttpCollector({ nodePath, helperPath, configPath, receiptUrl, nativeVersion }) {
  if (![nodePath, helperPath, configPath].every(value => typeof value === 'string' && value.startsWith('/'))
    || typeof nativeVersion !== 'string' || !nativeVersion || typeof receiptUrl !== 'string') {
    throw new TypeError('installer-owned absolute helper paths and version required');
  }
  const url = new URL(receiptUrl);
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname)
    || url.username || url.password || url.search || url.hash) throw new TypeError('source-host loopback receipt URL required');
  return `const sealed = ${JSON.stringify({ nodePath, helperPath, configPath, receiptUrl, nativeVersion,
    maxReceiptBytes: MAX_RECEIPT_BYTES, timeoutMs: 5000 })};\n${nativeModuleBody(nativeHttpCollector)}\n`;
}

// Long-lived native production state is constant-size. No Node/process/PID, files, polling,
// prompt/answer output or native provider request. CLI-only process.run enrolls via actual OS helper.
function nativeHttpCollector(sealed) {
  let lease = null, ownTurn = null, sequence = 0, attempted = null, nonce = null, generation = 0;
  async function digest(text) {
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
  }
  function randomNonce() {
    return Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, '0')).join('');
  }
  async function identity($, messagesNeeded, loaded = false) {
    const row = { id: await $.session.id(), model: await $.session.model(), surface: await $.session.surface(),
      turns: await $.session.turns(), version: (await $.session.version()).version,
      cwd: await $.session.cwd(), root: await $.session.root() };
    if (messagesNeeded || loaded) {
      const messages = await $.session.messages();
      if (!Array.isArray(messages)) throw Error('unbound messages');
      if (loaded) {
        row.messages_sha256 = await digest(JSON.stringify(messages));
        row.message_count = messages.length;
        return row;
      }
      const user = [...messages].reverse().find(message => message.role === 'user' && !message.toolResults?.length);
      row.root_user_sha256 = typeof user?.text === 'string' ? await digest(user.text) : null;
      row.has_root_assistant = messages.at(-1)?.role === 'assistant';
    }
    return row;
  }
  function fingerprint(row) {
    return JSON.stringify([row.id, row.model, row.surface, row.version, row.cwd, row.root]);
  }
  function matches(row) {
    const b = lease?.binding;
    return !!b && row.id === b.session_id && row.model === b.model && row.surface === b.native_surface
      && row.version === b.native_version && row.cwd === b.cwd && row.root === b.root;
  }
  async function post($, row) {
    if (!lease) return false;
    sequence += 1;
    const body = JSON.stringify({ ...row, sequence, source_id: lease.binding.source_id,
      source_epoch: lease.binding.source_epoch, remote_host: lease.binding.remote_host,
      session_id: lease.binding.session_id, observed_at: new Date().toISOString() });
    if (new TextEncoder().encode(body).length > sealed.maxReceiptBytes) return false;
    const response = await $.http.fetch(sealed.receiptUrl, { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Orchestra-Claude-Context': lease.capability }, body });
    return response.ok === true;
  }
  async function withdraw($) {
    ownTurn = null;
    const expired = lease && Date.now() >= lease.expires_at;
    // Build/send against this source before releasing the global. An in-flight
    // withdrawal cannot clear a newer callback's admission when HTTP returns.
    const pending = post($, { event_name: 'source.withdraw' });
    lease = null;
    if (expired) { attempted = null; nonce = null; }
    try { await pending; } catch {}
  }
  async function enroll($, row, reset, expectedGeneration = generation) {
    if (reset) {
      await withdraw($);
      if (generation !== expectedGeneration) return false;
      attempted = null; nonce = null;
    }
    if (lease && (!matches(row) || Date.now() >= lease.expires_at)) {
      await withdraw($); attempted = null; nonce = null;
    }
    if (lease) return true;
    const key = fingerprint(row);
    if (attempted === key || row.version !== sealed.nativeVersion) return false;
    attempted = key;
    const loadNonce = nonce = randomNonce();
    const result = await $.process.run([sealed.nodePath, sealed.helperPath, '--config', sealed.configPath],
      { stdin: JSON.stringify({ load_nonce: loadNonce, native: row }), timeoutMs: sealed.timeoutMs });
    if (result.exitCode !== 0 || typeof result.stdout !== 'string' || result.stdout.length > 16384) return false;
    const admitted = JSON.parse(result.stdout);
    if (!admitted || typeof admitted.capability !== 'string' || !/^[a-f0-9]{64}$/.test(admitted.capability)
      || admitted.load_nonce !== loadNonce || !Number.isFinite(admitted.expires_at)
      || admitted.expires_at <= Date.now() || !admitted.binding) return false;
    if (generation !== expectedGeneration) {
      // A newer callback owns the globals. Withdraw only this stale admission.
      try { await $.http.fetch(sealed.receiptUrl, { method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Orchestra-Claude-Context': admitted.capability },
        body: JSON.stringify({ event_name: 'source.withdraw', sequence: 1,
          source_id: admitted.binding.source_id, source_epoch: admitted.binding.source_epoch,
          session_id: admitted.binding.session_id, remote_host: admitted.binding.remote_host,
          observed_at: new Date().toISOString() }) }); } catch {}
      return false;
    }
    lease = admitted; sequence = 0;
    if (!matches(row)) { await withdraw($); return false; }
    return true;
  }
  register = function register(on) {
    on('session.start', async ($, event, next) => {
      // Bind usage/messages to the REPL host's root transcript, not
      // a child tool context. A child/nested marker must not replace that load.
      if (event?.agentId != null || event?.agent_id != null || event?.parent_agent_id != null
        || event?.parent_tool_use_id != null || event?.isSidechain === true
        || event?.origin?.kind === 'task-notification') return await next(event);
      const epoch = ++generation;
      try { await withdraw($); } catch {}
      if (epoch === generation) { attempted = null; nonce = null; }
      const result = await next(event);
      try {
        const row = await identity($, false);
        if (epoch !== generation || !await enroll($, row, false, epoch) || epoch !== generation) return result;
        // Enrollment binds the recorded build. Only an interactive, owned
        // startup may read context. The SDK requires a direct usage call;
        // failures go through the same lease withdrawal below.
        if (event?.surface !== 'terminal' || event?.isInteractive !== true
          || event.cwd !== row.cwd) return result;
        const source = lease;
        const before = await identity($, false, true);
        if (epoch !== generation || lease !== source) return result;
        if (!matches(before)) { await withdraw($); return result; }
        const usage = await $.session.usage();
        const after = await identity($, false, true);
        if (epoch !== generation || lease !== source) return result;
        if (!matches(after) || before.turns !== after.turns || before.message_count !== after.message_count
          || before.messages_sha256 !== after.messages_sha256) { await withdraw($); return result; }
        if (!await post($, { source_kind: 'claude-function-hook', event_name: 'session.context',
          context_scope: 'current-loaded-session',
          startup: { cwd: event.cwd, surface: event.surface, isInteractive: event.isInteractive }, native_before: before, native_after: after,
          context: { tokens: usage.context?.tokens, window: usage.context?.window } })
          && epoch === generation && lease === source) await withdraw($);
      } catch { if (epoch === generation) await withdraw($); }
      return result;
    });
    on('session.end', async ($, event, next) => {
      ++generation;
      try { await withdraw($); } catch {}
      attempted = null; nonce = null;
      return await next(event);
    });
    on('turn.start', async ($, event, next) => {
      const epoch = ++generation;
      ownTurn = null;
      try {
        const row = await identity($, false);
        // Startup admission may precede the independent SessionStart/debug
        // sources. A real new root query permits one fresh bounded attestation;
        // there is no polling or extra provider turn.
        if (epoch === generation && await enroll($, row, true, epoch) && epoch === generation) {
          if (typeof event.text !== 'string' || typeof event.turnId !== 'string' || !event.turnId) await withdraw($);
          else {
            ownTurn = { turnId: event.turnId, text_sha256: await digest(event.text) };
            if (!(await post($, { event_name: 'turn.start', turn_start: ownTurn }))) await withdraw($);
          }
        }
      } catch { await withdraw($); }
      try { return await next(event); } catch (error) { await withdraw($); throw error; }
    });
    on('turn.complete', async ($, event, next) => {
      let result;
      try { result = await next(event); } catch (error) { await withdraw($); throw error; }
      if (event.agentId != null || event.agent_id != null) return result;
      try {
        if (!lease || !ownTurn || ownTurn.turnId !== event.turnId) { await withdraw($); return result; }
        const before = await identity($, true);
        const responseModel = event.usage?.model ?? result?.usage?.model;
        if (!matches(before) || event.reason !== 'answer' || event.isAborted !== false
          || responseModel !== lease.binding.model) { await withdraw($); return result; }
        if (Date.now() >= lease.expires_at) {
          // A long root turn can outlive the lease. Re-attest at this actual native event and
          // replay ONLY the held digest/id from its real start into the fresh load lease.
          const turn = ownTurn;
          if (!(await enroll($, before, false))) return result;
          ownTurn = turn;
          if (!(await post($, { event_name: 'turn.start', turn_start: ownTurn }))) { await withdraw($); return result; }
        }
        const usage = await $.session.usage();
        const after = await identity($, true);
        if (!matches(after) || after.turns !== before.turns || before.turns <= 0
          || before.root_user_sha256 !== ownTurn.text_sha256 || after.root_user_sha256 !== ownTurn.text_sha256
          || !before.has_root_assistant || !after.has_root_assistant) { await withdraw($); return result; }
        if (!(await post($, { source_kind: 'claude-function-hook', event_name: 'turn.complete',
          event: { turnId: event.turnId, agentId: null, reason: event.reason, isAborted: event.isAborted },
          turn_id: event.turnId, turn_start: ownTurn, response_model: responseModel,
          native_before: before, native_after: after,
          context: { tokens: usage.context?.tokens, window: usage.context?.window } }))) await withdraw($);
        ownTurn = null;
      } catch { await withdraw($); }
      return result;
    });
  };
}

module.exports = { SOURCE, MAX_RECEIPT_BYTES, createClaudeContextAcquisitionStore,
  defaultClaudeContextAcquisitionStore, buildClaudeContextCollector, buildClaudeContextHttpCollector };
