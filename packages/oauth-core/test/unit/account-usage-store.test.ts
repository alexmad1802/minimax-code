import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { afterEach, expect, it } from 'vitest';

import {
  DEFAULT_OAUTH_USAGE_WINDOW_MS,
  OAUTH_USAGE_RETENTION_MS,
  OAuthAccountUsageStore,
} from '../../src/index.js';

const run = promisify(execFile);
const roots: string[] = [];

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'mcode-oauth-usage-'));
  roots.push(root);
  const namespace = { authHome: join(root, 'auth'), namespaceHome: join(root, 'auth', 'profile') };
  return { root, namespace, store: new OAuthAccountUsageStore(namespace) };
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

it('retains concurrent writes from two processes and exposes only complete snapshots', async () => {
  const { root, namespace, store } = await fixture();
  const entry = join(root, 'usage-writer.cjs');
  await build({
    entryPoints: [fileURLToPath(new URL('../../src/state-store.ts', import.meta.url))],
    outfile: entry,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    footer: { js: `
      const store = new module.exports.OAuthAccountUsageStore(JSON.parse(process.argv[2]));
      (async () => {
        for (let i = 0; i < 30; i++) {
          await store.record('backup:shared', { inputTokens: 2, outputTokens: 3, totalTokens: 5 });
        }
      })().catch((error) => { console.error(error); process.exitCode = 1; });
    ` },
  });
  await store.record('backup:shared');
  let writing = true;
  const workers = Promise.all([
    run(process.execPath, [entry, JSON.stringify(namespace)]),
    run(process.execPath, [entry, JSON.stringify(namespace)]),
  ]).finally(() => { writing = false; });
  const reader = async () => {
    let previous = 1;
    while (writing) {
      const usage = (await store.read()).get('backup:shared')!;
      expect(usage.requests).toBeGreaterThanOrEqual(previous);
      expect(usage.totalTokens).toBe((usage.requests - 1) * 5);
      previous = usage.requests;
      await delay(2);
    }
  };
  await Promise.all([workers, reader()]);
  const restored = new OAuthAccountUsageStore(namespace);
  expect((await restored.read()).get('backup:shared')).toMatchObject({
    requests: 61, inputTokens: 120, outputTokens: 180, totalTokens: 300,
  });
  expect(await readdir(namespace.namespaceHome)).toEqual(['account-usage.json', 'account-usage.lock']);
  if (process.platform !== 'win32') {
    expect((await stat(join(namespace.namespaceHome, 'account-usage.json'))).mode & 0o777).toBe(0o600);
  }
}, 15_000);

it('expires individual requests from the rolling window and retains the last-use time', async () => {
  const { store } = await fixture();
  const now = Date.now();
  const id = 'backup:one';
  const tokens = { inputTokens: 3, outputTokens: 7, totalTokens: 10 };
  await store.record(id, tokens, now - DEFAULT_OAUTH_USAGE_WINDOW_MS);
  await store.record(id, tokens, now - 1);
  await store.record(id, undefined, now);
  expect((await store.read(undefined, now)).get(id)).toEqual({
    ...tokens, requests: 2, lastUsedAtMs: now, windowStartedAtMs: now - DEFAULT_OAUTH_USAGE_WINDOW_MS,
  });
  expect((await store.read(OAUTH_USAGE_RETENTION_MS, now)).get(id)?.totalTokens).toBe(20);
  expect((await store.read(undefined, now + DEFAULT_OAUTH_USAGE_WINDOW_MS)).get(id)).toMatchObject({
    requests: 0, totalTokens: 0, lastUsedAtMs: now,
  });
  await store.clear(id);
  expect((await store.read()).has(id)).toBe(false);
});
