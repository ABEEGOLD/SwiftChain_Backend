/**
 * EscrowVerificationService
 *
 * Derives a versioned on-chain verification proof for an escrow from the
 * persisted Escrow transactions, EventLog entries, and EventCorrelation links.
 * Verified payloads are cached briefly in Redis so the UI can render
 * "verified on-chain" without repeatedly scanning the event log.
 */

import { Types, type HydratedDocument } from 'mongoose';
import httpStatus from 'http-status-codes';
import Escrow, { EscrowStatus, type IEscrow } from '../models/Escrow';
import EventLog from '../models/EventLog';
import EventCorrelation from '../models/EventCorrelation';
import { getRedisClient } from '../config/redis';
import env from '../config/env';
import logger from '../config/logger';
import { AppError } from '../utils/AppError';

/** Version of the verification proof DTO returned to API consumers. */
export const ESCROW_VERIFICATION_DTO_VERSION = '1.0';

/** Prefix for the Redis proof cache key; bump with the DTO version. */
export const ESCROW_VERIFICATION_CACHE_PREFIX = 'escrow:verification:v1';

export type EscrowVerificationStatus = 'verified' | 'unverified';

/** Per-transaction proof derived from a correlated EventLog entry. */
export interface EscrowTransactionProofDTO {
  transactionHash: string;
  /** Escrow transaction kind (fund/release/refund) when known. */
  type: string;
  /** EventLog event family (e.g. `escrow`). */
  eventType: string;
  ledgerSequence: number | null;
  confirmedAt: string | null;
  eventLogId: string;
}

/** Versioned on-chain proof payload for an escrow. */
export interface EscrowVerificationProofDTO {
  schemaVersion: string;
  dtoVersion: string;
  escrowId: string;
  deliveryId: string;
  contractId: string | null;
  status: EscrowStatus;
  verified: boolean;
  verificationStatus: EscrowVerificationStatus;
  ledgerSequence: number | null;
  transactionHash: string | null;
  transactionHashes: string[];
  confirmedAt: string | null;
  confirmationCount: number;
  transactions: EscrowTransactionProofDTO[];
  cached: boolean;
}

interface VerificationCacheClient {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: 'EX', ttlSeconds: number): Promise<unknown>;
}

export interface EscrowVerificationServiceOptions {
  ttlSeconds?: number;
  /** Optional cache override for tests; null disables caching. */
  cache?: VerificationCacheClient | null;
}

