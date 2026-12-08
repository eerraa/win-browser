const { contextBridge, ipcRenderer } = require('electron');

const prefix = '--wb-runner-nonce=';
const argument = process.argv.find(value => value.startsWith(prefix));
const nonce = argument ? argument.slice(prefix.length) : '';
contextBridge.exposeInMainWorld('__wbBridge', Object.freeze({
  call: (op, args) => ipcRenderer.invoke('wb-runner:op', nonce, String(op), args),
}));
