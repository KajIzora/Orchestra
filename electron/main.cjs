const {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  MenuItem,
  nativeImage,
  screen,
  systemPreferences,
  Tray,
} = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const { spawn, execFileSync } = require('child_process');
const { performance } = require('perf_hooks');

const { buildCompactTrayModelWithFeeds } = require(path.join(__dirname, '..', 'lib', 'tray_state.js'));
const { HOVER_CARD_WIDTH, trayHoverMessage, trayHoverGeometry, trayHoverHtml } = require(path.join(__dirname, '..', 'lib', 'tray_hover.js'));
const {
  calculateTrayPanelGeometry,
  pointerOverTrayIcon,
  resolveTrayAnchor,
} = require(path.join(__dirname, '..', 'lib', 'tray_geometry.js'));
const { readRuntimeEnv } = require(path.join(__dirname, '..', 'lib', 'runtime_env.js'));
const { processStartToken, identifyProcess } = require(path.join(__dirname, '..', 'lib', 'process_identity.js'));
const { shouldRouteSelectedTaskShortcut } = require('./task_shortcuts.cjs');
const { autoTodoMenuItem } = require('./text_context_menu.cjs');
const { decideBackendRespawn } = require('./backend_respawn.cjs');
const PACKAGED_RUNTIME_ENV_FILE = path.join('build', 'runtime-env.json');

/** Apply baked stable profile before resolving data paths (module load runs before spawn env). */
function applyPackagedRuntimeEnvEarly() {
  if (!app.isPackaged) return;
  const runtimeEnv = readRuntimeEnv(path.join(app.getAppPath(), PACKAGED_RUNTIME_ENV_FILE));
  for (const [key, value] of Object.entries(runtimeEnv)) {
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

applyPackagedRuntimeEnvEarly();

const {
  keepPreviousStartBoard,
  resolveDataDir,
  configFilePath,
  electronDesktopLogPath,
  boardInUseRefusal,
} = require(path.join(__dirname, '..', 'lib', 'data_dir.js'));

// A public copy keeps opening the board an earlier version kept, as server.js does (lib/data_dir.js; off in the
// maintainer's copy, and wherever a build or .env names the folder), so this app reads the folder its backend writes;
// the backend it starts inherits the choice. A built app also keeps the board in ~/.orchestra/stable that the desktop
// app an earlier version installed kept, on that app's port. A server already running on that board is attached to
// when it is this copy's (ensureServerReady); otherwise the app says where it runs and starts no second one.
const keptBoard = keepPreviousStartBoard(process.env, {
  packagedApp: app.isPackaged,
  dotEnvFile: app.isPackaged ? null : path.join(__dirname, '..', '.env'),
});
if (keptBoard) console.log(keptBoard);

const CONFIG_DIR = resolveDataDir();
const CONFIG_FILE = configFilePath();
const DESKTOP_LOG = electronDesktopLogPath();

function logDesktop(line) {
  const msg = `[${new Date().toISOString()}] ${line}\n`;
  try {
    fs.appendFileSync(DESKTOP_LOG, msg, 'utf8');
  } catch {
    /* ignore */
  }
}
// A built app has no terminal to print to, so the kept-board lines also go to its log, in the folder it opens.
if (keptBoard) for (const line of keptBoard.split('\n')) logDesktop(line);
/**
 * Tray dismissal tracing, off unless ORCHESTRA_TRAY_TRACE=1. The tray panel's open/close story is
 * a race between several macOS events (the panel's blur, focus landing on another Orchestra
 * window, the tray click itself, and the notification backstop), and which one wins is not
 * something source reading settles — so leave a way to watch them in order on a real machine.
 *   ORCHESTRA_TRAY_TRACE=1 /Applications/Orchestra.app/Contents/MacOS/Orchestra
 */
const TRAY_TRACE = process.env.ORCHESTRA_TRAY_TRACE === '1';

function trayTrace(event, extra) {
  if (!TRAY_TRACE) return;
  logDesktop(`tray-trace ${event} ${JSON.stringify(extra || {})}`);
}

const READY_TIMEOUT_MS = 20_000;
const POLL_MS = 300;

/** Project root: repo root in dev; app.asar root when packaged. */
function getProjectRoot() {
  if (app.isPackaged) {
    return app.getAppPath();
  }
  return path.join(__dirname, '..');
}

/** Child processes need a real directory, not the app.asar archive. */
function getServerCwd(projectRoot) {
  if (app.isPackaged) {
    return path.dirname(projectRoot);
  }
  return projectRoot;
}

function readPackagedRuntimeEnv(projectRoot) {
  if (!app.isPackaged) return {};
  const runtimeEnv = readRuntimeEnv(path.join(projectRoot, PACKAGED_RUNTIME_ENV_FILE));
  const keys = Object.keys(runtimeEnv);
  if (keys.length) logDesktop(`loaded packaged runtime env keys=${keys.join(',')}`);
  return runtimeEnv;
}

function readConfigPort() {
  try {
    const raw = fs.readFileSync(CONFIG_FILE, 'utf8');
    const cfg = JSON.parse(raw);
    const port = parseInt(cfg.port, 10);
    if (Number.isFinite(port) && port > 0) return port;
  } catch {
    /* missing or invalid */
  }
  return null;
}

/** Packaged stable app bakes PORT (e.g. 47824); do not attach to another instance on 47823. */
function readExpectedPort(projectRoot) {
  const packaged = readPackagedRuntimeEnv(projectRoot);
  const fromPackaged = parseInt(packaged.PORT, 10);
  if (Number.isFinite(fromPackaged) && fromPackaged > 0) return fromPackaged;
  const fromEnv = parseInt(process.env.PORT, 10);
  if (Number.isFinite(fromEnv) && fromEnv > 0) return fromEnv;
  return null;
}

function probeApiState(port) {
  return new Promise((resolve) => {
    const req = http.get(
      {
        hostname: '127.0.0.1',
        port,
        path: '/api/state',
        timeout: 2000,
      },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      }
    );
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function waitForServerReady(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probeApiState(port)) return true;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  return false;
}

/**
 * @param {number} port
 * @param {string} pathname
 * @param {{ method?: string, bodyObj?: object|null, timeoutMs?: number }} [opts]
 * @returns {Promise<any>}
 */
function httpRequestJson(port, pathname, opts = {}) {
  const method = opts.method || 'GET';
  const bodyObj = opts.bodyObj;
  const timeoutMs = opts.timeoutMs ?? 8000;
  const payload = bodyObj != null ? JSON.stringify(bodyObj) : null;

  return new Promise((resolve, reject) => {
    const requestOpts = {
      hostname: '127.0.0.1',
      port,
      path: pathname,
      method,
      timeout: timeoutMs,
    };
    if (payload) {
      requestOpts.headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) };
    }

    const req = http.request(requestOpts, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        data += chunk;
      });
      res.on('end', () => {
        let parsed = null;
        try {
          parsed = data ? JSON.parse(data) : null;
        } catch (err) {
          reject(new Error(`Invalid JSON from ${method} ${pathname}: ${err.message}`));
          return;
        }
        if (res.statusCode < 200 || res.statusCode >= 300) {
          const msg = (parsed && parsed.error) || data || res.statusMessage;
          reject(new Error(`HTTP ${res.statusCode} ${pathname}: ${msg}`));
          return;
        }
        resolve(parsed);
      });
    });
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error(`request timeout: ${method} ${pathname}`));
    });
    if (payload) req.write(payload);
    req.end();
  });
}

