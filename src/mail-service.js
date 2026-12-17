'use strict';
// IMAP（受信）/ SMTP（送信）。Gmail OAuth は XOAUTH2、他はパスワード認証。
const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');
const nodemailer = require('nodemailer');
const store = require('./store');
const { refreshAccessToken } = require('./gmail-oauth');

async function ensureAccessToken(account) {
  if (account.type !== 'gmail-oauth') return account;
  if (account.accessToken && account.accessTokenExpiresAt > Date.now() + 60 * 1000) return account;
  const refreshed = await refreshAccessToken(account.clientId, account.clientSecret, account.refreshToken);
  store.update(account.id, refreshed);
  return { ...account, ...refreshed };
}

function imapConfig(account) {
  if (account.type === 'gmail-oauth') {
    return {
      host: 'imap.gmail.com', port: 993, secure: true,
      auth: { user: account.email, accessToken: account.accessToken },
      logger: false,
    };
  }
  if (account.type === 'gmail-app-password') {
    return {
      host: 'imap.gmail.com', port: 993, secure: true,
      auth: { user: account.email, pass: account.password },
      logger: false,
    };
  }
  const secure = account.imapSecure !== false;
  return {
    host: account.imapHost,
    port: Number(account.imapPort) || 993,
    secure,
    ...(secure ? {} : { doSTARTTLS: true }), // 平文のまま認証しない
    tls: { minVersion: 'TLSv1.2' },
    auth: { user: account.username || account.email, pass: account.password },
    logger: false,
  };
}

function smtpConfig(account) {
  if (account.type === 'gmail-oauth') {
    return {
      host: 'smtp.gmail.com', port: 465, secure: true,
      auth: {
        type: 'OAuth2', user: account.email,
        clientId: account.clientId, clientSecret: account.clientSecret,
        refreshToken: account.refreshToken, accessToken: account.accessToken,
      },
    };
  }
  if (account.type === 'gmail-app-password') {
    return {
      host: 'smtp.gmail.com', port: 465, secure: true,
      auth: { user: account.email, pass: account.password },
    };
  }
  const port = Number(account.smtpPort) || 587;
  return {
    host: account.smtpHost,
    port,
    secure: port === 465, // 465=SSL、587=STARTTLS
    requireTLS: port !== 465, // STARTTLSできないサーバーには平文で送らない
    tls: { minVersion: 'TLSv1.2' },
    auth: { user: account.username || account.email, pass: account.password },
  };
}

async function withImap(accountId, fn) {
  let account = store.get(accountId);
  if (!account) throw new Error('アカウントが見つかりません。');
  account = await ensureAccessToken(account);
  const client = new ImapFlow(imapConfig(account));
  await client.connect();
  try {
    return await fn(client, account);
  } finally {
    try { await client.logout(); } catch (_) {}
  }
}

async function testConnection(account) {
  const a = await ensureAccessToken(account);
  const client = new ImapFlow(imapConfig(a));
  await client.connect();
  await client.logout();
  const transporter = nodemailer.createTransport(smtpConfig(a));
  await transporter.verify();
}

const FOLDER_DEFS = {
  inbox: { specialUse: null, names: ['INBOX'] },
  sent: { specialUse: '\\Sent', names: ['Sent', 'INBOX.Sent', 'Sent Items', 'INBOX.Sent Items', '送信済み', 'INBOX.送信済み', '[Gmail]/送信済みメール', '[Gmail]/Sent Mail'] },
  drafts: { specialUse: '\\Drafts', names: ['Drafts', 'INBOX.Drafts', '下書き', 'INBOX.下書き', '[Gmail]/下書き', '[Gmail]/Drafts'] },
};
async function resolveMailbox(client, folder) {
  if (!folder || folder === 'inbox') return 'INBOX';
  const def = FOLDER_DEFS[folder];
  if (!def) throw new Error('不明なフォルダです。');
  const mailboxes = await client.list();
  const bySpecialUse = def.specialUse && mailboxes.find((m) => m.specialUse === def.specialUse);
  if (bySpecialUse) return bySpecialUse.path;
  const byName = mailboxes.find((m) => def.names.includes(m.path));
  return byName ? byName.path : null;
}

