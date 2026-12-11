import { resolve } from 'node:path';
import { getPrimaryDataDirPath, type MavisRegion } from '@mavis/config';
import { DEFAULT_OAUTH_USAGE_WINDOW_MS, OAUTH_USAGE_RETENTION_MS } from '@mavis/oauth-core';

import { planAccountProvisioning, provisionAccounts } from '../runtime/account-provisioning.js';
import { readMcodeOAuthPool } from '../runtime/auth-session.js';
import { getTuiDataDirPath } from '../runtime/data-dir.js';
import { readAccountNames, signInBackup } from './auth-command.js';
import { configureTuiRuntimeEnvironment } from './environment.js';

export interface McodeAccountsOptions {
  readonly region?: MavisRegion;
  readonly profile?: string;
  readonly dataDir?: string;
  readonly json?: boolean;
  readonly dryRun?: boolean;
  readonly browser?: boolean;
}

export type McodeAccountsCliRequest = McodeAccountsOptions & (
  | { readonly action: 'list' }
  | { readonly action: 'usage'; readonly window?: string }
  | { readonly action: 'add'; readonly count?: number; readonly labelsFrom?: string }
  | { readonly action: 'provision'; readonly provider: string; readonly count: number }
);

export async function runTuiAccounts(
  request: McodeAccountsCliRequest,
  writeError = (value: string): void => { process.stderr.write(value); },
): Promise<{ output: string; exitCode?: number }> {
  if (request.profile && !/^[a-z0-9][a-z0-9_-]*$/iu.test(request.profile)) {
    throw new Error('Use letters, digits, hyphens, or underscores for the profile name.');
  }
  const dataDir = resolve(request.dataDir ?? (request.profile
    ? getPrimaryDataDirPath(undefined, request.profile)
    : getTuiDataDirPath()));
  const scope = configureTuiRuntimeEnvironment({ dataDir, runtimeRegion: request.region });
  const profile = { dataDir, ...scope };
  if (request.action === 'list' || request.action === 'usage') {
    const window = request.action === 'usage' ? request.window : undefined;
    const pool = await readMcodeOAuthPool(profile, parseUsageWindow(window));
    if (request.json) return { output: JSON.stringify(pool, null, 2) };
    const { totals } = pool;
    const summary = request.action === 'usage' ?
      [`MiniMax OAuth usage (${window ?? '24h'})`, `${totals.accountCount} accounts · ${totals.requests} requests · ${totals.totalTokens} tokens (${totals.inputTokens} input, ${totals.outputTokens} output)`, ''] : [];
    const rows: string[][] = pool.accounts.map((account) => [
      account.label,
      account.status,
      String(account.requests),
      String(account.totalTokens),
      `${(100 * account.share).toFixed(1)}%`,
      displayTime(account.cooldownUntilMs),
      displayTime(account.lastUsedAtMs),
    ]);
    return {
      output: [...summary, ...(rows.length
        ? formatAccountTable(rows)
        : ['No MiniMax OAuth accounts configured.'])].join('\n'),
    };
  }

  if (request.action === 'add' && (request.count === undefined) === (request.labelsFrom === undefined)) {
    throw new Error('Use either --count N or --labels-from <file> with accounts add.');
  }
  const input = request.action === 'add' && request.labelsFrom !== undefined
    ? { labels: await readAccountNames(request.labelsFrom) }
    : { provider: request.action === 'provision' ? request.provider : 'manual', count: request.count! };
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  try {
    const plan = await planAccountProvisioning(profile, input, request.dryRun === true);
    if (request.dryRun) {
      return { output: request.json
        ? JSON.stringify({ dryRun: true, provider: plan.provider, labels: plan.labels }, null, 2)
        : [`Provisioning plan (${plan.provider})`, ...plan.labels].join('\n') };
    }
    const accounts = await provisionAccounts(profile, plan, {
      signal: controller.signal,
      signIn: (label, authorize) => signInBackup(
        profile, label, { openBrowser: request.browser, writeError }, controller.signal, authorize,
      ),
      onStatus: ({ label, status, message }) => {
        writeError(`${label}\t${status}${message ? `\t${message}` : ''}\n`);
      },
    });
    const added = accounts.filter(({ status }) => status === 'added').length;
    const signedIn = accounts.filter(({ status }) => status === 'already-signed-in').length;
    const failed = accounts.filter(({ status }) => status === 'failed').length;
    const interrupted = controller.signal.aborted;
    const summary = interrupted || failed
      ? ' Run the same command to resume.'
      : '';
    return {
      output: request.json ? JSON.stringify({ provider: plan.provider, added, signedIn, failed, interrupted, accounts }, null, 2)
        : `MiniMax OAuth pool: ${added} added, ${signedIn} already signed in, ${failed} failed.${summary}`,
      ...(interrupted ? { exitCode: 130 } : failed ? { exitCode: 1 } : {}),
    };
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  }
}

function parseUsageWindow(value: string | undefined): number {
  if (value === undefined) return DEFAULT_OAUTH_USAGE_WINDOW_MS;
  const match = /^(\d+)(m|h|d)$/u.exec(value);
  const multipliers = { m: 60_000, h: 3_600_000, d: DEFAULT_OAUTH_USAGE_WINDOW_MS } as const;
  const window = match ? Number(match[1]) * multipliers[match[2] as keyof typeof multipliers] : 0;
  if (!Number.isSafeInteger(window) || window < 1 || window > OAUTH_USAGE_RETENTION_MS) {
    throw new Error('Use a usage window between 1m and 7d, such as 24h.');
  }
  return window;
}

function displayTime(value: number | null): string {
  return value ? new Date(value).toISOString() : '—';
}

function formatAccountTable(rows: string[][]): string[] {
  const headers = ['LABEL', 'STATE', 'REQUESTS', 'TOKENS', 'POOL SHARE', 'COOLDOWN UNTIL', 'LAST USED'];
  const table = [headers, ...rows];
  const widths = headers.map((header, index) =>
    table.reduce((width, row) => Math.max(width, row[index]!.length), header.length),
  );
  return table.map((row) => row.map((cell, index) => cell.padEnd(widths[index]!)).join('  ').trimEnd());
}
