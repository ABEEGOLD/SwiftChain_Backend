import { FilterQuery, Types } from 'mongoose';
import AuditLog, { IAuditLog } from '../models/AuditLog';
import { BaseRepository } from './BaseRepository';
import { Page } from './types';

/** Input accepted when appending a domain audit entry. */
export interface RecordAuditLogInput {
  action: string;
  actor?: Types.ObjectId | null;
  targetType?: string | null;
  targetId?: Types.ObjectId | null;
  description?: string | null;
  meta?: Record<string, unknown> | null;
}

/** Filter used by administrative audit-log listings. */
export interface AuditLogQueryFilter {
  actions: string[];
  targetId?: Types.ObjectId;
}

/**
 * Persistence gateway for the generic `AuditLog` collection.
 *
 * Services record domain outcomes through {@link record} and read them back
 * through {@link paginateFiltered} so no service talks to the model directly.
 */
export class AuditLogRepository extends BaseRepository<IAuditLog> {
  constructor() {
    super(AuditLog);
  }

  async record(input: RecordAuditLogInput): Promise<IAuditLog> {
    return this.create({
      action: input.action,
      actor: input.actor ?? null,
      targetType: input.targetType ?? null,
      targetId: input.targetId ?? null,
      description: input.description ?? null,
      meta: input.meta ?? null,
    } as Partial<IAuditLog>);
  }

  async paginateFiltered(
    filter: AuditLogQueryFilter,
    page: number,
    limit: number,
  ): Promise<Page<IAuditLog>> {
    const query: FilterQuery<IAuditLog> = { action: { $in: filter.actions } };
    if (filter.targetId) query.targetId = filter.targetId;
    return this.paginate(query, page, limit, { sort: { createdAt: -1 } });
  }
}

export const auditLogRepository = new AuditLogRepository();
