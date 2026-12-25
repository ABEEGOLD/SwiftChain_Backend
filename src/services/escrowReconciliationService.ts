import { xdr } from '@stellar/stellar-sdk';
import { Types } from 'mongoose';
import { StatusCodes } from 'http-status-codes';
import logger from '../config/logger';
import { withLocks } from '../config/redis';
import { IAuditLog } from '../models/AuditLog';
import { EscrowStatus, IEscrow } from '../models/Escrow';
import { AuditLogRepository, auditLogRepository } from '../repositories/AuditLogRepository';
import { EscrowRepository, escrowRepository } from '../repositories/EscrowRepository';
import { AppError } from '../utils/AppError';
import { fromStroops, toStroops } from '../utils/stroops';
import {
  ContractStateMalformedError,
  ContractStateNotFoundError,
  ContractStateReadError,
  ContractStateService,
  EscrowContractState,
  contractStateService,
  createContractDataLedgerKey,
} from './contractStateService';

/** Escrow states in which funds may still move or await an admin decision. */
export const ACTIVE_RECONCILIATION_STATUSES: readonly EscrowStatus[] = [
  EscrowStatus.PENDING,
  EscrowStatus.LOCKED,
  EscrowStatus.DISPUTED,
  EscrowStatus.EXPIRED,
];

/** Escrow states that can no longer change; reconciliation never rewrites them. */
export const TERMINAL_RECONCILIATION_STATUSES: readonly EscrowStatus[] = [
  EscrowStatus.RELEASED,
  EscrowStatus.REFUNDED,
  EscrowStatus.RESOLVED,
];

/** Outcomes persisted to the audit log (consistent/skipped runs write nothing). */
export const RECONCILIATION_OUTCOMES = ['repaired', 'mismatch', 'error'] as const;
export type ReconciliationStoredOutcome = (typeof RECONCILIATION_OUTCOMES)[number];

/** Outcomes returned from a reconciliation run. */
export type ReconciliationOutcome = 'consistent' | 'skipped' | ReconciliationStoredOutcome;

/** Drift dimensions compared between local and on-chain escrow state. */
export type ReconciliationDriftField = 'status' | 'balance' | 'ledger';

/** Safe, idempotent Escrow fields reconciliation is allowed to auto-repair. */
export type ReconciliationRepairedField = 'amount' | 'lastSyncedLedger';

/** Audit-log action per stored outcome. */
export const RECONCILIATION_AUDIT_ACTIONS: Record<ReconciliationStoredOutcome, string> = {
  repaired: 'escrow.reconciliation.repaired',
  mismatch: 'escrow.reconciliation.mismatch',
  error: 'escrow.reconciliation.error',
};

const STORED_OUTCOME_BY_ACTION = new Map<string, ReconciliationStoredOutcome>(
  (
    Object.entries(RECONCILIATION_AUDIT_ACTIONS) as Array<[ReconciliationStoredOutcome, string]>
  ).map(([outcome, action]) => [action, outcome]),
);

const DEFAULT_BATCH_LIMIT = 1000;
const MAX_PAGE_LIMIT = 100;

const CHAIN_STATUS_ALIASES: Record<string, EscrowStatus> = {
  pending: EscrowStatus.PENDING,
  initialized: EscrowStatus.PENDING,
  locked: EscrowStatus.LOCKED,
  funded: EscrowStatus.LOCKED,
  released: EscrowStatus.RELEASED,
  refunded: EscrowStatus.REFUNDED,
  disputed: EscrowStatus.DISPUTED,
  expired: EscrowStatus.EXPIRED,
  resolved: EscrowStatus.RESOLVED,
};

function mapChainStatusToEscrowStatus(chainStatus: string): EscrowStatus | null {
  return CHAIN_STATUS_ALIASES[chainStatus.trim().toLowerCase()] ?? null;
}

/** Convert a local decimal asset amount into integer stroops, or null if invalid. */
function amountToStroops(amount: number): bigint | null {
  if (!Number.isFinite(amount) || amount < 0) return null;
  if (amount === 0) return 0n;
  try {
    return toStroops(amount);
  } catch {
    return null;
  }
}

