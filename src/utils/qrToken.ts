import crypto from 'crypto';

export interface HandoffQrToken {
  deliveryId: string;
  expiresAt: number;
  nonce: string;
  signature: string;
}

export function getQrTokenTtlSeconds(): number {
  const ttl = Number(process.env.QR_TOKEN_TTL_SECONDS ?? '1800');
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > 86400) {
    throw new Error('QR_TOKEN_TTL_SECONDS must be an integer between 1 and 86400');
  }
  return ttl;
}

export function getQrTokenSecret(): string {
  const secret = process.env.QR_TOKEN_SECRET ?? process.env.JWT_SECRET ?? '';
  if (secret.length < 16) throw new Error('QR_TOKEN_SECRET must contain at least 16 characters');
  return secret;
}

export function generateQrToken(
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

export function hashQrToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function verifyQrToken(token: string): { deliveryId: string; expiresAt: number } {
  let decoded: HandoffQrToken;
  try {
    decoded = JSON.parse(Buffer.from(token, 'base64url').toString('utf-8')) as HandoffQrToken;
  } catch {
    throw new Error('Invalid QR token format');
  }

  if (
    !decoded ||
    typeof decoded.deliveryId !== 'string' ||
    !decoded.deliveryId ||
    typeof decoded.expiresAt !== 'number' ||
    typeof decoded.nonce !== 'string' ||
    typeof decoded.signature !== 'string'
  ) {
    throw new Error('Invalid QR token format');
  }

  if (Date.now() >= decoded.expiresAt) throw new Error('QR token has expired');

  const payload = `${decoded.deliveryId}:${decoded.expiresAt}:${decoded.nonce}`;
  const expected = crypto.createHmac('sha256', getQrTokenSecret()).update(payload).digest('hex');
  const actualBuffer = Buffer.from(decoded.signature, 'hex');
  const expectedBuffer = Buffer.from(expected, 'hex');
  if (
    actualBuffer.length !== expectedBuffer.length ||
    !crypto.timingSafeEqual(actualBuffer, expectedBuffer)
  ) {
    throw new Error('Invalid QR token signature');
  }

  return { deliveryId: decoded.deliveryId, expiresAt: decoded.expiresAt };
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
