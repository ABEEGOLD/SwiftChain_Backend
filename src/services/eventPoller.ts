/**
 * eventPoller.ts
 *
 * Continuously ingests Soroban contract events into the EventLog and hands
 * each new event to the handler registered for its topic.
 *
 * Each cycle:
 *   1. Reads the IndexerStatus checkpoint for the configured network and asks
 *      the RPC node for the latest ledger.
 *   2. Pages through `getEvents` for every subscribed topic on the contract,
 *      from the ledger after the checkpoint up to the latest ledger.
 *   3. Records each event in EventLog (deduplicated on
 *      {transactionHash, eventType}) and dispatches it to its handler.
 *   4. Marks handler failures as `failed` with the error message and schedules
 *      the first retry (`nextRetryAt`) for the EventLog retry job. A failure
 *      does not block the checkpoint.
 *   5. Advances IndexerStatus.lastProcessedLedger to the ledger it synced to.
 *
 * monitorService.checkIndexerLag compares that checkpoint with the network
 * ledger to report indexer lag.
 */

import { createHash } from 'crypto';
import { rpc as StellarRpc, xdr } from '@stellar/stellar-sdk';
import EventLog, { IEventLog } from '../models/EventLog';
import type { CorrelatedEntityType } from '../models/EventCorrelation';
import { IndexerStatus } from '../models/IndexerStatus';
import { escrowIndexerConfig } from '../config/escrow';
import env from '../config/env';
import { stellarConfig } from '../config/stellar';
import env from '../config/env';
import { escrowIndexerConfig } from '../config/escrow';
import { IndexerStatus } from '../models/IndexerStatus';
import logger from '../config/logger';
import { entityIdFromEvent, indexerLog } from '../utils/indexerLog';
import { nextEventLogRetryAt } from '../utils/eventLogBackoff';
import { computeEventHashFromRpcEvent } from '../utils/eventHash';
import { handleEscrowFundedEvent } from '../indexer/escrowHandlers';
import {
  EventFamily,
  EventPayloadValidationError,
  getEventPayloadSchema,
  validateSorobanEventPayload,
} from '../validators/eventSchemas';
import prometheusMetricsService from './prometheusMetricsService';
import { contractAbiService } from './contractAbiService';
import { eventCorrelationService, extractEntityFromRpcEvent } from './eventCorrelationService';
import type { ISorobanRpcClient, SorobanGetEventsRequest } from './providers/sorobanRpcClient';
import { eventCorrelationService, extractEntityFromRpcEvent } from './eventCorrelationService';
import type { SorobanGetEventsRequest } from './providers/sorobanRpcClient';
import { defaultSorobanRpcClient } from './providers/adapters';
import { contractAbiService } from './contractAbiService';
import {
  EventPayloadValidationError,
  getEventPayloadSchema,
  validateSorobanEventPayload,
} from '../validators/eventSchemas';
import type { EventFamily } from '../validators/eventSchemas';

// ─── Types ─────────────────────────────────────────────────────────────────────

/** Event domains recorded in EventLog (matches the model's `eventType` enum). */
export async function resolveStartLedger(): Promise<number> {
  const lastFromEventLog = await EventLog.findOne(
    {},
    { ledgerSequence: 1 },
    { sort: { ledgerSequence: -1 }, lean: true },
  );
  if (!lastFromEventLog) {
    logger.warn(
      `[EventPoller] No event log entries found; starting from stellar network initial ledger ${stellarConfig.initialLedger}`,
    );
    return stellarConfig.initialLedger;
  }
  logger.debug(
    `[EventPoller] Resolved start ledger from event log: ${lastFromEventLog.ledgerSequence + 1}`,
  );
  return lastFromEventLog.ledgerSequence + 1;
}

export function compareEventOrder(
  a: StellarRpc.Api.EventResponse,
  b: StellarRpc.Api.EventResponse,
): number {
  if (a.ledger !== b.ledger) {
    return a.ledger - b.ledger;
  }
  return a.txHash.localeCompare(b.txHash);
}

export type IndexedEventType = 'delivery' | 'escrow' | 'dispute' | 'reputation' | 'milestone';

/** Routes one contract event topic to the handler for its domain. */
export interface EventSubscription {
  eventType: IndexedEventType;
  /** Contract event topic symbol, e.g. `escrow_funded`. */
  topic: string;
  handle: (event: StellarRpc.Api.EventResponse) => Promise<unknown>;
}

