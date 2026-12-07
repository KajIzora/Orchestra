'use strict';

// Scheduling only. scripts/claude_usage.js owns credential access, the endpoint,
// the cross-process lock, the shared 60 s floor and Retry-After.
const path = require('node:path');
const { spawn } = require('node:child_process');
const { platformIdForWatch } = require('./live_feed_stats');
const { LOCAL_CLAUDE_PLATFORMS } = require('./live_feed_stats/claude_account');
const { claudeUsageCachePath, sourceEnabled } = require('./claude_account_limits');
const { liveFeedWatchBinding } = require('./live_feed_service');

const INTERVAL_MS = 60000;

// Any local Claude chat on the board keeps the account limits fresh — working, waiting on you,
// paused, finished or cancelled: the same binding the board's live feed shows usage for
// (liveFeedWatchBinding). Collecting only while a chat was working let the reading expire between
// turns, and every usage card fell back to ctx alone. Still one shared request a minute.
function hasLiveLocalClaudeTask(state, selectedPlatform) {
  return (state?.projects || []).some(project => (project.tasks || []).some(task => {
    const watch = liveFeedWatchBinding(task);
    return watch
      && (!Object.hasOwn(watch,'source') || watch.source === 'local') && [watch.host,watch.remote_host].every(v=>v===undefined||v===null||v==='') && watch.execution_mode !== 'cloud'
      && LOCAL_CLAUDE_PLATFORMS.includes(platformIdForWatch(watch))
      && (!selectedPlatform || platformIdForWatch(watch) === selectedPlatform);
  }));
}

function createClaudeUsageCollector(options = {}) {
  const env = options.env || process.env;
  const now = options.now || Date.now;
  const spawnChild = options.spawn || spawn;
  const schedule = options.setInterval || setInterval;
  const unschedule = options.clearInterval || clearInterval;
  const cachePath = options.cachePath || claudeUsageCachePath(env);
  // JS lives inside app.asar with the server/lib files. Electron's Node mode
  // resolves this path, so no system Node or PATH-dependent executable is used.
  const scriptPath = path.join(__dirname, '..', 'scripts', 'claude_usage.js');
  let timer = null;
  let running = false;
  let child = null;
  let lastStartedAt = -Infinity;

  function stopChild() {
    if (child && !child.killed) {
      try { child.kill('SIGKILL'); } catch { /* retain handle until close */ }
    }
  }

  function tick() {
    if (!running) return;
    if (!sourceEnabled(env) || !hasLiveLocalClaudeTask(options.getState?.())) { stopChild(); return; }
    if (child || !cachePath || now() - lastStartedAt < INTERVAL_MS) return;
    lastStartedAt = now();
    // Reuse this admitted minute tick, never a second timer or a GET-triggered
    // request. The source enforces its own lease, floor and single-flight bound.
    if(hasLiveLocalClaudeTask(options.getState?.(),'claude-code')
      ||hasLiveLocalClaudeTask(options.getState?.(),'claude-code-plugin'))
      try { Promise.resolve(options.refreshPrepaid?.()).catch(() => {}); } catch {}
    try {
      const current = spawnChild(process.execPath, [scriptPath, '--check', '--no-refresh',
        '--cache', cachePath, '--timeout-ms', '10000'], {
        env: { ...env, ELECTRON_RUN_AS_NODE: '1', CLAUDE_USAGE_NO_REFRESH: '1',
          CLAUDE_USAGE_MIN_INTERVAL_MS: '60000' },
        stdio: 'ignore', windowsHide: true, timeout: 30000, killSignal: 'SIGKILL',
      });
      child = current;
      const clear = () => { if (child === current) child = null; };
      current.once('error', () => { if (!current.pid) clear(); });
      current.once('close', clear);
    } catch { /* next attempt remains behind the one-minute floor */ }
  }

  function start() {
    // buildApp() never starts this; test servers must also be inert by default.
    if (running || env.ORCHESTRA_TEST_MODE === '1' || env.NODE_TEST_CONTEXT) return;
    running = true;
    timer = schedule(tick, 1000);
    timer.unref?.();
    tick();
  }

  function stop() {
    running = false;
    if (timer !== null) unschedule(timer);
    timer = null;
    // No paid child turn can exist. Kill the bounded read process on exit too;
    // retain its handle until close so stop/start cannot overlap invocations.
    stopChild();
  }

  return { start, stop };
}

module.exports = { createClaudeUsageCollector, hasLiveLocalClaudeTask, INTERVAL_MS };
