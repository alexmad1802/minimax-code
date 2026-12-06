import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createAuthNamespace, OAuthAccountCooldownStore, type OAuthClient } from '@mavis/oauth-core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createMcodeSharedAuthSession,
  createMcodeOAuthUsageStore,
  listMcodeOAuthAccountNames,
  listMcodeOAuthBackups,
  readMcodeOAuthPool,
  type AuthProfile,
} from '../../src/runtime/auth-session.js';
import {
  planAccountProvisioning,
  provisionAccounts,
} from '../../src/runtime/account-provisioning.js';
import { signInBackup } from '../../src/cli/auth-command.js';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('createMcodeSharedAuthSession', () => {
  it('persists and reuses a plaintext credential without a passphrase provider', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'mcode-tui-auth-session-'));
    roots.push(dataDir);
    const namespace = createAuthNamespace({ dataDir, buildEnv: 'test', region: 'en' });
    const unused = vi.fn(async () => {
      throw new Error('OAuth network should not be used for a valid stored credential');
    });
    const oauthClient: OAuthClient = {
      startDeviceAuthorization: vi.fn(async () => ({
        deviceCode: 'device-secret',
        codeVerifier: 'pkce-secret',
        userCode: 'ABCD-EFGH',
        verificationUri: 'https://account.example.test/device',
        expiresInSec: 300,
        intervalSec: 1,
      })),
      pollDeviceToken: vi.fn(async () => ({
        accessToken: 'shared-access-token',
        refreshToken: 'shared-refresh-token',
        tokenType: 'Bearer',
        scopes: ['agent.default'],
        audience: 'agent-backend',
        expiresInSec: 3_600,
      })),
      refreshToken: unused,
      revokeToken: unused,
    };
    const session = createMcodeSharedAuthSession({
      dataDir,
      region: 'en',
      buildEnv: 'test',
      oauthClient,
    });

    await expect(session.login()).resolves.toMatchObject({
      status: 'authenticated',
      generation: 1,
    });
    const raw = await readFile(namespace.credentialPath, 'utf8');
    expect(raw).toContain('shared-access-token');
    expect(raw).toContain('shared-refresh-token');

    const restored = createMcodeSharedAuthSession({
      dataDir,
      region: 'en',
      buildEnv: 'test',
      oauthClient: {
        startDeviceAuthorization: unused,
        pollDeviceToken: unused,
        refreshToken: unused,
        revokeToken: unused,
      },
    });
    await expect(
      restored.getAccessToken({ requiredScopes: ['agent.default'], minValidityMs: 30_000 }),
    ).resolves.toMatchObject({ accessToken: 'shared-access-token', generation: 1 });
    expect(unused).not.toHaveBeenCalled();
  });
});

it('keeps named OAuth grants separate from the primary login and other regions', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'mcode-tui-auth-accounts-'));
  roots.push(dataDir);
  const scope = { dataDir, region: 'en', buildEnv: 'test' } as const;
  const revoked = vi.fn(async (_token: string) => undefined);
  const unused = vi.fn(async () => { throw new Error('Refresh should not be needed'); });
  const session = (account?: string) =>
    createMcodeSharedAuthSession({
      ...scope,
      ...(account === undefined ? {} : { account }),
      oauthClient: {
        startDeviceAuthorization: async () => ({
          deviceCode: 'test-device',
          codeVerifier: 'test-verifier',
          userCode: 'ABCD-EFGH',
          verificationUri: 'https://account.example.test/device',
          expiresInSec: 300,
          intervalSec: 1,
        }),
        pollDeviceToken: async () => ({
          accessToken: `test-access-${account ?? 'main'}`,
          refreshToken: `test-refresh-${account ?? 'main'}`,
          tokenType: 'Bearer',
          scopes: ['agent.default'],
          audience: 'agent-backend',
          expiresInSec: 3600,
        }),
        refreshToken: unused,
        revokeToken: revoked,
      },
    });
  const primary = session();
  const work = session('work');
  const studio = session('studio');
  await Promise.all([primary.login(), work.login(), studio.login()]);

  const backups = await listMcodeOAuthBackups(scope);
  expect(backups.map(({ id }) => id)).toEqual(['studio', 'work']);
  await expect(backups[0]?.getAccessToken()).resolves.toBe('test-access-studio');
  await expect(backups[1]?.getAccessToken()).resolves.toBe('test-access-work');
  await expect(listMcodeOAuthAccountNames({ ...scope, region: 'cn' })).resolves.toEqual([]);
  expect(() => session('../work')).toThrow('account name');

  await work.logout({ revoke: true });
  expect(revoked).toHaveBeenCalledExactlyOnceWith('test-refresh-work');
  await expect(backups[1]?.getAccessToken()).resolves.toBeUndefined();
  await expect(readMcodeOAuthPool(scope)).resolves.toMatchObject({
    accounts: [{ label: 'primary', status: 'signed-in' }, { label: 'studio', status: 'signed-in' }],
  });
  await expect(backups[0]?.getAccessToken()).resolves.toBe('test-access-studio');
  await expect(
    primary.getAccessToken({ requiredScopes: ['agent.default'], minValidityMs: 30_000 }),
  ).resolves.toMatchObject({ accessToken: 'test-access-main' });
  expect(unused).not.toHaveBeenCalled();
});

