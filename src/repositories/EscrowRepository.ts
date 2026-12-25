import { Types } from 'mongoose';
import Escrow, {
  EscrowLockStatus,
  EscrowStatus,
  EscrowTransactionType,
  IEscrow,
  IEscrowTransaction,
} from '../models/Escrow';
import { BaseRepository } from './BaseRepository';
import { ReadOptions, WriteOptions } from './types';

/**
 * Persistence gateway for the `Escrow` collection.
 *
 * Escrow records mirror on-chain Soroban contract state, so writes here are
 * expressed as explicit state transitions rather than free-form updates. The
 * transition helpers below make the expected prior state part of the query,
 * which prevents a replayed or duplicated chain event from, say, releasing an
 * escrow twice.
 */
export class EscrowRepository extends BaseRepository<IEscrow> {
  constructor() {
    super(Escrow);
  }

  /** The escrow guarding a given delivery, if one has been created. */
  async findByDeliveryId(
    deliveryId: string | Types.ObjectId,
    options?: ReadOptions<IEscrow>,
  ): Promise<IEscrow | null> {
    if (typeof deliveryId === 'string' && !this.isValidId(deliveryId)) return null;
    return this.findOne({ delivery: deliveryId }, options);
  }

  /** Look up an escrow by its Soroban contract id. */
  async findByContractId(
    contractId: string,
    options?: ReadOptions<IEscrow>,
  ): Promise<IEscrow | null> {
    return this.findOne({ contractId }, options);
  }

  /**
   * Look up an escrow by ObjectId first and fall back to its Soroban contract
   * id. Used by reconciliation, whose callers may identify an escrow either way.
   */
  async findByIdOrContractId(
    identifier: string,
    options?: ReadOptions<IEscrow>,
  ): Promise<IEscrow | null> {
    const value = identifier.trim();
    if (!value) return null;
    if (this.isValidId(value)) return this.findById(value, options);
    if (value.startsWith('C')) return this.findByContractId(value, options);
    return null;
  }

  /**
   * List escrows in the given statuses that carry a contract id, oldest
   * `updatedAt` first so long-unchecked records are reconciled earliest.
   */
  async findActiveWithContractId(statuses: EscrowStatus[], limit?: number): Promise<IEscrow[]> {
    const options: ReadOptions<IEscrow> = { sort: { updatedAt: 1 } };
    if (typeof limit === 'number' && limit > 0) options.limit = limit;
    return this.find(
      {
        status: { $in: statuses },
        contractId: { $exists: true, $nin: [null, ''] },
      },
      options,
    );
  }

  /**
   * Apply a reconciliation repair only when the escrow is still in the
   * expected status. Safe fields are idempotent (`amount`, ledger pointer);
   * status is never part of the update, so a concurrent terminal transition
   * cannot be downgraded or overwritten.
   */
  async repairReconciledFields(
    id: string,
    expectedStatus: EscrowStatus,
    fields: { amount?: number; lastSyncedLedger?: number },
  ): Promise<IEscrow | null> {
    if (!this.isValidId(id)) return null;
    const $set: Record<string, unknown> = {};
    if (fields.amount !== undefined) $set.amount = fields.amount;
    if (fields.lastSyncedLedger !== undefined) $set.lastSyncedLedger = fields.lastSyncedLedger;
    if (Object.keys($set).length === 0) return null;

    return this.updateOne({ _id: id, status: expectedStatus }, { $set }, { runValidators: true });
  }

  /** All escrows currently in a given lifecycle state. */
  async findByStatus(status: EscrowStatus, options?: ReadOptions<IEscrow>): Promise<IEscrow[]> {
    return this.find({ status }, options);
  }

  async findBySchemaVersion(
    schemaVersion: string,
    options?: ReadOptions<IEscrow>,
  ): Promise<IEscrow[]> {
    return this.find({ schemaVersion }, options);
  }

  async findNeedingReverification(options?: ReadOptions<IEscrow>): Promise<IEscrow[]> {
    return this.find({ needsReverify: true }, options);
  }

  async stampVerificationVersion(
    id: string,
    schemaVersion: string,
    abiVersion: string,
    verifiedAt: Date,
  ): Promise<IEscrow | null> {
    return this.updateById(id, {
      $set: {
        schemaVersion,
        abiVersion,
        lastVerifiedAt: verifiedAt,
        needsReverify: false,
      },
    });
  }

  async flagAbiVersionMismatch(activeAbiVersion: string): Promise<number> {
    const result = await this.model.updateMany(
      { abiVersion: { $exists: true, $ne: activeAbiVersion } },
      { $set: { needsReverify: true } },
    );
    return result.modifiedCount;
  }

