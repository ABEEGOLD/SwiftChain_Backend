/**
 * webhookService.ts
 *
 * Dispatches delivery lifecycle events to merchant-registered HTTP
 * endpoints, and owns the registry those endpoints are stored in.
 *
 * ── Delivery model ──────────────────────────────────────────────────────────
 * A dispatch never blocks or fails the delivery-status transition that
 * triggered it (mirrors `notificationService`'s fire-and-forget contract).
 * Every attempt — success, failure, or skip — is persisted to
 * `WebhookDeliveryAttempt` so retries survive a process restart and the
 * history is answerable from the database rather than logs.
 *
 * Failed attempts are retried with exponential backoff (base * 2^(n-1),
 * capped, plus jitter) by the sweep in `jobs/webhookRetryJob.ts`, up to
 * `WEBHOOK_MAX_RETRIES` attempts, after which the attempt is marked
 * `exhausted` and left for the merchant to investigate.
 *
 * ── Signature verification ──────────────────────────────────────────────────
 * Every POST carries `X-SwiftChain-Signature: sha256=<hex>`, an
 * HMAC-SHA256 of the exact JSON body using the subscription's secret. The
 * secret is generated on registration/rotation and never stored or returned
 * in plaintext again — only its hash-backed comparisons are needed after
 * that point.
 */

import crypto from 'crypto';
import axios from 'axios';
import { StatusCodes } from 'http-status-codes';
import { Types, SortOrder } from 'mongoose';
import {
  WebhookSubscription,
  IWebhookSubscription,
  WebhookEvent,
} from '../models/WebhookSubscription';
import {
  WebhookDeliveryAttempt,
  IWebhookDeliveryAttempt,
  WebhookDeliveryStatus,
} from '../models/WebhookDeliveryAttempt';
import { IDelivery, DeliveryStatus } from '../models/Delivery';
import AppError from '../utils/AppError';
import env from '../config/env';
import { isEnabled } from '../config/flags';
import logger from '../config/logger';
import type {
  EscrowVerificationProof,
  EscrowVerificationResponse,
} from '../interfaces/escrowVerification';

// ─── DTOs ──────────────────────────────────────────────────────────────────────

export const DEFAULT_WEBHOOK_SCHEMA_VERSION = '1.0';

export interface RegisterWebhookInput {
  merchantId: string;
  url: string;
  events: WebhookEvent[];
  allowBatch?: boolean;
  description?: string;
}

export interface UpdateWebhookInput {
  url?: string;
  events?: WebhookEvent[];
  allowBatch?: boolean;
  isActive?: boolean;
  description?: string;
}

/** Registration/rotation result — the only time the plaintext secret is available. */
export interface WebhookWithSecret {
  webhook: IWebhookSubscription;
  secret: string;
}

interface PendingBatchItem {
  attempt: IWebhookDeliveryAttempt;
  payload: Record<string, unknown>;
  event: WebhookEvent;
  delivery: IDelivery;
}

interface PendingBatchQueue {
  webhook: IWebhookSubscription;
  items: PendingBatchItem[];
  timer: NodeJS.Timeout | null;
}

// ─── Status → event mapping ─────────────────────────────────────────────────

/** Mirrors `notificationService`'s STATUS_EVENTS: internal statuses raise no event. */
const STATUS_EVENTS: Partial<Record<DeliveryStatus, WebhookEvent>> = {
  [DeliveryStatus.PENDING]: WebhookEvent.DELIVERY_PENDING,
  [DeliveryStatus.FUNDED]: WebhookEvent.DELIVERY_FUNDED,
  [DeliveryStatus.ASSIGNED]: WebhookEvent.DELIVERY_ASSIGNED,
  [DeliveryStatus.IN_PROGRESS]: WebhookEvent.DELIVERY_IN_PROGRESS,
  [DeliveryStatus.COMPLETED]: WebhookEvent.DELIVERY_COMPLETED,
  [DeliveryStatus.CANCELLED]: WebhookEvent.DELIVERY_CANCELLED,
};

function isDuplicateKeyError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 11000;
}

// ─── Service ───────────────────────────────────────────────────────────────────

export class WebhookService {
  private flushWindowMs: number = env.WEBHOOK_BATCH_FLUSH_WINDOW_MS;
  private pendingBatches: Map<string, PendingBatchQueue> = new Map();

