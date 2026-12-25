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

import { createHash, randomUUID } from 'crypto';
import { rpc as StellarRpc, xdr } from '@stellar/stellar-sdk';
import EventLog, { IEventLog } from '../models/EventLog';
import { IndexerStatus } from '../models/IndexerStatus';
import { sorobanRpcClient, stellarConfig } from '../config/stellar';
import { escrowIndexerConfig } from '../config/escrow';
import env from '../config/env';
import { recordBatchWithCheckpoint } from './eventLogService';
import { contractAbiService } from './contractAbiService';
import { eventCorrelationService, extractEntityFromRpcEvent } from './eventCorrelationService';
import {
  EventFamily,
  getEventPayloadSchema,
  validateSorobanEventPayload,
} from '../validators/eventSchemas';
import { stellarConfig } from '../config/stellar';
import { escrowIndexerConfig } from '../config/escrow';
import env from '../config/env';
import logger from '../config/logger';
import prometheusMetricsService from './prometheusMetricsService';
import { entityIdFromEvent, indexerLog } from '../utils/indexerLog';
import { nextEventLogRetryAt } from '../utils/eventLogBackoff';
import { computeEventHashFromRpcEvent } from '../utils/eventHash';
import { handleEscrowFundedEvent } from '../indexer/escrowHandlers';
import { eventCorrelationService, extractEntityFromRpcEvent } from './eventCorrelationService';
import prometheusMetricsService from './prometheusMetricsService';
import { eventFeedService } from './eventFeedService';
import prometheusMetricsService from './prometheusMetricsService';
import type { SorobanGetEventsRequest } from './providers/sorobanRpcClient';
import { RpcCycleBudget, RpcTimeoutError } from './providers/rpcTimeoutBudget';
import prometheusMetricsService from './prometheusMetricsService';
import { defaultSorobanRpcClient } from './providers/adapters';
import prometheusMetricsService from './prometheusMetricsService';
import { contractAbiService } from './contractAbiService';
import {
  eventPayloadSchemas,
  getEventPayloadSchema,
  validateSorobanEventPayload,
} from '../validators/eventSchemas';
import type { EventFamily } from '../validators/eventSchemas';

import { ledgerRange } from './eventPollerRanges';
import { guardPayload } from './eventPayloadGuard';

export async function resolveStartLedger(
  network: string = env.STELLAR_NETWORK,
  initial = stellarConfig.initialLedger,
): Promise<number> {
  const checkpoint = await IndexerStatus.findOne({ network }).lean();
  return checkpoint ? checkpoint.lastProcessedLedger + 1 : initial;
}

