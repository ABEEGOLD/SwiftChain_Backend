import { Types } from 'mongoose';
import env from '../config/env';
import logger from '../config/logger';
import EscrowVerificationProof from '../models/EscrowVerificationProof';
import type { EscrowVerificationResponse } from '../interfaces/escrowVerification';
import prometheusMetricsService from './prometheusMetricsService';

export class VerificationProofCacheService {
  private readonly locks = new Map<string, Promise<void>>();

  async get(
    escrowId: string,
    network: string,
    ledger: number,
  ): Promise<EscrowVerificationResponse | null> {
    const entry = await EscrowVerificationProof.findOne({
      escrow: escrowId,
      network,
      ledger,
      state: 'active',
      expiresAt: { $gt: new Date() },
    }).lean();
    if (entry) prometheusMetricsService.recordEscrowVerifyCacheHit();
    return (entry?.payload as unknown as EscrowVerificationResponse | undefined) ?? null;
  }

  async set(
    escrowId: string,
    network: string,
    ledger: number,
    payload: EscrowVerificationResponse,
  ): Promise<void> {
    await this.withLock(`${network}:${escrowId}`, async () => {
      await EscrowVerificationProof.updateOne(
        { escrow: new Types.ObjectId(escrowId), network, ledger },
        {
          $set: {
            payload,
            state: 'active',
            expiresAt: new Date(Date.now() + env.VERIFY_CACHE_TTL_SECONDS * 1000),
          },
          $unset: { invalidatedAt: 1, invalidatedFromLedger: 1 },
        },
        { upsert: true },
      );
    });
  }

  async invalidateFromLedger(network: string, rollbackLedger: number): Promise<number> {
    const affected = await EscrowVerificationProof.find({
      network,
      ledger: { $gte: rollbackLedger },
      state: 'active',
    })
      .select({ escrow: 1 })
      .lean();
    const escrowIds = [...new Set(affected.map((entry) => String(entry.escrow)))];

    let invalidated = 0;
    for (const escrowId of escrowIds) {
      await this.withLock(`${network}:${escrowId}`, async () => {
        const result = await EscrowVerificationProof.updateMany(
          { escrow: escrowId, network, ledger: { $gte: rollbackLedger }, state: 'active' },
          {
            $set: {
              state: 'requires_refetch',
              invalidatedAt: new Date(),
              invalidatedFromLedger: rollbackLedger,
            },
          },
        );
        invalidated += result.modifiedCount;
      });
    }
    if (invalidated > 0) {
      prometheusMetricsService.recordEscrowProofInvalidated(invalidated);
      logger.warn('[VerificationProofCache] Reorg invalidated escrow proofs', {
        network,
        rollbackLedger,
        invalidated,
      });
    }
    return invalidated;
  }

  private async withLock<T>(key: string, action: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.locks.set(key, previous.then(() => current));
    await previous;
    try {
      return await action();
    } finally {
      release();
      if (this.locks.get(key) === current) this.locks.delete(key);
    }
  }
}

export const verificationProofCacheService = new VerificationProofCacheService();
