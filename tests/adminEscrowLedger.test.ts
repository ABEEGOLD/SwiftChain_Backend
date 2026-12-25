import request from 'supertest';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import { MongoMemoryServer } from 'mongodb-memory-server';
import app from '../src/app';
import User from '../src/models/User';
import Escrow, { EscrowStatus } from '../src/models/Escrow';
import EventCorrelation from '../src/models/EventCorrelation';
import EventLog from '../src/models/EventLog';
import { IndexerStatus } from '../src/models/IndexerStatus';
import AuditLog from '../src/models/AuditLog';
import { stellarConfig } from '../src/config/stellar';
import { UserRole, UserStatus } from '../src/interfaces/IUser';

// ─── Module mocks ──────────────────────────────────────────────────────────────

jest.mock('../src/config/database', () => ({
  connectDatabase: jest.fn(),
}));

jest.mock('../src/config/logger', () => ({
  info: jest.fn(),
  error: jest.fn(),
  warn: jest.fn(),
  debug: jest.fn(),
}));

// main currently fails to load two modules this endpoint does not use: a merge left
// providers/adapters.ts reading stellarConfig without importing it, and eventPoller.ts with
// syntax errors. Stand-ins keep the app importable so the real route, middleware, service and
// models are exercised; neither is involved in serving the ledger.
jest.mock('../src/services/providers/adapters', () => ({
  defaultSorobanRpcClient: {},
  GoogleMapsRoutingProvider: class {},
}));

jest.mock('../src/services/eventPoller', () => ({
  startEventPoller: jest.fn(),
  stopEventPoller: jest.fn(),
  getEventReplayer: jest.fn(),
  EventReplayer: class {},
}));

jest.mock('../src/config/redis', () => ({
  withLock: jest
    .fn()
    .mockImplementation(async (_resourceKey: string, fn: () => Promise<any>) => fn()),
  redisClient: {
    get: jest.fn(),
    set: jest.fn(),
  },
}));

// ─── In-memory MongoDB ─────────────────────────────────────────────────────────

let mongoServer: MongoMemoryServer;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
}, 120_000);

afterEach(async () => {
  const collections = mongoose.connection.collections;
  for (const key in collections) {
    await collections[key].deleteMany({});
  }
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
}, 15_000);

// ─── Helpers ───────────────────────────────────────────────────────────────────

const JWT_SECRET = 'test-secret-key-16chars';
const signToken = (userId: string): string => jwt.sign({ userId }, JWT_SECRET, { expiresIn: '1h' });

const CONTRACT = 'CCONTRACTESCROWAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const FUND_TX = 'a'.repeat(64);
const RELEASE_TX = 'b'.repeat(64);
const OTHER_TX = 'c'.repeat(64);

const createUser = async (role: UserRole = UserRole.USER) =>
  User.create({
    firstName: 'Test',
    lastName: 'User',
    email: `user-${Date.now()}-${Math.random()}@example.com`,
    password: 'Password123!',
    role,
    status: UserStatus.ACTIVE,
  });

const createEscrow = async () =>
  Escrow.create({
    delivery: new mongoose.Types.ObjectId(),
    amount: 100,
    assetCode: 'XLM',
    contractId: CONTRACT,
    status: EscrowStatus.RELEASED,
    lockTransactionHash: FUND_TX,
    releaseTransactionHash: RELEASE_TX,
    transactions: [
      { hash: FUND_TX, type: 'fund', ledger: 1000, recordedAt: new Date('2026-12-01T10:00:00Z') },
      {
        hash: RELEASE_TX,
        type: 'release',
        ledger: 1010,
        recordedAt: new Date('2026-12-01T11:00:00Z'),
      },
    ],
  });

const setCheckpoint = (lastProcessedLedger: number) =>
  IndexerStatus.create({
    network: stellarConfig.network,
    lastProcessedLedger,
    lastProcessedAt: new Date(),
  });

const getLedger = (id: string, token: string, query = '') =>
  request(app)
    .get(`/api/v1/admin/escrows/${id}/ledger${query}`)
    .set('Authorization', `Bearer ${token}`);

// ─── GET /api/v1/admin/escrows/:id/ledger ──────────────────────────────────────

