import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { readMiniMaxOAuthPoolConfig } from '@mavis/config';
import {
  atomicWritePrivateFile,
  createAuthNamespace,
  CrossProcessAuthLock,
  OAuthProtocolError,
  OAuthRequestTimeoutError,
  type LoginOptions,
  type OAuthTokenGrant,
} from '@mavis/oauth-core';

import { isBackupAccountName, listMcodeOAuthAccountNames, type AuthProfile } from './auth-session.js';

const CONCURRENCY = 4;
const MAX_ATTEMPTS = 3;
const MAX_COUNT = 10_000;

export type AccountProvisioningResult =
  | { readonly kind: 'device-authorization' }
  | { readonly kind: 'credential'; readonly grant: OAuthTokenGrant };

export interface AccountProvisioningProvider {
  provision(input: AuthProfile & {
    readonly label: string;
    readonly signal: AbortSignal;
  }): Promise<AccountProvisioningResult>;
}

const manualProvider: AccountProvisioningProvider = {
  provision: async () => ({ kind: 'device-authorization' }),
};

interface ProvisioningPlan {
  readonly provider: string;
  readonly labels: readonly string[];
  readonly implementation?: AccountProvisioningProvider;
}

export async function planAccountProvisioning(
  profile: AuthProfile,
  input: { provider: string; count: number } | { labels: readonly string[] },
  dryRun: boolean,
): Promise<ProvisioningPlan> {
  if ('labels' in input) {
    if (!input.labels.length || !input.labels.every(isBackupAccountName)) {
      throw new Error('Provide valid MiniMax OAuth backup labels.');
    }
    return { provider: 'manual', labels: [...new Set(input.labels)], implementation: manualProvider };
  }
  if (!Number.isSafeInteger(input.count) || input.count < 1 || input.count > MAX_COUNT) {
    throw new Error(`The account count must be between 1 and ${MAX_COUNT}.`);
  }
  const { provider, count } = input;
  const implementation = await loadProvider(profile, provider, dryRun);
  const { authHome, namespaceHome } = createAuthNamespace(profile);
  const path = join(namespaceHome, 'account-provisioning.json');
  const reserve = async () => {
    const reservations = await readReservations(path);
    const labels = reservations.get(provider) ?? [];
    if (labels.length < count) {
      const used = new Set([
        ...await listMcodeOAuthAccountNames(profile),
        ...[...reservations.values()].flat(),
      ]);
      let next = 1;
      while (labels.length < count) {
        const label = `auto-${String(next++).padStart(3, '0')}`;
        if (used.has(label)) continue;
        used.add(label);
        labels.push(label);
      }
      if (!dryRun) {
        reservations.set(provider, labels);
        await atomicWritePrivateFile(
          path, JSON.stringify({ version: 1, providers: Object.fromEntries(reservations) }), authHome,
        );
      }
    }
    return { provider, labels: labels.slice(0, count), implementation };
  };
  if (dryRun) return reserve();
  const lock = new CrossProcessAuthLock(join(namespaceHome, 'account-provisioning.lock'), { root: authHome });
  return lock.withLock(reserve);
}

async function loadProvider(
  profile: AuthProfile,
  id: string,
  dryRun: boolean,
): Promise<AccountProvisioningProvider | undefined> {
  if (id === 'manual') return manualProvider;
  const modules = readMiniMaxOAuthPoolConfig(join(profile.dataDir, 'config.yaml'))?.provisioningProviders;
  if (!modules || !Object.hasOwn(modules, id)) {
    throw new Error(`Unknown account provisioning provider "${id}". Add its local module path under minimaxOAuthPool.provisioningProviders in this profile's config.yaml.`);
  }
  if (dryRun) return undefined;
  try {
    const url = pathToFileURL(resolve(profile.dataDir, modules[id]!.trim()));
    const { default: provider } = await import(url.href) as { default?: AccountProvisioningProvider };
    if (typeof provider?.provision === 'function') return provider;
  } catch {
    // An extension's loader error may contain private configuration.
  }
  throw new Error(`Could not load provisioning provider "${id}". Its module must default-export an object with a provision method.`);
}

