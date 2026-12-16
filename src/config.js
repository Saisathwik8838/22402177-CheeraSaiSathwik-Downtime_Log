import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const dataDir = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(rootDir, 'data');

const certsDir = path.join(rootDir, 'certs');
const keyPath = process.env.TLS_KEY ?? path.join(certsDir, 'server.key');
const certPath = process.env.TLS_CERT ?? path.join(certsDir, 'server.crt');

function loadOrCreateSessionSecret() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;

  mkdirSync(dataDir, { recursive: true });
  const secretPath = path.join(dataDir, 'session.secret');
  if (existsSync(secretPath)) return readFileSync(secretPath, 'utf8').trim();

  const secret = randomBytes(48).toString('base64url');
  writeFileSync(secretPath, secret, { encoding: 'utf8', mode: 0o600 });
  return secret;
}

const hasTls = existsSync(keyPath) && existsSync(certPath);
const forceHttp = process.env.ALLOW_HTTP === '1';

export const config = {
  rootDir,
  dataDir,
  dbPath: process.env.DB_PATH ? path.resolve(process.env.DB_PATH) : path.join(dataDir, 'downtime.db'),
  publicDir: path.join(rootDir, 'public'),
  port: Number.parseInt(process.env.PORT ?? '8080', 10),
  host: process.env.HOST ?? '0.0.0.0',
  sessionSecret: loadOrCreateSessionSecret(),
  sessionCookieName: 'dl_session',
  sessionTtlMs: 8 * 60 * 60 * 1000,
  tls:
    hasTls && !forceHttp
      ? { key: readFileSync(keyPath), cert: readFileSync(certPath) }
      : null,
  tlsPaths: { keyPath, certPath },
  isTls: hasTls && !forceHttp,
  // Thresholds live next to the design decisions they encode (DESIGN.md D1/D4, ASSUMPTIONS.md).
  blipThresholdSeconds: 60,
  mergeGapSeconds: 5 * 60,
  maxStopHours: 18,
  clockSkewWarnMs: 120_000,
};
