import type { StreamFn } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, AssistantMessageEventStream } from '@earendil-works/pi-ai';
import type {
  LLMCallFailure,
  LLMCallLease,
  LLMCallLifecycle,
  LLMCallRetryDecision,
} from '@mavis/agent-core/pi-turn-runner';

import { normalizeLLMError, toLLMMetricErrorKind } from '@mavis/shared/llm-error-classifier';
import { FAILOVER_DEFAULT_COOLDOWN_MS, failureEvidence, resetsAtMs } from '../byok-keys/failure-rules.js';
import type { LocalModelResolverLogger, ManagedOAuthAccounts } from '../contracts.js';
import { selectAccount } from './account-selection.js';

interface FailoverOptions {
  readonly accounts: ManagedOAuthAccounts;
  readonly primaryId: string;
  readonly isCurrentLogin: () => boolean;
  readonly origin: string;
  readonly fetch: typeof fetch;
  readonly logger?: LocalModelResolverLogger;
}

interface SelectedAccount {
  readonly id: string;
  readonly fetch?: typeof fetch;
}

const POOL_EXHAUSTED = 'MiniMax Token Plan credits exhausted or quota reached for all available OAuth accounts. Wait for a reset or add an account.';

/** Scoped to one model resolver and shared by its requests. */
export class ManagedOAuthFailover {
  private readonly restUntil = new Map<string, number>();

  lifecycle(options: FailoverOptions): LLMCallLifecycle {
    return {
      open: async ({ signal }) => {
        const [stored, usage] = await Promise.all([
          options.accounts.cooldowns?.read().catch(() => undefined),
          options.accounts.usage?.read().catch(() => {
            options.logger?.warn({}, 'Could not read MiniMax OAuth pool usage');
            return undefined;
          }),
        ]);
        const lease = new ManagedOAuthLease(options, this.restUntil, stored, usage, signal);
        await lease.selectAccount();
        return lease;
      },
    };
  }
}

class ManagedOAuthLease implements LLMCallLease {
  private current: SelectedAccount | undefined;
  private readonly tried = new Set<string>();
  private readonly changedCooldowns = new Map<string, number>();

  constructor(
    private readonly options: FailoverOptions,
    private readonly restUntil: Map<string, number>,
    private readonly storedCooldowns: ReadonlyMap<string, number> | undefined,
    private readonly usage: Awaited<ReturnType<NonNullable<ManagedOAuthAccounts['usage']>['read']>> | undefined,
    readonly signal: AbortSignal,
  ) {}

  async selectAccount(): Promise<void> {
    this.current = await this.nextAccount();
    if (!this.current) {
      throw new Error(POOL_EXHAUSTED);
    }
  }

  wrapAttempt(inner: StreamFn): StreamFn {
    return async (model, context, options) => {
      this.signal.throwIfAborted();
      this.assertCurrentLogin();
      const current = this.current!;
      let response: LLMCallFailure['response'];
      let thrown: unknown;
      const stream = await inner(model, context, {
        ...options,
        ...(current.fetch ? { fetch: current.fetch } : {}),
        onResponse: async (value, responseModel) => {
          response = value;
          await options?.onResponse?.(value, responseModel);
        },
        onProviderError: (error, responseModel) => {
          thrown = error;
          options?.onProviderError?.(error, responseModel);
        },
      });
      return this.trackUsage(stream, async (final, error) => {
        if (final?.stopReason === 'aborted') return;
        if (final && final.stopReason !== 'error') {
          await this.recordUsage(current.id, final);
        } else {
          await this.noteQuotaFailure(current.id, { final, response, thrown: error ?? thrown });
        }
      });
    };
  }

  async classifyFailure(failure: LLMCallFailure): Promise<LLMCallRetryDecision | undefined> {
    if (!this.current) return undefined;
    const kind = await this.noteQuotaFailure(this.current.id, failure);
    if (!kind) return undefined;
    const next = await this.nextAccount();
    if (!next) throw new Error(POOL_EXHAUSTED);
    this.current = next;
    return { kind: 'retry', errorKind: kind, credentialFailover: true };
  }

  private async noteQuotaFailure(id: string, failure: LLMCallFailure) {
    const kind = failure.errorKind ?? toLLMMetricErrorKind(normalizeLLMError({
      raw: failure.thrown,
      errorMessage: failure.final?.errorMessage,
      statusCode: failure.response?.status,
    }).facts);
    if (kind !== 'credits_exhausted' && kind !== 'usage_limit') return undefined;
    if (this.changedCooldowns.has(id)) return kind;
    const now = Date.now();
    const cooldown = kind === 'credits_exhausted'
      ? FAILOVER_DEFAULT_COOLDOWN_MS.credit
      : FAILOVER_DEFAULT_COOLDOWN_MS.quota;
    const until = resetsAtMs(failureEvidence(failure), now) ?? now + cooldown;
    const latest = Math.max(until, this.restUntil.get(id) ?? 0);
    this.restUntil.set(id, latest);
    this.changedCooldowns.set(id, latest);
    this.options.logger?.info({ ...this.accountSlot(id), reason: 'cooldown', resetAtMs: latest }, 'MiniMax OAuth account resting');
    await this.recordUsage(id);
    return kind;
  }

