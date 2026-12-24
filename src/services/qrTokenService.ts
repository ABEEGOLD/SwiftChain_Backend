import crypto from 'crypto';
import env from '../config/env';
import logger from '../config/logger';
import prometheusMetricsService from './prometheusMetricsService';

export type QrTokenVersion = 1 | 2;

export const QR_HANDOFF_CONTRACT = 'swiftchain.handoff';
export const QR_V1_TYPE = 'swiftchain_handoff';
const MAX_ISSUED_AT_FUTURE_SKEW_MS = 5 * 60 * 1000;

export interface HandoffQrTokenV1 {
  deliveryId: string;
  expiresAt: number;
  nonce: string;
  signature: string;
  v?: number;
}

export interface HandoffQrTokenV2Payload {
  contract: typeof QR_HANDOFF_CONTRACT;
  deliveryId: string;
  expiresAt: string;
  issuedAt: string;
  nonce: string;
  v: 2;
}

export interface VerifiedQrToken {
  deliveryId: string;
  expiresAt: number;
  version: QrTokenVersion;
  legacy: boolean;
  contract?: string;
  issuedAt?: number;
  nonce?: string;
}

export interface ParsedOuterQrPayload {
  version: QrTokenVersion;
  legacy: boolean;
  deliveryId: string;
  token: string;
  expiresAt?: string;
  contract?: string;
}

export class QrTokenValidationError extends Error {
  public readonly code: 'malformed' | 'forged' | 'expired' | 'unsupported_version' | 'v1_disabled';

  constructor(
    message: string,
    code: 'malformed' | 'forged' | 'expired' | 'unsupported_version' | 'v1_disabled',
  ) {
    super(message);
    this.name = 'QrTokenValidationError';
    this.code = code;
  }
}

export const QR_TOKEN_TTL_DEFAULT_SECONDS = 1800;
export const QR_TOKEN_TTL_MIN_SECONDS = 1;
export const QR_TOKEN_TTL_MAX_SECONDS = 86400;

/**
 * QR token TTL in seconds (issue #380 expiry policy).
 *
 * A runtime `QR_TOKEN_TTL_SECONDS` override is parsed strictly: blank means
 * the default, and only decimal digits are accepted, so spellings Number()
 * would otherwise coerce into range ("1.5", "-5", "0x10") are rejected.
 * When the variable is unset entirely, the validated config value applies
 * (see `src/config/env.ts`, which enforces the same bounds at boot).
 */
export function getQrTokenTtlSeconds(): number {
  const raw = process.env.QR_TOKEN_TTL_SECONDS;
  if (raw === undefined) {
    const configured = env.QR_TOKEN_TTL_SECONDS ?? QR_TOKEN_TTL_DEFAULT_SECONDS;
    if (
      !Number.isInteger(configured) ||
      configured < QR_TOKEN_TTL_MIN_SECONDS ||
      configured > QR_TOKEN_TTL_MAX_SECONDS
    ) {
      throw new Error(
        `QR_TOKEN_TTL_SECONDS must be an integer between ${QR_TOKEN_TTL_MIN_SECONDS} and ${QR_TOKEN_TTL_MAX_SECONDS}`,
      );
    }
    return configured;
  }
  const trimmed = raw.trim();
  if (!trimmed) return QR_TOKEN_TTL_DEFAULT_SECONDS;
  const ttl = /^\d+$/.test(trimmed) ? Number(trimmed) : NaN;
  if (!Number.isInteger(ttl) || ttl < QR_TOKEN_TTL_MIN_SECONDS || ttl > QR_TOKEN_TTL_MAX_SECONDS) {
    throw new Error(
      `QR_TOKEN_TTL_SECONDS must be an integer between ${QR_TOKEN_TTL_MIN_SECONDS} and ${QR_TOKEN_TTL_MAX_SECONDS}`,
    );
  }
  return ttl;
}

export function getQrTokenSecret(): string {
  const secret = process.env.QR_TOKEN_SECRET ?? process.env.JWT_SECRET ?? env.QR_TOKEN_SECRET ?? '';
  if (secret.length < 16) throw new Error('QR_TOKEN_SECRET must contain at least 16 characters');
  return secret;
}

/**
 * Feature flag controlling whether legacy v1 HMAC QR tokens are accepted
 * alongside v2 contract-linked tokens. Defaults to `true`.
 */
