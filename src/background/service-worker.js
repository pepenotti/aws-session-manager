/**
 * service-worker.js — MV3 background service worker.
 *
 * Responsibilities:
 *  1. Track active AWS sessions by listening to aws-userInfo cookie changes.
 *  2. Poll session state every 5 minutes via chrome.alarms.
 *  3. Hold the derived AES-GCM key in memory (never persisted); expire after idle.
 *  4. Handle messages from popup / options pages.
 *  5. Update the extension badge with the active session count.
 *
 * NOTE: All listeners MUST be registered at the top level (not inside callbacks)
 * so Chrome can wake the service worker and dispatch events correctly.
 */

import {
  deriveKey,
  verifyPassphrase,
  createVerificationBlob,
  generateSalt,
  encrypt,
  decrypt,
} from '../lib/crypto.js';

import {
  getAccounts,
  saveAccounts,
  getCryptoSalt,
  saveCryptoSalt,
  getVerificationBlob,
  saveVerificationBlob,
  getPreferences,
  getActiveSessions,
  saveActiveSessions,
  upsertSession,
  removeSession,
  clearAllSessions,
  clearAllLocalData,
} from '../lib/storage.js';

import {
  parseUserInfoCookie,
  readAllActiveSessions,
  clearAllAwsCookies,
} from '../lib/session.js';

// ─── In-memory key store ──────────────────────────────────────────────────────
// The CryptoKey is NOT stored in chrome.storage — it lives only in this
// object while the service worker is alive. When the SW is terminated by
// Chrome (idle) the key is automatically gone.

const keyStore = {
  /** @type {CryptoKey|null} */
  key: null,
  /** Timestamp (Date.now()) of the last key use; used for idle expiry. */
  lastUsed: 0,
};

// ─── Alarm name constants ─────────────────────────────────────────────────────
const ALARM_SESSION_POLL   = 'sessionPoll';
const ALARM_KEY_EXPIRY     = 'keyExpiry';

// Matches the new AWS multi-session console URL format:
//   {12-digit-accountId}-{randomSuffix}.{region}.console.aws.amazon.com
const MULTI_SESSION_RE = /^(\d{12})-[a-z0-9]+\.[a-z0-9-]+\.console\.aws\.amazon\.com$/;

// ─── Top-level event listeners ────────────────────────────────────────────────

chrome.runtime.onInstalled.addListener(onInstalled);
chrome.runtime.onMessage.addListener(onMessage);
chrome.cookies.onChanged.addListener(onCookieChanged);
chrome.alarms.onAlarm.addListener(onAlarm);
chrome.tabs.onRemoved.addListener(onTabRemoved);
chrome.webNavigation.onCompleted.addListener(onNavigationCompleted, {
  url: [
    { hostSuffix: '.console.aws.amazon.com' },
    { hostSuffix: '.signin.aws.amazon.com' },
  ],
});

// ─── Installed / startup ──────────────────────────────────────────────────────

async function onInstalled() {
  // Create repeating alarm for session polling.
  await chrome.alarms.create(ALARM_SESSION_POLL, { periodInMinutes: 5 });
  await syncSessionsFromCookies();
}

// ─── Cookie change handler ────────────────────────────────────────────────────

async function onCookieChanged({ cookie, removed }) {
  if (cookie.name !== 'aws-userInfo') return;
  if (!cookie.domain.includes('aws.amazon.com')) return;

  if (removed) {
    const info = parseUserInfoCookie(cookie.value);
    if (info?.accountId) {
      await removeSession(info.accountId);
    } else {
      // Cookie was cleared but value can't be parsed; do a full re-sync.
      await syncSessionsFromCookies();
    }
  } else {
    const info = parseUserInfoCookie(cookie.value);
    if (info?.accountId) {
      const existing = await getActiveSessions();
      await upsertSession({
        accountId: info.accountId,
        alias:     info.alias,
        userName:  info.userName,
        lastSeen:  Date.now(),
        tabIds:    existing[info.accountId]?.tabIds ?? [],
      });
    }
  }

  await updateBadge();
}