function fetchTrackerState(port) {
  return httpRequestJson(port, '/api/state', { method: 'GET' });
}

function postProjectFocus(port, projectId) {
  const pathEnc = `/api/projects/${encodeURIComponent(projectId)}/focus`;
  return httpRequestJson(port, pathEnc, { method: 'POST', bodyObj: {} });
}

function postTaskFocus(port, projectId, taskId) {
  const pathEnc = `/api/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}/focus`;
  return httpRequestJson(port, pathEnc, { method: 'POST', bodyObj: {} });
}

function taskHasFocusCommands(task) {
  return !!task?.id && Array.isArray(task.focus_commands) && task.focus_commands.some((command) => typeof command === 'string' && command.trim());
}

function postTrayItemFocus(port, project, task) {
  if (taskHasFocusCommands(task)) {
    return postTaskFocus(port, project.id, task.id);
  }
  return postProjectFocus(port, project.id);
}

// Bind readiness and later shutdown to the configured server process, never to
// whichever process happens to occupy a port when the desktop eventually quits.
function readBackendOwner(port, expectedOwner = null) {
  try {
    const config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    const pid = Number(config.pid);
    if (Number(config.port) !== port || !Number.isSafeInteger(pid) || pid <= 1
      || expectedOwner && expectedOwner.pid !== pid) return null;
    const owner = expectedOwner || { pid, process_start_token: processStartToken(pid) };
    if (identifyProcess(owner) !== 'alive') return null;
    const listeners = findServerPidsOnPort(port);
    if (listeners.length !== 1 || listeners[0] !== pid) return null;
    const command = execFileSync('ps', ['-ww', '-p', String(pid), '-o', 'command='],
      { encoding: 'utf8', timeout: 1000 }).trim();
    if (!command.endsWith(' ' + path.join(getProjectRoot(), 'server.js'))) return null;
    const current = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    return Number(current.port) === port && Number(current.pid) === pid
      && identifyProcess(owner) === 'alive' ? owner : null;
  } catch { return null; }
}

/**
 * Attach only to the selected profile's owned backend when /api/state responds.
 * Otherwise spawn server.js with ELECTRON_RUN_AS_NODE so packaged app does not need system `node`.
 */
function ensureServerReady() {
  return new Promise((resolve, reject) => {
    const projectRoot = getProjectRoot();
    const serverJs = path.join(projectRoot, 'server.js');

    if (!fs.existsSync(serverJs)) {
      reject(new Error(`server.js not found at ${serverJs}`));
      return;
    }

    const expectedPort = readExpectedPort(projectRoot);

    const tryExisting = async () => {
      const fromFile = readConfigPort();
      if (fromFile == null) return null;
      if (expectedPort != null && fromFile !== expectedPort) {
        logDesktop(
          `skip attach: config port ${fromFile} != expected ${expectedPort} (another Orchestra instance may be running)`
        );
        return null;
      }
      const owner = readBackendOwner(fromFile);
      if (owner && await probeApiState(fromFile) && readBackendOwner(fromFile, owner)) {
        return { port: fromFile, spawned: false, child: null, owner };
      }
      return null;
    };

    tryExisting().then(async (existing) => {
      if (existing) {
        resolve(existing);
        return;
      }
      // A public copy: another server is already running this board and is not one this app attaches to (this copy's
      // server.js on the port the app uses), so the app says where it runs and starts no second server there.
      const inUse = boardInUseRefusal(process.env, { desktopApp: true });
      if (inUse) {
        reject(new Error(inUse));
        return;
      }

      const env = {
        ...readPackagedRuntimeEnv(projectRoot),
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        // Tells server.js the desktop app restarts it when its file access stops (backend_respawn.cjs).
        ORCHESTRA_DESKTOP_BACKEND: '1',
      };
      if (expectedPort != null) env.PORT = String(expectedPort);
      if (app.isPackaged && process.platform === 'darwin') {
        env.ORCHESTRA_DESKTOP_COWORK_OBSERVER = path.join(process.resourcesPath, 'claude-desktop-cowork-origin');
      }
      // Avoid pipe backpressure: a blocked stdout/stderr can prevent the server from finishing startup.
      let child;
      try {
        child = spawn(process.execPath, [serverJs], {
          cwd: getServerCwd(projectRoot),
          env,
          stdio: 'ignore',
        });
      } catch (err) {
        reject(err);
        return;
      }

      child.on('error', (err) => {
        reject(err);
      });
      const spawnedOwner = { pid: child.pid, process_start_token: processStartToken(child.pid) };
      // Quitting during startup still owns this child, before HTTP readiness.
      serverChild = child;
      backendOwner = spawnedOwner;

      const deadline = Date.now() + READY_TIMEOUT_MS;
      const portsToProbe = () => {
        // A fixed Stable profile must not fall through to dev or a neighboring
        // instance, even while its child is replacing a stale config file.
        if (expectedPort != null) return [expectedPort];
        const fromConfig = readConfigPort();
        return fromConfig == null ? [] : [fromConfig];
      };

      const poll = async () => {
        if (child.exitCode != null || child.signalCode != null) {
          reject(new Error(`Server process exited (${child.exitCode ?? child.signalCode}). See ${DESKTOP_LOG}`));
          return;
        }
        if (Date.now() >= deadline) {
          try {
            child.kill('SIGTERM');
          } catch {
            /* ignore */
          }
          const portHint =
            expectedPort != null
              ? `expected port ${expectedPort} (see ${CONFIG_FILE})`
              : `see ${CONFIG_FILE}`;
          reject(
            new Error(
              `Backend did not become ready within ${READY_TIMEOUT_MS / 1000}s. Quit other Orchestra instances or free the port — ${portHint}. Log: ${DESKTOP_LOG}`
            )
          );
          return;
        }

        for (const port of portsToProbe()) {
          const owner = readBackendOwner(port, spawnedOwner);
          if (owner && await probeApiState(port) && child.exitCode == null && child.signalCode == null
            && readBackendOwner(port, owner)) {
            resolve({ port, spawned: true, child, owner });
            return;
          }
        }

        if (child.exitCode != null || child.signalCode != null) {
          reject(
            new Error(
              `Server process exited (${child.exitCode ?? child.signalCode}). See ${DESKTOP_LOG}`
            )
          );
          return;
        }

        setTimeout(poll, POLL_MS);
      };

      poll();
    });
  });
}

