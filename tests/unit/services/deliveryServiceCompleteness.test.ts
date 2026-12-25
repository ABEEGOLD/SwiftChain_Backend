/**
 * Exhaustive unit tests for DeliveryService completion gating across all
 * delivery status transitions (#389).
 *
 * Covers:
 *  - Every valid path to COMPLETED with verified proof (manual photo upload,
 *    QR handoff verification, wallet-signature receipt, bundle attestation).
 *  - Every unproven / illegal transition to COMPLETED blocked with the exact
 *    error status code and exposed reason.
 *  - Admin override completion with required reason and AuditLog persistence.
 *  - Non-completion transitions (FUNDED, ASSIGNED, IN_PROGRESS, CANCELLED)
 *    remaining unaffected by the completion proof gate.
 */

import crypto from 'crypto';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Keypair } from '@stellar/stellar-sdk';
import { StatusCodes } from 'http-status-codes';
import Delivery, { DeliveryStatus, IDelivery } from '../../../src/models/Delivery';
import AuditLog from '../../../src/models/AuditLog';
import { DeliveryService } from '../../../src/services/delivery.service';
import { proofOfDeliveryService } from '../../../src/services/proofOfDeliveryService';
import { notificationService } from '../../../src/services/notificationService';
import { webhookService } from '../../../src/services/webhookService';
import {
  buildReceiptMessage,
  computeReceiptHash,
} from '../../../src/services/receiptConfirmationService';

