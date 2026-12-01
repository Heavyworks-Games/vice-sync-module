'use strict';
// Sync - a Vice module: the user's HeavyWorks account (GitHub sign-in) on a vice-sync server.
// Other modules (Board) use it through exports to call the server and open live connections.

const vice = require('vice');
const { ipcMain, shell, clipboard, safeStorage } = require('electron');

const DEFAULT_SERVER = 'https://sync.heavyworks.games';
/** Modules allowed to use the session (it can read and change the user's shared boards). */
const ALLOWED_CALLERS = new Set(['board']);
const GITHUB_DEVICE_CODE = 'https://github.com/login/device/code';
const GITHUB_TOKEN = 'https://github.com/login/oauth/access_token';

// ------------------------------------------------------------------ settings + session

function settings() {
  const s = vice.storage.get('settings', {}) || {};
  return { server: s.server || DEFAULT_SERVER, user: s.user || null, token: s.token || null };
}

function save(patch) {
  const next = { ...settings(), ...patch };
  vice.storage.set('settings', next);
  return next;
}

function encrypt(text) {
  if (safeStorage && safeStorage.isEncryptionAvailable && safeStorage.isEncryptionAvailable()) {
    return { enc: 'dpapi', data: safeStorage.encryptString(text).toString('base64') };
  }
  return { enc: 'none', data: text };
}

function decrypt(box) {
  if (!box) return null;
  try {
    if (box.enc === 'dpapi') return safeStorage.decryptString(Buffer.from(box.data, 'base64'));
    return box.data || null;
  } catch {
    return null;
  }
}

function sessionToken() {
  return decrypt(settings().token);
}

function isLocal(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  } catch {
    return false;
  }
}

function normalizeServer(url) {
  const raw = String(url || '').trim().replace(/\/+$/, '');
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new Error('Enter a full URL, like https://sync.example.com');
  }
  if (u.protocol !== 'https:' && !isLocal(raw)) throw new Error('The server must use https:// (http:// only for localhost)');
  return `${u.protocol}//${u.host}`;
}

function broadcast() {
  const s = settings();
  try {
    vice.ui.send('state', publicState());
  } catch {
    /* no UI */
  }
  // tell Board (and future users) that the session changed, best effort
  for (const id of ALLOWED_CALLERS) {
    try {
      if (vice.modules.isAvailable(id)) vice.modules.call(id, 'sync:session-changed', [{ signedIn: !!s.token, user: s.user }]).catch(() => {});
    } catch {
      /* module not running */
    }
  }
}

// ------------------------------------------------------------------ server calls

async function request(method, path, body, { auth = true } = {}) {
  const s = settings();
  const headers = { Accept: 'application/json' };
  if (auth) {
    const t = sessionToken();
    if (!t) throw Object.assign(new Error('Sign in to Sync first'), { code: 'SIGNED_OUT' });
    headers.Authorization = `Bearer ${t}`;
  }
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let res;
  try {
    res = await fetch(s.server + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch (err) {
    throw Object.assign(new Error(`Can't reach ${s.server} (${err.cause && err.cause.code ? err.cause.code : err.message})`), { code: 'OFFLINE' });
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* empty body */
  }
  if (res.status === 401 && auth) {
    save({ token: null, user: null });
    broadcast();
    throw Object.assign(new Error('Your Sync session expired; sign in again'), { code: 'SIGNED_OUT' });
  }
  if (!res.ok) throw Object.assign(new Error((data && data.error) || `Server returned ${res.status}`), { code: 'HTTP_' + res.status, status: res.status });
  return data;
}

// ------------------------------------------------------------------ GitHub device flow

let pending = null; // { userCode, verificationUri, expiresAt, cancel }

async function postForm(url, params) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'Vice-Sync' },
    body: new URLSearchParams(params).toString(),
  });
  return res.json();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function finishSignIn(githubToken) {
  const os = require('os');
  const r = await request('POST', '/v1/auth/github', { accessToken: githubToken, label: `Vice on ${os.hostname()}`.slice(0, 80) }, { auth: false });
  save({ token: encrypt(r.token), user: r.user });
  broadcast();
  return r.user;
}

