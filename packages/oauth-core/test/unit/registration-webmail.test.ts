import { describe, expect, it } from 'vitest';

import { WebmailMailbox } from '../../src/registration/webmail-client.js';

interface Call {
  url: string;
  method: string;
  body?: string;
  cookie?: string;
  contentType?: string;
}

function fakePanel(messages: Array<{ id: string; subject: string; from: string; body: string }>): {
  fetchImpl: typeof fetch;
  calls: Call[];
} {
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
      return json({ success: true }, [
        'webmail_sid=session-value; Path=/; HttpOnly',
        'sessionid=session-id; Path=/',
      ]);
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
    if (message)
      return json({
        success: true,
        subject: message.subject,
        body: message.body,
      });
    return json({ success: false });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function loginPage(): Response {
  return new Response('<input name="csrfmiddlewaretoken" value="csrf-value">', {
    headers: { 'set-cookie': 'csrftoken=csrf-cookie; Path=/' },
  });
}

function loginSuccess(): Response {
  return new Response('{}', {
    headers: { 'set-cookie': 'webmail_sid=session-value; Path=/' },
  });
}

function scriptedPanel(responses: Response[]): {
  fetchImpl: typeof fetch;
  calls: Call[];
} {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    calls.push({
      url: String(input),
      method: init?.method ?? 'GET',
      body: typeof init?.body === 'string' ? init.body : undefined,
      cookie: headers.get('cookie') ?? undefined,
      contentType: headers.get('content-type') ?? undefined,
    });
    const response = responses.shift();
    if (!response) throw new Error('Unexpected panel request.');
    return response;
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const mailboxOptions = {
  email: 'first@example.com',
  password: 'synthetic-secret',
  origin: 'https://panel.invalid',
};

describe('webmail redirects and response validation', () => {
  it.each([302, 307, 308])(
    'rejects a cross-origin %i before forwarding login credentials',
    async (status) => {
      const redirect = new Response('discard this body', {
        status,
        headers: {
          location: 'https://other.invalid/collect?private=synthetic-secret',
        },
      });
      const { fetchImpl, calls } = scriptedPanel([loginPage(), redirect]);
      await expect(WebmailMailbox.open({ ...mailboxOptions, fetchImpl })).rejects.toThrow(
        'The webmail panel redirected outside its configured origin.',
      );
      expect(calls).toHaveLength(2);
      expect(calls.every((call) => call.url.startsWith(mailboxOptions.origin))).toBe(true);
      expect(calls[1]?.cookie).toContain('csrftoken=csrf-cookie');
      expect(calls[1]?.body).toContain('password=synthetic-secret');
      expect(redirect.bodyUsed).toBe(true);
    },
  );

  it.each([
    'http://panel.invalid/collect',
    'https://panel.invalid:444/collect',
    'https://user:synthetic-secret@panel.invalid/collect',
    '//other.invalid/collect',
    'file:///tmp/collect',
  ])('rejects an unsafe redirect destination %s', async (location) => {
    const { fetchImpl, calls } = scriptedPanel([
      loginPage(),
      new Response(null, { status: 302, headers: { location } }),
    ]);
    await expect(WebmailMailbox.open({ ...mailboxOptions, fetchImpl })).rejects.toThrow(
      /configured origin/,
    );
    expect(calls).toHaveLength(2);
  });

  it('keeps cookies set by a same-origin 302 and changes POST to GET', async () => {
    const { fetchImpl, calls } = scriptedPanel([
      loginPage(),
      new Response(null, {
        status: 302,
        headers: {
          location: '/webmail/',
          'set-cookie': 'webmail_sid=redirect-session; Path=/',
        },
      }),
      new Response('Inbox'),
    ]);
    const mailbox = await WebmailMailbox.open({ ...mailboxOptions, fetchImpl });
    expect(calls[2]).toMatchObject({
      url: 'https://panel.invalid/webmail/',
      method: 'GET',
      body: undefined,
      contentType: undefined,
    });
    expect(calls[2]?.cookie).toContain('webmail_sid=redirect-session');
    expect(calls[2]?.cookie).toContain('csrftoken=csrf-cookie');
    await mailbox.close();
  });

  it.each([307, 308])('preserves POST only for a same-origin %i', async (status) => {
    const { fetchImpl, calls } = scriptedPanel([
      loginPage(),
      new Response(null, {
        status,
        headers: { location: '/webmail/session/' },
      }),
      loginSuccess(),
    ]);
    await WebmailMailbox.open({ ...mailboxOptions, fetchImpl });
    expect(calls[2]?.method).toBe('POST');
    expect(calls[2]?.body).toBe(calls[1]?.body);
    expect(calls[2]?.contentType).toBe('application/x-www-form-urlencoded');
  });

  it('bounds a redirect loop', async () => {
    const { fetchImpl, calls } = scriptedPanel(
      Array.from(
        { length: 6 },
        () =>
          new Response(null, {
            status: 302,
            headers: { location: '/webmail/login/' },
          }),
      ),
    );
    await expect(WebmailMailbox.open({ ...mailboxOptions, fetchImpl })).rejects.toThrow(
      /too many times/,
    );
    expect(calls).toHaveLength(6);
  });

  it.each([401, 403, 429, 500])('reports HTTP %i during login', async (status) => {
    const { fetchImpl, calls } = scriptedPanel([new Response('private diagnostic', { status })]);
    await expect(WebmailMailbox.open({ ...mailboxOptions, fetchImpl })).rejects.toThrow(
      `HTTP ${status}`,
    );
    expect(calls).toHaveLength(1);
  });

  it.each([401, 403, 429, 500])(
    'reports HTTP %i for both inbox and message reads',
    async (status) => {
      const { fetchImpl } = scriptedPanel([
        loginPage(),
        loginSuccess(),
        new Response('private diagnostic', { status }),
        new Response('private diagnostic', { status }),
      ]);
      const mailbox = await WebmailMailbox.open({
        ...mailboxOptions,
        fetchImpl,
      });
      await expect(mailbox.listMessages()).rejects.toThrow(`HTTP ${status}`);
      await expect(mailbox.readMessage('42')).rejects.toThrow(`HTTP ${status}`);
    },
  );

  it.each([
    '<html>Sign in again</html>',
    'null',
    '[]',
    '{}',
    '{"success":false,"emails":[]}',
    '{"error":"synthetic-secret","emails":[]}',
    '{"errors":["synthetic-secret"],"emails":[]}',
    '{"emails":[null]}',
    '{"emails":[{"subject":"missing id"}]}',
  ])('rejects an invalid inbox instead of returning no mail: %s', async (text) => {
    const { fetchImpl } = scriptedPanel([loginPage(), loginSuccess(), new Response(text)]);
    const mailbox = await WebmailMailbox.open({
      ...mailboxOptions,
      fetchImpl,
    });
    await expect(mailbox.listMessages()).rejects.toThrow(/The webmail panel/);
  });

  it('accepts a genuine empty inbox', async () => {
    const { fetchImpl } = scriptedPanel([
      loginPage(),
      loginSuccess(),
      Response.json({ success: true, emails: [] }),
    ]);
    const mailbox = await WebmailMailbox.open({ ...mailboxOptions, fetchImpl });
    await expect(mailbox.listMessages()).resolves.toEqual([]);
  });

  it.each(['<html>Sign in</html>', '{}', '{"body":123}', '{"success":false,"body":"123456"}'])(
    'rejects an invalid message: %s',
    async (text) => {
      const { fetchImpl } = scriptedPanel([loginPage(), loginSuccess(), new Response(text)]);
      const mailbox = await WebmailMailbox.open({ ...mailboxOptions, fetchImpl });
      await expect(mailbox.readMessage('42')).rejects.toThrow(/The webmail panel/);
    },
  );

  it('accepts an empty message body', async () => {
    const { fetchImpl } = scriptedPanel([loginPage(), loginSuccess(), Response.json({ body: '' })]);
    const mailbox = await WebmailMailbox.open({ ...mailboxOptions, fetchImpl });
    await expect(mailbox.readMessage('42')).resolves.toMatchObject({
      id: '42',
      body: '',
    });
  });

  it('reads HTML when the plain-text body is empty', async () => {
    const { fetchImpl } = scriptedPanel([
      loginPage(),
      loginSuccess(),
      Response.json({ emails: [{ id: '42' }] }),
      Response.json({
        body: '',
        html: '<p>Your verification code is: 482913</p>',
      }),
    ]);
    const mailbox = await WebmailMailbox.open({ ...mailboxOptions, fetchImpl });
    await expect(mailbox.findVerificationCode()).resolves.toBe('482913');
  });

  it('does not leak server errors, mailbox addresses, or passwords', async () => {
    const { fetchImpl } = scriptedPanel([
      loginPage(),
      loginSuccess(),
      Response.json({ error: 'first@example.com synthetic-secret' }),
    ]);
    const mailbox = await WebmailMailbox.open({ ...mailboxOptions, fetchImpl });
    await expect(mailbox.listMessages()).rejects.toThrow('The webmail panel refused the request.');
  });

  it.each([
    'not a url',
    'file:///tmp/panel',
    'ftp://panel.invalid',
    'https://user:synthetic-secret@panel.invalid',
    'https://panel.invalid/subpath',
    'https://panel.invalid/?password=synthetic-secret',
    'https://panel.invalid/#secret',
  ])('rejects an invalid configured origin before making a request: %s', async (origin) => {
    const { fetchImpl, calls } = scriptedPanel([]);
    await expect(WebmailMailbox.open({ ...mailboxOptions, origin, fetchImpl })).rejects.toThrow(
      /origin/,
    );
    expect(calls).toHaveLength(0);
  });

  it('normalizes the origin before sending the first request', async () => {
    const { fetchImpl, calls } = scriptedPanel([loginPage(), loginSuccess()]);
    await WebmailMailbox.open({
      ...mailboxOptions,
      origin: 'https://PANEL.invalid:443/',
      fetchImpl,
    });
    expect(calls[0]?.url).toBe('https://panel.invalid/webmail/login/');
  });
});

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
      {
        id: '1',
        subject: 'old',
        from: 'a@b.c',
        body: 'Your verification code is: 111111',
      },
      {
        id: '2',
        subject: 'new',
        from: 'a@b.c',
        body: 'Your verification code is: 222222',
      },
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
      return new Response('nope', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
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
