import { createServer } from 'http';
import {
  emitEscrowLifecycle,
  initializeSocketServer,
  shutdownSocketServer,
} from '../src/sockets/connectionHandler';
import { EscrowLifecycleSocketPayload } from '../src/sockets/socket.types';

describe('escrow lifecycle socket events', () => {
  let io: ReturnType<typeof initializeSocketServer>;
  let roomEmit: jest.Mock;
  let roomSpy: jest.SpyInstance;

  beforeAll(async () => {
    const httpServer = createServer();
    await new Promise<void>((resolve) => httpServer.listen(0, resolve));
    io = initializeSocketServer(httpServer);
  });

  beforeEach(() => {
    roomEmit = jest.fn();
    roomSpy = jest.spyOn(io, 'to').mockReturnValue({
      emit: roomEmit,
    } as unknown as ReturnType<typeof io.to>);
  });

  afterEach(() => {
    roomSpy.mockRestore();
  });

  afterAll(async () => {
    await shutdownSocketServer(io);
  });

  it.each([
    ['locked', 'escrow_locked'],
    ['released', 'escrow_released'],
  ] as const)('sends %s only to the delivery and participant rooms', async (status, event) => {
    const payload: EscrowLifecycleSocketPayload = {
      deliveryId: 'delivery-1',
      escrowId: 'escrow-1',
      status,
      proof: { ledger: 123, transactionHash: 'a'.repeat(64), confirmationCount: 3 },
      stale: false,
    };

    emitEscrowLifecycle('delivery-1', ['user-1', 'user-2', 'user-1'], payload);

    expect(roomSpy.mock.calls.map(([room]) => room)).toEqual([
      'delivery:delivery-1',
      'notifications:user-1',
      'notifications:user-2',
    ]);
    expect(roomEmit).toHaveBeenCalledTimes(3);
    expect(roomEmit).toHaveBeenNthCalledWith(1, event, payload);
    expect(roomEmit).toHaveBeenNthCalledWith(2, event, payload);
    expect(roomEmit).toHaveBeenNthCalledWith(3, event, payload);
  });
});