// ─── Navigation handler ───────────────────────────────────────────────────────

async function onNavigationCompleted({ tabId, url }) {
  // ── Fast path: extract accountId directly from the multi-session URL ──────────
  // AWS multi-session format: {accountId}-{random}.{region}.console.aws.amazon.com
  // This is more reliable than cookie or DOM scraping.
  let hostname;
  try { hostname = new URL(url).hostname; } catch { return; }

  const m = MULTI_SESSION_RE.exec(hostname);
  if (m) {
    const accountId = m[1];
    const accounts  = await getAccounts();
    const acct      = accounts.find(a => a.accountId === accountId);
    const existing  = await getActiveSessions();
    const tabIds    = existing[accountId]?.tabIds ?? [];
    if (!tabIds.includes(tabId)) tabIds.push(tabId);
    await upsertSession({
      accountId,
      alias:    acct?.name     ?? accountId,
      userName: acct?.username ?? '',
      lastSeen: Date.now(),
      tabIds,
    });
    await updateBadge();
    return;
  }

  // ── Fallback: ask the content script (DOM scraping) ──────────────────────────
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func:   () => window.__awsSessionInfo ?? null,
    });
    const info = results?.[0]?.result;
    if (info?.accountId) {
      const existing = await getActiveSessions();
      const tabIds = existing[info.accountId]?.tabIds ?? [];
      if (!tabIds.includes(tabId)) tabIds.push(tabId);
      await upsertSession({
        accountId: info.accountId,
        alias:     info.alias    ?? info.accountId,
        userName:  info.userName ?? '',
        lastSeen:  Date.now(),
        tabIds,
      });
      await updateBadge();
    }
  } catch {
    // Tab may have navigated away or be restricted; ignore.
  }
}

// ─── Tab removed handler ──────────────────────────────────────────────────────

async function onTabRemoved(tabId) {
  const sessions = await getActiveSessions();
  let changed = false;
  for (const [accountId, session] of Object.entries(sessions)) {
    const idx = session.tabIds.indexOf(tabId);
    if (idx !== -1) {
      session.tabIds.splice(idx, 1);
      sessions[accountId] = session;
      changed = true;
    }
  }
  if (changed) await saveActiveSessions(sessions);
}

// ─── Alarm handler ────────────────────────────────────────────────────────────

async function onAlarm(alarm) {
  if (alarm.name === ALARM_SESSION_POLL) {
    await syncSessionsFromCookies();
    await updateBadge();
  }
  if (alarm.name === ALARM_KEY_EXPIRY) {
    await maybeExpireKey();
  }
}

// ─── Message handler ──────────────────────────────────────────────────────────
// All popup / options communication goes through chrome.runtime.sendMessage.
// Returns a response object: { ok: true, ...data } or { ok: false, error: string }.

function onMessage(message, sender, sendResponse) {
  // Must return true to keep the channel open for async responses.
  handleMessage(message, sender).then(sendResponse).catch(err => {
    sendResponse({ ok: false, error: err.message });
  });
  return true;
}

