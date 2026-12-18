/**
 * Integration tests for dispute evidence content hashing, tamper detection,
 * and hash reporting on the dispute detail endpoints.
 */

import fsSync from 'fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import crypto from 'crypto';

const tempDir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'dispute-evidence-hash-'));
process.env.UPLOAD_STORAGE_DRIVER = 'local';
process.env.UPLOAD_LOCAL_DIR = path.relative(process.cwd(), tempDir);
process.env.UPLOAD_MAX_FILE_SIZE_MB = '1';
process.env.APP_BASE_URL = 'http://localhost:3000';
process.env.DISPUTE_ATTESTATION_SECRET = 'test-dispute-attestation-secret';

import request from 'supertest';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import { MongoMemoryServer } from 'mongodb-memory-server';
import app from '../src/app';
import User from '../src/models/User';
import Delivery, { DeliveryStatus } from '../src/models/Delivery';
import Dispute, { DisputeReason } from '../src/models/Dispute';
import { Evidence } from '../src/models/Evidence';
import { UserRole, UserStatus } from '../src/interfaces/IUser';
import {
  computeEvidenceContentHash,
  verifyEvidenceContentHash,
} from '../src/services/evidenceService';
import { recordEvidenceHash, verifyDisputeAttestation } from '../src/services/disputeService';

jest.mock('../src/config/database', () => ({
  connectDatabase: jest.fn(),
}));

jest.mock('../src/config/logger', () => ({
  info: jest.fn(),
  error: jest.fn(),
  warn: jest.fn(),
  debug: jest.fn(),
}));

let mongoServer: MongoMemoryServer;
const SETUP_TIMEOUT = 120_000;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
}, SETUP_TIMEOUT);

afterEach(async () => {
  const collections = mongoose.connection.collections;
  for (const key in collections) {
    await collections[key].deleteMany({});
  }
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
  await fs.rm(tempDir, { recursive: true, force: true });
}, 15_000);

const JWT_SECRET = 'test-secret-key-16chars';

const signToken = (userId: string): string => jwt.sign({ userId }, JWT_SECRET, { expiresIn: '1h' });

const createUser = async (
  overrides: Partial<{ role: UserRole }> = {},
): Promise<InstanceType<typeof User>> => {
  return User.create({
    firstName: 'Test',
    lastName: 'User',
    email: `user-${Date.now()}-${Math.random()}@example.com`,
    password: 'Password123!',
    role: overrides.role ?? UserRole.USER,
    status: UserStatus.ACTIVE,
  });
};

const createDelivery = async (userId: string): Promise<InstanceType<typeof Delivery>> =>
  Delivery.create({
    userId,
    status: DeliveryStatus.IN_PROGRESS,
    pickupCoordinates: { lat: 1, lng: 1, address: 'Pickup' },
    dropoffCoordinates: { lat: 2, lng: 2, address: 'Dropoff' },
  });

const openDispute = async (token: string, deliveryId: string): Promise<string> => {
  const res = await request(app)
    .post('/api/v1/disputes')
    .set('Authorization', `Bearer ${token}`)
    .send({
      deliveryId,
      reason: DisputeReason.DAMAGED_PACKAGE,
      description: 'The package arrived with visible damage to the packaging and contents.',
    });

  expect(res.status).toBe(201);
  return res.body.data.dispute._id as string;
};

const uploadEvidence = async (
  token: string,
  disputeId: string,
  content: Buffer,
): Promise<request.Response> =>
  request(app)
    .post('/api/v1/uploads/evidence')
    .set('Authorization', `Bearer ${token}`)
    .field('disputeId', disputeId)
    .attach('file', content, { filename: 'photo.jpg', contentType: 'image/jpeg' });

const setupDispute = async (): Promise<{
  token: string;
  disputeId: string;
  deliveryId: string;
}> => {
  process.env.JWT_SECRET = JWT_SECRET;
  const customer = await createUser();
  const delivery = await createDelivery(customer._id.toString());
  const token = signToken(customer._id.toString());
  const disputeId = await openDispute(token, delivery._id.toString());
  return { token, disputeId, deliveryId: delivery._id.toString() };
};

const sha256 = (data: Buffer): string => crypto.createHash('sha256').update(data).digest('hex');

describe('evidence content hash computation', () => {
  it('computes a stable lowercase SHA-256 hex digest', () => {
    const content = Buffer.from('evidence-bytes');
    const hash = computeEvidenceContentHash(content);

    expect(hash).toBe(sha256(content));
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
    expect(computeEvidenceContentHash(Buffer.from('evidence-bytes'))).toBe(hash);
    expect(computeEvidenceContentHash(Buffer.from('other-bytes'))).not.toBe(hash);
  });

  it('compares a recomputed hash against the stored hash and detects a mismatch', () => {
    const content = Buffer.from('original-evidence');
    const evidence = { contentHash: computeEvidenceContentHash(content) };

    expect(verifyEvidenceContentHash(evidence, content)).toBe(true);
    expect(verifyEvidenceContentHash(evidence, Buffer.from('tampered-evidence'))).toBe(false);
  });
});

