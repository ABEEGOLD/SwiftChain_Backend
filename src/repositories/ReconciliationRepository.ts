import { FilterQuery, SortOrder, Types } from 'mongoose';
import AuditLog from '../models/AuditLog';
import ReconciliationRecord, {
  IReconciliationRecord,
  ReconciliationDriftType,
  ReconciliationOutcome,
} from '../models/ReconciliationRecord';
import { BaseRepository } from './BaseRepository';
import { Page, ReadOptions } from './types';

export interface ReconciliationRecordFilter {
  outcome?: ReconciliationOutcome;
  driftType?: ReconciliationDriftType;
  escrowId?: string;
  deliveryId?: string;
  contractId?: string;
}

export interface ReconciliationAuditInput {
  action: string;
  escrowId: Types.ObjectId | string;
  deliveryId: Types.ObjectId | string;
  description: string;
  actorId?: string;
  meta?: Record<string, unknown>;
}

/**
 * Persistence gateway for `ReconciliationRecord` and reconciliation audit entries.
 */
export class ReconciliationRepository extends BaseRepository<IReconciliationRecord> {
  constructor() {
    super(ReconciliationRecord);
  }

  async findByEscrowId(
    escrowId: string | Types.ObjectId,
    options?: ReadOptions<IReconciliationRecord>,
  ): Promise<IReconciliationRecord[]> {
    if (typeof escrowId === 'string' && !this.isValidId(escrowId)) return [];
    return this.find({ escrowId }, { sort: { checkedAt: -1 }, ...options });
  }

  async findByDeliveryId(
    deliveryId: string | Types.ObjectId,
    options?: ReadOptions<IReconciliationRecord>,
  ): Promise<IReconciliationRecord[]> {
    if (typeof deliveryId === 'string' && !this.isValidId(deliveryId)) return [];
    return this.find({ deliveryId }, { sort: { checkedAt: -1 }, ...options });
  }

  async listPaginated(
    filter: ReconciliationRecordFilter,
    page: number,
    limit: number,
    sort: Record<string, SortOrder> = { checkedAt: -1 },
  ): Promise<Page<IReconciliationRecord>> {
    const query: FilterQuery<IReconciliationRecord> = {};

    if (filter.outcome) query.outcome = filter.outcome;
    if (filter.driftType) query.driftType = filter.driftType;
    if (filter.contractId) query.contractId = filter.contractId.trim();
    if (filter.escrowId) {
      if (!this.isValidId(filter.escrowId)) {
        return { data: [], total: 0, page: 1, limit, totalPages: 0 };
      }
      query.escrowId = new Types.ObjectId(filter.escrowId);
    }
    if (filter.deliveryId) {
      if (!this.isValidId(filter.deliveryId)) {
        return { data: [], total: 0, page: 1, limit, totalPages: 0 };
      }
      query.deliveryId = new Types.ObjectId(filter.deliveryId);
    }

    return this.paginate(query, page, limit, { sort });
  }

  async recordAuditEntry(input: ReconciliationAuditInput): Promise<void> {
    await AuditLog.create({
      action: input.action,
      actor:
        input.actorId && this.isValidId(input.actorId) ? new Types.ObjectId(input.actorId) : null,
      targetType: 'Escrow',
      targetId: new Types.ObjectId(String(input.escrowId)),
      description: input.description,
      meta: {
        ...(input.meta ?? {}),
        escrowId: String(input.escrowId),
        deliveryId: String(input.deliveryId),
      },
    });
  }
}

export const reconciliationRepository = new ReconciliationRepository();
