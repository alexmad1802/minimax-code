import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { createTuiProgram } from '../../src/cli/program.js';
import { runTuiRegister } from '../../src/cli/register-command.js';

const GRANT = {
  accessToken: 'access-token',
  refreshToken: 'refresh-token',
  tokenType: 'Bearer' as const,
  scopes: ['agent.default'],
  audience: 'agent-backend' as const,
  expiresInSec: 3600,
};

describe('Minimax Code register command wiring', () => {
  it('passes the mailbox file and the options to the runner', async () => {
    const runRegister = vi.fn(async () => undefined);
    const program = createTuiProgram({
      version: '0.8.0',
      launchTui: vi.fn(async () => undefined),
      runExec: vi.fn(async () => undefined),
      runLogin: vi.fn(async () => undefined),
      runLogout: vi.fn(async () => undefined),
      runUpdate: vi.fn(async () => undefined),
      runRegister,
    });

    await program.parseAsync([
      'node',
      'mcode',
      'register',
      '--mailboxes',
      'mailboxes.json',
      '--region',
      'global',
      '--limit',
      '2',
      '--password',
      'secret',
    ]);

    expect(runRegister).toHaveBeenCalledWith({
      mailboxesFile: 'mailboxes.json',
      region: 'en',
      limit: 2,
      password: 'secret',
    });
  });

  it('requires the mailbox file', async () => {
    const runRegister = vi.fn(async () => undefined);
    const program = createTuiProgram({
      version: '0.8.0',
      launchTui: vi.fn(async () => undefined),
      runExec: vi.fn(async () => undefined),
      runLogin: vi.fn(async () => undefined),
      runLogout: vi.fn(async () => undefined),
      runUpdate: vi.fn(async () => undefined),
      runRegister,
    });

    await expect(
      program.parseAsync(['node', 'mcode', 'register'], { from: 'user' }),
    ).rejects.toThrow();
    expect(runRegister).not.toHaveBeenCalled();
  });
});

describe('Minimax Code register command', () => {
  it('registers every mailbox and adds it to the OAuth pool', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'mcode-register-'));
    try {
      const mailboxesFile = join(dataDir, 'mailboxes.json');
      await writeFile(
        mailboxesFile,
        JSON.stringify([
          { email: 'first@example.com', password: 'secret' },
          { email: 'second@example.com', password: 'secret' },
        ]),
      );
      const register = vi.fn(async (request: { mailbox: { email: string } }) => ({
        email: request.mailbox.email,
        label: request.mailbox.email.split('@')[0] ?? 'account',
        grant: GRANT,
        passwordSet: false,
      }));
      const login = vi.fn(async () => ({
        status: 'authenticated' as const,
        generation: 1,
      }));
      const createBackupSession = vi.fn(() => ({ login }));

      const message = await runTuiRegister({
        mailboxesFile,
        region: 'en',
        prepareDataDir: async () => dataDir,
        register,
        createBackupSession,
        writeError: () => undefined,
      });

      expect(message).toContain('Registered 2 of 2');
      expect(register).toHaveBeenCalledTimes(2);
      expect(createBackupSession).toHaveBeenCalledTimes(2);
      expect(createBackupSession.mock.calls[0]?.[1]).toBe('first');
      expect(createBackupSession.mock.calls[1]?.[1]).toBe('second');
      expect(login).toHaveBeenCalledWith({ token: GRANT });
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it('keeps every backup name free', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'mcode-register-'));
    try {
      const mailboxesFile = join(dataDir, 'mailboxes.json');
      await writeFile(
        mailboxesFile,
        JSON.stringify([
          { email: 'same@example.com', password: 'secret' },
          { email: 'same@other.example', password: 'secret' },
        ]),
      );
      const register = vi.fn(async (request: { mailbox: { email: string } }) => ({
        email: request.mailbox.email,
        label: 'same',
        grant: GRANT,
        passwordSet: false,
      }));
      const createBackupSession = vi.fn(() => ({
        login: async () => ({
          status: 'authenticated' as const,
          generation: 1,
        }),
      }));

      await runTuiRegister({
        mailboxesFile,
        region: 'en',
        prepareDataDir: async () => dataDir,
        register,
        createBackupSession,
        writeError: () => undefined,
      });

      expect(createBackupSession.mock.calls.map((call) => call[1])).toEqual(['same', 'same-2']);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it('keeps going when one mailbox fails', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'mcode-register-'));
    try {
      const mailboxesFile = join(dataDir, 'mailboxes.json');
      await writeFile(
        mailboxesFile,
        JSON.stringify([
          { email: 'broken@example.com', password: 'secret' },
          { email: 'working@example.com', password: 'secret' },
        ]),
      );
      const register = vi.fn(async (request: { mailbox: { email: string } }) => {
        if (request.mailbox.email.startsWith('broken')) {
          throw new Error('no verification code arrived');
        }
        return {
          email: request.mailbox.email,
          label: request.mailbox.email.split('@')[0] ?? 'account',
          grant: GRANT,
          passwordSet: false,
        };
      });
      const createBackupSession = vi.fn(() => ({
        login: async () => ({
          status: 'authenticated' as const,
          generation: 1,
        }),
      }));

      const message = await runTuiRegister({
        mailboxesFile,
        region: 'en',
        prepareDataDir: async () => dataDir,
        register,
        createBackupSession,
        writeError: () => undefined,
      });

      expect(message).toContain('Registered 1 of 2');
      expect(message).toContain('no verification code arrived');
      expect(createBackupSession).toHaveBeenCalledTimes(1);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it('reads the mailboxes from the file and keeps the order', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'mcode-register-'));
    try {
      const mailboxesFile = join(dataDir, 'mailboxes.json');
      await writeFile(
        mailboxesFile,
        JSON.stringify({
          mailboxes: [{ email: 'one@example.com', password: 'secret' }],
        }),
      );
      const register = vi.fn(async (request: { mailbox: { email: string; host?: string } }) => ({
        email: request.mailbox.email,
        label: 'one',
        grant: GRANT,
        passwordSet: false,
      }));

      await runTuiRegister({
        mailboxesFile,
        region: 'en',
        limit: 1,
        prepareDataDir: async () => dataDir,
        register,
        createBackupSession: () => ({
          login: async () => ({
            status: 'authenticated' as const,
            generation: 1,
          }),
        }),
        writeError: () => undefined,
      });

      expect(register).toHaveBeenCalledTimes(1);
      // A mailbox that names no host has no IMAP login, so it is read through
      // the panel of its provider.
      expect(register.mock.calls[0]?.[0].mailbox.host).toBeUndefined();
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it('defaults the IMAP host of a mailbox that is read over IMAP', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'mcode-register-'));
    try {
      const mailboxesFile = join(dataDir, 'mailboxes.json');
      await writeFile(
        mailboxesFile,
        JSON.stringify({
          mailboxes: [{ email: 'one@example.com', password: 'secret', source: 'imap' }],
        }),
      );
      const register = vi.fn(async (request: { mailbox: { email: string; host?: string } }) => ({
        email: request.mailbox.email,
        label: 'one',
        grant: GRANT,
        passwordSet: false,
      }));

      await runTuiRegister({
        mailboxesFile,
        region: 'en',
        limit: 1,
        prepareDataDir: async () => dataDir,
        register,
        createBackupSession: () => ({
          login: async () => ({
            status: 'authenticated' as const,
            generation: 1,
          }),
        }),
        writeError: () => undefined,
      });

      expect(register).toHaveBeenCalledTimes(1);
      expect(register.mock.calls[0]?.[0].mailbox.host).toBe('imap.example.com');
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
