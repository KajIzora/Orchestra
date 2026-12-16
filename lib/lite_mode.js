'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseChatUrl, normalizeBrowserChatTracking } = require('./browser_chat');

const BROWSER_PROVIDERS = new Set(['chatgpt', 'claude', 'gemini']);
const BROWSER_READ_ROUTES = new Set(['', '/config', '/stream-signals', '/stream-body-meta']);
// Passive Chat Watch reports for ChatGPT chat and Claude chat/Cowork. Claude Code-web, Design,
// Claude in Chrome, test-driver and settings-push routes stay closed.
const LITE_BROWSER_WRITE_ROUTES = [
  'snapshot', 'stream-signal', 'stream-body', 'tabs-sync', 'tab-closed', 'complete', 'cancel',
  'chatgpt-history', 'claude-limits', 'claude-tools', 'ordinary-row-clear',
  'cowork-events', 'cowork-child-permissions', 'cowork-child-permission-body', 'cowork-query-limits', 'cowork-row-clear',
  'cowork-tab-state', 'gemini-history', 'gemini-limits',
];
const BROWSER_WRITE_ROUTES = new Set(LITE_BROWSER_WRITE_ROUTES.map((route) => `/${route}`));
// Browser surfaces Lite onboards: plain chats, plus Claude Cowork sessions (claude.ai/cowork/cse_…).
const BROWSER_SURFACES = {
  chatgpt: [undefined, null, ''],
  claude: [undefined, null, '', 'cowork'],
  gemini: [undefined, null, ''],
};
// Local agent surfaces. Desktop cloud modes read macOS-only app state and stay off.
const IDE_SURFACES = {
  codex: ['', 'cli', 'desktop'],
  claude: ['', 'cli', 'desktop'],
  gemini: ['', 'cli', 'desktop'],
  gemini_cli: ['', 'cli'],
};

function browserRouteAllowed(req, extensionOrigin = false) {
  const route = req.path.toLowerCase().replace(/\/+$/, '');
  const prefix = '/api/browser-chats';
  if (route !== prefix && !route.startsWith(`${prefix}/`)) return false;
  const suffix = route.slice(prefix.length);
  const method = (req.method || 'GET').toUpperCase();
  if (method === 'POST') return BROWSER_WRITE_ROUTES.has(suffix);
  return method === 'GET' && (extensionOrigin ? suffix === '/config' : BROWSER_READ_ROUTES.has(suffix));
}

function supportedBrowserWatch(watch) {
  if (watch.provider != null && !BROWSER_PROVIDERS.has(watch.provider)) return false;
  const pasted = typeof watch.pasted_url === 'string' ? watch.pasted_url.trim() : '';
  const parsed = pasted ? parseChatUrl(pasted) : null;
  const provider = parsed?.provider || watch.provider;
  if (!BROWSER_PROVIDERS.has(provider) || (pasted && !parsed)) return false;
  if (parsed && watch.provider != null && parsed.provider !== watch.provider) return false;
  const derived = watch.conversation_id ? normalizeBrowserChatTracking({ ...watch, provider }) : null;
  if (watch.conversation_id && !derived) return false;
  if (![watch.surface, parsed?.surface, derived?.surface].every((surface) => BROWSER_SURFACES[provider].includes(surface))) return false;
  // The main route lets pasted_url override provider. Check every supplied URL,
  // not just the nominal provider, so a restore cannot enable another platform.
  return [pasted, watch.url].every((raw) => {
    if (!raw) return true;
    try {
      const url = new URL(raw);
      const hosts = provider === 'claude' ? ['claude.ai']
        : provider === 'gemini' ? ['gemini.google.com'] : ['chatgpt.com', 'chat.openai.com'];
      return url.protocol === 'https:' && !url.username && !url.password &&
        !url.port && hosts.includes(url.hostname) && parseChatUrl(raw)?.provider === provider;
    } catch { return false; }
  });
}

