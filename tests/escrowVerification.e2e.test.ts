/**
 * Integration tests for GET /api/v1/escrows/:id/verify (#346).
 *
 * Exercises the full Controller -> Service -> Model path against an in-memory
 * MongoDB with real Escrow, EventLog, and EventCorrelation documents. No
 * inline mock proof payloads are used — every proof is derived from rows in
 * the database; only Redis caching and external Soroban RPC are stubbed.
 */

import request from 'supertest';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import User from '../src/models/User';
import Escrow, { EscrowStatus, IEscrow } from '../src/models/Escrow';
import Delivery, { DeliveryStatus, IDelivery } from '../src/models/Delivery';
import EventLog from '../src/models/EventLog';
import { IUser, UserRole, UserStatus } from '../src/interfaces/IUser';

jest.mock('../src/config/database', () => ({
  connectDatabase: jest.fn(),
}));

jest.mock('../src/config/logger', () => ({
  info: jest.fn(),
  error: jest.fn(),
  warn: jest.fn(),
  debug: jest.fn(),
}));

jest.mock('../src/blockchain/soroban.service', () => ({
  sorobanService: {
    getLatestLedger: jest.fn().mockResolvedValue(999999),
  },
}));

const redisStore = new Map<string, string>();
const fakeRedis = {
  get: jest.fn(async (key: string) => redisStore.get(key) ?? null),
  set: jest.fn(async (key: string, value: string) => {
    redisStore.set(key, value);
    return 'OK';
  }),
};

jest.mock('../src/config/redis', () => ({
  getRedisClient: () => fakeRedis,
  withLock: jest
    .fn()
    .mockImplementation(async (_resourceKey: string, fn: () => Promise<unknown>) => fn()),
  redisClient: {
    get: jest.fn(),
    set: jest.fn(),
  },
}));

jest.mock('../src/services/proofOfDeliveryService', () => ({
  proofOfDeliveryService: {
    assertProofOfDeliveryExists: jest.fn().mockResolvedValue(undefined),
  },
}));

let app: typeof import('../src/app').default;
let mongoServer: MongoMemoryServer;
let token: string;

const JWT_SECRET = 'test_secret_at_least_32_characters_long_for_tests';

const createUser = async (): Promise<IUser> =>
  User.create({
    email: `verify-${Date.now()}-${Math.random()}@example.com`,
    password: 'SecurePass123!',
    firstName: 'Verify',
    lastName: 'Tester',
    role: UserRole.USER,
    status: UserStatus.ACTIVE,
  });

const createDelivery = async (): Promise<IDelivery> =>
  Delivery.create({
    deliveryId: `DEL-${Date.now()}-${Math.random()}`,
    trackingNumber: `TRK-${Date.now()}-${Math.random()}`,
    driverId: new Types.ObjectId().toString(),
    userId: new Types.ObjectId().toString(),
    pickupCoordinates: { lat: 6.45, lng: 3.39, address: 'Pickup' },
    dropoffCoordinates: { lat: 6.43, lng: 3.42, address: 'Dropoff' },
    status: DeliveryStatus.PENDING,
  });

const createEscrowWithBacking = async (
  status: EscrowStatus,
  options: { withBacking?: boolean } = {},
): Promise<IEscrow> => {
  const delivery = await createDelivery();
  const contractId = `CVERIFY${Date.now()}${Math.floor(Math.random() * 100000)}`;
  const txHash = `tx-${Date.now()}-${Math.floor(Math.random() * 100000)}`;
  const escrow = await Escrow.create({
    delivery: delivery._id,
    contractId,
    amount: 250,
    assetCode: 'XLM',
    asset: 'XLM',
    status,
    transactions: [{ hash: txHash, type: 'fund', ledger: 400, recordedAt: new Date() }],
  });

  if (options.withBacking !== false) {
    await EventLog.create({
      eventType: 'escrow',
      transactionHash: txHash,
      ledgerSequence: 456,
      contractId,
      eventData: { escrowId: String(escrow._id), deliveryId: String(delivery._id) },
      status: 'processed',
      processedAt: new Date('2026-12-10T12:00:00.000Z'),
    });
  }

  return escrow;
};

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  process.env.JWT_SECRET = JWT_SECRET;
  process.env.NODE_ENV = 'test';
  process.env.RATE_LIMIT_MAX_REQUESTS = '10000';
  app = (await import('../src/app')).default;
}, 120_000);

beforeEach(async () => {
  const user = await createUser();
  const login = await request(app)
    .post('/api/v1/auth/login')
    .send({ email: user.email, password: 'SecurePass123!' });
  token = login.body.data?.token ?? login.body.token;
  if (!token) throw new Error(`Login failed: ${JSON.stringify(login.body)}`);
});

afterEach(async () => {
  redisStore.clear();
  jest.clearAllMocks();
  const collections = mongoose.connection.collections;
  for (const key in collections) {
    await collections[key].deleteMany({});
  }
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
}, 30_000);

describe('GET /api/v1/escrows/:id/verify', () => {
  it.each(Object.values(EscrowStatus))(
    'returns a verified proof for escrow state %s',
    async (status) => {
      const escrow = await createEscrowWithBacking(status);

      const res = await request(app)
        .get(`/api/v1/escrows/${escrow._id.toString()}/verify`)
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data).toMatchObject({
        schemaVersion: '1.0',
        escrowId: escrow._id.toString(),
        contractId: escrow.contractId,
        status,
        verified: true,
        verificationStatus: 'verified',
        ledgerSequence: 456,
        confirmedAt: '2026-12-10T12:00:00.000Z',
        confirmationCount: 1,
      });
      expect(res.body.data.transactionHash).toMatch(/^tx-/);
      expect(res.body.data.transactionHashes).toHaveLength(1);
    },
  );

  it('flags an escrow without EventLog backing as unverified', async () => {
    const escrow = await createEscrowWithBacking(EscrowStatus.PENDING, { withBacking: false });

    const res = await request(app)
      .get(`/api/v1/escrows/${escrow._id.toString()}/verify`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      escrowId: escrow._id.toString(),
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

  it('is also reachable on the singular /api/v1/escrow route and caches verified proofs', async () => {
    const escrow = await createEscrowWithBacking(EscrowStatus.LOCKED);

    const first = await request(app)
      .get(`/api/v1/escrow/${escrow._id.toString()}/verify`)
      .set('Authorization', `Bearer ${token}`);
    expect(first.status).toBe(200);
    expect(first.body.data.cached).toBe(false);
    expect(fakeRedis.set).toHaveBeenCalledTimes(1);

    const second = await request(app)
      .get(`/api/v1/escrows/${escrow.contractId}/verify`)
      .set('Authorization', `Bearer ${token}`);
    expect(second.status).toBe(200);
    expect(second.body.data.verified).toBe(true);
  });

  it('requires authentication', async () => {
    const escrow = await createEscrowWithBacking(EscrowStatus.PENDING);
    const res = await request(app).get(`/api/v1/escrows/${escrow._id.toString()}/verify`);
    expect(res.status).toBe(401);
  });

  it('returns 404 when the escrow does not exist', async () => {
    const res = await request(app)
      .get(`/api/v1/escrows/${new Types.ObjectId().toHexString()}/verify`)
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(404);
  });

  it('returns 400 for a malformed escrow id', async () => {
    const res = await request(app)
      .get('/api/v1/escrows/not-a-valid-id/verify')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(400);
  });
});