export function clampColdStartLedger(configuredLedger: number, networkHead: number): number {
  return Math.min(Math.max(0, configuredLedger), Math.max(0, networkHead));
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

export async function poll(): Promise<void> {
  const startLedger = await resolveStartLedger();
  const cappedBatchSize = Math.min(INDEXER_BATCH_LEDGERS, BATCH_LEDGER_CAP);
  const endLedger = startLedger + cappedBatchSize - 1;
  logger.info(
    `[EventPoller] Polling ledger range ${startLedger}..${endLedger} (batch size ${cappedBatchSize})`,
  );
  const response = await sorobanRpcClient.getEvents({
    startLedger,
    endLedger,
    filters: [
      {
        type: 'contract',
        contractIds: [stellarConfig.escrowContractId ?? ''],
        topics: [[xdr.ScVal.scvSymbol('escrow_funded').toXDR('base64'), '*']],
      },
    ],
  });
  if (response.events.length === 0) {
    logger.info(
      `[EventPoller] No events in ledger range ${startLedger}..${endLedger} — checkpoint unchanged`,
    );
    return;
  }
  const orderedEvents = response.events.sort(compareEventOrder);
  const eventsToPersist = orderedEvents.map((event: StellarRpc.Api.EventResponse) => ({
    eventType: 'escrow' as const,
    transactionHash: event.txHash,
    ledgerSequence: event.ledger,
    contractId: undefined,
    eventData: { topic: event.topic.map((t) => t.toXDR('base64')), value: event.value },
    processedAt: null,
    status: 'pending' as const,
    errorMessage: null,
    retries: 0,
    lastError: null,
    nextRetryAt: null,
    deadLetteredAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  })) as unknown as IEventLog[];
  const checkpointLedger = endLedger;
  logger.info(
    `[EventPoller] Persisting ${eventsToPersist.length} events and advancing checkpoint to ledger ${checkpointLedger}`,
  );
  await recordBatchWithCheckpoint(eventsToPersist, checkpointLedger);
  logger.info(
    `[EventPoller] Batch persisted and checkpoint advanced to ledger ${checkpointLedger}`,
  );
}

export type IndexedEventType = 'delivery' | 'escrow' | 'dispute' | 'reputation' | 'milestone';

export interface EventSubscription {
  eventType: IndexedEventType;
  topic: string;
  handle: (event: StellarRpc.Api.EventResponse) => Promise<unknown>;
}

export interface EventPollerOptions {
  rpc: {
    getLatestLedger(): Promise<{ sequence: number }>;
    getEvents(args: {
      filters: unknown[];
      startLedger?: number;
      endLedger?: number;
      cursor?: string;
      limit?: number;
    }): Promise<{ events: StellarRpc.Api.EventResponse[]; cursor?: string }>;
  };
  network: string;
  contractId: string;
  subscriptions: EventSubscription[];
  intervalMs: number;
  /** Half-width of the jitter window as a fraction of intervalMs. Range 0-0.5. */
  jitterRatio?: number;
  pageSize: number;
  batchLedgers?: number;
  maxPayloadBytes?: number;
  /** Validate decoded payloads with Zod before handler dispatch. Default: true. */
  validatePayloads?: boolean;
  /** Optional pause predicate (defaults to ContractAbiService hard-mismatch pause state). */
  isPaused?: () => boolean;
}

export interface PollCycleResult {
  fromLedger: number;
  toLedger: number;
  fetched: number;
  processed: number;
  duplicates: number;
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

const DEFAULT_INTERVAL_MS = 10_000;
const DEFAULT_PAGE_SIZE = 100;
const DUPLICATE_KEY_ERROR_CODE = 11000;

export function computeJitteredInterval(baseMs: number, ratio: number): number {
  const safeRatio = Number.isFinite(ratio) ? Math.min(0.5, Math.max(0, ratio)) : 0;
  if (safeRatio === 0 || baseMs <= 0) return baseMs;
  const offset = (Math.random() * 2 - 1) * safeRatio * baseMs;
  return Math.round(baseMs + offset);
}

/** Topic filter key as the RPC node expects it: the base64 XDR of the symbol. */
const topicKey = (topic: string): string => xdr.ScVal.scvSymbol(topic).toXDR('base64');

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
  private consecutiveEmptyRuns = 0;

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

  get isRunning(): boolean {
    return this.timer !== null;
  }

  /** Begin polling on the configured interval. Idempotent. */
  start(): void {
    if (this.timer) return;
    const schedule = (): void => {
      if (this.timer === null) return;
      const interval = computeJitteredInterval(this.currentIntervalMs(), this.jitterRatio);
      prometheusMetricsService.recordIndexerPollState(interval, this.consecutiveEmptyRuns);
      this.timer = setTimeout(() => {
        void this.runCycle().finally(schedule);
      }, interval);
    };
    this.timer = setTimeout(() => {
      void this.runCycle().finally(schedule);
    }, 0);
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
    const correlationId = randomUUID();
    const budget = new RpcCycleBudget(env.INDEXER_CYCLE_BUDGET_MS, env.RPC_CALL_TIMEOUT_MS);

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

    const { sequence: head } = await rpc.getLatestLedger();
    const from = await resolveStartLedger(network, head);
    const result = await this.ingestRange(from, head, head);
    if (result.toLedger >= from) {
      await IndexerStatus.updateOne(
        { network },
        { $max: { lastProcessedLedger: result.toLedger }, $set: { lastProcessedAt: new Date() } },
        { upsert: true },
      );
      indexerLog(
        'debug',
        '[EventPoller] Checkpoint advanced',
        { ledgerSeq: result.toLedger, contractId: this.options.contractId },
        { network, previousLedger: from - 1 },
      );
    }
    indexerLog(
      result.fetched > 0 ? 'info' : 'debug',
      '[EventPoller] Cycle complete',
      { ledgerSeq: result.toLedger, contractId: this.options.contractId },
      { network, ...result },
    );
    return result;
  }

  async backfillContext(from: number, to: number): Promise<{ key: string; head: number }> {
    if (this.isPaused()) throw new Error('Indexer ingestion paused');
    const { network, contractId, subscriptions, rpc } = this.options;
    const topics = subscriptions.map((item) => item.topic).sort();
    return {
      key: JSON.stringify([network, contractId, topics, from, to]),
      head: (await rpc.getLatestLedger()).sequence,
    };
  }

  /** Shared bounded ingestion. Only the caller owns checkpoint advancement. */
  async ingestRange(
    from: number,
    to: number,
    head: number,
    dryRun = false,
  ): Promise<PollCycleResult> {
    const { network, contractId } = this.options;
    const range = ledgerRange(
      from,
      to,
      head,
      this.options.batchLedgers ?? env.INDEXER_BATCH_LEDGERS,
    );
    const { fromLedger, toLedger } = range ?? {
      fromLedger: from,
      toLedger: Math.min(from - 1, to, head),
    };
    const result: PollCycleResult = {
      fromLedger,
      toLedger,
      fetched: 0,
      processed: 0,
      duplicates: 0,
      failed: 0,
    };
    const updateEmptyState = (): void => {
      this.consecutiveEmptyRuns = result.fetched === 0 ? this.consecutiveEmptyRuns + 1 : 0;
      prometheusMetricsService.recordIndexerPollState(this.currentIntervalMs(), this.consecutiveEmptyRuns);
    };

    if (!range) {
      indexerLog(
        'debug',
        '[EventPoller] No new ledgers to ingest',
        { ledgerSeq: toLedger, contractId, correlationId },
        { network, fromLedger, toLedger },
      );
      return result;
    }

    indexerLog(
      'debug',
      '[EventPoller] Ingesting ledger range',
      { ledgerSeq: fromLedger, contractId, correlationId },
      { network, fromLedger, toLedger },
    );

    let batch: Array<{ subscription: EventSubscription; event: StellarRpc.Api.EventResponse }> = [];
    for await (const event of this.fetchEvents(fromLedger, toLedger)) {
      result.fetched += 1;
      if (dryRun) continue;

      const subscription = this.subscriptionForEvent(event);
      if (!subscription) continue;

      batch.push({ subscription, event });
      if (batch.length >= this.batchSize) {
        const outcomes = await this.ingestBatch(batch);
        for (const outcome of outcomes) result[outcome] += 1;
        batch = [];
      }
      throw error;
    }

    if (batch.length > 0) {
      const outcomes = await this.ingestBatch(batch, correlationId);
      for (const outcome of outcomes) result[outcome] += 1;
    }

    return result;
  }

  private currentIntervalMs(): number {
    return computeEmptyBackoff(
      this.options.intervalMs,
      this.consecutiveEmptyRuns,
      env.INDEXER_EMPTY_BACKOFF_THRESHOLD,
      env.INDEXER_MAX_EMPTY_BACKOFF_MS,
    );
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
  ): Record<string, unknown> | null {
    if (!this.validatePayloads || subscription.eventType === 'milestone') {
      return null;
    }

    const family = subscription.eventType as EventFamily;
    if (!getEventPayloadSchema(family, subscription.topic)) {
      return null;
    }

    return validateSorobanEventPayload(family, subscription.topic, event);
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
    budget?: RpcCycleBudget,
  ): AsyncGenerator<StellarRpc.Api.EventResponse> {
    const { rpc } = this.options;
    let cursor: string | undefined;

    for (;;) {
      const page = await rpc.getEvents(
        cursor
          ? { filters: this.filters, cursor, limit: this.batchSize }
          : {
              filters: this.filters,
              startLedger: fromLedger,
              endLedger: toLedger + 1,
              limit: this.batchSize,
            },
      );

      if (page.events.length === 0) return;

      for (const event of page.events) {
        // Events arrive in ledger order, so the first event past the window ends the cycle.
        if (event.ledger > toLedger) return;
        if (event.ledger >= fromLedger) yield event;
      }

      // A cursor that does not advance would page forever.
      if (!page.cursor) {
        if (page.events.length >= this.batchSize) throw new Error('Missing event page cursor');
        return;
      }
      if (page.cursor === cursor) throw new Error('Stalled event page cursor');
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
    correlationId: string | null = null,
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
                network: this.options.network,
                ledgerSequence: event.ledger,
                contractId: this.options.contractId,
                eventHash,
                eventData: {
                  ...guardPayload(
                    event.value?.toXDR?.('base64') ?? '',
                    this.options.maxPayloadBytes ?? env.INDEXER_MAX_PAYLOAD_BYTES,
                    event.txHash,
                    subscription.topic,
                  ),
                  eventId: event.id,
                  ledgerClosedAt: event.ledgerClosedAt,
                  payloadHash,
                  inSuccessfulContractCall: event.inSuccessfulContractCall,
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
        correlationId,
        eventId:
          uniqueEvents.get(key)?.eventHash ??
          computeEventHashFromRpcEvent(event, this.options.contractId),
      };

      const prepared = uniqueEvents.get(key);
      if (!prepared) {
        throw new Error(`Missing prepared event data for transaction ${transactionHash}`);
      }
      const { payloadHash, eventHash } = prepared;
      const recordedPayloadHash = (record.eventData as { payloadHash?: string } | null)
        ?.payloadHash;
      if (recordedPayloadHash && recordedPayloadHash !== payloadHash) {
        prometheusMetricsService.recordIndexerIngestionError();
        logger.error(
          `[EventPoller] Conflicting late replay rejected — type=${eventType} tx=${transactionHash} ` +
            `ledger=${event.ledger}`,
        );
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
          eventData: {
            eventId: event.id,
            ledgerClosedAt: event.ledgerClosedAt,
            payloadHash,
          },
          eventHash,
          status: 'pending',

      if (record.status !== 'pending') {
        const prepared = uniqueEvents.get(key);
        if (!prepared) {
          throw new Error(`Missing prepared event data for transaction ${transactionHash}`);
        }
        const { payloadHash } = prepared;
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
        indexerLog('debug', '[EventPoller] Duplicate event skipped', context, {
          topic,
          transactionHash,
          recordedStatus: record.status,
        });
        outcomes.push('duplicates');
        continue;
      }

      if (event.inSuccessfulContractCall === false) {
        const revertReason = 'Contract call reverted on-chain (inSuccessfulContractCall=false)';
        record.status = 'failed';
        statusUpdates.set(key, {
          _id: record._id,
          update: {
            status: 'failed',
            errorMessage: revertReason,
            lastError: revertReason,
            nextRetryAt: null,
          },
        });

        const target = extractEntityFromRpcEvent(eventType, event);
        if (target) {
          try {
            await eventCorrelationService.recordCorrelation({
              contractId: this.options.contractId,
              transactionHash,
              ledgerSequence: event.ledger,
              eventType,
              eventHash,
              eventLogId: record._id,
              topic: target.topic ?? topic,
              entityType: target.entityType,
              entityId: target.entityId,
              metadata: {
                eventId: event.id,
                ledgerClosedAt: event.ledgerClosedAt,
                reverted: true,
                inSuccessfulContractCall: false,
              },
            });
          } catch (error) {
            indexerLog('error', '[EventPoller] Reverted event correlation failed', context, {
              topic,
              transactionHash,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }

        prometheusMetricsService.recordIndexerEventFailed(eventType);
        indexerLog('warn', '[EventPoller] Reverted contract event skipped', context, {
          topic,
          transactionHash,
        });
        outcomes.push('failed');
        continue;
      }

      if (record.status !== 'pending') {
        indexerLog('debug', '[EventPoller] Duplicate event skipped', context, {
          topic,
          transactionHash,
          recordedStatus: record.status,
        });
        outcomes.push('duplicates');
        continue;
      }

      indexerLog('debug', '[EventPoller] Dispatching event to handler', context, {
        topic,
        transactionHash,
        resumed: existingKeys.has(key),
      });

      try {
        const decodedPayload = this.guardEventPayload(subscription, event);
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
            topic: target.topic ?? topic,
            entityType: target.entityType,
            entityId: target.entityId,
            metadata: {
              eventId: event.id,
              ledgerClosedAt: event.ledgerClosedAt,
              payloadHash,
            },
          });
        }

        if (decodedPayload && eventType !== 'milestone') {
          const deliveryId =
            target?.entityType === 'delivery'
              ? target.entityId
              : typeof decodedPayload.deliveryId === 'string'
                ? decodedPayload.deliveryId
                : typeof decodedPayload.delivery_id === 'string'
                  ? decodedPayload.delivery_id
                  : undefined;

          eventFeedService.publishEvent({
            eventId: eventHash,
            family: eventType,
            eventName: topic,
            deliveryId,
            driverAddress:
              typeof decodedPayload.driverAddress === 'string'
                ? decodedPayload.driverAddress
                : undefined,
            occurredAt: event.ledgerClosedAt,
            proof: {
              ledger: event.ledger,
              txHash: transactionHash,
              contractId: this.options.contractId,
            },
            payload: decodedPayload,
          });
        }

        record.status = 'processed';
        record.processedAt = new Date();
        statusUpdates.set(key, {
          _id: record._id,
          update: { status: 'processed', processedAt: record.processedAt, eventHash },
        });
        prometheusMetricsService.recordIndexerEventProcessed(eventType);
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
        prometheusMetricsService.recordIndexerEventFailed(eventType);
        if (error instanceof EventPayloadValidationError) {
          prometheusMetricsService.recordIndexerIngestionError();
          logger.error(
          indexerLog(
            'error',
            '[EventPoller] Event payload validation failed — skipping handler dispatch',
            context,
            {
              topic,
              transactionHash,
              issues: JSON.stringify(error.issues),
              error: errorMessage,
            },
          );
        } else {
          prometheusMetricsService.recordIndexerEventFailed(eventType);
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
      await handle(event);
      await EventLog.updateOne(
        { transactionHash, eventType },
        { $set: { status: 'processed', processedAt: new Date(), eventHash } },
      );

      // Populate the event correlation index for tx/ledger -> off-chain entity lookups (#334).
      const target = extractEntityFromRpcEvent(eventType, event);
      if (target) {
        await eventCorrelationService.recordCorrelation({
          contractId: this.options.contractId,
          transactionHash,
          ledgerSequence: event.ledger,
          eventType,
          eventHash,
          topic,
          entityType: target.entityType,
          entityId: target.entityId,
          metadata: { eventId: event.id, payloadHash },
        });
      }

      indexerLog('debug', '[EventPoller] Event processed', context, { topic, transactionHash });
      return 'processed';
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      await EventLog.updateOne(
        { transactionHash, eventType },
        {
          $set: {
            status: 'failed',
            errorMessage,
            lastError: errorMessage,
            nextRetryAt: nextEventLogRetryAt(1),
          },
        },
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
            indexerLog(
              'error',
              '[EventPoller] Cycle failed',
              { contractId: this.options.contractId },
              {
                network: this.options.network,
                error: error instanceof Error ? error.message : String(error),
              },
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

export const createDefaultPoller = (topics?: string[]): EventPoller => {
  const { contractId, fundedEventTopic } = escrowIndexerConfig;

  const subscriptions = [...new Set(topics ?? [fundedEventTopic])].map(
    (topic): EventSubscription => {
      if (topic === fundedEventTopic)
        return {
          eventType: 'escrow',
          topic,
          handle: (event) => handleEscrowFundedEvent(event, contractId),
        };
      // Schema-known historical topics without a live handler are indexed only.
      const family = (Object.keys(eventPayloadSchemas) as EventFamily[]).find((name) =>
        Object.prototype.hasOwnProperty.call(eventPayloadSchemas[name], topic),
      );
      if (!family) throw new Error('Unregistered topic: ' + topic);
      return { eventType: family, topic, handle: async () => undefined };
    },
  );
  return new EventPoller({
    rpc: defaultSorobanRpcClient,
    network: env.STELLAR_NETWORK,
    contractId,
    subscriptions,
    intervalMs: DEFAULT_INTERVAL_MS,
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
