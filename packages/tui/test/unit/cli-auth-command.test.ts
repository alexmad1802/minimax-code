import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { LoginOptions } from '@mavis/oauth-core';
import { describe, expect, it, vi } from 'vitest';

import { runTuiLogin, runTuiLoginBatch, runTuiLogout } from '../../src/cli/auth-command.js';
import { createTuiProgram } from '../../src/cli/program.js';

it('passes shared flags before and after the accounts subcommand', async () => {
  const runAccounts = vi.fn(async () => undefined);
  const cli = createTuiProgram({
    version: '0.0.0', launchTui: vi.fn(), runExec: vi.fn(), runLogin: vi.fn(),
    runLogout: vi.fn(), runUpdate: vi.fn(), runAccounts,
  });
  await cli.parseAsync([
    'accounts', '--no-browser', 'add', '--count', '3', '--region', 'global',
    '--data-dir', '/test-profile', '--dry-run', '--json',
  ], { from: 'user' });
  expect(runAccounts).toHaveBeenCalledExactlyOnceWith({
    action: 'add', count: 3, region: 'en', dataDir: '/test-profile',
    browser: false, dryRun: true, json: true,
  });
});

describe('Minimax Code auth commands', () => {
  it.each([true, false])('returns after dispatching browser logout (%s)', async (openBrowser) => {
    const writeError = vi.fn();
    const logoutUrl =
      'https://agent.minimax.cn/auth/logout?logout_redirect_uri=https%3A%2F%2Fagent.minimax.cn';
    const logout = vi.fn(async () => ({
      state: 'signed-out' as const,
      message: 'Signed out of MiniMax.',
      logoutUrl,
    }));
    const openExternalTarget = vi.fn(() => {
      expect(logout).toHaveBeenCalledOnce();
      expect(writeError).toHaveBeenCalledWith(expect.stringContaining(logoutUrl));
      return new Promise<void>(() => {});
    });

    await expect(
      runTuiLogout({
        createApplication: () => ({ login: vi.fn(), logout }),
        writeError,
        openBrowser,
        openExternalTarget,
      }),
    ).resolves.toBe('Signed out of MiniMax.');

    expect(logout).toHaveBeenCalledOnce();
    expect(writeError).toHaveBeenCalledWith(`Finish signing out in your browser:\n${logoutUrl}\n`);
    if (openBrowser) expect(openExternalTarget).toHaveBeenCalledWith(logoutUrl);
    else expect(openExternalTarget).not.toHaveBeenCalled();
  });

  it.each(['reject', 'throw'] as const)(
    'keeps logout successful when browser startup fails by %s',
    async (failure) => {
      const writeError = vi.fn();
      const logoutUrl =
        'https://agent.minimax.cn/auth/logout?logout_redirect_uri=https%3A%2F%2Fagent.minimax.cn';
      const logout = vi.fn(async () => ({
        state: 'signed-out' as const,
        message: 'Signed out of MiniMax.',
        logoutUrl,
      }));

      await expect(
        runTuiLogout({
          createApplication: () => ({ login: vi.fn(), logout }),
          writeError,
          openExternalTarget: () => {
            const error = new Error('no desktop session');
            if (failure === 'throw') throw error;
            return Promise.reject(error);
          },
        }),
      ).resolves.toBe('Signed out of MiniMax.');

      expect(writeError).toHaveBeenCalledWith(expect.stringContaining(logoutUrl));
      expect(writeError).toHaveBeenLastCalledWith(
        "Couldn't open the default browser. Open the sign-out URL above manually.\n",
      );
    },
  );

  it('creates the logout application for the explicitly selected region', async () => {
    const logout = vi.fn(async () => ({
      state: 'signed-out' as const,
      message: 'Signed out of MiniMax Global.',
    }));
    const createApplication = vi.fn(() => ({ login: vi.fn(), logout }));

    await runTuiLogout({ region: 'en', createApplication });

    expect(createApplication).toHaveBeenCalledWith('en');
    expect(logout).toHaveBeenCalledOnce();
  });

  it('prints Device Flow instructions without exposing the internal device_code', async () => {
    const stderr: string[] = [];
    const openedTargets: string[] = [];
    const login = vi.fn(async (onProgress) => {
      onProgress?.({
        state: 'device-authorization',
        userCode: 'ABCD-EFGH',
        verificationUri: 'https://account.example.test/device',
        verificationUriComplete:
          'https://account.example.test/device?user_code=ABCD-EFGH',
        expiresInSec: 300,
      });
      return { state: 'authenticated' as const, message: 'Signed in with MiniMax.' };
    });

    await runTuiLogin({
      region: 'en',
      createApplication: () => ({ login, logout: vi.fn() }),
      writeError: (value) => stderr.push(value),
      openExternalTarget: async (target) => {
        openedTargets.push(target);
      },
    });

    expect(stderr.join('')).toBe(
      'Open: https://account.example.test/device?user_code=ABCD-EFGH&client_surface=tui&download_source=mcode-internal\nCode: ABCD-EFGH\nWaiting for authorization…\n',
    );
    expect(openedTargets).toEqual([
      'https://account.example.test/device?user_code=ABCD-EFGH&client_surface=tui&download_source=mcode-internal',
    ]);
    expect(stderr.join('')).not.toContain('device-secret');
  });

  it('keeps mcode login usable without a desktop browser when explicitly disabled', async () => {
    const stderr: string[] = [];
    const openedTargets: string[] = [];
    const login = vi.fn(async (onProgress) => {
      onProgress?.({
        state: 'device-authorization',
        userCode: 'ABCD-EFGH',
        verificationUri: 'https://account.example.test/device',
        expiresInSec: 300,
      });
      return { state: 'authenticated' as const, message: 'Signed in with MiniMax.' };
    });

    await runTuiLogin({
      openBrowser: false,
      createApplication: () => ({ login, logout: vi.fn() }),
      writeError: (value) => stderr.push(value),
      openExternalTarget: async (target) => {
        openedTargets.push(target);
      },
    });

    expect(openedTargets).toEqual([]);
    expect(stderr.join('')).toContain(
      'Open: https://account.example.test/device?client_surface=tui&download_source=mcode-internal',
    );
  });

  it('continues Device Flow when opening the default browser fails', async () => {
    const stderr: string[] = [];
    const login = vi.fn(async (onProgress) => {
      onProgress?.({
        state: 'device-authorization',
        userCode: 'ABCD-EFGH',
        verificationUri: 'https://account.example.test/device',
        expiresInSec: 300,
      });
      return { state: 'authenticated' as const, message: 'Signed in with MiniMax.' };
    });

    await expect(
      runTuiLogin({
        createApplication: () => ({ login, logout: vi.fn() }),
        writeError: (value) => stderr.push(value),
        openExternalTarget: async () => {
          throw new Error('no desktop session');
        },
      }),
    ).resolves.toBe('Signed in with MiniMax.');
    await vi.waitFor(() =>
      expect(stderr.join('')).toContain(
        "Couldn't open the default browser. Open the authorization URL above manually.",
      ),
    );
  });
});

