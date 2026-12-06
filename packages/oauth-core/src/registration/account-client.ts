import { constants, publicEncrypt, randomInt, randomUUID } from 'node:crypto';

import { xSignature, yySignature } from './signing.js';

export type AccountRegion = 'cn' | 'en';

const ACCOUNT_ORIGINS: Record<AccountRegion, string> = {
  cn: 'https://account.minimax.cn',
  en: 'https://account.minimax.io',
};

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/154.0.0.0 Safari/537.36';

/** The email-code login type. It is a string in the payload, not a number. */
const LOGIN_TYPE_EMAIL_CODE = '21';
/** The password login type; with a token and a fresh code it creates a password. */
const LOGIN_TYPE_PASSWORD = '20';
/** A throttled send still delivers the mail, so it is reported and not raised. */
const THROTTLED_SEND_CODE = 32;
/** The service asks for a captcha with this code. */
const CAPTCHA_REQUIRED_CODE = 1200063;

/** The key the bundle encrypts new passwords with. It is a protocol constant. */
const LOGIN_PUBLIC_KEY = [
  '-----BEGIN PUBLIC KEY-----',
  'MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDF5ndG2/UB4L5tbvQaNLHSoBTW',
  'DKbrNBuOmUIP23eCmC2ELMx3kppEikxTp5cV8NxUZl6ii+KLwKugioAXApzypHXb',
  'gXbq13kTKA7OCA1xtAoMdH9cltjBiFAUJlgmVjr0MuJCknhVAjWLjCVRHege+Atl',
  'gkUBUeGa9O+cWcPEwQIDAQAB',
  '-----END PUBLIC KEY-----',
].join('\n');

/**
 * The session the account service ties to one registration: the browser
 * fingerprint it signs with and the cookie jar it answers with.
 */
export interface AccountSession {
  readonly uuid: string;
  readonly deviceId: string;
  readonly cookies: Map<string, string>;
}

export interface MiniMaxAccountClientOptions {
  readonly region: AccountRegion;
  /** Replaces the account service of the region, for a test or a mirror. */
  readonly origin?: string;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly userAgent?: string;
}

/** The account service refused a request; the code is the service's own. */
export class AccountServiceError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly payload?: unknown,
  ) {
    super(message);
    this.name = 'AccountServiceError';
  }
}

/** The captcha the account service asks for is not solvable without a browser. */
export class AccountCaptchaRequiredError extends AccountServiceError {
  constructor() {
    super(CAPTCHA_REQUIRED_CODE, 'The account service asked for a captcha. Register this mailbox in a browser instead.');
    this.name = 'AccountCaptchaRequiredError';
  }
}

/**
 * The signed half of the account service.
 *
 * Every call carries the fingerprint (uuid, device id), the cookie jar of the
 * session, and the three signatures. The unsigned half (the OAuth device flow)
 * is the shared OAuth client in this package.
 */
export class MiniMaxAccountClient {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly userAgent: string;

  constructor(private readonly options: MiniMaxAccountClientOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
    this.userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
  }

  get origin(): string {
    return this.options.origin ?? ACCOUNT_ORIGINS[this.options.region];
  }

  /** A fresh browser fingerprint; the device id has to be eight digits. */
  createSession(): AccountSession {
    return {
      uuid: randomUUID(),
      deviceId: String(10_000_000 + randomInt(90_000_000)),
      cookies: new Map(),
    };
  }

  /**
   * Asks the service to send a verification code. A throttled send still
   * delivers the mail, so it is reported instead of raised.
   */
  async requestVerificationCode(
    session: AccountSession,
    email: string,
  ): Promise<'sent' | 'throttled'> {
    const payload = await this.signedRequest(session, '/v1/api/user/login/sms/send', {
      email,
      phone: '',
      randStr: '',
      ticket: '',
    });
    const code = envelopeCode(payload);
    if (code === 0) return 'sent';
    if (code === THROTTLED_SEND_CODE) return 'throttled';
    throw this.toError(code, payload, 'The verification code request failed.');
  }

  /**
   * Verifies the emailed code. This is the registration: the service creates
   * the account when the address is new and answers with a session either way.
   */
  async registerWithEmailCode(
    session: AccountSession,
    email: string,
    code: string,
  ): Promise<void> {
    const payload = await this.signedRequest(session, '/oauth2/login', {
      loginType: LOGIN_TYPE_EMAIL_CODE,
      email,
      code,
      deviceID: session.deviceId,
    });
    const code0 = envelopeCode(payload);
    if (code0 !== 0) throw this.toError(code0, payload, 'The registration failed.');
    if (!session.cookies.has('_sid')) {
      throw new AccountServiceError(-1, 'The account service did not return a session.');
    }
  }

  /**
   * Creates a password on an account that has none. The password is encrypted
   * with the bundle's key, the way the create-a-password screen does it.
   */
  async createPassword(
    session: AccountSession,
    email: string,
    password: string,
    code: string,
  ): Promise<void> {
    const payload = await this.signedRequest(session, '/oauth2/login', {
      loginType: LOGIN_TYPE_PASSWORD,
      email,
      authToken: rsaEncrypt(password),
      code,
      deviceID: session.deviceId,
    });
    const code0 = envelopeCode(payload);
    if (code0 !== 0) throw this.toError(code0, payload, 'The password could not be set.');
  }

