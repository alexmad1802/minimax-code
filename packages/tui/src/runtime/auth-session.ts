import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { MavisBuildEnv, MavisRegion } from '@mavis/config';
import {
  createAuthNamespace,
  createCredentialStore,
  HttpOAuthClient,
  migrateLegacyAuthNamespace,
  OAuthAccountCooldownStore,
  OAuthAccountUsageStore,
  DEFAULT_OAUTH_USAGE_WINDOW_MS,
  MCODE_OAUTH_SCOPES,
  requiresInteractiveLogin,
  resolveMCodeOAuthEndpointConfig,
  MCodeOAuthCore,
  type HttpOAuthClientOptions,
  type OAuthClient,
  type OAuthAccountUsage,
  type OAuthAccountTokenUsage,
} from '@mavis/oauth-core';

export interface CreateMcodeSharedAuthSessionOptions {
  dataDir: string;
  region: MavisRegion;
  buildEnv: MavisBuildEnv;
  account?: string;
  oauthClient?: OAuthClient;
  oauthEndpoints?: Pick<
    HttpOAuthClientOptions,
    'deviceAuthorizationEndpoint' | 'tokenEndpoint' | 'revocationEndpoint'
  >;
}

export function createMcodeSharedAuthSession(
  options: CreateMcodeSharedAuthSessionOptions,
): MCodeOAuthCore {
  const namespace = createAuthNamespace(options);
  if (options.account !== undefined) {
    if (!isBackupAccountName(options.account)) {
      throw new Error('Use 1–64 lowercase letters, digits, or hyphens for the account name. Start with a letter or digit and reserve primary for the main login.');
    }
    const namespaceHome = join(namespace.namespaceHome, 'accounts', `account-${options.account}`);
    namespace.namespaceHome = namespaceHome;
    namespace.lockPath = join(namespaceHome, 'auth.lock');
    namespace.statePath = join(namespaceHome, 'auth-state.json');
    namespace.credentialPath = join(namespaceHome, 'auth.json');
    namespace.credentialKey.account += `:${options.account}`;
  }
  const oauthClient = options.oauthClient ?? createHttpOAuthClient(options.oauthEndpoints);
  const credentialStore = createCredentialStore({
    authHome: namespace.namespaceHome,
    root: namespace.authHome,
  });
  return new MCodeOAuthCore({
    namespace,
    oauthClient,
    credentialStore,
    ...(options.account === undefined
      ? { initialize: () => migrateLegacyAuthNamespace(namespace) }
      : {}),
  });
}

function createHttpOAuthClient(
  endpoints: CreateMcodeSharedAuthSessionOptions['oauthEndpoints'],
): HttpOAuthClient {
  if (!endpoints) {
    throw new TypeError(
      'Shared MCode OAuth requires explicit device authorization, token, and revocation endpoints.',
    );
  }
  return new HttpOAuthClient(endpoints);
}

export function isBackupAccountName(name: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,63}$/u.test(name) && name !== 'primary';
}

export type AuthProfile = Pick<CreateMcodeSharedAuthSessionOptions, 'dataDir' | 'region' | 'buildEnv'>;

