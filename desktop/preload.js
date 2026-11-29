// The page's only window into the desktop app: open a link in the user's normal browser.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('rovektDesktop', {
  openExternal: (url) => ipcRenderer.invoke('rovekt:open-external', String(url)),
});
