import type { OAuthClient, OAuthTokenGrant } from '../oauth-client.js';
import {
  MiniMaxAccountClient,
  type AccountRegion,
  type AccountSession,
} from './account-client.js';
import { ImapMailbox } from './imap-client.js';
import {
  defaultImapHost,
  mailboxLabelFromEmail,
  type MailboxDefinition,
} from './mailbox.js';
import { WebmailMailbox } from './webmail-client.js';

/**
 * The part of a mailbox the registration reads: the verification codes it
 * holds, and a way to close the connection.
 */
export interface VerificationMailbox {
  listVerificationCodes(options?: { since?: Date; limit?: number }): Promise<string[]>;
  findVerificationCode(options?: {
    since?: Date;
    exclude?: ReadonlySet<string>;
  }): Promise<string | undefined>;
  close(): Promise<void>;
}

export interface RegisterAccountOptions {
  readonly mailbox: MailboxDefinition;
  readonly region: AccountRegion;
  /** Set on the new account; a fresh code is requested for it. */
  readonly password?: string;
  /** How long the whole registration may take. */
  readonly codeTimeoutMs?: number;
  /** How long one sent code is waited for before the send is repeated. */
  readonly codeAttemptMs?: number;
  readonly pollIntervalMs?: number;
  readonly fetchImpl?: typeof fetch;
  /** Replaces the account service of the region, for a test or a mirror. */
  readonly origin?: string;
  readonly sleep?: (durationMs: number) => Promise<void>;
  readonly now?: () => number;
  readonly accountClient?: MiniMaxAccountClient;
  readonly oauthClient?: OAuthClient;
  readonly openMailbox?: (mailbox: MailboxDefinition) => Promise<VerificationMailbox>;
  readonly onStep?: (step: string) => void;
}

export interface RegisteredAccount {
  readonly email: string;
  readonly label: string;
  readonly grant: OAuthTokenGrant;
  readonly passwordSet: boolean;
}

const DEFAULT_CODE_TIMEOUT_MS = 300_000;
const DEFAULT_CODE_ATTEMPT_MS = 60_000;
const DEFAULT_POLL_INTERVAL_MS = 5_000;
/** How many earlier messages are read to learn which codes are already spent. */
const SPENT_CODE_SCAN_LIMIT = 25;

/**
 * Registers one MiniMax account and returns the token that authorizes it.
 *
 * The steps are the ones a person performs: ask for a code, read it from the
 * mailbox, verify it (which creates the account), and approve the device
 * authorization the OAuth client started. Nothing here needs a browser.
 */
export async function registerAccount(
  options: RegisterAccountOptions,
): Promise<RegisteredAccount> {
  const step = options.onStep ?? ((): void => undefined);
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((durationMs: number) => new Promise((r) => setTimeout(r, durationMs)));
  const accountClient =
    options.accountClient ??
    new MiniMaxAccountClient({
      region: options.region,
      ...(options.origin ? { origin: options.origin } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.now ? { now: options.now } : {}),
    });
  if (!options.oauthClient) {
    throw new Error('The registration needs an OAuth client to authorize the device flow.');
  }
  const openMailbox = options.openMailbox ?? defaultOpenMailbox;
  const session = accountClient.createSession();
  const mailbox = await openMailbox(options.mailbox);
  try {
    // Codes that were already in the mailbox belong to earlier runs and are
    // refused by the service, so they are collected before the first send.
    const spent = new Set(await mailbox.listVerificationCodes({ limit: SPENT_CODE_SCAN_LIMIT }));
    step('requesting the verification code');
    const code = await obtainCode({
      accountClient,
      session,
      mailbox,
      email: options.mailbox.email,
      exclude: spent,
      timeoutMs: options.codeTimeoutMs ?? DEFAULT_CODE_TIMEOUT_MS,
      attemptMs: options.codeAttemptMs ?? DEFAULT_CODE_ATTEMPT_MS,
      pollIntervalMs: options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
      sleep,
      now,
    });
    spent.add(code);
    step('verifying the account');
    await accountClient.registerWithEmailCode(session, options.mailbox.email, code);
    let passwordSet = false;
    if (options.password) {
      step('setting the password');
      const passwordCode = await obtainCode({
        accountClient,
        session,
        mailbox,
        email: options.mailbox.email,
        exclude: spent,
        timeoutMs: options.codeTimeoutMs ?? DEFAULT_CODE_TIMEOUT_MS,
        attemptMs: options.codeAttemptMs ?? DEFAULT_CODE_ATTEMPT_MS,
        pollIntervalMs: options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
        sleep,
        now,
      });
      spent.add(passwordCode);
      await accountClient.createPassword(
        session,
        options.mailbox.email,
        options.password,
        passwordCode,
      );
      passwordSet = true;
    }
    step('authorizing the device flow');
    const grant = await mintToken(options.oauthClient, accountClient, session);
    return {
      email: options.mailbox.email,
      label: mailboxLabelFromEmail(options.mailbox.email),
      grant,
      passwordSet,
    };
  } finally {
    await mailbox.close().catch(() => undefined);
  }
}

async function obtainCode(input: {
  accountClient: MiniMaxAccountClient;
  session: AccountSession;
  mailbox: VerificationMailbox;
  email: string;
  exclude: Set<string>;
  timeoutMs: number;
  attemptMs: number;
  pollIntervalMs: number;
  sleep: (durationMs: number) => Promise<void>;
  now: () => number;
}): Promise<string> {
  const deadline = input.now() + input.timeoutMs;
  for (;;) {
    // A throttled send still delivers the mail, so the mailbox decides; any
    // other refusal is raised, because waiting does not fix it.
    await input.accountClient.requestVerificationCode(input.session, input.email);
    const attemptDeadline = Math.min(input.now() + input.attemptMs, deadline);
    for (;;) {
      const code = await input.mailbox.findVerificationCode({ exclude: input.exclude });
      if (code) return code;
      if (input.now() >= attemptDeadline) break;
      await input.sleep(input.pollIntervalMs);
    }
    if (input.now() >= deadline) {
      throw new Error('No verification code arrived for ' + input.email + '.');
    }
  }
}

/**
 * Runs the device flow the OAuth client started and approves it from the
 * registered session, which is what a browser does when it shows the
 * confirmation page.
 */
async function mintToken(
  oauthClient: OAuthClient,
  accountClient: MiniMaxAccountClient,
  session: AccountSession,
): Promise<OAuthTokenGrant> {
  const authorization = await oauthClient.startDeviceAuthorization();
  await accountClient.authorizeDeviceCode(session, authorization.userCode);
  return oauthClient.pollDeviceToken(authorization);
}

async function defaultOpenMailbox(mailbox: MailboxDefinition): Promise<VerificationMailbox> {
  // A mailbox without an IMAP host is read through the panel of the provider.
  const useWebmail = mailbox.source === 'webmail' || (!mailbox.source && !mailbox.host);
  if (useWebmail) {
    return WebmailMailbox.open({
      email: mailbox.email,
      password: mailbox.password,
      ...(mailbox.origin ? { origin: mailbox.origin } : {}),
    });
  }
  return ImapMailbox.open({
    host: mailbox.host ?? defaultImapHost(mailbox.email),
    port: mailbox.port,
    username: mailbox.username,
    password: mailbox.password,
    secure: mailbox.secure,
    mailbox: mailbox.mailbox,
    ...(mailbox.ca ? { ca: mailbox.ca } : {}),
    ...(mailbox.rejectUnauthorized === undefined
      ? {}
      : { rejectUnauthorized: mailbox.rejectUnauthorized }),
  });
}
