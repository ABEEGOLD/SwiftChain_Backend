/**
 * EscrowProofCache
 *
 * Short-lived Redis cache for verified escrow proof payloads.
 *
 * Dashboards polling verification endpoints for many escrows can otherwise
 * trigger repeated expensive Soroban RPC reads for the same escrow. Verified
 * proof payloads are short-lived, so they are cached per escrow under the key
 * `escrow:{id}:proof` with a configurable TTL
 * (`ESCROW_PROOF_CACHE_TTL_SECONDS`).
 *
 * Design rules:
 *  - Fail-open: any Redis error is logged and treated as a cache miss so the
 *    caller can fall back to live verification.
 *  - Never serve stale data after a newer on-chain confirmation: callers call
 *    `invalidateIfNewer` when a new confirmation is observed.
 */

import env from '../config/env';
import logger from '../config/logger';
import { getRedisClient, redisClient } from '../config/redis';

/** Default TTL in seconds when the environment value is not provided. */
export const DEFAULT_ESCROW_PROOF_CACHE_TTL_SECONDS = 30;

/** Minimal Redis surface this cache depends on (keeps doubles typed). */
interface CacheRedisClient {
  status?: string;
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: string, ttlSeconds: number): Promise<unknown>;
  del(key: string): Promise<number>;
}

/** A newly observed on-chain confirmation for an escrow. */
export interface EscrowProofConfirmation {
  /** Ledger sequence of the new confirmation. */
  ledgerSequence?: number | null;
  /** Transaction hash of the new confirmation. */
  transactionHash?: string | null;
  /** When the new confirmation was observed/recorded. */
  confirmedAt?: Date | string | null;
}

export interface EscrowProofCacheOptions {
  /** Override `ESCROW_PROOF_CACHE_TTL_SECONDS` (useful in tests). */
  ttlSeconds?: number;
}

/** Build the canonical Redis key for an escrow proof payload. */
export function buildEscrowProofCacheKey(escrowId: string): string {
  return `escrow:${escrowId}:proof`;
}

function readNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return undefined;
}

function readString(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim().length > 0) return value;
  return undefined;
}

function readTimestamp(value: unknown): number | undefined {
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? time : undefined;
  }
  if (typeof value === 'string' || typeof value === 'number') {
    const time = new Date(value).getTime();
    return Number.isFinite(time) ? time : undefined;
  }
  return undefined;
}

function collectRecordTransactions(
  payload: Record<string, unknown>,
): Array<Record<string, unknown>> {
  const raw = payload.transactions;
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (entry): entry is Record<string, unknown> => entry !== null && typeof entry === 'object',
  );
}

function cachedLedger(payload: Record<string, unknown>): number | undefined {
  const direct =
    readNumber(payload.ledgerSequence) ??
    readNumber(payload.ledger) ??
    readNumber(payload.lastSyncedLedger);
  if (direct !== undefined) return direct;

  let maxLedger: number | undefined;
  for (const tx of collectRecordTransactions(payload)) {
    const ledger = readNumber(tx.ledger);
    if (ledger !== undefined && (maxLedger === undefined || ledger > maxLedger)) {
      maxLedger = ledger;
    }
  }
  return maxLedger;
}

function cachedHashes(payload: Record<string, unknown>): Set<string> {
  const hashes = new Set<string>();

  const direct =
    readString(payload.transactionHash) ??
    readString(payload.hash) ??
    readString(payload.releaseTransactionHash) ??
    readString(payload.refundTransactionHash);
  if (direct) hashes.add(direct);

  const hashesField = payload.transactionHashes;
  if (Array.isArray(hashesField)) {
    for (const value of hashesField) {
      const hash = readString(value);
      if (hash) hashes.add(hash);
    }
  }

  for (const tx of collectRecordTransactions(payload)) {
    const hash = readString(tx.hash);
    if (hash) hashes.add(hash);
  }

  return hashes;
}

function cachedConfirmedAt(payload: Record<string, unknown>): number | undefined {
  return (
    readTimestamp(payload.confirmedAt) ??
    readTimestamp(payload.generatedAt) ??
    readTimestamp(payload.updatedAt) ??
    readTimestamp(payload.releasedAt) ??
    readTimestamp(payload.refundedAt) ??
    readTimestamp(payload.lockedAt)
  );
}

/**
 * Decide whether a newly observed confirmation makes the cached payload stale.
 */
function isNewerConfirmation(
  payload: Record<string, unknown>,
  confirmation: EscrowProofConfirmation,
): boolean {
  const newLedger = readNumber(confirmation.ledgerSequence);
  const newHash = readString(confirmation.transactionHash);
  const newConfirmedAt = readTimestamp(confirmation.confirmedAt);

  const currentLedger = cachedLedger(payload);
  const currentHashes = cachedHashes(payload);
  const currentConfirmedAt = cachedConfirmedAt(payload);

  if (newLedger !== undefined) {
    if (currentLedger === undefined || newLedger > currentLedger) return true;
    if (newLedger === currentLedger && newHash && !currentHashes.has(newHash)) return true;
  }

  if (newHash && !currentHashes.has(newHash)) return true;

  if (
    newConfirmedAt !== undefined &&
    currentConfirmedAt !== undefined &&
    newConfirmedAt > currentConfirmedAt
  ) {
    return true;
  }

  return false;
}

