/**
 * Escrow release pre-approval service (#352).
 *
 * The recommended delivery flow connects a successful QR handoff to an
 * automatic escrow release. Rather than have the frontend re-assert
 * authorization at release time, a successful handoff mints a short-lived,
 * signed pre-approval bound to one escrow and one nonce, which the release
 * flow redeems exactly once.
 *
 * ## Security model
 *
 * Three independent guards back the token, so compromising one does not
 * forge a release:
 *
 * 1. **Signature** — the payload is HMAC-SHA256'd with
 *    `ESCROW_PREAPPROVAL_SECRET` and compared in constant time, so a client
 *    cannot alter the escrow id, nonce or expiry it was issued.
 * 2. **Redis TTL** — the nonce is recorded under a key that expires after
 *    `ESCROW_PREAPPROVAL_TTL_SECONDS`, so a token outlives its window nowhere.
 * 3. **Atomic consumption** — redemption deletes the nonce key with a Lua
 *    script, so exactly one of N concurrent redemptions wins and every replay
 *    is rejected.
 *
 * ## Why consumption sits outside the release lock
 *
 * `escrowService.releaseEscrow` already serialises on the Redlock resource
 * `escrow:release:<escrowId>`. Redlock is not re-entrant, so consuming the
 * nonce inside that same lock before delegating would deadlock. Instead the
 * nonce is consumed atomically in Redis and the release is then delegated to
 * the existing path, which takes the lock itself. A pre-approval redeem and a
 * manual release therefore still serialise against each other at the same
 * point they always did, and the escrow's own transaction-hash idempotency
 * check remains the final backstop.
 */

import crypto from 'crypto';
import httpStatus from 'http-status-codes';
import env from '../config/env';
import logger from '../config/logger';
import { getRedisClient } from '../config/redis';
import type { IEscrow } from '../models/Escrow';
import { EscrowStatus } from '../models/Escrow';
import { escrowRepository } from '../repositories/EscrowRepository';
import { AppError } from '../utils/AppError';
import { escrowService } from './escrow.service';
import { proofOfDeliveryService } from './proofOfDeliveryService';

// ─── Contract ─────────────────────────────────────────────────────────────────

/** Version marker on the signed payload, so the format can evolve. */
export const PREAPPROVAL_TOKEN_VERSION = 1;

/** Redis key namespace for issued, unredeemed nonces. */
const NONCE_KEY_PREFIX = 'escrow:preapproval';

/** The signed body of a pre-approval token. */
export interface PreapprovalPayload {
  v: number;
  escrowId: string;
  deliveryId: string;
  nonce: string;
  /** Issued-at, epoch seconds. */
  iat: number;
  /** Expiry, epoch seconds. */
  exp: number;
}

/** What the issue endpoint returns. */
export interface IssuedPreapproval {
  token: string;
  nonce: string;
  escrowId: string;
  deliveryId: string;
  issuedAt: string;
  expiresAt: string;
  expiresInSeconds: number;
}

/** Input for redeeming a pre-approval and releasing the escrow. */
export interface RedeemPreapprovalInput {
  token: string;
  /** Transaction hash of the on-chain release operation. */
  transactionHash: string;
  /** Ledger sequence for the audit trail. */
  ledger?: number;
  /** User id initiating the redemption. */
  redeemedBy?: string;
}

