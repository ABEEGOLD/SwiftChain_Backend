/**
 * Integration tests for the handoff (QR) token lifecycle API:
 *   GET  /api/v1/deliveries/:id/handoff/status  (lifecycle state)
 *   POST /api/v1/deliveries/:id/handoff/verify  (one-time verification)
 *   POST /api/v1/deliveries/:id/handoff/revoke  (issued -> revoked)
 * plus issuance wiring through deliveryService.generateHandoffQrCode
 * (the service behind GET /api/v1/deliveries/:id/qrcode).
 *
 * The handlers are mounted on a minimal Express app with the real
 * `authenticate` and error-handler middleware instead of importing
 * src/app: at base, importing the full app crashes with
 * `ReferenceError: stellarConfig is not defined`
 * (src/services/providers/adapters.ts), which also fails the existing
 * deliveryQrCode integration suite before any test runs. Route
 * registration itself lives in src/routes/delivery.routes.ts.
 * Uses a real (in-memory) MongoDB, like deliveryQrCode.test.ts.
 */
import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import { MongoMemoryServer } from 'mongodb-memory-server';
import Delivery, { DeliveryStatus } from '../../src/models/Delivery';
import HandoffToken, { HandoffTokenState } from '../../src/models/HandoffToken';
import AuditLog from '../../src/models/AuditLog';
import User from '../../src/models/User';
import env from '../../src/config/env';
import authenticate from '../../src/middleware/authenticate';
import errorHandler from '../../src/middleware/errorHandler';
import {
  verifyHandoffQr,
  getHandoffStatus,
  revokeHandoffToken,
} from '../../src/controllers/handoffController';
import { deliveryService } from '../../src/services/delivery.service';

const app = express();
app.use(express.json());
app.post('/api/v1/deliveries/:id/handoff/verify', authenticate, verifyHandoffQr);
app.get('/api/v1/deliveries/:id/handoff/status', authenticate, getHandoffStatus);
app.post('/api/v1/deliveries/:id/handoff/revoke', authenticate, revokeHandoffToken);
app.use(errorHandler);

let mongoServer: MongoMemoryServer | null = null;
let authToken: string;
let counter = 0;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
  await mongoose.connect(mongoServer.getUri());

  const testUser = await User.create({
    firstName: 'Test',
    lastName: 'User',
    email: `handoff-user-${Date.now()}@example.com`,
    password: 'Password123!',
    role: 'user',
  });
  authToken = jwt.sign(
    { userId: testUser._id.toString(), role: 'user' },
    env.JWT_SECRET || 'test-secret-key-16chars',
    { expiresIn: '1h' },
  );
});

afterEach(async () => {
  await Promise.all([
    Delivery.deleteMany({}),
    HandoffToken.deleteMany({}),
    AuditLog.deleteMany({}),
  ]);
});

afterAll(async () => {
  await mongoose.connection.close();
  if (mongoServer) await mongoServer.stop();
});

async function makeDelivery(): Promise<string> {
  counter += 1;
  const delivery = await Delivery.create({
    status: DeliveryStatus.IN_PROGRESS,
    trackingNumber: `TEST-HT-${Date.now()}-${counter}`,
    customer: { name: 'Test Customer', phone: '+1234567890' },
    pickup: { address: '123 Start St' },
    dropoff: { address: '456 End Ave' },
    package: { description: 'Test Package', weight: 5 },
    deliveryFee: 50,
    escrowAmount: 100,
  });
  return String(delivery._id);
}

const auth = (req: request.Test): request.Test => req.set('Authorization', `Bearer ${authToken}`);