export interface EventPollerOptions {
  rpc: ISorobanRpcClient;
  /** Network alias the IndexerStatus checkpoint is stored under. */
  network: string;
  contractId: string;
  subscriptions: EventSubscription[];
  /** Base milliseconds between poll cycles. */
  intervalMs: number;
  /**
   * Half-width of the jitter window as a fraction of `intervalMs`. Range 0–0.5.
   * Defaults to 0 (no jitter) when omitted.
   */
  jitterRatio?: number;
  /** Events requested per `getEvents` page. */
  jitterRatio?: number;
  pageSize: number;
  /** Validate decoded payloads with Zod before handler dispatch. Default: true. */
  validatePayloads?: boolean;
  /** Optional pause predicate (defaults to ContractAbiService hard-mismatch pause state). */
  isPaused?: () => boolean;
}

export interface PollCycleResult {
  fromLedger: number;
  toLedger: number;
  /** Events returned by the RPC node within the ledger window. */
  fetched: number;
  /** Events whose handler completed successfully. */
  processed: number;
  /** Events already recorded as processed or failed, so skipped. */
  duplicates: number;
  /** Events whose handler threw. They are recorded as `failed`. */
  failed: number;
}

type EventOutcome = 'processed' | 'duplicates' | 'failed';
const MAX_EVENTS_PER_INGEST_BATCH = 100;

/** The parts of an EventLog entry needed to find and re-dispatch its event. */
export type ReplayableEvent = Pick<
  IEventLog,
  'eventType' | 'transactionHash' | 'ledgerSequence' | 'eventData'
>;

/** Re-dispatches a recorded event; implemented by {@link EventPoller.replay}. */
export interface EventReplayer {
  replay(entry: ReplayableEvent): Promise<void>;
}

// ─── Constants ─────────────────────────────────────────────────────────────────

const DEFAULT_PAGE_SIZE = 100;
const DUPLICATE_KEY_ERROR_CODE = 11000;

export function computeJitteredInterval(baseMs: number, ratio: number): number {
  const boundedRatio = Math.min(0.5, Math.max(0, ratio));
  if (boundedRatio === 0) return baseMs;

  const variation = baseMs * boundedRatio;
  return Math.round(baseMs - variation + Math.random() * variation * 2);
}

/** Topic filter key as the RPC node expects it: the base64 XDR of the symbol. */
const topicKey = (topic: string): string => xdr.ScVal.scvSymbol(topic).toXDR('base64');

const isDuplicateKeyError = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  (error as { code?: number }).code === DUPLICATE_KEY_ERROR_CODE;

// ─── Jitter ────────────────────────────────────────────────────────────────────

/**
 * Return a randomised delay around `baseMs` to prevent multiple poller
 * instances from bursting into the RPC node at the same wall-clock moment.
 *
 * The effective interval is drawn uniformly from
 *   [base × (1 − ratio), base × (1 + ratio)]
 *
 * A ratio of 0 returns `baseMs` unchanged (no jitter). Ratios outside
 * [0, 0.5] are clamped.
 */
export const computeJitteredInterval = (baseMs: number, ratio: number): number => {
  const clampedRatio = Math.min(Math.max(ratio, 0), 0.5);
  if (clampedRatio === 0) return baseMs;
  const halfWindow = baseMs * clampedRatio;
  return Math.round(baseMs + (Math.random() * 2 - 1) * halfWindow);
};

/** Raised when a late replay reuses a recorded event key with a mutated payload. */
export class ConflictingEventReplayError extends Error {
  public readonly transactionHash: string;
  public readonly eventType: string;
  public readonly expectedPayloadHash: string;
  public readonly receivedPayloadHash: string;

  constructor(
    transactionHash: string,
    eventType: string,
    expectedPayloadHash: string,
    receivedPayloadHash: string,
  ) {
    super(
      `Conflicting replay detected for event (${eventType}, tx=${transactionHash}): ` +
        `expected payloadHash=${expectedPayloadHash}, received=${receivedPayloadHash}`,
    );
    this.name = 'ConflictingEventReplayError';
    this.transactionHash = transactionHash;
    this.eventType = eventType;
    this.expectedPayloadHash = expectedPayloadHash;
    this.receivedPayloadHash = receivedPayloadHash;
  }
}

