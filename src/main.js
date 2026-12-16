'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const store = require('./store');
const cache = require('./cache');
const mail = require('./mail-service');
const { authorize } = require('./gmail-oauth');

let mainWindow = null;

// GitHub Releases による自動アップデート（インストーラー版のみ有効）
function setupAutoUpdate() {
  if (!app.isPackaged) return;
  let autoUpdater;
  try { ({ autoUpdater } = require('electron-updater')); } catch (_) { return; }
  autoUpdater.autoDownload = false;
  autoUpdater.on('update-available', async (info) => {
    const result = await dialog.showMessageBox(mainWindow, {
      type: 'info', buttons: ['ダウンロードして更新', 'あとで'], defaultId: 0, cancelId: 1,
      message: `新しいバージョン v${info.version} があります。`,
      detail: 'アカウントや電話帳などのデータはそのまま引き継がれます。',
    });
    if (result.response === 0) autoUpdater.downloadUpdate().catch(() => {});
  });
  autoUpdater.on('update-downloaded', async () => {
    const result = await dialog.showMessageBox(mainWindow, {
      type: 'info', buttons: ['今すぐ再起動して更新', 'あとで'], defaultId: 0, cancelId: 1,
      message: 'アップデートの準備ができました。',
    });
    if (result.response === 0) autoUpdater.quitAndInstall();
  });
  autoUpdater.on('error', () => {});
  autoUpdater.checkForUpdates().catch(() => {});
  // 手動確認用
  ipcMain.handle('app:checkUpdate', async () => {
    try {
      const r = await autoUpdater.checkForUpdates();
      return { ok: true, version: r && r.updateInfo ? r.updateInfo.version : null, current: app.getVersion() };
    } catch (e) {
      return { ok: false, error: e.message, current: app.getVersion() };
    }
  });
}
// 添付ファイル: レンダラーにはIDだけ渡し、実パスはメインプロセスで保持する
const attachmentRegistry = new Map();

function createWindow() {
  const win = new BrowserWindow({
    width: 1180,
    height: 760,
    title: 'きなこメール',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.removeMenu();
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  mainWindow = win;
  // 外部リンクはアプリ内で開かず、既定ブラウザへ
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) require('electron').shell.openExternal(url);
    return { action: 'deny' };
  });
  return win;
}

// 重要操作はメイン側のネイティブ確認を通す（レンダラー侵害時の歯止め）
function confirmInMain(message, detail) {
  const result = dialog.showMessageBoxSync(mainWindow, {
    type: 'question', buttons: ['実行する', 'やめる'], defaultId: 1, cancelId: 1,
    message, detail: detail || '',
  });
  return result === 0;
}

function validateUid(uid) {
  if (!Number.isSafeInteger(uid) || uid < 1 || uid > 0xffffffff) throw new Error('不正なメールIDです。');
  return uid;
}
function validatePort(port, fallback) {
  const n = Number(port) || fallback;
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error('ポート番号が不正です。');
  return n;
}

function wrap(fn) {
  return async (event, ...args) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) {
      return { ok: false, error: '不正な呼び出し元です。' };
    }
    try {
      return { ok: true, data: await fn(...args) };
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : String(e) };
    }
  };
}

