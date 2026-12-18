/**
 * HTTP contract tests for the escrow activity timeline endpoints (#350).
 *
 * The escrow router is mounted on a bare Express app under the same
 * `/api/v1/escrow` prefix the root router uses, with the project's real
 * `authenticate` middleware and `errorHandler`. Data is served from a real
 * MongoDB instance through the real repository and service.
 *
 * Note: `src/app.ts` itself is not imported. On `main` it transitively imports
 * `src/services/eventPoller.ts`, which currently fails to parse (see the PR
 * description), so mounting the router directly is the only way to exercise
 * the real HTTP stack until that regression is fixed.
 */

import express, { type Express } from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import escrowRoutes from '../src/routes/escrow.routes';
import errorHandler from '../src/middleware/errorHandler';
import env from '../src/config/env';
import Escrow, { EscrowStatus } from '../src/models/Escrow';
import EventCorrelation from '../src/models/EventCorrelation';
import EventLog from '../src/models/EventLog';
import User from '../src/models/User';
import { UserRole } from '../src/interfaces/IUser';
import { sorobanService } from '../src/blockchain/soroban.service';
import { ESCROW_TIMELINE_SCHEMA_VERSION } from '../src/services/escrowTimelineService';

jest.mock('../src/config/database', () => ({
  connectDatabase: jest.fn(),
  startTrackedSession: jest.fn(),
}));

