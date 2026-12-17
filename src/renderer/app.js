'use strict';
const $ = (sel) => document.querySelector(sel);
const state = {
  accounts: [],
  currentAccountId: null,
  messages: [],
  currentUid: null,
  currentFolder: 'inbox',
  drafts: [],
  composeDraftId: null,
  currentMessage: null,
  composeAttachments: [],
  replyContext: null,
  view: 'dashboard',
  dashboard: { byAccount: {}, updatedAt: null, loading: false, stale: false },
  cacheStats: null,
  searchQuery: '',
  metaByAccount: {},
  focusMode: false,
  briefingText: '',
  noticeTargets: [],
};

function setStatus(text) { $('#status').textContent = text || ''; }

function unwrap(result) {
  if (!result || !result.ok) throw new Error((result && result.error) || '不明なエラーです');
  return result.data;
}

function formatDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function showView(view) {
  state.view = view;
  $('#dashboard-pane').classList.toggle('hidden', view !== 'dashboard');
  $('#list-pane').classList.toggle('hidden', view !== 'inbox');
  $('#read-pane').classList.toggle('hidden', view !== 'inbox');
  $('#nav-dashboard').classList.toggle('active', view === 'dashboard');
  $('#nav-inbox').classList.toggle('active', view === 'inbox' && state.currentFolder === 'inbox');
  $('#nav-sent').classList.toggle('active', view === 'inbox' && state.currentFolder === 'sent');
  $('#nav-drafts').classList.toggle('active', view === 'inbox' && state.currentFolder === 'drafts');
}

function isToday(iso) {
  if (!iso) return false;
  const d = new Date(iso); const now = new Date();
  return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
}

function isWithinDays(iso, days) {
  if (!iso) return false;
  return Date.now() - new Date(iso).getTime() <= days * 24 * 60 * 60 * 1000;
}

async function refreshCacheStats() {
  try {
    state.cacheStats = unwrap(await window.mailApp.cacheStats());
    const el = $('#cache-status');
    if (el) {
      el.textContent = state.cacheStats.encryptionAvailable
        ? `暗号化キャッシュ: ${state.cacheStats.headers}件（本文${state.cacheStats.bodies}件）`
        : '暗号化が使えないため、キャッシュは保存されません';
    }
  } catch (_) {}
}

async function loadDashboard() {
  if (state.dashboard.loading) return;
  if (!state.accounts.length) { renderDashboard(); return; }
  state.dashboard.loading = true;
  // まず暗号化キャッシュで即表示し、その後サーバーで最新に差し替える
  const cachedResults = await Promise.allSettled(
    state.accounts.map((a) => window.mailApp.listCachedMail(a.id).then(unwrap))
  );
  let hasCache = false;
  cachedResults.forEach((r, i) => {
    const a = state.accounts[i];
    if (r.status === 'fulfilled' && r.value.length) {
      hasCache = true;
      if (!state.dashboard.byAccount[a.id]) {
        state.dashboard.byAccount[a.id] = { messages: r.value, error: null, stale: true };
      }
    }
  });
  if (hasCache) {
    state.dashboard.stale = true;
    renderDashboard();
  }
  $('#dashboard-updated').textContent = '全アカウントを確認中…';
  const results = await Promise.allSettled(
    state.accounts.map((a) => window.mailApp.listMail(a.id).then(unwrap))
  );
  state.dashboard.stale = false;
  results.forEach((r, i) => {
    const a = state.accounts[i];
    if (r.status === 'fulfilled') {
      state.dashboard.byAccount[a.id] = { messages: r.value, error: null, stale: false };
      if (a.id === state.currentAccountId) { state.messages = r.value; renderList(); }
    } else {
      const cached = state.dashboard.byAccount[a.id];
      if (cached && cached.messages.length) {
        // サーバーにつながらなくても、暗号化キャッシュで表示を続ける
        cached.error = null;
        cached.stale = true;
        state.dashboard.stale = true;
      } else {
        state.dashboard.byAccount[a.id] = { messages: [], error: r.reason.message || String(r.reason), stale: false };
      }
    }
  });
  state.dashboard.updatedAt = new Date();
  state.dashboard.loading = false;
  const metaResults = await Promise.allSettled(
    state.accounts.map((a) => window.mailApp.cacheMeta(a.id).then(unwrap))
  );
  metaResults.forEach((r, i) => {
    if (r.status === 'fulfilled') state.metaByAccount[state.accounts[i].id] = r.value;
  });
  await refreshCacheStats();
  renderDashboard();
}

// 未来型の自動仕分け（端末内だけの推定。外部AIには送らない）
function classifyMessage(m) {
  const text = `${m.from} ${m.subject}`.toLowerCase();
  const isAuto = /no-?reply|noreply|newsletter|mailmag|notification|campaign|お知らせ|通知|メルマガ|広告|セール|クーポン/.test(text);
  const isDeadline = /請求|支払|期限|締切|予約|配送|お届け|更新|メンテナンス|予定|期日|入金|発送/.test(text);
  const isReply = /確認|依頼|質問|打ち合わせ|相談|お願い|について|返信|回答|\?|？/.test(text);
  const isImportant = /セキュリティ|請求|期限|重要|緊急|本人確認/.test(text);
  if (isDeadline) {
    return { key: 'deadline', label: '締切・予定', action: '確認する', important: isImportant,
      reason: '日程や期日に関係しそうです。先に確認するのがおすすめです。' };
  }
  if (isReply && !isAuto) {
    return { key: 'reply', label: '要返信', action: '返信する', important: isImportant,
      reason: '相手からの連絡です。返信が必要そうです。' };
  }
  if (isAuto) {
    return { key: 'notice', label: isImportant ? '重要な通知' : '通知・広告', action: 'まとめて見る', important: isImportant,
      reason: isImportant ? '重要なお知らせの可能性があります。' : '自動通知や案内としてまとめました。' };
  }
  if (!m.seen) {
    return { key: 'reply', label: '要確認', action: '確認する', important: isImportant,
      reason: '未読の連絡です。まず中身を確認しましょう。' };
  }
  return { key: 'notice', label: '連絡', action: '見る', important: isImportant, reason: '' };
}

