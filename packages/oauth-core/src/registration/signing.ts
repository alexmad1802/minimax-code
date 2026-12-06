import { createHash } from 'node:crypto';

/**
 * The account service authenticates every API call with three values the web
 * bundle computes: a digest over the request body (the x-signature header), a
 * digest over the encoded URL (the yy header), and the timestamp the request
 * was built at.
 *
 * The salt ships inside the bundle the browser downloads, so it is a protocol
 * constant rather than a secret.
 */
export const SIGNATURE_SALT = 'I*7Cf%WZ#S&%1RlZJ&C2';
export const SIGNATURE_SUFFIX = 'ooui';

export function md5Hex(value: string): string {
  return createHash('md5').update(value, 'utf8').digest('hex');
}

/**
 * The encoded form the bundle signs. The parameter order is part of the
 * contract: the digest covers the URL exactly as it is sent.
 */
export function encodeUriComponent(value: string): string {
  return encodeURIComponent(value);
}

/** MD5 of the unix seconds, the salt and the raw request body. */
export function xSignature(unixSeconds: number, body: string): string {
  return md5Hex(String(unixSeconds) + SIGNATURE_SALT + body);
}

/** MD5 of the encoded URL, the body, the timestamp digest and the suffix. */
export function yySignature(pathWithQuery: string, body: string, unixMs: number): string {
  return md5Hex(
    encodeUriComponent(pathWithQuery) + '_' + body + md5Hex(String(unixMs)) + SIGNATURE_SUFFIX,
  );
}
