import { Types } from 'mongoose';
import env from '../config/env';
import logger from '../config/logger';
import EscrowDriftAlert, { EscrowDriftType, IEscrowDriftAlert } from '../models/EscrowDriftAlert';
import prometheusMetricsService from './prometheusMetricsService';

export interface EscrowReconciliationSnapshot {
  exists: boolean;
  status?: string;
  balance?: number;
  [key: string]: unknown;
}

export class EscrowReconciliationService {
  async reconcile(
    escrowId: string,
    offChain: EscrowReconciliationSnapshot,
    onChain: EscrowReconciliationSnapshot,
  ): Promise<IEscrowDriftAlert | null> {
    const drift = this.classify(offChain, onChain);
    if (!drift) {
      const open = await EscrowDriftAlert.findOne({ escrow: escrowId, resolved: false });
      if (open) {
        const resolvedAt = new Date();
        open.resolved = true;
        open.resolvedAt = resolvedAt;
        open.resolutionDurationMs = resolvedAt.getTime() - open.detectedAt.getTime();
        await open.save();
        prometheusMetricsService.recordEscrowDriftResolved();
        logger.info('[EscrowReconciliation] Drift alert resolved', {
          alertId: String(open._id),
          escrowId,
          resolutionDurationMs: open.resolutionDurationMs,
        });
      }
      return null;
    }

    const alert = await EscrowDriftAlert.findOneAndUpdate(
      { escrow: new Types.ObjectId(escrowId), driftType: drift.type, resolved: false },
      {
        $set: {
          delta: drift.delta,
          offChainSnapshot: offChain,
          onChainSnapshot: onChain,
        },
        $setOnInsert: { detectedAt: new Date() },
      },
      { upsert: true, new: true, runValidators: true },
    );
    logger.warn('[EscrowReconciliation] Escrow drift detected', {
      alertId: String(alert._id),
      escrowId,
      driftType: drift.type,
      delta: drift.delta,
      critical: drift.type === 'missing' || Math.abs(drift.delta ?? 0) > env.RECON_DRIFT_THRESHOLD,
    });
    if (alert.createdAt.getTime() === alert.updatedAt.getTime()) {
      prometheusMetricsService.recordEscrowDriftOpened();
    }
    return alert;
  }

  async listOpen(limit = 100): Promise<IEscrowDriftAlert[]> {
    return EscrowDriftAlert.find({ resolved: false }).sort({ detectedAt: -1 }).limit(limit).exec();
  }

  classify(
    offChain: EscrowReconciliationSnapshot,
    onChain: EscrowReconciliationSnapshot,
  ): { type: EscrowDriftType; delta?: number } | null {
    if (offChain.exists !== onChain.exists) return { type: 'missing' };
    if (offChain.status !== onChain.status) return { type: 'status' };
    const delta = Number(onChain.balance ?? 0) - Number(offChain.balance ?? 0);
    if (Math.abs(delta) > env.RECON_DRIFT_THRESHOLD) return { type: 'balance', delta };
    return null;
  }
}

export const escrowReconciliationService = new EscrowReconciliationService();
