'use strict';
// 暗号化キャッシュ: メールの本体はサーバー、ここは表示を速くするための写し。
// データ全体を AES-256-GCM で暗号化し、鍵は safeStorage（WindowsではDPAPI）で包んで保存する。
// 添付ファイルの中身は保存しない（名前とサイズだけ）。壊れても消して取り直せる設計。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { app, safeStorage } = require('electron');

const MAX_PER_ACCOUNT = 500;
let data = null; // { version, accounts: { [accountId]: { headers: [], bodies: { [uid]: msg }, updatedAt } } }
let key = null;

function filePath() {
  return path.join(app.getPath('userData'), 'cache.enc.json');
}

function encryptionAvailable() {
  try {
    return !!(safeStorage && safeStorage.isEncryptionAvailable());
  } catch (_) {
    return false;
  }
}

function encryptData(plainBuffer, keyBuffer) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyBuffer, iv);
  const encrypted = Buffer.concat([cipher.update(plainBuffer), cipher.final()]);
  return { iv, tag: cipher.getAuthTag(), encrypted };
}

function decryptData(encrypted, keyBuffer, iv, tag) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuffer, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]);
}

function emptyData() {
  return { version: 1, accounts: {}, contacts: [], drafts: [] };
}

function load() {
  if (data) return data;
  data = emptyData();
  if (!encryptionAvailable()) return data;
  try {
    const raw = JSON.parse(fs.readFileSync(filePath(), 'utf8'));
    if (raw.version !== 1 || !raw.wrappedKey || !raw.iv || !raw.tag || !raw.data) return data;
    const keyB64 = safeStorage.decryptString(Buffer.from(raw.wrappedKey, 'base64'));
    key = Buffer.from(keyB64, 'base64');
    if (key.length !== 32) { key = null; return data; }
    const plain = decryptData(
      Buffer.from(raw.data, 'base64'), key,
      Buffer.from(raw.iv, 'base64'), Buffer.from(raw.tag, 'base64'),
    );
    const parsed = JSON.parse(plain.toString('utf8'));
    if (parsed && parsed.accounts && typeof parsed.accounts === 'object') data = parsed;
  } catch (e) {
    // キャッシュは写しなので、読めなければ空から作り直す（メール本体はサーバーにある）
    data = emptyData();
    key = null;
  }
  return data;
}

function save() {
  if (!encryptionAvailable()) return { saved: false, reason: 'encryption-unavailable' };
  load();
  if (!key) key = crypto.randomBytes(32);
  const plain = Buffer.from(JSON.stringify(data), 'utf8');
  const { iv, tag, encrypted } = encryptData(plain, key);
  const wrappedKey = safeStorage.encryptString(key.toString('base64')).toString('base64');
  const out = {
    version: 1,
    wrappedKey,
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: encrypted.toString('base64'),
  };
  fs.mkdirSync(path.dirname(filePath()), { recursive: true });
  const tmp = filePath() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(out), { mode: 0o600 });
  fs.renameSync(tmp, filePath());
  return { saved: true };
}

function accountEntry(accountId) {
  load();
  if (!data.accounts[accountId]) {
    data.accounts[accountId] = { headers: [], bodies: {}, updatedAt: null, snoozes: {}, sent: [], senderStats: {} };
  }
  const entry = data.accounts[accountId];
  if (!entry.snoozes) entry.snoozes = {};
  if (!entry.sent) entry.sent = [];
  if (!entry.senderStats) entry.senderStats = {};
  return entry;
}

function prune(entry) {
  entry.headers.sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));
  entry.headers = entry.headers.slice(0, MAX_PER_ACCOUNT);
  const keep = new Set(entry.headers.map((h) => String(h.uid)));
  for (const uid of Object.keys(entry.bodies)) {
    if (!keep.has(uid)) delete entry.bodies[uid];
  }
}

// 一覧（最新50件）を写しに取り込む。古い写しは最大500件まで残す。
function putHeaders(accountId, headers) {
  const entry = accountEntry(accountId);
  const byUid = new Map(entry.headers.map((h) => [h.uid, h]));
  for (const h of headers) {
    byUid.set(h.uid, {
      uid: h.uid, subject: h.subject, from: h.from, date: h.date, seen: !!h.seen,
    });
  }
  entry.headers = [...byUid.values()];
  entry.updatedAt = new Date().toISOString();
  prune(entry);
  return save();
}

function getHeaders(accountId, limit = 50) {
  const entry = accountEntry(accountId);
  return entry.headers.slice(0, limit).map((h) => ({ ...h }));
}

// 本文の写し。添付は名前・サイズだけ残し、中身は保存しない。
function putBody(accountId, msg) {
  const entry = accountEntry(accountId);
  entry.bodies[String(msg.uid)] = {
    uid: msg.uid,
    subject: msg.subject,
    from: msg.from,
    to: msg.to,
    date: msg.date,
    text: msg.text || '',
    html: msg.html || '',
    messageId: msg.messageId || '',
    attachments: (msg.attachments || []).map((a) => ({
      index: a.index, filename: a.filename, size: a.size, contentType: a.contentType || '',
    })),
  };
  const header = entry.headers.find((h) => h.uid === msg.uid);
  if (header) header.seen = true;
  prune(entry);
  return save();
}

function getBody(accountId, uid) {
  const entry = accountEntry(accountId);
  const body = entry.bodies[String(uid)];
  return body ? JSON.parse(JSON.stringify(body)) : null;
}

function markSeen(accountId, uid, seen) {
  const entry = accountEntry(accountId);
  const header = entry.headers.find((h) => h.uid === uid);
  if (header) header.seen = !!seen;
  return save();
}

