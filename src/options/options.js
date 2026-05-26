/**
 * options.js — Account management and passphrase setup for the Options page.
 */

// ─── Helpers ──────────────────────────────────────────────────────────────────

function $(id) { return document.getElementById(id); }

function show(id) { $(id).classList.remove('hidden'); }
function hide(id) { $(id).classList.add('hidden'); }

function showError(id, msg) {
  const el = $(id);
  el.textContent = msg;
  el.classList.remove('hidden');
}
function clearError(id) { $(id).classList.add('hidden'); }

async function msg(type, data = {}) {
  return chrome.runtime.sendMessage({ type, ...data });
}

function generateId() {
  return crypto.randomUUID();
}

const DEFAULT_COLORS = [
  '#e74c3c', '#e67e22', '#f1c40f', '#2ecc71',
  '#1abc9c', '#3498db', '#9b59b6', '#e91e63',
];

// ─── Initialise ───────────────────────────────────────────────────────────────

let accounts    = [];
let editingId   = null; // null = adding new, string = editing existing

document.addEventListener('DOMContentLoaded', init);

async function init() {
  await loadPassphraseSection();
  await loadAccounts();
  await loadPreferences();
  bindEvents();
}

// ─── Passphrase section ───────────────────────────────────────────────────────

async function loadPassphraseSection() {
  const salt = await chrome.storage.local.get('cryptoSalt');
  if (salt.cryptoSalt) {
    show('passphrase-status');
    hide('passphrase-setup');
  } else {
    show('passphrase-setup');
    hide('passphrase-status');
  }
}

// ─── Accounts section ─────────────────────────────────────────────────────────

async function loadAccounts() {
  const resp = await msg('GET_ACCOUNTS');
  accounts = resp.accounts ?? [];
  renderAccountList();
}

function renderAccountList() {
  const list = $('account-list');
  list.innerHTML = '';

  if (accounts.length === 0) {
    show('no-accounts-hint');
    return;
  }
  hide('no-accounts-hint');

  for (const acct of accounts) {
    const item = document.createElement('div');
    item.className = 'account-item';
    item.dataset.id = acct.id;
    item.innerHTML = `
      <div class="account-color-dot" style="background:${escapeAttr(acct.color)}"></div>
      <div class="account-info">
        <div class="account-name">${escapeHtml(acct.name)}</div>
        <div class="account-meta">
          ${escapeHtml(acct.accountId)} &nbsp;·&nbsp; ${escapeHtml(acct.username)}
          ${acct.encryptedPassword ? ' &nbsp;·&nbsp; <em>password saved</em>' : ''}
        </div>
      </div>
      <div class="account-actions">
        <button class="btn btn-icon btn-edit" title="Edit" aria-label="Edit ${escapeAttr(acct.name)}">✏️</button>
        <button class="btn btn-icon btn-delete" title="Delete" aria-label="Delete ${escapeAttr(acct.name)}">🗑️</button>
      </div>
    `;
    list.appendChild(item);
  }
}

// ─── Preferences section ──────────────────────────────────────────────────────

async function loadPreferences() {
  const resp = await chrome.storage.local.get('preferences');
  const prefs = resp.preferences ?? { autoFillEnabled: true, keyIdleMinutes: 30 };
  $('pref-key-idle').value   = prefs.keyIdleMinutes;
  $('pref-autofill').checked = prefs.autoFillEnabled;
}

// ─── Event binding ────────────────────────────────────────────────────────────

function bindEvents() {
  // Passphrase
  $('btn-save-passphrase').addEventListener('click', onSavePassphrase);
  $('btn-change-passphrase').addEventListener('click', () => {
    hide('passphrase-status');
    show('passphrase-setup');
    $('new-passphrase').focus();
  });
  $('btn-remove-passphrase').addEventListener('click', onRemovePassphrase);

  // Accounts
  $('btn-add-account').addEventListener('click', () => openModal(null));
  $('account-list').addEventListener('click', onAccountListClick);

  // Modal
  $('btn-modal-cancel').addEventListener('click', closeModal);
  $('btn-modal-save').addEventListener('click', onModalSave);
  $('modal-overlay').addEventListener('click', e => {
    if (e.target === $('modal-overlay')) closeModal();
  });

  // Show passphrase field in modal when a password is entered
  $('acct-password').addEventListener('input', onPasswordInput);

  // Preferences
  $('btn-save-prefs').addEventListener('click', onSavePreferences);

  // Danger
  $('btn-reset').addEventListener('click', onReset);
}

// ─── Passphrase handlers ──────────────────────────────────────────────────────

async function onSavePassphrase() {
  clearError('passphrase-error');
  const pass    = $('new-passphrase').value;
  const confirm = $('confirm-passphrase').value;

  if (pass.length < 8) {
    return showError('passphrase-error', 'Passphrase must be at least 8 characters.');
  }
  if (pass !== confirm) {
    return showError('passphrase-error', 'Passphrases do not match.');
  }

  const resp = await msg('SETUP_PASSPHRASE', { passphrase: pass });
  if (!resp.ok) {
    return showError('passphrase-error', resp.error);
  }

  $('new-passphrase').value = '';
  $('confirm-passphrase').value = '';
  hide('passphrase-setup');
  show('passphrase-status');
}

