const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("serverBoards", {
  onDesktopView: listener => {
    ipcRenderer.on("desktop:view", async (event, { args }) => {
      const [port] = event.ports;
      try {
        port.postMessage({ result: await listener(...args) });
      } catch (error) {
        port.postMessage({ error: error.message });
      } finally {
        port.close();
      }
    });
  },
  bootstrap: () => ipcRenderer.invoke("serverBoards:bootstrap"),
  connect: (address, key) => ipcRenderer.invoke("serverBoards:connect", address, key),
  disconnect: () => ipcRenderer.invoke("serverBoards:disconnect"),
  refresh: (id, after) => ipcRenderer.invoke("serverBoards:refresh", id, after),
  action: (id, action, payload) => ipcRenderer.invoke("serverBoards:action", id, action, payload),
  execution: (id, action, task) => ipcRenderer.invoke("serverBoards:execution", id, action, task),
});
