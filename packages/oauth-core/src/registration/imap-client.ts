import { connect as connectNet, type Socket } from 'node:net';
import { connect as connectTls, type TLSSocket } from 'node:tls';

export interface ImapMailboxOptions {
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly password: string;
  /** True connects with implicit TLS; false upgrades a plain connection with STARTTLS. */
  readonly secure?: boolean;
  readonly mailbox?: string;
  readonly timeoutMs?: number;
}

export interface ImapResponse {
  readonly text: string;
  readonly literals: Buffer[];
  readonly ok: boolean;
}

const DEFAULT_TIMEOUT_MS = 30_000;
/** How many messages a scan looks at; the newest ones come first. */
const DEFAULT_CODE_SCAN_LIMIT = 25;
const LINE_END = 0x0a;

/**
 * A small IMAP client, enough to read the verification mail the account
 * service sends: log in, select the folder, search, and fetch a message body.
 *
 * It speaks only what that needs, over TLS, with no dependency beyond Node.
 */
export class ImapMailbox {
  private socket: Socket | TLSSocket;
  private buffer: Buffer = Buffer.alloc(0);
  private version = 0;
  private waiters: Array<() => void> = [];
  private tagCounter = 0;
  private readonly fetched = new Map<number, string | undefined>();
  private readonly timeoutMs: number;

  private constructor(
    private readonly options: ImapMailboxOptions,
    socket: Socket | TLSSocket,
  ) {
    this.socket = socket;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.attach(socket);
  }

  /** Connects, greets the server and logs in. */
  static async open(options: ImapMailboxOptions): Promise<ImapMailbox> {
    const secure = options.secure !== false;
    const socket = secure
      ? await connectImplicitTls(options)
      : await connectPlain(options);
    const mailbox = new ImapMailbox(options, socket);
    await mailbox.readGreeting();
    if (!secure) await mailbox.upgradeToTls();
    const response = await mailbox.command('LOGIN', quote(options.username) + ' ' + quote(options.password));
    if (!response.ok) throw new Error('The IMAP server refused the login for ' + options.username + '.');
    return mailbox;
  }

  /**
   * The verification codes in the folder, newest first. A message that holds
   * no code is remembered as such, so it is fetched once.
   */
  async listVerificationCodes(options: { since?: Date; limit?: number } = {}): Promise<string[]> {
    const folder = options.since
      ? await this.command('SEARCH', 'SINCE ' + formatImapDate(options.since))
      : await this.command('SEARCH', 'ALL');
    const limit = options.limit ?? DEFAULT_CODE_SCAN_LIMIT;
    const ids = [...parseSearchIds(folder.text)].reverse().slice(0, limit);
    const codes: string[] = [];
    for (const id of ids) {
      const code = this.fetched.has(id) ? this.fetched.get(id) : await this.fetchCode(id);
      if (code) codes.push(code);
    }
    return codes;
  }

  /**
   * The newest verification code in the folder, or undefined when the folder
   * holds none. Codes in the exclude set are skipped, so a code that was
   * already spent is never returned twice.
   */
  async findVerificationCode(
    options: { since?: Date; exclude?: ReadonlySet<string> } = {},
  ): Promise<string | undefined> {
    const codes = await this.listVerificationCodes(options);
    for (const code of codes) {
      if (!options.exclude?.has(code)) return code;
    }
    return undefined;
  }

  private async fetchCode(id: number): Promise<string | undefined> {
    const response = await this.command('FETCH', id + ' BODY.PEEK[]');
    const body = response.literals[0]?.toString('utf8') ?? '';
    const code = extractVerificationCode(body);
    this.fetched.set(id, code);
    return code;
  }

  /** Closes the connection. */
  async close(): Promise<void> {
    try {
      await this.command('LOGOUT', '');
    } catch {
      // The server may drop the connection on its own; closing is best effort.
    }
    this.socket.destroy();
  }

  private attach(socket: Socket | TLSSocket): void {
    socket.on('data', (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.version += 1;
      const waiters = this.waiters;
      this.waiters = [];
      for (const waiter of waiters) waiter();
    });
    socket.on('error', () => {
      const waiters = this.waiters;
      this.waiters = [];
      for (const waiter of waiters) waiter();
    });
  }

  private async readGreeting(): Promise<void> {
    await this.readLine();
  }

  private async upgradeToTls(): Promise<void> {
    const plain = this.socket;
    plain.removeAllListeners('data');
    plain.removeAllListeners('error');
    plain.removeAllListeners('close');
    const response = await this.command('STARTTLS', '');
    if (!response.ok) throw new Error('The IMAP server refused the STARTTLS upgrade.');
    const secure = connectTls({ socket: plain, servername: this.options.host });
    await new Promise<void>((resolve, reject) => {
      secure.once('secureConnect', () => resolve());
      secure.once('error', reject);
    });
    this.socket = secure;
    this.buffer = Buffer.alloc(0);
    this.version = 0;
    this.attach(secure);
  }

  private async command(text: string, argument: string): Promise<ImapResponse> {
    this.tagCounter += 1;
    const tag = 'a' + this.tagCounter;
    this.socket.write(tag + ' ' + text + (argument ? ' ' + argument : '') + '\r\n');
    return this.readResponse(tag);
  }

