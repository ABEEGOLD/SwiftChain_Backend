import {
  EscrowProofCache,
  buildEscrowProofCacheKey,
  MAX_STALE_TOLERANCE_MS,
} from '../../../src/services/escrowProofCache';

interface SampleProof {
  escrowId: string;
  ledgerSequence: number;
  transactionHash: string;
  transactions: Array<{ hash: string; ledger: number }>;
}

const sampleProof = (overrides: Partial<SampleProof> = {}): SampleProof => ({
  escrowId: 'escrow-1',
  ledgerSequence: 100,
  transactionHash: 'tx-fund-1',
  transactions: [{ hash: 'tx-fund-1', ledger: 100 }],
  ...overrides,
});

const flushTasks = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 0));
};

describe('EscrowProofCache auto-refresh policy', () => {
  it('uses the canonical escrow proof cache key and exposes configured timing', () => {
    const cache = new EscrowProofCache({
      ttlMs: 1_500,
      maxStaleToleranceMs: 2_500,
      redis: null,
    });

    expect(buildEscrowProofCacheKey('abc')).toBe('escrow:abc:proof');
    expect(cache.keyFor('abc')).toBe('escrow:abc:proof');
    expect(cache.getTtlSeconds()).toBe(1.5);
    expect(cache.getMaxStaleToleranceMs()).toBe(2_500);
    expect(MAX_STALE_TOLERANCE_MS).toBeGreaterThan(0);
  });

  it('serves a fresh cached proof without re-running the loader', async () => {
    let now = 0;
    const cache = new EscrowProofCache({
      ttlMs: 1_000,
      maxStaleToleranceMs: 5_000,
      now: () => now,
      redis: null,
    });
    const load = jest.fn(async () => sampleProof());

    const first = await cache.getOrLoad('escrow-1', load);
    now = 500;
    const second = await cache.getOrLoad('escrow-1', load);

    expect(first.stale).toBe(false);
    expect(second.stale).toBe(false);
    expect(second.value).toEqual(sampleProof());
    expect(load).toHaveBeenCalledTimes(1);
    await expect(cache.get<SampleProof>('escrow-1')).resolves.toEqual(sampleProof());
  });

  it('serves the previous value flagged stale within MAX_STALE_TOLERANCE and refreshes in background', async () => {
    let now = 0;
    const cache = new EscrowProofCache({
      ttlMs: 1_000,
      maxStaleToleranceMs: 5_000,
      now: () => now,
      redis: null,
    });

    await cache.getOrLoad('escrow-1', async () => sampleProof());
    now = 1_500;

    let resolveRefresh: ((value: SampleProof) => void) | undefined;
    const refreshPromise = new Promise<SampleProof>((resolve) => {
      resolveRefresh = resolve;
    });
    const load = jest.fn(async () => refreshPromise);

    const firstStaleRead = await cache.getOrLoad('escrow-1', load);
    const secondStaleRead = await cache.getOrLoad('escrow-1', load);

    expect(firstStaleRead.stale).toBe(true);
    expect(firstStaleRead.value.ledgerSequence).toBe(100);
    expect(secondStaleRead.stale).toBe(true);
    expect(load).toHaveBeenCalledTimes(1);

    resolveRefresh?.(sampleProof({ ledgerSequence: 101, transactionHash: 'tx-release-1' }));
    await flushTasks();

    const freshRead = await cache.getOrLoad('escrow-1', load);
    expect(freshRead.stale).toBe(false);
    expect(freshRead.value.transactionHash).toBe('tx-release-1');
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('blocks until verification completes once the stale tolerance has elapsed', async () => {
    let now = 0;
    const cache = new EscrowProofCache({
      ttlMs: 1_000,
      maxStaleToleranceMs: 2_000,
      now: () => now,
      redis: null,
    });

    await cache.getOrLoad('escrow-1', async () => sampleProof());
    now = 4_000;

    const load = jest.fn(async () =>
      sampleProof({ ledgerSequence: 105, transactionHash: 'tx-refund-1' }),
    );
    const result = await cache.getOrLoad('escrow-1', load);

    expect(result.stale).toBe(false);
    expect(result.value.transactionHash).toBe('tx-refund-1');
    expect(load).toHaveBeenCalledTimes(1);
    await expect(cache.getStale<SampleProof>('escrow-1')).resolves.toEqual(result.value);
  });

  it('deduplicates concurrent refreshes per key after expiry', async () => {
    let now = 0;
    const cache = new EscrowProofCache({
      ttlMs: 1_000,
      maxStaleToleranceMs: 0,
      now: () => now,
      redis: null,
    });

    await cache.getOrLoad('escrow-1', async () => sampleProof());
    now = 2_000;

    let resolveLoad: ((value: SampleProof) => void) | undefined;
    const load = jest.fn(
      async () =>
        new Promise<SampleProof>((resolve) => {
          resolveLoad = resolve;
        }),
    );

    const pendingA = cache.getOrLoad('escrow-1', load);
    const pendingB = cache.getOrLoad('escrow-1', load);
    await flushTasks();
    expect(load).toHaveBeenCalledTimes(1);

    resolveLoad?.(sampleProof({ ledgerSequence: 102, transactionHash: 'tx-new' }));
    const [resultA, resultB] = await Promise.all([pendingA, pendingB]);

    expect(resultA.value.transactionHash).toBe('tx-new');
    expect(resultB.value.transactionHash).toBe('tx-new');
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('invalidates early when a newer ledger confirmation or transaction hash lands', async () => {
    const cache = new EscrowProofCache({
      ttlMs: 60_000,
      maxStaleToleranceMs: 60_000,
      now: () => 1_000,
      redis: null,
    });

    await cache.set('escrow-1', sampleProof());

    await expect(
      cache.invalidateIfNewer('escrow-1', {
        ledgerSequence: 100,
        transactionHash: 'tx-fund-1',
      }),
    ).resolves.toBe(false);

    await expect(
      cache.invalidateOnNewerConfirmation('escrow-1', {
        ledgerSequence: 100,
        transactionHash: 'tx-refund-same-ledger',
      }),
    ).resolves.toBe(true);
    await expect(cache.get<SampleProof>('escrow-1')).resolves.toBeNull();

    await cache.set('escrow-1', sampleProof());
    await expect(cache.onLedgerConfirmation('escrow-1', 101, 'tx-release-1')).resolves.toBe(true);
    await expect(cache.get<SampleProof>('escrow-1')).resolves.toBeNull();
  });

  it('supports getOrCompute, getOrRefresh, explicit invalidation, and clearing state', async () => {
    let now = 0;
    const cache = new EscrowProofCache({
      ttlMs: 100,
      maxStaleToleranceMs: 100,
      now: () => now,
      redis: null,
    });
    const load = jest.fn(async () => sampleProof());

    await expect(cache.getOrCompute('escrow-1', load)).resolves.toEqual(sampleProof());
    now = 150;
    const refreshed = await cache.getOrRefresh('escrow-1', load);
    expect(refreshed.stale).toBe(true);
    await flushTasks();

    await cache.invalidate('escrow-1');
    await expect(cache.get<SampleProof>('escrow-1')).resolves.toBeNull();

    await cache.set('escrow-1', sampleProof());
    cache.clear();
    await expect(cache.get<SampleProof>('escrow-1')).resolves.toBeNull();
  });

  it('fails open to local memory when Redis errors occur', async () => {
    const failingRedis = {
      status: 'ready',
      get: jest.fn(async () => {
        throw new Error('redis down');
      }),
      set: jest.fn(async () => {
        throw new Error('redis down');
      }),
      del: jest.fn(async () => {
        throw new Error('redis down');
      }),
    };
    const cache = new EscrowProofCache({ ttlMs: 5_000, redis: failingRedis });
    const load = jest.fn(async () => sampleProof());

    await expect(cache.getOrCompute('escrow-1', load)).resolves.toEqual(sampleProof());
    await expect(cache.getOrCompute('escrow-1', load)).resolves.toEqual(sampleProof());
    expect(load).toHaveBeenCalledTimes(1);
  });
});