  /** Set the flush window (ms) for grouping batched webhook deliveries. */
  setFlushWindowMs(ms: number): void {
    this.flushWindowMs = ms;
  }

  /** Get the configured flush window (ms). */
  getFlushWindowMs(): number {
    return this.flushWindowMs;
  }

  /** Cancel all pending timers and clear all pending batch queues. */
  clearPendingBatches(): void {
    for (const queue of this.pendingBatches.values()) {
      if (queue.timer) clearTimeout(queue.timer);
    }
    this.pendingBatches.clear();
  }

  // ── Registry ────────────────────────────────────────────────────────────

  /** Register a new endpoint for a merchant. Generates and returns a one-time secret. */
  async registerWebhook(input: RegisterWebhookInput): Promise<WebhookWithSecret> {
    this.assertValidObjectId(input.merchantId, 'merchantId');
    this.assertValidUrl(input.url);

    if (!input.events || input.events.length === 0) {
      throw new AppError('At least one event must be selected.', StatusCodes.BAD_REQUEST);
    }

    const secret = this.generateSecret();

    const webhook = await WebhookSubscription.create({
      merchantId: input.merchantId,
      url: input.url,
      secret,
      events: input.events,
      allowBatch: input.allowBatch ?? false,
      description: input.description,
    });

    logger.info(
      `[WebhookService] Registered webhook — merchant=${input.merchantId} id=${String(
        webhook._id,
      )}`,
    );

    return { webhook, secret };
  }

