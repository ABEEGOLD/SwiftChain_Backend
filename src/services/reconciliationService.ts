import { rpc as StellarRpc, xdr } from '@stellar/stellar-sdk';
import { SortOrder } from 'mongoose';
import httpStatus from 'http-status-codes';
import logger from '../config/logger';
import { withLock } from '../config/redis';
import { DeliveryStatus, IDelivery } from '../models/Delivery';
import { DeliveryMilestone } from '../models/DeliveryEvent';
import { EscrowLockStatus, EscrowStatus, IEscrow } from '../models/Escrow';
import {
  IReconciliationRecord,
  ReconciliationDriftType,
  ReconciliationOutcome,
} from '../models/ReconciliationRecord';
import {
  DeliveryEventRepository,
  deliveryEventRepository,
} from '../repositories/DeliveryEventRepository';
import { DeliveryRepository, deliveryRepository } from '../repositories/DeliveryRepository';
import { EscrowRepository, escrowRepository } from '../repositories/EscrowRepository';
import {
  ReconciliationRecordFilter,
  ReconciliationRepository,
  reconciliationRepository,
} from '../repositories/ReconciliationRepository';
import { Page } from '../repositories/types';
import { AppError } from '../utils/AppError';
import {
  ContractStateMalformedError,
  ContractStateNotFoundError,
  ContractStateReadError,
  ContractStateService,
  EscrowContractState,
  contractStateService,
  createContractDataLedgerKey,
} from './contractStateService';
import { EventCorrelationService, eventCorrelationService } from './eventCorrelationService';
import { defaultSorobanRpcClient } from './providers/adapters';
import type { ISorobanRpcClient } from './providers/sorobanRpcClient';

export interface ReconcileEscrowOptions {
  /** When true, flags drift in ReconciliationRecord without mutating Escrow/Delivery. */
  dryRun?: boolean;
  /** Optional admin/system actor ID recorded in audit logs. */
  actorId?: string;
  /** Whether to persist a ReconciliationRecord even when state is consistent. Default: true. */
  recordConsistent?: boolean;
}

export interface ReconcileBatchOptions extends ReconcileEscrowOptions {
  statuses?: EscrowStatus[];
  limit?: number;
}

export interface ReconciliationBatchResult {
  scannedAt: string;
  totalChecked: number;
  consistentCount: number;
  repairedCount: number;
  flaggedCount: number;
  errorCount: number;
  records: IReconciliationRecord[];
}

export interface ReconciliationServiceDeps {
  contractStateService?: ContractStateService;
  rpcClient?: ISorobanRpcClient;
  escrowRepository?: EscrowRepository;
  deliveryRepository?: DeliveryRepository;
  deliveryEventRepository?: DeliveryEventRepository;
  reconciliationRepository?: ReconciliationRepository;
  eventCorrelationService?: EventCorrelationService;
  buildStateLedgerKey?: (contractId: string) => xdr.LedgerKey;
}

const LOCK_STATUS_BY_ESCROW_STATUS: Record<EscrowStatus, EscrowLockStatus> = {
  [EscrowStatus.PENDING]: EscrowLockStatus.PENDING,
  [EscrowStatus.LOCKED]: EscrowLockStatus.LOCKED,
  [EscrowStatus.RELEASED]: EscrowLockStatus.RELEASED,
  [EscrowStatus.REFUNDED]: EscrowLockStatus.REFUNDED,
  [EscrowStatus.DISPUTED]: EscrowLockStatus.DISPUTED,
  [EscrowStatus.EXPIRED]: EscrowLockStatus.EXPIRED,
  [EscrowStatus.RESOLVED]: EscrowLockStatus.RELEASED,
};

function mapChainStatusToEscrowStatus(chainStatus: string): EscrowStatus | null {
  const normalized = chainStatus.trim().toLowerCase();
  switch (normalized) {
    case 'pending':
    case 'initialized':
      return EscrowStatus.PENDING;
    case 'locked':
    case 'funded':
      return EscrowStatus.LOCKED;
    case 'released':
      return EscrowStatus.RELEASED;
    case 'refunded':
      return EscrowStatus.REFUNDED;
    case 'disputed':
      return EscrowStatus.DISPUTED;
    case 'expired':
      return EscrowStatus.EXPIRED;
    case 'resolved':
      return EscrowStatus.RESOLVED;
    default:
      return null;
  }
}

/**
 * Reconciles local Escrow and Delivery state against Soroban on-chain contract
 * state, detecting and rolling back optimistic drift when a contract call reverts.
 */
