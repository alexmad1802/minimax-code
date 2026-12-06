import { describe, expect, it } from 'vitest';

import {
  encodeUriComponent,
  md5Hex,
  SIGNATURE_SALT,
  SIGNATURE_SUFFIX,
  xSignature,
  yySignature,
} from '../../src/registration/signing.js';

const BODY = '{"email":"user@example.com","phone":"","randStr":"","ticket":""}';
const PATH =
  '/v1/api/user/login/sms/send?device_platform=web&biz_id=3&app_id=3001&version_code=22201' +
  '&unix=1750000000123&os_name=Mac&browser_name=chrome&lang=en' +
  '&uuid=11111111-2222-3333-4444-555555555555&device_id=12345678&client=web';

describe('account service request signatures', () => {
  it('matches the digests the account service expects', () => {
    expect(xSignature(1750000000, BODY)).toBe('e7a071c92a204ebce82f330e5dbded59');
    expect(yySignature(PATH, BODY, 1750000000123)).toBe('29fbf2b1debd9c265f1d75c5c8532273');
    expect(yySignature(PATH, '', 1750000000123)).toBe('a548407ab7d72e5a5ad975fd459888d6');
  });

  it('leaves the characters the browser leaves unescaped', () => {
    expect(encodeUriComponent("a b!~*'()ü中")).toBe("a%20b!~*'()%C3%BC%E4%B8%AD");
  });

  it('keeps the salt and the suffix as protocol constants', () => {
    expect(SIGNATURE_SALT).toBe('I*7Cf%WZ#S&%1RlZJ&C2');
    expect(SIGNATURE_SUFFIX).toBe('ooui');
    expect(md5Hex('abc')).toBe('900150983cd24fb0d6963f7d28e17f72');
  });
});
