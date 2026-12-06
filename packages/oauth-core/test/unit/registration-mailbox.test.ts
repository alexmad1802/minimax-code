import { describe, expect, it } from 'vitest';

import {
  defaultImapHost,
  mailboxLabelFromEmail,
  parseMailboxFile,
} from '../../src/registration/mailbox.js';

describe('parseMailboxFile', () => {
  it('reads a mailbox that names no host as a panel mailbox', () => {
    const [mailbox] = parseMailboxFile(
      JSON.stringify([{ email: 'first@example.com', password: 'secret' }]),
    );

    expect(mailbox?.email).toBe('first@example.com');
    expect(mailbox?.password).toBe('secret');
    expect(mailbox?.host).toBeUndefined();
    expect(mailbox?.source).toBeUndefined();
  });

  it('defaults the IMAP host when the mailbox is read over IMAP', () => {
    const [mailbox] = parseMailboxFile(
      JSON.stringify([{ email: 'first@example.com', password: 'secret', source: 'imap' }]),
    );

    expect(mailbox?.host).toBe('imap.example.com');
    expect(mailbox?.source).toBe('imap');
    expect(mailbox?.port).toBe(993);
    expect(mailbox?.secure).toBe(true);
    expect(mailbox?.username).toBe('first@example.com');
  });

  it('keeps the host and the port that the file names', () => {
    const [mailbox] = parseMailboxFile(
      JSON.stringify([
        {
          email: 'first@example.com',
          password: 'secret',
          host: 'imap.mail.example',
          port: 143,
          secure: false,
        },
      ]),
    );

    expect(mailbox?.host).toBe('imap.mail.example');
    expect(mailbox?.port).toBe(143);
    expect(mailbox?.secure).toBe(false);
  });

  it('reads the panel when the source is the panel', () => {
    const [mailbox] = parseMailboxFile(
      JSON.stringify([
        {
          email: 'first@example.com',
          password: 'secret',
          source: 'webmail',
          origin: 'https://panel.example',
        },
      ]),
    );

    expect(mailbox?.source).toBe('webmail');
    expect(mailbox?.host).toBeUndefined();
    expect(mailbox?.origin).toBe('https://panel.example');
  });

  it('reads the settings that the imap object holds', () => {
    const [mailbox] = parseMailboxFile(
      JSON.stringify([
        {
          email: 'first@example.com',
          imap: {
            host: 'imap.mail.example',
            port: 143,
            username: 'postmaster',
            password: 'secret',
            secure: false,
          },
        },
      ]),
    );

    expect(mailbox?.host).toBe('imap.mail.example');
    expect(mailbox?.port).toBe(143);
    expect(mailbox?.username).toBe('postmaster');
    expect(mailbox?.secure).toBe(false);
  });

  it('refuses a file that holds no mailbox', () => {
    expect(() => parseMailboxFile('[]')).toThrow(/holds no mailboxes/);
    expect(() => parseMailboxFile('not json')).toThrow(/not valid JSON/);
  });
});

describe('mailboxLabelFromEmail', () => {
  it('names the backup account after the address', () => {
    expect(mailboxLabelFromEmail('first.last@example.com')).toBe('first-last');
  });
});

describe('defaultImapHost', () => {
  it('builds the host from the domain of the address', () => {
    expect(defaultImapHost('first@example.com')).toBe('imap.example.com');
  });
});
