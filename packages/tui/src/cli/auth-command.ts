import { readFile } from 'node:fs/promises';
import type { DeviceAuthorizationPrompt, LoginOptions } from '@mavis/oauth-core';
import type { McodeAuthApplication } from '../auth/application.js';
import { markTuiAuthorizationUrl } from '../auth/authorization-url.js';
import { createDefaultMcodeAuthApplication } from '../auth/factory.js';
import {
  createTuiExternalTargetOpener,
  type TuiExternalTargetOpener,
} from '../host/open-external.js';
import { prepareTuiDataDir } from '../runtime/data-dir.js';
import {
  createMcodeOAuthBackupSession,
  createMcodeOAuthCooldownStore,
  createMcodeOAuthUsageStore,
  isBackupAccountName,
} from '../runtime/auth-session.js';
import { resolveMcodeAuthEnvironment } from '../auth/environment.js';
import type { MavisRegion } from '@mavis/config';

type AuthProfile = Parameters<typeof createMcodeOAuthBackupSession>[0];
type BackupSession = Pick<ReturnType<typeof createMcodeOAuthBackupSession>, 'login' | 'cancelLogin'>;

interface TuiAuthCommandApplication {
  login: McodeAuthApplication['login'];
  logout: McodeAuthApplication['logout'];
}

export interface RunTuiAuthCommandOptions {
  readonly region?: MavisRegion;
  readonly lane?: string;
  readonly account?: string;
  readonly createBackupSession?: (profile: AuthProfile, name: string) => BackupSession;
  readonly createApplication?: (region?: MavisRegion) => TuiAuthCommandApplication;
  readonly writeError?: (value: string) => void;
  readonly prepareDataDir?: typeof prepareTuiDataDir;
  readonly openBrowser?: boolean;
  readonly openExternalTarget?: TuiExternalTargetOpener;
}

export async function runTuiLogin(options: RunTuiAuthCommandOptions = {}): Promise<string> {
  const account = options.account;
  if (account !== undefined) {
    const added = await signInBackup(await authProfile(options), account, options);
    return added
      ? `Added backup MiniMax account "${account}".`
      : `Backup MiniMax account "${account}" is already signed in.`;
  }
  const application = options.createApplication
    ? options.createApplication(options.region)
    : await createAuthApplication(options.region, options.prepareDataDir);
  return (await application.login((progress) => showDeviceAuthorization(progress, options))).message;
}

