const { contextBridge, ipcRenderer } = require('electron');

const trayBridge = Object.freeze({
  getModel() {
    return ipcRenderer.invoke('orchestra-tray:get-model');
  },
  focusTask(projectId, taskId) {
    return ipcRenderer.invoke('orchestra-tray:focus-task', { projectId, taskId });
  },
  openMain() {
    return ipcRenderer.invoke('orchestra-tray:open-main');
  },
  hide() {
    return ipcRenderer.invoke('orchestra-tray:hide');
  },
  // The row's hover card, drawn by the main process beside the panel (electron/main.cjs showTrayHover).
  showHover(rect, hover) {
    ipcRenderer.send('orchestra-tray:hover', {
      top: Number(rect?.top) || 0,
      bottom: Number(rect?.bottom) || 0,
      dark: !!window.matchMedia?.('(prefers-color-scheme: dark)').matches,
      todo: hover?.todo, autoContext: hover?.autoContext, commands: hover?.commands, usage: hover?.usage,
    });
  },
  hideHover() {
    ipcRenderer.send('orchestra-tray:hover-hide');
  },
  reportContentHeight(height) {
    ipcRenderer.send('orchestra-tray:content-height', height);
  },
  onArrow(callback) {
    ipcRenderer.on('orchestra-tray:arrow', (_event, payload) => callback(payload));
  },
});

contextBridge.exposeInMainWorld('orchestraTray', trayBridge);