  private async readResponse(tag: string): Promise<ImapResponse> {
    let text = '';
    const literals: Buffer[] = [];
    for (;;) {
      const line = await this.readLine();
      text += line + '\n';
      const literal = /\{(\d+)\+?\}$/.exec(line);
      if (literal) {
        const bytes = await this.readBytes(Number(literal[1]));
        literals.push(bytes);
        text += bytes.toString('utf8') + '\n';
        continue;
      }
      if (line.startsWith(tag + ' ')) {
        return { text, literals, ok: line.endsWith(' OK') };
      }
    }
  }

  private async readLine(): Promise<string> {
    for (;;) {
      const index = this.buffer.indexOf(LINE_END);
      if (index !== -1) {
        const line = this.buffer.subarray(0, index).toString('utf8').replace(/\r$/, '');
        this.buffer = this.buffer.subarray(index + 1);
        return line;
      }
      const version = this.version;
      await this.waitForData(version);
    }
  }

  private async readBytes(count: number): Promise<Buffer> {
    for (;;) {
      if (this.buffer.length >= count) {
        const bytes = this.buffer.subarray(0, count);
        this.buffer = this.buffer.subarray(count);
        return bytes;
      }
      const version = this.version;
      await this.waitForData(version);
    }
  }

  private async waitForData(version: number): Promise<void> {
    if (this.version !== version) return;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const onData = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.waiters = this.waiters.filter((waiter) => waiter !== onData);
        reject(new Error('The IMAP server did not answer in time.'));
      }, this.timeoutMs);
      this.waiters.push(onData);
    });
  }
}

/**
 * The verification code in a message body.
 *
 * The code follows the phrase the template uses. The fallback matches any six
 * digits that are not the tracking pixel the sender appends, which is a
 * constant that is never the code.
 */
export function extractVerificationCode(body: string): string | undefined {
  for (const candidate of bodyCandidates(body)) {
    const text = toPlainText(candidate);
    const explicit = /code\s+is:?\s*(\d{6})/iu.exec(text);
    if (explicit?.[1]) return explicit[1];
    const fallback = /(?<!mac=)\b(\d{6})\b/u.exec(text);
    if (fallback?.[1]) return fallback[1];
  }
  return undefined;
}

/** A base64 body hides the code, so it is tried as a second candidate. */
function bodyCandidates(body: string): string[] {
  const decoded = decodeBase64Body(body);
  return decoded === body ? [body] : [body, decoded];
}

function toPlainText(body: string): string {
  const decoded = decodeBase64Body(decodeQuotedPrintable(body));
  return decoded
    .replace(/<[^>]*>/gu, ' ')
    .replace(/&nbsp;/giu, ' ')
    .replace(/&#(\d+);/gu, (_match, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&amp;/giu, '&')
    .replace(/\s+/gu, ' ')
    .trim();
}

function decodeQuotedPrintable(value: string): string {
  return value
    .replace(/=\r?\n/gu, '')
    .replace(/=([0-9A-Fa-f]{2})/gu, (_match, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    );
}

/**
 * A base64 body would hide the code, so it is decoded when the message looks
 * like one and the plain text holds no code.
 */
function decodeBase64Body(value: string): string {
  const compact = value.replace(/\s+/gu, '');
  if (compact.length < 24 || compact.length % 4 !== 0) return value;
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(compact)) return value;
  const decoded = Buffer.from(compact, 'base64').toString('utf8');
  if (!decoded || /\uFFFD/u.test(decoded)) return value;
  return decoded;
}

function parseSearchIds(text: string): number[] {
  const match = /\*\s+SEARCH(?:\s+([0-9 ]+))?/iu.exec(text);
  if (!match?.[1]) return [];
  return match[1]
    .split(/\s+/u)
    .filter(Boolean)
    .map((value) => Number.parseInt(value, 10))
    .filter((value) => Number.isSafeInteger(value));
}

function formatImapDate(date: Date): string {
  const months = [
    'Jan',
    'Feb',
    'Mar',
    'Apr',
    'May',
    'Jun',
    'Jul',
    'Aug',
    'Sep',
    'Oct',
    'Nov',
    'Dec',
  ];
  const day = String(date.getDate()).padStart(2, '0');
  return day + '-' + months[date.getMonth()] + '-' + date.getFullYear();
}

function quote(value: string): string {
  return '"' + value.replace(/\\/gu, '\\\\').replace(/"/gu, '\\"') + '"';
}

async function connectImplicitTls(options: ImapMailboxOptions): Promise<TLSSocket> {
  const socket = connectTls({ host: options.host, port: options.port, servername: options.host });
  await new Promise<void>((resolve, reject) => {
    socket.once('secureConnect', () => resolve());
    socket.once('error', reject);
  });
  return socket;
}

async function connectPlain(options: ImapMailboxOptions): Promise<Socket> {
  const socket = connectNet({ host: options.host, port: options.port });
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => resolve());
    socket.once('error', reject);
  });
  return socket;
}