function configureLite(env = process.env) {
  const lite = env.ORCHESTRA_LITE === '1';
  if (!lite) return false;
  if (env.HOST && env.HOST !== '127.0.0.1' && env.HOST !== 'localhost') {
    throw new Error('Orchestra Lite only supports a loopback HOST (127.0.0.1).');
  }
  env.HOST = '127.0.0.1';
  env.PORT ||= '47825';
  env.ORCHESTRA_DATA_DIR ||= path.join(os.homedir(), '.orchestra', 'lite');
  // A backend started outside the desktop session (an agent's shell) has no session bus, so the
  // GNOME window connector, window focus and gnome-terminal all fail. Use the user's own bus.
  const runtimeDir = env.XDG_RUNTIME_DIR || (process.getuid ? `/run/user/${process.getuid()}` : '');
  if (process.platform === 'linux' && !env.DBUS_SESSION_BUS_ADDRESS && runtimeDir && fs.existsSync(`${runtimeDir}/bus`)) {
    env.XDG_RUNTIME_DIR ||= runtimeDir;
    env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${runtimeDir}/bus`;
  }
  return true;
}

function supportedWatch(watch) {
  if (watch == null) return true;
  if (typeof watch !== 'object' || Array.isArray(watch)) return false;
  if (watch.source && watch.source !== 'local') return false;
  if (watch.remote_host || watch.host) return false;
  if (watch.kind === 'process') return true;
  if (watch.kind === 'browser_chat') return supportedBrowserWatch(watch);
  if (watch.kind !== 'ide_agent' || watch.execution_mode === 'cloud') return false;
  return !!IDE_SURFACES[watch.provider]?.includes(String(watch.surface || '').toLowerCase());
}

function supportedRun(provider, run) {
  return supportedWatch({ ...run, kind: 'ide_agent', provider });
}

function requestRestriction(req) {
  // Match Express's default case-insensitive, trailing-slash-tolerant routes.
  const route = req.path.toLowerCase().replace(/\/+$/, '');
  if (/^\/api\/(?:cursor(?:-hooks)?|claude-cowork-hooks|claude-desktop-context)(?:\/|$)/.test(route) ||
      /\/(?:cursor-runs|cursor-link|cursor-unlink|install-remote|processes\/remote)$/.test(route)) {
    return 'This platform is not onboarded in Orchestra Lite.';
  }
  const body = req.body || {};
  if (route === '/api/browser-chats' || route.startsWith('/api/browser-chats/')) {
    if (!browserRouteAllowed(req)) return 'Browser automation and development controls are disabled in Orchestra Lite.';
    if ([req.query?.provider, body.provider].some((provider) => provider != null && !BROWSER_PROVIDERS.has(provider))) {
      return 'Only ChatGPT, Claude and Gemini browser chats are supported in Orchestra Lite.';
    }
  }
  if (req.query?.source === 'ssh' || body.source === 'ssh' || body.remote_host) {
    return 'Orchestra Lite supports local sources only.';
  }
  if (route.endsWith('/ide-agent-runs') && !['codex', 'claude', 'gemini'].includes(req.query?.provider)) {
    return 'Only local Claude Code, Codex, and Antigravity agents are supported in Orchestra Lite.';
  }
  if (route.endsWith('/watch-link') && !supportedWatch(body)) {
    return 'Choose a supported Chrome chat, a local process, or a local Claude Code, Codex, or Antigravity session.';
  }
  for (const key of ['watch_tracking', 'paused_watch_tracking', 'completed_watch_tracking', 'cursor_tracking']) {
    if (body[key] != null && !supportedWatch(body[key])) return 'Unsupported watch in Orchestra Lite.';
  }
  if ((Array.isArray(body.cursor_remotes) && body.cursor_remotes.length) || body.cursor_remote || body.cursor_remote_host ||
      (Array.isArray(body.cursor_workspaces) && body.cursor_workspaces.some((w) => w?.source === 'ssh'))) {
    return 'Remote workspaces are not onboarded in Orchestra Lite.';
  }
  return '';
}

function convertLegacyState(data, now = new Date().toISOString()) {
  const fail = () => { throw new Error('Not a valid Orchestra Lite v1 backup.'); };
  const object = (v) => v && typeof v === 'object' && !Array.isArray(v);
  const text = (v, max, required = false) => typeof v === 'string' && v.length <= max && (!required || v.trim());
  const colors = new Set(['teal', 'purple', 'coral', 'blue', 'amber', 'gray', 'rose', 'emerald', 'indigo', 'orange', 'cyan', 'slate']);
  if (!object(data) || data.version !== 1 || !Array.isArray(data.projects)) fail();
  const ids = new Set();
  const checkId = (id) => { if (!text(id, 100, true) || ids.has(id)) fail(); ids.add(id); };
  return data.projects.map((p, order) => {
    if (!object(p) || !text(p.name, 120, true) || !text(p.summary, 10000) ||
        !colors.has(p.color) || typeof p.backlog !== 'boolean' || !Array.isArray(p.tasks)) fail();
    checkId(p.id);
    return {
      id: p.id, name: p.name, color: p.color, task_summary: p.summary, is_backlog: p.backlog,
      order, created_at: now, launch_commands: [], launch_command: '', workspace_items: [],
      workspace_commands: [], cursor_workspaces: [], cursor_remotes: [], cursor_remote: null,
      tasks: p.tasks.map((t, taskOrder) => {
        if (!object(t) || !text(t.text, 10000, true) || !text(t.notes, 50000) ||
            !['todo', 'waiting', 'done'].includes(t.status) || typeof t.backlog !== 'boolean') fail();
        checkId(t.id);
        return {
          id: t.id, text: t.text, context_note: t.notes, status: t.status, is_task_backlog: t.backlog,
          order: taskOrder, created_at: now, completed_at: t.status === 'done' ? now : null,
          waiting_since: t.status === 'waiting' ? now : null, is_agent: false,
          watch_tracking: null, cursor_tracking: null, focus_items: [], focus_commands: [],
        };
      }),
    };
  });
}

function registerLiteRoutes(app, { port, storage, sourceDir, normalizeState }) {
  let importing = false;
  // Reject hostile browser origins and DNS rebinding even for read-only token routes.
  // Chrome pins *.localhost to loopback; the app window uses its own name so
  // its per-host zoom is not shared with other 127.0.0.1 servers.
  app.use((req, res, next) => {
    const expected = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `orchestra.localhost:${port}`]);
    if (!expected.has(req.get('host'))) return res.status(403).json({ error: 'Invalid local Host.' });
    const origin = req.get('origin');
    // Chrome's passive tracker may bootstrap its token and send only normal
    // browser events. It gets no cross-origin access to board/settings APIs.
    const trackerOrigin = /^chrome-extension:\/\/[a-p]{32}$/.test(origin || '') && browserRouteAllowed(req, true);
    if (origin && !trackerOrigin && ![...expected].some((host) => origin === `http://${host}`)) {
      return res.status(403).json({ error: 'Cross-origin requests are not allowed.' });
    }
    if (req.path.toLowerCase().startsWith('/api/')) {
      // No reads may observe an undurable migrated board, and no concurrent
      // edit/hook may be discarded if importing has to roll back.
      if (importing) return res.status(503).json({ error: 'Legacy data migration is in progress; retry shortly.' });
      const error = requestRestriction(req);
      if (error) return res.status(400).json({ error });
    }
    next();
  });
  app.get('/runtime-config.js', (_req, res) => {
    res.set('Cache-Control', 'no-store').type('application/javascript').send(
      `window.ORCHESTRA_RUNTIME = ${JSON.stringify({ lite: true, platform: process.platform,
        window_focus_command_prefix: require('./lite_windows').windowFocusCommandPrefix(sourceDir) })};\n`
    );
  });
  app.get('/api/lite/status', (_req, res) => res.json({
    app: 'orchestra-lite', protocol: 1, pid: process.pid, data_dir: storage.DATA_DIR, source_dir: sourceDir,
  }));
  app.get('/api/lite/windows', async (_req, res) => {
    const result = await require('./lite_windows').listDesktopWindows();
    res.set('Cache-Control', 'no-store').json(result);
  });
  app.post('/api/lite/import-legacy', async (req, res) => {
    const state = storage.getState();
    if (state.lite_legacy_imported_at) return res.json({ ok: true, imported: false, already_imported: true });
    if (importing || state.projects.length) {
      return res.status(409).json({ error: 'Existing Orchestra data was preserved; legacy data was not imported.' });
    }
    let projects;
    try { projects = convertLegacyState(req.body?.state); }
    catch (err) { return res.status(400).json({ error: err.message }); }
    importing = true;
    const oldState = structuredClone(state);
    try {
      // Preserve the original preferences and notes before migration. Never overwrite a backup.
      fs.writeFileSync(path.join(storage.DATA_DIR, `lite-v1-backup-${Date.now()}.json`),
        JSON.stringify(req.body.state, null, 2), { mode: 0o600, flag: 'wx' });
      state.projects = projects;
      state.lite_legacy_imported_at = new Date().toISOString();
      normalizeState();
      storage.save();
      await storage.flush();
      res.json({ ok: true, imported: true, projects: projects.length });
    } catch (err) {
      for (const key of Object.keys(state)) delete state[key];
      Object.assign(state, oldState);
      res.status(500).json({ error: `Migration failed; original browser data is unchanged: ${err.message}` });
    } finally { importing = false; }
  });
}

module.exports = {
  LITE_BROWSER_WRITE_ROUTES, configureLite, supportedWatch, supportedRun, requestRestriction, convertLegacyState, registerLiteRoutes,
};
