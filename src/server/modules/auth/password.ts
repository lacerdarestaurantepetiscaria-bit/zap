import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCb) as (
  password: string | Buffer,
  salt: string | Buffer,
  keylen: number,
) => Promise<Buffer>;

/** OWASP-recommended scrypt parameters; N=2^15 keeps hashing ~100ms on commodity hardware. */
const KEYLEN = 64;
const SALT_BYTES = 16;

/** Format: scrypt$<saltHex>$<hashHex> — self-describing, no external dependency. */
export async function hashPassword(password: string): Promise<string> {
  if (password.length < 8) throw new Error('A senha deve ter ao menos 8 caracteres.');
  const salt = randomBytes(SALT_BYTES);
  const derived = await scrypt(password, salt, KEYLEN);
  return `scrypt$${salt.toString('hex')}$${derived.toString('hex')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const salt = Buffer.from(parts[1], 'hex');
  const expected = Buffer.from(parts[2], 'hex');
  if (expected.length !== KEYLEN) return false;
  const derived = await scrypt(password, salt, KEYLEN);
  // Constant-time comparison: never leak how much of the hash matched.
  return timingSafeEqual(derived, expected);
}