export async function listMcodeOAuthAccountNames(profile: AuthProfile): Promise<string[]> {
  const { namespaceHome } = createAuthNamespace(profile);
  try {
    const dirs = await readdir(join(namespaceHome, 'accounts'), { withFileTypes: true });
    return dirs
      .filter((dir) => dir.isDirectory() && dir.name.startsWith('account-'))
      .map((dir) => dir.name.slice('account-'.length))
      .filter(isBackupAccountName)
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export function createMcodeOAuthBackupSession(profile: AuthProfile, name: string): MCodeOAuthCore {
  return createMcodeOAuthProfileSession(profile, name);
}

function createMcodeOAuthProfileSession(profile: AuthProfile, account?: string): MCodeOAuthCore {
  return createMcodeSharedAuthSession({
    ...profile,
    account,
    oauthEndpoints: resolveMCodeOAuthEndpointConfig(process.env, profile),
  });
}

export function createMcodeOAuthCooldownStore(profile: AuthProfile): OAuthAccountCooldownStore {
  return new OAuthAccountCooldownStore(createAuthNamespace(profile));
}

export function createMcodeOAuthUsageStore(profile: AuthProfile): OAuthAccountUsageStore {
  return new OAuthAccountUsageStore(createAuthNamespace(profile));
}

export async function listMcodeOAuthBackups(profile: AuthProfile) {
  return (await listMcodeOAuthAccountNames(profile)).map((id) => ({
    id,
    getAccessToken: async () => {
      try {
        const lease = await createMcodeOAuthBackupSession(profile, id).getAccessToken({
          requiredScopes: [...MCODE_OAUTH_SCOPES],
          minValidityMs: 60_000,
        });
        return lease.accessToken;
      } catch (error) {
        if (requiresInteractiveLogin(error)) return undefined;
        throw error;
      }
    },
  }));
}

export async function loadMcodeManagedOAuthAccounts(profile: AuthProfile) {
  return {
    backups: await listMcodeOAuthBackups(profile),
    cooldowns: createMcodeOAuthCooldownStore(profile),
    usage: createMcodeOAuthUsageStore(profile),
  };
}

interface PoolAccount extends OAuthAccountUsage {
  readonly label: string;
  readonly status: 'signed-in' | 'expired' | 'exhausted';
  readonly cooldownUntilMs: number | null;
  readonly share: number;
}

export interface McodeOAuthPoolSummary extends OAuthAccountTokenUsage {
  readonly accountCount: number;
  readonly requests: number;
  readonly nextResetAtMs: number | null;
}

/** Snapshot for the CLI and TUI. Status checks never refresh a credential over the network. */
export async function readMcodeOAuthPool(profile: AuthProfile, windowMs = DEFAULT_OAUTH_USAGE_WINDOW_MS) {
  const now = Date.now();
  const [names, usage, cooldowns] = await Promise.all([
    listMcodeOAuthAccountNames(profile),
    createMcodeOAuthUsageStore(profile).read(windowMs, now),
    createMcodeOAuthCooldownStore(profile).read(),
  ]);
  const labels = ['primary', ...names];
  const entries: Omit<PoolAccount, 'share'>[] = [];
  const empty = { requests: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, lastUsedAtMs: 0, windowStartedAtMs: now - windowMs };
  for (let offset = 0; offset < labels.length; offset += 16) {
    const chunk = await Promise.all(labels.slice(offset, offset + 16).map(async (label) => {
      const primary = label === 'primary';
      const state = await createMcodeOAuthProfileSession(profile, primary ? undefined : label).getStatus();
      if (state.status === 'anonymous' || state.status === 'error' || state.status === 'logging_out' ||
          state.status === 'logout_pending' || state.status === 'authorizing') return undefined;
      const id = primary ? await readPrimaryPoolId(profile) : `backup:${label}`;
      const cooldownUntilMs = id ? cooldowns.get(id) ?? null : null;
      const status = cooldownUntilMs ? 'exhausted' : state.status === 'authenticated' || state.status === 'refreshing'
        ? 'signed-in' : 'expired';
      return { ...(id ? usage.get(id) ?? empty : empty), label, status, cooldownUntilMs } as const;
    }));
    for (const entry of chunk) if (entry) entries.push(entry);
  }
  const totals = entries.reduce<McodeOAuthPoolSummary>((sum, account) => ({
    requests: sum.requests + account.requests,
    inputTokens: sum.inputTokens + account.inputTokens,
    outputTokens: sum.outputTokens + account.outputTokens,
    totalTokens: sum.totalTokens + account.totalTokens,
    nextResetAtMs: account.cooldownUntilMs === null ? sum.nextResetAtMs
      : Math.min(account.cooldownUntilMs, sum.nextResetAtMs ?? Infinity),
    accountCount: sum.accountCount + 1,
  }), { requests: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, accountCount: 0, nextResetAtMs: null });
  const accounts: PoolAccount[] = entries.map((entry) => ({
    ...entry,
    share: totals.totalTokens ? entry.totalTokens / totals.totalTokens : 0,
  }));
  return { windowMs, accounts, totals };
}

async function readPrimaryPoolId(profile: AuthProfile): Promise<string | undefined> {
  const namespace = createAuthNamespace(profile);
  const store = createCredentialStore({ authHome: namespace.namespaceHome, root: namespace.authHome });
  const credential = await store.get(namespace.credentialKey);
  if (!credential) return undefined;
  // Match the resolver's legacy ID until the next primary login supplies an epoch.
  return `primary:${credential.loginEpoch ?? createHash('sha256').update(credential.accessToken).digest('hex')}`;
}