describe('GET /api/v1/admin/escrows/:id/ledger', () => {
  it('returns the correlated events, oldest first, with ledger details and confirmations', async () => {
    const admin = await createUser(UserRole.ADMIN);
    const escrow = await createEscrow();
    await setCheckpoint(1019);

    const fundLog = await EventLog.create({
      eventType: 'escrow',
      transactionHash: FUND_TX,
      ledgerSequence: 1000,
      contractId: CONTRACT,
      eventHash: 'hash-fund',
      eventData: { action: 'fund', amount: '100' },
      status: 'processed',
      processedAt: new Date('2026-12-01T10:00:05Z'),
    });
    // Correlated under the delivery id (what the contract emits), linked to its EventLog entry.
    await EventCorrelation.create({
      contractId: CONTRACT,
      transactionHash: FUND_TX,
      ledgerSequence: 1000,
      eventType: 'escrow',
      eventHash: 'hash-fund',
      eventLogId: fundLog._id,
      topic: 'escrow_funded',
      entityType: 'escrow',
      entityId: String(escrow.delivery),
    });
    // Correlated under the escrow id, matched to its EventLog entry by hash and ledger.
    await EventLog.create({
      eventType: 'escrow',
      transactionHash: RELEASE_TX,
      ledgerSequence: 1010,
      contractId: CONTRACT,
      eventData: { action: 'release' },
      status: 'failed',
      processedAt: new Date('2026-12-01T11:00:09Z'),
    });
    await EventCorrelation.create({
      contractId: CONTRACT,
      transactionHash: RELEASE_TX,
      ledgerSequence: 1010,
      eventType: 'escrow',
      topic: 'escrow_released',
      entityType: 'escrow',
      entityId: String(escrow._id),
    });
    // Another escrow's event: must not appear.
    await EventCorrelation.create({
      contractId: CONTRACT,
      transactionHash: OTHER_TX,
      ledgerSequence: 1005,
      eventType: 'escrow',
      entityType: 'escrow',
      entityId: new mongoose.Types.ObjectId().toString(),
    });

    const res = await getLedger(String(escrow._id), signToken(String(admin._id)));

    expect(res.status).toBe(200);
    const body = res.body.data;
    expect(body).toMatchObject({
      escrowId: String(escrow._id),
      deliveryId: String(escrow.delivery),
      contractId: CONTRACT,
      latestLedger: 1019,
      total: 2,
      page: 1,
      limit: 20,
      totalPages: 1,
    });
    expect(body.events).toHaveLength(2);
    expect(body.events[0]).toMatchObject({
      transactionHash: FUND_TX,
      ledgerSequence: 1000,
      confirmations: 20,
      eventType: 'escrow',
      topic: 'escrow_funded',
      eventHash: 'hash-fund',
      status: 'processed',
      eventData: { action: 'fund', amount: '100' },
      processedAt: '2026-12-01T10:00:05.000Z',
    });
    expect(body.events[0].recordedAt).toEqual(expect.any(String));
    expect(body.events[1]).toMatchObject({
      transactionHash: RELEASE_TX,
      ledgerSequence: 1010,
      confirmations: 10,
      topic: 'escrow_released',
      status: 'failed',
      eventData: { action: 'release' },
      processedAt: '2026-12-01T11:00:09.000Z',
    });
    expect(body.transactions).toEqual([
      {
        hash: FUND_TX,
        type: 'fund',
        ledgerSequence: 1000,
        confirmations: 20,
        recordedAt: '2026-12-01T10:00:00.000Z',
      },
      {
        hash: RELEASE_TX,
        type: 'release',
        ledgerSequence: 1010,
        confirmations: 10,
        recordedAt: '2026-12-01T11:00:00.000Z',
      },
    ]);
  });

  it('includes an event correlated to another entity id when its transaction is one the escrow recorded', async () => {
    const admin = await createUser(UserRole.ADMIN);
    const escrow = await createEscrow();
    await EventCorrelation.create({
      contractId: CONTRACT,
      transactionHash: RELEASE_TX,
      ledgerSequence: 1010,
      eventType: 'delivery',
      entityType: 'delivery',
      entityId: 'some-delivery-key',
    });

    const res = await getLedger(String(escrow._id), signToken(String(admin._id)));

    expect(res.status).toBe(200);
    expect(res.body.data.events).toEqual([
      expect.objectContaining({ transactionHash: RELEASE_TX, eventType: 'delivery', status: null }),
    ]);
  });

  it('paginates the events', async () => {
    const admin = await createUser(UserRole.ADMIN);
    const escrow = await createEscrow();
    await EventCorrelation.insertMany(
      [1, 2, 3].map((n) => ({
        contractId: CONTRACT,
        transactionHash: `${n}`.repeat(64),
        ledgerSequence: 2000 + n,
        eventType: 'escrow',
        entityType: 'escrow',
        entityId: String(escrow._id),
      })),
    );

    const res = await getLedger(
      String(escrow._id),
      signToken(String(admin._id)),
      '?page=2&limit=2',
    );

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ total: 3, page: 2, limit: 2, totalPages: 2 });
    expect(res.body.data.events.map((e: { ledgerSequence: number }) => e.ledgerSequence)).toEqual([
      2003,
    ]);
  });

  it('returns an empty ledger for an escrow with no on-chain activity yet', async () => {
    const admin = await createUser(UserRole.ADMIN);
    const escrow = await Escrow.create({
      delivery: new mongoose.Types.ObjectId(),
      amount: 50,
      assetCode: 'XLM',
      status: EscrowStatus.PENDING,
    });

    const res = await getLedger(String(escrow._id), signToken(String(admin._id)));

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      escrowId: String(escrow._id),
      contractId: null,
      latestLedger: null,
      transactions: [],
      events: [],
      total: 0,
      totalPages: 0,
    });
  });

  it('answers 404 for an unknown escrow and 400 for an invalid id', async () => {
    const admin = await createUser(UserRole.ADMIN);
    const token = signToken(String(admin._id));

    const unknown = await getLedger(new mongoose.Types.ObjectId().toString(), token);
    expect(unknown.status).toBe(404);

    const invalid = await getLedger('not-an-id', token);
    expect(invalid.status).toBe(400);
  });

  it('is admin-only', async () => {
    const user = await createUser(UserRole.USER);
    const escrow = await createEscrow();

    const forbidden = await getLedger(String(escrow._id), signToken(String(user._id)));
    expect(forbidden.status).toBe(403);

    const anonymous = await request(app).get(`/api/v1/admin/escrows/${escrow._id}/ledger`);
    expect(anonymous.status).toBe(401);
  });

  it('audit-logs each access by the admin', async () => {
    const admin = await createUser(UserRole.ADMIN);
    const escrow = await createEscrow();

    await getLedger(String(escrow._id), signToken(String(admin._id)), '?limit=5');

    const entries = await AuditLog.find({ action: 'escrow.ledger_view' }).lean();
    expect(entries).toHaveLength(1);
    expect(String(entries[0].actor)).toBe(String(admin._id));
    expect(entries[0].targetType).toBe('Escrow');
    expect(String(entries[0].targetId)).toBe(String(escrow._id));
    expect(entries[0].meta).toMatchObject({
      page: 1,
      limit: 5,
      total: 0,
      deliveryId: String(escrow.delivery),
    });
  });
});
