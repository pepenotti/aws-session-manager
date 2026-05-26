/**
 * crypto.js — AES-GCM-256 encryption / decryption with PBKDF2 key derivation.
 *
 * All functions are async and use the browser's built-in SubtleCrypto API,
 * which is available in both extension pages and MV3 service workers.
 *
 * Security properties:
 *  - Master passphrase is NEVER stored anywhere.
 *  - The PBKDF2 salt is randomly generated once and stored in chrome.storage.local.
 *  - Each encrypted value gets a unique random 96-bit IV.
 *  - 310,000 PBKDF2 iterations (OWASP 2023 recommendation for SHA-256).
 */

const PBKDF2_ITERATIONS = 310_000;
const PBKDF2_HASH = 'SHA-256';
const AES_KEY_LENGTH = 256;
const IV_BYTES = 12; // 96-bit IV for AES-GCM

/**
 * Generate a fresh 16-byte random salt. Call once at first-time setup and
 * persist the result via storage.js.
 * @returns {number[]} Array of bytes (JSON-serialisable).
 */
export function generateSalt() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)));
}

/**
 * Derive an AES-GCM CryptoKey from a master passphrase and a stored salt.
 * The returned key is non-extractable and lives only in memory.
 *
 * @param {string}   passphrase  The user's master passphrase.
 * @param {number[]} saltArray   Byte array previously returned by generateSalt().
 * @returns {Promise<CryptoKey>}
 */
export async function deriveKey(passphrase, saltArray) {
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    enc.encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: new Uint8Array(saltArray),
      iterations: PBKDF2_ITERATIONS,
      hash: PBKDF2_HASH,
    },
    keyMaterial,
    { name: 'AES-GCM', length: AES_KEY_LENGTH },
    false,          // non-extractable
    ['encrypt', 'decrypt']
  );
}

/**
 * Encrypt a plaintext string with AES-GCM-256.
 *
 * @param {string}    plaintext  The value to encrypt (e.g. an IAM password).
 * @param {CryptoKey} key        Key returned by deriveKey().
 * @returns {Promise<{ iv: number[], ciphertext: number[] }>}
 *          A JSON-serialisable object safe to persist in chrome.storage.local.
 */
export async function encrypt(plaintext, key) {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const enc = new TextEncoder();
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    enc.encode(plaintext)
  );
  return {
    iv: Array.from(iv),
    ciphertext: Array.from(new Uint8Array(ciphertext)),
  };
}

/**
 * Decrypt a value previously produced by encrypt().
 *
 * @param {{ iv: number[], ciphertext: number[] }} encrypted
 * @param {CryptoKey} key  Key returned by deriveKey().
 * @returns {Promise<string>}  The original plaintext.
 * @throws  If the key is wrong or the data is tampered, SubtleCrypto throws DOMException.
 */
export async function decrypt(encrypted, key) {
  const dec = new TextDecoder();
  const plainBuffer = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: new Uint8Array(encrypted.iv) },
    key,
    new Uint8Array(encrypted.ciphertext)
  );
  return dec.decode(plainBuffer);
}

/**
 * Verify that a passphrase is correct by attempting to decrypt a known
 * verification blob stored alongside the salt.
 *
 * Usage: on first setup, call createVerificationBlob() and store it.
 *        On subsequent unlocks, call verifyPassphrase() before using the key.
 */
const VERIFICATION_PLAINTEXT = 'aws-session-manager-v1';

export async function createVerificationBlob(key) {
  return encrypt(VERIFICATION_PLAINTEXT, key);
}

export async function verifyPassphrase(key, blob) {
  try {
    const result = await decrypt(blob, key);
    return result === VERIFICATION_PLAINTEXT;
  } catch {
    return false;
  }
}