function removeMessage(accountId, uid) {
  const entry = accountEntry(accountId);
  entry.headers = entry.headers.filter((h) => h.uid !== uid);
  delete entry.bodies[String(uid)];
  return save();
}

function removeAccount(accountId) {
  load();
  delete data.accounts[accountId];
  return save();
}

function clearAll() {
  data = emptyData();
  key = null;
  try { fs.unlinkSync(filePath()); } catch (_) {}
  return { saved: true, cleared: true };
}

function stats() {
  load();
  let headers = 0;
  let bodies = 0;
  for (const entry of Object.values(data.accounts)) {
    headers += entry.headers.length;
    bodies += Object.keys(entry.bodies).length;
  }
  return { headers, bodies, encryptionAvailable: encryptionAvailable(), maxPerAccount: MAX_PER_ACCOUNT };
}

function setSnooze(accountId, uid, untilIso) {
  const entry = accountEntry(accountId);
  if (untilIso) entry.snoozes[String(uid)] = untilIso;
  else delete entry.snoozes[String(uid)];
  return save();
}

function recordSent(accountId, to, subject) {
  for (const part of String(to || '').split(',')) {
    const addr = parseAddress(part);
    if (addr.email) addContact(addr.name, addr.email);
  }
  const entry = accountEntry(accountId);
  entry.sent.unshift({ to: String(to || ''), subject: String(subject || ''), date: new Date().toISOString() });
  entry.sent = entry.sent.slice(0, 200);
  return save();
}

function recordSenderOpen(accountId, from) {
  const entry = accountEntry(accountId);
  const key = String(from || '');
  if (!key) return { saved: false };
  entry.senderStats[key] = (entry.senderStats[key] || 0) + 1;
  return save();
}

function getMeta(accountId) {
  const entry = accountEntry(accountId);
  return JSON.parse(JSON.stringify({
    snoozes: entry.snoozes, sent: entry.sent, senderStats: entry.senderStats,
  }));
}

// 件名・差出人・保存済み本文を横断検索する（端末内だけ）
function search(accountId, query, limit = 50) {
  const entry = accountEntry(accountId);
  const q = String(query || '').trim().toLowerCase();
  if (!q) return [];
  const terms = q.split(/\s+/).filter(Boolean);
  const results = [];
  for (const h of entry.headers) {
    const body = entry.bodies[String(h.uid)];
    const hay = `${h.from} ${h.subject} ${body ? body.text : ''}`.toLowerCase();
    if (terms.every((t) => hay.includes(t))) {
      results.push({ ...h, snippet: body ? body.text.replace(/\s+/g, ' ').slice(0, 80) : '' });
    }
    if (results.length >= limit) break;
  }
  return results;
}

function parseAddress(value) {
  const raw = String(value || '').trim();
  const m = raw.match(/^(.*?)<([^>]+)>$/);
  if (m) return { name: m[1].trim().replace(/^"|"$/g, ''), email: m[2].trim() };
  return { name: '', email: raw };
}

function addContact(name, email) {
  load();
  if (!data.contacts) data.contacts = [];
  const cleanEmail = String(email || '').trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(cleanEmail)) return { saved: false };
  const existing = data.contacts.find((c) => c.email.toLowerCase() === cleanEmail.toLowerCase());
  if (existing) {
    if (name && !existing.name) existing.name = String(name).trim();
  } else {
    data.contacts.push({ name: String(name || '').trim(), email: cleanEmail });
    data.contacts.sort((a, b) => (a.name || a.email).localeCompare(b.name || b.email, 'ja'));
    data.contacts = data.contacts.slice(0, 1000);
  }
  return save();
}

function listContacts() {
  load();
  return JSON.parse(JSON.stringify(data.contacts || []));
}

function removeContact(email) {
  load();
  if (!data.contacts) data.contacts = [];
  data.contacts = data.contacts.filter((c) => c.email.toLowerCase() !== String(email || '').toLowerCase());
  return save();
}


function listDrafts(accountId) {
  const data = load();
  return JSON.parse(JSON.stringify((data.drafts || [])
    .filter((d) => !accountId || d.accountId === accountId)
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))));
}
function saveDraft(draft) {
  const data = load();
  if (!data.drafts) data.drafts = [];
  const now = new Date().toISOString();
  const clean = {
    id: draft.id || require('crypto').randomUUID(),
    accountId: String(draft.accountId || ''),
    to: String(draft.to || '').slice(0, 2000),
    cc: String(draft.cc || '').slice(0, 2000),
    bcc: String(draft.bcc || '').slice(0, 2000),
    subject: String(draft.subject || '').slice(0, 1000),
    text: String(draft.text || '').slice(0, 500000),
    updatedAt: now,
  };
  const idx = data.drafts.findIndex((d) => d.id === clean.id);
  if (idx >= 0) data.drafts[idx] = clean; else data.drafts.unshift(clean);
  data.drafts = data.drafts.slice(0, 200);
  save();
  return clean;
}
function removeDraft(id) {
  const data = load();
  if (!data.drafts) data.drafts = [];
  data.drafts = data.drafts.filter((d) => d.id !== id);
  save();
  return { removed: true };
}

module.exports = {
  putHeaders, getHeaders, putBody, getBody, markSeen, removeMessage,
  removeAccount, clearAll, stats, encryptionAvailable,
  setSnooze, recordSent, recordSenderOpen, getMeta, search, addContact, listContacts, removeContact, parseAddress,
  _encryptData: encryptData, _decryptData: decryptData, listDrafts, saveDraft, removeDraft };
