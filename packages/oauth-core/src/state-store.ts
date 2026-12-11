import { dirname, join } from 'node:path';
import { readFile } from 'node:fs/promises';

import { prepareAuthDirectory } from './fs/owned-directory.js';
import { atomicWritePrivateFile } from './fs/atomic-write.js';
import { toPosixPermissionError } from './fs/permission-error.js';
import type { AuthBuildEnv, AuthRegion } from './contracts.js';
import type { PersistedCredentialStoreKind } from './credential-store/types.js';
import type { RefreshOwner } from './refresh-owner.js';
import { CrossProcessAuthLock } from './cross-process-lock.js';
import type { AuthNamespace } from './namespace.js';

export const AUTH_STATE_SCHEMA_VERSION = 2 as const;
export const AUTH_STATE_MIN_SUPPORTED_SCHEMA_VERSION = 1 as const;

export type AuthStatus =
  | 'anonymous'
  | 'authorizing'
  | 'authenticated'
  | 'refreshing'
  | 'scope_upgrade_required'
  | 'logging_out'
  | 'logout_pending'
  | 'expired'
  | 'error';

export interface AuthState {
  schemaVersion: typeof AUTH_STATE_SCHEMA_VERSION | typeof AUTH_STATE_MIN_SUPPORTED_SCHEMA_VERSION;
  status: AuthStatus;
  storeKind: PersistedCredentialStoreKind;
  clientId: 'mcode-public';
  scopes: string[];
  audience: 'agent-backend';
  buildEnv?: AuthBuildEnv;
  region?: AuthRegion;
  expiresAtMs?: number;
  generation: number;
  /** Non-secret fence: this generation's predecessor must never be refreshed again. */
  refresh?: { id: string; owner?: RefreshOwner };
  authorization?: {
    leaseId: string;
    leaseExpiresAtMs: number;
    userCode?: string;
    verificationUri?: string;
    verificationUriComplete?: string;
  };
}

const SENSITIVE_KEY_PATTERN =
  /access[_-]?token|refresh[_-]?token|device[_-]?code|code[_-]?verifier/iu;

function assertNoSensitiveKeys(value: unknown): void {
  if (typeof value !== 'object' || value === null) return;
  for (const [key, child] of Object.entries(value)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      throw new TypeError('Sensitive OAuth fields cannot be persisted in auth-state.json.');
    }
    assertNoSensitiveKeys(child);
  }
}

function parseState(value: unknown): AuthState {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('Invalid OAuth state.');
  }
  const state = value as Record<string, unknown>;
  const valid =
    typeof state.schemaVersion === 'number' &&
    Number.isInteger(state.schemaVersion) &&
    state.schemaVersion >= AUTH_STATE_MIN_SUPPORTED_SCHEMA_VERSION &&
    state.schemaVersion <= AUTH_STATE_SCHEMA_VERSION &&
    [
      'anonymous',
      'authorizing',
      'authenticated',
      'refreshing',
      'scope_upgrade_required',
      'logging_out',
      'logout_pending',
      'expired',
      'error',
    ].includes(state.status as string) &&
    ((state.schemaVersion === 1 &&
      (state.storeKind === 'os-keyring' || state.storeKind === 'file')) ||
      (state.schemaVersion === AUTH_STATE_SCHEMA_VERSION && state.storeKind === 'file')) &&
    state.clientId === 'mcode-public' &&
    Array.isArray(state.scopes) &&
    state.scopes.every((scope) => typeof scope === 'string') &&
    state.audience === 'agent-backend' &&
    isOptionalAuthScope(state.buildEnv, state.region) &&
    (state.expiresAtMs === undefined ||
      (typeof state.expiresAtMs === 'number' && Number.isFinite(state.expiresAtMs))) &&
    Number.isSafeInteger(state.generation) &&
    (state.generation as number) >= 0 &&
    (state.authorization === undefined || isAuthorizationLease(state.authorization)) &&
    (state.refresh === undefined || isRefreshTransaction(state.refresh));
  if (!valid) throw new TypeError('Invalid OAuth state.');
  assertNoSensitiveKeys(state);
  return state as unknown as AuthState;
}

function isOptionalAuthScope(buildEnv: unknown, region: unknown): boolean {
  if (buildEnv === undefined && region === undefined) return true;
  return (
    (buildEnv === 'dev' || buildEnv === 'test' || buildEnv === 'staging' || buildEnv === 'prod') &&
    (region === 'cn' || region === 'en')
  );
}

