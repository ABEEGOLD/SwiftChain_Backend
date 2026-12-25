import express from 'express';
import request from 'supertest';
import mongoose, { Types } from 'mongoose';
import jwt from 'jsonwebtoken';
import { MongoMemoryServer } from 'mongodb-memory-server';
import AuditLog from '../../../src/models/AuditLog';
import Escrow, { EscrowStatus } from '../../../src/models/Escrow';
import EventLog from '../../../src/models/EventLog';
import User from '../../../src/models/User';
import { UserRole, UserStatus } from '../../../src/interfaces/IUser';
import auditService, { fingerprintAuditToken } from '../../../src/services/auditService';
import { escrowProofService } from '../../../src/services/escrowProofService';
import { escrowProofCache } from '../../../src/services/escrowProofCache';
import authenticate from '../../../src/middleware/authenticate';
import requireRole from '../../../src/middleware/requireRole';
import validate from '../../../src/middleware/validate';
import errorHandler from '../../../src/middleware/errorHandler';
import { listVerificationAudit } from '../../../src/controllers/auditController';
import { verificationAuditQuerySchema } from '../../../src/validators/verificationAuditValidator';

jest.mock('../../../src/config/database', () => ({
  connectDatabase: jest.fn(),
  startTrackedSession: jest.fn(),
}));

jest.mock('../../../src/config/logger', () => ({
  info: jest.fn(),
  error: jest.fn(),
  warn: jest.fn(),
  debug: jest.fn(),
}));

const JWT_SECRET = 'test-secret-key-16chars';

const testApp = express();
testApp.use(express.json());
testApp.get(
  '/api/v1/admin/verification-audit',
  authenticate,
  requireRole(UserRole.ADMIN),
  validate({ query: verificationAuditQuerySchema }),
  listVerificationAudit,
);
testApp.use(errorHandler);

let mongoServer: MongoMemoryServer;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
});

