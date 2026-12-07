const { contextBridge, ipcRenderer } = require('electron');

// Optional bridge for future native APIs; renderer works unchanged without it.
const desktopBridge = {
  platform: process.platform,
  onSpellcheckMenuState(callback) {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('orchestra-spellcheck-menu-state', listener);
    return () => {
      ipcRenderer.removeListener('orchestra-spellcheck-menu-state', listener);
    };
  },
  // Synchronous on purpose: the native context menu for this same right-click reads it next.
  setAutoTodoMenuState(menuState) {
    ipcRenderer.sendSync('orchestra-auto-todo-menu-state', menuState && typeof menuState === 'object'
      ? { token: menuState.token, enabled: menuState.enabled === true, reason: String(menuState.reason || '') }
      : null);
  },
  onAutoTodo(callback) {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, request) => callback(request);
    ipcRenderer.on('orchestra-auto-todo', listener);
    return () => {
      ipcRenderer.removeListener('orchestra-auto-todo', listener);
    };
  },
  // The app started a fresh background service after file access stopped (O45): fetch the board again.
  onBackendRestarted(callback) {
    if (typeof callback !== 'function') return () => {};
    const listener = () => callback();
    ipcRenderer.on('orchestra-backend-restarted', listener);
    return () => {
      ipcRenderer.removeListener('orchestra-backend-restarted', listener);
    };
  },
  setSelectedTaskShortcutActive(active) {
    ipcRenderer.send('orchestra-selected-task-shortcut-active', active === true);
  },
  onTaskShortcut(callback) {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, shortcut) => callback(shortcut);
    ipcRenderer.on('orchestra-task-shortcut', listener);
    return () => {
      ipcRenderer.removeListener('orchestra-task-shortcut', listener);
    };
  },
};
contextBridge.exposeInMainWorld('orchestraDesktop', desktopBridge);
contextBridge.exposeInMainWorld('agentTaskTrackerDesktop', desktopBridge);
