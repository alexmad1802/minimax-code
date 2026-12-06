import { describe, expect, it } from 'vitest';

import { ImapStream, parseSearchIds } from '../../src/registration/imap-client.js';

const BODY = 'Your verification code is: 482913';

function transcript(): string {
  return (
    [
      '* OK [CAPABILITY IMAP4rev1] Server ready',
      'a1 LOGIN "user@example.com" "secret"',
      'a1 OK LOGIN completed',
      'a2 SELECT "INBOX"',
      '* 3 EXISTS',
      '* 0 RECENT',
      'a2 OK [READ-WRITE] SELECT completed',
      'a3 SEARCH ALL',
      '* SEARCH 1 2 3',
      'a3 OK SEARCH completed',
      'a4 FETCH 3 BODY.PEEK[]',
      '* 3 FETCH (BODY[] {' + BODY.length + '}',
      BODY,
      ')',
      'a4 OK FETCH completed',
    ].join('\r\n') + '\r\n'
  );
}

describe('IMAP response reading', () => {
  it('reads the answer of a command and keeps the untagged lines', async () => {
    const stream = new ImapStream(1000);
    stream.push(Buffer.from(transcript()));

    const response = await stream.readResponse('a3');

    expect(response.ok).toBe(true);
    expect(response.text).toContain('* 3 EXISTS');
    expect(parseSearchIds(response.text)).toEqual([1, 2, 3]);
  });

  it('reads the literal of a fetched message', async () => {
    const stream = new ImapStream(1000);
    stream.push(Buffer.from(transcript()));

    const response = await stream.readResponse('a4');

    expect(response.literals).toHaveLength(1);
    expect(response.literals[0]?.toString('utf8')).toBe(BODY);
    expect(response.ok).toBe(true);
  });

  it('waits for the rest of the answer', async () => {
    const stream = new ImapStream(1000);
    const pending = stream.readResponse('a1');

    stream.push(Buffer.from('* OK ready\r\n'));
    stream.push(Buffer.from('a1 OK LOGIN completed\r\n'));

    await expect(pending).resolves.toMatchObject({ ok: true, literals: [] });
  });

  it('reads an empty search result', () => {
    expect(parseSearchIds('* SEARCH\r\n')).toEqual([]);
    expect(parseSearchIds('* SEARCH 4 5\r\n')).toEqual([4, 5]);
  });
});