it('reserves stable automatic labels and resumes device sign-in without duplicating accounts', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'mcode-tui-provision-'));
  roots.push(dataDir);
  const scope = { dataDir, region: 'en', buildEnv: 'test' } as const;
  const input = { provider: 'manual', count: 2 };
  const dryRun = await planAccountProvisioning(scope, input, true);
  expect(dryRun.labels).toEqual(['auto-001', 'auto-002']);
  await expect(readFile(join(createAuthNamespace(scope).namespaceHome, 'account-provisioning.json')))
    .rejects.toMatchObject({ code: 'ENOENT' });
  const [first, second] = await Promise.all([
    planAccountProvisioning(scope, input, false),
    planAccountProvisioning(scope, input, false),
  ]);
  expect(second.labels).toEqual(first.labels);
  const start = vi.fn(async () => ({
    deviceCode: 'test-device',
    codeVerifier: 'test-verifier',
    userCode: 'ABCD-EFGH',
    verificationUri: 'https://account.example.test/device',
    expiresInSec: 300,
    intervalSec: 1,
  }));
  const options = {
    openBrowser: false,
    writeError: vi.fn(),
    createBackupSession: (profile: AuthProfile, label: string) => createMcodeSharedAuthSession({
      ...profile,
      account: label,
      oauthClient: {
        startDeviceAuthorization: start,
        pollDeviceToken: async () => ({
          accessToken: `test-access-${label}`, refreshToken: `test-refresh-${label}`,
          tokenType: 'Bearer', scopes: ['agent.default'], audience: 'agent-backend', expiresInSec: 3600,
        }),
        refreshToken: async () => { throw new Error('Refresh should not be needed'); },
        revokeToken: async () => undefined,
      },
    }),
  };
  // Complete one account before restarting the batch.
  await signInBackup(scope, first.labels[0]!, options);
  const controller = new AbortController();
  const run = (plan: typeof first) => provisionAccounts(scope, plan, {
    signal: controller.signal,
    onStatus: vi.fn(),
    signIn: (label, authorize) => signInBackup(scope, label, options, controller.signal, authorize),
  });
  await expect(run(second)).resolves.toEqual([
    { label: 'auto-001', status: 'already-signed-in' },
    { label: 'auto-002', status: 'added' },
  ]);
  await expect(run(await planAccountProvisioning(scope, input, false))).resolves.toEqual([
    { label: 'auto-001', status: 'already-signed-in' },
    { label: 'auto-002', status: 'already-signed-in' },
  ]);
  expect(start).toHaveBeenCalledTimes(2);
  await expect(listMcodeOAuthAccountNames(scope)).resolves.toEqual(['auto-001', 'auto-002']);
  expect((await planAccountProvisioning(scope, { ...input, count: 3 }, false)).labels)
    .toEqual(['auto-001', 'auto-002', 'auto-003']);

  await createMcodeOAuthUsageStore(scope).record('backup:auto-002', {
    inputTokens: 2, outputTokens: 3, totalTokens: 5,
  });
  const cooldown = new OAuthAccountCooldownStore(createAuthNamespace(scope));
  const reset = Date.now() + 60_000;
  await cooldown.record(new Map([['backup:auto-002', reset]]));
  const { accounts, totals } = await readMcodeOAuthPool(scope);
  expect(accounts[1]).toMatchObject({
    label: 'auto-002', status: 'exhausted', requests: 1, totalTokens: 5, share: 1, cooldownUntilMs: reset,
  });
  expect(totals).toMatchObject({ accountCount: 2, totalTokens: 5, nextResetAtMs: reset });
});