function isRefreshTransaction(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const transaction = value as Record<string, unknown>;
  if (typeof transaction.id !== 'string' || !transaction.id.length) return false;
  if (transaction.owner === undefined) return true;
  if (typeof transaction.owner !== 'object' || transaction.owner === null) return false;
  const owner = transaction.owner as Record<string, unknown>;
  return (
    Number.isSafeInteger(owner.pid) &&
    (owner.pid as number) > 0 &&
    Number.isSafeInteger(owner.startedAtMs) &&
    (owner.startedAtMs as number) > 0
  );
}

function isAuthorizationLease(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const lease = value as Record<string, unknown>;
  return (
    typeof lease.leaseId === 'string' &&
    lease.leaseId.length > 0 &&
    typeof lease.leaseExpiresAtMs === 'number' &&
    Number.isFinite(lease.leaseExpiresAtMs) &&
    isOptionalString(lease.userCode) &&
    isOptionalString(lease.verificationUri) &&
    isOptionalString(lease.verificationUriComplete)
  );
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string';
}

export class AuthStateStore {
  constructor(
    private readonly path: string,
    private readonly root?: string,
  ) {}

  async read(): Promise<AuthState | null> {
    let raw: string;
    try {
      if (this.root && !(await prepareAuthDirectory(dirname(this.path), { root: this.root })))
        return null;
      raw = await readFile(this.path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      // auth-state.json is read before auth.json, so a file left unreadable (for
      // example by `sudo mcode`) must offer the same local reset.
      throw toPosixPermissionError(error);
    }
    try {
      return parseState(JSON.parse(raw));
    } catch (error) {
      if (error instanceof TypeError) throw error;
      throw new TypeError('Invalid OAuth state.');
    }
  }

  async write(state: AuthState): Promise<void> {
    const validated = parseState(state);
    await atomicWritePrivateFile(this.path, `${JSON.stringify(validated, null, 2)}\n`, this.root);
  }
}

const OAUTH_POOL_ACCOUNT_ID = /^(?:primary|backup):[a-z0-9-]{1,64}$/iu;

/** Profile-local quota reset times shared by CLI processes. This file carries no OAuth credentials. */
export class OAuthAccountCooldownStore {
  private readonly path: string;
  private readonly lock: CrossProcessAuthLock;

  constructor(private readonly namespace: Pick<AuthNamespace, 'authHome' | 'namespaceHome'>) {
    this.path = join(namespace.namespaceHome, 'account-cooldowns.json');
    this.lock = new CrossProcessAuthLock(join(namespace.namespaceHome, 'account-cooldowns.lock'), {
      root: namespace.authHome,
      retries: 12,
    });
  }

  async read(): Promise<Map<string, number>> {
    try {
      if (!(await prepareAuthDirectory(dirname(this.path), { root: this.namespace.authHome }))) {
        return new Map();
      }
      const parsed: unknown = JSON.parse(await readFile(this.path, 'utf8'));
      const now = Date.now();
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return new Map();
      return new Map(
        Object.entries(parsed).filter(
          ([key, until]) => OAUTH_POOL_ACCOUNT_ID.test(key) &&
            Number.isSafeInteger(until) && until > now,
        ),
      );
    } catch (error) {
      if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT') {
        return new Map();
      }
      throw error;
    }
  }

  async record(remaining: ReadonlyMap<string, number>): Promise<void> {
    if (remaining.size === 0) return;
    await this.lock.withLock(async () => {
      const current = await this.read();
      for (const [id, until] of remaining) {
        current.set(id, Math.max(until, current.get(id) ?? 0));
      }
      await this.write(current);
    });
  }

  async clear(id: string): Promise<void> {
    if (!(await this.read()).has(id)) return;
    await this.lock.withLock(async () => {
      const current = await this.read();
      if (current.delete(id)) await this.write(current);
    });
  }

  private write(current: ReadonlyMap<string, number>): Promise<void> {
    return atomicWritePrivateFile(
      this.path,
      JSON.stringify(Object.fromEntries(current)),
      this.namespace.authHome,
    );
  }
}

export const DEFAULT_OAUTH_USAGE_WINDOW_MS = 24 * 60 * 60 * 1000;
export const OAUTH_USAGE_RETENTION_MS = 7 * DEFAULT_OAUTH_USAGE_WINDOW_MS;

export interface OAuthAccountTokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
}

export interface OAuthAccountUsage extends OAuthAccountTokenUsage {
  readonly requests: number;
  readonly windowStartedAtMs: number;
  readonly lastUsedAtMs: number;
}

// Each row represents one completed attempt. Quota rejections have zero tokens.
type UsageEvent = [atMs: number, inputTokens: number, outputTokens: number, totalTokens: number];

