/**
 * E2E Tests — Contract Revert / Rollback Integrity (#345)
 *
 * Proves that local MongoDB state, event correlation, and delivery activity
 * timelines remain consistent with on-chain Soroban reality when a contract call
 * reverts mid-flight (due to invalid operation or insufficient funds), including:
 *   1. Forcing revert paths and verifying on-chain contract state & balances
 *      remain unchanged.
 *   2. Triggering optimistic local drift (Escrow/Delivery/Timeline/Correlation)
 *      and asserting the reconciliation job + /api/v1/admin/reconciliation APIs
 *      detect, flag, and repair all drift back to on-chain truth.
 *   3. Verifying EventPoller refuses partial/reverted events
 *      (`inSuccessfulContractCall === false`) so no phantom release occurs.
 *   4. Verifying EventCorrelation and the delivery activity timeline
 *      (/api/v1/deliveries/:id/events) accurately record the revert with zero
 *      phantom release entries.
 */

import { randomBytes } from 'crypto';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Keypair, StrKey, nativeToScVal, rpc as StellarRpc, xdr } from '@stellar/stellar-sdk';

import User from '../../src/models/User';
import Delivery, { DeliveryStatus } from '../../src/models/Delivery';
import DeliveryEvent, { DeliveryMilestone } from '../../src/models/DeliveryEvent';
import Escrow, { EscrowLockStatus, EscrowStatus } from '../../src/models/Escrow';
import EventLog from '../../src/models/EventLog';
import EventCorrelation from '../../src/models/EventCorrelation';
import { IndexerStatus } from '../../src/models/IndexerStatus';
import ReconciliationRecord from '../../src/models/ReconciliationRecord';
import AuditLog from '../../src/models/AuditLog';
import { UserRole, UserStatus } from '../../src/interfaces/IUser';
import { deliveryService } from '../../src/services/delivery.service';
import { eventCorrelationService } from '../../src/services/eventCorrelationService';
import { EventPoller } from '../../src/services/eventPoller';
import {
  handleEscrowFundedEvent,
  handleEscrowReleasedEvent,
} from '../../src/indexer/escrowHandlers';
import { contractStateService } from '../../src/services/contractStateService';
import { defaultSorobanRpcClient } from '../../src/services/providers/adapters';
import env from '../../src/config/env';
import { runReconciliationSweep } from '../../src/jobs/reconciliationJob';
import { toStroops } from '../../src/utils/stroops';
import type {
  ISorobanRpcClient,
  SorobanGetEventsRequest,
} from '../../src/services/providers/sorobanRpcClient';

jest.mock('../../src/config/database', () => ({
  connectDatabase: jest.fn(),
}));

