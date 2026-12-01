'use strict';
// backend.js with mocked `vice` / `electron` against a small fake vice-sync server.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const Module = require('module');

// --- fake vice-sync server
const sessions = new Map(); // token -> user
const fake = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const send = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    const auth = /^Bearer (\S+)$/.exec(req.headers.authorization || '');
    const user = auth && sessions.get(auth[1]);
    if (req.url === '/v1/config') return send(200, { githubClientId: null });
    if (req.url === '/v1/auth/github' && req.method === 'POST') {
      const { accessToken } = JSON.parse(body || '{}');
      if (accessToken !== 'gh-dev') return send(401, { error: 'GitHub token rejected' });
      const token = 'session-' + (sessions.size + 1);
      sessions.set(token, { id: 'gh:1', login: 'ali', name: 'Ali' });
      return send(200, { token, user: { id: 'gh:1', login: 'ali', name: 'Ali' } });
    }
    if (!user) return send(401, { error: 'Session expired' });
    if (req.url === '/v1/me') return send(200, { user });
    if (req.url === '/v1/boards') return send(200, { boards: [{ id: 'b1', title: 'Bugs' }] });
    if (req.url === '/v1/auth/logout') {
      sessions.delete(auth[1]);
      return send(200, { ok: true });
    }
    send(404, { error: 'Not found' });
  });
});

const handlers = {};
const exportsMap = {};
const storage = {};
const sent = [];
const opened = [];
const vice = {
  moduleId: 'sync',
  storage: { get: (k, f) => (k in storage ? JSON.parse(JSON.stringify(storage[k])) : f), set: (k, v) => (storage[k] = JSON.parse(JSON.stringify(v))) },
  ui: { send: (ch, p) => sent.push([ch, p]), open: async () => opened.push('ui') },
  exports: { handle: (n, fn) => (exportsMap[n] = fn) },
  modules: { isAvailable: () => false, call: async () => {} },
  on: () => () => {},
  log: () => {},
};
const electron = {
  ipcMain: { handle: (ch, fn) => (handlers[ch] = fn) },
  shell: { openExternal: async (u) => opened.push(u) },
  clipboard: { writeText: () => {} },
  // "encryption": reversible, but visibly not the plain token
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from('ENC:' + Buffer.from(s).toString('hex')),
    decryptString: (b) => Buffer.from(String(b).slice(4), 'hex').toString(),
  },
};
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vice') return vice;
  if (request === 'electron') return electron;
  return origLoad.call(this, request, parent, isMain);
};
const backend = require('../backend');
const call = (m, ...a) => handlers.api({}, m, ...a);

let server;
test.before(async () => {
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  server = `http://127.0.0.1:${fake.address().port}`;
});
test.after(() => fake.close());

test('server URLs: https anywhere, http only for localhost', async () => {
  assert.equal(backend.normalizeServer('https://sync.heavyworks.games/'), 'https://sync.heavyworks.games');
  assert.throws(() => backend.normalizeServer('http://evil.example'), /https/);
  assert.throws(() => backend.normalizeServer('not a url'), /full URL/);
  assert.equal(backend.normalizeServer('http://localhost:8787'), 'http://localhost:8787');
  assert.equal((await call('state')).server, 'https://sync.heavyworks.games');
});

test('signs in (local dev token), stores the session encrypted, serves allowed modules only', async () => {
  await call('setServer', server);
  process.env.VICE_SYNC_DEV_GITHUB_TOKEN = 'gh-dev';
  const r = await call('signIn');
  assert.equal(r.done, true);
  assert.equal(r.user.login, 'ali');
  const st = await call('state');
  assert.equal(st.signedIn, true);
  assert.equal(st.user.login, 'ali');
  assert.ok(!JSON.stringify(storage).includes('session-1'), 'token is not stored in plain text');
  assert.equal(storage.settings.token.enc, 'dpapi');

  const s = await exportsMap.session({ from: 'board' });
  assert.deepEqual([s.server, s.token, s.user.login], [server, 'session-1', 'ali']);
  await assert.rejects(Promise.resolve().then(() => exportsMap.session({ from: 'evil-module' })), /may not use the Sync session/);
  const boards = await exportsMap.request({ from: 'board' }, { path: '/v1/boards' });
  assert.equal(boards.boards[0].title, 'Bugs');
  await assert.rejects(exportsMap.request({ from: 'board' }, { path: 'https://elsewhere/' }), /must start with \/v1\//);
});

test('an expired session signs out; sign out forgets the token; changing server drops the session', async () => {
  sessions.clear(); // server forgot us
  await assert.rejects(exportsMap.request({ from: 'board' }, { path: '/v1/boards' }), /expired; sign in again/);
  assert.equal((await call('state')).signedIn, false);
  await call('signIn');
  assert.equal((await call('state')).signedIn, true);
  await call('signOut');
  assert.equal((await call('state')).signedIn, false);
  assert.equal(sessions.size, 0, 'logged out on the server too');
  await call('signIn');
  await call('setServer', 'https://other.example');
  assert.equal((await call('state')).signedIn, false);
});

test('the dev token is ignored for non-local servers (real servers need GitHub)', async () => {
  await call('setServer', 'https://sync.heavyworks.games');
  // no network here: the device flow would ask the server's config first and fail to reach it
  await assert.rejects(call('signIn'), /reach|refused|configured/);
  delete process.env.VICE_SYNC_DEV_GITHUB_TOKEN;
});
