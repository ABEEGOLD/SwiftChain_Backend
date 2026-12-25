/**
 * Integration tests for GET /api/v1/fleets/:id/escrows/verify.
 *
 * Uses the real Express app, JWT/role middleware, and an in-memory MongoDB so
 * bulk output, pagination, proof-cache reuse, and fleet-scoped RBAC are tested
 * against persisted data.
 */

import express from 'express';
import request from 'supertest';
import mongoose, { Types } from 'mongoose';
import jwt from 'jsonwebtoken';
import { MongoMemoryServer } from 'mongodb-memory-server';
import User from '../../src/models/User';
import Fleet from '../../src/models/Fleet';
import Delivery, { DeliveryStatus } from '../../src/models/Delivery';
import Escrow, { EscrowStatus } from '../../src/models/Escrow';
import { UserRole, UserStatus } from '../../src/interfaces/IUser';
import { escrowProofCache } from '../../src/services/escrowProofCache';
import { escrowProofRepository } from '../../src/repositories/EscrowProofRepository';
import fleetRoutes from '../../src/routes/fleetRoutes';
import errorHandler from '../../src/middleware/errorHandler';

jest.mock('../../src/config/database', () => ({
  connectDatabase: jest.fn(),
  startTrackedSession: jest.fn(),
}));

jest.mock('../../src/config/logger', () => ({
  info: jest.fn(),
  error: jest.fn(),
  warn: jest.fn(),
  debug: jest.fn(),
}));

const JWT_SECRET = 'test-secret-key-16chars';

const testApp = express();
testApp.use(express.json());
testApp.use('/api/v1/fleets', fleetRoutes);
testApp.use(errorHandler);

let mongoServer: MongoMemoryServer;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
}, 120_000);

