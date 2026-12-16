import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

/**
 * PIN hashing with scrypt from node:crypto - no native build step on the plant
 * box, which matters more than Argon2id for a 4-digit shop-floor PIN.
 * PINs are only ever stored server-side (ASSUMPTIONS.md).
 */

const KEY_LENGTH = 32;
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 };

export function hashPin(pin) {
  const salt = randomBytes(16);
  const derived = scryptSync(pin, salt, KEY_LENGTH, SCRYPT_PARAMS);
  return `scrypt$${SCRYPT_PARAMS.N}$${SCRYPT_PARAMS.r}$${SCRYPT_PARAMS.p}$${salt.toString('base64')}$${derived.toString('base64')}`;
}

export function verifyPin(pin, stored) {
  try {
    const [scheme, n, r, p, saltB64, hashB64] = String(stored).split('$');
    if (scheme !== 'scrypt') return false;
    const salt = Buffer.from(saltB64, 'base64');
    const expected = Buffer.from(hashB64, 'base64');
    const derived = scryptSync(pin, salt, expected.length, {
      N: Number(n),
      r: Number(r),
      p: Number(p),
    });
    return derived.length === expected.length && timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export function isWellFormedPin(pin) {
  return typeof pin === 'string' && /^\d{4}$/.test(pin);
}
