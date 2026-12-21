/**
 * Unit tests for ProofOfDeliveryService.
 *
 * Persistence runs against a real in-process MongoDB so the stored proof
 * metadata and the escrow-release guard are checked against actual documents.
 * Only the storage driver is replaced, since it talks to local disk or S3.
 */

import crypto from 'crypto';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { StatusCodes } from 'http-status-codes';
import Delivery, { DeliveryStatus } from '../src/models/Delivery';
import ProofShare from '../src/models/ProofShare';
import env from '../src/config/env';
import {
  ProofOfDeliveryService,
  UploadProofOfDeliveryInput,
} from '../src/services/proofOfDeliveryService';

const mockUpload = jest.fn();

jest.mock('../src/services/storage.service', () => ({
  getStorageDriver: jest.fn(() => ({
    upload: mockUpload,
    getReadUrl: jest.fn(
      async (_key: string, _expiresInSeconds: number) => 'https://cdn.example.com/proof.jpg',
    ),
  })),
}));

jest.mock('../src/config/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

let mongoServer: MongoMemoryServer;
let service: ProofOfDeliveryService;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  service = new ProofOfDeliveryService();
}, 120_000);

beforeEach(() => {
  mockUpload.mockReset();
  mockUpload.mockImplementation(async (_buffer: Buffer, key: string) => ({
    key,
    url: `https://cdn.example.com/${key}`,
  }));
});

