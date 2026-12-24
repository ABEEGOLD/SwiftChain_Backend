/**
 * #377 — one-time anti-replay claim tests: exactly one of N parallel
 * redeems wins (Mongo unique index and Redis SETNX seam), reuse is
 * rejected and audit-logged, revocation blocks redemption.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { DeliveryQrService, NonceRedisClient } from '../../../src/services/deliveryQrService';
import HandoffNonceClaim from '../../../src/models/HandoffNonceClaim';
import AuditLog from '../../../src/models/AuditLog';
import { generateQrToken } from '../../../src/utils/qrToken';

let mongo: MongoMemoryServer;
const deliveryId = String(new mongoose.Types.ObjectId());

beforeAll(async () => {
  process.env.QR_TOKEN_SECRET = 'test-qr-secret-at-least-16-chars';
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  await HandoffNonceClaim.syncIndexes();
});

afterEach(async () => {
  await HandoffNonceClaim.deleteMany({});
  await AuditLog.deleteMany({});
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

describe('DeliveryQrService anti-replay claim', () => {
  it('only one of N parallel redeems wins (Mongo unique index)', async () => {
    const service = new DeliveryQrService();
    const token = generateQrToken(deliveryId);
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () =>
        service.claimHandoffToken(token, deliveryId, { device: 'test', ip: '127.0.0.1' }),
      ),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(rejected).toHaveLength(9);
    for (const r of rejected) expect(String(r.reason.message)).toMatch(/already been used/);
    // Reuse attempts are audit-logged with hashed token metadata.
    expect(
      await AuditLog.countDocuments({ action: 'handoff.scan', 'meta.tokenOutcome': 'reused' }),
    ).toBe(9);
  });

  it('only one of N parallel redeems wins (Redis SETNX seam)', async () => {
    const store = new Map<string, string>();
    const redis: NonceRedisClient = {
      set: async (key, value) => {
        if (store.has(key)) return null;
        store.set(key, value);
        return 'OK';
      },
      get: async (key) => store.get(key) ?? null,
    };
    const service = new DeliveryQrService(redis);
    const token = generateQrToken(deliveryId);
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, () => service.claimHandoffToken(token, deliveryId)),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(7);
  });

  it('revoked tokens cannot be redeemed', async () => {
    const service = new DeliveryQrService();
    const token = generateQrToken(deliveryId);
    await expect(service.revokeHandoffToken(token)).resolves.toEqual({ revoked: true });
    await expect(service.claimHandoffToken(token, deliveryId)).rejects.toThrow(
      /already been used or revoked/,
    );
  });

  it('rejects tokens for another delivery and expired tokens without claiming', async () => {
    const service = new DeliveryQrService();
    const other = String(new mongoose.Types.ObjectId());
    await expect(service.claimHandoffToken(generateQrToken(other), deliveryId)).rejects.toThrow(
      /does not belong/,
    );
    const expired = generateQrToken(deliveryId, Date.now() - 3600_000);
    await expect(service.claimHandoffToken(expired, deliveryId)).rejects.toThrow(/expired/);
    expect(await HandoffNonceClaim.countDocuments({})).toBe(0);
  });
});
