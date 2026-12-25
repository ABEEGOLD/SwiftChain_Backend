/**
 * Escrow release pre-approval tests (#352).
 *
 * Escrow, delivery and proof-of-delivery data all come from a real MongoDB
 * (mongodb-memory-server) through the real services and models — the proof is
 * produced by `proofOfDeliveryService.uploadProofOfDelivery`, so its HMAC
 * attestation is genuinely signed and genuinely verified.
 *
 * Only two things are substituted, both transports rather than data:
 *   - the Redlock helper, which passes through (the repo's existing
 *     convention, see escrowRelease.proofOfDelivery.test.ts), and
 *   - Redis, replaced with a faithful in-memory store that honours `EX` TTLs
 *     and returns 0 from `del` for an absent or lapsed key. Single-use is the
 *     behaviour under test here, so a `jest.fn()` that always succeeds would
 *     assert nothing.
 *
 * Covers the issue's required cases: issue, redemption, expiry, reuse
 * rejection and RBAC.
 */

import express, { type Express } from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { StatusCodes } from 'http-status-codes';

// ─── Redis double ─────────────────────────────────────────────────────────────

interface StoredEntry {
  value: string;
  expiresAt: number;
}

const redisStore = new Map<string, StoredEntry>();

const fakeRedisClient = {
  async set(key: string, value: string, mode?: string, ttl?: number): Promise<'OK'> {
    const expiresAt =
      mode === 'EX' && typeof ttl === 'number' ? Date.now() + ttl * 1000 : Number.POSITIVE_INFINITY;
    redisStore.set(key, { value, expiresAt });
    return 'OK';
  },
  async get(key: string): Promise<string | null> {
    const entry = redisStore.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      redisStore.delete(key);
      return null;
    }
    return entry.value;
  },
  async del(key: string): Promise<number> {
    const entry = redisStore.get(key);
    if (!entry) return 0;
    redisStore.delete(key);
    // A key whose TTL has lapsed is already gone as far as Redis is concerned.
    return entry.expiresAt <= Date.now() ? 0 : 1;
  },
};

let redisAvailable = true;

jest.mock('../src/config/redis', () => ({
  withLock: jest
    .fn()
    .mockImplementation(async (_resource: string, fn: () => Promise<unknown>) => fn()),
  getRedisClient: jest.fn(() => (redisAvailable ? fakeRedisClient : null)),
  redisClient: fakeRedisClient,
}));

jest.mock('../src/services/storage.service', () => ({
  getStorageDriver: jest.fn(() => ({
    upload: jest.fn(async (_buffer: Buffer, key: string) => ({
      key,
      url: `https://cdn.example.com/${key}`,
    })),
  })),
}));

