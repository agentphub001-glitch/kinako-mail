'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('mailApp', {
  listAccounts: () => ipcRenderer.invoke('accounts:list'),
  addImap: (input) => ipcRenderer.invoke('accounts:addImap', input),
  addGmailAppPassword: (input) => ipcRenderer.invoke('accounts:addGmailAppPassword', input),
  addGmailOAuth: (input) => ipcRenderer.invoke('accounts:addGmailOAuth', input),
  removeAccount: (id) => ipcRenderer.invoke('accounts:remove', id),
  listMail: (accountId, offset) => ipcRenderer.invoke('mail:list', accountId, offset || 0),
  searchServerMail: (accountId, query) => ipcRenderer.invoke('mail:searchServer', accountId, query),
  listCachedMail: (accountId) => ipcRenderer.invoke('mail:listCached', accountId),
  getMail: (accountId, uid) => ipcRenderer.invoke('mail:get', accountId, uid),
  getCachedMail: (accountId, uid) => ipcRenderer.invoke('mail:getCached', accountId, uid),
  cacheStats: () => ipcRenderer.invoke('cache:stats'),
  clearCache: () => ipcRenderer.invoke('cache:clear'),
  cacheMeta: (accountId) => ipcRenderer.invoke('cache:meta', accountId),
  snoozeMail: (accountId, uid, untilIso) => ipcRenderer.invoke('cache:snooze', accountId, uid, untilIso),
  checkUpdate: () => ipcRenderer.invoke('app:checkUpdate'),
  onUpdateProgress: (cb) => ipcRenderer.on('app:updateProgress', (_e, percent) => cb(percent)),
  listContacts: () => ipcRenderer.invoke('contacts:list'),
  addContact: (name, email) => ipcRenderer.invoke('contacts:add', name, email),
  removeContact: (email) => ipcRenderer.invoke('contacts:remove', email),
  searchCache: (accountId, query) => ipcRenderer.invoke('cache:search', accountId, query),
  markRead: (accountId, uid, seen) => ipcRenderer.invoke('mail:markRead', accountId, uid, seen),
  deleteMail: (accountId, uid) => ipcRenderer.invoke('mail:delete', accountId, uid),
  sendMail: (accountId, payload) => ipcRenderer.invoke('mail:send', accountId, payload),
  pickFiles: () => ipcRenderer.invoke('dialog:pickFiles'),
  saveAttachment: (accountId, uid, index, filename) =>
    ipcRenderer.invoke('mail:saveAttachment', accountId, uid, index, filename),
});
