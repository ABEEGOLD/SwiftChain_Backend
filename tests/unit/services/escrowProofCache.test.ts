/**
 * Unit tests for EscrowProofCache.
 *
 * Covers the required cache paths:
 *  - key format (`escrow:{id}:proof`)
 *  - cache hit / miss
 *  - TTL expiry using a deterministic clock
 *  - explicit invalidation and invalidation on a newer confirmation
 *  - fail-open behaviour when Redis errors
 */

import { InMemoryRedis } from '../helpers/InMemoryRedis';

const mockRedisHolder: { client: InMemoryRedis | null } = { client: null };

jest.mock('../../../src/config/redis', () => ({
  __esModule: true,
  getRedisClient: (): InMemoryRedis | null => mockRedisHolder.client,
  get redisClient(): InMemoryRedis | null {
    return mockRedisHolder.client;
  },
}));

jest.mock('../../../src/config/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

import {
  EscrowProofCache,
  buildEscrowProofCacheKey,
  DEFAULT_ESCROW_PROOF_CACHE_TTL_SECONDS,
} from '../../../src/services/escrowProofCache';
import logger from '../../../src/config/logger';

const ESCROW_ID = '64b7f3a1c2d4e5f6a7b8c9d0';

interface SampleProof {
  escrowId: string;
  status: string;
  ledgerSequence: number;
  transactionHash: string;
  transactions: Array<{ hash: string; ledger: number }>;
}

const sampleProof = (overrides: Partial<SampleProof> = {}): SampleProof => ({
  escrowId: ESCROW_ID,
  status: 'locked',
  ledgerSequence: 100,
  transactionHash: 'tx-fund-1',
  transactions: [{ hash: 'tx-fund-1', ledger: 100 }],
  ...overrides,
});

describe('EscrowProofCache', () => {
  let now: number;
  let redis: InMemoryRedis;
  let cache: EscrowProofCache;
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    now = 1_700_000_000_000;
    redis = new InMemoryRedis(() => now);
    mockRedisHolder.client = redis;
    cache = new EscrowProofCache({ ttlSeconds: 30 });
    warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warnSpy.mockRestore();
    mockRedisHolder.client = null;
  });

  it('builds the canonical key escrow:{id}:proof', () => {
    expect(buildEscrowProofCacheKey(ESCROW_ID)).toBe(`escrow:${ESCROW_ID}:proof`);
    expect(cache.keyFor(ESCROW_ID)).toBe(`escrow:${ESCROW_ID}:proof`);
  });

  it('uses the configured TTL and falls back to the default', () => {
    expect(cache.getTtlSeconds()).toBe(30);
    expect(DEFAULT_ESCROW_PROOF_CACHE_TTL_SECONDS).toBe(30);
  });

  it('returns null on a cache miss', async () => {
    await expect(cache.get<SampleProof>(ESCROW_ID)).resolves.toBeNull();
  });

  it('returns the cached payload on a cache hit', async () => {
    const payload = sampleProof();
    await cache.set(ESCROW_ID, payload);

    await expect(cache.get<SampleProof>(ESCROW_ID)).resolves.toEqual(payload);
    const remainingTtl = await redis.ttl(buildEscrowProofCacheKey(ESCROW_ID));
    expect(remainingTtl).toBe(30);
  });

  it('expires entries after the TTL elapses', async () => {
    const payload = sampleProof();
    await cache.set(ESCROW_ID, payload);
    await expect(cache.get<SampleProof>(ESCROW_ID)).resolves.toEqual(payload);

    now += 30_000;

    await expect(cache.get<SampleProof>(ESCROW_ID)).resolves.toBeNull();
  });

  it('computes and caches on a miss through getOrCompute, then serves from cache', async () => {
    const load = jest.fn(async () => sampleProof());

    const first = await cache.getOrCompute(ESCROW_ID, load);
    const second = await cache.getOrCompute(ESCROW_ID, load);

    expect(first).toEqual(sampleProof());
    expect(second).toEqual(sampleProof());
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('removes the entry on explicit invalidation', async () => {
    await cache.set(ESCROW_ID, sampleProof());
    await cache.invalidate(ESCROW_ID);

    await expect(cache.get<SampleProof>(ESCROW_ID)).resolves.toBeNull();
  });

  it('does not invalidate when the confirmation is not newer', async () => {
    await cache.set(ESCROW_ID, sampleProof());

    const invalidatedSame = await cache.invalidateIfNewer(ESCROW_ID, {
      ledgerSequence: 100,
      transactionHash: 'tx-fund-1',
    });
    const invalidatedOlder = await cache.invalidateIfNewer(ESCROW_ID, {
      ledgerSequence: 99,
      transactionHash: 'tx-fund-1',
    });

    expect(invalidatedSame).toBe(false);
    expect(invalidatedOlder).toBe(false);
    await expect(cache.get<SampleProof>(ESCROW_ID)).resolves.not.toBeNull();
  });

  it('invalidates when a newer ledger confirmation is observed', async () => {
    await cache.set(ESCROW_ID, sampleProof());

    const invalidated = await cache.invalidateIfNewer(ESCROW_ID, {
      ledgerSequence: 101,
      transactionHash: 'tx-release-1',
    });

    expect(invalidated).toBe(true);
    await expect(cache.get<SampleProof>(ESCROW_ID)).resolves.toBeNull();
  });

  it('invalidates when a new transaction hash is observed on the same ledger', async () => {
    await cache.set(ESCROW_ID, sampleProof());

    const invalidated = await cache.invalidateOnNewerConfirmation(ESCROW_ID, {
      ledgerSequence: 100,
      transactionHash: 'tx-refund-1',
    });

    expect(invalidated).toBe(true);
    await expect(cache.get<SampleProof>(ESCROW_ID)).resolves.toBeNull();
  });

  it('fails open on Redis read/write/delete errors and logs a warning', async () => {
    redis.simulateOutage();

    await expect(cache.get<SampleProof>(ESCROW_ID)).resolves.toBeNull();
    await expect(cache.set(ESCROW_ID, sampleProof())).resolves.toBeUndefined();
    await expect(cache.invalidate(ESCROW_ID)).resolves.toBeUndefined();

    const load = jest.fn(async () => sampleProof());
    await expect(cache.getOrCompute(ESCROW_ID, load)).resolves.toEqual(sampleProof());
    expect(load).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalled();
  });

  it('fails open when no Redis client is available', async () => {
    mockRedisHolder.client = null;
    const payload = sampleProof();
    const load = jest.fn(async () => payload);

    await expect(cache.get<SampleProof>(ESCROW_ID)).resolves.toBeNull();
    await expect(cache.set(ESCROW_ID, payload)).resolves.toBeUndefined();
    await expect(cache.invalidate(ESCROW_ID)).resolves.toBeUndefined();
    await expect(cache.getOrCompute(ESCROW_ID, load)).resolves.toEqual(payload);
  });
});
