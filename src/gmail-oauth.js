'use strict';
// Gmail OAuth2（ループバック方式）。
// ユーザーが自分の Google Cloud で発行したクライアントID/シークレットを使い、
// ブラウザで認可 → 127.0.0.1 の一時サーバーで認可コードを受け取り、トークンに交換する。
const http = require('http');
const crypto = require('crypto');
const { shell } = require('electron');

const SCOPE = 'https://mail.google.com/ openid email';

async function postForm(url, params) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error_description || data.error || `Googleへのリクエストが失敗しました (${res.status})`);
  }
  return data;
}

function authorize(clientId, clientSecret) {
  return new Promise((resolve, reject) => {
    const state = crypto.randomBytes(16).toString('hex');
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
    let timer = null;
    const finish = () => { if (timer) clearTimeout(timer); };
    const server = http.createServer(async (req, res) => {
      try {
        const url = new URL(req.url, 'http://127.0.0.1');
        if (url.pathname !== '/oauth2callback') {
          res.writeHead(404).end();
          return;
        }
        const code = url.searchParams.get('code');
        const returnedState = url.searchParams.get('state');
        const error = url.searchParams.get('error');
        if (returnedState !== state) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<h2>不正なリクエストです。</h2>');
          return; // 正しい認可を待ち続ける
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<h2>認可が完了しました。このタブを閉じて、アプリに戻ってください。</h2>');
        const port = server.address().port;
        server.close();
        finish();
        if (error) throw new Error(`認可がキャンセルされました: ${error}`);
        if (!code) throw new Error('認可コードの確認に失敗しました。もう一度お試しください。');
        const redirectUri = `http://127.0.0.1:${port}/oauth2callback`;
        const tokens = await postForm('https://oauth2.googleapis.com/token', {
          code,
          client_id: clientId,
          client_secret: clientSecret,
          redirect_uri: redirectUri,
          grant_type: 'authorization_code',
          code_verifier: codeVerifier,
        });
        if (!tokens.refresh_token) {
          throw new Error('リフレッシュトークンが取得できませんでした。Googleアカウントの「サードパーティ製アプリ」からこのアプリのアクセスを一度削除して、再試行してください。');
        }
        const profileRes = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
          headers: { Authorization: `Bearer ${tokens.access_token}` },
        });
        const profile = await profileRes.json().catch(() => ({}));
        resolve({
          email: profile.email || '',
          refreshToken: tokens.refresh_token,
          accessToken: tokens.access_token,
          accessTokenExpiresAt: Date.now() + (tokens.expires_in || 3600) * 1000,
        });
      } catch (e) {
        try { server.close(); } catch (_) {}
        reject(e);
      }
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const redirectUri = `http://127.0.0.1:${server.address().port}/oauth2callback`;
      const authUrl = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: SCOPE,
        access_type: 'offline',
        prompt: 'consent',
        state,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
      }).toString();
      shell.openExternal(authUrl).catch((e) => { server.close(); finish(); reject(e); });
    });
    timer = setTimeout(() => {
      try { server.close(); } catch (_) {}
      reject(new Error('認可がタイムアウトしました（5分）。もう一度お試しください。'));
    }, 5 * 60 * 1000);
    timer.unref();
  });
}

async function refreshAccessToken(clientId, clientSecret, refreshToken) {
  const tokens = await postForm('https://oauth2.googleapis.com/token', {
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
  });
  return {
    accessToken: tokens.access_token,
    accessTokenExpiresAt: Date.now() + (tokens.expires_in || 3600) * 1000,
  };
}

module.exports = { authorize, refreshAccessToken };
