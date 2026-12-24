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

// ---------------------------------------------------------------------------
// v2 handoff token: versioned payload with contract and network context
// ---------------------------------------------------------------------------

export const QR_TOKEN_VERSION_1 = 1;
export const QR_TOKEN_VERSION_2 = 2;

const CONTRACT_ADDRESS_PATTERN = /^C[A-Z2-7]{55}$/;

export interface HandoffQrTokenV2Payload {
  version: typeof QR_TOKEN_VERSION_2;
  contractAddress: string;
  network: string;
  deliveryId: string;
  nonce: string;
  issuedAt: number;
  expiresAt: number;
}

export interface HandoffQrTokenV2 extends HandoffQrTokenV2Payload {
  signature: string;
}

export interface HandoffQrV2Context {
  deliveryId: string;
  contractAddress: string;
  network: string;
}

/**
 * Canonical serialization for signing: fixed field order and `|` separators, so
 * two encoders always produce the same bytes for the same payload.
 */
export function canonicalHandoffQrV2Payload(payload: HandoffQrTokenV2Payload): string {
  return [
    payload.version,
    payload.contractAddress,
    payload.network,
    payload.deliveryId,
    payload.nonce,
    payload.issuedAt,
    payload.expiresAt,
  ].join('|');
}

function signHandoffQrV2Payload(payload: HandoffQrTokenV2Payload): string {
  return crypto
    .createHmac('sha256', getQrTokenSecret())
    .update(canonicalHandoffQrV2Payload(payload))
    .digest('hex');
}

/** Validate the contract and network context before a token can be signed. */
export function assertHandoffQrV2Context(context: HandoffQrV2Context): void {
  if (!context.deliveryId) throw new Error('deliveryId is required for a v2 handoff token');
  if (!CONTRACT_ADDRESS_PATTERN.test(context.contractAddress)) {
    throw new Error('contractAddress must be a C... Soroban contract address');
  }
  if (!context.network || context.network.trim() !== context.network) {
    throw new Error('network must be a non-empty network name without surrounding whitespace');
  }
}

export function generateHandoffQrV2(
  context: HandoffQrV2Context,
  now = Date.now(),
  nonce = crypto.randomUUID(),
): string {
  assertHandoffQrV2Context(context);
  const payload: HandoffQrTokenV2Payload = {
    version: QR_TOKEN_VERSION_2,
    contractAddress: context.contractAddress,
    network: context.network,
    deliveryId: context.deliveryId,
    nonce,
    issuedAt: now,
    expiresAt: now + getQrTokenTtlSeconds() * 1000,
  };
  const token: HandoffQrTokenV2 = { ...payload, signature: signHandoffQrV2Payload(payload) };
  return Buffer.from(JSON.stringify(token)).toString('base64url');
}

export function verifyHandoffQrV2(token: string): HandoffQrTokenV2Payload {
  let decoded: HandoffQrTokenV2;
  try {
    decoded = JSON.parse(Buffer.from(token, 'base64url').toString('utf-8')) as HandoffQrTokenV2;
  } catch {
    throw new Error('Invalid QR token format');
  }

  if (
    !decoded ||
    typeof decoded !== 'object' ||
    decoded.version !== QR_TOKEN_VERSION_2 ||
    typeof decoded.contractAddress !== 'string' ||
    typeof decoded.network !== 'string' ||
    typeof decoded.deliveryId !== 'string' ||
    !decoded.deliveryId ||
    typeof decoded.nonce !== 'string' ||
    typeof decoded.issuedAt !== 'number' ||
    typeof decoded.expiresAt !== 'number' ||
    typeof decoded.signature !== 'string'
  ) {
    throw new Error('Invalid QR token format');
  }

  if (Date.now() >= decoded.expiresAt) throw new Error('QR token has expired');

  const { signature, ...payload } = decoded;
  const expected = Buffer.from(signHandoffQrV2Payload(payload), 'hex');
  const actual = Buffer.from(signature, 'hex');
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
    throw new Error('Invalid QR token signature');
  }

  return payload;
}

export type VerifiedHandoffToken =
  | { version: typeof QR_TOKEN_VERSION_1; deliveryId: string; expiresAt: number }
  | HandoffQrTokenV2Payload;

/** Verify a v1 or v2 token, keeping v1 valid while v2 rolls out. */
export function verifyHandoffQrToken(token: string): VerifiedHandoffToken {
  let version: unknown;
  try {
    version = (JSON.parse(Buffer.from(token, 'base64url').toString('utf-8')) as { version?: unknown })
      .version;
  } catch {
    throw new Error('Invalid QR token format');
  }

  if (version === QR_TOKEN_VERSION_2) return verifyHandoffQrV2(token);
  const legacy = verifyQrToken(token);
  return { version: QR_TOKEN_VERSION_1, ...legacy };
}