export class ReconciliationService {
  private readonly contractState: ContractStateService;
  private readonly rpcClient: ISorobanRpcClient;
  private readonly escrows: EscrowRepository;
  private readonly deliveries: DeliveryRepository;
  private readonly deliveryEvents: DeliveryEventRepository;
  private readonly reconciliations: ReconciliationRepository;
  private readonly correlations: EventCorrelationService;
  private readonly buildStateKey: (contractId: string) => xdr.LedgerKey;

  constructor(deps: ReconciliationServiceDeps = {}) {
    this.contractState = deps.contractStateService ?? contractStateService;
    this.rpcClient = deps.rpcClient ?? defaultSorobanRpcClient;
    this.escrows = deps.escrowRepository ?? escrowRepository;
    this.deliveries = deps.deliveryRepository ?? deliveryRepository;
    this.deliveryEvents = deps.deliveryEventRepository ?? deliveryEventRepository;
    this.reconciliations = deps.reconciliationRepository ?? reconciliationRepository;
    this.correlations = deps.eventCorrelationService ?? eventCorrelationService;
    this.buildStateKey =
      deps.buildStateLedgerKey ??
      ((contractId: string): xdr.LedgerKey =>
        createContractDataLedgerKey(contractId, xdr.ScVal.scvSymbol('state')));
  }

