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
  reportContentHeight(height) {
    ipcRenderer.send('orchestra-tray:content-height', height);
  },
  onArrow(callback) {
    ipcRenderer.on('orchestra-tray:arrow', (_event, payload) => callback(payload));
  },
});

contextBridge.exposeInMainWorld('orchestraTray', trayBridge);