jest.mock('../../../src/config/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

const ALL_STATUSES: DeliveryStatus[] = Object.values(DeliveryStatus);

const EXPECTED_ALLOWED_TRANSITIONS: Record<DeliveryStatus, DeliveryStatus[]> = {
  [DeliveryStatus.PENDING]: [
    DeliveryStatus.FUNDED,
    DeliveryStatus.ASSIGNED,
    DeliveryStatus.CANCELLED,
  ],
  [DeliveryStatus.FUNDED]: [DeliveryStatus.ASSIGNED, DeliveryStatus.CANCELLED],
  [DeliveryStatus.ASSIGNED]: [DeliveryStatus.IN_PROGRESS, DeliveryStatus.CANCELLED],
  [DeliveryStatus.IN_PROGRESS]: [DeliveryStatus.COMPLETED, DeliveryStatus.CANCELLED],
  [DeliveryStatus.COMPLETED]: [],
  [DeliveryStatus.CANCELLED]: [],
};

describe('DeliveryService completion-gating completeness (#389)', () => {
  let mongod: MongoMemoryServer;
  let service: DeliveryService;
  let notifySpy: jest.SpyInstance;
  let webhookSpy: jest.SpyInstance;

  const senderId = new Types.ObjectId();
  const adminId = new Types.ObjectId();

  const createDelivery = async (status: DeliveryStatus): Promise<IDelivery> =>
    Delivery.create({
      trackingNumber: `CMP-${new Types.ObjectId().toHexString().slice(-10)}`,
      status,
      sender: senderId,
      driverId: 'driver-1',
      customer: { name: 'Ada Lovelace', phone: '+2348000000000' },
      pickup: { address: '1 Origin Way' },
      dropoff: { address: '2 Destination Ave' },
      package: { description: 'Parcel', weight: 2 },
      deliveryFee: 25,
      escrowAmount: 100,
    });

  const attachManualPhotoProof = async (deliveryId: string): Promise<void> => {
    await Delivery.updateOne(
      { _id: deliveryId },
      {
        $set: {
          proofOfDelivery: {
            storageKey: `proof-of-delivery/${deliveryId}/door.jpg`,
            imageUrl: `https://cdn.example.com/proof-of-delivery/${deliveryId}/door.jpg`,
            storageDriver: 'local',
            mimeType: 'image/jpeg',
            sizeBytes: 2048,
            uploadedBy: 'driver-1',
            uploadedAt: new Date(),
            contentHash: crypto.createHash('sha256').update('photo').digest('hex'),
          },
        },
      },
    );
  };

  const attachVerifiedQrHandoff = async (deliveryId: string): Promise<void> => {
    await Delivery.updateOne(
      { _id: deliveryId },
      {
        $set: {
          handoffTokenHash: crypto.createHash('sha256').update('qr-token').digest('hex'),
          handoffTokenExpiresAt: new Date(Date.now() + 60_000),
          handoffTokenUsedAt: new Date(),
        },
      },
    );
  };

  const attachVerifiedWalletReceipt = async (deliveryId: string): Promise<void> => {
    const keypair = Keypair.random();
    const timestamp = new Date();
    const timestampIso = timestamp.toISOString();
    const message = buildReceiptMessage(deliveryId, timestampIso);
    const signature = keypair.sign(Buffer.from(message, 'utf8')).toString('base64');
    const receiptHash = computeReceiptHash({
      deliveryId,
      publicKey: keypair.publicKey(),
      message,
      signature,
      encoding: 'raw',
      timestampIso,
    });

    await Delivery.updateOne(
      { _id: deliveryId },
      {
        $set: {
          recipientReceipt: {
            publicKey: keypair.publicKey(),
            message,
            signature,
            encoding: 'raw',
            timestamp,
            verifiedAt: new Date(),
            receiptHash,
            onChainStatus: 'submitted',
            onChainTxHash: '0xreceipttx',
            onChainLedger: 12345,
          },
        },
      },
    );
  };

  const attachVerifiedBundleAttestation = async (
    deliveryId: string,
    verified: boolean,
  ): Promise<void> => {
    await Delivery.updateOne(
      { _id: deliveryId },
      {
        $set: {
          bundleAttestation: {
            bundleId: `bnd_${new Types.ObjectId().toHexString()}`,
            poolId: 'pool-1',
            bundleHash: crypto.createHash('sha256').update('bundle').digest('hex'),
            itemCount: 3,
            attestedAt: new Date(),
            verified,
            onChainStatus: verified ? 'submitted' : 'failed',
          },
        },
      },
    );
  };

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    service = new DeliveryService();
  }, 120_000);

  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  }, 30_000);

  beforeEach(() => {
    notifySpy = jest.spyOn(notificationService, 'notifyDeliveryTransition').mockResolvedValue([]);
    webhookSpy = jest.spyOn(webhookService, 'dispatchDeliveryEvent').mockResolvedValue(undefined);
  });

  afterEach(async () => {
    notifySpy.mockRestore();
    webhookSpy.mockRestore();
    await Promise.all([Delivery.deleteMany({}), AuditLog.deleteMany({})]);
  });

  // ── 1. Valid completion paths with verified proof ───────────────────────────

  describe('valid paths to COMPLETED with verified proof', () => {
    it('completes with manual photo proof-of-delivery', async () => {
      const delivery = await createDelivery(DeliveryStatus.IN_PROGRESS);
      const id = String(delivery._id);
      await attachManualPhotoProof(id);

      const updated = await service.updateStatus(id, DeliveryStatus.COMPLETED, {
        type: 'user',
        id: 'driver-1',
      });

      expect(updated.status).toBe(DeliveryStatus.COMPLETED);
      expect(notifySpy).toHaveBeenCalledTimes(1);
    });

    it('completes with verified QR handoff confirmation', async () => {
      const delivery = await createDelivery(DeliveryStatus.IN_PROGRESS);
      const id = String(delivery._id);
      await attachVerifiedQrHandoff(id);

      const updated = await service.updateStatus(id, DeliveryStatus.COMPLETED, {
        type: 'user',
        id: 'driver-1',
      });

      expect(updated.status).toBe(DeliveryStatus.COMPLETED);
    });

    it('completes with verified recipient wallet-signature receipt', async () => {
      const delivery = await createDelivery(DeliveryStatus.IN_PROGRESS);
      const id = String(delivery._id);
      await attachVerifiedWalletReceipt(id);

      const updated = await service.updateStatus(id, DeliveryStatus.COMPLETED, {
        type: 'user',
        id: 'driver-1',
      });

      expect(updated.status).toBe(DeliveryStatus.COMPLETED);
    });

    it('completes with verified pooled bundle attestation', async () => {
      const delivery = await createDelivery(DeliveryStatus.IN_PROGRESS);
      const id = String(delivery._id);
      await attachVerifiedBundleAttestation(id, true);

      const updated = await service.updateStatus(id, DeliveryStatus.COMPLETED, {
        type: 'user',
        id: 'driver-1',
      });

      expect(updated.status).toBe(DeliveryStatus.COMPLETED);
    });
  });

  // ── 2. Blocked unproven transitions to COMPLETED ────────────────────────────

  describe('unproven transitions to COMPLETED are blocked with explicit reason', () => {
    it('blocks IN_PROGRESS -> COMPLETED with 422 and exposes missing proof reason', async () => {
      const delivery = await createDelivery(DeliveryStatus.IN_PROGRESS);
      const id = String(delivery._id);

      await expect(service.updateStatus(id, DeliveryStatus.COMPLETED)).rejects.toMatchObject({
        statusCode: StatusCodes.UNPROCESSABLE_ENTITY,
        message: expect.stringMatching(/Reason:.*no verified proof/i),
      });

      const persisted = await Delivery.findById(id).lean();
      expect(persisted?.status).toBe(DeliveryStatus.IN_PROGRESS);
      expect(notifySpy).not.toHaveBeenCalled();
      expect(webhookSpy).not.toHaveBeenCalled();
    });

    it('blocks IN_PROGRESS -> COMPLETED with 422 when bundle attestation is unverified', async () => {
      const delivery = await createDelivery(DeliveryStatus.IN_PROGRESS);
      const id = String(delivery._id);
      await attachVerifiedBundleAttestation(id, false);

      await expect(service.updateStatus(id, DeliveryStatus.COMPLETED)).rejects.toMatchObject({
        statusCode: StatusCodes.UNPROCESSABLE_ENTITY,
        message: expect.stringMatching(/bundle attestation is unverified/i),
      });

      const persisted = await Delivery.findById(id).lean();
      expect(persisted?.status).toBe(DeliveryStatus.IN_PROGRESS);
    });

    it('blocks IN_PROGRESS -> COMPLETED with 422 when wallet receipt is unverified', async () => {
      const delivery = await createDelivery(DeliveryStatus.IN_PROGRESS);
      const id = String(delivery._id);
      await Delivery.updateOne(
        { _id: id },
        {
          $set: {
            recipientReceipt: {
              publicKey: Keypair.random().publicKey(),
              message: 'unverified',
              signature: 'bad',
              encoding: 'raw',
              timestamp: new Date(),
              receiptHash: '0'.repeat(64),
              onChainStatus: 'pending',
            },
          },
        },
      );

      await expect(service.updateStatus(id, DeliveryStatus.COMPLETED)).rejects.toMatchObject({
        statusCode: StatusCodes.UNPROCESSABLE_ENTITY,
        message: expect.stringMatching(/recipient wallet receipt signature has not been verified/i),
      });
    });

    it.each([
      DeliveryStatus.PENDING,
      DeliveryStatus.FUNDED,
      DeliveryStatus.ASSIGNED,
      DeliveryStatus.CANCELLED,
    ])(
      'rejects illegal transition %s -> COMPLETED with 400 even when proof exists',
      async (from) => {
        const delivery = await createDelivery(from);
        const id = String(delivery._id);
        await attachManualPhotoProof(id);

        await expect(service.updateStatus(id, DeliveryStatus.COMPLETED)).rejects.toMatchObject({
          statusCode: StatusCodes.BAD_REQUEST,
          message: expect.stringMatching(
            new RegExp(`Cannot transition a delivery from '${from}' to 'completed'`),
          ),
        });

        const persisted = await Delivery.findById(id).lean();
        expect(persisted?.status).toBe(from);
      },
    );

    it('rejects COMPLETED -> COMPLETED with 409 conflict', async () => {
      const delivery = await createDelivery(DeliveryStatus.COMPLETED);

      await expect(
        service.updateStatus(String(delivery._id), DeliveryStatus.COMPLETED),
      ).rejects.toMatchObject({
        statusCode: StatusCodes.CONFLICT,
        message: expect.stringMatching(/already in status/i),
      });
    });
  });

  // ── 3. Admin override completion with audit log & required reason ───────────

  describe('admin override completion', () => {
    it('allows admin to complete without proof when a valid reason is provided and writes AuditLog', async () => {
      const delivery = await createDelivery(DeliveryStatus.IN_PROGRESS);
      const id = String(delivery._id);

      const updated = await service.updateStatus(
        id,
        DeliveryStatus.COMPLETED,
        { type: 'user', id: adminId.toHexString() },
        {
          adminOverride: true,
          overrideReason: 'Recipient confirmed verbally via support ticket #991',
          actorRole: 'admin',
        },
      );

      expect(updated.status).toBe(DeliveryStatus.COMPLETED);
      expect(updated.completionOverride).toMatchObject({
        adminId: adminId.toHexString(),
        reason: 'Recipient confirmed verbally via support ticket #991',
      });

      const audit = await AuditLog.findOne({
        action: 'delivery.completion_override',
        targetId: delivery._id,
      }).lean();
      expect(audit).not.toBeNull();
      expect(audit?.meta).toMatchObject({
        deliveryId: id,
        adminId: adminId.toHexString(),
        reason: 'Recipient confirmed verbally via support ticket #991',
        fromStatus: DeliveryStatus.IN_PROGRESS,
        toStatus: DeliveryStatus.COMPLETED,
      });
    });

    it.each([undefined, '', '   '])(
      'rejects admin override with missing or blank reason (%p) with 400',
      async (overrideReason) => {
        const delivery = await createDelivery(DeliveryStatus.IN_PROGRESS);
        const id = String(delivery._id);

        await expect(
          service.updateStatus(
            id,
            DeliveryStatus.COMPLETED,
            { type: 'user', id: adminId.toHexString() },
            { adminOverride: true, overrideReason, actorRole: 'admin' },
          ),
        ).rejects.toMatchObject({
          statusCode: StatusCodes.BAD_REQUEST,
          message: expect.stringMatching(/reason is required/i),
        });

        expect((await Delivery.findById(id).lean())?.status).toBe(DeliveryStatus.IN_PROGRESS);
        expect(await AuditLog.countDocuments({ action: 'delivery.completion_override' })).toBe(0);
      },
    );

    it('rejects override attempt by a non-admin role with 403', async () => {
      const delivery = await createDelivery(DeliveryStatus.IN_PROGRESS);
      const id = String(delivery._id);

      await expect(
        service.updateStatus(
          id,
          DeliveryStatus.COMPLETED,
          { type: 'user', id: senderId.toHexString() },
          { adminOverride: true, overrideReason: 'Trying to bypass', actorRole: 'driver' },
        ),
      ).rejects.toMatchObject({
        statusCode: StatusCodes.FORBIDDEN,
        message: expect.stringMatching(/Only administrators/i),
      });

      expect((await Delivery.findById(id).lean())?.status).toBe(DeliveryStatus.IN_PROGRESS);
      expect(await AuditLog.countDocuments({ action: 'delivery.completion_override' })).toBe(0);
    });

    it('does not let admin override bypass illegal state transitions', async () => {
      const delivery = await createDelivery(DeliveryStatus.PENDING);

      await expect(
        service.updateStatus(
          String(delivery._id),
          DeliveryStatus.COMPLETED,
          { type: 'user', id: adminId.toHexString() },
          { adminOverride: true, overrideReason: 'Emergency', actorRole: 'admin' },
        ),
      ).rejects.toMatchObject({ statusCode: StatusCodes.BAD_REQUEST });
    });
  });

  // ── 4. Non-completion transitions unaffected by the proof gate ──────────────

  describe('non-completion statuses are unaffected by the proof gate', () => {
    const nonCompletionMatrix: Array<[DeliveryStatus, DeliveryStatus]> = [];
    for (const from of ALL_STATUSES) {
      for (const to of EXPECTED_ALLOWED_TRANSITIONS[from]) {
        if (to !== DeliveryStatus.COMPLETED) {
          nonCompletionMatrix.push([from, to]);
        }
      }
    }

    it.each(nonCompletionMatrix)(
      'allows %s -> %s without invoking the proof gate',
      async (from, to) => {
        const proofSpy = jest.spyOn(proofOfDeliveryService, 'assertProofOfDeliveryExists');
        const delivery = await createDelivery(from);

        const updated = await service.updateStatus(String(delivery._id), to);

        expect(updated.status).toBe(to);
        expect(proofSpy).not.toHaveBeenCalled();
        proofSpy.mockRestore();
      },
    );
  });

  // ── 5. Exhaustive state-matrix check for all disallowed transitions ─────────

  describe('exhaustive disallowed transition matrix', () => {
    const disallowedMatrix: Array<[DeliveryStatus, DeliveryStatus]> = [];
    for (const from of ALL_STATUSES) {
      for (const to of ALL_STATUSES) {
        if (from !== to && !EXPECTED_ALLOWED_TRANSITIONS[from].includes(to)) {
          disallowedMatrix.push([from, to]);
        }
      }
    }

    it.each(disallowedMatrix)('rejects %s -> %s with 400', async (from, to) => {
      const delivery = await createDelivery(from);

      await expect(service.updateStatus(String(delivery._id), to)).rejects.toMatchObject({
        statusCode: StatusCodes.BAD_REQUEST,
      });

      const persisted = await Delivery.findById(delivery._id).lean();
      expect(persisted?.status).toBe(from);
    });
  });
});