/**
 * Redis cache for verified escrow proofs.
 *
 * All methods are fail-open: Redis errors are logged and never thrown to the
 * caller.
 */
export class EscrowProofCache {
  private readonly ttlSeconds: number;

  constructor(options: EscrowProofCacheOptions = {}) {
    const configured =
      options.ttlSeconds ??
      env.ESCROW_PROOF_CACHE_TTL_SECONDS ??
      DEFAULT_ESCROW_PROOF_CACHE_TTL_SECONDS;
    this.ttlSeconds =
      Number.isFinite(configured) && configured > 0
        ? Math.floor(configured)
        : DEFAULT_ESCROW_PROOF_CACHE_TTL_SECONDS;
  }

  /** Configured cache TTL in seconds. */
  public getTtlSeconds(): number {
    return this.ttlSeconds;
  }

  /** Build the cache key for an escrow id. */
  public keyFor(escrowId: string): string {
    return buildEscrowProofCacheKey(escrowId);
  }

  private resolveClient(): CacheRedisClient | null {
    const candidate =
      typeof getRedisClient === 'function'
        ? getRedisClient()
        : (redisClient as unknown as CacheRedisClient | null);

    if (!candidate) return null;

    const status = (candidate as { status?: string }).status;
    if (typeof status === 'string' && status !== 'ready') {
      return null;
    }

    return candidate as unknown as CacheRedisClient;
  }

  /**
   * Read a cached proof payload.
   * Returns null on a miss, when Redis is unavailable, or on a read error.
   */
  public async get<T>(escrowId: string): Promise<T | null> {
    const key = buildEscrowProofCacheKey(escrowId);
    const client = this.resolveClient();
    if (!client) {
      logger.debug(`[EscrowProofCache] Redis unavailable — skipping read for key=${key}`);
      return null;
    }

    try {
      const raw = await client.get(key);
      if (!raw) {
        logger.debug(`[EscrowProofCache] Miss — key=${key}`);
        return null;
      }

      const parsed = JSON.parse(raw) as T;
      logger.debug(`[EscrowProofCache] Hit — key=${key}`);
      return parsed;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn(`[EscrowProofCache] Read failed — key=${key}: ${message}`);
      return null;
    }
  }

  /** Store a proof payload with the configured TTL. Errors are logged only. */
  public async set<T>(escrowId: string, payload: T): Promise<void> {
    const key = buildEscrowProofCacheKey(escrowId);
    const client = this.resolveClient();
    if (!client) {
      logger.debug(`[EscrowProofCache] Redis unavailable — skipping write for key=${key}`);
      return;
    }

    try {
      await client.set(key, JSON.stringify(payload), 'EX', this.ttlSeconds);
      logger.debug(`[EscrowProofCache] Stored — key=${key} ttl=${this.ttlSeconds}s`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn(`[EscrowProofCache] Write failed — key=${key}: ${message}`);
    }
  }

  /** Remove a cached proof payload. Errors are logged only. */
  public async invalidate(escrowId: string): Promise<void> {
    const key = buildEscrowProofCacheKey(escrowId);
    const client = this.resolveClient();
    if (!client) {
      logger.debug(`[EscrowProofCache] Redis unavailable — skipping invalidate for key=${key}`);
      return;
    }

    try {
      await client.del(key);
      logger.debug(`[EscrowProofCache] Invalidated — key=${key}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn(`[EscrowProofCache] Invalidate failed — key=${key}: ${message}`);
    }
  }

  /**
   * Invalidate a cached payload only when the observed confirmation is newer
   * than what the cached payload reflects.
   *
   * @returns true when the cache entry was invalidated.
   */
  public async invalidateIfNewer(
    escrowId: string,
    confirmation: EscrowProofConfirmation,
  ): Promise<boolean> {
    const cached = await this.get<Record<string, unknown>>(escrowId);
    if (!cached || typeof cached !== 'object') return false;

    if (!isNewerConfirmation(cached, confirmation)) {
      return false;
    }

    await this.invalidate(escrowId);
    logger.info(
      `[EscrowProofCache] Cache entry invalidated after newer confirmation — key=${buildEscrowProofCacheKey(
        escrowId,
      )}`,
    );
    return true;
  }

  /**
   * Alias for {@link invalidateIfNewer} used by indexer/confirmation paths.
   */
  public async invalidateOnNewerConfirmation(
    escrowId: string,
    confirmation: EscrowProofConfirmation,
  ): Promise<boolean> {
    return this.invalidateIfNewer(escrowId, confirmation);
  }

  /**
   * Return the cached payload, or compute it with `load` and cache the result.
   * Cache read/write errors never stop the live computation.
   */
  public async getOrCompute<T>(escrowId: string, load: () => Promise<T>): Promise<T> {
    const cached = await this.get<T>(escrowId);
    if (cached !== null) {
      return cached;
    }

    const fresh = await load();
    await this.set(escrowId, fresh);
    return fresh;
  }
}

export const escrowProofCache = new EscrowProofCache();

export default escrowProofCache;
