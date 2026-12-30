import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'crypto';
import { env } from '../config/env.js';
import { logger } from './logger.js';

/** How tokens are kept in the database, so that a copy of it opens neither GitHub nor a session. */
const SEALED = 'enc:v1:';
const IV_BYTES = 12;
const TAG_BYTES = 16;

export const isSealed = (stored) => stored.startsWith(SEALED);

function key() {
  if (!env.JWT_SECRET) throw new Error('JWT_SECRET is not set, so a token cannot be encrypted.');
  return Buffer.from(hkdfSync('sha256', env.JWT_SECRET, '', 'devmind github token', 32));
}

export function sealToken(text) {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  const sealed = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return SEALED + Buffer.concat([iv, cipher.getAuthTag(), sealed]).toString('base64url');
}

/** The token, or null when there is none or it cannot be opened. A text without the mark was stored as it is. */
export function openToken(stored) {
  if (!stored) return null;
  if (!isSealed(stored)) return stored;
  try {
    const bytes = Buffer.from(stored.slice(SEALED.length), 'base64url');
    // The length is fixed, so that a shortened tag is not accepted.
    const decipher = createDecipheriv('aes-256-gcm', key(), bytes.subarray(0, IV_BYTES), { authTagLength: TAG_BYTES });
    decipher.setAuthTag(bytes.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
    return Buffer.concat([decipher.update(bytes.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString('utf8');
  } catch {
    logger.warn('[Secrets] A stored GitHub token cannot be opened. Signing in with GitHub again replaces it.');
    return null;
  }
}

/** For refresh tokens: they are only compared, never read back. */
export const hashToken = (text) => createHash('sha256').update(text).digest('hex');
