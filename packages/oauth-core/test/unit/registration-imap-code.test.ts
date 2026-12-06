import { describe, expect, it } from 'vitest';

import { extractVerificationCode } from '../../src/registration/imap-client.js';

describe('verification code extraction', () => {
  it('reads the code the template announces', () => {
    expect(extractVerificationCode('Your verification code is: 482913')).toBe('482913');
  });

  it('reads the code out of an HTML body', () => {
    expect(extractVerificationCode('<p>Your verification code is:</p><p>482913</p>')).toBe('482913');
  });

  it('ignores the tracking pixel the sender appends', () => {
    expect(extractVerificationCode('<img src="https://x/y?mac=270819&uuid=1">')).toBeUndefined();
  });

  it('reads the code next to the tracking pixel', () => {
    expect(
      extractVerificationCode('<p>code is: 482913</p><img src="https://x/y?mac=270819&uuid=1">'),
    ).toBe('482913');
  });

  it('decodes a quoted-printable body', () => {
    expect(extractVerificationCode('Your verification code is:=3D 482913')).toBe('482913');
  });

  it('decodes a base64 body', () => {
    const body = Buffer.from('Your verification code is: 482913', 'utf8').toString('base64');
    expect(extractVerificationCode(body)).toBe('482913');
  });
});