export function isQrV1Allowed(): boolean {
  const raw = process.env.QR_V1_ALLOWED;
  if (raw !== undefined && raw.trim() !== '') {
    return raw.trim().toLowerCase() !== 'false';
  }
  return env.QR_V1_ALLOWED;
}

/** Generate a legacy v1 HMAC-signed QR token. */
export function generateV1QrToken(
  deliveryId: string,
  now = Date.now(),
  nonce = crypto.randomUUID(),
): string {
  const expiresAt = now + getQrTokenTtlSeconds() * 1000;
  const payload = `${deliveryId}:${expiresAt}:${nonce}`;
  const signature = crypto.createHmac('sha256', getQrTokenSecret()).update(payload).digest('hex');
  return Buffer.from(JSON.stringify({ deliveryId, expiresAt, nonce, signature })).toString(
    'base64url',
  );
}

/** Generate a v2 contract-linked QR token (`<base64url payload>.<base64url signature>`). */
export function generateV2QrToken(
  deliveryId: string,
  now = Date.now(),
  nonce = crypto.randomUUID(),
): string {
  const expiresAtMs = now + getQrTokenTtlSeconds() * 1000;
  const canonicalPayload: HandoffQrTokenV2Payload = {
    contract: QR_HANDOFF_CONTRACT,
    deliveryId,
    expiresAt: new Date(expiresAtMs).toISOString(),
    issuedAt: new Date(now).toISOString(),
    nonce,
    v: 2,
  };
  const payloadSegment = Buffer.from(JSON.stringify(canonicalPayload), 'utf-8').toString(
    'base64url',
  );
  const signatureSegment = crypto
    .createHmac('sha256', getQrTokenSecret())
    .update(payloadSegment)
    .digest('base64url');
  return `${payloadSegment}.${signatureSegment}`;
}

export function hashQrToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function parseUtcRfc3339(value: unknown, fieldName: string): number {
  if (typeof value !== 'string' || !value.endsWith('Z')) {
    throw new QrTokenValidationError(`Invalid QR token ${fieldName} timestamp`, 'malformed');
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    throw new QrTokenValidationError(`Invalid QR token ${fieldName} timestamp`, 'malformed');
  }
  return parsed;
}

function verifyV2Token(token: string, now: number): VerifiedQrToken {
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new QrTokenValidationError('Invalid QR token format', 'malformed');
  }
  const [payloadSegment, signatureSegment] = parts;

  let decoded: Record<string, unknown>;
  try {
    decoded = JSON.parse(Buffer.from(payloadSegment, 'base64url').toString('utf-8')) as Record<
      string,
      unknown
    >;
  } catch {
    throw new QrTokenValidationError('Invalid QR token format', 'malformed');
  }

  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
    throw new QrTokenValidationError('Invalid QR token format', 'malformed');
  }

  const version = decoded.v;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    throw new QrTokenValidationError('Invalid QR token version', 'malformed');
  }
  if (version > 2) {
    throw new QrTokenValidationError(
      `Unsupported QR token version: ${version}`,
      'unsupported_version',
    );
  }
  if (version !== 2) {
    throw new QrTokenValidationError('Invalid QR token format', 'malformed');
  }

  if (decoded.contract !== QR_HANDOFF_CONTRACT) {
    throw new QrTokenValidationError('Invalid QR token contract', 'malformed');
  }
  if (typeof decoded.deliveryId !== 'string' || !decoded.deliveryId) {
    throw new QrTokenValidationError('Invalid QR token format', 'malformed');
  }
  if (typeof decoded.nonce !== 'string' || !decoded.nonce) {
    throw new QrTokenValidationError('Invalid QR token format', 'malformed');
  }

  const expiresAtMs = parseUtcRfc3339(decoded.expiresAt, 'expiresAt');
  const issuedAtMs = parseUtcRfc3339(decoded.issuedAt, 'issuedAt');

  const expectedSig = crypto
    .createHmac('sha256', getQrTokenSecret())
    .update(payloadSegment)
    .digest();
  let actualSig: Buffer;
  try {
    actualSig = Buffer.from(signatureSegment, 'base64url');
  } catch {
    throw new QrTokenValidationError('Invalid QR token signature', 'forged');
  }

  if (actualSig.length !== expectedSig.length || !crypto.timingSafeEqual(actualSig, expectedSig)) {
    throw new QrTokenValidationError('Invalid QR token signature', 'forged');
  }

  if (issuedAtMs > now + MAX_ISSUED_AT_FUTURE_SKEW_MS) {
    throw new QrTokenValidationError('QR token issuedAt is in the future', 'malformed');
  }
  if (now >= expiresAtMs) {
    throw new QrTokenValidationError('QR token has expired', 'expired');
  }

  return {
    deliveryId: decoded.deliveryId,
    expiresAt: expiresAtMs,
    version: 2,
    legacy: false,
    contract: QR_HANDOFF_CONTRACT,
    issuedAt: issuedAtMs,
    nonce: decoded.nonce,
  };
}

