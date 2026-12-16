'use strict';
// アカウント情報（パスワード・トークン含む）を safeStorage で暗号化して保存する。
// safeStorage が使えない環境ではファイルに保存せず、メモリ上のみで保持して警告フラグを返す。
const fs = require('fs');
const path = require('path');
const { app, safeStorage } = require('electron');

let accounts = [];
let loaded = false;
let loadError = null;

function filePath() {
  return path.join(app.getPath('userData'), 'accounts.enc.json');
}

function encryptionAvailable() {
  try {
    return safeStorage.isEncryptionAvailable();
  } catch (_) {
    return false;
  }
}

function load() {
  if (loaded) return accounts;
  loaded = true;
  try {
    const raw = fs.readFileSync(filePath(), 'utf8');
    const data = JSON.parse(raw);
    if (data && data.encrypted && encryptionAvailable()) {
      const plain = safeStorage.decryptString(Buffer.from(data.encrypted, 'base64'));
      accounts = JSON.parse(plain);
    } else if (data && (data.encrypted || Object.keys(data).length)) {
      // 形式不正・暗号化不可で読めない既存ファイルは、上書きで消さない
      loadError = new Error('保存済みアカウント情報を読み取れませんでした');
    }
  } catch (e) {
    accounts = [];
    // ファイルが無い（初回）以外は破損の可能性があるので、上書き保存を止める
    if (e.code !== 'ENOENT') loadError = e;
  }
  return accounts;
}

function save() {
  if (loadError) {
    return { saved: false, warning: '保存済みアカウント情報が読み取れなかったため、上書きを中止しました。既存データ保護のため、このセッション内のみで動作します。' };
  }
  if (!encryptionAvailable()) {
    return { saved: false, warning: 'この環境では暗号化保存（safeStorage）が使えないため、アカウント情報は保存されません。アプリを閉じると消えます。' };
  }
  const encrypted = safeStorage.encryptString(JSON.stringify(accounts)).toString('base64');
  fs.mkdirSync(path.dirname(filePath()), { recursive: true });
  const tmp = filePath() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, encrypted }), { mode: 0o600 });
  fs.renameSync(tmp, filePath());
  return { saved: true };
}

function listPublic() {
  return load().map((a) => ({
    id: a.id,
    type: a.type, // 'imap' | 'gmail-oauth' | 'gmail-app-password'
    label: a.label,
    email: a.email,
  }));
}

function get(id) {
  return load().find((a) => a.id === id) || null;
}

function add(account) {
  load();
  accounts.push(account);
  return save();
}

function update(id, patch) {
  load();
  const a = accounts.find((x) => x.id === id);
  if (a) Object.assign(a, patch);
  return save();
}

function remove(id) {
  load();
  accounts = accounts.filter((a) => a.id !== id);
  return save();
}

module.exports = { listPublic, get, add, update, remove, encryptionAvailable };