afterEach(async () => {
  await Delivery.deleteMany({});
  await ProofShare.deleteMany({});
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

const MAX_BYTES = env.PROOF_OF_DELIVERY_MAX_SIZE_MB * 1024 * 1024;

const createDelivery = async (
  overrides: Partial<{ driverId: string; status: DeliveryStatus }> = {},
): Promise<InstanceType<typeof Delivery>> => {
  return Delivery.create({
    driverId: overrides.driverId,
    status: overrides.status ?? DeliveryStatus.IN_PROGRESS,
    trackingNumber: `TRK-${new Types.ObjectId().toHexString().slice(-10)}`,
  });
};

const uploadInput = (
  deliveryId: string,
  overrides: Partial<{
    uploadedBy: string;
    mimeType: string;
    sizeBytes: number;
    originalName: string;
  }> = {},
): UploadProofOfDeliveryInput => ({
  deliveryId,
  uploadedBy: overrides.uploadedBy ?? 'driver-1',
  originalName: overrides.originalName ?? 'photo.jpg',
  mimeType: overrides.mimeType ?? 'image/jpeg',
  buffer: Buffer.from('image-bytes'),
  sizeBytes: overrides.sizeBytes ?? 1024,
});

/** Assert that a promise rejects with an AppError carrying the given status. */
const expectAppError = async (promise: Promise<unknown>, statusCode: number): Promise<void> => {
  await expect(promise).rejects.toMatchObject({ statusCode });
};

describe('ProofOfDeliveryService', () => {
  describe('MIME type allow-list', () => {
    it.each(['image/jpeg', 'image/png', 'image/webp'])('accepts %s uploads', async (mimeType) => {
      const delivery = await createDelivery({ driverId: 'driver-1' });

      const updated = await service.uploadProofOfDelivery(
        uploadInput(delivery.id, { mimeType, originalName: 'proof' }),
      );

      expect(updated.proofOfDelivery?.mimeType).toBe(mimeType);
      expect(mockUpload).toHaveBeenCalledTimes(1);
    });

    it.each(['image/gif', 'application/pdf', 'text/html', 'image/svg+xml'])(
      'rejects %s with 415',
      async (mimeType) => {
        const delivery = await createDelivery({ driverId: 'driver-1' });

        await expectAppError(
          service.uploadProofOfDelivery(uploadInput(delivery.id, { mimeType })),
          StatusCodes.UNSUPPORTED_MEDIA_TYPE,
        );
        expect(mockUpload).not.toHaveBeenCalled();
      },
    );
  });

  describe('size cap', () => {
    it('accepts a file exactly at the configured maximum', async () => {
      const delivery = await createDelivery({ driverId: 'driver-1' });

      const updated = await service.uploadProofOfDelivery(
        uploadInput(delivery.id, { sizeBytes: MAX_BYTES }),
      );

      expect(updated.proofOfDelivery?.sizeBytes).toBe(MAX_BYTES);
    });

    it('rejects a file one byte over the configured maximum with 413', async () => {
      const delivery = await createDelivery({ driverId: 'driver-1' });

      await expectAppError(
        service.uploadProofOfDelivery(uploadInput(delivery.id, { sizeBytes: MAX_BYTES + 1 })),
        StatusCodes.REQUEST_TOO_LONG,
      );
      expect(mockUpload).not.toHaveBeenCalled();
    });
  });

  describe('upload', () => {
    it('stores the file under a delivery-scoped key and persists proof metadata', async () => {
      const delivery = await createDelivery({ driverId: 'driver-1' });

      const updated = await service.uploadProofOfDelivery(
        uploadInput(delivery.id, { originalName: 'front-door.png', mimeType: 'image/png' }),
      );

      const expectedKey = `proof-of-delivery/${delivery.id}/front-door.png`;
      expect(mockUpload).toHaveBeenCalledWith(expect.any(Buffer), expectedKey, 'image/png');

      const persisted = await Delivery.findById(delivery.id).lean();
      expect(persisted?.proofOfDelivery).toMatchObject({
        storageKey: expectedKey,
        imageUrl: `https://cdn.example.com/${expectedKey}`,
        storageDriver: env.UPLOAD_STORAGE_DRIVER,
        mimeType: 'image/png',
        sizeBytes: 1024,
        uploadedBy: 'driver-1',
      });
      expect(persisted?.proofOfDelivery?.uploadedAt).toBeInstanceOf(Date);
      expect(updated.id).toBe(delivery.id);
    });

    it('replaces an existing proof when the driver uploads again', async () => {
      const delivery = await createDelivery({ driverId: 'driver-1' });
      await service.uploadProofOfDelivery(uploadInput(delivery.id, { originalName: 'first.jpg' }));

      await service.uploadProofOfDelivery(uploadInput(delivery.id, { originalName: 'second.jpg' }));

      const persisted = await Delivery.findById(delivery.id).lean();
      expect(persisted?.proofOfDelivery?.storageKey).toContain('second.jpg');
    });
  });

  describe('authorization', () => {
    it('rejects an uploader who is not the assigned driver with 403', async () => {
      const delivery = await createDelivery({ driverId: 'driver-1' });

      await expectAppError(
        service.uploadProofOfDelivery(uploadInput(delivery.id, { uploadedBy: 'driver-2' })),
        StatusCodes.FORBIDDEN,
      );
      expect(mockUpload).not.toHaveBeenCalled();
    });
  });

  describe('delivery state and lookup errors', () => {
    it.each([DeliveryStatus.COMPLETED, DeliveryStatus.CANCELLED])(
      'rejects uploads for a %s delivery with 409',
      async (status) => {
        const delivery = await createDelivery({ driverId: 'driver-1', status });

        await expectAppError(
          service.uploadProofOfDelivery(uploadInput(delivery.id)),
          StatusCodes.CONFLICT,
        );
      },
    );

    it('returns 400 for a malformed delivery id', async () => {
      await expectAppError(
        service.uploadProofOfDelivery(uploadInput('not-an-object-id')),
        StatusCodes.BAD_REQUEST,
      );
    });

    it('returns 404 when the delivery does not exist', async () => {
      await expectAppError(
        service.uploadProofOfDelivery(uploadInput(new Types.ObjectId().toHexString())),
        StatusCodes.NOT_FOUND,
      );
    });
  });

  describe('getProofOfDelivery', () => {
    it('returns null when no proof has been uploaded', async () => {
      const delivery = await createDelivery({ driverId: 'driver-1' });

      expect(await service.getProofOfDelivery(delivery.id)).toBeNull();
    });

    it('returns the stored proof record', async () => {
      const delivery = await createDelivery({ driverId: 'driver-1' });
      await service.uploadProofOfDelivery(uploadInput(delivery.id));

      const proof = await service.getProofOfDelivery(delivery.id);

      expect(proof?.uploadedBy).toBe('driver-1');
    });

    it('returns 400 for a malformed id and 404 for an unknown delivery', async () => {
      await expectAppError(service.getProofOfDelivery('bad-id'), StatusCodes.BAD_REQUEST);
      await expectAppError(
        service.getProofOfDelivery(new Types.ObjectId().toHexString()),
        StatusCodes.NOT_FOUND,
      );
    });
  });

  describe('public proof sharing', () => {
    const participant = { id: 'driver-1', role: 'driver' };

    const issueShare = async (
      deliveryId: string,
    ): Promise<{ shareId: string; deliveryId: string; expires: string; signature: string }> => {
      const link = await service.issueProofShareLink(deliveryId, participant);
      const url = new URL(link.url);
      return {
        shareId: url.pathname.split('/').pop()!,
        deliveryId: url.searchParams.get('deliveryId')!,
        expires: url.searchParams.get('expires')!,
        signature: url.searchParams.get('signature')!,
      };
    };

    it('issues a public link that returns the database-backed verified proof', async () => {
      const delivery = await createDelivery({ driverId: 'driver-1' });
      const updated = await service.uploadProofOfDelivery(uploadInput(delivery.id));

      const link = await issueShare(delivery.id);
      const sharedProof = await service.getSharedProof(link);

      expect(sharedProof).toMatchObject({
        deliveryId: delivery.id,
        contentHash: updated.proofOfDelivery?.contentHash,
        payload: { deliveryId: delivery.id, photoHash: updated.proofOfDelivery?.contentHash },
      });
    });

    it('rejects tampered signatures and expired links', async () => {
      const delivery = await createDelivery({ driverId: 'driver-1' });
      await service.uploadProofOfDelivery(uploadInput(delivery.id));
      const link = await issueShare(delivery.id);

      await expectAppError(
        service.getSharedProof({ ...link, signature: `${link.signature.slice(0, -1)}0` }),
        StatusCodes.NOT_FOUND,
      );
      await ProofShare.updateOne({ shareId: link.shareId }, { $set: { expiresAt: new Date(0) } });
      const expiredSignature = crypto
        .createHmac('sha256', env.POD_ATTESTATION_SECRET)
        .update(`${link.shareId}.${link.deliveryId}.0`)
        .digest('hex');
      await expectAppError(
        service.getSharedProof({ ...link, expires: '0', signature: expiredSignature }),
        StatusCodes.GONE,
      );
    });

    it('revokes an issued link and enforces participant authorization', async () => {
      const delivery = await createDelivery({ driverId: 'driver-1' });
      await service.uploadProofOfDelivery(uploadInput(delivery.id));
      const link = await issueShare(delivery.id);

      await expectAppError(
        service.revokeProofShareLink(delivery.id, link.shareId, { id: 'outsider', role: 'user' }),
        StatusCodes.FORBIDDEN,
      );
      await service.revokeProofShareLink(delivery.id, link.shareId, participant);
      await expectAppError(service.getSharedProof(link), StatusCodes.GONE);
    });

    it('allows admins and enforces the per-delivery issuance quota', async () => {
      const delivery = await createDelivery({ driverId: 'driver-1' });
      await service.uploadProofOfDelivery(uploadInput(delivery.id));
      await service.issueProofShareLink(delivery.id, { id: 'admin-1', role: 'admin' });

      for (let count = 1; count < env.POD_SHARE_MAX_LINKS_PER_DELIVERY; count += 1) {
        await service.issueProofShareLink(delivery.id, participant);
      }
      await expectAppError(
        service.issueProofShareLink(delivery.id, participant),
        StatusCodes.TOO_MANY_REQUESTS,
      );
    });
  });

  describe('assertProofOfDeliveryExists (escrow release guard)', () => {
    it('passes when proof of delivery is on record', async () => {
      const delivery = await createDelivery({ driverId: 'driver-1' });
      await service.uploadProofOfDelivery(uploadInput(delivery.id));

      await expect(service.assertProofOfDeliveryExists(delivery.id)).resolves.toBeUndefined();
    });

    it('throws 422 when no proof has been uploaded', async () => {
      const delivery = await createDelivery({ driverId: 'driver-1' });

      await expectAppError(
        service.assertProofOfDeliveryExists(delivery.id),
        StatusCodes.UNPROCESSABLE_ENTITY,
      );
    });

    it('throws 422 when the delivery does not exist', async () => {
      await expectAppError(
        service.assertProofOfDeliveryExists(new Types.ObjectId().toHexString()),
        StatusCodes.UNPROCESSABLE_ENTITY,
      );
    });

    it('throws 400 for a malformed id', async () => {
      await expectAppError(
        service.assertProofOfDeliveryExists('not-valid'),
        StatusCodes.BAD_REQUEST,
      );
    });
  });
});
