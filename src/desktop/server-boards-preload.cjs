const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("serverBoards", {
  bootstrap: () => ipcRenderer.invoke("serverBoards:bootstrap"),
  connect: (address, key) => ipcRenderer.invoke("serverBoards:connect", address, key),
  disconnect: () => ipcRenderer.invoke("serverBoards:disconnect"),
  refresh: (id, after) => ipcRenderer.invoke("serverBoards:refresh", id, after),
  action: (id, action, payload) => ipcRenderer.invoke("serverBoards:action", id, action, payload),
  execution: (id, action, task) => ipcRenderer.invoke("serverBoards:execution", id, action, task),
});
