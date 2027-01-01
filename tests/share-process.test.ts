// The public process as it is deployed: really started, under the same permission flags as in deploy/socrates.yaml.
// The image build runs this, so an image in which it cannot start confined is never made.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const ROOT = resolve(import.meta.dirname, '..');

async function freePort(): Promise<number> {
  const s = createServer().listen(0, '127.0.0.1');
  await once(s, 'listening');
  const { port } = s.address() as { port: number };
  s.close();
  await once(s, 'close');
  return port;
}

async function run(opts: { confined?: boolean; env?: Record<string, string> } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'socrates-share-proc-')));
  const port = await freePort();
  const flags = opts.confined === false ? [] : ['--permission', `--allow-fs-read=${ROOT}`, `--allow-fs-read=${dir}`, `--allow-fs-write=${dir}`];
  const child = spawn(process.execPath, ['--no-warnings', ...flags, join(ROOT, 'src', 'server', 'share-main.ts')], {
    cwd: ROOT,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, SOCRATES_SHARE_ORIGIN: 'https://tests.example.com', SOCRATES_SHARE_PORT: String(port), SOCRATES_SHARE_DIR: dir, SOCRATES_TRUSTED_PROXY: '127.0.0.1', ...opts.env } as NodeJS.ProcessEnv,
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const exited = once(child, 'close');
  let gone = false;
  exited.then(() => { gone = true; });
  while (!gone && !out.includes('listening on')) await new Promise((r) => setTimeout(r, 50));
  return { child, port, exited, up: !gone, out: () => out };
}

test('the public process starts confined and answers only for the public address', { timeout: 30_000 }, async () => {
  const p = await run();
  try {
    assert.ok(p.up, p.out());
    const at = (path: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${p.port}${path}`, init);
    assert.equal((await at('/health/ready')).status, 200);
    assert.equal((await at(`/t/${'a'.repeat(24)}`)).status, 403, 'not under another host name');
  } finally { p.child.kill(); }
  await p.exited;
});

test('the public process refuses to start unconfined, or with the owner\'s settings', { timeout: 30_000 }, async () => {
  const [loose, secrets] = await Promise.all([run({ confined: false }), run({ env: { SOCRATES_CREDENTIAL_FILE: '/run/x' } })]);
  for (const p of [loose, secrets]) { p.child.kill(); await p.exited; }
  assert.equal(loose.up, false);
  assert.match(loose.out(), /--permission/);
  assert.equal(secrets.up, false);
  assert.match(secrets.out(), /SOCRATES_CREDENTIAL_FILE/);
});

test('the deployment gives the public pod the same flags, and nothing of the owner\'s', () => {
  let yaml: string;
  try { yaml = readFileSync(join(ROOT, 'deploy', 'socrates.yaml'), 'utf8'); } catch { return; } // not part of the image build
  const pod = yaml.split(/^---\s*$/m).find((d) => /kind: Deployment/.test(d) && /name: socrates-share\b/.test(d))!;
  assert.match(pod, /--permission/);
  assert.match(pod, /--allow-fs-write=\/share"/);
  assert.match(pod, /readOnlyRootFilesystem: true/);
  assert.ok(!/allow-(child|worker|addons|wasi)|secretName|configMap|socrates-data|--allow-fs-(read|write)=(\*|\/")/.test(pod));
});
