import axios from 'axios';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { webhookService, DEFAULT_WEBHOOK_SCHEMA_VERSION } from '../src/services/webhookService';
import { WebhookSubscription, WebhookEvent } from '../src/models/WebhookSubscription';
import {
  WebhookDeliveryAttempt,
  WebhookDeliveryStatus,
} from '../src/models/WebhookDeliveryAttempt';
import { IDelivery, DeliveryStatus } from '../src/models/Delivery';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

describe('WebhookService - Versioning and Batching (Issue #243)', () => {
  let mongoServer: MongoMemoryServer;
  const merchantId = new Types.ObjectId().toString();

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    const uri = mongoServer.getUri();
    await mongoose.connect(uri);
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer.stop();
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    webhookService.clearPendingBatches();
    webhookService.setFlushWindowMs(100);
    await WebhookSubscription.deleteMany({});
    await WebhookDeliveryAttempt.deleteMany({});
  });

  afterEach(() => {
    webhookService.clearPendingBatches();
  });

  describe('Webhook Registration & allowBatch', () => {
    it('registers a webhook with allowBatch flag set to true', async () => {
      const { webhook, secret } = await webhookService.registerWebhook({
        merchantId,
        url: 'https://merchant.example.com/webhooks',
        events: [WebhookEvent.DELIVERY_IN_PROGRESS, WebhookEvent.DELIVERY_COMPLETED],
        allowBatch: true,
        description: 'Batch-enabled webhook',
      });

      expect(webhook._id).toBeDefined();
      expect(webhook.allowBatch).toBe(true);
      expect(secret).toHaveLength(64);

      const persisted = await WebhookSubscription.findById(webhook._id);
      expect(persisted?.allowBatch).toBe(true);
    });

    it('defaults allowBatch to false when omitted', async () => {
      const { webhook } = await webhookService.registerWebhook({
        merchantId,
        url: 'https://merchant.example.com/webhooks',
        events: [WebhookEvent.DELIVERY_COMPLETED],
      });

      expect(webhook.allowBatch).toBe(false);
      const persisted = await WebhookSubscription.findById(webhook._id);
      expect(persisted?.allowBatch).toBe(false);
    });

    it('updates allowBatch via updateWebhook', async () => {
      const { webhook } = await webhookService.registerWebhook({
        merchantId,
        url: 'https://merchant.example.com/webhooks',
        events: [WebhookEvent.DELIVERY_COMPLETED],
        allowBatch: false,
      });

      const updated = await webhookService.updateWebhook(merchantId, String(webhook._id), {
        allowBatch: true,
      });

      expect(updated.allowBatch).toBe(true);
    });
  });

  describe('Payload Versioning (schemaVersion)', () => {
    it('dispatches handoff verified and failed events with proof references', async () => {
      const verifiedWebhook = await webhookService.registerWebhook({
        merchantId,
        url: 'https://merchant.example.com/handoff-verified',
        events: [WebhookEvent.HANDOFF_VERIFIED],
      });
      const failedWebhook = await webhookService.registerWebhook({
        merchantId,
        url: 'https://merchant.example.com/handoff-failed',
        events: [WebhookEvent.HANDOFF_FAILED],
      });

      mockedAxios.post
        .mockResolvedValueOnce({ status: 200, data: { ok: true } })
        .mockResolvedValueOnce({ status: 200, data: { ok: true } });

      const delivery = {
        _id: new Types.ObjectId(),
        sender: new Types.ObjectId(merchantId),
        trackingNumber: 'TRK-HANDOFF',
        status: DeliveryStatus.IN_PROGRESS,
        driverId: 'DRV-HANDOFF',
        handoffTokenHash: 'handoff-hash',
        handoffTokenUsedAt: new Date('2026-12-19T15:51:37.532Z'),
        proofOfDelivery: {
          contentHash: 'proof-content-hash',
          imageUrl: 'https://cdn.example.com/proof.jpg',
        },
      } as unknown as IDelivery;

      await webhookService.dispatchHandoffEvent(delivery, WebhookEvent.HANDOFF_VERIFIED, {
        proofReference: 'proof-content-hash',
        verificationReference: 'handoff-hash',
      });
      await webhookService.dispatchHandoffEvent(delivery, WebhookEvent.HANDOFF_FAILED, {
        reason: 'QR token has expired',
        proofReference: 'proof-content-hash',
      });

      expect(mockedAxios.post).toHaveBeenCalledTimes(2);
      expect(verifiedWebhook.webhook._id).toBeDefined();
      expect(failedWebhook.webhook._id).toBeDefined();

      const firstPayload = mockedAxios.post.mock.calls[0][1] as Record<string, unknown>;
      const secondPayload = mockedAxios.post.mock.calls[1][1] as Record<string, unknown>;
      expect(firstPayload.event).toBe(WebhookEvent.HANDOFF_VERIFIED);
      expect((firstPayload.data as Record<string, unknown>).proofReference).toBe(
        'proof-content-hash',
      );
      expect(secondPayload.event).toBe(WebhookEvent.HANDOFF_FAILED);
      expect((secondPayload.data as Record<string, unknown>).reason).toBe('QR token has expired');
    });

    it('dispatches single-event payload with schemaVersion 1.0 and valid signature', async () => {
      const { webhook, secret } = await webhookService.registerWebhook({
        merchantId,
        url: 'https://merchant.example.com/webhook-v1',
        events: [WebhookEvent.DELIVERY_COMPLETED],
        allowBatch: false,
      });

      mockedAxios.post.mockResolvedValueOnce({ status: 200, data: { ok: true } });

      const mockDelivery = {
        _id: new Types.ObjectId(),
        sender: new Types.ObjectId(merchantId),
        trackingNumber: 'TRK-1001',
        status: DeliveryStatus.COMPLETED,
        driverId: 'DRV-1',
      } as unknown as IDelivery;

      await webhookService.dispatchDeliveryEvent(mockDelivery, DeliveryStatus.COMPLETED);

      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
      const [url, sentPayload, config] = mockedAxios.post.mock.calls[0];

      expect(url).toBe('https://merchant.example.com/webhook-v1');
      const payloadObj = sentPayload as Record<string, unknown>;
      expect(payloadObj.schemaVersion).toBe(DEFAULT_WEBHOOK_SCHEMA_VERSION);
      expect(payloadObj.event).toBe(WebhookEvent.DELIVERY_COMPLETED);
      expect((payloadObj.data as Record<string, unknown>).trackingNumber).toBe('TRK-1001');

      // Verify signature over the versioned payload body
      const headers = config?.headers as Record<string, string>;
      const signatureHeader = headers['X-SwiftChain-Signature'];
      expect(signatureHeader).toMatch(/^sha256=[a-f0-9]{64}$/);

      const isValidSignature = webhookService.verifySignature(
        JSON.stringify(payloadObj),
        signatureHeader,
        secret,
      );
      expect(isValidSignature).toBe(true);

      // Verify delivery attempt was persisted with schemaVersion in payload
      const attempt = await WebhookDeliveryAttempt.findOne({ webhook: webhook._id });
      expect(attempt).toBeDefined();
      expect(attempt?.status).toBe(WebhookDeliveryStatus.SUCCESS);
      expect(attempt?.payload.schemaVersion).toBe(DEFAULT_WEBHOOK_SCHEMA_VERSION);
    });

    it.each([
      [WebhookEvent.ESCROW_VERIFIED, 'locked' as const],
      [WebhookEvent.ESCROW_RELEASED, 'released' as const],
    ])('dispatches %s with an HMAC-signed proof and delivery attempt', async (event, status) => {
      const { webhook, secret } = await webhookService.registerWebhook({
        merchantId,
        url: 'https://merchant.example.com/escrow',
        events: [event],
      });
      mockedAxios.post.mockResolvedValueOnce({ status: 200, data: { ok: true } });
      const delivery = {
        _id: new Types.ObjectId(),
        sender: new Types.ObjectId(merchantId),
        trackingNumber: 'TRK-ESCROW',
        status: DeliveryStatus.FUNDED,
      } as unknown as IDelivery;
      const proof = {
        ledger: 123,
        transactionHash: 'a'.repeat(64),
        confirmationCount: 3,
      };

      await webhookService.dispatchEscrowEvent(delivery, 'escrow-record-id', status, proof, false);
      await webhookService.dispatchEscrowEvent(delivery, 'escrow-record-id', status, proof, false);

      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
      const [, sentPayload, config] = mockedAxios.post.mock.calls[0];
      const payload = sentPayload as Record<string, unknown>;
      expect(payload.event).toBe(event);
      expect(payload.data).toEqual(
        expect.objectContaining({ escrowId: 'escrow-record-id', status, proof, stale: false }),
      );
      const signature = (config?.headers as Record<string, string>)['X-SwiftChain-Signature'];
      expect(webhookService.verifySignature(JSON.stringify(payload), signature, secret)).toBe(true);

      const attempt = await WebhookDeliveryAttempt.findOne({ webhook: webhook._id });
      expect(attempt?.event).toBe(event);
      expect(attempt?.status).toBe(WebhookDeliveryStatus.SUCCESS);
      expect(await WebhookDeliveryAttempt.countDocuments({ webhook: webhook._id })).toBe(1);
    });
  });

  describe('Event Batching & Flush Window', () => {
    it('groups multiple events for batch-enabled subscriber into a single delivery.batch request', async () => {
      const { webhook, secret } = await webhookService.registerWebhook({
        merchantId,
        url: 'https://merchant.example.com/batch',
        events: [WebhookEvent.DELIVERY_IN_PROGRESS, WebhookEvent.DELIVERY_COMPLETED],
        allowBatch: true,
      });

      mockedAxios.post.mockResolvedValueOnce({ status: 200, data: { received: true } });

      const delivery1 = {
        _id: new Types.ObjectId(),
        sender: new Types.ObjectId(merchantId),
        trackingNumber: 'TRK-B1',
        status: DeliveryStatus.IN_PROGRESS,
        driverId: 'DRV-1',
      } as unknown as IDelivery;

      const delivery2 = {
        _id: new Types.ObjectId(),
        sender: new Types.ObjectId(merchantId),
        trackingNumber: 'TRK-B2',
        status: DeliveryStatus.COMPLETED,
        driverId: 'DRV-2',
      } as unknown as IDelivery;

      // Dispatch 2 events within the flush window
      await webhookService.dispatchDeliveryEvent(delivery1, DeliveryStatus.IN_PROGRESS);
      await webhookService.dispatchDeliveryEvent(delivery2, DeliveryStatus.COMPLETED);

      // Before flush, per-event attempts are recorded in PENDING state
      const pendingAttempts = await WebhookDeliveryAttempt.find({ webhook: webhook._id });
      expect(pendingAttempts).toHaveLength(2);
      expect(pendingAttempts[0].status).toBe(WebhookDeliveryStatus.PENDING);
      expect(pendingAttempts[1].status).toBe(WebhookDeliveryStatus.PENDING);

      // Not yet dispatched via HTTP
      expect(mockedAxios.post).not.toHaveBeenCalled();

      // Explicitly flush or await flush window
      await webhookService.flushBatch(String(webhook._id));

      // Now exactly one HTTP POST request was dispatched
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);

      const [url, sentPayload, config] = mockedAxios.post.mock.calls[0];
      expect(url).toBe('https://merchant.example.com/batch');

      const batchPayload = sentPayload as Record<string, unknown>;
      expect(batchPayload.event).toBe(WebhookEvent.DELIVERY_BATCH);
      expect(batchPayload.schemaVersion).toBe(DEFAULT_WEBHOOK_SCHEMA_VERSION);

      const data = batchPayload.data as {
        batchSize: number;
        events: Array<Record<string, unknown>>;
      };
      expect(data.batchSize).toBe(2);
      expect(data.events).toHaveLength(2);
      expect(data.events[0].event).toBe(WebhookEvent.DELIVERY_IN_PROGRESS);
      expect(data.events[1].event).toBe(WebhookEvent.DELIVERY_COMPLETED);

      // Headers check
      const headers = config?.headers as Record<string, string>;
      expect(headers['X-SwiftChain-Event']).toBe(WebhookEvent.DELIVERY_BATCH);
      expect(headers['X-SwiftChain-Batch-Size']).toBe('2');

      // Signature verification over the batch body
      const isValid = webhookService.verifySignature(
        JSON.stringify(batchPayload),
        headers['X-SwiftChain-Signature'],
        secret,
      );
      expect(isValid).toBe(true);

      // Per-event tracking: both attempts updated to SUCCESS
      const updatedAttempts = await WebhookDeliveryAttempt.find({ webhook: webhook._id });
      expect(updatedAttempts).toHaveLength(2);
      expect(updatedAttempts[0].status).toBe(WebhookDeliveryStatus.SUCCESS);
      expect(updatedAttempts[0].attempts).toBe(1);
      expect(updatedAttempts[0].lastStatusCode).toBe(200);
      expect(updatedAttempts[1].status).toBe(WebhookDeliveryStatus.SUCCESS);
      expect(updatedAttempts[1].attempts).toBe(1);
      expect(updatedAttempts[1].lastStatusCode).toBe(200);
    });

    it('honours the flush window timer automatically', async () => {
      webhookService.setFlushWindowMs(50);

      const { webhook } = await webhookService.registerWebhook({
        merchantId,
        url: 'https://merchant.example.com/timer-batch',
        events: [WebhookEvent.DELIVERY_COMPLETED],
        allowBatch: true,
      });

      mockedAxios.post.mockResolvedValueOnce({ status: 200, data: { ok: true } });

      const delivery = {
        _id: new Types.ObjectId(),
        sender: new Types.ObjectId(merchantId),
        trackingNumber: 'TRK-TIME',
        status: DeliveryStatus.COMPLETED,
        driverId: 'DRV-TIME',
      } as unknown as IDelivery;

      await webhookService.dispatchDeliveryEvent(delivery, DeliveryStatus.COMPLETED);

      // Wait for flush window timer to fire
      await new Promise((resolve) => setTimeout(resolve, 80));

      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
      const attempts = await WebhookDeliveryAttempt.find({ webhook: webhook._id });
      expect(attempts[0].status).toBe(WebhookDeliveryStatus.SUCCESS);
    });

    it('records failed attempts and schedules retry when batched dispatch fails', async () => {
      const { webhook } = await webhookService.registerWebhook({
        merchantId,
        url: 'https://merchant.example.com/failing-batch',
        events: [WebhookEvent.DELIVERY_COMPLETED],
        allowBatch: true,
      });

      mockedAxios.post.mockRejectedValueOnce(
        Object.assign(new Error('Service Unavailable'), {
          isAxiosError: true,
          response: { status: 503 },
        }),
      );

      const delivery = {
        _id: new Types.ObjectId(),
        sender: new Types.ObjectId(merchantId),
        trackingNumber: 'TRK-FAIL',
        status: DeliveryStatus.COMPLETED,
        driverId: 'DRV-1',
      } as unknown as IDelivery;

      await webhookService.dispatchDeliveryEvent(delivery, DeliveryStatus.COMPLETED);
      await webhookService.flushBatch(String(webhook._id));

      const attempt = await WebhookDeliveryAttempt.findOne({ webhook: webhook._id });
      expect(attempt?.status).toBe(WebhookDeliveryStatus.FAILED);
      expect(attempt?.attempts).toBe(1);
      expect(attempt?.lastStatusCode).toBe(503);
      expect(attempt?.lastError).toContain('Service Unavailable');
      expect(attempt?.nextRetryAt).toBeDefined();
    });

    it('flushAllBatches flushes all subscriptions with pending batches', async () => {
      const merchantId2 = new Types.ObjectId().toString();
      await webhookService.registerWebhook({
        merchantId,
        url: 'https://merchant1.example.com',
        events: [WebhookEvent.DELIVERY_COMPLETED],
        allowBatch: true,
      });
      await webhookService.registerWebhook({
        merchantId: merchantId2,
        url: 'https://merchant2.example.com',
        events: [WebhookEvent.DELIVERY_COMPLETED],
        allowBatch: true,
      });

      mockedAxios.post.mockResolvedValue({ status: 200, data: {} });

      const d1 = {
        _id: new Types.ObjectId(),
        sender: new Types.ObjectId(merchantId),
        trackingNumber: 'TRK-1',
        status: DeliveryStatus.COMPLETED,
      } as unknown as IDelivery;

      const d2 = {
        _id: new Types.ObjectId(),
        sender: new Types.ObjectId(merchantId2),
        trackingNumber: 'TRK-2',
        status: DeliveryStatus.COMPLETED,
      } as unknown as IDelivery;

      await webhookService.dispatchDeliveryEvent(d1, DeliveryStatus.COMPLETED);
      await webhookService.dispatchDeliveryEvent(d2, DeliveryStatus.COMPLETED);

      await webhookService.flushAllBatches();

      expect(mockedAxios.post).toHaveBeenCalledTimes(2);
    });
  });

  describe('Webhook reliability coverage (issue #225)', () => {
    const delivery = (status: DeliveryStatus = DeliveryStatus.COMPLETED): IDelivery =>
      ({
        _id: new Types.ObjectId(),
        sender: new Types.ObjectId(merchantId),
        trackingNumber: 'TRK-RELIABILITY',
        status,
        driverId: 'DRV-RELIABILITY',
      }) as unknown as IDelivery;

    it('does not dispatch events a subscription did not request', async () => {
      const { webhook } = await webhookService.registerWebhook({
        merchantId,
        url: 'https://merchant.example.com/completed-only',
        events: [WebhookEvent.DELIVERY_COMPLETED],
      });

      await webhookService.dispatchDeliveryEvent(
        delivery(DeliveryStatus.IN_PROGRESS),
        DeliveryStatus.IN_PROGRESS,
      );

      expect(mockedAxios.post).not.toHaveBeenCalled();
      expect(await WebhookDeliveryAttempt.countDocuments({ webhook: webhook._id })).toBe(0);
    });

    it('rotates a signing secret and immediately rejects signatures made with the old secret', async () => {
      const { webhook, secret: oldSecret } = await webhookService.registerWebhook({
        merchantId,
        url: 'https://merchant.example.com/rotate',
        events: [WebhookEvent.DELIVERY_COMPLETED],
      });
      const body = JSON.stringify({ event: WebhookEvent.DELIVERY_COMPLETED });
      const oldSignature = webhookService.sign(body, oldSecret);

      const { secret: newSecret } = await webhookService.rotateSecret(
        merchantId,
        String(webhook._id),
      );

      expect(newSecret).not.toBe(oldSecret);
      expect(webhookService.verifySignature(body, oldSignature, newSecret)).toBe(false);
      expect(webhookService.verifySignature(body, oldSignature, 'another-wrong-secret')).toBe(
        false,
      );
      expect(
        webhookService.verifySignature(body, webhookService.sign(body, newSecret), newSecret),
      ).toBe(true);
    });

    it('records HTTP failures and schedules a retry within the jitter bounds', async () => {
      const { webhook } = await webhookService.registerWebhook({
        merchantId,
        url: 'https://merchant.example.com/retry',
        events: [WebhookEvent.DELIVERY_COMPLETED],
      });
      const startedAt = Date.now();
      const random = jest.spyOn(Math, 'random').mockReturnValue(0);
      mockedAxios.post.mockRejectedValueOnce(
        Object.assign(new Error('Service Unavailable'), {
          isAxiosError: true,
          response: { status: 503 },
        }),
      );

      try {
        await webhookService.dispatchDeliveryEvent(delivery(), DeliveryStatus.COMPLETED);
      } finally {
        random.mockRestore();
      }

      const attempt = await WebhookDeliveryAttempt.findOne({ webhook: webhook._id });
      expect(attempt?.status).toBe(WebhookDeliveryStatus.FAILED);
      expect(attempt?.attempts).toBe(1);
      expect(attempt?.lastStatusCode).toBe(503);
      expect(attempt?.lastError).toContain('Service Unavailable');
      expect(attempt?.nextRetryAt).toBeDefined();
      const retryDelay = attempt!.nextRetryAt!.getTime() - startedAt;
      expect(retryDelay).toBeGreaterThanOrEqual(24_000);
      expect(retryDelay).toBeLessThanOrEqual(30_100);
    });

    it('records network exceptions without an HTTP status code', async () => {
      const { webhook } = await webhookService.registerWebhook({
        merchantId,
        url: 'https://merchant.example.com/offline',
        events: [WebhookEvent.DELIVERY_COMPLETED],
      });
      mockedAxios.post.mockRejectedValueOnce(new Error('socket disconnected'));

      await webhookService.dispatchDeliveryEvent(delivery(), DeliveryStatus.COMPLETED);

      const attempt = await WebhookDeliveryAttempt.findOne({ webhook: webhook._id });
      expect(attempt?.status).toBe(WebhookDeliveryStatus.FAILED);
      expect(attempt?.lastError).toBe('socket disconnected');
      expect(attempt?.lastStatusCode).toBeUndefined();
      expect(attempt?.nextRetryAt).toBeInstanceOf(Date);
    });

    it('marks the attempt exhausted after its final allowed try', async () => {
      const { webhook } = await webhookService.registerWebhook({
        merchantId,
        url: 'https://merchant.example.com/exhausted',
        events: [WebhookEvent.DELIVERY_COMPLETED],
      });
      const subscription = await WebhookSubscription.findById(webhook._id).select('+secret');
      const attempt = await WebhookDeliveryAttempt.create({
        webhook: webhook._id,
        merchantId: new Types.ObjectId(merchantId),
        event: WebhookEvent.DELIVERY_COMPLETED,
        delivery: new Types.ObjectId(),
        payload: { event: WebhookEvent.DELIVERY_COMPLETED },
        status: WebhookDeliveryStatus.PENDING,
        attempts: 0,
        maxAttempts: 1,
      });
      mockedAxios.post.mockRejectedValueOnce(new Error('connection refused'));

      await webhookService.sendAttempt(attempt, subscription!);

      expect(attempt.status).toBe(WebhookDeliveryStatus.EXHAUSTED);
      expect(attempt.attempts).toBe(1);
      expect(attempt.nextRetryAt).toBeNull();
    });

    it('retries only due failures and records successful retry completion', async () => {
      const { webhook } = await webhookService.registerWebhook({
        merchantId,
        url: 'https://merchant.example.com/due-retry',
        events: [WebhookEvent.DELIVERY_COMPLETED],
      });
      const dueAttempt = await WebhookDeliveryAttempt.create({
        webhook: webhook._id,
        merchantId: new Types.ObjectId(merchantId),
        event: WebhookEvent.DELIVERY_COMPLETED,
        delivery: new Types.ObjectId(),
        payload: { event: WebhookEvent.DELIVERY_COMPLETED },
        status: WebhookDeliveryStatus.FAILED,
        attempts: 1,
        maxAttempts: 3,
        nextRetryAt: new Date(Date.now() - 1000),
      });
      await WebhookDeliveryAttempt.create({
        webhook: webhook._id,
        merchantId: new Types.ObjectId(merchantId),
        event: WebhookEvent.DELIVERY_COMPLETED,
        delivery: new Types.ObjectId(),
        payload: { event: WebhookEvent.DELIVERY_COMPLETED },
        status: WebhookDeliveryStatus.FAILED,
        attempts: 1,
        maxAttempts: 3,
        nextRetryAt: new Date(Date.now() + 60_000),
      });
      mockedAxios.post.mockResolvedValueOnce({ status: 200, data: { ok: true } });

      const processed = await webhookService.retryDueAttempts();
      const retriedAttempt = await WebhookDeliveryAttempt.findById(dueAttempt._id);

      expect(processed).toBe(1);
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
      expect(retriedAttempt?.status).toBe(WebhookDeliveryStatus.SUCCESS);
      expect(retriedAttempt?.attempts).toBe(2);
      expect(retriedAttempt?.nextRetryAt).toBeNull();
    });
  });
});