  /** Reconcile a single escrow (by ObjectId or contractId) against on-chain Soroban state. */
  async reconcileEscrow(
    escrowId: string,
    options: ReconcileEscrowOptions = {},
  ): Promise<IReconciliationRecord> {
    const initialEscrow = await this.escrows.findByIdOrContractId(escrowId);
    if (!initialEscrow) {
      throw new AppError('Escrow not found for reconciliation.', httpStatus.NOT_FOUND);
    }

    if (!initialEscrow.contractId) {
      throw new AppError(
        'Escrow does not have a Soroban contractId to reconcile against.',
        httpStatus.BAD_REQUEST,
      );
    }

    const lockResource = `escrow:reconcile:${String(initialEscrow._id)}`;
    return withLock(lockResource, async () => {
      const escrow = await this.escrows.findById(String(initialEscrow._id));
      if (!escrow || !escrow.contractId) {
        throw new AppError('Escrow disappeared during reconciliation.', httpStatus.NOT_FOUND);
      }

      const delivery = await this.deliveries.findById(String(escrow.delivery));
      const checkedAt = new Date();
      const contractId = escrow.contractId;

      const chainRead = await this.readOnChainState(contractId);
      if (chainRead.kind === 'error') {
        return this.reconciliations.create({
          escrowId: escrow._id,
          deliveryId: escrow.delivery,
          contractId,
          driftType: 'state_unavailable',
          outcome: 'error',
          repaired: false,
          localEscrowStatusBefore: escrow.status,
          localEscrowStatusAfter: escrow.status,
          localDeliveryStatusBefore: delivery?.status,
          localDeliveryStatusAfter: delivery?.status,
          onChainStatus: 'error',
          reason: chainRead.message,
          checkedAt,
        });
      }

      const onChainStatusRaw =
        chainRead.kind === 'missing' ? 'missing' : chainRead.state.status.trim().toLowerCase();
      const onChainBalance = chainRead.kind === 'missing' ? '0' : String(chainRead.state.balance);
      const onChainMapped =
        chainRead.kind === 'missing' ? null : mapChainStatusToEscrowStatus(onChainStatusRaw);

      const releaseTxHash = this.resolveTxHash(escrow, 'release');
      const refundTxHash = this.resolveTxHash(escrow, 'refund');
      const fundTxHash = this.resolveTxHash(escrow, 'fund');

      const [releaseTxFailed, refundTxFailed, fundTxFailed] = await Promise.all([
        escrow.status === EscrowStatus.RELEASED && releaseTxHash
          ? this.didTransactionFailOnChain(releaseTxHash)
          : Promise.resolve(false),
        escrow.status === EscrowStatus.REFUNDED && refundTxHash
          ? this.didTransactionFailOnChain(refundTxHash)
          : Promise.resolve(false),
        escrow.status === EscrowStatus.LOCKED && fundTxHash
          ? this.didTransactionFailOnChain(fundTxHash)
          : Promise.resolve(false),
      ]);

      // 1. Optimistic release reverted (local: RELEASED, on-chain: LOCKED or tx FAILED)
      if (
        escrow.status === EscrowStatus.RELEASED &&
        (onChainMapped === EscrowStatus.LOCKED || releaseTxFailed)
      ) {
        return this.handleOptimisticRevert({
          escrow,
          delivery,
          contractId,
          driftType: 'optimistic_release_reverted',
          restoreEscrowStatus: EscrowStatus.LOCKED,
          unsetFields: ['releasedAt', 'releaseTransactionHash'],
          pullTransactionType: 'release',
          phantomMilestones: [DeliveryMilestone.COMPLETED],
          revertedTxHash: releaseTxHash,
          onChainStatusRaw,
          onChainBalance,
          checkedAt,
          reason: releaseTxFailed
            ? `Release transaction ${releaseTxHash} reverted on-chain; escrow remains ${onChainStatusRaw}`
            : `Local escrow was marked released while on-chain state is ${onChainStatusRaw}`,
          options,
        });
      }

      // 2. Optimistic refund reverted (local: REFUNDED, on-chain: LOCKED or tx FAILED)
      if (
        escrow.status === EscrowStatus.REFUNDED &&
        (onChainMapped === EscrowStatus.LOCKED || refundTxFailed)
      ) {
        return this.handleOptimisticRevert({
          escrow,
          delivery,
          contractId,
          driftType: 'optimistic_refund_reverted',
          restoreEscrowStatus: EscrowStatus.LOCKED,
          unsetFields: ['refundedAt', 'refundTransactionHash'],
          pullTransactionType: 'refund',
          phantomMilestones: [DeliveryMilestone.CANCELLED],
          revertedTxHash: refundTxHash,
          onChainStatusRaw,
          onChainBalance,
          checkedAt,
          reason: refundTxFailed
            ? `Refund transaction ${refundTxHash} reverted on-chain; escrow remains ${onChainStatusRaw}`
            : `Local escrow was marked refunded while on-chain state is ${onChainStatusRaw}`,
          options,
        });
      }

      // 3. Optimistic fund reverted (local: LOCKED, on-chain: PENDING/missing or tx FAILED)
      if (
        escrow.status === EscrowStatus.LOCKED &&
        (onChainMapped === EscrowStatus.PENDING || chainRead.kind === 'missing' || fundTxFailed)
      ) {
        return this.handleOptimisticRevert({
          escrow,
          delivery,
          contractId,
          driftType: 'optimistic_fund_reverted',
          restoreEscrowStatus: EscrowStatus.PENDING,
          unsetFields: ['lockedAt', 'lockTransactionHash'],
          pullTransactionType: 'fund',
          phantomMilestones: [DeliveryMilestone.FUNDED],
          revertedTxHash: fundTxHash,
          onChainStatusRaw,
          onChainBalance,
          checkedAt,
          reason: fundTxFailed
            ? `Funding transaction ${fundTxHash} reverted on-chain; escrow remains ${onChainStatusRaw}`
            : `Local escrow was marked locked while on-chain state is ${onChainStatusRaw}`,
          options,
        });
      }

      // 4. Local state missing on-chain when local is still pending -> consistent (unfunded)
      if (escrow.status === EscrowStatus.PENDING && chainRead.kind === 'missing') {
        return this.recordConsistent(
          escrow,
          delivery,
          contractId,
          onChainStatusRaw,
          onChainBalance,
          checkedAt,
          options,
        );
      }

      // 5. Local behind confirmed on-chain state
      if (onChainMapped !== null && onChainMapped !== escrow.status) {
        return this.handleMissedChainTransition({
          escrow,
          delivery,
          contractId,
          targetStatus: onChainMapped,
          onChainStatusRaw,
          onChainBalance,
          checkedAt,
          options,
        });
      }

      // 6. Local state matches on-chain reality
      return this.recordConsistent(
        escrow,
        delivery,
        contractId,
        onChainStatusRaw,
        onChainBalance,
        checkedAt,
        options,
      );
    });
  }

