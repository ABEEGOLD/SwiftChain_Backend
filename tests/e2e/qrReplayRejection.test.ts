import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';

import app from '../../src/app';
import env from '../../src/config/env';
import AuditLog from '../../src/models/AuditLog';
import Delivery, { DeliveryStatus } from '../../src/models/Delivery';
import User from '../../src/models/User';
import { generateQrToken, getQrTokenTtlSeconds, hashQrToken } from '../../src/utils/qrToken';

let mongoServer: MongoMemoryServer;
let authToken: string;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());

  process.env.QR_TOKEN_SECRET = env.JWT_SECRET.length >= 16
    ? env.JWT_SECRET
    : 'qr-replay-e2e-secret-key';

  const user = await User.create({
    firstName: 'QR',
    lastName: 'Replay',
    email: `qr-replay-${Date.now()}@example.com`,
    password: 'Password123!',
    role: 'user',
  });

  authToken = jwt.sign(
    { userId: user._id.toString(), role: 'user' },
    process.env.QR_TOKEN_SECRET,
    { expiresIn: '1h' },
  );
}, 120_000);

afterEach(async () => {
  await Promise.all([
    AuditLog.deleteMany({}),
    Delivery.deleteMany({}),
    User.deleteMany({}),
  ]);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

describe('E2E QR replay, stale, and forged token rejection', () => {
  it('rejects replayed, expired, and forged tokens without mutating delivery state', async () => {
    const user = await User.findOne({}).lean();
    if (!user) throw new Error('E2E auth user was not persisted');

    const delivery = await Delivery.create({
      trackingNumber: `QR-E2E-${Date.now()}`,
      status: DeliveryStatus.IN_PROGRESS,
      customer: { name: 'QR Customer', phone: '+10000000000' },
      pickup: { address: 'Start address' },
      dropoff: { address: 'End address' },
      package: { description: 'QR handoff', weight: 1 },
      deliveryFee: 10,
      escrowAmount: 10,
    });

    const validToken = generateQrToken(delivery._id.toString());
    await Delivery.updateOne(
      { _id: delivery._id },
      {
        $set: {
          handoffTokenHash: hashQrToken(validToken),
          handoffTokenExpiresAt: new Date(Date.now() + 60_000),
        },
        $unset: { handoffTokenUsedAt: 1 },
      },
    );

    const firstScan = await request(app)
      .post(`/api/v1/deliveries/${delivery._id}/handoff/verify`)
      .set('Authorization', `Bearer ${authToken}`)
      .send({ token: validToken });

    expect(firstScan.status).toBe(200);
    expect(firstScan.body).toMatchObject({
      success: true,
      error: null,
      data: { verified: true, deliveryId: delivery._id.toString() },
    });

    const stateAfterSuccess = await Delivery.findById(delivery._id)
      .select('+handoffTokenUsedAt')
      .lean();
    expect(stateAfterSuccess?.handoffTokenUsedAt).toBeDefined();

    const replay = await request(app)
      .post(`/api/v1/deliveries/${delivery._id}/handoff/verify`)
      .set('Authorization', `Bearer ${authToken}`)
      .send({ token: validToken });

    expect(replay.status).toBe(409);
    expect(replay.body).toMatchObject({
      success: false,
      data: null,
      message: 'QR token is expired or already used',
    });

    const expiredToken = generateQrToken(
      delivery._id.toString(),
      Date.now() - (getQrTokenTtlSeconds() + 1) * 1000,
    );
    const expired = await request(app)
      .post(`/api/v1/deliveries/${delivery._id}/handoff/verify`)
      .set('Authorization', `Bearer ${authToken}`)
      .send({ token: expiredToken });

    expect(expired.status).toBe(400);
    expect(expired.body).toMatchObject({
      success: false,
      data: null,
      message: 'QR token has expired',
    });

    const forgedToken = `${validToken.slice(0, -8)}${'A'.repeat(8)}`;
    const forged = await request(app)
      .post(`/api/v1/deliveries/${delivery._id}/handoff/verify`)
      .set('Authorization', `Bearer ${authToken}`)
      .send({ token: forgedToken });

    expect(forged.status).toBe(400);
    expect(forged.body).toMatchObject({
      success: false,
      data: null,
      message: 'QR token is invalid',
    });

    const stateAfterRejectedScans = await Delivery.findById(delivery._id)
      .select('+handoffTokenUsedAt')
      .lean();
    expect(stateAfterRejectedScans?.status).toBe(stateAfterSuccess?.status);
    expect(new Date(stateAfterRejectedScans?.handoffTokenUsedAt as Date).getTime()).toBe(
      new Date(stateAfterSuccess?.handoffTokenUsedAt as Date).getTime(),
    );

    const auditOutcomes = await AuditLog.find({
      action: 'handoff.scan',
      targetId: delivery._id,
    })
      .sort({ createdAt: 1 })
      .lean();

    expect(auditOutcomes.map((audit) => audit.meta?.tokenOutcome)).toEqual(
      expect.arrayContaining(['verified', 'reused', 'expired', 'invalid']),
    );
  });
});