async function onRemovePassphrase() {
  if (!confirm('Remove master passphrase? All saved passwords will be deleted.')) return;
  // Remove encrypted passwords from all accounts.
  const updated = accounts.map(a => ({ ...a, encryptedPassword: null }));
  await chrome.storage.local.set({ accounts: updated });
  await chrome.storage.local.remove(['cryptoSalt', 'verificationBlob']);
  await msg('LOCK_KEY');
  accounts = updated;
  renderAccountList();
  hide('passphrase-status');
  show('passphrase-setup');
}

// ─── Account list handlers ────────────────────────────────────────────────────

function onAccountListClick(e) {
  const item = e.target.closest('.account-item');
  if (!item) return;
  const id = item.dataset.id;
  if (e.target.closest('.btn-edit'))   openModal(id);
  if (e.target.closest('.btn-delete')) onDeleteAccount(id);
}

async function onDeleteAccount(id) {
  const acct = accounts.find(a => a.id === id);
  if (!acct) return;
  if (!confirm(`Delete "${acct.name}"?`)) return;
  accounts = accounts.filter(a => a.id !== id);
  await chrome.storage.local.set({ accounts });
  renderAccountList();
}

// ─── Modal ────────────────────────────────────────────────────────────────────

function openModal(id) {
  editingId = id;
  clearError('modal-error');
  hide('modal-passphrase-row');

  if (id) {
    const acct = accounts.find(a => a.id === id);
    $('modal-title').textContent   = 'Edit account';
    $('acct-name').value           = acct.name;
    $('acct-id').value             = acct.accountId;
    $('acct-username').value       = acct.username;
    $('acct-password').value       = '';
    $('acct-color').value          = acct.color;
    $('password-label-hint').textContent =
      acct.encryptedPassword ? '(leave blank to keep existing)' : '(optional — stored encrypted)';
  } else {
    $('modal-title').textContent    = 'Add account';
    $('acct-name').value            = '';
    $('acct-id').value              = '';
    $('acct-username').value        = '';
    $('acct-password').value        = '';
    $('acct-color').value           = DEFAULT_COLORS[accounts.length % DEFAULT_COLORS.length];
    $('password-label-hint').textContent = '(optional — stored encrypted)';
  }

  show('modal-overlay');
  $('acct-name').focus();
}

function closeModal() {
  hide('modal-overlay');
  $('modal-passphrase').value = '';
  editingId = null;
}

function onPasswordInput() {
  const hasSalt = $('passphrase-status').classList.contains('hidden') === false;
  if ($('acct-password').value && hasSalt) {
    show('modal-passphrase-row');
  } else {
    hide('modal-passphrase-row');
  }
}

async function onModalSave() {
  clearError('modal-error');

  const name      = $('acct-name').value.trim();
  const accountId = $('acct-id').value.trim();
  const username  = $('acct-username').value.trim();
  const password  = $('acct-password').value;
  const color     = $('acct-color').value;

  if (!name)      return showError('modal-error', 'Display name is required.');
  if (!/^\d{12}$/.test(accountId)) return showError('modal-error', 'Account ID must be exactly 12 digits.');
  if (!username)  return showError('modal-error', 'IAM username is required.');

  let encryptedPassword = editingId
    ? accounts.find(a => a.id === editingId)?.encryptedPassword ?? null
    : null;

  if (password) {
    // Need master passphrase to encrypt.
    const passphraseInput = $('modal-passphrase').value;
    if (!passphraseInput) {
      show('modal-passphrase-row');
      $('modal-passphrase').focus();
      return showError('modal-error', 'Enter your master passphrase to save the password.');
    }

    // Unlock the key (will also validate the passphrase).
    const unlockResp = await msg('UNLOCK_KEY', { passphrase: passphraseInput });
    if (!unlockResp.ok) {
      return showError('modal-error', unlockResp.error);
    }

    const encResp = await msg('ENCRYPT_VALUE', { plaintext: password });
    if (!encResp.ok) {
      return showError('modal-error', encResp.error);
    }
    encryptedPassword = encResp.encrypted;
    $('modal-passphrase').value = '';
  }

  if (editingId) {
    const idx = accounts.findIndex(a => a.id === editingId);
    accounts[idx] = { ...accounts[idx], name, accountId, username, color, encryptedPassword };
  } else {
    accounts.push({
      id: generateId(),
      name,
      accountId,
      username,
      color,
      encryptedPassword,
      createdAt: Date.now(),
    });
  }

  await chrome.storage.local.set({ accounts });
  renderAccountList();
  closeModal();
}

// ─── Preferences handler ──────────────────────────────────────────────────────

async function onSavePreferences() {
  const prefs = {
    keyIdleMinutes: Math.max(1, Math.min(480, parseInt($('pref-key-idle').value, 10) || 30)),
    autoFillEnabled: $('pref-autofill').checked,
  };
  await chrome.storage.local.set({ preferences: prefs });
  const confirmEl = $('prefs-saved');
  confirmEl.classList.remove('hidden');
  setTimeout(() => confirmEl.classList.add('hidden'), 2000);
}

// ─── Reset handler ────────────────────────────────────────────────────────────

async function onReset() {
  if (!confirm('Reset the extension? All accounts and settings will be permanently deleted.')) return;
  await msg('RESET_EXTENSION');
  accounts = [];
  renderAccountList();
  await loadPassphraseSection();
  await loadPreferences();
}

// ─── XSS-safe helpers ─────────────────────────────────────────────────────────

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function escapeAttr(str) {
  return String(str).replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
