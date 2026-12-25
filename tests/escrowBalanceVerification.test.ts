/**
 * Escrow asset/balance verification tests (#349).
 *
 * Escrow records come from a real MongoDB (mongodb-memory-server) through the
 * real repository, model and service — no inline mock objects stand in for the
 * data source, and the persisted outcome is read back from the database.
 *
 * Only the Soroban RPC transport is substituted, via the project's own
 * `ISorobanRpcClient` interface (the same fake shape `contractStateService.test.ts`
 * uses). The contract balance is the one input that cannot come from the
 * database, and substituting the interface rather than the service keeps the
 * real `ContractStateService` decoding and validation in the path.
 *
 * Covers the issue's required outcomes — matching, mismatch and
 * RPC-unavailable — plus persistence, the metric and admin surfacing.
 */

import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { nativeToScVal, xdr } from '@stellar/stellar-sdk';

jest.mock('../src/config/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

import Escrow, { EscrowStatus } from '../src/models/Escrow';
import { ContractStateService } from '../src/services/contractStateService';
import { EscrowRepository } from '../src/repositories/EscrowRepository';
import { EscrowBalanceVerifier } from '../src/services/escrowBalanceVerifier';
import { escrowService } from '../src/services/escrow.service';
import prometheusMetricsService from '../src/services/prometheusMetricsService';
import type { ISorobanRpcClient } from '../src/services/providers/sorobanRpcClient';

const CONTRACT_ID = 'CBQHNAXSI55GX2GN6D67GK7BHVPSLJUGZQEU7WJ5LKR5PNUCGLIMAO4K';
/** A second valid contract id — `contractId` is uniquely indexed. */
const OTHER_CONTRACT_ID = 'CADQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQP5KR';
const STROOPS_PER_UNIT = 10_000_000n;

let mongoServer: MongoMemoryServer;

/** An RPC client whose single contract entry decodes to `value`. */
const fakeClient = (value: unknown): ISorobanRpcClient =>
  ({
    getLedgerEntries: jest.fn().mockResolvedValue({
      entries: [
        {
          val: {
            contractData: () => ({ val: () => nativeToScVal(value) }),
          } as unknown as xdr.LedgerEntryData,
        },
      ],
      latestLedger: 100,
    }),
  }) as unknown as ISorobanRpcClient;

/** An RPC client that fails the way an unreachable node does. */
const unreachableClient = (): ISorobanRpcClient =>
  ({
    getLedgerEntries: jest.fn().mockRejectedValue(new Error('ECONNREFUSED 127.0.0.1:8000')),
  }) as unknown as ISorobanRpcClient;

/** A verifier wired to a given RPC client, real everything else. */
const verifierWith = (client: ISorobanRpcClient): EscrowBalanceVerifier =>
  new EscrowBalanceVerifier(new ContractStateService(client, 0), new EscrowRepository());

async function seedEscrow(
  overrides: Record<string, unknown> = {},
): Promise<InstanceType<typeof Escrow>> {
  return Escrow.create({
    delivery: new Types.ObjectId(),
    status: EscrowStatus.LOCKED,
    lockStatus: EscrowStatus.LOCKED,
    amount: 125,
    assetCode: 'XLM',
    asset: 'XLM',
    contractId: CONTRACT_ID,
    lockedAt: new Date(),
    ...overrides,
  });
}

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  await Escrow.init();
}, 120_000);