function summaryCard(num, cap, alert) {
  const div = document.createElement('div');
  div.className = 'summary-card' + (alert ? ' alert' : '');
  const n = document.createElement('div'); n.className = 'num'; n.textContent = num;
  const c = document.createElement('div'); c.className = 'cap'; c.textContent = cap;
  div.append(n, c);
  return div;
}

function openAccountInbox(accountId) {
  state.currentFolder = 'inbox';
  $('#list-title').textContent = '受信トレイ';
  state.currentAccountId = accountId;
  state.currentUid = null;
  renderAccounts();
  showView('inbox');
  const cached = state.dashboard.byAccount[accountId];
  if (cached && !cached.error) {
    state.messages = cached.messages;
    renderList();
    setStatus(`${state.messages.length}件を表示中（最新から）`);
  } else {
    refreshList();
  }
}

function renderDashboard() {
  const summary = $('#dashboard-summary');
  const accountsBox = $('#dashboard-accounts');
  const unreadBox = $('#dashboard-unread');
  const noticesBox = $('#dashboard-notices');
  const waitingBox = $('#dashboard-waiting');
  const healthBox = $('#dashboard-health');
  const brief = $('#dashboard-brief');
  summary.innerHTML = ''; accountsBox.innerHTML = ''; unreadBox.innerHTML = ''; noticesBox.innerHTML = '';
  if (waitingBox) waitingBox.innerHTML = '';
  if (healthBox) healthBox.textContent = '';
  const noticesSection = $('#notices-section');
  if (noticesSection) noticesSection.classList.toggle('hidden', state.focusMode);

  if (!state.accounts.length) {
    $('#dashboard-updated').textContent = 'まずはアカウントを追加してください';
    brief.textContent = 'アカウントを追加すると、やることだけを先に出すダッシュボードになります。';
    const empty = document.createElement('div');
    empty.className = 'dashboard-empty';
    empty.textContent = 'アカウントを追加すると、ここに「今日やること」と通知のまとめが表示されます。';
    unreadBox.appendChild(empty);
    accountsBox.appendChild(empty.cloneNode(true));
    noticesBox.appendChild(empty.cloneNode(true));
    if (waitingBox) waitingBox.appendChild(empty.cloneNode(true));
    return;
  }

  let replyCount = 0, deadlineCount = 0, importantNoticeCount = 0, noticeCount = 0, okCount = 0;
  let snoozedCount = 0, staleUnread = 0, totalUnread = 0;
  const actionAll = [];
  const noticeAll = [];
  for (const a of state.accounts) {
    const entry = state.dashboard.byAccount[a.id];
    if (!entry || entry.error) continue;
    if (!entry.stale) okCount += 1;
    const meta = state.metaByAccount[a.id] || { snoozes: {}, sent: [], senderStats: {} };
    for (const m of entry.messages) {
      if (m.seen) continue;
      totalUnread += 1;
      if (m.date && Date.now() - new Date(m.date).getTime() > 7 * 24 * 60 * 60 * 1000) staleUnread += 1;
      const snoozeUntil = meta.snoozes[String(m.uid)];
      if (snoozeUntil && new Date(snoozeUntil).getTime() > Date.now()) { snoozedCount += 1; continue; }
      const c = classifyMessage(m);
      if (c.key === 'reply') { replyCount += 1; actionAll.push({ account: a, message: m, cls: c }); }
      else if (c.key === 'deadline') { deadlineCount += 1; actionAll.push({ account: a, message: m, cls: c }); }
      else {
        noticeCount += 1;
        if (c.important) importantNoticeCount += 1;
        noticeAll.push({ account: a, message: m, cls: c });
      }
    }
  }
  const todoCount = replyCount + deadlineCount;
  brief.innerHTML = '';
  const briefTitle = document.createElement('b');
  briefTitle.textContent = todoCount
    ? `今日やることは ${todoCount} 件です。`
    : '今日やることはありません。';
  const briefSub = document.createElement('span');
  briefSub.textContent = ` 通知・広告 ${noticeCount} 件は下にまとめてあります。仕分けは端末内だけの推定です。`;
  brief.append(briefTitle, briefSub);
  state.briefingText = `おはようございます。今日やることは${todoCount}件です。要返信${replyCount}件、締切や予定が${deadlineCount}件、重要な通知が${importantNoticeCount}件あります。通知や広告${noticeCount}件はまとめてあります。`;
  state.noticeTargets = noticeAll.map(({ account, message }) => ({ accountId: account.id, uid: message.uid }));

  summary.append(
    summaryCard(replyCount, '要返信・要確認', replyCount > 0),
    summaryCard(deadlineCount, '締切・予定', deadlineCount > 0),
    summaryCard(importantNoticeCount, '重要な通知'),
    summaryCard(noticeCount, 'まとめた通知・広告'),
  );
  const cacheNote = state.cacheStats && state.cacheStats.encryptionAvailable
    ? `／暗号化キャッシュ ${state.cacheStats.headers}件`
    : '';
  $('#dashboard-updated').textContent = state.dashboard.stale
    ? `暗号化キャッシュで表示中（サーバー確認中、または接続できません）${cacheNote}`
    : state.dashboard.updatedAt
      ? `最終確認 ${formatDate(state.dashboard.updatedAt.toISOString())}（各アカウント最新50件の未読から仕分け／接続 ${okCount}/${state.accounts.length}${cacheNote}）`
      : '全アカウントの状況をまとめます';

  // 今日やること
  const senderScore = (v) => {
    const meta = state.metaByAccount[v.account.id] || { senderStats: {} };
    return meta.senderStats[v.message.from] || 0;
  };
  actionAll.sort((x, y) => {
    const rank = (v) => (v.cls.key === 'deadline' ? 0 : 1);
    return rank(x) - rank(y) || senderScore(y) - senderScore(x)
      || new Date(y.message.date || 0) - new Date(x.message.date || 0);
  });
  if (!actionAll.length) {
    const empty = document.createElement('div');
    empty.className = 'dashboard-empty';
    empty.textContent = okCount ? 'やることはありません。全部片付いています。' : 'まだ確認できていません。「全て更新」を押してください。';
    unreadBox.appendChild(empty);
  }
  for (const { account, message, cls } of actionAll.slice(0, 8)) {
    const row = document.createElement('button');
    row.className = 'unread-row';
    const chip = document.createElement('span'); chip.className = 'chip ' + cls.key; chip.textContent = cls.label;
    const main = document.createElement('span'); main.className = 'main';
    const subj = document.createElement('div'); subj.className = 'subj'; subj.textContent = message.subject;
    const from = document.createElement('div'); from.className = 'from';
    const facts = window.KinakoExtract ? window.KinakoExtract.extractFacts(message.subject) : [];
    const factText = facts.length ? `｜${facts.map((f) => f.label).join('・')}` : '';
    const score = senderScore({ account, message });
    const scoreText = score >= 3 ? '｜よくやり取りする相手' : '';
    from.textContent = `${account.label}｜${message.from}｜${cls.reason}${factText}${scoreText}`;
    main.append(subj, from);
    const date = document.createElement('span'); date.className = 'date'; date.textContent = formatDate(message.date);
    row.append(chip, main, date);
    row.addEventListener('click', () => { openAccountInbox(account.id); openMessage(message.uid); });
    unreadBox.appendChild(row);
  }

  // アカウント別
  for (const a of state.accounts) {
    const entry = state.dashboard.byAccount[a.id];
    const card = document.createElement('div');
    card.className = 'account-card';
    const top = document.createElement('div'); top.className = 'top';
    const name = document.createElement('div'); name.className = 'name'; name.textContent = a.label;
    const badge = document.createElement('span');
    const unread = entry && !entry.error ? entry.messages.filter((m) => !m.seen).length : 0;
    badge.className = 'unread-badge' + (unread ? '' : ' zero');
    badge.textContent = entry && entry.error ? 'エラー' : `未読 ${unread}`;
    top.append(name, badge);
    const addr = document.createElement('div'); addr.className = 'addr'; addr.textContent = a.email;
    card.append(top, addr);
    if (!entry) {
      const sub = document.createElement('div'); sub.className = 'sub'; sub.textContent = '確認中…';
      card.appendChild(sub);
    } else if (entry.error) {
      const err = document.createElement('div'); err.className = 'err';
      err.textContent = '接続できませんでした: ' + entry.error;
      card.appendChild(err);
    } else if (entry.messages.length) {
      const latest = entry.messages[0];
      const l = document.createElement('div'); l.className = 'latest';
      l.textContent = '最新: ' + latest.subject;
      const sub = document.createElement('div'); sub.className = 'sub';
      sub.textContent = `${latest.from}　${formatDate(latest.date)}`;
      card.append(l, sub);
    } else {
      const sub = document.createElement('div'); sub.className = 'sub'; sub.textContent = 'メールはまだありません';
      card.appendChild(sub);
    }
    card.addEventListener('click', () => openAccountInbox(a.id));
    accountsBox.appendChild(card);
  }

  // 通知・広告まとめ（差出人ごとに集計）
  const bySender = new Map();
  for (const { account, message, cls } of noticeAll) {
    const key = message.from || '(差出人なし)';
    if (!bySender.has(key)) bySender.set(key, { account, message, cls, count: 0 });
    bySender.get(key).count += 1;
  }
  const groups = [...bySender.values()].sort((x, y) => y.count - x.count);
  if (!groups.length) {
    const empty = document.createElement('div');
    empty.className = 'dashboard-empty';
    empty.textContent = 'まとめる通知はありません。';
    noticesBox.appendChild(empty);
  }
  for (const g of groups.slice(0, 6)) {
    const row = document.createElement('button');
    row.className = 'unread-row';
    const chip = document.createElement('span'); chip.className = 'chip ' + g.cls.key; chip.textContent = g.cls.label;
    const main = document.createElement('span'); main.className = 'main';
    const subj = document.createElement('div'); subj.className = 'subj';
    subj.textContent = g.count > 1 ? `${g.message.from}（${g.count}件）` : g.message.subject;
    const from = document.createElement('div'); from.className = 'from';
    from.textContent = `${g.account.label}｜最新: ${g.message.subject}`;
    main.append(subj, from);
    const date = document.createElement('span'); date.className = 'date'; date.textContent = formatDate(g.message.date);
    row.append(chip, main, date);
    row.addEventListener('click', () => { openAccountInbox(g.account.id); openMessage(g.message.uid); });
    noticesBox.appendChild(row);
  }

  // 返信待ち（このアプリから送って3日以上、相手からの新しいメールがないもの）
  if (waitingBox) {
    const waiting = [];
    for (const a of state.accounts) {
      const meta = state.metaByAccount[a.id] || { sent: [] };
      const entry = state.dashboard.byAccount[a.id];
      const headers = entry && !entry.error ? entry.messages : [];
      for (const sent of meta.sent || []) {
        const ageDays = (Date.now() - new Date(sent.date).getTime()) / (24 * 60 * 60 * 1000);
        if (ageDays < 3) continue;
        const addr = (sent.to.match(/<([^>]+)>/) || [null, sent.to])[1].trim().toLowerCase();
        const replied = headers.some((h) => h.from.toLowerCase().includes(addr)
          && new Date(h.date || 0).getTime() > new Date(sent.date).getTime());
        if (!replied) waiting.push({ account: a, sent, ageDays: Math.floor(ageDays) });
      }
    }
    if (!waiting.length) {
      const empty = document.createElement('div');
      empty.className = 'dashboard-empty';
      empty.textContent = '返信待ちはありません。このアプリから送ったメールで、3日以上返事がないものを出します。';
      waitingBox.appendChild(empty);
    }
    for (const w of waiting.slice(0, 5)) {
      const row = document.createElement('button');
      row.className = 'unread-row';
      const chip = document.createElement('span'); chip.className = 'chip reply'; chip.textContent = `${w.ageDays}日待ち`;
      const main = document.createElement('span'); main.className = 'main';
      const subj = document.createElement('div'); subj.className = 'subj'; subj.textContent = w.sent.subject || '(件名なし)';
      const from = document.createElement('div'); from.className = 'from';
      from.textContent = `${w.account.label}｜宛先: ${w.sent.to}｜タップで催促の下書き`;
      main.append(subj, from);
      row.append(chip, main);
      row.addEventListener('click', () => {
        state.currentAccountId = w.account.id;
        renderAccounts();
        openCompose({
          to: w.sent.to,
          subject: /^re:/i.test(w.sent.subject || '') ? w.sent.subject : 'Re: ' + (w.sent.subject || ''),
          text: 'お世話になっております。先日の件、その後いかがでしょうか。ご確認いただけますと幸いです。',
        });
      });
      waitingBox.appendChild(row);
    }
  }

  if (healthBox) {
    const adRate = totalUnread ? Math.round((noticeCount / totalUnread) * 100) : 0;
    healthBox.textContent = `メール健康診断: 未読${totalUnread}件（7日以上たった未読${staleUnread}件）／通知・広告の割合${adRate}%／あとで見る（スヌーズ中）${snoozedCount}件`;
  }
}

