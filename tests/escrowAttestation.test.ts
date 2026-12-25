/**
 * Integration tests for the signed escrow status attestation endpoint (#348).
 *
 * Runs the real Express app, auth middleware, escrow routes, AttestationService,
 * Escrow model and repository against an in-memory MongoDB instance. The
 * signing key is supplied through the validated environment config so the
 * production key-loading path is exercised end to end.
 */

import request from 'supertest';
import jwt from 'jsonwebtoken';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Keypair } from '@stellar/stellar-sdk';
import { StatusCodes } from 'http-status-codes';
import app from '../src/app';
import env from '../src/config/env';
import User from '../src/models/User';
import Escrow, { EscrowLockStatus, EscrowStatus } from '../src/models/Escrow';
import { UserRole, UserStatus } from '../src/interfaces/IUser';
import {
  computeAttestationDigest,
  computePublicKeyFingerprint,
  verifyAttestation,
  type EscrowStatusAttestation,
} from '../src/services/attestationService';

jest.mock('../src/config/database', () => ({
  connectDatabase: jest.fn(),
}));

jest.mock('../src/config/logger', () => ({
  info: jest.fn(),
  error: jest.fn(),
  warn: jest.fn(),
  debug: jest.fn(),
}));

jest.mock('../src/config/redis', () => ({
  withLock: jest
    .fn()
    .mockImplementation(async (_resourceKey: string, fn: () => Promise<unknown>) => fn()),
  redisClient: {
    get: jest.fn(),
    set: jest.fn(),
  },
}));

jest.mock('../src/blockchain/soroban.service', () => ({
  sorobanService: {
    getLatestLedger: jest.fn().mockResolvedValue(999_999),
  },
}));

const JWT_SECRET = 'test-secret-key-16chars';
const SIGNING_KEYPAIR = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7));
const FIXED_DATE = new Date('2026-12-18T09:00:00.000Z');

let mongoServer: MongoMemoryServer;
let authToken: string;
let originalEnvKey: string | undefined;

const signToken = (userId: string): string => jwt.sign({ userId }, JWT_SECRET, { expiresIn: '1h' });

const createEscrow = async (overrides: Partial<{ contractId: string }> = {}) => {
  const deliveryId = new Types.ObjectId();
  const contractId = overrides.contractId ?? `C${'B'.repeat(55)}`;
  const escrow = await Escrow.create({
    delivery: deliveryId,
    contractId,
    status: EscrowStatus.LOCKED,
    lockStatus: EscrowLockStatus.LOCKED,
    amount: 75,
    assetCode: 'XLM',
    asset: 'XLM',
    lastSyncedLedger: 123_456,
    lockedAt: FIXED_DATE,
    expiresAt: new Date('2026-12-19T09:00:00.000Z'),
    transactions: [
      { hash: 'api-fund-tx-hash-001', type: 'fund', ledger: 123_456, recordedAt: FIXED_DATE },
    ],
  });
  return { escrow, deliveryId, contractId };
};

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());

  originalEnvKey = env.ESCROW_ATTESTATION_SECRET_KEY;
  env.ESCROW_ATTESTATION_SECRET_KEY = SIGNING_KEYPAIR.secret();

  const user = await User.create({
    firstName: 'Attestation',
    lastName: 'Tester',
    email: `attestation-${Date.now()}@example.com`,
    password: 'Password123!',
    role: UserRole.USER,
    status: UserStatus.ACTIVE,
  });
  authToken = signToken(String(user._id));
}, 120_000);

afterAll(async () => {
  env.ESCROW_ATTESTATION_SECRET_KEY = originalEnvKey;
  await mongoose.disconnect();
  await mongoServer.stop();
}, 15_000);

afterEach(async () => {
  await Escrow.deleteMany({});
});

