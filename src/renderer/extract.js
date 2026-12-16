'use strict';
// 端末内だけの抽出・要約（外部AIには送らない）
(function (global) {
  function extractFacts(text) {
    const t = String(text || '');
    const facts = [];
    const seen = new Set();
    const push = (kind, label) => {
      const key = kind + ':' + label;
      if (!seen.has(key) && facts.length < 6) { seen.add(key); facts.push({ kind, label }); }
    };
    // 金額
    for (const m of t.matchAll(/(?:¥|￥)\s*([\d,]+)|([\d,]+)\s*円/g)) {
      const amount = (m[1] || m[2] || '').replace(/,/g, '');
      if (amount && Number(amount) >= 100) push('amount', `${Number(amount).toLocaleString('ja-JP')}円`);
    }
    // 日付（年月日 / 月日）
    for (const m of t.matchAll(/(20\d{2})[年\/-](\d{1,2})[月\/-](\d{1,2})日?/g)) {
      push('date', `${m[1]}/${m[2]}/${m[3]}`);
    }
    for (const m of t.matchAll(/(\d{1,2})月(\d{1,2})日/g)) {
      push('date', `${m[1]}月${m[2]}日`);
    }
    // 時刻
    for (const m of t.matchAll(/(\d{1,2})[:：](\d{2})/g)) {
      const h = Number(m[1]);
      if (h <= 23) push('time', `${h}:${m[2]}`);
    }
    // 締切キーワード
    if (/期限|締切|期日|までにお支払い|支払期限/.test(t)) push('deadline', '期限あり');
    if (/予約|ご来店|チェックイン/.test(t)) push('booking', '予約');
    if (/配送|お届け|発送/.test(t)) push('delivery', '配送');
    return facts;
  }

  function summarize(text, maxLen) {
    const limit = maxLen || 90;
    const lines = String(text || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length >= 8)
      .filter((l) => !/^(>|--|https?:\/\/|※|【|■|■|配信停止|登録解除|このメール)/.test(l))
      .filter((l) => !/(お世話になっております|いつもご利用|ありがとうございます。?$|よろしくお願い)/.test(l));
    const joined = lines.slice(0, 2).join(' ');
    if (!joined) return '';
    return joined.length > limit ? joined.slice(0, limit) + '…' : joined;
  }

  function findUnsubscribeUrl(text) {
    const t = String(text || '');
    const urls = [...t.matchAll(/https?:\/\/[^\s<>"')]+/g)].map((m) => m[0]);
    const hit = urls.find((u) => /unsubscribe|optout|opt-out|配信停止|解除/i.test(u));
    if (hit) return hit;
    // 「配信停止」等の近くにあるURL
    const idx = t.search(/配信停止|登録解除|メルマガ解除/);
    if (idx >= 0) {
      const near = t.slice(Math.max(0, idx - 200), idx + 400);
      const m = near.match(/https?:\/\/[^\s<>"')]+/);
      if (m) return m[0];
    }
    return null;
  }

  function linkDomains(text) {
    const domains = new Set();
    for (const m of String(text || '').matchAll(/https?:\/\/([^\/\s<>"')]+)/g)) {
      domains.add(m[1].toLowerCase());
    }
    return [...domains].slice(0, 5);
  }

  const api = { extractFacts, summarize, findUnsubscribeUrl, linkDomains };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.KinakoExtract = api;
})(typeof window !== 'undefined' ? window : globalThis);