async function loadAccounts(selectId) {
  const data = unwrap(await window.mailApp.listAccounts());
  state.accounts = data.accounts;
  $('#storage-warning').classList.toggle('hidden', data.encryptionAvailable);
  if (selectId) state.currentAccountId = selectId;
  if (!state.accounts.find((a) => a.id === state.currentAccountId)) {
    state.currentAccountId = state.accounts.length ? state.accounts[0].id : null;
  }
  renderAccounts();
  showView('dashboard');
  renderDashboard();
  if (state.currentAccountId) loadDashboard();
  else setStatus('アカウントを追加してください。');
}

function renderAccounts() {
  const box = $('#accounts');
  box.innerHTML = '';
  for (const a of state.accounts) {
    const div = document.createElement('div');
    div.className = 'account' + (a.id === state.currentAccountId ? ' active' : '');
    const remove = document.createElement('button');
    remove.className = 'remove';
    remove.textContent = '✕';
    remove.title = 'このアカウントを削除';
    remove.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!confirm(`「${a.label}」を削除しますか？（メール自体は消えません）`)) return;
      unwrap(await window.mailApp.removeAccount(a.id));
      loadAccounts();
    });
    const label = document.createElement('div');
    label.className = 'label';
    label.textContent = a.label;
    const email = document.createElement('div');
    email.className = 'email';
    email.textContent = a.email;
    div.append(remove, label, email);
    div.addEventListener('click', () => openAccountInbox(a.id));
    box.appendChild(div);
  }
}

