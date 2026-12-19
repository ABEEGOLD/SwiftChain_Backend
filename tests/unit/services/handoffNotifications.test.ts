import { Types } from 'mongoose';
import { NotificationService } from '../../../src/services/notificationService';
import { NotificationEvent } from '../../../src/models/NotificationPreference';
import { NotificationStatus } from '../../../src/models/Notification';
import { IDelivery } from '../../../src/models/Delivery';

jest.mock('../../../src/models/Fleet', () => ({
  __esModule: true,
  default: {
    find: jest.fn(() => ({
      select: jest.fn().mockResolvedValue([]),
    })),
  },
}));

describe('handoff notification recipients and payload', () => {
  it('notifies customer, fleet, and driver with verification references', async () => {
    const sender = new Types.ObjectId();
    const recipient = new Types.ObjectId();
    const driver = new Types.ObjectId();
    const delivery = {
      _id: new Types.ObjectId(),
      sender,
      recipient,
      userId: recipient.toString(),
      driverId: driver.toString(),
      trackingNumber: 'TRK-HANDOFF-1',
      handoffTokenHash: 'handoff-hash',
      handoffTokenUsedAt: new Date('2026-12-19T15:51:37.532Z'),
      proofOfDelivery: {
        contentHash: 'proof-content-hash',
      },
    } as unknown as IDelivery;

    const created: Array<Record<string, unknown>> = [];
    const preferenceRepository = {
      findOrCreateByUserId: jest.fn(async (userId: Types.ObjectId | string) => ({
        user: new Types.ObjectId(String(userId)),
        pushEnabled: true,
        enabledEvents: [
          NotificationEvent.HANDOFF_VERIFIED,
          NotificationEvent.HANDOFF_FAILED,
        ],
        devices: [{ token: `token-${String(userId)}`, platform: 'web', lastSeenAt: new Date() }],
      })),
      pruneTokens: jest.fn().mockResolvedValue(0),
    };
    const notificationRepository = {
      create: jest.fn(async (input: Record<string, unknown>) => {
        created.push(input);
        return input;
      }),
    };
    const pushProvider = {
      send: jest.fn().mockResolvedValue({
        acceptedCount: 1,
        rejectedCount: 0,
        invalidTokens: [],
      }),
    };

    const service = new NotificationService(
      preferenceRepository as never,
      notificationRepository as never,
      pushProvider as never,
    );

    const notifications = await service.notifyHandoffVerified(delivery);

    expect(notifications).toHaveLength(3);
    expect(created).toHaveLength(3);
    expect(created.every((item) => item.event === NotificationEvent.HANDOFF_VERIFIED)).toBe(true);
    expect(created.every((item) => item.status === NotificationStatus.SENT)).toBe(true);
    expect(created[0].data).toEqual(
      expect.objectContaining({
        deliveryId: String(delivery._id),
        outcome: 'verified',
        proofReference: 'proof-content-hash',
        handoffTokenHash: 'handoff-hash',
      }),
    );
  });

  it('includes the failure reason and failed outcome in the payload', async () => {
    const recipient = new Types.ObjectId();
    const delivery = {
      _id: new Types.ObjectId(),
      recipient,
      trackingNumber: 'TRK-HANDOFF-2',
      handoffTokenHash: 'handoff-hash-2',
    } as unknown as IDelivery;
    const created: Array<Record<string, unknown>> = [];

    const service = new NotificationService(
      {
        findOrCreateByUserId: jest.fn().mockResolvedValue({
          pushEnabled: true,
          enabledEvents: [NotificationEvent.HANDOFF_FAILED],
          devices: [{ token: 'token', platform: 'web', lastSeenAt: new Date() }],
        }),
        pruneTokens: jest.fn().mockResolvedValue(0),
      } as never,
      {
        create: jest.fn(async (input: Record<string, unknown>) => {
          created.push(input);
          return input;
        }),
      } as never,
      {
        send: jest.fn().mockResolvedValue({
          acceptedCount: 1,
          rejectedCount: 0,
          invalidTokens: [],
        }),
      } as never,
    );

    await service.notifyHandoffFailed(delivery, 'QR token has expired');

    expect(created).toHaveLength(1);
    expect(created[0].data).toEqual(
      expect.objectContaining({
        outcome: 'failed',
        reason: 'QR token has expired',
        proofReference: 'handoff-hash-2',
      }),
    );
  });
});