/** Deterministic SHA-256 fingerprint of a Soroban event's raw XDR topic + value. */
export const computeEventPayloadHash = (event: StellarRpc.Api.EventResponse): string => {
  const hash = createHash('sha256');
  const topicXdrs = Array.isArray(event.topic)
    ? event.topic.map((item) =>
        typeof item?.toXDR === 'function' ? item.toXDR('base64') : String(item),
      )
    : [];
  const valueXdr =
    event.value && typeof event.value.toXDR === 'function'
      ? event.value.toXDR('base64')
      : String(event.value ?? '');
  hash.update(JSON.stringify({ topics: topicXdrs, value: valueXdr }));
  return hash.digest('hex');
};

// ─── Poller ────────────────────────────────────────────────────────────────────

export class EventPoller implements EventReplayer {
  private readonly options: EventPollerOptions;
  private readonly subscriptionsByTopic: Map<string, EventSubscription>;
  private readonly filters: SorobanGetEventsRequest['filters'];
  private readonly validatePayloads: boolean;
  private readonly isPaused: () => boolean;
  private readonly jitterRatio: number;
  private readonly batchSize: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight: Promise<void> | null = null;

  constructor(options: EventPollerOptions) {
    this.options = options;
    this.validatePayloads = options.validatePayloads ?? true;
    this.isPaused = options.isPaused ?? ((): boolean => contractAbiService.isIngestionPaused());
    this.jitterRatio = Math.min(0.5, Math.max(0, options.jitterRatio ?? 0));
    this.batchSize = Math.min(options.pageSize, MAX_EVENTS_PER_INGEST_BATCH);
    this.subscriptionsByTopic = new Map(
      options.subscriptions.map((subscription) => [topicKey(subscription.topic), subscription]),
    );
    this.filters = options.subscriptions.map((subscription) => ({
      type: 'contract',
      contractIds: [options.contractId],
      topics: [[topicKey(subscription.topic), '*']],
    }));
  }

  /** Whether cycles are currently being scheduled. */
  get isRunning(): boolean {
    return this.timer !== null;
  }

  /** Begin polling on the configured interval. Idempotent. */
  start(): void {
    if (this.timer) return;
    const interval = computeJitteredInterval(
      this.options.intervalMs,
      this.options.jitterRatio ?? 0,
    );
    this.timer = setInterval(() => {
      void this.runCycle();
    }, interval);
    this.timer = setInterval(
      () => {
        void this.runCycle();
      },
      computeJitteredInterval(this.options.intervalMs, this.jitterRatio),
    );
    void this.runCycle();
  }

  /** Stop scheduling new cycles. A cycle already in flight runs to completion. */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * Run one poll cycle. Errors propagate to the caller and leave the
   * checkpoint untouched, so the same ledgers are retried on the next cycle.
   */
  async pollOnce(): Promise<PollCycleResult> {
    const { network, rpc } = this.options;

    if (this.isPaused()) {
      const checkpoint = await IndexerStatus.findOne({ network }).lean();
      const ledger = checkpoint?.lastProcessedLedger ?? 0;
      logger.warn(
        `[EventPoller] Ingestion paused due to contract ABI mismatch — network=${network} ` +
          `checkpoint=${ledger}`,
      );
      return {
        fromLedger: ledger,
        toLedger: ledger,
        fetched: 0,
        processed: 0,
        duplicates: 0,
        failed: 0,
      };
    }

    const latest = await rpc.getLatestLedger();
    const toLedger = latest.sequence;

    const checkpoint = await IndexerStatus.findOne({ network }).lean();
    // With no checkpoint yet, begin at the head rather than replaying history.
    const fromLedger = checkpoint ? checkpoint.lastProcessedLedger + 1 : toLedger;

    const { contractId } = this.options;
    const result: PollCycleResult = {
      fromLedger,
      toLedger,
      fetched: 0,
      processed: 0,
      duplicates: 0,
      failed: 0,
    };

    if (fromLedger > toLedger) {
      indexerLog(
        'debug',
        '[EventPoller] No new ledgers to ingest',
        { ledgerSeq: toLedger, contractId },
        { network, fromLedger, toLedger },
      );
      return result;
    }

    indexerLog(
      'debug',
      '[EventPoller] Ingesting ledger range',
      { ledgerSeq: fromLedger, contractId },
      { network, fromLedger, toLedger },
    );

    let batch: Array<{ subscription: EventSubscription; event: StellarRpc.Api.EventResponse }> = [];
    for await (const event of this.fetchEvents(fromLedger, toLedger)) {
      result.fetched += 1;

      const subscription = this.subscriptionForEvent(event);
      if (!subscription) continue;

      batch.push({ subscription, event });
      if (batch.length >= this.batchSize) {
        const outcomes = await this.ingestBatch(batch);
        for (const outcome of outcomes) result[outcome] += 1;
        batch = [];
      }
    }

    if (batch.length > 0) {
      const outcomes = await this.ingestBatch(batch);
      for (const outcome of outcomes) result[outcome] += 1;
    }

    await IndexerStatus.updateOne(
      { network },
      { $set: { lastProcessedLedger: toLedger, lastProcessedAt: new Date() } },
      { upsert: true },
    );

    indexerLog(
      'debug',
      '[EventPoller] Checkpoint advanced',
      { ledgerSeq: toLedger, contractId },
      { network, previousLedger: fromLedger - 1 },
    );

    // An idle cycle runs every interval, so it is only worth a routine line.
    indexerLog(
      result.fetched > 0 ? 'info' : 'debug',
      '[EventPoller] Cycle complete',
      { ledgerSeq: toLedger, contractId },
      { network, ...result },
    );

    return result;
  }

