import type { ManagedOAuthAccounts } from '../contracts.js';

interface Account<Token> {
  readonly id: string;
  readonly token: Token;
}

interface Usage {
  readonly totalTokens: number;
  readonly lastUsedAtMs: number;
}

/** Callers may pass lazy token sources to avoid refreshing accounts they do not select. */
export function selectAccount<Token>(
  accounts: readonly Account<Token>[],
  usage: ReadonlyMap<string, Usage>,
  cooldowns: ReadonlyMap<string, number>,
  now: number,
  policy: ManagedOAuthAccounts['policy'] = 'even',
  avoidLastUsed = true,
): Account<Token> | undefined {
  let available = accounts.filter(({ id }) => (cooldowns.get(id) ?? 0) <= now);
  if (policy === 'even' && avoidLastUsed && available.length > 1) {
    const ids = new Set(accounts.map(({ id }) => id));
    let recent: string | undefined;
    let lastUsedAtMs = 0;
    for (const [id, entry] of usage) {
      if (ids.has(id) && entry.lastUsedAtMs >= lastUsedAtMs) {
        recent = id;
        lastUsedAtMs = entry.lastUsedAtMs;
      }
    }
    available = available.filter(({ id }) => id !== recent);
  }
  const primary = (id: string): number => Number(id.startsWith('primary:'));
  const compare = (a: Account<Token>, b: Account<Token>): number => {
    const alphabetic = a.id < b.id ? -1 : Number(a.id > b.id);
    if (policy === 'primary-first') return primary(b.id) - primary(a.id) || alphabetic;
    const first = usage.get(a.id);
    const second = usage.get(b.id);
    return (first?.totalTokens ?? 0) - (second?.totalTokens ?? 0) ||
      (first?.lastUsedAtMs ?? 0) - (second?.lastUsedAtMs ?? 0) ||
      alphabetic;
  };
  return available.reduce<Account<Token> | undefined>(
    (best, account) => !best || compare(account, best) < 0 ? account : best,
    undefined,
  );
}
