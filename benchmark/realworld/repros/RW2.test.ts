// Repro for RW2: HTTPS key and certificate given as environment-variable strings (newlines escaped).
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'vitest';
import { parseHTTPSConfig } from './app';
import { capture, describeError } from './bench-repro-capture';

it('repro', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tls-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem'), '-days', '1', '-subj', '/CN=localhost'], { stdio: 'ignore' });
  const asEnv = (f: string) => readFileSync(join(dir, f), 'utf8').trim().replace(/\n/g, '\\n');
  try {
    const server = https.createServer({ key: parseHTTPSConfig(asEnv('k.pem')), cert: parseHTTPSConfig(asEnv('c.pem')) });
    server.listen(0, '127.0.0.1');
    server.close();
    capture(['(no error: server started)']);
  } catch (e) {
    capture(describeError(e));
  }
});