  /**
   * Re-run one recorded event through the handler registered for its topic —
   * the same dispatch path {@link ingest} uses — without touching its EventLog
   * entry; the caller owns the outcome. EventLog keeps only a reference to the
   * event, so it is fetched back from the RPC node by ledger and event id.
   *
   * @throws when the node no longer serves the event (outside its retention
   *         window), when no subscription handles its topic, or when the
   *         handler itself throws.
   */
  async replay(entry: ReplayableEvent): Promise<void> {
    const event = await this.findRecordedEvent(entry);
    if (!event) {
      throw new Error(
        `Event for tx=${entry.transactionHash} is no longer available at ledger ${entry.ledgerSequence}`,
      );
    }

    const subscription = this.subscriptionForEvent(event);
    if (!subscription || subscription.eventType !== entry.eventType) {
      throw new Error(
        `No ${entry.eventType} subscription handles the event for tx=${entry.transactionHash}`,
      );
    }

    this.guardEventPayload(subscription, event);
    await subscription.handle(event);
  }

  /** Validate a decoded Soroban event against its registered Zod schema before dispatch. */
  private guardEventPayload(
    subscription: EventSubscription,
    event: StellarRpc.Api.EventResponse,
  ): void {
    if (!this.validatePayloads || subscription.eventType === 'milestone') {
      return;
    }

    const family = subscription.eventType as EventFamily;
    if (!getEventPayloadSchema(family, subscription.topic)) {
      return;
    }

    validateSorobanEventPayload(family, subscription.topic, event);
  }

  /** Find the event an EventLog entry recorded, matching on event id when one was stored. */
  private async findRecordedEvent(
    entry: ReplayableEvent,
  ): Promise<StellarRpc.Api.EventResponse | null> {
    const eventId = (entry.eventData as { eventId?: string } | null | undefined)?.eventId;

    for await (const event of this.fetchEvents(entry.ledgerSequence, entry.ledgerSequence)) {
      const matches = eventId ? event.id === eventId : event.txHash === entry.transactionHash;
      if (matches) return event;
    }
    return null;
  }

  /** Page through `getEvents` from `fromLedger`, yielding events up to `toLedger`. */
  private async *fetchEvents(
    fromLedger: number,
    toLedger: number,
  ): AsyncGenerator<StellarRpc.Api.EventResponse> {
    const { rpc } = this.options;
    let cursor: string | undefined;

    for (;;) {
      const page = await rpc.getEvents(
        cursor
          ? { filters: this.filters, cursor, limit: this.batchSize }
          : { filters: this.filters, startLedger: fromLedger, limit: this.batchSize },
      );

      if (page.events.length === 0) return;

      for (const event of page.events) {
        // Events arrive in ledger order, so the first event past the window ends the cycle.
        if (event.ledger > toLedger) return;
        yield event;
      }

      // A cursor that does not advance would page forever.
      if (page.cursor === cursor) return;
      cursor = page.cursor;
    }
  }

