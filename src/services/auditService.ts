import crypto from 'crypto';
import { FilterQuery, Types } from 'mongoose';
import AuditLog, { IAuditLog } from '../models/AuditLog';

export type HandoffAuditOutcome = 'verified' | 'invalid' | 'expired' | 'reused';

export interface HandoffScanInput {
  deliveryId?: string;
  token: string;
  outcome: HandoffAuditOutcome;
  device?: string;
  ip?: string;
  actorId?: string;
}

/** Structured verification actions recorded for compliance and forensics. */
export const VERIFICATION_AUDIT_ACTIONS = [
  'verification.request',
  'proof.view',
  'proof.export',
] as const;

export type VerificationAuditAction = (typeof VERIFICATION_AUDIT_ACTIONS)[number];

export type VerificationAuditOutcome =
  | 'verified'
  | 'unverified'
  | 'stale'
  | 'not_found'
  | 'forbidden'
  | 'error';

/** Input for one verification, proof-view, or proof-export audit event. */
export interface VerificationAuditInput {
  action: VerificationAuditAction;
  outcome: VerificationAuditOutcome;
  escrowId?: string | null;
  proofDigest?: string | null;
  proofVersion?: string | null;
  /** Authenticated user id, when the request is authenticated. */
  actorId?: string | null;
  /**
   * Bearer token or public verification token. Only a SHA-256 fingerprint is
   * persisted so raw credentials never enter the audit log.
   */
  actorToken?: string | null;
  /** True for unauthenticated/public verification calls. */
  public?: boolean;
  ip?: string | null;
  userAgent?: string | null;
  metadata?: Record<string, unknown> | null;
}

export interface VerificationAuditQuery {
  page?: number;
  limit?: number;
  action?: VerificationAuditAction;
  outcome?: VerificationAuditOutcome;
  escrowId?: string;
  actorId?: string;
  public?: boolean;
  ip?: string;
  from?: Date;
  to?: Date;
}

