import { Types } from 'mongoose';
import Escrow, { IEscrow } from '../models/Escrow';
import EventCorrelation, { type IEventCorrelation } from '../models/EventCorrelation';
import EventLog, { type IEventLog } from '../models/EventLog';
import { BaseRepository } from './BaseRepository';
import { ReadOptions } from './types';

/**
 * Persistence gateway for the escrow activity timeline (#350).
 *
 * The timeline is assembled from three collections that each hold part of the
 * story of how an escrow reached its current state:
 *
 * - `EventCorrelation` — the canonical on-chain coordinates of every indexed
 *   event that touched this escrow, written by the event correlation layer.
 * - `EventLog`         — the raw ingested event, carrying the proof payload
 *   (`eventHash`, Soroban `eventId`, ledger close time).
 * - `Escrow`           — the escrow record itself, whose `transactions[]` and
 *   lifecycle timestamps cover transitions recorded before (or without) a
 *   successful correlation pass.
 *
 * Reads are `lean()` and bounded: a timeline is a per-escrow slice, but a
 * replaying or misconfigured indexer can still produce far more correlation
 * rows than any client should receive, so every query is capped.
 */
export class EscrowTimelineRepository extends BaseRepository<IEscrow> {
  constructor() {
    super(Escrow);
  }

  /**
   * Resolve the escrow a timeline was requested for.
   *
   * Accepts a MongoDB ObjectId, a Soroban contract id, or a delivery id, so a
   * single endpoint can serve every identifier a caller already holds.
   */
  async findEscrowByAnyId(id: string, options?: ReadOptions<IEscrow>): Promise<IEscrow | null> {
    const trimmed = id.trim();
    if (trimmed.length === 0) return null;

    if (this.isValidId(trimmed)) {
      const byId = await this.findById(trimmed, options);
      if (byId) return byId;

      const byDelivery = await this.findOne({ delivery: new Types.ObjectId(trimmed) }, options);
      if (byDelivery) return byDelivery;
    }

    return this.findOne({ contractId: trimmed }, options);
  }

  /** The escrow guarding a given delivery, if one has been created. */
  async findEscrowByDeliveryId(
    deliveryId: string,
    options?: ReadOptions<IEscrow>,
  ): Promise<IEscrow | null> {
    const trimmed = deliveryId.trim();
    if (!this.isValidId(trimmed)) return null;
    return this.findOne({ delivery: new Types.ObjectId(trimmed) }, options);
  }

  /**
   * Every correlated on-chain event that touched this escrow, oldest first.
   *
   * `entityId` is matched against both the escrow's ObjectId and its contract
   * id because the correlation layer derives the id from the contract event
   * itself, which may carry either depending on the emitting contract.
   */
  async findCorrelations(
    entityIds: readonly string[],
    limit: number,
  ): Promise<IEventCorrelation[]> {
    const ids = entityIds.map((id) => id.trim()).filter((id) => id.length > 0);
    if (ids.length === 0) return [];

    return EventCorrelation.find({ entityType: 'escrow', entityId: { $in: ids } })
      .sort({ ledgerSequence: 1, createdAt: 1 })
      .limit(limit)
      .lean<IEventCorrelation[]>()
      .exec();
  }

  /**
   * The raw event-log rows backing a set of correlations.
   *
   * Looked up by `_id` where the correlation recorded one and by transaction
   * hash otherwise, so events ingested before `eventLogId` was populated are
   * still matched.
   */
  async findEventLogs(
    eventLogIds: readonly Types.ObjectId[],
    transactionHashes: readonly string[],
    limit: number,
  ): Promise<IEventLog[]> {
    const hashes = transactionHashes.map((hash) => hash.trim()).filter((hash) => hash.length > 0);
    if (eventLogIds.length === 0 && hashes.length === 0) return [];

    const clauses: Record<string, unknown>[] = [];
    if (eventLogIds.length > 0) clauses.push({ _id: { $in: eventLogIds } });
    if (hashes.length > 0) clauses.push({ transactionHash: { $in: hashes } });

    return EventLog.find(clauses.length === 1 ? clauses[0] : { $or: clauses })
      .sort({ ledgerSequence: 1, createdAt: 1 })
      .limit(limit)
      .lean<IEventLog[]>()
      .exec();
  }
}

export const escrowTimelineRepository = new EscrowTimelineRepository();