  /** List a merchant's registered webhooks, newest first. Secret is never included. */
  /**
   * One page of the merchant's registered webhooks.
   *
   * `filter`/`sort` come from the shared query middleware whitelist; scoping
   * to the authenticated merchant happens here.
   */
  async listForMerchant(
    merchantId: string,
    options: {
      filter?: Record<string, unknown>;
      page?: number;
      limit?: number;
      sort?: Record<string, SortOrder>;
    } = {},
  ): Promise<{
    data: IWebhookSubscription[];
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  }> {
    this.assertValidObjectId(merchantId, 'merchantId');
    const { filter = {}, page = 1, limit = 20, sort = { createdAt: -1 } } = options;

    const query = { ...filter, merchantId };
    const skip = (page - 1) * limit;
    const [data, total] = await Promise.all([
      WebhookSubscription.find(query).sort(sort).skip(skip).limit(limit),
      WebhookSubscription.countDocuments(query),
    ]);

    return {
      data,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  /** Fetch one webhook, scoped to its owning merchant. */
  async getById(merchantId: string, id: string): Promise<IWebhookSubscription> {
    this.assertValidObjectId(merchantId, 'merchantId');
    this.assertValidObjectId(id, 'id');

    const webhook = await WebhookSubscription.findOne({ _id: id, merchantId });
    if (!webhook) {
      throw new AppError('Webhook not found.', StatusCodes.NOT_FOUND);
    }
    return webhook;
  }

  /** Update a merchant's webhook. */
  async updateWebhook(
    merchantId: string,
    id: string,
    input: UpdateWebhookInput,
  ): Promise<IWebhookSubscription> {
    if (input.url !== undefined) this.assertValidUrl(input.url);
    if (input.events !== undefined && input.events.length === 0) {
      throw new AppError('At least one event must be selected.', StatusCodes.BAD_REQUEST);
    }

    const webhook = await this.getById(merchantId, id);

    if (input.url !== undefined) webhook.url = input.url;
    if (input.events !== undefined) webhook.events = input.events;
    if (input.allowBatch !== undefined) webhook.allowBatch = input.allowBatch;
    if (input.isActive !== undefined) webhook.isActive = input.isActive;
    if (input.description !== undefined) webhook.description = input.description;

    await webhook.save();
    return webhook;
  }

  /** Permanently remove a webhook registration. */
  async deleteWebhook(merchantId: string, id: string): Promise<void> {
    const webhook = await this.getById(merchantId, id);
    await webhook.deleteOne();
    logger.info(`[WebhookService] Deleted webhook — merchant=${merchantId} id=${id}`);
  }

  /** Issue a new signing secret, invalidating the old one immediately. */
  async rotateSecret(merchantId: string, id: string): Promise<WebhookWithSecret> {
    this.assertValidObjectId(merchantId, 'merchantId');
    this.assertValidObjectId(id, 'id');

    const secret = this.generateSecret();
    const webhook = await WebhookSubscription.findOneAndUpdate(
      { _id: id, merchantId },
      { $set: { secret } },
      { new: true },
    );

    if (!webhook) {
      throw new AppError('Webhook not found.', StatusCodes.NOT_FOUND);
    }

    logger.info(`[WebhookService] Rotated secret — merchant=${merchantId} id=${id}`);
    return { webhook, secret };
  }

  // ── Dispatch ────────────────────────────────────────────────────────────

  /** Dispatch a confirmed escrow event through the existing signed/retryable path. */
  async dispatchEscrowEvent(
    delivery: IDelivery,
    escrowId: string,
    status: 'locked' | 'released',
    proof: EscrowVerificationProof,
    stale: boolean,
    verification?: EscrowVerificationResponse,
  ): Promise<void> {
    const event = status === 'locked' ? WebhookEvent.ESCROW_VERIFIED : WebhookEvent.ESCROW_RELEASED;
    const merchantId = delivery.sender ?? delivery.userId;
    if (!merchantId || !Types.ObjectId.isValid(String(merchantId))) {
      logger.debug(
        `[WebhookService] Delivery ${String(
          delivery._id,
        )} has no identifiable merchant; skipping escrow event`,
      );
      return;
    }

    try {
      const subscriptions = await WebhookSubscription.find({
        merchantId,
        isActive: true,
        events: event,
      }).select('+secret');

      if (subscriptions.length === 0) return;

      const payload: Record<string, unknown> = {
        event,
        schemaVersion: DEFAULT_WEBHOOK_SCHEMA_VERSION,
        timestamp: new Date().toISOString(),
        data: {
          deliveryId: String(delivery._id),
          escrowId,
          status,
          proof,
          stale,
          ...(verification ? { verification } : {}),
        },
      };

      await Promise.all(
        subscriptions.map((webhook) => {
          const transactionIdentity = proof.transactionHash ?? String(proof.ledger ?? 'unknown');
          const idempotencyKey = `${String(
            webhook._id,
          )}:${event}:${escrowId}:${transactionIdentity}`;
          return this.createAndSendAttempt(webhook, event, delivery, payload, idempotencyKey);
        }),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      logger.error(
        `[WebhookService] Escrow dispatch failed for delivery=${String(delivery._id)}: ${message}`,
      );
    }
  }

  /**
   * Notify every active webhook a merchant has registered for this delivery's
   * new status. Never throws — a merchant's unreachable server must not roll
   * back a delivery transition that already committed.
   */
  async dispatchDeliveryEvent(delivery: IDelivery, status: DeliveryStatus): Promise<void> {
    const event = STATUS_EVENTS[status];
    if (!event) {
      logger.debug(`[WebhookService] Status '${status}' raises no webhook event; skipping`);
      return;
    }

    const merchantId = delivery.sender ?? delivery.userId;
    if (!merchantId || !Types.ObjectId.isValid(String(merchantId))) {
      logger.debug(
        `[WebhookService] Delivery ${String(delivery._id)} has no identifiable merchant; skipping`,
      );
      return;
    }

    try {
      const subscriptions = await WebhookSubscription.find({
        merchantId,
        isActive: true,
        events: event,
      }).select('+secret');

      if (subscriptions.length === 0) return;

      const payload = this.buildPayload(delivery, event, status);

      await Promise.all(
        subscriptions.map((webhook) => {
          if (webhook.allowBatch) {
            return this.queueBatchedAttempt(webhook, event, delivery, payload);
          }
          return this.createAndSendAttempt(webhook, event, delivery, payload);
        }),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      logger.error(
        `[WebhookService] Dispatch failed for delivery=${String(delivery._id)}: ${message}`,
      );
    }
  }

  /** Dispatch a handoff verification or failure event to merchant webhooks. */
  async dispatchHandoffEvent(
    delivery: IDelivery,
    event: WebhookEvent.HANDOFF_VERIFIED | WebhookEvent.HANDOFF_FAILED,
    details: { reason?: string; proofReference?: string; verificationReference?: string } = {},
  ): Promise<void> {
    const merchantId = delivery.sender ?? delivery.userId;
    if (!merchantId || !Types.ObjectId.isValid(String(merchantId))) {
      logger.debug(
        `[WebhookService] Delivery ${String(delivery._id)} has no identifiable merchant; skipping`,
      );
      return;
    }

    try {
      const subscriptions = await WebhookSubscription.find({
        merchantId,
        isActive: true,
        events: event,
      }).select('+secret');

      if (subscriptions.length === 0) return;

      const payload = this.buildHandoffPayload(delivery, event, details);
      await Promise.all(
        subscriptions.map((webhook) =>
          webhook.allowBatch
            ? this.queueBatchedAttempt(webhook, event, delivery, payload)
            : this.createAndSendAttempt(webhook, event, delivery, payload),
        ),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      logger.error(
        `[WebhookService] Handoff dispatch failed for delivery=${String(delivery._id)}: ${message}`,
      );
    }
  }

  /** Dispatch an escrow verification outcome using the normal signed/retryable webhook path. */
  async dispatchEscrowVerificationEvent(
    delivery: IDelivery,
    event: WebhookEvent.ESCROW_VERIFIED | WebhookEvent.ESCROW_DRIFT_DETECTED | WebhookEvent.ESCROW_PROOF_EXPIRED,
    details: { escrowId: string; network: string; outcome: string; proofReference?: string; driftDelta?: number; expiresAt?: string },
  ): Promise<void> {
    const merchantId = delivery.sender ?? delivery.userId;
    if (!merchantId || !Types.ObjectId.isValid(String(merchantId))) return;
    try {
      const subscriptions = await WebhookSubscription.find({ merchantId, isActive: true, events: event }).select('+secret');
      const payload = {
        schemaVersion: DEFAULT_WEBHOOK_SCHEMA_VERSION,
        event,
        escrowId: details.escrowId,
        network: details.network,
        outcome: details.outcome,
        proofReference: details.proofReference ?? null,
        driftDelta: details.driftDelta ?? null,
        expiresAt: details.expiresAt ?? null,
        occurredAt: new Date().toISOString(),
      };
      await Promise.all(subscriptions.map((webhook) =>
        webhook.allowBatch
          ? this.queueBatchedAttempt(webhook, event, delivery, payload)
          : this.createAndSendAttempt(webhook, event, delivery, payload),
      ));
    } catch (error) {
      logger.error(`[WebhookService] Escrow verification event dispatch failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Create the attempt record, then perform the first send. */
  private async createAndSendAttempt(
    webhook: IWebhookSubscription,
    event: WebhookEvent,
    delivery: IDelivery,
    payload: Record<string, unknown>,
    idempotencyKey?: string,
  ): Promise<void> {
    if (idempotencyKey && (await WebhookDeliveryAttempt.exists({ idempotencyKey }))) return;

    let attempt: IWebhookDeliveryAttempt;
    try {
      attempt = await WebhookDeliveryAttempt.create({
        webhook: webhook._id,
        merchantId: webhook.merchantId,
        event,
        delivery: delivery._id,
        payload,
        maxAttempts: env.WEBHOOK_MAX_RETRIES,
        ...(idempotencyKey ? { idempotencyKey } : {}),
      });
    } catch (error) {
      if (idempotencyKey && isDuplicateKeyError(error)) {
        logger.debug(`[WebhookService] Duplicate escrow event skipped key=${idempotencyKey}`);
        return;
      }
      throw error;
    }

    await this.sendAttempt(attempt, webhook);
  }

  /**
   * Queue an attempt for batched delivery. A WebhookDeliveryAttempt is created
   * in PENDING status immediately to preserve per-event tracking, and will be
   * dispatched along with other events within the flush window.
   */
  async queueBatchedAttempt(
    webhook: IWebhookSubscription,
    event: WebhookEvent,
    delivery: IDelivery,
    payload: Record<string, unknown>,
  ): Promise<IWebhookDeliveryAttempt> {
    const attempt = await WebhookDeliveryAttempt.create({
      webhook: webhook._id,
      merchantId: webhook.merchantId,
      event,
      delivery: delivery._id,
      payload,
      status: WebhookDeliveryStatus.PENDING,
      maxAttempts: env.WEBHOOK_MAX_RETRIES,
    });

    const webhookId = String(webhook._id);
    let queue = this.pendingBatches.get(webhookId);
    if (!queue) {
      queue = {
        webhook,
        items: [],
        timer: null,
      };
      this.pendingBatches.set(webhookId, queue);
    }

    queue.items.push({ attempt, payload, event, delivery });

    if (!queue.timer) {
      queue.timer = setTimeout(() => {
        void this.flushBatch(webhookId);
      }, this.flushWindowMs);
    }

    return attempt;
  }

  /**
   * Flush and dispatch all buffered events for a given subscription.
   */
  async flushBatch(webhookId: string): Promise<void> {
    const queue = this.pendingBatches.get(webhookId);
    if (!queue || queue.items.length === 0) return;

    if (queue.timer) {
      clearTimeout(queue.timer);
      queue.timer = null;
    }

    const items = [...queue.items];
    queue.items = [];
    this.pendingBatches.delete(webhookId);

    const webhook = queue.webhook;
    const batchPayload = this.buildBatchPayload(items);
    const body = JSON.stringify(batchPayload);
    const signature = this.sign(body, webhook.secret);

    try {
      const response = await axios.post(webhook.url, batchPayload, {
        timeout: env.WEBHOOK_REQUEST_TIMEOUT_MS,
        headers: {
          'Content-Type': 'application/json',
          'X-SwiftChain-Event': WebhookEvent.DELIVERY_BATCH,
          'X-SwiftChain-Batch-Size': String(items.length),
          'X-SwiftChain-Signature': signature,
          'X-SwiftChain-Timestamp': new Date().toISOString(),
        },
        validateStatus: (statusCode) => statusCode >= 200 && statusCode < 300,
        transformRequest: [() => body],
      });

      const now = new Date();
      await Promise.all(
        items.map(async (item) => {
          item.attempt.attempts += 1;
          item.attempt.status = WebhookDeliveryStatus.SUCCESS;
          item.attempt.lastAttemptAt = now;
          item.attempt.lastStatusCode = response.status;
          item.attempt.lastError = undefined;
          item.attempt.nextRetryAt = null;
          await item.attempt.save();
        }),
      );

      logger.info(
        `[WebhookService] Batched delivery successful — webhook=${webhookId} events=${items.length} status=${response.status}`,
      );
    } catch (error) {
      const isAxios =
        axios.isAxiosError(error) || Boolean((error as { isAxiosError?: boolean })?.isAxiosError);
      const statusCode = isAxios
        ? (error as { response?: { status?: number } })?.response?.status
        : undefined;
      const message =
        error instanceof Error
          ? error.message
          : (error as { message?: string })?.message ?? 'Unknown error';
      const now = new Date();

      await Promise.all(
        items.map(async (item) => {
          const attemptNumber = item.attempt.attempts + 1;
          item.attempt.attempts = attemptNumber;
          item.attempt.lastAttemptAt = now;
          item.attempt.lastStatusCode = statusCode;
          item.attempt.lastError = message;

          if (attemptNumber >= item.attempt.maxAttempts) {
            item.attempt.status = WebhookDeliveryStatus.EXHAUSTED;
            item.attempt.nextRetryAt = null;
            logger.warn(
              `[WebhookService] Exhausted retries for batched event — webhook=${webhookId} event=${item.event}: ${message}`,
            );
          } else {
            item.attempt.status = WebhookDeliveryStatus.FAILED;
            item.attempt.nextRetryAt = this.computeNextRetry(attemptNumber);
            logger.warn(
              `[WebhookService] Batched event delivery failed, will retry — webhook=${webhookId} event=${item.event}: ${message}`,
            );
          }
          await item.attempt.save();
        }),
      );
    }
  }

  /**
   * Dispatches all queued batches across all subscriptions immediately.
   */
  async flushAllBatches(): Promise<void> {
    const ids = Array.from(this.pendingBatches.keys());
    await Promise.all(ids.map((id) => this.flushBatch(id)));
  }

  /**
   * Perform a single HTTP POST for a delivery attempt and record the
   * outcome. Used both for the first send and for retries from the sweep.
   */
  async sendAttempt(
    attempt: IWebhookDeliveryAttempt,
    webhookInput?: IWebhookSubscription,
  ): Promise<void> {
    const webhook =
      webhookInput ?? (await WebhookSubscription.findById(attempt.webhook).select('+secret'));

    if (!webhook || !webhook.isActive) {
      attempt.status = WebhookDeliveryStatus.EXHAUSTED;
      attempt.lastError = 'Webhook subscription is missing or inactive.';
      attempt.nextRetryAt = null;
      await attempt.save();
      return;
    }

    const body = JSON.stringify(attempt.payload);
    const signature = this.sign(body, webhook.secret);
    const attemptNumber = attempt.attempts + 1;

    try {
      const response = await axios.post(webhook.url, attempt.payload, {
        timeout: env.WEBHOOK_REQUEST_TIMEOUT_MS,
        headers: {
          'Content-Type': 'application/json',
          'X-SwiftChain-Event': attempt.event,
          'X-SwiftChain-Delivery-Id': String(attempt.delivery),
          'X-SwiftChain-Attempt-Id': String(attempt._id),
          'X-SwiftChain-Signature': signature,
          'X-SwiftChain-Timestamp': new Date().toISOString(),
        },
        validateStatus: (statusCode) => statusCode >= 200 && statusCode < 300,
        // Re-serialize would break the signature; axios only serializes
        // objects for us, and JSON.stringify is deterministic for the plain
        // object payload we build, so `body` above matches what is sent.
        transformRequest: [() => body],
      });

      attempt.attempts = attemptNumber;
      attempt.status = WebhookDeliveryStatus.SUCCESS;
      attempt.lastAttemptAt = new Date();
      attempt.lastStatusCode = response.status;
      attempt.lastError = undefined;
      attempt.nextRetryAt = null;
      await attempt.save();

      logger.info(
        `[WebhookService] Delivered — webhook=${String(webhook._id)} event=${attempt.event} ` +
          `attempt=${attemptNumber} status=${response.status}`,
      );
    } catch (error) {
      const isAxios =
        axios.isAxiosError(error) || Boolean((error as { isAxiosError?: boolean })?.isAxiosError);
      const statusCode = isAxios
        ? (error as { response?: { status?: number } })?.response?.status
        : undefined;
      const message =
        error instanceof Error
          ? error.message
          : (error as { message?: string })?.message ?? 'Unknown error';

      attempt.attempts = attemptNumber;
      attempt.lastAttemptAt = new Date();
      attempt.lastStatusCode = statusCode;
      attempt.lastError = message;

      if (attemptNumber >= attempt.maxAttempts) {
        attempt.status = WebhookDeliveryStatus.EXHAUSTED;
        attempt.nextRetryAt = null;
        logger.warn(
          `[WebhookService] Exhausted retries — webhook=${String(webhook._id)} ` +
            `event=${attempt.event} attempts=${attemptNumber}: ${message}`,
        );
      } else {
        attempt.status = WebhookDeliveryStatus.FAILED;
        attempt.nextRetryAt = this.computeNextRetry(attemptNumber);
        logger.warn(
          `[WebhookService] Delivery failed, will retry — webhook=${String(webhook._id)} ` +
            `event=${
              attempt.event
            } attempt=${attemptNumber} nextRetryAt=${attempt.nextRetryAt.toISOString()}: ${message}`,
        );
      }

      await attempt.save();
    }
  }

  /**
   * Retry every due, retryable attempt. Called by the retry sweep job.
   *
   * @returns Number of attempts processed in this sweep.
   */
  async retryDueAttempts(): Promise<number> {
    if (!isEnabled('webhookBatching')) {
      logger.debug('[WebhookService] Webhook retry batching is disabled by feature flag.');
      return 0;
    }

    const due = await WebhookDeliveryAttempt.find({
      status: WebhookDeliveryStatus.FAILED,
      nextRetryAt: { $lte: new Date() },
    })
      .sort({ nextRetryAt: 1 })
      .limit(env.WEBHOOK_RETRY_BATCH_SIZE);

    if (due.length === 0) return 0;

    await Promise.all(due.map((attempt) => this.sendAttempt(attempt)));
    return due.length;
  }

  // ── Signing ─────────────────────────────────────────────────────────────

  /** Compute the `sha256=<hex>` signature merchants verify against. */
  sign(body: string, secret: string): string {
    const digest = crypto.createHmac('sha256', secret).update(body).digest('hex');
    return `sha256=${digest}`;
  }

  /**
   * Constant-time comparison a merchant's server (or our own tests) can use
   * to verify an inbound `X-SwiftChain-Signature` header.
   */
  verifySignature(body: string, signatureHeader: string, secret: string): boolean {
    const expected = Buffer.from(this.sign(body, secret));
    const actual = Buffer.from(signatureHeader);

    if (expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(expected, actual);
  }

  // ── Helpers ─────────────────────────────────────────────────────────────

  private generateSecret(): string {
    return crypto.randomBytes(32).toString('hex');
  }

  private buildPayload(
    delivery: IDelivery,
    event: WebhookEvent,
    status: DeliveryStatus,
    schemaVersion: string = DEFAULT_WEBHOOK_SCHEMA_VERSION,
  ): Record<string, unknown> {
    return {
      event,
      schemaVersion,
      timestamp: new Date().toISOString(),
      data: {
        deliveryId: String(delivery._id),
        trackingNumber: delivery.trackingNumber,
        status,
        driverId: delivery.driverId,
      },
    };
  }

  private buildHandoffPayload(
    delivery: IDelivery,
    event: WebhookEvent.HANDOFF_VERIFIED | WebhookEvent.HANDOFF_FAILED,
    details: { reason?: string; proofReference?: string; verificationReference?: string },
  ): Record<string, unknown> {
    const proofReference =
      details.proofReference ??
      delivery.proofOfDelivery?.contentHash ??
      delivery.proofOfDelivery?.imageUrl ??
      delivery.handoffTokenHash ??
      String(delivery._id);

    return {
      event,
      schemaVersion: DEFAULT_WEBHOOK_SCHEMA_VERSION,
      timestamp: new Date().toISOString(),
      data: {
        deliveryId: String(delivery._id),
        trackingNumber: delivery.trackingNumber,
        status: delivery.status,
        driverId: delivery.driverId,
        outcome: event === WebhookEvent.HANDOFF_VERIFIED ? 'verified' : 'failed',
        reason: details.reason,
        proofReference,
        verificationReference:
          details.verificationReference ?? delivery.handoffTokenUsedAt?.toISOString(),
        handoffTokenHash: delivery.handoffTokenHash,
        proofOfDelivery: delivery.proofOfDelivery
          ? {
              contentHash: delivery.proofOfDelivery.contentHash,
              imageUrl: delivery.proofOfDelivery.imageUrl,
              signedPayload: delivery.proofOfDelivery.signedPayload,
            }
          : undefined,
      },
    };
  }

  private buildBatchPayload(
    items: PendingBatchItem[],
    schemaVersion: string = DEFAULT_WEBHOOK_SCHEMA_VERSION,
  ): Record<string, unknown> {
    return {
      event: WebhookEvent.DELIVERY_BATCH,
      schemaVersion,
      timestamp: new Date().toISOString(),
      data: {
        batchSize: items.length,
        events: items.map((item) => item.payload),
      },
    };
  }

  /** Exponential backoff with +/-20% jitter, capped at `WEBHOOK_RETRY_MAX_MS`. */
  private computeNextRetry(attemptNumber: number): Date {
    const exponential = env.WEBHOOK_RETRY_BASE_MS * Math.pow(2, attemptNumber - 1);
    const capped = Math.min(exponential, env.WEBHOOK_RETRY_MAX_MS);
    const jitter = capped * 0.2 * (Math.random() * 2 - 1);
    return new Date(Date.now() + capped + jitter);
  }

  private assertValidObjectId(value: string, field: string): void {
    if (!Types.ObjectId.isValid(value)) {
      throw new AppError(`${field} must be a valid ObjectId.`, StatusCodes.BAD_REQUEST);
    }
  }

  private assertValidUrl(url: string): void {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'https:' && env.NODE_ENV === 'production') {
        throw new Error('non-https');
      }
    } catch {
      throw new AppError('url must be a valid HTTPS URL.', StatusCodes.BAD_REQUEST);
    }
  }
}

export const webhookService = new WebhookService();
export default webhookService;
