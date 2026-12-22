import crypto from 'crypto';
import {
  generateV1QrToken,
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

export const generateQrToken = generateV1QrToken;

export function verifyQrToken(token: string, now = Date.now()): VerifiedQrToken {
  return verifyVersionedQrToken(token, now);
}
