/**
 * Tests for escrow proof export (issue #367):
 *   GET /api/v1/escrows/:id/proof/export?format=json|pdf
 *   GET /api/v1/escrows/:id/proof/verify?token=… (public QR target)
 *
 * Persistence runs against a real in-process MongoDB. The HTTP tests mount
 * the real proof-export router (with the real auth middleware and error
 * handler) on a bare Express app: importing the full app currently fails
 * at base on an unrelated pre-existing `stellarConfig` ReferenceError in
 * src/services/providers/adapters.ts, which also breaks existing
 * app-importing suites.
 */

import crypto from 'crypto';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import errorHandler from '../src/middleware/errorHandler';
import escrowProofExportRoutes from '../src/routes/escrowProofExportRoutes';
import env from '../src/config/env';
import { UserRole } from '../src/interfaces/IUser';
import AuditLog from '../src/models/AuditLog';
import Delivery, { DeliveryStatus } from '../src/models/Delivery';
import Escrow, { EscrowLockStatus, EscrowStatus } from '../src/models/Escrow';
import User from '../src/models/User';
import { createEscrowProofExportLimiter } from '../src/middlewares/rateLimiter';
import { canonicalize, EscrowProofExportService } from '../src/services/escrowProofExportService';

jest.mock('../src/config/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

let mongoServer: MongoMemoryServer;

// The router is mounted exactly as src/routes/index.ts mounts it.
const app = express();
app.use(express.json());
app.use('/api/v1/escrows', escrowProofExportRoutes);
app.use(errorHandler);
const service = new EscrowProofExportService();

interface TestUser {
  id: string;
  token: string;
}

let sender: TestUser;
let driver: TestUser;
let outsider: TestUser;
let admin: TestUser;
let walletParticipant: TestUser;
let escrowId: string;
let deliveryId: string;

const PAYER_WALLET = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
const PAYEE_WALLET = 'GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBR6';

async function createUser(
  label: string,
  role: UserRole,
  walletAddress?: string,
): Promise<TestUser> {
  const user = await User.create({
    firstName: label,
    lastName: 'Tester',
    email: `${label}-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`,
    password: 'Password123!',
    role,
    walletAddress,
  });
  return {
    id: String(user._id),
    token: jwt.sign({ userId: String(user._id) }, env.JWT_SECRET, { expiresIn: '1h' }),
  };
}

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
  await mongoose.connect(mongoServer.getUri());

  sender = await createUser('sender', UserRole.USER);
  driver = await createUser('driver', UserRole.DRIVER);
  outsider = await createUser('outsider', UserRole.USER);
  admin = await createUser('admin', UserRole.ADMIN);
  walletParticipant = await createUser('wallet', UserRole.USER, PAYER_WALLET);

  const delivery = await Delivery.create({
    sender: new Types.ObjectId(sender.id),
    driverId: driver.id,
    status: DeliveryStatus.COMPLETED,
    trackingNumber: `TRK-PROOF-${Date.now()}`,
    proofOfDelivery: {
      storageKey: 'proof-of-delivery/x/photo.jpg',
      imageUrl: 'https://cdn.example.com/photo.jpg',
      storageDriver: 'local',
      mimeType: 'image/jpeg',
      sizeBytes: 1024,
      uploadedBy: driver.id,
      uploadedAt: new Date('2026-12-19T10:00:00.000Z'),
      contentHash: 'a'.repeat(64),
    },
  });
  deliveryId = String(delivery._id);

  const escrow = await Escrow.create({
    delivery: delivery._id,
    status: EscrowStatus.RELEASED,
    lockStatus: EscrowLockStatus.RELEASED,
    amount: 250,
    assetCode: 'USDC',
    assetIssuer: 'GCAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    contractId: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM',
    payerAddress: PAYER_WALLET,
    payeeAddress: PAYEE_WALLET,
    lockTransactionHash: 'b'.repeat(64),
    releaseTransactionHash: 'c'.repeat(64),
    lockedAt: new Date('2026-12-18T09:00:00.000Z'),
    releasedAt: new Date('2026-12-19T11:00:00.000Z'),
    transactions: [
      { hash: 'b'.repeat(64), type: 'fund', ledger: 12345, recordedAt: new Date() },
      { hash: 'c'.repeat(64), type: 'release', ledger: 12400, recordedAt: new Date() },
    ],
  });
  escrowId = String(escrow._id);
}, 120_000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

const actorOf = (
  user: TestUser,
  role: UserRole,
  walletAddress?: string,
): { id: string; role: UserRole; walletAddress?: string } => ({
  id: user.id,
  role,
  walletAddress,
});