  /**
   * Whether a transaction hash has already been recorded on any escrow.
   *
   * Chain indexers can deliver the same event more than once; this is the
   * idempotency check that keeps a replay from double-appending.
   */
  async transactionHashExists(hash: string): Promise<boolean> {
    return this.exists({ 'transactions.hash': hash });
  }

  /**
   * Append an on-chain transaction to an escrow's audit trail.
   *
   * `$addToSet` on the hash would not work here because transactions are
   * subdocuments, so callers should pair this with
   * {@link transactionHashExists} when replay is possible.
   */
  async appendTransaction(
    id: string,
    transaction: IEscrowTransaction,
    options?: WriteOptions,
  ): Promise<IEscrow | null> {
    return this.updateById(id, { $push: { transactions: transaction } }, options);
  }

  /**
   * Move an escrow between lifecycle states, asserting the prior state.
   *
   * @param expectedFrom - States the escrow may legally be in for this move.
   * @param timestampField - Lifecycle timestamp to stamp with the current time.
   * @returns The updated escrow, or `null` if it was not in `expectedFrom`.
   */
  async transitionStatus(
    id: string,
    expectedFrom: EscrowStatus[],
    to: EscrowStatus,
    timestampField?: 'lockedAt' | 'releasedAt' | 'refundedAt' | 'flaggedAt' | 'resolvedAt',
    options?: WriteOptions,
  ): Promise<IEscrow | null> {
    if (!this.isValidId(id)) return null;

    const set: Record<string, unknown> = { status: to };
    if (timestampField) set[timestampField] = new Date();

    return this.updateOne({ _id: id, status: { $in: expectedFrom } }, { $set: set }, options);
  }

  /** Find escrows backed by an on-chain Soroban contractId. */
  async findWithContractId(
    statuses?: EscrowStatus[],
    limit?: number,
    options?: ReadOptions<IEscrow>,
  ): Promise<IEscrow[]> {
    const query: Record<string, unknown> = {
      contractId: { $exists: true, $nin: [null, ''] },
    };
    if (statuses && statuses.length > 0) {
      query.status = { $in: statuses };
    }
    return this.find(query, {
      sort: { updatedAt: -1 },
      ...(limit !== undefined ? { limit } : {}),
      ...options,
    });
  }

  /**
   * Roll back an optimistic escrow transition after a Soroban contract revert,
   * restoring the target status/lockStatus, clearing the reverted settlement
   * fields, and removing any phantom transaction entry.
   */
  async rollbackOptimisticTransition(
    id: string,
    params: {
      restoreStatus: EscrowStatus;
      restoreLockStatus: EscrowLockStatus;
      unsetFields: Array<
        | 'releasedAt'
        | 'releaseTransactionHash'
        | 'refundedAt'
        | 'refundTransactionHash'
        | 'lockedAt'
        | 'lockTransactionHash'
      >;
      pullTransactionType?: EscrowTransactionType;
      revertedTxHash?: string;
    },
    options?: WriteOptions,
  ): Promise<IEscrow | null> {
    if (!this.isValidId(id)) return null;

    const unset: Record<string, 1> = {};
    for (const field of params.unsetFields) {
      unset[field] = 1;
    }

    const update: Record<string, unknown> = {
      $set: {
        status: params.restoreStatus,
        lockStatus: params.restoreLockStatus,
      },
      ...(Object.keys(unset).length > 0 ? { $unset: unset } : {}),
    };

    if (params.revertedTxHash) {
      update.$pull = { transactions: { hash: params.revertedTxHash } };
    } else if (params.pullTransactionType) {
      update.$pull = { transactions: { type: params.pullTransactionType } };
    }

    return this.updateById(id, update, options);
  }

  /**
   * Sync local escrow status/lockStatus to match confirmed on-chain state
   * when local records lagged behind chain finality.
   */
  async syncFromChainState(
    id: string,
    status: EscrowStatus,
    lockStatus: EscrowLockStatus,
    options?: WriteOptions,
  ): Promise<IEscrow | null> {
    if (!this.isValidId(id)) return null;
    const set: Record<string, unknown> = { status, lockStatus };
    if (status === EscrowStatus.LOCKED) set.lockedAt = new Date();
    if (status === EscrowStatus.RELEASED) set.releasedAt = new Date();
    if (status === EscrowStatus.REFUNDED) set.refundedAt = new Date();
    return this.updateById(id, { $set: set }, options);
  }
}

export const escrowRepository = new EscrowRepository();
