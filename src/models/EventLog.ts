import env, { StellarNetwork } from '../config/env';
import { IndexerStatus } from './IndexerStatus';
import mongoose, { Schema, Document } from 'mongoose';
import { startTrackedSession } from '../config/database';
import logger from '../config/logger';

export interface IEventLog extends Document {
  network: StellarNetwork;
  eventType: 'escrow' | 'delivery' | string;
  transactionHash: string;
  ledgerSequence: number;
  contractId?: string;
  /** Content-addressed SHA-256 hash over (contractId, topic, payload) + ledgerContext (#336). */
  eventHash?: string | null;
  eventData?: Record<string, unknown>;
  indexedAt?: Date;
  processedAt: Date | null;
  indexedAt?: Date;
  status: 'pending' | 'processed' | 'failed';
  errorMessage?: string | null;
  retries: number;
  lastError?: string | null;
  nextRetryAt?: Date | null;
  deadLetteredAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export type RecordBatchInput = IEventLog[];
export type RecordBatchResult = {
  inserted: IEventLog[];
  checkpointLedger: number;
};

export interface IEventLogModel extends mongoose.Model<IEventLog> {
  recordBatchWithCheckpoint: (
    this: IEventLogModel,
    events: RecordBatchInput,
    checkpointLedger: number,
    network?: StellarNetwork,
  ) => Promise<RecordBatchResult>;
  recordEventWithCheckpointFallback: (
    this: IEventLogModel,
    event: Pick<
      IEventLog,
      'eventType' | 'transactionHash' | 'ledgerSequence' | 'contractId' | 'eventData'
    >,
    checkpointLedger: number,
    network?: StellarNetwork,
  ) => Promise<IEventLog>;
  eventExists(transactionHash: string, eventType: string): Promise<boolean>;
  markAsProcessed(transactionHash: string, eventType: string): Promise<IEventLog | null>;
  findByEventHash(eventHash: string): Promise<IEventLog | null>;
  recordOrReplay(data: Partial<IEventLog>): Promise<{ event: IEventLog; replayed: boolean }>;
}

const EventLogSchema = new Schema<IEventLog, IEventLogModel>(
  {
    network: { type: String, required: true, default: (): StellarNetwork => env.STELLAR_NETWORK },
    eventType: {
      type: String,
      required: [true, 'Event type is required'],
      enum: ['delivery', 'escrow', 'dispute', 'reputation', 'milestone'],
      index: true,
    },
    transactionHash: {
      type: String,
      required: [true, 'Transaction hash is required'],
      index: true,
      trim: true,
    },
    ledgerSequence: {
      type: Number,
      required: [true, 'Ledger sequence is required'],
      index: true,
      min: [0, 'Ledger sequence must be a positive number'],
    },
    contractId: {
      type: String,
      required: false,
      index: true,
      trim: true,
      default: null,
    },
    eventHash: {
      type: String,
      trim: true,
      default: undefined,
    },
    eventData: {
      type: Schema.Types.Mixed,
      default: {},
    },
    indexedAt: {
      type: Date,
      required: false,
    },
    indexedAt: { type: Date, required: false },
    processedAt: {
      type: Date,
      default: null,
    },
    indexedAt: { type: Date, required: false },
    status: {
      type: String,
      required: true,
      enum: ['pending', 'processed', 'failed'],
      default: 'pending',
      index: true,
    },
    errorMessage: {
      type: String,
      trim: true,
      default: null,
    },
    retries: {
      type: Number,
      default: 0,
      min: [0, 'Retries cannot be negative'],
    },
    lastError: {
      type: String,
      trim: true,
      default: null,
    },
    nextRetryAt: {
      type: Date,
      default: null,
    },
    deadLetteredAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true, versionKey: false },
);

// Legacy compound index kept during the migration window (#336)
EventLogSchema.index({ transactionHash: 1, eventType: 1 }, { unique: true });

// Content-addressed unique event-hash index (sparse so legacy docs without eventHash coexist) (#336)
EventLogSchema.index({ eventHash: 1 }, { unique: true, sparse: true });

// Index for efficient querying of unprocessed events
EventLogSchema.index({ status: 1, createdAt: 1 });

// Index for the retry job: failed entries whose backoff window has elapsed
EventLogSchema.index({ status: 1, nextRetryAt: 1 });

// Index for ledger sequence range queries
EventLogSchema.index({ ledgerSequence: 1, eventType: 1 });

EventLogSchema.pre<IEventLog>('save', function (next) {
  if (this.status === 'processed' && !this.processedAt) {
    this.processedAt = new Date();
  }
  this.updatedAt = new Date();
  next();
});

EventLogSchema.static(
  'recordBatchWithCheckpoint',
  async function recordBatchWithCheckpoint(
    this: IEventLogModel,
    events: RecordBatchInput,
    checkpointLedger: number,
    network = env.STELLAR_NETWORK,
  ): Promise<RecordBatchResult> {
    const session = await startTrackedSession();
    const inserted: IEventLog[] = [];
    try {
      for (const event of events) {
        const data = event instanceof mongoose.Document ? event.toObject() : event;
        const createdDocs = await this.create([{ ...data, network }], { session });
        inserted.push(createdDocs[0]);
      }
      await IndexerStatus.updateOne(
        { network },
        {
          $max: { lastProcessedLedger: checkpointLedger },
          $set: { lastProcessedAt: new Date() },
        },
        { session, upsert: true },
      );
      logger.info(
        `[EventLog] Batch of ${inserted.length} events persisted and checkpoint advanced to ledger ${checkpointLedger}`,
      );
      return { inserted: inserted.map((e) => e.toObject() as IEventLog), checkpointLedger };
    } catch (error) {
      logger.error('[EventLog] Failed to record batch with checkpoint:', error);
      throw error;
    } finally {
      await session.endSession();
    }
  },
);

EventLogSchema.static(
  'recordEventWithCheckpointFallback',
  async function recordEventWithCheckpointFallback(
    this: IEventLogModel,
    event: Pick<
      IEventLog,
      'eventType' | 'transactionHash' | 'ledgerSequence' | 'contractId' | 'eventData'
    >,
    checkpointLedger: number,
    network = env.STELLAR_NETWORK,
  ): Promise<IEventLog> {
    const created = await this.create({ ...event, network });
    await IndexerStatus.updateOne(
      { network },
      {
        $max: { lastProcessedLedger: checkpointLedger },
        $set: { lastProcessedAt: new Date() },
      },
      { upsert: true },
    );
    return created;
  },
);

EventLogSchema.static(
  'eventExists',
  async function eventExists(
    this: IEventLogModel,
    transactionHash: string,
    eventType: string,
  ): Promise<boolean> {
    return (await this.countDocuments({ transactionHash, eventType })) > 0;
  },
);

EventLogSchema.static(
  'markAsProcessed',
  async function markAsProcessed(
    this: IEventLogModel,
    transactionHash: string,
    eventType: string,
  ): Promise<IEventLog | null> {
    return this.findOneAndUpdate(
      { transactionHash, eventType },
      { status: 'processed', processedAt: new Date() },
      { new: true },
    );
  },
);

// Static method to look up an event by its content-addressed eventHash (#336)
EventLogSchema.static(
  'findByEventHash',
  async function findByEventHash(
    this: IEventLogModel,
    eventHash: string,
  ): Promise<IEventLog | null> {
    return this.findOne({ eventHash });
  },
);

// Idempotent insert: returns the existing record on duplicate eventHash or legacy key collision (#336)
EventLogSchema.static(
  'recordOrReplay',
  async function recordOrReplay(
    this: IEventLogModel,
    data: Partial<IEventLog>,
  ): Promise<{ event: IEventLog; replayed: boolean }> {
    const lookup: Record<string, unknown>[] = [];
    if (data.eventHash) lookup.push({ eventHash: data.eventHash });
    if (data.transactionHash && data.eventType) {
      lookup.push({
        transactionHash: data.transactionHash,
        eventType: data.eventType,
      });
    }

    try {
      if (lookup.length === 0) {
        return { event: await this.create(data), replayed: false };
      }

      const filter = lookup.length === 1 ? lookup[0] : { $or: lookup };
      const result = await this.findOneAndUpdate(
        filter,
        { $setOnInsert: data },
        { upsert: true, new: true, includeResultMetadata: true, runValidators: true },
      );
      if (!result.value) {
        throw new Error('EventLog upsert returned no document.');
      }
      return {
        event: result.value,
        replayed: result.lastErrorObject?.updatedExisting === true,
      };
    } catch (error: unknown) {
      const isDuplicate =
        typeof error === 'object' && error !== null && (error as { code?: number }).code === 11000;
      if (isDuplicate) {
        const duplicateLookup: Record<string, unknown>[] = [];
        if (data.eventHash) duplicateLookup.push({ eventHash: data.eventHash });
        if (data.transactionHash && data.eventType) {
          duplicateLookup.push({
            transactionHash: data.transactionHash,
            eventType: data.eventType,
          });
        }
        const existing =
          duplicateLookup.length > 0
            ? await this.findOne(
                duplicateLookup.length === 1 ? duplicateLookup[0] : { $or: duplicateLookup },
              )
            : null;
        if (existing) {
          return { event: existing, replayed: true };
        }
      }
      throw error;
    }
  },
);

const EventLog = mongoose.model<IEventLog, IEventLogModel>('EventLog', EventLogSchema);
export default EventLog;
