/**
 * #378 — QR token crypto utility tests: signing/verification round-trip,
 * tamper rejection, exact TTL expiry boundaries, revocation, v1/v2 version
 * handling, and nonce uniqueness.
 */
import crypto from 'crypto';
import {
  generateQrToken,
  verifyQrToken,
  hashQrToken,
  getQrTokenTtlSeconds,
  QrTokenError,
} from '../../../src/utils/qrToken';

const NOW = 1_700_000_000_000;

function decode(token: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(token, 'base64url').toString('utf-8')) as Record<string, unknown>;
}
function encode(obj: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(obj)).toString('base64url');
}
function legacyV1Token(deliveryId: string, expiresAt: number, nonce: string): string {
  const secret = process.env.QR_TOKEN_SECRET ?? process.env.JWT_SECRET ?? '';
  const signature = crypto
    .createHmac('sha256', secret)
    .update(`${deliveryId}:${expiresAt}:${nonce}`)
    .digest('hex');
  return encode({ deliveryId, expiresAt, nonce, signature });
}

beforeAll(() => {
  process.env.QR_TOKEN_SECRET = 'test-qr-secret-at-least-16-chars';
  process.env.QR_TOKEN_TTL_SECONDS = '1800';
});

describe('QR token signing/verification', () => {
  it('round-trips a v2 token', () => {
    const token = generateQrToken('delivery-1', NOW, '00000000-0000-4000-8000-00000000000a');
    const claims = verifyQrToken(token, { now: NOW });
    expect(claims).toEqual({
      deliveryId: 'delivery-1',
      expiresAt: NOW + 1800_000,
      nonce: '00000000-0000-4000-8000-00000000000a',
      version: 2,
    });
  });

  it('rejects tampered payloads', () => {
    const token = generateQrToken('delivery-1', NOW, '00000000-0000-4000-8000-00000000000a');
    const tampered = encode({ ...decode(token), deliveryId: 'delivery-2' });
    expect(() => verifyQrToken(tampered, { now: NOW })).toThrow(QrTokenError);
    try {
      verifyQrToken(tampered, { now: NOW });
    } catch (error) {
      expect((error as QrTokenError).code).toBe('invalid_signature');
    }
  });

  it('rejects tampered signatures and malformed tokens', () => {
    const token = generateQrToken('delivery-1', NOW, '00000000-0000-4000-8000-00000000000a');
    const badSig = encode({ ...decode(token), signature: '00'.repeat(32) });
    expect(() => verifyQrToken(badSig, { now: NOW })).toThrow('Invalid QR token signature');
    expect(() => verifyQrToken('not-a-token', { now: NOW })).toThrow('Invalid QR token format');
    expect(() => verifyQrToken('', { now: NOW })).toThrow('Invalid QR token format');
    expect(() => verifyQrToken(encode({ deliveryId: 'x' }), { now: NOW })).toThrow(
      'Invalid QR token format',
    );
  });
});

describe('QR token expiry', () => {
  it('is valid one millisecond before expiry and expired exactly at expiry', () => {
    const token = generateQrToken('delivery-1', NOW, '00000000-0000-4000-8000-00000000000a');
    const expiresAt = NOW + getQrTokenTtlSeconds() * 1000;
    expect(verifyQrToken(token, { now: expiresAt - 1 }).deliveryId).toBe('delivery-1');
    try {
      verifyQrToken(token, { now: expiresAt });
      throw new Error('expected expiry');
    } catch (error) {
      expect(error).toBeInstanceOf(QrTokenError);
      expect((error as QrTokenError).code).toBe('expired');
    }
    expect(() => verifyQrToken(token, { now: expiresAt + 1 })).toThrow('QR token has expired');
  });

  it('honours the configured TTL exactly', () => {
    process.env.QR_TOKEN_TTL_SECONDS = '60';
    const token = generateQrToken('delivery-1', NOW, '00000000-0000-4000-8000-00000000000a');
    expect(decode(token).expiresAt).toBe(NOW + 60_000);
    process.env.QR_TOKEN_TTL_SECONDS = '1800';
  });

  it('rejects invalid TTL configuration', () => {
    process.env.QR_TOKEN_TTL_SECONDS = '0';
    expect(() => getQrTokenTtlSeconds()).toThrow(/between 1 and 86400/);
    process.env.QR_TOKEN_TTL_SECONDS = '1800';
  });
});

describe('QR token revocation and versions', () => {
  it('rejects revoked tokens even before expiry', () => {
    const token = generateQrToken('delivery-1', NOW, '00000000-0000-4000-8000-0000000000aa');
    try {
      verifyQrToken(token, {
        now: NOW,
        isRevoked: ({ nonce }) => nonce === '00000000-0000-4000-8000-0000000000aa',
      });
      throw new Error('expected revocation');
    } catch (error) {
      expect((error as QrTokenError).code).toBe('revoked');
    }
    expect(verifyQrToken(token, { now: NOW, isRevoked: () => false }).deliveryId).toBe(
      'delivery-1',
    );
  });

  it('accepts legacy v1 tokens and rejects unknown versions', () => {
    const v1 = legacyV1Token('delivery-1', NOW + 60_000, 'nonce-v1');
    expect(verifyQrToken(v1, { now: NOW }).version).toBe(1);
    const v3 = encode({
      ...decode(generateQrToken('delivery-1', NOW, '00000000-0000-4000-8000-000000000001')),
      version: 3,
    });
    try {
      verifyQrToken(v3, { now: NOW });
      throw new Error('expected unsupported version');
    } catch (error) {
      expect((error as QrTokenError).code).toBe('unsupported_version');
    }
  });

  it('does not accept a v1 signature presented as v2', () => {
    const v1 = decode(legacyV1Token('delivery-1', NOW + 60_000, 'nonce-v1'));
    expect(() => verifyQrToken(encode({ ...v1, version: 2 }), { now: NOW })).toThrow(
      'Invalid QR token signature',
    );
  });
});

describe('QR token nonce uniqueness', () => {
  it('generates unique nonces and token hashes by default', () => {
    const tokens = new Set<string>();
    const nonces = new Set<string>();
    const hashes = new Set<string>();
    for (let i = 0; i < 200; i += 1) {
      const token = generateQrToken('delivery-1', NOW);
      tokens.add(token);
      nonces.add(String(decode(token).nonce));
      hashes.add(hashQrToken(token));
    }
    expect(tokens.size).toBe(200);
    expect(nonces.size).toBe(200);
    expect(hashes.size).toBe(200);
  });

  it('same nonce produces the same token; different nonce differs', () => {
    expect(generateQrToken('d', NOW, '00000000-0000-4000-8000-0000000000b1')).toBe(
      generateQrToken('d', NOW, '00000000-0000-4000-8000-0000000000b1'),
    );
    expect(generateQrToken('d', NOW, '00000000-0000-4000-8000-0000000000b1')).not.toBe(
      generateQrToken('d', NOW, '00000000-0000-4000-8000-0000000000b2'),
    );
  });
});
