/**
 * session.js — Helpers for reading and interpreting AWS session state
 *              from the aws-userInfo cookie and other signals.
 */

/**
 * The aws-userInfo cookie is set by AWS on domain .aws.amazon.com.
 * Its value is URL-encoded JSON, e.g.:
 *   %7B%22userId%22%3A%22AIDAXXXX%22%2C%22accountId%22%3A%22123456789012%22%2C...%7D
 *
 * @typedef {Object} AwsUserInfo
 * @property {string} userId
 * @property {string} accountId
 * @property {string} alias       — account alias or account ID if no alias set
 * @property {string} userName    — IAM username
 * @property {string} issuer
 */

/**
 * Parse the raw value of the aws-userInfo cookie.
 * Returns null if the value is missing, malformed, or not an IAM session.
 *
 * @param {string} rawValue  The cookie value string (URL-encoded JSON).
 * @returns {AwsUserInfo|null}
 */
export function parseUserInfoCookie(rawValue) {
  if (!rawValue) return null;
  try {
    const json = decodeURIComponent(rawValue);
    const parsed = JSON.parse(json);
    if (!parsed.accountId) return null;
    return {
      userId:    parsed.userId    ?? '',
      accountId: parsed.accountId ?? '',
      alias:     parsed.alias     ?? parsed.accountId ?? '',
      userName:  parsed.userName  ?? '',
      issuer:    parsed.issuer    ?? '',
    };
  } catch {
    return null;
  }
}

/**
 * Read all aws-userInfo cookies visible to the extension and return
 * a map of accountId → AwsUserInfo for every currently active session.
 *
 * @returns {Promise<Record<string, AwsUserInfo>>}
 */
export async function readAllActiveSessions() {
  // Don't filter by domain here — Chrome's getAll({ domain }) with a leading-dot
  // value is unreliable and may miss the actual aws-userInfo cookie.  Instead,
  // fetch ALL cookies named aws-userInfo that the extension can access and
  // filter by domain manually.
  const cookies = await chrome.cookies.getAll({ name: 'aws-userInfo' });

  const sessions = {};
  for (const cookie of cookies) {
    if (!cookie.domain.includes('aws.amazon.com')) continue;
    const info = parseUserInfoCookie(cookie.value);
    if (info && info.accountId) {
      // If the same account appears in multiple cookies (e.g. per-session
      // subdomain cookies), the last one wins — all contain the same info.
      sessions[info.accountId] = info;
    }
  }
  return sessions;
}

/**
 * Build the AWS sign-in URL for a specific account.
 * Using the account-direct URL avoids the extra "enter account" step.
 *
 * @param {string} accountIdOrAlias  12-digit account ID or configured alias.
 * @returns {string}
 */
export function buildSignInUrl(accountIdOrAlias) {
  const base = 'https://signin.aws.amazon.com/console';
  if (!accountIdOrAlias) return base;
  return `https://${encodeURIComponent(accountIdOrAlias)}.signin.aws.amazon.com/console`;
}

/**
 * Build the AWS console home URL (post-login destination).
 * @returns {string}
 */
export function consoleHomeUrl() {
  return 'https://console.aws.amazon.com/console/home';
}

/**
 * Remove all AWS-related cookies for the current browser session.
 * This is a full logout — it clears every cookie on every relevant domain.
 *
 * @returns {Promise<void>}
 */
export async function clearAllAwsCookies() {
  const domains = [
    '.aws.amazon.com',
    '.console.aws.amazon.com',
    '.signin.aws.amazon.com',
  ];

  for (const domain of domains) {
    const cookies = await chrome.cookies.getAll({ domain });
    await Promise.all(
      cookies.map(c =>
        chrome.cookies.remove({
          url:  `https://${domain.replace(/^\./, '')}${c.path}`,
          name: c.name,
        })
      )
    );
  }
}

/**
 * Remove AWS session cookies for a single account.
 *
 * Because AWS shares some cookies across accounts (all under .aws.amazon.com),
 * a per-account targeted logout is done by navigating to the AWS sign-out
 * endpoint in a tab (which invalidates the server-side session) and THEN
 * clearing cookies. This function handles only the cookie-clearing part;
 * the service worker should open the sign-out URL first.
 *
 * @returns {Promise<void>}
 */
export async function clearAwsSessionCookies() {
  await clearAllAwsCookies();
}

/**
 * Selectors used by the content script to identify the active account
 * from the AWS Console navigation header.
 *
 * Listed in priority order — first match wins.
 */
export const ACCOUNT_MENU_SELECTORS = [
  '[data-testid="account-detail-menu"]',
  '#nav-accountMenu',
  '[data-testid="more-menu__awsc-nav-account-menu-button"]',
  'span[data-testid="aws-my-account-details"]',
];