/** Parse the contract's scalar balance into integer stroops, or null if malformed. */
function onChainBalanceToStroops(balance: number | string): bigint | null {
  try {
    if (typeof balance === 'number') {
      if (!Number.isFinite(balance) || balance < 0 || !Number.isInteger(balance)) return null;
      return BigInt(balance);
    }
    if (!/^\d+$/.test(balance)) return null;
    return BigInt(balance);
  } catch {
    return null;
  }
}

/** Convert integer stroops back to the nearest exact decimal amount, or null if unsafe. */
function stroopsToAmount(stroops: bigint): number | null {
  if (stroops < 0n) return null;
  if (stroops === 0n) return 0;
  const decimal = fromStroops(stroops);
  const amount = Number(decimal);
  if (!Number.isFinite(amount) || amount < 0) return null;
  try {
    // Round-trip guard: never persist an amount that loses precision.
    return toStroops(amount) === stroops ? amount : null;
  } catch {
    return null;
  }
}

/** Build the lock resources that exclude every concurrent lifecycle mutation. */
function buildLockResources(escrowId: string, contractId: string): string[] {
  const identifiers = new Set([escrowId, contractId].filter((value) => value.length > 0));
  const resources = new Set<string>();
  for (const identifier of identifiers) {
    // escrow.service.ts locks release/resolve by whichever identifier the
    // caller supplied (ObjectId or contractId), so lock both variants.
    resources.add(`escrow:release:${identifier}`);
    resources.add(`escrow:resolve:${identifier}`);
  }
  resources.add(`escrow:reconcile:${escrowId}`);
  return [...resources];
}

export interface ReconcileEscrowOptions {
  /** Optional admin/system actor recorded in the audit log. */
  actorId?: string;
}

export interface ReconcileBatchOptions extends ReconcileEscrowOptions {
  /** Statuses to scan. Defaults to all active (non-terminal) statuses. */
  statuses?: EscrowStatus[];
  /** Maximum escrows per sweep. Defaults to 1000. */
  limit?: number;
}

export interface EscrowReconciliationResult {
  escrowId: string;
  deliveryId: string;
  contractId: string;
  outcome: ReconciliationOutcome;
  driftFields: ReconciliationDriftField[];
  repairedFields: ReconciliationRepairedField[];
  localStatus: EscrowStatus;
  onChainStatus: string | null;
  localAmount: number;
  onChainBalance: string | null;
  localLastSyncedLedger: number | null;
  onChainLedger: number | null;
  reason: string;
  checkedAt: string;
  auditLogId?: string;
}

export interface ReconciliationBatchResult {
  scannedAt: string;
  totalChecked: number;
  consistentCount: number;
  repairedCount: number;
  mismatchCount: number;
  errorCount: number;
  skippedCount: number;
  results: EscrowReconciliationResult[];
}

export interface ListReconciliationOutcomesInput {
  outcome?: ReconciliationStoredOutcome;
  escrowId?: string;
  page?: number;
  limit?: number;
}

/** Admin-facing representation of a persisted reconciliation audit entry. */
export interface ReconciliationOutcomeRecord {
  id: string;
  escrowId: string | null;
  outcome: ReconciliationStoredOutcome;
  action: string;
  description: string;
  actorId: string | null;
  contractId: string | null;
  driftFields: ReconciliationDriftField[];
  repairedFields: ReconciliationRepairedField[];
  localStatus: EscrowStatus | null;
  onChainStatus: string | null;
  localAmount: number | null;
  onChainBalance: string | null;
  localLastSyncedLedger: number | null;
  onChainLedger: number | null;
  reason: string;
  checkedAt: string | null;
  createdAt: Date;
  meta: Record<string, unknown> | null;
}

