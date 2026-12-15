import { extractVerificationCode } from './imap-client.js';

export interface WebmailMailboxOptions {
  readonly email: string;
  readonly password: string;
  /** The panel that holds the mailbox. */
  readonly origin?: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

export interface WebmailMessage {
  readonly id: string;
  readonly subject?: string;
  readonly from?: string;
  readonly body: string;
}

const DEFAULT_ORIGIN = 'https://firstmail.ltd';
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 5;

/**
 * The webmail panel of the mailbox provider.
 *
 * This kind of mailbox has no IMAP login; it is read through the panel's own
 * JSON API: a session is opened with the address and the password, the inbox
 * is listed, and a message is fetched by its id.
 */
export class WebmailMailbox {
  private readonly cookies = new Map<string, string>();
  private readonly fetchImpl: typeof fetch;
  private readonly origin: string;
  private readonly timeoutMs: number;
  private readonly seen = new Map<string, string | undefined>();

  private constructor(options: WebmailMailboxOptions, session: { cookies: Map<string, string> }) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.origin = panelOrigin(options.origin ?? DEFAULT_ORIGIN);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    for (const [name, value] of session.cookies) this.cookies.set(name, value);
  }

  /** Opens a session with the panel. */
  static async open(options: WebmailMailboxOptions): Promise<WebmailMailbox> {
    const mailbox = new WebmailMailbox(options, { cookies: new Map() });
    const page = await mailbox.request('GET', '/webmail/login/');
    const token = readString(page.text, 'csrfmiddlewaretoken');
    if (!token) {
      throw new Error('The webmail panel did not return a login form.');
    }
    const body = new URLSearchParams({
      csrfmiddlewaretoken: token,
      email: options.email,
      password: options.password,
      remember_me: 'on',
      next: '/webmail/login/',
    }).toString();
    await mailbox.request('POST', '/webmail/login/', {
      body,
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        referer: `${mailbox.origin}/webmail/login/`,
      },
    });
    if (!mailbox.cookies.has('webmail_sid')) {
      throw new Error('The webmail panel refused the login.');
    }
    return mailbox;
  }

  /** The verification codes in the inbox, newest first. */
  async listVerificationCodes(options: { limit?: number } = {}): Promise<string[]> {
    const messages = await this.listMessages();
    const limit = options.limit ?? 25;
    const codes: string[] = [];
    for (const message of messages.slice(0, limit)) {
      const code = this.seen.has(message.id)
        ? this.seen.get(message.id)
        : await this.readCode(message);
      if (code) codes.push(code);
    }
    return codes;
  }

  /** The newest verification code that is not in the exclude set. */
  async findVerificationCode(
    options: { exclude?: ReadonlySet<string> } = {},
  ): Promise<string | undefined> {
    const codes = await this.listVerificationCodes();
    for (const code of codes) {
      if (!options.exclude?.has(code)) return code;
    }
    return undefined;
  }

  /** The inbox, newest first. */
  async listMessages(): Promise<WebmailMessage[]> {
    const response = await this.request('GET', `/webmail/api/emails?folder=inbox&t=${Date.now()}`);
    const payload = readPanelPayload(response.text);
    const emails = payload.emails;
    if (!Array.isArray(emails)) {
      throw new Error('The webmail panel returned an invalid inbox.');
    }
    const messages: WebmailMessage[] = [];
    for (const entry of emails) {
      const record = asRecord(entry);
      const id = record && readFirstString(record, ['id', 'email_id', 'message_id', 'uid']);
      if (!record || !id) {
        throw new Error('The webmail panel returned an invalid inbox entry.');
      }
      messages.push({
        id,
        subject: readFirstString(record, ['subject', 'title']),
        from: readFirstString(record, ['from', 'from_address', 'sender']),
        body: '',
      });
    }
    return messages;
  }

  /** One message, with its body. */
  async readMessage(id: string): Promise<WebmailMessage> {
    const response = await this.request('GET', `/webmail/api/emails/${encodeURIComponent(id)}/`);
    const payload = readPanelPayload(response.text);
    const bodyKeys = ['body', 'html', 'html_body', 'text', 'body_text', 'content', 'message'];
    const hasBody = bodyKeys.some((key) => typeof payload[key] === 'string');
    if (!hasBody) {
      throw new Error('The webmail panel returned an invalid message.');
    }
    return {
      id,
      subject: readFirstString(payload, ['subject', 'title']),
      from: readFirstString(payload, ['from', 'from_address', 'sender']),
      body: readFirstString(payload, bodyKeys) ?? '',
    };
  }

  /** Closes the session. */
  async close(): Promise<void> {
    this.cookies.clear();
  }

  private async readCode(message: WebmailMessage): Promise<string | undefined> {
    const full = await this.readMessage(message.id);
    const code = extractVerificationCode(full.body);
    this.seen.set(message.id, code);
    return code;
  }

  /**
   * One call to the panel.
   *
   * The redirects are followed here, because the panel sets its session
   * cookies on the answer that redirects, and a fetch that follows them on
   * its own drops those cookies.
   */
  private async request(
    method: 'GET' | 'POST',
    path: string,
    options: { body?: string; headers?: Record<string, string> } = {},
  ): Promise<{ status: number; text: string }> {
    const headers: Record<string, string> = {
      accept: 'application/json, text/html;q=0.9, */*;q=0.8',
      'user-agent':
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0 Safari/537.36',
      ...(options.headers ?? {}),
    };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      let url = this.origin + path;
      let currentMethod = method;
      let body = options.body;
      for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
        const cookie = [...this.cookies.entries()]
          .map(([name, value]) => `${name}=${value}`)
          .join('; ');
        const response = await this.fetchImpl(url, {
          method: currentMethod,
          headers: cookie ? { ...headers, cookie } : headers,
          ...(body === undefined ? {} : { body }),
          redirect: 'manual',
          signal: controller.signal,
        });
        this.absorbCookies(response);
        const location = response.headers.get('location');
        const isRedirect = [301, 302, 303, 307, 308].includes(response.status) && location;
        if (!isRedirect) {
          if (!response.ok) {
            await response.body?.cancel();
            throw new Error(`The webmail panel answered HTTP ${response.status}.`);
          }
          return { status: response.status, text: await response.text() };
        }
        await response.body?.cancel();
        let destination: URL;
        try {
          destination = new URL(location, url);
        } catch {
          throw new Error('The webmail panel returned an invalid redirect.');
        }
        if (destination.origin !== this.origin || destination.username || destination.password) {
          throw new Error('The webmail panel redirected outside its configured origin.');
        }
        url = destination.toString();
        if (response.status !== 307 && response.status !== 308) {
          currentMethod = 'GET';
          body = undefined;
          delete headers['content-type'];
          delete headers['content-length'];
        }
      }
      throw new Error('The webmail panel redirected too many times.');
    } finally {
      clearTimeout(timer);
    }
  }

  private absorbCookies(response: Response): void {
    const headers = response.headers as Headers & {
      getSetCookie?: () => string[];
    };
    const cookies = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
    for (const cookie of cookies) {
      const pair = cookie.split(';')[0];
      if (!pair) continue;
      const index = pair.indexOf('=');
      if (index <= 0) continue;
      this.cookies.set(pair.slice(0, index).trim(), pair.slice(index + 1).trim());
    }
  }
}

function panelOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('The webmail panel origin must be an HTTP or HTTPS origin.');
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      'The webmail panel origin must be an HTTP or HTTPS origin without credentials or a path.',
    );
  }
  return url.origin;
}

function readPanelPayload(text: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('The webmail panel returned invalid JSON.');
  }
  const payload = asRecord(parsed);
  if (!payload) {
    throw new Error('The webmail panel returned an invalid response.');
  }
  const errors = payload.errors;
  if (
    payload.success === false ||
    payload.error ||
    (Array.isArray(errors) ? errors.length > 0 : errors)
  ) {
    throw new Error('The webmail panel refused the request.');
  }
  return payload;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readFirstString(record: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return undefined;
}

function readString(text: string, name: string): string | undefined {
  const match = new RegExp(`name="${name}" value="([^"]*)"`).exec(text);
  return match?.[1];
}