/** Result of a successful redemption. */
export interface RedeemedPreapproval {
  escrow: IEscrow;
  nonce: string;
  redeemedAt: string;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Deterministic serialisation of the payload.
 *
 * Key order is fixed explicitly rather than relying on `JSON.stringify` of an
 * object literal, so a signature stays verifiable regardless of how the
 * payload was constructed.
 */
function canonicalise(payload: PreapprovalPayload): string {
  return JSON.stringify([
    payload.v,
    payload.escrowId,
    payload.deliveryId,
    payload.nonce,
    payload.iat,
    payload.exp,
  ]);
}

function sign(payload: PreapprovalPayload): string {
  return crypto
    .createHmac('sha256', env.ESCROW_PREAPPROVAL_SECRET)
    .update(canonicalise(payload))
    .digest('hex');
}

/** Compare two hex signatures without leaking position through timing. */
function signaturesMatch(expected: string, actual: string): boolean {
  const expectedBuffer = Buffer.from(expected, 'hex');
  let actualBuffer: Buffer;
  try {
    actualBuffer = Buffer.from(actual, 'hex');
  } catch {
    return false;
  }
  return (
    actualBuffer.length === expectedBuffer.length &&
    actualBuffer.length > 0 &&
    crypto.timingSafeEqual(actualBuffer, expectedBuffer)
  );
}

/** `<base64url(payload)>.<hex signature>` */
function encodeToken(payload: PreapprovalPayload): string {
  const body = Buffer.from(canonicalise(payload), 'utf8').toString('base64url');
  return `${body}.${sign(payload)}`;
}

/**
 * Decode and authenticate a token.
 *
 * Returns `null` for anything malformed or unsigned; the caller maps that to a
 * single generic rejection so the response never reveals which check failed.
 */
export function decodeToken(token: string): PreapprovalPayload | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;

  const [body, signature] = parts;
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }

  if (!Array.isArray(decoded) || decoded.length !== 6) return null;
  const [v, escrowId, deliveryId, nonce, iat, exp] = decoded;

  if (
    typeof v !== 'number' ||
    typeof escrowId !== 'string' ||
    typeof deliveryId !== 'string' ||
    typeof nonce !== 'string' ||
    typeof iat !== 'number' ||
    typeof exp !== 'number'
  ) {
    return null;
  }

  const payload: PreapprovalPayload = { v, escrowId, deliveryId, nonce, iat, exp };
  return signaturesMatch(sign(payload), signature) ? payload : null;
}

/** The Redis key holding an issued, unredeemed nonce. */
function nonceKey(escrowId: string, nonce: string): string {
  return `${NONCE_KEY_PREFIX}:${escrowId}:${nonce}`;
}

/**
 * Redis is the only store that can make redemption single-use, so a missing
 * client is a hard failure rather than a silent downgrade — issuing a token
 * that cannot be invalidated would be worse than refusing to issue one.
 */
function requireRedis(): NonNullable<ReturnType<typeof getRedisClient>> {
  const client = getRedisClient();
  if (!client) {
    throw new AppError(
      'Release pre-approval is unavailable: no Redis connection.',
      httpStatus.SERVICE_UNAVAILABLE,
    );
  }
  return client;
}

/**
 * Delete a key only if it exists, reporting whether this call was the one that
 * removed it. `DEL` already returns the number of keys removed and is itself
 * atomic, so a single round trip settles the race between concurrent
 * redemptions.
 */
async function consumeNonce(escrowId: string, nonce: string): Promise<boolean> {
  const client = requireRedis();
  const removed = await client.del(nonceKey(escrowId, nonce));
  return removed > 0;
}

// ─── Service ──────────────────────────────────────────────────────────────────