let mainWindow = null;
let serverChild = null;
let backendOwner = null;
let mainWindowSelectedTaskShortcutActive = false;

ipcMain.on('orchestra-selected-task-shortcut-active', (event, active) => {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return;
  mainWindowSelectedTaskShortcutActive = active === true;
});

// Sent synchronously from the renderer's contextmenu listener, so it is stored before the native
// 'context-menu' event for the same right-click. The sender always gets a reply.
let autoTodoMenuState = null;
ipcMain.on('orchestra-auto-todo-menu-state', (event, payload) => {
  const fromMain = !!mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents;
  autoTodoMenuState = fromMain && payload ? { payload, at: Date.now() } : null;
  event.returnValue = true;
});
/** @type {Tray | null} */
let tray = null;
/** @type {BrowserWindow | null} */
let trayWindow = null;
/** @type {Electron.Rectangle | null} */
let trayAnchorBounds = null;
let backendPort = null;
let serverShutdownStarted = false;
let trayIpcRegistered = false;
const trayLiveFeedCache = new Map();
const TRAY_PANEL_WIDTH = 336;
const TRAY_PANEL_INITIAL_HEIGHT = 180;
const TRAY_PANEL_MIN_HEIGHT = 104;
const TRAY_PANEL_MAX_HEIGHT = 600;
const TRAY_PANEL_GAP = 2;
const TRAY_PANEL_SCREEN_MARGIN = 8;
const TRAY_PANEL_FIXED_CONTENT_HEIGHT = 84;
const TRAY_PANEL_USEFUL_TASK_HEIGHT = 44;
/** Height of the transparent strip above the panel that holds the arrow pointing at the icon. */
const TRAY_PANEL_ARROW_HEIGHT = 7;
/** Keep the arrow clear of the panel's rounded corners (12px radius + half the notch). */
const TRAY_PANEL_ARROW_EDGE_INSET = 20;
/**
 * Menu-bar identity. `new Tray(icon)` alone leaves AppKit to autosave the status item under the
 * generic name `Item-0`, so macOS 26's Control Center filed Orchestra's icon and Cursor's as one
 * item: hiding Cursor's icon hid Orchestra's with it. A fixed GUID gives the icon its own entry —
 * Electron's `tray.getGUID()` is "The GUID used to uniquely identify the tray icon and allow it to
 * retain its position between relaunches" (darwin, win32).
 *
 * Dev and stable get distinct GUIDs so the two instances keep separate menu-bar positions, on the
 * same packaged/unpackaged split the data dir uses. Both are literal: a GUID generated at runtime
 * would change every launch, which is no identity at all.
 */
const TRAY_GUID_STABLE = '8a397a7a-69bd-4b8d-9514-79fc9865ae62';
const TRAY_GUID_DEV = '68cbfe02-e34d-433d-9a66-169468f98803';

/** Packaged is the stable desktop app; unpackaged is a dev run. */
function trayGuid() {
  return app.isPackaged ? TRAY_GUID_STABLE : TRAY_GUID_DEV;
}

let trayRequestedHeight = TRAY_PANEL_INITIAL_HEIGHT;
/** @type {{ x: number, placement: string } | null} */
let lastTrayArrow = null;

/** PIDs listening on the given TCP port (macOS). Empty on any failure. */
function findServerPidsOnPort(port) {
  if (!port) return [];
  try {
    const out = execFileSync('/usr/sbin/lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], {
      encoding: 'utf8',
      timeout: 2000,
    });
    return [
      ...new Set(
        out
          .split('\n')
          .map((line) => parseInt(line.trim(), 10))
          .filter((pid) => Number.isFinite(pid) && pid > 0)
      ),
    ];
  } catch {
    return [];
  }
}

/**
 * Tear down the backend server on quit so it never outlives the GUI.
 * Always kills a server we spawned; when packaged, also reclaims a server we
 * merely attached to (the stable orphan case, where serverChild is null).
 * SIGTERM first, then SIGKILL for a wedged server that ignores graceful exit.
 */
async function shutdownServer() {
  const owner = backendOwner;
  if ((!serverChild && !app.isPackaged) || !owner || identifyProcess(owner) !== 'alive') return;
  try { process.kill(owner.pid, 'SIGTERM'); } catch { return; }
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline) {
    if (identifyProcess(owner) !== 'alive') return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (identifyProcess(owner) !== 'alive') return;
  try { process.kill(owner.pid, 'SIGKILL'); } catch { /* already gone */ }
}

function getTrayIcon() {
  const iconPath = path.join(getProjectRoot(), 'assets', 'orchestra_tray_template.png');
  if (fs.existsSync(iconPath)) {
    const image = nativeImage.createFromPath(iconPath);
    if (!image.isEmpty()) {
      if (process.platform === 'darwin') image.setTemplateImage(true);
      return image;
    }
  }
  if (process.platform === 'darwin') {
    try {
      const image = nativeImage.createFromNamedImage('NSTouchBarComposeTemplate', []);
      if (!image.isEmpty()) return image;
    } catch {
      /* ignore */
    }
  }
  return nativeImage.createFromPath(iconPath);
}

function showOrCreateMainWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    return;
  }
  if (backendPort == null) return;
  createWindow(`http://127.0.0.1:${backendPort}`);
}

function hideTrayPanel() {
  trayTrace('hide', { visible: !!(trayWindow && !trayWindow.isDestroyed() && trayWindow.isVisible()) });
  hideTrayHover();
  if (trayWindow && !trayWindow.isDestroyed()) trayWindow.hide();
}

// The row's hover card (lib/tray_hover.js): a second, non-focusable window beside the panel, level with the hovered row,
// showing the payload the tray renderer sends (todo, Auto context, running background work, usage). Informational only:
// it takes no clicks. A newer show or a hide supersedes a card still loading.
let trayHoverWindow = null;
let trayHoverSeq = 0;

function hideTrayHover() {
  trayHoverSeq += 1;
  if (trayHoverWindow && !trayHoverWindow.isDestroyed()) trayHoverWindow.hide();
}

async function showTrayHover(payload) {
  const hover = trayHoverMessage(payload);
  if (!hover || !trayWindow || trayWindow.isDestroyed() || !trayWindow.isVisible()) return;
  const seq = ++trayHoverSeq;
  if (!trayHoverWindow || trayHoverWindow.isDestroyed()) {
    trayHoverWindow = new BrowserWindow({
      type: process.platform === 'darwin' ? 'panel' : undefined,
      width: HOVER_CARD_WIDTH,
      height: 120,
      useContentSize: true,
      show: false,
      frame: false,
      focusable: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      hiddenInMissionControl: true,
      hasShadow: true,
      roundedCorners: true,
      webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, spellcheck: false },
    });
    if (process.platform === 'darwin') {
      trayHoverWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    }
    trayHoverWindow.setAlwaysOnTop(true, 'screen-saver');
    trayHoverWindow.setIgnoreMouseEvents(true);
    trayHoverWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    trayHoverWindow.webContents.on('will-navigate', (event) => event.preventDefault());
    trayHoverWindow.on('closed', () => { trayHoverWindow = null; });
  }
  try {
    await trayHoverWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(trayHoverHtml(hover))}`);
    const height = await trayHoverWindow.webContents.executeJavaScript('document.getElementById("card").getBoundingClientRect().height');
    if (seq !== trayHoverSeq || !trayWindow || trayWindow.isDestroyed() || !trayWindow.isVisible()) return;
    const panel = trayWindow.getBounds();
    const place = trayHoverGeometry({ panel, workArea: screen.getDisplayMatching(panel).workArea, rowTop: hover.top, height: Number(height) || 120 });
    trayHoverWindow.setContentSize(place.width, place.height, false);
    trayHoverWindow.setPosition(place.x, place.y, false);
    trayHoverWindow.showInactive();
  } catch (err) {
    logDesktop(`tray hover failed: ${err.message}`);
  }
}

/**
 * Dismissal for the one path none of the others cover: CLICKING something else in the menu bar.
 *
 * That click focuses no Orchestra window, and the panel is shown with showInactive() so it was
 * never focused and never blurs — so the panel used to stay open, overlapping whatever the other
 * icon opened. macOS does announce the click, in two forms:
 *
 *   - Opening any menu — a menu bar menu, or a status item whose click drops an NSMenu — posts
 *     HIToolbox's menu-tracking notification.
 *   - A status item that puts up its own window instead usually activates its app first, which
 *     NSWorkspace announces.
 *
 * Both are CLICKS. Pointer position deliberately plays no part: merely moving across the menu bar
 * must leave the panel alone (an earlier pointer-poll version of this dismissed on hover, which
 * is not what a menu bar popover should do).
 *
 * macOS only: elsewhere the panel is an ordinary focusable window whose 'blur' already dismisses.
 */
const MENU_TRACKING_NOTIFICATION = 'com.apple.HIToolbox.beginMenuTrackingNotification';
const APP_ACTIVATED_NOTIFICATION = 'NSWorkspaceDidActivateApplicationNotification';
let trayForeignClickSubscriptions = [];
// Whether Orchestra itself is the active app, so the activation notification above can tell "some
// other app came forward" from "we did". Without this, our own activation would close the panel.
let orchestraAppActive = false;

function dismissTrayPanelForForeignClick(source) {
  const visible = !!(trayWindow && !trayWindow.isDestroyed() && trayWindow.isVisible());
  const state = trayPointerState();
  trayTrace('foreign-notification', { source, visible, ...state });
  if (!visible) return;
  // Clicking OUR OWN status item posts the menu-tracking notification as well — measured on this
  // machine, with the panel open and the pointer on our icon. So MENU TRACKING has to stand down
  // for the toggle, exactly like blur and browser-window-focus do. Without it the panel was
  // hidden here, before tray.on('click') ran, and the click then reopened it — which is precisely
  // why the icon could not close the panel.
  //
  // It showed up only while Orchestra was frontmost because that is a delivery race: an active
  // app gets distributed notifications promptly, so this landed BEFORE the click; in the
  // background it arrived after, when the panel was already closed and hiding was a no-op. The
  // guard removes the dependency on that ordering rather than betting on it.
  //
  // App activation is deliberately NOT given the same stand-down. Clicking our own icon never
  // brings another app forward, so the pointer tells us nothing there — and standing down would
  // strand the panel open when the user switches apps with the pointer still resting on the icon,
  // which is exactly what blur and browser-window-focus do in that case. This is the route that
  // covers them.
  if (source === 'menu-tracking' && state.over) return;
  hideTrayPanel();
}

function subscribeTrayForeignClickDismissal() {
  if (process.platform !== 'darwin') return;
  if (trayForeignClickSubscriptions.length) return;
  const subscribe = (unsubscribeName, subscribeFn, event, handler) => {
    try {
      const id = subscribeFn(event, handler);
      if (typeof id === 'number') trayForeignClickSubscriptions.push({ unsubscribeName, id });
    } catch {
      // A notification we cannot subscribe to just costs us that one dismissal path; the tray
      // icon, Escape, and the other windows' focus still close the panel.
    }
  };
  subscribe(
    'unsubscribeNotification',
    (event, handler) => systemPreferences.subscribeNotification(event, handler),
    MENU_TRACKING_NOTIFICATION,
    () => dismissTrayPanelForForeignClick('menu-tracking')
  );
  subscribe(
    'unsubscribeWorkspaceNotification',
    (event, handler) => systemPreferences.subscribeWorkspaceNotification(event, handler),
    APP_ACTIVATED_NOTIFICATION,
    () => {
      // Deferred a tick so app.on('did-become-active') has landed when this is us coming forward
      // — showTrayPanel focuses the panel when Orchestra is already active, and that must not
      // read as a foreign click.
      setImmediate(() => {
        if (orchestraAppActive) {
          trayTrace('app-activated', { skipped: 'orchestra-is-active' });
          return;
        }
        dismissTrayPanelForForeignClick('app-activated');
      });
    }
  );
}

function unsubscribeTrayForeignClickDismissal() {
  for (const { unsubscribeName, id } of trayForeignClickSubscriptions) {
    try {
      systemPreferences[unsubscribeName](id);
    } catch {
      // Shutting down; a stuck subscription cannot outlive the process anyway.
    }
  }
  trayForeignClickSubscriptions = [];
}

function isTrayIpcSender(event) {
  return !!(
    trayWindow &&
    !trayWindow.isDestroyed() &&
    !trayWindow.webContents.isDestroyed() &&
    event.sender === trayWindow.webContents
  );
}

function isValidTrayId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256;
}

function trayDisplayForBounds(bounds) {
  const point = {
    x: Math.round(bounds.x + bounds.width / 2),
    y: Math.round(bounds.y + bounds.height / 2),
  };
  return screen.getDisplayNearestPoint(point);
}

function applyTrayWindowGeometry(requestedHeight = trayRequestedHeight) {
  if (!trayWindow || trayWindow.isDestroyed() || !trayAnchorBounds) return;
  const display = trayDisplayForBounds(trayAnchorBounds);
  const geometry = calculateTrayPanelGeometry({
    anchor: trayAnchorBounds,
    workArea: display.workArea,
    // The renderer reports the panel's own height; the window also carries the arrow strip.
    naturalHeight: requestedHeight + TRAY_PANEL_ARROW_HEIGHT,
    panelWidth: TRAY_PANEL_WIDTH,
    minHeight: TRAY_PANEL_MIN_HEIGHT,
    maxHeight: TRAY_PANEL_MAX_HEIGHT,
    gap: TRAY_PANEL_GAP,
    margin: TRAY_PANEL_SCREEN_MARGIN,
    fixedContentHeight: TRAY_PANEL_FIXED_CONTENT_HEIGHT + TRAY_PANEL_ARROW_HEIGHT,
    usefulTaskHeight: TRAY_PANEL_USEFUL_TASK_HEIGHT,
    arrowInset: TRAY_PANEL_ARROW_EDGE_INSET,
  });
  const [currentWidth, currentHeight] = trayWindow.getContentSize();
  if (currentWidth !== geometry.width || currentHeight !== geometry.height) {
    trayWindow.setContentSize(geometry.width, geometry.height, false);
  }
  const [currentX, currentY] = trayWindow.getPosition();
  if (currentX !== geometry.x || currentY !== geometry.y) {
    trayWindow.setPosition(geometry.x, geometry.y, false);
  }
  sendTrayArrow(geometry);
  return geometry;
}

function sendTrayArrow(geometry) {
  if (!trayWindow || trayWindow.isDestroyed() || trayWindow.webContents.isDestroyed()) return;
  lastTrayArrow = { x: geometry.arrowX, placement: geometry.placement };
  trayWindow.webContents.send('orchestra-tray:arrow', lastTrayArrow);
}

function positionTrayWindow() {
  applyTrayWindowGeometry();
}

function setTrayWindowHeight(requestedHeight) {
  if (!trayWindow || trayWindow.isDestroyed()) return;
  trayRequestedHeight = requestedHeight;
  applyTrayWindowGeometry(requestedHeight);
}

function createTrayWindow() {
  if (trayWindow && !trayWindow.isDestroyed()) return trayWindow;
  trayWindow = new BrowserWindow({
    // A macOS "panel" (NSPanel) is non-activating: it can appear on another app's full-screen
    // Space. A regular window from a Dock-bearing app cannot, no matter its level — macOS only
    // honors fullScreenAuxiliary for panels or accessory (Dock-less) apps, and Orchestra keeps
    // its Dock icon.
    type: process.platform === 'darwin' ? 'panel' : undefined,
    width: TRAY_PANEL_WIDTH,
    height: TRAY_PANEL_INITIAL_HEIGHT,
    useContentSize: true,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    roundedCorners: true,
    hasShadow: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hiddenInMissionControl: true,
    // The panel is shown without activating Orchestra, so the first click must reach the row
    // rather than being consumed as an app-activation click.
    acceptFirstMouse: true,
    webPreferences: {
      preload: path.join(__dirname, 'tray_preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      spellcheck: false,
    },
  });
  if (process.platform === 'darwin') {
    // skipTransformProcessType keeps Electron from flipping the process between regular and
    // accessory while applying the collection behavior; that transform is a known source of
    // Space/activation misbehavior, which is exactly the symptom this panel had.
    trayWindow.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    });
  }
  // 'screen-saver' sits above another application's full-screen window; 'pop-up-menu' does not.
  trayWindow.setAlwaysOnTop(true, 'screen-saver');
  trayWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  trayWindow.on('blur', () => {
    // A blur with the pointer on our own icon is the user toggling the panel shut, and closing it
    // here would leave tray.on('click') looking at an already-closed panel — which would reopen
    // it. Let the click handler own that case; blur only answers "the user moved on".
    const state = trayPointerState();
    trayTrace('blur', { visible: trayWindow.isVisible(), ...state });
    if (state.over) return;
    hideTrayPanel();
  });
  trayWindow.on('closed', () => {
    trayWindow = null;
    trayAnchorBounds = null;
    trayRequestedHeight = TRAY_PANEL_INITIAL_HEIGHT;
    lastTrayArrow = null;
  });
  // Geometry (and with it the arrow position) can be applied before the page finishes loading;
  // replay the last arrow state so a fresh document never misses it.
  trayWindow.webContents.on('did-finish-load', () => {
    if (!lastTrayArrow || !trayWindow || trayWindow.isDestroyed()) return;
    trayWindow.webContents.send('orchestra-tray:arrow', lastTrayArrow);
  });
  trayWindow.loadFile(path.join(__dirname, 'tray.html')).catch((err) => {
    logDesktop(`tray window load failed: ${err.message}`);
  });
  return trayWindow;
}

function registerTrayIpc() {
  if (trayIpcRegistered) return;
  trayIpcRegistered = true;

  ipcMain.handle('orchestra-tray:get-model', async (event) => {
    if (!isTrayIpcSender(event)) return { ok: false, error: 'Invalid tray request.' };
    if (backendPort == null) return { ok: false, error: 'Orchestra is not ready.' };
    try {
      const state = await fetchTrackerState(backendPort);
      const model = await buildCompactTrayModelWithFeeds(state.projects, (projectId, ids) => httpRequestJson(backendPort,
        `/api/projects/${encodeURIComponent(projectId)}/live-feed?tasks=${encodeURIComponent(ids.join(','))}`, { timeoutMs: 2500 }),
      trayLiveFeedCache);
      return { ok: true, model };
    } catch (err) {
      logDesktop(`tray fetch state failed: ${err.message}`);
      return { ok: false, error: 'Could not load tasks.' };
    }
  });

  ipcMain.on('orchestra-tray:hover', (event, payload) => {
    if (isTrayIpcSender(event)) showTrayHover(payload);
  });
  ipcMain.on('orchestra-tray:hover-hide', (event) => {
    if (isTrayIpcSender(event)) hideTrayHover();
  });

  ipcMain.handle('orchestra-tray:focus-task', async (event, payload) => {
    if (!isTrayIpcSender(event)) return { ok: false, error: 'Invalid tray request.' };
    const projectId = payload?.projectId;
    const taskId = payload?.taskId;
    if (!isValidTrayId(projectId) || !isValidTrayId(taskId)) {
      return { ok: false, error: 'Invalid task.' };
    }
    if (backendPort == null) return { ok: false, error: 'Orchestra is not ready.' };

    try {
      const state = await fetchTrackerState(backendPort);
      const project = (Array.isArray(state.projects) ? state.projects : []).find(
        (candidate) =>
          candidate &&
          candidate.id === projectId &&
          !candidate.is_backlog
      );
      const task = (Array.isArray(project?.tasks) ? project.tasks : []).find(
        (candidate) =>
          candidate &&
          candidate.id === taskId &&
          candidate.status !== 'done' &&
          !candidate.is_task_backlog
      );
      if (!project || !task) return { ok: false, error: 'Task is no longer available.' };

      const result = await postTrayItemFocus(backendPort, project, task);
      if (!result?.ok) {
        const error = result?.error || 'Could not focus this task.';
        logDesktop(`tray focus failed project=${projectId} task=${taskId}: ${error}`);
        return { ok: false, error };
      }
      hideTrayPanel();
      return { ok: true };
    } catch (err) {
      logDesktop(`tray focus request failed project=${projectId} task=${taskId}: ${err.message}`);
      return { ok: false, error: 'Could not focus this task.' };
    }
  });

  ipcMain.handle('orchestra-tray:open-main', (event) => {
    if (!isTrayIpcSender(event)) return { ok: false };
    hideTrayPanel();
    showOrCreateMainWindow();
    return { ok: true };
  });

  ipcMain.handle('orchestra-tray:hide', (event) => {
    if (!isTrayIpcSender(event)) return { ok: false };
    hideTrayPanel();
    return { ok: true };
  });

  ipcMain.on('orchestra-tray:content-height', (event, requestedHeight) => {
    if (!isTrayIpcSender(event)) return;
    if (!Number.isFinite(requestedHeight) || requestedHeight <= 0 || requestedHeight > 10_000) {
      return;
    }
    setTrayWindowHeight(requestedHeight);
  });
}

/**
 * Whether the pointer is on Orchestra's own tray icon right now. The ONLY cursor read in this
 * file, and deliberately not about placement: the panel always belongs at the icon the click
 * reported (resolveTrayAnchor), never wherever the pointer has drifted to. This asks a different
 * question — which click caused a blur — and pointerOverTrayIcon (lib/tray_geometry.js) decides.
 */
function trayPointerState() {
  if (process.platform !== 'darwin') return { over: false, reason: 'not-darwin' };
  let pointer;
  try {
    pointer = screen.getCursorScreenPoint();
  } catch (err) {
    return { over: false, reason: `cursor-read-failed:${err.message}` };
  }
  const anchor = trayAnchorBounds;
  const fallback = tray && !tray.isDestroyed() ? tray.getBounds() : null;
  const iconBounds = anchor || fallback;
  return {
    over: pointerOverTrayIcon({ pointer, iconBounds }),
    pointer,
    iconBounds,
    usedFallback: !anchor && !!fallback,
  };
}

function isPointerOverOwnTrayIcon() {
  return trayPointerState().over;
}

function showTrayPanel(bounds, position) {
  trayAnchorBounds = resolveTrayAnchor({
    platform: process.platform,
    bounds,
    position,
    fallbackBounds: tray?.getBounds() || null,
  });
  if (!trayAnchorBounds) return;
  const window = createTrayWindow();
  positionTrayWindow();
  // Show without activating: activating pulls macOS to the Space owning our main window, which is
  // why the panel used to appear only over Orchestra's own full-screen Space.
  trayTrace('show', {});
  window.showInactive();
  // Then take key status WITHOUT activating. This is what a non-activating NSPanel is for, and it
  // is why the window is type:'panel' (createTrayWindow). Measured on Electron 39: with another
  // app frontmost, focus() leaves that app frontmost and never fires app 'did-become-active',
  // while the panel does become the focused window and does blur when another app comes forward.
  //
  // That blur is the whole point — it is what dismisses the panel on a click ANYWHERE outside it,
  // including a click back into the app that was already frontmost, which no notification
  // announces. It also means Escape works every time rather than only when Orchestra was active.
  //
  // (Historical note: this focus() call was previously conditional because focusing DID activate
  // the app and switch Spaces. That was measured on 2026-08-17, when the panel was still an
  // ordinary window; it became type:'panel' the next day, which is what makes this safe.)
  window.focus();
}

/**
 * The tray icon is a plain toggle: open when closed, close when open.
 *
 * It stays a plain toggle because the blur handler stands down while the pointer is on our icon
 * (createTrayWindow), so the panel is still open here when the click that closes it arrives. That
 * replaced a timing guard which compared the blur and the click by clock — and a click held for
 * longer than the window it allowed came through as "reopen", making the icon unable to close the
 * panel at all.
 */
function toggleTrayPanel(bounds, position) {
  const window = createTrayWindow();
  trayTrace('tray-click', { visible: window.isVisible() });
  if (window.isVisible()) {
    hideTrayPanel();
    return;
  }
  showTrayPanel(bounds, position);
}

/**
 * @param {number} port
 */
function createTray(port) {
  backendPort = port;
  if (tray) {
    tray.setToolTip('Orchestra');
    return;
  }

  const icon = getTrayIcon();
  tray = new Tray(icon, trayGuid());
  tray.setToolTip('Orchestra');
  registerTrayIpc();
  createTrayWindow();
  app.on('did-become-active', () => {
    orchestraAppActive = true;
  });
  app.on('did-resign-active', () => {
    orchestraAppActive = false;
  });
  subscribeTrayForeignClickDismissal();
  app.on('will-quit', unsubscribeTrayForeignClickDismissal);

  // How the panel gets dismissed. The panel takes key status without activating the app
  // (showTrayPanel), so its own 'blur' is the primary path and covers a click ANYWHERE outside
  // it — including back into the app that was already frontmost, which nothing announces.
  //   1. blur — trayWindow.on('blur') in createTrayWindow;
  //   2. clicking the tray icon again — tray.on('click') below toggles;
  //   3. focusing any other Orchestra window — handled here;
  //   4. a menu opening anywhere, or another app activating — subscribeTrayForeignClickDismissal
  //      above. Redundant with blur now, and kept as a cheap backstop: every one of these is a
  //      real click elsewhere, so a spurious dismissal is not a way any of them can fail.
  // Pointer position deliberately dismisses nothing: the renderer used to hide the panel when the
  // pointer wandered off it, which closed the panel on a bare mouse move to the desktop.
  app.on('browser-window-focus', (_event, focusedWindow) => {
    if (!trayWindow || trayWindow.isDestroyed()) return;
    if (focusedWindow === trayWindow) return;
    // Same toggle case the blur handler stands down for, reaching us by a second route: while
    // Orchestra is the FRONTMOST app, the key status the panel gives up on an icon click lands on
    // Orchestra's own main window, which fires this. Hiding here would close the panel before
    // tray.on('click') runs, and the click would then reopen it — the icon could never close the
    // panel while Orchestra was in front, which is exactly how this failed.
    const state = trayPointerState();
    trayTrace('browser-window-focus', { visible: trayWindow.isVisible(), ...state });
    if (state.over) return;
    hideTrayPanel();
  });

  const utilityMenu = Menu.buildFromTemplate([
    { label: 'Open Orchestra', click: () => showOrCreateMainWindow() },
    { type: 'separator' },
    { label: 'Quit Orchestra', click: () => app.quit() },
  ]);

  tray.on('click', (_event, bounds, position) => {
    toggleTrayPanel(bounds, position);
  });
  tray.on('right-click', () => {
    hideTrayPanel();
    tray.popUpContextMenu(utilityMenu);
  });
}

function createWindow(url) {
  mainWindow = new BrowserWindow({
    width: 1100,
    height: 760,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      spellcheck: true,
    },
  });

  let shown = false;
  const showWhenReady = () => {
    if (shown || !mainWindow || mainWindow.isDestroyed()) return;
    shown = true;
    mainWindow.show();
    mainWindow.focus();
  };
  mainWindow.once('ready-to-show', showWhenReady);
  mainWindow.webContents.once('did-finish-load', showWhenReady);

  // macOS's default Electron application menu owns Command-H (Hide). Route that accelerator to
  // the renderer only while a task is selected; with no selection the standard app-hide shortcut
  // remains untouched. Auto-repeat is ignored so one held key cannot flicker hide/show progress.
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (!shouldRouteSelectedTaskShortcut(input, mainWindowSelectedTaskShortcutActive)) return;
    event.preventDefault();
    mainWindow.webContents.send('orchestra-task-shortcut', { key: 'h' });
  });

  const sendSpellcheckContextMenuState = (open) => {
    if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) return;
    mainWindow.webContents.send('orchestra-spellcheck-menu-state', { open });
  };

  mainWindow.webContents.on('context-menu', (_event, params) => {
    const menu = new Menu();
    const suggestions = Array.isArray(params.dictionarySuggestions) ? params.dictionarySuggestions : [];
    // Auto TODO leads the menu for a bare [ ] task-text line; one report per right-click.
    const autoTodo = autoTodoMenuItem(autoTodoMenuState, params, Date.now());
    autoTodoMenuState = null;
    if (autoTodo) {
      menu.append(new MenuItem({
        label: autoTodo.label,
        enabled: autoTodo.enabled,
        click: () => {
          if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('orchestra-auto-todo', { token: autoTodo.token });
        },
      }));
      menu.append(new MenuItem({ type: 'separator' }));
    }

    for (const suggestion of suggestions) {
      menu.append(new MenuItem({
        label: suggestion,
        click: () => mainWindow.webContents.replaceMisspelling(suggestion)
      }));
    }

    // Allow users to add the misspelled word to the dictionary
    if (params.misspelledWord) {
      menu.append(
        new MenuItem({
          label: 'Add to dictionary',
          click: () => mainWindow.webContents.session.addWordToSpellCheckerDictionary(params.misspelledWord)
        })
      );
    }

    // Allow users to perform standard text editing options
    if (params.isEditable) {
      if (suggestions.length > 0 || params.misspelledWord) {
        menu.append(new MenuItem({ type: 'separator' }));
      }
      menu.append(new MenuItem({ role: 'undo' }));
      menu.append(new MenuItem({ role: 'redo' }));
      menu.append(new MenuItem({ type: 'separator' }));
      menu.append(new MenuItem({ role: 'cut' }));
      menu.append(new MenuItem({ role: 'copy' }));
      menu.append(new MenuItem({ role: 'paste' }));
      menu.append(new MenuItem({ role: 'selectAll' }));
    } else if (params.selectionText) {
      menu.append(new MenuItem({ role: 'copy' }));
    }

    if (menu.items.length > 0) {
      if (params.isEditable) sendSpellcheckContextMenuState(true);
      menu.popup({
        window: mainWindow,
        callback: () => {
          if (params.isEditable) sendSpellcheckContextMenuState(false);
        },
      });
    }
  });

  mainWindow.webContents.on(
    'did-fail-load',
    (_event, code, desc, urlFailed, isMainFrame) => {
      if (!isMainFrame) return;
      logDesktop(`did-fail-load code=${code} desc=${desc} url=${urlFailed}`);
      dialog.showErrorBox(
        'Orchestra',
        `Could not load the app page (${code}: ${desc}).\nURL: ${urlFailed}\n\nDetails: ${DESKTOP_LOG}`
      );
    }
  );

  mainWindow.loadURL(url);

  mainWindow.on('closed', () => {
    mainWindowSelectedTaskShortcutActive = false;
    mainWindow = null;
  });
}

// O45: when the backend this app started ends because its file access stopped (it saved the board first),
// start a fresh one through the normal startup path; backend_respawn.cjs decides when, and when to stop.
// Restart times are on performance.now(), which never runs backwards: a wall clock set back cannot hold a
// restart up.
let backendRespawnedAtMs = [];
let backendRespawnTimer = null;

// One backend start at a time (the first startup, the Dock icon's, a restart): two at once race for the
// port, and the one that loses quits the app or shows a false "could not restart" dialog.
let backendStartInFlight = null;
function oneBackendStartAtATime(start) {
  const run = Promise.resolve(backendStartInFlight).then(start);
  const settled = run.then(() => {}, () => {});
  backendStartInFlight = settled;
  settled.then(() => { if (backendStartInFlight === settled) backendStartInFlight = null; });
  return run;
}

function watchBackendExit(child) {
  child.once('exit', (code, signal) => {
    if (child !== serverChild) return;
    serverChild = null;
    logDesktop(`backend exited code=${code} signal=${signal}`);
    const decision = decideBackendRespawn({ exitCode: code, signal, quitting: serverShutdownStarted,
      nowMs: performance.now(), respawnedAtMs: backendRespawnedAtMs });
    if (decision.action === 'give-up') {
      logDesktop('backend lost file access too often; not starting another one');
      dialog.showMessageBox({
        type: 'warning',
        message: 'Orchestra keeps losing access to its files',
        detail: 'Orchestra restarted its background service three times in ten minutes and it lost access to its files again, '
          + 'so Orchestra stopped restarting it. Your board was saved each time. Quit and reopen Orchestra.',
      }).catch(() => {});
    } else if (decision.action === 'respawn') {
      logDesktop(`backend lost file access and saved the board; starting a fresh one in ${Math.round(decision.delayMs / 1000)}s`);
      clearTimeout(backendRespawnTimer);
      backendRespawnTimer = setTimeout(() => {
        backendRespawnTimer = null;
        return oneBackendStartAtATime(respawnBackend);
      }, decision.delayMs);
    }
  });
}

async function respawnBackend() {
  if (serverShutdownStarted || (serverChild && serverChild.exitCode == null && serverChild.signalCode == null)) return;
  backendRespawnedAtMs = [...backendRespawnedAtMs, performance.now()].slice(-10);
  try {
    const { port, spawned, child, owner } = await ensureServerReady();
    if (spawned) { serverChild = child; watchBackendExit(child); }
    backendOwner = owner;
    const moved = port !== backendPort;
    createTray(port);
    logDesktop(`backend restarted port=${port} spawned=${spawned}`);
    if (mainWindow && !mainWindow.isDestroyed()) {
      // The open board keeps what is on screen (a half-typed edit included) and fetches the new notice;
      // only a backend on another port needs the page loaded again.
      if (moved) mainWindow.loadURL(`http://127.0.0.1:${port}`);
      else mainWindow.webContents.send('orchestra-backend-restarted');
    }
  } catch (err) {
    logDesktop(`backend restart failed: ${err.message || err}`);
    if (serverShutdownStarted) return;
    dialog.showMessageBox({
      type: 'warning',
      message: 'Orchestra could not restart its background service',
      detail: 'It stopped being able to read and save files, and saved your board first, but a fresh one did not start. '
        + `Quit and reopen Orchestra.\n\nDetails: ${DESKTOP_LOG}`,
    }).catch(() => {});
  }
}

