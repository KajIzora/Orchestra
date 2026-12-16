/*
 * live_feed_ui.js — the Phase-2b live-feed UI: row cell (L0 strips), manual L1 card,
 * L2 history, plain/live toggle, delta-cursor polling, count-up ticker.
 *
 * Loadable BOTH ways (the live_feed_derive.js precedent):
 *   - browser: <script src="live_feed_ui.js"> → window.LiveFeedUI (init() wires it to app.js)
 *   - node:    const LiveFeedUI = require('../public/live_feed_ui');  (pure helpers + builders)
 *
 * Contract highlights (AUTHORITATIVE SPEC):
 *   - Plain mode = today's UI byte-identical: app.js appends NO cell DOM unless live mode is on
 *     for the project; this module never polls in plain mode.
 *   - Hidden beats live: app.js gates the cell on the same progressHidden flag as the pill; a
 *     hidden row gets no cell at all.
 *   - The PILL stays the interaction point. The cell is display-only + `open ▸` (history) —
 *     clicking the cell toggles the L1 card; NOTHING auto-expands (needs-input and done included).
 *   - DATA HONESTY: render at the served tier; an absent module is an absent line — no
 *     placeholder text, ever. The register line is the ONLY tier-gated line (tier >= 1);
 *     everything else renders iff the data is actually present.
 *   - Fail-safe polling: an endpoint error leaves the cells exactly as they were.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./financial_usage'),require('./claude_reported_cost'),require('./claude_local_native_usage'));
  else root.LiveFeedUI = factory(root.FinancialUsage,root.ClaudeReportedCost,root.ClaudeLocalNativeUsage);
})(typeof self !== 'undefined' ? self : this, function (FinancialUsage,ClaudeReportedCost,ClaudeLocalNativeUsage) {
  'use strict';

  var LIVE_MODE_KEY_PREFIX = 'orchestra.live-mode.';
  var HOLD_MS = 2000;
  // Hook structural signatures contain exact consent authority bytes. Keep
  // them private rather than serializing the complete watch into DOM attributes.
  var hookCardStructSigs = new WeakMap();
  var childPromptDisclosureKeys = new WeakMap();
  var childHistoryStructSigs = new WeakMap();
  var promptDisclosureActions = new WeakMap();
  var cicHistoryRows = new WeakMap();
  var desktopPromptRowSignatures = new WeakMap();

  /* ------------------------------------------------------------------ mode persistence */

  function liveModeStorageKey(projectId) {
    return LIVE_MODE_KEY_PREFIX + String(projectId || '');
  }

  /** Per-project mode, default 'plain'. `storage` is localStorage-shaped. */
  function readLiveMode(storage, projectId) {
    if (!storage || !projectId) return 'plain';
    try {
      var raw = storage.getItem(liveModeStorageKey(projectId));
      return raw === 'live' ? 'live' : 'plain';
    } catch (err) {
      return 'plain';
    }
  }

  function writeLiveMode(storage, projectId, mode) {
    if (!storage || !projectId) return;
    try {
      storage.setItem(liveModeStorageKey(projectId), mode === 'live' ? 'live' : 'plain');
    } catch (err) {
      /* preference still applies for this session */
    }
  }

  /* ------------------------------------------------------------------ tracked predicate */

  /**
   * The tracking binding a live cell keys off — mirrors lib/live_feed_service.js
   * liveFeedWatchBinding (active > paused > finished re-arm binding). A task with no binding is
   * untracked: no cell, empty leftover space.
   */
  function taskLiveBinding(task) {
    if (!task || typeof task !== 'object') return null;
    return (
      task.watch_tracking ||
      task.cursor_tracking ||
      task.paused_watch_tracking ||
      (task.watch_finished ? task.completed_watch_tracking || null : null) ||
      // Mirror of the server's liveFeedWatchBinding (F3): a cancelled turn nulls watch_finished but
      // keeps the binding marked clear_cancelled, so bind on the cancel marker too — otherwise the
      // client treats the cancelled task as untracked (no cell, live card gated out).
      (task.completed_watch_tracking && task.completed_watch_tracking.clear_cancelled
        ? task.completed_watch_tracking
        : null)
    );
  }

  /**
   * Is a served value's watch_binding (the watch's JSON when the server built the value) this task's watch? The
   * watch poller stamps last_seen_at on a polled watch every tick (lib/watch_tracker.js), and the client reads its
   * tasks and the live feed separately, so the two copies can differ in that stamp alone. It is Orchestra's own
   * bookkeeping, not the watch's identity: every other field must still be equal. The AGY CLI TODO's server binding
   * leaves it out altogether (W78, lib/agy_cli_native_todo.js agyCliTodoWatchBinding); both forms compare here (W94).
   */
  function withoutLastSeen(watch) {
    var out = {};
    for (var key in watch) if (Object.prototype.hasOwnProperty.call(watch, key) && key !== 'last_seen_at') out[key] = watch[key];
    return out;
  }

  function watchBindingMatches(binding, watch) {
    if (typeof binding !== 'string' || !watch || typeof watch !== 'object' || Array.isArray(watch)) return false;
    var served;
    try { served = JSON.parse(binding); } catch (_) { return false; }
    // Only the exact serialization the server writes: any other spelling of the same JSON is refused, as before.
    if (!served || typeof served !== 'object' || Array.isArray(served) || JSON.stringify(served) !== binding) return false;
    try { return JSON.stringify(withoutLastSeen(served)) === JSON.stringify(withoutLastSeen(watch)); } catch (_) { return false; }
  }

  /**
   * ChatGPT Work LOCAL: a local Codex rollout binding stamped with the Work originator — never Work cloud,
   * Codex Cloud or an ssh run. Mirrors lib/watch_attribution.js isChatGptWorkWatch (the originator folded
   * exactly as lib/chatgpt_work_send_verify.js normalizeOriginator folds it); keep the two in step.
   */
  function isChatGptWorkLocalBinding(wt) {
    return !!wt && typeof wt === 'object' && wt.kind === 'ide_agent' && wt.provider === 'codex'
      && !wt.surface && wt.source !== 'ssh' && !wt.host && !wt.remote_host
      && (!wt.execution_mode || wt.execution_mode === 'local')
      && typeof wt.codex_originator === 'string'
      && wt.codex_originator.trim().toLowerCase().replace(/[\s_-]+/g, ' ') === 'codex work desktop';
  }

  /**
   * A route whose served turn counts are the native turn's own totals, holding no background
   * re-invocations: every Codex rollout route serves token_usage_record.turn_token_usage
   * (lib/live_feed_stats/codex.js; Work local adds its app credits on top) and Grok CLI serves its
   * turn_completed usage (lib/live_feed_stats/grok.js; a completion wake is its own native turn).
   */
  function isNativeTurnTotalsBinding(wt) {
    return !!wt && typeof wt === 'object' && wt.kind === 'ide_agent' && (wt.provider === 'codex' || wt.provider === 'grok');
  }

  function projectHasTrackedTasks(project) {
    var tasks = (project && project.tasks) || [];
    for (var i = 0; i < tasks.length; i++) {
      if (taskLiveBinding(tasks[i])) return true;
    }
    return false;
  }

  /* ------------------------------------------------------------------ bot mapping */

  /** Orchestra provider_kind → pixel-bot character. ChatGPT/openai reuse codex by design. */
  function botCharacterFor(providerKind) {
    var kind = String(providerKind || '');
    if (kind === 'openai' || kind === 'codex' || kind === 'chatgpt') return 'codex';
    if (kind === 'gemini') return 'gemini';
    if (kind === 'cursor') return 'cursor';
    if (kind === 'grok' || kind === 'xai') return 'grok';
    if (kind === 'process' || kind === 'terminal') return 'terminal';
    return 'claude';
  }

  /** Served live state → pixel-bot state attribute. */
  function botStateFor(state) {
    if (state === 'working' || state === 'blocked' || state === 'done' || state === 'idle') return state;
    // A cancelled (parked) agent shows the IDLE pose — mapped explicitly, not via the unknown→idle
    // fallback, so the intent is on the record (StateContract: "the 8-bit bot shows the idle
    // animation (parked), not the done pose"). The card class still carries the raw 'cancelled' word.
    if (state === 'cancelled') return 'idle';
    return 'idle';
  }

  function isClaudeHubRoute(watch) {
    return !!watch && watch.source_kind === 'claude-hub-native-disk-tree' && watch.kind === 'ide_agent'
      && watch.provider === 'claude_cowork' && watch.surface === 'desktop' && watch.execution_mode === 'cloud';
  }

  /**
   * Fallback state from the task's own /api/state fields for the beat between a live toggle and
   * the first feed poll — the same mapping as app.js taskAgentStateClass (fl-* classes).
   */
  function taskFallbackState(task) {
    if (!task) return 'idle';
    var wt = task.watch_tracking || task.paused_watch_tracking || task.completed_watch_tracking;
    if (isClaudeHubRoute(wt)) {
      return 'unknown';
    }
    if (wt && ((wt.kind === 'ide_agent' && wt.provider === 'claude_cowork' && wt.execution_mode === 'cloud')
      || (wt.kind === 'ide_agent' && wt.provider === 'claude'
        && wt.surface === 'claude-code-desktop-cloud' && wt.execution_mode === 'cloud')
      || (wt.kind === 'ide_agent' && wt.provider === 'codex'
        && wt.surface === 'codex-desktop-cloud' && wt.execution_mode === 'cloud')
      || (wt.kind === 'ide_agent' && wt.provider === 'grok' && wt.source === 'ssh')
      || (wt.kind === 'ide_agent' && wt.provider === 'chatgpt_desktop' && wt.execution_mode === 'cloud'
        && (wt.surface === 'chatgpt-chat' || wt.surface === 'chatgpt-work-cloud'))
      || (wt.kind === 'browser_chat' && wt.provider === 'claude' && (wt.surface === 'design' || wt.surface === 'code'))
      || (wt.kind === 'browser_chat' && wt.provider === 'chatgpt' && wt === task.watch_tracking))
      && ['unknown', 'unavailable', 'error'].indexOf(wt.native_source_state) !== -1) return 'unknown';
    var finished = task.status === 'todo' && !!task.watch_finished;
    if (finished && task.watch_finished.needs_input) return 'blocked';
    if (finished) return 'done';
    // A cancelled turn: status todo, watch_finished null, binding retained + marked clear_cancelled.
    if (task.status === 'todo' && task.completed_watch_tracking && task.completed_watch_tracking.clear_cancelled) return 'cancelled';
    if (task.status === 'waiting') return 'working';
    return 'idle';
  }

  /* ------------------------------------------------------------------ formatting */

  /** M:SS (H:MM:SS above an hour). null/negative-safe. */
  function formatClock(ms) {
    if (typeof ms !== 'number' || !isFinite(ms)) return '';
    var total = Math.max(0, Math.floor(ms / 1000));
    var s = total % 60;
    var m = Math.floor(total / 60) % 60;
    var h = Math.floor(total / 3600);
    var mm = h > 0 && m < 10 ? '0' + m : String(m);
    var ss = s < 10 ? '0' + s : String(s);
    return h > 0 ? h + ':' + mm + ':' + ss : m + ':' + ss;
  }

  /** Count-up seconds for the register suffix: `8s`, `1:12` past a minute. */
  function formatCountUp(ms) {
    if (typeof ms !== 'number' || !isFinite(ms)) return '';
    var s = Math.max(0, Math.floor(ms / 1000));
    if (s < 60) return s + 's';
    return formatClock(ms);
  }

  /** Settled register suffix: `3s ago`, `2m ago`. */
  function formatAgo(ms) {
    if (typeof ms !== 'number' || !isFinite(ms)) return '';
    var s = Math.max(0, Math.floor(ms / 1000));
    if (s < 60) return s + 's ago';
    var m = Math.floor(s / 60);
    if (m < 60) return m + 'm ago';
    return Math.floor(m / 60) + 'h ago';
  }

  /** `3 tools` / `1 tool` (empty for 0 — no noise on rows with no tool flow). */
  function formatToolCount(n) {
    if (typeof n !== 'number' || !isFinite(n) || n <= 0) return '';
    return n === 1 ? '1 tool' : n + ' tools';
  }

  // Conversation completion and the latest tool's outcome are separate facts.
  function finishedToolActivity(tool) {
    if (!tool || !tool.name) return 'Completed';
    return (tool.ok === false ? 'Failed · ' : 'Completed · ') + tool.name;
  }

  /**
   * The meta line's identity chunk: `model · effort`, in ONE form across every platform.
   * ABSENT-HONEST (U02): each half is rendered only when the provider actually reported it — a
   * platform that reports no reasoning-effort knob (claude, cursor, agy, cowork, browser code)
   * shows the model alone, and one that reports neither contributes nothing to the line. Never a
   * placeholder: effort is a real per-turn knob (codex `turn_context.effort`, grok
   * `reasoning_effort`, a claude child's sibling `meta.json`), not a field to invent a default for.
   */
  // U10 suffix rule (maintainer decision 1): some platforms state effort ONLY as a model-name suffix
  // (agy `gemini-3.8-flash-high`, cursor `gpt-5.6-sol-xhigh`). The line then shows the model without
  // the suffix and the effort once — `gemini-3.8-flash · high`. Only these words count as an effort
  // suffix: `max` is deliberately absent because it is also a MODEL name suffix (`gpt-5.1-codex-max`).
  // A separately stated effort that differs from the suffix leaves the model name untouched.
  var EFFORT_SUFFIX_RE = /^(.+?)-(minimal|low|medium|high|xhigh)$/i;

  function formatModelEffort(model, effort) {
    var name = typeof model === 'string' ? model.trim() : '';
    var level = typeof effort === 'string' ? effort.trim() : '';
    var suffix = name ? EFFORT_SUFFIX_RE.exec(name) : null;
    if (suffix && (!level || level.toLowerCase() === suffix[2].toLowerCase())) {
      name = suffix[1];
      if (!level) level = suffix[2].toLowerCase();
    }
    var parts = [];
    if (name) parts.push(name);
    if (level) parts.push(level);
    return parts.length ? parts.join(' · ') : '';
  }

  /* ------------------------------------------------------------------ usage panel (U11) */

  // A reading older than this is shown with its time ("as of 14:02") — never re-guessed.
  var USAGE_STALE_MS = 15 * 60 * 1000;
  var WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  function finiteOrNull(value) {
    return typeof value === 'number' && isFinite(value) ? value : null;
  }

  /** 28251 → '28,251' (fixed separators, no locale drift between machines). */
  function formatTokenCount(n) {
    return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }

  function pad2(n) {
    return n < 10 ? '0' + n : String(n);
  }

  /** Local 'HH:MM', with the weekday when `ms` is not on `nowMs`'s local day. */
  function formatLocalTime(ms, nowMs, alwaysWeekday) {
    var d = new Date(ms);
    var time = pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    if (alwaysWeekday || new Date(nowMs).toDateString() !== d.toDateString()) return WEEKDAYS[d.getDay()] + ' ' + time;
    return time;
  }

  function withStatedAge(text, statedAt, nowMs) {
    var at = typeof statedAt === 'string' ? Date.parse(statedAt) : NaN;
    if (!isFinite(at) || !(nowMs - at > USAGE_STALE_MS)) return text;
    return text + ' (as of ' + formatLocalTime(at, nowMs, false) + ')';
  }

  /**
   * The drop-down's lines from the served lifecycle.usage (lib/live_feed_stats.js shape), or null
   * when nothing is stated — then the pixel character is not a toggle at all. Only lines whose data
   * exists: "Context: 28,251 / 256,000 (11%)", "Weekly: 83% used, resets Sat 13:31".
   * `options.chatgptAppCredits`: the task runs in the ChatGPT app (Work local), whose own Usage page
   * counts its rollout's credit balance as whole credits.
   * `options.nativeTurnTotals`: the turn counts are the native turn totals (a Codex rollout's own
   * token_usage_record.turn_token_usage: Work local, Codex Desktop, Codex CLI; Grok CLI's
   * turn_completed usage), which hold no background re-invocations.
   */
  function usagePanelModel(usage, nowMs, options) {
    if (!usage || typeof usage !== 'object') return null;
    var lines = [];
    var used = finiteOrNull(usage.context_used_tokens);
    var windowTokens = finiteOrNull(usage.context_window_tokens);
    if (used != null && used >= 0) {
      var label = usage.source === 'claude-function-hook-loaded-context-observed' ? 'Loaded session context: '
        : usage.source === 'claude-code-desktop-cloud-native-child-records'
          || usage.source === 'claude-desktop-cowork-native-child-context' ? 'Observed child context: ' : 'Context: ';
      var context = label + formatTokenCount(used);
      if (windowTokens != null && windowTokens > 0) {
        context += ' / ' + formatTokenCount(windowTokens) + ' (' + Math.round((used / windowTokens) * 100) + '%)';
      } else {
        context += ' used';
      }
      lines.push({ kind: 'context', text: withStatedAge(context, usage.stated_at, nowMs) });
    } else if (windowTokens != null && windowTokens > 0) {
      lines.push({ kind: 'context', text: withStatedAge('Context window: ' + formatTokenCount(windowTokens), usage.stated_at, nowMs) });
    }
    // The latest turn's stated per-call token sums (only the counts that are stated; never cost),
    // aged by their own reading time. For AGY the native turn runs until fully idle, so the sum
    // includes background-callback re-invocations (they add no user prompt). A Codex rollout and Grok's
    // turn_completed state their own turn total (the turn's model calls only), so they carry no such qualifier.
    var desktopTurn = usage.source === 'claude-desktop-function-hook-context-observed';
    var cloudSdkResult = ClaudeReportedCost && usage.turn_token_source === ClaudeReportedCost.DESKTOP_TURN_TOKEN_SOURCE;
    var currentDesktopTurn = desktopTurn && desktopSnapshotCurrent(usage.turn_tokens_stated_at, nowMs);
    var turnParts = [['input_tokens', 'input'], ['output_tokens', 'output'], ['cache_read_input_tokens', 'cache read'], ['cache_creation_input_tokens','cache creation']]
      .filter(function (pair) { var v = usage[pair[0]]; return (!desktopTurn || currentDesktopTurn) && (pair[0]!=='cache_creation_input_tokens'||desktopTurn||cloudSdkResult||usage.token_scope==='latest-request') && typeof v === 'number' && isFinite(v) && v >= 0; })
      .map(function (pair) { return formatTokenCount(usage[pair[0]]) + ' ' + pair[1]; });
    if (turnParts.length) {
      lines.push({ kind: 'turn_tokens', text: withStatedAge((usage.token_scope==='latest-request' ? 'Latest request tokens: ' : cloudSdkResult || desktopTurn || options && options.nativeTurnTotals ? 'Latest turn tokens: '
        : 'Latest turn tokens (incl. background re-invocations): ') + turnParts.join(' · '),
        usage.turn_tokens_stated_at || usage.stated_at, nowMs),
        ...(desktopTurn ? { expiresAt: Date.parse(usage.turn_tokens_stated_at) + 120000 } : {}) });
    }
    var accountMaxAgeMs = 300000;
    var limits = Array.isArray(usage.limits) ? usage.limits : [];
    for (var i = 0; i < limits.length; i++) {
      var limit = limits[i];
      var percent = limit ? finiteOrNull(limit.used_percent) : null;
      if (!limit || typeof limit.label !== 'string' || !limit.label || percent == null) continue;
      var desktopSdkLimit = limit.source === 'claude-desktop-function-hook-session-usage';
      if (desktopSdkLimit && (limit.quota_scope !== 'native-desktop-session-reported' || limit.execution_account_verified !== false
        || !desktopSnapshotCurrent(limit.stated_at, nowMs) || !(Date.parse(limit.resets_at) > nowMs))) continue;
      var agyCliQuota = limit.source === 'agy-cli-native-account-quota'
        && limit.quota_scope === 'current-local-native-sign-in' && limit.historical === true
        && limit.execution_account_verified === false;
      var agyObservedMs = agyCliQuota ? Date.parse(limit.observed_at) : NaN;
      var agyExpiresMs = agyCliQuota ? Math.min(Date.parse(limit.resets_at), agyObservedMs + accountMaxAgeMs) : NaN;
      if (agyCliQuota && (!isFinite(agyExpiresMs) || agyObservedMs > nowMs || agyExpiresMs <= nowMs)) continue;
      var text = limit.label + ': ' + (agyCliQuota && finiteOrNull(limit.remaining_percent) != null
        ? limit.remaining_percent.toFixed(2) + '% remaining' : Math.round(percent) + '% used');
      var resetMs = typeof limit.resets_at === 'string' ? Date.parse(limit.resets_at) : NaN;
      if (isFinite(resetMs)) text += ', resets ' + formatLocalTime(resetMs, nowMs, true);
      // ChatGPT account plan limits (Usage & billing; shared across Codex and Work, never Chat): the app's own
      // wham/usage reading for the conversation's account, shown with its own observation time.
      if (limit.source === 'chatgpt-account-usage-cache' && limit.quota_scope === 'account') {
        var accountObserved = typeof limit.observed_at === 'string' ? Date.parse(limit.observed_at) : NaN;
        if (!isFinite(accountObserved) || accountObserved > nowMs + 60000) continue;
        lines.push({ kind: 'limit', text: text + ' (observed ' + formatLocalTime(accountObserved, nowMs, false) + ')' });
        continue;
      }
      // A Claude remote host sign-in limit is never shown (SSH tracking removed), so never as the local sign-in.
      if (limit.source === 'claude-usage-cache' && limit.quota_scope === 'current-remote-native-sign-in') continue;
      if ((limit.source === 'claude-usage-cache' || agyCliQuota)
        && limit.quota_scope === 'current-local-native-sign-in') {
        var observedMs = typeof limit.observed_at === 'string' ? Date.parse(limit.observed_at) : NaN;
        if (isFinite(observedMs)) text += ' (observed ' + formatLocalTime(observedMs, nowMs, false) + (limit.stale === true ? ', stale' : '') + ')';
        lines.push({ kind: 'limit', text: text, ...(agyCliQuota ? { expiresAt: agyExpiresMs } : {}) });
      } else {
        lines.push({ kind: 'limit', text: withStatedAge(text, limit.stated_at || usage.stated_at, nowMs),
          ...(desktopSdkLimit ? { expiresAt: Math.min(resetMs, Date.parse(limit.stated_at) + 120000) } : {}) });
      }
    }
    var accountOff = usage.account_limits_off;
    if (accountOff && accountOff.reason === 'switched_off') {
      var offLabel = {
        'claude-usage-cache': 'Claude usage reading',
        'grok-native-billing-period': 'Grok billing period reading',
        'agy-cli-native-account-quota': 'Antigravity quota and AI-credit reading'
      };
      if (Object.prototype.hasOwnProperty.call(offLabel, accountOff.source))
        lines.push({ kind: 'limit', text: offLabel[accountOff.source] + ' is off in Settings' });
    }
    var accountUnavailable = usage.account_limits_unavailable;
    if (accountUnavailable && Array.isArray(accountUnavailable.reasons)) {
      var agyAccount = accountUnavailable.source === 'agy-cli-native-account-quota';
      if (agyAccount || accountUnavailable.source === 'grok-native-billing-period') {
        var vendor = agyAccount ? 'Antigravity' : 'Grok';
        var reading = agyAccount ? 'quota and AI credits' : 'billing period';
        var accountMessages = {
          checking: 'Checking ' + vendor + ' ' + reading + '…',
          local_source: 'Orchestra could not read the local ' + vendor + ' setup',
          sign_in: vendor + '’s sign-in needs updating',
          unavailable: vendor + ' ' + reading + ' could not be loaded',
          unrecognized_response: vendor + ' sent ' + (agyAccount ? 'a quota response' : 'a billing response') + ' Orchestra could not read'
        };
        if (!agyAccount) {
          accountMessages.cursor_sign_in_off = 'Grok signs in through Cursor; reading the billing period that way is off in Settings';
          accountMessages.cursor_sign_in_unsupported = 'Grok uses a saved Cursor API key or a team sign-in; Orchestra reads the billing period only with a personal Cursor sign-in';
          accountMessages.xai_sign_in_ambiguous = 'Grok has more than one x.ai sign-in saved, so Orchestra can’t tell which one it uses';
        }
        if (agyAccount) {
          accountMessages.quota_unstated = 'Antigravity did not report a current quota';
          accountMessages.credits_unstated = 'Antigravity did not report an AI-credit balance';
          accountMessages.unrecognized_credits = 'Antigravity sent AI-credit details Orchestra could not read';
        }
        for (var reason of accountUnavailable.reasons)
          if (Object.hasOwn(accountMessages, reason)) lines.push({ kind: 'limit', text: accountMessages[reason] });
      }
    }
    var financialStale = !!(usage.financial && usage.financial.stale === true);
    if (FinancialUsage) for (var financialLine of FinancialUsage.lines(usage.financial, nowMs)) {
      // The ChatGPT account's plan price (Usage & billing "Your plan"): bound to the conversation/thread's own
      // account, shown with its sources' oldest observation time.
      if (usage.financial.source === 'chatgpt-account-plan-cache') {
        lines.push({kind:'financial',text:financialLine+' · '+FinancialUsage.scopeText(usage.financial)+' (observed '+formatLocalTime(Date.parse(usage.financial.observed_at),nowMs,false)+')'});
        continue;
      }
      lines.push({kind:'financial',text:financialLine+' · '+FinancialUsage.scopeText(usage.financial)+' (execution account unverified; observed '+formatLocalTime(Date.parse(usage.financial.observed_at),nowMs,false)+(financialStale ? ', stale' : '')+')',expiresAt:Date.parse(usage.financial.expires_at)});
    }
    var extra = extraUsageText(usage.extra_usage, nowMs);
    var extraLimitValue = extra && Object.getOwnPropertyDescriptor(usage.extra_usage, 'limit_minor');
    var extraLimit = extraLimitValue && Number.isSafeInteger(extraLimitValue.value) && extraLimitValue.value >= 0
      ? extraUsageText(Object.assign({}, usage.extra_usage, {used_minor:extraLimitValue.value}), nowMs) : '';
    if (extra) lines.push({ kind:'financial', text:'Extra usage: ' + extra + ' spent' + (extraLimit ? ' · stated limit ' + extraLimit : '') + ' · ' + (usage.extra_usage.quota_scope === 'current-local-native-sign-in-organization'
        ? 'current claude.ai sign-in' : 'current local sign-in') + ' (execution account unverified; observed ' + formatLocalTime(Date.parse(usage.extra_usage.observed_at), nowMs, false) + ')', expiresAt:Date.parse(usage.extra_usage.expires_at) });
    var chatgptExtra = chatgptExtraUsageText(usage.extra_usage, nowMs);
    if (chatgptExtra) lines.push({ kind:'financial', text:chatgptExtra, expiresAt:Date.parse(usage.extra_usage.expires_at) });
    var credit = creditBalanceLine(usage.credit_balance, nowMs, !!(options && options.chatgptAppCredits));
    if (credit) lines.push(credit);
    if(ClaudeLocalNativeUsage)for(var nativeUsageLine of ClaudeLocalNativeUsage.lines(usage.claude_native_usage, {localCli:!!(options && options.localCli)}))lines.push(nativeUsageLine);

    var claudeCost=ClaudeReportedCost&&ClaudeReportedCost.format(usage.claude_reported_cost,nowMs);
    if(claudeCost)lines.push({kind:'financial',text:claudeCost});

    var desktopCost = desktopSessionCostText(usage.session_cost, nowMs);
    var claudeSessionCost = claudeSessionCostText(usage.session_cost, nowMs);
    var sessionCost = desktopCost || claudeSessionCost || grokSessionCostText(usage.session_cost, nowMs);
    if (sessionCost) lines.push({ kind: 'financial', text: sessionCost,
      ...(desktopCost ? { expiresAt: Date.parse(usage.session_cost.stated_at) + 120000 } : {}) });
    var periods = Array.isArray(usage.periods) ? usage.periods : [];
    var periodDateTime = function (ms) {
      var date = new Date(ms);
      return date.getFullYear() + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate()) + ' ' + pad2(date.getHours()) + ':' + pad2(date.getMinutes());
    };
    for (var p = 0; p < periods.length; p++) {
      var period = periods[p];
      if (!period || period.source !== 'grok-native-billing-period'
        || period.quota_scope !== 'current-local-native-sign-in'
        || period.historical !== true || period.execution_account_verified !== false || typeof period.label !== 'string'
        || Object.prototype.hasOwnProperty.call(period, 'used_percent')) continue;
      var startMs = Date.parse(period.starts_at), endMs = Date.parse(period.ends_at), atMs = Date.parse(period.observed_at);
      var periodExpiresMs = Math.min(endMs, atMs + accountMaxAgeMs);
      if (!isFinite(startMs) || !isFinite(periodExpiresMs) || atMs < startMs || atMs > nowMs || periodExpiresMs <= nowMs) continue;
      var stated = typeof period.credit_usage_percent === 'number' && isFinite(period.credit_usage_percent) && period.credit_usage_percent >= 0;
      // Per-product use shows whenever grok states it, with or without the overall percent.
      var products = Array.isArray(period.product_usage) ? period.product_usage.filter(function (e) {
        return e && typeof e.product === 'string' && typeof e.usage_percent === 'number' && isFinite(e.usage_percent); }) : [];
      // A stated share shows to two decimals at most (Grok's Cursor route states a long double, e.g. 2.345678901234567),
      // never as 0 while some is used, nor as 100 before all of it is (99.996 shows 99.99).
      var share = function (v) {
        if (v > 0 && v < 0.01) return '<0.01';
        var shown = Number(v.toFixed(2));
        return String(v < 100 && shown >= 100 ? 99.99 : shown);
      };
      var productText = products.map(function (e) { return e.product + ' ' + share(e.usage_percent) + '%'; }).join(', ');
      var used = stated ? '; ' + share(period.credit_usage_percent) + '% of credits used' + (products.length ? ' (' + productText + ')' : '')
        : products.length ? '; ' + productText + ' of credits used (overall not stated)'
        : '; usage not stated';
      lines.push({ kind: 'period', text: period.label + ': ' + periodDateTime(startMs) + '–' + periodDateTime(endMs)
        + used + ' (observed ' + periodDateTime(atMs) + ')', expiresAt: periodExpiresMs });
    }
    return lines.length ? { lines: lines } : null;
  }

  // The ChatGPT app counts a credit balance in whole credits — "{n} credits remaining" with
  // n = max(0, ceil(balance)) (its settings.usage.credit.remaining.count; lib/chatgpt_account_usage_cache.js):
  // a fractional balance rounds up and a negative one is zero.
  function chatgptAppCreditCount(balance) {
    return formatTokenCount(Math.max(0, Math.ceil(Number(balance))));
  }

  // The usage line for a served credit balance, or null. ChatGPT routes (the account reading for Codex Cloud and
  // Work cloud; Work local's rollout balance, `chatgptApp`) show the app's whole-credit count and keep the exact
  // native balance string in the line's tooltip. Other Codex surfaces keep their two-decimal display.
  function creditBalanceLine(credit, nowMs, chatgptApp) {
    var accountCredit = !!credit && credit.source === 'chatgpt-account-usage-cache';
    var text = codexCreditBalanceText(credit, nowMs, chatgptApp);
    if (!text) return null;
    var line = { kind: 'financial', text: text };
    if ((accountCredit || chatgptApp) && credit.unlimited !== true) line.title = 'Exact balance as stated: ' + credit.balance + ' credits';
    return line;
  }

  // Codex: the account's credit BALANCE as stated on this thread's own latest model response
  // (rate_limits.credits). Shown in native units with its own clock; never a spend or money. In the ChatGPT
  // app (Work local, `chatgptApp`) it is counted the app's way, in whole credits.
  function codexCreditBalanceText(credit, nowMs, chatgptApp) {
    if (credit && credit.source === 'chatgpt-account-usage-cache') return chatgptAccountCreditText(credit, nowMs);
    if (!credit || credit.source !== 'codex-rollout' || credit.kind !== 'balance' || credit.unit !== 'credits'
      || credit.quota_scope !== 'thread-model-response-account' || typeof credit.balance !== 'string'
      || !/^\d{1,15}(?:\.\d{1,12})?$/.test(credit.balance)) return '';
    var observedMs = Date.parse(credit.observed_at);
    if (!isFinite(observedMs) || observedMs > nowMs + 60000) return '';
    var amount;
    if (chatgptApp) {
      amount = chatgptAppCreditCount(credit.balance);
    } else {
      var parts = credit.balance.split('.');
      var whole = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
      var cents = ((parts[1] || '') + '00').slice(0, 2);
      amount = whole + '.' + cents;
    }
    var text = 'Credit balance: ' + (credit.unlimited === true ? 'unlimited' : amount + ' credits');
    return text + ' · this thread’s account (observed ' + formatLocalTime(observedMs, nowMs, false) + ')';
  }

  // ChatGPT account credits (Usage & billing "Credits"): the account balance from the app's own wham/usage
  // reading, counted the app's way — fractional balances round up to whole credits, a negative balance is zero
  // credits — with the account scope and the reading's own time; never money or a spend.
  function chatgptAccountCreditText(credit, nowMs) {
    if (credit.kind !== 'balance' || credit.unit !== 'credits' || credit.quota_scope !== 'account'
      || typeof credit.balance !== 'string' || !/^-?\d{1,15}(?:\.\d{1,12})?$/.test(credit.balance)
      || typeof credit.unlimited !== 'boolean') return '';
    var observedMs = Date.parse(credit.observed_at);
    if (!isFinite(observedMs) || observedMs > nowMs + 60000) return '';
    var text = credit.unlimited === true ? 'Credits: unlimited'
      : 'Credits: ' + chatgptAppCreditCount(credit.balance) + ' remaining';
    return text + ' · ChatGPT account (observed ' + formatLocalTime(observedMs, nowMs, false) + ')';
  }

  function desktopSnapshotCurrent(statedAt, nowMs) {
    var at = Date.parse(statedAt);
    return isFinite(at) && at <= nowMs && nowMs - at < 120000;
  }

  function desktopSessionCostText(cost, nowMs) {
    if (!cost || cost.source !== 'claude-desktop-function-hook-session-usage' || cost.unit !== 'USD'
      || cost.scope !== 'native-sdk-session-estimate' || cost.native_field !== 'cost.usd'
      || typeof cost.cost_usd !== 'number' || !isFinite(cost.cost_usd) || cost.cost_usd < 0
      || !desktopSnapshotCurrent(cost.stated_at, nowMs)) return '';
    var dollars = cost.cost_usd > 0 && cost.cost_usd < 0.0001 ? '<$0.0001' : '$' + cost.cost_usd.toFixed(4);
    return withStatedAge('Session cost estimate: ' + dollars + ' · Claude Desktop SDK', cost.stated_at, nowMs);
  }

  // grok usage.json session total in native ticks (1 USD = 10^10 ticks), shown to 4 decimals.
  function grokSessionCostText(cost, nowMs) {
    if (!cost || cost.source !== 'grok-usage-json' || cost.unit !== 'usd_ticks' || cost.ticks_per_usd !== 10000000000
      || cost.scope !== 'native-session-total' || !Number.isSafeInteger(cost.cost_ticks) || cost.cost_ticks < 0) return '';
    var at = Date.parse(cost.stated_at);
    if (!isFinite(at) || at > nowMs + 60000) return '';
    var rounded = Math.round(cost.cost_ticks / 1000000);
    var tenThousandths = String(rounded).padStart(5, '0');
    // A native cost too small to show at four decimals is never shown as a native zero.
    var dollars = cost.cost_ticks > 0 && rounded === 0 ? '<$0.0001'
      : '$' + tenThousandths.slice(0, -4).replace(/\B(?=(\d{3})+(?!\d))/g, ',') + '.' + tenThousandths.slice(-4);
    return withStatedAge('Session cost: ' + dollars + ' · this Grok session (native total)', cost.stated_at, nowMs);
  }

  // A claude.ai /chat page bound to a Cowork session (lib/browser_cowork_displayed_items.js): the current turn's latest
  // completed result's total_cost_usd as the record states it, its SDK session's cumulative cost so far (the session's
  // records state no per-result cost), rounded to four decimals like the Code route's reported list cost.
  function claudeSessionCostText(cost, nowMs) {
    if (!cost || !['claude-cowork-browser-sdk-session-cost','claude-cowork-desktop-sdk-session-cost'].includes(cost.source)
      || cost.native_field !== 'total_cost_usd' || cost.unit !== 'USD'
      || cost.scope !== 'sdk-session-cumulative' || cost.billing_account_verified !== false
      || typeof cost.cost_usd !== 'number' || !isFinite(cost.cost_usd) || cost.cost_usd < 0 || cost.cost_usd > 10000) return '';
    var at = Date.parse(cost.stated_at);
    if (!isFinite(at) || at > nowMs + 60000) return '';
    // A native cost too small to show at four decimals is never shown as a native zero.
    var dollars = cost.cost_usd > 0 && cost.cost_usd < 0.0001 ? '<$0.0001' : '$' + cost.cost_usd.toFixed(4);
    return withStatedAge('Session cost: ' + dollars + ' · this SDK session so far (native total_cost_usd; billing account unverified)', cost.stated_at, nowMs);
  }

  /**
   * The compact usage rows for a hover (the board's chat logo, the menu bar's row card), from the same served
   * lifecycle.usage as the drop-down: ctx, then each stated limit by its window (`5h`, `Weekly`, `Fable weekly`), then the
   * Claude extra usage spent. ctx reads `132k` from 100,000 tokens up, the full number below. A limit the drop-down leaves
   * out (usagePanelModel's skip rules: a stale Desktop session reading, an expired Antigravity quota, a ChatGPT account
   * reading without its time, a remote Claude sign-in) is left out here too. [] when nothing is stated.
   */
  function compactUsageRows(usage, nowMs) {
    if (!usage || typeof usage !== 'object') return [];
    var rows = [];
    var used = finiteOrNull(usage.context_used_tokens);
    var windowTokens = finiteOrNull(usage.context_window_tokens);
    if (used != null && used > 0) {
      rows.push({ label: 'ctx', value: used >= 100000 ? Math.round(used / 1000) + 'k' : formatTokenCount(used),
        note: windowTokens != null && windowTokens > 0 ? Math.round((used / windowTokens) * 100) + '%' : '' });
    }
    var limits = Array.isArray(usage.limits) ? usage.limits : [];
    for (var i = 0; i < limits.length; i++) {
      var limit = limits[i];
      var percent = limit ? finiteOrNull(limit.used_percent) : null;
      if (!limit || typeof limit.label !== 'string' || !limit.label || percent == null) continue;
      var resetMs = typeof limit.resets_at === 'string' ? Date.parse(limit.resets_at) : NaN;
      if (limit.source === 'claude-desktop-function-hook-session-usage' && (limit.quota_scope !== 'native-desktop-session-reported'
        || limit.execution_account_verified !== false || !desktopSnapshotCurrent(limit.stated_at, nowMs) || !(resetMs > nowMs))) continue;
      if (limit.source === 'agy-cli-native-account-quota') {
        var agyObservedMs = Date.parse(limit.observed_at), agyExpiresMs = Math.min(resetMs, agyObservedMs + 300000);
        if (!isFinite(agyExpiresMs) || agyObservedMs > nowMs || agyExpiresMs <= nowMs) continue;
      }
      if (limit.source === 'chatgpt-account-usage-cache' && limit.quota_scope === 'account') {
        var accountObserved = typeof limit.observed_at === 'string' ? Date.parse(limit.observed_at) : NaN;
        if (!isFinite(accountObserved) || accountObserved > nowMs + 60000) continue;
      }
      if (limit.source === 'claude-usage-cache' && limit.quota_scope === 'current-remote-native-sign-in') continue;
      // "Current local Claude sign-in · Weekly (Fable)" → "Weekly (Fable)" → "Fable weekly".
      var window = limit.label.split(' · ').pop();
      var named = /^(.+?) \((.+)\)$/.exec(window);
      var label = window === '5-hour' ? '5h' : named ? named[2] + ' ' + (named[1] === '5-hour' ? '5h' : named[1].toLowerCase()) : window;
      rows.push({ label: label, value: Math.round(percent) + '%',
        note: isFinite(resetMs) && resetMs > nowMs ? 'resets ' + formatLocalTime(resetMs, nowMs, false) : '' });
    }
    var extra = extraUsageText(usage.extra_usage, nowMs);
    if (extra) rows.push({ label: 'Extra', value: extra, note: '' });
    return rows;
  }

  function extraUsageText(extra, nowMs) {
    // Claude Code in the browser: the page's own organization usage reply, under the page's sign-in organization.
    var browserExtra = !!extra && extra.source === 'claude-code-browser-organization-usage';
    if (!extra || extra.source !== 'claude-usage-cache' && !browserExtra
      || (browserExtra ? extra.quota_scope !== 'current-local-native-sign-in-organization' || Date.parse(extra.expires_at) - Date.parse(extra.observed_at) > 300000
        : extra.quota_scope !== 'current-local-native-sign-in')
      || extra.execution_account_verified !== false || !Number.isSafeInteger(extra.used_minor) || extra.used_minor < 0
      || !Number.isSafeInteger(extra.decimal_places) || extra.decimal_places < 0 || extra.decimal_places > 4
      || typeof extra.currency !== 'string' || !/^[A-Z]{3}$/.test(extra.currency) || !/^[a-f0-9]{64}$/.test(extra.generation_sha256 || '')) return '';
    var at=Date.parse(extra.observed_at), expires=Date.parse(extra.expires_at);
    if (!isFinite(at) || at > nowMs || !isFinite(expires) || expires <= nowMs || expires <= at || expires-at > 750000) return '';
    var digits=String(extra.used_minor).padStart(extra.decimal_places+1,'0');
    var amount=extra.decimal_places ? digits.slice(0,-extra.decimal_places)+'.'+digits.slice(-extra.decimal_places) : digits;
    return extra.currency === 'USD' ? '$'+amount : amount+' '+extra.currency;
  }

  // The ChatGPT account's extra-usage STATE (Codex Cloud, Work cloud, Work local; lib/chatgpt_account_extra_usage.js): the
  // app's own wham/usage spend control and credit overage state for the task's account, each as stated, with the reading's
  // own time. Never a spent amount: the app shows none for an account without a spend limit.
  function chatgptExtraUsageText(extra, nowMs) {
    if (!extra || extra.source !== 'chatgpt-account-usage-cache' || extra.kind !== 'spend-control' || extra.quota_scope !== 'account'
      || ['conversation-catalog-account-user', 'cloud-thread-account', 'rollout-creator-account-user'].indexOf(extra.account_binding) < 0
      || !/^[a-f0-9]{64}$/.test(extra.account_id_sha256 || '')
      || !/^[a-f0-9]{64}$/.test(extra.generation_sha256 || '') || extra.spend_limit !== 'none' || typeof extra.spend_limit_reached !== 'boolean'
      || (Object.prototype.hasOwnProperty.call(extra, 'credit_overage_limit_reached') && typeof extra.credit_overage_limit_reached !== 'boolean')) return '';
    var at = Date.parse(extra.observed_at), expires = Date.parse(extra.expires_at);
    if (!isFinite(at) || at > nowMs + 60000 || !isFinite(expires) || expires <= nowMs || expires <= at || expires - at > 900000) return '';
    var parts = ['no spend limit set', 'spend control ' + (extra.spend_limit_reached ? 'reached' : 'not reached')];
    if (typeof extra.credit_overage_limit_reached === 'boolean') parts.push('credit overage limit ' + (extra.credit_overage_limit_reached ? 'reached' : 'not reached'));
    return 'Extra usage: ' + parts.join(' · ') + ' · ChatGPT account (observed ' + formatLocalTime(at, nowMs, false) + ')';
  }

  function formatAge(ms) {
    if (!isFinite(ms) || ms < 0) return '';
    var minutes=Math.floor(ms/60000);
    return minutes < 1 ? Math.floor(ms/1000)+'s' : minutes < 60 ? minutes+'m' : Math.floor(minutes/60)+'h '+minutes%60+'m';
  }

  // A background Monitor's streamed output (lib/browser_code_background_census.js streamed_output): the newest answer the
  // page's own Background tasks panel received for it, on that answer's native clock. Its text needs body consent; without
  // it only the native byte count is stated. The card shows the last non-empty line, its title the last three.
  function streamedOutputModel(value, serverNow) {
    if (!value || typeof value !== 'object' || value.source !== 'code-native-task-output') return null;
    var at = typeof value.stated_at === 'string' ? Date.parse(value.stated_at) : NaN;
    if (!isFinite(at)) return null;
    var lines = typeof value.output === 'string' ? value.output.split('\n').map(function(line){return line.replace(/\s+$/,'');})
      .filter(function(line){return line.length > 0;}) : [];
    var bytes = typeof value.total_bytes === 'number' && isFinite(value.total_bytes) && value.total_bytes >= 0 ? value.total_bytes : null;
    if (!lines.length && bytes === null) return null;
    var tail = lines.slice(-3);
    return { lines: tail, lastLine: tail.length ? tail[tail.length-1] : '', bytesText: bytes !== null ? bytes+(bytes === 1 ? ' byte' : ' bytes') : '',
      ageText: at <= serverNow ? formatAge(serverNow-at)+' ago' : 'just now', truncated: value.truncated === true,
      cut: value.output_cut === true || value.truncated === true, consented: typeof value.output === 'string' };
  }

  function streamedOutputText(output) {
    if (!output) return '';
    return output.lastLine ? 'Latest output ('+output.ageText+'): '+output.lastLine
      : 'Output '+output.bytesText+' ('+output.ageText+')';
  }

  function backgroundTasksModel(tasks, entry, nowMs, snapshotMs) {
    if (!Array.isArray(tasks)) return [];
    var serverClock = entry && typeof entry.server_now === 'number' ? entry.server_now : nowMs;
    if (Number.isSafeInteger(snapshotMs)) serverClock = Math.max(serverClock, snapshotMs);
    var serverNow = serverClock + Math.max(0, nowMs - (entry && entry.received_at || nowMs));
    return tasks.filter(function(t){return t && typeof t.id === 'string' && t.id;}).slice(0,128).map(function(t){
      var confirmed=t.confirmed_running === true && t.observation_state === 'confirmed_running'
        && t.source_status === 'available' && typeof t.confirmed_ms === 'number'
        && t.confirmed_ms <= serverNow && serverNow-t.confirmed_ms <= 30000;
      var observed=typeof t.observed_ms === 'number' && t.observed_ms <= serverNow ? t.observed_ms : null;
      var output=t.kind === 'monitor' ? streamedOutputModel(t.streamed_output, serverNow) : null;
      return { id:t.id, ...(output ? { output:output } : {}), description:typeof t.description === 'string' ? t.description : '',
        command:typeof t.command === 'string' ? t.command : '', kind:typeof t.kind === 'string' ? t.kind : 'background',
        ageText:typeof t.started_ms === 'number' ? formatAge(serverNow-t.started_ms) : '', confirmed:confirmed,
        observationText:confirmed ? 'Confirmed running' : 'Last observed'+(observed != null ? ' '+formatAge(serverNow-observed)+' ago' : '')
          +(t.source_status === 'unavailable' ? ' · source unavailable' : t.source_status === 'historical' ? ' · historical source' : ' · current state unconfirmed') };
    });
  }

  var mountedCloudBackgroundJobs = new WeakMap();
  function cloudMonitorJob(job) {
    return job?.kind === 'monitor' && job.source === 'native-code-cloud-background-census';
  }

  function cloudShellJob(job) {
    return job?.kind === 'shell' && job.source === 'native-code-cloud-background-census';
  }

  function cloudBackgroundJob(job) {
    return cloudMonitorJob(job) || cloudShellJob(job);
  }

  function withoutCloudBackgroundBody(job) {
    if (!cloudBackgroundJob(job)) return job;
    var view = Object.assign({}, job);
    delete view.command;
    delete view.description;
    if (view.streamed_output) {
      view.streamed_output = Object.assign({}, view.streamed_output);
      delete view.streamed_output.output;
      delete view.streamed_output.output_cut;
    }
    return view;
  }

  // Cloud background work uses the source lease and current census as its
  // confirmation clock. Join the feed and source views to the same Watch.
  function cloudBackgroundCensus(task, binding, entry, nowMs, childOnly) {
    var source = entry && entry.code_cache_source, lifecycle = entry && entry.lifecycle;
    if (!source || !lifecycle || !codeCloudOpenWorkerBinding(binding)
      || source.source_kind !== binding.source_kind || source.native_owner_source !== binding.native_owner_source
      || entry.task_id !== task.id || entry.provider !== 'claude' || entry.surface !== 'desktop'
      || entry.watch_execution_mode !== 'cloud' || !['working','done'].includes(entry.state)
      || entry.session_key !== binding.session_id || entry.watch_linked_at !== binding.linked_at
      || source.session_id !== binding.session_id || source.frontend_session_id !== binding.session_id
      || source.native_session_id !== binding.native_session_id || source.repository !== binding.repository
      || binding.native_turn_id && binding.native_turn_id !== source.native_turn_id
      || source.provider !== 'claude' || source.surface !== binding.surface || source.source !== 'local'
      || source.execution_mode !== 'cloud' || source.source_available !== true || source.lifecycle_available !== true
      || source.native_state !== entry.state || (childOnly ? entry.state !== 'working' : source.native_hold_policy !== 'hold-v2')
      || source.source_freshness !== 'native_stream_open' || source.source_scope !== 'native_code_cloud_open_stream'
      || source.source_integrity !== 'unsealed_stream_prefix'
      || source.background_lifecycle_available !== true || source.background_source_status !== 'available'
      || lifecycle.background_source_status !== 'available') return null;
    var census = lifecycle.background_census, tasks = lifecycle.background_tasks;
    var nativeCensus = source.background_census, nativeTasks = source.background_tasks;
    var observed = Date.parse(source.source_observed_at), linked = Date.parse(binding.linked_at), expires = source.lease_expires_at_ms;
    if (!Number.isFinite(observed) || !Number.isFinite(linked) || observed < linked
      || !Number.isSafeInteger(expires) || expires <= observed || expires - observed > 5000
      || !/^[a-f0-9]{64}$/.test(source.source_epoch || '') || !census || !nativeCensus
      || census.complete !== true || census.current !== true || census.connection_status !== 'connected'
      || !census.query_id || !census.sdk_session_id || !/^\d{1,20}$/.test(census.sequence || '')
      || !Number.isFinite(Date.parse(census.stated_at)) || Date.parse(census.stated_at) > observed
      || ['complete','current','connection_status','sequence','stated_at','query_id','sdk_session_id','count']
        .some(function (key) { return census[key] !== nativeCensus[key]; })
      || census.query_id !== source.native_turn_id || census.sdk_session_id !== source.sdk_session_id
      || !Array.isArray(tasks) || !Array.isArray(nativeTasks)
      || tasks.length < 1 || tasks.length > 128 || tasks.length !== census.count
      || nativeTasks.length !== census.count) return null;
    var clock = Math.max(nowMs, entry.server_now + Math.max(0, nowMs - entry.received_at));
    return { source:source, census:census, tasks:tasks, nativeTasks:nativeTasks,
      observed:observed, current:clock >= observed && clock < expires };
  }

  function ownedCloudBackgroundJob(job, census, kind, childOnly) {
    return job && typeof job.id === 'string' && job.id && typeof job.run_id === 'string' && job.run_id
      && typeof job.tool_use_id === 'string' && job.tool_use_id && !job.agent_id
      && (childOnly ? !!job.owning_child_id && !!job.parent_task_id : !job.owning_child_id)
      && job.source === 'native-code-cloud-background-census' && job.source_status === 'available'
      && job.kind === kind && job.state === 'running' && job.native_status === 'running'
      && job.query_id === census.query_id && job.launch_query_id === census.query_id && job.sdk_session_id === census.sdk_session_id
      && job.census_sequence === census.sequence && job.census_stated_at === census.stated_at;
  }

  function sameCloudBackgroundJob(job, native) {
    return native && ['run_id','tool_use_id','launch_query_id','query_id','sdk_session_id','census_sequence','census_stated_at',
      'state','native_status','source','source_status','kind','agent_id','owning_child_id','started_at']
      .every(function (key) { return native[key] === job[key]; });
  }

  function cloudMonitorBackground(snapshot, binding) {
    if (!snapshot) return null;
    var {source, census, tasks, nativeTasks, observed, current} = snapshot;
    var monitor = source.native_monitor;
    if (!monitor || monitor.contract !== 'native-code-monitor-current-census-v1'
      || monitor.scope !== 'complete-native-monitor-only-census' || monitor.source_epoch !== source.source_epoch
      || monitor.source_observed_at !== source.source_observed_at || census.sequence !== monitor.census_sequence
      || census.stated_at !== monitor.census_stated_at || !Array.isArray(monitor.tasks)
      || monitor.native_count !== census.count) return null;
    var running = monitor.tasks.filter(function (job) { return job && job.state === 'running'; });
    var seen = new Set();
    if (running.length !== census.count || !tasks.every(function (job) {
      if (!ownedCloudBackgroundJob(job,census,'monitor') || seen.has(job.id)) return false;
      seen.add(job.id);
      var member = running.find(function (value) { return value.task_id === job.id; });
      var native = nativeTasks.find(function (value) { return value && value.id === job.id; });
      return member && member.run_id === job.run_id && member.tool_use_id === job.tool_use_id
        && member.launch_query_id === job.launch_query_id && member.notification_id === null && member.notification_sequence === null
        && sameCloudBackgroundJob(job,native)
        && ['source','kind','request_id','event_id','native_sequence','stated_at','total_bytes','truncated']
          .every(function (key) { return native.streamed_output?.[key] === job.streamed_output?.[key]; });
    })) return null;
    var bodyAllowed = current && source.body_available === true && binding.stream_optin === true;
    return tasks.map(function (job) {
      var native = nativeTasks.find(function (value) { return value && value.id === job.id; });
      var view = Object.assign({}, job, { started_ms: Date.parse(job.started_at), observed_ms: observed,
        confirmed_running: current, observation_state: 'confirmed_running', confirmed_ms: observed });
      var sameBody = bodyAllowed && native.command === job.command && native.description === job.description
        && native.streamed_output?.output === job.streamed_output?.output
        && native.streamed_output?.output_cut === job.streamed_output?.output_cut;
      return sameBody ? view : withoutCloudBackgroundBody(view);
    });
  }

  function cloudShellBackground(snapshot, binding) {
    if (!snapshot?.current) return null;
    var {source, census, tasks, nativeTasks, observed} = snapshot;
    var job = tasks[0], native = nativeTasks[0], started = Date.parse(job.started_at);
    var resumed = source.native_parent_bash;
    var ownsResumedJob = source.native_query_available === false
      && resumed?.contract === 'native-code-resumed-parent-bash-v1'
      && resumed.source_epoch === source.source_epoch && resumed.source_observed_at === source.source_observed_at
      && resumed.query_id === census.query_id && resumed.sdk_session_id === census.sdk_session_id
      && resumed.task_id === job.id && resumed.run_id === job.run_id && resumed.tool_use_id === job.tool_use_id
      && resumed.census_sequence === census.sequence && resumed.census_stated_at === census.stated_at;
    if (source.native_monitor || source.native_hold_phase !== '1'
      || !(ownsResumedJob || source.native_query_available === true && !resumed)
      || source.host || source.remote_host || !source.native_turn_id || binding.native_turn_id !== source.native_turn_id
      || !source.session_id || !source.native_session_id || !source.repository || census.count !== 1
      || !ownedCloudBackgroundJob(job,census,'shell') || job.id !== native?.id
      || !sameCloudBackgroundJob(job,native) || job.task_type !== 'local_bash' || native.task_type !== job.task_type
      || !Number.isFinite(started) || started > observed) return null;
    var view = Object.assign({}, job, { started_ms:started, observed_ms:observed,
      confirmed_running:true, observation_state:'confirmed_running', confirmed_ms:observed });
    var sameBody = source.body_available === true && binding.stream_optin === true
      && native.command === job.command && native.description === job.description;
    return [sameBody ? view : withoutCloudBackgroundBody(view)];
  }

  function cloudChildShellBackground(snapshot, binding, entry) {
    if (!snapshot?.current) return null;
    var {source, census, tasks, nativeTasks, observed} = snapshot;
    var job = tasks[0], native = nativeTasks[0], started = Date.parse(job?.started_at);
    if (source.native_monitor || Object.hasOwn(source,'native_hold_policy') || Object.hasOwn(source,'native_hold_phase')
      || source.native_query_available !== true
      || source.host || source.remote_host || !source.native_turn_id || binding.native_turn_id !== source.native_turn_id
      || census.count !== 1 || !ownedCloudBackgroundJob(job,census,'shell',true) || job.id !== native?.id
      || !sameCloudBackgroundJob(job,native) || job.task_type !== 'local_bash' || native.task_type !== job.task_type
      || job.parent_task_id !== native.parent_task_id || !Number.isFinite(started) || started > observed
      || !Array.isArray(entry.agents)) return null;
    var lanes = entry.agents.filter(function (lane) { return lane?.id === job.owning_child_id; });
    var own = lanes[0]?.lifecycle;
    if (lanes.length !== 1 || lanes[0].state !== 'working' || !own || own.lifecycle_available !== true
      || own.source_kind !== source.source_kind || own.source_available !== true || own.source_epoch !== source.source_epoch
      || own.native_task_id !== job.parent_task_id || own.native_query_id !== census.query_id
      || own.sdk_session_id !== census.sdk_session_id) return null;
    var view = Object.assign({}, job, { started_ms:started, observed_ms:observed,
      confirmed_running:true, observation_state:'confirmed_running', confirmed_ms:observed });
    var sameBody = source.body_available === true && binding.stream_optin === true
      && native.command === job.command && native.description === job.description;
    return [sameBody ? view : withoutCloudBackgroundBody(view)];
  }

  function backgroundWithoutCloudCensus(tasks, entry) {
    if (!Array.isArray(tasks)) return tasks;
    var source = entry?.code_cache_source;
    var monitor = source?.surface === 'claude-code-desktop-cloud' ? source.native_monitor?.tasks : null;
    var native = source?.surface === 'claude-code-desktop-cloud' ? source.background_tasks : null;
    return tasks.filter(function (job) {
      return !cloudBackgroundJob(job) && !(job?.kind === 'monitor' && Array.isArray(monitor)
        && monitor.some(function (member) { return member?.task_id === job.id; }))
        && !(job?.kind === 'shell' && Array.isArray(native) && native.some(function (member) {
          return cloudShellJob(member) && member.id === job.id;
        }));
    });
  }

  function backgroundSummaryText(tasks, sourceStatus) {
    if (!tasks.length && sourceStatus === 'unavailable') return 'Background work unavailable';
    if (!tasks.length && sourceStatus === 'pending') return 'Checking background work';
    var running=tasks.filter(function(t){return t.confirmed;}).length, retained=tasks.length-running, parts=[];
    if(running) parts.push(running+' running');
    if(retained) parts.push(retained+' last observed');
    // A partial census still lists what it saw, but never reads as the complete set.
    if(parts.length && sourceStatus === 'unavailable') parts.push('list may be incomplete');
    return parts.join(' · ');
  }

  // A job's kind and age: the line the row's detail shows for it (its owner, on the routes that group by owner, is the group's heading).
  function backgroundMetaText(t) {
    return t.kind+(t.ageText ? ' · age '+t.ageText : '');
  }
  // A loop that only waits for something else (`until … pgrep`, `while … sleep`). Display-only guess: it labels the row, never the state.
  var WAITER_RE = /^\s*(until|while)\b[\s\S]*\b(pgrep|sleep)\b/;
  // The row's right-hand slot: a running job's age, otherwise when it was last seen (or how it ended).
  function backgroundRowMetaText(t) {
    return t.confirmed ? t.ageText || '' : String(t.observationText || '').replace(/^Last observed([^·]*?)(?: · .*)?$/, 'last observed$1');
  }
  function backgroundRowStateClass(t) {
    return 'lf-agent-state '+(!t.confirmed ? 'lf-bg-unconfirmed' : WAITER_RE.test(t.command || '') ? 'lf-bg-idle' : 'lf-agent-state-working');
  }
  // A pill segment's text, with the pulsing dot while anything is running.
  function setRunningSegment(doc, segment, text, running) {
    var dot = !!segment.firstChild && segment.firstChild.className === 'lf-pill-running-dot';
    if (segment.textContent === text && dot === running) return;
    while (segment.firstChild) segment.removeChild(segment.firstChild);
    if (running) segment.appendChild(el(doc, 'span', 'lf-pill-running-dot'));
    segment.appendChild(doc.createTextNode(text));
  }

  function backgroundTitle(tasks) {
    return tasks.map(function(t){return (t.description || 'Background work')+' · '+backgroundMetaText(t)+'\n'+t.observationText+(t.command ? '\n'+t.command : '')
      +(t.output ? '\nLatest output ('+t.output.ageText+(t.output.bytesText ? ', '+t.output.bytesText : '')+(t.output.cut ? ', newest part' : '')+')'
        +(t.output.lines.length ? ':\n'+t.output.lines.join('\n') : '') : '');}).join('\n\n');
  }

  // Native scheduled tasks bound to this conversation/thread (served lifecycle.native_schedules, lib/native_schedules.js):
  // the app's own task names, states and run times, each with its own observation time. Pending = active tasks; a
  // task whose state the reading no longer proves reads "state unknown", never pending.
  var CLOUD_CRON_SOURCE = 'claude-code-cloud-session-cron';
  var CLOUD_SEND_LATER_SOURCE = 'claude-code-cloud-session-send-later';
  function isCloudSchedule(source) { return source === CLOUD_CRON_SOURCE || source === CLOUD_SEND_LATER_SOURCE; }
  var NATIVE_SCHEDULE_SOURCES = { 'chatgpt-scheduled-tasks-cache': true, 'codex-heartbeat-automations': true, 'agy-schedule-steps': true,
    'grok-scheduler-updates': true, 'claude-cli-session-crons': true, 'code-browser-send-later': true, 'cowork-browser-send-later': true };
  var NATIVE_SCHEDULE_UNKNOWN = { run_due: ' (run due)', superseded_by_newer_list: ' (changed since observed)', no_next_run: ' (no next run)' };
  function isPluginSchedule(ns) { return ns?.source === 'claude-cli-session-crons' && ns.platform === 'claude-code-plugin'; }
  function isClaudeCliSchedule(ns) { return ns?.source === 'claude-cli-session-crons' && ns.platform === 'claude-cli'; }
  function nativeSchedulesModel(ns, nowMs) {
    if (!ns || typeof ns !== 'object' || NATIVE_SCHEDULE_SOURCES[ns.source] !== true || !Array.isArray(ns.tasks)) return null;
    var at = function (value) { var ms = typeof value === 'string' ? Date.parse(value) : NaN; return isFinite(ms) ? ms : null; };
    var lines = [], hasReportedNative = false;
    ns.tasks.forEach(function (task) {
      if (!task || typeof task.title !== 'string' || !task.title) return;
      var next = at(task.next_run_at) != null ? at(task.next_run_at) : at(task.run_at), last = at(task.last_run_at), seen = at(task.observed_at);
      if (isPluginSchedule(ns) && !(next > nowMs)) return;
      // A Code or Cowork browser session's scheduled message (code-/cowork-browser-send-later) wakes the session itself: "wakes at" its own
      // receipt's time, or "scheduled" with no time when the receipt was not disclosed (body opt-in off).
      var wake = ns.source === 'code-browser-send-later' || ns.source === 'cowork-browser-send-later';
      var text = task.title + ' · ' + (wake && task.native_state === 'unknown' && task.state_reason === 'no_next_run' ? 'scheduled (time not stated)'
        : task.native_state === 'active' ? (next != null ? (wake ? 'wakes at ' : 'next ') + formatLocalTime(next, nowMs, false) : 'scheduled')
        : task.native_state === 'completed' ? 'completed' + (last != null ? ', last ran ' + formatLocalTime(last, nowMs, false) : '')
          : task.native_state === 'paused' ? 'paused' : 'state unknown' + ((ns.source === 'claude-cli-session-crons' && task.state_reason === 'no_next_run' ? ' (next run not stated)' : NATIVE_SCHEDULE_UNKNOWN[task.state_reason]) || ''));
      if (ns.source === 'claude-cli-session-crons' && task.state_reason === 'reported_next_run') {
        var reportedAt = at(task.next_run_reported_at);
        var namedSource = Object.prototype.hasOwnProperty.call(task, 'next_run_report_source');
        var reportSource = namedSource ? task.next_run_report_source : 'CronList';
        if (next == null || reportedAt == null || seen == null
          || (namedSource && reportSource !== 'ScheduleWakeup')
          || reportedAt > seen || (reportSource === 'ScheduleWakeup' && next <= seen)
          || new Date(next).toISOString() !== task.next_run_at
          || new Date(reportedAt).toISOString() !== task.next_run_reported_at
          || new Date(seen).toISOString() !== task.observed_at) return;
        hasReportedNative = true;
        text = task.title + ' · state unknown · native reported next ' + task.next_run_at
          + ' (' + reportSource + ' observed ' + task.next_run_reported_at + '; session list observed ' + task.observed_at + ')';
        lines.push(text);
      } else lines.push(seen != null ? text + ' (observed ' + formatLocalTime(seen, nowMs, false) + ')' : text);
    });
    if (!lines.length) return null;
    var pending = Number.isSafeInteger(ns.pending_count) && ns.pending_count > 0 ? ns.pending_count : 0;
    var summary = pending ? (pending === 1 ? '1 scheduled task' : pending + ' scheduled tasks')
      : (lines.length === 1 ? 'Scheduled task' : lines.length + ' scheduled tasks');
    var reportedNative = hasReportedNative;
    var model = { pendingCount: pending, text: summary + ': ' + lines[0], title: (ns.source === 'claude-cli-session-crons' ? (reportedNative
      ? 'Native session list and reported next-run observation; current state not stated; excludes durable project jobs.\n'
      : 'Native session list observation; current state and next run not stated; excludes durable project jobs.\n') : '') + lines.join('\n') };
    if (reportedNative) model.reportedNativeTime = true;
    return model;
  }

  // ---- Kaj's indicator display (docs/MAINTENANCE.md "How the indicators display", 2026-11-09) ----
  // Wired on the routes refreshed under hold-v2, and only there (groupedIndicatorRoute): Claude Code in the browser (a claude.ai /code
  // page) and Claude Cowork in the browser (a /chat or /cowork page bound to its workspace session): a browser_chat watch of provider
  // claude, surface code or cowork, not over SSH; ChatGPT Work cloud's browser route and Codex CLI and Codex Desktop, local and SSH
  // (both below). Every other route's row keeps its own display (the background button, its job list, the scheduled-task line).
  //   collapsed  one total for background work ("3 running") and the soonest pending wake-up with the number scheduled
  //              ("next 14:30 · 3 scheduled"; "3 scheduled" while no pending wake-up states its time);
  //   expanded   every job and every wake-up under the agent that owns it: "Parent agent", or the sub-agent by its lane's name, and
  //              an item whose source states no owner under "This conversation"; wake-ups soonest first, a recurring one marked
  //              repeating.
  // The owner each item states: a job its launching call (tool_use_id), whose record states the lane: a sub-agent's (owning_child_id)
  // or the parent's (none); a job naming no launching call states none. A wake-up its send_later call, always in the records on these
  // two routes: a sub-agent's (owning_child_id) or the parent's. The row's state never depends on these counts.
  // ChatGPT Work cloud on its browser route (chatgpt-work-cloud-browser: a chatgpt.com Work-tab conversation, its ChatGPT browser watch
  // stamped with its page record's Work origin 'tpp', as lib/watch_attribution.js isChatGptWorkCloudBrowserWatch reads it) is wired to
  // the same display. What it can show there: the page keeps the parent's exchange open through its sub-agents and background work, so
  // they are the row's own Working; it has no running list and no schedule source (a fired check-in is a new final message Chat Watch
  // sees only when the page reads its record again), so the route serves no background_tasks or native_schedules and the display shows
  // no "N running" and no "next" line (the no-running-list and no-schedule-source rules; no hold is added).
  // Codex CLI (surface cli) and Codex Desktop (surface desktop), each on its local and its SSH route (an ide_agent watch of provider
  // codex, local execution; not ChatGPT Work local, the Cursor plugin, Chrome or Codex Desktop Cloud), take the display too. Their
  // census (lib/codex_background_tasks.js, codex-rollout) states each job's owner by the rollout it was launched in: a job a sub-agent
  // launched names that sub-agent's thread (agent_id, the same id as its lane), and a job in the parent's own rollout names its
  // launching exec call (launch_call_id) and no agent: the parent's. Their wake-ups are the Codex heartbeat automations of the
  // parent's own thread (codex-heartbeat-automations: target_thread_id is the watched root), so each is the parent's, and one whose
  // RRULE states a recurrence is marked repeating; a route with no schedule source (Codex CLI, Desktop over SSH) shows no "next" line.
  // Claude Code CLI (the terminal `claude` program), on its local and its SSH route (claudeCodeCliBinding: an ide_agent watch of
  // provider claude, surface 'cli' as lib/claude_tracker.js normalizeClaudeSurface stamps the transcript entrypoint cli/sdk-cli, no
  // source_kind, not cloud; not Desktop, the plug-in, Desktop Cloud, Cowork, the browser routes or Claude in Chrome), takes the display
  // too. Its jobs are the shared Claude reader's (lib/claude_background_tasks.js), the same served shape as Claude Desktop's: a job
  // launched by a sub-agent's own hook names that sub-agent (agent_id, its lane's id); a job launched by the parent's hook or read from
  // the parent's own transcript (sidechain records are skipped there) names none: the parent's (indicatorJobOwner). Its wake-ups are
  // the native session cron list an owned root Stop observes (lib/claude_native_schedules.js, platform claude-cli). That list states
  // no owner, so a wake-up is the parent's only when its next run was reported by the parent's own CronCreate/ScheduleWakeup call
  // (state_reason reported_next_run, bound to root hooks by the reader); the rest go under "This conversation". Over SSH the reader
  // serves the same list from the bound host's own remote_host-stamped hooks (host and execution_route 'ssh'); a schedule naming
  // another host or no route is dropped, as on Desktop's SSH route.
  // Antigravity CLI and app, local (agyIndicatorBinding, 2026-11-24), take the display too: their census lists the watched conversation's
  // own jobs (the parent's) and each sub-agent's jobs read from that sub-agent's own DB (owning_child_id, its lane's id).
  var INDICATOR_PARENT = 'Parent agent', INDICATOR_CONVERSATION = 'This conversation', INDICATOR_SUBAGENT = 'Sub-agent';
  function chatgptWorkCloudBrowserBinding(binding) {
    return !!binding && binding.kind === 'browser_chat' && binding.provider === 'chatgpt' && (!binding.surface || binding.surface === 'chat')
      && binding.chatgpt_conversation_origin === 'tpp';
  }
  // Codex CLI or Codex Desktop, local (mirrors lib/live_feed_stats.js platformIdForWatch 'codex' / 'codex-desktop' for the
  // two surfaces their sessions stamp).
  function codexCliDesktopBinding(binding) {
    return !!binding && binding.kind === 'ide_agent' && binding.provider === 'codex' && (binding.surface === 'cli' || binding.surface === 'desktop')
      && (!binding.execution_mode || binding.execution_mode === 'local') && !isChatGptWorkLocalBinding(binding)
      && ((!binding.source || binding.source === 'local') && !binding.host && !binding.remote_host);
  }
  function claudeDesktopBinding(binding) {
    return !!binding && binding.kind === 'ide_agent' && binding.provider === 'claude'
      && (binding.surface === 'desktop' || binding.surface === 'claude-code-desktop')
      && !binding.source_kind && (binding.source === 'local' && (!binding.execution_mode || binding.execution_mode === 'local')
          && !binding.host && !binding.remote_host);
  }
  function claudeDesktopCoworkBinding(binding) {
    return !!binding && binding.kind === 'ide_agent' && binding.provider === 'claude_cowork' && binding.surface === 'desktop'
      && binding.execution_mode === 'cloud' && binding.source === 'local' && !binding.host && !binding.remote_host
      && binding.source_kind === 'claude-desktop-cowork-chrome' && /^cse_[A-Za-z0-9]{1,160}$/.test(binding.session_id || '');
  }
  function desktopCoworkFeedForWatch(task, entry, binding) {
    return claudeDesktopCoworkBinding(binding) && binding.native_source_state === 'observed'
      && entry?.task_id === task.id
      && entry.provider === 'claude' && entry.surface === 'desktop' && entry.session_key === binding.session_id
      && !!binding.linked_at && entry.watch_linked_at === binding.linked_at && entry.lifecycle?.source_available === true
      && entry.lifecycle.source_kind === binding.source_kind;
  }
  function desktopCoworkTextForWatch(task, entry, binding) {
    return desktopCoworkFeedForWatch(task, entry, binding)
      && binding.stream_optin === true && !!entry.lifecycle.desktop_cowork_history_epoch;
  }
  function desktopCoworkHistoryPrompt(task, entry, binding, events) {
    if (!desktopCoworkTextForWatch(task, entry, binding)
      || entry.turn_id !== (binding.desktop_cowork_turn_ordinal ?? 0)) return null;
    var body = entry.lifecycle.desktop_cowork_prompt;
    if (body?.query !== binding.native_turn_id || typeof body?.text !== 'string'
      || body.text.length <= 200 || body.text.length > 4000) return null;
    var owner = binding.session_id + ':' + binding.linked_at + ':local';
    var preview = body.text.slice(0, 200).replace(/[\r\n\t]+/g, ' ');
    var roots = events.filter(function (event) {
      return event?.kind === 'prompt' && event.prompt_origin === 'human' && !event.agent_id
        && event.source_kind === binding.source_kind && event.cowork_binding === owner
        && event.cowork_session === binding.session_id && event.cowork_query === body.query
        && event.cowork_event_id === body.query && event.manual !== true && event.source == null
        && event.generated_source_revoked !== true && event.history_only !== true && event.text === preview;
    });
    return roots.length === 1 ? { text: body.text, event: roots[0] } : null;
  }
  function desktopCoworkHistoryEvents(events, task, entry, binding, agentId = null) {
    if (!claudeDesktopCoworkBinding(binding)) return events;
    if (!desktopCoworkTextForWatch(task, entry, binding)) {
      return events.flatMap(function (event) {
        if (event?.source_kind !== binding.source_kind) return [event];
        if (event.history_only === true) return [];
        var safe = Object.assign({}, event);
        ['text','full_prompt','detail','command','justification','questions','answers','items','active'].forEach(function (key) {
          delete safe[key];
        });
        return [safe];
      });
    }
    var owner = binding.session_id + ':' + binding.linked_at + ':local';
    var starts = new Map(), results = new Map();
    events.forEach(function (event) {
      if (!event || (event.agent_id || null) !== agentId || event.manual === true || event.source != null || event.generated_source_revoked === true
        || event.source_kind !== binding.source_kind || event.cowork_binding !== owner
        || event.cowork_session !== binding.session_id || !event.cowork_query || !event.cowork_event_id
        || !event.cowork_tool_id || !event.name || !/^\d{1,20}$/.test(event.cowork_seq || '')) return;
      if (agentId && (event.cowork_native_task_tool_id !== agentId || !event.cowork_native_task_id
        || !event.cowork_native_sdk_session || !event.cowork_native_task_started_sequence)) return;
      var key = JSON.stringify([event.cowork_query, event.cowork_tool_id]);
      var start = event.kind === 'tool_start' && event.cowork_part === 'start:' + event.cowork_tool_id;
      var end = event.kind === 'tool_end' && event.cowork_part === 'end:' + event.cowork_tool_id;
      var map = start ? starts : end ? results : null;
      if (map) map.set(key, map.has(key) ? null : event);
    });
    var details = new Map();
    starts.forEach(function (start, key) {
      var result = results.get(key);
      if (start && result && start.name === result.name && result.cowork_event_id !== start.cowork_event_id
        && (!agentId || result.cowork_native_task_id === start.cowork_native_task_id
          && result.cowork_native_sdk_session === start.cowork_native_sdk_session
          && result.cowork_native_task_started_sequence === start.cowork_native_task_started_sequence)
        && BigInt(result.cowork_seq) > BigInt(start.cowork_seq) && typeof result.detail === 'string' && result.detail) {
        details.set(start, [start.detail, 'Result: ' + result.detail].filter(Boolean).join('\n'));
      }
    });
    return details.size ? events.map(function (event) {
      return details.has(event) ? Object.assign({}, event, { detail: details.get(event) }) : event;
    }) : events;
  }
  function withoutDesktopCoworkScheduleBody(schedule) {
    if (schedule?.source !== 'cowork-browser-send-later' || !Array.isArray(schedule.tasks)) return null;
    return { source: schedule.source, tasks: schedule.tasks.filter(Boolean).map(function (task) {
      return { task_id: task.task_id, title: 'Scheduled message', native_state: 'unknown',
        state_reason: 'no_next_run', owning_child_id: task.owning_child_id };
    }) };
  }
  function claudePluginIndicatorBinding(binding) {
    return !!binding && binding.kind === 'ide_agent' && binding.provider === 'claude' && binding.surface === 'plugin'
      && !binding.source_kind && (binding.source === 'local' && !binding.host && !binding.remote_host
          && (!binding.execution_mode || binding.execution_mode === 'local'));
  }
  // Claude Code CLI, local or over SSH (lib/live_feed_stats.js platformIdForWatch 'claude-code' for the one surface its sessions stamp).
  function claudeCodeCliBinding(binding) {
    return !!binding && binding.kind === 'ide_agent' && binding.provider === 'claude' && binding.surface === 'cli'
      && !binding.source_kind && (binding.source === 'local' && !binding.host && !binding.remote_host
          && (!binding.execution_mode || binding.execution_mode === 'local'));
  }
  // Antigravity CLI and app (agy-cli, agy-app), local: an ide_agent watch of provider gemini whose transcript binding lies in the CLI
  // root (~/.gemini/antigravity-cli) or the app's shared root (~/.gemini/antigravity; not the plug-in, which shares that root). Their
  // census (lib/agy_background_tasks.js, native-db-step) reads the watched conversation's own DB and each sub-agent's own DB: a
  // sub-agent's job names that sub-agent (owning_child_id, its conversation id, the id of its lane), the watched conversation's job
  // names none and carries the watch's own session: the parent's. Wake-ups use the same owner grouping.
  function agyIndicatorBinding(binding) {
    if (!binding || binding.kind !== 'ide_agent' || ['gemini', 'gemini_cli'].indexOf(binding.provider) < 0
      || binding.source && binding.source !== 'local' || binding.host || binding.remote_host) return false;
    var p = String(binding.transcript_path || '');
    return /\/\.gemini\/antigravity-cli\/brain\//.test(p) || /\/\.gemini\/antigravity\/brain\//.test(p) && binding.surface !== 'plugin';
  }
  function agyJobOwner(job, binding) {
    if (!job || job.source !== 'native-db-step' || job.kind !== 'shell' || typeof job.session_id !== 'string' || !job.session_id) return {};
    if (typeof job.owning_child_id === 'string' && job.owning_child_id) return job.session_id === job.owning_child_id ? { lane: job.owning_child_id } : {};
    return job.session_id === binding.session_id ? { parent: true } : {};
  }
  function grokIndicatorBinding(binding) {
    return !!binding && binding.kind === 'ide_agent' && binding.provider === 'grok' && !!binding.session_id && !!binding.session_dir
      && (!binding.source || binding.source === 'local') && !binding.host && !binding.remote_host;
  }
  function grokJobOwner(job, binding) {
    if (job.source !== 'grok-updates' || job.session_id !== binding.session_id || job.source_host || !job.launch_call_id) return {};
    return job.owning_child_id ? { lane: job.owning_child_id } : { parent: true };
  }
  var AGY_ENDED_JOB_STATES = { finished: 'Finished', cancelled: 'Cancelled', error: 'Failed', cleared: 'Cleared', interrupted: 'Interrupted' };
  function agyEndedJobModels(tasks, binding) {
    if (!Array.isArray(tasks)) return [];
    return tasks.flatMap(function(job) {
      if (job?.kind !== 'shell' || !Object.prototype.hasOwnProperty.call(AGY_ENDED_JOB_STATES, job.terminal_status)) return [];
      var child = job.owning_child_id, owner = child || binding.session_id;
      var prefix = owner + '/task-';
      if (!owner || typeof job.id !== 'string' || !job.id.startsWith(prefix) || !/^\d+$/.test(job.id.slice(prefix.length))) return [];
      var exitCode = Number.isSafeInteger(job.exit_code) ? job.exit_code : null;
      return [{ id: job.id, kind: job.kind, terminalStatus: job.terminal_status, exitCode: exitCode,
        owner: child ? { lane: child } : { parent: true },
        observationText: AGY_ENDED_JOB_STATES[job.terminal_status] + (exitCode == null ? '' : ' · Exit code ' + exitCode) }];
    });
  }
  function groupedIndicatorRoute(binding) {
    return !!binding && (binding.kind === 'browser_chat' && (binding.provider === 'claude' && (binding.surface === 'code' || binding.surface === 'cowork')
      || chatgptWorkCloudBrowserBinding(binding)) && binding.source !== 'ssh' && !binding.host && !binding.remote_host
      || codexCliDesktopBinding(binding) || claudeDesktopBinding(binding) || claudeDesktopCoworkBinding(binding)
      || claudePluginIndicatorBinding(binding)
      || claudeCodeCliBinding(binding) || agyIndicatorBinding(binding) || grokIndicatorBinding(binding));
  }
  function codeCloudOpenWorkerBinding(binding) {
    return !!binding && binding.kind === 'ide_agent' && binding.provider === 'claude'
      && binding.surface === 'claude-code-desktop-cloud' && binding.execution_mode === 'cloud'
      && binding.source === 'local' && !binding.host && !binding.remote_host
      && binding.source_kind === 'claude-code-cloud-native-cache' && binding.native_owner_source === 'open-worker';
  }

  function currentCloudSchedule(task, binding, entry, schedule, nowMs) {
    var source = entry && entry.code_cache_source, item = schedule.tasks?.[0];
    var sendLater = schedule.source === CLOUD_SEND_LATER_SOURCE;
    var scheduleState = entry?.state === 'working' || (sendLater && entry?.state === 'done');
    if (!codeCloudOpenWorkerBinding(binding) || binding.stream_optin !== true || !source || !item
      || entry.task_id !== task.id || !scheduleState || entry.session_key !== binding.session_id
      || entry.watch_execution_mode !== 'cloud' || entry.watch_linked_at !== binding.linked_at
      || source.session_id !== binding.session_id || source.frontend_session_id !== binding.session_id
      || source.native_session_id !== binding.native_session_id || source.repository !== binding.repository
      || source.source_kind !== binding.source_kind || source.native_owner_source !== binding.native_owner_source
      || source.native_turn_id !== binding.native_turn_id || source.native_state !== entry.state
      || source.source_available !== true || source.lifecycle_available !== true || source.body_available !== true
      || !isCloudSchedule(schedule.source) || schedule.platform !== 'claude-code-desktop-cloud'
      || schedule.binding !== (sendLater ? 'native-session-send-later-receipt' : 'native-session-cron-receipt') || schedule.account_binding !== 'session-store'
      || schedule.pending_count !== 0 || schedule.tasks.length !== 1 || item.title !== (sendLater ? 'Scheduled message' : 'Session one-shot')
      || item.native_state !== 'unknown' || item.state_reason !== 'reported_next_run'
      || item.next_run_report_source !== (sendLater ? 'send_later' : 'CronCreate') || item.executor !== 'cloud' || item.one_shot !== true
      || item.thread_mode !== 'session' || item.observed_at !== schedule.observed_at
      || item.next_run_reported_at !== schedule.observed_at || !(sendLater ? /^[a-f0-9]{16}$/ : /^[a-f0-9]{8}$/).test(item.task_id)) return null;
    var now = Math.max(nowMs, (entry.server_now || nowMs) + Math.max(0, nowMs - (entry.received_at || nowMs)));
    return Date.parse(item.observed_at) <= Date.parse(source.source_observed_at)
      && Date.parse(item.next_run_at) > now && source.lease_expires_at_ms > now ? schedule : null;
  }
  // The owner a served job states: { lane } (a sub-agent lane's id), { parent: true }, or {} (none stated). The browser routes' census
  // names the launching call (tool_use_id) and, for a sub-agent's, its lane (owning_child_id); the Codex census names the launching
  // rollout (agent_id for a sub-agent's thread, none for the parent's own rollout) and the launching exec call (launch_call_id).
  function indicatorJobOwner(r, lanes) {
    if (typeof r.owning_child_id === 'string' && r.owning_child_id) return { lane: r.owning_child_id };
    if (typeof r.tool_use_id === 'string' && r.tool_use_id) return { parent: true };
    if (r.kind === 'shell' && r.launch_sha256 && typeof r.tool_id === 'string'
      && ['native-launch', 'native-process'].includes(r.source)) {
      if (typeof r.agent_id !== 'string' || !r.agent_id) return { parent: true };
      var alias = typeof r.owner_task_tool_id === 'string' && !lanes.some(function (lane) { return lane && lane.id === r.agent_id; })
        && lanes.find(function (lane) { return lane && lane.id === r.owner_task_tool_id; });
      return { lane: alias ? alias.id : r.agent_id };
    }
    if (r.source === 'codex-rollout') {
      if (typeof r.agent_id === 'string' && r.agent_id) return { lane: r.agent_id };
      if (typeof r.launch_call_id === 'string' && r.launch_call_id) return { parent: true };
    }
    if (r.session_id && (r.source === 'hook' || r.source === 'process' || r.source === 'transcript')) {
      if (typeof r.agent_id === 'string' && r.agent_id) return { lane: r.agent_id };
      if (r.kind === 'shell' || r.kind === 'monitor') return { parent: true };
    }
    return {};
  }
  function claudePluginJobOwner(job, task, binding, entry) {
    var host = '';
    if (entry?.task_id !== task.id || entry.provider !== 'claude' || entry.surface !== 'plugin'
      || !binding.session_id || entry.session_key !== binding.session_id || job.session_id !== binding.session_id
      || !binding.linked_at || binding.linked_at !== entry.watch_linked_at || (entry.lifecycle?.remote_host || '') !== host
      || job.source_host !== host || !['hook', 'process', 'transcript'].includes(job.source)
      || !['shell', 'monitor'].includes(job.kind)) return {};
    if (typeof job.agent_id === 'string' && job.agent_id) {
      var owners = (entry.agents || []).filter(function (child) { return child && child.id === job.agent_id; });
      return owners.length === 1 ? { lane: job.agent_id } : {};
    }
    return job.launch_owner_observed === true && job.agent_id === '' ? { parent: true } : {};
  }
  // Claude Code CLI (local and SSH): a job names its owner only when its launch row states the sub-agent
  // (agent_id of a child this row knows). The CLI reader serves a parent launch and a job seen only in a
  // Stop's background_tasks identically ({source:'hook', agent_id:''}), so neither is credited to the
  // parent; both stand under "This conversation" (review batch-01 F4, 2026-11-16).
  function claudeCliJobOwner(job, entry) {
    if (!job || !['hook', 'process', 'transcript'].includes(job.source) || !['shell', 'monitor'].includes(job.kind)) return {};
    if (typeof job.agent_id !== 'string' || !job.agent_id) return {};
    var owners = (entry && entry.agents || []).filter(function (child) { return child && child.id === job.agent_id; });
    return owners.length === 1 ? { lane: job.agent_id } : {};
  }
  // The pending wake-ups a row's native_schedules states, soonest first (a wake-up stating no time after those that do, in served order).
  function indicatorWakesModel(ns, nowMs) {
    if (!ns || typeof ns !== 'object' || NATIVE_SCHEDULE_SOURCES[ns.source] !== true && !isCloudSchedule(ns.source)
      || !Array.isArray(ns.tasks)) return [];
    var at = function (value) { var ms = typeof value === 'string' ? Date.parse(value) : NaN; return isFinite(ms) ? ms : null; };
    var wakes = [];
    ns.tasks.forEach(function (task, index) {
      if (!task || typeof task.title !== 'string' || !task.title || (task.native_state !== 'active' && task.native_state !== 'unknown')) return;
      var pluginReport = isPluginSchedule(ns), cliSchedule = isClaudeCliSchedule(ns);
      var nativeReport = (pluginReport || cliSchedule || ns.source === 'claude-cli-session-crons' && ns.platform === 'claude-code-desktop'
        || isCloudSchedule(ns.source))
        && task.state_reason === 'reported_next_run' && (pluginReport ? task.one_shot === true && task.executor === 'local'
          && task.next_run_report_source === undefined
          // Claude Code CLI: a CronList report names no source; an anchored ScheduleWakeup report names its own (nativeSchedulesModel).
          : cliSchedule ? !Object.prototype.hasOwnProperty.call(task, 'next_run_report_source') || task.next_run_report_source === 'ScheduleWakeup'
          : ns.source === CLOUD_SEND_LATER_SOURCE
            ? task.next_run_report_source === 'send_later' : ['CronCreate', 'ScheduleWakeup'].includes(task.next_run_report_source))
        && at(task.next_run_reported_at) != null && at(task.observed_at) != null
        && at(task.next_run_reported_at) <= at(task.observed_at) && at(task.next_run_at) > nowMs;
      if (pluginReport && !nativeReport) return;
      var next = task.native_state === 'active' || nativeReport
        ? (at(task.next_run_at) != null ? at(task.next_run_at) : at(task.run_at)) : null;
      var timeText = next != null ? (nativeReport ? 'native reported next ' : 'wakes at ') + formatLocalTime(next, nowMs, false)
        : task.state_reason === 'no_next_run' || task.native_state === 'active' ? 'scheduled (time not stated)'
          : 'state unknown' + (NATIVE_SCHEDULE_UNKNOWN[task.state_reason] || '');
      var repeating = task.one_shot === false;
      var wake = { id: typeof task.task_id === 'string' ? task.task_id : 'wake-' + index, title: task.title, nextMs: next, order: index,
        repeating: repeating, owningChildId: typeof task.owning_child_id === 'string' && task.owning_child_id ? task.owning_child_id : null,
        // An AGY schedule timer keeps the time it was observed, as its earlier scheduled-task line stated it (nativeSchedulesModel).
        metaText: timeText + (repeating ? ' · repeating' : '')
          + (ns.source === 'agy-schedule-steps' && at(task.observed_at) != null ? ' (observed ' + formatLocalTime(at(task.observed_at), nowMs, false) + ')' : '') };
      // The Claude Code CLI session cron list states no owner: only the parent's own reported call names the parent.
      if (cliSchedule && task.state_reason !== 'reported_next_run') wake.ownerUnstated = true;
      wakes.push(wake);
    });
    return wakes.sort(function (a, b) {
      if (a.nextMs != null && b.nextMs != null && a.nextMs !== b.nextMs) return a.nextMs - b.nextMs;
      if ((a.nextMs != null) !== (b.nextMs != null)) return a.nextMs != null ? -1 : 1;
      return a.order - b.order;
    });
  }
  // The collapsed total for background work: "3 running" for the jobs the census confirms running, "N last observed" for those it
  // last saw but cannot confirm now (a hidden page, a lost source), as the row's census summary states them; its source's own state
  // where it lists none.
  function indicatorBackgroundText(jobs, sourceStatus) {
    if (!jobs.length) return sourceStatus === 'unavailable' ? 'Background work unavailable' : sourceStatus === 'pending' ? 'Checking background work' : '';
    var running = jobs.filter(function (t) { return t && t.confirmed; }).length, retained = jobs.length - running, parts = [];
    if (running) parts.push(running + ' running');
    if (retained) parts.push(retained + ' last observed');
    if (sourceStatus === 'unavailable') parts.push('list may be incomplete');
    return parts.join(' · ');
  }
  // The collapsed wake-up line: the soonest pending wake-up's time and the number scheduled.
  function indicatorWakeText(wakes, nowMs, agySchedule) {
    var count = Number.isSafeInteger(agySchedule?.pending_count) ? agySchedule.pending_count : wakes.length;
    var incomplete = agySchedule?.source_status === 'incomplete';
    if (!count) return incomplete ? 'Schedule list incomplete' : wakes.length ? 'Schedule state unknown' : '';
    var soonest = null;
    wakes.forEach(function (w) { if (w.nextMs != null && (soonest == null || w.nextMs < soonest)) soonest = w.nextMs; });
    return (soonest != null ? 'next ' + formatLocalTime(soonest, nowMs, false) + ' · ' : '') + count + ' scheduled'
      + (incomplete ? ' · list incomplete' : '');
  }
  // Every job and wake-up under its owner: the parent first, then each sub-agent in the row's own lane order (a lane the row does not
  // list after them, as "Sub-agent"), then "This conversation" for what states no owner. Groups with nothing in them are left out.
  function indicatorGroupsModel(jobs, served, wakes, agents, jobOwner = indicatorJobOwner) {
    var lanes = Array.isArray(agents) ? agents : [], raw = new Map(), groups = [], byKey = {};
    (Array.isArray(served) ? served : []).forEach(function (t) { if (t && typeof t.id === 'string') raw.set(t.id, t); });
    var group = function (key, label) { if (!byKey[key]) { byKey[key] = { key: key, label: label, jobs: [], wakes: [] }; groups.push(byKey[key]); } return byKey[key]; };
    var laneGroup = function (id) {
      for (var i = 0; i < lanes.length; i++) if (lanes[i] && lanes[i].id === id) return group('lane:' + id, lanes[i].name || 'Subagent ' + (i + 1));
      return group('lane:' + id, INDICATOR_SUBAGENT);
    };
    group('parent', INDICATOR_PARENT);
    lanes.forEach(function (lane) { if (lane && typeof lane.id === 'string') laneGroup(lane.id); });
    jobs.forEach(function (t) {
      var owner = t.owner || jobOwner(raw.get(t.id) || {}, lanes);
      var target = owner.lane ? laneGroup(owner.lane) : owner.parent ? byKey.parent : group('conversation', INDICATOR_CONVERSATION);
      target.jobs.push(t);
    });
    wakes.forEach(function (w) {
      (w.owningChildId ? laneGroup(w.owningChildId) : w.ownerUnstated ? group('conversation', INDICATOR_CONVERSATION) : byKey.parent).wakes.push(w);
    });
    var conversation = byKey.conversation;
    return groups.filter(function (g) { return g !== conversation && (g.jobs.length || g.wakes.length); })
      .concat(conversation && (conversation.jobs.length || conversation.wakes.length) ? [conversation] : []);
  }
  // The collapsed line on the card's toggle: the background total and the wake-up line, each where it has something to say.
  function indicatorSummaryText(indicators) {
    return [indicators.backgroundText, indicators.wakeText].filter(Boolean).join(' · ');
  }
  // The toggle's title: each owner's heading over its jobs (each as backgroundTitle states one) and its wake-ups, as the list shows them.
  function indicatorTitle(indicators) {
    return indicators.groups.map(function (g) {
      var parts = [];
      if (g.jobs.length) parts.push(backgroundTitle(g.jobs));
      if (g.wakes.length) parts.push(g.wakes.map(function (w) { return w.title + ' · ' + w.metaText; }).join('\n'));
      return g.label + '\n' + parts.join('\n\n');
    }).join('\n\n');
  }

  // Aggregate sub-agent lane label. done === null means the channel gives no per-child completion
  // (cursor_cli spawn count) → "N subagents spawned"; otherwise "N subagents · M done".
  function subagentSummaryText(summary) {
    var count = summary && typeof summary.count === 'number' ? summary.count : 0;
    var noun = count === 1 ? ' subagent' : ' subagents';
    if (summary && (summary.done === null || typeof summary.done !== 'number')) {
      return count + noun + ' spawned';
    }
    return count + noun + ' · ' + summary.done + ' done';
  }

  /**
   * The coral strip's headline: STOPPED — {N QUESTIONS | QUESTION | PERMISSION | NEEDS INPUT}.
   * `NEEDS INPUT` is the honest fallback when the gate kind is unknown (matches the generic pill).
   */
  function stoppedLabel(gateKind, questionCount) {
    if (gateKind === 'permission') return 'PERMISSION';
    if (gateKind === 'question') {
      return questionCount > 1 ? questionCount + ' QUESTIONS' : 'QUESTION';
    }
    return 'NEEDS INPUT';
  }

  /* ------------------------------------------------------------------ event picking */

  function latestNativeTodo(events) {
    var value = null;
    for (var i = 0; i < (events || []).length; i++) {
      var event = events[i];
      if (event && event.kind === 'todo' && event.native_todo_source !== 'agy-app-native-plan') value = event;
      else if (event && event.kind === 'meta' && event.native_todo_cleared === true && value) {
        var genericOwned = typeof event.native_todo_source === 'string' && !!event.native_todo_source
          && typeof event.native_todo_query_id === 'string' && !!event.native_todo_query_id
          && event.native_todo_source === value.native_todo_source
          && event.native_todo_query_id === value.native_todo_query_id;
        if (genericOwned) value = null;
      }
    }
    return value;
  }


  // The most recent gate is not necessarily the unanswered one: async Codex
  // cards can overlap and be answered out of order while a permission is open.
  // A gate a later gate_answered/stop closed is never the open one either: an AGY
  // permission wait is served as row state + gate_kind with no gate_open of its own,
  // so the turn's earlier, answered question must not stand in for it.
  // The newest still-open gate of a blocked child lane (a child's gate served on its parent): the gate_open in that lane's
  // own events with no later gate_answered / closure of its own. The parent card shows what is blocking it now.
  function openChildGate(entry) {
    var agents = entry && Array.isArray(entry.agents) ? entry.agents : [];
    var best = null;
    for (var a = 0; a < agents.length; a++) {
      var lane = agents[a];
      if (!lane || lane.state !== 'blocked') continue;
      var open = null;
      var evs = Array.isArray(lane.events) ? lane.events : [];
      for (var i = 0; i < evs.length; i++) {
        var e = evs[i];
        if (!e || !lane.id || e.agent_id !== lane.id) continue;
        if (e.kind === 'gate_open') open = e;
        else if (e.kind === 'gate_answered' || e.kind === 'gate_closed' || e.kind === 'stop' || e.async_question_closed) open = null;
      }
      if (open && (!best || (open.t || 0) >= (best.t || 0))) best = open;
    }
    return best;
  }

  function isSessionAttentionGate(event) {
    return !!event && event.kind === 'gate_open' && event.gate_kind === 'permission'
      && event.gate_source === 'claude-notification-permission-prompt';
  }

  function currentGateEvent(events, gateKind, entry) {
    var asyncGates = new Map();
    var settledAsyncGates = new Set();
    var legacyGate = null;
    var claudeQuestions = new Map(), settledClaudeQuestions = new Set();
    var claudeKey = function(e) { return typeof e.claude_question_tool_use_id === 'string'
      && /^[A-Za-z0-9_.:-]{1,200}$/.test(e.claude_question_tool_use_id)
      ? JSON.stringify([e.agent_id || '',e.claude_question_tool_use_id]) : null; };
    var hasAsync = false;
    for (var i = 0; i < (events || []).length; i++) {
      var event = events[i];
      if (!event) continue;
      var ck = claudeKey(event);
      if (ck && event.kind === 'gate_open' && event.gate_kind === 'question') {
        if (!settledClaudeQuestions.has(ck)) claudeQuestions.set(ck,event);
      } else if (ck && (event.kind === 'gate_answered' || event.claude_question_closed)) {
        claudeQuestions.delete(ck); settledClaudeQuestions.add(ck);
      } else if (event.async_question && event.gate_id) {
        hasAsync = true;
        if (event.kind === 'gate_open' && !settledAsyncGates.has(event.gate_id)) asyncGates.set(event.gate_id, event);
        else if (event.kind === 'gate_answered' || event.async_question_closed) {
          asyncGates.delete(event.gate_id);
          settledAsyncGates.add(event.gate_id);
        }
      } else if (event.kind === 'gate_open') legacyGate = event;
      else if (event.kind === 'gate_answered' || event.kind === 'stop') legacyGate = null;
      if (event.kind === 'stop' || event.kind === 'prompt') {
        for (var pair of claudeQuestions) if ((pair[1].agent_id || '') === (event.agent_id || '')) claudeQuestions.delete(pair[0]);
        if (event.kind === 'prompt') settledClaudeQuestions.clear();
      }
    }
    if (legacyGate && legacyGate.gate_kind === 'permission') return legacyGate;
    if (claudeQuestions.size) {
      var pendingClaude = Array.from(claudeQuestions.values());
      // All observed unresolved payloads, not a claim about native dialog order.
      var combinedClaude = Object.assign({},pendingClaude[0],{questions:pendingClaude.reduce(function(a,g){return a.concat(g.questions || []);},[])});
      if (pendingClaude.length > 1) delete combinedClaude.claude_question_tool_use_id;
      return combinedClaude;
    }
    // An answered (or stopped) gate is never the current one (H29 C01: the parent card kept showing its answered
    // permission while the child's gate blocked it). Without an open own gate, the open child gate blocking the row.
    if (!hasAsync) return legacyGate || openChildGate(entry);
    if (legacyGate && (legacyGate.gate_kind === 'permission' || gateKind === 'permission')) return legacyGate;
    if (asyncGates.size) {
      var pending = Array.from(asyncGates.values());
      return Object.assign({}, pending[0], {
        questions: pending.reduce(function (out, gate) { return out.concat(gate.questions || []); }, [])
      });
    }
    return legacyGate || openChildGate(entry);
  }

  /** The one-line preview of an open gate: first question text, else the gated command. */
  function gateFirstLine(open) {
    if (!open) return '';
    if (Array.isArray(open.questions) && open.questions.length && open.questions[0].question) {
      return open.questions[0].question;
    }
    if (typeof open.command === 'string' && open.command) return open.command;
    return '';
  }

  function gateQuestionCount(open) {
    return open && Array.isArray(open.questions) ? open.questions.length : 0;
  }

  /**
   * Newest non-blank `note` line in a feed slice. A tracked terminal PROCESS has no tool stream to
   * name — its tool events are the command's lifecycle and everything it prints arrives as notes
   * (lib/live_terminal_adapter.js) — so the last printed line is what it is actually doing.
   */
  function latestNoteText(events) {
    for (var i = (events || []).length - 1; i >= 0; i--) {
      var ev = events[i];
      if (!ev || ev.kind !== 'note' || ev.agent_id) continue;
      var text = String(ev.text == null ? '' : ev.text).trim();
      if (text) return text;
    }
    return null;
  }

  /* ------------------------------------------------------------------ feed store */

  /**
   * Client-side per-task buffer + delta-cursor bookkeeping over GET /api/projects/:id/live-feed.
   * Pure data (no DOM): applyResponse merges a payload; sinceParam() builds the next cursor.
   * Rules (probe contract): `reset:true` or a changed `turn_id` ⇒ drop the local buffer and
   * rebuild from the returned events; otherwise append events with seq beyond our head.
   */
  function withoutDesktopText(row) {
    var textKeys=['text','detail','delta','content','prompt','full_prompt','full_prompt_length','full_prompt_truncated','cic_native_full_prompt_contract','command','justification','permission_suggestions','question','questions','answers','items','todos','description','input','output','result','tool_input','tool_result','request_input','result_content','agent_name','active'];
    function clean(value){if(!value||typeof value!=='object')return value;var out=Object.assign({},value);textKeys.forEach(function(k){delete out[k];});return out;}
    var out=Object.assign({},row);
    if(Array.isArray(row.events))out.events=row.events.map(clean);
    if(Array.isArray(row.history_events))out.history_events=row.history_events.map(clean);
    if(row.lifecycle){out.lifecycle=Object.assign({},row.lifecycle);delete out.lifecycle.stop_text;delete out.lifecycle.stop_message;delete out.lifecycle.last_note;
      delete out.lifecycle.desktop_cowork_title;
      delete out.lifecycle.desktop_cowork_prompt;
      if (row.lifecycle.source_kind === 'claude-desktop-cowork-chrome') delete out.lifecycle.desktop_cowork_history_epoch;
      if (isCloudSchedule(row.lifecycle.native_schedules?.source)) delete out.lifecycle.native_schedules;
      if (row.lifecycle.source_kind === 'claude-desktop-cowork-chrome' && row.lifecycle.native_schedules)
        out.lifecycle.native_schedules = withoutDesktopCoworkScheduleBody(row.lifecycle.native_schedules);}
    if(Array.isArray(row.agents))out.agents=row.agents.map(function(agent){var a=clean(agent);delete a.name;delete a.caption;if(Array.isArray(agent.events))a.events=agent.events.map(clean);if(Array.isArray(agent.history_events))a.history_events=agent.history_events.map(clean);if(agent.lifecycle){a.lifecycle=Object.assign({},agent.lifecycle);delete a.lifecycle.stop_text;delete a.lifecycle.stop_message;delete a.lifecycle.last_note;}return a;});
    if (row.lifecycle?.source_kind === 'claude-desktop-cowork-chrome' && Array.isArray(out.agents)) out.agents.forEach(function(agent) {
      if (agent.lifecycle?.model_source !== 'native-agent-result-resolved-model') return;
      ['model','model_source','model_label','model_semantics','model_provenance','reported_turn_duration_ms',
        'reported_turn_duration_source','reported_turn_duration_semantics','reported_turn_duration_provenance'].forEach(function(key) {
        delete agent.lifecycle[key];
      });
    });
    if(row.current_native_child_permission_observation){out.current_native_child_permission_observation=Object.assign({},row.current_native_child_permission_observation);delete out.current_native_child_permission_observation.current_request_body;}
    for(var key of ['retained_code_child_permissions','retained_code_sse_child_permissions','retained_cowork_sse_child_permissions'])if(row[key]){out[key]=Object.assign({},row[key]);delete out[key].request_body;}
    // Progress descriptions are body-only, unlike the separate quota/permission metadata.
    out.retained_code_child_progress=null;
    out.retained_claude_hub_history=null;
    if (row.lifecycle?.source_freshness === 'current_native_child_task'
      && row.lifecycle.source_kind === 'claude-hub-native-disk-tree') {
      out.state = 'unknown';
      out.agents = [];
      out.lifecycle = { source_kind: row.lifecycle.source_kind, source_freshness: 'retained_history_only',
        source_available: row.lifecycle.source_available === true, lifecycle_available: false };
    }
    out.ordinary_content=null;
    if(row.code_cache_source){
      out.code_cache_source=Object.assign({},row.code_cache_source);delete out.code_cache_source.own_prompt;
      if (row.code_cache_source.native_monitor?.contract === 'native-code-monitor-current-census-v1'
        || (Array.isArray(row.code_cache_source.background_tasks)
          && row.code_cache_source.background_tasks.some(cloudShellJob))) {
        out.code_cache_source.body_available=false;
        if (Array.isArray(row.code_cache_source.background_tasks))
          out.code_cache_source.background_tasks=row.code_cache_source.background_tasks.map(withoutCloudBackgroundBody);
      }
    }
    if (Array.isArray(row.lifecycle?.background_tasks) && row.lifecycle.background_tasks.some(cloudBackgroundJob))
      out.lifecycle.background_tasks=row.lifecycle.background_tasks.map(withoutCloudBackgroundBody);
    return out;
  }
  function createFeedStore() {
    var entries = new Map();

    function applyResponse(payload, receivedAtMs, requestStartedAtMs=receivedAtMs) {
      var changed = [];
      if (!payload || !Array.isArray(payload.tasks)) return { changed: changed };
      for (var i = 0; i < payload.tasks.length; i++) {
        var row = payload.tasks[i];
        if (!row || !row.task_id) continue;
        var entry = entries.get(row.task_id);
        var isNew = !entry;
        if (isNew) {
          entry = {
            task_id: row.task_id,
            turn_id: -1,
            base_seq: 0,
            head_seq: -1,
            events: [],
            state: null,
            gate_kind: null,
            tier: 0,
            provider: '',
            surface: '',
            lifecycle: {},
            agents: [],
            history_events: null,
            server_now: 0,
            received_at: 0,
            register: null,
            turn_flipped: false
          };
          entries.set(row.task_id, entry);
        }
        var turnFlip = row.reset === true || row.turn_id !== entry.turn_id;
        var evAdded = false;
        var codeSourceWithdrawn = row.state === 'unknown' && row.code_cache_source === null
          && row.lifecycle?.source_kind === 'claude-code-cloud-native-cache' && row.lifecycle.lifecycle_available === false;
        var incoming = Array.isArray(row.events) ? row.events : [];
        if (codeSourceWithdrawn) {
          evAdded = entry.events.length > 0 || !!entry.history_events?.length;
          entry.events = [];
          entry.history_events = null;
          if (entry.register) entry.register.reset();
        } else if (isNew || turnFlip) {
          entry.events = incoming.slice();
          // A source/consent reset may omit Full Thread. Drop cached rows that
          // depend on those sources while waiting for an updated history.
          if (turnFlip && !Array.isArray(row.history_events) && Array.isArray(entry.history_events)) {
            var chatGptQuestionScopes = new Set();
            function chatGptQuestionScope(event) {
              return JSON.stringify([event.browser_stream_binding, event.browser_turn_id,
                event.chatgpt_history_source_epoch, event.browser_stream_epoch]);
            }
            if (row.reset === true) for (var item of entry.history_events) {
              if (item?.browser_stream_provider === 'chatgpt' && item.browser_stream_content === true && item.history_only === true
                && item.question_source === 'chatgpt-browser-native-fixed-choice') chatGptQuestionScopes.add(chatGptQuestionScope(item));
            }
            entry.history_events = entry.history_events.filter(function (event) {
              if (!event) return true;
              var cicHistoryBody = event.cic_native_history === true
                && (event.cic_native_phase === 'retained_history' || event.cic_native_full_prompt_contract === 'cic-native-root-prompt-v1');
              var chatGptHistoryTool = row.reset === true && event.kind === 'tool_end'
                && event.browser_stream_provider === 'chatgpt' && event.history_only === true
                && event.chatgpt_history_tool_id;
              var browserQuestionBody = row.reset === true && event.browser_stream_content === true && event.history_only === true
                && ((event.browser_stream_provider === 'chatgpt' && (event.question_source === 'chatgpt-browser-native-fixed-choice'
                  || (event.kind === 'note' && chatGptQuestionScopes.has(chatGptQuestionScope(event)))))
                  || (event.browser_stream_provider === 'gemini' && event.question_source === 'gemini-browser-native-guided-quiz'));
              var desktopCoworkBody = row.reset === true && event.source_kind === 'claude-desktop-cowork-chrome';
              return !cicHistoryBody && !chatGptHistoryTool && !browserQuestionBody && !desktopCoworkBody;
            });
          }
          evAdded = incoming.length > 0 || entry.events.length !== 0 || isNew;
          entry.turn_flipped = !isNew; // renderer resets the register on a real flip
          if (entry.register && !isNew) entry.register.reset();
        } else {
          for (var j = 0; j < incoming.length; j++) {
            var ev = incoming[j];
            if (!ev || typeof ev.seq !== 'number') continue;
            if (typeof ev.replaces_seq === 'number') {
              entry.events = entry.events.filter(function (old) { return old && old.seq !== ev.replaces_seq; });
            }
            if (ev.seq <= entry.head_seq) continue;
            entry.events.push(ev);
            evAdded = true;
          }
        }
        // A cold/full response is already reconciled by the service; applying replacement markers
        // here also covers a reset payload produced by a custom/test service.
        var replacementSeqs = new Set();
        for (var r = 0; r < entry.events.length; r++) {
          if (entry.events[r] && typeof entry.events[r].replaces_seq === 'number') {
            replacementSeqs.add(entry.events[r].replaces_seq);
          }
        }
        if (replacementSeqs.size) {
          entry.events = entry.events.filter(function (event) {
            return event && !replacementSeqs.has(event.seq);
          });
        }
        var nextAgents = cliBodyAgentsForBuffer(row,entry.events);
        var agentsChanged = JSON.stringify(entry.agents) !== JSON.stringify(nextAgents);
        entry.agents = nextAgents;
        var cloudHeader=row.code_cache_source?cloudPromptHeader(row):null;
        var retainedChanged=JSON.stringify(entry.cloud_prompt_header||null)!==JSON.stringify(cloudHeader)
          ||JSON.stringify(entry.code_cache_source||null)!==JSON.stringify(row.code_cache_source||null)
          ||JSON.stringify(entry.cic_prompt_lease||null)!==JSON.stringify(row.cic_prompt_lease||null)
          ||JSON.stringify(entry.ordinary_content||null)!==JSON.stringify(row.ordinary_content||null)
          ||JSON.stringify(entry.retained_claude_hub_history||null)!==JSON.stringify(row.retained_claude_hub_history||null)
          ||JSON.stringify(entry.retained_claude_plugin_context_window||null)!==JSON.stringify(row.retained_claude_plugin_context_window||null)
          ||JSON.stringify(entry.current_native_child_permission_observation||null)!==JSON.stringify(row.current_native_child_permission_observation||null)
          ||JSON.stringify(entry.retained_native_history||null)!==JSON.stringify(row.retained_native_history||null)
          ||JSON.stringify(entry.retained_code_child_progress||null)!==JSON.stringify(row.retained_code_child_progress||null)
          ||JSON.stringify(entry.retained_cowork_browser_child_progress||null)!==JSON.stringify(row.retained_cowork_browser_child_progress||null)
          ||JSON.stringify(entry.retained_cowork_browser_child_permissions||null)!==JSON.stringify(row.retained_cowork_browser_child_permissions||null)
          ||JSON.stringify(entry.retained_cursor_ide_child_permission_reviews||null)!==JSON.stringify(row.retained_cursor_ide_child_permission_reviews||null)
          ||JSON.stringify(entry.retained_agy_cli_todo||null)!==JSON.stringify(row.retained_agy_cli_todo||null)
          ||JSON.stringify(entry.agy_app_native_plan||null)!==JSON.stringify(row.agy_app_native_plan||null)
          ||JSON.stringify(entry.retained_cowork_browser_query_limits||null)!==JSON.stringify(row.retained_cowork_browser_query_limits||null)
          ||JSON.stringify(entry.retained_gemini_browser_limits||null)!==JSON.stringify(row.retained_gemini_browser_limits||null)
          ||JSON.stringify(entry.claude_browser_native_records||null)!==JSON.stringify(row.claude_browser_native_records||null)
          ||JSON.stringify(entry.retained_code_query_limits||null)!==JSON.stringify(row.retained_code_query_limits||null)
          ||JSON.stringify(entry.retained_code_organization_report||null)!==JSON.stringify(row.retained_code_organization_report||null)
          ||JSON.stringify(entry.retained_code_child_permissions||null)!==JSON.stringify(row.retained_code_child_permissions||null)
          ||JSON.stringify(entry.retained_cowork_sse_child_permissions||null)!==JSON.stringify(row.retained_cowork_sse_child_permissions||null)
          ||JSON.stringify(entry.retained_code_sse_child_permissions||null)!==JSON.stringify(row.retained_code_sse_child_permissions||null)
          ||JSON.stringify(entry.desktop_visible_account||null)!==JSON.stringify(row.desktop_visible_account||null)
          ||JSON.stringify(entry.retained_code_visible_quota||null)!==JSON.stringify(row.retained_code_visible_quota||null);
        entry.retained_claude_hub_history=row.retained_claude_hub_history||null;
        entry.hook_content=row.hook_content||null;
        entry.ordinary_content=row.ordinary_content||null;
        entry.cic_prompt_lease=row.cic_prompt_lease||null;
        entry.cic_prompt_request_started_at=requestStartedAtMs;
        entry.code_cache_source=row.code_cache_source||null;
        entry.cloud_prompt_header=cloudHeader;
        entry.retained_claude_plugin_context_window=row.retained_claude_plugin_context_window||null;
        entry.current_native_child_permission_observation=row.current_native_child_permission_observation||null;
        entry.retained_cursor_ide_child_permission_reviews=row.retained_cursor_ide_child_permission_reviews||null;
        entry.retained_agy_cli_todo=row.retained_agy_cli_todo||null;
        entry.agy_app_native_plan=row.agy_app_native_plan||null;
        entry.retained_cowork_browser_query_limits=row.retained_cowork_browser_query_limits||null;
        if (row.retained_gemini_browser_limits) entry.retained_gemini_browser_limits = row.retained_gemini_browser_limits;
        else delete entry.retained_gemini_browser_limits;
        entry.claude_browser_native_records=row.claude_browser_native_records||null;
        entry.retained_code_query_limits=row.retained_code_query_limits||null;
        entry.retained_code_organization_report=row.retained_code_organization_report||null;
        entry.retained_code_child_permissions=row.retained_code_child_permissions||null;
        entry.retained_cowork_sse_child_permissions=row.retained_cowork_sse_child_permissions||null;
        entry.retained_code_sse_child_permissions=row.retained_code_sse_child_permissions||null;
        entry.retained_code_visible_quota=row.retained_code_visible_quota||null;
        entry.desktop_visible_account=row.desktop_visible_account||null;
        entry.retained_code_child_progress=row.retained_code_child_progress||null;
        entry.retained_cowork_browser_child_progress=row.retained_cowork_browser_child_progress||null;
        entry.retained_cowork_browser_child_permissions=row.retained_cowork_browser_child_permissions||null;
        entry.retained_native_history=row.retained_native_history||null;
        var desktopHistoryEpoch = row.lifecycle?.source_kind === 'claude-desktop-cowork-chrome'
          ? row.lifecycle.desktop_cowork_history_epoch || null : null;
        var desktopHistoryWithdrawn = false;
        if ((entry.desktopCoworkHistoryEpoch || null) !== desktopHistoryEpoch && Array.isArray(entry.history_events)) {
          var historySize = entry.history_events.length;
          entry.history_events = entry.history_events.filter(function (event) {
            return event?.source_kind !== 'claude-desktop-cowork-chrome';
          });
          desktopHistoryWithdrawn = entry.history_events.length !== historySize;
        }
        if (desktopHistoryEpoch) entry.desktopCoworkHistoryEpoch = desktopHistoryEpoch;
        else if (entry.desktopCoworkHistoryEpoch) delete entry.desktopCoworkHistoryEpoch;
        if (!codeSourceWithdrawn && Array.isArray(row.history_events)) entry.history_events = row.history_events.slice();
        // Full child-body validation uses these current response ownership headers.
        // Omission is withdrawal, never permission to borrow the previous binding.
        var promptBindingChanged = false;
        ['session_key', 'watch_linked_at', 'watch_binding_sha256', 'watch_execution_mode'].forEach(function (key) {
          var had = Object.hasOwn(entry, key), has = Object.hasOwn(row, key);
          if (had !== has || (has && entry[key] !== row[key])) promptBindingChanged = true;
          if (has) entry[key] = row[key];
          else delete entry[key];
        });
        // The ticker advances live clocks. A poll can correct the frozen
        // elapsed label on a finished card without adding an event.
        var finishedElapsedChanged = (row.state === 'done' || row.state === 'cancelled') &&
          formatClock(pillBaselineMs(entry.lifecycle)) !== formatClock(pillBaselineMs(row.lifecycle));
        var hubChildLifecycleChanged = (entry.lifecycle?.source_freshness === 'current_native_child_task'
          || row.lifecycle?.source_freshness === 'current_native_child_task')
          && JSON.stringify(entry.lifecycle) !== JSON.stringify(row.lifecycle);
        var stateChanged =
          entry.state !== row.state ||
          hubChildLifecycleChanged ||
          entry.gate_kind !== (row.gate_kind || null) ||
          finishedElapsedChanged ||
          stopTextOf(entry.lifecycle) !== stopTextOf(row.lifecycle) ||
          waitingSinceOf(entry.lifecycle) !== waitingSinceOf(row.lifecycle) ||
          // A clock becoming known/unknown changes whether the standalone timer exists.
          (typeof (entry.lifecycle && entry.lifecycle.elapsed_ms) === 'number') !== (typeof (row.lifecycle && row.lifecycle.elapsed_ms) === 'number') ||
          (typeof (entry.lifecycle && entry.lifecycle.process_elapsed_ms) === 'number') !== (typeof (row.lifecycle && row.lifecycle.process_elapsed_ms) === 'number') ||
          // U10/U11: an effort level or a usage reading can change with no new event.
          levelsSigOf(entry.lifecycle) !== levelsSigOf(row.lifecycle) ||
          agyIndicatorsSigOf(entry.lifecycle) !== agyIndicatorsSigOf(row.lifecycle) ||
          locationSigOf(entry.lifecycle) !== locationSigOf(row.lifecycle) ||
          JSON.stringify(entry.lifecycle && entry.lifecycle.background_tasks || []) !== JSON.stringify(row.lifecycle && row.lifecycle.background_tasks || []);
        entry.turn_id = row.turn_id;
        entry.cowork_hook_binding = row.lifecycle && row.lifecycle.source_kind === 'claude-cowork-cloud-hook-bridge'
          ? JSON.stringify([row.lifecycle.source_kind, row.session_key, row.enrollment_id, row.watch_linked_at || null]) : null;
        entry.base_seq = row.base_seq;
        // The next successful read must refill the discarded current generation.
        entry.head_seq = codeSourceWithdrawn ? -1 : typeof row.head_seq === 'number' ? row.head_seq : entry.head_seq;
        entry.state = row.state;
        entry.gate_kind = row.gate_kind || null;
        entry.tier = typeof row.tier === 'number' ? row.tier : 0;
        entry.provider = row.provider || entry.provider;
        entry.surface = row.surface || entry.surface;
        entry.lifecycle = row.lifecycle || {};
        entry.server_now = typeof payload.now === 'number' ? payload.now : entry.server_now;
        entry.received_at = receivedAtMs;
        if (isNew || turnFlip || evAdded || stateChanged || agentsChanged || retainedChanged || promptBindingChanged || desktopHistoryWithdrawn || Array.isArray(row.history_events)) {
          changed.push(row.task_id);
        }
      }
      return { changed: changed };
    }

    function stopTextOf(lc) { return (lc && lc.stop_text) || null; }
    function waitingSinceOf(lc) { return (lc && lc.waiting_since) || null; }
    function agyIndicatorsSigOf(lifecycle) {
      var schedules = lifecycle?.native_schedules;
      var ended = Array.isArray(lifecycle?.background_ended_tasks) ? lifecycle.background_ended_tasks : [];
      var availability = lifecycle?.background_source_status || null;
      return JSON.stringify([ended.map(function(job) {
        return [job?.id, job?.owning_child_id, job?.terminal_status, job?.exit_code];
      }), availability, schedules?.source === 'agy-schedule-steps'
        ? [schedules.pending_count, schedules.source_status, schedules.tasks_truncated, schedules.tasks] : null]);
    }
    function locationSigOf(lc) { return JSON.stringify([(lc && lc.cwd) || null, (lc && lc.remote_host) || null]); }
    function levelsSigOf(lc) {
      if (!lc) return '';
      try { return JSON.stringify([lc.model || null, lc.effort || null, lc.usage || null, lc.effort_label || null, /^native-(?:session-configured|current-query-assistant|current-query-sdk-init)-v1$/.test(lc.model_source || '') ? [lc.model_source,lc.model_semantics,lc.model_observed_at,lc.metadata_time_basis,lc.effort_source] : null]); } catch (err) { return ''; }
    }

    function sinceParam() {
      var map = {};
      var any = false;
      entries.forEach(function (entry, taskId) {
        if (entry.head_seq >= 0) {
          map[taskId] = entry.head_seq;
          any = true;
        }
      });
      return any ? map : null;
    }

    return {
      applyResponse: applyResponse,
      stripDesktopText: function (isDesktop) {var changed=[];entries.forEach(function(entry,id){if(!isDesktop(id,entry))return;var clean=withoutDesktopText(entry);if(JSON.stringify(clean)!==JSON.stringify(entry)){Object.assign(entry,clean);entry.register=null;changed.push(id);}});return changed;},
      sinceParam: sinceParam,
      entry: function (taskId) { return entries.get(taskId) || null; },
      drop: function (taskId) { entries.delete(taskId); },
      clear: function () { entries.clear(); },
      size: function () { return entries.size; }
    };
  }

  /**
   * Event-relative "now" for the activity register. A separate baseline is
   * served when the parent timer and the event ring have different origins.
   * Earlier rows use elapsed_ms, or the newest event t when it is unavailable.
   */
  function turnNowMs(entry, nowMs) {
    if (!entry) return 0;
    var base = 0;
    var eventElapsed = entry.lifecycle && entry.lifecycle.event_elapsed_ms;
    if (Number.isFinite(eventElapsed) && eventElapsed >= 0) {
      base = eventElapsed;
    } else if (entry.lifecycle && typeof entry.lifecycle.elapsed_ms === 'number') {
      base = entry.lifecycle.elapsed_ms;
    } else if (entry.events.length) {
      var last = entry.events[entry.events.length - 1];
      base = typeof last.t === 'number' ? last.t : 0;
    }
    var delta = entry.received_at ? Math.max(0, nowMs - entry.received_at) : 0;
    return base + delta;
  }

  /**
   * The server-side baseline the pill timer counts up from, in ms.
   *
   * A TRACKED PROCESS times the process, not the turn: `process_elapsed_ms` counts from its real OS
   * start time (read from `ps` when the watch linked), so a process linked an hour into its life
   * shows its true age, and a per-command `prompt` from the terminal push path — which restarts the
   * turn ring, correctly, for the register line — cannot restart it. Everything else uses the turn
   * clock, exactly as before. Null when neither is known: no timer beats an invented one.
   *
   * Shared by the pure cell model and the 1s in-place ticker so the two can never disagree.
   */
  function pillBaselineMs(lc) {
    if (!lc) return null;
    if (typeof lc.process_elapsed_ms === 'number') return lc.process_elapsed_ms;
    return typeof lc.elapsed_ms === 'number' ? lc.elapsed_ms : null;
  }

  /**
   * A subagent lane's own clock line, from the lane's served lifecycle: `elapsed_ms` is the server's
   * baseline at receipt, counted up while the lane works or needs input (as the parent pill counts up
   * from pillBaselineMs) and frozen once it is done or cancelled; a lane that needs input also shows how
   * long it has waited since its served `waiting_since` (the parent's STOPPED strip wording). It is the
   * served child elapsed, distinct from the meta line's 'Reported duration' (the lane's native-reported
   * turn interval). Null when the lane serves no elapsed value or its state is unavailable: no clock
   * beats an invented one, and a parent clock never stands in.
   *
   * Shared by the cell model and the 1s in-place ticker so the two can never disagree.
   */
  function subagentClockText(lane, receivedAt, nowMs) {
    var lc = (lane && lane.lifecycle) || {};
    var state = (lane && lane.state) || 'working';
    var base = lc.elapsed_ms;
    if (state === 'unknown' || typeof base !== 'number' || !isFinite(base) || base < 0) return null;
    var nowKnown = typeof nowMs === 'number' && isFinite(nowMs);
    var live = state === 'working' || state === 'blocked';
    var text = 'Elapsed ' + formatClock(live && receivedAt && nowKnown ? base + Math.max(0, nowMs - receivedAt) : base);
    var since = state === 'blocked' && nowKnown && typeof lc.waiting_since === 'string' ? Date.parse(lc.waiting_since) : NaN;
    if (isFinite(since)) text += ' · waiting ' + formatClock(Math.max(0, nowMs - since));
    return text;
  }

  /* ------------------------------------------------------------------ cell model (pure) */

  /**
   * Everything the DOM builder needs, computed as plain data (fully unit-testable).
   * `ui` = { expanded, history } for this task (manual only — nothing here auto-expands).
   */
  // Cached statements must still belong to the user's current watch. This
  // repeats the bounded attribution fence without admitting new source facts.
  // nativeBuild: the build the statements' own init stated (the progress statements' sdk_version), a recorded fact the
  // watch may restate, never a list (2026-11-06; 2.1.284 until Chat Watch 0.9.35); null for a metadata report, whose
  // watch may state any build of the worker-build grammar.
  function currentCoworkProgressOwner(watch, progress, nativeBuild) {
    var first = progress && Array.isArray(progress.statements) && progress.statements[0];
    if (nativeBuild === undefined) nativeBuild = first && typeof first.sdk_version === 'string' && COWORK_WORKER_BUILD.test(first.sdk_version) ? first.sdk_version : '';
    if (!first || !watch || typeof watch !== 'object') return false;
    var session = ['session_id','sessionId','sessionID','native_session_id','nativeSessionId','nativeSessionID','cse_id','cseId','frontend_session_id','frontendSessionId','frontendSessionID','conversation_id','conversationId','conversationID','conversation_uuid','conversationUuid','conversationUUID'];
    var query = ['query_id','queryId','native_query_id','nativeQueryId','nativeQueryID','native_turn_id','user_message_uuid','userMessageUuid','current_query_id','currentQueryId','parent_query_id','parentQueryId','query_uuid','queryUuid'];
    var sdk = ['sdk_session_id','sdkSessionId','worker_session_id','workerSessionId','workerSessionID','native_sdk_session_id','nativeSdkSessionId','nativeSDKSessionId','sessionUUID'];
    var actors = ['agent_id','agentId','agentID','native_agent_id','nativeAgentId','nativeAgentID','subagent_id','subagentId','subagentID','child_id','childId','childID','native_child_id','nativeChildId','nativeChildID','task_id','taskId','taskID','native_task_id','nativeTaskId','agent_uuid','agentUuid','agentUUID','subagent_uuid','subagentUuid','subagentUUID','child_uuid','childUuid','childUUID','tool_use_id','toolUseId','toolUseID','tool_id','toolId','task_tool_use_id','taskToolUseId','native_tool_id','nativeToolId','nativeToolID','native_tool_use_id','nativeToolUseId','nativeToolUseID','parent_tool_use_id','parentToolUseId','parentToolUseID','parent_tool_id','parentToolId','parent_id','parentId','parent_task_id','parentTaskId'];
    var containers = ['identity','owner','attribution','metadata','context','origin','execution','ownership','actor','source_identity','sourceIdentity','execution_context','executionContext'];
    var seen = new Set(), valid = true;
    function scan(o, depth, nested) {
      if (!o || typeof o !== 'object' || Array.isArray(o) || depth > 4 || seen.has(o) || seen.size >= 80
        || ![Object.prototype, null].includes(Object.getPrototypeOf(o))) { valid = false; return; }
      seen.add(o);
      var keys = Object.getOwnPropertyNames(o);
      if (keys.length > 256 || keys.some(function (k) { var d = Object.getOwnPropertyDescriptor(o,k); return d.get || d.set; })) { valid = false; return; }
      [[session,progress.native_session_id],[query,progress.query_id],[sdk,first.sdk_session_id]].forEach(function (pair) {
        pair[0].forEach(function (k) { if (Object.hasOwn(o,k) && o[k] !== pair[1]) valid = false; });
      });
      actors.forEach(function (k) { if (Object.hasOwn(o,k) && o[k] !== null) valid = false; });
      ['host','execution_host','executionHost','source_host','sourceHost','origin_host','originHost'].forEach(function (k) {
        if (Object.hasOwn(o,k) && ![null,'','local'].includes(o[k])) valid = false;
      });
      ['remote_host','remoteHost'].forEach(function (k) { if (Object.hasOwn(o,k) && ![null,''].includes(o[k])) valid = false; });
      if (Object.hasOwn(o,'hostname') && o.hostname !== 'claude.ai') valid = false;
      if (Object.hasOwn(o,'source') && !['local','browser'].includes(o.source)) valid = false;
      ['execution_mode','executionMode','source_kind','sourceKind','origin_source','originSource'].forEach(function (k) {
        if (Object.hasOwn(o,k) && o[k] !== 'browser') valid = false;
      });
      ['execution_source','executionSource'].forEach(function (k) { if (Object.hasOwn(o,k) && o[k] !== 'local') valid = false; });
      ['claude_code_version','claudeCodeVersion','sdk_version','sdkVersion'].forEach(function (k) {
        if (Object.hasOwn(o,k) && (nativeBuild === null ? typeof o[k] !== 'string' || !COWORK_WORKER_BUILD.test(o[k]) : o[k] !== nativeBuild || !nativeBuild)) valid = false;
      });
      ['isReplay','is_replay','replay','isSidechain','isSideChain','is_sidechain','sidechain','invalid_attribution','invalidAttribution','is_error','isError','is_background_agent','isBackgroundAgent'].forEach(function (k) {
        if (Object.hasOwn(o,k) && o[k] !== false) valid = false;
      });
      if (nativeBuild === null) {
        ['metadata_consent','metadataConsent','source_available','sourceAvailable'].forEach(function (k) {
          if (Object.hasOwn(o,k) && o[k] !== true) valid = false;
        });
        [ [['metadata_source_epoch','metadataSourceEpoch','metadata_epoch','metadataEpoch'],progress.metadata_source_epoch],
        [['source_key','sourceKey','metadata_source_key','metadataSourceKey'],progress.source_key],
        [['source_read_epoch','sourceReadEpoch'],progress.source_read_epoch]
        ].forEach(function (pair) { pair[0].forEach(function (k) { if (Object.hasOwn(o,k) && o[k] !== pair[1]) valid = false; }); });
      }
      ['resume','resume_id','resumeId'].forEach(function (k) { if (Object.hasOwn(o,k)) valid = false; });
      if (Object.hasOwn(o,'user_message_uuids') && (!Array.isArray(o.user_message_uuids) || !o.user_message_uuids.length
        || o.user_message_uuids.length > 512 || o.user_message_uuids.some(function (q) { return q !== progress.query_id; }))) valid = false;
      keys.forEach(function (k) {
        if (containers.includes(k) || nested && k !== 'user_message_uuids' && o[k] && typeof o[k] === 'object') scan(o[k],depth+1,true);
      });
    }
    try {
      scan(watch,0,false);
      var page = new URL(watch.url), path = page.pathname.replace(/\/$/,'');
      // The session's own /cowork page, or (merged transport) the /chat page this watch is bound from, which states its chat
      // (lib/cowork_browser_child_progress_view.js, the server's same rule).
      var chat = typeof watch.chat_conversation_id === 'string'
        && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(watch.chat_conversation_id) ? watch.chat_conversation_id.toLowerCase() : '';
      return valid && page.origin === 'https://claude.ai' && !page.username && !page.password && !page.search && !page.hash
        && (path === '/cowork/' + progress.native_session_id || !!chat && path.toLowerCase() === '/chat/' + chat);
    } catch (_) { return false; }
  }

  // Same watch epoch and bookkeeping as lib/agy_cli_native_todo.js. A gate answer can
  // move linked_at while keeping the original watch and its native USER.
  function agyCliTodoWatchBinding(watch) {
    var binding = {...watch};
    var first = watch.agy_first_linked_at;
    if (typeof first === 'string' && typeof watch.linked_at === 'string'
        && isFinite(Date.parse(first)) && isFinite(Date.parse(watch.linked_at))
        && new Date(first).toISOString() === first && new Date(watch.linked_at).toISOString() === watch.linked_at
        && Date.parse(first) <= Date.parse(watch.linked_at)) binding.linked_at = first;
    for (var key of ['last_seen_at','last_error','completion_hint_at','clear_gate','clear_reason','clear_signal_at','clear_event_name',
      'clear_tool_use_id','clear_session_id','clear_cancelled_at','ask_question_hint','ask_question_hint_at','hook_completion_hint',
      'hook_completion_hint_at','agy_done_basis','agy_first_linked_at','hook_hint_floor_at']) delete binding[key];
    if (binding.clear_cancelled === false) delete binding.clear_cancelled;
    return binding;
  }

  function historicalAgyCliTodo(watch,value,nowMs) {
    if(!watch||watch.kind!=='ide_agent'||!['gemini','gemini_cli'].includes(watch.provider)||!['cli','agy-cli'].includes(watch.surface)
      ||watch.source!=='local'||watch.source==='local'&&(watch.host||watch.remote_host)||watch.stream_optin===false||!value)return null;
    var binding=agyCliTodoWatchBinding(watch);
    var checkedAt=value.native_todo_confirmed_in_flight_at_ms??value.observed_at_ms;
    if(!watchBindingMatches(value.watch_binding,binding)||value.source!=='agy-cli-native-task-artifact'||value.execution_source!==watch.source
      ||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value.native_todo_query_id||'')
      ||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value.native_trajectory_id||'')
      ||!/^[a-f0-9]{64}$/.test(value.native_todo_content_sha256||'')||!/^[a-f0-9]{64}$/.test(value.native_prompt_sha256||'')
      ||typeof value.native_tool_call_id!=='string'||!value.native_tool_call_id||value.native_tool_call_id.length>200
      ||!Number.isSafeInteger(value.native_user_step_index)||value.native_user_step_index<0
      ||!Number.isSafeInteger(value.native_todo_step_index)||value.native_todo_step_index<=value.native_user_step_index
      ||value.native_todo_cid!==watch.session_id||value.history_only!==true||value.lifecycle_available!==false||value.source_available!==true
      ||value.body_allowed!==false||Object.hasOwn(value,'active')||typeof value.source_read_epoch!=='string'||!value.source_read_epoch
      ||!Number.isSafeInteger(value.total)||value.total<1||!Number.isSafeInteger(value.done)||value.done<0||value.done>value.total
      ||!Number.isSafeInteger(value.observed_at_ms)||!isFinite(Date.parse(binding.linked_at))||value.observed_at_ms<Date.parse(binding.linked_at)
      ||!Number.isSafeInteger(checkedAt)||checkedAt<value.observed_at_ms||checkedAt>nowMs||nowMs-checkedAt>10000
      ||!isFinite(Date.parse(value.native_artifact_updated_at))
      ||Date.parse(value.native_artifact_updated_at)>value.observed_at_ms)return null;
    return {label:'Last native task artifact progress',done:value.done,total:value.total,updatedAt:value.native_artifact_updated_at};
  }
  function historicalCursorIdeReviews(watch, values, agents, nowMs) {
    if (!watch || watch.kind !== 'cursor' || !['local'].includes(watch.source)
      || watch.host||watch.remote_host
      || watch.stream_optin === false || !['ide','desktop','cursor-ide'].includes(watch.surface)
      || !Array.isArray(values) || values.length > 16) return null;
    var parent = watch.conversation_id || watch.run_id, linked = Date.parse(watch.linked_at), rows = [], ids = new Set();
    for (var value of values) {
      var ownChild=(agents||[]).some(function(child){return child.id===value?.child_id;});
      if (!value || !watchBindingMatches(value.watch_binding, watch) || value.source !== 'cursor-ide-native-child-permission-metadata' || value.execution_source !== watch.source
        || value.host||value.execution_host||value.remote_host||value.remoteHost||value.hostname
        || value.parent_id !== parent || value.history_only !== true || value.lifecycle_available !== false
        || value.source_available !== true || typeof value.source_read_epoch !== 'string'
        || !isFinite(linked) || value.observed_at_ms < linked || value.observed_at_ms > nowMs || nowMs-value.observed_at_ms > 75000
        || !Array.isArray(value.reviews) || !value.reviews.length || value.reviews.length > 128
        || !ownChild) return null;
      for (var review of value.reviews) {
        var key = value.child_id + ':' + review.bubble_id;
        if (ids.has(key) || review.review_status !== 'Done' || review.selected_option !== 'run' || review.approval_type !== 'user'
          || review.is_showing_input !== false || !isFinite(Date.parse(review.native_tool_bubble_created_at))
          || Date.parse(review.native_tool_bubble_created_at) > value.observed_at_ms) return null;
        ids.add(key); rows.push({childId:value.child_id,toolName:review.tool_name,createdAt:review.native_tool_bubble_created_at,
          status:review.review_status,selectedOption:review.selected_option,approvalType:review.approval_type});
      }
    }
    return rows.length ? {label:'Historical child permission reviews',reviews:rows} : null;
  }
  function historicalCoworkRequestBody(watch, report, statement, nowMs) {
    try {var b=statement.historical_request_body,at=b&&Date.parse(b.body_observed_at);
      if(!b||Object.keys(b).some(function(k){return ['kind','history_only','current_gate_available','lifecycle_available','result_available','sdk_version','schema_qualification_sha256','query_id','native_task_id','child_id','tool_id','request_id','request_event_id','declaration_event_id','source_read_epoch','metadata_source_epoch','body_source_epoch','body_source_key','body_read_epoch','body_observed_at','input'].indexOf(k)<0;})||['sdk_version','sdkVersion','claude_code_version'].some(function(k){return watch[k]!=null&&watch[k]!==b.sdk_version;})||watch.stream_optin!==true||watch.body_consent===false||watch.body_enabled===false||b.kind!=='browser_cowork_historical_permission_request_body'
        ||b.history_only!==true||b.current_gate_available!==false||b.lifecycle_available!==false||b.result_available!==false
        ||typeof b.sdk_version!=='string'||!COWORK_WORKER_BUILD.test(b.sdk_version)||b.schema_qualification_sha256!==COWORK_PERMISSION_INPUT_RECORD_CHECK_SHA256
        ||b.source_read_epoch!==report.source_read_epoch||b.metadata_source_epoch!==report.metadata_source_epoch
        ||typeof b.body_source_epoch!=='string'||!/^[A-Za-z0-9_-]{8,100}:(0|[1-9][0-9]{0,15})$/.test(b.body_source_epoch)
        ||watch.body_source_epoch!=null&&watch.body_source_epoch!==b.body_source_epoch
        ||b.body_source_key!==JSON.stringify(['claude',watch.conversation_id,watch.tab_id,b.body_source_epoch.split(':')[0]])
        ||typeof b.body_read_epoch!=='string'||!b.body_read_epoch||!isFinite(at)||at<Date.parse(watch.linked_at)||at>nowMs||nowMs-at>=75000
        ||statement.tool_name!=='mcp__remote-devices__device_request_folder_access')return null;
      for(var key of ['query_id','native_task_id','child_id','tool_id','request_id','request_event_id','declaration_event_id'])if(b[key]!==statement[key])return null;
      var v=b.input;if(!v||Array.isArray(v)||Object.getPrototypeOf(v)!==Object.prototype||Object.keys(v).sort().join(',')!=='paths,reason'
        ||Object.getOwnPropertyNames(v).some(function(k){return !Object.hasOwn(Object.getOwnPropertyDescriptor(v,k),'value');})
        ||!Array.isArray(v.paths)||!v.paths.length||v.paths.length>32||!v.paths.every(function(p){return typeof p==='string'&&p.length>0&&p.length<=4096&&!/[\x00-\x1f]/.test(p);})
        ||typeof v.reason!=='string'||v.reason.length>8000||/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(v.reason))return null;
      return {input:{paths:v.paths.slice(),reason:v.reason},expiresAtMs:at+75000,label:'Historical request input (body consent)'};
    }catch(_){return null;}
  }
  function historicalCoworkPermissions(watch, permissions, nowMs) {
    if (!permissions || permissions.source !== 'browser-cowork-retained-child-permissions'
      || permissions.history_only !== true || permissions.lifecycle_available !== false
      || permissions.metadata_consent !== true || permissions.source_available !== true
      || typeof permissions.source_read_epoch !== 'string' || !permissions.source_read_epoch || permissions.source_read_epoch.length > 512
      || typeof permissions.query_id !== 'string' || !/^[A-Za-z0-9_.:-]{1,200}$/.test(permissions.query_id)
      || !watch || watch.kind !== 'browser_chat' || watch.provider !== 'claude' || watch.surface !== 'cowork'
      || watch.source_available === false || watch.metadata_consent === false || watch.metadata_optin === false
      || !Array.isArray(permissions.statements) || !permissions.statements.length || permissions.statements.length > 128
      || !currentCoworkProgressOwner(watch, permissions, null)) return null;
    var epoch = permissions.metadata_source_epoch;
    if (typeof epoch !== 'string' || !/^[A-Za-z0-9_-]{8,100}:(0|[1-9][0-9]{0,15})$/.test(epoch)
      || watch.metadata_source_epoch != null && watch.metadata_source_epoch !== epoch
      || permissions.tab_id !== watch.tab_id
      || permissions.source_key !== JSON.stringify(['claude',watch.conversation_id,watch.tab_id,epoch.split(':')[0]])) return null;
    var at = Date.parse(permissions.source_observed_at), linked = Date.parse(watch.linked_at);
    if (!isFinite(at) || !isFinite(linked) || at < linked || !isFinite(nowMs) || at > nowMs || nowMs - at > 75000) return null;
    var statements = [], ids = new Set(), first = permissions.statements[0];
    for (var i = 0; i < permissions.statements.length; i++) {
      var p = permissions.statements[i];
      if (!p || p.query_id !== permissions.query_id || p.sdk_session_id !== first.sdk_session_id
        || typeof p.sdk_session_id !== 'string' || !/^[A-Za-z0-9_.:-]{1,200}$/.test(p.sdk_session_id)
        || !/^toolu_[A-Za-z0-9_-]{1,160}$/.test(p.child_id || '') || !/^toolu_[A-Za-z0-9_-]{1,160}$/.test(p.tool_id || '')
        || typeof p.native_task_id !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(p.native_task_id)
        || typeof p.request_id !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(p.request_id)
        || typeof p.tool_name !== 'string' || !/^[A-Za-z0-9_.:-]{1,200}$/.test(p.tool_name)
        || !isFinite(Date.parse(p.requested_at)) || Date.parse(p.requested_at) > at || ids.has(p.request_id)
        || p.permission_behavior != null && !['allow','deny'].includes(p.permission_behavior)
        || p.responded_at != null && (!isFinite(Date.parse(p.responded_at)) || Date.parse(p.responded_at) < Date.parse(p.requested_at) || Date.parse(p.responded_at) > at)
        || p.tool_result_observed_at != null && (!isFinite(Date.parse(p.tool_result_observed_at)) || Date.parse(p.tool_result_observed_at) < Date.parse(p.requested_at) || Date.parse(p.tool_result_observed_at) > at)) return null;
      ids.add(p.request_id);
      var statement={childId:p.child_id,toolName:p.tool_name,requestedAt:p.requested_at,behavior:p.permission_behavior || null,respondedAt:p.responded_at || null,resultObservedAt:p.tool_result_observed_at || null};
      var rich=historicalCoworkRequestBody(watch,permissions,p,nowMs);if(rich)statement.requestBody=rich;statements.push(statement);
    }
    return {label:'Historical child permissions',statements:statements};
  }

  // The board's copy of the worker record checks (lib/cowork_browser_worker_records.js and
  // lib/cowork_browser_child_permission_body.js, pinned equal by tests/claude_browser_record_checks.test.js): the
  // worker-build grammar, the quota and request-input record checks' digests and the quota window checks. A build is a
  // recorded fact, never a gate (owner decision 2026-11-06; until Chat Watch 0.9.35 this was a table of five builds).
  var COWORK_WORKER_BUILD=/^(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})(?:-ccs\.sha[0-9a-f]{7,40})?$/;
  var COWORK_QUOTA_RECORD_CHECK_SHA256='e727b87ff0d15fd9e8d7ae7439f8d23efffad5b03b89cfa91fc8383c4008f1b8';
  var COWORK_PERMISSION_INPUT_RECORD_CHECK_SHA256='2007710ba904b8ac80ab955c2b2beee7bb84e8504ff5374642fc651095ed58a2';
  var COWORK_QUOTA_UTILIZATION_BOUND=10,COWORK_QUOTA_RESET_SKEW_MS=10000;
  function coworkQuotaWindowRead(kind,utilization,resetsAt,statedMs){
    var minutes=kind==='five_hour'?300:kind==='seven_day'?10080:null;
    return !!minutes&&typeof utilization==='number'&&isFinite(utilization)&&utilization>=0&&utilization<COWORK_QUOTA_UTILIZATION_BOUND
      &&Number.isSafeInteger(resetsAt)&&isFinite(statedMs)&&resetsAt*1000>statedMs-COWORK_QUOTA_RESET_SKEW_MS
      &&resetsAt*1000<=statedMs+minutes*60000+COWORK_QUOTA_RESET_SKEW_MS;
  }
  // The claude.ai browser routes' native-records statement (lib/browser_chat.js claudeBrowserNativeRecordsFor): the build
  // the page's own records name, for review, and each field a record check left unset with its reason. It gates nothing.
  var NATIVE_RECORD_FIELDS={account_limits:'Worker quota',session_cost:'Claude reported list cost'};
  function claudeBrowserNativeRecordsModel(watch,value){
    try{
      if(!watch||watch.kind!=='browser_chat'||watch.provider!=='claude'||!value||value.source!=='claude-browser-native-records'
        ||value.surface!==watch.surface||!['cowork','code'].includes(value.surface))return null;
      var lines=[];
      if(typeof value.worker_build==='string'&&COWORK_WORKER_BUILD.test(value.worker_build))
        lines.push('Worker build '+value.worker_build+(typeof value.worker_build_stated_at==='string'&&isFinite(Date.parse(value.worker_build_stated_at))?' (init '+value.worker_build_stated_at+')':'')+' · a review hint, not a gate');
      (Array.isArray(value.unread)?value.unread.slice(0,8):[]).forEach(function(u){
        if(u&&Object.prototype.hasOwnProperty.call(NATIVE_RECORD_FIELDS,u.field)&&typeof u.reason==='string'&&u.reason)
          lines.push(NATIVE_RECORD_FIELDS[u.field]+' not shown: '+u.reason.slice(0,300));
      });
      return lines.length?{label:'Native records',lines:lines}:null;
    }catch(_){return null;}
  }
  function geminiUsageLimits(watch, report, nowMs) {
    if (watch?.kind !== 'browser_chat' || watch.provider !== 'gemini' || watch.surface && watch.surface !== 'chat'
        || watch.source && watch.source !== 'local' || watch.host || watch.remote_host
        || watch.metadata_consent === false || report?.source !== 'gemini-browser-usage-dom') return null;
    var linkedAt = Date.parse(watch.linked_at), observedAt = report.observed_at_ms;
    if (!Number.isSafeInteger(observedAt) || !Number.isFinite(linkedAt) || observedAt < linkedAt
        || observedAt > nowMs || nowMs - observedAt > 75000 || report.windows?.length !== 2) return null;
    var names = ['Current usage', 'Weekly limit'];
    if (!Array.isArray(report.windows) || !report.windows.every(function(window, index) {
      return window?.name === names[index] && Number.isInteger(window.percent_used)
        && window.percent_used >= 0 && window.percent_used <= 100
        && typeof window.reset_label === 'string' && /^Resets [A-Za-z0-9 :]{3,48}$/.test(window.reset_label);
    })) return null;
    return report.windows.map(function(window) {
      return window.name + ': ' + String(window.percent_used) + '% used · ' + window.reset_label;
    });
  }

  function historicalCoworkLimits(task,watch,value,nowMs) {
    try {
      if(!watch||watch.kind!=='browser_chat'||watch.provider!=='claude'||watch.surface!=='cowork'
        ||watch.source_available===false||watch.metadata_consent===false||watch.metadata_optin===false
        ||!value||value.source!=='browser-cowork-native-query-limits'||value.scope!=='retained-browser-cowork-worker-query'
        ||value.history_only!==true||value.lifecycle_available!==false||value.current_account_limits!==false
        ||value.execution_account_verified!==false||value.metadata_consent!==true||value.source_available!==true
        ||typeof value.sdk_version!=='string'||!COWORK_WORKER_BUILD.test(value.sdk_version)
        ||!['desktop_app','web_claude_ai'].includes(value.native_client_platform)
        ||value.schema_qualification_sha256!==COWORK_QUOTA_RECORD_CHECK_SHA256
        ||!Array.isArray(value.limits)||!value.limits.length||value.limits.length>2
        ||typeof value.source_read_epoch!=='string'||!value.source_read_epoch||value.source_read_epoch.length>512)return null;
      var token=/^[A-Za-z0-9_.:-]{1,200}$/;
      if(!token.test(value.query_id||'')||!token.test(value.sdk_session_id||'')||!/^cse_[A-Za-z0-9]{1,160}$/.test(value.native_session_id||'')
        ||value.native_session_id!==watch.conversation_id||value.tab_id!==watch.tab_id||value.frontend_session_id!==value.native_session_id
        ||!['allowed','allowed_warning','rejected'].includes(value.native_status))return null;
      // The watch's page: its session's own /cowork/<cse> route, or (merged transport) its bound chat's own /chat/<uuid> page,
      // which the server serves the report read there for (lib/browser_cowork_query_limits_store.js watchChat).
      var page=new URL(watch.url),epoch=value.metadata_source_epoch,chat=typeof watch.chat_conversation_id==='string'?watch.chat_conversation_id.toLowerCase():'';
      if(page.origin!=='https://claude.ai'||page.username||page.password||page.search||page.hash
        ||page.pathname!=='/cowork/'+value.native_session_id&&!(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(chat)&&page.pathname==='/chat/'+chat)
        ||typeof epoch!=='string'||!/^[A-Za-z0-9_-]{8,100}:(0|[1-9][0-9]{0,15})$/.test(epoch)
        ||value.source_epoch!==epoch||value.source_key!==JSON.stringify(['claude',value.native_session_id,watch.tab_id,epoch.split(':')[0]]))return null;
      var at=Date.parse(value.source_observed_at),linked=Date.parse(watch.linked_at),stated=Date.parse(value.stated_at);
      if(!isFinite(at)||!isFinite(linked)||!isFinite(stated)||at<linked||stated>at||!isFinite(nowMs)||at>nowMs||nowMs-at>75000)return null;
      var groups={
 cse:['native_session_id','nativeSessionId','nativeSessionID','cse_id','cseId','cseID','cascadeId','cascade_id','frontend_session_id','frontendSessionId','frontendSessionID','conversation_id','conversationId','conversationID','conversation_uuid','conversationUuid','conversationUUID'],
 query:['query_id','queryId','queryID','query_uuid','queryUuid','queryUUID','native_query_id','nativeQueryId','nativeQueryID','native_query_uuid','nativeQueryUuid','nativeQueryUUID','native_turn_id','current_query_id','currentQueryId','parent_query_id','parentQueryId','user_message_uuid','userMessageUuid','userMessageUUID'],
 sdk:['sdk_session_id','sdkSessionId','sdkSessionID','worker_session_id','workerSessionId','workerSessionID','native_sdk_session_id','nativeSdkSessionId','nativeSDKSessionId','nativeSdkSessionID','nativeSDKSessionID','sessionUUID'],
 actor:['parent_tool_use_id','parentToolUseId','parentToolUseID','parent_tool_id','parentToolId','parent_id','parentId','parentID','parent_task_id','parentTaskId','parent_session_id','parentSessionId','parentSessionID','parent_conversation_id','parentConversationId','parentConversationID','agent_id','agentId','agentID','agent_uuid','agentUuid','agentUUID','native_agent_id','nativeAgentId','nativeAgentID','child_id','childId','childID','child_uuid','childUuid','childUUID','native_child_id','nativeChildId','nativeChildID','subagent_id','subagentId','subagentID','subagent_uuid','subagentUuid','subagentUUID','task_id','taskId','taskID','native_task_id','nativeTaskId','nativeTaskID','tool_use_id','toolUseId','toolUseID','tool_id','toolId','task_tool_use_id','taskToolUseId','native_tool_id','nativeToolId','nativeToolID','native_tool_use_id','nativeToolUseId','nativeToolUseID','request_id','requestId','provider_request_id','providerRequestId','event_id','eventId','eventID','event_uuid','eventUuid','eventUUID','uuid']};
      var expected={cse:value.native_session_id,query:value.query_id,sdk:value.sdk_session_id,actor:null};
      var count=0,seen=new Set();
      function scan(o,depth){
        if(!o||typeof o!=='object')return true;
        if(depth>32||++count>50000||seen.has(o)||![Object.prototype,Array.prototype,null].includes(Object.getPrototypeOf(o))||Object.getOwnPropertySymbols(o).length)return false;
        seen.add(o);var keys=Object.getOwnPropertyNames(o);
        if(keys.length>10000||keys.some(function(k){var d=Object.getOwnPropertyDescriptor(o,k);return !d||!Object.hasOwn(d,'value');}))return false;
        for(var g in groups)for(var n=0;n<groups[g].length;n++){var k=groups[g][n];if(Object.hasOwn(o,k)&&o[k]!==expected[g])return false;}
        for(var k of ['session_id','sessionId','sessionID'])if(Object.hasOwn(o,k)&&o[k]!==value.native_session_id)return false;
        for(var k of ['host','remote_host','remoteHost','remoteHostID','execution_host','executionHost','source_host','sourceHost','origin_host','originHost'])if(Object.hasOwn(o,k)&&![null,'','local'].includes(o[k]))return false;
        for(var k of ['execution_source','executionSource'])if(Object.hasOwn(o,k)&&o[k]!=='local')return false;
        for(var k of ['execution_mode','executionMode'])if(Object.hasOwn(o,k)&&o[k]!=='local')return false;
        if(Object.hasOwn(o,'hostname')&&!['local','claude.ai',null,''].includes(o.hostname))return false;
        for(var k of ['provider','provider_kind','providerKind'])if(Object.hasOwn(o,k)&&!['claude','anthropic','firstParty'].includes(o[k]))return false;
        if(Object.hasOwn(o,'surface')&&o.surface!=='cowork')return false;
        for(var k of ['agent_ids','agentIds','subagent_ids','subagentIds','child_ids','childIds','task_ids','taskIds'])if(Object.hasOwn(o,k)&&(!Array.isArray(o[k])||!o[k].length||o[k].length>100||o[k].some(function(v){return v!==null;})))return false;
        for(var k of ['source','source_kind','sourceKind','origin_source','originSource'])if(Object.hasOwn(o,k)&&!['local','browser'].includes(o[k]))return false;
        for(var k of ['isReplay','is_replay','replay','isSidechain','isSideChain','is_sidechain','sidechain','invalid_attribution','invalidAttribution','is_background_agent','isBackgroundAgent','isControl','source_refused','sourceRefused'])if(Object.hasOwn(o,k)&&o[k]!==false)return false;
        for(var k of ['account_id','accountId','account_uuid','accountUuid','org_id','orgId','org_uuid','orgUuid','organization_id','organizationId'])if(Object.hasOwn(o,k)&&o[k]!==null)return false;
        for(var pair of [[['source_epoch','sourceEpoch','metadata_source_epoch','metadataSourceEpoch','metadata_epoch','metadataEpoch'],epoch],[['source_key','sourceKey','metadata_source_key','metadataSourceKey'],value.source_key],[['source_read_epoch','sourceReadEpoch'],value.source_read_epoch]])for(var k of pair[0])if(Object.hasOwn(o,k)&&o[k]!==pair[1])return false;
        for(var k of ['metadata_consent','metadataConsent','metadata_optin','metadataOptin','metadata_enabled','metadataEnabled','source_available','sourceAvailable','shouldQuery'])if(Object.hasOwn(o,k)&&o[k]!==true)return false;
        for(var k of ['sdk_version','sdkVersion','claude_code_version','claudeCodeVersion'])if(Object.hasOwn(o,k)&&o[k]!==value.sdk_version)return false;
        for(var pair of [[['query_ids','queryIds','native_query_ids','nativeQueryIds','user_message_uuids','userMessageUuids','userMessageUUIDs'],value.query_id],[['frontend_session_ids','frontendSessionIds','conversation_ids','conversationIds','native_session_ids','nativeSessionIds','cse_ids','cseIds'],value.native_session_id],[['session_ids','sessionIds','sdk_session_ids','sdkSessionIds','worker_session_ids','native_sdk_session_ids','nativeSdkSessionIDs'],value.sdk_session_id]])for(var k of pair[0])if(Object.hasOwn(o,k)&&(k==='nativeSdkSessionIDs'?!sdkList(o[k]):(!Array.isArray(o[k])||!o[k].length||o[k].length>100||o[k].some(function(v){return v!==pair[1];}))))return false;
        return keys.every(function(k){return k==='length'&&Array.isArray(o)||scan(o[k],depth+1);});
      }
      if(!scan(watch,0))return null;
      // These two established Task SDK aliases have the same SDK role as watch aliases.
      // Selected watches are checked above; other Task watch slots are not this owner frame.
      function sdkList(v){
        if(!Array.isArray(v)||Object.getPrototypeOf(v)!==Array.prototype||Object.getOwnPropertySymbols(v).length)return false;
        var size=Object.getOwnPropertyDescriptor(v,'length');
        if(!size||!Object.hasOwn(size,'value')||size.value<1||size.value>100||Object.getOwnPropertyNames(v).length!==size.value+1)return false;
        for(var i=0;i<size.value;i++){var d=Object.getOwnPropertyDescriptor(v,String(i));if(!d||!Object.hasOwn(d,'value')||d.value!==value.sdk_session_id)return false;}
        return true;
      }
      var taskSeen=new Set(),taskCount=0;
      function taskSDK(o,depth){
        if(!o||typeof o!=='object')return true;
        if(depth>32||++taskCount>50000||taskSeen.has(o)||![Object.prototype,Array.prototype,null].includes(Object.getPrototypeOf(o))||Object.getOwnPropertySymbols(o).length)return false;
        taskSeen.add(o);var keys=Object.getOwnPropertyNames(o);
        if(keys.length>10000||keys.some(function(k){var d=Object.getOwnPropertyDescriptor(o,k);return !d||!Object.hasOwn(d,'value');}))return false;
        if(Object.hasOwn(o,'nativeSDKSessionID')&&o.nativeSDKSessionID!==value.sdk_session_id)return false;
        if(Object.hasOwn(o,'nativeSdkSessionIDs')&&!sdkList(o.nativeSdkSessionIDs))return false;
        return keys.every(function(k){return depth===0&&['watch_tracking','paused_watch_tracking','completed_watch_tracking'].includes(k)||k==='length'&&Array.isArray(o)||taskSDK(o[k],depth+1);});
      }
      if(!taskSDK(task,0))return null;
      var kinds=new Set(),limits=[];
      for(var v of value.limits){var minutes=v.native_kind==='five_hour'?300:v.native_kind==='seven_day'?10080:null;
        if(!minutes||kinds.has(v.native_kind)||v.window_minutes!==minutes||!coworkQuotaWindowRead(v.native_kind,v.native_utilization,v.native_resets_at_seconds,stated)
          ||v.used_percent!==v.native_utilization*100||!isFinite(v.used_percent)||!Number.isSafeInteger(v.native_resets_at_seconds)||v.native_resets_at_seconds<=0
          ||new Date(v.native_resets_at_seconds*1000).toISOString()!==v.resets_at||v.stated_at!==value.stated_at
          ||v.native_event_id!==value.native_event_id||v.native_sequence!==value.native_sequence)return null;
        kinds.add(v.native_kind);limits.push({label:minutes===300?'5-hour':'Weekly',usedPercent:v.used_percent,resetsAt:v.resets_at});
      }
      return {label:'Historical Cowork worker quota',statedAt:value.stated_at,accountIdentity:'unknown',limits:limits};
    }catch(_){return null;}
  }

  function codePermissionTime(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return NaN;
    var parts=value.slice(0,10).split('-').map(Number),year=parts[0],month=parts[1],day=parts[2];
    var days=[31,year%4===0 && (year%100!==0 || year%400===0)?29:28,31,30,31,30,31,31,30,31,30,31];
    return month>=1 && month<=12 && day>=1 && day<=days[month-1] ? Date.parse(value) : NaN;
  }
  // Browser counterpart of the plugin source's watchSignature. Only this
  // validated top-level observer clocks are volatile; link/consent facts stay bound.
  function pluginWindowWatchSignature(watch) {
    var count=0,seen=new Set();
    function copy(value,depth) {
      if(depth>8||++count>256)throw Error('watch bound');
      if(value===null||typeof value==='string'||typeof value==='boolean')return value;
      if(typeof value==='number'&&Number.isFinite(value))return value;
      if(typeof value!=='object'||seen.has(value))throw Error('watch data');
      seen.add(value);var result=Array.isArray(value)?[]:Object.create(null);
      for(var pair of Object.entries(Object.getOwnPropertyDescriptors(value))) {
        if(!Object.prototype.hasOwnProperty.call(pair[1],'value'))throw Error('watch accessor');
        result[pair[0]]=copy(pair[1].value,depth+1);
      }
      seen.delete(value);return result;
    }
    var value=copy(watch,0);
    if(!value||typeof value!=='object'||Array.isArray(value))throw Error('watch object');
    for(var key of ['last_seen_at','completion_hint_at','busy_hold_cap_cleared_at'])if(Object.prototype.hasOwnProperty.call(value,key)) {
      var clock=value[key];
      if(clock!==null&&(typeof clock!=='string'||!Number.isFinite(Date.parse(clock))||new Date(clock).toISOString()!==clock))throw Error('watch observation clock');
      delete value[key];
    }
    return JSON.stringify(value);
  }
  function historicalPluginContextWindow(task, report, nowMs) {
    try {
      var watch = taskLiveBinding(task);
      if (!watch || watch.kind !== 'ide_agent' || watch.provider !== 'claude'
        || ['plugin','vscode','claude-code-plugin'].indexOf(watch.surface) < 0
        || watch.execution_mode === 'cloud') return null;
      if(watch.source==='ssh')return null;
      if(watch.host&&['local','localhost'].indexOf(watch.host)<0||watch.remote_host&&['local','localhost'].indexOf(watch.remote_host)<0
        ||report?.execution_source==='ssh')return null;
      if (!report || report.source !== 'claude-plugin-recorded-sdk-turn-end-window'
        || report.task_id !== task.id || report.session_id !== watch.session_id
        || report.watch_binding !== pluginWindowWatchSignature(watch)
        || report.history_only !== true || report.native_producer_current !== false
        || report.current_context_usage !== false || report.lifecycle_available !== false
        || report.metadata_enabled !== true || report.source_available !== true
        || typeof report.source_epoch !== 'string' || !report.source_epoch
        || typeof report.source_key !== 'string' || !/^[a-f0-9]{64}$/.test(report.source_key)
        || typeof report.query_id !== 'string' || !report.query_id
        || !/^[a-f0-9]{64}$/.test(report.query_sha256 || '')
        || typeof report.model !== 'string' || !report.model || report.model.length > 100
        || !Number.isSafeInteger(report.context_window_tokens) || report.context_window_tokens < 1) return null;
      var observed = Date.parse(report.source_observed_at), checked = Date.parse(report.source_checked_at);
      var expiry = report.view_lease_expires_at_ms;
      if (!Number.isFinite(nowMs) || !Number.isFinite(observed) || !Number.isFinite(checked)
        || !Number.isFinite(report.native_result_observed_at_ms) || observed !== Math.trunc(report.native_result_observed_at_ms) || observed > checked || checked > nowMs
        || !Number.isFinite(expiry) || expiry <= nowMs || expiry <= checked || expiry > checked + 75000) return null;
      return {label:'Reported turn-end context window', tokens:report.context_window_tokens,
        model:report.model, reportedAt:report.source_observed_at, leaseExpiresAtMs:expiry};
    } catch (_) { return null; }
  }

  function desktopAccountWatch(watch) {
    return (claudeDesktopBinding(watch) && watch.stream_optin !== false) || cloudDesktopAccountWatch(watch);
  }

  function cloudDesktopAccountWatch(watch) {
    return !!watch && watch.kind==='ide_agent' && watch.provider==='claude' && watch.source==='local'
      && watch.surface==='claude-code-desktop-cloud' && watch.execution_mode==='cloud'
      && watch.source_kind==='claude-code-cloud-native-cache' && watch.stream_optin===true && watch.clear_cancelled!==true
      && !watch.host && !watch.remote_host && /^session_[A-Za-z0-9]{1,160}$/.test(watch.session_id || '')
      && /^cse_[A-Za-z0-9]{1,160}$/.test(watch.native_session_id || '');
  }

  function cloudDesktopAccountBinding(task, watch) {
    var owner = watch.native_owner_source === 'open-worker' && watch.cache_owner_sha256 == null
      ? 'open-worker' : watch.native_owner_source == null && /^[a-f0-9]{64}$/.test(watch.cache_owner_sha256 || '')
        ? watch.cache_owner_sha256 : '';
    if (!owner || !watch.repository || !Number.isFinite(Date.parse(watch.linked_at))) return '';
    return JSON.stringify([task.id,watch.kind,watch.provider,watch.source,watch.surface,watch.execution_mode,
      watch.source_kind,watch.session_id,watch.native_session_id,owner,watch.repository,watch.linked_at,watch.stream_optin===true]);
  }

  function visibleDesktopAccountLines(task, value, nowMs) {
    var watch = taskLiveBinding(task), cloud = cloudDesktopAccountWatch(watch);
    if (!desktopAccountWatch(watch) || value?.source !== 'claude-desktop-visible-settings'
      || value.scope !== 'signed-in-desktop-settings-snapshot' || value.task_id !== task.id
      || value.session_id !== watch.session_id || value.execution_account_verified !== false
      || !(cloud ? value.watch_binding && value.watch_binding===cloudDesktopAccountBinding(task,watch)
        : watchBindingMatches(value.watch_binding,watch)) || !Array.isArray(value.snapshots) || value.snapshots.length > 2) return [];
    if (cloud && (!cloudDesktopAccountTask(task,watch)
      || value.billing_account_verified!==false || value.current_app_account_verified!==false
      || value.native_session_id!==watch.native_session_id || value.task_created_at!==task.created_at
      || value.watch_slot!==(task.watch_tracking===watch?'active':'completed')
      || new Set(value.snapshots.map(snapshot=>snapshot?.pane)).size!==value.snapshots.length)) return [];
    var lines = [], balance = null;
    var money = minor => Number.isSafeInteger(minor) && minor >= 0 && minor <= 99999999999
      ? '$' + (minor / 100).toFixed(2) : null;
    var date = label => typeof label === 'string' && /^(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) [0-9]{1,2}, 20[0-9]{2}$/.test(label);
    for (var snapshot of value.snapshots) {
      var at = Date.parse(snapshot?.observed_at), expiresAt = snapshot?.expires_at_ms;
      if (snapshot?.currency !== 'USD' || !['billing','usage'].includes(snapshot.pane)
        || !Number.isFinite(at) || at > nowMs || expiresAt !== at + 75000 || nowMs >= expiresAt) continue;
      var title = 'Claude Desktop signed-in settings, observed ' + formatLocalTime(at, nowMs, false) + ' · execution account unverified';
      var add = (kind,text) => lines.push({kind,text,title,expiresAt});
      var dollars = !cloud || snapshot.pane === 'billing' ? money(snapshot.credit_balance_minor) : null;
      if (dollars && (!balance || at > balance.at)) balance = {kind:'financial',text:'Usage credits balance: '+dollars,title,expiresAt,at};
      if (snapshot.pane === 'usage') {
        var weekly = snapshot.weekly;
        if (Number.isInteger(weekly?.used_percent) && weekly.used_percent >= 0 && weekly.used_percent <= 100
          && /^Resets (?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday) (?:[1-9]|1[0-2]):[0-5][0-9] [AP]M$/.test(weekly.reset || '')) {
          add('limit','Claude Desktop account weekly: '+weekly.used_percent+'% used · '+weekly.reset);
        }
        var purchased = cloud ? money(snapshot.purchased_credit_remaining_minor) : null;
        if (purchased) add('financial','Purchased usage credits remaining: '+purchased);
        var used = money(snapshot.extra_usage?.used_minor), cap = money(snapshot.extra_usage?.limit_minor);
        if (used && cap) add('financial',cloud ? 'Claude Desktop monthly spend limit: '+used+' of '+cap : 'Claude Desktop monthly spend: '+used+' of '+cap);
      } else {
        var monthly = money(snapshot.ai_credits?.monthly_minor), next = snapshot.ai_credits?.next_credit;
        if (monthly && date(next)) add('financial','Monthly API credit: '+monthly+' · Next credit '+next);
        if (date(snapshot.billing_period?.next_renewal)) add('financial','Claude subscription renews '+snapshot.billing_period.next_renewal);
      }
    }
    if (balance) {
      delete balance.at;
      lines.push(balance);
    }
    if (lines.length) lines.unshift({kind:'scope',
      text:'Claude Desktop signed-in settings · execution account unverified',
      expiresAt:Math.max.apply(null, lines.map(line=>line.expiresAt))});
    return lines;
  }

  function cloudDesktopAccountTask(task, watch) {
    return cloudDesktopAccountWatch(watch) && !!cloudDesktopAccountBinding(task,watch)
      && Number.isFinite(Date.parse(task.created_at)) && !task.paused_watch_tracking && !task.cursor_tracking
      && (task.watch_tracking === watch ? !task.completed_watch_tracking
        : task.completed_watch_tracking === watch && !!task.watch_finished && !task.watch_finished.needs_input);
  }

  function visibleCodeQuota(task,value,nowMs) {
    try {
      var watch=taskLiveBinding(task);
      if(!watch||watch.kind!=='ide_agent'||watch.provider!=='claude'||watch.source!=='local'
        ||watch.surface!=='claude-code-desktop-cloud'||watch.execution_mode!=='cloud'
        ||!value||value.task_id!==task.id||value.session_id!==watch.session_id||!watchBindingMatches(value.watch_binding,watch)
        ||value.source!=='native-claude-code-cloud-visible-quota'||value.scope!=='visible-app-summary-in-linked-session'
        ||value.history_only!==true||value.historical!==true||value.visibility_required_at_acquisition!==true
        ||value.lifecycle_available!==false||value.current_app_account_verified!==false
        ||value.billing_account_verified!==false||value.execution_account_verified!==false
        ||value.metadata_enabled!==true||typeof value.metadata_epoch!=='string'||!value.metadata_epoch
        ||typeof value.app_version!=='string'||!value.app_version||value.app_version.length>200||/[\0\r\n]/.test(value.app_version)
        ||!(/^[a-f0-9]{64}$/).test(value.app_asar_sha256||'')
        ||value.native_reported_at!==null||value.observation_clock!=='native-AX-read-start'
        ||!['link','explicit-refresh'].includes(value.acquisition_mode)
        ||!Number.isFinite(nowMs)||!Number.isFinite(Date.parse(value.source_observed_at))
        ||value.source_observed_at!==value.observed_at||Date.parse(value.source_observed_at)>nowMs
        ||!Number.isFinite(value.lease_expires_at_ms)||nowMs>=value.lease_expires_at_ms
        ||value.lease_expires_at_ms-Date.parse(value.source_observed_at)!==75000
        ||!value.session||!Number.isInteger(value.session.percent)||value.session.percent<0||value.session.percent>100)return null;
      var lines=['Session: '+value.session.percent+'%'];
      if(value.session.reset_literal)lines.push(value.session.reset_literal);
      for(var pair of [['weekly_all','Weekly · all models'],['weekly_scoped','Weekly · '+(value.weekly_scoped&&value.weekly_scoped.model_label)]]){
        var v=value[pair[0]];if(v){if(!Number.isInteger(v.percent)||v.percent<0||v.percent>100)return null;
          lines.push(pair[1]+': '+v.percent+'%'+(v.reset_literal?' · '+v.reset_literal:''));}
      }
      if(value.plan_label)lines.push('Plan: '+value.plan_label);
      if(value.credits_literal)lines.push('Usage credits: '+value.credits_literal);
      return{label:'Visible app quota snapshot',observedAt:value.source_observed_at,lines:lines,leaseExpiresAtMs:value.lease_expires_at_ms};
    }catch(_){return null;}
  }

var CURRENT_PERMISSION_GROUPS={
 session:new Set(['session_id','sessionId','sessionID']),
 cse:new Set(['code_session_id','codeSessionId','codeSessionID','cse_id','cseId','cseID','native_session_id','nativeSessionId','nativeSessionID']),
 frontend:new Set(['frontend_session_id','frontendSessionId','frontendSessionID']),
 sdk:new Set(['sdk_session_id','sdkSessionId','sdkSessionID','native_sdk_session_id','nativeSdkSessionId','nativeSdkSessionID','nativeSDKSessionId','nativeSDKSessionID','worker_session_id','workerSessionId','workerSessionID']),
 query:new Set(['user_message_uuid','userMessageUuid','userMessageUUID','query_id','queryId','queryID','query_uuid','queryUuid','queryUUID','native_query_id','nativeQueryId','nativeQueryID','native_query_uuid','nativeQueryUuid','native_turn_id','nativeTurnId','nativeTurnID','execution_id','executionId','executionID','generation_id','generationId','generationID']),
 actor:new Set(['agent_id','agentId','agentID','native_agent_id','nativeAgentId','nativeAgentID','native_child_id','nativeChildId','nativeChildID','native_task_id','nativeTaskId','nativeTaskID','task_id','taskId','taskID','child_task_id','childTaskId','childTaskID','child_id','childId','childID','subagent_id','subagentId','subagentID','parent_agent_id','parentAgentId','parentAgentID']),
 parent:new Set(['parent_tool_use_id','parentToolUseId','parentToolUseID']),
 tool:new Set(['tool_use_id','toolUseId','toolUseID','tool_id','toolId','toolID','native_tool_id','nativeToolId','nativeToolID','native_tool_use_id','nativeToolUseId','nativeToolUseID']),
 host:new Set(['host','hostname','remote_host','remoteHost','remoteHostID','source_host','sourceHost','origin_host','originHost','execution_host','executionHost']),
 source:new Set(['execution_source','executionSource','origin_source','originSource']),mode:new Set(['execution_mode','executionMode'])};
// Plural ownership is the same role claim as its singular counterpart, not
// untrusted descriptive metadata. Keep each present list bounded and unanimous.
var CURRENT_PERMISSION_PLURAL_GROUPS={
 session:new Set(['session_ids','sessionIds','sessionIDs']),
 cse:new Set(['code_session_ids','codeSessionIds','codeSessionIDs','cse_ids','cseIds','cseIDs','native_session_ids','nativeSessionIds','nativeSessionIDs']),
 frontend:new Set(['frontend_session_ids','frontendSessionIds','frontendSessionIDs']),
 sdk:new Set(['sdk_session_ids','sdkSessionIds','sdkSessionIDs','native_sdk_session_ids','nativeSdkSessionIds','nativeSdkSessionIDs','nativeSDKSessionIds','nativeSDKSessionIDs','worker_session_ids','workerSessionIds','workerSessionIDs']),
 query:new Set(['query_ids','queryIds','queryIDs','query_uuids','queryUuids','queryUUIDs','native_query_ids','nativeQueryIds','nativeQueryIDs','native_query_uuids','nativeQueryUuids','nativeQueryUUIDs','native_turn_ids','nativeTurnIds','nativeTurnIDs','execution_ids','executionIds','executionIDs','generation_ids','generationIds','generationIDs','user_message_uuids','userMessageUuids','userMessageUUIDs']),
 actor:new Set(['agent_ids','agentIds','agentIDs','native_agent_ids','nativeAgentIds','nativeAgentIDs','native_child_ids','nativeChildIds','nativeChildIDs','native_task_ids','nativeTaskIds','nativeTaskIDs','task_ids','taskIds','taskIDs','child_task_ids','childTaskIds','childTaskIDs','child_ids','childIds','childIDs','subagent_ids','subagentIds','subagentIDs','parent_agent_ids','parentAgentIds','parentAgentIDs']),
 parent:new Set(['parent_tool_use_ids','parentToolUseIds','parentToolUseIDs']),
 tool:new Set(['tool_use_ids','toolUseIds','toolUseIDs','tool_ids','toolIds','toolIDs','native_tool_ids','nativeToolIds','nativeToolIDs','native_tool_use_ids','nativeToolUseIds','nativeToolUseIDs']),
 host:new Set(['hosts','hostnames','remote_hosts','remoteHosts','remoteHostIDs','source_hosts','sourceHosts','origin_hosts','originHosts','execution_hosts','executionHosts'])};
  // Same permission-only route classification as lib/claude_cloud_permission_route.js.
  function cloudPermissionSurface(watch) {
    function value(key) { var d=watch&&typeof watch==='object'?Object.getOwnPropertyDescriptor(watch,key):null;return d&&Object.hasOwn(d,'value')?d.value:undefined; }
    if(value('kind')!=='ide_agent'||value('source')!=='local'||value('execution_mode')!=='cloud')return '';
    for(var key of ['host','remote_host'])if([undefined,null,'','local'].indexOf(value(key))<0)return '';
    if([undefined,null,''].indexOf(value('execution_kind'))<0)return '';
    var provider=value('provider'),surface=value('surface'),session=value('session_id'),cse=/^cse_[A-Za-z0-9]{1,160}$/.test(session||'');
    if(cse&&(provider==='claude_cowork'&&surface==='desktop'||provider==='claude'&&surface==='claude-cloud-cowork'))return 'claude-cloud-cowork';
    return provider==='claude'&&surface==='claude-code-desktop-cloud'&&(cse||/^session_[A-Za-z0-9]{1,160}$/.test(session||''))?surface:'';
  }

  function currentNativeChildPermission(task,value,nowMs) {
    try {
      var plain=function(o){return o&&typeof o==='object'&&!Array.isArray(o)&&[Object.prototype,null].indexOf(Object.getPrototypeOf(o))>=0;};
      function passiveObject(o){return plain(o)&&Reflect.ownKeys(o).length<=256&&Reflect.ownKeys(o).every(function(k){var d=Object.getOwnPropertyDescriptor(o,k);return typeof k==='string'&&d&&Object.hasOwn(d,'value');});}
      if(!passiveObject(task)||!passiveObject(value))return null;
      var watch=task.watch_tracking,owner=value.watch_owner,uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i,id=/^[A-Za-z0-9_.:-]{1,200}$/;
      if(!passiveObject(watch)||!passiveObject(owner)||!Number.isFinite(nowMs)||!cloudPermissionSurface(watch)||watch.source!=='local'||watch.execution_mode!=='cloud'||value.source!=='native-claude-cloud-current-child-permission-observation'||value.source_kind!=='physical_native_watch_and_own_complete_sse'||value.task_id!==task.id||value.execution_source!=='local'||value.metadata_enabled!==true||value.source_available!==true||value.current_permission_observation!==true||value.metadata_only!==true||value.history_only!==false||value.lifecycle_available!==false||value.parent_state_available!==false||value.child_state_available!==false||value.native_worker_status!=='requires_action'||value.native_connection_status!=='connected'||value.observation!=='own_unresolved_child_permission'||value.policy!=='exclusive75s_native_event_and_watch_observation_bound_not_vendorTTL'||value.stated_parent_sdk_version!=='2.1.292'||typeof value.watch_binding!=='string'||value.watch_binding.length>65536||typeof value.root_metadata_epoch!=='string'||!value.root_metadata_epoch||value.root_metadata_epoch.length>256||!/^[a-f0-9]{64}$/.test(value.metadata_epoch||'')||!/^[a-f0-9]{64}$/.test(value.source_epoch||'')||!/^[a-f0-9]{64}$/.test(value.watch_binding_sha256||'')||!/^cse_[A-Za-z0-9]{1,160}$/.test(value.session_id||'')||!(cloudPermissionSurface(watch)==='claude-cloud-cowork'?/^cse_[A-Za-z0-9]{1,160}$/:/^session_[A-Za-z0-9]{1,160}$/).test(value.frontend_session_id||'')||[value.session_id,value.frontend_session_id].indexOf(watch.session_id)<0||!uuid.test(value.query_id||'')||!uuid.test(value.sdk_session_id||'')||!uuid.test(value.request_id||'')||!id.test(value.child_id||'')||!id.test(value.parent_tool_use_id||'')||!id.test(value.tool_use_id||'')||value.parent_tool_use_id===value.tool_use_id||!id.test(value.tool_name||''))return null;
      var allowed=['source','source_kind','label','source_label','task_id','session_id','frontend_session_id','query_id','sdk_session_id','stated_parent_sdk_version','child_id','parent_tool_use_id','tool_use_id','tool_name','request_id','request_at','request_sequence','tool_call_sequence','native_watch_updated_at','native_watch_last_event_at','native_worker_status','native_connection_status','observation','current_permission_observation','metadata_only','history_only','lifecycle_available','parent_state_available','child_state_available','policy','source_epoch','source_observed_at','lease_expires_at_ms','execution_source','watch_owner','watch_binding','watch_binding_sha256','metadata_enabled','source_available','metadata_epoch','root_metadata_epoch','current_request_body'];
      if(Object.keys(value).some(function(k){return allowed.indexOf(k)<0;}))return null;
      var enabled=['source_available','sourceAvailable','metadata_available','metadataAvailable','source_enabled','sourceEnabled','metadata_enabled','metadataEnabled','metadata_consent','metadataConsent'],refused=['isSidechain','isSideChain','is_sidechain','sidechain','isReplay','is_replay','replay','invalidAttribution','invalid_attribution','source_refused','sourceRefused','metadata_refused','metadataRefused'];
      var expected={session:watch.session_id,cse:value.session_id,frontend:value.frontend_session_id,sdk:value.sdk_session_id,query:value.query_id,actor:null,parent:null,tool:null},nodes=0,chars=0,seen=new Set();
      function agrees(group,x){return group==='host'?x===null||x==='':group==='source'?x==='local':group==='mode'?x==='cloud':x===expected[group];}
      function scope(o,depth){if(++nodes>2048||depth>12)return false;if(o===null||typeof o==='boolean')return true;if(typeof o==='string'){chars+=o.length;return o.length<=8192&&chars<=65536;}if(typeof o==='number')return Number.isFinite(o);if(typeof o!=='object'||seen.has(o)||!Array.isArray(o)&&!plain(o))return false;seen.add(o);var keys=Reflect.ownKeys(o);if(keys.length>256)return false;for(var key of keys){if(key==='length'&&Array.isArray(o))continue;if(typeof key!=='string')return false;var d=Object.getOwnPropertyDescriptor(o,key);if(!d||!Object.hasOwn(d,'value'))return false;var x=d.value;for(var group of Object.keys(CURRENT_PERMISSION_GROUPS))if(CURRENT_PERMISSION_GROUPS[group].has(key)&&!agrees(group,x))return false;for(var group of Object.keys(CURRENT_PERMISSION_PLURAL_GROUPS))if(CURRENT_PERMISSION_PLURAL_GROUPS[group].has(key)&&(!Array.isArray(x)||!x.length||x.length>64||!x.every(function(v){return agrees(group,v);})))return false;if(['conversation_id','conversationId','conversationID','conversation_uuid','conversationUuid','conversationUUID'].indexOf(key)>=0&&[value.session_id,value.frontend_session_id,(cloudPermissionSurface(watch)==='claude-cloud-cowork'?'cowork:':'code:')+value.session_id].indexOf(x)<0)return false;if((key==='source'||key==='execution_source'||key==='executionSource')&&x!=='local'||key==='provider'&&x!==watch.provider||key==='execution_kind'&&x!==null&&x!=='')return false;if(enabled.indexOf(key)>=0&&x!==true||refused.indexOf(key)>=0&&x!==false||['is_background_agent','isBackgroundAgent'].indexOf(key)>=0&&x!==false)return false;if(!scope(x,depth+1))return false;}return true;}
      if(!scope(watch,0)||!watchBindingMatches(value.watch_binding,watch))return null;
      // A cached source must also remain eligible for its actual Task. Reuse
      // the source's primary ownership/privacy namespace without sharing walk state.
      nodes=0;chars=0;seen=new Set();if(!scope(task,0))return null;
      for(var key of ['kind','provider','surface','execution_mode','source','session_id','linked_at'])if(!Object.hasOwn(owner,key)||owner[key]!==watch[key])return null;
      if(owner.host!=='local')return null;var ownerKeys=['kind','provider','surface','execution_mode','source','host','session_id','linked_at','native_session_id','conversation_id','stream_optin'].concat(enabled,refused);
      for(var key of Object.keys(owner))if(ownerKeys.indexOf(key)<0||key!=='host'&&owner[key]!==watch[key])return null;
      for(var key of ['metadata_epoch','metadataEpoch','metadata_source_epoch','metadataSourceEpoch'])if(Object.hasOwn(watch,key)&&watch[key]!==value.metadata_epoch)return null;
      for(var key of ['source_epoch','sourceEpoch'])if(Object.hasOwn(watch,key)&&watch[key]!==value.source_epoch)return null;
      var requested=codePermissionTime(value.request_at),updated=codePermissionTime(value.native_watch_updated_at),observed=codePermissionTime(value.source_observed_at),linked=codePermissionTime(watch.linked_at),expires=value.lease_expires_at_ms;
      if(!Number.isFinite(requested)||!Number.isFinite(updated)||!Number.isFinite(observed)||!Number.isFinite(linked)||value.native_watch_last_event_at!==value.request_at||updated<requested||observed<updated||linked>observed||observed>nowMs||requested>nowMs||updated>nowMs||!Number.isFinite(expires)||expires<=nowMs||expires<=observed||expires>Math.min(requested+75000,updated+75000,observed+75000))return null;
      function sequence(x){var n=typeof x==='number'?x:typeof x==='string'&&/^(0|[1-9][0-9]{0,15})$/.test(x)?Number(x):NaN;return Number.isSafeInteger(n)&&n>=0;}
      if(!sequence(value.request_sequence)||!sequence(value.tool_call_sequence))return null;
      var model={label:'Child approval observed',sourceLabel:'Current bounded native permission observation',childId:value.child_id,toolName:value.tool_name,toolId:value.tool_use_id,parentToolId:value.parent_tool_use_id,requestId:value.request_id,requestedAt:value.request_at,watchAt:value.native_watch_updated_at,queryId:value.query_id,sdkSessionId:value.sdk_session_id,sourceEpoch:value.source_epoch,metadataEpoch:value.metadata_epoch,leaseExpiresAtMs:expires,scope:'Metadata only · bounded native observation · no lifecycle authority'};var details=currentPermissionRequestDetails(task,value);if(details){model.requestDetails=details;model.scope='Bounded native observation · request text under body consent · no lifecycle authority';}return model;
    } catch (_) {return null;}
  }

  function currentPermissionRequestDetails(task,value) {
    try {
      var watch=task.watch_tracking,body=value.current_request_body,nodes=0,chars=0,seen=new Set();
      function bounded(x,d){if(++nodes>2048||d>12)return false;if(x===null||typeof x==='boolean')return true;if(typeof x==='number')return Number.isFinite(x);if(typeof x==='string'){chars+=x.length;return x.length<=8192&&chars<=65536;}if(typeof x!=='object'||seen.has(x)||!Array.isArray(x)&&Object.getPrototypeOf(x)!==Object.prototype)return false;seen.add(x);var keys=Reflect.ownKeys(x);if(keys.length>256)return false;return keys.every(function(k){if(k==='length'&&Array.isArray(x))return true;var a=Object.getOwnPropertyDescriptor(x,k);return typeof k==='string'&&a&&Object.hasOwn(a,'value')&&bounded(a.value,d+1);});}
      if(watch.stream_optin!==true||!body||!bounded(body,0)||JSON.stringify(body).length>75000||body.source!=='native-claude-cloud-current-child-permission-request-body'||body.source_kind!=='same_qualified_native_watch_and_own_complete_sse_request'||body.body_enabled!==true||body.metadata_only!==false||body.history_only!==false||body.lifecycle_available!==false||body.response_present!==false||body.result_present!==false||body.current_gate_available!==false||typeof body.body_epoch!=='string'||!body.body_epoch||body.body_epoch.length>256||body.lease_expires_at_ms!==value.lease_expires_at_ms)return null;
      var allowed=['source','source_kind','task_id','session_id','frontend_session_id','query_id','sdk_session_id','child_id','parent_tool_use_id','tool_use_id','tool_name','request_id','request_at','source_epoch','metadata_epoch','body_epoch','body_enabled','metadata_only','history_only','lifecycle_available','response_present','result_present','current_gate_available','lease_expires_at_ms','request'];
      if(Object.keys(body).some(function(k){return allowed.indexOf(k)<0;}))return null;
      for(var k of ['task_id','session_id','frontend_session_id','query_id','sdk_session_id','child_id','parent_tool_use_id','tool_use_id','tool_name','request_id','request_at','source_epoch','metadata_epoch'])if(body[k]!==value[k])return null;
      for(var k of ['body_epoch','bodyEpoch'])if(Object.hasOwn(watch,k)&&watch[k]!==body.body_epoch)return null;
      var r=body.request,keys=['request_id','child_id','parent_tool_use_id','tool_use_id','request_input','redacted_input_keys','server_prompt','mcp_server','server_display','kind','response_present','result_present','current_gate_available'];
      if(!r||Object.keys(r).some(function(k){return keys.indexOf(k)<0;})||r.kind!=='current_child_permission_request_body'||r.response_present!==false||r.result_present!==false||r.current_gate_available!==false||!r.request_input||Array.isArray(r.request_input)||typeof r.request_input!=='object'||!Array.isArray(r.redacted_input_keys)||r.redacted_input_keys.length)return null;
      for(var k of ['request_id','child_id','parent_tool_use_id','tool_use_id'])if(r[k]!==body[k])return null;
      var lines=[];
      if(r.server_display){var d=r.server_display;if(d.v!==2||typeof d.title!=='string'||typeof d.kind!=='string'||!Array.isArray(d.rows)||Object.keys(d).some(function(k){return ['v','kind','title','rows'].indexOf(k)<0;}))return null;lines.push(d.title);for(var row of d.rows){if(typeof row.id!=='string'||typeof row.label!=='string'||row.style!=null&&typeof row.style!=='string'||Object.keys(row).some(function(k){return ['id','label','style'].indexOf(k)<0;}))return null;lines.push(row.label+' ['+row.id+']'+(row.style?' · '+row.style:''));}}
      if(Object.hasOwn(r,'server_prompt')){if(typeof r.server_prompt!=='string')return null;lines.push(r.server_prompt);}
      if(r.mcp_server){if(typeof r.mcp_server.name!=='string'||typeof r.mcp_server.source!=='string'||Object.keys(r.mcp_server).some(function(k){return ['name','source'].indexOf(k)<0;}))return null;lines.push('MCP '+r.mcp_server.name+' · '+r.mcp_server.source);}
      lines.push('Input: '+JSON.stringify(r.request_input,null,2));return lines;
    }catch(_){return null;}
  }

  function historicalCodeChildPermissions(task,value,nowMs,coworkSse,sseRequestObservation) {
    try {
      var watch=task && task.watch_tracking,owner=value && value.watch_owner;
      if (!watch || task.completed===true || task.status==='done' || cloudPermissionSurface(watch)!==(coworkSse?'claude-cloud-cowork':'claude-code-desktop-cloud') || watch.source!=='local' || watch.execution_mode!=='cloud'
        || watch.host!=null && watch.host!=='' && watch.host!=='local' || watch.remote_host!=null && watch.remote_host!=='' && watch.remote_host!=='local'
        || !value || value.task_id!==task.id || value.source!==(coworkSse?'native-claude-cloud-cowork-sse-permissions':'native-claude-code-app-disk-permissions')
        || value.source_kind!==(coworkSse?'retained_native_cowork_http_cache_sse':'retained_native_code_indexeddb') || value.execution_source!=='local'
        || value.history_only!==true || value.historical!==true || value.lifecycle_available!==false
        || value.current_gate_available!==false || value.native_task_state!==false || value.metadata_enabled!==true
        || typeof value.metadata_epoch!=='string' || !value.metadata_epoch || value.metadata_epoch.length>256
        || !/^[a-f0-9]{64}$/.test(value.source_epoch || '') || !/^[a-f0-9]{64}$/.test(value.watch_binding_sha256 || '')
        || !/^cse_[A-Za-z0-9]{1,160}$/.test(value.session_id || '') || !(coworkSse?/^cse_[A-Za-z0-9]{1,160}$/:/^session_[A-Za-z0-9]{1,160}$/).test(value.frontend_session_id || '')
        || [value.session_id,value.frontend_session_id].indexOf(watch.session_id)<0
        || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value.query_id || '') || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value.sdk_session_id || '')
        || !owner || Array.isArray(owner) || owner.host!=='local' || !Number.isFinite(nowMs)) return null;
      var enabled=['source_available','sourceAvailable','metadata_available','metadataAvailable','source_enabled','sourceEnabled','metadata_enabled','metadataEnabled','metadata_consent','metadataConsent'];
      var refused=['isSidechain','isSideChain','is_sidechain','sidechain','isReplay','is_replay','replay','invalidAttribution','invalid_attribution','source_refused','sourceRefused','metadata_refused','metadataRefused'];
      var keys=['kind','provider','surface','execution_mode','source','session_id','linked_at'];
      for (var key of keys) if (!Object.hasOwn(owner,key) || owner[key]!==watch[key]) return null;
      for (var key of Object.keys(owner)) {
        if (key==='host' || keys.indexOf(key)>=0) continue;
        if (['conversation_id','stream_optin'].concat(enabled,refused).indexOf(key)<0 || owner[key]!==watch[key]) return null;
      }
      for (var key of enabled) if (Object.hasOwn(watch,key) && watch[key]!==true) return null;
      for (var key of refused) if (Object.hasOwn(watch,key) && watch[key]!==false) return null;
      // Match the source reader's known watch roles; an old cached card cannot
      // outlive a changed query/host/SDK or acquire a child through a new alias.
      var aliases={"session":["session_id","sessionId","sessionID"],"cse":["cse_id","cseId","cseID","native_session_id","nativeSessionId","nativeSessionID"],"frontend":["frontend_session_id","frontendSessionId","frontendSessionID"],"sdk":["sdk_session_id","sdkSessionId","sdkSessionID","native_sdk_session_id","nativeSdkSessionId","nativeSdkSessionID","nativeSDKSessionId","nativeSDKSessionID","worker_session_id","workerSessionId","workerSessionID"],"query":["query_id","queryId","queryID","query_uuid","queryUuid","queryUUID","native_query_id","nativeQueryId","nativeQueryID","native_query_uuid","nativeQueryUuid","native_turn_id","nativeTurnId","nativeTurnID","execution_id","executionId","executionID","generation_id","generationId","generationID"],"actor":["agent_id","agentId","agentID","native_agent_id","nativeAgentId","nativeAgentID","native_child_id","nativeChildId","nativeChildID","native_task_id","nativeTaskId","nativeTaskID","task_id","taskId","taskID","child_task_id","childTaskId","childTaskID","child_id","childId","childID","subagent_id","subagentId","subagentID","parent_agent_id","parentAgentId","parentAgentID"],"parent":["parent_tool_use_id","parentToolUseId","parentToolUseID"],"tool":["tool_use_id","toolUseId","toolUseID","tool_id","toolId","toolID","native_tool_id","nativeToolId","nativeToolID","native_tool_use_id","nativeToolUseId","nativeToolUseID"],"host":["host","hostname","remote_host","remoteHost","remoteHostID","source_host","sourceHost","origin_host","originHost","execution_host","executionHost"],"source":["execution_source","executionSource","origin_source","originSource"],"mode":["execution_mode","executionMode"]};
      aliases.query=aliases.query.concat(['user_message_uuid','userMessageUuid','userMessageUUID']);
      aliases.cse=aliases.cse.concat(['code_session_id','codeSessionId','codeSessionID']);
      var expected={session:watch.session_id,cse:value.session_id,frontend:value.frontend_session_id,
        sdk:value.sdk_session_id,query:value.query_id,actor:null,parent:null,tool:null};
      var conversations=['conversation_id','conversationId','conversationID','conversation_uuid','conversationUuid','conversationUUID'];
      var nodes=0,seen=new Set();
      function watchScope(o,depth) {
        if (++nodes>2048 || depth>12) return false;
        if (o===null || typeof o!=='object') return true;
        if (seen.has(o) || Object.keys(o).length>256) return false;seen.add(o);
        for (var group of Object.keys(aliases)) for (var key of aliases[group]) if (Object.hasOwn(o,key)) {
          var x=o[key];
          if (group==='host' ? x!==null && x!=='' : group==='source' ? x!=='local'
            : group==='mode' ? x!=='cloud' : x!==expected[group]) return false;
        }
        for (var key of conversations) if (Object.hasOwn(o,key)
          && [value.session_id,value.frontend_session_id,(coworkSse?'cowork:':'code:')+value.session_id].indexOf(o[key])<0) return false;
        if (Object.hasOwn(o,'source') && o.source!=='local' || Object.hasOwn(o,'provider') && o.provider!==watch.provider) return false;
        if (Object.hasOwn(o,'execution_kind') && o.execution_kind!==null && o.execution_kind!=='') return false;
        for (var key of enabled.concat(['metadata_optin','metadataOptin'])) if (Object.hasOwn(o,key) && o[key]!==true) return false;
        for (var key of refused) if (Object.hasOwn(o,key) && o[key]!==false) return false;
        return Object.keys(o).every(function(key){return watchScope(o[key],depth+1);});
      }
      if (!watchScope(watch,0)) return null;
      var at=codePermissionTime(value.source_observed_at),linked=codePermissionTime(watch.linked_at),expires=value.lease_expires_at_ms;
      if (!Number.isFinite(at) || !Number.isFinite(linked) || linked>at || at>nowMs || !Number.isFinite(expires)
        || expires<=nowMs || expires<=at || expires>at+75000 || !Array.isArray(value.permissions) || !value.permissions.length || value.permissions.length>5000) return null;
      var ids=new Set(),statements=[];
      for (var permission of value.permissions) {
        var requested=codePermissionTime(permission.request_at),decided=codePermissionTime(permission.decision_at),result=codePermissionTime(permission.result_at);
        var requestOnly=sseRequestObservation===true && permission.kind==='historical_child_permission_request';
        if ((!requestOnly && permission.kind!=='historical_child_permission_decision') || permission.request_kind!=='can_use_tool'
          || !/^[A-Za-z0-9_-]{1,160}$/.test(permission.child_id || '') || !/^toolu_[A-Za-z0-9_-]{1,160}$/.test(permission.parent_tool_use_id || '')
          || !/^toolu_[A-Za-z0-9_-]{1,160}$/.test(permission.tool_use_id || '') || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(permission.request_id || '')
          || ids.has(permission.request_id) || !/^[A-Za-z0-9_.:-]{1,200}$/.test(permission.tool_name || '')
          || !Number.isFinite(requested) || requested>at) return null;
        if(requestOnly){
          if(permission.response_present!==false || permission.result_present!==false
            || ['decision','decision_at','decision_sequence','result_at','result_sequence'].some(function(key){return Object.hasOwn(permission,key);})) return null;
        } else if(['allow','deny'].indexOf(permission.decision)<0 || permission.result_present!==true
          || !Number.isFinite(decided) || !Number.isFinite(result) || requested>decided || decided>result || result>at) return null;
        ids.add(permission.request_id);
        if(requestOnly) statements.push({requestId:permission.request_id,childId:permission.child_id,toolName:permission.tool_name,requestedAt:permission.request_at,outcomeNotCaptured:true});
        else statements.push({requestId:permission.request_id,childId:permission.child_id,toolName:permission.tool_name,requestedAt:permission.request_at,
          decision:permission.decision,decidedAt:permission.decision_at,resultAt:permission.result_at});
      }
      var bodies=historicalCodePermissionBodies(watch,value);
      statements.forEach(function(statement){statement.requestDetails=bodies[statement.requestId]||null;});
      return {label:'Historical child permissions',statements:statements,leaseExpiresAtMs:expires};
    } catch (_) { return null; }
  }

  function historicalCodeSseChildPermissions(task,value,nowMs) {
    if (!value || !watchBindingMatches(value.watch_binding,task&&task.watch_tracking) || value.source!=='native-claude-code-cloud-sse-permissions'
      || value.source_kind!=='retained_native_code_http_cache_sse'
      || value.query_scope!=='latest_own_query_in_readable_source'
      || value.stated_parent_sdk_version!=='2.1.292'
      || typeof value.query_terminal_observed!=='boolean'
      || !['sealed_crc_sha256','unsealed_stream_prefix'].includes(value.source_integrity)
      || !Array.isArray(value.permissions) || value.permissions.some(function(p){
        return p.kind!=='historical_child_permission_observation' || p.current_gate_available!==false
          || !(p.response_present===true && p.result_present===true || p.response_present===false && p.result_present===false);
      })) return null;
    var w=task&&task.watch_tracking;
    var plural={agent_ids:null,agentIds:null,agentIDs:null,child_ids:null,childIds:null,childIDs:null,
      native_agent_ids:null,nativeAgentIds:null,nativeAgentIDs:null,native_child_ids:null,nativeChildIds:null,nativeChildIDs:null,
      task_ids:null,taskIds:null,taskIDs:null,native_task_ids:null,nativeTaskIds:null,nativeTaskIDs:null,
      subagent_ids:null,subagentIds:null,subagentIDs:null,
      session_ids:w&&w.session_id,sessionIds:w&&w.session_id,sessionIDs:w&&w.session_id,
      frontend_session_ids:value.frontend_session_id,frontendSessionIds:value.frontend_session_id,frontendSessionIDs:value.frontend_session_id,
      cse_ids:value.session_id,cseIds:value.session_id,cseIDs:value.session_id,
      query_ids:value.query_id,queryIds:value.query_id,queryIDs:value.query_id,
      sdk_session_ids:value.sdk_session_id,sdkSessionIds:value.sdk_session_id,sdkSessionIDs:value.sdk_session_id};
    function pluralScope(node,depth){if(depth>12)return false;if(!node||typeof node!=='object')return true;
      for(var k of Object.keys(node)){if(Object.hasOwn(plural,k)&&(!Array.isArray(node[k])||node[k].length>64||node[k].some(function(x){return x!==plural[k];})))return false;
        if(!pluralScope(node[k],depth+1))return false;}return true;}
    if(!pluralScope(w,0))return null;
    var ownerTask=task && Object.assign({},task,{completed:false,status:task.status==='done'?'idle':task.status});
    var projected=Object.assign({},value,{source:'native-claude-code-app-disk-permissions',source_kind:'retained_native_code_indexeddb',
      permissions:value.permissions.map(function(p){return Object.assign({},p,{kind:p.response_present===false?'historical_child_permission_request':'historical_child_permission_decision'});})});
    var result=historicalCodeChildPermissions(ownerTask,projected,nowMs,false,true);
    if (result) result.label='Historical child permissions · native event stream';
    return result;
  }

  function historicalCoworkSseChildPermissions(task,value,nowMs) {
    if (!value || !watchBindingMatches(value.watch_binding,task&&task.watch_tracking) || value.source!=='native-claude-cloud-cowork-sse-permissions'
      || value.source_kind!=='retained_native_cowork_http_cache_sse'
      || value.query_scope!=='latest_own_query_in_readable_source'
      || value.stated_parent_sdk_version!=='2.1.292'
      || typeof value.query_terminal_observed!=='boolean'
      || !['sealed_crc_sha256','unsealed_stream_prefix'].includes(value.source_integrity)
      || !Array.isArray(value.permissions) || value.permissions.some(function(p){
        return p.kind!=='historical_child_permission_observation' || p.current_gate_available!==false
          || !(p.response_present===true && p.result_present===true || p.response_present===false && p.result_present===false);
      })) return null;
    var w=task&&task.watch_tracking;
    var plural={agent_ids:null,agentIds:null,agentIDs:null,child_ids:null,childIds:null,childIDs:null,
      native_agent_ids:null,nativeAgentIds:null,nativeAgentIDs:null,native_child_ids:null,nativeChildIds:null,nativeChildIDs:null,
      task_ids:null,taskIds:null,taskIDs:null,native_task_ids:null,nativeTaskIds:null,nativeTaskIDs:null,
      subagent_ids:null,subagentIds:null,subagentIDs:null,
      session_ids:w&&w.session_id,sessionIds:w&&w.session_id,sessionIDs:w&&w.session_id,
      frontend_session_ids:value.frontend_session_id,frontendSessionIds:value.frontend_session_id,frontendSessionIDs:value.frontend_session_id,
      cse_ids:value.session_id,cseIds:value.session_id,cseIDs:value.session_id,
      query_ids:value.query_id,queryIds:value.query_id,queryIDs:value.query_id,
      sdk_session_ids:value.sdk_session_id,sdkSessionIds:value.sdk_session_id,sdkSessionIDs:value.sdk_session_id};
    function pluralScope(node,depth){if(depth>12)return false;if(!node||typeof node!=='object')return true;
      for(var k of Object.keys(node)){if(Object.hasOwn(plural,k)&&(!Array.isArray(node[k])||node[k].length>64||node[k].some(function(x){return x!==plural[k];})))return false;
        if(!pluralScope(node[k],depth+1))return false;}return true;}
    if(!pluralScope(w,0))return null;
    var ownerTask=task && Object.assign({},task,{completed:false,status:task.status==='done'?'idle':task.status});
    var projected=Object.assign({},value,{source:value.source,source_kind:value.source_kind,
      permissions:value.permissions.map(function(p){return Object.assign({},p,{kind:p.response_present===false?'historical_child_permission_request':'historical_child_permission_decision'});})});
    var result=historicalCodeChildPermissions(ownerTask,projected,nowMs,true,true);
    if (result) result.label='Historical child permissions · native event stream';
    return result;
  }

  function historicalCodePermissionBodies(watch,value) {
    var out={};
    try {
      var body=value.request_body;
      if(watch.stream_optin!==true||!body||body.body_enabled!==true||body.source_epoch!==value.source_epoch
        ||typeof body.body_epoch!=='string'||!body.body_epoch||body.body_epoch.length>256
        ||!Array.isArray(body.requests)||!body.requests.length||body.requests.length>5000)return out;
      var nodes=0,chars=0,seen=new Set();
      function bounded(x,depth){
        if(++nodes>2048||depth>12)return false;
        if(x===null||typeof x==='boolean')return true;
        if(typeof x==='number')return Number.isFinite(x);
        if(typeof x==='string'){chars+=x.length;return x.length<=8192&&chars<=65536;}
        if(typeof x!=='object'||seen.has(x)||!Array.isArray(x)&&Object.getPrototypeOf(x)!==Object.prototype)return false;
        seen.add(x);var keys=Object.keys(x);if(keys.length>256)return false;
        return keys.every(function(key){var d=Object.getOwnPropertyDescriptor(x,key);return d&&Object.hasOwn(d,'value')&&bounded(d.value,depth+1);});
      }
      if(!bounded(body,0)||JSON.stringify(body).length>65536)return out;
      var used=new Set();
      for(var request of body.requests){
        var p=value.permissions.find(function(p){return p.request_id===request.request_id;});
        if(!p||used.has(request.request_id)||request.child_id!==p.child_id||request.parent_tool_use_id!==p.parent_tool_use_id
          ||request.tool_use_id!==p.tool_use_id||!request.request_input||Array.isArray(request.request_input)
          ||typeof request.request_input!=='object'||!Array.isArray(request.redacted_input_keys)||request.redacted_input_keys.length)return {};
        var requestOnly=p.kind==='historical_child_permission_request' && p.response_present===false && p.result_present===false;
        if(requestOnly && (request.kind!=='historical_child_permission_request_body' || request.response_present!==false
          || request.result_present!==false || request.current_gate_available!==false
          || Object.keys(request).some(function(k){return ['request_id','child_id','parent_tool_use_id','tool_use_id','request_input','redacted_input_keys','server_prompt','mcp_server','server_display','kind','response_present','result_present','current_gate_available'].indexOf(k)<0;}))) return {};
        used.add(request.request_id);
        var lines=[];
        if(request.server_display){var display=request.server_display;
          if(display.v!==2||typeof display.title!=='string'||typeof display.kind!=='string'||!Array.isArray(display.rows))return {};
          if(requestOnly && Object.keys(display).some(function(k){return ['v','kind','title','rows'].indexOf(k)<0;}))return {};
          lines.push(display.title);
          for(var row of display.rows){if(typeof row.id!=='string'||typeof row.label!=='string'||row.style!=null&&typeof row.style!=='string')return {};
            if(requestOnly && Object.keys(row).some(function(k){return ['id','label','style'].indexOf(k)<0;}))return {};
            lines.push(row.label+' ['+row.id+']'+(row.style?' · '+row.style:''));}
        }
        if(request.server_prompt!=null){if(typeof request.server_prompt!=='string')return {};lines.push(request.server_prompt);}
        if(request.mcp_server){if(typeof request.mcp_server.name!=='string'||typeof request.mcp_server.source!=='string')return {};
          if(requestOnly && Object.keys(request.mcp_server).some(function(k){return ['name','source'].indexOf(k)<0;}))return {};
          lines.push('MCP '+request.mcp_server.name+' · '+request.mcp_server.source);}
        lines.push('Input: '+JSON.stringify(request.request_input,null,2));
        if(requestOnly){out[p.request_id]=lines;continue;}
        if(typeof request.result_content==='string')lines.push('Native result: '+request.result_content);
        else if(Array.isArray(request.result_content)&&request.result_content.every(function(b){return b.type==='text'&&typeof b.text==='string';}))
          lines.push('Native result: '+request.result_content.map(function(b){return b.text;}).join('\n'));
        else return {};
        if(Object.hasOwn(request,'result_is_error')){if(typeof request.result_is_error!=='boolean')return {};lines.push('Native is_error: '+String(request.result_is_error));}
        out[p.request_id]=lines;
      }
      return out;
    }catch(_){return {};}
  }

  function historicalCodeOrganizationReport(task, value, nowMs) {
    try {
      var watch=task && task.watch_tracking;
      if (!watch || task.completed === true || task.status === 'done'
        || watch.kind !== 'ide_agent' || watch.provider !== 'claude' || watch.source !== 'local'
        || watch.surface !== 'claude-code-desktop-cloud' || watch.execution_mode !== 'cloud'
        || !/^cse_[A-Za-z0-9]{1,160}$/.test(watch.session_id || '')
        || !value || value.source !== 'native-claude-app-organization-usage'
        || value.task_id !== task.id || value.session_id !== watch.session_id
        || !watchBindingMatches(value.watch_binding, watch) || value.metadata_enabled !== true
        || value.execution_source !== 'local' || value.historical !== true || value.history_only !== true
        || value.lifecycle_available !== false || value.current_active_app_verified !== false
        || value.billing_account_verified !== false || value.execution_account_verified !== false
        || typeof value.metadata_epoch !== 'string' || !value.metadata_epoch
        || !/^[a-f0-9]{64}$/.test(value.source_epoch || '') || !Number.isFinite(nowMs)) return null;
      var observed=Date.parse(value.source_observed_at),stated=Date.parse(value.stated_at),expires=value.lease_expires_at_ms;
      if (!Number.isFinite(observed) || observed > nowMs || !Number.isFinite(stated) || stated > observed
        || !Number.isFinite(expires) || expires <= nowMs || expires <= observed || expires > observed+75000
        || !Array.isArray(value.windows) || !value.windows.length || value.windows.length > 100) return null;
      var keys=new Set(),windows=[];
      for (var window of value.windows) {
        if (!window || !['session','weekly_all','weekly_scoped'].includes(window.kind)
          || typeof window.used_percent !== 'number' || !Number.isFinite(window.used_percent)
          || window.used_percent < 0 || window.used_percent > 100 || !Number.isFinite(Date.parse(window.resets_at))) return null;
        var scoped=window.kind === 'weekly_scoped',model=window.model_display_name;
        if (scoped && (typeof model !== 'string' || !model.trim() || model.length > 100 || /[\x00-\x1f\x7f]/.test(model))
          || !scoped && model != null) return null;
        var key=window.kind+'|'+(model||'');if(keys.has(key))return null;keys.add(key);
        windows.push({label:window.kind==='session'?'5-hour':scoped?'Weekly · '+model:'Weekly',
          usedPercent:window.used_percent,resetsAt:window.resets_at});
      }
      var extra=value.extra_usage;
      if (extra != null && (extra.currency !== 'USD' || extra.decimal_places !== 2 || typeof extra.enabled !== 'boolean'
        || !Number.isFinite(extra.used_credits_raw) || extra.used_credits_raw < 0
        || !Number.isFinite(extra.monthly_limit_raw) || extra.monthly_limit_raw < 0
        || extra.used_amount !== extra.used_credits_raw/100 || extra.monthly_limit_amount !== extra.monthly_limit_raw/100)) return null;
      return {label:'Historical organization usage',statedAt:value.stated_at,windows:windows,extraUsage:extra};
    } catch (_) { return null; }
  }

  function retainedClaudeHubHistory(task, value, nowMs) {
    var w = taskLiveBinding(task), b = value && value.binding;
    if (!isClaudeHubRoute(w) || w.source !== 'local' || w.state_location !== 'local' || w.host || w.remote_host
      || w.projects_root || w.transcript_path || w.audit_path || w.session_dir || w.stream_optin !== true
      || w.execution_kind && w.execution_kind !== 'local'
      || !value || value.source_kind !== w.source_kind || value.session_id !== w.session_id
      || value.cache_owner_sha256 !== w.cache_owner_sha256 || value.watch_binding !== JSON.stringify(w)
      || !b || b.task_id !== String(task.id) || b.session_id !== w.session_id || b.source_host !== ''
      || b.cache_owner_sha256 !== w.cache_owner_sha256 || b.linked_at !== w.linked_at
      || value.history_only !== true || value.historical !== true || value.lifecycle_available !== false
      || value.native_state !== 'unknown' || value.source_available !== true || value.history_available !== true
      || value.source_freshness !== 'retained_history_only' || !Array.isArray(value.retained_messages)
      || !isFinite(nowMs) || nowMs < Date.parse(value.source_observed_at) || nowMs >= value.lease_expires_at_ms) return null;
    return value;
  }

  function currentClaudeHubChild(task, watch, row, history, nowMs) {
    var lifecycle = row?.lifecycle;
    if (!history || !lifecycle || row.task_id !== task.id || row.session_key !== watch.session_id
      || row.watch_linked_at !== watch.linked_at || row.watch_execution_mode !== 'cloud'
      || lifecycle.source_kind !== watch.source_kind || lifecycle.source_freshness !== 'current_native_child_task'
      || lifecycle.source_available !== true || lifecycle.lifecycle_available !== true
      || lifecycle.parent_state_available !== true || lifecycle.child_state_available !== true
      || lifecycle.native_turn_id !== history.native_turn_id
      || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(lifecycle.native_turn_id || '')
      || !Number.isFinite(Date.parse(history.source_observed_at))
      || !Number.isFinite(history.lease_expires_at_ms) || !Number.isFinite(lifecycle.lease_expires_at_ms)
      || !['working', 'done'].includes(row.state) || row.gate_kind != null
      || lifecycle.pending_child_count !== (row.state === 'working' ? 1 : 0)
      || !Array.isArray(row.agents) || row.agents.length !== 1) return null;
    var expiresAt = Math.min(lifecycle.lease_expires_at_ms, history.lease_expires_at_ms);
    var child = row.agents[0];
    if (nowMs >= expiresAt || !child || child.type !== 'subagent' || child.state !== row.state
      || typeof child.id !== 'string' || !/^[A-Za-z0-9_.:-]{1,200}$/.test(child.id)
      || !Array.isArray(child.events) || child.events.length !== 0) return null;
    var name = typeof child.name === 'string' && child.name.length <= 120 && !/[\x00-\x1f\x7f]/.test(child.name)
      ? child.name : '';
    return { expiresAt: expiresAt, agent: { id: child.id, name: name, state: child.state, events: [] } };
  }

  function hookCommandCancelPolicy(value) {
    return value && value.mechanism_policy_version===2 && Array.isArray(value.mechanism_features)
      && value.mechanism_features.every(function(f){return typeof f==='string';})
      && ['gates,stable-gate-input,command-cancel-v1','gates,children,stable-gate-input,command-cancel-v1','gates,children,stable-gate-input,command-cancel-v1,fork-child-completion-v1','gates,children,stable-gate-input,command-cancel-v1,fork-child-completion-v1,fork-background-v1','gates,children,stable-gate-input,command-cancel-v1,fork-child-completion-v1,fork-background-v1,monitor-work-v1','gates,children,stable-gate-input,command-cancel-v1,fork-child-completion-v1,fork-background-v1,monitor-work-v1,monitor-stop-cache-v1','gates,children,stable-gate-input,command-cancel-v1,fork-child-completion-v1,fork-background-v1,monitor-work-v1,monitor-stop-cache-v1,one-shot-cron-work-v1','gates,children,stable-gate-input,command-cancel-v1,fork-child-completion-v1,fork-background-v1,monitor-work-v1,monitor-stop-cache-v1,one-shot-cron-work-v1,hold-v2']
        .indexOf(value.mechanism_features.join(','))!==-1;
  }

  function hookForkBackgroundPolicy(value) {
    return value && value.mechanism_policy_version===2 && Array.isArray(value.mechanism_features)
      && ['gates,children,stable-gate-input,fork-child-completion-v1,fork-background-v1','gates,children,stable-gate-input,fork-child-completion-v1,fork-background-v1,monitor-work-v1','gates,children,stable-gate-input,command-cancel-v1,fork-child-completion-v1,fork-background-v1','gates,children,stable-gate-input,command-cancel-v1,fork-child-completion-v1,fork-background-v1,monitor-work-v1','gates,children,stable-gate-input,command-cancel-v1,fork-child-completion-v1,fork-background-v1,monitor-work-v1,monitor-stop-cache-v1','gates,children,stable-gate-input,command-cancel-v1,fork-child-completion-v1,fork-background-v1,monitor-work-v1,monitor-stop-cache-v1,one-shot-cron-work-v1','gates,children,stable-gate-input,command-cancel-v1,fork-child-completion-v1,fork-background-v1,monitor-work-v1,monitor-stop-cache-v1,one-shot-cron-work-v1,hold-v2'].indexOf(value.mechanism_features.join(','))!==-1;
  }

function hookOneShotCronPolicy(value) {
  return value?.mechanism_policy_version === 2 && Array.isArray(value.mechanism_features)
    && value.mechanism_features.every(f => typeof f === 'string')
    && value.mechanism_features.join(',') .replace(/,hold-v2$/,'') === 'gates,children,stable-gate-input,command-cancel-v1,fork-child-completion-v1,fork-background-v1,monitor-work-v1,monitor-stop-cache-v1,one-shot-cron-work-v1';
}
function hookScheduledTasks(value) {
  if (!hookOneShotCronPolicy(value)) return null;
  const rows=value.native_scheduled_tasks,count=value.pending_schedule_count;
  const seq=v=>typeof v==='string'&&/^[1-9][0-9]{0,19}$/.test(v);
  const id=v=>typeof v==='string'&&/^[A-Za-z0-9_.:-]{1,200}$/.test(v);
  const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(v);
  const date=v=>typeof v==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(Date.parse(v)).toISOString()===v;
  const keys=['task_id','kind','launch_tool_use_id','prompt_id','launch_sequence','native_sequence','native_state','source_available','lifecycle_available','ownership','started_at','updated_at','completed_at','schedule','recurring','execution_prompt_id','terminal_kind'];
  if(!Array.isArray(rows)||rows.length>1||Reflect.ownKeys(rows).length!==rows.length+1||![0,1].includes(count)||!seq(value.native_sequence)||!seq(value.native_turn_sequence)||BigInt(value.native_turn_sequence)>BigInt(value.native_sequence)||!uuid(value.native_turn_id)
    ||typeof value.source_epoch!=='string'||!/^[a-f0-9]{64}$/.test(value.source_epoch))return null;
  const projected=[];
  for(const row of rows){
    if(!row||typeof row!=='object'||Array.isArray(row)||Reflect.ownKeys(row).length!==keys.length||!keys.every(k=>{const d=Object.getOwnPropertyDescriptor(row,k);return d&&Object.hasOwn(d,'value')&&d.enumerable;})
      ||!id(row.task_id)||!id(row.launch_tool_use_id)||row.kind!=='one_shot_cron'||!uuid(row.prompt_id)
      ||!seq(row.launch_sequence)||!seq(row.native_sequence)||BigInt(row.launch_sequence)>=BigInt(row.native_sequence)||BigInt(row.native_sequence)>BigInt(value.native_sequence)
      ||row.prompt_id!==value.native_turn_id&&BigInt(row.launch_sequence)>=BigInt(value.native_turn_sequence)
      ||!['working','unknown','done'].includes(row.native_state)||typeof row.source_available!=='boolean'||typeof row.lifecycle_available!=='boolean'
      ||row.ownership!=='exact_cron_create_result_id'||!date(row.started_at)||!date(row.updated_at)||Date.parse(row.updated_at)<Date.parse(row.started_at)
      ||typeof row.schedule!=='string'||row.schedule.length>100||!/^(?:[0-9*/,\-]+ +){4}[0-9*/,\-]+$/.test(row.schedule)||row.recurring!==false
      ||row.execution_prompt_id!==''&&!uuid(row.execution_prompt_id))return null;
    const complete=row.completed_at!=='';
    if(complete?(!date(row.completed_at)||row.completed_at!==row.updated_at||Date.parse(row.completed_at)<Date.parse(row.started_at)
      ||row.terminal_kind!=='observed_matching_prompt_completed'||!uuid(row.execution_prompt_id)||row.execution_prompt_id!==value.native_turn_id||row.native_state==='working'||count!==0)
      :row.native_state==='done'||row.terminal_kind!==''||count!==1)return null;
    const available=value.source_available===true&&value.lifecycle_available===true&&row.source_available&&row.lifecycle_available;
    projected.push({...row,native_state:available?row.native_state:'unknown',source_available:available,lifecycle_available:available});
  }
  return {native_scheduled_tasks:projected,pending_schedule_count:count};
}

  // A lane's own folder source → the native records that state it (lib/live_feed_service.js
  // applyWorkChildOwnMetadata, applyChildOwnMetadata). Any other provenance shows no Folder line.
  var OWN_CHILD_FOLDER_RECORDS = {
    'work-native-own-child-rollout': ['turn_context'],
    'codex-native-own-child-rollout': ['turn_context'],
    // Grok 1.x summary.json; Grok 2.0.9 (unified store) the child session's own meta.json workspacePaths.
    'grok-native-own-child-session': ['summary.json', 'meta.json'],
    'agy-native-own-child-conversation': ['subagent_receipt', 'trajectory_metadata']
  };

  // A Codex lane nested under another lane of the same row (a sub-agent's own sub-agent): the parent its own native
  // header names (lib/live_feed_service.js codexOwnParentLink), only with that header's provenance and only while the
  // parent is itself a lane of this row. Any other lane is listed under the row itself. A Grok 2.0.9 nested lane uses the
  // same contract with its own link record (lib/live_feed_service.js CHILD_OWN_PARENT_RECORDS).
  var OWN_CHILD_PARENT_RECORDS = {
    'codex-native-own-child-rollout': 'session_meta',
    'grok-native-own-child-session': 'subagent-task-link'
  };
  function codexOwnParentId(child, lc, lanes) {
    var p = lc && lc.parent_provenance;
    var parent = child && child.parent_agent_id;
    if (!p || !Object.prototype.hasOwnProperty.call(OWN_CHILD_PARENT_RECORDS, p.source) || p.native_record !== OWN_CHILD_PARENT_RECORDS[p.source]
      || p.child_thread_id !== child.id || typeof parent !== 'string' || !parent || parent === child.id
      || p.parent_thread_id !== parent) return null;
    return (lanes || []).some(function (lane) { return lane && lane.id === parent; }) ? parent : null;
  }

  // The Antigravity reader authenticates native parentage. The card uses it only
  // for this exact linked row, with both lanes present in an unambiguous tree.
  function agyNestedParentIds(task, binding, entry, lanes) {
    var parents = new Map();
    if (!['', 'cli', 'agy-cli', 'desktop', 'app', 'agy-app'].includes(binding.surface || '')
      || !entry || entry.task_id !== task.id || !binding.linked_at || entry.watch_linked_at !== binding.linked_at
      || entry.session_key !== binding.session_id || (binding.execution_mode && binding.execution_mode !== 'local')
      || (entry.watch_execution_mode && entry.watch_execution_mode !== 'local')
      || (entry.lifecycle && entry.lifecycle.remote_host)) return parents;
    var idPattern = /^(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[a-z]+_[0-9a-f]{12})$/i;
    if (typeof binding.session_id !== 'string' || !idPattern.test(binding.session_id)) return parents;
    var rootId = binding.session_id.toLowerCase();
    var byId = new Map();
    lanes.forEach(function (lane) {
      if (!lane || typeof lane.id !== 'string' || !idPattern.test(lane.id)) return;
      var key = lane.id.toLowerCase();
      if (key !== rootId) byId.set(key, byId.has(key) ? null : lane);
    });
    byId.forEach(function (lane, key) {
      if (!lane || typeof lane.parent_agent_id !== 'string') return;
      var parent = lane.parent_agent_id, parentKey = parent.toLowerCase();
      var provenance = lane.lifecycle && lane.lifecycle.parent_provenance;
      if (key === parentKey || byId.get(parentKey)?.id !== parent
        || !provenance || provenance.source !== 'agy_native_parent_child'
        || provenance.child_id !== lane.id || provenance.parent_id !== parent) return;
      parents.set(lane.id, parent);
    });
    var verified = new Map();
    parents.forEach(function (parent, child) {
      var visited = new Set([child]);
      for (var ancestor = parent; ancestor; ancestor = parents.get(ancestor)) {
        if (visited.has(ancestor)) return;
        visited.add(ancestor);
      }
      verified.set(child, parent);
    });
    return verified;
  }

  // Display-only source body: it never changes the event's human-origin claim
  // or the ring's private latest-human prompt used by generation.
  function nativeCoworkPromptText(event,binding,content,nowMs) {
    try {
      var p=event&&event.native_prompt,c=content&&content.binding,l=content&&content.lifecycle;
      if(binding.kind!=='ide_agent'||binding.provider!=='claude_cowork'||binding.source!=='local'
        ||binding.surface!=='desktop'||binding.execution_mode!=='cloud'||binding.state_location!=='local'
        ||binding.host||binding.remote_host||binding.source_kind!=='claude-cowork-cloud-hook-bridge'||binding.stream_optin!==true
        ||binding.body_consent===false||binding.body_enabled===false||binding.native_source_state!=='observed'
        ||binding.lifecycle_available!==true||!(binding.lease_expires_at_ms>nowMs)
        ||!l||l.source_available!==true||l.lifecycle_available!==true
        ||l.lease_expires_at_ms!=null&&!(l.lease_expires_at_ms>nowMs)
        ||!c||c.contract!=='cowork-hook-owned-content-v1'||c.native_turn_id!==binding.native_turn_id||c.source_epoch!==binding.source_epoch
        ||!event||event.kind!=='prompt'||event.agent_id||event.agentId||event.parent_tool_use_id||event.parent_agent_id||event.isSidechain===true
        ||event.cowork_hook_content!==c.contract||event.native_turn_id!==c.native_turn_id||event.source_epoch!==c.source_epoch
        ||!p||Object.keys(p).sort().join(',')!=='original_bytes,source,source_key_hash,text,truncated'
        ||p.source!==c.contract||!/^[a-f0-9]{64}$/.test(c.source_key_hash||'')||p.source_key_hash!==c.source_key_hash
        ||typeof p.text!=='string'||!p.text||p.text.length>4000||typeof p.truncated!=='boolean'
        ||!Number.isSafeInteger(p.original_bytes)||p.original_bytes<1||p.original_bytes>16000)return null;
      var bytes=new TextEncoder().encode(p.text).length;
      if(p.truncated ? p.text.length!==4000||p.original_bytes<=bytes : p.original_bytes!==bytes)return null;
      return p.text+(p.truncated?'\n[Native prompt truncated; original '+p.original_bytes+' bytes]':'');
    } catch (_) {return null;}
  }

  // Mirror the producer's current ordinary root role before using cached body
  // data or offering its consent choice. A task-state refresh can precede the
  // next feed response; canonical IDs alone must not retain a withdrawn body.
  // Cache-level root aliases must agree with the selected ordinary watch.
  // This checks data only; it never acquires a source or grants body consent.
  function ordinaryRootAliases(o,w,prompt,watchRole) {
    try {
      if(!o||typeof o!=='object'||Array.isArray(o)||![Object.prototype,null].includes(Object.getPrototypeOf(o)))return false;
      var fields=Object.create(null);for(var key of Reflect.ownKeys(o)){var d=Object.getOwnPropertyDescriptor(o,key);
        if(typeof key!=='string'||!d||!Object.hasOwn(d,'value')||typeof d.value==='function')return false;fields[key]=d.value;}
      function agrees(x,expected){return !watchRole&&(x==null||x==='')||x===expected;}
      for(var k of Object.keys(fields)){var n=k.replace(/[_-]/g,'').toLowerCase(),x=fields[k];
        if(['host','hostid','sshtarget','sshhost','remotehost','hostname','remotehostid','sourcehost','sourcehostid','originhost','originhostid','executionhost','executionhostid'].includes(n)){
          if(w.source==='ssh'?x!=null&&x!==w.host:x!=null&&x!=='')return false;
        }else if(['source','executionsource','originsource','executionroute'].includes(n)){if(x!=null&&x!==''&&x!==w.source)return false;}
        else if(['executionmode','executionkind'].includes(n)){if(x!=null&&x!==''&&x!=='local'&&x!==w.source)return false;}
        else if(n==='sourcekind'){if(x!=null&&x!=='')return false;}
        else if(['provider','providerkind','sourceprovider','originprovider','executionprovider'].includes(n)){if(!agrees(x,'claude'))return false;}
        else if(['surface','surfacekind','sourcesurface','executionsurface'].includes(n)){if(!agrees(x,w.surface))return false;}
        else if(['sessionid','sessionuuid','nativesessionid','nativesessionuuid','threadid','conversationid','sessionkey'].includes(n)){if(!agrees(x,w.session_id))return false;}
        else if(['cwd','workspacepath','projectpath'].includes(n)){if(!agrees(x,w.workspace_path))return false;}
        else if(['transcriptpath','nativetranscriptpath','sourcetranscriptpath','transcriptfile'].includes(n)){if(!agrees(x,w.transcript_path))return false;}
        else if(['agentid','agentuuid','nativeagentid','subagentid','subagentuuid','childid','childagentid','parenttooluseid','parenttoolcallid','parenttaskid','parentagentid','parentconversationid','parentthreadid','parentsessionid'].includes(n)){if(x!=null&&x!=='')return false;}
        else if(['issidechain','isremote','cancelled','iscancelled','canceled','iscanceled','clearcancelled','interrupted','isinterrupted','iserror','error'].includes(n)){if(x!=null&&x!==false)return false;}
        // The ordinary DTO carries promptId, not the distinct native USER UUID.
        // Unknown native-query aliases cannot be repaired with a prompt ID guess.
        else if(typeof prompt==='string'&&['queryid','queryuuid','nativequeryid','nativequeryuuid','currentqueryid','currentqueryuuid','usermessageuuid','parentqueryid'].includes(n)){if(x!=null&&x!=='')return false;}
        else if(typeof prompt==='string'&&['promptid','promptuuid','nativepromptid','nativepromptuuid','currentpromptid','currentpromptuuid'].includes(n)){if(!agrees(x,prompt))return false;}
      }
      return true;
    }catch(_){return false;}
  }

  function ordinaryClaudeWatchRole(w) {
    if(!ordinaryRootAliases(w,w,undefined,true)||w.lifecycle!=null&&!ordinaryRootAliases(w.lifecycle,w,undefined,false)||w.kind!=='ide_agent'||w.provider!=='claude'||w.source_kind||w.clear_cancelled===true
      ||w.execution_mode&&w.execution_mode!=='local'&&w.execution_mode!==w.source
      ||!['cli','desktop','plugin','vscode','claude-code-plugin'].includes(w.surface)||!['local'].includes(w.source)
      ||['remoteHost','sessionId','transcriptPath','workspacePath'].some(function(k){return w[k]!==undefined;})
      ||['agent_id','agentId','subagent_id','parent_tool_use_id'].some(function(k){return !!w[k];})||w.isSidechain===true)return false;
    return (w.host==null||w.host==='')&&(w.remote_host==null||w.remote_host==='');
  }

  // A typed display value, never a native/source capability. The service has
  // already fenced the original accepted hook bodies at publication. The UI
  // additionally binds this response to its current task/watch/prompt cache.
  // Optional full own-child directive. This read-only view never turns a
  // preview, copied history event or root hook grant into a native body.
  function cliChildBodyPromptIds(v) {
    if(!v)return null;var ids=v.source==='claude-cli310-native-own-child-directive-v1'?{root:v.native_prompt_id,child:v.native_prompt_id}
      :v.source==='claude-cli317-native-own-child-directive-v2'?{root:v.root_prompt_id,child:v.child_prompt_id}:null;
    var uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
    return ids&&typeof ids.root==='string'&&uuid.test(ids.root)&&typeof ids.child==='string'&&uuid.test(ids.child)?ids:null;
  }
  function currentChildPromptBody(task,entry,child,events) {
    try {
      var w=taskLiveBinding(task),v=child&&child.lifecycle&&child.lifecycle.native_child_prompt;
      if(!ordinaryClaudeWatchRole(w)||w.surface!=='cli'||!['local'].includes(w.source)||w.ordinary_content_optin!==true||!v||!['working','blocked','done'].includes(child.state))return null;
      var ids=cliChildBodyPromptIds(v);if(!ids)return null;
      var keys=['source','task_id','task_created_at','session_id','child_id'].concat(v.source==='claude-cli310-native-own-child-directive-v1'?['native_prompt_id']:['root_prompt_id','child_prompt_id']).concat(['turn_id','bootstrap_uuid','root_query_uuid','parent_tool_use_id','watch_identity','watch_linked_at','watch_binding_sha256','text','source_length','length_unit','complete','truncated','stated_at','observed_at']);
      if(Object.keys(v).length!==keys.length||keys.some(function(k){return !Object.hasOwn(v,k);})
        ||entry.provider!=='claude'||entry.surface!=='cli'||v.task_id!==task.id||v.task_created_at!==task.created_at||v.session_id!==w.session_id||v.session_id!==entry.session_key||v.child_id!==child.id||v.turn_id!==entry.turn_id||v.watch_linked_at!==w.linked_at||v.watch_linked_at!==entry.watch_linked_at||v.watch_binding_sha256!==entry.watch_binding_sha256
        ||typeof v.text!=='string'||!v.text||v.text.length>4000||!Number.isSafeInteger(v.source_length)||v.source_length!==v.text.length||v.complete!==true||v.truncated!==false||v.length_unit!=='utf16-code-units'||!isFinite(Date.parse(v.stated_at))||!isFinite(Date.parse(v.observed_at))||Date.parse(v.stated_at)>Date.parse(v.observed_at))return null;
      if(typeof v.root_query_uuid!=='string'||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(v.root_query_uuid)||typeof v.parent_tool_use_id!=='string'||!v.parent_tool_use_id)return null;
      var wi=v.watch_identity,wk=['kind','provider','surface','source'].concat(['session_id','transcript_path','workspace_path','linked_at']);
      if(!wi||Object.keys(wi).length!==wk.length||wk.some(function(k){return !Object.hasOwn(wi,k)||wi[k]!==w[k];}))return null;
      function sourceScope(o,childRole){return Object.keys(o||{}).every(function(k){var n=k.replace(/[_-]/g,'').toLowerCase(),x=o[k];if(['host','hostid','sshtarget','sshhost','remotehost','hostname','remotehostid','sourcehost','sourcehostid','originhost','originhostid','executionhost','executionhostid'].includes(n))return x==null||x==='';if(['source','executionsource','originsource','executionmode','executionkind','executionroute'].includes(n))return x==null||x===''||x===w.source;if(['sessionid','sessionuuid','nativesessionid','nativesessionuuid','threadid','conversationid'].includes(n))return x===v.session_id;if(['cwd','workspacepath','projectpath'].includes(n))return x===wi.workspace_path;if(['agentid','agentuuid','nativeagentid','subagentid','subagentuuid','childid','childagentid'].includes(n))return childRole?x===v.child_id:x==null||x==='';if(['parenttooluseid','parenttoolcallid'].includes(n))return childRole?x===v.parent_tool_use_id:x==null||x==='';if(['parenttaskid','parentagentid','parentconversationid','parentthreadid','parentsessionid'].includes(n))return x==null||x==='';if(['queryid','queryuuid','nativequeryid','nativequeryuuid','currentqueryid','currentqueryuuid','usermessageuuid'].includes(n))return x===(childRole?v.bootstrap_uuid:v.root_query_uuid);if(n==='parentqueryid')return childRole?x===v.root_query_uuid:x==null||x==='';if(['promptid','promptuuid','nativepromptid','nativepromptuuid','currentpromptid','currentpromptuuid'].includes(n))return x===(childRole?ids.child:ids.root);if(n==='rootpromptid')return x===ids.root;if(n==='childpromptid')return childRole?x===ids.child:x==null||x==='';return true;});}
      if(!sourceScope(w,false)||!sourceScope(entry,false)||!sourceScope(entry.lifecycle,false)||!sourceScope(child,true)||!sourceScope(child.lifecycle,true))return null;
      var roots=((entry&&entry.events)||[]).filter(function(e){return e.kind==='prompt'&&!e.agent_id&&e.prompt_origin==='human';}),root=roots[roots.length-1];
      if(!root||root.native_prompt_id!==ids.root||!sourceScope(root,false))return null;
      var matches=(events||[]).filter(function(e){return e.kind==='prompt'&&e.agent_id===child.id&&e.prompt_origin==='child'&&e.native_child_query===true&&e.native_prompt_id===ids.child&&e.native_child_query_uuid===v.bootstrap_uuid;});
      if(matches.length!==1||!sourceScope(matches[0],true))return null;var preview=v.text.replace(/\r\n?/g,'\n').trim();if(preview.length>200)preview=preview.slice(0,199)+'…';if(matches[0].text!==preview)return null;
      return {event:matches[0],text:v.text,signature:JSON.stringify([v.task_id,v.task_created_at,v.child_id,v.source,ids.root,ids.child,v.bootstrap_uuid,v.root_query_uuid,v.parent_tool_use_id,v.text,v.source_length,v.watch_binding_sha256,v.watch_linked_at])};
    }catch(_){return null;}
  }

  // This is only a contradiction filter for buffering source DTOs. The real
  // Task/watch/consent check remains currentChildPromptBody after buffering.
  function cliBodyRootHeader(o,w,v,depth,seen) {
    var ids=cliChildBodyPromptIds(v);if(!ids)return false;
    depth=depth||0;seen=seen||new Set();if(depth>8||seen.size>512||seen.has(o))return false;seen.add(o);
    var d=cloudPromptData(o);if(!d||!ownBodyRootRole(d)||!ordinaryRootAliases(d,w,undefined,false))return false;
    for(var k of Object.keys(d)){var n=k.replace(/[_-]/g,'').toLowerCase(),x=d[k];
      if(['queryid','queryuuid','nativequeryid','nativequeryuuid','currentqueryid','currentqueryuuid','usermessageuuid','nativeturnid'].includes(n)&&x!==v.root_query_uuid)return false;
      if(['promptid','promptuuid','nativepromptid','nativepromptuuid','currentpromptid','currentpromptuuid'].includes(n)&&x!==ids.root)return false;
      if(n==='rootpromptid'&&x!==ids.root||n==='childpromptid'&&x!=null&&x!=='')return false;
      if(n==='parentqueryid'&&x!=null&&x!=='')return false;
      if(['watch','watchlink','watchtracking','pausedwatchtracking','completedwatchtracking','cursortracking','owner','nativeowner','binding','provenance','metadata','nativemetadata','sourcemetadata','externalmetadata','identity','sourceidentity','ownership','attribution','headers','lifecycle'].includes(n)&&x!=null&&typeof x==='object'){
        if(Array.isArray(x)){if(x.length>64)return false;for(var item of x)if(item&&typeof item==='object'&&!cliBodyRootHeader(item,w,v,depth+1,seen))return false;}
        else if(!cliBodyRootHeader(x,w,v,depth+1,seen))return false;
      }
    }
    return true;
  }
  function cliBodyAgentsForBuffer(row,mergedEvents) {
    var agents=Array.isArray(row.agents)?row.agents:[];
    return agents.map(function(child){var v=child&&child.lifecycle&&child.lifecycle.native_child_prompt;
      if(!v||typeof v.source!=='string'||!/^claude-cli(?:310|317)-native-own-child-directive-v[0-9]+$/.test(v.source))return child;
      var valid=false;
      try{
        var w=Object.assign({},v.watch_identity,{ordinary_content_optin:true}),frame={id:v.task_id,created_at:v.task_created_at,watch_tracking:w};
        // The reconstructed scope cannot grant anything. It only keeps
        // contradictory headers from disappearing; the real Task is checked later.
        var candidate=Object.assign({},row,{events:mergedEvents});
        valid=cliBodyRootHeader(row,w,v)&&!!currentChildPromptBody(frame,candidate,child,child.events||[]);
      }catch(_){}
      if(valid)return child;
      return Object.assign({},child,{lifecycle:Object.assign({},child.lifecycle,{native_child_prompt:null})});
    });
  }

  // Display-only Cursor contract. The local CLI310 getter above is unchanged;
  // neither its discriminator nor a preview/callback/metadata grant is reused.
  function currentCursorChildPromptBody(task,entry,child,events) {
    try{
      var w=taskLiveBinding(task),cd=cloudPromptData(child),ld=cd&&cloudPromptData(cd.lifecycle),v=ld&&cloudPromptData(ld.native_child_prompt);
      var keys=['source','task_id','task_created_at','parent_id','child_id','parent_query_id','child_query_id','current_parent_query_id',
        'parent_tool_use_id','turn_id','watch_identity','watch_binding_sha256','episode_binding','source_identity','source_sha256',
        'text','source_length','length_unit','complete','truncated','observed_at'];
      var watchKeys=['kind','provider','surface','source','host','remote_host','conversation_id','run_id','session_id','transcript_path',
        'linked_at','stream_optin','ordinary_content_optin','body_consent','body_enabled','source_available','source_enabled','body_available','clear_cancelled'];
      var uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i,hash=/^[a-f0-9]{64}$/;
      if(!w||w.kind!=='cursor'||!['ide','desktop','cursor-ide'].includes(w.surface)||!['local'].includes(w.source)
        ||w.source==='local'&&(w.host||w.remote_host)
        ||w.clear_cancelled||!v||Object.keys(v).length!==keys.length||keys.some(function(k){return !Object.hasOwn(v,k);})
        ||v.source!=='cursor-ide-native-own-child-directive-v1'||v.task_id!==task.id||v.task_created_at!==task.created_at
        ||v.child_id!==child.id||child.state==='cancelled'||entry.task_id!==task.id||entry.provider!=='cursor'||!['ide','desktop','cursor-ide'].includes(entry.surface)
        ||entry.session_key!==v.parent_id||v.parent_id!==(w.conversation_id||w.run_id)||entry.turn_id!==v.turn_id
        ||entry.watch_linked_at!==w.linked_at||entry.watch_binding_sha256!==v.watch_binding_sha256
        ||!Array.isArray(entry.agents)||entry.agents.filter(function(a){return a.id===child.id;}).length!==1
        ||![v.parent_id,v.child_id,v.parent_query_id,v.child_query_id,v.current_parent_query_id].every(function(x){return typeof x==='string'&&uuid.test(x);})
        ||v.parent_id===v.child_id||v.parent_query_id===v.child_query_id||v.current_parent_query_id===v.child_query_id
        ||![v.watch_binding_sha256,v.episode_binding,v.source_identity,v.source_sha256].every(function(x){return typeof x==='string'&&hash.test(x);})
        ||typeof v.parent_tool_use_id!=='string'||!v.parent_tool_use_id||v.parent_tool_use_id.length>512||/[\r\0]/.test(v.parent_tool_use_id)
        ||typeof v.text!=='string'||!v.text||v.text.length>4000||v.text.length!==v.source_length||v.length_unit!=='utf16-code-units'
        ||v.complete!==true||v.truncated!==false||/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(v.text)
        ||typeof v.observed_at!=='string'||new Date(v.observed_at).toISOString()!==v.observed_at)return null;
      var wi=cloudPromptData(v.watch_identity);
      if(!wi||Object.keys(wi).some(function(k){return !watchKeys.includes(k);})
        ||watchKeys.some(function(k){return Object.hasOwn(wi,k)!==Object.hasOwn(w,k)||wi[k]!==w[k];})
        ||['stream_optin','ordinary_content_optin','body_consent','body_enabled','source_available','source_enabled','body_available'].some(function(k){return Object.hasOwn(w,k)&&w[k]!==true;}))return null;
      var prompts=(events||[]).filter(function(e){return e.kind==='prompt';}),p=prompts[0];
      if(prompts.length!==1||p.agent_id!==v.child_id||p.prompt_origin!=='child'||p.native_child_query!==true
        ||p.cursor_ide_child_episode_source!=='cursor-ide-native-child-invocation'||p.cursor_ide_child_episode_binding!==v.episode_binding
        ||p.text!==(v.text.length>200?v.text.slice(0,199)+'…':v.text))return null;
      if(v.current_parent_query_id!==v.parent_query_id){
        var callback=(entry.events||[]).filter(function(e){return e.cursor_ide_parent_callback_source==='native-current-owned-parent-callback-SDK-EOF'
          &&e.cursor_ide_child_episode_binding===v.episode_binding;});
        if(callback.length!==1||callback[0].cursor_ide_parent_callback_native_generation_id!==v.current_parent_query_id)return null;
      }
      var scopes=[task,entry,entry.lifecycle||{},child,child.lifecycle||{}].concat(events||[]);
      for(var event of events||[])if(event.meta)scopes.push(event.meta);
      for(var o of scopes){
        var d=cloudPromptData(o);if(!d)return null;
        for(var k of Object.keys(d)){var n=k.replace(/[_-]/g,'').toLowerCase(),x=d[k];
          if(['source','executionsource','executionroute'].includes(n)&&x!=null&&x!==''&&x!==w.source)return null;
          if(['host','remotehost','sourcehost','executionhost'].includes(n)&&x!=null&&x!=='')return null;
          if(['sourceavailable','bodyavailable','bodyenabled','bodyconsent'].includes(n)&&x===false)return null;
          if(['isvoice','isprojectsessionmessage','isworkerturnnote','hassentmessage','sentbyvoicecall','duringvoicecall','inheritsvoicecall','voicecallsreadutterances'].includes(n)&&x!=null&&x!==false)return null;
          if(['projectsessionmessagesenderid','sentmessagereplyto','replyto','replytotoolcallid','replyaudience','sentbyagentid','summarizedtoolcallid'].includes(n)&&x!=null&&x!=='')return null;
          if(['sender','voicecallnotes'].includes(n)&&x!=null)return null;
        }
        var proof=d.model_provenance&&cloudPromptData(d.model_provenance);if(d.model_provenance&&!proof)return null;
        if(proof&&(proof.parent_generation_id!==v.parent_query_id||proof.child_generation_id!==v.child_query_id
          ||proof.native_task_tool_id!==v.parent_tool_use_id||proof.source_identity!==v.source_identity))return null;
      }
      return {event:p,text:v.text,signature:JSON.stringify([v.task_id,v.task_created_at,v.parent_id,v.child_id,v.parent_query_id,
        v.child_query_id,v.current_parent_query_id,v.parent_tool_use_id,v.episode_binding,v.source_identity,v.watch_binding_sha256,v.watch_identity,v.text])};
    }catch(_){return null;}
  }
  // Normal Cloud source publication owns this body. This read-only cache check
  // cannot create a native lease, a USER, consent or a lifecycle transition.
  function cloudPromptData(o) {
    if(!o||typeof o!=='object'||Array.isArray(o)||![Object.prototype,null].includes(Object.getPrototypeOf(o)))return null;
    var out=Object.create(null);
    for(var key of Reflect.ownKeys(o)){var d=Object.getOwnPropertyDescriptor(o,key);
      if(typeof key!=='string'||!d||!Object.hasOwn(d,'value')||typeof d.value==='function')return null;out[key]=d.value;}
    return out;
  }
  // Shared role exclusions only; the Cloud and CLI namespaces remain distinct.
  function ownBodyRootRole(d) {
    for(var key of Object.keys(d)){var n=key.replace(/[_-]/g,'').toLowerCase(),x=d[key];
      if(['agentid','agentuuid','nativeagentid','nativeagentuuid','subagentid','subagentuuid','childid','childagentid','parentagentid','parenttaskid','parentthreadid','parentconversationid','parentsessionid','parenttooluseid','parenttoolcallid'].includes(n)&&x!=null&&x!=='')return false;
      if(['issidechain','sidechain','issubagent','isbackground','isbackgroundagent','isreplay','isremote','clearcancelled'].includes(n)&&x!=null&&x!==false)return false;
      if(['agenttype','subagenttype'].includes(n)&&x!=null&&x!=='')return false;
      if(['ownedbysubagent','isbackgrounded','runinbackground'].includes(n)&&x!==false)return false;
      if(['depth','spawndepth'].includes(n)&&x!==0||n==='runid'&&x!==null)return false;
    }
    return true;
  }
  function cloudPromptAliases(o,w,s,taskId,watchRole,depth,seen) {
    depth=depth||0;seen=seen||new Set();if(depth>8||seen.size>512||seen.has(o))return false;seen.add(o);
    var d=cloudPromptData(o);if(!d||!ownBodyRootRole(d))return false;
    for(var k of Object.keys(d)){var n=k.replace(/[_-]/g,'').toLowerCase(),x=d[k],expected;
      if(['host','hostid','sshtarget','sshhost','remotehost','hostname','remotehostid','sourcehost','originhost','originhostid','executionhost'].includes(n)){if(x!=null&&x!=='')return false;}
      else if(['sourcehostid','executionhostid'].includes(n)){if(x!=null&&x!==''&&x!=='local')return false;}
      else if(['source','executionsource','originsource','executionroute','executionkind'].includes(n)){if(x!=null&&x!==''&&x!=='local')return false;}
      else if(n==='executionmode'){if(x!=null&&x!==''&&x!=='cloud')return false;}
      else if(n==='sourcekind'){if(x!=null&&x!==''&&x!=='claude-code-cloud-native-cache')return false;}
      else if(['provider','providerkind','sourceprovider','originprovider','executionprovider'].includes(n)){if(x!=null&&x!==''&&x!=='claude')return false;}
      else if(['sessionid','sessionuuid','frontendsessionid','frontendsessionuuid','conversationid','conversationuuid','threadid','threaduuid','sessionkey'].includes(n)){if(x!=null&&x!==''&&x!==w.session_id)return false;}
      else if(['nativesessionid','nativesessionuuid','cseid'].includes(n)){if(x!=null&&x!==''&&x!==w.native_session_id)return false;}
      else if(['sdksessionid','sdksessionuuid'].includes(n)){if(x!=null&&x!==''&&(watchRole||x!==s.sdk_session_id))return false;}
      else if(['queryid','queryuuid','nativequeryid','nativequeryuuid','currentqueryid','currentqueryuuid','usermessageuuid','nativeturnid'].includes(n)){if(x!=null&&x!==''&&(watchRole&&k!=='native_turn_id'||x!==s.native_turn_id))return false;}
      else if(['promptid','promptuuid','nativepromptid','nativepromptuuid','currentpromptid','currentpromptuuid'].includes(n)){if(x!=null&&x!=='')return false;}
      else if(['taskid'].includes(n)){if(x!=null&&x!==''&&(watchRole||x!==taskId))return false;}
      else if(['agentid','agentuuid','nativeagentid','nativeagentuuid','nativechildid','nativechilduuid','subagentid','subagentuuid','childid','childagentid','parenttooluseid','parenttoolcallid','toolid','tooluseid','parenttaskid','parenttaskuuid','parentagentid','parentagentuuid','parentconversationid','parentconversationuuid','parentthreadid','parentthreaduuid','parentsessionid','parentsessionuuid','parentqueryid'].includes(n)){if(x!=null&&x!=='')return false;}
      else if(['agentids','childids','subagentids','nativeagentids','nativechildids','parenttooluseids','hosts','hostnames','hostids','remotehosts','remotehostids','sourcehosts','sourcehostids','executionhosts','executionhostids','originhosts','originhostids'].includes(n)){if(!Array.isArray(x)||x.length)return false;}
      else if(['sessionids','frontendsessionids','conversationids','queryids','nativequeryids','usermessageuuids','sdksessionids'].includes(n)){
        expected=n==='sdksessionids'?s.sdk_session_id:['queryids','nativequeryids','usermessageuuids'].includes(n)?s.native_turn_id:w.session_id;
        if(!Array.isArray(x)||x.length>64||x.some(function(v){return v!==expected;}))return false;
      }
      else if(['issidechain','sidechain','issubagent','isremote','isreplay','isbackgroundagent','cancelled','iscancelled','canceled','iscanceled','clearcancelled','interrupted','isinterrupted','iserror','invalidattribution','sourcerefused','partial','truncated'].includes(n)){if(x!=null&&x!==false)return false;}
      else if(['sourceavailable','metadataavailable','bodyavailable'].includes(n)){if(x!=null&&x!==true)return false;}
      else if(['accountid','accountuuid','orgid','orguuid'].includes(n)){if(x!=null&&x!=='')return false;}
      else if(['surfacekind','sourcesurface','executionsurface'].includes(n)){if(x!=null&&x!==''&&x!==w.surface)return false;}
      if(['watch','watchlink','watchtracking','pausedwatchtracking','completedwatchtracking','cursortracking','owner','nativeowner','binding','provenance','metadata','nativemetadata','sourcemetadata','externalmetadata','identity','sourceidentity','ownership','attribution','headers','lifecycle'].includes(n)&&x!=null&&typeof x==='object'){
        if(Array.isArray(x)){if(x.length>64)return false;for(var child of x)if(child&&typeof child==='object'&&!cloudPromptAliases(child,w,s,taskId,watchRole,depth+1,seen))return false;}
        else if(!cloudPromptAliases(x,w,s,taskId,watchRole,depth+1,seen))return false;
      }
    }
    return true;
  }
  // Validate the response's role before the feed store drops unrelated header
  // fields. A normalized contradiction must not disappear during buffering.
  function cloudPromptHeader(row) {
    try {
      var r=cloudPromptData(row),s=r&&cloudPromptData(r.code_cache_source),p=s&&cloudPromptData(s.own_prompt),b=p&&JSON.parse(p.watch_binding);
      if(!r||!s||!p||!Array.isArray(b)||b.length!==13)return null;
      var w={kind:b[1],provider:b[2],source:b[3],surface:b[4],execution_mode:b[5],source_kind:b[6],session_id:b[7],native_session_id:b[8],cache_owner_sha256:b[9],repository:b[10],linked_at:b[11],stream_optin:b[12]};
      if(!cloudPromptAliases(r,w,s,r.task_id,false)||r.lifecycle!=null&&!cloudPromptAliases(r.lifecycle,w,s,r.task_id,false))return null;
      return{task_id:r.task_id,session_key:r.session_key,watch_linked_at:r.watch_linked_at};
    }catch(_){return null;}
  }
  function cloudOwnPromptForTask(task,entry,nowMs,events) {
    try {
      var t=cloudPromptData(task),e=cloudPromptData(entry);if(!t||!e)return null;
      var w=cloudPromptData(taskLiveBinding(t)),s=cloudPromptData(e.code_cache_source),v=s&&cloudPromptData(s.own_prompt),h=cloudPromptData(Object.hasOwn(e,'cloud_prompt_header')?e.cloud_prompt_header:e);
      if(!w||!s||!v||!h||w.kind!=='ide_agent'||w.provider!=='claude'||w.source!=='local'||w.surface!=='claude-code-desktop-cloud'||w.execution_mode!=='cloud'
        ||w.source_kind!=='claude-code-cloud-native-cache'||w.stream_optin!==true||w.host||w.remote_host||w.projects_root||w.transcript_path||w.audit_path||w.session_dir
        ||s.source_available!==true||s.body_available!==true||s.source_kind!==w.source_kind||s.surface!==w.surface||s.execution_mode!=='cloud'
        ||e.task_id!==t.id||h.task_id!==t.id||h.session_key!==w.session_id||e.provider!=='claude'||!['desktop','claude-code-desktop-cloud'].includes(e.surface)
        ||h.watch_linked_at!==w.linked_at||s.session_id!==w.session_id||s.frontend_session_id!==w.session_id||s.native_session_id!==w.native_session_id||s.repository!==w.repository||s.cache_owner_sha256!==w.cache_owner_sha256)return null;
      var uuid=function(x){return typeof x==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(x);},hex=function(x){return typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);};
      if(!/^session_[A-Za-z0-9]{1,160}$/.test(w.session_id)||!/^cse_[A-Za-z0-9]{1,160}$/.test(w.native_session_id)||!hex(w.cache_owner_sha256)||!uuid(s.native_turn_id)||!uuid(s.sdk_session_id)||!hex(s.source_epoch)||!uuid(s.content_epoch))return null;
      var keys=['contract','watch_binding','task_id','frontend_session_id','native_session_id','sdk_session_id','query_id','sdk_version','source_epoch','content_epoch','observed_at','lease_expires_at_ms','stated_at','text','preview','source_length','length_unit','complete','truncated'];
      if(Object.keys(v).length!==keys.length||keys.some(function(k){return !Object.hasOwn(v,k);})||v.contract!=='claude-code-cloud-own-root-prompt-v1')return null;
      var binding=JSON.stringify([t.id,w.kind,w.provider,w.source,w.surface,w.execution_mode,w.source_kind,w.session_id,w.native_session_id,w.cache_owner_sha256,w.repository,w.linked_at,true]);
      var observed=Date.parse(v.observed_at),stated=Date.parse(v.stated_at),linked=Date.parse(w.linked_at),born=Date.parse(t.created_at);
      if(v.watch_binding!==binding||v.task_id!==t.id||v.frontend_session_id!==w.session_id||v.native_session_id!==w.native_session_id||v.sdk_session_id!==s.sdk_session_id||v.query_id!==s.native_turn_id
        ||v.source_epoch!==s.source_epoch||v.content_epoch!==s.content_epoch||v.observed_at!==s.source_observed_at||v.lease_expires_at_ms!==s.lease_expires_at_ms||!['2.1.310','2.1.311'].includes(v.sdk_version)
        ||!Number.isFinite(nowMs)||!Number.isFinite(observed)||!Number.isFinite(stated)||!Number.isFinite(linked)||!Number.isFinite(born)||stated>observed||observed<linked||linked<born||observed>nowMs
        ||!Number.isSafeInteger(v.lease_expires_at_ms)||v.lease_expires_at_ms<=nowMs||v.lease_expires_at_ms>observed+5000||typeof v.text!=='string'||!v.text.trim()||v.text.length>4000
        ||/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(v.text)||v.preview!==v.text.slice(0,200).replace(/[\r\n\t]+/g,' ')
        ||v.source_length!==v.text.length||v.length_unit!=='utf16-code-units'||v.complete!==true||v.truncated!==false)return null;
      if(!cloudPromptAliases(w,w,s,t.id,true)||!cloudPromptAliases(e,w,s,t.id,false)||!cloudPromptAliases(s,w,s,t.id,false)
        ||w.lifecycle!=null&&!cloudPromptAliases(w.lifecycle,w,s,t.id,false)||e.lifecycle!=null&&!cloudPromptAliases(e.lifecycle,w,s,t.id,false))return null;
      var roots=(events||[]).filter(function(x){return x&&x.kind==='prompt'&&!x.agent_id;}),last=roots[roots.length-1];
      if(!last||!cloudPromptAliases(last,w,s,t.id,false)||last.prompt_origin!=='human'||last.cowork_session!==w.session_id||last.cowork_query!==v.query_id||last.cowork_event_id!==v.query_id||last.text!==v.preview)return null;
      if(roots.filter(function(x){return x.cowork_event_id===v.query_id;}).length!==1)return null;
      return{text:v.text,preview:v.preview};
    }catch(_){return null;}
  }

  function ordinaryContentForTask(task, entry) {
    try {
      var v=entry&&entry.ordinary_content,w=taskLiveBinding(task),p=v&&v.prompt;
      function closed(x,keys){return x&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).sort().join('|')===keys.slice().sort().join('|');}
      function closedInput(x){return x&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).includes('command')&&Object.keys(x).every(function(k){return ['command','description','timeout','run_in_background'].includes(k);})&&block(x.command)&&x.command.source_length>0&&x.command.source_length<=65536&&(!Object.hasOwn(x,'description')||block(x.description)&&x.description.source_length<=4000)&&(!Object.hasOwn(x,'timeout')||Number.isSafeInteger(x.timeout)&&x.timeout>=0&&x.timeout<=86400000)&&(!Object.hasOwn(x,'run_in_background')||x.run_in_background===false);}
      function pos(x){return Number.isSafeInteger(x)&&x>0;}
      function validText(x,max){return typeof x==='string'&&x.length<=max&&!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(x);}
      function block(b){return closed(b,['text','source_length','length_unit','complete','truncated'])&&validText(b.text,4000)
        &&Number.isSafeInteger(b.source_length)&&b.source_length>=0&&b.source_length<=8388608
        &&b.length_unit==='utf16-code-units'&&b.complete===(b.source_length<=4000)&&b.truncated===!b.complete
        &&(b.complete?b.text.length===b.source_length:[3999,4000].includes(b.text.length));}
      if(!closed(v,['source','watch_identity','projection_only','project_id','task_id','task_created_at','linked_at','session_id','native_prompt_id','prompt','tools'])
        ||v.source!=='claude-ordinary-owned-hook-content-v1'||v.projection_only!==true||!ordinaryClaudeWatchRole(w)||w.ordinary_content_optin!==true
        ||v.task_id!==task.id||v.task_created_at!==task.created_at||v.session_id!==w.session_id||v.linked_at!==w.linked_at
        ||typeof v.project_id!=='string'||!v.project_id||entry.provider!=='claude')return null;
      if(!ordinaryRootAliases(w,w,v.native_prompt_id,true)||w.lifecycle!=null&&!ordinaryRootAliases(w.lifecycle,w,v.native_prompt_id,false)
        ||!ordinaryRootAliases(entry,w,v.native_prompt_id,false)
        ||entry.lifecycle&&!ordinaryRootAliases(entry.lifecycle,w,v.native_prompt_id,false))return null;
      if(Object.hasOwn(entry,'watch_execution_mode')&&!['','local'].includes(entry.watch_execution_mode)
        ||Object.hasOwn(entry,'task_id')&&entry.task_id!==task.id
        ||Object.hasOwn(entry,'watch_linked_at')&&entry.watch_linked_at!==w.linked_at)return null;
      var wi=v.watch_identity;
      if(!closed(wi,['kind','provider','surface','source','host','session_id','transcript_path','workspace_path','linked_at','ordinary_content_optin']))return null;
      for(var key of ['kind','provider','surface','source','session_id','transcript_path','workspace_path','linked_at','ordinary_content_optin'])if(wi[key]!==w[key])return null;
      if(wi.host!==(w.source==='ssh'?w.host:null))return null;
      if(!closed(p,['text','source_length','length_unit','complete','truncated','preview','native_prompt_id','prompt_seq','turn_id','hook_seq','at_ms'])
        ||!block({text:p.text,source_length:p.source_length,length_unit:p.length_unit,complete:p.complete,truncated:p.truncated})
        ||!validText(p.preview,200)||!p.preview||p.native_prompt_id!==v.native_prompt_id
        ||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v.native_prompt_id)
        ||!pos(p.prompt_seq)||!pos(p.turn_id)||!pos(p.hook_seq)||!pos(p.at_ms)||entry.turn_id!==p.turn_id)return null;
      var prompts=(entry.events||[]).filter(function(e){return e&&e.kind==='prompt'&&!e.agent_id;});
      var anchor=prompts[prompts.length-1];
      if(!anchor||!ordinaryRootAliases(anchor,w,v.native_prompt_id,false)||anchor.seq!==p.prompt_seq||anchor.native_prompt_id!==v.native_prompt_id||anchor.prompt_origin!=='human'||anchor.text!==p.preview)return null;
      if(!Array.isArray(v.tools)||v.tools.length>16)return null;
      var ids=new Set(),seqs=new Set([p.hook_seq]),times=[[p.hook_seq,p.at_ms]],prior=p.hook_seq;
      for(var tool of v.tools){
        if(!closed(tool,['tool_use_id','native_prompt_id','name','stdout','stderr','pre_hook_seq','post_hook_seq','pre_at_ms','post_at_ms','interrupted','isImage','noOutputExpected'].concat(Object.hasOwn(tool,'input')?['input']:[]))
          ||Object.hasOwn(tool,'input')&&!closedInput(tool.input)
          ||typeof tool.tool_use_id!=='string'||!/^[-\w]{1,256}$/.test(tool.tool_use_id)||ids.has(tool.tool_use_id)
          ||tool.native_prompt_id!==v.native_prompt_id||tool.name!=='Bash'||tool.interrupted!==false||tool.isImage!==false||tool.noOutputExpected!==false
          ||!block(tool.stdout)||!block(tool.stderr)||tool.stdout.source_length+tool.stderr.source_length>8388608
          ||!pos(tool.pre_hook_seq)||!pos(tool.post_hook_seq)||!pos(tool.pre_at_ms)||!pos(tool.post_at_ms)
          ||tool.pre_hook_seq<=prior||tool.post_hook_seq<=tool.pre_hook_seq||tool.pre_at_ms<p.at_ms||tool.post_at_ms<tool.pre_at_ms
          ||seqs.has(tool.pre_hook_seq)||seqs.has(tool.post_hook_seq))return null;
        ids.add(tool.tool_use_id);seqs.add(tool.pre_hook_seq);seqs.add(tool.post_hook_seq);prior=tool.pre_hook_seq;
        times.push([tool.pre_hook_seq,tool.pre_at_ms],[tool.post_hook_seq,tool.post_at_ms]);
      }
      times.sort(function(a,b){return a[0]-b[0];});for(var i=1;i<times.length;i++)if(times[i][1]<times[i-1][1])return null;
      return v;
    } catch (_) { return null; }
  }

  // Own local CLI and selected SSH plug-in/CLI native usage. The watch is read data-only: an
  // accessor on any checked key refuses the lines and is never executed here.
  var LOCAL_CLI_USAGE_KEYS = ['provider','surface','source','execution_mode','host','remote_host','remoteHost','source_host',
    'agent_id','agentId','subagent_id','parent_agent_id','parent_tool_use_id','execution_route','execution_source',
    'watch_execution_mode','metadata_enabled','clear_cancelled','sessionId','session_id','linked_at'];
  function cliNativeUsageOptions(task, entry, binding, usage) {
    if (!binding || typeof binding !== 'object') return false;
    var b = Object.create(null);
    for (var key of LOCAL_CLI_USAGE_KEYS) {
      var d = Object.getOwnPropertyDescriptor(binding, key);
      if (d && !Object.prototype.hasOwnProperty.call(d, 'value')) return false;
      b[key] = d ? d.value : undefined;
    }
    var native = usage && usage.claude_native_usage;
    var route = 'local';
    return b.provider === 'claude' && b.surface === 'cli'
      && b.source === 'local' && [null,undefined,'',route].includes(b.execution_mode)
      && ['host','remote_host','remoteHost','source_host'].every(function(k){return [null,undefined,''].includes(b[k]);})
      && ['agent_id','agentId','subagent_id','parent_agent_id','parent_tool_use_id'].every(function (k) {return [null,undefined,''].includes(b[k]);})
      && ['execution_route','execution_source','watch_execution_mode'].every(function (k) {return [null,undefined,'',route].includes(b[k]);})
      && b.metadata_enabled !== false && b.clear_cancelled !== true
      && (b.sessionId == null || b.sessionId === b.session_id)
      && !!native && native.task_id === task.id
      && native.task_created_at === task.created_at
      && native.linked_at === b.linked_at
      && !!entry && entry.provider === 'claude' && entry.surface === b.surface
      && entry.watch_linked_at === b.linked_at
      && entry.watch_binding_sha256 === native.watch_binding_sha256
      && entry.session_key === b.session_id
      && native.session_id === b.session_id ? {localCli:true} : null;
  }

  function buildCellModel(task, entry, ui, nowMs, derive) {
    var binding = taskLiveBinding(task);
    if (!binding) return null;
    var hubBound = isClaudeHubRoute(binding);
    var hubHistory = retainedClaudeHubHistory(task, entry?.retained_claude_hub_history, nowMs);
    var hubChild = hubBound && currentClaudeHubChild(task, binding, entry, hubHistory, nowMs);
    if (hubBound) {
      // Hub turn evidence can publish one current child. Other cached details stay in retained history.
      entry = { state: hubChild ? hubChild.agent.state : 'unknown', agents: hubChild ? [hubChild.agent] : [], events: [], tier: 0 };
    } else if (entry?.lifecycle?.source_kind === 'claude-hub-native-disk-tree') {
      entry = null;
    }
    // Hook body retention is limited to the latest observed SDK turn. A saved
    // full-thread preference must not select its deliberately empty archive.
    var hookTurnOnly = binding.source_kind === 'claude-cowork-cloud-hook-bridge';
    if (binding.source_kind === 'claude-cowork-cloud-hook-bridge') {
      // A task may be relinked while Full Thread is already open, before its
      // first feed response. Only this source's explicitly consented body
      // contract may survive; another binding's cached content cannot.
      var currentHookEntry = entry && entry.cowork_hook_binding === JSON.stringify([
        binding.source_kind, binding.session_id, binding.enrollment_id, binding.linked_at || null]);
      var hookLifecycle = currentHookEntry && entry.lifecycle || {};
      var hookWorkSetSelected=hookForkBackgroundPolicy(binding);
      var hookScopes=['latest_observed_foreground_turn','latest_observed_sdk_tool'].concat(hookWorkSetSelected?['observed_sdk_work_set']:[]);
      var hookCancelSelected = hookCommandCancelPolicy(binding);
      var hookCancelCacheCurrent = hookCancelSelected && currentHookEntry && hookCommandCancelPolicy(hookLifecycle)
        && hookLifecycle.mechanism_features.join(',')===binding.mechanism_features.join(',')
        && hookLifecycle.source_epoch===binding.source_epoch && entry.turn_id===binding.native_turn_id
        && hookLifecycle.native_sequence===binding.native_sequence;
      var hookCancelTaskAvailable = hookCancelSelected && binding.native_source_state==='observed' && binding.lifecycle_available===true
        && binding.lease_expires_at_ms>nowMs && binding.cancellation_scope==='latest_observed_sdk_tool' && binding.currentness_claim===false
        && binding.scope===binding.tracking_scope && hookScopes.indexOf(binding.scope)!==-1
        && (binding.native_state!=='cancelled' || binding.tracking_scope==='latest_observed_sdk_tool');
      var hookCancelFeedAvailable = hookCancelCacheCurrent && hookLifecycle.source_available===true && hookLifecycle.lifecycle_available===true
        && hookLifecycle.lease_expires_at_ms>nowMs && hookLifecycle.cancellation_scope==='latest_observed_sdk_tool'
        && hookLifecycle.currentness_claim===false && hookLifecycle.scope===hookLifecycle.tracking_scope
        && hookScopes.indexOf(hookLifecycle.scope)!==-1
        && (entry.state!=='cancelled' || hookLifecycle.tracking_scope==='latest_observed_sdk_tool');
      var hookCancelState = !hookCancelTaskAvailable || hookCancelCacheCurrent && !hookCancelFeedAvailable ? 'unknown'
        : hookCancelCacheCurrent ? entry.state : taskFallbackState(task);
      var hookChildrenEnabled = binding.mechanism_policy_version === 2
        && Array.isArray(binding.mechanism_features) && binding.mechanism_features.indexOf('children') !== -1
        && hookLifecycle.mechanism_policy_version === 2 && Array.isArray(hookLifecycle.mechanism_features)
        && ['gates,children','gates,children,stable-gate-input','gates,children,stable-gate-input,command-cancel-v1','gates,children,stable-gate-input,fork-child-completion-v1','gates,children,stable-gate-input,command-cancel-v1,fork-child-completion-v1','gates,children,stable-gate-input,fork-child-completion-v1,fork-background-v1','gates,children,stable-gate-input,fork-child-completion-v1,fork-background-v1,monitor-work-v1','gates,children,stable-gate-input,command-cancel-v1,fork-child-completion-v1,fork-background-v1','gates,children,stable-gate-input,command-cancel-v1,fork-child-completion-v1,fork-background-v1,monitor-work-v1','gates,children,stable-gate-input,command-cancel-v1,fork-child-completion-v1,fork-background-v1,monitor-work-v1,monitor-stop-cache-v1','gates,children,stable-gate-input,command-cancel-v1,fork-child-completion-v1,fork-background-v1,monitor-work-v1,monitor-stop-cache-v1,one-shot-cron-work-v1','gates,children,stable-gate-input,command-cancel-v1,fork-child-completion-v1,fork-background-v1,monitor-work-v1,monitor-stop-cache-v1,one-shot-cron-work-v1,hold-v2'].indexOf(hookLifecycle.mechanism_features.join(',')) !== -1
        && binding.mechanism_features.join(',') === hookLifecycle.mechanism_features.join(',');
      var hookChildren = [];
      var hookChildrenAvailable = hookChildrenEnabled && hookLifecycle.source_available === true
        && hookLifecycle.lifecycle_available === true && hookLifecycle.lease_expires_at_ms > nowMs
        && binding.lease_expires_at_ms > nowMs && hookLifecycle.source_epoch === binding.source_epoch
        && entry.turn_id === binding.native_turn_id && binding.native_source_state === 'observed'
        && (!hookCancelSelected || hookCancelFeedAvailable)
        && (!hookWorkSetSelected || hookForkBackgroundPolicy(hookLifecycle) && binding.currentness_claim===false
          && hookLifecycle.currentness_claim===false && hookLifecycle.scope===binding.scope && hookLifecycle.tracking_scope===binding.tracking_scope
          && binding.scope===(entry.state==='cancelled'?'latest_observed_sdk_tool':'observed_sdk_work_set')
          && binding.lifecycle_available===true && hookLifecycle.native_sequence===binding.native_sequence
          && hookLifecycle.native_turn_sequence===binding.native_turn_sequence);
      var hookChildRowsValid=true;
      if (hookChildrenEnabled && entry.turn_id === binding.native_turn_id
        && hookLifecycle.source_epoch === binding.source_epoch && Array.isArray(hookLifecycle.native_children)
        && hookLifecycle.native_children.length <= 64) {
        var hookChildKeys = Object.create(null);
        hookLifecycle.native_children.forEach(function(c) {
          if (!c || typeof c.agent_id !== 'string' || typeof c.launch_tool_use_id !== 'string'
            || !/^[A-Za-z0-9_.:-]{1,200}$/.test(c.agent_id) || !/^[A-Za-z0-9_.:-]{1,200}$/.test(c.launch_tool_use_id)
            || !(c.prompt_id===entry.turn_id || hookWorkSetSelected && typeof c.prompt_id==='string'
              && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(c.prompt_id)
              && /^\d{1,20}$/.test(c.launch_sequence) && /^\d{1,20}$/.test(binding.native_turn_sequence)
              && BigInt(c.launch_sequence)<BigInt(binding.native_turn_sequence)) || !/^\d{1,20}$/.test(c.round_sequence)
            || !/^\d{1,20}$/.test(c.launch_sequence) || !/^\d{1,20}$/.test(c.native_sequence)
            || ['working','needs_input','done','unknown'].indexOf(c.native_state) === -1
            || ['unique_pending_foreground_launch','explicit_parent_tool_use_id'].indexOf(c.ownership) === -1) {hookChildRowsValid=false;return;}
          if(hookWorkSetSelected){var retained=(binding.native_children||[]).find(function(old){return old.agent_id===c.agent_id&&old.round_sequence===c.round_sequence;});
            if(!retained || retained.prompt_id!==c.prompt_id || retained.launch_tool_use_id!==c.launch_tool_use_id
              || retained.launch_sequence!==c.launch_sequence || !/^\d{1,20}$/.test(hookLifecycle.native_sequence)
              || BigInt(c.launch_sequence)<=0n || BigInt(c.launch_sequence)>=BigInt(c.round_sequence)
              || BigInt(c.round_sequence)>BigInt(c.native_sequence) || BigInt(c.native_sequence)>BigInt(hookLifecycle.native_sequence)){hookChildRowsValid=false;return;}}
          var childKey = c.agent_id + ':' + c.round_sequence;
          if (hookChildKeys[childKey]) {hookChildRowsValid=false;return;}
          hookChildKeys[childKey] = true;
          var available = hookChildrenAvailable && c.source_available === true && c.lifecycle_available === true;
          hookChildren.push({id:childKey, agent_id:c.agent_id, launch_tool_use_id:c.launch_tool_use_id,
            prompt_id:c.prompt_id, round_sequence:c.round_sequence, launch_sequence:c.launch_sequence,
            native_sequence:c.native_sequence, ownership:c.ownership,
            native_state:available ? c.native_state : 'unknown',source_available:available,lifecycle_available:available,
            state:available ? (c.native_state === 'needs_input' ? 'blocked' : c.native_state) : 'unknown'});
        });
      }
      if(hookWorkSetSelected && (!hookChildRowsValid || !Array.isArray(hookLifecycle.native_children)
        || !Number.isInteger(hookLifecycle.pending_child_count) || hookLifecycle.pending_child_count<0 || hookLifecycle.pending_child_count>64)){
        hookChildrenAvailable=false;hookChildren=[];
      }
      var hookMonitorSelected=hookWorkSetSelected && binding.mechanism_features.indexOf('monitor-work-v1')!==-1;
      var hookMonitorAvailable=!hookMonitorSelected;
      if(hookMonitorSelected){
        var hookJobs=hookLifecycle.native_background_tasks,hookJobCount=hookLifecycle.pending_background_task_count;
        var hookMonitorTerminal=binding.mechanism_features.indexOf('monitor-stop-cache-v1')!==-1;
        hookMonitorAvailable=hookChildrenAvailable && hookLifecycle.mechanism_features.join(',')===binding.mechanism_features.join(',')
          && Array.isArray(hookJobs) && hookJobs.length<=32 && Number.isInteger(hookJobCount)
          && Array.isArray(binding.native_background_tasks) && hookJobs.length===binding.native_background_tasks.length
          && /^\d{1,20}$/.test(hookLifecycle.native_sequence)
          && hookJobCount>=0 && hookJobCount<=32 && hookJobCount===binding.pending_background_task_count;
        var hookJobIds=Object.create(null);
        if(hookMonitorAvailable) hookJobs.forEach(function(job){
          var old=job && (binding.native_background_tasks||[]).find(function(owned){return owned.task_id===job.task_id;});
          if(!job || !old || job.kind!=='monitor' || job.ownership!=='exact_monitor_result_task_id'
            || typeof job.task_id!=='string' || !/^[A-Za-z0-9_.:-]{1,200}$/.test(job.task_id)
            || typeof job.launch_tool_use_id!=='string' || !/^[A-Za-z0-9_.:-]{1,200}$/.test(job.launch_tool_use_id)
            || typeof job.prompt_id!=='string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(job.prompt_id)
            || job.prompt_id!==old.prompt_id || job.launch_tool_use_id!==old.launch_tool_use_id || job.launch_sequence!==old.launch_sequence
            || job.native_sequence!==old.native_sequence || !/^\d{1,20}$/.test(job.launch_sequence)
            || !/^\d{1,20}$/.test(job.native_sequence) || BigInt(job.launch_sequence)<=0n
            || BigInt(job.launch_sequence)>=BigInt(job.native_sequence) || BigInt(job.native_sequence)>BigInt(hookLifecycle.native_sequence)
            || ['working','unknown'].concat(hookMonitorTerminal?['done']:[]).indexOf(job.native_state)===-1 || job.native_state!==old.native_state
            || typeof job.stop_requested!=='boolean' || job.stop_requested!==old.stop_requested
            || job.source_available!==true || job.lifecycle_available!==true || hookJobIds[job.task_id]){
            hookMonitorAvailable=false;return;
          }
          if(hookMonitorTerminal && (job.completed_at!==old.completed_at || job.terminal_kind!==old.terminal_kind
            || (job.native_state==='done' ? job.stop_requested!==true || !Number.isFinite(Date.parse(job.completed_at))
              || job.terminal_kind!=='native_task_registry_stopped' : job.completed_at!=='' || job.terminal_kind!==''))){
            hookMonitorAvailable=false;return;
          }
          hookJobIds[job.task_id]=true;
        });
        if(hookMonitorAvailable && hookJobCount<hookJobs.filter(function(job){return job.native_state!=='done';}).length)hookMonitorAvailable=false;
        // Hold policy v2 (P2): a settled Done root may leave its Monitor work running beside it.
        if(entry && (entry.state==='cancelled' || entry.state==='done' && binding.mechanism_features.indexOf('hold-v2')===-1) && hookJobCount>0)hookMonitorAvailable=false;
      }
      var hookScheduleSelected=hookOneShotCronPolicy(binding),hookScheduleAvailable=!hookScheduleSelected,hookSchedules=null;
      if(hookScheduleSelected){
        var taskSchedules=hookScheduledTasks({...binding,source_available:binding.native_source_state==='observed'});
        hookSchedules=currentHookEntry?hookScheduledTasks({...hookLifecycle,native_turn_id:entry.turn_id}):null;
        hookScheduleAvailable=hookChildrenAvailable&&hookMonitorAvailable&&taskSchedules&&hookSchedules
          &&binding.source_epoch===hookLifecycle.source_epoch&&binding.native_turn_id===entry.turn_id
          &&binding.native_sequence===hookLifecycle.native_sequence&&binding.native_turn_sequence===hookLifecycle.native_turn_sequence
          &&binding.mechanism_features.join(',')===hookLifecycle.mechanism_features.join(',')
          &&taskSchedules.pending_schedule_count===hookSchedules.pending_schedule_count
          &&taskSchedules.native_scheduled_tasks.length===hookSchedules.native_scheduled_tasks.length;
        if(hookScheduleAvailable)hookScheduleAvailable=hookSchedules.native_scheduled_tasks.every(function(job,i){
          var old=taskSchedules.native_scheduled_tasks[i];return Object.keys(job).every(function(key){return job[key]===old[key];})
            &&job.source_available===true&&job.lifecycle_available===true;
        });
        if(hookScheduleAvailable&&['done','cancelled'].indexOf(entry.state)!==-1&&(hookSchedules.pending_schedule_count>0
          ||hookSchedules.native_scheduled_tasks.some(function(job){return job.native_state!=='done';})))hookScheduleAvailable=false;
      }
      var hookContent=currentHookEntry&&binding.stream_optin===true&&entry.hook_content?.contract==='cowork-hook-owned-content-v1'
        &&entry.hook_content.native_turn_id===binding.native_turn_id&&entry.hook_content.source_epoch===binding.source_epoch
        ?{events:entry.events,lifecycle:entry.lifecycle,binding:entry.hook_content}:null;
      entry = { state: hookScheduleSelected && !hookScheduleAvailable ? 'unknown' : hookMonitorSelected && !hookMonitorAvailable ? 'unknown' : hookWorkSetSelected && (!hookChildrenEnabled || !hookChildrenAvailable) ? 'unknown' : hookCancelSelected ? hookCancelState : hookChildrenEnabled && !hookChildrenAvailable ? 'unknown'
          : currentHookEntry && entry.state==='cancelled' ? 'unknown' : currentHookEntry ? entry.state : taskFallbackState(task),
        tier: 0, events: [], history_events: [], agents: [],
        ...(hookChildrenEnabled ? {cowork_hook_children:hookChildren} : {}),
        ...(hookCancelSelected ? {cowork_hook_cancellation:true} : {}),
        ...(hookScheduleSelected ? {cowork_hook_schedules:hookScheduleAvailable?hookSchedules:null} : {}),
        gate_kind: currentHookEntry && hookLifecycle.mechanism_policy_version === 2 ? entry.gate_kind : null,
        lifecycle: {source_kind:binding.source_kind, tracking_scope:hookWorkSetSelected || hookCancelSelected ? binding.tracking_scope : 'latest_observed_foreground_turn',
          ...(hookWorkSetSelected?{scope:binding.scope,currentness_claim:false}:{}),
          ...(hookCancelSelected ? {scope:hookScopes.indexOf(binding.tracking_scope)!==-1?binding.tracking_scope:'latest_observed_foreground_turn',
            cancellation_scope:'latest_observed_sdk_tool',currentness_claim:false} : {}),
          lifecycle_available:hookLifecycle.lifecycle_available === true,
          source_available:hookLifecycle.source_available === true,
          ...(hookChildrenEnabled ? {pending_child_count:Number.isInteger(hookLifecycle.pending_child_count)
            && hookLifecycle.pending_child_count >= 0 && hookLifecycle.pending_child_count <= 64 ? hookLifecycle.pending_child_count : 0} : {}),
          ...(hookMonitorSelected ? {pending_background_task_count:hookMonitorAvailable?hookLifecycle.pending_background_task_count:0} : {}),
          ...(hookScheduleSelected ? {pending_schedule_count:hookScheduleAvailable?hookSchedules.pending_schedule_count:0} : {})},
        received_at: currentHookEntry ? entry.received_at : 0,
        server_now: currentHookEntry ? entry.server_now : 0 };
      if(hookContent&&entry.lifecycle.source_available&&entry.lifecycle.lifecycle_available){
        entry.events=hookContent.events;entry.tier=2;
        for(var hookField of ['model','model_source','tool_count','prompt_preview','stop_text'])
          if(hookContent.lifecycle[hookField]!=null)entry.lifecycle[hookField]=hookContent.lifecycle[hookField];
      }
    }
    if (entry && claudeDesktopCoworkBinding(binding) && (!desktopCoworkTextForWatch(task, entry, binding)
      || Number.isSafeInteger(binding.desktop_cowork_turn_ordinal) && entry.turn_id !== binding.desktop_cowork_turn_ordinal)) {
      entry = withoutDesktopText(entry);
    }
    var uiState = ui || {};
    var lc = (entry && entry.lifecycle) || {};
    var events = (entry && entry.events) || [];
    var fallbackState = taskFallbackState(task);
    var state = hubBound ? entry.state : fallbackState === 'unknown' ? 'unknown' : entry?.state || fallbackState;
    var usage = lc.usage;
    var currentDesktopTurn = desktopCoworkFeedForWatch(task, entry, binding)
      && entry.turn_id === (binding.desktop_cowork_turn_ordinal ?? 0);
    var desktopTurnCounts = usage?.turn_token_source === 'claude-desktop-cowork-sdk-result';
    if (desktopTurnCounts && (!currentDesktopTurn || state !== 'done' || binding.native_state !== 'done')) {
      usage = Object.assign({}, usage);
      ['input_tokens','output_tokens','cache_read_input_tokens','turn_token_source','turn_tokens_stated_at'].forEach(function(key) {
        delete usage[key];
      });
    }
    if (usage?.session_cost?.source === 'claude-cowork-desktop-sdk-session-cost'
      && (!currentDesktopTurn || state !== 'done' || binding.native_state !== 'done'
        || !desktopCoworkTextForWatch(task, entry, binding))) {
      usage = { ...usage };
      delete usage.session_cost;
    }

    var provider = (task && task.provider_kind) || (entry && entry.provider) || '';
    var surface = (task && task.surface_kind) || (entry && entry.surface) || '';
    var tier = entry ? entry.tier : 0;
    var gateKind = hubBound ? null : entry?.gate_kind || task.watch_finished?.gate_kind || null;

    var model = {
      taskId: task.id,
      state: state,
      gateKind: gateKind,
      level: uiState.expanded ? 1 : 0, // MANUAL only; needs-input and done stay strips
      history: !!(uiState.expanded && uiState.history),
      fullHistory: !!(!hookTurnOnly && uiState.expanded && uiState.history && uiState.fullHistory),
      subagentsOpen: !!(uiState.expanded && uiState.subagents),
      botProvider: botCharacterFor(provider),
      botState: botStateFor(state),
      browser: surface === 'browser' || surface === 'code',
      // Integer scaling keeps the 8-bit edges crisp and fills the card's 58px mascot lane.
      botScale: 2,
      hasEvents: events.length > 0,
      register: null,
      metaElapsedText: null,
      metaRestText: null,
      strip: null,
      done: null,
      l1: null,
      todo: null,
      contextNote: null,
      foot: null,
      historyModel: null,
      retainedNativeHistory: null,
      activityText: null,
      subagents: [],
      // Aggregate sub-agent lane (cursor stories + claude count-level roster). A COUNT, not per-child
      // rows — shown as a static "N subagents · M done" label when there are no expandable child rows.
      subagentSummary: entry && entry.subagent_summary ? entry.subagent_summary : null,
      // U11 usage drop-down: its lines (null = nothing stated → the pixel character is no toggle) and
      // whether the reader opened it (manual only, like every other disclosure on the card).
      usage: usagePanelModel(usage, nowMs, cliNativeUsageOptions(task, entry, binding, usage)
        || (isChatGptWorkLocalBinding(binding) ? { chatgptAppCredits: true, nativeTurnTotals: true }
        : (isNativeTurnTotalsBinding(binding) || desktopTurnCounts) ? { nativeTurnTotals: true } : null)),
      usageOpen: false
    };
    // New card-model keys are set only when present, so models without them stay
    // byte-identical to the existing whole-model baselines.
    if (typeof lc.source_error==='string'&&/^Claude native usage unavailable \([A-Za-z0-9: -]{1,180}\)$/.test(lc.source_error)) model.nativeUsageError=lc.source_error;
    // A turn the agent's own service stopped for a stated reason (its own prompt row's turn_outcome_reason), while the
    // served row is cancelled: the card and the pill say why instead of a bare Cancelled.
    var stopReasonText = state === 'cancelled' ? turnStopReasonText(currentTurnPromptRow(events)) : null;
    if (stopReasonText) model.stopReasonText = stopReasonText;
    if (hookTurnOnly) model.historyScopeLabel = 'Current observed SDK turn';
    var ordinaryConsent = ordinaryClaudeWatchRole(binding)
      ? { enabled: binding.ordinary_content_optin === true, watch: JSON.stringify(withoutLastSeen(binding)), birth: task.created_at } : null;
    if (ordinaryConsent) model.ordinaryContentConsent = ordinaryConsent;
    var ownedOrdinaryContent = ordinaryContentForTask(task,entry);
    if (ownedOrdinaryContent) model.ordinaryContent = ownedOrdinaryContent;
    if (binding.source_kind === 'claude-desktop-cowork-chrome' && binding.session_id && binding.linked_at) {
      model.desktopCoworkContentConsent = { enabled: binding.stream_optin === true,
        session_id: binding.session_id, linked_at: binding.linked_at };
    }
    var desktopTitle = lc.desktop_cowork_title;
    if (desktopCoworkTextForWatch(task, entry, binding) && typeof desktopTitle?.text === 'string'
      && desktopTitle.text.trim() && desktopTitle.text.length <= 500) model.desktopCoworkTitle = desktopTitle.text;
    model.hubContentConsent = hubBound || binding.source_kind === 'claude-cowork-cloud-hook-bridge'
      ? { enabled: binding.stream_optin === true, watch: JSON.stringify(binding),hook:binding.source_kind==='claude-cowork-cloud-hook-bridge' } : null;
    if (hubChild) model.coworkHubChildExpiresAt = hubChild.expiresAt;
    model.retainedClaudeHubHistory = hubHistory;
    model.hubHistoryKey = model.retainedClaudeHubHistory ? JSON.stringify([task.id, task.created_at || null, model.retainedClaudeHubHistory.watch_binding,
      model.retainedClaudeHubHistory.native_turn_id, model.retainedClaudeHubHistory.content_epoch]) : null;
    model.hubHistoryOpen = !!(model.hubHistoryKey && uiState.hubHistory && uiState.hubHistory.key === model.hubHistoryKey && uiState.hubHistory.open === true);
    if (desktopAccountWatch(binding) && (!cloudDesktopAccountWatch(binding) || cloudDesktopAccountTask(task,binding))) {
      model.desktopAccountRefresh = true;
      var accountLines = visibleDesktopAccountLines(task, entry && entry.desktop_visible_account, nowMs);
      if (accountLines.length) model.usage = {lines:(model.usage?.lines || []).concat(accountLines)};
    }
    model.usageOpen = !!(uiState.expanded && uiState.usage && model.usage);
    var cloudCensus = cloudBackgroundCensus(task,binding,entry,nowMs);
    var cloudTasks = cloudMonitorBackground(cloudCensus,binding) || cloudShellBackground(cloudCensus,binding)
      || cloudChildShellBackground(cloudBackgroundCensus(task,binding,entry,nowMs,true),binding,entry);
    var desktopCoworkIndicators = claudeDesktopCoworkBinding(binding);
    var currentCoworkIndicators = !desktopCoworkIndicators
      || entry?.task_id === task.id && entry.provider === 'claude' && entry.surface === 'desktop'
        && entry.session_key === binding.session_id && binding.linked_at && entry.watch_linked_at === binding.linked_at
        && lc.source_kind === binding.source_kind && lc.source_available === true;
    var backgroundTasks = cloudTasks || backgroundWithoutCloudCensus(currentCoworkIndicators ? lc.background_tasks : [], entry);
    if (cloudTasks) model.cloudBackgroundJobIds = new Set(cloudTasks.map(function (job) { return job.id; }));
    model.background = backgroundTasksModel(backgroundTasks, entry, nowMs, lc.background_snapshot_ms);
    if (currentCoworkIndicators && ['pending','available','unavailable'].includes(lc.background_source_status)) model.backgroundSourceStatus=lc.background_source_status;
    model.backgroundOpen = !!(uiState.expanded && uiState.background && model.background.length);
    var schedule = currentCoworkIndicators ? lc.native_schedules : null;
    if (desktopCoworkIndicators && binding.stream_optin !== true) schedule = withoutDesktopCoworkScheduleBody(schedule);
    if (isPluginSchedule(schedule) && (!claudePluginIndicatorBinding(binding)
      || (schedule.host||schedule.execution_route) || entry?.task_id !== task.id || entry.provider !== 'claude'
      || entry.surface !== 'plugin' || !binding.session_id || entry.session_key !== binding.session_id
      || !binding.linked_at || entry.watch_linked_at !== binding.linked_at || (lc.remote_host||'')!=='')) schedule = null;
    var nativeSchedules = nativeSchedulesModel(schedule, nowMs);
    if (nativeSchedules) model.nativeSchedules = nativeSchedules;
    // Cloud uses grouped indicators for its qualified leased census or schedule receipt.
    var hasCloudSchedule = isCloudSchedule(lc.native_schedules?.source) && codeCloudOpenWorkerBinding(binding);
    if (cloudTasks || hasCloudSchedule || groupedIndicatorRoute(binding)) {
      if (isCloudSchedule(schedule?.source)) schedule = currentCloudSchedule(task,binding,entry,schedule,nowMs);
      if (schedule && schedule.source === 'claude-cli-session-crons' && claudeDesktopBinding(binding)
          && (schedule.host || schedule.execution_route)) schedule = null;
      // Claude Code CLI: its own session cron list, local.
      if (schedule && claudeCodeCliBinding(binding) && (!isClaudeCliSchedule(schedule) || (schedule.host || schedule.execution_route))) schedule = null;
      var indicatorWakes = indicatorWakesModel(schedule, nowMs);
      var jobOwner = claudePluginIndicatorBinding(binding) ? function(job) {
        return claudePluginJobOwner(job, task, binding, entry);
      } : claudeCodeCliBinding(binding) ? function(job) {
        return claudeCliJobOwner(job, entry);
      } : agyIndicatorBinding(binding) ? function(job) {
        return agyJobOwner(job, binding);
      } : grokIndicatorBinding(binding) ? function(job) {
        return grokJobOwner(job, binding);
      } : indicatorJobOwner;
      var endedJobs = agyIndicatorBinding(binding) ? agyEndedJobModels(lc.background_ended_tasks, binding) : [];
      var backgroundText = [indicatorBackgroundText(model.background, model.backgroundSourceStatus),
        endedJobs.length ? endedJobs.length + ' ended' : ''].filter(Boolean).join(' · ');
      var agySchedule = agyIndicatorBinding(binding) && schedule?.source === 'agy-schedule-steps' ? schedule : null;
      var indicatorAgents = entry?.agents;
      if (desktopCoworkIndicators && Array.isArray(indicatorAgents) && !desktopCoworkTextForWatch(task, entry, binding)) {
        indicatorAgents = indicatorAgents.map(function (agent) { return agent && { id: agent.id, name: 'Agent' }; });
      }
      model.indicators = { backgroundText: backgroundText, wakeText: indicatorWakeText(indicatorWakes, nowMs, agySchedule), wakes: indicatorWakes,
        groups: indicatorGroupsModel(model.background.concat(endedJobs), backgroundTasks, indicatorWakes, indicatorAgents, jobOwner) };
      model.backgroundOpen = !!(uiState.expanded && uiState.background && (model.background.length || endedJobs.length || indicatorWakes.length));
      delete model.nativeSchedules;
    }

    var baselineMs = pillBaselineMs(lc);
    var elapsedNow =
      baselineMs == null
        ? null
        : (state === 'done' || state === 'cancelled')
          ? baselineMs
          : baselineMs + (entry && entry.received_at ? Math.max(0, nowMs - entry.received_at) : 0);
    var toolsText = formatToolCount(lc.tool_count);
    // The tracked agent's identity for the meta line: model and, where the platform reports one,
    // the reasoning effort it ran the turn at (U02). Absent halves simply do not render.
    // A ChatGPT Chat/Work-cloud turn's effort token ('standard') shows as the app's own picker wording
    // for that model and token ('Medium', the model catalog's intelligence preset), the token kept in
    // the tooltip; the label exists only beside the effort the same turn row stated.
    var catalogEffortLabel = lc.effort && lc.effort_label_source === 'chatgpt-model-catalog-intelligence-preset'
      && typeof lc.effort_label === 'string' && lc.effort_label.trim() ? lc.effort_label.trim() : '';
    var desktopWorkerEffort = lc.effort_source === 'desktop-cowork-worker-config';
    var effort = desktopWorkerEffort && (!currentDesktopTurn || state === 'unknown') ? null : lc.effort;
    var identityText = formatModelEffort(lc.model, catalogEffortLabel || effort);
    var identityTitle = identityText && catalogEffortLabel ? 'Effort as the turn states it: ' + lc.effort : null;
    if (desktopWorkerEffort && effort) identityText += ' (worker setting)';
    var cicConfiguredIdentity = binding.kind === 'browser_chat' && binding.provider === 'claude' && binding.surface === 'cic'
      && lc.model_source === 'native-session-configured-v1' && lc.model_semantics === 'session-configured-not-query-execution';
    if (identityText && cicConfiguredIdentity) {
      identityText += ' (configured)';
      identityTitle = 'Selected model and effort for this session. Session updated ' + lc.model_observed_at;
    }
    if (identityText && binding.kind === 'browser_chat' && binding.provider === 'claude' && binding.surface === 'cic'
      && /^native-current-query-(?:assistant|sdk-init)-v1$/.test(lc.model_source || '')) {
      if (lc.model_source === 'native-current-query-sdk-init-v1') identityText += ' (SDK init)';
      if (lc.effort && lc.effort_source === 'native-session-configured-v1') identityText += ' (configured effort)';
      identityTitle = lc.model_label + '. Native event ' + lc.model_observed_at;
    }
    var groupedMeta = null;

    // The register line is the ONLY tier-gated line (tier >= 1) — claude ships tier 0 today, so
    // its working strip shows just the meta line even though tool_end events flow.
    if (state === 'working' && tier >= 1 && derive && entry) {
      if (!entry.register) entry.register = derive.createActivityRegister({ holdMs: HOLD_MS });
      if (entry.turn_flipped) {
        entry.register.reset();
        entry.turn_flipped = false;
      }
      var tNow = turnNowMs(entry, nowMs);
      var view = entry.register.update(events, tNow);
      if (view && view.name) {
        model.register = {
          text: view.detail ? view.name + ' · ' + view.detail : view.name,
          running: !!view.running,
          suffix: view.running
            ? formatCountUp(tNow - (typeof view.started_t === 'number' ? view.started_t : tNow))
            : formatAgo(tNow - (typeof view.settled_t === 'number' ? view.settled_t : tNow)),
          switched: !!view.switched
        };
      }
    }

    if (state === 'working') {
      var rest = [];
      if (identityText) rest.push(identityText);
      if (toolsText) rest.push(toolsText);
      model.metaRestText = rest.length ? rest.join(' · ') : null;
      if (identityTitle) model.metaRestTitle = identityTitle;
    } else if (state === 'blocked') {
      var open = currentGateEvent(events, gateKind, entry);
      var waitingMs = lc.waiting_since ? Math.max(0, nowMs - Date.parse(lc.waiting_since)) : null;
      model.strip = {
        // An async question is attention while the agent keeps working; only a blocking gate stopped it.
        label: (open && open.async_question ? 'AWAITING REPLY — ' : 'STOPPED — ') + stoppedLabel(gateKind, gateQuestionCount(open)),
        waitText: waitingMs != null && isFinite(waitingMs) ? formatClock(waitingMs) : null,
        firstLine: gateFirstLine(open) || null
      };
    } else if (state === 'done' || state === 'cancelled') {
      // A finished turn keeps its served identity and tool count, cancelled or done alike.
      if (state === 'done') model.done = { label: 'DONE', text: lc.stop_text || null };
      var doneRest = [];
      if (identityText) doneRest.push(identityText);
      if (toolsText) doneRest.push(toolsText);
      model.metaRestText = doneRest.length ? doneRest.join(' · ') : null;
      if (identityTitle) model.metaRestTitle = identityTitle;
      // The served turn clock, frozen at the end (Done: the stop; Cancelled: the observed cancel).
      // The pill's live timer is working-only, so a finished card shows its own clock here.
      if (elapsedNow != null) {
        var observedGemini = state === 'done' && entry.provider === 'gemini' && entry.surface === 'browser'
          && lc.elapsed_source === 'gemini-browser-observed-completion';
        model.metaElapsedText = (observedGemini ? 'Observed elapsed ' : 'Elapsed ') + formatClock(elapsedNow);
        if (observedGemini) model.metaElapsedTitle = 'From the reply activity Orchestra first recorded to its recorded completion';
      }
    }

    if (cicConfiguredIdentity && identityText && !model.metaRestText) {
      model.metaRestText = identityText;model.metaRestTitle = identityTitle;
    }

    if(binding.source_kind==='claude-cowork-cloud-hook-bridge' && hookWorkSetSelected){model.trackingScope=lc.scope;model.currentnessClaim=false;}
    if(hookScheduleSelected){model.pendingScheduleCount=entry.cowork_hook_schedules?.pending_schedule_count||0;model.scheduledTasks=entry.cowork_hook_schedules?.native_scheduled_tasks||[];}
    if(entry && entry.cowork_hook_cancellation){
      model.cancellationScope='latest_observed_sdk_tool';model.currentnessClaim=false;model.trackingScope=lc.scope;
      if(hookCancelTaskAvailable && (!hookCancelCacheCurrent || hookCancelFeedAvailable))
        model.coworkHookCancellationExpiresAt=hookCancelCacheCurrent
          ? Math.min(binding.lease_expires_at_ms,hookLifecycle.lease_expires_at_ms) : binding.lease_expires_at_ms;
    }

    // Collapsed status chip (L0): the compact split pill [ bot · dot · label · timer | caret ].
    // label carries the state; the timer is a live-ticked M:SS (elapsed while working/done, waiting
    // while blocked). The dot pulses while the agent is live (working / needs-input) and holds on done.
    model.chipLabel = state === 'unknown' ? 'Unobserved' : state === 'blocked' ? 'Needs input' : state === 'done' ? 'Done' : state === 'cancelled' ? 'Cancelled' : 'Working';
    // Collapsed cards use the same current-activity line as expanded cards. Unknown must
    // have a summary before the expanded-only activity derivation, never its Working fallback.
    if (state === 'unknown') model.activityText = model.chipLabel;
    model.chipPulse = state === 'working' || state === 'blocked';
    if (state === 'blocked') {
      model.chipTimerText = (model.strip && model.strip.waitText) || null;
      model.chipTimerKind = 'wait';
    } else if (state === 'unknown') {
      model.chipTimerText = null;
      model.chipTimerKind = 'elapsed';
    } else {
      model.chipTimerText = elapsedNow != null ? formatClock(elapsedNow) : null;
      model.chipTimerKind = 'elapsed';
    }

    if (uiState.expanded) {
      model.l1 = buildL1Model(state, gateKind, events, lc, nowMs, entry);
      var retained=entry&&entry.retained_native_history;
      if(retained&&retained.source==='grok_native_response_history_v1'&&retained.provider==='grok'&&retained.history_only===true&&retained.lifecycle_available===false
        &&typeof retained.prompt==='string'&&typeof retained.text==='string')model.retainedNativeHistory={prompt:retained.prompt,text:retained.text,
          notes:Array.isArray(retained.notes)?retained.notes.map(function(n){return {label:'Native response progress',text:n.text};}):[],
          reportedModel:retained.reported_response_model||null,requestedModel:retained.native_requested_model||null,requestedEffort:retained.native_requested_effort||null,
          observedAt:retained.observed_at,nativeResponseId:retained.native_response_id};
      var nativePermissionDecision=nativePermissionHistoryModel(lc.native_permission_decision,binding,events);
      if(nativePermissionDecision)model.nativePermissionDecision=nativePermissionDecision;
      model.historicalAgyCliTodo=historicalAgyCliTodo(binding,entry&&entry.retained_agy_cli_todo,nowMs);
      model.historicalCursorIdeReviews = historicalCursorIdeReviews(binding, entry && entry.retained_cursor_ide_child_permission_reviews, entry && entry.agents, nowMs);
      if(entry&&entry.retained_cowork_browser_child_permissions&&Array.isArray(entry.retained_cowork_browser_child_permissions.statements)){var d=entry.retained_cowork_browser_child_permissions;
        entry.retained_cowork_browser_child_permissions=Object.assign({},d,{statements:d.statements.map(function(p){var b=p.historical_request_body;
          if(b&&(binding.stream_optin!==true||binding.body_consent===false||binding.body_enabled===false||binding.body_source_epoch!=null&&binding.body_source_epoch!==b.body_source_epoch||nowMs-Date.parse(b.body_observed_at)>=75000)){var clean=Object.assign({},p);delete clean.historical_request_body;return clean;}return p;})});}
      model.historicalCoworkPermissions = historicalCoworkPermissions(binding, entry && entry.retained_cowork_browser_child_permissions, nowMs);
      model.historicalCoworkLimits=historicalCoworkLimits(task,binding,entry&&entry.retained_cowork_browser_query_limits,nowMs);
      var geminiLimits = geminiUsageLimits(binding, entry?.retained_gemini_browser_limits, nowMs);
      if (geminiLimits) model.geminiUsageLimits = geminiLimits;
      // Only a claude.ai browser row that states its native records carries the key: every other card's model is unchanged.
      var browserNativeRecords=claudeBrowserNativeRecordsModel(binding,entry&&entry.claude_browser_native_records);
      if(browserNativeRecords)model.claudeBrowserNativeRecords=browserNativeRecords;
      model.historicalCodeOrganization=historicalCodeOrganizationReport(task,entry&&entry.retained_code_organization_report,nowMs);
      model.visibleCodeQuota=visibleCodeQuota(task,entry&&entry.retained_code_visible_quota,nowMs);
      model.historicalCoworkSsePermissions=historicalCoworkSseChildPermissions(task,entry&&entry.retained_cowork_sse_child_permissions,nowMs);
      model.historicalCodePermissions=historicalCodeSseChildPermissions(task,entry&&entry.retained_code_sse_child_permissions,nowMs)
        || historicalCodeChildPermissions(task,entry&&entry.retained_code_child_permissions,nowMs);
      var currentPermission=currentNativeChildPermission(task,entry&&entry.current_native_child_permission_observation,nowMs);
      if(currentPermission)model.currentNativeChildPermissionObservation=currentPermission;
      model.historicalPluginContextWindow=historicalPluginContextWindow(task,entry&&entry.retained_claude_plugin_context_window,nowMs);
      var quota=entry&&entry.retained_code_query_limits;
      if(quota&&quota.source==='claude-code-cloud-retained-query-limits'&&quota.history_only===true&&quota.lifecycle_available===false
        &&quota.account_identity==='unknown'&&quota.report&&Array.isArray(quota.report.limits))model.retainedCodeLimits={
          label:'Historical cloud worker quota',statedAt:quota.report.stated_at,accountIdentity:'unknown',
          limits:quota.report.limits.map(function(v){return {label:v.native_kind==='five_hour'?'5-hour':'Weekly',usedPercent:v.used_percent,resetsAt:v.resets_at};})};
      var todoEv = entry?.agy_app_native_plan || latestNativeTodo(events);
      var desktopTodo = todoEv?.native_todo_source === 'claude-desktop-sdk-plan';
      var desktopCowork = binding.source_kind === 'claude-desktop-cowork-chrome';
      var desktopCoworkTodo = desktopCowork && todoEv?.native_todo_source === 'cowork-desktop-sdk-plan';
      var desktopRevision = (desktopTodo || desktopCoworkTodo) && /^[a-f0-9]{64}$/.test(todoEv.native_todo_sha256 || '')
        ? todoEv.native_todo_sha256 : null;
      var todoPrompt = desktopTodo && events.findLast(event => event?.kind === 'prompt' && !event.agent_id);
      var replayTodoQuery = todoPrompt && /^id_[a-f0-9]{12}$/.test(todoPrompt.native_todo_query_id || '')
        && /^sess_[a-f0-9]{12}$/.test(binding.session_id || '')
        && /^~\/\.signal-bank\/replay\/path_[a-f0-9]{12}\.jsonl$/.test(binding.transcript_path || '')
        ? todoPrompt.native_todo_query_id : null;
      var currentDesktopTodo = todoPrompt && !!todoEv.native_todo_query_id
        && todoEv.native_todo_query_id === (todoPrompt.native_prompt_id || replayTodoQuery)
        && claudeDesktopBinding(binding)
        && entry.provider === 'claude' && ['desktop', 'claude-code-desktop'].includes(entry.surface)
        && entry.task_id === task.id && entry.session_key === binding.session_id
        && !!binding.linked_at && entry.watch_linked_at === binding.linked_at && !todoEv.agent_id;
      var appTodo = todoEv?.native_todo_source === 'agy-app-native-plan';
      var grokTodo = todoEv?.native_todo_source === 'grok-native-acp-plan';
      var coworkTodo = todoEv?.native_todo_source === 'cowork-browser-sdk-plan';
      var grokRevision = grokTodo && /^[a-f0-9]{64}$/.test(todoEv.native_todo_content_sha256 || '')
        ? todoEv.native_todo_content_sha256 : null;
      var showTodo = state === 'working';
      if (desktopCowork) {
        showTodo = !!desktopRevision && desktopCoworkTodo && binding.kind === 'ide_agent' && binding.provider === 'claude_cowork'
          && binding.surface === 'desktop' && binding.execution_mode === 'cloud' && binding.source === 'local'
          && !binding.host && !binding.remote_host && binding.stream_optin === true && lc.source_kind === binding.source_kind
          && lc.source_available === true && entry.provider === 'claude' && entry.surface === 'desktop' && entry.task_id === task.id
          && entry.session_key === binding.session_id && !!binding.linked_at && entry.watch_linked_at === binding.linked_at
          && todoEv.source_kind === binding.source_kind && todoEv.cowork_browser_adapter !== true && !todoEv.agent_id
          && !todoEv.manual && todoEv.source == null && todoEv.generated_source_revoked !== true
          && todoEv.cowork_binding === binding.session_id + ':' + binding.linked_at + ':local'
          && todoEv.cowork_session === binding.session_id && !!binding.native_turn_id && !!todoEv.native_todo_call_id
          && todoEv.cowork_query === binding.native_turn_id && todoEv.native_todo_query_id === binding.native_turn_id
          && ['working', 'blocked', 'done'].includes(state);
      } else if (desktopTodo) {
        showTodo = currentDesktopTodo && (state === 'working' || desktopRevision && (state === 'blocked' || state === 'done'));
      } else if (coworkTodo) {
        showTodo = binding.kind === 'browser_chat' && binding.provider === 'claude' && binding.surface === 'cowork'
          && binding.stream_optin === true && binding.source_available !== false && (!binding.host || binding.host === 'local') && !binding.remote_host
          && entry.provider === 'claude' && entry.surface === 'browser' && entry.task_id === task.id
          && entry.session_key === binding.conversation_id && !!binding.linked_at && entry.watch_linked_at === binding.linked_at
          && todoEv.cowork_browser_adapter === true && !todoEv.agent_id && !todoEv.manual && todoEv.source == null
          && todoEv.generated_source_revoked !== true && todoEv.cowork_native_task_withheld !== true
          && todoEv.cowork_binding === binding.conversation_id + ':' + binding.linked_at + ':local'
          && todoEv.cowork_session === binding.conversation_id && !!binding.native_turn_id
          && todoEv.cowork_query === binding.native_turn_id && todoEv.native_todo_query_id === binding.native_turn_id
          && /^[a-f0-9]{64}$/.test(todoEv.native_todo_sha256 || '')
          && ['working', 'blocked', 'done'].includes(state);
      } else if (appTodo) {
        var appPlanPath = '/.gemini/antigravity/brain/' + binding.session_id + '/.system_generated/logs/transcript_full.jsonl';
        showTodo = binding.kind === 'ide_agent' && binding.provider === 'gemini' && binding.stream_optin !== false
          && (!binding.source || binding.source === 'local') && !binding.host && !binding.remote_host
          && typeof binding.transcript_path === 'string' && binding.transcript_path.endsWith(appPlanPath)
          && !todoEv.agent_id && todoEv.native_todo_cid === binding.session_id
          && entry.provider === 'gemini' && ['desktop', 'app', 'agy-app'].includes(entry.surface)
          && entry.task_id === task.id && entry.session_key === binding.session_id
          && !!binding.linked_at && entry.watch_linked_at === binding.linked_at
          && ['working', 'blocked', 'done'].includes(state);
      } else if (grokTodo) {
        showTodo = !!grokRevision && binding.kind === 'ide_agent' && binding.provider === 'grok'
          && binding.source === 'local' && !binding.host && !binding.remote_host && binding.stream_optin !== false
          && !todoEv.agent_id && !todoEv.manual && todoEv.source == null && todoEv.native_todo_execution_host == null
          && todoEv.native_todo_cid === binding.session_id && entry.provider === 'grok' && entry.surface === 'cli'
          && entry.task_id === task.id && entry.session_key === binding.session_id
          && !!binding.linked_at && entry.watch_linked_at === binding.linked_at
          && ['working', 'blocked', 'done'].includes(state);
      }
      if (showTodo && todoEv && typeof todoEv.total === 'number' && todoEv.total > 0) {
        model.todo = {
          done: typeof todoEv.done === 'number' ? todoEv.done : 0,
          total: todoEv.total,
          active: todoEv.active || '',
          ...(desktopRevision ? { desktopRevision: desktopRevision } : {}),
          ...(grokRevision ? { grokRevision: grokRevision } : {})
        };
      }
      var note = String((task && task.context_note) || '').trim();
      if (note) model.contextNote = note;

      var promptPreviewRow = turnPromptPreviewRow(binding, lc, events);
      var currentPrompt = promptPreviewRow ? { turnId: entry && entry.turn_id, row: promptPreviewRow } : null;
      if (model.history && derive) {
        var historyEvents = events;
        if (model.fullHistory && entry && Array.isArray(entry.history_events)) {
          historyEvents = entry.history_events.filter(function (event) { return event && !event.agent_id; });
        }
        historyEvents = desktopCoworkHistoryEvents(historyEvents, task, entry, binding);
        if(hookContent)historyEvents=historyEvents.map(function(event){
          var text=nativeCoworkPromptText(event,binding,hookContent,nowMs);
          if(text!==null)model.hookPromptDisclosureKey=JSON.stringify([task.id,hookContent.binding.source_key_hash,
            binding.native_turn_id,binding.source_epoch]);
          return text===null?event:Object.assign({},event,{text:text});
        });
        var grouped = derive.groupFeedEvents(historyEvents);
        groupedMeta = grouped.meta;
        // The row's state for its current turn: running groups and waiting gates only while it is
        // live, and the CANCELLED marker when the served row is cancelled (not a Cowork tool scope).
        var historyContext = { live: state === 'working' || state === 'blocked', blocked: state === 'blocked',
          unknown: state === 'unknown',
          cancelled: state === 'cancelled' && !model.cancellationScope,
          stopReasonText: model.stopReasonText || null,
          cicPromptLease: cicPromptLeaseForTask(binding, entry, nowMs),
          desktopCowork: desktopCowork,
          desktopPrompt: desktopCowork ? desktopCoworkHistoryPrompt(task, entry, binding, historyEvents) : null,
          turnId: entry && typeof entry.turn_id === 'number' ? entry.turn_id : null };
        model.historyModel = model.fullHistory
          ? buildThreadHistoryModel(historyEvents, gateKind, derive, currentPrompt, historyContext)
          : buildHistoryModel(grouped, gateKind, historyContext);
        if(model.ordinaryContentConsent){
          model.historyModel.rows.forEach(function(row){if(row.kind==='prompt')row.previewOnly=true;});
          var ownedContent=model.ordinaryContent,latestHistoryPrompt=null;
          for(var he of historyEvents)if(he&&he.kind==='prompt'&&!he.agent_id)latestHistoryPrompt=he;
          if(ownedContent&&latestHistoryPrompt&&latestHistoryPrompt.seq===ownedContent.prompt.prompt_seq
            &&latestHistoryPrompt.native_prompt_id===ownedContent.native_prompt_id
            &&latestHistoryPrompt.prompt_origin==='human'&&latestHistoryPrompt.text===ownedContent.prompt.preview){
            for(var hi=model.historyModel.rows.length-1;hi>=0;hi--){var hrow=model.historyModel.rows[hi];
              if(hrow.kind==='prompt'){
                if(hrow.text===ownedContent.prompt.preview){hrow.expandedText=ownedContent.prompt.text;
                  hrow.previewOnly=false;hrow.contentTruncated=ownedContent.prompt.truncated;}
                break;
              }
            }
          }
        }
        if(!model.fullHistory)applyCicPromptDisclosure(model.historyModel.rows,historyEvents,false,historyContext.cicPromptLease);
        if(binding.source_kind==='claude-code-cloud-native-cache'){
          model.historyModel.rows.forEach(function(r){if(r.kind==='prompt')r.previewOnly=true;});
          var cloudPrompt=cloudOwnPromptForTask(task,entry,nowMs,historyEvents);
          if(cloudPrompt)for(var cp=model.historyModel.rows.length-1;cp>=0;cp--){var cr=model.historyModel.rows[cp];
            if(cr.kind==='prompt'){if(cr.text===cloudPrompt.preview){cr.expandedText=cloudPrompt.text;cr.previewOnly=false;cr.contentTruncated=false;}break;}}
        }
        if (!model.fullHistory && promptPreviewRow) model.historyModel.rows.unshift(promptPreviewRow);
      }

      // Retained history (the thread an earlier `history=thread` read returned) keeps the history control
      // reachable when the current generation has nothing of its own; its full-thread toggle shows it.
      var retainedHistory = false;
      if (!model.hasEvents && !promptPreviewRow && derive && entry && Array.isArray(entry.history_events)) {
        var retainedEvents = entry.history_events.filter(function (event) { return event && !event.agent_id; });
        retainedHistory = retainedEvents.length > 0 && buildThreadHistoryModel(retainedEvents, gateKind, derive).rows.length > 0;

      }

      var footModel = (groupedMeta && groupedMeta.model) || lc.model || null;
      model.foot = {
        model: footModel,
        metaText: toolsText || null,
        historyLabel: model.history ? 'history ▴' : 'history ▾',
        fullHistoryLabel: model.fullHistory ? 'current generation' : 'full thread',
        showHistoryButton: model.hasEvents || !!promptPreviewRow || retainedHistory
      };
      if (hookTurnOnly) model.foot.showFullHistoryToggle = false;

      var latestTool = derive && derive.latestToolView ? derive.latestToolView(events) : null;
      // A running terminal process reports through notes, not tools, so the card's first line is
      // its newest printed line — visible without expanding the history. Agents are untouched.
      var latestNote = binding.kind === 'process' ? latestNoteText(events) : null;
      if (state === 'blocked') model.activityText = gateKind === 'question' ? 'Waiting for an answer' : 'Waiting for permission';
      else if (state === 'unknown') model.activityText = binding.source_kind === 'claude-desktop-cowork-chrome'
        ? lc.source_error || binding.last_error || 'Desktop Cowork source unavailable'
        : 'Current activity unavailable';
      else if (binding.source_kind === 'claude-cowork-cloud-hook-bridge' && state === 'done') model.activityText = hookWorkSetSelected ? 'Observed SDK work finished' : 'Foreground turn finished';
      else if (binding.source_kind === 'claude-cowork-cloud-hook-bridge' && state === 'working') model.activityText = hookWorkSetSelected ? 'Working · observed SDK work set' : 'Working · foreground turn';
      else if (state === 'done') model.activityText = finishedToolActivity(latestTool);
      else if (state === 'cancelled') model.activityText = model.cancellationScope
        ? 'Cancelled · latest observed SDK tool' : model.stopReasonText ? 'Stopped: ' + model.stopReasonText : 'Cancelled';
      else if (latestNote) model.activityText = latestNote;
      else if (latestTool && latestTool.name) {
        model.activityText = latestTool.detail ? latestTool.name + ' · ' + latestTool.detail : latestTool.name;
      } else model.activityText = state === 'idle' ? 'Idle' : 'Working';

      if (entry && Array.isArray(entry.cowork_hook_children)) {
        entry.cowork_hook_children.forEach(function(c) {
          model.subagents.push({...c,name:c.agent_id,history:false,historyAvailable:false,historyModel:null,
            activityText:c.state === 'blocked' ? 'Needs input' : c.state === 'unknown' ? 'State unavailable'
              : c.state === 'done' ? 'Finished' : 'Working',
            metaText:'Native agent · round ' + c.round_sequence,nativeProgress:[]});
        });
        model.coworkHookChildren = true;
        if (hookChildrenAvailable) model.coworkHookChildrenExpiresAt = Math.min(binding.lease_expires_at_ms,hookLifecycle.lease_expires_at_ms);
        if (hookChildrenAvailable && Number.isInteger(lc.pending_child_count)) model.pendingChildCount = lc.pending_child_count;
      }
      var agentHistory = uiState.agentHistory || {};
      var rawAgents = entry && Array.isArray(entry.agents) ? entry.agents : [];
      var ownDesktopCowork = claudeDesktopCoworkBinding(binding);
      var desktopChildBody = !ownDesktopCowork || desktopCoworkTextForWatch(task, entry, binding);
      var agyParents = agyIndicatorBinding(binding) ? agyNestedParentIds(task, binding, entry, rawAgents) : null;
      for (var ai = 0; ai < rawAgents.length; ai++) {
        var child = rawAgents[ai] || {};
        var childEvents = desktopChildBody && Array.isArray(child.events) ? child.events : [];
        var progressSource=entry&&entry.retained_code_child_progress;
        var nativeProgress=progressSource&&progressSource.source==='claude-code-cloud-native-child-progress'&&progressSource.history_only===true&&progressSource.lifecycle_available===false
          &&Array.isArray(progressSource.statements)?progressSource.statements.filter(function(p){return p.tool_id===child.id&&p.query_id===progressSource.query_id
            &&childEvents.some(function(e){return e.cowork_query===p.query_id&&e.agent_id===child.id;});}).map(function(p){return 'Retained native task progress · '+p.description;}):[];
        var coworkProgress = entry && entry.retained_cowork_browser_child_progress;
        var progressObserved = coworkProgress && Date.parse(coworkProgress.source_observed_at);
        var progressLinked = Date.parse(binding.linked_at);
        var progressDocument = coworkProgress && typeof coworkProgress.body_source_epoch === 'string'
          ? coworkProgress.body_source_epoch.split(':')[0] : null;
        if (coworkProgress && currentCoworkProgressOwner(binding, coworkProgress) && binding.kind === 'browser_chat' && binding.provider === 'claude'
          && binding.surface === 'cowork' && binding.stream_optin === true && binding.source_available !== false
          && (!binding.source || binding.source === 'local') && (!binding.host || binding.host === 'local') && !binding.remote_host
          && coworkProgress.native_session_id === binding.conversation_id
          && coworkProgress.source_key === JSON.stringify(['claude', binding.conversation_id, binding.tab_id, progressDocument])
          && isFinite(progressObserved) && isFinite(progressLinked) && progressObserved >= progressLinked
          && typeof nowMs === 'number' && nowMs >= progressObserved && nowMs - progressObserved <= 75000
          && coworkProgress.source === 'browser-cowork-native-task-progress'
          && coworkProgress.history_only === true && coworkProgress.lifecycle_available === false
          && Array.isArray(coworkProgress.statements)) {
          nativeProgress = nativeProgress.concat(coworkProgress.statements.filter(function (p) {
            return p.tool_id === child.id && p.query_id === coworkProgress.query_id
              && p.native_session_id === coworkProgress.native_session_id && childEvents.some(function (e) {
                return e.cowork_browser_native_child === true && e.agent_id === child.id
                  && e.cowork_query === p.query_id && e.cowork_session === p.native_session_id
                  && e.cowork_binding === binding.conversation_id + ':' + binding.linked_at + ':' + (binding.host || binding.remote_host || 'local')
                  && e.cowork_native_task_id === p.native_task_id && e.cowork_native_sdk_session === p.sdk_session_id;
              });
          }).map(function (p) { return 'Historical native task progress · ' + p.stated_at + ' · ' + p.description; }));
        }
        var childLc = child.lifecycle || {};
        var desktopEffortSource = childLc.effort_source === 'desktop-cowork-native-agent-call-input';
        var desktopRequestedEffort = ownDesktopCowork && desktopEffortSource && currentDesktopTurn && state !== 'unknown'
          && /^(?:minimal|low|medium|high|xhigh|max|ultra|adaptive)$/.test(childLc.effort || '')
          ? childLc.effort : null;
        var childUsageFacts = childLc.usage;
        if (childUsageFacts?.source === 'claude-desktop-cowork-native-child-context') {
          if (!currentDesktopTurn || state === 'unknown') childUsageFacts = null;
        } else if (!desktopChildBody) childUsageFacts = null;
        if (!desktopChildBody) childLc = { tool_count: childLc.tool_count, waiting_since: childLc.waiting_since };
        var childTools = formatToolCount(childLc.tool_count);
        var childMeta = [];
        var configuredChildEffort = (childLc.effort_semantics === 'native-configured-child-reasoning-effort'
          && childLc.effort_source === 'native-owned-child-model-config')
          && typeof childLc.effort_label === 'string' && childLc.effort_label.trim();
        var childIdentity = formatModelEffort(childLc.model, configuredChildEffort || ownDesktopCowork || desktopEffortSource ? null : childLc.effort);
        if (childLc.model && (childLc.model_source === 'native-owned-child-model-config'
          || ownDesktopCowork && childLc.model_source === 'native-agent-result-resolved-model')
          && typeof childLc.model_label === 'string' && childLc.model_label.trim())
          childIdentity = childLc.model_label.trim() + ': ' + childLc.model;
        if (childIdentity) childMeta.push(childIdentity);
        if (configuredChildEffort) childMeta.push(childLc.effort_label.trim());
        if (desktopRequestedEffort) childMeta.push('Requested child effort · ' + desktopRequestedEffort);
        if (childLc.requested_effort_semantics === 'native-stated-requested-child-effort-option'
          && childLc.requested_effort_source === 'native-own-Task-model-selector-and-firstparty-catalog'
          && typeof childLc.requested_effort_label === 'string' && childLc.requested_effort_label.trim())
          childMeta.push(childLc.requested_effort_label.trim());
        // Claude's current child metadata uses its source-bound lifecycle cwd.
        // Native own-folder producer routes below require their explicit provenance;
        // a generic Location line must not bypass that fence or duplicate Folder.
        if (binding.provider === 'claude' && !childLc.cwd_provenance
          && typeof childLc.cwd === 'string' && childLc.cwd.trim())
          childMeta.push('Location ' + childLc.cwd);
        if (childTools) childMeta.push(childTools);
        var childUsage = usagePanelModel(childUsageFacts, nowMs);
        if (childUsage) childUsage.lines.forEach(function (line) {
          if (line.kind === 'context') childMeta.push(line.text);
        });
        if (typeof childLc.reported_turn_duration_ms === 'number' && isFinite(childLc.reported_turn_duration_ms)
          && childLc.reported_turn_duration_ms >= 0 && childLc.reported_turn_duration_semantics === 'native-reported-turn-interval')
          childMeta.push('Reported duration ' + formatClock(childLc.reported_turn_duration_ms));
        // The lane's OWN folder, only as a native record of that child states it (a Work local worker's
        // turn_context, lib/live_feed_service.js applyWorkChildOwnMetadata; a platform producer's own record,
        // applyChildOwnMetadata); a parent or other-lane cwd never stands in.
        var childCwdProvenance = childLc.cwd_provenance;
        if (childCwdProvenance && Object.prototype.hasOwnProperty.call(OWN_CHILD_FOLDER_RECORDS, childCwdProvenance.source)
          && OWN_CHILD_FOLDER_RECORDS[childCwdProvenance.source].indexOf(childCwdProvenance.native_record) >= 0
          && childCwdProvenance.child_thread_id === child.id
          && typeof childLc.cwd === 'string' && childLc.cwd.charAt(0) === '/'
          && childCwdProvenance.execution_route === undefined && childCwdProvenance.host === undefined)
          childMeta.push('Folder ' + childLc.cwd);
        var childTool = derive && derive.latestToolView ? derive.latestToolView(childEvents) : null;
        var childActivity = child.state === 'unknown'
          ? 'State unavailable'
          : child.state === 'blocked'
          ? 'Needs input'
          : child.state === 'cancelled'
            ? 'Cancelled'
            : child.state === 'done'
              ? finishedToolActivity(childTool)
              : childTool && childTool.name
                ? (childTool.detail ? childTool.name + ' · ' + childTool.detail : childTool.name)
                : 'Working';
        var ownCliFullPrompt=currentChildPromptBody(task,entry,child,childEvents);
        var ownFullPrompt=ownCliFullPrompt;
        var childHistoryModel = null;
        if (!hubChild && agentHistory[child.id] && derive) {
          var historyEvents=ownCliFullPrompt?childEvents.map(function(e){return e===ownCliFullPrompt.event?Object.assign({},e,{text:ownCliFullPrompt.text}):e;}):childEvents;
          historyEvents = desktopCoworkHistoryEvents(historyEvents, task, entry, binding, child.id);
          var childState = child.state || 'working';
          childHistoryModel = buildHistoryModel(derive.groupFeedEvents(historyEvents), null,
            { live: childState === 'working' || childState === 'blocked', blocked: childState === 'blocked',
              unknown: childState === 'unknown',
              cancelled: childState === 'cancelled' });
          if(childEvents.some(function(e){return e.kind==='prompt'&&e.native_child_query_uuid;}))childHistoryModel.rows.forEach(function(r){if(r.kind==='prompt'){r.previewOnly=!ownFullPrompt;if(!ownFullPrompt&&childLc.native_child_prompt_status==='oversize-preview-only')r.label+=' · preview only (full native directive exceeds 4000 UTF-16 code units)';}});
        }
        model.subagents.push({
          id: child.id,
          parentId: agyParents ? agyParents.get(child.id) || null : codexOwnParentId(child, childLc, rawAgents),
          name: desktopChildBody ? child.name || 'Subagent ' + (ai + 1) : 'Agent',
          state: child.state || 'working',
          activityText: childActivity,
          // The lane's own served elapsed (its line in renderSubagentList, ticked by tickCells).
          elapsedText: subagentClockText(child, entry && entry.received_at, nowMs),
          metaText: childMeta.join(' · '),
          history: !hubChild && !!agentHistory[child.id],
          ...(hubChild ? { historyAvailable: false } : {}),
          historyModel: childHistoryModel,
          fullPromptSignature:ownCliFullPrompt?ownCliFullPrompt.signature:'',
          historyDisclosureSignature:ownFullPrompt?ownFullPrompt.signature:'',
          gate: child.id && child.state === 'blocked'
            ? buildL1Model(child.state, null, childEvents, childLc, nowMs, entry, child.id) : null,
          nativeProgress: nativeProgress
        });
      }
    }

    return model;
  }

  /** State-dependent L1 card body (manual expand only). */
  function buildL1Model(state, gateKind, events, lc, nowMs, entry, ownerAgentId) {
    if (state === 'blocked') {
      // Root and child gates stay on their own normalized source identity.
      var ownEvents = (events || []).filter(function (event) {
        return event && (ownerAgentId ? event.agent_id === ownerAgentId : !event.agent_id);
      });
      var open = currentGateEvent(ownEvents, gateKind);
      // Aggregate attention can show a child's gate, but keeps its source and
      // label explicit. A root gate always wins; a child never lends its clock.
      var childGateOwner = null;
      if (!open && !ownerAgentId) {
        open = openChildGate(entry);
        if (open) childGateOwner = entry.agents.find(function (lane) { return lane.id === open.agent_id; });
      }
      var ownKind = open && open.gate_kind || gateKind;
      if (isSessionAttentionGate(open)) return {
        kind: 'notification',
        head: { label: 'SESSION ATTENTION', ownerLabel: null, waitText: null },
        message: open.command || null,
        readonlyHint: 'check the native agent — this card is read-only'
      };
      var waitingMs = lc.waiting_since ? Math.max(0, nowMs - Date.parse(lc.waiting_since)) : null;
      var head = {
        // An async question is attention while the agent keeps working; only a blocking gate stopped it.
        label: (open && open.async_question ? 'AWAITING REPLY — ' : 'STOPPED — ') + stoppedLabel(ownKind, gateQuestionCount(open)),
        // Aggregate attention may name a child; this body is the parent's own gate.
        ownerLabel: childGateOwner ? (childGateOwner.name || 'Subagent ' + childGateOwner.id)
          : !ownerAgentId && open && gateKind && ownKind !== gateKind ? 'Parent agent' : null,
        ownerAgentId: childGateOwner ? childGateOwner.id : ownerAgentId || null,
        waitText: !childGateOwner && !ownerAgentId && waitingMs != null && isFinite(waitingMs) ? formatClock(waitingMs) : null
      };
      if (open && Array.isArray(open.questions) && open.questions.length) {
        return { kind: 'questions', head: head, questions: open.questions, readonlyHint: 'answer in the agent — this card is read-only' };
      }
      var permissionSuggestions = permissionSuggestionModels(open && open.permission_suggestions);
      if (open && (open.command || open.justification || permissionSuggestions.length)) {
        return {
          kind: 'permission',
          head: head,
          command: open.command || null,
          justification: open.justification || null,
          ...(permissionSuggestions.length ? { permissionSuggestions: permissionSuggestions } : {}),
          readonlyHint: 'approve in the agent — this card is read-only'
        };
      }
      return { kind: 'blocked-bare', head: head };
    }
    if (state === 'done') return { kind: 'done', text: null };
    if (state === 'unknown') return { kind: 'unknown' };
    return { kind: 'working', lastNote: null };
  }

  /**
   * Convert provider/ring turn ids into the user-visible generation contract.
   *
   * Raw archives are not a safe display identity: current rings can emit pre-prompt events in
   * turn 0 and legacy fixtures can number their first real prompt as turn 0. A primary prompt is
   * the semantic generation boundary. Events before the first prompt are deliberately carried
   * into that first section; later raw-turn transitions still preserve a prompt-less/partially
   * retained generation. Public generation numbers are assigned by source order and always
   * begin at 1.
   */
  function threadGenerationSections(events) {
    var list = Array.isArray(events) ? events : [];
    var sections = [];
    var leading = [];
    var leadingTurnId = null;
    var current = null;
    var sawPrompt = false;

    function rawTurnId(event) {
      return event && typeof event.turn_id === 'number' && isFinite(event.turn_id)
        ? event.turn_id
        : null;
    }

    function pushSection(sectionEvents, turnId, hasPrompt) {
      current = {
        generation: sections.length + 1,
        events: sectionEvents,
        rawTurnId: turnId,
        hasPrompt: !!hasPrompt
      };
      sections.push(current);
    }

    function hasSubstantiveEvent(sectionEvents) {
      for (var index = 0; index < sectionEvents.length; index++) {
        if (sectionEvents[index] && sectionEvents[index].kind !== 'meta') return true;
      }
      return false;
    }

    for (var i = 0; i < list.length; i++) {
      var event = list[i];
      if (!event) continue;
      var turnId = rawTurnId(event);

      if (!sawPrompt) {
        if (event.kind !== 'prompt') {
          if (
            leading.length &&
            hasSubstantiveEvent(leading) &&
            turnId !== null &&
            leadingTurnId !== null &&
            turnId !== leadingTurnId
          ) {
            pushSection(leading, leadingTurnId, false);
            leading = [];
          }
          leading.push(event);
          if (leadingTurnId === null || hasSubstantiveEvent(leading)) leadingTurnId = turnId;
          continue;
        }
        sawPrompt = true;
        if (
          leading.length &&
          hasSubstantiveEvent(leading) &&
          turnId !== null &&
          leadingTurnId !== null &&
          turnId !== leadingTurnId
        ) {
          pushSection(leading, leadingTurnId, false);
          pushSection([event], turnId, true);
        } else {
          pushSection(leading.concat([event]), turnId, true);
        }
        leading = [];
        leadingTurnId = null;
        continue;
      }

      if (event.kind === 'prompt') {
        // A raw turn can begin with metadata before its prompt. Attach that prompt to the
        // already-open semantic section instead of creating an empty "metadata generation".
        if (
          current &&
          !current.hasPrompt &&
          (turnId === null || current.rawTurnId === null || turnId === current.rawTurnId)
        ) {
          current.events.push(event);
          current.hasPrompt = true;
          if (current.rawTurnId === null) current.rawTurnId = turnId;
        } else {
          pushSection([event], turnId, true);
        }
        continue;
      }

      if (
        current &&
        turnId !== null &&
        current.rawTurnId !== null &&
        turnId !== current.rawTurnId
      ) {
        pushSection([event], turnId, false);
      } else if (current) {
        current.events.push(event);
        if (current.rawTurnId === null) current.rawTurnId = turnId;
      }
    }

    // A partial initial watch can legitimately have only pre-prompt events. Preserve raw turn
    // boundaries when available, but still expose one-based semantic generations.
    if (!sawPrompt && leading.length) {
      pushSection(leading, leadingTurnId, false);
    }

    return sections;
  }

  /**
   * The served prompt preview as the CURRENT turn's prompt row, for a turn whose own feed carries no
   * prompt event (Codex Desktop Cloud, ChatGPT Chat and Work cloud feed none). Only a binding that binds
   * its preview to its current native turn qualifies (native_prompt_turn_id === native_turn_id; the
   * binding clears both when a newer turn starts without a prompt, so a wake or an async answer shows
   * none): lib/codex_desktop_cloud_watch.js, lib/chatgpt_server_conversation_watch.js. The row is the
   * Work-local PROMPT row without a clock (the preview carries no time) and the text is the served value
   * exactly, including its own trailing ellipsis.
   */
  function turnPromptPreviewRow(binding, lifecycle, events) {
    var text = lifecycle && typeof lifecycle.prompt_preview === 'string' ? lifecycle.prompt_preview : '';
    var turnId = binding && typeof binding.native_turn_id === 'string' ? binding.native_turn_id : '';
    if (!text.trim() || !turnId || binding.native_prompt_turn_id !== turnId) return null;
    var list = Array.isArray(events) ? events : [];
    for (var i = 0; i < list.length; i++) {
      if (list[i] && list[i].kind === 'prompt' && !list[i].agent_id) return null;
    }
    return { kind: 'prompt', label: 'PROMPT', text: text };
  }

  /**
   * The generation of a thread that is the row's current turn: the newest one carrying that raw turn
   * id; with no turn ids in the thread at all, the newest one. -1 when the current turn retains no
   * generation of its own (a turn that has served nothing yet), so no older generation can borrow
   * the current turn's live or cancelled state.
   */
  function currentGenerationIndex(generations, turnId) {
    if (typeof turnId !== 'number' || !isFinite(turnId)) return generations.length - 1;
    var anyTurnIds = false;
    for (var i = generations.length - 1; i >= 0; i--) {
      if (retainedCicSection(generations[i])) { anyTurnIds = true; continue; }
      if (generations[i].rawTurnId === turnId) return i;
      if (generations[i].rawTurnId !== null) anyTurnIds = true;
    }
    return anyTurnIds ? -1 : generations.length - 1;
  }

  function retainedCicSection(generation) {
    return generation.events.length > 0 && generation.events.every(function (event) {
      return event.cic_native_history === true && event.cic_native_phase === 'retained_history' && event.history_only === true;
    });
  }

  /**
   * `context` (optional): the row's own state for its current turn, {live, blocked, cancelled,
   * turnId} (see buildHistoryModel). Only the current turn's generation takes it; every earlier
   * generation is finished. Omitted: the legacy view of every generation.
   */
  function generationCancelled(events) {
    for (var e = 0; e < (events || []).length; e++) {
      var ev = events[e];
      if (ev && ev.kind === 'prompt' && !ev.agent_id && ev.turn_outcome === 'cancelled') return true;
    }
    return false;
  }

  /** The newest primary prompt row of `events` (the current turn's, for a row's served events), or null. */
  function currentTurnPromptRow(events) {
    for (var e = (events || []).length - 1; e >= 0; e--) {
      var ev = events[e];
      if (ev && ev.kind === 'prompt' && !ev.agent_id) return ev;
    }
    return null;
  }

  // Who stopped the turn, by the source that served the stated reason (lib/grok_unified_live_adapter.js CANCEL_SOURCE).
  var STOP_REASON_SERVICE = { 'grok-unified-turn-cancelled': 'Grok' };

  /**
   * Plain words for why the agent's own service ended a turn: the fixed code its prompt row serves
   * (turn_outcome_reason, lib/live_feed_turn_outcome.js TURN_STOP_REASONS) beside a cancelled outcome. Past tense: the
   * words stay on that turn after later ones. Null for a row without one (a user's cancel) or with a code this board
   * does not know: those read Cancelled, as before.
   */
  function turnStopReasonText(prompt) {
    if (!prompt || prompt.turn_outcome !== 'cancelled') return null;
    var who = Object.prototype.hasOwnProperty.call(STOP_REASON_SERVICE, prompt.turn_outcome_source)
      ? STOP_REASON_SERVICE[prompt.turn_outcome_source] : 'The agent\u2019s service';
    if (prompt.turn_outcome_reason === 'high_demand') return who + ' was too busy (high demand)';
    return null;
  }

  /** The stop reason words of a generation's own cancelled prompt row, or null. */
  function generationStopReasonText(events) {
    for (var e = 0; e < (events || []).length; e++) {
      var ev = events[e];
      if (ev && ev.kind === 'prompt' && !ev.agent_id && ev.turn_outcome === 'cancelled') return turnStopReasonText(ev);
    }
    return null;
  }

  function buildThreadHistoryModel(events, taskGateKind, derive, currentPrompt, context) {
    var generations = threadGenerationSections(events);
    var sections = [];
    var footModel = null;
    var footText = null;
    var current = context ? currentGenerationIndex(generations, context.turnId) : -1;
    var finished = { live: false, blocked: false, cancelled: false, desktopCowork: context?.desktopCowork };
    // The current turn's prompt preview joins that turn's generation (or a generation of its own when
    // the thread retains nothing of the turn yet); never one that already has a prompt.
    var promptTurn = currentPrompt && typeof currentPrompt.turnId === 'number' && isFinite(currentPrompt.turnId)
      ? currentPrompt.turnId : null;
    var placePrompt = promptTurn !== null;
    for (var g = 0; g < generations.length && placePrompt; g++) {
      if (generations[g].rawTurnId === promptTurn && generations[g].hasPrompt) placePrompt = false;
    }
    for (var i = 0; i < generations.length; i++) {
      var generation = generations[i];
      // A turn the server retains as cancelled (its own prompt row's native outcome, lib/live_feed_turn_outcome.js)
      // ends on the CANCELLED marker too, after a later turn began or a restart; a live current turn never does.
      var generationContext = context ? (i === current ? context : finished) : undefined;
      if (generationContext && !generationContext.live && !generationContext.cancelled && generationCancelled(generation.events)) {
        generationContext = { ...generationContext, live: false, blocked: false, cancelled: true,
          stopReasonText: generationStopReasonText(generation.events) };
      }
      var section = buildHistoryModel(derive.groupFeedEvents(generation.events), taskGateKind, generationContext);
      var sectionRows = section.rows;
      applyCicPromptDisclosure(sectionRows, generation.events, retainedCicSection(generation), context?.cicPromptLease);
      if (placePrompt && generation.rawTurnId === promptTurn) {
        sectionRows = [currentPrompt.row].concat(sectionRows);
        placePrompt = false;
      }
      if (sectionRows.length) {
        sections.push({ generation: generation.generation, rows: sectionRows });
      }
      if (section.footModel) footModel = section.footModel;
      // The foot counts the newest generation's own tools (the served count's scope); an older
      // generation's count never stands in for a newer one that used none.
      footText = section.footText;
    }
    if (placePrompt) sections.push({ generation: generations.length + 1, rows: [currentPrompt.row] });
    var rows = [];
    for (var s = 0; s < sections.length; s++) {
      if (sections.length > 1) {
        rows.push({ kind: 'turn', label: 'Generation ' + sections[s].generation });
      }
      rows = rows.concat(sections[s].rows);
    }
    return { rows: rows, footModel: footModel, footText: footText };
  }

  /**
   * One grouped call inside a chip (the chip's disclosure list): the same name/detail/duration/failure
   * a single tool row shows. A Cursor native result keeps its own row after the chip.
   */
  function chipItemModel(item) {
    var model = { name: item.name || '', detail: item.detail || '',
      durationText: typeof item.duration_ms === 'number' ? formatCountUp(item.duration_ms) : null };
    if (item.ok === false || (item.native_result && item.native_result.ok === false)) model.failed = true;
    return model;
  }

  function permissionDecisionAllowedOnce(value) {
    return value && typeof value==='object' && !Array.isArray(value)
      && Object.keys(value).sort().join(',')==='decision,grantScope,reasonCode,source'
      && value.decision==='accept' && value.source==='user_temporary'
      && value.grantScope==='once' && value.reasonCode==='subcommandResults';
  }

  function nativePermissionHistoryModel(value,binding,events) {
    if(!value||Object.keys(value).sort().join(',')!=='decision,native_prompt_id,native_version,tool_name,tool_use_id'
      ||binding.provider!=='claude'||binding.surface!=='cli'||binding.stream_optin===false
      ||value.tool_name!=='Bash'
      ||!/^[A-Za-z0-9_.:-]{1,200}$/.test(value.tool_use_id||'')||!permissionDecisionAllowedOnce(value.decision))return null;
    var human=(events||[]).filter(function(e){return e.kind==='prompt'&&!e.agent_id&&e.prompt_origin==='human';}).pop();
    return human&&human.native_prompt_id===value.native_prompt_id?{label:'Permission history · Bash · Allowed once'}:null;
  }

  function permissionSuggestionModels(value) {
    if (!Array.isArray(value) || value.length > 8) return [];
    var actions = { allow: 'Allow', ask: 'Ask', deny: 'Deny' };
    var destinations = { localSettings: 'Local settings', projectSettings: 'Project settings', userSettings: 'User settings', session: 'This session' };
    var models = [], count = 0, chars = 0;
    for (var i = 0; i < value.length; i++) {
      var proposal = value[i];
      if (!proposal || proposal.type !== 'addRules' || !Object.prototype.hasOwnProperty.call(actions, proposal.behavior)
        || !Object.prototype.hasOwnProperty.call(destinations, proposal.destination)
        || !Array.isArray(proposal.rules) || !proposal.rules.length) return [];
      var rules = [];
      for (var j = 0; j < proposal.rules.length; j++) {
        var r = proposal.rules[j];
        if (!r || typeof r.toolName !== 'string' || !r.toolName.trim() || r.toolName.length > 120
          || Object.prototype.hasOwnProperty.call(r, 'ruleContent') && (typeof r.ruleContent !== 'string' || r.ruleContent.length > 2048)) return [];
        chars += r.toolName.length + (r.ruleContent || '').length;
        if (++count > 32 || chars > 8000) return [];
        rules.push(r.toolName + (r.ruleContent ? '(' + r.ruleContent + ')' : ''));
      }
      models.push({ label: 'Suggested rules · ' + actions[proposal.behavior] + ' · ' + destinations[proposal.destination], rules: rules });
    }
    return models;
  }

  /**
   * The gated request a permission-style gate served (no question payload): its command and the
   * agent's justification, kept on the history row whether or not the gate was answered.
   */
  function gateRequestFields(row, open) {
    if (!open || (Array.isArray(open.questions) && open.questions.length)) return row;
    if (typeof open.command === 'string' && open.command.trim()) row.command = open.command;
    if (typeof open.justification === 'string' && open.justification.trim()) row.justification = open.justification;
    var suggestions = permissionSuggestionModels(open.permission_suggestions);
    if (suggestions.length) row.permissionSuggestions = suggestions;
    return row;
  }

  /**
   * A history prompt row's label, by the prompt's served origin (carried by public/live_feed_derive.js
   * groupFeedEvents for LABELLED_PROMPT_ORIGINS only). Every other origin, and none, reads PROMPT.
   *   autonomous_child_handback: a Claude peer agent's handback.
   *   native_system: a prompt the native app sent, not the user: a Codex Desktop heartbeat wake (natively
   *     "Sent by scheduled task"; lib/live_turn_normalizer.js, lib/live_feed_provider_backfill.js), a Claude
   *     system or scheduled prompt (lib/done_detection.js classifyClaudePromptOrigin) and a Grok completion or
   *     monitor wake (lib/grok_session_tracker.js).
   *   codex_subagent_notification: a Codex sub-agent's <subagent_notification> message in its parent's rollout,
   *     served as the parent's prompt row by the rollout reader (lib/live_feed_provider_backfill.js).
   */
  var PROMPT_ORIGIN_LABELS = { autonomous_child_handback: 'Agent handback', native_system: 'System prompt',
    codex_subagent_notification: 'Subagent notification' };
  function promptRowLabel(origin) {
    return typeof origin === 'string' && Object.prototype.hasOwnProperty.call(PROMPT_ORIGIN_LABELS, origin)
      ? PROMPT_ORIGIN_LABELS[origin] : 'PROMPT';
  }

  function cicPromptLeaseForTask(watch, entry, nowMs) {
    var lease=entry?.cic_prompt_lease;
    if(watch?.kind!=='browser_chat'||watch.provider!=='claude'||watch.surface!=='cic'||watch.stream_optin!==true
      ||watch.native_source_state==='unavailable'||watch.conversation_id!==entry?.session_key||watch.linked_at!==entry?.watch_linked_at
      ||!lease||!Number.isSafeInteger(lease.expires_at_ms)||!Number.isFinite(entry.server_now)
      ||!Number.isFinite(entry.cic_prompt_request_started_at)
      ||entry.cic_prompt_request_started_at>entry.received_at||nowMs<entry.received_at)return null;
    // Convert the server's remaining interval from request start. Time in
    // transit may shorten this client lease, but must never renew it.
    var expires=entry.cic_prompt_request_started_at+lease.expires_at_ms-entry.server_now;
    return expires>nowMs?{binding:lease.binding,query_id:lease.query_id,expires:expires}:null;
  }

  // The carrier is emitted only by the consented native CIC root projection.
  // It supplies text, never lifecycle or a synthetic turn boundary.
  function applyCicPromptDisclosure(rows, events, retained, lease) {
    var roots=(events||[]).filter(function(e){return e&&e.kind==='prompt'&&!e.agent_id;});
    if(roots.length!==1||roots[0].prompt_origin!=='human'||roots[0].cic_native_history!==true)return;
    var p=roots[0], current=p.cic_native_phase==='current_query';
    if(retained?p.cic_native_phase!=='retained_history':!current||p.history_only===true)return;
    rows.forEach(function(row){
      if(row.kind!=='prompt'||row.text!==p.text)return;
      row.previewOnly=true;
      if(retained)row.label='PROMPT · retained history · preview only';
      else if(row.label.indexOf('preview only')<0)row.label+=' · preview only';
      if(!lease||!lease.binding||p.browser_stream_binding!==lease.binding||p.cic_native_query_id!==lease.query_id
        ||p.cic_native_full_prompt_contract!=='cic-native-root-prompt-v1'||p.cowork_lifecycle_available!==false
        ||p.browser_stream_revoked===true||p.browser_stream_content!==true
        ||retained&&(p.lifecycle_available!==false||p.history_only!==true)
        ||p.cic_native_query_id!==p.cic_native_event_id||p.cowork_query!==p.cic_native_query_id||p.cowork_event_id!==p.cic_native_event_id
        ||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(p.cic_native_event_id||'')
        ||typeof p.full_prompt!=='string'||!p.full_prompt.trim()||p.full_prompt.length>4000||!Number.isSafeInteger(p.full_prompt_length)
        ||p.full_prompt_length<=0||p.full_prompt_length>524288||typeof p.full_prompt_truncated!=='boolean'
        ||p.full_prompt_truncated!==(p.full_prompt_length>4000)||p.full_prompt.length!==Math.min(4000,p.full_prompt_length)
        ||p.text!==p.full_prompt.trim().slice(0,200).replace(/[\r\n\t]+/g,' '))return;
      row.expandedText=p.full_prompt;row.previewOnly=false;row.contentTruncated=p.full_prompt_truncated;
      row.cicPromptExpires=lease.expires;
      row.cicPromptSource=lease.binding;
      row.label=retained?'PROMPT · retained history':row.label.replace(' · preview only','');
      if(p.full_prompt_truncated)row.label+=' · captured portion';
    });
  }

  /**
   * L2 history rows from the grouped feed → declarative rows the DOM builder materializes.
   *
   * `context` (optional) is the state of the generation these rows belong to: {live, blocked,
   * cancelled, unknown}. live = the row's current turn while the agent is working or needs input; blocked =
   * it needs input now; cancelled = the row's current turn was served cancelled. A finished
   * generation has no running tool group and no gate still waiting: an unanswered permission or
   * question there reads "no answer recorded" (nothing served its resolution). In a live, blocked
   * generation only the newest unanswered gate waits. A Codex async question card stays waiting
   * until its own answer or closure, unless current activity is unknown. Unknown preserves the
   * unanswered request without asserting that it stopped the agent or is still waiting.
   * Omitted: the legacy view (every unanswered gate waiting).
   */
  function buildHistoryModel(grouped, taskGateKind, context) {
    var out = [];
    var rows = (grouped && grouped.rows) || [];
    var live = !context || context.live === true;
    var waitingGate = -1;
    if (context && context.live === true && context.blocked === true) {
      for (var w = rows.length - 1; w >= 0; w--) {
        if (rows[w].type === 'gate_open' && !(rows[w].open && rows[w].open.async_question)) { waitingGate = w; break; }
      }
    }
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      switch (row.type) {
        case 'prompt': {
          var promptRow = { kind: 'prompt', label: promptRowLabel(row.prompt_origin) + ' · ' + formatClock(row.t), text: row.text };
          if (context?.desktopCowork) {
            var desktopPrompt = context.desktopPrompt;
            if (desktopPrompt && desktopPrompt.event === row.desktopCoworkEvent) {
              promptRow.expandedText = desktopPrompt.text;
              promptRow.desktopPromptQuery = desktopPrompt.event.cowork_query;
            }
            else promptRow.previewOnly = true;
          }
          out.push(promptRow);
          break;
        }
        case 'tool': {
          var item = row.item || {};
          out.push({
            kind: 'tool',
            name: item.name || '',
            detail: (item.detail || '') + (item.native_result ? '\nResult' + (item.native_result.source==='agy-native-own-child-task-result-v1'?' (exit '+item.native_result.exit_code+')':'') + ': ' + item.native_result.detail : ''),
            failed: item.ok === false || item.native_result?.ok === false,
            durationText: typeof item.duration_ms === 'number' ? formatCountUp(item.duration_ms) : null
          });
          break;
        }
        case 'tool_group': {
          var chip = {
            kind: 'chip',
            label: row.count + ' tool calls' + (typeof row.total_ms === 'number' ? ' · ' + Math.max(0, Math.round(row.total_ms / 1000)) + 's' : '') + (row.running && live ? ' …' : '')
          };
          // The grouped calls themselves, behind the chip's own disclosure (collapsed by default).
          var chipItems = (row.items || []).map(chipItemModel);
          if (chipItems.length) chip.items = chipItems;
          out.push(chip);
          for (var resultIndex = 0; resultIndex < (row.items || []).length; resultIndex++) {
            var resultItem = row.items[resultIndex];
            if (resultItem.native_result) out.push({ kind: 'tool', name: resultItem.name || '',
              detail: 'Result' + (resultItem.native_result.source==='agy-native-own-child-task-result-v1'?' (exit '+resultItem.native_result.exit_code+')':'') + ': ' + resultItem.native_result.detail,
              failed: resultItem.native_result.ok === false, durationText: null });
          }
          break;
        }
        case 'gate': {
          var openEv = row.open || {};
          out.push(gateRequestFields({
            kind: 'gate-answered',
            label: (isSessionAttentionGate(openEv) ? 'SESSION ATTENTION' : (openEv.async_question ? 'ANSWERED — ' : 'STOPPED — ') + stoppedLabel(row.gate_kind || taskGateKind, gateQuestionCount(openEv))) +
              (typeof row.waited_ms === 'number' ? ' · waited ' + formatCountUp(row.waited_ms) : ''),
            pairs: answerPairs(openEv, row.answered)
          }, openEv));
          break;
        }
        case 'gate_open': {
          var oe = row.open || {};
          if (oe.question_source === 'chatgpt-browser-native-fixed-choice' && oe.history_only === true && oe.questions?.length === 1) {
            out.push({ kind: 'retained-question', label: 'ChatGPT question', question: oe.questions[0] });
            break;
          }
          var unknown = context && context.unknown === true;
          var waiting = !unknown && (!context || !!oe.async_question || i === waitingGate
            || !!oe.claude_question_tool_use_id && context.live === true && context.blocked === true);
          var hasQuestions = Array.isArray(oe.questions) && oe.questions.length && oe.questions[0].question;
          out.push(gateRequestFields({
            kind: 'gate-open',
            label: (isSessionAttentionGate(oe) ? 'SESSION ATTENTION' : (unknown || oe.async_question ? '' : 'STOPPED — ') + stoppedLabel(oe.gate_kind || taskGateKind, gateQuestionCount(oe))) +
              (waiting ? ' · waiting' : ' · no answer recorded'),
            // Legacy view: the one-line preview (first question, else the command). With context the
            // command has its own line (gateRequestFields), so the text carries the question only.
            text: (context ? (hasQuestions ? oe.questions[0].question : '') : gateFirstLine(oe)) || null
          }, context ? oe : null));
          break;
        }
        case 'gate_closed':
          out.push({
            kind: 'gate-open', label: 'QUESTION — closed unanswered',
            text: [gateFirstLine(row.open), row.closed && row.closed.text].filter(Boolean).join('\n')
          });
          break;
        case 'gate_answered':
          out.push({ kind: 'resumed', text: 'answered — resumed' });
          break;
        case 'retained_question':
          out.push({ kind: 'retained-question', label: 'Gemini quiz', question: row.question });
          break;
        case 'note':
          out.push({ kind: 'note', text: row.text, timeText: formatClock(row.t) });
          break;
        case 'todo':
          out.push({
            kind: 'todo',
            text: 'todo · ' + (row.active ? row.active + ' ' : '') + '(' + (row.done || 0) + '/' + (row.total || 0) + ')'
          });
          break;
        case 'stop':
          out.push({ kind: 'stop', label: 'DONE', text: row.text || null });
          break;
        default:
          break;
      }
    }
    // The row's current turn was served cancelled: the generation ends on that marker, as a finished
    // one ends on its DONE row. A turn cancelled before a later one began retains no such fact. A turn the
    // agent's own service stopped for a stated reason says so on the marker.
    if (context && context.cancelled === true) {
      out.push({ kind: 'cancelled', label: context.stopReasonText ? 'STOPPED \u2014 ' + context.stopReasonText : 'CANCELLED' });
    }
    var footParts = [];
    var counts = (grouped && grouped.counts) || {};
    // The served lifecycle.tool_count definition over the same rows (live_feed_derive tool_calls),
    // so the foot and the card's own count agree; display items (an unpaired end) are not tools.
    var toolCount = typeof counts.tool_calls === 'number' ? counts.tool_calls : counts.tools;
    if (typeof toolCount === 'number' && toolCount > 0) footParts.push(formatToolCount(toolCount));
    return {
      rows: out,
      footModel: (grouped && grouped.meta && grouped.meta.model) || null,
      footText: footParts.length ? footParts.join(' · ') : null
    };
  }

  /**
   * Answered-gate header→answer pairs (5c). Answers shapes (normalizer): map {questionKey:
   * string|string[]}, {answer: str}, or a plain list. A skipped multi-select comes back empty →
   * shown as '—'. No answers payload at all (agy today) → null → the row renders
   * "answered — resumed" only.
   */
  function answerPairs(open, answered) {
    var answers = answered && answered.answers;
    if (answers == null) return null;
    var pairs = [];
    function valueText(v) {
      if (Array.isArray(v)) return v.length ? v.join(', ') : '—';
      var s = String(v == null ? '' : v);
      return s === '' ? '—' : s;
    }
    if (Array.isArray(answers)) {
      var qs = (open && open.questions) || [];
      for (var i = 0; i < answers.length; i++) {
        var qh = qs[i] ? qs[i].header || qs[i].question : '';
        pairs.push({ header: qh || 'A' + (i + 1), answer: valueText(answers[i]) });
      }
      return pairs.length ? pairs : null;
    }
    if (typeof answers === 'object') {
      var keys = Object.keys(answers);
      var openQs = (open && open.questions) || [];
      if (open && open.source_kind === 'claude-desktop-cowork-chrome') {
        // Desktop can serialize its answer map in a different order than the native form.
        var ordered = openQs.map(function (q) { return q && q.question; }).filter(function (key) {
          return typeof key === 'string' && Object.hasOwn(answers, key);
        });
        keys = Array.from(new Set(ordered.concat(keys)));
      }
      for (var k = 0; k < keys.length; k++) {
        // Keys are question text for Claude-style answers, but an opaque question id for Codex
        // async answers; an id names its open question, never a label of its own.
        var byId = null;
        for (var j = 0; j < openQs.length; j++) if (openQs[j] && openQs[j].id != null && String(openQs[j].id) === keys[k]) { byId = openQs[j]; break; }
        pairs.push({ header: byId ? byId.header || byId.question || keys[k] : keys[k], answer: valueText(answers[keys[k]]) });
      }
      return pairs.length ? pairs : null;
    }
    return [{ header: 'answer', answer: valueText(answers) }];
  }

  /* ------------------------------------------------------------------ DOM builders */

  function el(doc, tag, className, text) {
    var node = doc.createElement(tag);
    if (className) node.className = className;
    if (text != null && text !== '') node.textContent = text;
    return node;
  }

  /* ---- safe Markdown for every assistant message ---- */

  function appendText(doc, parent, text) {
    if (text == null || text === '') return;
    if (doc.createTextNode) parent.appendChild(doc.createTextNode(String(text)));
    else parent.appendChild(el(doc, 'span', '', String(text)));
  }

  function markdownSafeUrl(value) {
    var url = String(value || '').trim();
    if (/^(https?:|mailto:)/i.test(url)) return url;
    if (/^(\/|#|\.\.?\/)/.test(url)) return url;
    return null;
  }

  // CommonMark's flanking rule for `_` (spec 0.31 §6.2): a run of underscores opens emphasis only when
  // it is left-flanking and not right-flanking (or preceded by punctuation), and closes it only when it
  // is right-flanking and not left-flanking (or followed by punctuation). A line edge counts as
  // whitespace; punctuation is any Unicode P or S character (which covers ASCII punctuation). An
  // underscore inside a word — RELEASE_ARM64_T6031, <automation_id> — is therefore literal text.
  var MD_PUNCTUATION = /^[\p{P}\p{S}]$/u;
  var MD_WHITESPACE = /^\s$/;

  function mdCharBefore(text, index) {
    if (index <= 0) return '';
    var code = text.charCodeAt(index - 1);
    if (code >= 0xdc00 && code <= 0xdfff && index >= 2) {
      var high = text.charCodeAt(index - 2);
      if (high >= 0xd800 && high <= 0xdbff) return text.slice(index - 2, index);
    }
    return text.charAt(index - 1);
  }

  function mdCharAfter(text, index) {
    return index >= text.length ? '' : String.fromCodePoint(text.codePointAt(index));
  }

  function underscoreRun(text, index) {
    var start = index;
    var end = index;
    while (start > 0 && text.charAt(start - 1) === '_') start -= 1;
    while (end < text.length && text.charAt(end) === '_') end += 1;
    var before = mdCharBefore(text, start);
    var after = mdCharAfter(text, end);
    var spaceBefore = before === '' || MD_WHITESPACE.test(before);
    var spaceAfter = after === '' || MD_WHITESPACE.test(after);
    var punctBefore = !spaceBefore && MD_PUNCTUATION.test(before);
    var punctAfter = !spaceAfter && MD_PUNCTUATION.test(after);
    var left = !spaceAfter && (!punctAfter || spaceBefore || punctBefore);
    var right = !spaceBefore && (!punctBefore || spaceAfter || punctAfter);
    return {
      start: start,
      end: end,
      canOpen: left && (!right || punctBefore),
      canClose: right && (!left || punctAfter)
    };
  }

  // Agent messages are untrusted input. This renderer creates DOM nodes and assigns all
  // content through textContent; raw HTML is therefore shown as text rather than executed.
  function renderMarkdownInline(doc, parent, value) {
    var text = String(value == null ? '' : value);
    var re = /`([^`\n]+)`|\[([^\]\n]+)\]\(([^)\s]+)\)|\*\*([^*\n]+)\*\*|__([^_\n]+)__|~~([^~\n]+)~~|\*([^*\n]+)\*|_([^_\n]+)_/g;
    var last = 0;
    var match;
    // Per delimiter length: the earliest offset from which a closer search already found nothing, so
    // a line of many unclosed openers stays linear.
    var noCloserFrom = { 1: Infinity, 2: Infinity };
    while ((match = re.exec(text)) !== null) {
      var matchEnd = match.index + match[0].length;
      var underscore = match[5] !== undefined ? 2 : match[8] !== undefined ? 1 : 0;
      var underscoreText = null;
      if (underscore) {
        var opener = underscoreRun(text, match.index);
        if (!opener.canOpen) {
          // Literal underscores stay in the pending text; scanning resumes after the whole run.
          re.lastIndex = opener.end;
          continue;
        }
        var closer = underscoreRun(text, matchEnd - underscore);
        var searchFrom = closer.end;
        var searchStart = searchFrom;
        while (closer && (!closer.canClose || closer.end - closer.start < underscore)) {
          var nextRun = searchFrom >= noCloserFrom[underscore] ? -1 : text.indexOf('_', searchFrom);
          if (nextRun === -1) {
            noCloserFrom[underscore] = Math.min(noCloserFrom[underscore], searchStart);
            closer = null;
          } else {
            closer = underscoreRun(text, nextRun);
            searchFrom = closer.end;
          }
        }
        if (!closer) {
          // No closing run: this underscore is literal; a `__` opener retries as `_` from its second one.
          re.lastIndex = match.index + 1;
          continue;
        }
        underscoreText = text.slice(match.index + underscore, closer.start);
        matchEnd = closer.start + underscore;
        re.lastIndex = matchEnd;
      }
      if (match.index > last) appendText(doc, parent, text.slice(last, match.index));
      if (match[1] !== undefined) {
        parent.appendChild(el(doc, 'code', 'lf-md-code', match[1]));
      } else if (match[2] !== undefined && match[3] !== undefined) {
        var href = markdownSafeUrl(match[3]);
        if (href) {
          var link = el(doc, 'a', 'lf-md-link');
          link.setAttribute('href', href);
          link.setAttribute('target', '_blank');
          link.setAttribute('rel', 'noopener noreferrer');
          renderMarkdownInline(doc, link, match[2]);
          parent.appendChild(link);
        } else {
          appendText(doc, parent, match[0]);
        }
      } else if (match[4] !== undefined || match[5] !== undefined) {
        var strong = el(doc, 'strong', 'lf-md-strong');
        renderMarkdownInline(doc, strong, match[4] !== undefined ? match[4] : underscoreText);
        parent.appendChild(strong);
      } else if (match[6] !== undefined) {
        var del = el(doc, 'del', 'lf-md-del');
        renderMarkdownInline(doc, del, match[6]);
        parent.appendChild(del);
      } else {
        var em = el(doc, 'em', 'lf-md-em');
        renderMarkdownInline(doc, em, match[7] !== undefined ? match[7] : underscoreText);
        parent.appendChild(em);
      }
      last = matchEnd;
    }
    if (last < text.length) appendText(doc, parent, text.slice(last));
  }

  function tableCells(line) {
    var text = String(line || '').trim();
    if (text.charAt(0) === '|') text = text.slice(1);
    if (text.charAt(text.length - 1) === '|') text = text.slice(0, -1);
    var cells = [];
    var current = '';
    var escaped = false;
    var inCode = false;
    for (var i = 0; i < text.length; i++) {
      var ch = text.charAt(i);
      if (escaped) {
        current += ch;
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '`') {
        inCode = !inCode;
        current += ch;
      } else if (ch === '|' && !inCode) {
        cells.push(current.trim());
        current = '';
      } else {
        current += ch;
      }
    }
    if (escaped) current += '\\';
    cells.push(current.trim());
    return cells;
  }

  function tableAlignments(line, expectedCells) {
    if (String(line || '').indexOf('|') === -1) return null;
    var cells = tableCells(line);
    if (cells.length !== expectedCells) return null;
    var alignments = [];
    for (var i = 0; i < cells.length; i++) {
      var marker = cells[i];
      if (!/^:?-{3,}:?$/.test(marker)) return null;
      alignments.push(marker.charAt(0) === ':' && marker.charAt(marker.length - 1) === ':'
        ? 'center'
        : marker.charAt(marker.length - 1) === ':' ? 'right' : 'left');
    }
    return alignments;
  }

  function isMarkdownTable(lines, index) {
    if (index + 1 >= lines.length || String(lines[index]).indexOf('|') === -1) return false;
    var headers = tableCells(lines[index]);
    return headers.length > 1 && !!tableAlignments(lines[index + 1], headers.length);
  }

  function appendTableCell(doc, row, tag, text, alignment) {
    var cell = el(doc, tag, 'lf-md-cell lf-md-align-' + alignment);
    renderMarkdownInline(doc, cell, text);
    row.appendChild(cell);
  }

  function renderMarkdownTable(doc, container, lines, index) {
    var headers = tableCells(lines[index]);
    var alignments = tableAlignments(lines[index + 1], headers.length);
    var wrap = el(doc, 'div', 'lf-md-table-wrap');
    var table = el(doc, 'table', 'lf-md-table');
    var thead = el(doc, 'thead', 'lf-md-thead');
    var headRow = el(doc, 'tr', 'lf-md-tr');
    for (var h = 0; h < headers.length; h++) appendTableCell(doc, headRow, 'th', headers[h], alignments[h]);
    thead.appendChild(headRow);
    table.appendChild(thead);
    var tbody = el(doc, 'tbody', 'lf-md-tbody');
    var i = index + 2;
    while (i < lines.length && lines[i].trim() && lines[i].indexOf('|') !== -1) {
      var cells = tableCells(lines[i]);
      var row = el(doc, 'tr', 'lf-md-tr');
      for (var c = 0; c < headers.length; c++) appendTableCell(doc, row, 'td', cells[c] || '', alignments[c]);
      tbody.appendChild(row);
      i += 1;
    }
    table.appendChild(tbody);
    wrap.appendChild(table);
    container.appendChild(wrap);
    return i;
  }

  function isMarkdownBlockStart(lines, index) {
    var line = lines[index] || '';
    if (!line.trim()) return true;
    if (/^\s{0,3}(```|~~~)/.test(line)) return true;
    if (/^\s{0,3}#{1,6}\s+/.test(line)) return true;
    if (/^\s{0,3}([-+*]|\d+[.)])\s+/.test(line)) return true;
    if (/^\s{0,3}>\s?/.test(line)) return true;
    if (/^\s{0,3}((\*\s*){3,}|(-\s*){3,}|(_\s*){3,})$/.test(line)) return true;
    return isMarkdownTable(lines, index);
  }

  function renderMarkdownParagraph(doc, container, lines) {
    var paragraph = el(doc, 'p', 'lf-md-p');
    for (var i = 0; i < lines.length; i++) {
      var hardBreak = / {2,}$/.test(lines[i]);
      renderMarkdownInline(doc, paragraph, lines[i].replace(/\s+$/, ''));
      if (i < lines.length - 1) {
        if (hardBreak) paragraph.appendChild(el(doc, 'br', ''));
        else appendText(doc, paragraph, ' ');
      }
    }
    container.appendChild(paragraph);
  }

  function renderMarkdownInto(doc, container, value) {
    container.textContent = '';
    var source = String(value == null ? '' : value).replace(/\r\n?/g, '\n');
    var lines = source.split('\n');
    var i = 0;
    while (i < lines.length) {
      var line = lines[i];
      if (!line.trim()) {
        i += 1;
        continue;
      }

      var fence = /^\s{0,3}(```|~~~)\s*([^\s]*)/.exec(line);
      if (fence) {
        var fenceMark = fence[1];
        var language = String(fence[2] || '').replace(/[^a-z0-9_-]/gi, '');
        var body = [];
        i += 1;
        while (i < lines.length && !new RegExp('^\\s{0,3}' + fenceMark + '\\s*$').test(lines[i])) {
          body.push(lines[i]);
          i += 1;
        }
        if (i < lines.length) i += 1;
        var pre = el(doc, 'pre', 'lf-md-pre');
        var code = el(doc, 'code', 'lf-md-pre-code', body.join('\n'));
        if (language) code.setAttribute('data-language', language);
        pre.appendChild(code);
        container.appendChild(pre);
        continue;
      }

      var heading = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
      if (heading) {
        var level = heading[1].length;
        var headingEl = el(doc, 'h' + level, 'lf-md-heading lf-md-h' + level);
        renderMarkdownInline(doc, headingEl, heading[2]);
        container.appendChild(headingEl);
        i += 1;
        continue;
      }

      if (isMarkdownTable(lines, i)) {
        i = renderMarkdownTable(doc, container, lines, i);
        continue;
      }

      var bullet = /^\s{0,3}[-+*]\s+(.*)$/.exec(line);
      var numbered = /^\s{0,3}\d+[.)]\s+(.*)$/.exec(line);
      if (bullet || numbered) {
        var ordered = !!numbered;
        var list = el(doc, ordered ? 'ol' : 'ul', ordered ? 'lf-md-list lf-md-ol' : 'lf-md-list lf-md-ul');
        while (i < lines.length) {
          var itemMatch = ordered
            ? /^\s{0,3}\d+[.)]\s+(.*)$/.exec(lines[i])
            : /^\s{0,3}[-+*]\s+(.*)$/.exec(lines[i]);
          if (!itemMatch) break;
          var item = el(doc, 'li', 'lf-md-li');
          var check = /^\[([ xX])\]\s+(.*)$/.exec(itemMatch[1]);
          if (check) {
            item.appendChild(el(doc, 'span', 'lf-md-check', check[1].toLowerCase() === 'x' ? '☑' : '☐'));
            renderMarkdownInline(doc, item, check[2]);
          } else {
            renderMarkdownInline(doc, item, itemMatch[1]);
          }
          list.appendChild(item);
          i += 1;
        }
        container.appendChild(list);
        continue;
      }

      if (/^\s{0,3}>\s?/.test(line)) {
        var quote = el(doc, 'blockquote', 'lf-md-quote');
        while (i < lines.length) {
          var quoteLine = /^\s{0,3}>\s?(.*)$/.exec(lines[i]);
          if (!quoteLine) break;
          if (quote.children.length) quote.appendChild(el(doc, 'br', ''));
          renderMarkdownInline(doc, quote, quoteLine[1]);
          i += 1;
        }
        container.appendChild(quote);
        continue;
      }

      if (/^\s{0,3}((\*\s*){3,}|(-\s*){3,}|(_\s*){3,})$/.test(line)) {
        container.appendChild(el(doc, 'hr', 'lf-md-rule'));
        i += 1;
        continue;
      }

      var paragraphLines = [line];
      i += 1;
      while (i < lines.length && lines[i].trim() && !isMarkdownBlockStart(lines, i)) {
        paragraphLines.push(lines[i]);
        i += 1;
      }
      renderMarkdownParagraph(doc, container, paragraphLines);
    }
    return container;
  }

  /** Pixel-bot at the compact card scale selected by the cell model. */
  function botElScaled(doc, model, scale) {
    var bot = doc.createElement('pixel-bot');
    bot.setAttribute('provider', model.botProvider);
    bot.setAttribute('state', model.botState);
    bot.setAttribute('scale', String(scale));
    if (model.browser) bot.setAttribute('browser', '');
    return bot;
  }

  /** Root class list for the expanded live-feed card (state drives the highlight colour). */
  function cardClassName(model) {
    var cls = 'task-live-card lf-expanded lf-state-' + model.state;
    if (model.state === 'blocked') {
      var gateClass =
        model.gateKind === 'question'
          ? 'question'
          : model.gateKind === 'permission'
            ? 'permission'
            : 'unknown';
      cls += ' lf-coral lf-gate-' + gateClass;
    }
    return cls;
  }

  /**
   * A cheap signature of the card's OVERALL structure (not its history rows). When this is
   * unchanged between polls the card can be left standing and only the history rows reconciled —
   * see rerenderTask's incremental path. A change here (a state/gate transition) forces a full
   * rebuild so the new L1 body renders.
   */
  // Exclude ticking waitText; changed gate payload must rebuild an open card.
  function gateBodySignature(gate) {
    if (!gate) return '';
    return JSON.stringify([gate.kind, gate.head && gate.head.label, gate.head && gate.head.ownerLabel,
      gate.questions || null, gate.command || null, gate.justification || null, gate.permissionSuggestions || null, gate.message || null]);
  }

  function cellStructSig(model) {
    var l1 = model.l1 || {};
    var childHistory = (model.subagents || []).map(function (agent) {
      return agent.id + ':' + (agent.history ? '1' : '0') + ':' + (agent.fullPromptSignature || '');
    }).join(',');
    // Open child summaries are not part of the primary history patch, so their visible fields are
    // structural here. The primary summary is updated in place by updateCardSummaryInPlace; only
    // its metadata presence is structural (the row itself may appear/disappear on a turn flip).
    var childSummary = model.subagentsOpen
      ? (model.subagents || []).map(function (agent) {
          return [
            agent.id,
            agent.parentId || '',
            agent.name || '',
            agent.state || '',
            agent.activityText || '',
            agent.metaText || '',
            gateBodySignature(agent.gate),
            (agent.nativeProgress||[]).join('\n'),
            // Only the clock line's presence is structural; its text ticks in place (tickCells).
            agent.elapsedText != null ? 'clock' : ''
          ].join(':');
        }).join(',')
      : '';
    return [
      model.level,
      model.state,
      model.gateKind || '',
      gateBodySignature(l1),
      model.metaRestText ? 'meta' : '',
      model.metaElapsedText ? 'elapsed' : '',
      model.history ? 'history' : '',
      model.fullHistory ? 'thread' : '',
      model.historyScopeLabel || '',
      model.nativePermissionDecision?model.nativePermissionDecision.label:'',
      model.nativeUsageError || '',
      model.foot && model.foot.showFullHistoryToggle === false ? 'turn-only' : '',
      model.hookPromptDisclosureKey || '',
      model.subagentsOpen ? 'subagents' : '',
      'background:'+(model.background || []).map(function(t){return JSON.stringify(model.cloudBackgroundJobIds?.has(t.id)
        ? [t.id,t.kind,t.confirmed,!!t.command,!!t.output] : [t.id,t.description,t.command,t.kind,t.confirmed,!!t.output]);}).join(',')+':'+!!model.backgroundOpen+':'+(model.backgroundSourceStatus || ''),
      // The bot's toggle exists only with usage, and the panel's presence is structural; its line
      // TEXT is patched in place by updateCardSummaryInPlace.
      model.usage ? 'usage' : '',
      model.usageOpen ? 'usage-open' : '',
      childHistory,
      childSummary
    ].concat(model.coworkHookChildren ? ['cowork-hook-children:' + JSON.stringify([model.pendingChildCount,
      model.subagents.map(function(c){return [c.id,c.state];})])] : [])
      .concat(model.scheduledTasks?['cowork-hook-schedules:'+JSON.stringify([model.pendingScheduleCount,model.scheduledTasks.map(function(job){return [job.task_id,job.native_state,job.execution_prompt_id];})])]:[])
      .concat(model.nativeSchedules?['native-schedules:'+JSON.stringify([model.nativeSchedules.text,model.nativeSchedules.title])]:[])
      .concat(model.indicators?['indicators:'+JSON.stringify([indicatorSummaryText(model.indicators),model.indicators.groups.map(function(g){
        return [g.label,g.jobs.map(function(t){return t.terminalStatus ? [t.id,t.terminalStatus,t.exitCode] : t.id;}),g.wakes.map(function(w){return [w.id,w.metaText];})];})])]:[])
      .concat(model.ordinaryContent?['ordinary-content:'+JSON.stringify(model.ordinaryContent)]:[])
      .concat(model.desktopCoworkTitle ? ['desktop-cowork-title:' + JSON.stringify(model.desktopCoworkTitle)] : [])
      .concat(model.ordinaryContentConsent?['ordinary-consent:'+JSON.stringify(model.ordinaryContentConsent)]:[])
      .concat(model.desktopCoworkContentConsent ? ['desktop-cowork-consent:' + JSON.stringify(model.desktopCoworkContentConsent)] : [])
      .concat(model.todo?.desktopRevision ? ['desktop-todo:'+model.todo.desktopRevision] : [])
      .concat(model.todo?.grokRevision ? ['grok-todo:'+model.todo.grokRevision] : [])

      .concat(model.hubContentConsent?['hub-consent:'+JSON.stringify(model.hubContentConsent)]:[])
      .concat(model.hubHistoryOpen?['hub-history-open']:[])
      .concat(model.retainedClaudeHubHistory?['retained-claude-hub:'+JSON.stringify(model.retainedClaudeHubHistory)]:[])
      .concat(model.retainedNativeHistory?['retained-native:'+JSON.stringify(model.retainedNativeHistory)]:[])
      .concat(model.historicalAgyCliTodo?['historical-agy-cli-todo:'+JSON.stringify(model.historicalAgyCliTodo)]:[])
      .concat(model.historicalCursorIdeReviews?['historical-cursor-ide-reviews:'+JSON.stringify(model.historicalCursorIdeReviews)]:[])
      .concat(model.historicalCoworkPermissions?['historical-cowork-permissions:'+JSON.stringify(model.historicalCoworkPermissions)]:[])
      .concat(model.historicalCoworkLimits?['historical-cowork-limits:'+JSON.stringify(model.historicalCoworkLimits)]:[])
      .concat(model.geminiUsageLimits ? [JSON.stringify(model.geminiUsageLimits)] : [])
      .concat(model.claudeBrowserNativeRecords?['claude-browser-native-records:'+JSON.stringify(model.claudeBrowserNativeRecords)]:[])
      .concat(model.visibleCodeQuota?['visible-code-quota:'+JSON.stringify(model.visibleCodeQuota)]:[])
      .concat(model.historicalCoworkSsePermissions?['historical-cowork-sse-permissions:'+JSON.stringify(model.historicalCoworkSsePermissions)]:[])
      .concat(model.historicalCodePermissions?['historical-code-permissions:'+JSON.stringify(model.historicalCodePermissions)]:[])
      .concat(model.currentNativeChildPermissionObservation?['current-native-child-permission:'+JSON.stringify(model.currentNativeChildPermissionObservation)]:[])
      .concat(model.historicalPluginContextWindow?['historical-plugin-window:'+JSON.stringify(model.historicalPluginContextWindow)]:[])
      .concat(model.historicalCodeOrganization?['historical-code-organization:'+JSON.stringify(model.historicalCodeOrganization)]:[])
      .concat(model.retainedCodeLimits?['retained-code-limits:'+JSON.stringify(model.retainedCodeLimits)]:[]).join('|');
  }

  var CHEVRON_SVG =
    '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
    'stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"></path></svg>';

  /**
   * (Re)build the expanded live-feed card into `card` — the L1 body (+ optional L2 history). The
   * card drops UNDER the task row; the chip stays inline. `handlers.onToggleHistory` toggles L2.
   */
  function renderCardInto(doc, card, model, handlers) {
    var expandedChildPrompts = new Set();
    forEachOwnedChildDisclosure(card, function (prompt, owner) {
      var toggle = firstDescendant(prompt, 'lf-prompt-toggle') || firstDescendant(prompt, 'lf-hchip-toggle');
      if (toggle && toggle.getAttribute('aria-expanded') === 'true')
        expandedChildPrompts.add(JSON.stringify([owner, prompt.getAttribute('data-lf-rowsig')]));
    });
    // Only an unchanged, currently consented hook prompt may retain its local
    // disclosure across metadata rebuilds. Its owner key is set after the full
    // native-prompt source/consent checks; the row signature also binds the text.
    var promptOwner = model.hookPromptDisclosureKey || '';
    var oldPrompt = promptOwner && card.getAttribute && card.getAttribute('data-lf-hook-prompt-owner') === promptOwner
      ? firstDescendant(card, 'lf-h-prompt') : null;
    var oldPromptToggle = oldPrompt && firstDescendant(oldPrompt, 'lf-prompt-toggle');
    var expandedPromptSig = oldPromptToggle && oldPromptToggle.getAttribute('aria-expanded') === 'true'
      ? oldPrompt.getAttribute('data-lf-rowsig') : null;
    card.className = cardClassName(model);
    card.textContent = '';
    childHistoryStructSigs.set(card,childHistoryStructSig(model));
    card.setAttribute('data-lf-hook-prompt-owner', promptOwner);
    if (card.dataset) card.dataset.lfTask = model.taskId;
    else card.setAttribute('data-lf-task', model.taskId);
    // Stamp the structural signature so the next poll can tell whether an in-place history
    // reconcile is safe (structure unchanged) or a full rebuild is required (state transition).
    if (model.hubContentConsent && model.hubContentConsent.hook === true) {
      hookCardStructSigs.set(card, cellStructSig(model));
      if (card.setAttribute) card.setAttribute('data-lf-struct', 'cowork-hook-private-structure');
    } else {
      hookCardStructSigs.delete(card);
      if (card.setAttribute) card.setAttribute('data-lf-struct', cellStructSig(model));
    }
    var childExpiry = model.coworkHubChildExpiresAt || model.coworkHookChildrenExpiresAt;
    if (childExpiry && card.setAttribute)
      card.setAttribute('data-lf-cowork-children-expires', String(childExpiry));
    else if (card.removeAttribute) card.removeAttribute('data-lf-cowork-children-expires');
    if(model.coworkHookCancellationExpiresAt && card.setAttribute)
      card.setAttribute('data-lf-cowork-cancel-expires',String(model.coworkHookCancellationExpiresAt));
    else if(card.removeAttribute)card.removeAttribute('data-lf-cowork-cancel-expires');

    var primary = el(doc, 'div', 'lf-primary');
    primary.appendChild(botToggleEl(doc, model, handlers));
    var body = el(doc, 'div', 'lf-body');
    primary.appendChild(body);
    renderCard(doc, body, model, handlers);
    card.appendChild(primary);
    var newPrompt = expandedPromptSig && firstDescendant(primary, 'lf-h-prompt');
    if (newPrompt && newPrompt.getAttribute('data-lf-rowsig') === expandedPromptSig) {
      var newPromptToggle = firstDescendant(newPrompt, 'lf-prompt-toggle');
      var newPromptText = firstDescendant(newPrompt, 'lf-htext');
      if (newPromptToggle && newPromptText) {
        newPromptToggle.setAttribute('aria-expanded', 'true');
        newPromptToggle.setAttribute('aria-label', 'Collapse prompt');
        newPromptText.className = 'lf-htext';
      }
    }
    if (model.usageOpen && model.usage) card.appendChild(usagePanelEl(doc, model));
    if (model.subagentsOpen && model.subagents.length) {
      card.appendChild(renderSubagentList(doc, model, handlers));
      forEachOwnedChildDisclosure(card, function (prompt, owner) {
        if (!expandedChildPrompts.has(JSON.stringify([owner, prompt.getAttribute('data-lf-rowsig')]))) return;
        var toggle = firstDescendant(prompt, 'lf-prompt-toggle'), text = firstDescendant(prompt, 'lf-htext');
        if (toggle && text) {
          var apply=promptDisclosureActions.get(prompt);
          if(apply)apply(true);
        } else {
          toggle=firstDescendant(prompt,'lf-hchip-toggle');
          var items=firstDescendant(prompt,'lf-hchip-items');
          if(toggle&&items){toggle.setAttribute('aria-expanded','true');
            toggle.setAttribute('aria-label','Hide the '+items.children.length+' grouped tool calls');items.hidden=false;}
        }
      });
    }
    if (model.backgroundOpen) card.appendChild(model.indicators ? indicatorListEl(doc, model.indicators, model.cloudBackgroundJobIds) : backgroundListEl(doc, model.background));
    return card;
  }

  // The description over its command, with a waiter or monitor flag and the age on the right; a pulsing dot while it runs.
  function backgroundRowEl(doc, t) {
    var row=el(doc,'div','lf-subagent-row lf-bg-row');
    row.appendChild(el(doc,'span',backgroundRowStateClass(t)));
    var content=el(doc,'div','lf-subagent-content');
    var head=el(doc,'div','lf-subagent-head');
    head.appendChild(el(doc,'span','lf-subagent-name',t.description || 'Background work'));
    if(WAITER_RE.test(t.command || '')) head.appendChild(el(doc,'span','lf-bg-flag','waiter'));
    else if(t.kind === 'monitor') head.appendChild(el(doc,'span','lf-bg-flag','monitor'));
    head.appendChild(el(doc,'span','lf-bg-meta',backgroundRowMetaText(t)));
    content.appendChild(head);
    if(t.command){var command=el(doc,'div','lf-subagent-activity lf-bg-command',t.command);command.setAttribute('title',t.command);content.appendChild(command);}
    if(t.output) content.appendChild(el(doc,'div','lf-bg-output',streamedOutputText(t.output)));
    row.appendChild(content);
    return row;
  }

  function backgroundListEl(doc, tasks) {
    var list=el(doc,'div','lf-subagent-list lf-bg-list');
    list.setAttribute('aria-label','Background work');
    tasks.forEach(function(t){list.appendChild(backgroundRowEl(doc,t));});
    return list;
  }

  // The expanded indicators of the grouped routes (groupedIndicatorRoute): each owner's heading, its jobs, then its wake-ups soonest
  // first. A job row carries its id, so its running dot and observation tick in place (updateBackgroundInPlace).
  function indicatorListEl(doc, indicators, cloudBackgroundJobIds) {
    var list=el(doc,'div','lf-subagent-list lf-bg-list lf-indicator-list');
    list.setAttribute('aria-label','Background work and wake-ups');
    indicators.groups.forEach(function(g){
      var owner=el(doc,'div','lf-indicator-owner',g.label);
      list.appendChild(owner);
      g.jobs.forEach(function(t){
        var row=backgroundRowEl(doc,t);row.setAttribute('data-lf-job',t.id);list.appendChild(row);
        if (cloudBackgroundJobIds?.has(t.id)) mountedCloudBackgroundJobs.set(row, { id:t.id, owner:owner });
      });
      g.wakes.forEach(function(w){
        var row=el(doc,'div','lf-subagent-row lf-wake-row');
        row.appendChild(el(doc,'span','lf-agent-state lf-bg-unconfirmed'));
        var content=el(doc,'div','lf-subagent-content');
        content.appendChild(el(doc,'div','lf-subagent-name',w.title));
        content.appendChild(el(doc,'div','lf-bg-meta lf-wake-meta',w.metaText));
        row.appendChild(content);list.appendChild(row);
      });
    });
    return list;
  }

  // The background work in a floating hover card (public/hover_card.js): the collapsed total over the same rows the card's
  // list shows, built fresh from getModel() so ages and observations are current. Null (no card) when there is nothing to
  // list or the card already lists it. Returns false where the helper is absent (tests, the menu bar), so the caller keeps
  // its plain title instead.
  function attachBackgroundHover(doc, anchor, getModel, hint) {
    var hoverCard = typeof HoverCard !== 'undefined' ? HoverCard : null;
    if (!hoverCard) return false;
    hoverCard.attach(anchor, function () {
      var model = getModel();
      if (!model || model.backgroundOpen) return null;
      var wakes = model.indicators ? model.indicators.wakes.length : 0;
      if (!model.background.length && !wakes) return null;
      var wrap = el(doc, 'div', 'lf-bg-hover');
      var allRunning = !model.indicators && model.background.length && model.background.every(function (t) { return t.confirmed; });
      wrap.appendChild(el(doc, 'div', 'lf-bg-hover-head', allRunning
        ? model.background.length + ' background task' + (model.background.length === 1 ? '' : 's') + ' running'
        : model.indicators ? indicatorSummaryText(model.indicators) : backgroundSummaryText(model.background, model.backgroundSourceStatus)));
      var list = model.indicators ? indicatorListEl(doc, model.indicators) : backgroundListEl(doc, model.background);
      list.className += ' lf-bg-hover-list';
      wrap.appendChild(list);
      if (hint) wrap.appendChild(el(doc, 'div', 'lf-bg-hover-foot', hint));
      return wrap;
    });
    return true;
  }

  function usagePanelId(taskId) {
    return 'lf-usage-' + String(taskId || '').replace(/[^A-Za-z0-9_-]/g, '_');
  }

  /**
   * The card's pixel character. With a usage reading it is a real button (U11): it toggles the
   * drop-down, says so through aria-expanded, and stops the click from reaching the row. Without one
   * it stays the plain character — no toggle affordance for nothing to show.
   */
  function botToggleEl(doc, model, handlers) {
    var bot = botElScaled(doc, model, model.botScale || 2);
    if (!model.usage) return bot;
    var label = model.usageOpen ? 'Hide usage' : 'Show usage';
    var button = el(doc, 'button', 'lf-bot-btn' + (model.usageOpen ? ' open' : ''));
    button.setAttribute('type', 'button');
    button.setAttribute('aria-expanded', String(!!model.usageOpen));
    if (model.usageOpen) button.setAttribute('aria-controls', usagePanelId(model.taskId));
    button.setAttribute('aria-label', label);
    button.setAttribute('title', label);
    button.appendChild(bot);
    button.addEventListener('click', function (e) {
      if (e && e.stopPropagation) e.stopPropagation();
      if (handlers && handlers.onToggleUsage) handlers.onToggleUsage(model.taskId);
    });
    return button;
  }

  // Most usage lines are nowrap and ellipsized; financial and own-query token lines wrap to keep their values and scope readable.
  // Every line's tooltip still includes its full text, followed by its own tooltip when present
  // (for example, the ChatGPT credit balance's exact native value).
  function usageLineTitle(line) {
    return line.title ? line.text + '\n' + line.title : line.text;
  }

  function fillUsagePanel(doc, panel, usageModel) {
    var lines = (usageModel && usageModel.lines) || [];
    for (var i = 0; i < lines.length; i++) {
      var line=el(doc, 'div', 'lf-usage-line lf-usage-' + lines[i].kind, lines[i].text);
      if(lines[i].expiresAt) line.setAttribute('data-lf-financial-expires',String(lines[i].expiresAt));
      line.setAttribute('title',usageLineTitle(lines[i]));
      panel.appendChild(line);
    }
  }

  /** The drop-down under the card's primary row: one line per stated fact, nothing else. */
  function usagePanelEl(doc, model) {
    var panel = el(doc, 'div', 'lf-usage-panel');
    panel.setAttribute('id', usagePanelId(model.taskId));
    panel.setAttribute('role', 'region');
    panel.setAttribute('aria-label', 'Usage');
    fillUsagePanel(doc, panel, model.usage);
    return panel;
  }

  function registerLine(doc, reg) {
    var line = el(doc, 'div', 'lf-register' + (reg.switched ? ' lf-switch' : ''));
    line.appendChild(el(doc, 'span', 'lf-dot' + (reg.running ? ' running' : '')));
    var text = el(doc, 'span', 'lf-reg-text', reg.text);
    text.setAttribute('data-lf-reg-text', '');
    line.appendChild(text);
    var suffix = el(doc, 'span', 'lf-reg-suffix', reg.suffix);
    suffix.setAttribute('data-lf-reg-suffix', '');
    line.appendChild(suffix);
    return line;
  }

  function metaLineEl(doc, model) {
    if (model.metaElapsedText == null && model.metaRestText == null) return null;
    var meta = el(doc, 'div', 'lf-meta');
    if (model.metaElapsedText != null) {
      var elapsed = el(doc, 'span', 'lf-elapsed', model.metaElapsedText);
      elapsed.setAttribute('data-lf-elapsed', '');
      meta.appendChild(elapsed);
    }
    if (model.metaRestText != null) {
      var metaRest = el(doc, 'span', 'lf-meta-rest', (model.metaElapsedText != null ? ' · ' : '') + model.metaRestText);
      if (model.metaRestTitle) metaRest.setAttribute('title', model.metaRestTitle);
      meta.appendChild(metaRest);
    }
    return meta;
  }

  /* ---- L1 card (+ optional L2 history) ---- */
  function renderCard(doc, body, model, handlers) {
    var l1 = model.l1 || { kind: 'working' };
    var current = el(doc, 'div', 'lf-current-line');
    current.appendChild(el(doc, 'span', 'lf-agent-state lf-agent-state-' + model.state));
    current.appendChild(el(doc, 'span', 'lf-current-activity', model.activityText || 'Working'));
    if (model.foot && model.foot.showHistoryButton) {
      var topHistory = el(doc, 'button', 'lf-history-btn', model.foot.historyLabel);
      topHistory.setAttribute('type', 'button');
      topHistory.addEventListener('click', function (e) {
        if (e && e.stopPropagation) e.stopPropagation();
        if (handlers && handlers.onToggleHistory) handlers.onToggleHistory(model.taskId);
      });
      current.appendChild(topHistory);
    }
    body.appendChild(current);
    if (model.desktopCoworkTitle) {
      var title = el(doc, 'div', 'lf-current-meta-text lf-desktop-cowork-title', model.desktopCoworkTitle);
      title.setAttribute('aria-label', 'Claude conversation: ' + model.desktopCoworkTitle);
      body.appendChild(title);
    }

    if (model.desktopAccountRefresh && handlers?.onRefreshDesktopAccount) {
      var accountButton = el(doc,'button','lf-history-btn','Read visible Claude account settings');
      accountButton.setAttribute('type','button');
      accountButton.setAttribute('title','Open Usage or Billing in Claude Desktop for this linked session, then click to read a snapshot');
      accountButton.addEventListener('click',function(e) {
        if (e && e.stopPropagation) e.stopPropagation();
        handlers.onRefreshDesktopAccount(model.taskId);
      });
      body.appendChild(accountButton);
    }

    if (model.desktopCoworkContentConsent) {
      var desktopCoworkConsent = model.desktopCoworkContentConsent;
      var desktopCoworkButton = el(doc, 'button', 'lf-history-btn', desktopCoworkConsent.enabled
        ? 'Stop sharing Cowork text for this task' : 'Share Cowork text for this task');
      desktopCoworkButton.setAttribute('type', 'button');
      desktopCoworkButton.setAttribute('aria-pressed', String(desktopCoworkConsent.enabled));
      desktopCoworkButton.addEventListener('click', function(e) {
        if (e && e.stopPropagation) e.stopPropagation();
        if (handlers && handlers.onDesktopCoworkContentConsent)
          handlers.onDesktopCoworkContentConsent(model.taskId, !desktopCoworkConsent.enabled,
            desktopCoworkConsent.session_id, desktopCoworkConsent.linked_at);
      });
      body.appendChild(desktopCoworkButton);
    }
    if (model.ordinaryContentConsent) {
      var ordinaryConsent = model.ordinaryContentConsent;
      var ordinaryButton = el(doc, 'button', 'lf-history-btn', ordinaryConsent.enabled
        ? 'Hide prompt and Bash content' : 'Show prompt and Bash content');
      ordinaryButton.setAttribute('type', 'button');
      ordinaryButton.setAttribute('aria-pressed', String(ordinaryConsent.enabled));
      ordinaryButton.addEventListener('click', function(e) {
        if (e && e.stopPropagation) e.stopPropagation();
        if (handlers && handlers.onOrdinaryContentConsent)
          handlers.onOrdinaryContentConsent(model.taskId, !ordinaryConsent.enabled, ordinaryConsent.watch, ordinaryConsent.birth);
      });
      body.appendChild(ordinaryButton);
    }
    if (model.ordinaryContent) {
      var contentBox=el(doc,'details','lf-ordinary-content');
      contentBox.appendChild(el(doc,'summary','lf-history-scope','Observed prompt and Bash details'));
      contentBox.appendChild(el(doc,'div','lf-history-scope','Output fields as reported by Claude; separate command streams are not independently verified.'));
      function appendContent(label,value) {
        contentBox.appendChild(el(doc,'div','lf-hlabel',label+(value.truncated?' · first '+value.text.length+' of '+value.source_length+' text units':'')));
        contentBox.appendChild(el(doc,'pre','lf-history-text',value.text===''?'(empty)':value.text));
      }
      appendContent('Prompt',model.ordinaryContent.prompt);
      model.ordinaryContent.tools.forEach(function(tool,index){
        if(tool.input){
          appendContent('Bash '+(index+1)+' input command',tool.input.command);
          if(tool.input.description!==undefined)appendContent('Bash '+(index+1)+' input description',tool.input.description);
          if(tool.input.timeout!==undefined)contentBox.appendChild(el(doc,'div','lf-history-scope','Bash '+(index+1)+' input timeout: '+tool.input.timeout+' ms'));
          if(tool.input.run_in_background!==undefined)contentBox.appendChild(el(doc,'div','lf-history-scope','Bash '+(index+1)+' input run_in_background: false'));
        }
        appendContent('Bash '+(index+1)+' reported stdout',tool.stdout);
        appendContent('Bash '+(index+1)+' reported stderr',tool.stderr);
      });
      body.appendChild(contentBox);
    }
    if (model.hubContentConsent) {
      var consent = model.hubContentConsent;
      var consentButton = el(doc, 'button', 'lf-history-btn',consent.hook
        ?consent.enabled?'Hide content for this watch':'Allow content for this watch'
        :consent.enabled ? 'Hide retained content for this watch' : 'Allow retained content for this watch');
      consentButton.setAttribute('type', 'button');
      consentButton.addEventListener('click', function(e) { if (e && e.stopPropagation) e.stopPropagation();
        if (handlers && handlers.onHubContentConsent) handlers.onHubContentConsent(model.taskId, !consent.enabled, consent.watch); });
      body.appendChild(consentButton);
    }
    if (model.retainedClaudeHubHistory) {
      var retained = model.retainedClaudeHubHistory;
      var hubBox = el(doc, 'details', 'lf-history lf-hub-history');
      if (model.hubHistoryOpen) hubBox.open = true;
      hubBox.addEventListener('toggle', function() {
        if (handlers && handlers.onHubHistoryToggle) handlers.onHubHistoryToggle(model.taskId, model.hubHistoryKey, hubBox.open === true);
      });
      hubBox.setAttribute('data-lf-hub-history-expires', String(retained.lease_expires_at_ms));
      hubBox.appendChild(el(doc, 'summary', 'lf-history-scope', model.coworkHubChildExpiresAt
        ? 'Retained Claude desktop history' : 'Retained Claude desktop history · current activity unavailable'));
      hubBox.appendChild(el(doc, 'div', 'lf-current-meta-text', 'Native cache written ' + new Date(retained.native_cache_written_at).toISOString()));
      retained.retained_messages.forEach(function(message) {
        hubBox.appendChild(el(doc, 'div', 'lf-current-meta-text', 'Historical ' + message.sender + ' · ' + message.created_at));
        (message.content || []).forEach(function(block) {
          var label = block.type === 'tool_use' ? 'Historical tool call · ' + block.name : block.type === 'tool_result'
            ? 'Historical tool result · ' + (block.name || block.tool_use_id) : block.type === 'thinking' ? 'Historical thinking' : 'Historical text';
          hubBox.appendChild(el(doc, 'div', 'lf-current-meta-text', label));
          var text = block.type === 'text' ? block.text : block.type === 'thinking' ? block.thinking || JSON.stringify(block.summaries || [])
            : JSON.stringify(block.type === 'tool_use' ? block.input : block.content, null, 2);
          hubBox.appendChild(el(doc, 'pre', 'lf-history-text', text || ''));
        });
      });
      body.appendChild(hubBox);
    }

    var meta = el(doc, 'div', 'lf-current-meta');
    if (model.metaRestText) {
      var metaText = el(doc, 'span', 'lf-current-meta-text', model.metaRestText);
      if (model.metaRestTitle) metaText.setAttribute('title', model.metaRestTitle);
      meta.appendChild(metaText);
    }
    if (model.metaElapsedText) {
      // A finished turn's frozen served clock (buildCellModel). Not [data-lf-elapsed]: that hook is
      // the working ticker's, and this clock never ticks.
      if (meta.children.length) meta.appendChild(el(doc, 'span', 'lf-current-meta-sep', '·'));
      var finishedClock = el(doc, 'span', 'lf-current-elapsed', model.metaElapsedText);
      finishedClock.setAttribute('title', finishedClockTitle(model));
      meta.appendChild(finishedClock);
    }
    if (model.subagents.length) {
      if (model.metaRestText) meta.appendChild(el(doc, 'span', 'lf-current-meta-sep', '·'));
      var activeChildren=model.subagents.filter(function(child){return child.state === 'working' || child.state === 'blocked';}).length;
      var subagents = el(doc, 'button', 'lf-subagents-btn', 'subagents · '+activeChildren+' active ' + (model.subagentsOpen ? '▴' : '▾'));
      subagents.setAttribute('type', 'button');
      subagents.setAttribute('aria-expanded', String(model.subagentsOpen));
      subagents.addEventListener('click', function (e) {
        if (e && e.stopPropagation) e.stopPropagation();
        if (handlers && handlers.onToggleSubagents) handlers.onToggleSubagents(model.taskId);
      });
      meta.appendChild(subagents);
    } else if (model.subagentSummary && model.subagentSummary.count > 0) {
      // Aggregate lane (no per-child rows to expand): cursor_ide "N subagents · M done", cursor_cli
      // "N subagents spawned" (done unknown), claude multi-child count-level "N subagents · M done".
      if (model.metaRestText) meta.appendChild(el(doc, 'span', 'lf-current-meta-sep', '·'));
      meta.appendChild(el(doc, 'span', 'lf-subagents-summary', subagentSummaryText(model.subagentSummary)));
    }
    if (model.pendingChildCount > model.subagents.filter(function(child){return child.state === 'working' || child.state === 'blocked';}).length) {
      if (meta.children.length) meta.appendChild(el(doc,'span','lf-current-meta-sep','·'));
      meta.appendChild(el(doc,'span','lf-subagents-summary',String(model.pendingChildCount) + ' pending Agent calls'));
    }
    if(model.pendingScheduleCount>0){
      if(meta.children.length)meta.appendChild(el(doc,'span','lf-current-meta-sep','·'));
      meta.appendChild(el(doc,'span','lf-subagents-summary',String(model.pendingScheduleCount)+' pending one-shot schedule'));
    }
    if(model.nativeSchedules){
      if(meta.children.length)meta.appendChild(el(doc,'span','lf-current-meta-sep','·'));
      var nativeSchedules=el(doc,'span','lf-subagents-summary lf-native-schedules'+(model.nativeSchedules.reportedNativeTime?' lf-native-schedules-reported':''),model.nativeSchedules.text);
      nativeSchedules.setAttribute('title',model.nativeSchedules.title);
      meta.appendChild(nativeSchedules);
    }
    if(model.nativeUsageError){if(meta.children.length)meta.appendChild(el(doc,'span','lf-current-meta-sep','·'));meta.appendChild(el(doc,'span','lf-source-error',model.nativeUsageError));}
    if (model.indicators) {
      // The grouped routes (groupedIndicatorRoute): one toggle stating the collapsed indicators, opening
      // every job and wake-up under its owner.
      if (model.background.length || model.indicators.wakes.length) {
        if(meta.children.length) meta.appendChild(el(doc,'span','lf-current-meta-sep','·'));
        var indicators=el(doc,'button','lf-subagents-btn lf-bg-btn lf-indicator-btn',indicatorSummaryText(model.indicators)+' '+(model.backgroundOpen ? '▴' : '▾'));
        indicators.setAttribute('type','button');indicators.setAttribute('aria-expanded',String(model.backgroundOpen));
        if(model.backgroundOpen || !attachBackgroundHover(doc,indicators,function(){return model;},''))indicators.setAttribute('title',indicatorTitle(model.indicators));
        indicators.addEventListener('click',function(e){if(e && e.stopPropagation)e.stopPropagation();if(handlers && handlers.onToggleBackground)handlers.onToggleBackground(model.taskId);});
        meta.appendChild(indicators);
      } else if (model.indicators.backgroundText) {
        if(meta.children.length)meta.appendChild(el(doc,'span','lf-current-meta-sep','·'));
        meta.appendChild(el(doc,'span','lf-bg-source',model.indicators.backgroundText));
      }
    } else {
    if (!model.background.length && ['pending','unavailable'].includes(model.backgroundSourceStatus)) {
      if(meta.children.length)meta.appendChild(el(doc,'span','lf-current-meta-sep','·'));
      meta.appendChild(el(doc,'span','lf-bg-source',backgroundSummaryText(model.background,model.backgroundSourceStatus)));
    }
    if (model.background && model.background.length) {
      if(meta.children.length) meta.appendChild(el(doc,'span','lf-current-meta-sep','·'));
      var background=el(doc,'button','lf-subagents-btn lf-bg-btn',backgroundSummaryText(model.background,model.backgroundSourceStatus)+' '+(model.backgroundOpen ? '▴' : '▾'));
      background.setAttribute('type','button');background.setAttribute('aria-expanded',String(model.backgroundOpen));
      if(model.backgroundOpen || !attachBackgroundHover(doc,background,function(){return model;},''))background.setAttribute('title',backgroundTitle(model.background));
      background.addEventListener('click',function(e){if(e && e.stopPropagation)e.stopPropagation();if(handlers && handlers.onToggleBackground)handlers.onToggleBackground(model.taskId);});
      meta.appendChild(background);
    }
    }
    if (meta.children.length) body.appendChild(meta);

    appendGateBody(doc, body, l1);

    if (model.todo) {
      var todoLine = el(doc, 'div', 'lf-todo');
      var segs = el(doc, 'span', 'lf-todo-segs');
      for (var s = 0; s < Math.min(model.todo.total, 12); s++) {
        segs.appendChild(el(doc, 'span', 'lf-todo-seg' + (s < model.todo.done ? ' done' : '')));
      }
      todoLine.appendChild(segs);
      var todoText = model.todo.active
        ? model.todo.active + ' (' + model.todo.done + '/' + model.todo.total + ')'
        : model.todo.done + '/' + model.todo.total;
      todoLine.appendChild(el(doc, 'span', 'lf-todo-label', todoText));
      body.appendChild(todoLine);
    }

    if(model.nativePermissionDecision)body.appendChild(el(doc,'div','lf-current-meta-text lf-native-permission-decision',model.nativePermissionDecision.label));
    if(model.historicalAgyCliTodo){
      var todoBox=el(doc,'details','lf-history'),todo=model.historicalAgyCliTodo;
      todoBox.appendChild(el(doc,'summary','lf-history-scope',todo.label));
      todoBox.appendChild(el(doc,'div','lf-current-meta-text',todo.done+'/'+todo.total+' complete'));
      todoBox.appendChild(el(doc,'div','lf-current-meta-text','Native artifact updated at '+todo.updatedAt));
      body.appendChild(todoBox);
    }
    if (model.historicalCursorIdeReviews) {
      var reviewsBox = el(doc,'details','lf-history');
      reviewsBox.appendChild(el(doc,'summary','lf-history-scope',model.historicalCursorIdeReviews.label));
      model.historicalCursorIdeReviews.reviews.forEach(function(review) {
        reviewsBox.appendChild(el(doc,'div','lf-current-meta-text','Child '+review.childId+' · '+review.toolName));
        reviewsBox.appendChild(el(doc,'div','lf-current-meta-text','Native tool bubble created at '+review.createdAt));
        reviewsBox.appendChild(el(doc,'div','lf-current-meta-text','Review '+review.status+' · selected '+review.selectedOption+' · approval type '+review.approvalType));
      });
      body.appendChild(reviewsBox);
    }
    if (model.historicalCoworkPermissions) {
      var historicalPermissions = model.historicalCoworkPermissions, permissionBox = el(doc,'details','lf-history');
      permissionBox.appendChild(el(doc,'summary','lf-history-scope',historicalPermissions.label));
      historicalPermissions.statements.forEach(function (p) {
        permissionBox.appendChild(el(doc,'div','lf-current-meta-text','Child '+p.childId+' · '+p.toolName));
        permissionBox.appendChild(el(doc,'div','lf-current-meta-text','Requested '+p.requestedAt));
        if (p.behavior && p.respondedAt) permissionBox.appendChild(el(doc,'div','lf-current-meta-text','Native '+p.behavior+' · '+p.respondedAt));
        if (p.resultObservedAt) permissionBox.appendChild(el(doc,'div','lf-current-meta-text','Tool result observed '+p.resultObservedAt));
        if(p.requestBody){var requestBox=el(doc,'details','lf-history');requestBox.setAttribute('data-lf-browser-cowork-body-expires',String(p.requestBody.expiresAtMs));requestBox.appendChild(el(doc,'summary','lf-history-scope',p.requestBody.label));requestBox.appendChild(el(doc,'pre','lf-current-meta-text',JSON.stringify(p.requestBody.input,null,2)));permissionBox.appendChild(requestBox);}
      });
      body.appendChild(permissionBox);
    }
    if(model.claudeBrowserNativeRecords){
      var nativeRecords=model.claudeBrowserNativeRecords,nativeRecordsBox=el(doc,'details','lf-history');
      nativeRecordsBox.appendChild(el(doc,'summary','lf-history-scope',nativeRecords.label));
      nativeRecords.lines.forEach(function(line){nativeRecordsBox.appendChild(el(doc,'div','lf-current-meta-text',line));});
      body.appendChild(nativeRecordsBox);
    }
    if (model.geminiUsageLimits) {
      var geminiUsageBox = el(doc, 'details', 'lf-history');
      geminiUsageBox.appendChild(el(doc, 'summary', 'lf-history-scope', 'Gemini usage limits'));
      model.geminiUsageLimits.forEach(function(line) {
        geminiUsageBox.appendChild(el(doc, 'div', 'lf-current-meta-text', line));
      });
      body.appendChild(geminiUsageBox);
    }
    if(model.historicalCoworkLimits){
      var coworkQuota=model.historicalCoworkLimits,coworkQuotaBox=el(doc,'details','lf-history');
      coworkQuotaBox.appendChild(el(doc,'summary','lf-history-scope',coworkQuota.label));
      coworkQuota.limits.forEach(function(v){coworkQuotaBox.appendChild(el(doc,'div','lf-current-meta-text',v.label+': '+String(v.usedPercent)+'% used · resets '+v.resetsAt));});
      coworkQuotaBox.appendChild(el(doc,'div','lf-current-meta-text','Reported '+coworkQuota.statedAt+' · account identity unknown'));
      body.appendChild(coworkQuotaBox);
    }
    if(model.visibleCodeQuota){
      var visibleQuotaBox=el(doc,'details','lf-history');
      visibleQuotaBox.setAttribute('data-lf-code-visible-quota-expires',String(model.visibleCodeQuota.leaseExpiresAtMs));
      visibleQuotaBox.appendChild(el(doc,'summary','lf-history-scope',model.visibleCodeQuota.label));
      visibleQuotaBox.appendChild(el(doc,'div','lf-current-meta-text','Observed '+model.visibleCodeQuota.observedAt+' · visibility at acquisition'));
      model.visibleCodeQuota.lines.forEach(function(line){visibleQuotaBox.appendChild(el(doc,'div','lf-current-meta-text',line));});
      body.appendChild(visibleQuotaBox);
    }
    if(model.historicalCodePermissions){
      var codePermissions=model.historicalCodePermissions,codePermissionsBox=el(doc,'details','lf-history');
      codePermissionsBox.setAttribute('data-lf-code-permission-expires',String(codePermissions.leaseExpiresAtMs));
      codePermissionsBox.appendChild(el(doc,'summary','lf-history-scope',codePermissions.label));
      codePermissions.statements.forEach(function(p){
        codePermissionsBox.appendChild(el(doc,'div','lf-current-meta-text','Child '+p.childId+' · '+p.toolName));
        codePermissionsBox.appendChild(el(doc,'div','lf-current-meta-text','Requested '+p.requestedAt));
        if(p.outcomeNotCaptured===true) codePermissionsBox.appendChild(el(doc,'div','lf-current-meta-text','Request observed; outcome not captured'));
        else {
        codePermissionsBox.appendChild(el(doc,'div','lf-current-meta-text','Native '+p.decision+' · '+p.decidedAt));
        codePermissionsBox.appendChild(el(doc,'div','lf-current-meta-text','Tool result observed '+p.resultAt));
        }
        if(p.requestDetails){
          var requestBox=el(doc,'details','lf-history');
          requestBox.appendChild(el(doc,'summary','lf-history-scope','Historical request details'));
          p.requestDetails.forEach(function(line){requestBox.appendChild(el(doc,'pre','lf-current-meta-text',line));});
          codePermissionsBox.appendChild(requestBox);
        }
      });
      body.appendChild(codePermissionsBox);
    }
    if(model.historicalCoworkSsePermissions){
      var coworkSsePermissions=model.historicalCoworkSsePermissions,coworkSsePermissionsBox=el(doc,'details','lf-history');
      coworkSsePermissionsBox.setAttribute('data-lf-code-permission-expires',String(coworkSsePermissions.leaseExpiresAtMs));
      coworkSsePermissionsBox.appendChild(el(doc,'summary','lf-history-scope',coworkSsePermissions.label));
      coworkSsePermissions.statements.forEach(function(p){
        coworkSsePermissionsBox.appendChild(el(doc,'div','lf-current-meta-text','Child '+p.childId+' · '+p.toolName));
        coworkSsePermissionsBox.appendChild(el(doc,'div','lf-current-meta-text','Requested '+p.requestedAt));
        if(p.outcomeNotCaptured===true) coworkSsePermissionsBox.appendChild(el(doc,'div','lf-current-meta-text','Request observed; outcome not captured'));
        else {
        coworkSsePermissionsBox.appendChild(el(doc,'div','lf-current-meta-text','Native '+p.decision+' · '+p.decidedAt));
        coworkSsePermissionsBox.appendChild(el(doc,'div','lf-current-meta-text','Tool result observed '+p.resultAt));
        }
        if(p.requestDetails){
          var requestBox=el(doc,'details','lf-history');
          requestBox.appendChild(el(doc,'summary','lf-history-scope','Historical request details'));
          p.requestDetails.forEach(function(line){requestBox.appendChild(el(doc,'pre','lf-current-meta-text',line));});
          coworkSsePermissionsBox.appendChild(requestBox);
        }
      });
      body.appendChild(coworkSsePermissionsBox);
    }
    if(model.currentNativeChildPermissionObservation){
      var currentPermission=model.currentNativeChildPermissionObservation,currentPermissionBox=el(doc,'details','lf-history');
      currentPermissionBox.setAttribute('data-lf-current-native-permission-expires',String(currentPermission.leaseExpiresAtMs));
      currentPermissionBox.appendChild(el(doc,'summary','lf-history-scope',currentPermission.label));
      currentPermissionBox.appendChild(el(doc,'div','lf-current-meta-text','Child '+currentPermission.childId+' · '+currentPermission.toolName));
      currentPermissionBox.appendChild(el(doc,'div','lf-current-meta-text','Tool '+currentPermission.toolId+' · Request '+currentPermission.requestId));
      currentPermissionBox.appendChild(el(doc,'div','lf-current-meta-text','Requested '+currentPermission.requestedAt));
      currentPermissionBox.appendChild(el(doc,'div','lf-current-meta-text','Native watch '+currentPermission.watchAt));
      if(currentPermission.requestDetails){var requestBox=el(doc,'details','lf-history');requestBox.appendChild(el(doc,'summary','lf-history-scope','Native child request details'));currentPermission.requestDetails.forEach(function(line){requestBox.appendChild(el(doc,'pre','lf-current-meta-text',line));});currentPermissionBox.appendChild(requestBox);}
      currentPermissionBox.appendChild(el(doc,'div','lf-current-meta-text',currentPermission.scope));
      body.appendChild(currentPermissionBox);
    }
    if(model.historicalPluginContextWindow){
      var pluginWindow=model.historicalPluginContextWindow,pluginWindowBox=el(doc,'details','lf-history');
      pluginWindowBox.setAttribute('data-lf-plugin-window-expires',String(pluginWindow.leaseExpiresAtMs));
      pluginWindowBox.appendChild(el(doc,'summary','lf-history-scope',pluginWindow.label));
      pluginWindowBox.appendChild(el(doc,'div','lf-current-meta-text',String(pluginWindow.tokens)+' tokens · '+pluginWindow.model));
      pluginWindowBox.appendChild(el(doc,'div','lf-current-meta-text','Reported '+pluginWindow.reportedAt));
      body.appendChild(pluginWindowBox);
    }
    if(model.historicalCodeOrganization){
      var organization=model.historicalCodeOrganization,organizationBox=el(doc,'details','lf-history');
      organizationBox.appendChild(el(doc,'summary','lf-history-scope',organization.label));
      organization.windows.forEach(function(v){organizationBox.appendChild(el(doc,'div','lf-current-meta-text',v.label+': '+String(v.usedPercent)+'% used · resets '+v.resetsAt));});
      if(organization.extraUsage){var credit=organization.extraUsage;
        organizationBox.appendChild(el(doc,'div','lf-current-meta-text','Credits: $'+credit.used_amount.toFixed(2)+' of $'+credit.monthly_limit_amount.toFixed(2)+' USD'));
      }
      organizationBox.appendChild(el(doc,'div','lf-current-meta-text','Reported '+organization.statedAt+' · historical organization report'));
      body.appendChild(organizationBox);
    }
    if(model.retainedCodeLimits){
      var quota=model.retainedCodeLimits,quotaBox=el(doc,'details','lf-history');
      quotaBox.appendChild(el(doc,'summary','',quota.label));
      quota.limits.forEach(function(v){quotaBox.appendChild(el(doc,'div','lf-current-meta-text',v.label+': '+String(v.usedPercent)+'% used · resets '+v.resetsAt));});
      quotaBox.appendChild(el(doc,'div','lf-current-meta-text','Reported '+quota.statedAt+' · account identity unknown'));
      body.appendChild(quotaBox);
    }
    if(model.retainedNativeHistory){
      var retained= model.retainedNativeHistory, retainedBox=el(doc,'details','lf-history');
      retainedBox.appendChild(el(doc,'summary','lf-history-scope','Retained response'));
      if(retained.reportedModel)retainedBox.appendChild(el(doc,'div','lf-current-meta-text','Reported response model: '+retained.reportedModel));
      if(retained.requestedModel||retained.requestedEffort)retainedBox.appendChild(el(doc,'div','lf-current-meta-text','Native request: '+[retained.requestedModel,retained.requestedEffort?'effort '+retained.requestedEffort:null].filter(Boolean).join(' · ')));
      retainedBox.appendChild(el(doc,'div','lf-note',retained.prompt));
      for(var ri=0;ri<retained.notes.length;ri++)retainedBox.appendChild(el(doc,'div','lf-note',retained.notes[ri].label+': '+retained.notes[ri].text));
      retainedBox.appendChild(el(doc,'div','lf-note',retained.text));
      body.appendChild(retainedBox);
    }

    if (model.contextNote) {
      var ctx = el(doc, 'div', 'lf-context');
      ctx.appendChild(el(doc, 'span', 'lf-context-glyph', '✎'));
      ctx.appendChild(el(doc, 'span', 'lf-context-text', model.contextNote));
      body.appendChild(ctx);
    }

    if (model.history && model.historyModel) {
      var historyControls = el(doc, 'div', 'lf-history-controls');
      historyControls.appendChild(el(doc, 'span', 'lf-history-scope', model.historyScopeLabel || (model.fullHistory ? 'Full thread' : 'Current generation')));
      if (model.foot.showFullHistoryToggle !== false) {
        var fullToggle = el(doc, 'button', 'lf-full-history-btn', model.foot.fullHistoryLabel);
        fullToggle.setAttribute('type', 'button');
        fullToggle.addEventListener('click', function (e) {
          if (e && e.stopPropagation) e.stopPropagation();
          if (handlers && handlers.onToggleFullHistory) handlers.onToggleFullHistory(model.taskId);
        });
        historyControls.appendChild(fullToggle);
      }
      body.appendChild(historyControls);
      body.appendChild(historySection(doc, model.historyModel, handlers.now));
    }
  }

  // Shared read-only gate presenter; consumes only the already-served gate model.
  function appendGateBody(doc, body, l1) {
    if (l1.head && l1.head.ownerLabel) body.appendChild(el(doc, 'div', 'lf-current-meta-text', l1.head.ownerLabel));
    if (l1.kind === 'questions' || l1.kind === 'permission' || l1.kind === 'blocked-bare' || l1.kind === 'notification') {
      var head = el(doc, 'div', 'lf-strip-label');
      head.appendChild(el(doc, 'span', 'lf-strip-text', l1.head.label));
      if (l1.head.waitText != null) {
        head.appendChild(el(doc, 'span', 'lf-strip-sep', ' · waiting '));
        var wait = el(doc, 'span', 'lf-wait', l1.head.waitText);
        wait.setAttribute('data-lf-wait', '');
        head.appendChild(wait);
      }
      body.appendChild(head);
    }

    if (l1.kind === 'questions') {
      // Numbered header chips (▤ badge only where the multi flag exists), then the full stack:
      // option rows label + description — read-only, answer in the agent.
      var chips = el(doc, 'div', 'lf-chips');
      for (var c = 0; c < l1.questions.length; c++) {
        var q = l1.questions[c];
        var chipText = (c + 1) + ' · ' + (q.header || q.question || 'Q' + (c + 1));
        if (questionIsMulti(q)) chipText += ' ▤';
        chips.appendChild(el(doc, 'span', 'lf-chip', chipText));
      }
      if (l1.questions.length > 1) body.appendChild(chips);
      var stack = el(doc, 'div', 'lf-qstack');
      for (var i = 0; i < l1.questions.length; i++) {
        stack.appendChild(questionBlock(doc, l1.questions[i], i));
      }
      body.appendChild(stack);
      body.appendChild(el(doc, 'div', 'lf-readonly-hint', l1.readonlyHint));
    } else if (l1.kind === 'notification') {
      if (l1.message) body.appendChild(el(doc, 'div', 'lf-note', l1.message));
      body.appendChild(el(doc, 'div', 'lf-readonly-hint', l1.readonlyHint));
    } else if (l1.kind === 'permission') {
      if (l1.justification) body.appendChild(el(doc, 'div', 'lf-just', l1.justification));
      if (l1.command) body.appendChild(el(doc, 'div', 'lf-cmd', l1.command));
      appendPermissionSuggestions(doc, body, l1.permissionSuggestions);
      body.appendChild(el(doc, 'div', 'lf-readonly-hint', l1.readonlyHint));
    }

  }

  function renderSubagentList(doc, model, handlers) {
    var list = el(doc, 'div', 'lf-subagent-list');
    var children = model.subagents;
    // Each lane follows its parent, at any depth, in served order; a lane whose parent is not listed is listed at the top.
    var byId = new Map();
    children.forEach(function(agent) { if (agent && agent.id != null && !byId.has(agent.id)) byId.set(agent.id, agent); });
    var parentOf = function(agent) { return agent.parentId && agent.parentId !== agent.id ? byId.get(agent.parentId) || null : null; };
    var ordered = [], placed = new Set();
    var place = function(agent) {
      if (placed.has(agent)) return;
      placed.add(agent);
      ordered.push(agent);
      children.forEach(function(other) { if (parentOf(other) === agent) place(other); });
    };
    children.forEach(function(agent) { if (!parentOf(agent)) place(agent); });
    children.forEach(place); // a parent cycle no served tree has: still listed
    for (var i = 0; i < ordered.length; i++) {
      var agent = ordered[i];
      var parentAgent = parentOf(agent);
      var row = el(doc, 'div', parentAgent ? 'lf-subagent-row lf-subagent-nested' : 'lf-subagent-row');
      var disclosure=agent.historyDisclosureSignature||agent.fullPromptSignature;
      if (disclosure)
        childPromptDisclosureKeys.set(row, JSON.stringify([model.taskId, agent.id, disclosure]));
      row.appendChild(el(doc, 'span', 'lf-agent-state lf-agent-state-' + agent.state));
      var content = el(doc, 'div', 'lf-subagent-content');
      var head = el(doc, 'div', 'lf-subagent-head');
      head.appendChild(el(doc, 'span', 'lf-subagent-name', agent.name));
      if (parentAgent) head.appendChild(el(doc, 'span', 'lf-current-meta-text', 'Under ' + parentAgent.name));
      var history = el(doc, 'button', 'lf-history-btn', agent.history ? 'history ▴' : 'history ▾');
      history.setAttribute('type', 'button');
      (function (agentId) {
        history.addEventListener('click', function (e) {
          if (e && e.stopPropagation) e.stopPropagation();
          if (handlers && handlers.onToggleAgentHistory) handlers.onToggleAgentHistory(model.taskId, agentId);
        });
      })(agent.id);
      if (agent.historyAvailable !== false) head.appendChild(history);
      content.appendChild(head);
      content.appendChild(el(doc, 'div', 'lf-subagent-activity', agent.activityText));
      if (agent.elapsedText != null) {
        // Its own attribute, not data-lf-elapsed: the card ticker writes the PARENT's clock into the
        // card's first [data-lf-elapsed]. data-lf-agent names the lane whose served clock it ticks.
        var clock = el(doc, 'div', 'lf-current-meta-text lf-subagent-elapsed', agent.elapsedText);
        clock.setAttribute('data-lf-child-elapsed', '');
        clock.setAttribute('data-lf-agent', agent.id);
        content.appendChild(clock);
      }
      (agent.nativeProgress||[]).forEach(function(text){content.appendChild(el(doc,'div','lf-subagent-activity',text));});
      if (agent.metaText) content.appendChild(el(doc, 'div', 'lf-current-meta-text', agent.metaText));
      if (agent.gate) appendGateBody(doc, content, agent.gate);
      if (agent.history && agent.historyModel) content.appendChild(historySection(doc, agent.historyModel));
      row.appendChild(content);
      list.appendChild(row);
    }
    return list;
  }

  // A served question's multi-select flag: the normalized `multi`, else a source that serves its own
  // native boolean `multiSelect` (Grok's retained question payload). An explicit `multi` always wins.
  function questionIsMulti(q) {
    return !!q && (q.multi === true || (typeof q.multi !== 'boolean' && q.multiSelect === true));
  }

  function questionBlock(doc, q, index) {
    var block = el(doc, 'div', 'lf-qblock');
    var head = el(doc, 'div', 'lf-qhead');
    var headLabel = q.header ? (index + 1) + ' · ' + String(q.header).toUpperCase() : String(index + 1);
    head.appendChild(el(doc, 'span', 'lf-qhead-label', headLabel));
    if (questionIsMulti(q)) head.appendChild(el(doc, 'span', 'lf-multi-badge', 'select all that apply'));
    block.appendChild(head);
    block.appendChild(el(doc, 'div', 'lf-qtext', q.question || ''));
    if (Array.isArray(q.options) && q.options.length) {
      var opts = el(doc, 'div', 'lf-opts');
      for (var i = 0; i < q.options.length; i++) {
        var opt = q.options[i];
        var row = el(doc, 'div', 'lf-opt');
        row.appendChild(el(doc, 'span', 'lf-opt-mark', questionIsMulti(q) ? '□' : '○'));
        var textWrap = el(doc, 'span', 'lf-opt-text');
        textWrap.appendChild(el(doc, 'span', 'lf-opt-label', opt.label || ''));
        if (opt.description) textWrap.appendChild(el(doc, 'span', 'lf-opt-desc', ' — ' + opt.description));
        row.appendChild(textWrap);
        opts.appendChild(row);
      }
      block.appendChild(opts);
    }
    return block;
  }

  /* ---- L2 history ---- */
  function historySection(doc, historyModel, now) {
    var section = el(doc, 'div', 'lf-history');
    var timeline = el(doc, 'div', 'lf-timeline');
    for (var i = 0; i < historyModel.rows.length; i++) {
      timeline.appendChild(historyRow(doc, historyModel.rows[i], now));
    }
    section.appendChild(timeline);
    var foot = historyFoot(doc, historyModel);
    if (foot) section.appendChild(foot);
    return section;
  }

  /** The history foot chip row (model chip + meta), or null when there's nothing to show. */
  function historyFoot(doc, historyModel) {
    if (!historyModel || (!historyModel.footModel && !historyModel.footText)) return null;
    var foot = el(doc, 'div', 'lf-history-foot');
    if (historyModel.footModel) foot.appendChild(el(doc, 'span', 'lf-model-chip', historyModel.footModel));
    if (historyModel.footText) foot.appendChild(el(doc, 'span', 'lf-foot-meta', historyModel.footText));
    return foot;
  }

  /** Stable per-row identity — two rows with the same signature render byte-identically, so the
   * incremental reconciler can leave an unchanged row's DOM node (and its scroll) untouched. */
  function historyRowSig(row) {
    try { return JSON.stringify(row.cicPromptExpires?{...row,cicPromptExpires:null}:row); }
    catch (e) { return String(row && row.kind); }
  }

  /** First DIRECT child of `node` whose class list contains `cls` (works on real DOM + the test
   * shim — both expose `.children` + `.className`, unlike querySelector which the shim lacks). */
  function directChild(node, cls) {
    var kids = node && node.children;
    if (!kids) return null;
    for (var i = 0; i < kids.length; i++) {
      var c = kids[i];
      if (c && String(c.className || '').split(/\s+/).indexOf(cls) !== -1) return c;
    }
    return null;
  }

  function firstDescendant(node, cls) {
    var kids = node && node.children;
    if (!kids) return null;
    for (var i = 0; i < kids.length; i++) {
      var child = kids[i];
      if (child && String(child.className || '').split(/\s+/).indexOf(cls) !== -1) return child;
      var nested = firstDescendant(child, cls);
      if (nested) return nested;
    }
    return null;
  }

  // Keep ownership/source/body signatures private, including on the poll path.
  function childHistoryStructSig(model) {
    return JSON.stringify(model.subagentsOpen?(model.subagents||[]).map(function(a){
      return [a.id,a.history,a.historyDisclosureSignature||a.fullPromptSignature||'',a.historyModel];
    }):[]);
  }

  // Carry only manually opened, unchanged own-child prompt/tool disclosures.
  // Repeated identical rows are ambiguous, so neither can borrow the other's state.
  function forEachOwnedChildDisclosure(card, visit) {
    var list = directChild(card, 'lf-subagent-list');
    if (!list) return;
    for (var i = 0; i < list.children.length; i++) {
      var lane = list.children[i], owner = childPromptDisclosureKeys.get(lane);
      if (!owner) continue;
      var timeline = directChild(firstDescendant(lane, 'lf-history'), 'lf-timeline');
      if (!timeline) continue;
      var counts=Object.create(null);
      for(var row of timeline.children){var sig=row.getAttribute('data-lf-rowsig');counts[sig]=(counts[sig]||0)+1;}
      for (var j = 0; j < timeline.children.length; j++) {
        var prompt = timeline.children[j];
        var classes=String(prompt.className||'').split(/\s+/);
        if(counts[prompt.getAttribute('data-lf-rowsig')]===1&&(classes.includes('lf-h-prompt')||classes.includes('lf-h-chip')))visit(prompt,owner);
      }
    }
  }

  /**
   * Patch the compact primary summary without touching the open history DOM. The card signature
   * guarantees the metadata row's presence is unchanged before this runs.
   */
  function finishedClockTitle(model) {
    return model.metaElapsedTitle || (model.state === 'cancelled'
      ? 'Turn clock when Orchestra observed the cancel' : 'Turn clock when the turn finished');
  }

  function updateCardSummaryInPlace(card, model) {
    var primary = directChild(card, 'lf-primary');
    if (!primary) return false;
    var activity = firstDescendant(primary, 'lf-current-activity');
    var meta = firstDescendant(primary, 'lf-current-meta-text');
    if (!activity) return false;
    if (!!meta !== !!model.metaRestText) return false;
    // An open usage drop-down is patched line by line; a changed line COUNT takes the rebuild path.
    var panel = directChild(card, 'lf-usage-panel');
    var panelLines = model.usageOpen && model.usage ? model.usage.lines : null;
    if (!!panel !== !!panelLines) return false;
    if (panel && panel.children.length !== panelLines.length) return false;
    var finishedClock = firstDescendant(primary, 'lf-current-elapsed');
    if (!!finishedClock !== !!model.metaElapsedText) return false;
    activity.textContent = model.activityText || 'Working';
    if (meta) meta.textContent = model.metaRestText;
    if (finishedClock) {
      finishedClock.textContent = model.metaElapsedText;
      finishedClock.setAttribute('title', finishedClockTitle(model));
    }
    if (meta && model.metaRestTitle) meta.setAttribute('title', model.metaRestTitle);
    else if (meta && meta.removeAttribute) meta.removeAttribute('title');
    if (panel) {
      for (var i = 0; i < panelLines.length; i++) {
        panel.children[i].className = 'lf-usage-line lf-usage-' + panelLines[i].kind;
        panel.children[i].textContent = panelLines[i].text;
        if(panelLines[i].expiresAt)panel.children[i].setAttribute('data-lf-financial-expires',String(panelLines[i].expiresAt));
        else if(panel.children[i].removeAttribute)panel.children[i].removeAttribute('data-lf-financial-expires');
        panel.children[i].setAttribute('title',usageLineTitle(panelLines[i]));
      }
    }
    var childExpiry = model.coworkHubChildExpiresAt || model.coworkHookChildrenExpiresAt;
    if (childExpiry && card.setAttribute)
      card.setAttribute('data-lf-cowork-children-expires', String(childExpiry));
    else if (card.removeAttribute) card.removeAttribute('data-lf-cowork-children-expires');
    if(model.coworkHookCancellationExpiresAt && card.setAttribute)
      card.setAttribute('data-lf-cowork-cancel-expires',String(model.coworkHookCancellationExpiresAt));
    else if(card.removeAttribute)card.removeAttribute('data-lf-cowork-cancel-expires');
    updateBackgroundInPlace(card,model);
    return true;
  }

  function updateBackgroundInPlace(card,model) {
    var panel=directChild(card,'lf-bg-list');
    var owners=new Set();
    for (var mountedRow of Array.from(panel?.children || [])) {
      var mountedJob=mountedCloudBackgroundJobs.get(mountedRow);
      if (!mountedJob) continue;
      var current=model.cloudBackgroundJobIds?.has(mountedJob.id)
        && model.background.find(function (job) { return job.id===mountedJob.id; });
      if (!current) {
        owners.add(mountedJob.owner);
        panel.removeChild(mountedRow);
        continue;
      }
      var doc=card.ownerDocument;
      var name=firstDescendant(mountedRow,'lf-subagent-name');
      var command=firstDescendant(mountedRow,'lf-bg-command');
      var stdout=firstDescendant(mountedRow,'lf-bg-output');
      var description=current.description || 'Background work';
      if (name && name.textContent!==description) name.textContent=description;
      if (command && !current.command) command.parentNode.removeChild(command);
      else if (command && command.textContent!==current.command) command.textContent=current.command;
      else if (!command && current.command && doc) {
        var content=firstDescendant(mountedRow,'lf-subagent-content');
        content.insertBefore(el(doc,'div','lf-bg-command',current.command),stdout || null);
      }
      if (stdout && !current.output) stdout.parentNode.removeChild(stdout);
    }
    for (var owner of owners) {
      var siblings=Array.from(panel.children), index=siblings.indexOf(owner), next=siblings[index+1];
      if (index>=0 && (!next || String(next.className || '').split(/\s+/).includes('lf-indicator-owner'))) panel.removeChild(owner);
    }
    if (owners.size && !panel.children.length) panel.parentNode.removeChild(panel);
    if (owners.size && !model.background.length && !model.indicators?.wakes.length) {
      var emptyToggle=firstDescendant(card,'lf-bg-btn');
      if (emptyToggle) {
        var meta=emptyToggle.parentNode, siblings=Array.from(meta.children), before=siblings[siblings.indexOf(emptyToggle)-1];
        if (before?.className==='lf-current-meta-sep') meta.removeChild(before);
        meta.removeChild(emptyToggle);
      }
    }
    if (model.indicators) {
      var toggle=firstDescendant(card,'lf-bg-btn');
      if(toggle){toggle.textContent=indicatorSummaryText(model.indicators)+' '+(model.backgroundOpen ? '▴' : '▾');toggle.setAttribute('title',indicatorTitle(model.indicators));}
      var grouped=directChild(card,'lf-bg-list');
      if(!grouped)return;
      for(var r=0;r<grouped.children.length;r++){
        var jobRow=grouped.children[r],id=jobRow.getAttribute ? jobRow.getAttribute('data-lf-job') : null;
        var job=id ? model.background.find(function(t){return t.id===id;}) : null;
        if(!job)continue;
        var jobDot=firstDescendant(jobRow,'lf-agent-state'),jobMeta=firstDescendant(jobRow,'lf-bg-meta'),jobOutput=firstDescendant(jobRow,'lf-bg-output');
        if(jobDot)jobDot.className=backgroundRowStateClass(job);
        if(jobMeta)jobMeta.textContent=backgroundRowMetaText(job);
        if(jobOutput && job.output)jobOutput.textContent=streamedOutputText(job.output);
      }
      return;
    }
    var button=firstDescendant(card,'lf-bg-btn');
    if(button){button.textContent=backgroundSummaryText(model.background,model.backgroundSourceStatus)+' '+(model.backgroundOpen ? '▴' : '▾');button.setAttribute('title',backgroundTitle(model.background));}
    var list=directChild(card,'lf-bg-list');
    if(!list || list.children.length !== model.background.length)return;
    for(var i=0;i<model.background.length;i++){
      var t=model.background[i],row=list.children[i],dot=firstDescendant(row,'lf-agent-state'),meta=firstDescendant(row,'lf-bg-meta');
      if(dot)dot.className=backgroundRowStateClass(t);
      if(meta)meta.textContent=backgroundRowMetaText(t);
      var output=firstDescendant(row,'lf-bg-output');
      if(output && t.output)output.textContent=streamedOutputText(t.output);
    }
  }

  /**
   * Reconcile an already-mounted `.lf-history` section against a fresh historyModel WITHOUT tearing
   * it down: unchanged rows keep their exact DOM node (so the user's scroll position and any active
   * scroll gesture survive), only new or genuinely-changed rows are (re)built, trailing rows that
   * disappeared are removed, and the foot is refreshed. This is what lets an open history stay
   * readable while a live agent streams new events every poll.
   */
  function updateHistoryInPlace(doc, section, historyModel, now) {
    var timeline = directChild(section, 'lf-timeline');
    if (!timeline) return false;
    // A reader pinned to the bottom (following live) stays pinned after new rows land; measured
    // before the reconcile mutates heights. Guarded for the test shim, which has no scroll metrics.
    var atBottom =
      typeof section.scrollHeight === 'number' && typeof section.clientHeight === 'number'
        ? section.scrollHeight - section.scrollTop - section.clientHeight <= 4
        : false;
    var rows = (historyModel && historyModel.rows) || [];
    for (var i = 0; i < rows.length; i++) {
      var sig = historyRowSig(rows[i]);
      var node = timeline.children[i];
      if (!node) {
        timeline.appendChild(historyRow(doc, rows[i], now));
      } else if (node.getAttribute) {
        var cic=cicHistoryRows.get(node);
        if ((cic?.signature ?? desktopPromptRowSignatures.get(node) ?? node.getAttribute('data-lf-rowsig')) !== sig
          ||cic&&!cic.renew(rows[i].cicPromptExpires))timeline.replaceChild(historyRow(doc, rows[i], now), node);
      }
    }
    while (timeline.children.length > rows.length) {
      timeline.removeChild(timeline.children[timeline.children.length - 1]);
    }
    var oldFoot = directChild(section, 'lf-history-foot');
    var newFoot = historyFoot(doc, historyModel);
    if (oldFoot && newFoot) section.replaceChild(newFoot, oldFoot);
    else if (oldFoot && !newFoot) section.removeChild(oldFoot);
    else if (!oldFoot && newFoot) section.appendChild(newFoot);
    if (atBottom) section.scrollTop = section.scrollHeight;
    return true;
  }

  function appendPermissionSuggestions(doc, box, suggestions) {
    (suggestions || []).forEach(function (suggestion) {
      var rules = el(doc, 'div', 'lf-permission-rules');
      rules.appendChild(el(doc, 'div', 'lf-permission-rules-label', suggestion.label));
      suggestion.rules.forEach(function (rule) { rules.appendChild(el(doc, 'div', 'lf-gatebox-cmd', rule)); });
      box.appendChild(rules);
    });
  }

  /** A gate row retains the request and its proposed rules after the gate is answered. */
  function appendGateRequest(doc, box, row) {
    if (row.justification) box.appendChild(el(doc, 'div', 'lf-gatebox-just', row.justification));
    if (row.command) box.appendChild(el(doc, 'div', 'lf-gatebox-cmd', row.command));
    appendPermissionSuggestions(doc, box, row.permissionSuggestions);
  }

  function historyRow(doc, row, now=Date.now) {
    var wrap = el(doc, 'div', 'lf-hrow lf-h-' + row.kind);
    if(row.cicPromptExpires){
      // The signature includes the expanded text. Keep it out of DOM attributes.
      wrap.setAttribute('data-lf-cic-prompt-expires',String(row.cicPromptExpires));
    } else if (row.desktopPromptQuery) {
      desktopPromptRowSignatures.set(wrap, historyRowSig(row));
      wrap.setAttribute('data-lf-rowsig', historyRowSig({ ...row, expandedText: undefined }));
    } else if (wrap.setAttribute) wrap.setAttribute('data-lf-rowsig', historyRowSig(row));
    wrap.appendChild(el(doc, 'span', 'lf-hdot lf-hdot-' + row.kind));
    switch (row.kind) {
      case 'prompt':
        var promptLabel=el(doc, 'div', 'lf-hlabel', row.label);
        wrap.appendChild(promptLabel);
        var promptToggle = el(doc, 'button', 'lf-prompt-toggle');
        var promptText = el(doc, 'span', 'lf-htext lf-clamp2', row.text || '');
        var promptCaret = el(doc, 'span', 'lf-prompt-toggle-caret', '⌄');
        promptToggle.setAttribute('type', 'button');
        promptToggle.setAttribute('aria-expanded', 'false');
        promptToggle.setAttribute('aria-label', row.previewOnly ? 'Show prompt preview' : row.contentTruncated ? 'Show captured prompt portion' : 'Show full prompt');
        promptCaret.setAttribute('aria-hidden', 'true');
        promptToggle.appendChild(promptText);
        promptToggle.appendChild(promptCaret);
        var expiryTimer=null;
        var applyPromptDisclosure=function(expand){
          if(expiryTimer!==null){doc.defaultView?.clearTimeout?.(expiryTimer);expiryTimer=null;}
          if(row.cicPromptExpires&&now()>=row.cicPromptExpires){
            row={...row,cicPromptExpires:null,expandedText:undefined,previewOnly:true,contentTruncated:false};
            wrap.removeAttribute?.('data-lf-cic-prompt-expires');
            cicHistoryRows.delete(wrap);
            promptLabel.textContent=row.label.replace(' · captured portion','')+' · preview only';
            expand=false;
          }
          promptToggle.setAttribute('aria-expanded', String(expand));
          promptToggle.setAttribute('aria-label', expand ? 'Collapse prompt' : row.previewOnly ? 'Show prompt preview' : row.contentTruncated ? 'Show captured prompt portion' : 'Show full prompt');
          promptText.textContent=expand&&typeof row.expandedText==='string'?row.expandedText:row.text||'';
          promptText.className = expand ? 'lf-htext' : 'lf-htext lf-clamp2';
          if(expand&&row.cicPromptExpires&&doc.defaultView?.setTimeout){
            expiryTimer=doc.defaultView.setTimeout(function(){applyPromptDisclosure(false);},Math.max(0,row.cicPromptExpires-now()));
          }
        };
        if(row.cicPromptExpires)cicHistoryRows.set(wrap,{signature:historyRowSig(row),renew:function(expires){
          if(now()>=row.cicPromptExpires)return false;
          if(expires!==row.cicPromptExpires){
            row={...row,cicPromptExpires:expires};
            wrap.setAttribute('data-lf-cic-prompt-expires',String(expires));
            applyPromptDisclosure(promptToggle.getAttribute('aria-expanded')==='true');
          }
          return true;
        }});
        promptDisclosureActions.set(wrap,applyPromptDisclosure);
        promptToggle.addEventListener('click', function (e) {
          if (e && e.stopPropagation) e.stopPropagation();
          applyPromptDisclosure(promptToggle.getAttribute('aria-expanded') !== 'true');
        });
        wrap.appendChild(promptToggle);
        break;
      case 'tool': {
        var line = el(doc, 'div', 'lf-htool');
        line.appendChild(el(doc, 'span', 'lf-htool-name', row.name));
        if (row.detail) line.appendChild(el(doc, 'span', 'lf-htool-detail', row.detail));
        if (row.durationText) line.appendChild(el(doc, 'span', 'lf-htool-dur', row.durationText));
        if (row.failed) line.appendChild(el(doc, 'span', 'lf-htool-failed', '× failed'));
        wrap.appendChild(line);
        break;
      }
      case 'chip': {
        if (!row.items || !row.items.length) {
          wrap.appendChild(el(doc, 'div', 'lf-hchip', row.label));
          break;
        }
        // The chip summarizes consecutive calls; its own disclosure lists them (collapsed by default,
        // like a clamped prompt). The open state lives on this row node, which the incremental
        // reconciler keeps while the row is unchanged.
        var chipToggle = el(doc, 'button', 'lf-hchip-toggle');
        var chipItems = el(doc, 'div', 'lf-hchip-items');
        chipToggle.setAttribute('type', 'button');
        chipToggle.setAttribute('aria-expanded', 'false');
        chipToggle.setAttribute('aria-label', 'Show the ' + row.items.length + ' grouped tool calls');
        chipToggle.appendChild(el(doc, 'span', 'lf-hchip', row.label));
        var chipCaret = el(doc, 'span', 'lf-hchip-caret', '⌄');
        chipCaret.setAttribute('aria-hidden', 'true');
        chipToggle.appendChild(chipCaret);
        for (var ci = 0; ci < row.items.length; ci++) {
          var call = row.items[ci];
          var callLine = el(doc, 'div', 'lf-hchip-item');
          callLine.appendChild(el(doc, 'span', 'lf-htool-name', call.name));
          if (call.detail) callLine.appendChild(el(doc, 'span', 'lf-htool-detail', call.detail));
          if (call.durationText) callLine.appendChild(el(doc, 'span', 'lf-htool-dur', call.durationText));
          if (call.failed) callLine.appendChild(el(doc, 'span', 'lf-htool-failed', '× failed'));
          chipItems.appendChild(callLine);
        }
        chipItems.hidden = true;
        chipToggle.addEventListener('click', function (e) {
          if (e && e.stopPropagation) e.stopPropagation();
          var expand = chipToggle.getAttribute('aria-expanded') !== 'true';
          chipToggle.setAttribute('aria-expanded', String(expand));
          chipToggle.setAttribute('aria-label', (expand ? 'Hide the ' : 'Show the ') + row.items.length + ' grouped tool calls');
          chipItems.hidden = !expand;
        });
        wrap.appendChild(chipToggle);
        wrap.appendChild(chipItems);
        break;
      }
      case 'cancelled':
        wrap.appendChild(el(doc, 'div', 'lf-hcancelled', row.label));
        break;
      case 'gate-answered': {
        var box = el(doc, 'div', 'lf-gatebox');
        box.appendChild(el(doc, 'div', 'lf-gatebox-label', row.label));
        appendGateRequest(doc, box, row);
        if (row.pairs) {
          for (var p = 0; p < row.pairs.length; p++) {
            var pairRow = el(doc, 'div', 'lf-answer-row');
            pairRow.appendChild(el(doc, 'span', 'lf-answer-q', row.pairs[p].header + ' →'));
            pairRow.appendChild(el(doc, 'span', 'lf-answer-a', row.pairs[p].answer));
            box.appendChild(pairRow);
          }
        } else {
          box.appendChild(el(doc, 'div', 'lf-answer-none', 'answered — resumed'));
        }
        wrap.appendChild(box);
        break;
      }
      case 'gate-open': {
        var obox = el(doc, 'div', 'lf-gatebox');
        obox.appendChild(el(doc, 'div', 'lf-gatebox-label', row.label));
        if (row.text) obox.appendChild(el(doc, 'div', 'lf-gatebox-text', row.text));
        appendGateRequest(doc, obox, row);
        wrap.appendChild(obox);
        break;
      }
      case 'resumed':
        wrap.appendChild(el(doc, 'div', 'lf-hresumed', row.text));
        break;
      case 'retained-question': {
        var questionBox = el(doc, 'div', 'lf-gatebox');
        questionBox.appendChild(el(doc, 'div', 'lf-gatebox-label', row.label));
        questionBox.appendChild(el(doc, 'div', 'lf-gatebox-text', row.question.question));
        var choices = el(doc, 'ul', 'lf-gatebox-text');
        for (var opt of row.question.options || []) choices.appendChild(el(doc, 'li', '', opt.label));
        questionBox.appendChild(choices);
        wrap.appendChild(questionBox);
        break;
      }
      case 'note':
        var noteMessage = el(doc, 'div', 'lf-hnote lf-markdown');
        renderMarkdownInto(doc, noteMessage, row.text || '');
        wrap.appendChild(noteMessage);
        if (row.timeText) wrap.appendChild(el(doc, 'div', 'lf-htime', row.timeText));
        break;
      case 'todo':
        wrap.appendChild(el(doc, 'div', 'lf-htodo', row.text));
        break;
      case 'stop': {
        // Stop cards show WHY in full — upstream owns the bounded payload; the UI does not re-clamp.
        var sbox = el(doc, 'div', 'lf-stopbox');
        sbox.appendChild(el(doc, 'div', 'lf-stopbox-label', row.label));
        if (row.text) {
          var stopMessage = el(doc, 'div', 'lf-stopbox-text lf-markdown');
          renderMarkdownInto(doc, stopMessage, row.text);
          sbox.appendChild(stopMessage);
        }
        wrap.appendChild(sbox);
        break;
      }
      case 'turn':
        wrap.appendChild(el(doc, 'div', 'lf-turn-label', row.label || 'Generation'));
        break;
      default:
        break;
    }
    return wrap;
  }

  /* ------------------------------------------------------------------ browser controller */

  /**
   * The app.js glue. Everything below touches the real DOM/network and is exercised by the
   * visual checks (the pure layer above carries the unit tests).
   *
   * init({ getProject, rerenderPane, isTaskProgressHidden, taskListEl, documentRef?, storage?,
   *        fetchJson?, derive?, now? })
   */
  function createController() {
    var glue = null;
    var doc = null;
    var storage = null;
    var fetchJson = null;
    var derive = null;
    var now = function () { return Date.now(); };
    var store = createFeedStore();
    var uiState = new Map(); // taskId → { expanded, history, fullHistory, subagents, agentHistory }
    var pollInFlight = false;
    var tickerId = null;
    var desktopTextConsent = null, desktopTextGeneration = 0;

    function isDesktopCloudTask(task) {
      var watch=taskLiveBinding(task);return !!watch&&watch.kind==='ide_agent'&&watch.execution_mode==='cloud'
        && (watch.provider==='claude'&&['claude-code-desktop-cloud','claude-cloud-cowork'].indexOf(watch.surface)>=0
          ||watch.provider==='claude_cowork'&&['desktop','cowork','claude-cloud-cowork'].indexOf(watch.surface)>=0);
    }
    function desktopRow(id,row) {
      var tasks=glue&&glue.getDesktopCloudTasks?glue.getDesktopCloudTasks():glue&&glue.getProject?glue.getProject()?.tasks:[];
      return (Array.isArray(tasks)&&tasks.some(function(t){return t.id===id&&isDesktopCloudTask(t);}))
        ||row&&row.current_native_child_permission_observation?.source==='native-claude-cloud-current-child-permission-observation'
        ||row?.lifecycle?.source_kind === 'claude-hub-native-disk-tree'
        ||row?.code_cache_source?.source_kind==='claude-code-cloud-native-cache'
          && (row.code_cache_source.native_monitor?.contract==='native-code-monitor-current-census-v1'
            || Array.isArray(row.code_cache_source.background_tasks) && row.code_cache_source.background_tasks.some(cloudShellJob))
        ||row&&['claude','claude_cowork'].indexOf(row.provider)>=0&&['claude-code-desktop-cloud','claude-cloud-cowork'].indexOf(row.surface)>=0;
    }
    function setDesktopCloudTextConsent(enabled) {
      enabled=enabled===true;if(desktopTextConsent===enabled)return;
      desktopTextConsent=enabled;desktopTextGeneration++;
      if(!enabled){var changed=store.stripDesktopText(desktopRow);changed.forEach(function(id){uiFor(id).hubHistory=null;rerenderTask(id);});}
    }

    function init(options) {
      glue = options || {};
      doc = glue.documentRef || (typeof document !== 'undefined' ? document : null);
      storage = glue.storage || (typeof localStorage !== 'undefined' ? localStorage : null);
      derive = glue.derive || (typeof window !== 'undefined' && window.LiveFeedDerive) || null;
      if (glue.now) now = glue.now;
      fetchJson =
        glue.fetchJson ||
        function (url) {
          return fetch(url).then(function (res) {
            if (!res.ok) throw new Error('live-feed ' + res.status);
            return res.json();
          });
        };
    }

    function isLive(project) {
      if (!project) return false;
      return readLiveMode(storage, project.id) === 'live';
    }

    function setMode(project, mode) {
      if (!project) return;
      writeLiveMode(storage, project.id, mode);
      if (mode !== 'live') {
        store.clear();
        uiState.clear();
      }
      if (glue && glue.rerenderPane) glue.rerenderPane();
      if (mode === 'live') pollTick();
    }

    /**
     * Called from renderPane: scope the narrow-reflow container class and run/stop the 1s count-up
     * ticker. The mode is toggled from the Edit-project form (per project); pass null when no
     * project is shown.
     */
    function applyPaneState(project) {
      var live = !!project && isLive(project);
      if (glue && glue.taskListEl) glue.taskListEl.classList.toggle('live-mode', live);
      if (live) {
        startTicker();
        // Cold start (page load / project switch into live): don't sit blank until the next 2s
        // tick — fetch now. The in-flight guard + store size keep this a one-shot.
        if (store.size() === 0) pollTick();
      } else {
        stopTicker();
      }
    }

    function uiFor(taskId) {
      var ui = uiState.get(taskId);
      if (!ui) {
        ui = { expanded: false, history: false, fullHistory: false, subagents: false, usage: false, background:false, agentHistory: {} };
        uiState.set(taskId, ui);
      }
      return ui;
    }

    function cellModel(task) {
      var ui = uiFor(task.id), model = buildCellModel(task, store.entry(task.id), ui, now(), derive);
      if (ui.hubHistory && (!model || ui.hubHistory.key !== model.hubHistoryKey)) ui.hubHistory = null;
      return model;
    }

    /**
     * An expanded card whose current turn has no events, on a task with earlier turns (the ring numbers
     * its first turn 1), learns whether those turns are retained through one `history=thread` read per
     * turn (the default poll carries no thread history), so its history control can appear for retained
     * content (a Codex Cloud task whose only note is turn 1's).
     */
    function needsRetainedHistoryProbe(taskId, ui) {
      if (!ui || !ui.expanded || ui.fullHistory) return false;
      var entry = store.entry(taskId);
      var project = glue && glue.getProject && glue.getProject();
      var task = project && (project.tasks || []).find(function (task) { return task.id === taskId; });
      var watch = taskLiveBinding(task);
      var cic = watch && watch.kind === 'browser_chat' && watch.provider === 'claude' && watch.surface === 'cic'
        && (!watch.source || watch.source === 'local') && !watch.host && !watch.remote_host && watch.stream_optin === true;
      return !!entry && Array.isArray(entry.events) && entry.events.length === 0
        && typeof entry.turn_id === 'number'
        && (cic ? ui.historyProbedCicHead !== entry.head_seq : entry.turn_id > 1 && ui.historyProbedTurn !== entry.turn_id);
    }

    var handlers = {
      now: function () { return now(); },
      onToggleExpand: function (taskId) { toggleExpand(taskId); },
      onToggleHistory: function (taskId) {
        var ui = uiFor(taskId);
        ui.history = !ui.history;
        if (ui.history) ui.expanded = true;
        rerenderTask(taskId);
      },
      onToggleFullHistory: function (taskId) {
        var ui = uiFor(taskId);
        ui.fullHistory = !ui.fullHistory;
        ui.history = true;
        ui.expanded = true;
        if (ui.fullHistory) pollTick(true);
        rerenderTask(taskId);
      },
      onToggleSubagents: function (taskId) {
        var ui = uiFor(taskId);
        ui.subagents = !ui.subagents;
        rerenderTask(taskId);
      },
      onRefreshDesktopAccount: async function (taskId) {
        if (!glue?.refreshDesktopAccount || !await glue.refreshDesktopAccount(taskId)) return;
        uiFor(taskId).usage = true;
        pollTick();
      },
      onToggleUsage: function (taskId) {
        var ui = uiFor(taskId);
        ui.usage = !ui.usage;
        rerenderTask(taskId);
      },
      onToggleBackground:function(taskId){var ui=uiFor(taskId);ui.background=!ui.background;rerenderTask(taskId);},
      onToggleAgentHistory: function (taskId, agentId) {
        var ui = uiFor(taskId);
        ui.agentHistory[agentId] = !ui.agentHistory[agentId];
        rerenderTask(taskId);
      },
      onOpenTracking: function (taskId) {
        if (glue && glue.openTracking) glue.openTracking(taskId);
      },
      onOrdinaryContentConsent: function(taskId, enabled, binding, birth) {
        if (glue && glue.setOrdinaryContentConsent) glue.setOrdinaryContentConsent(taskId, enabled, binding, birth);
      },
      onDesktopCoworkContentConsent: function(taskId, enabled, sessionId, linkedAt) {
        if (glue && glue.setDesktopCoworkContentConsent)
          glue.setDesktopCoworkContentConsent(taskId, enabled, sessionId, linkedAt);
      },
      onHubContentConsent: function(taskId, enabled, binding) {
        if (glue && glue.setHubContentConsent) glue.setHubContentConsent(taskId, enabled, binding);
      },
      onHubHistoryToggle: function(taskId, key, open) {
        var found = findTask(taskId), model = found.task && cellModel(found.task);
        if (key && model && model.hubHistoryKey === key) uiFor(taskId).hubHistory = { key:key, open:open === true };
      },
      onToggleHideProgress: function (taskId) {
        if (glue && glue.toggleHideProgress) glue.toggleHideProgress(taskId);
      }
    };

    function toggleExpand(taskId) {
      var ui = uiFor(taskId);
      ui.expanded = !ui.expanded;
      if (!ui.expanded) {
        ui.history = false;
        ui.fullHistory = false;
        ui.subagents = false;
        ui.usage = false;
        ui.background = false;
      }
      rerenderTask(taskId);
      if (needsRetainedHistoryProbe(taskId, ui)) pollTick(true);
    }

    // The collapsed row's own segment on the pill (a click opens the card with its indicators). The grouped routes
    // (groupedIndicatorRoute) state one total for background work and, in a segment of its own, the soonest wake-up with the number
    // scheduled; every other route keeps its one background segment.
    function syncIndicatorSegment(pill, task, className, text, title) {
      var segment=pill.querySelector('.'+className);
      if(!text){if(segment && segment.parentNode)segment.parentNode.removeChild(segment);return;}
      if(!segment){
        segment=runningSegmentEl(pill,task,className);
      }
      setRunningSegment(doc,segment,text,className==='lf-pill-running' && /^\d+ running/.test(text));
      if(!segment.lfHover && segment.getAttribute('title') !== title)segment.setAttribute('title',title);
    }

    // A pill segment for background work or wake-ups: a click opens the card with the list open; hovering lists them in a
    // hover card (attachBackgroundHover), which replaces the plain title where it is available.
    function runningSegmentEl(pill, task, className) {
      var segment=el(doc,'span',className);
      segment.addEventListener('click',function(e){
        if(e && e.stopPropagation)e.stopPropagation();
        if(typeof HoverCard !== 'undefined')HoverCard.hide();
        var ui=uiFor(task.id);ui.expanded=true;ui.background=true;rerenderTask(task.id);
      });
      segment.lfHover=attachBackgroundHover(doc,segment,function(){
        return buildCellModel(task,store.entry(task.id),uiFor(task.id),now(),derive);
      },'Click to open the list in the card');
      var caret=pill.querySelector('.lf-pill-caret');
      pill.insertBefore(segment,caret || null);
      return segment;
    }

    function syncBackgroundSegment(pill, task, model) {
      if(!pill || !pill.querySelector) return;
      if(model.indicators){
        var title=indicatorTitle(model.indicators);
        syncIndicatorSegment(pill,task,'lf-pill-running',model.indicators.backgroundText,title);
        syncIndicatorSegment(pill,task,'lf-pill-scheduled',model.indicators.wakeText,title);
        return;
      }
      if (codeCloudOpenWorkerBinding(taskLiveBinding(task))) syncIndicatorSegment(pill,task,'lf-pill-scheduled','','');
      var segment=pill.querySelector('.lf-pill-running');
      if(!model.background.length && !['pending','unavailable'].includes(model.backgroundSourceStatus)){if(segment && segment.parentNode)segment.parentNode.removeChild(segment);return;}
      if(!segment){
        segment=runningSegmentEl(pill,task,'lf-pill-running');
      }
      var summary=backgroundSummaryText(model.background,model.backgroundSourceStatus),title=backgroundTitle(model.background);
      setRunningSegment(doc,segment,summary,model.background.some(function(t){return t.confirmed;}));
      if(!segment.lfHover && segment.getAttribute('title') !== title)segment.setAttribute('title',title);
    }

    function syncCoworkHubPill(pill, task, model) {
      if (!pill || !isClaudeHubRoute(taskLiveBinding(task))) return;
      var label = pill.querySelector?.('.pill-label');
      if (!label) return;
      var working = model.state === 'working', done = model.state === 'done';
      var status = working ? 'working' : done ? 'done' : 'not traceable';
      if (label.textContent !== status) label.textContent = status;
      pill.classList.toggle('monitor', !working && !done);
      pill.classList.toggle('watching', working);
      pill.classList.toggle('finished', done);
      pill.title = working ? 'Cowork sub-agent is working.' : done ? 'Cowork sub-agent finished.'
        : 'Current Cowork activity is not traceable. Conversation history may be available.';
      if (model.coworkHubChildExpiresAt)
        pill.setAttribute('data-lf-hub-child-expires', String(model.coworkHubChildExpiresAt));
      else pill.removeAttribute('data-lf-hub-child-expires');
    }

    // Task and live-feed polls may arrive in either order. Reconcile the working
    // timer independently of app.js rebuilding the standard status pill.
    function syncPillTimer(pill, task, model, bodySide) {
      if (!pill) return;
      var entry = store.entry(task.id);
      var pausedOrFinished = !task.watch_tracking && !task.cursor_tracking &&
        !!(task.paused_watch_tracking || task.watch_finished || task.completed_watch_tracking);
      var show = !pausedOrFinished && entry && entry.state === 'working' &&
        model.state === 'working' && model.chipTimerText != null;
      var timer = pill.querySelector ? pill.querySelector('.lf-pill-timer') : null;
      if (!show) {
        if (timer && timer.parentNode) timer.parentNode.removeChild(timer);
        return;
      }
      var body = bodySide || (pill.querySelector && pill.querySelector('.lf-pill-body'));
      if (!body) return;
      if (!timer) {
        timer = el(doc, 'span', 'lf-pill-timer');
        var text = el(doc, 'span', 'lf-pill-time');
        text.setAttribute('data-lf-elapsed', '');
        if (text.dataset) text.dataset.lfTask = task.id;
        else text.setAttribute('data-lf-task', task.id);
        timer.appendChild(text);
        body.appendChild(timer);
      }
      var value = timer.querySelector ? timer.querySelector('.lf-pill-time') : text;
      if (value && value.textContent !== model.chipTimerText) value.textContent = model.chipTimerText;
    }

    // The cancelled pill's hover text names the stated stop reason. app.js owns the pill and its own hover text: the
    // first override keeps that text in data-lf-app-title, and a pill whose served turn no longer states a reason (a
    // user's cancel of a later turn, served by a poll that does not rebuild the pill) gets app.js's text back.
    function syncPillStopReason(pillEl, model) {
      if (!pillEl || !pillEl.setAttribute || !pillEl.getAttribute) return;
      var cls = ' ' + String(pillEl.className || '') + ' ';
      var reason = model && model.state === 'cancelled' && model.stopReasonText && cls.indexOf(' cancelled ') !== -1
        ? model.stopReasonText : null;
      var appTitle = pillEl.getAttribute('data-lf-app-title');
      if (reason) {
        if (appTitle == null) pillEl.setAttribute('data-lf-app-title', pillEl.getAttribute('title') || '');
        var title = 'Stopped: ' + reason + '. Click to open working; \u2318-click to hide progress; right-click to dismiss.';
        if (pillEl.getAttribute('title') !== title) pillEl.setAttribute('title', title);
        return;
      }
      if (appTitle == null) return;
      if (appTitle) pillEl.setAttribute('title', appTitle);
      else if (pillEl.removeAttribute) pillEl.removeAttribute('title');
      if (pillEl.removeAttribute) pillEl.removeAttribute('data-lf-app-title');
    }

    /**
     * Decorate the STANDARD monitor pill (built by app.js) with the live additions: a caret that
     * toggles the inline live-feed card, and — while working — a live timer (M:SS, ticked in place).
     * Both are appended INSIDE the pill button so it stays the same size. The caret stops
     * propagation so clicking it toggles the feed instead of opening the pill's tracking picker.
     * No-op for untracked tasks. app.js calls this in live mode for non-hidden tracked rows.
     */
    function decoratePill(pillEl, project, task) {
      if (!pillEl || !task || !taskLiveBinding(task)) return;
      var model = cellModel(task);
      if (!model) return;
      // Split the existing button into two generous visual hit zones. The left side retains the
      // pill's own click handler (tracking picker); the right side stops propagation and opens feed.
      var bodySide = el(doc, 'span', 'lf-pill-body');
      while (pillEl.firstChild) bodySide.appendChild(pillEl.firstChild);
      pillEl.appendChild(bodySide);
      if (pillEl.classList && pillEl.classList.add) pillEl.classList.add('lf-split-pill');
      else pillEl.className = (pillEl.className ? pillEl.className + ' ' : '') + 'lf-split-pill';
      syncCoworkHubPill(pillEl, task, model);
      syncPillTimer(pillEl, task, model, bodySide);
      syncPillStopReason(pillEl, model);
      // Caret — toggles the live-feed card. A span (the pill is already a <button>); its click
      // stops propagation so the pill's own click (tracking picker) doesn't also fire.
      var caret = el(doc, 'span', 'lf-pill-caret' + (uiFor(task.id).expanded ? ' open' : ''));
      caret.setAttribute('data-testid','lf-toggle-'+task.id);
      if (caret.setAttribute) caret.setAttribute('title', uiFor(task.id).expanded ? 'Hide the live feed' : 'Show the live feed');
      if ('innerHTML' in caret) caret.innerHTML = CHEVRON_SVG;
      caret.addEventListener('click', function (e) {
        if (e && e.stopPropagation) e.stopPropagation();
        toggleExpand(task.id);
      });
      pillEl.appendChild(caret);
      syncBackgroundSegment(pillEl,task,model);
    }

    /**
     * Build the expanded live-feed card, or null when this task isn't expanded (or untracked). The
     * card drops UNDER the task row; app.js appends it after the row content so it wraps full-width.
     */
    function buildCard(project, task) {
      if (!task || !taskLiveBinding(task)) return null;
      var ui = uiFor(task.id);
      if (!ui.expanded) return null;
      var model = cellModel(task);
      if (!model) return null;
      var card = doc.createElement('div');
      renderCardInto(doc, card, model, handlers);
      // An open history always STARTS at the bottom — the latest thing that happened. The card
      // isn't attached yet (app.js appends it after this returns), and scrollHeight is 0 until it
      // is, so the pin lands on the next tick.
      var win = (doc && doc.defaultView) || (typeof window !== 'undefined' ? window : null);
      if (win && typeof win.setTimeout === 'function') {
        win.setTimeout(function () {
          var history = card.querySelector ? card.querySelector('.lf-history') : null;
          if (history && history.isConnected) history.scrollTop = history.scrollHeight;
        }, 0);
      }
      return card;
    }

    function findTask(taskId) {
      var project = glue && glue.getProject && glue.getProject();
      if (!project) return { project: null, task: null };
      var tasks = project.tasks || [];
      for (var i = 0; i < tasks.length; i++) {
        if (tasks[i].id === taskId) return { project: project, task: tasks[i] };
      }
      return { project: project, task: null };
    }

    /**
     * Re-render ONE task's live surface in place (the poll path never rebuilds the whole list): the
     * expanded card is created/updated when the task is expanded and removed when collapsed, and the
     * pill's caret open-state is synced. The pill itself is owned by app.js (rebuilt on /api/state
     * refresh). The card's open history is reconciled in place so its scroll survives.
     */
    function rerenderTask(taskId) {
      if (!doc || !doc.querySelector) return;
      var found = findTask(taskId);
      if (!found.project || !isLive(found.project)) return;
      var li = doc.querySelector('.task-item[data-id="' + taskId + '"]');
      if (!li) return;
      var task = found.task;
      if (!task || !taskLiveBinding(task)) return;
      if (glue.isTaskProgressHidden && glue.isTaskProgressHidden(taskId)) return; // hidden beats live
      var model = cellModel(task);
      if (!model) return;
      var main = li.querySelector('.task-item-main');

      // Sync the pill caret's open state (the pill is owned by app.js; here we just flip the class).
      var pillCaret = li.querySelector('.lf-pill-caret');
      if (pillCaret && pillCaret.classList) pillCaret.classList.toggle('open', model.level >= 1);
      if (pillCaret && pillCaret.setAttribute) pillCaret.setAttribute('title', model.level >= 1 ? 'Hide the live feed' : 'Show the live feed');
      var pill = li.querySelector('.lf-split-pill');
      syncCoworkHubPill(pill, task, model);
      syncBackgroundSegment(pill,task,model);
      syncPillTimer(pill,task,model);
      syncPillStopReason(pill, model);

      // Card — only while expanded; dropped when the caret collapses.
      var card = li.querySelector('.task-live-card');
      if (model.level < 1) {
        if (card && card.parentNode) card.parentNode.removeChild(card);
        return;
      }
      if (!card && main) {
        card = doc.createElement('div');
        main.appendChild(card);
      }
      if (!card) return;
      // Incremental poll patch. renderCardInto does `card.textContent = ''` + a full rebuild of
      // every child, INCLUDING the open L2 history. A live agent lands in `changed` on nearly every
      // 2s poll, so a full rebuild each tick tears the open history down and recreates it — that is
      // the "keeps refreshing / can't scroll" bug: the teardown flashes and interrupts any in-flight
      // scroll gesture (restoring scrollTop afterward is not enough). So when the history is open AND
      // the card's overall structure is unchanged (same state/gate), skip the destructive rebuild and
      // reconcile only the history ROWS in place — untouched rows keep their DOM node (scroll +
      // gesture preserved). The 1s ticker keeps the register/elapsed counters live independently.
      if (
        card.getAttribute &&
        model.history &&
        model.historyModel &&
        childHistoryStructSigs.get(card) === childHistoryStructSig(model) &&
        (model.hubContentConsent && model.hubContentConsent.hook === true
          ? hookCardStructSigs.get(card) : card.getAttribute('data-lf-struct')) === cellStructSig(model)
      ) {
        var openSection = card.querySelector ? card.querySelector('.lf-history') : null;
        if (openSection && updateCardSummaryInPlace(card, model)) {
          updateHistoryInPlace(doc, openSection, model.historyModel, handlers.now);
          return;
        }
      }
      // Full rebuild path (first open, a state transition, or history closed). Preserve the history
      // scroll offset across the one-off rebuild; if the user was pinned to the bottom (following
      // live), keep them pinned.
      var prevHistory = card.querySelector ? card.querySelector('.lf-history') : null;
      var prevScrollTop = prevHistory ? prevHistory.scrollTop : 0;
      var prevAtBottom = prevHistory
        ? (prevHistory.scrollHeight - prevHistory.scrollTop - prevHistory.clientHeight) <= 4
        : false;
      renderCardInto(doc, card, model, handlers);
      var newHistory = card.querySelector ? card.querySelector('.lf-history') : null;
      if (newHistory) {
        // A just-opened history STARTS at the bottom — the latest thing that happened. A rebuilt
        // one keeps the reader's place, and keeps following if they were pinned to the bottom.
        newHistory.scrollTop = !prevHistory || prevAtBottom ? newHistory.scrollHeight : prevScrollTop;
      }
    }

    function expireCicPromptDisclosures(nowMs) {
      for(var prompt of doc?.querySelectorAll?.('[data-lf-cic-prompt-expires]')||[]){
        if(nowMs>=Number(prompt.getAttribute('data-lf-cic-prompt-expires')))promptDisclosureActions.get(prompt)?.(false);
      }
    }

    /**
     * The 2s poll piggyback (called from startLinkedWaitingRefresh's tick). Live mode only;
     * delta cursor via ?since; endpoint failure ⇒ cells quietly show nothing new.
     */
    function pollTick(forceThreadHistory) {
      var project = glue && glue.getProject && glue.getProject();
      if (!project || !isLive(project) || !projectHasTrackedTasks(project)) return Promise.resolve();
      if (pollInFlight) return Promise.resolve();
      pollInFlight = true;
      var requestDesktopGeneration=desktopTextGeneration;
      var url = '/api/projects/' + encodeURIComponent(project.id) + '/live-feed';
      var since = store.sinceParam();
      var params = [];
      if (since) params.push('since=' + encodeURIComponent(JSON.stringify(since)));
      var needsThreadHistory = !!forceThreadHistory;
      uiState.forEach(function (ui, taskId) {
        if (ui && (ui.fullHistory || needsRetainedHistoryProbe(taskId, ui))) needsThreadHistory = true;
      });
      if (needsThreadHistory) params.push('history=thread');
      if (params.length) url += '?' + params.join('&');
      var requestStartedAt=now();
      return fetchJson(url)
        .then(function (payload) {
          // Endpoint failures above are quiet (cells keep what they have); a CLIENT bug in
          // apply/render must not hide behind the same catch — surface it on the console
          // (never in the pane) and keep the poll loop alive.
          try {
            if(desktopTextConsent!==true||requestDesktopGeneration!==desktopTextGeneration){payload=Object.assign({},payload,{tasks:Array.isArray(payload&&payload.tasks)?payload.tasks.map(function(row){return row&&desktopRow(row.task_id,row)?withoutDesktopText(row):row;}):[]});}
            // A thread read answers every open card's retained-history question for the turn it served.
            if (needsThreadHistory && payload && Array.isArray(payload.tasks)) {
              payload.tasks.forEach(function (row) {
                var probed = row && uiState.get(row.task_id);
                if (probed) { probed.historyProbedTurn = row.turn_id; probed.historyProbedCicHead = row.head_seq; }
              });
            }
            var result = store.applyResponse(payload, now(), requestStartedAt);
            for (var i = 0; i < result.changed.length; i++) rerenderTask(result.changed[i]);
          } catch (err) {
            if (typeof console !== 'undefined' && console.error) console.error('live-feed apply failed', err);
          }
        })
        .catch(function () { expireCicPromptDisclosures(now()); })
        .then(function () { pollInFlight = false; });
    }

    /* 1s display ticker: count-ups (elapsed / waiting) + the register hold, without rebuilding
     * cell structure. Runs only while live mode is on. */
    function startTicker() {
      if (tickerId != null || !doc) return;
      tickerId = setInterval(tickCells, 1000);
    }

    function stopTicker() {
      if (tickerId != null) {
        clearInterval(tickerId);
        tickerId = null;
      }
    }

    function tickCells() {
      if (!doc || !doc.querySelectorAll) return;
      var project = glue && glue.getProject && glue.getProject();
      if (!project || !isLive(project)) return;
      var nowMs = now();

      expireCicPromptDisclosures(nowMs);
      // Update source freshness locally even when the feed poll fails.
      (project.tasks || []).forEach(function(task){
        var li=doc.querySelector ? doc.querySelector('.task-item[data-id="'+task.id+'"]') : null;
        var entry=store.entry(task.id);
        var hubPill = li?.querySelector('[data-lf-hub-child-expires]');
        if (hubPill) {
          var watch = taskLiveBinding(task);
          var history = retainedClaudeHubHistory(task, entry?.retained_claude_hub_history, nowMs);
          if (!currentClaudeHubChild(task, watch, entry, history, nowMs)) {
            rerenderTask(task.id);
            return;
          }
        }
        if (li && isCloudSchedule(entry?.lifecycle?.native_schedules?.source)
          && !currentCloudSchedule(task,taskLiveBinding(task),entry,entry.lifecycle.native_schedules,nowMs)) {
          rerenderTask(task.id);
          return;
        }
        if(li && entry && entry.lifecycle && (entry.lifecycle.background_tasks && entry.lifecycle.background_tasks.length
          || entry.code_cache_source?.native_monitor?.contract==='native-code-monitor-current-census-v1'
          || groupedIndicatorRoute(taskLiveBinding(task)) && entry.lifecycle.native_schedules && Array.isArray(entry.lifecycle.native_schedules.tasks) && entry.lifecycle.native_schedules.tasks.length)){var backgroundModel=buildCellModel(task,entry,uiFor(task.id),nowMs,derive);if(backgroundModel){syncBackgroundSegment(li.querySelector('.lf-split-pill'),task,backgroundModel);var backgroundCard=li.querySelector('.task-live-card');if(backgroundCard)updateBackgroundInPlace(backgroundCard,backgroundModel);}}
      });
      var financial=doc.querySelectorAll('[data-lf-financial-expires]');
      for(var f=0;f<financial.length;f++){if(Number(financial[f].getAttribute('data-lf-financial-expires')) <= nowMs && financial[f].parentNode)financial[f].parentNode.removeChild(financial[f]);}

      // Standalone pill timers (working state) — count the elapsed clock up in place.
      var pillTimers = doc.querySelectorAll('.lf-pill-time[data-lf-task][data-lf-elapsed]');
      for (var p = 0; p < pillTimers.length; p++) {
        var pt = pillTimers[p];
        var pentry = store.entry(pt.getAttribute('data-lf-task'));
        var pbase = pentry ? pillBaselineMs(pentry.lifecycle) : null;
        if (pentry && pentry.state === 'working' && pbase != null) {
          pt.textContent = formatClock(pbase + Math.max(0, nowMs - pentry.received_at));
        }
      }

      var cells = doc.querySelectorAll('.task-live-card[data-lf-task]');
      for (var i = 0; i < cells.length; i++) {
        var cell = cells[i];
        var taskId = cell.getAttribute('data-lf-task');
        var childExpiry = cell.getAttribute('data-lf-cowork-children-expires');
        if (childExpiry != null && (!Number.isFinite(Number(childExpiry)) || nowMs >= Number(childExpiry))) {
          rerenderTask(taskId);
          continue;
        }
        var cancelExpiry=cell.getAttribute('data-lf-cowork-cancel-expires');
        if(cancelExpiry!=null&&(!Number.isFinite(Number(cancelExpiry))||nowMs>=Number(cancelExpiry))){
          rerenderTask(taskId);continue;
        }
        // A failed/offline poll must not keep this source-authorized panel
        // visible after its lease. Remove only the expired historical panel.
        var hubPanel=cell.querySelector('[data-lf-hub-history-expires]');
        if(hubPanel){var hubExpiry=Number(hubPanel.getAttribute('data-lf-hub-history-expires'));
          if(!Number.isFinite(hubExpiry)||nowMs>=hubExpiry){uiFor(taskId).hubHistory=null;if(hubPanel.parentNode)hubPanel.parentNode.removeChild(hubPanel);}}
        var pluginWindowPanel = cell.querySelector('[data-lf-plugin-window-expires]');
        if (pluginWindowPanel) {
          var pluginWindowExpiry = Number(pluginWindowPanel.getAttribute('data-lf-plugin-window-expires'));
          if ((!Number.isFinite(pluginWindowExpiry) || pluginWindowExpiry <= nowMs) && pluginWindowPanel.parentNode)
            pluginWindowPanel.parentNode.removeChild(pluginWindowPanel);
        }
        var visibleQuotaPanel=cell.querySelector('[data-lf-code-visible-quota-expires]');
        if(visibleQuotaPanel){var quotaExpiry=Number(visibleQuotaPanel.getAttribute('data-lf-code-visible-quota-expires'));
          if((!Number.isFinite(quotaExpiry)||nowMs>=quotaExpiry)&&visibleQuotaPanel.parentNode)visibleQuotaPanel.parentNode.removeChild(visibleQuotaPanel);}
        var currentPermissionPanel=cell.querySelector('[data-lf-current-native-permission-expires]');
        if(currentPermissionPanel){var currentPermissionExpiry=Number(currentPermissionPanel.getAttribute('data-lf-current-native-permission-expires'));
          if((!Number.isFinite(currentPermissionExpiry)||nowMs>=currentPermissionExpiry)&&currentPermissionPanel.parentNode)currentPermissionPanel.parentNode.removeChild(currentPermissionPanel);}
        var codePermissionPanel = cell.querySelector('[data-lf-code-permission-expires]');
        if (codePermissionPanel) {
          var codePermissionExpiry = Number(codePermissionPanel.getAttribute('data-lf-code-permission-expires'));
          if ((!Number.isFinite(codePermissionExpiry) || nowMs >= codePermissionExpiry) && codePermissionPanel.parentNode)
            codePermissionPanel.parentNode.removeChild(codePermissionPanel);
        }
        for(var bi=0;bi<32;bi++){var browserBodyPanel=cell.querySelector('[data-lf-browser-cowork-body-expires]');if(!browserBodyPanel)break;
          var browserBodyExpiry=Number(browserBodyPanel.getAttribute('data-lf-browser-cowork-body-expires'));
          if((!Number.isFinite(browserBodyExpiry)||nowMs>=browserBodyExpiry)&&browserBodyPanel.parentNode)browserBodyPanel.parentNode.removeChild(browserBodyPanel);else break;}
        var entry = store.entry(taskId);
        if (!entry) continue;
        // elapsed count-up (working strips/cards)
        var elapsedEl = cell.querySelector('[data-lf-elapsed]');
        var cellBase = pillBaselineMs(entry.lifecycle);
        if (elapsedEl && cellBase != null && entry.state === 'working') {
          elapsedEl.textContent = formatClock(cellBase + Math.max(0, nowMs - entry.received_at));
        }
        // subagent clocks: each lane's own served elapsed (and waiting), from the same helper as the model
        var childClocks = cell.querySelectorAll ? cell.querySelectorAll('[data-lf-child-elapsed][data-lf-agent]') : [];
        for (var ci = 0; ci < childClocks.length; ci++) {
          var laneId = childClocks[ci].getAttribute('data-lf-agent');
          var lane = null;
          for (var lk = 0; Array.isArray(entry.agents) && lk < entry.agents.length; lk++) {
            if (entry.agents[lk] && entry.agents[lk].id === laneId) { lane = entry.agents[lk]; break; }
          }
          var clockText = lane ? subagentClockText(lane, entry.received_at, nowMs) : null;
          if (clockText != null && childClocks[ci].textContent !== clockText) childClocks[ci].textContent = clockText;
        }
        // waiting count-up (blocked)
        var waitEl = cell.querySelector('[data-lf-wait]');
        if (waitEl && entry.lifecycle && entry.lifecycle.waiting_since) {
          var w = nowMs - Date.parse(entry.lifecycle.waiting_since);
          if (isFinite(w)) waitEl.textContent = formatClock(Math.max(0, w));
        }
        // register hold: text may switch only via the register's own holdMs logic
        if (entry.state === 'working' && entry.tier >= 1 && derive) {
          if (!entry.register) entry.register = derive.createActivityRegister({ holdMs: HOLD_MS });
          var tNow = turnNowMs(entry, nowMs);
          var view = entry.register.update(entry.events, tNow);
          var regText = cell.querySelector('[data-lf-reg-text]');
          var regSuffix = cell.querySelector('[data-lf-reg-suffix]');
          var dot = cell.querySelector('.lf-dot');
          if (view && regText && regSuffix && dot) {
            var text = view.detail ? view.name + ' · ' + view.detail : view.name;
            if (regText.textContent !== text) regText.textContent = text;
            regSuffix.textContent = view.running
              ? formatCountUp(tNow - (typeof view.started_t === 'number' ? view.started_t : tNow))
              : formatAgo(tNow - (typeof view.settled_t === 'number' ? view.settled_t : tNow));
            dot.classList.toggle('running', !!view.running);
          }
        }
      }
    }

    // The chat logo's hover rows (app.js), from the last served lifecycle.usage. Empty in plain
    // mode, where the live feed is not polled.
    function usageRows(taskId) {
      var entry = store.entry(taskId);
      return compactUsageRows(entry && entry.lifecycle && entry.lifecycle.usage, now());
    }

    return {
      init: init,
      isLive: isLive,
      setMode: setMode,
      usageRows: usageRows,
      applyPaneState: applyPaneState,
      decoratePill: decoratePill,
      buildCard: buildCard,
      pollTick: pollTick,
      setDesktopCloudTextConsent:setDesktopCloudTextConsent,
      rerenderTask: rerenderTask,
      startTicker: startTicker,
      stopTicker: stopTicker,
      _store: store,
      _uiState: uiState,
      _toggleExpand: toggleExpand
    };
  }

  /* ------------------------------------------------------------------ exports */

  var controller = createController();

  return {
    // pure layer (unit-tested)
    liveModeStorageKey: liveModeStorageKey,
    readLiveMode: readLiveMode,
    writeLiveMode: writeLiveMode,
    taskLiveBinding: taskLiveBinding,
    watchBindingMatches: watchBindingMatches,
    visibleDesktopAccountLines: visibleDesktopAccountLines,
    projectHasTrackedTasks: projectHasTrackedTasks,
    botCharacterFor: botCharacterFor,
    botStateFor: botStateFor,
    taskFallbackState: taskFallbackState,
    formatClock: formatClock,
    formatCountUp: formatCountUp,
    formatAgo: formatAgo,
    formatToolCount: formatToolCount,
    formatModelEffort: formatModelEffort,
    formatTokenCount: formatTokenCount,
    formatLocalTime: formatLocalTime,
    usagePanelModel: usagePanelModel,
    compactUsageRows: compactUsageRows,
    extraUsageText:extraUsageText, chatgptExtraUsageText:chatgptExtraUsageText, backgroundTasksModel:backgroundTasksModel, backgroundSummaryText:backgroundSummaryText,
    streamedOutputModel:streamedOutputModel, streamedOutputText:streamedOutputText, backgroundTitle:backgroundTitle,
    nativeSchedulesModel:nativeSchedulesModel, groupedIndicatorRoute:groupedIndicatorRoute, agyJobOwner:agyJobOwner, indicatorWakesModel:indicatorWakesModel,
    indicatorGroupsModel:indicatorGroupsModel, indicatorSummaryText:indicatorSummaryText, indicatorTitle:indicatorTitle,
    indicatorBackgroundText:indicatorBackgroundText, indicatorWakeText:indicatorWakeText,
    stoppedLabel: stoppedLabel,
    gateFirstLine: gateFirstLine,
    createFeedStore: createFeedStore,
    turnNowMs: turnNowMs,
    subagentClockText: subagentClockText,
    latestNoteText: latestNoteText,
    latestNativeTodo: latestNativeTodo,
    retainedClaudeHubHistory: retainedClaudeHubHistory,
    buildCellModel: buildCellModel,
    ordinaryContentForTask:ordinaryContentForTask,
    currentChildPromptBody:currentChildPromptBody,
    currentCursorChildPromptBody:currentCursorChildPromptBody,
    threadGenerationSections: threadGenerationSections,
    buildHistoryModel: buildHistoryModel,
    answerPairs: answerPairs,
    markdownSafeUrl: markdownSafeUrl,
    renderMarkdownInto: renderMarkdownInto,
    cardClassName: cardClassName,
    cellStructSig: cellStructSig,
    renderCardInto: renderCardInto,
    usagePanelId: usagePanelId,
    historySection: historySection,
    updateCardSummaryInPlace: updateCardSummaryInPlace,
    updateHistoryInPlace: updateHistoryInPlace,
    createController: createController,
    // browser singleton (app.js glue)
    init: controller.init,
    isLive: controller.isLive,
    setMode: controller.setMode,
    applyPaneState: controller.applyPaneState,
    decoratePill: controller.decoratePill,
    usageRows: controller.usageRows,
    buildCard: controller.buildCard,
    pollTick: controller.pollTick,
    setDesktopCloudTextConsent:controller.setDesktopCloudTextConsent,
    _controller: controller
  };
});