const FOLDER_LABELS = { inbox: '受信トレイ', sent: '送信済み', drafts: '下書き' };
async function openFolder(folder) {
  if (!state.currentAccountId) { setStatus('先にアカウントを追加してください。'); return; }
  state.currentFolder = folder;
  state.currentUid = null;
  $('#list-title').textContent = FOLDER_LABELS[folder];
  showView('inbox');
  refreshList();
}

async function refreshList() {
  if (!state.currentAccountId) return;
  if (state.currentFolder === 'drafts') {
    try {
      const local = unwrap(await window.mailApp.listDrafts(state.currentAccountId));
      let server = [];
      try { server = unwrap(await window.mailApp.listFolderMail(state.currentAccountId, 'drafts')); } catch (_) {}
      state.drafts = local;
      state.messages = local.map((d) => ({
        uid: 'draft:' + d.id, draftId: d.id, subject: d.subject || '(件名なし)',
        from: d.to ? `宛先: ${d.to}` : '(宛先なし)', to: d.to, date: d.updatedAt, seen: true, isDraft: true,
      })).concat(server.map((m) => ({ ...m, isServerDraft: true })));
      renderList();
      setStatus(`下書き ${state.messages.length}件（このアプリ内 ${local.length}件／サーバー ${server.length}件）`);
    } catch (e) { setStatus('エラー: ' + e.message); }
    return;
  }
  setStatus('読み込み中…');
  try {
    state.messages = state.currentFolder === 'sent'
      ? unwrap(await window.mailApp.listFolderMail(state.currentAccountId, 'sent'))
      : unwrap(await window.mailApp.listMail(state.currentAccountId));
    state.dashboard.byAccount[state.currentAccountId] = { messages: state.messages, error: null };
    renderList();
    setStatus(`${state.messages.length}件を表示中（最新から）`);
  } catch (e) {
    try {
      const cached = unwrap(await window.mailApp.listCachedMail(state.currentAccountId));
      if (cached.length) {
        state.messages = cached;
        renderList();
        setStatus(`暗号化キャッシュで表示中（接続エラー: ${e.message}）`);
        return;
      }
    } catch (_) {}
    setStatus('エラー: ' + e.message);
  }
}

function renderList() {
  const ul = $('#message-list');
  ul.innerHTML = '';
  const q = state.searchQuery.trim().toLowerCase();
  const visible = q
    ? state.messages.filter((m) => `${m.from} ${m.subject}`.toLowerCase().includes(q))
    : state.messages;
  for (const m of visible) {
    const li = document.createElement('li');
    if (!m.seen) li.classList.add('unread');
    if (m.uid === state.currentUid) li.classList.add('selected');
    const from = document.createElement('div');
    from.className = 'from';
    from.textContent = (m.seen ? '' : '● ') + (state.currentFolder === 'sent' && m.to ? `宛先: ${m.to}` : m.from);
    if (!m.seen) from.classList.add('unread-dot');
    const subject = document.createElement('div');
    subject.className = 'subject';
    subject.textContent = m.subject;
    const date = document.createElement('div');
    date.className = 'date';
    date.textContent = formatDate(m.date);
    if (!m.seen && state.currentFolder === 'inbox') {
      const cls = classifyMessage(m);
      const chip = document.createElement('span');
      chip.className = 'chip ' + cls.key;
      chip.textContent = cls.label;
      date.appendChild(chip);
    }
    li.append(from, subject, date);
    li.addEventListener('click', () => {
      if (m.isDraft) {
        const d = state.drafts.find((x) => x.id === m.draftId);
        if (d) openCompose({ to: d.to, cc: d.cc, bcc: d.bcc, subject: d.subject, text: d.text, draftId: d.id });
      } else {
        openMessage(m.uid);
      }
    });
    if (m.isDraft) {
      const del = document.createElement('button');
      del.className = 'danger draft-delete';
      del.textContent = '下書きを削除';
      del.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        const r = unwrap(await window.mailApp.removeDraft(m.draftId));
        if (r && r.removed) refreshList();
      });
      li.appendChild(del);
    }
    ul.appendChild(li);
  }
}