describe('MiniMax OAuth batch sign-in', () => {
  async function withAccountsFile(
    contents: string,
    run: (path: string, dataDir: string) => Promise<void>,
  ): Promise<void> {
    const dataDir = await mkdtemp(join(tmpdir(), 'mcode-auth-batch-'));
    const path = join(dataDir, 'accounts.txt');
    try {
      await writeFile(path, contents);
      await run(path, dataDir);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  }

  it('resumes a large batch and prompts only for unfinished authorizations', async () => {
    const names = Array.from({ length: 500 }, (_, index) => `backup-${index + 1}`);
    const authorized = new Set<string>();
    const prompted: string[] = [];
    let interrupted = false;
    const writeError = vi.fn();
    await withAccountsFile(names.join('\r\n'), async (path, dataDir) => {
      const options = {
        region: 'en' as const,
        openBrowser: false,
        writeError,
        prepareDataDir: async () => dataDir,
        createBackupSession: (_profile: unknown, name: string) => ({
          login: async (loginOptions?: LoginOptions) => {
            if (!authorized.has(name)) {
              if (name === 'backup-251' && !interrupted) {
                interrupted = true;
                throw new Error('test network error');
              }
              prompted.push(name);
              authorized.add(name);
              loginOptions?.onDeviceAuthorization?.({
                userCode: 'TEST-CODE',
                verificationUri: 'https://account.example.test/device',
                expiresInSec: 300,
              });
            }
            return { status: 'authenticated' as const, generation: 1 };
          },
          cancelLogin: async () => undefined,
        }),
      };
      await expect(runTuiLoginBatch(path, options)).rejects.toThrow('Sign-in paused at "backup-251"');
      expect(authorized.size).toBe(250);
      await expect(runTuiLoginBatch(path, options)).resolves.toBe(
        'MiniMax OAuth backups ready: 500 (250 newly authorized).',
      );
      expect(prompted).toEqual(names);
      expect(writeError).toHaveBeenCalledWith('[500/500] backup-500\n');
    });
  });

  it.each([
    ['backup-01\n../bad', 'Invalid backup account name on line 2.'],
    ['backup-01\nbackup-01', 'Duplicate backup account name on line 2.'],
    ['\n  \n', 'The accounts file contains no backup account names.'],
  ])('validates the full file before opening any authorizations', async (contents, error) => {
    await withAccountsFile(contents, async (path, dataDir) => {
      const createBackupSession = vi.fn();
      await expect(
        runTuiLoginBatch(path, { createBackupSession, prepareDataDir: async () => dataDir }),
      ).rejects.toThrow(error);
      expect(createBackupSession).not.toHaveBeenCalled();
    });
  });
});