interface UsageHistory {
  lastUsedAtMs: number;
  events: UsageEvent[];
}

/** Rolling, profile-local usage, with no request content or credentials. */
export class OAuthAccountUsageStore {
  private readonly path: string;
  private readonly lock: CrossProcessAuthLock;

  constructor(private readonly namespace: Pick<AuthNamespace, 'authHome' | 'namespaceHome'>) {
    this.path = join(namespace.namespaceHome, 'account-usage.json');
    this.lock = new CrossProcessAuthLock(join(namespace.namespaceHome, 'account-usage.lock'), {
      root: namespace.authHome,
    });
  }

  async read(windowMs = DEFAULT_OAUTH_USAGE_WINDOW_MS, now = Date.now()): Promise<Map<string, OAuthAccountUsage>> {
    if (!Number.isSafeInteger(windowMs) || windowMs < 1 || windowMs > OAUTH_USAGE_RETENTION_MS) {
      throw new RangeError('MiniMax OAuth usage window must be between 1 ms and 7 days.');
    }
    const windowStartedAtMs = Math.max(0, now - windowMs);
    const result = new Map<string, OAuthAccountUsage>();
    for (const [id, { lastUsedAtMs, events }] of await this.readHistory()) {
      let requests = 0;
      let inputTokens = 0;
      let outputTokens = 0;
      let totalTokens = 0;
      for (const [atMs, input, output, total] of events) {
        if (atMs <= windowStartedAtMs || atMs > now) continue;
        requests += 1;
        inputTokens += input;
        outputTokens += output;
        totalTokens += total;
      }
      result.set(id, { requests, inputTokens, outputTokens, totalTokens, windowStartedAtMs, lastUsedAtMs });
    }
    return result;
  }

  async record(id: string, usage?: OAuthAccountTokenUsage, atMs = Date.now()): Promise<void> {
    const event: UsageEvent = [atMs, usage?.inputTokens ?? 0, usage?.outputTokens ?? 0, usage?.totalTokens ?? 0];
    if (!OAUTH_POOL_ACCOUNT_ID.test(id) || !isUsageEvent(event)) {
      throw new TypeError('Invalid MiniMax OAuth usage entry.');
    }
    await this.lock.withLock(async () => {
      const current = await this.readHistory();
      const account = current.get(id) ?? { lastUsedAtMs: 0, events: [] };
      account.lastUsedAtMs = Math.max(atMs, account.lastUsedAtMs);
      account.events.push(event);
      // Preserve recording order when two completions have the same timestamp.
      current.delete(id);
      current.set(id, account);
      const cutoff = Math.max(Date.now(), atMs) - OAUTH_USAGE_RETENTION_MS;
      for (const history of current.values()) {
        history.events = history.events.filter(([time]) => time > cutoff);
      }
      await this.write(current);
    });
  }

  async clear(id: string): Promise<void> {
    if (!(await this.readHistory()).has(id)) return;
    await this.lock.withLock(async () => {
      const current = await this.readHistory();
      if (current.delete(id)) await this.write(current);
    });
  }

  private async readHistory(): Promise<Map<string, UsageHistory>> {
    try {
      if (!(await prepareAuthDirectory(dirname(this.path), { root: this.namespace.authHome }))) {
        return new Map();
      }
      const parsed = JSON.parse(await readFile(this.path, 'utf8')) as {
        version?: number;
        accounts?: Record<string, UsageHistory>;
      } | null;
      if (parsed?.version !== 1 || !parsed.accounts || typeof parsed.accounts !== 'object' ||
          Array.isArray(parsed.accounts)) {
        throw new TypeError('Unsupported MiniMax OAuth usage file.');
      }
      const result = new Map<string, UsageHistory>();
      for (const [id, history] of Object.entries(parsed.accounts)) {
        if (!OAUTH_POOL_ACCOUNT_ID.test(id) || !history || !isUsageNumber(history.lastUsedAtMs) ||
            !Array.isArray(history.events) || !history.events.every(isUsageEvent)) {
          throw new TypeError('Invalid MiniMax OAuth usage history.');
        }
        result.set(id, { lastUsedAtMs: history.lastUsedAtMs, events: history.events });
      }
      return result;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Map();
      throw error;
    }
  }

  private write(current: ReadonlyMap<string, UsageHistory>): Promise<void> {
    return atomicWritePrivateFile(
      this.path,
      JSON.stringify({ version: 1, accounts: Object.fromEntries(current) }),
      this.namespace.authHome,
    );
  }
}

function isUsageNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isUsageEvent(value: unknown): value is UsageEvent {
  return Array.isArray(value) && value.length === 4 && value.every(isUsageNumber);
}
