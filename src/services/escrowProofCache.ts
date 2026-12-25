/**
 * EscrowProofCache
 *
 * Short-lived cache for verified escrow proof payloads with an auto-refresh
 * policy for stale entries.
 *
 * Reads are served from the cache while the entry is fresh. Once the logical
 * TTL expires, the previous value is still served as `stale` while within the
 * configurable `MAX_STALE_TOLERANCE` window. That read starts one background
 * re-verification per key (concurrent refreshes are deduplicated), so the
 * next read serves fresh data.
 *
 * When the staleness tolerance has elapsed, reads block until live
 * verification completes. A newer on-chain confirmation invalidates the entry
 * before the TTL elapses so stale proofs are not served after a new ledger
 * event lands.
 *
 * Redis is used when a ready client is available. Cache failures fail open to
 * an in-process store and are logged without breaking verification requests.
 */

import env from '../config/env';
import logger from '../config/logger';
import { getRedisClient } from '../config/redis';

/** Default logical TTL in seconds when the environment value is not provided. */
export const DEFAULT_ESCROW_PROOF_CACHE_TTL_SECONDS = 30;

/** Default maximum staleness tolerance in seconds. */
export const DEFAULT_ESCROW_PROOF_MAX_STALE_TOLERANCE_SECONDS = 60;

/** Default staleness tolerance in milliseconds. */
export const MAX_STALE_TOLERANCE_MS = DEFAULT_ESCROW_PROOF_MAX_STALE_TOLERANCE_SECONDS * 1000;

/** Alias used in policy discussions and tests. */
export const MAX_STALE_TOLERANCE = MAX_STALE_TOLERANCE_MS;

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
  /** millisecond TTL override (takes precedence over `ttlSeconds`). */
  ttlMs?: number;
  /** Override `ESCROW_PROOF_MAX_STALE_TOLERANCE_SECONDS`. */
  maxStaleToleranceSeconds?: number;
  /** millisecond staleness tolerance override. */
  maxStaleToleranceMs?: number;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
  /** Optional Redis double. Pass `null` to force the local in-process store. */
  redis?: CacheRedisClient | null;
  /** Optional Redis resolver, evaluated on each operation. */
  redisResolver?: () => CacheRedisClient | null;
}

/** Result of a cache read that may have served a stale entry. */
export interface EscrowProofCacheResult<T> {
  value: T;
  /** True when `value` is an expired entry served inside the tolerance window. */
  stale: boolean;
  /** True when the value came from the cache. */
  fromCache: boolean;
  /** True when a background refresh is running for this key. */
  refreshing: boolean;
}

interface CachedEnvelope<T> {
  value: T;
  expiresAt: number;
  staleUntil: number;
  cachedAt: number;
}