async function readReservations(path: string): Promise<Map<string, string[]>> {
  try {
    const data = JSON.parse(await readFile(path, 'utf8')) as {
      version?: number;
      providers?: Record<string, unknown>;
    } | null;
    if (data?.version === 1 && data.providers && typeof data.providers === 'object' &&
        !Array.isArray(data.providers)) {
      const reservations = new Map<string, string[]>();
      const seen = new Set<string>();
      for (const [id, labels] of Object.entries(data.providers)) {
        if (!Array.isArray(labels)) {
          throw new Error('Invalid MiniMax OAuth provisioning labels.');
        }
        for (const label of labels as unknown[]) {
          if (typeof label !== 'string' || !isBackupAccountName(label) || seen.has(label)) {
            throw new Error('Invalid MiniMax OAuth provisioning labels.');
          }
          seen.add(label);
        }
        reservations.set(id, labels);
      }
      return reservations;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Map();
  }
  throw new Error('Could not read the MiniMax OAuth provisioning plan. Check account-provisioning.json in this profile.');
}

export interface AccountProvisioningStatus {
  readonly label: string;
  readonly status: 'added' | 'already-signed-in' | 'failed' | 'pending';
  readonly message?: string;
}

export async function provisionAccounts(
  profile: AuthProfile,
  plan: ProvisioningPlan,
  options: {
    signal: AbortSignal;
    signIn: (label: string, authorize: NonNullable<LoginOptions['authorize']>) => Promise<boolean>;
    onStatus: (status: AccountProvisioningStatus) => void;
  },
): Promise<AccountProvisioningStatus[]> {
  const { implementation, labels } = plan;
  if (!implementation) throw new Error('Provisioning requires a loaded provider.');
  const results: AccountProvisioningStatus[] = labels.map((label) => ({ label, status: 'pending' }));
  const jobs = labels.entries();
  const worker = async () => {
    for (const [index, label] of jobs) {
      if (options.signal.aborted) return;
      const authorize: NonNullable<LoginOptions['authorize']> = async (signal) => {
        const result = await implementation.provision({ ...profile, label, signal });
        if (result?.kind === 'credential' && Number.isFinite(result.grant?.expiresInSec) &&
            result.grant.expiresInSec > 0) return result.grant;
        if (result?.kind === 'device-authorization') return undefined;
        throw new Error('Invalid provisioning result.');
      };
      results[index] = await provisionOne(label, () => options.signIn(label, authorize), options.signal);
      options.onStatus(results[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, labels.length) }, worker));
  return results;
}

async function provisionOne(
  label: string,
  signIn: () => Promise<boolean>,
  signal: AbortSignal,
): Promise<AccountProvisioningStatus> {
  for (let attempt = 1; ; attempt += 1) {
    if (signal.aborted) return { label, status: 'pending' };
    try {
      const added = await signIn();
      return { label, status: added ? 'added' : 'already-signed-in' };
    } catch (error) {
      if (signal.aborted) return { label, status: 'pending' };
      const status = error instanceof OAuthProtocolError ? error.httpStatus : undefined;
      const transient = error instanceof OAuthRequestTimeoutError || status === 429 || (status ?? 0) >= 500;
      if (!transient || attempt >= MAX_ATTEMPTS) {
        return {
          label,
          status: 'failed',
          message: status === 429 ? 'OAuth rate limit reached. Retry later.'
            : transient ? 'OAuth service unavailable after retries.'
              : 'Authorization failed. Check the provider and complete the browser approval if prompted.',
        };
      }
      await delay(500 * 2 ** (attempt - 1), undefined, { signal }).catch(() => undefined);
    }
  }
}
