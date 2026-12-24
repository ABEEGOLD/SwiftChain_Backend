/**
 * deliveryQrService.ts — one-time-use anti-replay handoff tokens (#377).
 *
 * Each QR token carries a nonce. Redeeming atomically claims the nonce:
 * Redis `SET key value NX PX ttl` when a Redis client is injected, otherwise
 * the Mongo unique index on HandoffNonceClaim.nonceHash. Only the first
 * claim wins; reuse is rejected (409) and audit-logged with hashed token,
 * device and time metadata. Revocation pre-claims the nonce as `revoked`,
 * so a revoked token can never be redeemed even before expiry.
 * Fail-closed: any store error rejects the redeem rather than allowing it.
 */
import crypto from 'crypto';
import { StatusCodes } from 'http-status-codes';
import HandoffNonceClaim from '../models/HandoffNonceClaim';
import auditService from './auditService';
import AppError from '../utils/AppError';
import logger from '../config/logger';
import { hashQrToken, verifyQrToken, QrTokenError } from '../utils/qrToken';

/** Minimal Redis seam (ioredis-compatible subset) for SETNX claims. */
export interface NonceRedisClient {
  set(
    key: string,
    value: string,
    mode: 'NX',
    expiryMode: 'PX',
    ttlMs: number,
  ): Promise<'OK' | null>;
  get(key: string): Promise<string | null>;
}

export interface ClaimMeta {
  device?: string;
  ip?: string;
  actorId?: string;
}

export interface ClaimedHandoff {
  deliveryId: string;
  expiresAt: number;
  nonce: string;
  version: 1 | 2;
  state: 'verified';
}

function nonceHash(nonce: string): string {
  return crypto.createHash('sha256').update(nonce).digest('hex');
}

function isDuplicateKey(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: number }).code === 11000;
}

export class DeliveryQrService {
  constructor(private readonly redis?: NonceRedisClient) {}

  private redisKey(hash: string): string {
    return `handoff:nonce:${hash}`;
  }

  /** Atomically claim `hash`; returns false when already claimed/revoked. */
  private async atomicClaim(
    hash: string,
    record: {
      tokenHash: string;
      deliveryId: string;
      state: 'claimed' | 'revoked';
      expiresAt: Date;
    },
    meta: ClaimMeta,
  ): Promise<boolean> {
    const ttlMs = Math.max(1, record.expiresAt.getTime() - Date.now());
    if (this.redis) {
      const result = await this.redis.set(this.redisKey(hash), record.state, 'NX', 'PX', ttlMs);
      if (result !== 'OK') return false;
      // Mirror to Mongo for audit/revocation visibility; Redis already won.
      await HandoffNonceClaim.updateOne(
        { nonceHash: hash },
        {
          $setOnInsert: {
            nonceHash: hash,
            ...record,
            device: meta.device?.slice(0, 512),
            ip: meta.ip?.slice(0, 64),
            claimedAt: new Date(),
          },
        },
        { upsert: true },
      );
      return true;
    }
    try {
      await HandoffNonceClaim.create({
        nonceHash: hash,
        ...record,
        device: meta.device?.slice(0, 512),
        ip: meta.ip?.slice(0, 64),
        claimedAt: new Date(),
      });
      return true;
    } catch (error) {
      if (isDuplicateKey(error)) return false;
      throw error;
    }
  }

  private async logReuse(deliveryId: string, token: string, meta: ClaimMeta): Promise<void> {
    logger.warn(
      `[DeliveryQrService] QR token reuse rejected delivery=${deliveryId} tokenHash=${hashQrToken(
        token,
      )} at=${new Date().toISOString()}`,
    );
    await auditService.recordHandoffScan({
      deliveryId,
      token: hashQrToken(token),
      outcome: 'reused',
      device: meta.device,
      ip: meta.ip,
      actorId: meta.actorId,
    });
    await auditService.flushHandoffScans();
  }

  /**
   * Verify + atomically claim a handoff token. Exactly one of N parallel
   * redeems succeeds; the rest get 409. Expired tokens align with the
   * lifecycle `expired` transition and are never claimed.
   */
  async claimHandoffToken(
    token: string,
    expectedDeliveryId: string,
    meta: ClaimMeta = {},
  ): Promise<ClaimedHandoff> {
    let decoded;
    try {
      decoded = verifyQrToken(token);
    } catch (error) {
      const outcome =
        error instanceof QrTokenError && error.code === 'expired' ? 'expired' : 'invalid';
      await auditService.recordHandoffScan({
        deliveryId: expectedDeliveryId,
        token: hashQrToken(token),
        outcome,
        device: meta.device,
        ip: meta.ip,
        actorId: meta.actorId,
      });
      await auditService.flushHandoffScans();
      throw error;
    }
    if (decoded.deliveryId !== expectedDeliveryId) {
      await this.logReuse(expectedDeliveryId, token, meta);
      throw new AppError('QR token does not belong to this delivery', StatusCodes.BAD_REQUEST);
    }

    const won = await this.atomicClaim(
      nonceHash(decoded.nonce),
      {
        tokenHash: hashQrToken(token),
        deliveryId: decoded.deliveryId,
        state: 'claimed',
        expiresAt: new Date(decoded.expiresAt),
      },
      meta,
    );
    if (!won) {
      await this.logReuse(decoded.deliveryId, token, meta);
      throw new AppError('QR token has already been used or revoked', StatusCodes.CONFLICT);
    }
    return { ...decoded, state: 'verified' };
  }

  /** Revoke a token before redemption; later redeems are rejected as reuse. */
  async revokeHandoffToken(token: string, meta: ClaimMeta = {}): Promise<{ revoked: boolean }> {
    const decoded = verifyQrToken(token);
    const won = await this.atomicClaim(
      nonceHash(decoded.nonce),
      {
        tokenHash: hashQrToken(token),
        deliveryId: decoded.deliveryId,
        state: 'revoked',
        expiresAt: new Date(decoded.expiresAt),
      },
      meta,
    );
    return { revoked: won };
  }

  /** True when the nonce is already claimed or revoked. */
  async isNonceClaimed(nonce: string): Promise<boolean> {
    const hash = nonceHash(nonce);
    if (this.redis) return (await this.redis.get(this.redisKey(hash))) !== null;
    return (await HandoffNonceClaim.exists({ nonceHash: hash })) !== null;
  }
}

export const deliveryQrService = new DeliveryQrService();
export default deliveryQrService;
