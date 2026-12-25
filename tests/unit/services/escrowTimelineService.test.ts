/**
 * Escrow activity timeline tests (#365).
 *
 * Every assertion runs against a real MongoDB instance (mongodb-memory-server)
 * through the real repository and service — no inline mock objects stand in for
 * the data source. Only the Soroban RPC node is substituted, via the exported
 * `sorobanService`, since the network height is the one input that cannot come
 * from the database.
 *
 * Covers the acceptance criteria from the companion testing issue:
 *   - chronological ordering by (ledgerSeq, eventIndex)
 *   - deduplication of repeated transitions
 *   - proof attachment (ledger, tx hash, event hash, confirmation count)
 *   - large timelines (pagination, ordering stability, source caps)
 */

import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import Escrow, { EscrowStatus } from '../../../src/models/Escrow';
import EventCorrelation from '../../../src/models/EventCorrelation';
import EventLog from '../../../src/models/EventLog';
import { sorobanService } from '../../../src/blockchain/soroban.service';
import {
  ESCROW_TIMELINE_MAX_LIMIT,
  ESCROW_TIMELINE_SCHEMA_VERSION,
  EscrowTimelineService,
  dedupeDrafts,
  decodeCursor,
  orderDrafts,
  parseEventIndex,
  transitionFromTopic,
  type DraftEntry,
  type EscrowTimelineEntry,
} from '../../../src/services/escrowTimelineService';
import { EscrowTimelineRepository } from '../../../src/repositories/EscrowTimelineRepository';

jest.mock('../../../src/config/database', () => ({
  connectDatabase: jest.fn(),
  startTrackedSession: jest.fn(),
}));