describe('EscrowProofExportService', () => {
  it('exports a signed JSON attestation for a participant', async () => {
    const result = await service.exportProof({
      escrowId,
      format: 'json',
      actor: actorOf(sender, UserRole.USER),
      ip: '203.0.113.7',
      userAgent: 'jest',
    });

    expect(result.format).toBe('json');
    const { attestation } = result;
    expect(attestation.algorithm).toBe('HMAC-SHA256');
    expect(attestation.payload).toMatchObject({
      schema: 'swiftchain.escrow-proof.v1',
      escrowId,
      deliveryId,
      deliveryStatus: DeliveryStatus.COMPLETED,
      status: EscrowStatus.RELEASED,
      amount: 250,
      assetCode: 'USDC',
      payerAddress: PAYER_WALLET,
      payeeAddress: PAYEE_WALLET,
      exportedBy: sender.id,
    });
    expect(attestation.payload.transactions).toHaveLength(2);
    expect(attestation.payload.proofOfDelivery?.contentHash).toBe('a'.repeat(64));
    expect(attestation.verificationUrl).toContain(
      `/api/v1/escrows/${escrowId}/proof/verify?token=`,
    );

    // Signature verifies both through the service and by independent
    // recomputation over the canonical payload, as an external holder would.
    expect(service.verifyAttestation(attestation)).toBe(true);
    const expected = crypto
      .createHmac('sha256', env.ESCROW_PROOF_ATTESTATION_SECRET)
      .update(canonicalize(attestation.payload))
      .digest('hex');
    expect(attestation.signature).toBe(expected);
    expect(attestation.canonicalPayload).toBe(canonicalize(attestation.payload));
  });

  it('rejects a tampered attestation', async () => {
    const result = await service.exportProof({
      escrowId,
      format: 'json',
      actor: actorOf(sender, UserRole.USER),
    });
    const tampered = {
      ...result.attestation,
      payload: { ...result.attestation.payload, amount: 9999 },
    };
    expect(service.verifyAttestation(tampered)).toBe(false);
  });

  it('renders a valid PDF carrying the proof and verification code', async () => {
    const result = await service.exportProof({
      escrowId,
      format: 'pdf',
      actor: actorOf(driver, UserRole.DRIVER),
    });

    expect(result.format).toBe('pdf');
    if (result.format !== 'pdf') throw new Error('expected pdf result');
    expect(result.filename).toBe(`escrow-proof-${escrowId}.pdf`);

    const pdf = result.pdf.toString('ascii');
    expect(pdf.startsWith('%PDF-1.4')).toBe(true);
    expect(pdf).toContain('/Type /Page');
    expect(pdf).toContain('SwiftChain Escrow Proof');
    expect(pdf).toContain(escrowId);
    expect(pdf).toContain(result.attestation.signature.slice(0, 40));
    expect(pdf).toContain(`/api/v1/escrows/${escrowId}/proof/verify?token=`);
    // The scannable code is drawn as filled module rectangles.
    expect(pdf.match(/ re f/g)?.length).toBeGreaterThan(100);
    expect(pdf.trimEnd().endsWith('%%EOF')).toBe(true);

    // The xref offset must point at the xref table (strict readers check).
    const startxref = Number(/startxref\n(\d+)\n%%EOF/.exec(pdf)?.[1]);
    expect(pdf.slice(startxref, startxref + 4)).toBe('xref');
  });

  it('gates exports to participants and admins', async () => {
    await expect(
      service.exportProof({
        escrowId,
        format: 'json',
        actor: actorOf(outsider, UserRole.USER),
      }),
    ).rejects.toMatchObject({ statusCode: 403 });

    // Admin who is not a participant may export.
    const byAdmin = await service.exportProof({
      escrowId,
      format: 'json',
      actor: actorOf(admin, UserRole.ADMIN),
    });
    expect(byAdmin.attestation.payload.exportedBy).toBe(admin.id);

    // Participant matched by escrow wallet address may export.
    const byWallet = await service.exportProof({
      escrowId,
      format: 'json',
      actor: actorOf(walletParticipant, UserRole.USER, PAYER_WALLET),
    });
    expect(byWallet.attestation.payload.escrowId).toBe(escrowId);
  });

  it('validates id, existence and format', async () => {
    const actor = actorOf(admin, UserRole.ADMIN);
    await expect(
      service.exportProof({ escrowId: 'not-an-id', format: 'json', actor }),
    ).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      service.exportProof({
        escrowId: new Types.ObjectId().toHexString(),
        format: 'json',
        actor,
      }),
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      service.exportProof({
        escrowId,
        format: 'xml' as never,
        actor,
      }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it('audit-logs every export', async () => {
    const before = await AuditLog.countDocuments({ action: 'escrow.proof.export' });
    await service.exportProof({
      escrowId,
      format: 'pdf',
      actor: actorOf(sender, UserRole.USER),
      ip: '203.0.113.9',
      userAgent: 'jest-audit',
    });
    const logs = await AuditLog.find({ action: 'escrow.proof.export' })
      .sort({ createdAt: -1 })
      .lean();
    expect(logs.length).toBe(before + 1);
    expect(String(logs[0].actor)).toBe(sender.id);
    expect(String(logs[0].targetId)).toBe(escrowId);
    expect(logs[0].targetType).toBe('Escrow');
    expect(logs[0].meta).toMatchObject({ format: 'pdf', ip: '203.0.113.9' });
    expect(typeof logs[0].meta?.signature).toBe('string');
  });

  it('verifies the public token from the verification URL', async () => {
    const result = await service.exportProof({
      escrowId,
      format: 'json',
      actor: actorOf(sender, UserRole.USER),
    });
    const token = new URL(result.attestation.verificationUrl).searchParams.get('token');
    expect(token).toBeTruthy();

    const verification = await service.verifyPublicProof(escrowId, token as string);
    expect(verification).toMatchObject({
      valid: true,
      escrowId,
      exportedStatus: EscrowStatus.RELEASED,
      exportedAmount: 250,
      assetCode: 'USDC',
      currentStatus: EscrowStatus.RELEASED,
      matchesCurrentState: true,
      signature: result.attestation.signature,
    });

    // A token minted for another escrow does not verify here.
    await expect(
      service.verifyPublicProof(new Types.ObjectId().toHexString(), token as string),
    ).rejects.toMatchObject({ statusCode: 404 });

    // Tampering with the claims breaks the MAC.
    const decoded = JSON.parse(Buffer.from(token as string, 'base64url').toString('utf-8')) as {
      claims: Record<string, unknown>;
      mac: string;
    };
    decoded.claims.exportedAmount = 9999;
    const forged = Buffer.from(JSON.stringify(decoded), 'utf-8').toString('base64url');
    await expect(service.verifyPublicProof(escrowId, forged)).rejects.toMatchObject({
      statusCode: 403,
    });
    await expect(service.verifyPublicProof(escrowId, 'not-a-token')).rejects.toMatchObject({
      statusCode: 400,
    });
  });
});

describe('GET /api/v1/escrows/:id/proof/export', () => {
  it('requires authentication', async () => {
    const res = await request(app).get(`/api/v1/escrows/${escrowId}/proof/export`);
    expect(res.status).toBe(401);
  });

  it('forbids non-participants', async () => {
    const res = await request(app)
      .get(`/api/v1/escrows/${escrowId}/proof/export?format=json`)
      .set('Authorization', `Bearer ${outsider.token}`);
    expect(res.status).toBe(403);
  });

  it('returns the signed attestation as JSON for a participant', async () => {
    const res = await request(app)
      .get(`/api/v1/escrows/${escrowId}/proof/export?format=json`)
      .set('Authorization', `Bearer ${sender.token}`);
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toContain(`escrow-proof-${escrowId}.json`);
    expect(res.body.success).toBe(true);
    expect(res.body.data.payload.escrowId).toBe(escrowId);
    expect(res.body.data.signature).toMatch(/^[0-9a-f]{64}$/);
    expect(service.verifyAttestation(res.body.data)).toBe(true);
  });

  it('defaults to JSON when format is omitted', async () => {
    const res = await request(app)
      .get(`/api/v1/escrows/${escrowId}/proof/export`)
      .set('Authorization', `Bearer ${admin.token}`);
    expect(res.status).toBe(200);
    expect(res.body.data.payload.escrowId).toBe(escrowId);
  });

  it('returns a PDF download for format=pdf', async () => {
    const res = await request(app)
      .get(`/api/v1/escrows/${escrowId}/proof/export?format=pdf`)
      .set('Authorization', `Bearer ${sender.token}`)
      .buffer(true)
      .parse((response, callback) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => callback(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/pdf');
    expect(res.headers['content-disposition']).toContain(`escrow-proof-${escrowId}.pdf`);
    expect((res.body as Buffer).subarray(0, 8).toString('ascii')).toBe('%PDF-1.4');
  });

  it('rejects unsupported formats', async () => {
    const res = await request(app)
      .get(`/api/v1/escrows/${escrowId}/proof/export?format=xml`)
      .set('Authorization', `Bearer ${sender.token}`);
    expect(res.status).toBe(400);
  });
});

describe('GET /api/v1/escrows/:id/proof/verify (public)', () => {
  it('verifies a token without authentication', async () => {
    const exported = await request(app)
      .get(`/api/v1/escrows/${escrowId}/proof/export?format=json`)
      .set('Authorization', `Bearer ${sender.token}`);
    const token = new URL(exported.body.data.verificationUrl).searchParams.get('token');

    const res = await request(app).get(`/api/v1/escrows/${escrowId}/proof/verify?token=${token}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ valid: true, escrowId, exportedAmount: 250 });
  });

  it('requires a token', async () => {
    const res = await request(app).get(`/api/v1/escrows/${escrowId}/proof/verify`);
    expect(res.status).toBe(400);
  });
});

describe('escrow proof export rate limiter', () => {
  it('returns 429 once the per-actor cap is exceeded', async () => {
    const limitedApp = express();
    limitedApp.get('/export', createEscrowProofExportLimiter(2, 60_000), (_req, res) => {
      res.json({ ok: true });
    });

    expect((await request(limitedApp).get('/export')).status).toBe(200);
    expect((await request(limitedApp).get('/export')).status).toBe(200);
    expect((await request(limitedApp).get('/export')).status).toBe(429);
  });
});