export async function runTuiLoginBatch(
  accountsFile: string,
  options: RunTuiAuthCommandOptions = {},
): Promise<string> {
  const names = await readAccountNames(accountsFile);
  const profile = await authProfile(options);
  const writeError = options.writeError ?? ((value: string) => process.stderr.write(value));
  const controller = new AbortController();
  const interrupt = () => controller.abort(new Error('Batch sign-in interrupted. Run the same command to resume.'));
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  try {
    let added = 0;
    for (const [index, account] of names.entries()) {
      controller.signal.throwIfAborted();
      writeError(`[${index + 1}/${names.length}] ${account}\n`);
      try {
        if (await signInBackup(profile, account, options, controller.signal)) added += 1;
      } catch (error) {
        controller.signal.throwIfAborted();
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Sign-in paused at "${account}". Run the same command to resume. ${message}`, { cause: error });
      }
    }
    return `MiniMax OAuth backups ready: ${names.length} (${added} newly authorized).`;
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  }
}

export async function readAccountNames(file: string): Promise<string[]> {
  const names = new Set<string>();
  const lines = (await readFile(file, 'utf8')).split(/\r?\n/u);
  for (const [index, line] of lines.entries()) {
    const name = line.trim();
    if (!name) continue;
    if (!isBackupAccountName(name)) {
      throw new Error(`Invalid backup account name on line ${index + 1}. Use 1–64 lowercase letters, digits or hyphens, beginning with a letter or digit. The name primary is reserved.`);
    }
    if (names.has(name)) throw new Error(`Duplicate backup account name on line ${index + 1}.`);
    names.add(name);
  }
  if (names.size === 0) throw new Error('The accounts file contains no backup account names.');
  return [...names];
}

export async function signInBackup(
  profile: AuthProfile,
  name: string,
  options: RunTuiAuthCommandOptions,
  signal?: AbortSignal,
  authorize?: LoginOptions['authorize'],
): Promise<boolean> {
  signal?.throwIfAborted();
  const session = (options.createBackupSession ?? createMcodeOAuthBackupSession)(profile, name);
  let requestedAuthorization = false;
  const cancel = () => { void session.cancelLogin().catch(() => undefined); };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    await session.login({
      ...(authorize ? {
        authorize: async (loginSignal) => {
          const grant = await authorize(loginSignal);
          if (grant) requestedAuthorization = true;
          return grant;
        },
      } : {}),
      onDeviceAuthorization: (progress) => {
        requestedAuthorization = true;
        showDeviceAuthorization(progress, options, name);
      },
    });
    if (requestedAuthorization) {
      await createMcodeOAuthCooldownStore(profile).clear(`backup:${name}`).catch(() => undefined);
    }
    return requestedAuthorization;
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
}

function showDeviceAuthorization(
  progress: DeviceAuthorizationPrompt,
  options: RunTuiAuthCommandOptions,
  account?: string,
): void {
  const writeError = options.writeError ?? ((value: string) => process.stderr.write(value));
  const authorizationUrl = markTuiAuthorizationUrl(
    progress.verificationUriComplete ?? progress.verificationUri,
  );
  writeError(
    `${account ? `Account ${account}\n` : ''}Open: ${authorizationUrl}\nCode: ${progress.userCode}\nWaiting for authorization…\n`,
  );
  if (options.openBrowser === false) return;
  const openExternalTarget = options.openExternalTarget ?? createTuiExternalTargetOpener(process.cwd());
  void openExternalTarget(authorizationUrl).catch(() => {
    writeError("Couldn't open the default browser. Open the authorization URL above manually.\n");
  });
}

export async function runTuiLogout(options: RunTuiAuthCommandOptions = {}): Promise<string> {
  if (options.account !== undefined) {
    const profile = await authProfile(options);
    const session = createMcodeOAuthBackupSession(profile, options.account);
    const result = await session.logout({ revoke: true });
    await createMcodeOAuthCooldownStore(profile).clear(`backup:${options.account}`).catch(() => undefined);
    await createMcodeOAuthUsageStore(profile).clear(`backup:${options.account}`).catch(() => undefined);
    return result.status === 'logout_pending'
      ? `Signed out locally from backup MiniMax account "${options.account}". Server revocation is pending.`
      : `Signed out of backup MiniMax account "${options.account}".`;
  }
  const application = options.createApplication
    ? options.createApplication(options.region)
    : await createAuthApplication(options.region, options.prepareDataDir);
  const result = await application.logout();
  if (result.logoutUrl) {
    const writeError = options.writeError ?? ((value: string) => process.stderr.write(value));
    writeError(`Finish signing out in your browser:\n${result.logoutUrl}\n`);
    if (options.openBrowser !== false) {
      const reportOpenFailure = () =>
        writeError("Couldn't open the default browser. Open the sign-out URL above manually.\n");
      try {
        const openExternalTarget =
          options.openExternalTarget ?? createTuiExternalTargetOpener(process.cwd());
        void openExternalTarget(result.logoutUrl).catch(reportOpenFailure);
      } catch {
        reportOpenFailure();
      }
    }
  }
  return result.message;
}

async function createAuthApplication(
  region?: MavisRegion,
  prepareDataDirFn: typeof prepareTuiDataDir = prepareTuiDataDir,
): Promise<McodeAuthApplication> {
  return createDefaultMcodeAuthApplication({
    dataDir: await prepareDataDirFn(),
    ...(region ? { region } : {}),
  });
}

async function authProfile(options: RunTuiAuthCommandOptions) {
  const { region, buildEnv } = resolveMcodeAuthEnvironment({
    runtimeRegion: options.region ?? currentAuthRegion(),
  });
  return { dataDir: await (options.prepareDataDir ?? prepareTuiDataDir)(), region, buildEnv };
}

function currentAuthRegion(): MavisRegion {
  return process.env.MAVIS_REGION === 'en' ? 'en' : 'cn';
}
