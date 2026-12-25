/**
 * Unit tests for EscrowVerificationService (#346).
 *
 * Uses a real in-memory MongoDB instance for Escrow/EventLog/EventCorrelation
 * reads; only the optional Redis proof cache is replaced with an in-memory
 * fake so cache hit/miss/failure behaviour can be exercised deterministically.
 */

import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import Escrow, { EscrowStatus } from '../../../src/models/Escrow';
import EventLog from '../../../src/models/EventLog';
import EventCorrelation from '../../../src/models/EventCorrelation';
import {
  EscrowVerificationService,
  ESCROW_VERIFICATION_CACHE_PREFIX,
  ESCROW_VERIFICATION_DTO_VERSION,
} from '../../../src/services/escrowVerificationService';

jest.mock('../../../src/config/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

class FakeCache {
  public readonly store = new Map<string, string>();
  public readonly get = jest.fn(async (key: string) => this.store.get(key) ?? null);
  public readonly set = jest.fn(async (key: string, value: string) => {
    this.store.set(key, value);
    return 'OK';
  });
}

const ALL_STATUSES = Object.values(EscrowStatus);

describe('EscrowVerificationService', () => {
  let mongod: MongoMemoryServer;
  let cache: FakeCache;
  let service: EscrowVerificationService;

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
  }, 120_000);

  beforeEach(() => {
    cache = new FakeCache();
    service = new EscrowVerificationService({ ttlSeconds: 45, cache });
  });

  afterEach(async () => {
    await Promise.all([
      Escrow.deleteMany({}),
      EventLog.deleteMany({}),
      EventCorrelation.deleteMany({}),
    ]);
    jest.clearAllMocks();
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  }, 30_000);

  const createEscrow = async (overrides: Record<string, unknown> = {}) =>
    Escrow.create({
      delivery: new Types.ObjectId(),
      amount: 100,
      assetCode: 'XLM',
      status: EscrowStatus.PENDING,
      ...overrides,
    });

  const createBackingEvent = async (
    escrow: { _id: Types.ObjectId; delivery: Types.ObjectId; contractId?: string },
    overrides: Record<string, unknown> = {},
  ) =>
    EventLog.create({
      eventType: 'escrow',
      transactionHash: `tx-${String(escrow._id)}`,
      ledgerSequence: 1234,
      contractId: escrow.contractId,
      eventData: { deliveryId: String(escrow.delivery) },
      status: 'processed',
      processedAt: new Date('2026-12-01T10:00:00.000Z'),
      ...overrides,
    });

  it.each(ALL_STATUSES)(
    'returns a verified versioned proof for escrow state %s with EventLog backing',
    async (status) => {
      const contractId = `CVERIFY${status.toUpperCase()}123456`;
      const escrow = await createEscrow({
        status,
        contractId,
        transactions: [
          {
            hash: `tx-verify-${status}`,
            type: 'fund',
            ledger: 700,
            recordedAt: new Date('2026-11-30T09:00:00.000Z'),
          },
        ],
      });
      const event = await createBackingEvent(escrow, {
        transactionHash: `tx-verify-${status}`,
        ledgerSequence: 777,
        processedAt: new Date('2026-12-01T10:00:00.000Z'),
        eventData: { deliveryId: String(escrow.delivery), escrowId: String(escrow._id) },
      });

      const proof = await service.getVerificationProof(String(escrow._id));

      expect(proof).toMatchObject({
        schemaVersion: ESCROW_VERIFICATION_DTO_VERSION,
        dtoVersion: ESCROW_VERIFICATION_DTO_VERSION,
        escrowId: String(escrow._id),
        deliveryId: String(escrow.delivery),
        contractId,
        status,
        verified: true,
        verificationStatus: 'verified',
        ledgerSequence: 777,
        transactionHash: `tx-verify-${status}`,
        transactionHashes: [`tx-verify-${status}`],
        confirmedAt: '2026-12-01T10:00:00.000Z',
        confirmationCount: 1,
        cached: false,
      });
      expect(proof.transactions).toEqual([
        {
          transactionHash: `tx-verify-${status}`,
          type: 'fund',
          eventType: 'escrow',
          ledgerSequence: 777,
          confirmedAt: '2026-12-01T10:00:00.000Z',
          eventLogId: String(event._id),
        },
      ]);
    },
  );

  it('flags a pending escrow without EventLog backing as unverified', async () => {
    const escrow = await createEscrow({ status: EscrowStatus.PENDING });

    const proof = await service.getVerificationProof(String(escrow._id));

    expect(proof).toMatchObject({
      status: EscrowStatus.PENDING,
      verified: false,
      verificationStatus: 'unverified',
      ledgerSequence: null,
      transactionHash: null,
      transactionHashes: [],
      confirmedAt: null,
      confirmationCount: 0,
      transactions: [],
    });
  });

  it('does not verify a state whose recorded tx has no matching EventLog', async () => {
    const escrow = await createEscrow({
      status: EscrowStatus.RELEASED,
      contractId: 'CUNVERIFIED12345',
      transactions: [
        { hash: 'tx-not-indexed', type: 'release', ledger: 10, recordedAt: new Date() },
      ],
    });

    const proof = await service.getVerificationProof(String(escrow._id));

    expect(proof.verified).toBe(false);
    expect(proof.verificationStatus).toBe('unverified');
    expect(proof.confirmationCount).toBe(0);
  });

  it('aggregates multiple confirmed transactions and picks the latest proof', async () => {
    const escrow = await createEscrow({
      status: EscrowStatus.RELEASED,
      contractId: 'CMULTI12345',
      delivery: new Types.ObjectId(),
      transactions: [
        { hash: 'tx-fund', type: 'fund', ledger: 100, recordedAt: new Date() },
        { hash: 'tx-release', type: 'release', ledger: 200, recordedAt: new Date() },
      ],
    });
    await EventLog.create([
      {
        eventType: 'escrow',
        transactionHash: 'tx-fund',
        ledgerSequence: 105,
        contractId: escrow.contractId,
        eventData: { escrowId: String(escrow._id) },
        status: 'processed',
        processedAt: new Date('2026-12-01T10:00:00.000Z'),
      },
      {
        eventType: 'escrow',
        transactionHash: 'tx-release',
        ledgerSequence: 205,
        contractId: escrow.contractId,
        eventData: { escrowId: String(escrow._id) },
        status: 'processed',
        processedAt: new Date('2026-12-02T10:00:00.000Z'),
      },
    ]);

    const proof = await service.getVerificationProof(String(escrow._id));

    expect(proof.verified).toBe(true);
    expect(proof.confirmationCount).toBe(2);
    expect(proof.transactionHashes).toEqual(['tx-fund', 'tx-release']);
    expect(proof.transactionHash).toBe('tx-release');
    expect(proof.ledgerSequence).toBe(205);
    expect(proof.confirmedAt).toBe('2026-12-02T10:00:00.000Z');
  });

  it('derives proof through EventCorrelation links', async () => {
    const escrow = await createEscrow({ status: EscrowStatus.LOCKED, contractId: 'CCORR12345' });
    const log = await EventLog.create({
      eventType: 'escrow',
      transactionHash: 'tx-correlated',
      ledgerSequence: 500,
      status: 'processed',
      processedAt: new Date('2026-12-03T00:00:00.000Z'),
      eventData: {},
    });
    await EventCorrelation.create({
      contractId: escrow.contractId,
      transactionHash: 'tx-correlated',
      ledgerSequence: 500,
      eventType: 'escrow',
      eventLogId: log._id,
      entityType: 'escrow',
      entityId: String(escrow._id),
    });

    const proof = await service.getVerificationProof(String(escrow._id));

    expect(proof.verified).toBe(true);
    expect(proof.transactionHashes).toEqual(['tx-correlated']);
    expect(proof.ledgerSequence).toBe(500);
  });

  it('resolves an escrow by contract id', async () => {
    const escrow = await createEscrow({
      status: EscrowStatus.LOCKED,
      contractId: 'CBYCONTRACT12345',
      transactions: [{ hash: 'tx-by-contract', type: 'fund', recordedAt: new Date() }],
    });
    await createBackingEvent(escrow, { transactionHash: 'tx-by-contract' });

    const proof = await service.getVerificationProof('CBYCONTRACT12345');

    expect(proof.escrowId).toBe(String(escrow._id));
    expect(proof.verified).toBe(true);
  });

  it('caches verified payloads and serves subsequent reads from cache', async () => {
    const escrow = await createEscrow({
      status: EscrowStatus.LOCKED,
      contractId: 'CCACHE12345',
      transactions: [{ hash: 'tx-cache', type: 'fund', recordedAt: new Date() }],
    });
    await createBackingEvent(escrow, { transactionHash: 'tx-cache' });

    const first = await service.getVerificationProof(String(escrow._id));
    expect(first.cached).toBe(false);
    expect(cache.set).toHaveBeenCalledWith(
      `${ESCROW_VERIFICATION_CACHE_PREFIX}:${String(escrow._id)}`,
      expect.any(String),
      'EX',
      45,
    );

    const second = await service.getVerificationProof(String(escrow._id));
    expect(second.cached).toBe(true);
    expect(second.verified).toBe(true);
    expect(cache.get).toHaveBeenCalledTimes(2);
  });

  it('does not cache unverified payloads', async () => {
    const escrow = await createEscrow({ status: EscrowStatus.PENDING });

    await service.getVerificationProof(String(escrow._id));

    expect(cache.set).not.toHaveBeenCalled();
    expect(cache.store.size).toBe(0);
  });

  it('ignores corrupted or stale cached DTOs and rebuilds the proof', async () => {
    const escrow = await createEscrow({
      status: EscrowStatus.REFUNDED,
      contractId: 'CSTALE12345',
      transactions: [{ hash: 'tx-stale', type: 'refund', recordedAt: new Date() }],
    });
    await createBackingEvent(escrow, { transactionHash: 'tx-stale' });
    const key = `${ESCROW_VERIFICATION_CACHE_PREFIX}:${String(escrow._id)}`;
    cache.store.set(key, JSON.stringify({ schemaVersion: '0.1', verified: true }));

    const proof = await service.getVerificationProof(String(escrow._id));

    expect(proof.cached).toBe(false);
    expect(proof.verified).toBe(true);
    expect(cache.set).toHaveBeenCalledTimes(1);
  });

  it('degrades gracefully when the cache throws', async () => {
    const escrow = await createEscrow({
      status: EscrowStatus.DISPUTED,
      contractId: 'CBROKEN12345',
      transactions: [{ hash: 'tx-broken', type: 'fund', recordedAt: new Date() }],
    });
    await createBackingEvent(escrow, { transactionHash: 'tx-broken' });
    const brokenCache = {
      get: jest.fn().mockRejectedValue(new Error('redis down')),
      set: jest.fn().mockRejectedValue(new Error('redis down')),
    };
    const resilient = new EscrowVerificationService({ ttlSeconds: 10, cache: brokenCache });

    const proof = await resilient.getVerificationProof(String(escrow._id));

    expect(proof.verified).toBe(true);
    expect(proof.cached).toBe(false);
  });

  it('throws 400 for a malformed id and 404 when the escrow does not exist', async () => {
    await expect(service.getVerificationProof('not-an-object-id')).rejects.toMatchObject({
      statusCode: 400,
    });
    await expect(service.getVerificationProof('   ')).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      service.getVerificationProof(new Types.ObjectId().toHexString()),
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(service.getVerificationProof('CMISSING12345')).rejects.toMatchObject({
      statusCode: 404,
    });
  });
});
