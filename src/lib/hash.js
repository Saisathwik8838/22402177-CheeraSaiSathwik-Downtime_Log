import { createHash, timingSafeEqual } from 'node:crypto';

/** Deterministic JSON so hashes never depend on object key order. */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

export function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Hash chain link: H(prev_hash || canonical payload).
 * Editing any stored event breaks every hash after it.
 */
export function chainHash(prevHash, payload) {
  return sha256(`${prevHash ?? 'GENESIS'}\n${canonicalJson(payload)}`);
}

export function safeEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}