function isoDate(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function collectTransactionHashes(escrow: IEscrow): string[] {
  const hashes = new Set<string>();
  for (const tx of escrow.transactions ?? []) {
    if (tx?.hash) hashes.add(tx.hash.trim());
  }
  for (const hash of [
    escrow.lockTransactionHash,
    escrow.releaseTransactionHash,
    escrow.refundTransactionHash,
  ]) {
    if (hash) hashes.add(hash.trim());
  }
  hashes.delete('');
  return Array.from(hashes);
}

export class EscrowVerificationService {
  private readonly ttlSeconds: number;
  private readonly cacheOverride: VerificationCacheClient | null | undefined;

  constructor(options: EscrowVerificationServiceOptions = {}) {
    this.ttlSeconds = options.ttlSeconds ?? env.ESCROW_VERIFICATION_CACHE_TTL_SECONDS;
    this.cacheOverride = options.cache;
  }

  /**
   * Return the versioned on-chain proof for an escrow addressed by its
   * MongoDB ObjectId or Soroban contract id.
   *
   * States with no correlated EventLog entry are returned as
   * `verified: false` / `verificationStatus: 'unverified'`. Only verified
   * payloads are eligible for the Redis proof cache.
   */
  async getVerificationProof(escrowIdentifier: string): Promise<EscrowVerificationProofDTO> {
    const identifier = typeof escrowIdentifier === 'string' ? escrowIdentifier.trim() : '';
    if (!identifier) {
      throw new AppError('Escrow ID is required.', httpStatus.BAD_REQUEST);
    }
    if (!Types.ObjectId.isValid(identifier) && !identifier.startsWith('C')) {
      throw new AppError('Invalid escrow ID format.', httpStatus.BAD_REQUEST);
    }

    const cache = this.resolveCache();
    const cacheKey = `${ESCROW_VERIFICATION_CACHE_PREFIX}:${identifier}`;
    const cached = await this.readCache(cache, cacheKey);
    if (cached) return { ...cached, cached: true };

    const escrow = Types.ObjectId.isValid(identifier)
      ? await Escrow.findById(identifier)
      : await Escrow.findOne({ contractId: identifier });

    if (!escrow) {
      throw new AppError('Escrow not found.', httpStatus.NOT_FOUND);
    }

    const proof = await this.buildProof(escrow);

    if (proof.verified) {
      await this.writeCache(cache, cacheKey, proof);
    }

    return proof;
  }

  /** Derive ledger/transaction proof from EventCorrelation + EventLog rows. */
  private async buildProof(escrow: HydratedDocument<IEscrow>): Promise<EscrowVerificationProofDTO> {
    const escrowId = String(escrow._id);
    const deliveryId = String(escrow.delivery);
    const contractId = escrow.contractId ?? null;
    const hashes = collectTransactionHashes(escrow);

    const entityIds = Array.from(
      new Set([escrowId, deliveryId, contractId].filter((value): value is string => !!value)),
    );

    const correlations = await EventCorrelation.find({
      entityType: 'escrow',
      entityId: { $in: entityIds },
    }).lean();

    const correlatedHashes = correlations
      .map((correlation) => correlation.transactionHash)
      .filter((hash): hash is string => typeof hash === 'string' && hash.length > 0);
    const correlatedLogIds = correlations
      .map((correlation) => correlation.eventLogId)
      .filter((id): id is Types.ObjectId => Boolean(id));

    const allHashes = Array.from(new Set([...hashes, ...correlatedHashes]));

    const orQueries: Record<string, unknown>[] = [];
    if (allHashes.length > 0) {
      orQueries.push({ transactionHash: { $in: allHashes } });
    }
    if (correlatedLogIds.length > 0) {
      orQueries.push({ _id: { $in: correlatedLogIds } });
    }
    if (contractId) {
      orQueries.push({ contractId });
    }
    orQueries.push(
      { 'eventData.escrowId': { $in: [escrowId, contractId].filter(Boolean) } },
      { 'eventData.escrow_id': { $in: [escrowId, contractId].filter(Boolean) } },
      { 'eventData.deliveryId': deliveryId },
      { 'eventData.delivery_id': deliveryId },
    );

    const rawEvents = await EventLog.find({ $or: orQueries })
      .sort({ ledgerSequence: 1, createdAt: 1 })
      .lean();

    // Only count events that actually reference this escrow/delivery or one of
    // its recorded transaction hashes, so a shared contractId can never leak
    // another escrow's proof onto this one.
    const escrowHashSet = new Set(allHashes);
    const events = rawEvents.filter((event) => {
      if (escrowHashSet.has(event.transactionHash)) return true;
      const data = (event.eventData ?? {}) as Record<string, unknown>;
      const candidates = [data.escrowId, data.escrow_id, data.deliveryId, data.delivery_id]
        .filter((value): value is string => typeof value === 'string')
        .map((value) => value.trim());
      return (
        candidates.includes(escrowId) ||
        candidates.includes(deliveryId) ||
        (contractId !== null && candidates.includes(contractId))
      );
    });

    const escrowTxByHash = new Map(
      (escrow.transactions ?? []).map((tx) => [tx.hash.trim(), tx] as const),
    );

    const transactions: EscrowTransactionProofDTO[] = events.map((event) => {
      const tx = escrowTxByHash.get(event.transactionHash);
      return {
        transactionHash: event.transactionHash,
        type: tx?.type ?? event.eventType,
        eventType: event.eventType,
        ledgerSequence: event.ledgerSequence ?? tx?.ledger ?? null,
        confirmedAt: isoDate(event.processedAt ?? event.createdAt ?? tx?.recordedAt),
        eventLogId: String(event._id),
      };
    });

    const verified = transactions.length > 0;
    const ledgers = transactions
      .map((tx) => tx.ledgerSequence)
      .filter((ledger): ledger is number => typeof ledger === 'number' && Number.isFinite(ledger));
    const timestamps = transactions
      .map((tx) => tx.confirmedAt)
      .filter((value): value is string => typeof value === 'string');

    const latestTransaction = verified ? transactions[transactions.length - 1] : null;
    const transactionHashes = Array.from(new Set(transactions.map((tx) => tx.transactionHash)));

    return {
      schemaVersion: ESCROW_VERIFICATION_DTO_VERSION,
      dtoVersion: ESCROW_VERIFICATION_DTO_VERSION,
      escrowId,
      deliveryId,
      contractId,
      status: escrow.status,
      verified,
      verificationStatus: verified ? 'verified' : 'unverified',
      ledgerSequence: ledgers.length > 0 ? Math.max(...ledgers) : null,
      transactionHash: latestTransaction?.transactionHash ?? null,
      transactionHashes,
      confirmedAt: timestamps.length > 0 ? timestamps[timestamps.length - 1] : null,
      confirmationCount: transactions.length,
      transactions,
      cached: false,
    };
  }

  private resolveCache(): VerificationCacheClient | null {
    if (this.cacheOverride !== undefined) return this.cacheOverride;
    try {
      if (typeof getRedisClient !== 'function') return null;
      const client = getRedisClient();
      return (client ?? null) as unknown as VerificationCacheClient | null;
    } catch {
      return null;
    }
  }

  private async readCache(
    cache: VerificationCacheClient | null,
    key: string,
  ): Promise<EscrowVerificationProofDTO | null> {
    if (!cache) return null;
    try {
      const raw = await cache.get(key);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as EscrowVerificationProofDTO;
      if (
        !parsed ||
        parsed.schemaVersion !== ESCROW_VERIFICATION_DTO_VERSION ||
        parsed.verified !== true
      ) {
        return null;
      }
      return parsed;
    } catch (error) {
      logger.warn(
        `[EscrowVerificationService] Cache read failed — key=${key}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return null;
    }
  }

  private async writeCache(
    cache: VerificationCacheClient | null,
    key: string,
    proof: EscrowVerificationProofDTO,
  ): Promise<void> {
    if (!cache) return;
    try {
      await cache.set(key, JSON.stringify({ ...proof, cached: false }), 'EX', this.ttlSeconds);
    } catch (error) {
      logger.warn(
        `[EscrowVerificationService] Cache write failed — key=${key}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private resolveActiveAbiVersion(escrow: IEscrow): string {
    const snapshot = contractAbiService.getSnapshot();
    const status = snapshot.contracts.find(
      (contract) => contract.contractId === escrow.contractId || contract.name === 'escrow',
    );
    return status?.currentVersion ?? status?.expectedVersion ?? env.CONTRACT_ABI_EXPECTED_VERSION;
  }
}

export const eventProofVerificationService = new EscrowVerificationService();
export const escrowVerificationService = eventProofVerificationService;
export default eventProofVerificationService;
