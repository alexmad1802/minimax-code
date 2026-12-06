import { describe, expect, it } from 'vitest';

import type { DeviceAuthorization, OAuthClient, OAuthTokenGrant } from '../../src/oauth-client.js';
import { MiniMaxAccountClient } from '../../src/registration/account-client.js';
import { registerAccount, type VerificationMailbox } from '../../src/registration/registrar.js';

const GRANT: OAuthTokenGrant = {
  accessToken: 'access-token',
  refreshToken: 'refresh-token',
  tokenType: 'Bearer',
  scopes: ['agent.default'],
  audience: 'agent-backend',
  expiresInSec: 3600,
};

const AUTHORIZATION: DeviceAuthorization = {
  deviceCode: 'device-code',
  codeVerifier: 'verifier',
  userCode: 'ABCD-1234',
  verificationUri: 'https://account.minimax.io/oauth-authorize',
  expiresInSec: 300,
  intervalSec: 3,
};

const OAUTH_CLIENT: OAuthClient = {
  startDeviceAuthorization: async () => AUTHORIZATION,
  pollDeviceToken: async () => GRANT,
  refreshToken: async () => GRANT,
  revokeToken: async () => undefined,
};

interface Recorded {
  url: string;
  method: string;
  body: string;
}

function fakeAccountService(): { fetchImpl: typeof fetch; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? init.body : '';
    calls.push({ url, method, body });
    const headers = new Headers({ 'content-type': 'application/json' });
    if (url.includes('/login/sms/send')) {
      return new Response(JSON.stringify({ code: 0 }), { status: 200, headers });
    }
    if (url.includes('/oauth2/login')) {
      headers.append('set-cookie', '_sid=session-value; Path=/');
      return new Response(JSON.stringify({ code: 0 }), { status: 200, headers });
    }
    if (url.includes('/oauth2/device/authorize')) {
      const payload =
        method === 'POST'
          ? { status: 'approved' }
          : { groups: [{ group_id: 'group-a', can_authorize: true, is_default: true }] };
      return new Response(JSON.stringify(payload), { status: 200, headers });
    }
    return new Response(JSON.stringify({ error: 'not_found' }), { status: 404, headers });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function fakeMailbox(code: string): VerificationMailbox {
  return {
    listVerificationCodes: async () => [],
    findVerificationCode: async () => code,
    close: async () => undefined,
  };
}

describe('account registration', () => {
  it('verifies the address, approves the device flow, and returns the token', async () => {
    const { fetchImpl, calls } = fakeAccountService();
    const steps: string[] = [];

    const account = await registerAccount({
      mailbox: {
        email: 'user@example.com',
        host: 'imap.example.com',
        port: 993,
        username: 'user@example.com',
        password: 'secret',
        secure: true,
        mailbox: 'INBOX',
      },
      region: 'en',
      accountClient: new MiniMaxAccountClient({ region: 'en', fetchImpl }),
      oauthClient: OAUTH_CLIENT,
      openMailbox: async () => fakeMailbox('482913'),
      onStep: (step) => steps.push(step),
      sleep: async () => undefined,
    });

    expect(account.email).toBe('user@example.com');
    expect(account.label).toBe('user');
    expect(account.grant).toEqual(GRANT);
    expect(steps).toContain('requesting the verification code');
    expect(steps).toContain('verifying the account');
    expect(steps).toContain('authorizing the device flow');

    const send = calls.find((call) => call.url.includes('/login/sms/send'));
    expect(send?.body).toContain('user@example.com');
    const login = calls.find((call) => call.url.includes('/oauth2/login'));
    expect(login?.body).toContain('"loginType":"21"');
    expect(login?.body).toContain('"code":"482913"');
    const approve = calls.find(
      (call) => call.url.includes('/oauth2/device/authorize') && call.method === 'POST',
    );
    expect(approve?.body).toContain('"decision":"approve"');
  });

  it('sets a password with a second code when one is asked for', async () => {
    const { fetchImpl, calls } = fakeAccountService();
    const codes = ['482913', '593824'];
    let index = 0;

    const account = await registerAccount({
      mailbox: {
        email: 'user@example.com',
        host: 'imap.example.com',
        port: 993,
        username: 'user@example.com',
        password: 'secret',
        secure: true,
        mailbox: 'INBOX',
      },
      region: 'en',
      password: 'a-strong-password',
      accountClient: new MiniMaxAccountClient({ region: 'en', fetchImpl }),
      oauthClient: OAUTH_CLIENT,
      openMailbox: async () => ({
        listVerificationCodes: async () => [],
        findVerificationCode: async () => codes[Math.min(index++, codes.length - 1)],
        close: async () => undefined,
      }),
      sleep: async () => undefined,
    });

    expect(account.passwordSet).toBe(true);
    const logins = calls.filter((call) => call.url.includes('/oauth2/login'));
    expect(logins).toHaveLength(2);
    expect(logins[1]?.body).toContain('"loginType":"20"');
    expect(logins[1]?.body).toContain('"authToken"');
    expect(logins[1]?.body).toContain('"code":"593824"');
  });
});
