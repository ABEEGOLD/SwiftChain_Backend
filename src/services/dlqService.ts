import { DlqEntry, IDlqEntry, DlqStatus } from '../models/DlqEntry';
import AppError from '../utils/AppError';
import { StatusCodes } from 'http-status-codes';
import { Types } from 'mongoose';
import prometheusMetricsService from './prometheusMetricsService';

// We import stellarService inside the function to avoid circular dependencies
// since stellarService will import dlqService.
export class DlqService {
  /**
   * Add a failed transaction to the Dead Letter Queue.
   */
  public async addEntry(payload: any, errorReason: string): Promise<IDlqEntry> {
    const eventHash = payload?.transactionHash
      ? `${String(payload.eventType ?? payload.topic ?? 'event')}:${String(payload.transactionHash)}`
      : undefined;
    const entry = await DlqEntry.findOneAndUpdate(
      eventHash ? { eventHash } : { _id: new Types.ObjectId() },
      {
        $setOnInsert: {
          payload,
          errorReason,
          status: DlqStatus.PENDING,
          retryCount: 0,
          attemptCount: Number(payload?.attemptCount ?? 0),
          eventHash,
          topic: payload?.eventType ?? payload?.topic,
          ledger: payload?.ledgerSequence ?? payload?.ledger,
          enqueuedAt: new Date(),
        },
      },
      { upsert: true, new: true, runValidators: true },
    ).exec();
    if (!entry) {
      throw new AppError('Failed to persist DLQ entry', StatusCodes.INTERNAL_SERVER_ERROR);
    }
    prometheusMetricsService.recordEventDlqEnqueued();
    return entry;
  }

  /**
   * List DLQ entries with pagination.
   */
  public async listEntries(
    page: number = 1,
    limit: number = 10,
    filters: { status?: DlqStatus; topic?: string; ledger?: number } = {},
  ): Promise<{ data: IDlqEntry[]; total: number }> {
    const skip = (page - 1) * limit;
    const query = {
      ...(filters.status ? { status: filters.status } : {}),
      ...(filters.topic ? { topic: filters.topic } : {}),
      ...(filters.ledger !== undefined ? { ledger: filters.ledger } : {}),
    };
    const [data, total] = await Promise.all([
      DlqEntry.find(query).sort({ createdAt: -1 }).skip(skip).limit(limit).exec(),
      DlqEntry.countDocuments(query).exec(),
    ]);

    return { data, total };
  }

  public async retryMany(ids: string[], actorId?: string | null): Promise<unknown[]> {
    const uniqueIds = [...new Set(ids)];
    return Promise.all(uniqueIds.map((id) => this.retryEntry(id, actorId)));
  }

  public async deleteEntries(ids: string[]): Promise<number> {
    const result = await DlqEntry.deleteMany({ _id: { $in: [...new Set(ids)] } });
    return result.deletedCount;
  }

  /**
   * Retry a specific DLQ entry.
   */
  public async retryEntry(id: string, actorId?: string | null): Promise<any> {
    const entry = await DlqEntry.findById(id);
    if (!entry) {
      throw new AppError('DLQ entry not found', StatusCodes.NOT_FOUND);
    }

    if (entry.status === DlqStatus.RESOLVED) {
      throw new AppError('DLQ entry is already resolved', StatusCodes.BAD_REQUEST);
    }

    // Increment retry count
    entry.retryCount += 1;
    entry.status = DlqStatus.RETRIED;
    await entry.save();

    try {
      // Escalated indexer events re-drive through the EventLog retry path, which
      // replays them via the event poller. Dynamic import: that service imports this one.
      if (entry.payload?.type === 'eventlog') {
        const { eventLogRetryService } = await import('./eventLogRetryService');
        const retried = await eventLogRetryService.retryById(entry.payload.eventLogId, actorId);
        if (retried.outcome !== 'processed') {
          throw new Error(retried.event.lastError ?? 'Event handler failed again');
        }
        entry.status = DlqStatus.RESOLVED;
        await entry.save();
        prometheusMetricsService.recordEventDlqRequeued();
        return retried;
      }

      // Proof-of-delivery attestations are submitted through an injected RPC
      // client (ProofOfDeliveryService.submitAttestation), which this generic
      // retry path does not hold. Refuse explicitly — and keep the entry
      // pending — rather than replaying the attestation payload as an
      // escrow-lock submission below.
      if (entry.payload?.type === 'proof_of_delivery_attestation') {
        throw new Error(
          'Proof-of-delivery attestation entries cannot be replayed from the DLQ; ' +
            'resubmit via ProofOfDeliveryService.submitAttestation with an attestation RPC client.',
        );
      }

      // Dynamic import to break circular dependency with stellarService
      const { stellarService } = await import('./stellarService');

      // Currently, we assume the payload is a SubmitEscrowLockInput
      // since that's the main transaction failure we are catching.
      // If there are other types, we might need a type field in the DLQ entry.
      // For now, we attempt to retry it via stellarService.submitEscrowLock
      const result = await stellarService.submitEscrowLock(entry.payload);

      entry.status = DlqStatus.RESOLVED;
      await entry.save();
      prometheusMetricsService.recordEventDlqRequeued();
      return result;
    } catch (error: any) {
      // If it fails again, we log the new error but keep the status as RETRIED (or revert to PENDING)
      entry.errorReason = error.message || String(error);
      entry.status = DlqStatus.PENDING; // mark it pending again so it can be retried later
      await entry.save();
      throw new AppError(`Retry failed: ${entry.errorReason}`, StatusCodes.INTERNAL_SERVER_ERROR);
    }
  }
}

export const dlqService = new DlqService();