jest.mock('../src/config/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

// Imported after the mocks so the service picks up the doubles.
import escrowRoutes from '../src/routes/escrow.routes';
import errorHandler from '../src/middleware/errorHandler';
import env from '../src/config/env';
import Delivery, { DeliveryStatus } from '../src/models/Delivery';
import Escrow, { EscrowStatus } from '../src/models/Escrow';
import User from '../src/models/User';
import { UserRole } from '../src/interfaces/IUser';
import { proofOfDeliveryService } from '../src/services/proofOfDeliveryService';
import {
  decodeToken,
  escrowReleasePreapprovalService,
} from '../src/services/escrowReleasePreapprovalService';

let mongoServer: MongoMemoryServer;
let app: Express;
let driverToken: string;
let adminToken: string;
let plainUserToken: string;
let nowSpy: jest.SpyInstance | undefined;

const DRIVER_ID = 'driver-preapproval-1';

/** A locked escrow on an in-progress delivery, with verified proof on record. */
async function createReleasableEscrow(): Promise<{ deliveryId: string; escrowId: string }> {
  const delivery = await Delivery.create({
    driverId: DRIVER_ID,
    status: DeliveryStatus.IN_PROGRESS,
    trackingNumber: `TRK-${new Types.ObjectId().toHexString().slice(-10)}`,
  });
  const escrow = await Escrow.create({
    delivery: delivery._id,
    status: EscrowStatus.LOCKED,
    amount: 75,
    assetCode: 'XLM',
    lockedAt: new Date(),
  });

  await proofOfDeliveryService.uploadProofOfDelivery({
    deliveryId: delivery.id,
    uploadedBy: DRIVER_ID,
    originalName: 'handoff.jpg',
    mimeType: 'image/jpeg',
    buffer: Buffer.from('handoff-image-bytes'),
    sizeBytes: 2048,
  });

  return { deliveryId: delivery.id, escrowId: escrow.id };
}

/** Shift the clock forward for both the token `exp` check and the Redis TTL. */
function advanceClock(seconds: number): void {
  const target = Date.now() + seconds * 1000;
  nowSpy = jest.spyOn(Date, 'now').mockReturnValue(target);
}

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  await Promise.all([Delivery.init(), Escrow.init()]);

  app = express();
  app.use(express.json());
  app.use('/api/v1/escrow', escrowRoutes);
  app.use(errorHandler);

  const [driver, admin, plain] = await Promise.all([
    User.create({
      firstName: 'Dee',
      lastName: 'Driver',
      email: 'preapproval-driver@swiftchain.test',
      password: 'StrongPassword123!',
      role: UserRole.DRIVER,
      isEmailVerified: true,
    }),
    User.create({
      firstName: 'Ada',
      lastName: 'Admin',
      email: 'preapproval-admin@swiftchain.test',
      password: 'StrongPassword123!',
      role: UserRole.ADMIN,
      isEmailVerified: true,
    }),
    User.create({
      firstName: 'Uma',
      lastName: 'User',
      email: 'preapproval-user@swiftchain.test',
      password: 'StrongPassword123!',
      role: UserRole.USER,
      isEmailVerified: true,
    }),
  ]);

  const secret = env.JWT_SECRET as string;
  driverToken = jwt.sign({ userId: String(driver._id) }, secret, { expiresIn: '1h' });
  adminToken = jwt.sign({ userId: String(admin._id) }, secret, { expiresIn: '1h' });
  plainUserToken = jwt.sign({ userId: String(plain._id) }, secret, { expiresIn: '1h' });
}, 120_000);

