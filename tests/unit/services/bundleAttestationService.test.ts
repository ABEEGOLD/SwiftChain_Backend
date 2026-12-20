/**
 * Unit tests for BundleAttestationService (#390).
 *
 * Exercises single-tx bundle submission, deterministic hash integrity, item
 * tampering, item reordering, signature tampering, duplicate rejection, and
 * pooled delivery completion gating.
 */

import crypto from 'crypto';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { StatusCodes } from 'http-status-codes';
import Delivery, { DeliveryStatus, IDelivery } from '../../../src/models/Delivery';
import BundleAttestation, { IBundleAttestation } from '../../../src/models/BundleAttestation';
import AuditLog from '../../../src/models/AuditLog';
import {
  BundleAttestationService,
  verifyBundleIntegrity,
} from '../../../src/services/bundleAttestationService';
import { proofOfDeliveryService } from '../../../src/services/proofOfDeliveryService';

jest.mock('../../../src/config/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

const sha256 = (value: string): string => crypto.createHash('sha256').update(value).digest('hex');

describe('BundleAttestationService (#390)', () => {
  let mongod: MongoMemoryServer;
  let service: BundleAttestationService;
  const mockSubmitter = jest.fn();

  const createDelivery = async (): Promise<IDelivery> =>
    Delivery.create({
      trackingNumber: `BND-${new Types.ObjectId().toHexString().slice(-10)}`,
      status: DeliveryStatus.IN_PROGRESS,
      driverId: 'driver-1',
    });

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    service = new BundleAttestationService(mockSubmitter);
  }, 120_000);

  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  }, 30_000);

  beforeEach(() => {
    mockSubmitter.mockReset();
    mockSubmitter.mockResolvedValue({
      status: 'submitted',
      txHash: '0xbundle123tx',
      ledger: 777001,
    });
  });

  afterEach(async () => {
    await Promise.all([
      BundleAttestation.deleteMany({}),
      Delivery.deleteMany({}),
      AuditLog.deleteMany({}),
    ]);
  });

  it('attests multiple proof items in one on-chain transaction and stamps covered deliveries', async () => {
    const d1 = await createDelivery();
    const d2 = await createDelivery();

    const bundle = await service.attestBundle({
      poolId: 'pool-lagos-1',
      items: [
        {
          itemId: 'item-1',
          deliveryId: String(d1._id),
          contentHash: sha256('photo-1'),
          kind: 'photo',
          label: 'Stop 1 drop-off',
        },
        {
          itemId: 'item-2',
          deliveryId: String(d2._id),
          contentHash: sha256('photo-2'),
          kind: 'handoff_qr',
          label: 'Stop 2 QR handoff',
        },
      ],
      metadata: { batch: 'morning-route' },
    });

    expect(mockSubmitter).toHaveBeenCalledTimes(1);
    expect(mockSubmitter).toHaveBeenCalledWith(
      expect.objectContaining({
        bundleId: bundle.bundleId,
        poolId: 'pool-lagos-1',
        itemCount: 2,
        bundleHash: bundle.bundleHash,
      }),
    );
    expect(bundle.onChainStatus).toBe('submitted');
    expect(bundle.onChainTxHash).toBe('0xbundle123tx');

    const verification = await service.verifyBundle(bundle.bundleId);
    expect(verification.valid).toBe(true);
    expect(verification.listIntact).toBe(true);
    expect(verification.allItemsVerified).toBe(true);
    expect(verification.signatureValid).toBe(true);
    expect(verification.items.every((item) => item.status === 'verified')).toBe(true);

    // Pooled deliveries now pass the completion proof gate.
    await expect(
      proofOfDeliveryService.assertProofOfDeliveryExists(String(d1._id)),
    ).resolves.toBeUndefined();
    await expect(
      proofOfDeliveryService.assertProofOfDeliveryExists(String(d2._id)),
    ).resolves.toBeUndefined();
    await expect(service.assertBundleAttestedForDelivery(String(d1._id))).resolves.toMatchObject({
      valid: true,
    });
  });

  it('detects tampering of a single item contentHash and rejects completion gating', async () => {
    const d1 = await createDelivery();
    const bundle = await service.attestBundle({
      poolId: 'pool-tamper',
      items: [
        {
          itemId: 'item-1',
          deliveryId: String(d1._id),
          contentHash: sha256('orig-1'),
          kind: 'photo',
        },
        {
          itemId: 'item-2',
          deliveryId: String(d1._id),
          contentHash: sha256('orig-2'),
          kind: 'document',
        },
      ],
    });

    await BundleAttestation.updateOne(
      { bundleId: bundle.bundleId },
      { $set: { 'items.1.contentHash': sha256('tampered-2') } },
    );

    const verification = await service.verifyBundle(bundle.bundleId);
    expect(verification.valid).toBe(false);
    expect(verification.allItemsVerified).toBe(false);
    expect(verification.items[0].status).toBe('verified');
    expect(verification.items[1].status).toBe('tampered');

    await expect(service.assertBundleAttestedForDelivery(String(d1._id))).rejects.toMatchObject({
      statusCode: StatusCodes.UNPROCESSABLE_ENTITY,
    });
  });

  it('detects item reordering / list mutation', async () => {
    const bundle = await service.attestBundle({
      items: [
        { itemId: 'first', contentHash: sha256('a'), kind: 'photo' },
        { itemId: 'second', contentHash: sha256('b'), kind: 'photo' },
      ],
    });

    const swapped = bundle.toObject() as unknown as IBundleAttestation;
    swapped.items = [swapped.items[1], swapped.items[0]];

    const verification = verifyBundleIntegrity(swapped);
    expect(verification.valid).toBe(false);
    expect(verification.listIntact).toBe(false);
    expect(verification.items.some((item) => item.status === 'order_mismatch')).toBe(true);
  });

  it('detects a tampered bundle attestation signature', async () => {
    const bundle = await service.attestBundle({
      items: [{ itemId: 'only', contentHash: sha256('payload'), kind: 'photo' }],
    });

    await BundleAttestation.updateOne(
      { bundleId: bundle.bundleId },
      { $set: { signature: 'f'.repeat(64) } },
    );

    const verification = await service.verifyBundle(bundle.bundleId);
    expect(verification.valid).toBe(false);
    expect(verification.signatureValid).toBe(false);
  });

  it('rejects duplicate itemIds and invalid SHA-256 hashes with 400', async () => {
    await expect(
      service.attestBundle({
        items: [
          { itemId: 'dup', contentHash: sha256('a'), kind: 'photo' },
          { itemId: 'dup', contentHash: sha256('b'), kind: 'photo' },
        ],
      }),
    ).rejects.toMatchObject({ statusCode: StatusCodes.BAD_REQUEST });

    await expect(
      service.attestBundle({
        items: [{ itemId: 'bad', contentHash: 'not-a-sha256', kind: 'photo' }],
      }),
    ).rejects.toMatchObject({ statusCode: StatusCodes.BAD_REQUEST });
  });

  it('returns 404 when a referenced delivery does not exist', async () => {
    await expect(
      service.attestBundle({
        items: [
          {
            itemId: 'item-1',
            deliveryId: new Types.ObjectId().toHexString(),
            contentHash: sha256('a'),
            kind: 'photo',
          },
        ],
      }),
    ).rejects.toMatchObject({ statusCode: StatusCodes.NOT_FOUND });
  });

  it('marks bundle attestation unverified when single-tx on-chain submission fails', async () => {
    const d1 = await createDelivery();
    mockSubmitter.mockRejectedValueOnce(new Error('Network timeout'));

    const bundle = await service.attestBundle({
      items: [
        { itemId: 'item-1', deliveryId: String(d1._id), contentHash: sha256('a'), kind: 'photo' },
      ],
    });

    expect(bundle.onChainStatus).toBe('failed');
    expect(bundle.onChainError).toContain('Network timeout');

    const persisted = await Delivery.findById(d1._id).lean();
    expect(persisted?.bundleAttestation?.verified).toBe(false);
    await expect(
      proofOfDeliveryService.assertProofOfDeliveryExists(String(d1._id)),
    ).rejects.toMatchObject({
      statusCode: StatusCodes.UNPROCESSABLE_ENTITY,
    });
  });
});