export class EscrowReleasePreapprovalService {
  /**
   * Mint a pre-approval for an escrow whose handoff has been verified.
   *
   * @throws 404 when no escrow matches, 409 when it is not releasable,
   *         422 when proof of delivery is missing or fails verification.
   */
  async issue(escrowId: string): Promise<IssuedPreapproval> {
    const escrow = await this.resolveEscrow(escrowId);
    const deliveryId = String(escrow.delivery);

    if (escrow.status !== EscrowStatus.LOCKED) {
      throw new AppError(
        `Escrow cannot be pre-approved for release from status: ${escrow.status}`,
        httpStatus.CONFLICT,
      );
    }

    // The handoff must be on record *and* its attestation must verify before a
    // pre-approval is minted — this endpoint exists precisely so the release
    // path can trust the token instead of re-checking authorization.
    await proofOfDeliveryService.assertProofOfDeliveryExists(deliveryId);
    const proof = await proofOfDeliveryService.getProofOfDelivery(deliveryId);
    if (!proof || !proofOfDeliveryService.verifySignedPayload(proof)) {
      throw new AppError(
        'Proof of delivery attestation could not be verified for this delivery.',
        httpStatus.UNPROCESSABLE_ENTITY,
      );
    }

    const client = requireRedis();
    const ttlSeconds = env.ESCROW_PREAPPROVAL_TTL_SECONDS;
    const nonce = crypto.randomBytes(16).toString('hex');
    const issuedAtMs = Date.now();
    const iat = Math.floor(issuedAtMs / 1000);

    const payload: PreapprovalPayload = {
      v: PREAPPROVAL_TOKEN_VERSION,
      escrowId: String(escrow._id),
      deliveryId,
      nonce,
      iat,
      exp: iat + ttlSeconds,
    };

    // Recorded before the token is handed out: a token whose nonce is absent
    // is treated as spent, so failing here must not produce a usable token.
    await client.set(nonceKey(payload.escrowId, nonce), String(iat), 'EX', ttlSeconds);

    logger.info(
      `[EscrowPreapproval] Issued release pre-approval — escrow=${payload.escrowId} ` +
        `delivery=${deliveryId} ttl=${ttlSeconds}s`,
    );

    return {
      token: encodeToken(payload),
      nonce,
      escrowId: payload.escrowId,
      deliveryId,
      issuedAt: new Date(issuedAtMs).toISOString(),
      expiresAt: new Date(payload.exp * 1000).toISOString(),
      expiresInSeconds: ttlSeconds,
    };
  }

  /**
   * Redeem a pre-approval and release the escrow.
   *
   * The nonce is consumed before the release is delegated, so a replay is
   * rejected even if the first attempt's release later fails.
   *
   * @throws 401 for a token that is malformed, unsigned or expired,
   *         409 when the token has already been redeemed.
   */
  async redeem(input: RedeemPreapprovalInput): Promise<RedeemedPreapproval> {
    const payload = decodeToken(input.token.trim());
    if (!payload || payload.v !== PREAPPROVAL_TOKEN_VERSION) {
      throw new AppError('Invalid release pre-approval token.', httpStatus.UNAUTHORIZED);
    }

    if (payload.exp * 1000 <= Date.now()) {
      throw new AppError('Release pre-approval token has expired.', httpStatus.UNAUTHORIZED);
    }

    const consumed = await consumeNonce(payload.escrowId, payload.nonce);
    if (!consumed) {
      // Either already redeemed, or the TTL lapsed between the signature check
      // and this call. Both are replays as far as the caller is concerned.
      logger.warn(
        `[EscrowPreapproval] Rejected replayed or expired pre-approval — ` +
          `escrow=${payload.escrowId} nonce=${payload.nonce}`,
      );
      throw new AppError(
        'Release pre-approval has already been redeemed or has expired.',
        httpStatus.CONFLICT,
      );
    }

    logger.info(
      `[EscrowPreapproval] Redeeming release pre-approval — escrow=${payload.escrowId} ` +
        `tx=${input.transactionHash}`,
    );

    // Delegates to the existing Redlock-guarded release path, which remains
    // the single serialisation point between this and a manual release.
    const escrow = await escrowService.releaseEscrow({
      escrowId: payload.escrowId,
      transactionHash: input.transactionHash,
      ledger: input.ledger,
      releasedBy: input.redeemedBy,
    });

    return { escrow, nonce: payload.nonce, redeemedAt: new Date().toISOString() };
  }

  /**
   * Resolve an escrow by ObjectId or Soroban contract id.
   *
   * Mirrors what `releaseEscrow` accepts, so a caller can pre-approve with the
   * same identifier it later releases with.
   */
  private async resolveEscrow(escrowId: string): Promise<IEscrow> {
    const trimmed = escrowId.trim();
    const escrow =
      (await escrowRepository.findById(trimmed)) ??
      (await escrowRepository.findByContractId(trimmed));

    if (!escrow) {
      throw new AppError(`No escrow found for id ${trimmed}`, httpStatus.NOT_FOUND);
    }
    return escrow;
  }
}

export const escrowReleasePreapprovalService = new EscrowReleasePreapprovalService();