jest.mock('../src/config/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

const CONTRACT_ID = 'CROUTETIMELINECONTRACT000000000000000000000000000000000001';
const NETWORK_LEDGER = 2_000_000;

let mongoServer: MongoMemoryServer;
let app: Express;
let token: string;
let escrowId: string;
let deliveryId: string;
let latestLedgerSpy: jest.SpyInstance;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  await Promise.all([Escrow.init(), EventCorrelation.init(), EventLog.init()]);

  app = express();
  app.use(express.json());
  app.use('/api/v1/escrow', escrowRoutes);
  app.use(errorHandler);

  const user = await User.create({
    firstName: 'Timeline',
    lastName: 'Viewer',
    email: 'timeline-viewer@swiftchain.test',
    password: 'StrongPassword123!',
    role: UserRole.USER,
    isEmailVerified: true,
  });

  token = jwt.sign({ userId: String(user._id) }, env.JWT_SECRET as string, { expiresIn: '1h' });
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

beforeEach(async () => {
  await Promise.all([
    Escrow.deleteMany({}),
    EventCorrelation.deleteMany({}),
    EventLog.deleteMany({}),
  ]);

  latestLedgerSpy = jest.spyOn(sorobanService, 'getLatestLedger').mockResolvedValue(NETWORK_LEDGER);

  const delivery = new Types.ObjectId();
  const fundedAt = new Date('2026-08-01T10:00:00.000Z');
  const releasedAt = new Date('2026-08-04T10:00:00.000Z');

  const escrow = await Escrow.create({
    delivery,
    status: EscrowStatus.RELEASED,
    lockStatus: EscrowStatus.RELEASED,
    amount: 400,
    assetCode: 'USDC',
    asset: 'USDC',
    contractId: CONTRACT_ID,
    lockedAt: fundedAt,
    releasedAt,
    lockTransactionHash: 'tx-route-funded',
    releaseTransactionHash: 'tx-route-released',
    transactions: [
      { hash: 'tx-route-funded', type: 'fund', ledger: 1_800_000, recordedAt: fundedAt },
      { hash: 'tx-route-released', type: 'release', ledger: 1_800_050, recordedAt: releasedAt },
    ],
  });

  escrowId = String(escrow._id);
  deliveryId = String(delivery);

  const fundedLog = await EventLog.create({
    eventType: 'escrow',
    transactionHash: 'tx-route-funded',
    ledgerSequence: 1_800_000,
    contractId: CONTRACT_ID,
    eventHash: 'hash-tx-route-funded',
    eventData: {
      eventId: '0001800000-0000000002',
      ledgerClosedAt: fundedAt.toISOString(),
      topic: 'escrow_funded',
    },
    status: 'processed',
    processedAt: fundedAt,
  });

  await EventCorrelation.create({
    contractId: CONTRACT_ID,
    transactionHash: 'tx-route-funded',
    ledgerSequence: 1_800_000,
    eventType: 'escrow',
    eventHash: 'hash-tx-route-funded',
    eventLogId: fundedLog._id,
    topic: 'escrow_funded',
    entityType: 'escrow',
    entityId: escrowId,
    metadata: { eventId: '0001800000-0000000002', ledgerClosedAt: fundedAt.toISOString() },
  });
});

afterEach(() => {
  latestLedgerSpy?.mockRestore();
});

describe('GET /api/v1/escrow/:escrowId/timeline', () => {
  it('returns the versioned timeline with on-chain proofs', async () => {
    const response = await request(app)
      .get(`/api/v1/escrow/${escrowId}/timeline`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);

    expect(response.body).toMatchObject({
      success: true,
      error: null,
      message: 'Escrow timeline retrieved successfully',
    });

    expect(response.body.data).toMatchObject({
      schemaVersion: ESCROW_TIMELINE_SCHEMA_VERSION,
      escrowId,
      deliveryId,
      contractId: CONTRACT_ID,
      status: EscrowStatus.RELEASED,
      order: 'asc',
      proofDegraded: false,
    });

    const transitions = response.body.data.items.map(
      (entry: { transition: string }) => entry.transition,
    );
    expect(transitions).toEqual(['created', 'funded', 'released']);

    const funded = response.body.data.items.find(
      (entry: { transition: string }) => entry.transition === 'funded',
    );
    expect(funded.proof).toMatchObject({
      ledgerSequence: 1_800_000,
      eventIndex: 2,
      transactionHash: 'tx-route-funded',
      eventHash: 'hash-tx-route-funded',
      confirmations: NETWORK_LEDGER - 1_800_000,
      confirmed: true,
    });
  });

  it('serves the same timeline keyed by delivery id', async () => {
    const response = await request(app)
      .get(`/api/v1/escrow/delivery/${deliveryId}/timeline`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);

    expect(response.body.data.escrowId).toBe(escrowId);
  });

  it('pages with the cursor returned by the previous response', async () => {
    const first = await request(app)
      .get(`/api/v1/escrow/${escrowId}/timeline?limit=2`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);

    expect(first.body.data.items).toHaveLength(2);
    expect(first.body.data.pagination).toMatchObject({ limit: 2, total: 3, hasMore: true });

    const second = await request(app)
      .get(
        `/api/v1/escrow/${escrowId}/timeline?limit=2&cursor=${first.body.data.pagination.nextCursor}`,
      )
      .set('Authorization', `Bearer ${token}`)
      .expect(200);

    expect(second.body.data.items).toHaveLength(1);
    expect(second.body.data.pagination.hasMore).toBe(false);
    expect(second.body.data.items[0].transition).toBe('released');
  });

  it('rejects an unauthenticated request', async () => {
    await request(app).get(`/api/v1/escrow/${escrowId}/timeline`).expect(401);
  });

  it('rejects an invalid limit', async () => {
    const response = await request(app)
      .get(`/api/v1/escrow/${escrowId}/timeline?limit=0`)
      .set('Authorization', `Bearer ${token}`)
      .expect(400);

    expect(response.body.error).toBe('Validation failed');
    expect(response.body.errors[0]).toMatchObject({ location: 'query', field: 'limit' });
  });

  it('rejects a malformed cursor', async () => {
    await request(app)
      .get(`/api/v1/escrow/${escrowId}/timeline?cursor=${encodeURIComponent('not a cursor!')}`)
      .set('Authorization', `Bearer ${token}`)
      .expect(400);
  });

  it('answers 404 for an escrow that does not exist', async () => {
    await request(app)
      .get(`/api/v1/escrow/${new Types.ObjectId()}/timeline`)
      .set('Authorization', `Bearer ${token}`)
      .expect(404);
  });
});
