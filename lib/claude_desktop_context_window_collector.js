'use strict';

// The helper's source-host challenge/HTTP admission is implemented by the server
// owner. This module emits metadata only and grants no authority to its own JSON.
function buildClaudeDesktopContextCollector({ nodePath, helperPath, configPath, nativeVersion, includeUsage = true, frontend = 'desktop' } = {}) {
  if (![nodePath, helperPath, configPath].every(value => typeof value === 'string' && value.startsWith('/')
    && !/[\0\r\n]/.test(value)) || typeof nativeVersion !== 'string' || !nativeVersion) {
    throw TypeError('pinned Desktop helper paths and SDK version required');
  }
  if (!['desktop','plugin'].includes(frontend)) throw TypeError('qualified SDK frontend required');
  const source = nativeCollector.toString();
  const collector = `const sealed = ${JSON.stringify({ nodePath, helperPath, configPath, nativeVersion })};\n`
    + source.slice(source.indexOf('{') + 1, source.lastIndexOf('}'))
      .replace('register = function register(on) {', 'export function register(on) {')
      .replace(/\n  };\s*$/, '\n  }');
  const scoped = frontend === 'plugin' ? collector.replaceAll("'desktop'", "'vscode'").replace("'claude-desktop-function-hook'", "'claude-plugin-function-hook'") : collector;
  if (!includeUsage) return scoped;
  return scoped.replace('export function register(on) {', desktopUsage.toString() + '\n  export function register(on) {')
    .replace('native_after: after, context:', 'native_after: after, ...desktopUsage(event, usage, responseModel), context:');
}

function desktopUsage(event, usage, model) {
  const counters = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'];
  const counts = event.usage;
  const count = value => Number.isSafeInteger(value) && value >= 0;
  const amount = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
  const limits = Array.isArray(usage.rateLimits) && usage.rateLimits.length <= 8
    ? usage.rateLimits.filter(limit => ['five_hour', 'seven_day'].includes(limit?.kind)
      && amount(limit.percentUsed) && limit.percentUsed <= 100 && typeof limit.resetsAt === 'string')
      .map(limit => ({ kind: limit.kind, percentUsed: limit.percentUsed, resetsAt: limit.resetsAt })) : [];
  return {
    ...(counts?.model === model && counters.every(key => count(counts[key]))
      ? { turn_tokens: Object.fromEntries(counters.map(key => [key, counts[key]])) } : {}),
    ...(amount(usage.cost?.usd) ? { session_cost_usd: usage.cost.usd } : {}),
    ...(limits.length ? { rate_limits: limits } : {}),
  };
}

function nativeCollector() {
  let ownTurn = null;
  const loadNonce = Array.from(crypto.getRandomValues(new Uint8Array(32)), n => n.toString(16).padStart(2, '0')).join('');
  async function digest(text) {
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('');
  }
  async function identity($) {
    return { id: await $.session.id(), model: await $.session.model(), surface: await $.session.surface(),
      version: (await $.session.version()).version, cwd: await $.session.cwd(), root: await $.session.root(),
      turns: await $.session.turns() };
  }
  function same(a, b) {
    return a.id === b.id && a.model === b.model && a.surface === b.surface && a.version === b.version
      && a.cwd === b.cwd && a.root === b.root && a.turns === b.turns;
  }
  function root(event) {
    return event.agentId == null && event.agent_id == null && event.parent_tool_use_id == null
      && event.parent_agent_id == null && event.isSidechain !== true && event.teamName == null
      && event.origin?.kind !== 'task-notification';
  }
  async function send($, row) {
    const body = JSON.stringify({ ...row, load_nonce: loadNonce });
    if (new TextEncoder().encode(body).length > 16384) return;
    // Direct SDK child. The server independently verifies its PID/start/argv,
    // helper/config/module pins, Desktop ancestry and a fresh single-use challenge.
    await $.process.run([sealed.nodePath, sealed.helperPath, '--config', sealed.configPath],
      { stdin: body, timeoutMs: 5000 });
  }
  register = function register(on) {
    on('turn.start', async ($, event, next) => {
      ownTurn = null;
      try {
        if (root(event) && typeof event.text === 'string'
          && typeof event.turnId === 'string') {
          const native = await identity($);
          if (native.surface === 'desktop' && native.version === sealed.nativeVersion) {
            ownTurn = { turnId: event.turnId, text_sha256: await digest(event.text),
              observed_at: new Date().toISOString(), native };
            await send($, { event_name: 'turn.start', native, turn_start: ownTurn });
          }
        }
      } catch { ownTurn = null; }
      try { return await next(event); } catch (error) { ownTurn = null; throw error; }
    });
    on('turn.complete', async ($, event, next) => {
      let result;
      try { result = await next(event); } catch (error) { ownTurn = null; throw error; }
      if (!root(event)) return result;
      const turn = ownTurn; ownTurn = null;
      try {
        if (!turn || event.turnId !== turn.turnId || event.reason !== 'answer' || event.isAborted !== false) return result;
        const before = await identity($), usage = await $.session.usage(), after = await identity($);
        const responseModel = event.usage?.model ?? result?.usage?.model;
        if (!same(before, after) || !same(before, turn.native) || before.surface !== 'desktop'
          || before.version !== sealed.nativeVersion || responseModel !== before.model) return result;
        await send($, { source_kind: 'claude-desktop-function-hook', event_name: 'turn.complete',
          event: { turnId: event.turnId, reason: event.reason, isAborted: event.isAborted },
          turn_id: event.turnId, turn_start: { turnId: turn.turnId, text_sha256: turn.text_sha256,
            observed_at: turn.observed_at }, response_model: responseModel, native_before: before,
          native_after: after, context: { tokens: usage.context?.tokens, window: usage.context?.window },
          observed_at: new Date().toISOString() });
      } catch { /* Missing/denied/changed sources supply no context claim. */ }
      return result;
    });
  };
}

module.exports = { buildClaudeDesktopContextCollector };
