import { describe, expect, it } from 'vitest';

import {
  AccountCaptchaRequiredError,
  AccountServiceError,
  MiniMaxAccountClient,
} from '../../src/registration/account-client.js';
import { xSignature, yySignature } from '../../src/registration/signing.js';

interface Recorded {
  url: string;
  init: RequestInit;
}

function jsonResponse(payload: unknown, cookies: string[] = []): Response {
  const headers = new Headers({ 'content-type': 'application/json' });
  for (const cookie of cookies) headers.append('set-cookie', cookie);
  return new Response(JSON.stringify(payload), { status: 200, headers });
}

function recorder(handler: (url: string, init: RequestInit) => Response): {
  fetchImpl: typeof fetch;
  calls: Recorded[];
} {
  const calls: Recorded[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    return handler(url, init ?? {});
  }) as typeof fetch;
  return { fetchImpl, calls };
}

describe('MiniMax account service client', () => {
  it('signs the request and keeps the query order of the protocol', async () => {
    const { fetchImpl, calls } = recorder(() => jsonResponse({ statusInfo: { code: 0 } }));
    const client = new MiniMaxAccountClient({ region: 'en', now: () => 1750000000123, fetchImpl });
    const session = client.createSession();

    await client.requestVerificationCode(session, 'user@example.com');

    const call = calls[0];
    const url = new URL(call.url);
    expect(url.origin).toBe('https://account.minimax.io');
    expect(url.pathname).toBe('/v1/api/user/login/sms/send');
    expect(url.search).toContain(
      'device_platform=web&biz_id=3&app_id=3001&version_code=22201&unix=1750000000123',
    );
    expect(url.search).toContain('device_id=' + session.deviceId);
    expect(url.search.endsWith('&client=web')).toBe(true);

    const headers = call.init.headers as Record<string, string>;
    const body = String(call.init.body);
    expect(headers['x-timestamp']).toBe('1750000000');
    expect(headers['x-signature']).toBe(xSignature(1750000000, body));
    expect(headers.yy).toBe(yySignature(url.pathname + url.search, body, 1750000000123));
    expect(JSON.parse(body)).toEqual({
      email: 'user@example.com',
      phone: '',
      randStr: '',
      ticket: '',
    });
  });

  it('keeps the session the verification answers with', async () => {
    const { fetchImpl } = recorder(() =>
      jsonResponse({ code: 0 }, ['_sid=session-value; Path=/; HttpOnly']),
    );
    const client = new MiniMaxAccountClient({ region: 'en', fetchImpl });
    const session = client.createSession();

    await client.registerWithEmailCode(session, 'user@example.com', '482913');

    expect(session.cookies.get('_sid')).toBe('session-value');
  });

  it('reads the status the account service puts in statusInfo', async () => {
    const { fetchImpl } = recorder(() => jsonResponse({ statusInfo: { code: 0, message: 'Success' } }));
    const client = new MiniMaxAccountClient({ region: 'en', fetchImpl });
    const session = client.createSession();

    await expect(client.requestVerificationCode(session, 'user@example.com')).resolves.toBe('sent');
  });

  it('reports a throttled send without failing', async () => {
    const { fetchImpl } = recorder(() => jsonResponse({ statusInfo: { code: 32 } }));
    const client = new MiniMaxAccountClient({ region: 'en', fetchImpl });
    const session = client.createSession();

    await expect(client.requestVerificationCode(session, 'user@example.com')).resolves.toBe(
      'throttled',
    );
  });

  it('raises a captcha error when the service asks for one', async () => {
    const { fetchImpl } = recorder(() => jsonResponse({ statusInfo: { code: 1200063 } }));
    const client = new MiniMaxAccountClient({ region: 'en', fetchImpl });
    const session = client.createSession();

    await expect(client.requestVerificationCode(session, 'user@example.com')).rejects.toBeInstanceOf(
      AccountCaptchaRequiredError,
    );
  });

  it('raises the service error when the registration is refused', async () => {
    const { fetchImpl } = recorder(() => jsonResponse({ statusInfo: { code: 1200001, message: 'code incorrect' } }));
    const client = new MiniMaxAccountClient({ region: 'en', fetchImpl });
    const session = client.createSession();

    await expect(
      client.registerWithEmailCode(session, 'user@example.com', '000000'),
    ).rejects.toBeInstanceOf(AccountServiceError);
  });

  it('approves the device authorization with the default group', async () => {
    const { fetchImpl, calls } = recorder((url) => {
      if (url.includes('user_code=')) {
        return jsonResponse({
          groups: [
            { group_id: 'group-b', can_authorize: true },
            { group_id: 'group-a', can_authorize: true, is_default: true },
          ],
        });
      }
      return jsonResponse({ status: 'approved' });
    });
    const client = new MiniMaxAccountClient({ region: 'en', fetchImpl });
    const session = client.createSession();

    await client.authorizeDeviceCode(session, 'ABCD-1234');

    expect(calls).toHaveLength(2);
    expect(calls[0].url).toContain('user_code=ABCD-1234');
    expect(calls[0].url).toContain('app_id=3001');
    expect(String(calls[1].init.body)).toContain('"decision":"approve"');
    expect(String(calls[1].init.body)).toContain('"group_id":"group-a"');
  });
});
