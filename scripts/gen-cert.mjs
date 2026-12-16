import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Generate a self-signed certificate for LAN HTTPS on :8080.
 * Requires openssl on PATH (Git for Windows ships it).
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const certsDir = path.join(root, 'certs');
mkdirSync(certsDir, { recursive: true });

const lanIps = Object.values(os.networkInterfaces())
  .flat()
  .filter((i) => i && i.family === 'IPv4' && !i.internal)
  .map((i) => i.address);

const san = ['DNS:localhost', 'IP:127.0.0.1', ...lanIps.map((ip) => `IP:${ip}`)].join(',');

const args = [
  'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256',
  '-keyout', path.join(certsDir, 'server.key'),
  '-out', path.join(certsDir, 'server.crt'),
  '-days', '825',
  '-subj', '/CN=unit2-downtime-log',
  '-addext', `subjectAltName=${san}`,
];

try {
  execFileSync('openssl', args, { stdio: 'inherit' });
} catch {
  console.error('\nopenssl was not found or failed. Options:');
  console.error('  1. Install openssl / run this from Git Bash.');
  console.error('  2. Keep using http://localhost:8080 - localhost is a secure context, so the PWA still installs.');
  process.exit(1);
}

console.log(`\nCertificate written to ${certsDir}`);
console.log(`SAN: ${san}`);
console.log('Restart the server to serve HTTPS on :8080.');