jest.mock('../../../src/config/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

const CONTRACT_ID = 'CTIMELINETESTCONTRACT0000000000000000000000000000000000001';
const NETWORK_LEDGER = 1_000_000;

let mongoServer: MongoMemoryServer;
let service: EscrowTimelineService;
let latestLedgerSpy: jest.SpyInstance;

/** Build a Soroban event id for a given ledger and in-ledger index. */
const eventId = (ledger: number, index: number): string =>
  `${String(ledger).padStart(10, '0')}-${String(index).padStart(10, '0')}`;

/** Seed an escrow plus the delivery id it secures. */
async function seedEscrow(
  overrides: Record<string, unknown> = {},
): Promise<{ escrowId: string; deliveryId: string }> {
  const deliveryId = new Types.ObjectId();
  const escrow = await Escrow.create({
    delivery: deliveryId,
    status: EscrowStatus.LOCKED,
    lockStatus: EscrowStatus.LOCKED,
    amount: 250,
    assetCode: 'USDC',
    asset: 'USDC',
    contractId: CONTRACT_ID,
    payerAddress: 'GPAYER000000000000000000000000000000000000000000000001',
    payeeAddress: 'GPAYEE000000000000000000000000000000000000000000000001',
    ...overrides,
  });

  return { escrowId: String(escrow._id), deliveryId: String(deliveryId) };
}

/**
 * Record one correlated on-chain event: an EventLog row carrying the proof
 * payload plus the EventCorrelation row that maps it to the escrow.
 */
async function seedCorrelatedEvent(params: {
  entityId: string;
  topic: string;
  ledger: number;
  index: number;
  transactionHash: string;
  ledgerClosedAt: string;
}): Promise<void> {
  const log = await EventLog.create({
    eventType: 'escrow',
    transactionHash: params.transactionHash,
    ledgerSequence: params.ledger,
    contractId: CONTRACT_ID,
    eventHash: `hash-${params.transactionHash}`,
    eventData: {
      eventId: eventId(params.ledger, params.index),
      ledgerClosedAt: params.ledgerClosedAt,
      topic: params.topic,
    },
    status: 'processed',
    processedAt: new Date(params.ledgerClosedAt),
  });

  await EventCorrelation.create({
    contractId: CONTRACT_ID,
    transactionHash: params.transactionHash,
    ledgerSequence: params.ledger,
    eventType: 'escrow',
    eventHash: `hash-${params.transactionHash}`,
    eventLogId: log._id,
    topic: params.topic,
    entityType: 'escrow',
    entityId: params.entityId,
    metadata: {
      eventId: eventId(params.ledger, params.index),
      ledgerClosedAt: params.ledgerClosedAt,
    },
  });
}

/** Minimal draft used by the pure-function unit tests. */
function draft(overrides: Partial<DraftEntry> = {}): DraftEntry {
  return {
    transition: 'funded',
    occurredAtMs: Date.parse('2026-01-01T00:00:00.000Z'),
    ledgerSequence: 100,
    eventIndex: 0,
    transactionHash: null,
    eventHash: null,
    eventId: null,
    ledgerClosedAt: null,
    topic: null,
    metadata: null,
    source: 'event-correlation',
    sources: ['event-correlation'],
    ...overrides,
  };
}

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  await Promise.all([Escrow.init(), EventCorrelation.init(), EventLog.init()]);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

beforeEach(async () => {
  await Promise.all([
    Escrow.deleteMany({}),
    EventCorrelation.deleteMany({}),
    EventLog.deleteMany({}),
  ]);

  latestLedgerSpy = jest.spyOn(sorobanService, 'getLatestLedger').mockResolvedValue(NETWORK_LEDGER);

  service = new EscrowTimelineService(new EscrowTimelineRepository());
});

afterEach(() => {
  latestLedgerSpy.mockRestore();
});

// ─── Ordering ─────────────────────────────────────────────────────────────────

describe('ordering', () => {
  it('orders transitions by (ledgerSequence, eventIndex)', async () => {
    const { escrowId } = await seedEscrow();

    // Seeded deliberately out of order, including two events in one ledger.
    await seedCorrelatedEvent({
      entityId: escrowId,
      topic: 'escrow_released',
      ledger: 220,
      index: 1,
      transactionHash: 'tx-released',
      ledgerClosedAt: '2026-02-03T00:00:00.000Z',
    });
    await seedCorrelatedEvent({
      entityId: escrowId,
      topic: 'escrow_funded',
      ledger: 210,
      index: 4,
      transactionHash: 'tx-funded',
      ledgerClosedAt: '2026-02-01T00:00:00.000Z',
    });
    await seedCorrelatedEvent({
      entityId: escrowId,
      topic: 'dispute_opened',
      ledger: 220,
      index: 0,
      transactionHash: 'tx-disputed',
      ledgerClosedAt: '2026-02-02T00:00:00.000Z',
    });

    const timeline = await service.getTimeline(escrowId);

    expect(timeline).not.toBeNull();
    expect(timeline?.items.map((entry) => entry.transition)).toEqual([
      'created',
      'funded',
      'disputed',
      'released',
    ]);
    expect(timeline?.items.map((entry) => entry.proof.ledgerSequence)).toEqual([
      null,
      210,
      220,
      220,
    ]);
    // Within ledger 220 the lower event index comes first.
    expect(timeline?.items.map((entry) => entry.proof.eventIndex)).toEqual([null, 4, 0, 1]);
  });

  it('breaks ties within a ledger by event index, not insertion order', () => {
    const ordered = orderDrafts([
      draft({ transition: 'refunded', ledgerSequence: 300, eventIndex: 9 }),
      draft({ transition: 'funded', ledgerSequence: 300, eventIndex: 2 }),
      draft({ transition: 'disputed', ledgerSequence: 300, eventIndex: 5 }),
    ]);

    expect(ordered.map((entry) => entry.eventIndex)).toEqual([2, 5, 9]);
  });

  it('places an off-chain transition after the on-chain event it followed', () => {
    const ordered = orderDrafts([
      draft({
        transition: 'resolved',
        ledgerSequence: null,
        eventIndex: null,
        occurredAtMs: Date.parse('2026-03-02T00:00:00.000Z'),
        source: 'escrow-record',
        sources: ['escrow-record'],
      }),
      draft({
        transition: 'funded',
        ledgerSequence: 400,
        eventIndex: 1,
        occurredAtMs: Date.parse('2026-03-01T00:00:00.000Z'),
      }),
      draft({
        transition: 'created',
        ledgerSequence: null,
        eventIndex: null,
        occurredAtMs: Date.parse('2026-02-28T00:00:00.000Z'),
        source: 'escrow-record',
        sources: ['escrow-record'],
      }),
    ]);

    expect(ordered.map((entry) => entry.transition)).toEqual(['created', 'funded', 'resolved']);
  });

  it('serves the timeline newest-first when order=desc', async () => {
    const { escrowId } = await seedEscrow();
    await seedCorrelatedEvent({
      entityId: escrowId,
      topic: 'escrow_funded',
      ledger: 500,
      index: 0,
      transactionHash: 'tx-desc-funded',
      ledgerClosedAt: '2026-04-01T00:00:00.000Z',
    });

    const timeline = await service.getTimeline(escrowId, { order: 'desc' });

    expect(timeline?.order).toBe('desc');
    expect(timeline?.items.map((entry) => entry.transition)).toEqual(['funded', 'created']);
  });
});

// ─── Deduplication ────────────────────────────────────────────────────────────

describe('deduplication', () => {
  it('reports a transition once when the indexer and the escrow record both hold it', async () => {
    const releasedAt = new Date('2026-05-02T00:00:00.000Z');
    const { escrowId } = await seedEscrow({
      status: EscrowStatus.RELEASED,
      lockStatus: EscrowStatus.RELEASED,
      releasedAt,
      releaseTransactionHash: 'tx-shared-release',
      transactions: [
        { hash: 'tx-shared-release', type: 'release', ledger: 610, recordedAt: releasedAt },
      ],
    });

    await seedCorrelatedEvent({
      entityId: escrowId,
      topic: 'escrow_released',
      ledger: 610,
      index: 3,
      transactionHash: 'tx-shared-release',
      ledgerClosedAt: '2026-05-02T00:00:00.000Z',
    });

    const timeline = await service.getTimeline(escrowId);
    const released = timeline?.items.filter((entry) => entry.transition === 'released') ?? [];

    expect(released).toHaveLength(1);
    // The on-chain record wins, so the derived event index survives the merge.
    expect(released[0].proof.eventIndex).toBe(3);
    expect(released[0].proof.eventHash).toBe('hash-tx-shared-release');
    expect(released[0].proof.sources).toContain('event-correlation');
    expect(released[0].proof.sources).toContain('escrow-transaction');
  });

  it('collapses a transition repeated by the indexer', () => {
    const deduped = dedupeDrafts([
      draft({ transition: 'funded', transactionHash: 'tx-dupe', eventIndex: 2 }),
      draft({ transition: 'funded', transactionHash: 'tx-dupe', eventIndex: 2 }),
      draft({ transition: 'funded', transactionHash: 'TX-DUPE', eventIndex: 2 }),
    ]);

    expect(deduped).toHaveLength(1);
  });

  it('reports one dispute when the chain and the escrow record both describe it', async () => {
    const { escrowId } = await seedEscrow({
      status: EscrowStatus.DISPUTED,
      lockStatus: EscrowStatus.DISPUTED,
      disputeReason: 'Parcel never collected',
    });

    await seedCorrelatedEvent({
      entityId: escrowId,
      topic: 'dispute_opened',
      ledger: 640,
      index: 0,
      transactionHash: 'tx-dispute-onchain',
      ledgerClosedAt: '2026-05-05T00:00:00.000Z',
    });

    const timeline = await service.getTimeline(escrowId);
    const disputed = timeline?.items.filter((entry) => entry.transition === 'disputed') ?? [];

    expect(disputed).toHaveLength(1);
    // The surviving entry keeps the on-chain proof and the local dispute reason.
    expect(disputed[0].proof.transactionHash).toBe('tx-dispute-onchain');
    expect(disputed[0].metadata).toMatchObject({ disputeReason: 'Parcel never collected' });
    expect(disputed[0].proof.sources).toEqual(['event-correlation', 'escrow-record']);
  });

  it('keeps two distinct settlements of the same kind apart', () => {
    const deduped = dedupeDrafts([
      draft({ transition: 'funded', transactionHash: 'tx-first' }),
      draft({ transition: 'funded', transactionHash: 'tx-second' }),
    ]);

    expect(deduped).toHaveLength(2);
  });

  it('keeps distinct transitions that share a transaction hash', () => {
    const deduped = dedupeDrafts([
      draft({ transition: 'funded', transactionHash: 'tx-multi' }),
      draft({ transition: 'disputed', transactionHash: 'tx-multi' }),
    ]);

    expect(deduped).toHaveLength(2);
  });

  it('lets the stronger source fill gaps left by the weaker one', () => {
    const [merged] = dedupeDrafts([
      draft({
        transition: 'funded',
        transactionHash: 'tx-merge',
        eventIndex: null,
        ledgerSequence: 700,
        source: 'escrow-transaction',
        sources: ['escrow-transaction'],
      }),
      draft({
        transition: 'funded',
        transactionHash: 'tx-merge',
        eventIndex: 6,
        ledgerSequence: 700,
        eventHash: 'hash-tx-merge',
        source: 'event-correlation',
        sources: ['event-correlation'],
      }),
    ]);

    expect(merged.eventIndex).toBe(6);
    expect(merged.eventHash).toBe('hash-tx-merge');
    expect(merged.sources).toEqual(['event-correlation', 'escrow-transaction']);
  });
});

// ─── Proof attachment ─────────────────────────────────────────────────────────

describe('proof attachment', () => {
  it('attaches full on-chain proof with a confirmation count', async () => {
    const { escrowId } = await seedEscrow();
    await seedCorrelatedEvent({
      entityId: escrowId,
      topic: 'escrow_funded',
      ledger: 900_000,
      index: 7,
      transactionHash: 'tx-proof',
      ledgerClosedAt: '2026-06-01T12:00:00.000Z',
    });

    const timeline = await service.getTimeline(escrowId);
    const funded = timeline?.items.find((entry) => entry.transition === 'funded');

    expect(funded?.proof).toMatchObject({
      ledgerSequence: 900_000,
      eventIndex: 7,
      transactionHash: 'tx-proof',
      eventHash: 'hash-tx-proof',
      eventId: eventId(900_000, 7),
      ledgerClosedAt: '2026-06-01T12:00:00.000Z',
      confirmations: NETWORK_LEDGER - 900_000,
      confirmed: true,
      latestLedger: NETWORK_LEDGER,
    });
    expect(timeline?.proofDegraded).toBe(false);
  });

  it('correlates events keyed by contract id as well as escrow id', async () => {
    const { escrowId } = await seedEscrow();
    await seedCorrelatedEvent({
      entityId: CONTRACT_ID,
      topic: 'escrow_funded',
      ledger: 910,
      index: 0,
      transactionHash: 'tx-by-contract',
      ledgerClosedAt: '2026-06-02T00:00:00.000Z',
    });

    const timeline = await service.getTimeline(escrowId);

    expect(timeline?.items.map((entry) => entry.transition)).toContain('funded');
  });

  it('still serves the timeline with confirmations unknown when RPC is degraded', async () => {
    latestLedgerSpy.mockRejectedValue(new Error('rpc unreachable'));
    const { escrowId } = await seedEscrow();
    await seedCorrelatedEvent({
      entityId: escrowId,
      topic: 'escrow_funded',
      ledger: 920,
      index: 0,
      transactionHash: 'tx-degraded',
      ledgerClosedAt: '2026-06-03T00:00:00.000Z',
    });

    const timeline = await service.getTimeline(escrowId);
    const funded = timeline?.items.find((entry) => entry.transition === 'funded');

    expect(timeline?.proofDegraded).toBe(true);
    expect(funded?.proof.confirmations).toBeNull();
    expect(funded?.proof.confirmed).toBeNull();
    // The ledger coordinate is database-sourced, so it survives an RPC outage.
    expect(funded?.proof.ledgerSequence).toBe(920);
  });

  it('marks a degraded circuit breaker without failing the request', async () => {
    latestLedgerSpy.mockResolvedValue({ degraded: true, reason: 'circuit open' });
    const { escrowId } = await seedEscrow();

    const timeline = await service.getTimeline(escrowId);

    expect(timeline?.proofDegraded).toBe(true);
  });

  it('derives the event index from a Soroban event id', () => {
    expect(parseEventIndex(eventId(1234, 9))).toBe(9);
    expect(parseEventIndex('0000001234-0000000012')).toBe(12);
    expect(parseEventIndex('not-an-id')).toBeNull();
    expect(parseEventIndex(undefined)).toBeNull();
    expect(parseEventIndex('123456')).toBeNull();
  });

  it('maps contract topics onto lifecycle transitions', () => {
    expect(transitionFromTopic('escrow_funded')).toBe('funded');
    // `refunded` contains "fund" and must not be read as a funding event.
    expect(transitionFromTopic('escrow_refunded')).toBe('refunded');
    expect(transitionFromTopic('escrow_released')).toBe('released');
    expect(transitionFromTopic('dispute_opened')).toBe('disputed');
    expect(transitionFromTopic('dispute_resolved')).toBe('resolved');
    expect(transitionFromTopic('totally_unknown')).toBeNull();
  });
});

// ─── Escrow record sourcing ───────────────────────────────────────────────────

describe('escrow record sourcing', () => {
  it('reports lifecycle transitions that never emitted a contract event', async () => {
    const { escrowId } = await seedEscrow({
      status: EscrowStatus.RESOLVED,
      lockStatus: EscrowStatus.EXPIRED,
      expiresAt: new Date('2026-07-01T00:00:00.000Z'),
      expiredAt: new Date('2026-07-02T00:00:00.000Z'),
      flaggedAt: new Date('2026-07-02T00:00:00.000Z'),
      flaggedLedger: 1_200,
      resolvedAt: new Date('2026-07-03T00:00:00.000Z'),
      resolvedBy: 'admin-1',
      resolutionNotes: 'Refunded off-chain',
    });

    const timeline = await service.getTimeline(escrowId);
    const transitions = timeline?.items.map((entry) => entry.transition) ?? [];

    expect(transitions).toEqual(['created', 'expired', 'resolved']);

    const expired = timeline?.items.find((entry) => entry.transition === 'expired');
    expect(expired?.proof.ledgerSequence).toBe(1_200);
    expect(expired?.proof.sources).toEqual(['escrow-record']);

    const resolved = timeline?.items.find((entry) => entry.transition === 'resolved');
    expect(resolved?.metadata).toMatchObject({ resolvedBy: 'admin-1' });
  });

  it('resolves an escrow by contract id and by delivery id', async () => {
    const { escrowId, deliveryId } = await seedEscrow();

    const byContract = await service.getTimeline(CONTRACT_ID);
    const byDelivery = await service.getTimelineByDeliveryId(deliveryId);

    expect(byContract?.escrowId).toBe(escrowId);
    expect(byDelivery?.escrowId).toBe(escrowId);
    expect(byDelivery?.deliveryId).toBe(deliveryId);
  });

  it('returns null for an unknown escrow so the controller can answer 404', async () => {
    expect(await service.getTimeline(String(new Types.ObjectId()))).toBeNull();
    expect(await service.getTimeline('not-an-escrow')).toBeNull();
    expect(await service.getTimelineByDeliveryId(String(new Types.ObjectId()))).toBeNull();
  });
});

// ─── DTO contract ─────────────────────────────────────────────────────────────

describe('DTO contract', () => {
  it('returns a versioned envelope describing the escrow', async () => {
    const { escrowId, deliveryId } = await seedEscrow();

    const timeline = await service.getTimeline(escrowId);

    expect(timeline).toMatchObject({
      schemaVersion: ESCROW_TIMELINE_SCHEMA_VERSION,
      escrowId,
      deliveryId,
      contractId: CONTRACT_ID,
      status: EscrowStatus.LOCKED,
      order: 'asc',
      proofDegraded: false,
    });
    expect(timeline?.pagination).toMatchObject({ total: 1, count: 1, hasMore: false });
  });
});

// ─── Large timelines ──────────────────────────────────────────────────────────

describe('large timelines', () => {
  const EVENT_COUNT = 250;

  /** Seed a long, interleaved on-chain history for one escrow. */
  async function seedLargeTimeline(escrowId: string): Promise<void> {
    const logs = [];
    const correlations = [];

    for (let i = 0; i < EVENT_COUNT; i += 1) {
      // Two events per ledger, so in-ledger index ordering is exercised too.
      const ledger = 2_000 + Math.floor(i / 2);
      const index = i % 2;
      const transactionHash = `tx-bulk-${i}`;
      const ledgerClosedAt = new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString();
      const logId = new Types.ObjectId();

      logs.push({
        _id: logId,
        eventType: 'escrow',
        transactionHash,
        ledgerSequence: ledger,
        contractId: CONTRACT_ID,
        eventHash: `hash-${transactionHash}`,
        eventData: { eventId: eventId(ledger, index), ledgerClosedAt, topic: 'escrow_funded' },
        status: 'processed',
        processedAt: new Date(ledgerClosedAt),
      });

      correlations.push({
        contractId: CONTRACT_ID,
        transactionHash,
        ledgerSequence: ledger,
        eventType: 'escrow',
        eventHash: `hash-${transactionHash}`,
        eventLogId: logId,
        topic: 'escrow_funded',
        entityType: 'escrow',
        entityId: escrowId,
        metadata: { eventId: eventId(ledger, index), ledgerClosedAt },
      });
    }

    await EventLog.insertMany(logs);
    await EventCorrelation.insertMany(correlations);
  }

  it('pages a large timeline without losing or repeating entries', async () => {
    const { escrowId } = await seedEscrow();
    await seedLargeTimeline(escrowId);

    const collected: EscrowTimelineEntry[] = [];
    let cursor: string | undefined;
    let pages = 0;

    do {
      const page = await service.getTimeline(escrowId, { limit: 50, cursor });
      expect(page).not.toBeNull();
      collected.push(...(page?.items ?? []));
      cursor = page?.pagination.nextCursor ?? undefined;
      pages += 1;
      expect(pages).toBeLessThanOrEqual(20);
    } while (cursor);

    // Every distinct transition exactly once: the 250 funding events share a
    // transition type but each has its own transaction hash, plus `created`.
    const total = EVENT_COUNT + 1;
    expect(collected).toHaveLength(total);
    expect(new Set(collected.map((entry) => entry.sequence)).size).toBe(total);
    expect(pages).toBe(Math.ceil(total / 50));
  });

  it('keeps a large timeline in (ledgerSequence, eventIndex) order', async () => {
    const { escrowId } = await seedEscrow();
    await seedLargeTimeline(escrowId);

    const timeline = await service.getTimeline(escrowId, { limit: ESCROW_TIMELINE_MAX_LIMIT });
    const onChain = (timeline?.items ?? []).filter((entry) => entry.proof.ledgerSequence !== null);

    for (let i = 1; i < onChain.length; i += 1) {
      const previous = onChain[i - 1].proof;
      const current = onChain[i].proof;
      const ordered =
        previous.ledgerSequence! < current.ledgerSequence! ||
        (previous.ledgerSequence === current.ledgerSequence &&
          previous.eventIndex! <= current.eventIndex!);
      expect(ordered).toBe(true);
    }
  });

  it('clamps an oversized limit to the maximum page size', async () => {
    const { escrowId } = await seedEscrow();
    await seedLargeTimeline(escrowId);

    const timeline = await service.getTimeline(escrowId, { limit: 10_000 });

    expect(timeline?.pagination.limit).toBe(ESCROW_TIMELINE_MAX_LIMIT);
    expect(timeline?.items).toHaveLength(ESCROW_TIMELINE_MAX_LIMIT);
    expect(timeline?.pagination.hasMore).toBe(true);
  });

  it('round-trips pagination cursors and rejects malformed ones', () => {
    expect(decodeCursor('not a cursor!')).toBeNull();
    expect(decodeCursor(Buffer.from('1:2', 'utf8').toString('base64url'))).toBeNull();
    expect(decodeCursor(Buffer.from('100:2:7', 'utf8').toString('base64url'))).toEqual({
      sequence: 7,
    });
  });
});

describe('edge cases', () => {
  it('skips correlations whose topic maps to no lifecycle transition', async () => {
    const { escrowId } = await seedEscrow();
    await seedCorrelatedEvent({
      entityId: escrowId,
      topic: 'unmapped_contract_event',
      ledger: 230,
      index: 0,
      transactionHash: 'tx-unmapped',
      ledgerClosedAt: '2026-02-04T00:00:00.000Z',
    });

    const timeline = await service.getTimeline(escrowId);

    expect(timeline?.items.map((entry) => entry.transition)).toEqual(['created']);
  });

  it('marks confirmations unavailable when RPC returns a non-numeric height', async () => {
    const { escrowId } = await seedEscrow();
    latestLedgerSpy.mockResolvedValueOnce('not-a-number' as unknown as number);

    const timeline = await service.getTimeline(escrowId);

    expect(timeline?.proofDegraded).toBe(true);
  });

  it('marks confirmations unavailable when RPC rejects with a non-Error value', async () => {
    const { escrowId } = await seedEscrow();
    latestLedgerSpy.mockRejectedValueOnce('rpc offline');

    const timeline = await service.getTimeline(escrowId);

    expect(timeline?.proofDegraded).toBe(true);
  });

  it('keeps insertion order for drafts tied on ledger, event index, and transition rank', () => {
    const ordered = orderDrafts([
      draft({ transactionHash: 'tx-first', occurredAtMs: 1_000 }),
      draft({ transactionHash: 'tx-second', occurredAtMs: 2_000 }),
    ]);

    expect(ordered.map((entry) => entry.transactionHash)).toEqual(['tx-first', 'tx-second']);
  });
});