  private subscriptionForEvent(event: StellarRpc.Api.EventResponse): EventSubscription | undefined {
    const first = event.topic[0];
    return first ? this.subscriptionsByTopic.get(first.toXDR('base64')) : undefined;
  }

  /**
   * Record one event and dispatch it to its handler.
   *
   * A record already marked processed or failed is skipped. A record left
   * `pending` by an interrupted earlier cycle is processed again, which is why
   * handlers must be idempotent.
   */
  private async ingest(
    subscription: EventSubscription,
    event: StellarRpc.Api.EventResponse,
  ): Promise<EventOutcome> {
    const { eventType, handle, topic } = subscription;
    const transactionHash = event.txHash;
    const payloadHash = computeEventPayloadHash(event);
    const eventHash = computeEventHashFromRpcEvent(event, this.options.contractId);
    const context = {
      ledgerSeq: event.ledger,
      eventType,
      contractId: this.options.contractId,
      entityId: entityIdFromEvent(event),
    };

    const existing = await EventLog.findOne({ transactionHash, eventType }).lean();
    if (existing) {
      const recordedHash = (existing.eventData as { payloadHash?: string } | null | undefined)
        ?.payloadHash;
      if (recordedHash && recordedHash !== payloadHash) {
        prometheusMetricsService.recordIndexerIngestionError();
        logger.error(
          `[EventPoller] Conflicting late replay rejected — type=${eventType} tx=${transactionHash} ` +
            `ledger=${event.ledger}`,
        );
  private async ingestBatch(
    events: Array<{ subscription: EventSubscription; event: StellarRpc.Api.EventResponse }>,
  ): Promise<EventOutcome[]> {
    const keyFor = (eventType: string, transactionHash: string): string =>
      JSON.stringify([eventType, transactionHash]);
    const uniqueEvents = new Map<
      string,
      {
        subscription: EventSubscription;
        event: StellarRpc.Api.EventResponse;
        payloadHash: string;
        eventHash: string;
      }
    >();
    for (const item of events) {
      const key = keyFor(item.subscription.eventType, item.event.txHash);
      if (!uniqueEvents.has(key)) {
        uniqueEvents.set(key, {
          ...item,
          payloadHash: computeEventPayloadHash(item.event),
          eventHash: computeEventHashFromRpcEvent(item.event, this.options.contractId),
        });
      }
    }

    const filters = [...uniqueEvents.values()].map(({ subscription, event }) => ({
      eventType: subscription.eventType,
      transactionHash: event.txHash,
    }));
    const records = new Map(
      (await EventLog.find({ $or: filters })).map((record) => [
        keyFor(record.eventType, record.transactionHash),
        record,
      ]),
    );
    const existingKeys = new Set(records.keys());
    const newEvents = [...uniqueEvents.entries()].filter(([key]) => !existingKeys.has(key));

    if (newEvents.length > 0) {
      await EventLog.bulkWrite(
        newEvents.map(([, { subscription, event, payloadHash, eventHash }]) => ({
          updateOne: {
            filter: {
              eventType: subscription.eventType,
              transactionHash: event.txHash,
            },
            update: {
              $setOnInsert: {
                eventType: subscription.eventType,
                transactionHash: event.txHash,
                ledgerSequence: event.ledger,
                contractId: this.options.contractId,
                eventHash,
                eventData: {
                  eventId: event.id,
                  ledgerClosedAt: event.ledgerClosedAt,
                  payloadHash,
                },
                status: 'pending',
                processedAt: null,
              },
            },
            upsert: true,
          },
        })),
        { ordered: false },
      );

      const createdRecords = await EventLog.find({
        $or: newEvents.map(([, { subscription, event }]) => ({
          eventType: subscription.eventType,
          transactionHash: event.txHash,
        })),
      });
      for (const record of createdRecords) {
        records.set(keyFor(record.eventType, record.transactionHash), record);
      }
    }

    const statusUpdates = new Map<
      string,
      { _id: IEventLog['_id']; update: Record<string, unknown> }
    >();
    const outcomes: EventOutcome[] = [];

    for (const { subscription, event } of events) {
      const { eventType, handle, topic } = subscription;
      const transactionHash = event.txHash;
      const key = keyFor(eventType, transactionHash);
      const record = records.get(key);
      if (!record) {
        throw new Error(`Failed to persist event log for transaction ${transactionHash}`);
      }

      const context = {
        ledgerSeq: event.ledger,
        eventType,
        contractId: this.options.contractId,
        entityId: entityIdFromEvent(event),
      };

      if (record.status !== 'pending') {
        indexerLog('debug', '[EventPoller] Duplicate event skipped', context, {
          topic,
          transactionHash,
          recordedStatus: record.status,
        });
        outcomes.push('duplicates');
        continue;
      }

      const prepared = uniqueEvents.get(key);
      if (!prepared) {
        throw new Error(`Missing prepared event data for transaction ${transactionHash}`);
      }
      const { payloadHash, eventHash } = prepared;
      const recordedPayloadHash = (record.eventData as { payloadHash?: string } | null)
        ?.payloadHash;
      if (recordedPayloadHash && recordedPayloadHash !== payloadHash) {
        throw new ConflictingEventReplayError(
          transactionHash,
          eventType,
          recordedPayloadHash,
          payloadHash,
        );
      }
      if (existing.status !== 'pending') {
        indexerLog('debug', '[EventPoller] Duplicate event skipped', context, {
          topic,
          transactionHash,
          recordedStatus: existing.status,
        });
        return 'duplicates';
      }
    }

    if (!existing) {
      try {
        await EventLog.create({
          eventType,
          transactionHash,
          ledgerSequence: event.ledger,
          contractId: this.options.contractId,
          eventHash,
          eventData: { eventId: event.id, ledgerClosedAt: event.ledgerClosedAt, payloadHash },
          status: 'pending',
        });
      } catch (error) {
        // A concurrent writer recorded the same event between our read and write.
        if (isDuplicateKeyError(error)) {
          indexerLog('debug', '[EventPoller] Duplicate event skipped', context, {
            topic,

      indexerLog('debug', '[EventPoller] Dispatching event to handler', context, {
        topic,
        transactionHash,
        resumed: existingKeys.has(key),
      });

      try {
        this.guardEventPayload(subscription, event);
        await handle(event);

        // Populate the event correlation index for tx/ledger -> off-chain entity lookups (#334).
        const target = extractEntityFromRpcEvent(eventType, event);
        if (target) {
          await eventCorrelationService.recordCorrelation({
            contractId: this.options.contractId,
            transactionHash,
            ledgerSequence: event.ledger,
            eventType,
            eventHash,
            eventLogId: record._id,
            topic,
            entityType: target.entityType,
            entityId: target.entityId,
            metadata: {
              eventId: event.id,
              ledgerClosedAt: event.ledgerClosedAt,
              payloadHash,
            },
          });
        }

        record.status = 'processed';
        record.processedAt = new Date();
        statusUpdates.set(key, {
          _id: record._id,
          update: { status: 'processed', processedAt: record.processedAt, eventHash },
        });
        indexerLog('debug', '[EventPoller] Event processed', context, { topic, transactionHash });
        outcomes.push('processed');
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        record.status = 'failed';
        statusUpdates.set(key, {
          _id: record._id,
          update: {
            status: 'failed',
            errorMessage,
            lastError: errorMessage,
            nextRetryAt: nextEventLogRetryAt(1),
          },
        });
        if (error instanceof EventPayloadValidationError) {
          logger.error(
            '[EventPoller] Event payload validation failed — skipping handler dispatch',
            {
              eventType,
              topic,
              transactionHash,
              ledger: event.ledger,
              issues: error.issues,
              error: errorMessage,
            },
          );
        } else {
          indexerLog('error', '[EventPoller] Handler failed', context, {
            topic,
            transactionHash,
            error: errorMessage,
          });
        }
        outcomes.push('failed');
      }
    }

    indexerLog('debug', '[EventPoller] Dispatching event to handler', context, {
      topic,
      transactionHash,
      resumed: existing !== null,
    });

    try {
      this.guardEventPayload(subscription, event);
      await handle(event);

      // Populate the event correlation index for tx/ledger -> off-chain entity lookups (#334).
      const target = extractEntityFromRpcEvent(eventType as CorrelatedEntityType, event);
      await Promise.all([
        EventLog.updateOne(
          { transactionHash, eventType },
          { $set: { status: 'processed', processedAt: new Date(), eventHash } },
        ),
        target
          ? eventCorrelationService.recordCorrelation({
              contractId: this.options.contractId,
              transactionHash,
              ledgerSequence: event.ledger,
              eventType: eventType as CorrelatedEntityType,
              eventHash,
              topic: target.topic ?? subscription.topic,
              entityType: target.entityType,
              entityId: target.entityId,
              metadata: { eventId: event.id, ledgerClosedAt: event.ledgerClosedAt },
            })
          : Promise.resolve(),
      ]);

      prometheusMetricsService.recordIndexerEventProcessed(eventType);
      indexerLog('debug', '[EventPoller] Event processed', context, { topic, transactionHash });
      return 'processed';
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      await EventLog.updateOne(
        { transactionHash, eventType },
        {
          status: 'failed',
          errorMessage,
          lastError: errorMessage,
          nextRetryAt: nextEventLogRetryAt(1),
        },
      );
      if (error instanceof EventPayloadValidationError) {
        prometheusMetricsService.recordIndexerIngestionError();
        logger.error('[EventPoller] Event payload validation failed — skipping handler dispatch', {
          eventType,
          topic: subscription.topic,
          transactionHash,
          ledger: event.ledger,
          issues: error.issues,
          error: errorMessage,
        });
      } else {
        prometheusMetricsService.recordIndexerEventFailed(eventType);
        indexerLog('error', '[EventPoller] Handler failed', context, {
          topic,
          transactionHash,
          error: errorMessage,
        });
      }
      return 'failed';
    if (statusUpdates.size > 0) {
      await EventLog.bulkWrite(
        [...statusUpdates.values()].map(({ _id, update }) => ({
          updateOne: { filter: { _id }, update: { $set: update } },
        })),
        { ordered: false },
      );
    }

    return outcomes;
  }

  /** Run a cycle unless one is already in flight, and log instead of throwing. */
  private runCycle(): Promise<void> {
    if (!this.inFlight) {
      this.inFlight = this.pollOnce()
        .then(
          () => undefined,
          (error: unknown) => {
            prometheusMetricsService.recordIndexerIngestionError();
            logger.error(
              `[EventPoller] Cycle failed — error="${
                error instanceof Error ? error.message : String(error)
              }"`,
            );
          },
        )
        .finally(() => {
          this.inFlight = null;
        });
    }
    return this.inFlight;
  }
}

// ─── Process-wide instance ─────────────────────────────────────────────────────

let activePoller: EventPoller | null = null;

const createDefaultPoller = (): EventPoller => {
  const { contractId, fundedEventTopic } = escrowIndexerConfig;

  return new EventPoller({
    rpc: defaultSorobanRpcClient,
    network: env.STELLAR_NETWORK,
    contractId,
    subscriptions: [
      {
        eventType: 'escrow',
        topic: fundedEventTopic,
        handle: (event) => handleEscrowFundedEvent(event, contractId),
      },
    ],
    intervalMs: env.INDEXER_POLL_INTERVAL_MS,
    jitterRatio: env.INDEXER_POLL_JITTER_RATIO,
    pageSize: DEFAULT_PAGE_SIZE,
  });
};

export const startEventPoller = (): void => {
  if (activePoller) return;

  if (!escrowIndexerConfig.contractId) {
    logger.warn('[EventPoller] ESCROW_CONTRACT_ID is not set; event polling is disabled.');
    return;
  }

  activePoller = createDefaultPoller();
  activePoller.start();
  indexerLog(
    'info',
    '[EventPoller] Started',
    { contractId: escrowIndexerConfig.contractId },
    { network: env.STELLAR_NETWORK, topic: escrowIndexerConfig.fundedEventTopic },
  );
};

/**
 * The replayer the EventLog retry path dispatches through: the running poller
 * when there is one, otherwise an idle poller with the same subscriptions
 * (it is never started, only used to replay). Null when no contract is
 * configured, since there is then nothing to replay against.
 */
export const getEventReplayer = (): EventReplayer | null => {
  if (activePoller) return activePoller;
  if (!escrowIndexerConfig.contractId) return null;
  return createDefaultPoller();
};

export const stopEventPoller = (): void => {
  if (!activePoller) return;

  activePoller.stop();
  activePoller = null;
  logger.info('[EventPoller] Stopped');
};
