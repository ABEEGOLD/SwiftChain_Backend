import http from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import jwt from 'jsonwebtoken';
import User from '../../src/models/User';
import Delivery, { DeliveryStatus } from '../../src/models/Delivery';
import { UserRole, UserStatus } from '../../src/interfaces/IUser';
import {
  emitContractEvent,
  emitContractEventUpdated,
  emitOrderedContractEvents,
  initializeSocketServer,
  shutdownSocketServer,
} from '../../src/sockets/connectionHandler';
import { ADMIN_EVENTS_ROOM, deliveryRoom } from '../../src/sockets/deliveryRooms';
import {
  ContractEventFrame,
  ContractSocketEventName,
  SOCKET_EVENT_CONTRACT_VERSION,
} from '../../src/sockets/eventContracts';
import { TypedSocket } from '../../src/sockets/socket.types';
import { eventFeedService } from '../../src/services/eventFeedService';

jest.mock('../../src/config/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

const JWT_SECRET = process.env.JWT_SECRET || 'test-secret-key-16chars';

describe('Live Soroban Contract-Event Feed over WebSocket (Issue #397)', () => {
  let mongoServer: MongoMemoryServer;
  let httpServer: http.Server;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer.stop();
  });

  beforeEach(async () => {
    process.env.JWT_SECRET = JWT_SECRET;
    eventFeedService.clear();
    await Promise.all([User.deleteMany({}), Delivery.deleteMany({})]);
    httpServer = http.createServer();
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => {
      if (httpServer.listening) {
        httpServer.close(() => resolve());
      } else {
        resolve();
      }
    });
  });

  it('safely drops emits when socket server is not initialized', () => {
    const frame: ContractEventFrame = {
      version: SOCKET_EVENT_CONTRACT_VERSION,
      eventId: 'evt-uninit',
      family: 'escrow',
      eventName: 'escrow_funded',
      deliveryId: 'delivery-1',
      occurredAt: '2026-01-01T00:00:00.000Z',
      proof: { ledger: 10, txHash: 'tx-10' },
      confirmation: { confirmations: 1, requiredConfirmations: 2, verdict: 'pending' },
      payload: { deliveryId: 'delivery-1', amount: 10, asset: 'XLM' },
    };

    expect(emitContractEvent(frame)).toBe(false);
    expect(emitOrderedContractEvents([frame])).toBe(0);
    expect(
      emitContractEventUpdated({
        version: SOCKET_EVENT_CONTRACT_VERSION,
        eventId: 'evt-uninit',
        family: 'escrow',
        eventName: 'escrow_funded',
        deliveryId: 'delivery-1',
        proof: { ledger: 10, txHash: 'tx-10' },
        confirmation: { confirmations: 2, requiredConfirmations: 2, verdict: 'confirmed' },
        updatedAt: '2026-01-01T00:00:05.000Z',
      }),
    ).toBe(false);
  });

  it('streams contract_event and contract_event_updated to authorized rooms and excludes unauthorized users', async () => {
    const sender = await User.create({
      firstName: 'Sender',
      lastName: 'User',
      email: `sender-${Date.now()}@example.com`,
      password: 'Password123!',
      role: UserRole.ENTERPRISE,
      status: UserStatus.ACTIVE,
    });
    const stranger = await User.create({
      firstName: 'Stranger',
      lastName: 'User',
      email: `stranger-${Date.now()}@example.com`,
      password: 'Password123!',
      role: UserRole.USER,
      status: UserStatus.ACTIVE,
    });
    const admin = await User.create({
      firstName: 'Admin',
      lastName: 'User',
      email: `admin-${Date.now()}@example.com`,
      password: 'Password123!',
      role: UserRole.ADMIN,
      status: UserStatus.ACTIVE,
    });

    const delivery = await Delivery.create({
      trackingNumber: `TRK-${Date.now()}`,
      sender: sender._id,
      recipient: sender._id,
      userId: sender._id.toString(),
      status: DeliveryStatus.IN_PROGRESS,
      pickupCoordinates: { lat: 10, lng: 20, address: 'Pickup' },
      dropoffCoordinates: { lat: 11, lng: 21, address: 'Dropoff' },
    });

    const dId = delivery._id.toString();
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
    const io = initializeSocketServer(httpServer);

    try {
      const emittedToRooms: Array<{ room: string; event: string; payload: unknown }> = [];
      const originalTo = io.to.bind(io);
      jest.spyOn(io, 'to').mockImplementation((room: string | string[]) => {
        const rooms = Array.isArray(room) ? room : [room];
        const chain = originalTo(room);
        return {
          ...chain,
          to: (nextRoom: string | string[]) => {
            const nextRooms = [...rooms, ...(Array.isArray(nextRoom) ? nextRoom : [nextRoom])];
            return {
              ...chain,
              emit: (event: string, payload: unknown) => {
                for (const r of nextRooms) {
                  emittedToRooms.push({ room: r, event, payload });
                }
                return true;
              },
            };
          },
          emit: (event: string, payload: unknown) => {
            for (const r of rooms) {
              emittedToRooms.push({ room: r, event, payload });
            }
            return true;
          },
        } as ReturnType<typeof io.to>;
      });

      // Verify join_room authorization directly via connection handler
      const joinHandlers: Record<string, (room: string) => Promise<void>> = {};
      const joinedRoomsByUser: Record<string, Set<string>> = {};
      const deniedUsers: string[] = [];

      const simulateJoin = async (userId: string | undefined, room: string) => {
        const joined = new Set<string>();
        if (userId) joinedRoomsByUser[userId] = joined;
        const fakeSocket = {
          id: `sock-${userId ?? 'anon'}`,
          data: {
            userId,
            connectedAt: Date.now(),
          },
          handshake: {
            auth: userId
              ? { token: `Bearer ${jwt.sign({ userId }, JWT_SECRET, { expiresIn: '1h' })}` }
              : {},
            query: {},
          },
          rooms: joined,
          join: (r: string) => joined.add(r),
          leave: (r: string) => joined.delete(r),
          on: (ev: string, fn: (arg: string) => Promise<void>) => {
            if (ev === 'join_room') joinHandlers[ev] = fn;
          },
          emit: (ev: string) => {
            if (ev === 'chat_error') deniedUsers.push(userId ?? 'anon');
          },
        };

        for (const listener of io.listeners('connection')) {
          listener(fakeSocket as unknown as TypedSocket);
        }
        if (joinHandlers['join_room']) {
          await joinHandlers['join_room'](room);
        }
      };

      await simulateJoin(sender._id.toString(), deliveryRoom(dId));
      await simulateJoin(stranger._id.toString(), deliveryRoom(dId));
      await simulateJoin(admin._id.toString(), ADMIN_EVENTS_ROOM);
      await simulateJoin(stranger._id.toString(), ADMIN_EVENTS_ROOM);

      expect(joinedRoomsByUser[sender._id.toString()].has(deliveryRoom(dId))).toBe(true);
      expect(joinedRoomsByUser[stranger._id.toString()].has(deliveryRoom(dId))).toBe(false);
      expect(joinedRoomsByUser[admin._id.toString()].has(ADMIN_EVENTS_ROOM)).toBe(true);
      expect(joinedRoomsByUser[stranger._id.toString()].has(ADMIN_EVENTS_ROOM)).toBe(false);
      expect(deniedUsers).toContain(stranger._id.toString());

      // Publish via EventFeedService (wired by initializeSocketServer) and verify emission + ledger ordering
      eventFeedService.publishBatch([
        {
          family: 'delivery',
          eventName: 'delivery_status_updated',
          deliveryId: dId,
          proof: { ledger: 902, txHash: 'tx-902', contractId: 'C1' },
          payload: { delivery_id: dId, status: DeliveryStatus.COMPLETED },
        },
        {
          family: 'escrow',
          eventName: 'escrow_funded',
          deliveryId: dId,
          proof: { ledger: 901, txHash: 'tx-901', contractId: 'C1' },
          payload: { deliveryId: dId, amount: 120, asset: 'XLM' },
        },
      ]);

      // Advance ledger to confirm both events
      eventFeedService.advanceLedger(903);

      const deliveryRoomEmits = emittedToRooms.filter((e) => e.room === deliveryRoom(dId));
      const initialFrames = deliveryRoomEmits
        .filter((e) => e.event === ContractSocketEventName.CONTRACT_EVENT)
        .map((e) => e.payload as ContractEventFrame);

      expect(initialFrames.map((f) => f.proof.ledger)).toEqual([901, 902]);
      expect(initialFrames.every((f) => f.version === SOCKET_EVENT_CONTRACT_VERSION)).toBe(true);

      const updatedFrames = deliveryRoomEmits.filter(
        (e) => e.event === ContractSocketEventName.CONTRACT_EVENT_UPDATED,
      );
      expect(updatedFrames).toHaveLength(2);
    } finally {
      await shutdownSocketServer(io);
    }
  });
});
