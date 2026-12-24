/** #374: photo-hash attestation — hash, tamper, submission/recovery. */
import crypto from 'crypto';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import Delivery, { DeliveryStatus } from '../src/models/Delivery';
import { DlqEntry } from '../src/models/DlqEntry';
import {
  ProofAttestationRpcClient,
  ProofOfDeliveryService,
} from '../src/services/proofOfDeliveryService';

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

let mongo: MongoMemoryServer;
const service = new ProofOfDeliveryService();
const photo = Buffer.from('fake-jpeg-bytes');

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
}, 120_000);
beforeEach(() => {
  mockUpload.mockReset().mockImplementation(async (_b: Buffer, key: string) => ({
    key,
    url: `https://cdn.example.com/${key}`,
  }));
});
afterEach(async () => {
  await Delivery.deleteMany({});
  await DlqEntry.deleteMany({});
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

async function uploaded() {
  const d = await Delivery.create({
    driverId: 'driver-1',
    status: DeliveryStatus.IN_PROGRESS,
    trackingNumber: `TRK-${new Types.ObjectId().toHexString().slice(-10)}`,
  });
  await service.uploadProofOfDelivery({
    deliveryId: d.id,
    uploadedBy: 'driver-1',
    originalName: 'pod.jpg',
    mimeType: 'image/jpeg',
    buffer: photo,
    sizeBytes: photo.length,
  });
  return d.id;
}

test('hash computed, persisted, attestation pending at upload (unconfigured signer)', async () => {
  const id = await uploaded();
  const proof = await service.getProofOfDelivery(id);
  expect(proof?.contentHash).toBe(crypto.createHash('sha256').update(photo).digest('hex'));
  expect(proof?.attestation?.status).toBe('pending');
  const att = await service.buildAttestation(id);
  expect(att.photoHash).toBe(proof?.contentHash);
  expect(att.type).toBe('proof_of_delivery_attestation');
});

test('tampered hash/payload rejected before attestation', async () => {
  const id = await uploaded();
  await Delivery.updateOne(
    { _id: id },
    { $set: { 'proofOfDelivery.contentHash': 'f'.repeat(64) } },
  );
  await expect(service.buildAttestation(id)).rejects.toMatchObject({ statusCode: 422 });
});

test('submission persists submitted status; replay does not resubmit', async () => {
  const id = await uploaded();
  const rpc: ProofAttestationRpcClient = {
    submitAttestation: jest.fn(async () => ({ transactionHash: 'abc123', ledger: 42 })),
  };
  const r = await service.submitAttestation(id, rpc);
  expect(r.transactionHash).toBe('abc123');
  const proof = await service.getProofOfDelivery(id);
  expect(proof?.attestation).toMatchObject({
    status: 'submitted',
    transactionHash: 'abc123',
    ledger: 42,
  });
  const again = await service.submitAttestation(id, rpc);
  expect(again.attempts).toBe(0);
  expect(rpc.submitAttestation).toHaveBeenCalledTimes(1);
});

test('terminal failure marks failed, DLQs, then recovery succeeds', async () => {
  const id = await uploaded();
  const bad: ProofAttestationRpcClient = {
    submitAttestation: jest.fn(async () => {
      throw new Error('contract rejected');
    }),
  };
  await expect(
    service.submitAttestation(id, bad, { maxAttempts: 1, baseDelayMs: 1 }),
  ).rejects.toMatchObject({ statusCode: 502 });
  expect((await service.getProofOfDelivery(id))?.attestation?.status).toBe('failed');
  expect(await DlqEntry.countDocuments()).toBeGreaterThan(0);
  const good: ProofAttestationRpcClient = {
    submitAttestation: jest.fn(async () => ({ transactionHash: 'recovered' })),
  };
  await service.submitAttestation(id, good);
  expect((await service.getProofOfDelivery(id))?.attestation).toMatchObject({
    status: 'submitted',
    transactionHash: 'recovered',
  });
});