async function listFolder(accountId, folder = 'inbox', limit = 50, offset = 0) {
  return withImap(accountId, async (client) => {
    const mailboxPath = await resolveMailbox(client, folder);
    if (!mailboxPath) return [];
    const lock = await client.getMailboxLock(mailboxPath);
    try {
      const total = client.mailbox.exists;
      if (!total) return [];
      const end = total - Math.max(0, offset);
      if (end < 1) return [];
      const from = Math.max(1, end - limit + 1);
      const messages = [];
      for await (const msg of client.fetch(`${from}:${end}`, { uid: true, envelope: true, flags: true })) {
        const env = msg.envelope || {};
        const fromAddr = (env.from && env.from[0]) || {};
        const toAddr = (env.to && env.to[0]) || {};
        messages.push({
          uid: msg.uid,
          subject: env.subject || '(件名なし)',
          from: fromAddr.name ? `${fromAddr.name} <${fromAddr.address}>` : (fromAddr.address || ''),
          to: toAddr.name ? `${toAddr.name} <${toAddr.address}>` : (toAddr.address || ''),
          date: env.date && !isNaN(new Date(env.date).getTime()) ? new Date(env.date).toISOString() : null,
          seen: msg.flags ? msg.flags.has('\\Seen') : false,
        });
      }
      return messages.reverse();
    } finally {
      lock.release();
    }
  });
}

// サーバー側で過去メールを検索する（件名・差出人・本文）
async function searchInbox(accountId, query, limit = 50) {
  return withImap(accountId, async (client) => {
    const lock = await client.getMailboxLock('INBOX');
    try {
      const uids = await client.search({ text: String(query || '') }, { uid: true });
      const target = (uids || []).slice(-limit);
      if (!target.length) return [];
      const messages = [];
      for await (const msg of client.fetch(target.join(','), { uid: true, envelope: true, flags: true }, { uid: true })) {
        const env = msg.envelope || {};
        const fromAddr = (env.from && env.from[0]) || {};
        messages.push({
          uid: msg.uid,
          subject: env.subject || '(件名なし)',
          from: fromAddr.name ? `${fromAddr.name} <${fromAddr.address}>` : (fromAddr.address || ''),
          date: env.date && !isNaN(new Date(env.date).getTime()) ? new Date(env.date).toISOString() : null,
          seen: msg.flags ? msg.flags.has('\\Seen') : false,
        });
      }
      return messages.reverse();
    } finally {
      lock.release();
    }
  });
}

async function fetchParsed(client, uid) {
  const msg = await client.fetchOne(String(uid), { source: true, size: true }, { uid: true });
    if (msg && msg.size && msg.size > 25 * 1024 * 1024) {
      throw new Error('メールが大きすぎるため表示を中止しました（25MB超）。Webメールで確認してください。');
    }
  if (!msg || !msg.source) throw new Error('メールが見つかりません。');
  return simpleParser(msg.source);
}

async function getMessage(accountId, uid, folder = 'inbox') {
  return withImap(accountId, async (client) => {
    const mailboxPath = await resolveMailbox(client, folder);
    if (!mailboxPath) throw new Error('フォルダが見つかりません。');
    const lock = await client.getMailboxLock(mailboxPath);
    try {
      const parsed = await fetchParsed(client, uid);
      await client.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true }).catch(() => {});
      return {
        uid,
        subject: parsed.subject || '(件名なし)',
        from: parsed.from ? parsed.from.text : '',
        to: parsed.to ? parsed.to.text : '',
        date: parsed.date ? parsed.date.toISOString() : null,
        text: parsed.text || '',
        html: typeof parsed.html === 'string' ? parsed.html : '',
        messageId: parsed.messageId || '',
        attachments: (parsed.attachments || []).map((att, i) => ({
          index: i,
          filename: att.filename || `attachment-${i + 1}`,
          size: att.size || (att.content ? att.content.length : 0),
          contentType: att.contentType || '',
        })),
      };
    } finally {
      lock.release();
    }
  });
}

async function getAttachment(accountId, uid, index, folder = 'inbox') {
  return withImap(accountId, async (client) => {
    const mailboxPath = await resolveMailbox(client, folder);
    if (!mailboxPath) throw new Error('フォルダが見つかりません。');
    const lock = await client.getMailboxLock(mailboxPath);
    try {
      const parsed = await fetchParsed(client, uid);
      const att = (parsed.attachments || [])[index];
      if (!att) throw new Error('添付ファイルが見つかりません。');
      if (att.content && att.content.length > 50 * 1024 * 1024) {
        throw new Error('添付ファイルが大きすぎるため保存を中止しました（50MB超）。');
      }
      return { filename: att.filename || `attachment-${index + 1}`, content: att.content };
    } finally {
      lock.release();
    }
  });
}