/** Build the canonical cache key for an escrow proof payload. */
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

  const nestedProof = payload.proof;
  if (nestedProof && typeof nestedProof === 'object') {
    const nested = nestedProof as Record<string, unknown>;
    const ledger = readNumber(nested.ledger) ?? readNumber(nested.ledgerSequence);
    if (ledger !== undefined) return ledger;
  }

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

  const nestedProof = payload.proof;
  if (nestedProof && typeof nestedProof === 'object') {
    const nested = nestedProof as Record<string, unknown>;
    const hash = readString(nested.transactionHash);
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

/** Cache for verified escrow proofs with stale serving and background refresh. */
export class EscrowProofCache {
  private readonly ttlMs: number;
  private readonly maxStaleToleranceMs: number;
  private readonly now: () => number;
  private readonly memory = new Map<string, CachedEnvelope<unknown>>();
  private readonly inflight = new Map<string, Promise<unknown>>();
  private readonly versions = new Map<string, number>();

  constructor(options: EscrowProofCacheOptions = {}) {
    const ttlSeconds = options.ttlSeconds ?? env.ESCROW_PROOF_CACHE_TTL_SECONDS;
    const maxStaleSeconds =
      options.maxStaleToleranceSeconds ?? env.ESCROW_PROOF_MAX_STALE_TOLERANCE_SECONDS;
    const ttlMs = options.ttlMs ?? Math.max(0, ttlSeconds) * 1000;
    const toleranceMs = options.maxStaleToleranceMs ?? Math.max(0, maxStaleSeconds) * 1000;

    if (!Number.isFinite(ttlMs) || ttlMs < 0) {
      throw new Error('Escrow proof cache TTL must be a non-negative number.');
    }
    if (!Number.isFinite(toleranceMs) || toleranceMs < 0) {
      throw new Error('Escrow proof cache staleness tolerance must be a non-negative number.');
    }

    this.ttlMs = ttlMs;
    this.maxStaleToleranceMs = toleranceMs;
    this.now = options.now ?? Date.now;
    this.injectedRedis = options.redis;
    this.redisResolver = options.redisResolver;
  }

  private readonly injectedRedis?: CacheRedisClient | null;
  private readonly redisResolver?: () => CacheRedisClient | null;

  /** Configured logical TTL in seconds. */
  public getTtlSeconds(): number {
    return this.ttlMs / 1000;
  }

  /** Configured maximum staleness tolerance in milliseconds. */
  public getMaxStaleToleranceMs(): number {
    return this.maxStaleToleranceMs;
  }

  /** Build the cache key for an escrow id. */
  public keyFor(escrowId: string): string {
    return buildEscrowProofCacheKey(escrowId);
  }

  private resolveClient(): CacheRedisClient | null {
    if (this.injectedRedis !== undefined) {
      return this.injectedRedis;
    }
    if (this.redisResolver) {
      return this.redisResolver();
    }
    const candidate = getRedisClient() as unknown as CacheRedisClient | null;
    if (!candidate) return null;
    if (typeof candidate.status === 'string' && candidate.status !== 'ready') {
      return null;
    }
    return candidate;
  }

  private readMemory<T>(key: string): CachedEnvelope<T> | null {
    const entry = this.memory.get(key) as CachedEnvelope<T> | undefined;
    if (!entry) return null;
    if (entry.staleUntil < this.now()) {
      this.memory.delete(key);
      return null;
    }
    return entry;
  }

  private async readEnvelope<T>(key: string): Promise<CachedEnvelope<T> | null> {
    const client = this.resolveClient();
    if (client) {
      try {
        const raw = await client.get(key);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as CachedEnvelope<T>;
        if (
          !parsed ||
          typeof parsed !== 'object' ||
          typeof parsed.expiresAt !== 'number' ||
          typeof parsed.staleUntil !== 'number'
        ) {
          return null;
        }
        if (parsed.staleUntil < this.now()) {
          await client.del(key).catch(() => undefined);
          return null;
        }
        return parsed;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn(`[EscrowProofCache] Redis read failed — key=${key}: ${message}`);
      }
    }
    return this.readMemory<T>(key);
  }

  private async writeEnvelope<T>(key: string, value: T): Promise<CachedEnvelope<T>> {
    const cachedAt = this.now();
    const envelope: CachedEnvelope<T> = {
      value,
      expiresAt: cachedAt + this.ttlMs,
      staleUntil: cachedAt + this.ttlMs + this.maxStaleToleranceMs,
      cachedAt,
    };

    this.memory.set(key, envelope as CachedEnvelope<unknown>);

    const client = this.resolveClient();
    if (client) {
      const physicalTtlSeconds = Math.max(
        1,
        Math.ceil((this.ttlMs + this.maxStaleToleranceMs) / 1000),
      );
      try {
        await client.set(key, JSON.stringify(envelope), 'EX', physicalTtlSeconds);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn(`[EscrowProofCache] Redis write failed — key=${key}: ${message}`);
      }
    }

    return envelope;
  }

  /**
   * Read a fresh cached proof payload.
   * Returns null when absent, expired, or when the cache is unavailable.
   */
  public async get<T>(escrowId: string): Promise<T | null> {
    const key = buildEscrowProofCacheKey(escrowId);
    const envelope = await this.readEnvelope<T>(key);
    if (!envelope) return null;
    if (envelope.expiresAt <= this.now()) return null;
    return envelope.value;
  }

  /**
   * Read a cached payload even if its logical TTL has expired but it is still
   * inside the staleness tolerance window.
   */
  public async getStale<T>(escrowId: string): Promise<T | null> {
    const key = buildEscrowProofCacheKey(escrowId);
    const envelope = await this.readEnvelope<T>(key);
    return envelope?.value ?? null;
  }

  /** Store a proof payload with the configured TTL and stale window. */
  public async set<T>(escrowId: string, payload: T): Promise<void> {
    const key = buildEscrowProofCacheKey(escrowId);
    this.versions.set(key, (this.versions.get(key) ?? 0) + 1);
    await this.writeEnvelope(key, payload);
  }

  /** Remove a cached proof payload and cancel any pending write from a refresh. */
  public async invalidate(escrowId: string): Promise<void> {
    const key = buildEscrowProofCacheKey(escrowId);
    this.versions.set(key, (this.versions.get(key) ?? 0) + 1);
    this.memory.delete(key);

    const client = this.resolveClient();
    if (!client) return;
    try {
      await client.del(key);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn(`[EscrowProofCache] Invalidate failed — key=${key}: ${message}`);
    }
  }

  /** Clear all entries and pending refresh state (useful in tests). */
  public clear(): void {
    this.memory.clear();
    this.inflight.clear();
    this.versions.clear();
  }

  /**
   * Start one refresh per key. Concurrent callers share the in-flight promise.
   */
  private startRefresh<T>(key: string, load: () => Promise<T>): Promise<T> {
    const existing = this.inflight.get(key);
    if (existing) return existing as Promise<T>;

    const version = this.versions.get(key) ?? 0;
    const task = this.refreshKey(key, version, load);
    this.inflight.set(key, task);
    void task
      .finally(() => {
        if (this.inflight.get(key) === task) {
          this.inflight.delete(key);
        }
      })
      .catch(() => undefined);
    return task;
  }

  private async refreshKey<T>(key: string, version: number, load: () => Promise<T>): Promise<T> {
    try {
      const value = await load();
      if ((this.versions.get(key) ?? 0) === version) {
        await this.writeEnvelope(key, value);
      }
      return value;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn(`[EscrowProofCache] Refresh failed — key=${key}: ${message}`);
      throw error;
    }
  }

  /**
   * Resolve a proof with auto-refresh semantics.
   *
   * - Fresh cache hit: return immediately, `stale: false`.
   * - Expired within `MAX_STALE_TOLERANCE`: kick off one background refresh
   *   (deduplicated per key) and return the previous value with `stale: true`.
   * - Expired beyond tolerance: block until live verification completes.
   */
  public async getOrLoad<T>(
    escrowId: string,
    load: () => Promise<T>,
  ): Promise<EscrowProofCacheResult<T>> {
    const key = buildEscrowProofCacheKey(escrowId);
    const envelope = await this.readEnvelope<T>(key);
    const currentTime = this.now();

    if (!envelope) {
      const value = await this.startRefresh(key, load);
      return { value, stale: false, fromCache: false, refreshing: false };
    }

    if (currentTime < envelope.expiresAt) {
      return { value: envelope.value, stale: false, fromCache: true, refreshing: false };
    }

    if (currentTime < envelope.staleUntil) {
      const task = this.startRefresh(key, load);
      void task.catch(() => undefined);
      return {
        value: envelope.value,
        stale: true,
        fromCache: true,
        refreshing: true,
      };
    }

    const value = await this.startRefresh(key, load);
    return { value, stale: false, fromCache: false, refreshing: false };
  }

  /** Alias for {@link getOrLoad}. */
  public getOrRefresh<T>(
    escrowId: string,
    load: () => Promise<T>,
  ): Promise<EscrowProofCacheResult<T>> {
    return this.getOrLoad(escrowId, load);
  }

  /**
   * Return the cached payload, or compute it with `load` and cache the result.
   * Expired entries inside the stale window are refreshed in the background
   * while the previous value is returned.
   */
  public async getOrCompute<T>(escrowId: string, load: () => Promise<T>): Promise<T> {
    const result = await this.getOrLoad(escrowId, load);
    return result.value;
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
    const key = buildEscrowProofCacheKey(escrowId);
    const envelope = await this.readEnvelope<Record<string, unknown>>(key);
    if (!envelope || typeof envelope.value !== 'object' || envelope.value === null) {
      return false;
    }

    if (!isNewerConfirmation(envelope.value, confirmation)) {
      return false;
    }

    this.versions.set(key, (this.versions.get(key) ?? 0) + 1);
    this.memory.delete(key);
    const client = this.resolveClient();
    if (client) {
      try {
        await client.del(key);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn(`[EscrowProofCache] Invalidate failed — key=${key}: ${message}`);
      }
    }

    logger.info(`[EscrowProofCache] Invalidated after newer confirmation — key=${key}`);
    return true;
  }

  /** Alias used by indexer/confirmation paths. */
  public async invalidateOnNewerConfirmation(
    escrowId: string,
    confirmation: EscrowProofConfirmation,
  ): Promise<boolean> {
    return this.invalidateIfNewer(escrowId, confirmation);
  }

  /** Invalidate when a newer ledger confirmation is observed for an escrow. */
  public async onLedgerConfirmation(
    escrowId: string,
    ledgerSequence: number,
    transactionHash?: string | null,
  ): Promise<boolean> {
    return this.invalidateIfNewer(escrowId, { ledgerSequence, transactionHash });
  }
}

export const escrowProofCache = new EscrowProofCache();

export default escrowProofCache;