async function handleMessage(msg, sender) {
  switch (msg.type) {
    case 'GET_SESSIONS':
      // Sync from cookies and open tabs so the popup always sees fresh state.
      await syncSessionsFromCookies();
      await syncSessionsFromTabs();
      await updateBadge();
      return { ok: true, sessions: await getActiveSessions() };

    case 'GET_ACCOUNTS':
      return { ok: true, accounts: await getAccounts() };

    case 'IS_KEY_UNLOCKED':
      return { ok: true, unlocked: keyStore.key !== null };

    case 'UNLOCK_KEY': {
      const { passphrase } = msg;
      if (!passphrase) return { ok: false, error: 'No passphrase provided' };

      const salt = await getCryptoSalt();
      if (!salt) return { ok: false, error: 'No passphrase has been configured yet' };

      const blob = await getVerificationBlob();
      if (!blob) return { ok: false, error: 'Verification blob missing; please reset passphrase' };

      const key = await deriveKey(passphrase, salt);
      const valid = await verifyPassphrase(key, blob);
      if (!valid) return { ok: false, error: 'Incorrect passphrase' };

      keyStore.key = key;
      keyStore.lastUsed = Date.now();

      const prefs = await getPreferences();
      await scheduleKeyExpiry(prefs.keyIdleMinutes);

      return { ok: true };
    }

    case 'LOCK_KEY':
      keyStore.key = null;
      await chrome.alarms.clear(ALARM_KEY_EXPIRY);
      return { ok: true };

    case 'SETUP_PASSPHRASE': {
      const { passphrase } = msg;
      if (!passphrase || passphrase.length < 8) {
        return { ok: false, error: 'Passphrase must be at least 8 characters' };
      }
      const salt = generateSalt();
      const key = await deriveKey(passphrase, salt);
      const blob = await createVerificationBlob(key);

      await saveCryptoSalt(salt);
      await saveVerificationBlob(blob);

      keyStore.key = key;
      keyStore.lastUsed = Date.now();

      const prefs = await getPreferences();
      await scheduleKeyExpiry(prefs.keyIdleMinutes);

      return { ok: true };
    }

    case 'ENCRYPT_VALUE': {
      if (!keyStore.key) return { ok: false, error: 'Key is locked' };
      const encrypted = await encrypt(msg.plaintext, keyStore.key);
      keyStore.lastUsed = Date.now();
      return { ok: true, encrypted };
    }

    case 'DECRYPT_VALUE': {
      if (!keyStore.key) return { ok: false, error: 'Key is locked' };
      try {
        const plaintext = await decrypt(msg.encrypted, keyStore.key);
        keyStore.lastUsed = Date.now();
        return { ok: true, plaintext };
      } catch {
        return { ok: false, error: 'Decryption failed — wrong key or corrupted data' };
      }
    }

    case 'LOGOUT_ACCOUNT': {
      const { accountId } = msg;
      // Open the AWS sign-out URL in a new tab, then clear cookies.
      // AWS sign-out URL invalidates the server-side session.
      const signOutUrl = 'https://console.aws.amazon.com/console/logout!doLogout';
      const tab = await chrome.tabs.create({ url: signOutUrl, active: false });

      // Give it a moment to process, then close and clear cookies.
      await new Promise(resolve => setTimeout(resolve, 2000));
      await chrome.tabs.remove(tab.id).catch(() => {});
      await clearAllAwsCookies();
      await clearAllSessions();
      await syncSessionsFromCookies();
      await updateBadge();
      return { ok: true };
    }

    case 'LOGOUT_ALL': {
      const signOutUrl = 'https://console.aws.amazon.com/console/logout!doLogout';
      const tab = await chrome.tabs.create({ url: signOutUrl, active: false });
      await new Promise(resolve => setTimeout(resolve, 2000));
      await chrome.tabs.remove(tab.id).catch(() => {});
      await clearAllAwsCookies();
      await clearAllSessions();
      await updateBadge();
      return { ok: true };
    }

    case 'LOGIN_ACCOUNT': {
      const { account } = msg;

      // Sync from cookies and open tabs to get up-to-date session state.
      await syncSessionsFromCookies();
      await syncSessionsFromTabs();
      const sessions = await getActiveSessions();
      const existing = sessions[account.accountId];

      if (existing) {
        // Account already has an active session — focus or open it.
        if (existing.tabIds?.length) {
          const tabId = existing.tabIds[0];
          try {
            await chrome.tabs.update(tabId, { active: true });
            const tab = await chrome.tabs.get(tabId);
            await chrome.windows.update(tab.windowId, { focused: true });
            return { ok: true, action: 'focused' };
          } catch {
            console.warn('[AWS-SM] Existing tab gone, opening console URL');
          }
        }
        await chrome.tabs.create({ url: `https://console.aws.amazon.com/console/home` });
        return { ok: true, action: 'already_logged_in' };
      }

      // Determine sign-in URL.
      // If other sessions are active, use the AWS OAuth signin-create-session
      // endpoint.  This endpoint is specifically designed to add a new parallel
      // session without redirecting to an existing one.
      const hasOtherSessions = Object.keys(sessions).some(id => id !== account.accountId);
      let signInUrl;
      if (hasOtherSessions) {
        const { challenge } = await generatePKCE();
        const redirectUri = encodeURIComponent('https://console.aws.amazon.com/console/home');
        const clientId   = encodeURIComponent('arn:aws:signin:::console/signin-create-session');
        signInUrl = `https://signin.aws.amazon.com/oauth?response_type=code&backwards_compatible=false&iam_user=true&redirect_uri=${redirectUri}&code_challenge_method=SHA-256&client_id=${clientId}&code_challenge=${challenge}&scope=openid`;
      } else {
        signInUrl = buildSignInUrl(account.accountId);
      }

      // Store credentials BEFORE opening the tab to avoid a race condition
      // where the content script runs before storage is written.
      if (account.encryptedPassword && keyStore.key) {
        try {
          const password = await decrypt(account.encryptedPassword, keyStore.key);
          keyStore.lastUsed = Date.now();
          const pending = (await chrome.storage.session.get('pendingAutofill'))
            .pendingAutofill ?? {};
          pending[account.accountId] = {
            username:  account.username,
            password,
            expiresAt: Date.now() + 90_000,
          };
          await chrome.storage.session.set({ pendingAutofill: pending });
        } catch (err) {
          console.error('[AWS-SM] Failed to decrypt/store credentials:', err);
        }
      } else {
        if (!account.encryptedPassword) console.warn('[AWS-SM] No encrypted password on account — skipping autofill');
        if (!keyStore.key)              console.warn('[AWS-SM] Key is locked — skipping autofill.');
      }

      // Open the tab after credentials are safely in storage.
      await chrome.tabs.create({ url: signInUrl });
      return { ok: true, action: 'opened' };
    }

    case 'GET_PENDING_AUTOFILL': {
      // Called by the content script — reads and consumes a pending autofill entry.
      // Content scripts cannot access chrome.storage.session directly, so the
      // service worker acts as the intermediary.
      const { accountKey } = msg;
      const stored = (await chrome.storage.session.get('pendingAutofill')).pendingAutofill ?? {};
      const entries = Object.entries(stored).filter(([, d]) => Date.now() < d.expiresAt);

      let creds = null;
      let credKey = null;

      if (accountKey) {
        for (const [id, data] of entries) {
          if (id === accountKey || data.username?.toLowerCase() === accountKey.toLowerCase()) {
            creds = data;
            credKey = id;
            break;
          }
        }
      }
      if (!creds && entries.length === 1) {
        creds   = entries[0][1];
        credKey = entries[0][0];
      }

      if (!creds) {
        return { ok: true, creds: null };
      }

      // Consume the entry so it can't be replayed.
      delete stored[credKey];
      await chrome.storage.session.set({ pendingAutofill: stored });
      return { ok: true, creds: { username: creds.username, password: creds.password, accountId: credKey } };
    }

    case 'CONTENT_SESSION_UPDATE': {
      // Sent by the content script when it detects the AWS Console nav header.
      const { info } = msg;
      const tabId = sender?.tab?.id;
      if (info?.accountId) {
        const existing = await getActiveSessions();
        const tabIds = existing[info.accountId]?.tabIds ?? [];
        if (tabId && !tabIds.includes(tabId)) tabIds.push(tabId);
        await upsertSession({
          accountId: info.accountId,
          alias:     info.alias    ?? info.accountId,
          userName:  info.userName ?? '',
          lastSeen:  Date.now(),
          tabIds,
        });
        await updateBadge();
      }
      return { ok: true };
    }

    case 'RESET_EXTENSION':
      keyStore.key = null;
      await clearAllLocalData();
      await clearAllSessions();
      await updateBadge();
      return { ok: true };

    default:
      return { ok: false, error: `Unknown message type: ${msg.type}` };
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

async function syncSessionsFromCookies() {
  const cookieSessions = await readAllActiveSessions();
  const existing = await getActiveSessions();

  // If the cookie lookup returns nothing but we already have sessions recorded
  // (e.g. via onCookieChanged), don't wipe them — the cookie may be temporarily
  // inaccessible.  An explicit logout path will clear sessions when appropriate.
  if (Object.keys(cookieSessions).length === 0 && Object.keys(existing).length > 0) {
    return;
  }

  // Merge: preserve tabIds from existing, update alias/userName from cookies.
  const merged = {};
  for (const [accountId, info] of Object.entries(cookieSessions)) {
    merged[accountId] = {
      accountId,
      alias:    info.alias,
      userName: info.userName,
      lastSeen: Date.now(),
      tabIds:   existing[accountId]?.tabIds ?? [],
    };
  }

  await saveActiveSessions(merged);
}

// Scan all open tabs for AWS multi-session console URLs and upsert any sessions
// found.  This is the primary detection path for the new per-session subdomain
// format: {accountId}-{random}.{region}.console.aws.amazon.com
async function syncSessionsFromTabs() {
  let tabs;
  try { tabs = await chrome.tabs.query({}); } catch { return; }

  const accounts = await getAccounts();

  for (const tab of tabs) {
    if (!tab.url) continue;
    let hostname;
    try { hostname = new URL(tab.url).hostname; } catch { continue; }

    const m = MULTI_SESSION_RE.exec(hostname);
    if (!m) continue;

    const accountId = m[1];
    const acct      = accounts.find(a => a.accountId === accountId);
    const existing  = await getActiveSessions();
    const tabIds    = existing[accountId]?.tabIds ?? [];
    if (!tabIds.includes(tab.id)) tabIds.push(tab.id);

    await upsertSession({
      accountId,
      alias:    acct?.name     ?? accountId,
      userName: acct?.username ?? '',
      lastSeen: Date.now(),
      tabIds,
    });
  }
}

async function updateBadge() {
  const sessions = await getActiveSessions();
  const count = Object.keys(sessions).length;
  const text = count > 0 ? String(count) : '';
  const color = count > 0 ? '#2ecc71' : '#95a5a6';
  await chrome.action.setBadgeText({ text });
  await chrome.action.setBadgeBackgroundColor({ color });
}

async function scheduleKeyExpiry(idleMinutes) {
  await chrome.alarms.clear(ALARM_KEY_EXPIRY);
  await chrome.alarms.create(ALARM_KEY_EXPIRY, {
    delayInMinutes: idleMinutes,
    periodInMinutes: idleMinutes,
  });
}

async function maybeExpireKey() {
  if (!keyStore.key) return;
  const prefs = await getPreferences();
  const idleMs = prefs.keyIdleMinutes * 60 * 1000;
  if (Date.now() - keyStore.lastUsed >= idleMs) {
    keyStore.key = null;
  }
}

// Re-export for session.js import (needed by SETUP_PASSPHRASE handler)
function buildSignInUrl(accountIdOrAlias) {
  if (!accountIdOrAlias) return 'https://signin.aws.amazon.com/console';
  return `https://${encodeURIComponent(accountIdOrAlias)}.signin.aws.amazon.com/console`;
}

// Generate a PKCE code verifier + challenge (SHA-256, base64url encoded).
// Used when opening the parallel-session OAuth sign-in URL.
async function generatePKCE() {
  const verifierBytes = crypto.getRandomValues(new Uint8Array(32));
  const verifier = btoa(String.fromCharCode(...verifierBytes))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
  return { verifier, challenge };
}

// Run initial sync when SW starts (e.g. after browser restart wakes it).
syncSessionsFromCookies()
  .then(() => syncSessionsFromTabs())
  .then(updateBadge)
  .catch(() => {});