async function markRead(accountId, uid, seen = true) {
  return withImap(accountId, async (client) => {
    const lock = await client.getMailboxLock('INBOX');
    try {
      if (seen) await client.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true });
      else await client.messageFlagsRemove(String(uid), ['\\Seen'], { uid: true });
      return true;
    } finally {
      lock.release();
    }
  });
}

async function deleteMessage(accountId, uid, folder = 'inbox') {
  return withImap(accountId, async (client) => {
    // ゴミ箱フォルダ（specialUse \Trash）があれば移動、なければ削除フラグ＋expunge
    // フォルダ一覧が取れないときは完全削除に落とさず中止する
    const mailboxes = await client.list();
    const trash = mailboxes.find((m) => m.specialUse === '\\Trash');
    const trashPath = trash ? trash.path : null;
    if (!trashPath) throw new Error('ゴミ箱フォルダが見つからないため、削除を中止しました。');
    const mailboxPath = await resolveMailbox(client, folder);
    if (!mailboxPath) throw new Error('フォルダが見つかりません。');
    const lock = await client.getMailboxLock(mailboxPath);
    try {
      if (trashPath && trashPath !== mailboxPath) {
        await client.messageMove(String(uid), trashPath, { uid: true });
      } else {
        await client.messageDelete(String(uid), { uid: true });
      }
      return true;
    } finally {
      lock.release();
    }
  });
}

// 送信済みフォルダを探す。specialUse \Sent を最優先し、無ければよくある名前、
// それも無ければ Sent を作る（さくら等の一般IMAP向け）。
async function findOrCreateSentMailbox(client) {
  const mailboxes = await client.list();
  const bySpecialUse = mailboxes.find((m) => m.specialUse === '\\Sent');
  if (bySpecialUse) return bySpecialUse.path;
  const names = ['Sent', 'INBOX.Sent', 'Sent Items', 'INBOX.Sent Items', '送信済み', 'INBOX.送信済み'];
  const byName = mailboxes.find((m) => names.includes(m.path));
  if (byName) return byName.path;
  await client.mailboxCreate('Sent');
  return 'Sent';
}

async function sendMail(accountId, { to, cc, bcc, subject, text, attachments, inReplyTo, references }) {
  let account = store.get(accountId);
  if (!account) throw new Error('アカウントが見つかりません。');
  account = await ensureAccessToken(account);
  const message = {
    from: account.email,
    to,
    cc: cc || undefined,
    bcc: bcc || undefined,
    subject: subject || '(件名なし)',
    text: text || '',
    attachments: (attachments || []).map((p) => ({ path: p })),
    disableUrlAccess: true,
    inReplyTo: inReplyTo || undefined,
    references: references || undefined,
  };
  // 送信したものと全く同じ内容を送信済みに残せるよう、先に生メールを組み立てる
  const compiler = nodemailer.createTransport({ streamTransport: true, buffer: true });
  const compiled = await compiler.sendMail(message);
  const raw = compiled.message;

  const transporter = nodemailer.createTransport(smtpConfig(account));
  const envelopeTo = [to, cc, bcc].filter(Boolean).join(',');
  await transporter.sendMail({ envelope: { from: account.email, to: envelopeTo }, raw });

  // GmailはGoogle側で自動保存されるため二重保存しない。
  // さくら等の一般IMAPは、サーバーの送信済みフォルダへIMAPで保存する。
  if (account.type === 'gmail-oauth' || account.type === 'gmail-app-password') {
    return { sent: true, savedToSent: true };
  }
  try {
    await withImap(accountId, async (client) => {
      const sentPath = await findOrCreateSentMailbox(client);
      await client.append(sentPath, raw, ['\\Seen']);
    });
    return { sent: true, savedToSent: true };
  } catch (_) {
    // 送信自体は成功しているので、保存失敗で送信エラーにはしない
    return { sent: true, savedToSent: false };
  }
}

const listInbox = (accountId, limit, offset) => listFolder(accountId, 'inbox', limit, offset);
module.exports = { testConnection, listInbox, listFolder, searchInbox, getMessage, getAttachment, markRead, deleteMessage, sendMail };