  /**
   * Approves a device authorization from the session, which is what a browser
   * does when the operator clicks approve. The group that may authorize is
   * only reported by the read call, so that call always comes first.
   */
  async authorizeDeviceCode(session: AccountSession, userCode: string): Promise<void> {
    const info = await this.signedRequest(
      session,
      '/oauth2/device/authorize?user_code=' + encodeURIComponent(userCode) + '&app_id=3001',
      undefined,
      'GET',
    );
    const groupId = pickAuthorizableGroup(info);
    if (!groupId) {
      throw new AccountServiceError(-1, 'The account has no group that can authorize a device.');
    }
    const approved = await this.signedRequest(session, '/oauth2/device/authorize', {
      user_code: userCode,
      decision: 'approve',
      group_id: groupId,
    });
    if (!isRecord(approved) || approved.status !== 'approved') {
      throw new AccountServiceError(-1, 'The device authorization was not approved.');
    }
  }

  /**
   * One signed call: the fingerprint in the query, the session cookie, and the
   * three signatures over the body and the URL as they are sent.
   */
  private async signedRequest(
    session: AccountSession,
    path: string,
    payload?: unknown,
    method: 'GET' | 'POST' = 'POST',
  ): Promise<unknown> {
    const unixMs = this.now();
    const url = this.buildTarget(path, unixMs, session);
    const body = payload === undefined ? '' : JSON.stringify(payload);
    const pathWithQuery = url.slice(this.origin.length);
    const unixSeconds = Math.floor(unixMs / 1000);
    const headers: Record<string, string> = {
      accept: 'application/json',
      'content-type': 'application/json',
      origin: this.origin,
      referer: this.origin + '/unified-login',
      'user-agent': this.userAgent,
      'x-timestamp': String(unixSeconds),
      'x-signature': xSignature(unixSeconds, body),
      yy: yySignature(pathWithQuery, body, unixMs),
    };
    const cookie = session.cookies.get('_sid');
    if (cookie) headers.cookie = '_sid=' + cookie;
    const response = await this.fetchImpl(url, {
      method,
      headers,
      ...(method === 'POST' ? { body } : {}),
    });
    this.absorbCookies(session, response);
    const text = await response.text();
    if (!response.ok) {
      throw new AccountServiceError(
        response.status,
        'The account service answered with HTTP ' + response.status + '.',
      );
    }
    if (!text.trim()) return {};
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return text;
    }
  }

  /**
   * The query the bundle sends, in the order it sends it. The order is part
   * of the contract, because the URL digest covers it.
   */
  private buildTarget(path: string, unixMs: number, session: AccountSession): string {
    const separator = path.indexOf('?');
    const basePath = separator === -1 ? path : path.slice(0, separator);
    const existingQuery = separator === -1 ? '' : path.slice(separator + 1);
    const pairs = [
      'device_platform=web',
      'biz_id=3',
      'app_id=3001',
      'version_code=22201',
      'unix=' + unixMs,
      'os_name=Mac',
      'browser_name=chrome',
      'lang=en',
      'uuid=' + session.uuid,
      'device_id=' + session.deviceId,
      'client=web',
    ];
    const query = existingQuery ? existingQuery + '&' + pairs.join('&') : pairs.join('&');
    return this.origin + basePath + '?' + query;
  }

  private absorbCookies(session: AccountSession, response: Response): void {
    const headers = response.headers as Headers & { getSetCookie?: () => string[] };
    const cookies = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
    for (const cookie of cookies) {
      const pair = cookie.split(';')[0];
      if (!pair) continue;
      const index = pair.indexOf('=');
      if (index <= 0) continue;
      session.cookies.set(pair.slice(0, index).trim(), pair.slice(index + 1).trim());
    }
  }

  private toError(code: number | undefined, payload: unknown, summary: string): AccountServiceError {
    if (code === CAPTCHA_REQUIRED_CODE) return new AccountCaptchaRequiredError();
    const detail = readMessage(payload);
    return new AccountServiceError(
      code ?? -1,
      detail ? summary + ' ' + detail : summary,
      payload,
    );
  }
}

/** Encrypts a password the way the bundle does: PKCS#1 v1.5, base64 out. */
export function rsaEncrypt(value: string): string {
  return publicEncrypt(
    { key: LOGIN_PUBLIC_KEY, padding: constants.RSA_PKCS1_PADDING },
    Buffer.from(value, 'utf8'),
  ).toString('base64');
}

/**
 * The status the account service reports. It puts the code in a statusInfo
 * object and may also carry it at the top level.
 */
function envelopeCode(payload: unknown): number | undefined {
  if (!isRecord(payload)) return undefined;
  const info = payload.statusInfo;
  if (isRecord(info) && typeof info.code === 'number') return info.code;
  return typeof payload.code === 'number' ? payload.code : undefined;
}

function pickAuthorizableGroup(payload: unknown): string | undefined {
  if (!isRecord(payload)) return undefined;
  const groups = payload.groups;
  if (!Array.isArray(groups)) return undefined;
  let fallback: string | undefined;
  for (const group of groups) {
    if (!isRecord(group)) continue;
    const groupId = group.group_id;
    if (typeof groupId !== 'string' || !groupId) continue;
    if (!group.can_authorize) continue;
    if (group.is_default) return groupId;
    fallback ??= groupId;
  }
  return fallback;
}

function readMessage(payload: unknown): string | undefined {
  if (!isRecord(payload)) return undefined;
  for (const key of ['message', 'msg', 'error_msg', 'desc']) {
    const value = payload[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
