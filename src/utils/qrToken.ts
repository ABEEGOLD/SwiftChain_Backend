import crypto from 'crypto';
import {
  getQrTokenSecret,
  getQrTokenTtlSeconds,
  hashQrToken,
  HandoffQrTokenV1,
  QR_TOKEN_TTL_DEFAULT_SECONDS,
  QR_TOKEN_TTL_MAX_SECONDS,
  QR_TOKEN_TTL_MIN_SECONDS,
  VerifiedQrToken,
  verifyQrToken as verifyVersionedQrToken,
} from '../services/qrTokenService';

/**
 * Handoff QR token primitives (issue #380), delegating to the versioned
 * QR token service (upstream v1/v2 compatibility, PRs #543/#544).
 *
 * Expiry policy: a token is valid strictly before its `expiresAt` instant
 * (`now < expiresAt`) and expired at or after it. The TTL comes from the
 * validated `QR_TOKEN_TTL_SECONDS` config (see `src/config/env.ts`, which
 * enforces the same bounds at boot); it is re-validated in
 * `qrTokenService.getQrTokenTtlSeconds` so a runtime override can never
 * mint a token outside the policy bounds.
 *
 * Tokens minted here are legacy v1 HMAC tokens, as before; verification
 * accepts both v1 and v2 contract-linked tokens.
 */

export type HandoffQrToken = HandoffQrTokenV1;

export {
  getQrTokenTtlSeconds,
  getQrTokenSecret,
  hashQrToken,
  QR_TOKEN_TTL_DEFAULT_SECONDS,
  QR_TOKEN_TTL_MIN_SECONDS,
  QR_TOKEN_TTL_MAX_SECONDS,
};

export interface IssuedQrToken {
  token: string;
  issuedAt: Date;
  expiresAt: Date;
  ttlSeconds: number;
}

/** Mint a token and report the exact expiry embedded in it. */
export function issueQrToken(
  deliveryId: string,
  now = Date.now(),
  nonce = crypto.randomUUID(),
): IssuedQrToken {
  const ttlSeconds = getQrTokenTtlSeconds();
  const token = generateV1QrToken(deliveryId, now, nonce);
  return {
    token,
    issuedAt: new Date(now),
    expiresAt: new Date(now + ttlSeconds * 1000),
    ttlSeconds,
  };
}

function sign(version: 1 | 2, deliveryId: string, expiresAt: number, nonce: string): string {
  const payload =
    version === 2
      ? `v2:${deliveryId}:${expiresAt}:${nonce}`
      : `${deliveryId}:${expiresAt}:${nonce}`;
  return crypto.createHmac('sha256', getQrTokenSecret()).update(payload).digest('hex');
}

export function generateQrToken(
  deliveryId: string,
  now = Date.now(),
  nonce = crypto.randomUUID(),
): string {
  const expiresAt = now + getQrTokenTtlSeconds() * 1000;
  const version = 2 as const;
  const signature = sign(version, deliveryId, expiresAt, nonce);
  return Buffer.from(JSON.stringify({ deliveryId, expiresAt, nonce, signature, version })).toString(
    'base64url',
  );
}

function mapVersionedError(error: unknown): QrTokenError {
  if (error instanceof QrTokenValidationError) {
    switch (error.code) {
      case 'expired':
        return new QrTokenError('expired', error.message);
      case 'forged':
        return new QrTokenError('invalid_signature', error.message);
      case 'unsupported_version':
        return new QrTokenError('unsupported_version', error.message);
      case 'v1_disabled':
        return new QrTokenError('v1_disabled', error.message);
      case 'malformed':
      default:
        return new QrTokenError('invalid_format', error.message);
    }
  }
  return new QrTokenError(
    'invalid_format',
    error instanceof Error ? error.message : 'Invalid QR token format',
  );
}

export function verifyQrToken(
  token: string,
  options: VerifyQrTokenOptions = {},
): { deliveryId: string; expiresAt: number; nonce: string; version: 1 | 2 } {
  // Upstream contract-linked v2 tokens are `<payload>.<signature>`; JSON
  // tokens (v1 and this module's v2) never contain a dot.
  if (typeof token === 'string' && token.includes('.')) {
    let verified;
    try {
      verified = verifyVersionedQrToken(token);
    } catch (error) {
      throw mapVersionedError(error);
    }
    const nonce = verified.nonce ?? '';
    if (
      options.isRevoked?.({
        deliveryId: verified.deliveryId,
        nonce,
        tokenHash: hashQrToken(token),
      })
    ) {
      throw new QrTokenError('revoked', 'QR token has been revoked');
    }
    const now = options.now ?? Date.now();
    if (now >= verified.expiresAt) throw new QrTokenError('expired', 'QR token has expired');
    return {
      deliveryId: verified.deliveryId,
      expiresAt: verified.expiresAt,
      nonce,
      version: verified.version,
    };
  }

export function verifyQrToken(token: string, now = Date.now()): VerifiedQrToken {
  return verifyVersionedQrToken(token, now);
}