afterEach(async () => {
  const collections = mongoose.connection.collections;
  for (const key in collections) {
    await collections[key].deleteMany({});
  }
  escrowProofCache.clear();
  jest.restoreAllMocks();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

beforeEach(() => {
  process.env.JWT_SECRET = JWT_SECRET;
});

let userSequence = 0;
const createUser = async (role: UserRole): Promise<InstanceType<typeof User>> => {
  userSequence += 1;
  return User.create({
    firstName: 'Fleet',
    lastName: `User${userSequence}`,
    email: `fleet-bulk-${userSequence}@example.com`,
    password: 'Password123!',
    role,
    status: UserStatus.ACTIVE,
  });
};

const signToken = (userId: string): string => jwt.sign({ userId }, JWT_SECRET, { expiresIn: '1h' });

let treasurySequence = 0;
const treasuryAddress = (): string => `G${String(++treasurySequence).padStart(55, '0')}`;

interface SeededFleet {
  owner: InstanceType<typeof User>;
  driverA: InstanceType<typeof User>;
  driverB: InstanceType<typeof User>;
  outsider: InstanceType<typeof User>;
  fleetId: string;
  fleetEscrowIds: string[];
  outsiderEscrowId: string;
}

const seedFleetWithEscrows = async (escrowCount = 3): Promise<SeededFleet> => {
  const owner = await createUser(UserRole.ENTERPRISE);
  const driverA = await createUser(UserRole.DRIVER);
  const driverB = await createUser(UserRole.DRIVER);
  const outsider = await createUser(UserRole.DRIVER);

  const fleet = await Fleet.create({
    name: `Bulk Verify Fleet ${treasurySequence + 1}`,
    treasuryAddress: treasuryAddress(),
    ownerId: owner._id,
    drivers: [driverA._id, driverB._id],
    members: [
      { userId: driverA._id, role: 'driver', joinedAt: new Date() },
      { userId: driverB._id, role: 'driver', joinedAt: new Date() },
    ],
    businessMetadata: {
      companyName: 'Bulk Verify Logistics',
      contactEmail: 'bulk-verify@example.com',
    },
  });

  const fleetEscrowIds: string[] = [];
  for (let index = 0; index < escrowCount; index += 1) {
    const driver = index % 2 === 0 ? driverA : driverB;
    const delivery = await Delivery.create({
      deliveryId: `BULK-DEL-${index}-${new Types.ObjectId().toHexString()}`,
      trackingNumber: `BULK-TRK-${index}-${new Types.ObjectId().toHexString()}`,
      driverId: driver._id.toString(),
      status: DeliveryStatus.FUNDED,
    });
    const escrow = await Escrow.create({
      delivery: delivery._id,
      status: EscrowStatus.LOCKED,
      lockStatus: EscrowStatus.LOCKED,
      amount: 100 + index,
      assetCode: 'XLM',
      asset: 'XLM',
      contractId: `CBULK${String(index).padStart(51, '0')}`,
      transactions: [
        {
          hash: `bulk-tx-${index}-${new Types.ObjectId().toHexString()}`,
          type: 'fund',
          ledger: 700 + index,
          recordedAt: new Date(),
        },
      ],
    });
    fleetEscrowIds.push(String(escrow._id));
  }

  const outsiderDelivery = await Delivery.create({
    deliveryId: `Outsider-DEL-${new Types.ObjectId().toHexString()}`,
    trackingNumber: `Outsider-TRK-${new Types.ObjectId().toHexString()}`,
    driverId: outsider._id.toString(),
    status: DeliveryStatus.FUNDED,
  });
  const outsiderEscrow = await Escrow.create({
    delivery: outsiderDelivery._id,
    status: EscrowStatus.RELEASED,
    lockStatus: EscrowStatus.RELEASED,
    amount: 999,
    assetCode: 'XLM',
    asset: 'XLM',
    contractId: `C${new Types.ObjectId().toHexString()}${new Types.ObjectId().toHexString()}`.slice(
      0,
      56,
    ),
    transactions: [
      {
        hash: `outsider-tx-${new Types.ObjectId().toHexString()}`,
        type: 'fund',
        ledger: 800,
        recordedAt: new Date(),
      },
    ],
  });

  return {
    owner,
    driverA,
    driverB,
    outsider,
    fleetId: String(fleet._id),
    fleetEscrowIds,
    outsiderEscrowId: String(outsiderEscrow._id),
  };
};

describe('GET /api/v1/fleets/:id/escrows/verify', () => {
  it('returns paginated verification summaries scoped to the fleet', async () => {
    const seeded = await seedFleetWithEscrows(3);
    const token = signToken(seeded.owner._id.toString());

    const pageOne = await request(testApp)
      .get(`/api/v1/fleets/${seeded.fleetId}/escrows/verify?page=1&limit=2`)
      .set('Authorization', `Bearer ${token}`);

    expect(pageOne.status).toBe(200);
    expect(pageOne.body.data.total).toBe(3);
    expect(pageOne.body.data.page).toBe(1);
    expect(pageOne.body.data.limit).toBe(2);
    expect(pageOne.body.data.totalPages).toBe(2);
    expect(pageOne.body.data.items).toHaveLength(2);

    for (const item of pageOne.body.data.items as Array<Record<string, unknown>>) {
      expect(seeded.fleetEscrowIds).toContain(item.escrow);
      expect(item.escrow).not.toBe(seeded.outsiderEscrowId);
      expect(item.status).toBe(EscrowStatus.LOCKED);
      expect(item.verified).toBe(true);
      expect(typeof item.ledger).toBe('number');
    }

    const pageTwo = await request(testApp)
      .get(`/api/v1/fleets/${seeded.fleetId}/escrows/verify?page=2&limit=2`)
      .set('Authorization', `Bearer ${token}`);

    expect(pageTwo.status).toBe(200);
    expect(pageTwo.body.data.items).toHaveLength(1);
    expect(pageTwo.body.data.items.map((item: { escrow: string }) => item.escrow)).not.toContain(
      seeded.outsiderEscrowId,
    );
  });

  it('clamps the batch size to BULK_ESCROW_VERIFY_MAX_BATCH', async () => {
    const seeded = await seedFleetWithEscrows(2);
    const token = signToken(seeded.owner._id.toString());

    const response = await request(testApp)
      .get(`/api/v1/fleets/${seeded.fleetId}/escrows/verify?limit=500`)
      .set('Authorization', `Bearer ${token}`);

    expect(response.status).toBe(200);
    expect(response.body.data.limit).toBeLessThanOrEqual(response.body.data.batchLimit);
    expect(response.body.data.batchLimit).toBeLessThanOrEqual(100);
  });

  it('reuses the proof cache across repeated bulk verification requests', async () => {
    const seeded = await seedFleetWithEscrows(2);
    const token = signToken(seeded.owner._id.toString());
    const repositorySpy = jest.spyOn(escrowProofRepository, 'findEventLogsByTransactionHashes');

    const first = await request(testApp)
      .get(`/api/v1/fleets/${seeded.fleetId}/escrows/verify`)
      .set('Authorization', `Bearer ${token}`);
    expect(first.status).toBe(200);
    expect(repositorySpy).toHaveBeenCalledTimes(2);

    const second = await request(testApp)
      .get(`/api/v1/fleets/${seeded.fleetId}/escrows/verify`)
      .set('Authorization', `Bearer ${token}`);
    expect(second.status).toBe(200);
    expect(repositorySpy).toHaveBeenCalledTimes(2);
  });

  it('allows fleet members and admins, and rejects non-members with 403', async () => {
    const seeded = await seedFleetWithEscrows(1);
    const memberToken = signToken(seeded.driverA._id.toString());
    const outsiderToken = signToken(seeded.outsider._id.toString());
    const admin = await createUser(UserRole.ADMIN);
    const adminToken = signToken(admin._id.toString());
    const stranger = await createUser(UserRole.ENTERPRISE);
    const strangerToken = signToken(stranger._id.toString());

    const member = await request(testApp)
      .get(`/api/v1/fleets/${seeded.fleetId}/escrows/verify`)
      .set('Authorization', `Bearer ${memberToken}`);
    expect(member.status).toBe(200);

    const adminResponse = await request(testApp)
      .get(`/api/v1/fleets/${seeded.fleetId}/escrows/verify`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminResponse.status).toBe(200);

    const outsider = await request(testApp)
      .get(`/api/v1/fleets/${seeded.fleetId}/escrows/verify`)
      .set('Authorization', `Bearer ${outsiderToken}`);
    expect(outsider.status).toBe(403);

    const otherEnterprise = await request(testApp)
      .get(`/api/v1/fleets/${seeded.fleetId}/escrows/verify`)
      .set('Authorization', `Bearer ${strangerToken}`);
    expect(otherEnterprise.status).toBe(403);

    const unauthenticated = await request(testApp).get(
      `/api/v1/fleets/${seeded.fleetId}/escrows/verify`,
    );
    expect(unauthenticated.status).toBe(401);
  });

  it('returns 400 for malformed ids and 404 for unknown fleets', async () => {
    const owner = await createUser(UserRole.ENTERPRISE);
    const token = signToken(owner._id.toString());

    const malformed = await request(testApp)
      .get('/api/v1/fleets/not-an-id/escrows/verify')
      .set('Authorization', `Bearer ${token}`);
    expect(malformed.status).toBe(400);

    const missing = await request(testApp)
      .get(`/api/v1/fleets/${new Types.ObjectId().toHexString()}/escrows/verify`)
      .set('Authorization', `Bearer ${token}`);
    expect(missing.status).toBe(404);
  });
});
