import { describe, expect, it } from 'vitest';

import { WebmailMailbox } from '../../src/registration/webmail-client.js';

interface Call {
  url: string;
  method: string;
  body?: string;
  cookie?: string;
}

function fakePanel(
  messages: Array<{ id: string; subject: string; from: string; body: string }>,
): { fetchImpl: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({
      url,
      method,
      body: typeof init?.body === 'string' ? init.body : undefined,
      cookie: (init?.headers as Record<string, string> | undefined)?.cookie,
    });
    const json = (payload: unknown, cookies: string[] = []) => {
      const headers = new Headers({ 'content-type': 'application/json' });
      for (const cookie of cookies) headers.append('set-cookie', cookie);
      return new Response(JSON.stringify(payload), { status: 200, headers });
    };
    if (url.endsWith('/webmail/login/') && method === 'GET') {
      return new Response(
        '<form><input type="hidden" name="csrfmiddlewaretoken" value="token-value"></form>',
        { status: 200, headers: { 'content-type': 'text/html' } },
      );
    }
    if (url.endsWith('/webmail/login/') && method === 'POST') {
      return json(
        { success: true },
        ['webmail_sid=session-value; Path=/; HttpOnly', 'sessionid=session-id; Path=/'],
      );
    }
    if (url.includes('/webmail/api/emails?')) {
      return json({
        success: true,
        emails: messages.map((message) => ({
          id: message.id,
          subject: message.subject,
          from: message.from,
        })),
      });
    }
    const message = messages.find((entry) => url.includes('/webmail/api/emails/' + entry.id + '/'));
    if (message) return json({ success: true, subject: message.subject, body: message.body });
    return json({ success: false });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

describe('webmail panel reader', () => {
  it('signs in, lists the inbox and reads the verification code', async () => {
    const { fetchImpl, calls } = fakePanel([
      {
        id: '42',
        subject: 'Your verification code',
        from: 'no-reply@minimax.io',
        body: '<p>Your verification code is: 482913</p>',
      },
    ]);
    const mailbox = await WebmailMailbox.open({
      email: 'first@example.com',
      password: 'secret',
      origin: 'https://panel.invalid',
      fetchImpl,
    });

    await expect(mailbox.findVerificationCode()).resolves.toBe('482913');

    const login = calls.find((call) => call.method === 'POST');
    expect(login?.body).toContain('email=first%40example.com');
    expect(login?.body).toContain('csrfmiddlewaretoken=token-value');
    const list = calls.find((call) => call.url.includes('/webmail/api/emails?'));
    expect(list?.cookie).toContain('webmail_sid=session-value');
  });

  it('skips a code that was already spent', async () => {
    const { fetchImpl } = fakePanel([
      { id: '1', subject: 'old', from: 'a@b.c', body: 'Your verification code is: 111111' },
      { id: '2', subject: 'new', from: 'a@b.c', body: 'Your verification code is: 222222' },
    ]);
    const mailbox = await WebmailMailbox.open({
      email: 'first@example.com',
      password: 'secret',
      origin: 'https://panel.invalid',
      fetchImpl,
    });

    await expect(mailbox.findVerificationCode({ exclude: new Set(['111111']) })).resolves.toBe(
      '222222',
    );
  });

  it('reports a refused login', async () => {
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if ((init?.method ?? 'GET') === 'GET') {
        return new Response(
          '<form><input type="hidden" name="csrfmiddlewaretoken" value="token-value"></form>',
          { status: 200, headers: { 'content-type': 'text/html' } },
        );
      }
      return new Response('nope', { status: 200, headers: { 'content-type': 'text/html' } });
    }) as typeof fetch;

    await expect(
      WebmailMailbox.open({
        email: 'first@example.com',
        password: 'wrong',
        origin: 'https://panel.invalid',
        fetchImpl,
      }),
    ).rejects.toThrow(/refused the login/);
  });
});