export interface ReconciliationOutcomePage {
  items: ReconciliationOutcomeRecord[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export interface EscrowReconciliationDeps {
  contractStateService?: ContractStateService;
  escrowRepository?: EscrowRepository;
  auditLogRepository?: AuditLogRepository;
  buildStateLedgerKey?: (contractId: string) => xdr.LedgerKey;
}

type ChainRead =
  | { kind: 'ok'; state: EscrowContractState; lastModifiedLedgerSeq?: number }
  | { kind: 'missing' }
  | { kind: 'error'; message: string };

/**
 * Reconciles local `Escrow` records against Soroban contract state.
 *
 * Design rules:
 *  - Only active escrows are swept by the scheduled job; terminal records are
 *    never rewritten or downgraded.
 *  - Safe, idempotent fields (`amount` and the `lastSyncedLedger` reference)
 *    are auto-repaired when status matches on-chain.
 *  - Status drift, missing state, unrepresentable balances and RPC failures
 *    are flagged in the audit log for admin review without mutating the escrow.
 *  - Healthy escrows are skipped without any database write.
 *  - Per-escrow Redlock locks overlap the release/resolve locks so an in-flight
 *    lifecycle transition cannot race with reconciliation.
 */
export class EscrowReconciliationService {
  private readonly contractState: ContractStateService;
  private readonly escrows: EscrowRepository;
  private readonly auditLogs: AuditLogRepository;
  private readonly buildStateKey: (contractId: string) => xdr.LedgerKey;

  constructor(deps: EscrowReconciliationDeps = {}) {
    this.contractState = deps.contractStateService ?? contractStateService;
    this.escrows = deps.escrowRepository ?? escrowRepository;
    this.auditLogs = deps.auditLogRepository ?? auditLogRepository;
    this.buildStateKey =
      deps.buildStateLedgerKey ??
      ((contractId: string): xdr.LedgerKey =>
        createContractDataLedgerKey(contractId, xdr.ScVal.scvSymbol('state')));
  }

  /**
   * Reconcile one escrow (identified by ObjectId or contractId) against the
   * on-chain escrow state. Throws 404/400 for unknown or contract-less escrows.
   */
  async reconcileEscrow(
    escrowId: string,
    options: ReconcileEscrowOptions = {},
  ): Promise<EscrowReconciliationResult> {
    const initial = await this.escrows.findByIdOrContractId(escrowId);
    if (!initial) {
      throw new AppError('Escrow not found for reconciliation.', StatusCodes.NOT_FOUND);
    }
    const contractId = initial.contractId;
    if (!contractId) {
      throw new AppError(
        'Escrow does not have a Soroban contractId to reconcile against.',
        StatusCodes.BAD_REQUEST,
      );
    }

    const resources = buildLockResources(String(initial._id), contractId);
    let enteredCriticalSection = false;
    try {
      return await withLocks(resources, async () => {
        enteredCriticalSection = true;
        return this.reconcileLocked(String(initial._id), options);
      });
    } catch (error) {
      if (!enteredCriticalSection) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        logger.warn(
          `[EscrowReconciliation] Skipping escrow ${String(
            initial._id,
          )} — locks unavailable: ${message}`,
        );
        return this.buildResult(initial, contractId, new Date(), {
          outcome: 'skipped',
          driftFields: [],
          repairedFields: [],
          onChainStatus: null,
          onChainBalance: null,
          onChainLedger: null,
          reason: 'Escrow is locked by another lifecycle operation; reconciliation skipped.',
        });
      }
      throw error;
    }
  }

  /**
   * Sweep active contract-backed escrows. Individual failures are isolated so
   * one bad record or RPC read never aborts the batch.
   */
  async reconcileAll(options: ReconcileBatchOptions = {}): Promise<ReconciliationBatchResult> {
    const scannedAt = new Date().toISOString();
    const statuses = (
      options.statuses && options.statuses.length > 0
        ? options.statuses
        : [...ACTIVE_RECONCILIATION_STATUSES]
    ) as EscrowStatus[];
    const limit =
      typeof options.limit === 'number' && options.limit > 0
        ? Math.floor(options.limit)
        : DEFAULT_BATCH_LIMIT;

    const candidates = await this.escrows.findActiveWithContractId(statuses, limit);
    const results: EscrowReconciliationResult[] = [];
    let consistentCount = 0;
    let repairedCount = 0;
    let mismatchCount = 0;
    let errorCount = 0;
    let skippedCount = 0;

    for (const candidate of candidates) {
      try {
        const result = await this.reconcileEscrow(String(candidate._id), {
          actorId: options.actorId,
        });
        results.push(result);
        switch (result.outcome) {
          case 'consistent':
            consistentCount += 1;
            break;
          case 'repaired':
            repairedCount += 1;
            break;
          case 'mismatch':
            mismatchCount += 1;
            break;
          case 'error':
            errorCount += 1;
            break;
          case 'skipped':
            skippedCount += 1;
            break;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        logger.error(
          `[EscrowReconciliation] Failed reconciling escrow=${String(candidate._id)}: ${message}`,
        );
        errorCount += 1;
        results.push(
          this.buildResult(candidate, candidate.contractId ?? '', new Date(), {
            outcome: 'error',
            driftFields: [],
            repairedFields: [],
            onChainStatus: null,
            onChainBalance: null,
            onChainLedger: null,
            reason: `Reconciliation failed: ${message}`,
          }),
        );
      }
    }

    return {
      scannedAt,
      totalChecked: candidates.length,
      consistentCount,
      repairedCount,
      mismatchCount,
      errorCount,
      skippedCount,
      results,
    };
  }

  /** Paginated audit-log view of reconciliation outcomes for admins. */
  async listOutcomes(
    input: ListReconciliationOutcomesInput = {},
  ): Promise<ReconciliationOutcomePage> {
    const page =
      typeof input.page === 'number' && Number.isInteger(input.page) && input.page > 0
        ? input.page
        : 1;
    const limit =
      typeof input.limit === 'number' && Number.isInteger(input.limit) && input.limit > 0
        ? Math.min(MAX_PAGE_LIMIT, input.limit)
        : 20;

    if (
      input.outcome !== undefined &&
      !RECONCILIATION_OUTCOMES.includes(input.outcome as ReconciliationStoredOutcome)
    ) {
      throw new AppError(
        `"outcome" must be one of: ${RECONCILIATION_OUTCOMES.join(', ')}.`,
        StatusCodes.BAD_REQUEST,
      );
    }

    let targetId: Types.ObjectId | undefined;
    if (input.escrowId !== undefined) {
      if (!Types.ObjectId.isValid(input.escrowId)) {
        throw new AppError('"escrowId" must be a valid escrow id.', StatusCodes.BAD_REQUEST);
      }
      targetId = new Types.ObjectId(input.escrowId);
    }

    const outcomes: ReconciliationStoredOutcome[] = input.outcome
      ? [input.outcome]
      : [...RECONCILIATION_OUTCOMES];
    const pageResult = await this.auditLogs.paginateFiltered(
      {
        actions: outcomes.map((outcome) => RECONCILIATION_AUDIT_ACTIONS[outcome]),
        ...(targetId ? { targetId } : {}),
      },
      page,
      limit,
    );

    return {
      items: pageResult.data.map((log) => this.toOutcomeRecord(log)),
      total: pageResult.total,
      page: pageResult.page,
      limit: pageResult.limit,
      totalPages: pageResult.totalPages,
    };
  }

  // ── Private helpers ────────────────────────────────────────────────────────

  private async reconcileLocked(
    escrowId: string,
    options: ReconcileEscrowOptions,
  ): Promise<EscrowReconciliationResult> {
    const escrow = await this.escrows.findById(escrowId);
    if (!escrow) {
      throw new AppError('Escrow disappeared during reconciliation.', StatusCodes.NOT_FOUND);
    }
    const contractId = escrow.contractId;
    if (!contractId) {
      throw new AppError(
        'Escrow does not have a Soroban contractId to reconcile against.',
        StatusCodes.BAD_REQUEST,
      );
    }

    const checkedAt = new Date();
    const chain = await this.readOnChainState(contractId);

    if (chain.kind === 'error') {
      return this.finish(
        this.buildResult(escrow, contractId, checkedAt, {
          outcome: 'error',
          driftFields: [],
          repairedFields: [],
          onChainStatus: null,
          onChainBalance: null,
          onChainLedger: null,
          reason: `Failed to read on-chain state: ${chain.message}`,
        }),
        options.actorId,
      );
    }

    if (chain.kind === 'missing') {
      if (escrow.status === EscrowStatus.PENDING) {
        return this.finish(
          this.buildResult(escrow, contractId, checkedAt, {
            outcome: 'consistent',
            driftFields: [],
            repairedFields: [],
            onChainStatus: null,
            onChainBalance: null,
            onChainLedger: null,
            reason: 'Pending escrow has no on-chain state yet.',
          }),
          options.actorId,
        );
      }
      const terminalReason = TERMINAL_RECONCILIATION_STATUSES.includes(escrow.status)
        ? `Local escrow is terminal (${escrow.status}) but on-chain state is missing; flagged without mutation.`
        : `On-chain escrow state is missing while local status is ${escrow.status}; flagged for admin review.`;
      return this.finish(
        this.buildResult(escrow, contractId, checkedAt, {
          outcome: 'mismatch',
          driftFields: ['status'],
          repairedFields: [],
          onChainStatus: null,
          onChainBalance: null,
          onChainLedger: null,
          reason: terminalReason,
        }),
        options.actorId,
      );
    }

    const onChainStatusRaw = chain.state.status.trim().toLowerCase();
    const mappedStatus = mapChainStatusToEscrowStatus(onChainStatusRaw);
    const onChainBalance = String(chain.state.balance);
    const onChainLedger =
      typeof chain.lastModifiedLedgerSeq === 'number' ? chain.lastModifiedLedgerSeq : null;

    if (mappedStatus === null) {
      return this.finish(
        this.buildResult(escrow, contractId, checkedAt, {
          outcome: 'mismatch',
          driftFields: ['status'],
          repairedFields: [],
          onChainStatus: onChainStatusRaw,
          onChainBalance,
          onChainLedger,
          reason: `Unrecognized on-chain status "${onChainStatusRaw}"; flagged for admin review.`,
        }),
        options.actorId,
      );
    }

    const onChainStroops = onChainBalanceToStroops(chain.state.balance);
    const localStroops = amountToStroops(escrow.amount);
    const balanceDrift =
      onChainStroops === null || localStroops === null || localStroops !== onChainStroops;
    const ledgerDrift =
      onChainLedger !== null &&
      (escrow.lastSyncedLedger === undefined || onChainLedger > escrow.lastSyncedLedger);

    // Terminal records are final: never downgrade or rewrite them, only flag.
    if (TERMINAL_RECONCILIATION_STATUSES.includes(escrow.status)) {
      return this.finish(
        this.buildResult(escrow, contractId, checkedAt, {
          outcome: mappedStatus === escrow.status ? 'consistent' : 'mismatch',
          driftFields: mappedStatus === escrow.status ? [] : ['status'],
          repairedFields: [],
          onChainStatus: onChainStatusRaw,
          onChainBalance,
          onChainLedger,
          reason:
            mappedStatus === escrow.status
              ? 'Terminal escrow matches on-chain state; no changes applied.'
              : `Local escrow is terminal (${escrow.status}) but on-chain state is ${onChainStatusRaw}; status will not be downgraded.`,
        }),
        options.actorId,
      );
    }

    // Non-terminal status drift is ambiguous (which side is authoritative?).
    // Flag it for admin review and never mutate the escrow.
    if (mappedStatus !== escrow.status) {
      const driftFields: ReconciliationDriftField[] = ['status'];
      if (balanceDrift) driftFields.push('balance');
      if (ledgerDrift) driftFields.push('ledger');
      return this.finish(
        this.buildResult(escrow, contractId, checkedAt, {
          outcome: 'mismatch',
          driftFields,
          repairedFields: [],
          onChainStatus: onChainStatusRaw,
          onChainBalance,
          onChainLedger,
          reason: `Status drift: local=${escrow.status}, on-chain=${onChainStatusRaw}; flagged for admin review.`,
        }),
        options.actorId,
      );
    }

    // Status matches. If on-chain balance cannot be interpreted, flag instead
    // of guessing what to repair.
    if (onChainStroops === null) {
      const driftFields: ReconciliationDriftField[] = ['balance'];
      if (ledgerDrift) driftFields.push('ledger');
      return this.finish(
        this.buildResult(escrow, contractId, checkedAt, {
          outcome: 'mismatch',
          driftFields,
          repairedFields: [],
          onChainStatus: onChainStatusRaw,
          onChainBalance,
          onChainLedger,
          reason:
            'On-chain balance is not a non-negative integer stroop amount; flagged for admin review.',
        }),
        options.actorId,
      );
    }

    if (!balanceDrift && !ledgerDrift) {
      return this.finish(
        this.buildResult(escrow, contractId, checkedAt, {
          outcome: 'consistent',
          driftFields: [],
          repairedFields: [],
          onChainStatus: onChainStatusRaw,
          onChainBalance,
          onChainLedger,
          reason: 'Local escrow state matches on-chain state.',
        }),
        options.actorId,
      );
    }

    // Only safe, idempotent fields are auto-repaired: balance/amount and the
    // forward-only ledger reference.
    const driftFields: ReconciliationDriftField[] = [];
    const repairs: { amount?: number; lastSyncedLedger?: number } = {};
    const repairedFields: ReconciliationRepairedField[] = [];

    if (balanceDrift) {
      driftFields.push('balance');
      const repairedAmount = stroopsToAmount(onChainStroops);
      if (repairedAmount === null) {
        if (ledgerDrift) driftFields.push('ledger');
        return this.finish(
          this.buildResult(escrow, contractId, checkedAt, {
            outcome: 'mismatch',
            driftFields,
            repairedFields: [],
            onChainStatus: onChainStatusRaw,
            onChainBalance,
            onChainLedger,
            reason: `On-chain balance ${onChainBalance} cannot be represented safely as an escrow amount; flagged for admin review.`,
          }),
          options.actorId,
        );
      }
      repairs.amount = repairedAmount;
      repairedFields.push('amount');
    }

    if (ledgerDrift && onChainLedger !== null) {
      driftFields.push('ledger');
      repairs.lastSyncedLedger = onChainLedger;
      repairedFields.push('lastSyncedLedger');
    }

    const updated = await this.escrows.repairReconciledFields(escrowId, escrow.status, repairs);
    if (!updated) {
      return this.buildResult(escrow, contractId, checkedAt, {
        outcome: 'skipped',
        driftFields,
        repairedFields: [],
        onChainStatus: onChainStatusRaw,
        onChainBalance,
        onChainLedger,
        reason: 'Escrow status changed during reconciliation; repair aborted.',
      });
    }

    return this.finish(
      this.buildResult(escrow, contractId, checkedAt, {
        outcome: 'repaired',
        driftFields,
        repairedFields,
        onChainStatus: onChainStatusRaw,
        onChainBalance,
        onChainLedger,
        reason: `Auto-repaired ${repairedFields.join(', ')} from on-chain state.`,
      }),
      options.actorId,
    );
  }

  private async readOnChainState(contractId: string): Promise<ChainRead> {
    try {
      const key = this.buildStateKey(contractId);
      const snapshot = await this.contractState.getEscrowStateSnapshot(key);
      return {
        kind: 'ok',
        state: snapshot.state,
        ...(snapshot.lastModifiedLedgerSeq !== undefined
          ? { lastModifiedLedgerSeq: snapshot.lastModifiedLedgerSeq }
          : {}),
      };
    } catch (error) {
      if (error instanceof ContractStateNotFoundError) return { kind: 'missing' };
      if (error instanceof ContractStateReadError || error instanceof ContractStateMalformedError) {
        return { kind: 'error', message: error.message };
      }
      return {
        kind: 'error',
        message: error instanceof Error ? error.message : 'Unexpected contract state read failure',
      };
    }
  }

  private buildResult(
    escrow: IEscrow,
    contractId: string,
    checkedAt: Date,
    overrides: Pick<
      EscrowReconciliationResult,
      | 'outcome'
      | 'driftFields'
      | 'repairedFields'
      | 'onChainStatus'
      | 'onChainBalance'
      | 'onChainLedger'
      | 'reason'
    >,
  ): EscrowReconciliationResult {
    return {
      escrowId: String(escrow._id),
      deliveryId: String(escrow.delivery),
      contractId,
      localStatus: escrow.status,
      localAmount: escrow.amount,
      localLastSyncedLedger:
        typeof escrow.lastSyncedLedger === 'number' ? escrow.lastSyncedLedger : null,
      checkedAt: checkedAt.toISOString(),
      ...overrides,
    };
  }

  /**
   * Persist an audit entry for stored outcomes (repaired/mismatch/error).
   * Consistent and skipped runs are deliberately write-free.
   */
  private async finish(
    result: EscrowReconciliationResult,
    actorId?: string,
  ): Promise<EscrowReconciliationResult> {
    if (result.outcome === 'consistent' || result.outcome === 'skipped') return result;
    const outcome: ReconciliationStoredOutcome = result.outcome;

    try {
      const log = await this.auditLogs.record({
        action: RECONCILIATION_AUDIT_ACTIONS[outcome],
        actor: actorId && Types.ObjectId.isValid(actorId) ? new Types.ObjectId(actorId) : null,
        targetType: 'Escrow',
        targetId: Types.ObjectId.isValid(result.escrowId)
          ? new Types.ObjectId(result.escrowId)
          : null,
        description: result.reason,
        meta: {
          outcome,
          escrowId: result.escrowId,
          deliveryId: result.deliveryId,
          contractId: result.contractId,
          driftFields: result.driftFields,
          repairedFields: result.repairedFields,
          localStatus: result.localStatus,
          onChainStatus: result.onChainStatus,
          localAmount: result.localAmount,
          onChainBalance: result.onChainBalance,
          localLastSyncedLedger: result.localLastSyncedLedger,
          onChainLedger: result.onChainLedger,
          reason: result.reason,
          checkedAt: result.checkedAt,
        },
      });
      return { ...result, auditLogId: String(log._id) };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      logger.error(
        `[EscrowReconciliation] Failed to write audit log for escrow ${result.escrowId}: ${message}`,
      );
      return result;
    }
  }

  private toOutcomeRecord(log: IAuditLog): ReconciliationOutcomeRecord {
    const rawMeta =
      log.meta && typeof log.meta === 'object' ? (log.meta as Record<string, unknown>) : null;
    const actionOutcome = STORED_OUTCOME_BY_ACTION.get(log.action);
    const metaOutcome =
      typeof rawMeta?.outcome === 'string' &&
      RECONCILIATION_OUTCOMES.includes(rawMeta.outcome as ReconciliationStoredOutcome)
        ? (rawMeta.outcome as ReconciliationStoredOutcome)
        : undefined;
    const outcome: ReconciliationStoredOutcome = metaOutcome ?? actionOutcome ?? 'error';

    return {
      id: String(log._id),
      escrowId: log.targetId ? String(log.targetId) : null,
      outcome,
      action: log.action,
      description: log.description ?? '',
      actorId: log.actor ? String(log.actor) : null,
      contractId: typeof rawMeta?.contractId === 'string' ? rawMeta.contractId : null,
      driftFields: Array.isArray(rawMeta?.driftFields)
        ? (rawMeta.driftFields as ReconciliationDriftField[])
        : [],
      repairedFields: Array.isArray(rawMeta?.repairedFields)
        ? (rawMeta.repairedFields as ReconciliationRepairedField[])
        : [],
      localStatus:
        typeof rawMeta?.localStatus === 'string' ? (rawMeta.localStatus as EscrowStatus) : null,
      onChainStatus: typeof rawMeta?.onChainStatus === 'string' ? rawMeta.onChainStatus : null,
      localAmount: typeof rawMeta?.localAmount === 'number' ? rawMeta.localAmount : null,
      onChainBalance: typeof rawMeta?.onChainBalance === 'string' ? rawMeta.onChainBalance : null,
      localLastSyncedLedger:
        typeof rawMeta?.localLastSyncedLedger === 'number' ? rawMeta.localLastSyncedLedger : null,
      onChainLedger: typeof rawMeta?.onChainLedger === 'number' ? rawMeta.onChainLedger : null,
      reason: typeof rawMeta?.reason === 'string' ? rawMeta.reason : log.description ?? '',
      checkedAt:
        typeof rawMeta?.checkedAt === 'string'
          ? rawMeta.checkedAt
          : log.createdAt instanceof Date
            ? log.createdAt.toISOString()
            : null,
      createdAt: log.createdAt,
      meta: rawMeta,
    };
  }
}

export const escrowReconciliationService = new EscrowReconciliationService();
export default escrowReconciliationService;