function verifyV1Token(token: string, now: number): VerifiedQrToken {
  if (!isQrV1Allowed()) {
    throw new QrTokenValidationError('Legacy v1 QR tokens are disabled', 'v1_disabled');
  }

  let decoded: HandoffQrTokenV1;
  try {
    decoded = JSON.parse(Buffer.from(token, 'base64url').toString('utf-8')) as HandoffQrTokenV1;
  } catch {
    throw new QrTokenValidationError('Invalid QR token format', 'malformed');
  }

  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
    throw new QrTokenValidationError('Invalid QR token format', 'malformed');
  }

  if (decoded.v !== undefined) {
    if (typeof decoded.v !== 'number' || !Number.isInteger(decoded.v) || decoded.v < 1) {
      throw new QrTokenValidationError('Invalid QR token version', 'malformed');
    }
    if (decoded.v > 2) {
      throw new QrTokenValidationError(
        `Unsupported QR token version: ${decoded.v}`,
        'unsupported_version',
      );
    }
    if (decoded.v !== 1) {
      throw new QrTokenValidationError('Invalid QR token format', 'malformed');
    }
  }

  if (
    typeof decoded.deliveryId !== 'string' ||
    !decoded.deliveryId ||
    typeof decoded.expiresAt !== 'number' ||
    !Number.isFinite(decoded.expiresAt) ||
    decoded.expiresAt <= 0 ||
    typeof decoded.nonce !== 'string' ||
    !decoded.nonce ||
    typeof decoded.signature !== 'string' ||
    !/^[0-9a-f]{64}$/i.test(decoded.signature)
  ) {
    throw new QrTokenValidationError('Invalid QR token format', 'malformed');
  }

  // Signature first (#380): a forged token learns nothing about expiry.
  // A token is valid strictly before its expiry instant (now < expiresAt).
  const payload = `${decoded.deliveryId}:${decoded.expiresAt}:${decoded.nonce}`;
  const expected = crypto.createHmac('sha256', getQrTokenSecret()).update(payload).digest('hex');
  const actualBuffer = Buffer.from(decoded.signature, 'hex');
  const expectedBuffer = Buffer.from(expected, 'hex');
  if (
    actualBuffer.length !== expectedBuffer.length ||
    !crypto.timingSafeEqual(actualBuffer, expectedBuffer)
  ) {
    throw new QrTokenValidationError('Invalid QR token signature', 'forged');
  }

  if (now >= decoded.expiresAt) {
    throw new QrTokenValidationError('QR token has expired', 'expired');
  }

  logger.warn('qr_v1_legacy_used', {
    event: 'qr_v1_legacy_used',
    deliveryId: decoded.deliveryId,
    version: 1,
  });
  prometheusMetricsService.recordQrV1LegacyUsed();

  return {
    deliveryId: decoded.deliveryId,
    expiresAt: decoded.expiresAt,
    version: 1,
    legacy: true,
    nonce: decoded.nonce,
  };
}

/**
 * Verify the JSON v2 encoding issued by src/utils/qrToken.generateQrToken
 * (#378): base64url({ deliveryId, expiresAt, nonce, signature, version: 2 })
 * with signature = HMAC over `v2:${deliveryId}:${expiresAt}:${nonce}`.
 * Tokens generated for deliveries use this encoding, so handoff verification
 * must accept it alongside the contract-linked v2 encoding above.
 */