describe('handoff token lifecycle API', () => {
  it('QR issuance records a lifecycle token; status reports issued without the hash', async () => {
    const deliveryId = await makeDelivery();
    const issued = await deliveryService.generateHandoffQrCode(deliveryId);
    expect(issued.qrCode).toMatch(/^data:image\/png;base64,/);

    const status = await auth(request(app).get(`/api/v1/deliveries/${deliveryId}/handoff/status`));
    expect(status.status).toBe(200);
    expect(status.body.data.state).toBe(HandoffTokenState.ISSUED);
    expect(status.body.data.source).toBe('handoff-token');
    expect(status.body.data.scanAttemptCount).toBe(0);
    expect(status.body.data).not.toHaveProperty('tokenHash');
    expect(JSON.stringify(status.body)).not.toContain(issued.token);
    expect(await HandoffToken.countDocuments({ delivery: deliveryId })).toBe(1);
  });

  it('regenerating the QR revokes the previous token, which then fails verification', async () => {
    const deliveryId = await makeDelivery();
    const first = await deliveryService.generateHandoffQrCode(deliveryId);
    const second = await deliveryService.generateHandoffQrCode(deliveryId);

    const tokens = await HandoffToken.find({ delivery: deliveryId }).sort({ createdAt: 1 }).lean();
    expect(tokens).toHaveLength(2);
    expect(tokens[0].state).toBe(HandoffTokenState.REVOKED);
    expect(tokens[1].state).toBe(HandoffTokenState.ISSUED);

    const stale = await auth(
      request(app)
        .post(`/api/v1/deliveries/${deliveryId}/handoff/verify`)
        .send({ token: first.token }),
    );
    expect(stale.status).toBe(409);

    const fresh = await auth(
      request(app)
        .post(`/api/v1/deliveries/${deliveryId}/handoff/verify`)
        .send({ token: second.token }),
    );
    expect(fresh.status).toBe(200);
    expect(fresh.body.data.state).toBe(HandoffTokenState.VERIFIED);
  });

  it('verify succeeds once, then reuse is rejected and both attempts persist', async () => {
    const deliveryId = await makeDelivery();
    const { token } = await deliveryService.generateHandoffQrCode(deliveryId);

    const first = await auth(
      request(app).post(`/api/v1/deliveries/${deliveryId}/handoff/verify`).send({ token }),
    );
    expect(first.status).toBe(200);
    expect(first.body.data.verified).toBe(true);
    expect(first.body.data.state).toBe(HandoffTokenState.VERIFIED);

    const second = await auth(
      request(app).post(`/api/v1/deliveries/${deliveryId}/handoff/verify`).send({ token }),
    );
    expect(second.status).toBe(409);

    const status = await auth(request(app).get(`/api/v1/deliveries/${deliveryId}/handoff/status`));
    expect(status.body.data.state).toBe(HandoffTokenState.VERIFIED);
    expect(status.body.data.scanAttemptCount).toBe(2);
    expect(status.body.data.lastScanAttempt.outcome).toBe('reused');
    expect(await AuditLog.countDocuments({ action: 'handoff.scan' })).toBe(2);
  });

  it('revoke transitions issued -> revoked and blocks verification; re-revoke conflicts', async () => {
    const deliveryId = await makeDelivery();
    const { token } = await deliveryService.generateHandoffQrCode(deliveryId);

    const revoked = await auth(
      request(app)
        .post(`/api/v1/deliveries/${deliveryId}/handoff/revoke`)
        .send({ reason: 'wrong recipient' }),
    );
    expect(revoked.status).toBe(200);
    expect(revoked.body.data.state).toBe(HandoffTokenState.REVOKED);
    expect(revoked.body.data.revokedReason).toBe('wrong recipient');

    const verify = await auth(
      request(app).post(`/api/v1/deliveries/${deliveryId}/handoff/verify`).send({ token }),
    );
    expect(verify.status).toBe(409);

    const again = await auth(request(app).post(`/api/v1/deliveries/${deliveryId}/handoff/revoke`));
    expect(again.status).toBe(409);
  });

  it('status is null before issuance; unknown delivery 404s; auth is required', async () => {
    const deliveryId = await makeDelivery();
    const status = await auth(request(app).get(`/api/v1/deliveries/${deliveryId}/handoff/status`));
    expect(status.status).toBe(200);
    expect(status.body.data.state).toBeNull();

    const missing = await auth(
      request(app).get(`/api/v1/deliveries/${new mongoose.Types.ObjectId()}/handoff/status`),
    );
    expect(missing.status).toBe(404);

    const unauthenticated = await request(app).get(
      `/api/v1/deliveries/${deliveryId}/handoff/status`,
    );
    expect(unauthenticated.status).toBe(401);
    const unauthenticatedVerify = await request(app)
      .post(`/api/v1/deliveries/${deliveryId}/handoff/verify`)
      .send({ token: 'x' });
    expect(unauthenticatedVerify.status).toBe(401);
  });
});