  private async recordUsage(id: string, final?: AssistantMessage): Promise<void> {
    const usage = final?.usage;
    await this.options.accounts.usage?.record(id, usage ? {
      inputTokens: usage.input,
      outputTokens: usage.output,
      totalTokens: usage.totalTokens,
    } : undefined).catch(() => {
      this.options.logger?.warn({}, 'Could not record MiniMax OAuth pool usage');
    });
  }

  private trackUsage(
    source: AssistantMessageEventStream,
    record: (final?: AssistantMessage, error?: unknown) => Promise<void>,
  ): AssistantMessageEventStream {
    let writing: Promise<void> | undefined;
    const settle = (final?: AssistantMessage, error?: unknown): Promise<void> => {
      writing ??= record(final, error);
      return writing;
    };
    return {
      async *[Symbol.asyncIterator]() {
        try {
          for await (const event of source) {
            if (event.type === 'done') await settle(event.message);
            if (event.type === 'error') await settle(event.error);
            yield event;
          }
        } catch (error) {
          await settle(undefined, error);
          throw error;
        }
      },
      async result() {
        const final = await source.result().catch(async (error: unknown) => {
          await settle(undefined, error);
          throw error;
        });
        await settle(final);
        return final;
      },
    } as unknown as AssistantMessageEventStream;
  }

  async close(): Promise<void> {
    const store = this.options.accounts.cooldowns;
    if (!store || this.changedCooldowns.size === 0) return;
    try {
      await store.record(this.changedCooldowns);
    } catch {
      return; // Keep unpublished cooldowns available to this process.
    }
    for (const [id, until] of this.changedCooldowns) {
      if (this.restUntil.get(id) === until) this.restUntil.delete(id);
    }
  }

  private async nextAccount(): Promise<SelectedAccount | undefined> {
    this.signal.throwIfAborted();
    this.assertCurrentLogin();
    const primary = `primary:${this.options.primaryId}`;
    const policy = this.options.accounts.policy ?? 'even';
    const accounts = [
      { id: primary, token: undefined },
      ...this.options.accounts.backups.map((account) => ({
        id: `backup:${account.id}`, token: () => account.getAccessToken(),
      })),
    ];
    while (this.tried.size < accounts.length) {
      const now = Date.now();
      const eligible = accounts.filter(({ id }) => !this.tried.has(id));
      const cooldowns = new Map(this.storedCooldowns);
      for (const [id, until] of this.restUntil) {
        if (until <= now) this.restUntil.delete(id);
        else cooldowns.set(id, Math.max(until, cooldowns.get(id) ?? 0));
      }
      const selected = selectAccount(eligible, this.usage ?? new Map(), cooldowns, now, policy, !this.current);
      if (!selected) return undefined;
      const { id } = selected;
      this.tried.add(id);
      const token = await selected.token?.().catch(() => undefined);
      this.signal.throwIfAborted();
      this.assertCurrentLogin();
      if (id !== primary && !token) continue;
      if ((this.restUntil.get(id) ?? 0) > Date.now()) continue;
      const reason = this.current ? 'cooldown'
        : id === primary && (policy === 'primary-first' || accounts.length === 1) ? 'primary'
          : policy === 'primary-first' ? 'primary-first'
            : policy === 'even' ? 'round-robin' : 'least-used';
      this.options.logger?.info({ ...this.accountSlot(id), reason }, 'Selected MiniMax OAuth account');
      return { id, ...(token ? { fetch: this.authorize(token) } : {}) };
    }
    return undefined;
  }

  private accountSlot(id: string): { accountSlot: number } {
    const index = this.options.accounts.backups.findIndex((account) => `backup:${account.id}` === id);
    return { accountSlot: index + 1 };
  }

  private assertCurrentLogin(): void {
    if (!this.options.isCurrentLogin()) {
      throw new Error('MiniMax authentication session changed. Retry with the current account.');
    }
  }

  private authorize(token: string): typeof fetch {
    return async (request, init) => {
      this.signal.throwIfAborted();
      this.assertCurrentLogin();
      const url = new URL(request instanceof Request ? request.url : request);
      if (url.origin !== this.options.origin || url.username || url.password) {
        throw new Error('MiniMax OAuth backup accounts require a trusted model endpoint.');
      }
      const headers = new Headers(request instanceof Request ? request.headers : undefined);
      new Headers(init?.headers).forEach((value, name) => headers.set(name, value));
      headers.set('Authorization', `Bearer ${token}`);
      return this.options.fetch(request, { ...init, headers, redirect: 'error' });
    };
  }
}
