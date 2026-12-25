/**
 * Driver handoff confirmation (issue #379): capture, validation, binding
 * into the proof completion payload/attestation hash, and participant reads.
 */

import crypto from 'crypto';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { StatusCodes } from 'http-status-codes';
import Delivery, { DeliveryStatus } from '../src/models/Delivery';
import {
  DriverHandoffService,
  buildCompletionAttestation,
} from '../src/services/driverHandoffService';
import { ProofOfDeliveryService } from '../src/services/proofOfDeliveryService';

const mockUpload = jest.fn();

jest.mock('../src/services/storage.service', () => ({
  getStorageDriver: jest.fn(() => ({ upload: mockUpload })),
}));

jest.mock('../src/config/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

const NOW = new Date('2026-12-20T09:00:00.000Z');
const CAPTURED_AT = '2026-12-20T08:59:30.000Z';
const LOCATION = { latitude: 6.5244, longitude: 3.3792 };

let mongoServer: MongoMemoryServer;
let service: DriverHandoffService;
let proofService: ProofOfDeliveryService;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  service = new DriverHandoffService(() => new Date(NOW));
  proofService = new ProofOfDeliveryService();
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
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

const createDelivery = async (
  overrides: Partial<{ driverId: string; status: DeliveryStatus }> = {},
): Promise<InstanceType<typeof Delivery>> =>
  Delivery.create({
    driverId: overrides.driverId ?? 'driver-1',
    userId: 'customer-1',
    sender: new Types.ObjectId(),
    recipient: new Types.ObjectId(),
    status: overrides.status ?? DeliveryStatus.IN_PROGRESS,
    trackingNumber: `TRK-${new Types.ObjectId().toHexString().slice(-10)}`,
  });

const captureInput = (
  deliveryId: string,
  overrides: Record<string, unknown> = {},
): Parameters<DriverHandoffService['captureHandoffConfirmation']>[0] => ({
  deliveryId,
  driverId: 'driver-1',
  role: 'driver',
  ...LOCATION,
  capturedAt: CAPTURED_AT,
  ...overrides,
});

const expectAppError = async (promise: Promise<unknown>, statusCode: number): Promise<void> => {
  await expect(promise).rejects.toMatchObject({ statusCode });
};

describe('captureHandoffConfirmation', () => {
  it('stores the validated location + timestamp on the delivery', async () => {
    const delivery = await createDelivery();

    const result = await service.captureHandoffConfirmation(
      captureInput(delivery.id, { accuracyMeters: 8 }),
    );

    expect(result.handoffConfirmation).toMatchObject({
      driverId: 'driver-1',
      ...LOCATION,
      accuracyMeters: 8,
    });
    expect(new Date(result.handoffConfirmation!.capturedAt).toISOString()).toBe(CAPTURED_AT);
    expect(new Date(result.handoffConfirmation!.confirmedAt).toISOString()).toBe(NOW.toISOString());

    const persisted = await Delivery.findById(delivery.id).lean();
    expect(persisted?.handoffConfirmation).toMatchObject({ driverId: 'driver-1', ...LOCATION });
    // No proof photo yet: payload is still derivable, nothing faked on-chain.
    expect(result.completionPayload).toMatchObject({
      ...LOCATION,
      timestamp: CAPTURED_AT,
      handoffConfirmation: { ...LOCATION, capturedAt: CAPTURED_AT },
    });
    expect(result.attestationHash).toBe(
      crypto.createHash('sha256').update(JSON.stringify(result.completionPayload)).digest('hex'),
    );
    expect(result.onChain).toEqual({
      status: 'not_submitted',
      attestationHash: result.attestationHash,
    });
  });

  it.each([
    ['latitude', { latitude: undefined }],
    ['longitude', { longitude: undefined }],
    ['both coordinates', { latitude: undefined, longitude: undefined }],
    ['empty latitude', { latitude: '' }],
    ['null longitude', { longitude: null }],
  ])('rejects missing location (%s) with 400 and stores nothing', async (_label, overrides) => {
    const delivery = await createDelivery();

    await expectAppError(
      service.captureHandoffConfirmation(captureInput(delivery.id, overrides)),
      StatusCodes.BAD_REQUEST,
    );
    const persisted = await Delivery.findById(delivery.id).lean();
    expect(persisted?.handoffConfirmation).toBeUndefined();
  });

  it.each([
    ['latitude above 90', { latitude: 90.1 }],
    ['latitude below -90', { latitude: -91 }],
    ['longitude above 180', { longitude: 180.1 }],
    ['non-numeric latitude', { latitude: 'north' }],
    ['negative accuracy', { accuracyMeters: -1 }],
  ])('rejects invalid location (%s) with 400', async (_label, overrides) => {
    const delivery = await createDelivery();
    await expectAppError(
      service.captureHandoffConfirmation(captureInput(delivery.id, overrides)),
      StatusCodes.BAD_REQUEST,
    );
  });

  it.each([
    ['missing', undefined],
    ['unparseable', 'not-a-date'],
    ['in the future', '2026-12-20T09:30:00.000Z'],
    ['stale', '2026-12-18T09:00:00.000Z'],
  ])('rejects a %s capturedAt with 400', async (_label, capturedAt) => {
    const delivery = await createDelivery();
    await expectAppError(
      service.captureHandoffConfirmation(captureInput(delivery.id, { capturedAt })),
      StatusCodes.BAD_REQUEST,
    );
  });

  it('is driver-only: non-driver role and other drivers get 403', async () => {
    const delivery = await createDelivery();
    await expectAppError(
      service.captureHandoffConfirmation(captureInput(delivery.id, { role: 'user' })),
      StatusCodes.FORBIDDEN,
    );
    await expectAppError(
      service.captureHandoffConfirmation(captureInput(delivery.id, { driverId: 'driver-2' })),
      StatusCodes.FORBIDDEN,
    );
  });

  it.each([DeliveryStatus.PENDING, DeliveryStatus.COMPLETED, DeliveryStatus.CANCELLED])(
    'rejects capture for a %s delivery with 409',
    async (status) => {
      const delivery = await createDelivery({ status });
      await expectAppError(
        service.captureHandoffConfirmation(captureInput(delivery.id)),
        StatusCodes.CONFLICT,
      );
    },
  );

  it('rejects a second confirmation so the attestation cannot be re-pointed', async () => {
    const delivery = await createDelivery();
    await service.captureHandoffConfirmation(captureInput(delivery.id));
    await expectAppError(
      service.captureHandoffConfirmation(captureInput(delivery.id, { latitude: 0, longitude: 0 })),
      StatusCodes.CONFLICT,
    );
    const persisted = await Delivery.findById(delivery.id).lean();
    expect(persisted?.handoffConfirmation).toMatchObject(LOCATION);
  });

  it('returns 400 for a malformed id and 404 for an unknown delivery', async () => {
    await expectAppError(
      service.captureHandoffConfirmation(captureInput('bad-id')),
      StatusCodes.BAD_REQUEST,
    );
    await expectAppError(
      service.captureHandoffConfirmation(captureInput(new Types.ObjectId().toHexString())),
      StatusCodes.NOT_FOUND,
    );
  });
});

describe('binding into the proof completion payload', () => {
  const uploadProof = async (deliveryId: string): Promise<void> => {
    await proofService.uploadProofOfDelivery({
      deliveryId,
      uploadedBy: 'driver-1',
      originalName: 'door.jpg',
      mimeType: 'image/jpeg',
      buffer: Buffer.from('image-bytes'),
      sizeBytes: 1024,
      latitude: 1,
      longitude: 2,
    });
  };

  it('re-binds an existing proof record when the confirmation is captured after it', async () => {
    const delivery = await createDelivery();
    await uploadProof(delivery.id);
    const before = await Delivery.findById(delivery.id).lean();
    expect(before?.proofOfDelivery?.signedPayload?.payload).toMatchObject({
      latitude: 1,
      handoffConfirmation: null,
    });

    const result = await service.captureHandoffConfirmation(captureInput(delivery.id));

    const persisted = await Delivery.findById(delivery.id).lean();
    const proof = persisted?.proofOfDelivery;
    expect(proof?.handoffConfirmation).toMatchObject({ driverId: 'driver-1', ...LOCATION });
    // Confirmation location/timestamp win over the photo's own coordinates.
    expect(proof?.signedPayload?.payload).toMatchObject({
      ...LOCATION,
      timestamp: CAPTURED_AT,
      handoffConfirmation: { ...LOCATION, capturedAt: CAPTURED_AT },
    });
    expect(proof?.signedPayload?.attestationHash).toBe(result.attestationHash);
    expect(proof?.signedPayload?.attestationHash).toBe(
      crypto.createHash('sha256').update(proof!.signedPayload!.canonicalPayload).digest('hex'),
    );
    expect(proof?.signedPayload?.attestationHash).not.toBe(
      before?.proofOfDelivery?.signedPayload?.attestationHash,
    );
    expect(proofService.verifySignedPayload(proof!)).toBe(true);
  });

  it('binds a confirmation captured before the proof photo when the photo is uploaded', async () => {
    const delivery = await createDelivery();
    await service.captureHandoffConfirmation(captureInput(delivery.id));

    await uploadProof(delivery.id);

    const persisted = await Delivery.findById(delivery.id).lean();
    const proof = persisted?.proofOfDelivery;
    expect(proof?.handoffConfirmation).toMatchObject({ driverId: 'driver-1', ...LOCATION });
    expect(proof?.signedPayload?.payload).toMatchObject({
      ...LOCATION,
      timestamp: CAPTURED_AT,
      handoffConfirmation: { ...LOCATION, capturedAt: CAPTURED_AT },
    });
    expect(proofService.verifySignedPayload(proof!)).toBe(true);
  });

  it('attestation hash changes if the confirmed location changes', () => {
    const base = {
      deliveryId: 'd1',
      driverId: 'driver-1',
      photoHash: 'abc',
      photoRef: 'proof/d1/door.jpg',
      latitude: LOCATION.latitude,
      longitude: LOCATION.longitude,
      timestamp: new Date(CAPTURED_AT),
    };
    const confirmation = {
      driverId: 'driver-1',
      ...LOCATION,
      capturedAt: new Date(CAPTURED_AT),
      confirmedAt: NOW,
    };
    const a = buildCompletionAttestation({ ...base, handoffConfirmation: confirmation });
    const b = buildCompletionAttestation({
      ...base,
      handoffConfirmation: { ...confirmation, latitude: LOCATION.latitude + 0.001 },
    });
    expect(a.attestationHash).not.toBe(b.attestationHash);
    expect(a.signature).not.toBe(b.signature);
    expect(a.onChain.status).toBe('not_submitted');
  });
});

describe('participant reads', () => {
  it('exposes the confirmation to participants and admins, not strangers', async () => {
    const delivery = await createDelivery();
    await service.captureHandoffConfirmation(captureInput(delivery.id));

    for (const requester of [
      { id: 'driver-1', role: 'driver' },
      { id: 'customer-1', role: 'user' },
      { id: String(delivery.sender), role: 'user' },
      { id: String(delivery.recipient), role: 'user' },
      { id: 'someone-else', role: 'admin' },
    ]) {
      const view = await service.getHandoffConfirmation(delivery.id, requester);
      expect(view.handoffConfirmation).toMatchObject(LOCATION);
      expect(view.attestationHash).toBeTruthy();
      expect(view.onChain.status).toBe('not_submitted');
    }

    await expectAppError(
      service.getHandoffConfirmation(delivery.id, { id: 'stranger', role: 'user' }),
      StatusCodes.FORBIDDEN,
    );
    await expectAppError(
      proofService.getProofOfDelivery(delivery.id, { id: 'stranger', role: 'user' }),
      StatusCodes.FORBIDDEN,
    );
  });

  it('returns nulls before any confirmation or proof exists', async () => {
    const delivery = await createDelivery();
    const view = await service.getHandoffConfirmation(delivery.id, {
      id: 'customer-1',
      role: 'user',
    });
    expect(view).toEqual({
      handoffConfirmation: null,
      completionPayload: null,
      attestationHash: null,
      onChain: { status: 'not_submitted', attestationHash: null },
    });
  });
});