// The Dock icon with no window open ('activate'): open the board through startup() once any backend start
// still running (a restart included) is over, so it finds that backend instead of racing it for the port.
function startupFromDock() {
  return oneBackendStartAtATime(() => (mainWindow === null && !serverShutdownStarted ? startup() : undefined));
}

async function startup() {
  try {
    logDesktop(`startup packaged=${app.isPackaged} appPath=${app.getAppPath()}`);
    const { port, spawned, child, owner } = await ensureServerReady();
    if (spawned) { serverChild = child; watchBackendExit(child); }
    backendOwner = owner;
    logDesktop(`server ready port=${port} spawned=${spawned}`);
    const url = `http://127.0.0.1:${port}`;
    createTray(port);
    createWindow(url);
  } catch (err) {
    console.error('[electron] startup failed:', err);
    logDesktop(`startup failed: ${err.message || err}`);
    await dialog.showErrorBox(
      'Orchestra',
      err.message || String(err)
    );
    app.quit();
  }
}

app.whenReady().then(() => {
  oneBackendStartAtATime(startup);
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('activate', () => {
  if (mainWindow === null && app.isReady()) {
    startupFromDock().catch(console.error);
  }
});

app.on('before-quit', (event) => {
  if (serverShutdownStarted) return;
  serverShutdownStarted = true;
  // Defer the actual quit until the server is gone, so it never lingers
  // listening on the port and gets re-attached to on the next launch.
  event.preventDefault();
  logDesktop('before-quit: shutting down backend server');
  shutdownServer()
    .catch((err) => logDesktop(`server shutdown error: ${err.message || err}`))
    .finally(() => app.exit(0));
});