jest.mock('../../src/config/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

jest.mock('../../src/config/redis', () => ({
  withLock: jest
    .fn()
    .mockImplementation(async (_resourceKey: string, fn: () => Promise<unknown>) => fn()),
  redisClient: {
    get: jest.fn(),
    set: jest.fn(),
  },
}));

jest.mock('../../src/services/proofOfDeliveryService', () => ({
  proofOfDeliveryService: {
    assertProofOfDeliveryExists: jest.fn().mockResolvedValue(undefined),
  },
}));

// ─── Soroban Standalone Contract & Revert Simulator ───────────────────────────

interface OnChainEscrowEntry {
  contractId: string;
  deliveryId: string;
  funder: string;
  recipient: string;
  status: 'pending' | 'locked' | 'released' | 'refunded';
  balanceStroops: bigint;
  expectedAmountStroops: bigint;
}

class RevertableSorobanHarness {
  public ledger = 20_000;
  private eventSeq = 0;
  private readonly balances = new Map<string, bigint>();
  private readonly contracts = new Map<string, OnChainEscrowEntry>();
  private readonly transactions = new Map<string, StellarRpc.Api.GetTransactionStatus>();
  private readonly emittedEvents: StellarRpc.Api.EventResponse[] = [];

  public balanceOf(account: string): bigint {
    return this.balances.get(account) ?? 0n;
  }

  public mint(account: string, amountStroops: bigint): void {
    this.balances.set(account, this.balanceOf(account) + amountStroops);
  }

  public registerEscrowContract(params: {
    contractId: string;
    deliveryId: string;
    funder: string;
    recipient: string;
    expectedAmountStroops: bigint;
  }): void {
    this.contracts.set(params.contractId, {
      ...params,
      status: 'pending',
      balanceStroops: 0n,
    });
  }

  public getContractSnapshot(contractId: string): OnChainEscrowEntry | undefined {
    const entry = this.contracts.get(contractId);
    return entry ? { ...entry } : undefined;
  }

  public fundEscrow(params: {
    contractId: string;
    caller: string;
    amountStroops: bigint;
  }):
    | { ok: true; txHash: string; event: StellarRpc.Api.EventResponse }
    | { ok: false; txHash: string; error: string } {
    const entry = this.contracts.get(params.contractId);
    this.ledger += 1;
    this.eventSeq += 1;
    const txHash = `tx-fund-${this.ledger}-${this.eventSeq}-${randomBytes(4).toString('hex')}`;

    if (!entry) {
      this.transactions.set(txHash, StellarRpc.Api.GetTransactionStatus.FAILED);
      return { ok: false, txHash, error: 'ContractError(InvalidOperation): unknown contract' };
    }

    if (entry.status !== 'pending') {
      this.transactions.set(txHash, StellarRpc.Api.GetTransactionStatus.FAILED);
      return {
        ok: false,
        txHash,
        error: `ContractError(InvalidState): cannot fund escrow in status ${entry.status}`,
      };
    }

    const callerBal = this.balanceOf(params.caller);
    if (callerBal < params.amountStroops) {
      // Revert mid-flight: balances and contract state remain untouched
      this.transactions.set(txHash, StellarRpc.Api.GetTransactionStatus.FAILED);
      return {
        ok: false,
        txHash,
        error: `ContractError(InsufficientFunds): have ${callerBal}, need ${params.amountStroops}`,
      };
    }

    this.balances.set(params.caller, callerBal - params.amountStroops);
    this.balances.set(params.contractId, this.balanceOf(params.contractId) + params.amountStroops);
    entry.status = 'locked';
    entry.balanceStroops = params.amountStroops;
    this.transactions.set(txHash, StellarRpc.Api.GetTransactionStatus.SUCCESS);

    const event = {
      id: `evt-${this.eventSeq}`,
      type: 'contract',
      ledger: this.ledger,
      ledgerClosedAt: new Date().toISOString(),
      contractId: params.contractId,
      txHash,
      topic: [
        xdr.ScVal.scvSymbol('escrow_funded'),
        nativeToScVal(entry.deliveryId, { type: 'string' }),
      ],
      value: nativeToScVal({
        amount: params.amountStroops,
        asset: 'XLM',
        funded_by: params.caller,
      }),
      inSuccessfulContractCall: true,
      pagingToken: `evt-${this.eventSeq}`,
    } as unknown as StellarRpc.Api.EventResponse;

    this.emittedEvents.push(event);
    return { ok: true, txHash, event };
  }

  /**
   * Attempt to release escrow on-chain. Forces a revert on unauthorized caller,
   * invalid state, or insufficient contract balance, optionally emitting a
   * partial event with `inSuccessfulContractCall: false`.
   */
  public releaseEscrow(params: {
    contractId: string;
    caller: string;
    requestedAmountStroops?: bigint;
    emitPartialRevertedEvent?: boolean;
    escrowRecordIdForEvent?: string;
  }):
    | { ok: true; txHash: string; event: StellarRpc.Api.EventResponse }
    | { ok: false; txHash: string; error: string; partialEvent?: StellarRpc.Api.EventResponse } {
    const entry = this.contracts.get(params.contractId);
    this.ledger += 1;
    this.eventSeq += 1;
    const txHash = `tx-rel-${this.ledger}-${this.eventSeq}-${randomBytes(4).toString('hex')}`;

    const revert = (
      reason: string,
    ): {
      ok: false;
      txHash: string;
      error: string;
      partialEvent?: StellarRpc.Api.EventResponse;
    } => {
      this.transactions.set(txHash, StellarRpc.Api.GetTransactionStatus.FAILED);
      let partialEvent: StellarRpc.Api.EventResponse | undefined;
      if (params.emitPartialRevertedEvent && entry) {
        partialEvent = {
          id: `evt-reverted-${this.eventSeq}`,
          type: 'contract',
          ledger: this.ledger,
          ledgerClosedAt: new Date().toISOString(),
          contractId: params.contractId,
          txHash,
          topic: [
            xdr.ScVal.scvSymbol('escrow_released'),
            nativeToScVal(params.escrowRecordIdForEvent ?? params.contractId, { type: 'string' }),
          ],
          value: nativeToScVal({
            amount: params.requestedAmountStroops ?? entry.balanceStroops,
            asset: 'XLM',
            recipient: entry.recipient,
            transaction_hash: txHash,
            ledger: this.ledger,
            timestamp: Math.floor(Date.now() / 1000),
          }),
          inSuccessfulContractCall: false,
          pagingToken: `evt-reverted-${this.eventSeq}`,
        } as unknown as StellarRpc.Api.EventResponse;
        this.emittedEvents.push(partialEvent);
      }
      return { ok: false as const, txHash, error: reason, partialEvent };
    };

    if (!entry) {
      return revert('ContractError(InvalidOperation): escrow contract not found');
    }
    if (entry.status !== 'locked') {
      return revert(`ContractError(InvalidOperation): escrow is ${entry.status}, expected locked`);
    }
    if (params.caller !== entry.funder && params.caller !== entry.recipient) {
      return revert('ContractError(Unauthorized): caller not authorized to release escrow');
    }
    const payout = params.requestedAmountStroops ?? entry.balanceStroops;
    const contractBal = this.balanceOf(params.contractId);
    if (contractBal < payout || entry.balanceStroops < payout) {
      return revert(
        `ContractError(InsufficientFunds): contract holds ${contractBal}, requested ${payout}`,
      );
    }

    // Successful release path
    this.balances.set(params.contractId, contractBal - payout);
    this.balances.set(entry.recipient, this.balanceOf(entry.recipient) + payout);
    entry.balanceStroops -= payout;
    entry.status = 'released';
    this.transactions.set(txHash, StellarRpc.Api.GetTransactionStatus.SUCCESS);

    const event = {
      id: `evt-${this.eventSeq}`,
      type: 'contract',
      ledger: this.ledger,
      ledgerClosedAt: new Date().toISOString(),
      contractId: params.contractId,
      txHash,
      topic: [
        xdr.ScVal.scvSymbol('escrow_released'),
        nativeToScVal(params.escrowRecordIdForEvent ?? params.contractId, { type: 'string' }),
      ],
      value: nativeToScVal({
        amount: payout,
        asset: 'XLM',
        recipient: entry.recipient,
        transaction_hash: txHash,
        ledger: this.ledger,
        timestamp: Math.floor(Date.now() / 1000),
      }),
      inSuccessfulContractCall: true,
      pagingToken: `evt-${this.eventSeq}`,
    } as unknown as StellarRpc.Api.EventResponse;

    this.emittedEvents.push(event);
    return { ok: true, txHash, event };
  }

  public asRpcClient(): ISorobanRpcClient {
    return {
      getLatestLedger: async () => ({
        sequence: this.ledger,
        id: `ledger-${this.ledger}`,
        protocolVersion: 21,
      }),
      getTransaction: async (hash: string) =>
        ({
          status: this.transactions.get(hash) ?? StellarRpc.Api.GetTransactionStatus.NOT_FOUND,
        }) as unknown as StellarRpc.Api.GetTransactionResponse,
      getEvents: async (req: SorobanGetEventsRequest) => {
        const filtered = this.emittedEvents.filter((ev) => {
          const eventContractId =
            typeof ev.contractId === 'string'
              ? ev.contractId
              : ev.contractId
                ? String(ev.contractId)
                : '';
          const matchesContract =
            !req.filters?.length ||
            req.filters.some(
              (f) => !f.contractIds?.length || f.contractIds.includes(eventContractId),
            );
          const afterStart = req.startLedger === undefined || ev.ledger >= req.startLedger;
          return matchesContract && afterStart;
        });
        const start = req.cursor !== undefined ? Number(req.cursor) : 0;
        const limit = req.limit ?? 100;
        const page = filtered.slice(start, start + limit);
        return {
          latestLedger: this.ledger,
          events: page,
          cursor: String(start + page.length),
        } as unknown as StellarRpc.Api.GetEventsResponse;
      },
      getLedgerEntries: async (...keys: xdr.LedgerKey[]) => {
        const key = keys[0];
        const contractId = StrKey.encodeContract(key.contractData().contract().contractId());
        const entry = this.contracts.get(contractId);
        if (!entry || entry.status === 'pending') {
          return {
            entries: [],
            latestLedger: this.ledger,
          } as unknown as StellarRpc.Api.GetLedgerEntriesResponse;
        }
        return {
          latestLedger: this.ledger,
          entries: [
            {
              val: {
                contractData: () => ({
                  val: () =>
                    nativeToScVal({
                      status: entry.status,
                      balance: entry.balanceStroops,
                      owner: entry.funder,
                    }),
                }),
              } as unknown as xdr.LedgerEntryData,
            },
          ],
        } as unknown as StellarRpc.Api.GetLedgerEntriesResponse;
      },
    } as unknown as ISorobanRpcClient;
  }
}

// ─── Test Suite ────────────────────────────────────────────────────────────────

let app: typeof import('../../src/app').default;
let mongoServer: MongoMemoryServer;

const newContractId = (): string => StrKey.encodeContract(randomBytes(32));

describe('E2E Contract Revert & Rollback Integrity (#345)', () => {
  let harness: RevertableSorobanHarness;
  let adminToken: string;
  let userToken: string;
  let driverId: string;
  let buyerId: string;

  beforeAll(async () => {
    process.env.JWT_SECRET = 'test_secret_at_least_32_characters_long_for_tests';
    process.env.ESCROW_VERIFICATION_SIGNING_SECRET =
      'test_escrow_verification_signing_secret_at_least_32_chars';
    env.ESCROW_VERIFICATION_SIGNING_SECRET = process.env.ESCROW_VERIFICATION_SIGNING_SECRET;
    process.env.NODE_ENV = 'test';
    process.env.RATE_LIMIT_MAX_REQUESTS = '10000';
    process.env.SOROBAN_STATE_CACHE_TTL_MS = '0';

    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    await Promise.all([
      Delivery.init(),
      DeliveryEvent.init(),
      Escrow.init(),
      EventLog.init(),
      EventCorrelation.init(),
      IndexerStatus.init(),
      ReconciliationRecord.init(),
      AuditLog.init(),
    ]);

    const mod = await import('../../src/app');
    app = mod.default;
  }, 120_000);

  beforeEach(async () => {
    harness = new RevertableSorobanHarness();
    const rpc = harness.asRpcClient();

    contractStateService.clearCache();
    jest
      .spyOn(defaultSorobanRpcClient, 'getLedgerEntries')
      .mockImplementation((...keys) => rpc.getLedgerEntries!(...keys));
    jest
      .spyOn(defaultSorobanRpcClient, 'getTransaction')
      .mockImplementation((hash) => rpc.getTransaction(hash));
    jest
      .spyOn(defaultSorobanRpcClient, 'getLatestLedger')
      .mockImplementation(() => rpc.getLatestLedger());
    jest
      .spyOn(defaultSorobanRpcClient, 'getEvents')
      .mockImplementation((req) => rpc.getEvents(req));

    const admin = await User.create({
      firstName: 'Admin',
      lastName: 'Reconcile',
      email: `admin-${Date.now()}-${Math.random()}@swiftchain.test`,
      password: 'StrongPassword123!',
      role: UserRole.ADMIN,
      status: UserStatus.ACTIVE,
      isEmailVerified: true,
    });
    const buyer = await User.create({
      firstName: 'Buyer',
      lastName: 'Sender',
      email: `buyer-${Date.now()}-${Math.random()}@swiftchain.test`,
      password: 'StrongPassword123!',
      role: UserRole.USER,
      status: UserStatus.ACTIVE,
      isEmailVerified: true,
    });
    const driver = await User.create({
      firstName: 'Driver',
      lastName: 'Courier',
      email: `driver-${Date.now()}-${Math.random()}@swiftchain.test`,
      password: 'StrongPassword123!',
      role: UserRole.DRIVER,
      status: UserStatus.ACTIVE,
      isEmailVerified: true,
    });

    buyerId = buyer._id.toString();
    driverId = driver._id.toString();

    const adminLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: admin.email, password: 'StrongPassword123!' });
    adminToken = adminLogin.body.data.token;

    const buyerLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: buyer.email, password: 'StrongPassword123!' });
    userToken = buyerLogin.body.data.token;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await Promise.all([
      User.deleteMany({}),
      Delivery.deleteMany({}),
      DeliveryEvent.deleteMany({}),
      Escrow.deleteMany({}),
      EventLog.deleteMany({}),
      EventCorrelation.deleteMany({}),
      IndexerStatus.deleteMany({}),
      ReconciliationRecord.deleteMany({}),
      AuditLog.deleteMany({}),
    ]);
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer.stop();
  });

  it('reverts optimistic release drift via reconciliation job & APIs after an invalid-operation contract revert', async () => {
    const contractId = newContractId();
    const funder = Keypair.random().publicKey();
    const recipient = Keypair.random().publicKey();
    const unauthorizedCaller = Keypair.random().publicKey();
    const escrowStroops = toStroops(25); // 250_000_000 stroops

    // 1. Create delivery via service so CREATED milestone (seq=1) is persisted
    const delivery = await deliveryService.create({
      trackingNumber: `SWIFT-REV-${Date.now()}`,
      customer: { name: 'Alice', phone: '+15550101' },
      pickup: { address: '100 Origin St' },
      dropoff: { address: '200 Dest Ave' },
      package: { description: 'Electronics', weight: 2 },
      deliveryFee: 5,
      escrowAmount: Number(escrowStroops),
      escrowAsset: { code: 'XLM' },
    });
    await Delivery.findByIdAndUpdate(delivery._id, {
      $set: { userId: buyerId, contractId },
    });

    // 2. Mint and fund escrow on-chain, then ingest real escrow_funded event via EventPoller
    harness.mint(funder, toStroops(100));
    harness.registerEscrowContract({
      contractId,
      deliveryId: String(delivery._id),
      funder,
      recipient,
      expectedAmountStroops: escrowStroops,
    });
    await IndexerStatus.create({
      network: 'testnet',
      lastProcessedLedger: harness.ledger,
      lastProcessedAt: new Date(),
    });

    const fundAttempt = harness.fundEscrow({
      contractId,
      caller: funder,
      amountStroops: escrowStroops,
    });
    expect(fundAttempt.ok).toBe(true);

    const poller = new EventPoller({
      rpc: harness.asRpcClient(),
      network: 'testnet',
      contractId,
      subscriptions: [
        {
          eventType: 'escrow',
          topic: 'escrow_funded',
          handle: (ev): Promise<unknown> => handleEscrowFundedEvent(ev, contractId),
        },
        {
          eventType: 'escrow',
          topic: 'escrow_released',
          handle: (ev): Promise<unknown> => handleEscrowReleasedEvent(ev),
        },
      ],
      intervalMs: 60_000,
      pageSize: 50,
    });
    const fundPoll = await poller.pollOnce();
    expect(fundPoll.processed).toBe(1);

    const lockedEscrow = await Escrow.findOne({ contractId });
    expect(lockedEscrow?.status).toBe(EscrowStatus.LOCKED);

    // 3. Assign driver and transition delivery to IN_PROGRESS
    await deliveryService.assignDriver({ deliveryId: String(delivery._id), driverId });
    await deliveryService.updateStatus(String(delivery._id), DeliveryStatus.IN_PROGRESS, {
      type: 'user',
      id: driverId,
    });

    // 4. Force invalid-operation revert on-chain (unauthorized caller)
    const revertAttempt = harness.releaseEscrow({
      contractId,
      caller: unauthorizedCaller,
      escrowRecordIdForEvent: String(lockedEscrow!._id),
    });
    expect(revertAttempt.ok).toBe(false);
    if (revertAttempt.ok) throw new Error('Expected revert');
    expect(revertAttempt.error).toMatch(/Unauthorized/);

    // Verify on-chain contract state and balances are UNCHANGED
    const chainSnapshotAfterRevert = harness.getContractSnapshot(contractId);
    expect(chainSnapshotAfterRevert?.status).toBe('locked');
    expect(chainSnapshotAfterRevert?.balanceStroops).toBe(escrowStroops);
    expect(harness.balanceOf(contractId)).toBe(escrowStroops);
    expect(harness.balanceOf(recipient)).toBe(0n);
    expect(harness.balanceOf(funder)).toBe(toStroops(75));

    // 5. Simulate backend optimistic update before chain finality (phantom release drift)
    const optimisticReleaseRes = await request(app)
      .post('/api/v1/escrow/release')
      .set('Authorization', `Bearer ${userToken}`)
      .send({
        escrowId: String(lockedEscrow!._id),
        transactionHash: revertAttempt.txHash,
        ledger: harness.ledger,
      });
    expect(optimisticReleaseRes.status).toBe(200);

    // Also record optimistic COMPLETED milestone and optimistic escrow_released correlation
    const completedDelivery = await Delivery.findById(delivery._id);
    expect(completedDelivery?.status).toBe(DeliveryStatus.COMPLETED);
    await deliveryService.emitMilestone(
      completedDelivery!,
      {
        name: DeliveryMilestone.COMPLETED,
        fromStatus: DeliveryStatus.IN_PROGRESS,
        payload: { transactionHash: revertAttempt.txHash },
      },
      { type: 'system' },
    );
    await eventCorrelationService.recordCorrelation({
      contractId,
      transactionHash: revertAttempt.txHash,
      ledgerSequence: harness.ledger,
      eventType: 'escrow',
      topic: 'escrow_released',
      entityType: 'escrow',
      entityId: String(lockedEscrow!._id),
    });

    // 6. Dry-run via /api/v1/admin/reconciliation/run flags drift without repairing
    const dryRunRes = await request(app)
      .post('/api/v1/admin/reconciliation/run')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ escrowId: String(lockedEscrow!._id), dryRun: true });
    expect(dryRunRes.status).toBe(200);
    expect(dryRunRes.body.data.record).toMatchObject({
      driftType: 'optimistic_release_reverted',
      outcome: 'flagged',
      repaired: false,
      onChainStatus: 'locked',
    });

    // 7. Run the reconciliation job to detect and repair optimistic drift
    const sweepResult = await runReconciliationSweep();
    expect(sweepResult).not.toBeNull();
    expect(sweepResult?.repairedCount).toBe(1);
    expect(sweepResult?.records[0]).toMatchObject({
      driftType: 'optimistic_release_reverted',
      outcome: 'repaired',
      repaired: true,
      localEscrowStatusBefore: EscrowStatus.RELEASED,
      localEscrowStatusAfter: EscrowStatus.LOCKED,
      localDeliveryStatusBefore: DeliveryStatus.COMPLETED,
      localDeliveryStatusAfter: DeliveryStatus.IN_PROGRESS,
      revertedTransactionHash: revertAttempt.txHash,
    });

    // 8. Verify persisted rollback state and versioned API proof (no phantom release)
    const persistedEscrow = await Escrow.findById(lockedEscrow!._id).lean();
    expect(persistedEscrow?.status).toBe(EscrowStatus.LOCKED);
    expect(persistedEscrow?.lockStatus).toBe(EscrowLockStatus.LOCKED);
    expect(persistedEscrow?.releaseTransactionHash).toBeUndefined();
    expect(persistedEscrow?.transactions.map((transaction) => transaction.type)).toEqual(['fund']);

    const escrowApiRes = await request(app)
      .get(`/api/v1/escrow/delivery/${String(delivery._id)}`)
      .set('Authorization', `Bearer ${userToken}`);
    expect(escrowApiRes.status).toBe(200);
    expect(escrowApiRes.body.data.status).toBe(EscrowStatus.LOCKED);
    expect(escrowApiRes.body.data.proof.transactionHash).toBe(fundAttempt.txHash);
    expect(escrowApiRes.body.data.attestation).toMatchObject({ algorithm: 'HMAC-SHA256' });
    expect(escrowApiRes.body.data.attestation.signature).toMatch(/^[a-f0-9]{64}$/);

    const deliveryApiRes = await request(app)
      .get(`/api/v1/deliveries/${String(delivery._id)}`)
      .set('Authorization', `Bearer ${userToken}`);
    expect(deliveryApiRes.status).toBe(200);
    expect(deliveryApiRes.body.data.status).toBe(DeliveryStatus.IN_PROGRESS);

    // Activity timeline (/api/v1/deliveries/:id/events) reflects revert with NO phantom COMPLETED
    const timelineRes = await request(app)
      .get(`/api/v1/deliveries/${String(delivery._id)}/events`)
      .set('Authorization', `Bearer ${userToken}`);
    expect(timelineRes.status).toBe(200);
    const milestoneNames = timelineRes.body.data.map((m: { event: string }) => m.event);
    expect(milestoneNames).toEqual([
      DeliveryMilestone.CREATED,
      DeliveryMilestone.FUNDED,
      DeliveryMilestone.ASSIGNED,
      DeliveryMilestone.IN_PROGRESS,
      DeliveryMilestone.CONTRACT_REVERTED,
    ]);
    expect(milestoneNames).not.toContain(DeliveryMilestone.COMPLETED);

    // Event correlation (/api/v1/eventlog & /api/v1/admin/explorer) reflects revert accurately
    const txCorrRes = await request(app)
      .get(`/api/v1/eventlog/transaction/${revertAttempt.txHash}/correlations`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(txCorrRes.status).toBe(200);
    expect(txCorrRes.body.data.entities).toHaveLength(1);
    expect(txCorrRes.body.data.entities[0]).toMatchObject({
      topic: 'contract_reverted',
      metadata: expect.objectContaining({
        reverted: true,
        revertedTopic: 'escrow_released',
      }),
    });

    // Reconciliation records API returns persisted DB records
    const recordsRes = await request(app)
      .get('/api/v1/admin/reconciliation/records?outcome=repaired')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(recordsRes.status).toBe(200);
    expect(recordsRes.body.data.records).toHaveLength(1);
    expect(recordsRes.body.data.records[0].revertedTransactionHash).toBe(revertAttempt.txHash);

    const recordId = recordsRes.body.data.records[0].id as string;
    const singleRecordRes = await request(app)
      .get(`/api/v1/admin/reconciliation/records/${recordId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(singleRecordRes.status).toBe(200);
    expect(singleRecordRes.body.data.record.id).toBe(recordId);
    expect(singleRecordRes.body.data.record.driftType).toBe('optimistic_release_reverted');
  });

  it('prevents phantom release when contract emits partial event with inSuccessfulContractCall=false', async () => {
    const contractId = newContractId();
    const funder = Keypair.random().publicKey();
    const recipient = Keypair.random().publicKey();
    const escrowStroops = toStroops(40);

    const delivery = await deliveryService.create({
      trackingNumber: `SWIFT-PARTIAL-${Date.now()}`,
      customer: { name: 'Bob', phone: '+15550202' },
      pickup: { address: '10 Start St' },
      dropoff: { address: '20 End Rd' },
      package: { description: 'Documents', weight: 1 },
      deliveryFee: 2,
      escrowAmount: Number(escrowStroops),
      escrowAsset: { code: 'XLM' },
    });
    await Delivery.findByIdAndUpdate(delivery._id, {
      $set: { userId: buyerId, contractId },
    });

    harness.mint(funder, toStroops(100));
    harness.registerEscrowContract({
      contractId,
      deliveryId: String(delivery._id),
      funder,
      recipient,
      expectedAmountStroops: escrowStroops,
    });
    await IndexerStatus.create({
      network: 'testnet',
      lastProcessedLedger: harness.ledger,
      lastProcessedAt: new Date(),
    });

    const fundRes = harness.fundEscrow({
      contractId,
      caller: funder,
      amountStroops: escrowStroops,
    });
    expect(fundRes.ok).toBe(true);

    const poller = new EventPoller({
      rpc: harness.asRpcClient(),
      network: 'testnet',
      contractId,
      subscriptions: [
        {
          eventType: 'escrow',
          topic: 'escrow_funded',
          handle: (ev): Promise<unknown> => handleEscrowFundedEvent(ev, contractId),
        },
        {
          eventType: 'escrow',
          topic: 'escrow_released',
          handle: (ev): Promise<unknown> => handleEscrowReleasedEvent(ev),
        },
      ],
      intervalMs: 60_000,
      pageSize: 50,
    });
    await poller.pollOnce();

    const escrow = await Escrow.findOne({ contractId });
    expect(escrow?.status).toBe(EscrowStatus.LOCKED);

    // Force mid-flight insufficient-funds revert that emits a partial event (inSuccessfulContractCall=false)
    const partialRevert = harness.releaseEscrow({
      contractId,
      caller: funder,
      requestedAmountStroops: toStroops(999), // exceeds locked 40 XLM
      emitPartialRevertedEvent: true,
      escrowRecordIdForEvent: String(escrow!._id),
    });
    expect(partialRevert.ok).toBe(false);
    if (partialRevert.ok) throw new Error('Expected insufficient funds revert');
    expect(partialRevert.error).toMatch(/InsufficientFunds/);

    // On-chain state & balances remain unchanged
    expect(harness.getContractSnapshot(contractId)?.status).toBe('locked');
    expect(harness.balanceOf(contractId)).toBe(escrowStroops);
    expect(harness.balanceOf(recipient)).toBe(0n);

    // EventPoller ingests the ledger containing the reverted partial event
    const revertPoll = await poller.pollOnce();
    expect(revertPoll.processed).toBe(0);
    expect(revertPoll.failed).toBe(1);

    // Local Escrow and Delivery were NOT mutated by the reverted event
    const escrowAfter = await Escrow.findById(escrow!._id).lean();
    expect(escrowAfter?.status).toBe(EscrowStatus.LOCKED);
    expect(escrowAfter?.transactions.map((t) => t.type)).toEqual(['fund']);

    const deliveryAfter = await Delivery.findById(delivery._id).lean();
    expect(deliveryAfter?.status).toBe(DeliveryStatus.FUNDED);

    // EventLog marked failed & EventCorrelation tagged reverted: true
    const eventLog = await EventLog.findOne({ transactionHash: partialRevert.txHash }).lean();
    expect(eventLog?.status).toBe('failed');
    expect(eventLog?.errorMessage).toMatch(/reverted/i);

    const corr = await eventCorrelationService.getEntitiesForTx(partialRevert.txHash);
    expect(corr.entities).toHaveLength(1);
    expect(corr.entities[0].metadata).toMatchObject({
      reverted: true,
      inSuccessfulContractCall: false,
    });

    // Reconciliation sweep confirms local state agrees with on-chain locked state
    const sweep = await runReconciliationSweep();
    expect(sweep?.consistentCount).toBe(1);
    expect(sweep?.repairedCount).toBe(0);
  });

  it('rolls back optimistic funding drift when fund call reverts due to insufficient funds', async () => {
    const contractId = newContractId();
    const funder = Keypair.random().publicKey();
    const recipient = Keypair.random().publicKey();
    const requiredStroops = toStroops(50);

    // Mint only 10 XLM to funder -> funding 50 XLM reverts with InsufficientFunds
    harness.mint(funder, toStroops(10));
    harness.registerEscrowContract({
      contractId,
      deliveryId: 'pending-delivery',
      funder,
      recipient,
      expectedAmountStroops: requiredStroops,
    });

    const fundRevert = harness.fundEscrow({
      contractId,
      caller: funder,
      amountStroops: requiredStroops,
    });
    expect(fundRevert.ok).toBe(false);
    if (fundRevert.ok) throw new Error('Expected insufficient funds revert');
    expect(fundRevert.error).toMatch(/InsufficientFunds/);

    // On-chain balances and contract state remain unchanged
    expect(harness.balanceOf(funder)).toBe(toStroops(10));
    expect(harness.balanceOf(contractId)).toBe(0n);
    expect(harness.getContractSnapshot(contractId)?.status).toBe('pending');

    // Create delivery and simulate optimistic backend funding drift before tx confirmation
    const delivery = await deliveryService.create({
      trackingNumber: `SWIFT-FUNDREV-${Date.now()}`,
      customer: { name: 'Carol', phone: '+15550303' },
      pickup: { address: '1 Alpha Way' },
      dropoff: { address: '2 Beta Blvd' },
      package: { description: 'Parcel', weight: 3 },
      deliveryFee: 4,
      escrowAmount: Number(requiredStroops),
      escrowAsset: { code: 'XLM' },
    });
    await Delivery.findByIdAndUpdate(delivery._id, {
      $set: { userId: buyerId, contractId },
    });

    const fundApiRes = await request(app)
      .post('/api/v1/escrow/fund')
      .set('Authorization', `Bearer ${userToken}`)
      .set('Idempotency-Key', '11111111-1111-4111-8111-111111111111')
      .send({
        deliveryId: String(delivery._id),
        contractId,
        transactionHash: fundRevert.txHash,
        amount: Number(requiredStroops),
        asset: 'XLM',
        fundedBy: funder,
        ledger: harness.ledger,
      });
    expect(fundApiRes.status).toBe(201);

    // Reconciliation API detects optimistic_fund_reverted and repairs both Escrow & Delivery
    const reconcileApiRes = await request(app)
      .post('/api/v1/admin/reconciliation/run')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    expect(reconcileApiRes.status).toBe(200);
    expect(reconcileApiRes.body.data.repairedCount).toBe(1);
    expect(reconcileApiRes.body.data.records[0]).toMatchObject({
      driftType: 'optimistic_fund_reverted',
      outcome: 'repaired',
      repaired: true,
      localEscrowStatusBefore: EscrowStatus.LOCKED,
      localEscrowStatusAfter: EscrowStatus.PENDING,
      localDeliveryStatusBefore: DeliveryStatus.FUNDED,
      localDeliveryStatusAfter: DeliveryStatus.PENDING,
    });

    const repairedEscrow = await Escrow.findOne({ contractId }).lean();
    expect(repairedEscrow?.status).toBe(EscrowStatus.PENDING);
    expect(repairedEscrow?.transactions).toHaveLength(0);

    const repairedDelivery = await Delivery.findById(delivery._id).lean();
    expect(repairedDelivery?.status).toBe(DeliveryStatus.PENDING);

    const timelineRes = await request(app)
      .get(`/api/v1/deliveries/${String(delivery._id)}/events`)
      .set('Authorization', `Bearer ${userToken}`);
    expect(timelineRes.status).toBe(200);
    expect(timelineRes.body.data.map((m: { event: string }) => m.event)).toEqual([
      DeliveryMilestone.CREATED,
      DeliveryMilestone.CONTRACT_REVERTED,
    ]);
  });
});
