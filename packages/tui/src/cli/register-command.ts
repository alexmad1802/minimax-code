import { readFile } from 'node:fs/promises';
import type { MavisRegion } from '@mavis/config';
import {
  HttpOAuthClient,
  parseMailboxFile,
  registerAccount,
  resolveMCodeOAuthEndpointConfig,
  type MailboxDefinition,
  type RegisterAccountOptions,
  type RegisteredAccount,
} from '@mavis/oauth-core';
import { resolveMcodeAuthEnvironment } from '../auth/environment.js';
import { prepareTuiDataDir } from '../runtime/data-dir.js';
import {
  createMcodeOAuthBackupSession,
  createMcodeOAuthCooldownStore,
  listMcodeOAuthAccountNames,
} from '../runtime/auth-session.js';

export interface McodeRegisterCliRequest {
  readonly mailboxesFile: string;
  readonly region?: MavisRegion;
  readonly password?: string;
  readonly limit?: number;
}

export type RegisterAccountRunner = (
  options: RegisterAccountOptions,
) => Promise<RegisteredAccount>;

type AuthProfile = Parameters<typeof createMcodeOAuthBackupSession>[0];
type BackupSession = Pick<ReturnType<typeof createMcodeOAuthBackupSession>, 'login'>;

export interface RunTuiRegisterOptions extends McodeRegisterCliRequest {
  readonly writeError?: (value: string) => void;
  readonly prepareDataDir?: typeof prepareTuiDataDir;
  readonly createBackupSession?: (profile: AuthProfile, name: string) => BackupSession;
  readonly register?: RegisterAccountRunner;
}

/**
 * Registers MiniMax accounts from a mailbox file and adds every new account to
 * the OAuth backup pool, so the pool can be filled without a browser.
 */
export async function runTuiRegister(options: RunTuiRegisterOptions): Promise<string> {
  const writeError = options.writeError ?? ((value: string) => process.stderr.write(value));
  const mailboxes = await readMailboxes(options.mailboxesFile);
  const selected = options.limit === undefined ? mailboxes : mailboxes.slice(0, options.limit);
  const profile = await authProfile(options);
  const region = options.region ?? currentAuthRegion();
  const oauthClient = new HttpOAuthClient(
    resolveMCodeOAuthEndpointConfig(process.env, { buildEnv: profile.buildEnv, region }),
  );
  const origin = process.env.MCODE_ACCOUNT_ORIGIN?.trim();
  const taken = new Set(await listMcodeOAuthAccountNames(profile));
  const register = options.register ?? registerAccount;
  const failures: string[] = [];
  let added = 0;
  for (const [index, mailbox] of selected.entries()) {
    writeError(`[${index + 1}/${selected.length}] ${mailbox.email}\n`);
    try {
      const account = await register({
        mailbox,
        region,
        ...(options.password ? { password: options.password } : {}),
        ...(origin ? { origin } : {}),
        oauthClient,
        onStep: (step) => writeError(`  ${step}\n`),
      });
      const label = uniqueLabel(account.label, taken);
      const session = (options.createBackupSession ?? createMcodeOAuthBackupSession)(
        profile,
        label,
      );
      await session.login({ token: account.grant });
      await createMcodeOAuthCooldownStore(profile)
        .clear(`backup:${label}`)
        .catch(() => undefined);
      taken.add(label);
      added += 1;
      writeError(`  added as backup account ${label}\n`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push(`${mailbox.email}: ${message}`);
      writeError(`  failed: ${message}\n`);
    }
  }
  const summary =
    `Registered ${selected.length - failures.length} of ${selected.length} MiniMax accounts ` +
    `(${added} added to the OAuth pool).`;
  return failures.length === 0 ? summary : `${summary}\n${failures.join('\n')}`;
}

async function readMailboxes(file: string): Promise<MailboxDefinition[]> {
  return parseMailboxFile(await readFile(file, 'utf8'));
}

async function authProfile(options: RunTuiRegisterOptions): Promise<AuthProfile> {
  const { region, buildEnv } = resolveMcodeAuthEnvironment({
    runtimeRegion: options.region ?? currentAuthRegion(),
  });
  return {
    dataDir: await (options.prepareDataDir ?? prepareTuiDataDir)(),
    region,
    buildEnv,
  };
}

function currentAuthRegion(): MavisRegion {
  return process.env.MAVIS_REGION === 'en' ? 'en' : 'cn';
}

/**
 * A backup name that is free in this profile. The pool is a directory of
 * accounts, so a name may be taken only once.
 */
function uniqueLabel(base: string, taken: Set<string>): string {
  const start = base.length === 0 || base === 'primary' ? 'account' : base;
  if (!taken.has(start)) return start;
  for (let index = 2; index < 1000; index += 1) {
    const suffix = `-${index}`;
    const candidate = start.slice(0, 64 - suffix.length) + suffix;
    if (!taken.has(candidate)) return candidate;
  }
  throw new Error(`Could not find a free backup label for ${base}.`);
}
