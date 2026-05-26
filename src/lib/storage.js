/**
 * storage.js — Typed wrappers around chrome.storage.local and chrome.storage.session.
 *
 * Layout
 * ──────
 * chrome.storage.local  (persisted to disk, survives browser restart)
 *   accounts[]          AccountProfile[]  — encrypted credentials + metadata
 *   cryptoSalt          number[]          — PBKDF2 salt (not sensitive)
 *   verificationBlob    EncryptedValue    — used to verify master passphrase
 *   preferences         Preferences       — UI settings
 *
 * chrome.storage.session  (memory-only, cleared on browser close / extension reload)
 *   activeSessions      Record<accountId, SessionInfo>
 */

// ─── Type definitions (JSDoc) ────────────────────────────────────────────────

/**
 * @typedef {Object} EncryptedValue
 * @property {number[]} iv
 * @property {number[]} ciphertext
 */

/**
 * @typedef {Object} AccountProfile
 * @property {string}          id              — UUID generated at creation time
 * @property {string}          name            — Human label, e.g. "Production"
 * @property {string}          accountId       — 12-digit AWS account number
 * @property {string}          username        — IAM username
 * @property {string}          color           — Hex color for visual badge, e.g. "#e74c3c"
 * @property {EncryptedValue|null} encryptedPassword — null when no password stored
 * @property {number}          createdAt       — Unix ms timestamp
 */

/**
 * @typedef {Object} SessionInfo
 * @property {string}   accountId
 * @property {string}   alias       — from aws-userInfo cookie
 * @property {string}   userName    — from aws-userInfo cookie
 * @property {number}   lastSeen    — Unix ms
 * @property {number[]} tabIds      — Chrome tab IDs currently showing this account
 */

/**
 * @typedef {Object} Preferences
 * @property {boolean} autoFillEnabled  — Whether to auto-fill credentials on login
 * @property {number}  keyIdleMinutes   — Minutes before derived key is cleared from memory
 */

// ─── Local storage ────────────────────────────────────────────────────────────

/** @returns {Promise<AccountProfile[]>} */
export async function getAccounts() {
  const result = await chrome.storage.local.get('accounts');
  return result.accounts ?? [];
}

/** @param {AccountProfile[]} accounts */
export async function saveAccounts(accounts) {
  await chrome.storage.local.set({ accounts });
}

/** @param {AccountProfile} profile */
export async function addAccount(profile) {
  const accounts = await getAccounts();
  accounts.push(profile);
  await saveAccounts(accounts);
}

/** @param {AccountProfile} updated */
export async function updateAccount(updated) {
  const accounts = await getAccounts();
  const idx = accounts.findIndex(a => a.id === updated.id);
  if (idx === -1) throw new Error(`Account ${updated.id} not found`);
  accounts[idx] = updated;
  await saveAccounts(accounts);
}

/** @param {string} id */
export async function deleteAccount(id) {
  const accounts = await getAccounts();
  await saveAccounts(accounts.filter(a => a.id !== id));
}

/** @returns {Promise<number[]|null>} */
export async function getCryptoSalt() {
  const result = await chrome.storage.local.get('cryptoSalt');
  return result.cryptoSalt ?? null;
}

/** @param {number[]} salt */
export async function saveCryptoSalt(salt) {
  await chrome.storage.local.set({ cryptoSalt: salt });
}

/** @returns {Promise<EncryptedValue|null>} */
export async function getVerificationBlob() {
  const result = await chrome.storage.local.get('verificationBlob');
  return result.verificationBlob ?? null;
}

/** @param {EncryptedValue} blob */
export async function saveVerificationBlob(blob) {
  await chrome.storage.local.set({ verificationBlob: blob });
}

/** @returns {Promise<Preferences>} */
export async function getPreferences() {
  const result = await chrome.storage.local.get('preferences');
  return result.preferences ?? { autoFillEnabled: true, keyIdleMinutes: 30 };
}

/** @param {Preferences} prefs */
export async function savePreferences(prefs) {
  await chrome.storage.local.set({ preferences: prefs });
}

/** Remove ALL extension data. Used in "reset extension" flow. */
export async function clearAllLocalData() {
  await chrome.storage.local.clear();
}

// ─── Session storage ──────────────────────────────────────────────────────────

/** @returns {Promise<Record<string, SessionInfo>>} */
export async function getActiveSessions() {
  const result = await chrome.storage.session.get('activeSessions');
  return result.activeSessions ?? {};
}

/** @param {Record<string, SessionInfo>} sessions */
export async function saveActiveSessions(sessions) {
  await chrome.storage.session.set({ activeSessions: sessions });
}

/**
 * Upsert a single session entry.
 * @param {SessionInfo} session
 */
export async function upsertSession(session) {
  const sessions = await getActiveSessions();
  sessions[session.accountId] = session;
  await saveActiveSessions(sessions);
}

/**
 * Remove a session entry (called on logout / cookie removal).
 * @param {string} accountId
 */
export async function removeSession(accountId) {
  const sessions = await getActiveSessions();
  delete sessions[accountId];
  await saveActiveSessions(sessions);
}

/** Clear all active sessions (used when logging out of all accounts). */
export async function clearAllSessions() {
  await chrome.storage.session.remove('activeSessions');
}