afterEach(async () => {
  const collections = mongoose.connection.collections;
  for (const key in collections) {
    await collections[key].deleteMany({});
  }
  escrowProofCache.clear();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

beforeEach(() => {
  process.env.JWT_SECRET = JWT_SECRET;
});

const seedEscrow = async (): Promise<{ escrowId: string; transactionHash: string }> => {
  const transactionHash = `tx-verify-${new Types.ObjectId().toHexString()}`;
  const escrow = await Escrow.create({
    delivery: new Types.ObjectId(),
    status: EscrowStatus.LOCKED,
    lockStatus: EscrowStatus.LOCKED,
    amount: 125,
    assetCode: 'XLM',
    asset: 'XLM',
    contractId: `C${new Types.ObjectId().toHexString()}${new Types.ObjectId().toHexString()}`.slice(
      0,
      56,
    ),
    lockedAt: new Date(),
    transactions: [
      {
        hash: transactionHash,
        type: 'fund',
        ledger: 500,
        recordedAt: new Date(),
      },
    ],
  });

  await EventLog.create({
    eventType: 'escrow',
    transactionHash,
    ledgerSequence: 500,
    eventHash: 'event-hash-500',
    eventData: {
      eventId: '0000000500-0000000001',
      ledgerClosedAt: '2026-12-01T00:00:00.000Z',
    },
  });

  return { escrowId: String(escrow._id), transactionHash };
};

const createUser = async (role: UserRole): Promise<InstanceType<typeof User>> => {
  return User.create({
    firstName: 'Audit',
    lastName: 'User',
    email: `audit-${new Types.ObjectId().toHexString()}@example.com`,
    password: 'Password123!',
    role,
    status: UserStatus.ACTIVE,
  });
};

describe('verification audit log', () => {
  it('records an authenticated verification request with proof metadata', async () => {
    const { escrowId, transactionHash } = await seedEscrow();
    const actorId = new Types.ObjectId().toHexString();

    const proof = await escrowProofService.verifyEscrow(escrowId, {
      actorId,
      actorToken: 'supersecret-bearer-token',
      ip: '203.0.113.10',
      userAgent: 'SwiftChain-Test-Agent/1.0',
      public: false,
    });

    expect(proof.verified).toBe(true);
    expect(proof.transactionHash).toBe(transactionHash);

    const entry = await AuditLog.findOne({ action: 'verification.request' }).lean();
    expect(entry).not.toBeNull();
    expect(String(entry?.actor)).toBe(actorId);
    expect(String(entry?.targetId)).toBe(escrowId);
    expect(entry?.meta).toMatchObject({
      escrowId,
      proofDigest: proof.digest,
      proofVersion: proof.dtoVersion,
      outcome: 'verified',
      public: false,
      ip: '203.0.113.10',
      userAgent: 'SwiftChain-Test-Agent/1.0',
      actorType: 'user',
      actorToken: fingerprintAuditToken('supersecret-bearer-token'),
    });
    expect(JSON.stringify(entry?.meta)).not.toContain('supersecret-bearer-token');
  });

  it('records public proof views with hashed token, IP, and user agent', async () => {
    const { escrowId } = await seedEscrow();

    const proof = await escrowProofService.viewProof(escrowId, {
      public: true,
      actorToken: 'public-proof-token',
      ip: '198.51.100.20',
      userAgent: 'PublicBrowser/2.0',
    });

    expect(proof.verified).toBe(true);
    const entry = await AuditLog.findOne({ action: 'proof.view' }).lean();
    expect(entry?.actor).toBeNull();
    expect(entry?.meta).toMatchObject({
      escrowId,
      proofDigest: proof.digest,
      proofVersion: proof.dtoVersion,
      outcome: 'verified',
      public: true,
      ip: '198.51.100.20',
      userAgent: 'PublicBrowser/2.0',
      actorType: 'public',
      actorToken: fingerprintAuditToken('public-proof-token'),
    });
  });

  it('records proof exports and supports filtered, paginated admin queries', async () => {
    const { escrowId } = await seedEscrow();
    const actorId = new Types.ObjectId().toHexString();

    const exported = await escrowProofService.exportProof(escrowId, {
      actorId,
      ip: '192.0.2.30',
      userAgent: 'ExportAgent/1.0',
    });

    expect(exported.format).toBe('json');
    expect(exported.proof.escrowId).toBe(escrowId);

    await escrowProofService.viewProof(escrowId, {
      actorId,
      ip: '192.0.2.30',
      userAgent: 'ExportAgent/1.0',
    });

    const exportEntry = await AuditLog.findOne({ action: 'proof.export' }).lean();
    expect(exportEntry?.meta).toMatchObject({
      escrowId,
      proofDigest: exported.proof.digest,
      outcome: 'verified',
    });

    const exportPage = await auditService.listVerificationEvents({
      action: 'proof.export',
      escrowId,
      page: 1,
      limit: 10,
    });
    expect(exportPage.total).toBe(1);
    expect(exportPage.items[0]?.action).toBe('proof.export');

    const allPage = await auditService.listVerificationEvents({ page: 1, limit: 1 });
    expect(allPage.total).toBe(2);
    expect(allPage.items).toHaveLength(1);
    expect(allPage.totalPages).toBe(2);

    const publicOnly = await auditService.listVerificationAudit({ public: true });
    expect(publicOnly.total).toBe(0);
  });

  it('audits a missing escrow verification as not_found', async () => {
    const missingId = new Types.ObjectId().toHexString();

    await expect(
      escrowProofService.verifyEscrow(missingId, {
        actorId: new Types.ObjectId().toHexString(),
        public: false,
      }),
    ).rejects.toThrow('Escrow not found');

    const entry = await AuditLog.findOne({ action: 'verification.request' }).lean();
    expect(entry?.meta).toMatchObject({
      escrowId: missingId,
      outcome: 'not_found',
    });
  });

  it('exposes the verification trail through the admin-only HTTP query', async () => {
    const { escrowId } = await seedEscrow();
    const admin = await createUser(UserRole.ADMIN);
    const regularUser = await createUser(UserRole.USER);
    const adminToken = jwt.sign({ userId: admin._id.toString() }, JWT_SECRET, { expiresIn: '1h' });
    const userToken = jwt.sign({ userId: regularUser._id.toString() }, JWT_SECRET, {
      expiresIn: '1h',
    });

    await escrowProofService.exportProof(escrowId, {
      actorId: admin._id.toString(),
      ip: '192.0.2.40',
      userAgent: 'AdminExport/1.0',
    });

    const forbidden = await request(testApp)
      .get('/api/v1/admin/verification-audit')
      .set('Authorization', `Bearer ${userToken}`);
    expect(forbidden.status).toBe(403);

    const invalid = await request(testApp)
      .get('/api/v1/admin/verification-audit?action=unknown')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(invalid.status).toBe(400);

    const response = await request(testApp)
      .get('/api/v1/admin/verification-audit?action=proof.export&limit=10')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(response.status).toBe(200);
    expect(response.body.data.total).toBe(1);
    expect(response.body.data.items[0].action).toBe('proof.export');
    expect(response.body.data.items[0].meta.escrowId).toBe(escrowId);
  });
});
