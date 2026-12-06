/** A mailbox the account service can send a verification code to. */
export interface MailboxDefinition {
  readonly email: string;
  /** The IMAP host. Without one the mailbox is read through the web panel. */
  readonly host?: string;
  /** Where the mailbox is read. Without it a host means IMAP, and no host means the web panel. */
  readonly source?: 'imap' | 'webmail';
  /** The panel that holds the mailbox, when it is not read over IMAP. */
  readonly origin?: string;
  readonly port: number;
  readonly username: string;
  readonly password: string;
  /** True connects with implicit TLS; false upgrades a plain connection with STARTTLS. */
  readonly secure: boolean;
  readonly mailbox: string;
  /** A private certificate authority, when the provider uses one. */
  readonly ca?: string;
  /** False accepts a certificate that is not trusted; true is the default. */
  readonly rejectUnauthorized?: boolean;
}

export const DEFAULT_IMAP_PORT = 993;
export const DEFAULT_MAILBOX_FOLDER = 'INBOX';

/**
 * Reads the mailboxes to register from a JSON document.
 *
 * The document is a list of mailboxes, or an object with a mailboxes list.
 * Every mailbox needs an address and a password; the IMAP settings may be
 * given flat or under an imap object.
 */
export function parseMailboxFile(text: string): MailboxDefinition[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('The mailbox file is not valid JSON.');
  }
  const entries = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed) && Array.isArray(parsed.mailboxes)
      ? parsed.mailboxes
      : isRecord(parsed)
        ? [parsed]
        : [];
  if (entries.length === 0) throw new Error('The mailbox file holds no mailboxes.');
  return entries.map((entry, index) => toMailbox(entry, index));
}

/** The IMAP host a mailbox is read from when the file asks for IMAP and names none. */
export function defaultImapHost(email: string): string {
  const domain = email.split('@')[1];
  return domain ? 'imap.' + domain : 'imap.invalid';
}

/**
 * The backup label an address suggests: the local part, reduced to what a
 * backup account name accepts.
 */
export function mailboxLabelFromEmail(email: string): string {
  const local = (email.split('@')[0] ?? '').toLowerCase();
  const cleaned = local
    .replace(/[^a-z0-9-]+/gu, '-')
    .replace(/-{2,}/gu, '-')
    .replace(/^-+|-+$/gu, '');
  const trimmed = cleaned.slice(0, 64).replace(/-+$/u, '');
  return trimmed.length > 0 && /^[a-z0-9]/u.test(trimmed) ? trimmed : 'account';
}

function toMailbox(entry: unknown, index: number): MailboxDefinition {
  if (!isRecord(entry)) {
    throw new Error('Mailbox ' + (index + 1) + ' is not an object.');
  }
  const position = index + 1;
  const imap = isRecord(entry.imap) ? entry.imap : {};
  const email = readString(entry.email) ?? readString(entry.address);
  if (!email || !email.includes('@')) {
    throw new Error('Mailbox ' + position + ' has no address.');
  }
  const password = readString(imap.password) ?? readString(entry.password);
  if (!password) {
    throw new Error('Mailbox ' + position + ' has no password.');
  }
  const port = readNumber(imap.port) ?? readNumber(entry.port) ?? DEFAULT_IMAP_PORT;
  const ca = readString(imap.ca) ?? readString(entry.ca);
  const rejectUnauthorized =
    readBoolean(imap.rejectUnauthorized) ?? readBoolean(entry.rejectUnauthorized);
  const source = readString(imap.source) ?? readString(entry.source);
  const explicitHost = readString(imap.host) ?? readString(entry.host);
  const origin = readString(imap.origin) ?? readString(entry.origin);
  // A mailbox that names no host is read through the panel of its provider, so the
  // IMAP host is only defaulted when the mailbox is read over IMAP.
  const host =
    source === 'webmail'
      ? explicitHost
      : explicitHost ?? (source === 'imap' ? defaultImapHost(email) : undefined);
  return {
    email,
    ...(host ? { host } : {}),
    ...(source === 'imap' || source === 'webmail' ? { source } : {}),
    ...(origin ? { origin } : {}),
    port,
    username: readString(imap.username) ?? readString(entry.username) ?? email,
    password,
    secure: readBoolean(imap.secure) ?? readBoolean(entry.secure) ?? port === DEFAULT_IMAP_PORT,
    mailbox:
      readString(imap.mailbox) ?? readString(entry.mailbox) ?? DEFAULT_MAILBOX_FOLDER,
    ...(ca ? { ca } : {}),
    ...(rejectUnauthorized === undefined ? {} : { rejectUnauthorized }),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function readBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}