  /**
   * Sweep all contract-backed escrows and reconcile each one against Soroban state.
   * Individual escrow failures are isolated so one bad RPC entry never aborts the sweep.
   */
  async reconcileAll(options: ReconcileBatchOptions = {}): Promise<ReconciliationBatchResult> {
    const scannedAt = new Date().toISOString();
    const candidates = await this.escrows.findWithContractId(options.statuses, options.limit);

    const records: IReconciliationRecord[] = [];
    let consistentCount = 0;
    let repairedCount = 0;
    let flaggedCount = 0;
    let errorCount = 0;

    for (const candidate of candidates) {
      try {
        const record = await this.reconcileEscrow(String(candidate._id), options);
        records.push(record);
        switch (record.outcome) {
          case 'consistent':
            consistentCount += 1;
            break;
          case 'repaired':
            repairedCount += 1;
            break;
          case 'flagged':
            flaggedCount += 1;
            break;
          case 'error':
            errorCount += 1;
            break;
        }
      } catch (err) {
        errorCount += 1;
        logger.error(
          `[ReconciliationService] Failed reconciling escrow=${String(candidate._id)}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    return {
      scannedAt,
      totalChecked: records.length + (candidates.length - records.length),
      consistentCount,
      repairedCount,
      flaggedCount,
      errorCount,
      records,
    };
  }

  async listRecords(
    filter: ReconciliationRecordFilter,
    page = 1,
    limit = 20,
    sort: Record<string, SortOrder> = { checkedAt: -1 },
  ): Promise<Page<IReconciliationRecord>> {
    return this.reconciliations.listPaginated(filter, page, limit, sort);
  }

  async getRecordById(id: string): Promise<IReconciliationRecord> {
    const record = await this.reconciliations.findById(id);
    if (!record) {
      throw new AppError('Reconciliation record not found.', httpStatus.NOT_FOUND);
    }
    return record;
  }

  // ── Private Helpers ──────────────────────────────────────────────────────────

  private async readOnChainState(
    contractId: string,
  ): Promise<
    | { kind: 'ok'; state: EscrowContractState }
    | { kind: 'missing' }
    | { kind: 'error'; message: string }
  > {
    try {
      const key = this.buildStateKey(contractId);
      const state = await this.contractState.getEscrowState(key);
      return { kind: 'ok', state };
    } catch (err) {
      if (err instanceof ContractStateNotFoundError) {
        return { kind: 'missing' };
      }
      if (err instanceof ContractStateReadError || err instanceof ContractStateMalformedError) {
        return { kind: 'error', message: err.message };
      }
      return {
        kind: 'error',
        message: err instanceof Error ? err.message : 'Unexpected contract state read failure',
      };
    }
  }

  private resolveTxHash(escrow: IEscrow, type: 'fund' | 'release' | 'refund'): string | undefined {
    if (type === 'release' && escrow.releaseTransactionHash) return escrow.releaseTransactionHash;
    if (type === 'refund' && escrow.refundTransactionHash) return escrow.refundTransactionHash;
    if (type === 'fund' && escrow.lockTransactionHash) return escrow.lockTransactionHash;

    const matching = [...escrow.transactions].reverse().find((tx) => tx.type === type);
    return matching?.hash;
  }

  private async didTransactionFailOnChain(txHash: string): Promise<boolean> {
    if (typeof this.rpcClient.getTransaction !== 'function') {
      return false;
    }
    try {
      const response = await this.rpcClient.getTransaction(txHash);
      return response.status === StellarRpc.Api.GetTransactionStatus.FAILED;
    } catch {
      return false;
    }
  }

  private async handleOptimisticRevert(params: {
    escrow: IEscrow;
    delivery: IDelivery | null;
    contractId: string;
    driftType: ReconciliationDriftType;
    restoreEscrowStatus: EscrowStatus;
    unsetFields: Array<
      | 'releasedAt'
      | 'releaseTransactionHash'
      | 'refundedAt'
      | 'refundTransactionHash'
      | 'lockedAt'
      | 'lockTransactionHash'
    >;
    pullTransactionType: 'fund' | 'release' | 'refund';
    phantomMilestones: DeliveryMilestone[];
    revertedTxHash?: string;
    onChainStatusRaw: string;
    onChainBalance: string;
    checkedAt: Date;
    reason: string;
    options: ReconcileEscrowOptions;
  }): Promise<IReconciliationRecord> {
    const {
      escrow,
      delivery,
      contractId,
      driftType,
      restoreEscrowStatus,
      unsetFields,
      pullTransactionType,
      phantomMilestones,
      revertedTxHash,
      onChainStatusRaw,
      onChainBalance,
      checkedAt,
      reason,
      options,
    } = params;

    if (options.dryRun) {
      return this.reconciliations.create({
        escrowId: escrow._id,
        deliveryId: escrow.delivery,
        contractId,
        driftType,
        outcome: 'flagged',
        repaired: false,
        localEscrowStatusBefore: escrow.status,
        localEscrowStatusAfter: escrow.status,
        localDeliveryStatusBefore: delivery?.status,
        localDeliveryStatusAfter: delivery?.status,
        onChainStatus: onChainStatusRaw,
        onChainBalance,
        revertedTransactionHash: revertedTxHash,
        reason,
        checkedAt,
      });
    }

    const restoreLockStatus = LOCK_STATUS_BY_ESCROW_STATUS[restoreEscrowStatus];
    const rolledBackEscrow = await this.escrows.rollbackOptimisticTransition(String(escrow._id), {
      restoreStatus: restoreEscrowStatus,
      restoreLockStatus,
      unsetFields,
      pullTransactionType,
      revertedTxHash,
    });

    const localDeliveryStatusBefore = delivery?.status;
    let localDeliveryStatusAfter = delivery?.status;

    if (delivery) {
      const targetDeliveryStatus = await this.resolveRestoredDeliveryStatus(
        delivery,
        restoreEscrowStatus,
      );

      if (targetDeliveryStatus && targetDeliveryStatus !== delivery.status) {
        await this.deliveryEvents.deletePhantomMilestones(delivery._id, phantomMilestones);
        const updatedDelivery = await this.deliveries.updateById(String(delivery._id), {
          $set: { status: targetDeliveryStatus },
        });
        localDeliveryStatusAfter = updatedDelivery?.status ?? targetDeliveryStatus;

        await this.deliveryEvents.append({
          delivery: delivery._id,
          event: DeliveryMilestone.CONTRACT_REVERTED,
          fromStatus: delivery.status,
          toStatus: targetDeliveryStatus,
          actor: { type: 'system' },
          payload: {
            driftType,
            revertedTransactionHash: revertedTxHash ?? null,
            onChainStatus: onChainStatusRaw,
            onChainBalance,
            reason,
          },
        });
      }
    }

    if (revertedTxHash) {
      await this.correlations.markTransactionReverted({
        transactionHash: revertedTxHash,
        contractId,
        entityType: 'escrow',
        entityId: String(escrow._id),
        reason,
      });
    }

    await this.reconciliations.recordAuditEntry({
      action: 'reconciliation.revert_repair',
      escrowId: escrow._id,
      deliveryId: escrow.delivery,
      actorId: options.actorId,
      description: reason,
      meta: {
        driftType,
        contractId,
        localEscrowStatusBefore: escrow.status,
        localEscrowStatusAfter: rolledBackEscrow?.status ?? restoreEscrowStatus,
        localDeliveryStatusBefore,
        localDeliveryStatusAfter,
        onChainStatus: onChainStatusRaw,
        onChainBalance,
        revertedTransactionHash: revertedTxHash ?? null,
      },
    });

    logger.warn(
      `[ReconciliationService] Repaired ${driftType} for escrow=${String(escrow._id)} ` +
        `(${escrow.status} -> ${restoreEscrowStatus}) tx=${revertedTxHash ?? 'n/a'}`,
    );

    return this.reconciliations.create({
      escrowId: escrow._id,
      deliveryId: escrow.delivery,
      contractId,
      driftType,
      outcome: 'repaired',
      repaired: true,
      localEscrowStatusBefore: escrow.status,
      localEscrowStatusAfter: rolledBackEscrow?.status ?? restoreEscrowStatus,
      localDeliveryStatusBefore,
      localDeliveryStatusAfter,
      onChainStatus: onChainStatusRaw,
      onChainBalance,
      revertedTransactionHash: revertedTxHash,
      reason,
      checkedAt,
      repairedAt: new Date(),
    });
  }

  private async resolveRestoredDeliveryStatus(
    delivery: IDelivery,
    restoreEscrowStatus: EscrowStatus,
  ): Promise<DeliveryStatus | null> {
    if (restoreEscrowStatus === EscrowStatus.PENDING && delivery.status === DeliveryStatus.FUNDED) {
      return DeliveryStatus.PENDING;
    }

    if (
      restoreEscrowStatus === EscrowStatus.LOCKED &&
      (delivery.status === DeliveryStatus.COMPLETED || delivery.status === DeliveryStatus.CANCELLED)
    ) {
      const priorFromHistory = await this.deliveryEvents.findLatestStatusBefore(delivery._id, [
        DeliveryStatus.COMPLETED,
        DeliveryStatus.CANCELLED,
      ]);
      if (priorFromHistory) return priorFromHistory;
      return delivery.driverId ? DeliveryStatus.IN_PROGRESS : DeliveryStatus.FUNDED;
    }

    return null;
  }

  private async handleMissedChainTransition(params: {
    escrow: IEscrow;
    delivery: IDelivery | null;
    contractId: string;
    targetStatus: EscrowStatus;
    onChainStatusRaw: string;
    onChainBalance: string;
    checkedAt: Date;
    options: ReconcileEscrowOptions;
  }): Promise<IReconciliationRecord> {
    const {
      escrow,
      delivery,
      contractId,
      targetStatus,
      onChainStatusRaw,
      onChainBalance,
      checkedAt,
      options,
    } = params;

    const reason = `Local escrow status (${escrow.status}) lagged behind on-chain status (${onChainStatusRaw})`;

    if (options.dryRun) {
      return this.reconciliations.create({
        escrowId: escrow._id,
        deliveryId: escrow.delivery,
        contractId,
        driftType: 'missed_chain_transition',
        outcome: 'flagged',
        repaired: false,
        localEscrowStatusBefore: escrow.status,
        localEscrowStatusAfter: escrow.status,
        localDeliveryStatusBefore: delivery?.status,
        localDeliveryStatusAfter: delivery?.status,
        onChainStatus: onChainStatusRaw,
        onChainBalance,
        reason,
        checkedAt,
      });
    }

    const updatedEscrow = await this.escrows.syncFromChainState(
      String(escrow._id),
      targetStatus,
      LOCK_STATUS_BY_ESCROW_STATUS[targetStatus],
    );

    let localDeliveryStatusAfter = delivery?.status;
    if (delivery) {
      if (targetStatus === EscrowStatus.LOCKED && delivery.status === DeliveryStatus.PENDING) {
        const updatedDelivery = await this.deliveries.updateById(String(delivery._id), {
          $set: { status: DeliveryStatus.FUNDED },
        });
        localDeliveryStatusAfter = updatedDelivery?.status ?? DeliveryStatus.FUNDED;
      } else if (
        targetStatus === EscrowStatus.REFUNDED &&
        delivery.status !== DeliveryStatus.CANCELLED &&
        delivery.status !== DeliveryStatus.COMPLETED
      ) {
        const updatedDelivery = await this.deliveries.updateById(String(delivery._id), {
          $set: { status: DeliveryStatus.CANCELLED },
        });
        localDeliveryStatusAfter = updatedDelivery?.status ?? DeliveryStatus.CANCELLED;
      }
    }

    await this.reconciliations.recordAuditEntry({
      action: 'reconciliation.chain_sync',
      escrowId: escrow._id,
      deliveryId: escrow.delivery,
      actorId: options.actorId,
      description: reason,
      meta: {
        contractId,
        localEscrowStatusBefore: escrow.status,
        localEscrowStatusAfter: updatedEscrow?.status ?? targetStatus,
        onChainStatus: onChainStatusRaw,
        onChainBalance,
      },
    });

    return this.reconciliations.create({
      escrowId: escrow._id,
      deliveryId: escrow.delivery,
      contractId,
      driftType: 'missed_chain_transition',
      outcome: 'repaired',
      repaired: true,
      localEscrowStatusBefore: escrow.status,
      localEscrowStatusAfter: updatedEscrow?.status ?? targetStatus,
      localDeliveryStatusBefore: delivery?.status,
      localDeliveryStatusAfter,
      onChainStatus: onChainStatusRaw,
      onChainBalance,
      reason,
      checkedAt,
      repairedAt: new Date(),
    });
  }

  private async recordConsistent(
    escrow: IEscrow,
    delivery: IDelivery | null,
    contractId: string,
    onChainStatusRaw: string,
    onChainBalance: string,
    checkedAt: Date,
    options: ReconcileEscrowOptions,
  ): Promise<IReconciliationRecord> {
    const reason = `Local escrow state (${escrow.status}) matches on-chain state (${onChainStatusRaw})`;
    const payload: Partial<IReconciliationRecord> = {
      escrowId: escrow._id,
      deliveryId: escrow.delivery,
      contractId,
      driftType: 'none',
      outcome: 'consistent' as ReconciliationOutcome,
      repaired: false,
      localEscrowStatusBefore: escrow.status,
      localEscrowStatusAfter: escrow.status,
      localDeliveryStatusBefore: delivery?.status,
      localDeliveryStatusAfter: delivery?.status,
      onChainStatus: onChainStatusRaw,
      onChainBalance,
      reason,
      checkedAt,
    };

    if (options.recordConsistent === false) {
      return payload as IReconciliationRecord;
    }

    return this.reconciliations.create(payload);
  }
}

export const reconciliationService = new ReconciliationService();
export default reconciliationService;