export interface VerificationAuditPage {
  items: IAuditLog[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

/** One-way fingerprint so tokens can be correlated without storing secrets. */
export function fingerprintAuditToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export class AuditService {
  private queue: Array<Record<string, unknown>> = [];

  async recordHandoffScan(input: HandoffScanInput): Promise<void> {
    const targetId =
      input.deliveryId && Types.ObjectId.isValid(input.deliveryId)
        ? new Types.ObjectId(input.deliveryId)
        : null;

    this.queue.push({
      action: 'handoff.scan',
      actor:
        input.actorId && Types.ObjectId.isValid(input.actorId)
          ? new Types.ObjectId(input.actorId)
          : null,
      targetType: 'Delivery',
      targetId,
      description: `Handoff scan ${input.outcome}`,
      meta: {
        tokenOutcome: input.outcome,
        tokenHash: input.token,
        device: input.device?.slice(0, 512) ?? null,
        ip: input.ip?.slice(0, 64) ?? null,
        timestamp: new Date().toISOString(),
      },
    });

    if (this.queue.length >= 50) await this.flushHandoffScans();
  }

  async flushHandoffScans(): Promise<void> {
    if (!this.queue.length) return;
    const batch = this.queue.splice(0, 50);
    await AuditLog.insertMany(batch, { ordered: false });
  }

  async listHandoffScans(filters: {
    page: number;
    limit: number;
    outcome?: HandoffAuditOutcome;
    deliveryId?: string;
  }): Promise<{ items: unknown[]; total: number; page: number; limit: number }> {
    const page = Math.max(1, filters.page);
    const limit = Math.min(100, Math.max(1, filters.limit));
    const query: Record<string, unknown> = { action: 'handoff.scan' };
    if (filters.outcome) query['meta.tokenOutcome'] = filters.outcome;
    if (filters.deliveryId && Types.ObjectId.isValid(filters.deliveryId)) {
      query.targetId = new Types.ObjectId(filters.deliveryId);
    }

    const [items, total] = await Promise.all([
      AuditLog.find(query)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      AuditLog.countDocuments(query),
    ]);

    return { items, total, page, limit };
  }

  async countRepeatedFailures(deliveryId: string, ip?: string): Promise<number> {
    const query: Record<string, unknown> = {
      action: 'handoff.scan',
      'meta.tokenOutcome': { $ne: 'verified' },
    };
    if (Types.ObjectId.isValid(deliveryId)) {
      query.targetId = new Types.ObjectId(deliveryId);
    }
    if (ip) query['meta.ip'] = ip;
    return AuditLog.countDocuments(query);
  }

  /**
   * Record a structured verification, proof-view, or proof-export audit event.
   *
   * Actor identity (or a hashed token fingerprint for public calls), escrow id,
   * proof version/digest, outcome, and inferred IP/UA are persisted.
   */
  async recordVerificationEvent(input: VerificationAuditInput): Promise<void> {
    const targetId =
      input.escrowId && Types.ObjectId.isValid(input.escrowId)
        ? new Types.ObjectId(input.escrowId)
        : null;
    const actor =
      input.actorId && Types.ObjectId.isValid(input.actorId)
        ? new Types.ObjectId(input.actorId)
        : null;
    const isPublic = input.public ?? !actor;
    const tokenFingerprint = input.actorToken ? fingerprintAuditToken(input.actorToken) : null;

    const meta: Record<string, unknown> = {
      actorType: actor ? 'user' : isPublic ? 'public' : tokenFingerprint ? 'token' : 'anonymous',
      actorToken: tokenFingerprint,
      escrowId: input.escrowId ?? null,
      proofDigest: input.proofDigest ?? null,
      proofVersion: input.proofVersion ?? null,
      outcome: input.outcome,
      public: isPublic,
      ip: input.ip ? input.ip.slice(0, 64) : null,
      userAgent: input.userAgent ? input.userAgent.slice(0, 512) : null,
      ...(input.metadata ?? {}),
    };

    await AuditLog.create({
      action: input.action,
      actor,
      targetType: 'Escrow',
      targetId,
      description: `${input.action} ${input.outcome}`,
      meta,
    });
  }

  /** Convenience wrapper for an authenticated/public verification request. */
  async recordVerificationRequest(input: Omit<VerificationAuditInput, 'action'>): Promise<void> {
    await this.recordVerificationEvent({ ...input, action: 'verification.request' });
  }

  /** Convenience wrapper for a proof-view event. */
  async recordProofView(input: Omit<VerificationAuditInput, 'action'>): Promise<void> {
    await this.recordVerificationEvent({ ...input, action: 'proof.view' });
  }

  /** Convenience wrapper for a proof-export event. */
  async recordProofExport(input: Omit<VerificationAuditInput, 'action'>): Promise<void> {
    await this.recordVerificationEvent({ ...input, action: 'proof.export' });
  }

  /**
   * Admin query for the verification audit trail. Supports filtering by action,
   * outcome, escrow, actor, public/authenticated, IP, and date range.
   */
  async listVerificationEvents(
    filters: VerificationAuditQuery = {},
  ): Promise<VerificationAuditPage> {
    const page = Math.max(1, Math.floor(filters.page ?? 1));
    const limit = Math.min(100, Math.max(1, Math.floor(filters.limit ?? 20)));
    const clauses: FilterQuery<IAuditLog>[] = [];

    if (filters.action) {
      clauses.push({ action: filters.action });
    } else {
      clauses.push({ action: { $in: [...VERIFICATION_AUDIT_ACTIONS] } });
    }

    if (filters.outcome) {
      clauses.push({ 'meta.outcome': filters.outcome });
    }
    if (filters.escrowId) {
      const escrowClauses: FilterQuery<IAuditLog>[] = [{ 'meta.escrowId': filters.escrowId }];
      if (Types.ObjectId.isValid(filters.escrowId)) {
        escrowClauses.push({ targetId: new Types.ObjectId(filters.escrowId) });
      }
      clauses.push({ $or: escrowClauses });
    }
    if (filters.actorId) {
      if (Types.ObjectId.isValid(filters.actorId)) {
        clauses.push({ actor: new Types.ObjectId(filters.actorId) });
      } else {
        clauses.push({ 'meta.actorToken': fingerprintAuditToken(filters.actorId) });
      }
    }
    if (filters.public !== undefined) {
      clauses.push({ 'meta.public': filters.public });
    }
    if (filters.ip) {
      clauses.push({ 'meta.ip': filters.ip });
    }
    if (filters.from || filters.to) {
      const createdAt: Record<string, Date> = {};
      if (filters.from) createdAt.$gte = filters.from;
      if (filters.to) createdAt.$lte = filters.to;
      clauses.push({ createdAt });
    }

    const query: FilterQuery<IAuditLog> = clauses.length === 1 ? clauses[0] : { $and: clauses };

    const [items, total] = await Promise.all([
      AuditLog.find(query)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean<IAuditLog[]>(),
      AuditLog.countDocuments(query),
    ]);

    return {
      items,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  /** Alias for {@link listVerificationEvents}. */
  async listVerificationAudit(
    filters: VerificationAuditQuery = {},
  ): Promise<VerificationAuditPage> {
    return this.listVerificationEvents(filters);
  }
}

export const auditService = new AuditService();
export default auditService;