describe('GET /api/v1/escrow/:id/attestation', () => {
  it('returns a signed attestation that independently verifies against persisted data', async () => {
    const { escrow, deliveryId, contractId } = await createEscrow();

    const res = await request(app)
      .get(`/api/v1/escrow/${escrow._id}/attestation`)
      .set('Authorization', `Bearer ${authToken}`);

    expect(res.status).toBe(StatusCodes.OK);
    expect(res.body).toMatchObject({
      success: true,
      error: null,
      message: 'Escrow status attestation generated successfully',
    });

    const attestation = res.body.data as EscrowStatusAttestation;
    expect(Object.keys(attestation).sort()).toEqual(
      ['algorithm', 'digest', 'payload', 'publicKeyFingerprint', 'signature'].sort(),
    );
    expect(attestation.algorithm).toBe('ed25519');
    expect(attestation.payload).toMatchObject({
      schemaVersion: '1.0',
      attestationType: 'escrow_status',
      escrowId: String(escrow._id),
      deliveryId: String(deliveryId),
      contractId,
      status: EscrowStatus.LOCKED,
      balance: { amount: 75, assetCode: 'XLM', assetIssuer: null },
      ledger: { lastSyncedLedger: 123_456 },
    });
    expect(attestation.digest).toBe(computeAttestationDigest(attestation.payload));
    expect(attestation.publicKeyFingerprint).toBe(computePublicKeyFingerprint(SIGNING_KEYPAIR));

    const verification = verifyAttestation(attestation, {
      publicKey: SIGNING_KEYPAIR.publicKey(),
    });
    expect(verification).toMatchObject({
      valid: true,
      digestMatches: true,
      signatureValid: true,
      fingerprintTrusted: true,
    });
  });

  it('resolves the escrow by Soroban contract id and serves the /verify alias', async () => {
    const { contractId } = await createEscrow({
      contractId: `C${'D'.repeat(55)}`,
    });

    const res = await request(app)
      .get(`/api/v1/escrow/${contractId}/verify`)
      .set('Authorization', `Bearer ${authToken}`);

    expect(res.status).toBe(StatusCodes.OK);
    const attestation = res.body.data as EscrowStatusAttestation;
    expect(attestation.payload.contractId).toBe(contractId);
    expect(verifyAttestation(attestation, { publicKey: SIGNING_KEYPAIR.publicKey() }).valid).toBe(
      true,
    );
  });

  it('rejects unauthenticated requests', async () => {
    const { escrow } = await createEscrow();

    const res = await request(app).get(`/api/v1/escrow/${escrow._id}/attestation`);
    expect(res.status).toBe(StatusCodes.UNAUTHORIZED);
  });

  it('returns 404 for an unknown escrow and 400 for malformed identifiers', async () => {
    const missing = await request(app)
      .get(`/api/v1/escrow/${new Types.ObjectId().toHexString()}/attestation`)
      .set('Authorization', `Bearer ${authToken}`);
    expect(missing.status).toBe(StatusCodes.NOT_FOUND);

    const malformedRoute = await request(app)
      .get('/api/v1/escrow/bad$id/attestation')
      .set('Authorization', `Bearer ${authToken}`);
    expect(malformedRoute.status).toBe(StatusCodes.BAD_REQUEST);

    const malformedService = await request(app)
      .get('/api/v1/escrow/not-an-object-id/attestation')
      .set('Authorization', `Bearer ${authToken}`);
    expect(malformedService.status).toBe(StatusCodes.BAD_REQUEST);
  });

  it('returns 503 when no signing key is configured', async () => {
    const { escrow } = await createEscrow();
    env.ESCROW_ATTESTATION_SECRET_KEY = undefined;

    try {
      const res = await request(app)
        .get(`/api/v1/escrow/${escrow._id}/attestation`)
        .set('Authorization', `Bearer ${authToken}`);
      expect(res.status).toBe(StatusCodes.SERVICE_UNAVAILABLE);
      expect(res.body.success).toBe(false);
    } finally {
      env.ESCROW_ATTESTATION_SECRET_KEY = SIGNING_KEYPAIR.secret();
    }
  });
});
