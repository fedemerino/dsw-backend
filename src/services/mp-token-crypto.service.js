import crypto from 'crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;

function loadKey() {
  const raw = process.env.MP_TOKEN_ENCRYPTION_KEY;
  if (!raw) {
    throw new Error(
      'MP_TOKEN_ENCRYPTION_KEY is not set. Add it to your .env (generate one with: ' +
        `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))")`
    );
  }
  const key = Buffer.from(raw, 'base64');
  if (key.length !== 32) {
    throw new Error(
      `MP_TOKEN_ENCRYPTION_KEY must decode to 32 bytes (got ${key.length}). ` +
        "Generate one with: node -e \"console.log(require('crypto').randomBytes(32).toString('base64'))\""
    );
  }
  return key;
}

const key = loadKey();

/**
 * Encrypts a plaintext string (e.g. a MercadoPago OAuth token) for storage.
 * @param {string} plaintext
 * @returns {string} `${iv}:${authTag}:${ciphertext}`, each base64-encoded
 */
export function encrypt(plaintext) {
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();
  return [
    iv.toString('base64'),
    authTag.toString('base64'),
    ciphertext.toString('base64'),
  ].join(':');
}

/**
 * Decrypts a string produced by `encrypt`.
 * @param {string} payload
 * @returns {string} the original plaintext
 */
export function decrypt(payload) {
  const [ivB64, authTagB64, ciphertextB64] = payload.split(':');
  const decipher = crypto.createDecipheriv(
    ALGORITHM,
    key,
    Buffer.from(ivB64, 'base64')
  );
  decipher.setAuthTag(Buffer.from(authTagB64, 'base64'));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(ciphertextB64, 'base64')),
    decipher.final(),
  ]);
  return plaintext.toString('utf8');
}
