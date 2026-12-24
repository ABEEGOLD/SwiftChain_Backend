/**
 * EscrowProofService
 *
 * Builds a versioned, verified on-chain proof payload for an escrow from
 * persisted escrow records and indexed events, then serves it through the
 * auto-refreshing {@link EscrowProofCache}.
 *
 * Data source: the escrow is always loaded from MongoDB through the
 * repository layer; no inline mock objects or hardcoded escrow values are
 * used for integration.
 */

import crypto from 'crypto';
import { Types } from 'mongoose';
import httpStatus from 'http-status-codes';
import { escrowRepository, type EscrowRepository } from '../repositories/EscrowRepository';
import {
  escrowProofRepository,
  type EscrowProofRepository,
} from '../repositories/EscrowProofRepository';
import { EscrowStatus, type IEscrow, type IEscrowTransaction } from '../models/Escrow';
import type { IEventLog } from '../models/EventLog';
import { AppError } from '../utils/AppError';
import logger from '../config/logger';
import { escrowProofCache, type EscrowProofCache } from './escrowProofCache';
import auditService, {
  type VerificationAuditAction,
  type VerificationAuditOutcome,
} from './auditService';

/** Version of the proof DTO returned by verification endpoints. */
export const ESCROW_PROOF_DTO_VERSION = 'v1' as const;
export type EscrowProofDtoVersion = typeof ESCROW_PROOF_DTO_VERSION;

export interface EscrowProofTransaction {
  hash: string;
  type: IEscrowTransaction['type'];
  ledger: number | null;
  recordedAt: string | null;
  eventHash: string | null;
  eventId: string | null;
  ledgerClosedAt: string | null;
}

export interface EscrowProofPayload {
  dtoVersion: EscrowProofDtoVersion;
  escrowId: string;
  contractId: string | null;
  deliveryId: string | null;
  status: EscrowStatus;
  /** True when at least one persisted on-chain transaction backs the escrow. */
  verified: boolean;
  /** Highest on-chain ledger sequence observed for the escrow, if any. */
  ledgerSequence: number | null;
  /** Alias of `ledgerSequence` used by concise verification summaries. */
  ledger: number | null;
  /** Hash of the latest on-chain transaction, if any. */
  transactionHash: string | null;
  transactionHashes: string[];
  /** Timestamp of the latest confirmed transaction, if any. */
  confirmedAt: string | null;
  /** Ledger confirmations observed from the latest persisted on-chain proof. */
  confirmations: number;
  /** Alias of `confirmations` kept for clients using the older DTO name. */
  confirmationCount: number;
  /** Highest ledger sequence known for this escrow's proof history. */
  latestLedger: number | null;
  transactions: EscrowProofTransaction[];
  /** Optional comparison with the contract's stored balance, when available. */
  balanceMatch?: boolean | 'mismatch' | 'unavailable';
  /** SHA-256 digest of the canonical proof payload. */
  digest: string;
  generatedAt: string;
  /** True when this value was served from the stale tolerance window. */
  stale: boolean;
}

export interface VerificationAuditContext {
  actorId?: string | null;
  actorToken?: string | null;
  ip?: string | null;
  userAgent?: string | null;
  public?: boolean;
}