it('loads a configured provider and stores its ready grant only in the credential store', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'mcode-tui-provision-provider-'));
  roots.push(dataDir);
  const scope = { dataDir, region: 'en', buildEnv: 'test' } as const;
  await writeFile(join(dataDir, 'config.yaml'), 'minimaxOAuthPool:\n  provisioningProviders:\n    fixture: ./fixture.mjs\n');
  const input = { provider: 'fixture', count: 1 };
  // No module is loaded during a dry run.
  await expect(planAccountProvisioning(scope, input, true)).resolves.toMatchObject({ labels: ['auto-001'] });
  await writeFile(join(dataDir, 'fixture.mjs'), `
    export default { async provision() {
      return { kind: 'credential', grant: {
        accessToken: 'provided-access-token', refreshToken: 'provided-refresh-token',
        tokenType: 'Bearer', scopes: ['agent.default'], audience: 'agent-backend', expiresInSec: 3600,
      }};
    }};
  `);
  const plan = await planAccountProvisioning(scope, input, false);
  const { signal } = new AbortController();
  const writeError = vi.fn();
  await expect(provisionAccounts(scope, plan, {
    signal, onStatus: vi.fn(),
    signIn: (label, authorize) => signInBackup(scope, label, { writeError }, signal, authorize),
  })).resolves.toEqual([{ label: 'auto-001', status: 'added' }]);
  expect(writeError).not.toHaveBeenCalled();
  const namespace = createAuthNamespace(scope);
  const accountHome = join(namespace.namespaceHome, 'accounts', 'account-auto-001');
  const [state, credential, reservations] = await Promise.all([
    readFile(join(accountHome, 'auth-state.json'), 'utf8'),
    readFile(join(accountHome, 'auth.json'), 'utf8'),
    readFile(join(namespace.namespaceHome, 'account-provisioning.json'), 'utf8'),
  ]);
  expect(credential).toContain('provided-access-token');
  expect(state).not.toContain('provided-access-token');
  expect(reservations).not.toContain('provided-access-token');
  await expect(planAccountProvisioning(scope, { provider: 'missing', count: 1 }, false))
    .rejects.toThrow('minimaxOAuthPool.provisioningProviders');
});

it('stops scheduling on interruption and leaves the same labels available for resumption', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'mcode-tui-provision-abort-'));
  roots.push(dataDir);
  const scope = { dataDir, region: 'en', buildEnv: 'test' } as const;
  const input = { provider: 'manual', count: 5 };
  const plan = await planAccountProvisioning(scope, input, false);
  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  let active = 0;
  const signIn = vi.fn(async (label: string) => {
    active += 1;
    if (active === 4) started.resolve();
    await new Promise<void>((resolve) => controller.signal.addEventListener('abort', () => resolve(), { once: true }));
    if (label === 'auto-001') return true;
    throw controller.signal.reason;
  });
  const running = provisionAccounts(scope, plan, { signal: controller.signal, signIn, onStatus: vi.fn() });
  await started.promise;
  controller.abort();
  expect((await running).map(({ status }) => status)).toEqual([
    'added', 'pending', 'pending', 'pending', 'pending',
  ]);
  expect(signIn).toHaveBeenCalledTimes(4);
  expect((await planAccountProvisioning(scope, input, false)).labels).toEqual(plan.labels);
});

it('merges quota reset times across writers and keeps regions independent', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'mcode-quota-cooldowns-'));
  roots.push(dataDir);
  const scope = { dataDir, region: 'en', buildEnv: 'test' } as const;
  const namespace = createAuthNamespace(scope);
  const until = Date.now() + 60_000;
  const a = new OAuthAccountCooldownStore(namespace);
  const b = new OAuthAccountCooldownStore(namespace);
  await Promise.all([
    a.record(new Map([['backup:one', until], ['backup:two', until]])),
    b.record(new Map([['backup:one', until + 10_000], ['backup:three', until]])),
  ]);
  const restored = new OAuthAccountCooldownStore(namespace);
  expect(await restored.read()).toEqual(new Map([
    ['backup:one', until + 10_000],
    ['backup:two', until],
    ['backup:three', until],
  ]));
  const otherRegion = new OAuthAccountCooldownStore(createAuthNamespace({ ...scope, region: 'cn' }));
  expect(await otherRegion.read()).toEqual(new Map());
  await a.clear('backup:one');
  expect((await restored.read()).has('backup:one')).toBe(false);
});