async function startSignIn() {
  if (pending) return { userCode: pending.userCode, verificationUri: pending.verificationUri, expiresAt: pending.expiresAt };
  // Development only: a fixed GitHub token for a local vice-sync (wrangler dev with test users)
  const devToken = process.env.VICE_SYNC_DEV_GITHUB_TOKEN;
  if (devToken && isLocal(settings().server)) {
    const user = await finishSignIn(devToken);
    return { done: true, user };
  }
  const cfg = await request('GET', '/v1/config', undefined, { auth: false });
  if (!cfg || !cfg.githubClientId) throw new Error('This server has no GitHub sign-in configured yet.');
  const dc = await postForm(GITHUB_DEVICE_CODE, { client_id: cfg.githubClientId, scope: '' });
  if (!dc || !dc.device_code) throw new Error(`GitHub refused to start sign-in (${(dc && (dc.error_description || dc.error)) || 'no device code'})`);
  let cancelled = false;
  pending = {
    userCode: dc.user_code,
    verificationUri: dc.verification_uri,
    expiresAt: Date.now() + dc.expires_in * 1000,
    cancel: () => (cancelled = true),
  };
  broadcast();
  (async () => {
    let interval = Math.max(5, Number(dc.interval) || 5) * 1000;
    try {
      while (!cancelled && Date.now() < pending.expiresAt) {
        await sleep(interval);
        if (cancelled) break;
        const t = await postForm(GITHUB_TOKEN, { client_id: cfg.githubClientId, device_code: dc.device_code, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' });
        if (t.access_token) {
          await finishSignIn(t.access_token);
          break;
        }
        if (t.error === 'slow_down') interval += 5000;
        else if (t.error && t.error !== 'authorization_pending') throw new Error(t.error_description || t.error);
      }
    } catch (err) {
      try {
        vice.ui.send('error', { message: `Sign-in failed: ${err.message}` });
      } catch {
        /* no UI */
      }
    } finally {
      pending = null;
      broadcast();
    }
  })();
  return { userCode: dc.user_code, verificationUri: dc.verification_uri, expiresAt: pending.expiresAt };
}

function publicState() {
  const s = settings();
  return {
    server: s.server,
    defaultServer: DEFAULT_SERVER,
    signedIn: !!s.token,
    user: s.user,
    pending: pending ? { userCode: pending.userCode, verificationUri: pending.verificationUri, expiresAt: pending.expiresAt } : null,
  };
}

// ------------------------------------------------------------------ UI api

const api = {
  state: () => publicState(),
  async signIn() {
    const r = await startSignIn();
    if (r.verificationUri) {
      try {
        clipboard.writeText(r.userCode);
      } catch {
        /* ignore */
      }
      await shell.openExternal(r.verificationUri);
    }
    return r;
  },
  cancelSignIn() {
    if (pending) pending.cancel();
    pending = null;
    broadcast();
    return true;
  },
  async signOut() {
    try {
      if (sessionToken()) await request('POST', '/v1/auth/logout');
    } catch {
      /* offline or already invalid: forget locally anyway */
    }
    save({ token: null, user: null });
    broadcast();
    return true;
  },
  async setServer(url) {
    const server = url ? normalizeServer(url) : DEFAULT_SERVER;
    if (server === settings().server) return publicState();
    // a session belongs to one server
    save({ server, token: null, user: null });
    broadcast();
    return publicState();
  },
  async check() {
    const cfg = await request('GET', '/v1/config', undefined, { auth: false });
    const me = sessionToken() ? (await request('GET', '/v1/me')).user : null;
    if (me) save({ user: me });
    return { ok: true, githubSignIn: !!(cfg && cfg.githubClientId), user: me };
  },
  copy(text) {
    clipboard.writeText(String(text || ''));
    return true;
  },
  openUrl(url) {
    if (!/^https:\/\//i.test(String(url))) throw new Error('Only https links');
    return shell.openExternal(String(url));
  },
};

ipcMain.handle('api', async (_e, method, ...args) => {
  const fn = api[method];
  if (typeof fn !== 'function') throw new Error(`Unknown method ${method}`);
  return fn(...args);
});

// ------------------------------------------------------------------ exports for modules

function allowed(ctx) {
  if (!ctx || !ALLOWED_CALLERS.has(ctx.from)) throw Object.assign(new Error('This module may not use the Sync session'), { code: 'FORBIDDEN' });
}

/** { server, token, user } or null when signed out. The token stays in memory of the caller. */
vice.exports.handle('session', (ctx) => {
  allowed(ctx);
  const s = settings();
  const token = sessionToken();
  return token ? { server: s.server, token, user: s.user } : { server: s.server, token: null, user: null };
});

/** A JSON request to the server as the user: { method, path, body }. */
vice.exports.handle('request', async (ctx, { method = 'GET', path, body } = {}) => {
  allowed(ctx);
  if (typeof path !== 'string' || !path.startsWith('/v1/')) throw new Error('path must start with /v1/');
  return request(String(method).toUpperCase(), path, body);
});

/** Open the Sync tab (e.g. "Sign in to share"). */
vice.exports.handle('open', async (ctx) => {
  allowed(ctx);
  await vice.ui.open();
  return true;
});

module.exports = { api, normalizeServer, isLocal }; // for tests
