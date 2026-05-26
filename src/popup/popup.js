/**
 * popup.js — Main popup UI: session dashboard, login/logout actions.
 */

// ─── Helpers ──────────────────────────────────────────────────────────────────

function $(id) { return document.getElementById(id); }
function show(id) { $(id).classList.remove('hidden'); }
function hide(id) { $(id).classList.add('hidden'); }

async function msg(type, data = {}) {
  return chrome.runtime.sendMessage({ type, ...data });
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ─── State ────────────────────────────────────────────────────────────────────

let accounts    = [];
let sessions    = {};   // accountId → SessionInfo
let keyUnlocked = false;

// ─── Init ─────────────────────────────────────────────────────────────────────

document.addEventListener('DOMContentLoaded', init);

async function init() {
  await refresh();
  bindEvents();
}

async function refresh() {
  const [acctResp, sessResp, keyResp] = await Promise.all([
    msg('GET_ACCOUNTS'),
    msg('GET_SESSIONS'),
    msg('IS_KEY_UNLOCKED'),
  ]);

  accounts    = acctResp.accounts  ?? [];
  sessions    = sessResp.sessions  ?? {};
  keyUnlocked = keyResp.unlocked   ?? false;

  renderUnlockUI();
  renderAccountList();
  renderFooter();
}

// ─── Unlock banner ────────────────────────────────────────────────────────────

function renderUnlockUI() {
  const hasPassphrase = accounts.some(a => a.encryptedPassword);

  if (keyUnlocked) {
    hide('unlock-banner');
    show('key-unlocked-bar');
  } else if (hasPassphrase) {
    show('unlock-banner');
    hide('key-unlocked-bar');
  } else {
    hide('unlock-banner');
    hide('key-unlocked-bar');
  }
}

// ─── Account list ─────────────────────────────────────────────────────────────

function renderAccountList() {
  const list = $('account-list');
  list.innerHTML = '';

  if (accounts.length === 0) {
    show('empty-state');
    hide('account-list');
    return;
  }

  show('account-list');
  hide('empty-state');

  for (const acct of accounts) {
    const session   = sessions[acct.accountId];
    const isActive  = Boolean(session);
    const alias     = session?.alias ?? acct.accountId;
    const userName  = session?.userName ?? acct.username;

    const card = document.createElement('div');
    card.className = `account-card${isActive ? ' is-active' : ''}`;
    card.style.setProperty('--acct-color', acct.color);

    card.innerHTML = `
      <div class="color-bar" style="background:${escapeHtml(acct.color)}"></div>
      <div class="acct-body">
        <div class="acct-name">${escapeHtml(acct.name)}</div>
        <div class="acct-meta">
          ${escapeHtml(alias)}${isActive && userName ? ' · ' + escapeHtml(userName) : ''}
        </div>
      </div>
      <div class="status-dot ${isActive ? 'active' : 'inactive'}" 
           title="${isActive ? 'Active session' : 'Not logged in'}"></div>
      <div class="acct-actions">
        <button class="btn btn-primary btn-xs btn-login"
                data-id="${escapeHtml(acct.id)}"
                title="${isActive ? 'Switch to this account' : 'Login'}">
          ${isActive ? 'Switch' : 'Login'}
        </button>
        ${isActive ? `
          <button class="btn btn-secondary btn-xs btn-logout"
                  data-id="${escapeHtml(acct.id)}"
                  title="Logout">
            Logout
          </button>
        ` : ''}
      </div>
    `;

    list.appendChild(card);
  }
}

// ─── Footer ───────────────────────────────────────────────────────────────────

function renderFooter() {
  const count = Object.keys(sessions).length;
  $('session-count').textContent =
    count === 0 ? 'No active sessions'
    : count === 1 ? '1 active session'
    : `${count} active sessions`;
}

// ─── Event binding ────────────────────────────────────────────────────────────

function bindEvents() {
  // Unlock
  $('btn-unlock').addEventListener('click', onUnlock);
  $('passphrase-input').addEventListener('keydown', e => {
    if (e.key === 'Enter') onUnlock();
  });

  // Lock
  $('btn-lock').addEventListener('click', async () => {
    await msg('LOCK_KEY');
    keyUnlocked = false;
    renderUnlockUI();
  });

  // Logout all
  $('btn-logout-all').addEventListener('click', onLogoutAll);

  // Settings
  $('btn-settings').addEventListener('click', () => {
    chrome.runtime.openOptionsPage();
  });

  // Go to settings (from empty state)
  $('btn-go-settings').addEventListener('click', () => {
    chrome.runtime.openOptionsPage();
  });

  // Refresh
  $('btn-refresh').addEventListener('click', refresh);

  // Account list clicks (login/logout)
  $('account-list').addEventListener('click', onAccountListClick);
}

// ─── Action handlers ──────────────────────────────────────────────────────────

async function onUnlock() {
  hide('unlock-error');
  const passphrase = $('passphrase-input').value;
  if (!passphrase) return;

  const resp = await msg('UNLOCK_KEY', { passphrase });
  if (!resp.ok) {
    const errEl = $('unlock-error');
    errEl.textContent = resp.error;
    errEl.classList.remove('hidden');
    return;
  }

  $('passphrase-input').value = '';
  keyUnlocked = true;
  renderUnlockUI();
}

function showBypassWarning(targetAccountId) {
  // Remove any existing warning.
  document.getElementById('bypass-warning')?.remove();

  const div = document.createElement('div');
  div.id = 'bypass-warning';
  div.className = 'bypass-warning';
  div.innerHTML = `
    <p><strong>Another session is active.</strong></p>
    <p>AWS will redirect to the existing session instead of the sign-in form.
       Log out of all accounts first, then log in to this one.</p>
    <div class="bypass-actions">
      <button class="btn btn-danger btn-xs" id="bypass-logout-all">Logout all &amp; login</button>
      <button class="btn btn-secondary btn-xs" id="bypass-dismiss">Dismiss</button>
    </div>
  `;
  // Insert below the key bar (or below header).
  const anchor = $('key-unlocked-bar').classList.contains('hidden')
    ? $('unlock-banner').classList.contains('hidden') ? document.querySelector('header') : $('unlock-banner')
    : $('key-unlocked-bar');
  anchor.after(div);

  $('bypass-dismiss').addEventListener('click', () => div.remove());
  $('bypass-logout-all').addEventListener('click', async () => {
    div.remove();
    await onLogoutAll();
    // After logout, trigger login for the target account.
    const acct = accounts.find(a => a.accountId === targetAccountId);
    if (acct) {
      await msg('LOGIN_ACCOUNT', { account: acct });
      setTimeout(refresh, 1000);
    }
  });
}

async function onLogoutAll() {
  const btn = $('btn-logout-all');
  btn.disabled = true;
  btn.textContent = 'Logging out…';

  const resp = await msg('LOGOUT_ALL');
  btn.disabled = false;
  btn.textContent = 'Logout all';

  if (resp.ok) await refresh();
}

async function onAccountListClick(e) {
  const loginBtn  = e.target.closest('.btn-login');
  const logoutBtn = e.target.closest('.btn-logout');

  if (loginBtn) {
    const id   = loginBtn.dataset.id;
    const acct = accounts.find(a => a.id === id);
    if (!acct) return;

    loginBtn.disabled    = true;
    loginBtn.textContent = '…';
    await msg('LOGIN_ACCOUNT', { account: acct });
    loginBtn.disabled    = false;
    loginBtn.textContent = sessions[acct.accountId] ? 'Switch' : 'Login';
    // Refresh after a short delay to let the tab open.
    setTimeout(refresh, 1000);
  }

  if (logoutBtn) {
    const id   = logoutBtn.dataset.id;
    const acct = accounts.find(a => a.id === id);
    if (!acct) return;

    logoutBtn.disabled    = true;
    logoutBtn.textContent = '…';
    const resp = await msg('LOGOUT_ACCOUNT', { accountId: acct.accountId });
    if (resp.ok) await refresh();
  }
}