describe('dispute evidence hash API reporting', () => {
  it('persists the content hash at upload and reports it on the dispute detail endpoint', async () => {
    const { token, disputeId } = await setupDispute();
    const content = Buffer.from('evidence-content-v1');
    const expectedHash = sha256(content);

    const uploadRes = await uploadEvidence(token, disputeId, content);
    expect(uploadRes.status).toBe(201);
    expect(uploadRes.body.data.evidence.contentHash).toBe(expectedHash);
    expect(uploadRes.body.data.evidence.hashAlgorithm).toBe('sha256');

    const storedEvidence = await Evidence.findById(uploadRes.body.data.evidence._id);
    expect(storedEvidence?.contentHash).toBe(expectedHash);

    const detailRes = await request(app)
      .get(`/api/v1/disputes/${disputeId}`)
      .set('Authorization', `Bearer ${token}`);

    expect(detailRes.status).toBe(200);
    const dispute = detailRes.body.data.dispute;
    expect(dispute.evidenceHashes).toHaveLength(1);
    expect(dispute.evidenceHashes[0]).toMatchObject({
      url: uploadRes.body.data.evidence.url,
      contentHash: expectedHash,
      hashAlgorithm: 'sha256',
      evidenceId: uploadRes.body.data.evidence._id,
    });

    expect(dispute.attestation).toBeDefined();
    expect(dispute.attestation.payload.evidenceHashes).toEqual([
      { url: uploadRes.body.data.evidence.url, contentHash: expectedHash },
    ]);
    expect(dispute.attestation.canonicalPayload).toContain(expectedHash);
    expect(verifyDisputeAttestation(dispute)).toBe(true);
  });

  it('includes evidence hashes on the dispute list endpoint', async () => {
    process.env.JWT_SECRET = JWT_SECRET;
    const { token, disputeId } = await setupDispute();
    const content = Buffer.from('list-endpoint-evidence');
    const expectedHash = sha256(content);

    await uploadEvidence(token, disputeId, content);

    const admin = await createUser({ role: UserRole.ADMIN });
    const adminToken = signToken(admin._id.toString());

    const res = await request(app)
      .get('/api/v1/disputes')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.body.data.disputes[0].evidenceHashes[0].contentHash).toBe(expectedHash);
  });

  it('does not duplicate an evidence hash when recorded twice for the same evidence id', async () => {
    const { token, disputeId } = await setupDispute();
    const content = Buffer.from('duplicate-evidence');
    const uploadRes = await uploadEvidence(token, disputeId, content);
    const evidence = uploadRes.body.data.evidence;

    await recordEvidenceHash({
      disputeId,
      evidenceId: evidence._id,
      url: evidence.url,
      contentHash: evidence.contentHash,
    });

    const dispute = await Dispute.findById(disputeId);
    expect(dispute?.evidenceHashes).toHaveLength(1);
  });
});

describe('evidence hash verification', () => {
  it('reports a valid stored evidence item as verified', async () => {
    const { token, disputeId } = await setupDispute();
    const content = Buffer.from('verifiable-evidence');
    const expectedHash = sha256(content);

    await uploadEvidence(token, disputeId, content);

    const res = await request(app)
      .get(`/api/v1/uploads/evidence/${disputeId}/verify`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.data.count).toBe(1);
    expect(res.body.data.allVerified).toBe(true);
    expect(res.body.data.results[0]).toMatchObject({
      storedHash: expectedHash,
      recomputedHash: expectedHash,
      verified: true,
    });
  });

  it('detects tampering when the stored file bytes change', async () => {
    const { token, disputeId } = await setupDispute();
    const content = Buffer.from('untampered-evidence');
    const expectedHash = sha256(content);

    const uploadRes = await uploadEvidence(token, disputeId, content);
    const storageKey = uploadRes.body.data.evidence.storageKey as string;

    await fs.writeFile(path.join(tempDir, storageKey), Buffer.from('tampered-evidence'));

    const res = await request(app)
      .get(`/api/v1/uploads/evidence/${disputeId}/verify`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.data.allVerified).toBe(false);
    expect(res.body.data.results[0]).toMatchObject({
      storedHash: expectedHash,
      recomputedHash: sha256(Buffer.from('tampered-evidence')),
      verified: false,
      reason: 'hash_mismatch',
    });
  });

  it('detects tampering when the persisted content hash is altered', async () => {
    const { token, disputeId } = await setupDispute();
    const content = Buffer.from('hash-tamper-evidence');
    const uploadRes = await uploadEvidence(token, disputeId, content);
    const evidenceId = uploadRes.body.data.evidence._id as string;

    await Evidence.updateOne({ _id: evidenceId }, { $set: { contentHash: 'f'.repeat(64) } });

    const res = await request(app)
      .get(`/api/v1/uploads/evidence/${disputeId}/verify`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.data.allVerified).toBe(false);
    expect(res.body.data.results[0]).toMatchObject({
      storedHash: 'f'.repeat(64),
      recomputedHash: sha256(content),
      verified: false,
      reason: 'hash_mismatch',
    });
  });
});