// HTMLメール: sandbox iframe（スクリプト無効）で表示。外部画像は既定でブロック。
function blockExternalImages(html) {
  return html
    .replace(/\bsrcset\s*=\s*(["'])[^"']*\1/gi, '')
    .replace(/<img\b([^>]*?)\bsrc\s*=\s*(["'])(https?:\/\/[^"']*)\2/gi,
      '<img$1 alt="[画像はブロック中]"');
}

function showHtml(html, allowImages) {
  const iframe = $('#read-html');
  const body = allowImages ? html : blockExternalImages(html);
  const hasExternal = /<img\b[^>]*\bsrc\s*=\s*["']https?:\/\//i.test(html);
  $('#show-images-btn').classList.toggle('hidden', !(hasExternal && !allowImages));
  iframe.srcdoc = `<!DOCTYPE html><html><head><meta charset="utf-8">` +
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'; img-src data: ${allowImages ? 'https:' : ''}; style-src 'unsafe-inline'">` +
    `<style>body{font-family:'Yu Gothic UI',sans-serif;font-size:14px;line-height:1.6;margin:12px}</style></head><body>${body}</body></html>`;
  iframe.classList.remove('hidden');
  $('#read-text').classList.add('hidden');
}

function displayMessage(msg, uid, fromCache) {
  state.currentMessage = msg;
  const item = state.messages.find((m) => m.uid === uid);
  if (item) item.seen = true;
  renderList();
  $('#read-empty').classList.add('hidden');
  $('#read-content').classList.remove('hidden');
  $('#read-subject').textContent = msg.subject;
  $('#read-meta').textContent = `差出人: ${msg.from}\n宛先: ${msg.to}\n日時: ${formatDate(msg.date)}${fromCache ? '\n※暗号化キャッシュで表示中' : ''}`;

  // 1行要約と抽出（端末内だけ）
  const summaryBox = $('#read-summary');
  const summaryText = window.KinakoExtract ? window.KinakoExtract.summarize(msg.text || '') : '';
  const facts = window.KinakoExtract
    ? window.KinakoExtract.extractFacts(`${msg.subject} ${msg.text || ''}`) : [];
  if (summaryText || facts.length) {
    summaryBox.innerHTML = '';
    const title = document.createElement('b'); title.textContent = '要約: ';
    summaryBox.append(title, document.createTextNode(summaryText || msg.subject));
    if (facts.length) {
      const factsDiv = document.createElement('div'); factsDiv.className = 'facts';
      for (const f of facts) {
        const chip = document.createElement('span');
        chip.className = 'chip ' + (f.kind === 'deadline' || f.kind === 'date' ? 'deadline' : 'notice');
        chip.textContent = f.label;
        factsDiv.appendChild(chip);
      }
      summaryBox.appendChild(factsDiv);
    }
    summaryBox.classList.remove('hidden');
  } else {
    summaryBox.classList.add('hidden');
  }

  // 送信者カード
  const senderBox = $('#sender-card');
  const sameSender = state.messages.filter((m) => m.from === msg.from);
  const domains = window.KinakoExtract ? window.KinakoExtract.linkDomains(msg.text || '') : [];
  const isAuto = /no-?reply|noreply|newsletter|notification/i.test(msg.from);
  senderBox.textContent = `送信者カード: この一覧では${sameSender.length}件`
    + (isAuto ? '／自動送信の可能性が高い差出人です' : '／人からの連絡の可能性があります')
    + (domains.length ? `／本文のリンク先: ${domains.join('、')}` : '／本文にリンクはありません');
  senderBox.classList.remove('hidden');

  const unsubUrl = window.KinakoExtract ? window.KinakoExtract.findUnsubscribeUrl(msg.text || '') : null;
  const unsubBtn = $('#unsubscribe-btn');
  unsubBtn.classList.toggle('hidden', !unsubUrl);
  unsubBtn.onclick = () => {
    if (!unsubUrl) return;
    let host = unsubUrl;
    try { host = new URL(unsubUrl).hostname; } catch (_) {}
    if (confirm(`配信停止ページを開きます。\n遷移先: ${host}\n\n身に覚えのない送信元の場合は開かないでください。`)) {
      window.open(unsubUrl, '_blank');
    }
  };

  const attBox = $('#attachments');
  attBox.innerHTML = '';
  for (const att of msg.attachments) {
    const btn = document.createElement('button');
    btn.textContent = `📎 ${att.filename}（${Math.max(1, Math.round(att.size / 1024))}KB）保存`;
    btn.addEventListener('click', async () => {
      if (/\.(exe|scr|bat|cmd|ps1|vbs|js|jar|msi|com|hta|lnk)$/i.test(att.filename)
        && !confirm(`「${att.filename}」は実行できる種類のファイルです。\n保存しても開かないでください。保存しますか？`)) return;
      try {
        const r = unwrap(await window.mailApp.saveAttachment(state.currentAccountId, uid, att.index, att.filename, state.currentFolder));
        if (r.saved) setStatus('保存しました: ' + r.path);
      } catch (e) { setStatus('エラー: ' + e.message); }
    });
    attBox.appendChild(btn);
  }

  if (msg.html) {
    showHtml(msg.html, false);
  } else {
    $('#read-html').classList.add('hidden');
    $('#show-images-btn').classList.add('hidden');
    const pre = $('#read-text');
    pre.textContent = msg.text || '(本文なし)';
    pre.classList.remove('hidden');
  }
}

async function openMessage(uid) {
  state.currentUid = uid;
  renderList();
  setStatus('本文を読み込み中…');
  try {
    const msg = unwrap(await window.mailApp.getMail(state.currentAccountId, uid, state.currentFolder));
    displayMessage(msg, uid, false);
    refreshCacheStats();
    setStatus('');
  } catch (e) {
    try {
      const cached = unwrap(await window.mailApp.getCachedMail(state.currentAccountId, uid));
      if (cached) {
        displayMessage(cached, uid, true);
        setStatus('サーバーにつながらないため、暗号化キャッシュで表示しています。添付の保存には接続が必要です。');
        return;
      }
    } catch (_) {}
    setStatus('エラー: ' + e.message);
  }
}

async function refreshContactsDatalist() {
  try {
    const contacts = unwrap(await window.mailApp.listContacts());
    const dl = $('#contacts-list');
    dl.innerHTML = '';
    for (const c of contacts) {
      const opt = document.createElement('option');
      opt.value = c.name ? `${c.name} <${c.email}>` : c.email;
      opt.label = c.email;
      dl.appendChild(opt);
    }
    return contacts;
  } catch (_) { return []; }
}

async function renderContacts() {
  const contacts = await refreshContactsDatalist();
  const box = $('#contacts-list-box');
  box.innerHTML = '';
  if (!contacts.length) {
    box.innerHTML = '<div class="dashboard-empty">まだ登録がありません。メールを送る・開くと自動で入ります。</div>';
    return;
  }
  for (const c of contacts) {
    const row = document.createElement('div');
    row.className = 'contact-row';
    const main = document.createElement('span');
    main.className = 'main';
    main.textContent = c.name ? `${c.name}（${c.email}）` : c.email;
    const useBtn = document.createElement('button');
    useBtn.textContent = '宛先に入れる';
    useBtn.addEventListener('click', () => {
      closeModals();
      openCompose({ to: c.name ? `${c.name} <${c.email}>` : c.email });
    });
    const delBtn = document.createElement('button');
    delBtn.className = 'danger';
    delBtn.textContent = '削除';
    delBtn.addEventListener('click', async () => {
      unwrap(await window.mailApp.removeContact(c.email));
      renderContacts();
    });
    row.append(main, useBtn, delBtn);
    box.appendChild(row);
  }
}

function openCompose(prefill) {
  if (!state.currentAccountId) { setStatus('先にアカウントを追加してください。'); return; }
  const form = $('#form-compose');
  form.reset();
  state.composeAttachments = [];
  $('#attach-list').textContent = '';
  form.querySelector('.modal-error').textContent = '';
  state.replyContext = null;
  state.composeDraftId = null;
  $('#compose-title').textContent = '新規作成';
  if (prefill) {
    form.to.value = prefill.to || '';
    form.cc.value = prefill.cc || '';
    form.bcc.value = prefill.bcc || '';
    if (prefill.draftId) { state.composeDraftId = prefill.draftId; $('#compose-title').textContent = '下書き'; }
    form.subject.value = prefill.subject || '';
    form.text.value = prefill.text || '';
    state.replyContext = prefill.replyContext || null;
    if (prefill.replyContext) $('#compose-title').textContent = '返信';
  }
  refreshContactsDatalist();
  $('#compose-modal').classList.remove('hidden');
}

function closeModals() {
  document.querySelectorAll('.modal').forEach((m) => m.classList.add('hidden'));
}

async function handleAddForm(formId, submitFn) {
  const form = $(formId);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errorBox = $('#add-modal .modal-error');
    errorBox.textContent = '';
    const btn = form.querySelector('button[type=submit]');
    btn.disabled = true;
    const original = btn.textContent;
    btn.textContent = '接続中…';
    try {
      const input = Object.fromEntries(new FormData(form).entries());
      if (formId === '#form-imap') input.imapSecure = form.imapSecure.checked;
      const result = unwrap(await submitFn(input));
      closeModals();
      form.reset();
      if (result.warning) alert(result.warning);
      loadAccounts(result.account.id);
    } catch (err) {
      errorBox.textContent = 'エラー: ' + err.message;
    } finally {
      btn.disabled = false;
      btn.textContent = original;
    }
  });
}

document.addEventListener('DOMContentLoaded', () => {
  $('#nav-dashboard').addEventListener('click', () => { showView('dashboard'); renderDashboard(); });
  $('#nav-inbox').addEventListener('click', () => {
    if (state.currentAccountId) openAccountInbox(state.currentAccountId);
    else showView('inbox');
  });
  $('#nav-sent').addEventListener('click', () => openFolder('sent'));
  $('#nav-drafts').addEventListener('click', () => openFolder('drafts'));
  $('#save-draft-btn').addEventListener('click', async () => {
    const form = $('#form-compose');
    try {
      const saved = unwrap(await window.mailApp.saveDraft({
        id: state.composeDraftId || undefined,
        accountId: state.currentAccountId,
        to: form.to.value.trim(), cc: form.cc.value.trim(), bcc: form.bcc.value.trim(),
        subject: form.subject.value, text: form.text.value,
      }));
      state.composeDraftId = saved.id;
      closeModals();
      setStatus('下書きに保存しました（暗号化キャッシュ内）。');
      if (state.currentFolder === 'drafts') refreshList();
    } catch (e) {
      form.querySelector('.modal-error').textContent = '下書き保存エラー: ' + e.message;
    }
  });
  $('#dashboard-refresh-btn').addEventListener('click', loadDashboard);
  $('#dashboard-compose-btn').addEventListener('click', () => openCompose());
  $('#refresh-btn').addEventListener('click', refreshList);
  $('#load-older-btn').addEventListener('click', async () => {
    if (!state.currentAccountId) return;
    const btn = $('#load-older-btn');
    btn.disabled = true;
    setStatus('古いメールを読み込み中…');
    try {
      const older = state.currentFolder === 'sent'
        ? unwrap(await window.mailApp.listFolderMail(state.currentAccountId, 'sent', state.messages.length))
        : unwrap(await window.mailApp.listMail(state.currentAccountId, state.messages.length));
      if (!older.length) {
        setStatus('これ以上古いメールはありません。');
        btn.classList.add('hidden');
      } else {
        const known = new Set(state.messages.map((m) => m.uid));
        state.messages = state.messages.concat(older.filter((m) => !known.has(m.uid)));
        renderList();
        setStatus(`${state.messages.length}件を表示中（過去メールを含む）`);
      }
    } catch (e) {
      setStatus('エラー: ' + e.message);
    } finally {
      btn.disabled = false;
    }
  });
  $('#search-server-btn').addEventListener('click', async () => {
    const q = state.searchQuery.trim();
    if (!q || !state.currentAccountId) return;
    setStatus('サーバーで過去メールを検索中…');
    try {
      const results = unwrap(await window.mailApp.searchServerMail(state.currentAccountId, q));
      state.messages = results;
      renderList();
      setStatus(`サーバー検索: ${results.length}件（過去メールを含む）`);
    } catch (e) {
      setStatus('検索エラー: ' + e.message);
    }
  });
  let searchTimer = null;
  $('#search-input').addEventListener('input', (e) => {
    state.searchQuery = e.target.value;
    $('#search-server-btn').classList.toggle('hidden', !state.searchQuery.trim());
    renderList();
    clearTimeout(searchTimer);
    const q = state.searchQuery.trim();
    if (!q || !state.currentAccountId) return;
    searchTimer = setTimeout(async () => {
      try {
        const results = unwrap(await window.mailApp.searchCache(state.currentAccountId, q));
        if (results.length && state.searchQuery.trim() === q) {
          state.messages = results;
          renderList();
          setStatus(`暗号化キャッシュ検索: ${results.length}件（本文も含む）`);
        }
      } catch (_) {}
    }, 300);
  });
  $('#briefing-btn').addEventListener('click', () => {
    const text = state.briefingText || 'ダッシュボードを更新してから、もう一度押してください。';
    if (window.speechSynthesis) {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(text);
      utter.lang = 'ja-JP';
      window.speechSynthesis.speak(utter);
    }
    alert(text);
  });
  $('#focus-btn').addEventListener('click', () => {
    state.focusMode = !state.focusMode;
    $('#focus-btn').textContent = state.focusMode ? '集中モード中（解除）' : '集中モード';
    renderDashboard();
  });
  $('#bulk-read-btn').addEventListener('click', async () => {
    const targets = state.noticeTargets || [];
    if (!targets.length) { alert('まとめて既読にする通知はありません。'); return; }
    if (!confirm(`通知・広告 ${targets.length}件をまとめて既読にしますか？`)) return;
    let done = 0;
    for (const t of targets) {
      try {
        unwrap(await window.mailApp.markRead(t.accountId, t.uid, true));
        done += 1;
      } catch (_) {}
    }
    alert(`${done}件を既読にしました。`);
    loadDashboard();
  });
  document.querySelectorAll('#snooze-actions button[data-snooze]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!state.currentUid || !state.currentAccountId) return;
      const until = new Date();
      if (btn.dataset.snooze === 'tomorrow') {
        until.setDate(until.getDate() + 1); until.setHours(8, 0, 0, 0);
      } else {
        until.setDate(until.getDate() + 7); until.setHours(8, 0, 0, 0);
      }
      unwrap(await window.mailApp.snoozeMail(state.currentAccountId, state.currentUid, until.toISOString()));
      setStatus(`${formatDate(until.toISOString())}まで「あとで見る」にしました。ダッシュボードの今日やることから外れます。`);
      const meta = state.metaByAccount[state.currentAccountId];
      if (meta) meta.snoozes[String(state.currentUid)] = until.toISOString();
    });
  });
  $('#clear-cache-btn').addEventListener('click', async () => {
    if (!confirm('暗号化キャッシュを消しますか？（メール本体はサーバーに残ります）')) return;
    unwrap(await window.mailApp.clearCache());
    state.dashboard.byAccount = {};
    await refreshCacheStats();
    renderDashboard();
    setStatus('暗号化キャッシュを消しました。');
  });
  $('#compose-btn').addEventListener('click', () => openCompose());
  if (window.mailApp.onUpdateProgress) {
    window.mailApp.onUpdateProgress((percent) => setStatus(`アップデートをダウンロード中… ${percent}%`));
  }
  $('#update-btn').addEventListener('click', async () => {
    setStatus('アップデートを確認中…');
    try {
      const r = await window.mailApp.checkUpdate();
      if (!r.ok && r.reason === 'unsupported') setStatus(`この版では自動アップデートは使えません（現在 v${r.current}）。インストーラー版で有効です。`);
      else if (!r.ok) setStatus(`アップデート確認に失敗しました（現在 v${r.current}）。時間をおいて再度お試しください。`);
      else if (r.busy) setStatus('アップデートの確認・ダウンロード中です。');
      else if (r.available) setStatus(`新しいバージョン v${r.version} があります（現在 v${r.current}）。案内ダイアログから更新できます。`);
      else setStatus(`最新版です（v${r.current}）。`);
    } catch (e) { setStatus('アップデート確認エラー: ' + e.message); }
  });
  $('#contacts-btn').addEventListener('click', () => {
    $('#contacts-modal').classList.remove('hidden');
    renderContacts();
  });
  $('#form-contact').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    unwrap(await window.mailApp.addContact(form.name.value.trim(), form.email.value.trim()));
    form.reset();
    renderContacts();
  });
  $('#add-account-btn').addEventListener('click', () => $('#add-modal').classList.remove('hidden'));
  $('#help-btn').addEventListener('click', () => $('#help-modal').classList.remove('hidden'));
  document.querySelectorAll('.close-modal').forEach((b) => b.addEventListener('click', closeModals));

  document.querySelectorAll('.tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t === tab));
      $('#form-imap').classList.toggle('hidden', tab.dataset.tab !== 'imap');
      $('#form-gmail-oauth').classList.toggle('hidden', tab.dataset.tab !== 'gmail-oauth');
      $('#form-gmail-app').classList.toggle('hidden', tab.dataset.tab !== 'gmail-app');
    });
  });

  handleAddForm('#form-imap', (input) => window.mailApp.addImap(input));
  handleAddForm('#form-gmail-oauth', (input) => window.mailApp.addGmailOAuth(input));
  handleAddForm('#form-gmail-app', (input) => window.mailApp.addGmailAppPassword(input));

  const openReply = (draft) => {
    const msg = state.currentMessage;
    if (!msg) return;
    const match = msg.from.match(/<([^>]+)>/);
    const to = match ? match[1] : msg.from;
    const subject = /^re:/i.test(msg.subject) ? msg.subject : 'Re: ' + msg.subject;
    const quoted = (msg.text || '').split('\n').map((l) => '> ' + l).join('\n');
    openCompose({
      to, subject,
      text: `${draft || ''}\n\n--- 元のメール ---\n${quoted}`,
      replyContext: { inReplyTo: msg.messageId, references: msg.messageId },
    });
  };
  $('#reply-btn').addEventListener('click', () => openReply(''));
  document.querySelectorAll('#reply-drafts button[data-draft]').forEach((btn) => {
    btn.addEventListener('click', () => openReply(btn.dataset.draft));
  });

  $('#unread-btn').addEventListener('click', async () => {
    if (!state.currentUid) return;
    try {
      unwrap(await window.mailApp.markRead(state.currentAccountId, state.currentUid, false));
      const item = state.messages.find((m) => m.uid === state.currentUid);
      if (item) item.seen = false;
      renderList();
    } catch (e) { setStatus('エラー: ' + e.message); }
  });

  $('#delete-btn').addEventListener('click', async () => {
    if (!state.currentUid) return;
    if (!confirm('このメールを削除（ゴミ箱へ移動）しますか？')) return;
    try {
      const delResult = unwrap(await window.mailApp.deleteMail(state.currentAccountId, state.currentUid, state.currentFolder));
      if (delResult && delResult.cancelled) { setStatus('削除を中止しました。'); return; }
      state.messages = state.messages.filter((m) => m.uid !== state.currentUid);
      state.dashboard.byAccount[state.currentAccountId] = { messages: state.messages, error: null };
      state.currentUid = null;
      state.currentMessage = null;
      $('#read-content').classList.add('hidden');
      $('#read-empty').classList.remove('hidden');
      renderList();
      setStatus('削除しました。');
    } catch (e) { setStatus('エラー: ' + e.message); }
  });

  $('#show-images-btn').addEventListener('click', () => {
    if (!confirm('外部画像を表示すると、送信側に「開いた」ことが伝わる場合があります。表示しますか？')) return;
    if (state.currentMessage && state.currentMessage.html) showHtml(state.currentMessage.html, true);
  });

  $('#attach-btn').addEventListener('click', async () => {
    try {
      const files = unwrap(await window.mailApp.pickFiles());
      state.composeAttachments.push(...files);
      $('#attach-list').textContent = state.composeAttachments.map((f) => f.name).join('、');
    } catch (e) { setStatus('エラー: ' + e.message); }
  });

  $('#form-compose').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    const errorBox = form.querySelector('.modal-error');
    errorBox.textContent = '';
    const btn = form.querySelector('button[type=submit]');
    // 送信前チェック
    const warnings = [];
    if (!form.subject.value.trim()) warnings.push('件名が空です');
    if (!form.text.value.trim()) warnings.push('本文が空です');
    if (/添付/.test(form.text.value) && !state.composeAttachments.length) warnings.push('本文に「添付」とありますが、ファイルが選ばれていません');
    if (/@(gmial|gmal|yahooo|hotmial)\./i.test(form.to.value)) warnings.push('宛先ドメインの打ち間違いの可能性があります');
    if (warnings.length && !confirm(`送信前チェック:\n・${warnings.join('\n・')}\n\nこのまま送信しますか？`)) return;
    const schedule = form.schedule ? form.schedule.value : 'now';
    if (schedule !== 'now') {
      const payload = {
        to: form.to.value.trim(), cc: form.cc.value.trim(), bcc: form.bcc.value.trim(), subject: form.subject.value, text: form.text.value,
        attachmentIds: state.composeAttachments.map((f) => f.id), draftId: state.composeDraftId || undefined,
        inReplyTo: state.replyContext ? state.replyContext.inReplyTo : undefined,
        references: state.replyContext ? state.replyContext.references : undefined,
      };
      const accountId = state.currentAccountId;
      const when = new Date();
      if (schedule === 'hour') when.setHours(when.getHours() + 1);
      else { when.setDate(when.getDate() + 1); when.setHours(9, 0, 0, 0); }
      const delay = Math.max(0, when.getTime() - Date.now());
      setTimeout(async () => {
        try {
          unwrap(await window.mailApp.sendMail(accountId, payload));
          setStatus(`予約送信しました（${formatDate(when.toISOString())}）。`);
        } catch (err) {
          setStatus('予約送信エラー: ' + err.message);
        }
      }, delay);
      closeModals();
      setStatus(`${formatDate(when.toISOString())}に送信予約しました。アプリを開いたままにしてください。`);
      return;
    }
    btn.disabled = true;
    try {
      const sendResult = unwrap(await window.mailApp.sendMail(state.currentAccountId, {
        to: form.to.value.trim(),
        cc: form.cc.value.trim(),
        bcc: form.bcc.value.trim(),
        subject: form.subject.value,
        text: form.text.value,
        attachmentIds: state.composeAttachments.map((f) => f.id), draftId: state.composeDraftId || undefined,
        inReplyTo: state.replyContext ? state.replyContext.inReplyTo : undefined,
        references: state.replyContext ? state.replyContext.references : undefined,
      }));
      closeModals();
      setStatus(sendResult && sendResult.savedToSent === false
        ? '送信しました。ただし送信済みフォルダへの保存に失敗しました。'
        : '送信しました。送信済みにも保存しました。');
    } catch (err) {
      errorBox.textContent = '送信エラー: ' + err.message;
    } finally {
      btn.disabled = false;
    }
  });

  loadAccounts().catch((e) => setStatus('エラー: ' + e.message));
});
