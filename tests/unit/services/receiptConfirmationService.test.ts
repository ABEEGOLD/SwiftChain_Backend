/**
 * Unit tests for ReceiptConfirmationService (#391).
 *
 * Exercises raw Ed25519 and SEP-53 wallet signatures, expiry and clock-skew
 * validation, forged signature rejection, duplicate replay protection,
 * on-chain submitter binding, and integration with the completion proof gate.
 */

import crypto from 'crypto';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Keypair } from '@stellar/stellar-sdk';
import { StatusCodes } from 'http-status-codes';
import Delivery, { DeliveryStatus, IDelivery } from '../../../src/models/Delivery';
import AuditLog from '../../../src/models/AuditLog';
import {
  buildReceiptMessage,
  ReceiptConfirmationService,
  SEP53_PREFIX,
} from '../../../src/services/receiptConfirmationService';
import { proofOfDeliveryService } from '../../../src/services/proofOfDeliveryService';
import { deliveryService } from '../../../src/services/delivery.service';

jest.mock('../../../src/config/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

describe('ReceiptConfirmationService (#391)', () => {
  let mongod: MongoMemoryServer;
  let service: ReceiptConfirmationService;
  const mockSubmitter = jest.fn();

  const createInProgressDelivery = async (
    status: DeliveryStatus = DeliveryStatus.IN_PROGRESS,
  ): Promise<IDelivery> =>
    Delivery.create({
      trackingNumber: `RCP-${new Types.ObjectId().toHexString().slice(-10)}`,
      status,
      driverId: 'driver-1',
    });

  const signRaw = (keypair: Keypair, message: string): string =>
    keypair.sign(Buffer.from(message, 'utf8')).toString('base64');

  const signSep53 = (keypair: Keypair, message: string): string => {
    const digest = crypto
      .createHash('sha256')
      .update(Buffer.concat([Buffer.from(SEP53_PREFIX, 'utf8'), Buffer.from(message, 'utf8')]))
      .digest();
    return keypair.sign(digest).toString('base64');
  };

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    service = new ReceiptConfirmationService(mockSubmitter);
  }, 120_000);

  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  }, 30_000);

  beforeEach(() => {
    mockSubmitter.mockReset();
    mockSubmitter.mockResolvedValue({
      status: 'submitted',
      txHash: '0xabc123receipt',
      ledger: 500001,
    });
  });

  afterEach(async () => {
    await Promise.all([Delivery.deleteMany({}), AuditLog.deleteMany({})]);
  });

  it('creates a canonical challenge message for an in-progress delivery', async () => {
    const delivery = await createInProgressDelivery();
    const challenge = await service.createReceiptChallenge(String(delivery._id));

    expect(challenge.deliveryId).toBe(String(delivery._id));
    expect(challenge.message).toContain(`Delivery: ${String(delivery._id)}`);
    expect(challenge.message).toContain(`Timestamp: ${challenge.timestamp}`);
    expect(new Date(challenge.expiresAt).getTime()).toBeGreaterThan(Date.now());
  });

  it('verifies a raw Ed25519 wallet signature, binds on-chain metadata, and unblocks completion', async () => {
    const delivery = await createInProgressDelivery();
    const deliveryId = String(delivery._id);
    const keypair = Keypair.random();
    const timestamp = new Date().toISOString();
    const message = buildReceiptMessage(deliveryId, timestamp);
    const signature = signRaw(keypair, message);

    const result = await service.confirmReceipt({
      deliveryId,
      publicKey: keypair.publicKey(),
      timestamp,
      signature,
      message,
    });

    expect(result.receipt.encoding).toBe('raw');
    expect(result.receipt.onChainStatus).toBe('submitted');
    expect(result.receipt.onChainTxHash).toBe('0xabc123receipt');
    expect(result.receipt.onChainLedger).toBe(500001);
    expect(mockSubmitter).toHaveBeenCalledTimes(1);
    expect(service.verifyStoredReceipt(deliveryId, result.receipt)).toBe(true);

    const audit = await AuditLog.findOne({ action: 'delivery.receipt_confirmed' }).lean();
    expect(audit).not.toBeNull();

    // Completion gate accepts the verified wallet receipt without photo proof.
    await expect(
      proofOfDeliveryService.assertProofOfDeliveryExists(deliveryId),
    ).resolves.toBeUndefined();
    const completed = await deliveryService.updateStatus(deliveryId, DeliveryStatus.COMPLETED);
    expect(completed.status).toBe(DeliveryStatus.COMPLETED);
  });

  it('verifies a Freighter SEP-53 wallet signature', async () => {
    const delivery = await createInProgressDelivery();
    const deliveryId = String(delivery._id);
    const keypair = Keypair.random();
    const timestamp = new Date().toISOString();
    const message = buildReceiptMessage(deliveryId, timestamp);
    const signature = signSep53(keypair, message);

    const result = await service.confirmReceipt({
      deliveryId,
      publicKey: keypair.publicKey(),
      timestamp,
      signature,
    });

    expect(result.receipt.encoding).toBe('sep53');
    expect(service.verifyStoredReceipt(deliveryId, result.receipt)).toBe(true);
  });

  it('rejects an expired receipt timestamp with 410 GONE', async () => {
    const delivery = await createInProgressDelivery();
    const deliveryId = String(delivery._id);
    const keypair = Keypair.random();
    const expiredTs = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    const message = buildReceiptMessage(deliveryId, expiredTs);

    await expect(
      service.confirmReceipt({
        deliveryId,
        publicKey: keypair.publicKey(),
        timestamp: expiredTs,
        signature: signRaw(keypair, message),
      }),
    ).rejects.toMatchObject({ statusCode: StatusCodes.GONE });
  });

  it('rejects a timestamp too far in the future with 400', async () => {
    const delivery = await createInProgressDelivery();
    const deliveryId = String(delivery._id);
    const keypair = Keypair.random();
    const futureTs = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    const message = buildReceiptMessage(deliveryId, futureTs);

    await expect(
      service.confirmReceipt({
        deliveryId,
        publicKey: keypair.publicKey(),
        timestamp: futureTs,
        signature: signRaw(keypair, message),
      }),
    ).rejects.toMatchObject({ statusCode: StatusCodes.BAD_REQUEST });
  });

  it('rejects a forged signature signed by a different Stellar keypair with 401', async () => {
    const delivery = await createInProgressDelivery();
    const deliveryId = String(delivery._id);
    const claimed = Keypair.random();
    const attacker = Keypair.random();
    const timestamp = new Date().toISOString();
    const message = buildReceiptMessage(deliveryId, timestamp);

    await expect(
      service.confirmReceipt({
        deliveryId,
        publicKey: claimed.publicKey(),
        timestamp,
        signature: signRaw(attacker, message),
      }),
    ).rejects.toMatchObject({ statusCode: StatusCodes.UNAUTHORIZED });

    const persisted = await Delivery.findById(deliveryId).lean();
    expect(persisted?.recipientReceipt).toBeUndefined();
  });

  it('rejects a mismatched message payload with 400', async () => {
    const delivery = await createInProgressDelivery();
    const keypair = Keypair.random();
    const timestamp = new Date().toISOString();
    const wrongMessage = buildReceiptMessage(new Types.ObjectId().toHexString(), timestamp);

    await expect(
      service.confirmReceipt({
        deliveryId: String(delivery._id),
        publicKey: keypair.publicKey(),
        timestamp,
        message: wrongMessage,
        signature: signRaw(keypair, wrongMessage),
      }),
    ).rejects.toMatchObject({ statusCode: StatusCodes.BAD_REQUEST });
  });

  it('rejects duplicate receipt confirmation with 409', async () => {
    const delivery = await createInProgressDelivery();
    const deliveryId = String(delivery._id);
    const keypair = Keypair.random();
    const timestamp = new Date().toISOString();
    const message = buildReceiptMessage(deliveryId, timestamp);
    const signature = signRaw(keypair, message);

    await service.confirmReceipt({
      deliveryId,
      publicKey: keypair.publicKey(),
      timestamp,
      signature,
    });

    await expect(
      service.confirmReceipt({
        deliveryId,
        publicKey: keypair.publicKey(),
        timestamp,
        signature,
      }),
    ).rejects.toMatchObject({ statusCode: StatusCodes.CONFLICT });
  });

  it('records onChainStatus=failed gracefully when the RPC submitter throws', async () => {
    mockSubmitter.mockRejectedValueOnce(new Error('Soroban RPC unavailable'));
    const delivery = await createInProgressDelivery();
    const deliveryId = String(delivery._id);
    const keypair = Keypair.random();
    const timestamp = new Date().toISOString();
    const message = buildReceiptMessage(deliveryId, timestamp);

    const result = await service.confirmReceipt({
      deliveryId,
      publicKey: keypair.publicKey(),
      timestamp,
      signature: signRaw(keypair, message),
    });

    expect(result.receipt.onChainStatus).toBe('failed');
    expect(result.receipt.onChainError).toContain('Soroban RPC unavailable');
  });

  it('detects tampering in verifyStoredReceipt', async () => {
    const delivery = await createInProgressDelivery();
    const deliveryId = String(delivery._id);
    const keypair = Keypair.random();
    const timestamp = new Date().toISOString();
    const message = buildReceiptMessage(deliveryId, timestamp);

    const { receipt } = await service.confirmReceipt({
      deliveryId,
      publicKey: keypair.publicKey(),
      timestamp,
      signature: signRaw(keypair, message),
    });

    expect(
      service.verifyStoredReceipt(deliveryId, {
        ...receipt,
        message: `${receipt.message}\ntampered`,
      }),
    ).toBe(false);
  });
});