afterEach(async () => {
  nowSpy?.mockRestore();
  nowSpy = undefined;
  redisAvailable = true;
  redisStore.clear();
  await Promise.all([Delivery.deleteMany({}), Escrow.deleteMany({})]);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

// ─── Issuing ──────────────────────────────────────────────────────────────────

describe('POST /api/v1/escrow/:escrowId/release/preapprove', () => {
  it('mints a signed pre-approval bound to the escrow and a nonce', async () => {
    const { escrowId, deliveryId } = await createReleasableEscrow();

    const response = await request(app)
      .post(`/api/v1/escrow/${escrowId}/release/preapprove`)
      .set('Authorization', `Bearer ${driverToken}`)
      .expect(StatusCodes.CREATED);

    expect(response.body).toMatchObject({
      success: true,
      error: null,
      message: 'Release pre-approval issued successfully',
    });
    expect(response.body.data).toMatchObject({
      escrowId,
      deliveryId,
      expiresInSeconds: env.ESCROW_PREAPPROVAL_TTL_SECONDS,
    });

    // The token verifies and carries exactly the binding it was issued for.
    const payload = decodeToken(response.body.data.token);
    expect(payload).not.toBeNull();
    expect(payload).toMatchObject({
      escrowId,
      deliveryId,
      nonce: response.body.data.nonce,
    });
    expect(payload!.exp - payload!.iat).toBe(env.ESCROW_PREAPPROVAL_TTL_SECONDS);

    // The nonce is recorded so it can later be consumed exactly once.
    expect(
      await fakeRedisClient.get(`escrow:preapproval:${escrowId}:${payload!.nonce}`),
    ).not.toBeNull();
  });

  it('accepts an admin as well as the driver', async () => {
    const { escrowId } = await createReleasableEscrow();

    await request(app)
      .post(`/api/v1/escrow/${escrowId}/release/preapprove`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(StatusCodes.CREATED);
  });

  it('rejects an escrow that is not in a releasable state', async () => {
    const { escrowId } = await createReleasableEscrow();
    await Escrow.updateOne({ _id: escrowId }, { status: EscrowStatus.RELEASED });

    const response = await request(app)
      .post(`/api/v1/escrow/${escrowId}/release/preapprove`)
      .set('Authorization', `Bearer ${driverToken}`)
      .expect(StatusCodes.CONFLICT);

    expect(response.body.success).toBe(false);
  });

  it('refuses to pre-approve without proof of delivery on record', async () => {
    const { escrowId, deliveryId } = await createReleasableEscrow();
    await Delivery.updateOne({ _id: deliveryId }, { $unset: { proofOfDelivery: 1 } });

    await request(app)
      .post(`/api/v1/escrow/${escrowId}/release/preapprove`)
      .set('Authorization', `Bearer ${driverToken}`)
      .expect(StatusCodes.UNPROCESSABLE_ENTITY);
  });

  it('refuses when the handoff attestation fails to verify', async () => {
    const { escrowId, deliveryId } = await createReleasableEscrow();
    // Tamper with the signed payload so the HMAC no longer matches.
    await Delivery.updateOne(
      { _id: deliveryId },
      { $set: { 'proofOfDelivery.signedPayload.signature': 'deadbeef' } },
    );

    await request(app)
      .post(`/api/v1/escrow/${escrowId}/release/preapprove`)
      .set('Authorization', `Bearer ${driverToken}`)
      .expect(StatusCodes.UNPROCESSABLE_ENTITY);
  });

  it('answers 404 for an escrow that does not exist', async () => {
    await request(app)
      .post(`/api/v1/escrow/${new Types.ObjectId()}/release/preapprove`)
      .set('Authorization', `Bearer ${driverToken}`)
      .expect(StatusCodes.NOT_FOUND);
  });

  it('refuses to issue a token it could not invalidate when Redis is down', async () => {
    const { escrowId } = await createReleasableEscrow();
    redisAvailable = false;

    await request(app)
      .post(`/api/v1/escrow/${escrowId}/release/preapprove`)
      .set('Authorization', `Bearer ${driverToken}`)
      .expect(StatusCodes.SERVICE_UNAVAILABLE);
  });
});

// ─── Redemption ───────────────────────────────────────────────────────────────

describe('POST /api/v1/escrow/release/redeem', () => {
  /** Issue a pre-approval straight from the service. */
  async function issueFor(escrowId: string): Promise<string> {
    const { token } = await escrowReleasePreapprovalService.issue(escrowId);
    return token;
  }

  it('redeems a pre-approval and releases the escrow', async () => {
    const { escrowId, deliveryId } = await createReleasableEscrow();
    const token = await issueFor(escrowId);

    const response = await request(app)
      .post('/api/v1/escrow/release/redeem')
      .set('Authorization', `Bearer ${driverToken}`)
      .send({ token, transactionHash: 'tx-preapproved-release', ledger: 4242 })
      .expect(StatusCodes.OK);

    expect(response.body.message).toBe(
      'Release pre-approval redeemed and escrow released successfully',
    );

    const escrow = await Escrow.findById(escrowId).lean();
    expect(escrow?.status).toBe(EscrowStatus.RELEASED);
    expect(escrow?.transactions.some((tx) => tx.hash === 'tx-preapproved-release')).toBe(true);

    const delivery = await Delivery.findById(deliveryId).lean();
    expect(delivery?.status).toBe(DeliveryStatus.COMPLETED);
  });

  it('rejects a replay of an already-redeemed pre-approval', async () => {
    const { escrowId } = await createReleasableEscrow();
    const token = await issueFor(escrowId);

    await request(app)
      .post('/api/v1/escrow/release/redeem')
      .set('Authorization', `Bearer ${driverToken}`)
      .send({ token, transactionHash: 'tx-first-redeem' })
      .expect(StatusCodes.OK);

    const replay = await request(app)
      .post('/api/v1/escrow/release/redeem')
      .set('Authorization', `Bearer ${driverToken}`)
      .send({ token, transactionHash: 'tx-replayed-redeem' })
      .expect(StatusCodes.CONFLICT);

    expect(replay.body.success).toBe(false);
  });

  it('lets exactly one of two concurrent redemptions through', async () => {
    const { escrowId } = await createReleasableEscrow();
    const token = await issueFor(escrowId);

    const results = await Promise.all([
      request(app)
        .post('/api/v1/escrow/release/redeem')
        .set('Authorization', `Bearer ${driverToken}`)
        .send({ token, transactionHash: 'tx-race-a' }),
      request(app)
        .post('/api/v1/escrow/release/redeem')
        .set('Authorization', `Bearer ${driverToken}`)
        .send({ token, transactionHash: 'tx-race-b' }),
    ]);

    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([StatusCodes.OK, StatusCodes.CONFLICT].sort());
  });

  it('rejects an expired pre-approval', async () => {
    const { escrowId } = await createReleasableEscrow();
    const token = await issueFor(escrowId);

    advanceClock(env.ESCROW_PREAPPROVAL_TTL_SECONDS + 10);

    await request(app)
      .post('/api/v1/escrow/release/redeem')
      .set('Authorization', `Bearer ${driverToken}`)
      .send({ token, transactionHash: 'tx-expired-redeem' })
      .expect(StatusCodes.UNAUTHORIZED);

    // The escrow is untouched by a rejected redemption.
    expect((await Escrow.findById(escrowId).lean())?.status).toBe(EscrowStatus.LOCKED);
  });

  it('rejects a token whose payload was tampered with', async () => {
    const { escrowId } = await createReleasableEscrow();
    const other = await createReleasableEscrow();
    const token = await issueFor(escrowId);

    // Re-point the payload at a different escrow, keeping the old signature.
    const [body, signature] = token.split('.');
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as unknown[];
    payload[1] = other.escrowId;
    const forged = `${Buffer.from(JSON.stringify(payload), 'utf8').toString(
      'base64url',
    )}.${signature}`;

    await request(app)
      .post('/api/v1/escrow/release/redeem')
      .set('Authorization', `Bearer ${driverToken}`)
      .send({ token: forged, transactionHash: 'tx-forged-redeem' })
      .expect(StatusCodes.UNAUTHORIZED);

    expect((await Escrow.findById(other.escrowId).lean())?.status).toBe(EscrowStatus.LOCKED);
  });

  it('rejects a malformed token at the API boundary', async () => {
    const response = await request(app)
      .post('/api/v1/escrow/release/redeem')
      .set('Authorization', `Bearer ${driverToken}`)
      .send({ token: 'not-a-token', transactionHash: 'tx-malformed' })
      .expect(StatusCodes.BAD_REQUEST);

    expect(response.body.error).toBe('Validation failed');
    expect(response.body.errors[0]).toMatchObject({ location: 'body', field: 'token' });
  });

  it('requires a transactionHash', async () => {
    const { escrowId } = await createReleasableEscrow();
    const token = await issueFor(escrowId);

    await request(app)
      .post('/api/v1/escrow/release/redeem')
      .set('Authorization', `Bearer ${driverToken}`)
      .send({ token })
      .expect(StatusCodes.BAD_REQUEST);
  });
});

// ─── RBAC ─────────────────────────────────────────────────────────────────────

describe('access control', () => {
  it('denies both endpoints to an authenticated non-driver, non-admin user', async () => {
    const { escrowId } = await createReleasableEscrow();

    await request(app)
      .post(`/api/v1/escrow/${escrowId}/release/preapprove`)
      .set('Authorization', `Bearer ${plainUserToken}`)
      .expect(StatusCodes.FORBIDDEN);

    await request(app)
      .post('/api/v1/escrow/release/redeem')
      .set('Authorization', `Bearer ${plainUserToken}`)
      .send({ token: 'aGVsbG8.abcdef', transactionHash: 'tx-forbidden' })
      .expect(StatusCodes.FORBIDDEN);
  });

  it('denies both endpoints without a bearer token', async () => {
    const { escrowId } = await createReleasableEscrow();

    await request(app)
      .post(`/api/v1/escrow/${escrowId}/release/preapprove`)
      .expect(StatusCodes.UNAUTHORIZED);

    await request(app).post('/api/v1/escrow/release/redeem').expect(StatusCodes.UNAUTHORIZED);
  });

  it('does not leak the escrow state to a forbidden caller', async () => {
    const { escrowId } = await createReleasableEscrow();

    await request(app)
      .post(`/api/v1/escrow/${escrowId}/release/preapprove`)
      .set('Authorization', `Bearer ${plainUserToken}`)
      .expect(StatusCodes.FORBIDDEN);

    // RBAC runs before any state change.
    expect((await Escrow.findById(escrowId).lean())?.status).toBe(EscrowStatus.LOCKED);
    expect(redisStore.size).toBe(0);
  });
});