function registerIpc() {
  ipcMain.handle('accounts:list', wrap(async () => ({
    accounts: store.listPublic(),
    encryptionAvailable: store.encryptionAvailable(),
  })));

  ipcMain.handle('accounts:addImap', wrap(async (input) => {
    const account = {
      id: crypto.randomUUID(),
      type: 'imap',
      label: input.label || input.email,
      email: input.email.trim(),
      username: (input.username || input.email).trim(),
      password: input.password,
      imapHost: input.imapHost.trim(),
      imapPort: validatePort(input.imapPort, 993),
      imapSecure: input.imapSecure !== false,
      smtpHost: input.smtpHost.trim(),
      smtpPort: validatePort(input.smtpPort, 587),
    };
    await mail.testConnection(account);
    const result = store.add(account);
    return { account: { id: account.id, type: account.type, label: account.label, email: account.email }, ...result };
  }));

  ipcMain.handle('accounts:addGmailAppPassword', wrap(async (input) => {
    const account = {
      id: crypto.randomUUID(),
      type: 'gmail-app-password',
      label: input.label || input.email,
      email: input.email.trim(),
      password: input.appPassword.replace(/\s+/g, ''),
    };
    await mail.testConnection(account);
    const result = store.add(account);
    return { account: { id: account.id, type: account.type, label: account.label, email: account.email }, ...result };
  }));

  ipcMain.handle('accounts:addGmailOAuth', wrap(async (input) => {
    const clientId = input.clientId.trim();
    const clientSecret = input.clientSecret.trim();
    const auth = await authorize(clientId, clientSecret);
    if (!auth.email) throw new Error('Gmailアドレスが取得できませんでした。');
    const account = {
      id: crypto.randomUUID(),
      type: 'gmail-oauth',
      label: input.label || auth.email,
      email: auth.email,
      clientId,
      clientSecret,
      refreshToken: auth.refreshToken,
      accessToken: auth.accessToken,
      accessTokenExpiresAt: auth.accessTokenExpiresAt,
    };
    await mail.testConnection(account);
    const result = store.add(account);
    return { account: { id: account.id, type: account.type, label: account.label, email: account.email }, ...result };
  }));

  ipcMain.handle('accounts:remove', wrap(async (id) => {
    if (!confirmInMain('このアカウントを削除しますか？', '保存された認証情報と暗号化キャッシュも消えます。')) {
      return { removed: false, cancelled: true };
    }
    const result = store.remove(id);
    cache.removeAccount(id);
    return result;
  }));
  ipcMain.handle('mail:list', wrap(async (accountId, offset) => {
    const headers = await mail.listInbox(accountId, 50, Math.max(0, Math.min(100000, Number(offset) || 0)));
    cache.putHeaders(accountId, headers);
    return headers;
  }));
  ipcMain.handle('mail:searchServer', wrap(async (accountId, query) => {
    const headers = await mail.searchInbox(accountId, String(query || '').slice(0, 200), 50);
    cache.putHeaders(accountId, headers);
    return headers;
  }));
  ipcMain.handle('mail:listCached', wrap(async (accountId) => cache.getHeaders(accountId, 50)));
  ipcMain.handle('mail:get', wrap(async (accountId, uid) => {
    const msg = await mail.getMessage(accountId, validateUid(uid));
    cache.putBody(accountId, msg);
    cache.recordSenderOpen(accountId, msg.from);
    const senderAddr = cache.parseAddress(msg.from);
    if (senderAddr.email) cache.addContact(senderAddr.name, senderAddr.email);
    return msg;
  }));
  ipcMain.handle('mail:getCached', wrap(async (accountId, uid) =>
    cache.getBody(accountId, validateUid(uid))));
  ipcMain.handle('cache:stats', wrap(async () => cache.stats()));
  ipcMain.handle('cache:clear', wrap(async () => {
    if (!confirmInMain('暗号化キャッシュを消しますか？', 'メール本体はサーバーに残ります。')) return { cleared: false };
    return cache.clearAll();
  }));
  ipcMain.handle('contacts:list', wrap(async () => cache.listContacts()));
  ipcMain.handle('contacts:add', wrap(async (name, email) => cache.addContact(String(name || ''), String(email || ''))));
  ipcMain.handle('contacts:remove', wrap(async (email) => {
    if (!confirmInMain('電話帳から削除しますか？', String(email || ''))) return { removed: false, cancelled: true };
    return cache.removeContact(String(email || ''));
  }));
  ipcMain.handle('cache:meta', wrap(async (accountId) => cache.getMeta(accountId)));
  ipcMain.handle('cache:snooze', wrap(async (accountId, uid, untilIso) =>
    cache.setSnooze(accountId, validateUid(uid), untilIso ? String(untilIso) : null)));
  ipcMain.handle('cache:search', wrap(async (accountId, query) =>
    cache.search(accountId, String(query || '').slice(0, 200), 50)));
  ipcMain.handle('mail:markRead', wrap(async (accountId, uid, seen) => {
    const result = await mail.markRead(accountId, validateUid(uid), seen === true);
    cache.markSeen(accountId, validateUid(uid), seen === true);
    return result;
  }));
  ipcMain.handle('mail:delete', wrap(async (accountId, uid) => {
    if (!confirmInMain('このメールをゴミ箱へ移動しますか？')) return { deleted: false, cancelled: true };
    const result = await mail.deleteMessage(accountId, validateUid(uid));
    cache.removeMessage(accountId, validateUid(uid));
    return result;
  }));
  ipcMain.handle('mail:send', wrap(async (accountId, payload) => {
    const attachmentPaths = (payload.attachmentIds || []).map((id) => {
      const p = attachmentRegistry.get(id);
      if (!p) throw new Error('添付ファイルが見つかりません。選び直してください。');
      return p;
    });
    if (!confirmInMain('メールを送信しますか？', `宛先: ${String(payload.to || '')}${payload.cc ? '\nCC: ' + String(payload.cc) : ''}${payload.bcc ? '\nBCC: ' + String(payload.bcc) : ''}\n件名: ${String(payload.subject || '(件名なし)')}`)) {
      throw new Error('送信を中止しました。');
    }
    const result = await mail.sendMail(accountId, {
      to: String(payload.to || ''),
      cc: String(payload.cc || ''),
      bcc: String(payload.bcc || ''),
      subject: String(payload.subject || ''),
      text: String(payload.text || ''),
      attachments: attachmentPaths,
      inReplyTo: payload.inReplyTo ? String(payload.inReplyTo) : undefined,
      references: payload.references ? String(payload.references) : undefined,
    });
    (payload.attachmentIds || []).forEach((id) => attachmentRegistry.delete(id));
    cache.recordSent(accountId, payload.to, payload.subject);
    return result;
  }));

  ipcMain.handle('dialog:pickFiles', wrap(async () => {
    const result = await dialog.showOpenDialog({ properties: ['openFile', 'multiSelections'] });
    if (result.canceled) return [];
    return result.filePaths.map((p) => {
      const id = crypto.randomUUID();
      attachmentRegistry.set(id, p);
      return { id, name: path.basename(p) };
    });
  }));

  ipcMain.handle('mail:saveAttachment', wrap(async (accountId, uid, index, filename) => {
    validateUid(uid);
    if (!Number.isSafeInteger(index) || index < 0) throw new Error('不正な添付番号です。');
    const safeName = path.win32.basename(String(filename || 'attachment'))
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') || 'attachment';
    const result = await dialog.showSaveDialog({ defaultPath: safeName });
    if (result.canceled || !result.filePath) return { saved: false };
    const att = await mail.getAttachment(accountId, uid, index);
    fs.writeFileSync(result.filePath, att.content);
    return { saved: true, path: result.filePath };
  }));
}

app.whenReady().then(() => {
  registerIpc();
  createWindow();
  setupAutoUpdate();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