export interface EscrowProofServiceDeps {
  cache?: EscrowProofCache;
  escrows?: EscrowRepository;
  proofs?: EscrowProofRepository;
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function latestTransaction(transactions: readonly IEscrowTransaction[]): IEscrowTransaction | null {
  let latest: IEscrowTransaction | null = null;
  for (const tx of transactions) {
    if (!latest) {
      latest = tx;
      continue;
    }
    const latestLedger = latest.ledger ?? -1;
    const txLedger = tx.ledger ?? -1;
    if (
      txLedger > latestLedger ||
      (txLedger === latestLedger &&
        (tx.recordedAt?.getTime() ?? 0) >= (latest.recordedAt?.getTime() ?? 0))
    ) {
      latest = tx;
    }
  }
  return latest;
}

function eventIdFromLog(log: IEventLog | undefined): string | null {
  if (!log?.eventData || typeof log.eventData !== 'object') return null;
  const data = log.eventData as Record<string, unknown>;
  const candidate = data.eventId ?? data.event_id ?? data.id;
  return typeof candidate === 'string' && candidate.trim().length > 0 ? candidate.trim() : null;
}

function ledgerClosedAtFromLog(log: IEventLog | undefined): string | null {
  if (!log?.eventData || typeof log.eventData !== 'object') return null;
  const data = log.eventData as Record<string, unknown>;
  const candidate = data.ledgerClosedAt ?? data.ledger_closed_at ?? data.closedAt;
  return toIso(candidate as string | Date | null | undefined);
}

/** Canonical digest over the stable, security-relevant proof fields. */
export function computeEscrowProofDigest(
  payload: Omit<EscrowProofPayload, 'digest' | 'generatedAt' | 'stale'>,
): string {
  const canonical = JSON.stringify({
    dtoVersion: payload.dtoVersion,
    escrowId: payload.escrowId,
    contractId: payload.contractId,
    deliveryId: payload.deliveryId,
    status: payload.status,
    verified: payload.verified,
    ledgerSequence: payload.ledgerSequence,
    transactionHash: payload.transactionHash,
    transactionHashes: payload.transactionHashes,
    confirmations: payload.confirmations,
    latestLedger: payload.latestLedger,
    transactions: payload.transactions.map((tx) => ({
      hash: tx.hash,
      type: tx.type,
      ledger: tx.ledger,
      recordedAt: tx.recordedAt,
      eventHash: tx.eventHash,
    })),
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

/**
 * Build a proof payload for a persisted escrow. Exported so bulk verification
 * and tests can exercise the exact DTO builder without a database round-trip.
 */
export function buildEscrowProofPayload(
  escrow: IEscrow,
  options: { logs?: readonly IEventLog[]; latestLedger?: number | null } = {},
): EscrowProofPayload {
  const logsByHash = new Map<string, IEventLog>();
  for (const log of options.logs ?? []) {
    if (typeof log.transactionHash === 'string' && log.transactionHash.trim().length > 0) {
      logsByHash.set(log.transactionHash.trim().toLowerCase(), log);
    }
  }

  const transactions: EscrowProofTransaction[] = (escrow.transactions ?? []).map((tx) => {
    const log = logsByHash.get(tx.hash.trim().toLowerCase());
    return {
      hash: tx.hash,
      type: tx.type,
      ledger: typeof tx.ledger === 'number' ? tx.ledger : log?.ledgerSequence ?? null,
      recordedAt: toIso(tx.recordedAt),
      eventHash: log?.eventHash ?? null,
      eventId: eventIdFromLog(log),
      ledgerClosedAt: ledgerClosedAtFromLog(log),
    };
  });

  const backedTransactions = transactions.filter((tx) => tx.hash.trim().length > 0);
  const latest = latestTransaction(escrow.transactions ?? []);
  const transactionHashes = backedTransactions.map((tx) => tx.hash);

  let ledgerSequence: number | null =
    typeof escrow.lastSyncedLedger === 'number' ? escrow.lastSyncedLedger : null;
  for (const tx of transactions) {
    if (tx.ledger !== null && (ledgerSequence === null || tx.ledger > ledgerSequence)) {
      ledgerSequence = tx.ledger;
    }
  }
  for (const log of options.logs ?? []) {
    if (
      typeof log.ledgerSequence === 'number' &&
      (ledgerSequence === null || log.ledgerSequence > ledgerSequence)
    ) {
      ledgerSequence = log.ledgerSequence;
    }
  }

  const transactionHash =
    latest?.hash ??
    escrow.releaseTransactionHash ??
    escrow.refundTransactionHash ??
    escrow.lockTransactionHash ??
    null;

  const confirmedAt =
    toIso(latest?.recordedAt) ??
    toIso(escrow.releasedAt) ??
    toIso(escrow.refundedAt) ??
    toIso(escrow.lockedAt) ??
    null;

  const latestLedgerCandidates = [
    ...(typeof options.latestLedger === 'number' ? [options.latestLedger] : []),
    ...(ledgerSequence !== null ? [ledgerSequence] : []),
    ...transactions
      .map((tx) => tx.ledger)
      .filter((ledger): ledger is number => typeof ledger === 'number'),
  ];
  const latestLedger =
    latestLedgerCandidates.length > 0 ? Math.max(...latestLedgerCandidates) : null;
  const confirmations =
    latestLedger !== null && ledgerSequence !== null && latestLedger >= ledgerSequence
      ? latestLedger - ledgerSequence + 1
      : 0;

  const unsigned = {
    dtoVersion: ESCROW_PROOF_DTO_VERSION,
    escrowId: String(escrow._id),
    contractId: escrow.contractId ?? null,
    deliveryId: escrow.delivery ? String(escrow.delivery) : null,
    status: escrow.status,
    verified: backedTransactions.length > 0,
    ledgerSequence,
    ledger: ledgerSequence,
    transactionHash,
    transactionHashes,
    confirmedAt,
    confirmations,
    confirmationCount: confirmations,
    latestLedger,
    transactions,
  };

  return {
    ...unsigned,
    digest: computeEscrowProofDigest(unsigned),
    generatedAt: new Date().toISOString(),
    stale: false,
  };
}

function auditOutcomeForProof(proof: EscrowProofPayload): VerificationAuditOutcome {
  if (proof.stale) return 'stale';
  return proof.verified ? 'verified' : 'unverified';
}

function outcomeForError(error: unknown): VerificationAuditOutcome {
  const statusCode = (error as { statusCode?: number } | null)?.statusCode;
  if (statusCode === httpStatus.NOT_FOUND) return 'not_found';
  if (statusCode === httpStatus.FORBIDDEN) return 'forbidden';
  return 'error';
}

export class EscrowProofService {
  private readonly cache: EscrowProofCache;
  private readonly escrows: EscrowRepository;
  private readonly proofs: EscrowProofRepository;

  constructor(deps: EscrowProofServiceDeps = {}) {
    this.cache = deps.cache ?? escrowProofCache;
    this.escrows = deps.escrows ?? escrowRepository;
    this.proofs = deps.proofs ?? escrowProofRepository;
  }

  /**
   * Resolve an escrow by ObjectId or contract id and return its versioned
   * proof payload from the auto-refreshing cache or live verification.
   */
  async getEscrowProof(escrowId: string): Promise<EscrowProofPayload> {
    const identifier = escrowId.trim();
    if (identifier.length === 0) {
      throw new AppError('escrowId is required', httpStatus.BAD_REQUEST);
    }

    const escrow = await this.locateEscrow(identifier);
    const cacheKey = String(escrow._id);

    const result = await this.cache.getOrLoad(cacheKey, () => this.computeLiveProof(cacheKey));
    return { ...result.value, stale: result.stale };
  }

  /** Authenticated or public verification request; records an audit entry. */
  async verifyEscrow(
    escrowId: string,
    context: VerificationAuditContext = {},
  ): Promise<EscrowProofPayload> {
    return this.withAudit('verification.request', escrowId, context, () =>
      this.getEscrowProof(escrowId),
    );
  }

  /** View a proof payload; records an audit entry. */
  async viewProof(
    escrowId: string,
    context: VerificationAuditContext = {},
  ): Promise<EscrowProofPayload> {
    return this.withAudit('proof.view', escrowId, context, () => this.getEscrowProof(escrowId));
  }

  /** Export a JSON proof snapshot; records an audit entry. */
  async exportProof(
    escrowId: string,
    context: VerificationAuditContext = {},
  ): Promise<{ format: 'json'; exportedAt: string; proof: EscrowProofPayload }> {
    return this.withAudit('proof.export', escrowId, context, async () => {
      const proof = await this.getEscrowProof(escrowId);
      return {
        format: 'json' as const,
        exportedAt: new Date().toISOString(),
        proof,
      };
    });
  }

  private async locateEscrow(identifier: string): Promise<IEscrow> {
    const escrow = Types.ObjectId.isValid(identifier)
      ? await this.escrows.findById(identifier)
      : await this.escrows.findByContractId(identifier);
    if (!escrow) {
      throw new AppError('Escrow not found', httpStatus.NOT_FOUND);
    }
    return escrow;
  }

  private async computeLiveProof(escrowId: string): Promise<EscrowProofPayload> {
    const escrow = await this.locateEscrow(escrowId);
    const hashes = (escrow.transactions ?? []).map((tx) => tx.hash);
    const logs = await this.proofs.findEventLogsByTransactionHashes(hashes);
    const payload = buildEscrowProofPayload(escrow, { logs });
    logger.info(
      `[EscrowProofService] Built live proof payload — escrow=${payload.escrowId} ` +
        `status=${payload.status} verified=${payload.verified}`,
    );
    return payload;
  }

  private async withAudit<T>(
    action: VerificationAuditAction,
    escrowId: string,
    context: VerificationAuditContext,
    operation: () => Promise<T>,
  ): Promise<T> {
    try {
      const result = await operation();
      const proof =
        (result as unknown as { proof?: EscrowProofPayload }).proof ??
        (result as unknown as EscrowProofPayload);
      await this.safeAudit({
        action,
        outcome: auditOutcomeForProof(proof),
        escrowId: proof.escrowId ?? escrowId,
        proofDigest: proof.digest ?? null,
        proofVersion: proof.dtoVersion ?? ESCROW_PROOF_DTO_VERSION,
        actorId: context.actorId ?? null,
        actorToken: context.actorToken ?? null,
        public: context.public ?? !context.actorId,
        ip: context.ip ?? null,
        userAgent: context.userAgent ?? null,
      });
      return result;
    } catch (error) {
      await this.safeAudit({
        action,
        outcome: outcomeForError(error),
        escrowId,
        proofDigest: null,
        proofVersion: ESCROW_PROOF_DTO_VERSION,
        actorId: context.actorId ?? null,
        actorToken: context.actorToken ?? null,
        public: context.public ?? !context.actorId,
        ip: context.ip ?? null,
        userAgent: context.userAgent ?? null,
      });
      throw error;
    }
  }

  private async safeAudit(
    input: Parameters<typeof auditService.recordVerificationEvent>[0],
  ): Promise<void> {
    try {
      await auditService.recordVerificationEvent(input);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn(`[EscrowProofService] Failed to write verification audit log: ${message}`);
    }
  }
}

export const escrowProofService = new EscrowProofService();
export default escrowProofService;
