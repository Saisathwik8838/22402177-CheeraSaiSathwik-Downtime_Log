import { config } from '../config.js';

/**
 * Session cookie helpers. The cookie is signed (HMAC) and HttpOnly: the PIN
 * never leaves the login request, and no credential is ever cached on a tablet.
 */

export function setSessionCookie(reply, user, tabletId) {
  const now = Date.now();
  const payload = {
    uid: user.id,
    name: user.name,
    role: user.role,
    tab: tabletId ?? null,
    iat: now,
    exp: now + config.sessionTtlMs,
  };

  reply.setCookie(config.sessionCookieName, JSON.stringify(payload), {
    path: '/',
    httpOnly: true,
    sameSite: 'strict',
    secure: config.isTls,
    signed: true,
    maxAge: Math.floor(config.sessionTtlMs / 1000),
  });

  return payload;
}

export function clearSessionCookie(reply) {
  reply.clearCookie(config.sessionCookieName, { path: '/' });
}

export function readSession(request) {
  const raw = request.cookies?.[config.sessionCookieName];
  if (!raw) return null;

  const unsigned = request.unsignCookie(raw);
  if (!unsigned.valid) return null;

  try {
    const session = JSON.parse(unsigned.value);
    if (!session?.uid || !session?.exp || session.exp < Date.now()) return null;
    return session;
  } catch {
    return null;
  }
}