afterEach(async () => {
  await Escrow.deleteMany({});
  jest.clearAllMocks();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

// ─── Matching ─────────────────────────────────────────────────────────────────

describe('balanceMatch: match', () => {
  it('reports a match when the contract holds exactly the locked amount', async () => {
    const escrow = await seedEscrow({ amount: 125 });
    const onChain = 125n * STROOPS_PER_UNIT;

    const result = await verifierWith(fakeClient({ status: 'locked', balance: onChain })).check(
      escrow,
      'XLM',
    );

    expect(result).toEqual({
      balanceMatch: 'match',
      onChainBalance: onChain.toString(),
      localBalance: onChain.toString(),
      balanceReason: null,
    });
  });

  it('compares exactly, so sub-unit drift is not a match', async () => {
    const escrow = await seedEscrow({ amount: 125 });
    // One stroop short of the locked amount — invisible if compared in units.
    const onChain = 125n * STROOPS_PER_UNIT - 1n;

    const result = await verifierWith(fakeClient({ status: 'locked', balance: onChain })).check(
      escrow,
      'XLM',
    );

    expect(result.balanceMatch).toBe('mismatch');
  });

  it('records a healthy check so it is distinguishable from never checked', async () => {
    const escrow = await seedEscrow({ amount: 10 });
    expect((await Escrow.findById(escrow._id).lean())?.balanceVerification).toBeUndefined();

    await verifierWith(fakeClient({ status: 'locked', balance: 10n * STROOPS_PER_UNIT })).check(
      escrow,
      'XLM',
    );

    const stored = (await Escrow.findById(escrow._id).lean())?.balanceVerification;
    expect(stored).toMatchObject({ state: 'match', localAmount: 10, assetCode: 'XLM' });
    expect(stored?.checkedAt).toBeInstanceOf(Date);
  });
});

// ─── Mismatch ─────────────────────────────────────────────────────────────────

describe('balanceMatch: mismatch', () => {
  it('reports a mismatch and explains the difference', async () => {
    const escrow = await seedEscrow({ amount: 125 });
    const onChain = 100n * STROOPS_PER_UNIT;

    const result = await verifierWith(fakeClient({ status: 'locked', balance: onChain })).check(
      escrow,
      'XLM',
    );

    expect(result.balanceMatch).toBe('mismatch');
    expect(result.onChainBalance).toBe(onChain.toString());
    expect(result.localBalance).toBe((125n * STROOPS_PER_UNIT).toString());
    expect(result.balanceReason).toContain('1000000000');
  });

  it('counts the mismatch in the metric, by asset', async () => {
    const escrow = await seedEscrow({ amount: 125, assetCode: 'USDC', asset: 'USDC' });
    const before = prometheusMetricsService.getEscrowBalanceMismatches().USDC ?? 0;

    await verifierWith(fakeClient({ status: 'locked', balance: 1n })).check(escrow, 'USDC');

    expect(prometheusMetricsService.getEscrowBalanceMismatches().USDC).toBe(before + 1);
  });

  it('does not count an unreadable contract as a mismatch', async () => {
    const escrow = await seedEscrow({ amount: 5, assetCode: 'NGNC', asset: 'NGNC' });
    const before = prometheusMetricsService.getEscrowBalanceMismatches().NGNC ?? 0;

    const result = await verifierWith(unreachableClient()).check(escrow, 'NGNC');

    expect(result.balanceMatch).toBe('unavailable');
    expect(prometheusMetricsService.getEscrowBalanceMismatches().NGNC ?? 0).toBe(before);
  });

  it('surfaces a mismatched escrow in the admin review endpoint', async () => {
    const escrow = await seedEscrow({ amount: 125 });
    const healthy = await seedEscrow({ amount: 50, contractId: OTHER_CONTRACT_ID });

    await verifierWith(fakeClient({ status: 'locked', balance: 1n })).check(escrow, 'XLM');
    // A verified-healthy escrow must not appear alongside it.
    await verifierWith(fakeClient({ status: 'locked', balance: 50n * STROOPS_PER_UNIT })).check(
      healthy,
      'XLM',
    );

    const flagged = await escrowService.getFlaggedEscrows({ type: 'balance_mismatch' });

    expect(flagged.total).toBe(1);
    expect(String(flagged.escrows[0]._id)).toBe(String(escrow._id));
  });

  it('includes mismatches in the unfiltered admin review listing', async () => {
    const escrow = await seedEscrow({ amount: 125 });

    await verifierWith(fakeClient({ status: 'locked', balance: 1n })).check(escrow, 'XLM');

    const flagged = await escrowService.getFlaggedEscrows({});
    expect(flagged.escrows.map((e) => String(e._id))).toContain(String(escrow._id));
  });

  it('does not surface an escrow whose contract merely could not be read', async () => {
    const escrow = await seedEscrow({ amount: 125 });

    await verifierWith(unreachableClient()).check(escrow, 'XLM');

    const flagged = await escrowService.getFlaggedEscrows({ type: 'balance_mismatch' });
    expect(flagged.total).toBe(0);
  });
});

// ─── Unavailable ──────────────────────────────────────────────────────────────

describe('balanceMatch: unavailable', () => {
  it('reports unavailable when the RPC node is unreachable', async () => {
    const escrow = await seedEscrow({ amount: 125 });

    const result = await verifierWith(unreachableClient()).check(escrow, 'XLM');

    expect(result.balanceMatch).toBe('unavailable');
    expect(result.onChainBalance).toBeNull();
    expect(result.balanceReason).toContain('could not be read');
    // The local figure is still reported — it is database-sourced.
    expect(result.localBalance).toBe((125n * STROOPS_PER_UNIT).toString());
  });

  it('reports unavailable when the escrow has no contract id', async () => {
    const escrow = await seedEscrow({ amount: 125, contractId: undefined });

    const result = await verifierWith(fakeClient({ status: 'locked', balance: 1n })).check(
      escrow,
      'XLM',
    );

    expect(result.balanceMatch).toBe('unavailable');
    expect(result.balanceReason).toContain('no contract id');
  });

  it('reports unavailable when the contract state is malformed', async () => {
    const escrow = await seedEscrow({ amount: 125 });

    const result = await verifierWith(fakeClient({ status: 'locked', balance: -5n })).check(
      escrow,
      'XLM',
    );

    expect(result.balanceMatch).toBe('unavailable');
  });

  it('persists the unavailable outcome with its reason', async () => {
    const escrow = await seedEscrow({ amount: 125 });

    await verifierWith(unreachableClient()).check(escrow, 'XLM');

    const stored = (await Escrow.findById(escrow._id).lean())?.balanceVerification;
    expect(stored?.state).toBe('unavailable');
    expect(stored?.reason).toBeTruthy();
  });

  it('never throws, so verification degrades instead of failing the request', async () => {
    const escrow = await seedEscrow({ amount: 125 });
    const exploding = {
      getLedgerEntries: jest.fn().mockImplementation(() => {
        throw new Error('unexpected transport failure');
      }),
    } as unknown as ISorobanRpcClient;

    // Verification serves five endpoints: an RPC fault must not 500 them.
    await expect(verifierWith(exploding).check(escrow, 'XLM')).resolves.toMatchObject({
      balanceMatch: 'unavailable',
    });
  });
});

// ─── Protecting the read path ─────────────────────────────────────────────────

describe('a degraded RPC node cannot slow the read path', () => {
  it('bounds the contract read and reports the timeout as unavailable', async () => {
    const escrow = await seedEscrow({ amount: 125 });
    const hangs = {
      getLedgerEntries: jest.fn(() => new Promise(() => {})),
    } as unknown as ISorobanRpcClient;
    const verifier = new EscrowBalanceVerifier(
      new ContractStateService(hangs, 0),
      new EscrowRepository(),
      50,
    );

    const started = Date.now();
    const result = await verifier.check(escrow, 'XLM');

    expect(result.balanceMatch).toBe('unavailable');
    expect(result.balanceReason).toContain('exceeded 50ms');
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('consults a dead node once, then short-circuits until the window passes', async () => {
    const first = await seedEscrow({ amount: 125 });
    const second = await seedEscrow({ amount: 50, contractId: OTHER_CONTRACT_ID });
    const client = unreachableClient();
    let clock = 1_000;
    const verifier = new EscrowBalanceVerifier(
      new ContractStateService(client, 0),
      new EscrowRepository(),
      5_000,
      () => clock,
    );

    await verifier.check(first, 'XLM');
    await verifier.check(second, 'XLM');

    // Without the breaker, an outage would cost every verification the full
    // timeout across all five endpoints that share this DTO.
    expect(client.getLedgerEntries).toHaveBeenCalledTimes(1);

    clock += 5_001;
    await verifier.check(second, 'XLM');
    expect(client.getLedgerEntries).toHaveBeenCalledTimes(2);
  });

  it('does not open the breaker for an escrow whose entry is simply absent', async () => {
    const escrow = await seedEscrow({ amount: 125 });
    const second = await seedEscrow({ amount: 50, contractId: OTHER_CONTRACT_ID });
    const absent = {
      getLedgerEntries: jest.fn().mockResolvedValue({ entries: [], latestLedger: 100 }),
    } as unknown as ISorobanRpcClient;
    const verifier = new EscrowBalanceVerifier(
      new ContractStateService(absent, 0),
      new EscrowRepository(),
      5_000,
    );

    await verifier.check(escrow, 'XLM');
    await verifier.check(second, 'XLM');

    // A missing entry says nothing about the node's health.
    expect(absent.getLedgerEntries).toHaveBeenCalledTimes(2);
  });
});
