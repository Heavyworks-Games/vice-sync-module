'use strict';

const $ = (id) => document.getElementById(id);
let state = null;
let timer = null;

async function api(method, ...args) {
  try {
    return await window.vice.invoke('api', method, ...args);
  } catch (err) {
    const msg = String((err && err.message) || err).replace(/^Error invoking remote method 'api': (Error: )?/, '');
    toast(msg, true);
    throw new Error(msg);
  }
}

let toastTimer;
function toast(text, bad = false) {
  const el = $('toast');
  el.textContent = text;
  el.className = `toast${bad ? ' bad' : ''}`;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), bad ? 6000 : 3000);
}

function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v != null) e.setAttribute(k, v);
  }
  for (const k of kids.flat()) if (k != null) e.append(k.nodeType ? k : document.createTextNode(String(k)));
  return e;
}

function render() {
  const box = $('account');
  box.innerHTML = '';
  clearInterval(timer);
  if (!state) return;
  if (state.signedIn && state.user) {
    const u = state.user;
    box.append(
      el('h2', {}, 'Account'),
      el(
        'div',
        { class: 'who' },
        u.avatarUrl ? el('img', { class: 'avatar', src: u.avatarUrl, alt: '' }) : el('div', { class: 'avatar ph' }, (u.login || '?')[0].toUpperCase()),
        el('div', {}, el('div', { class: 'name' }, u.name || u.login), el('div', { class: 'hint' }, `@${u.login} · ${host(state.server)}`)),
        el('span', { class: 'grow' }),
        el('button', { class: 'btn ghost', onclick: () => api('signOut').then(load) }, 'Sign out')
      ),
      el('p', { class: 'hint' }, 'Share a board from its ⋯ menu in Board, or join one with an invite code.')
    );
    return;
  }
  if (state.pending) {
    const left = () => Math.max(0, Math.round((state.pending.expiresAt - Date.now()) / 1000));
    const count = el('span', { class: 'hint' }, '');
    const tick = () => (count.textContent = `Code expires in ${Math.floor(left() / 60)}:${String(left() % 60).padStart(2, '0')}`);
    tick();
    timer = setInterval(tick, 1000);
    box.append(
      el('h2', {}, 'Finish signing in on GitHub'),
      el('p', {}, 'Your browser opened GitHub. Enter this code there (it is already copied):'),
      el('div', { class: 'code', title: 'Click to copy', onclick: () => api('copy', state.pending.userCode).then(() => toast('Code copied.')) }, state.pending.userCode),
      el(
        'div',
        { class: 'row' },
        el('button', { class: 'btn', onclick: () => api('openUrl', state.pending.verificationUri) }, 'Open GitHub again'),
        el('button', { class: 'btn ghost', onclick: () => api('cancelSignIn').then(load) }, 'Cancel'),
        count
      )
    );
    return;
  }
  box.append(
    el('h2', {}, 'Sign in'),
    el('p', {}, 'Sign in with GitHub to share boards with your team.'),
    el(
      'div',
      { class: 'row' },
      el(
        'button',
        {
          class: 'btn primary',
          onclick: async (e) => {
            e.currentTarget.disabled = true;
            try {
              const r = await api('signIn');
              if (r && r.done) toast(`Signed in as @${r.user.login}.`);
            } finally {
              load();
            }
          },
        },
        'Sign in with GitHub'
      ),
      el('span', { class: 'hint' }, host(state.server))
    )
  );
}

function host(url) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

async function load() {
  state = await api('state');
  $('server').value = state.server;
  render();
}

$('saveServer').onclick = async () => {
  state = await api('setServer', $('server').value);
  toast(`Using ${host(state.server)}. Sign in again for this server.`);
  render();
};
$('resetServer').onclick = async () => {
  state = await api('setServer', '');
  $('server').value = state.server;
  render();
};
$('check').onclick = async () => {
  $('checkResult').textContent = 'Checking…';
  try {
    const r = await api('check');
    $('checkResult').textContent = `Reachable${r.githubSignIn ? '' : ' (GitHub sign-in not configured on this server)'}${r.user ? ` · signed in as @${r.user.login}` : ''}.`;
  } catch (err) {
    $('checkResult').textContent = err.message;
  }
};

if (window.vice) {
  window.vice.on('state', (s) => {
    state = s;
    render();
  });
  window.vice.on('error', (e) => toast(e.message, true));
  load();
} else {
  document.body.textContent = 'This page runs inside Vice.';
}
