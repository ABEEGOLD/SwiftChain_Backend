import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import User from '../../src/models/User';
import Delivery, { DeliveryStatus } from '../../src/models/Delivery';
import Fleet from '../../src/models/Fleet';
import { UserRole, UserStatus } from '../../src/interfaces/IUser';
import {
  ADMIN_EVENTS_ROOM,
  TypedSocketServer,
  canJoinAdminRoom,
  canJoinDeliveryRoom,
  deliveryRoom,
  emitContractEventToRooms,
  emitOrderedContractEventsToRooms,
} from '../../src/sockets/deliveryRooms';
import {
  ContractEventFrame,
  SOCKET_EVENT_CONTRACT_VERSION,
} from '../../src/sockets/eventContracts';

jest.mock('../../src/config/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

let mongoServer: MongoMemoryServer;

const createUser = async (
  role: UserRole = UserRole.USER,
  prefix = 'user',
): Promise<InstanceType<typeof User>> =>
  User.create({
    firstName: 'Test',
    lastName: 'User',
    email: `${prefix}-${Date.now()}-${Math.random()}@example.com`,
    password: 'Password123!',
    role,
    status: UserStatus.ACTIVE,
  });

describe('Per-Delivery Socket Rooms for On-Chain Events (Issue #398)', () => {
  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer.stop();
  });

  beforeEach(async () => {
    await Promise.all([User.deleteMany({}), Delivery.deleteMany({}), Fleet.deleteMany({})]);
  });

  describe('Room membership authorization', () => {
    it('allows participant, driver, fleet member, and admin; denies non-members', async () => {
      const sender = await createUser(UserRole.ENTERPRISE, 'sender');
      const recipient = await createUser(UserRole.USER, 'recipient');
      const driver = await createUser(UserRole.DRIVER, 'driver');
      const fleetOwner = await createUser(UserRole.ENTERPRISE, 'fleet-owner');
      const fleetMember = await createUser(UserRole.USER, 'fleet-member');
      const admin = await createUser(UserRole.ADMIN, 'admin');
      const stranger = await createUser(UserRole.USER, 'stranger');

      await Fleet.create({
        name: 'Swift Fleet',
        treasuryAddress: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
        ownerId: fleetOwner._id,
        drivers: [driver._id],
        members: [{ userId: fleetMember._id, role: 'viewer' }],
        businessMetadata: {
          companyName: 'Swift Logistics',
          contactEmail: 'fleet@example.com',
        },
      });

      const delivery = await Delivery.create({
        trackingNumber: `TRK-${Date.now()}`,
        sender: sender._id,
        recipient: recipient._id,
        driverId: driver._id.toString(),
        userId: sender._id.toString(),
        status: DeliveryStatus.IN_PROGRESS,
        pickupCoordinates: { lat: 10, lng: 20, address: 'Pickup' },
        dropoffCoordinates: { lat: 11, lng: 21, address: 'Dropoff' },
      });

      const dId = delivery._id.toString();

      expect(await canJoinDeliveryRoom(sender._id.toString(), dId)).toBe(true);
      expect(await canJoinDeliveryRoom(recipient._id.toString(), dId)).toBe(true);
      expect(await canJoinDeliveryRoom(driver._id.toString(), dId)).toBe(true);
      expect(await canJoinDeliveryRoom(fleetOwner._id.toString(), dId)).toBe(true);
      expect(await canJoinDeliveryRoom(fleetMember._id.toString(), dId)).toBe(true);
      expect(await canJoinDeliveryRoom(admin._id.toString(), dId)).toBe(true);

      expect(await canJoinDeliveryRoom(stranger._id.toString(), dId)).toBe(false);
      expect(await canJoinDeliveryRoom(undefined, dId)).toBe(false);
      expect(
        await canJoinDeliveryRoom(sender._id.toString(), new Types.ObjectId().toString()),
      ).toBe(false);

      expect(await canJoinAdminRoom(admin._id.toString())).toBe(true);
      expect(await canJoinAdminRoom(stranger._id.toString())).toBe(false);
      expect(await canJoinAdminRoom(undefined)).toBe(false);
    });
  });

  describe('Room-scoped fan-out and ledger ordering', () => {
    it('fans out events only to the target delivery room and admin channel in ledger order', () => {
      const deliveriesByRoom = new Map<
        string,
        Array<{ event: string; payload: ContractEventFrame }>
      >();

      const makeChain = (rooms: string[]) => ({
        to: (nextRoom: string) => makeChain([...rooms, nextRoom]),
        emit: (event: string, payload: ContractEventFrame) => {
          for (const r of rooms) {
            const list = deliveriesByRoom.get(r) ?? [];
            list.push({ event, payload });
            deliveriesByRoom.set(r, list);
          }
        },
      });

      const mockIo = {
        to: (room: string) => makeChain([room]),
      } as unknown as TypedSocketServer;

      const frameA: ContractEventFrame = {
        version: SOCKET_EVENT_CONTRACT_VERSION,
        eventId: 'evt-a',
        family: 'escrow',
        eventName: 'escrow_funded',
        deliveryId: 'delivery-1',
        occurredAt: '2026-01-01T00:00:00.000Z',
        proof: { ledger: 502, txHash: 'tx-502', contractId: 'C1' },
        confirmation: { confirmations: 1, requiredConfirmations: 2, verdict: 'pending' },
        payload: { deliveryId: 'delivery-1', amount: 100, asset: 'XLM' },
      };

      const frameB: ContractEventFrame = {
        version: SOCKET_EVENT_CONTRACT_VERSION,
        eventId: 'evt-b',
        family: 'delivery',
        eventName: 'delivery_created',
        deliveryId: 'delivery-1',
        occurredAt: '2026-01-01T00:00:00.000Z',
        proof: { ledger: 500, txHash: 'tx-500', contractId: 'C1' },
        confirmation: { confirmations: 2, requiredConfirmations: 2, verdict: 'confirmed' },
        payload: { delivery_id: 'delivery-1', contract_id: 'C1' },
      };

      const frameGlobal: ContractEventFrame = {
        version: SOCKET_EVENT_CONTRACT_VERSION,
        eventId: 'evt-global',
        family: 'reputation',
        eventName: 'reputation_increased',
        driverAddress: 'GDRIVER123',
        occurredAt: '2026-01-01T00:00:05.000Z',
        proof: { ledger: 503, txHash: 'tx-503', contractId: 'C1' },
        confirmation: { confirmations: 1, requiredConfirmations: 2, verdict: 'pending' },
        payload: { driverAddress: 'GDRIVER123', points: 5, ledgerSequence: 503 },
      };

      const count = emitOrderedContractEventsToRooms(mockIo, [frameA, frameB]);
      expect(count).toBe(2);
      expect(emitContractEventToRooms(mockIo, frameGlobal)).toBe(true);

      const d1Events = deliveriesByRoom.get(deliveryRoom('delivery-1')) ?? [];
      expect(d1Events.map((e) => e.payload.proof.ledger)).toEqual([500, 502]);

      const d2Events = deliveriesByRoom.get(deliveryRoom('delivery-2')) ?? [];
      expect(d2Events).toHaveLength(0);

      const adminEvents = deliveriesByRoom.get(ADMIN_EVENTS_ROOM) ?? [];
      expect(adminEvents.map((e) => e.payload.eventId)).toEqual(['evt-b', 'evt-a', 'evt-global']);
    });
  });
});