function verifyJsonV2Token(decoded: Record<string, unknown>): VerifiedQrToken {
  if (
    typeof decoded.deliveryId !== 'string' ||
    !decoded.deliveryId ||
    typeof decoded.expiresAt !== 'number' ||
    !Number.isFinite(decoded.expiresAt) ||
    typeof decoded.nonce !== 'string' ||
    !decoded.nonce ||
    typeof decoded.signature !== 'string'
  ) {
    throw new QrTokenValidationError('Invalid QR token format', 'malformed');
  }

  const payload = `v2:${decoded.deliveryId}:${decoded.expiresAt}:${decoded.nonce}`;
  const expected = crypto.createHmac('sha256', getQrTokenSecret()).update(payload).digest('hex');
  const actualBuffer = Buffer.from(decoded.signature, 'hex');
  const expectedBuffer = Buffer.from(expected, 'hex');
  if (
    actualBuffer.length !== expectedBuffer.length ||
    !crypto.timingSafeEqual(actualBuffer, expectedBuffer)
  ) {
    throw new QrTokenValidationError('Invalid QR token signature', 'forged');
  }

  if (Date.now() >= decoded.expiresAt) {
    throw new QrTokenValidationError('QR token has expired', 'expired');
  }

  return {
    deliveryId: decoded.deliveryId,
    expiresAt: decoded.expiresAt,
    version: 2,
    legacy: false,
    nonce: decoded.nonce,
  };
}

/**
 * Verify a versioned handoff QR token, routing contract-linked v2
 * (`<payload>.<sig>`), JSON v2 (`version: 2`, #378) and legacy v1 HMAC
 * tokens through their respective validation paths.
 */
export function verifyQrToken(token: string, now = Date.now()): VerifiedQrToken {
  if (typeof token !== 'string' || !token.trim()) {
    throw new QrTokenValidationError('Invalid QR token format', 'malformed');
  }
  if (token.includes('.')) {
    return verifyV2Token(token, now);
  }
  return verifyV1Token(token, now);
}

/**
 * Negotiate and parse an outer QR JSON envelope into v1 or v2 structure.
 */
export function parseOuterQrPayload(raw: string): ParsedOuterQrPayload {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new QrTokenValidationError('Invalid QR payload JSON', 'malformed');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new QrTokenValidationError('Invalid QR payload JSON', 'malformed');
  }

  if (parsed.v !== undefined) {
    if (typeof parsed.v !== 'number' || !Number.isInteger(parsed.v) || parsed.v < 1) {
      throw new QrTokenValidationError('Invalid QR payload version', 'malformed');
    }
    if (parsed.v > 2) {
      throw new QrTokenValidationError(
        `Unsupported QR payload version: ${parsed.v}`,
        'unsupported_version',
      );
    }
    if (parsed.v === 2) {
      if (
        parsed.contract !== QR_HANDOFF_CONTRACT ||
        typeof parsed.deliveryId !== 'string' ||
        !parsed.deliveryId ||
        typeof parsed.token !== 'string' ||
        !parsed.token ||
        typeof parsed.expiresAt !== 'string' ||
        !parsed.expiresAt
      ) {
        throw new QrTokenValidationError('Invalid v2 QR payload fields', 'malformed');
      }
      return {
        version: 2,
        legacy: false,
        deliveryId: parsed.deliveryId,
        token: parsed.token,
        expiresAt: parsed.expiresAt,
        contract: QR_HANDOFF_CONTRACT,
      };
    }
  }

  if (
    parsed.v === undefined &&
    parsed.contract === undefined &&
    parsed.type === QR_V1_TYPE &&
    typeof parsed.deliveryId === 'string' &&
    parsed.deliveryId &&
    typeof parsed.token === 'string' &&
    parsed.token
  ) {
    if (!isQrV1Allowed()) {
      throw new QrTokenValidationError('Legacy v1 QR tokens are disabled', 'v1_disabled');
    }
    return {
      version: 1,
      legacy: true,
      deliveryId: parsed.deliveryId,
      token: parsed.token,
    };
  }

  throw new QrTokenValidationError('Unrecognized QR payload format', 'malformed');
}

export const qrTokenService = {
  getQrTokenTtlSeconds,
  getQrTokenSecret,
  isQrV1Allowed,
  generateV1QrToken,
  generateV2QrToken,
  hashQrToken,
  verifyQrToken,
  parseOuterQrPayload,
};

export default qrTokenService;
