import {
  EventFeedService,
  StoredReplayEvent,
  buildStableEventId,
} from '../src/services/eventFeedService';
import {
  ContractEventFrame,
  ContractEventUpdatedFrame,
  SOCKET_EVENT_CONTRACT_VERSION,
} from '../src/sockets/eventContracts';

jest.mock('../src/config/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

describe('EventFeedService Confirmation Metadata (Issue #399)', () => {
  let emittedEvents: ContractEventFrame[];
  let emittedUpdates: ContractEventUpdatedFrame[];
  let feed: EventFeedService;

  beforeEach(() => {
    emittedEvents = [];
    emittedUpdates = [];
    feed = new EventFeedService({
      requiredConfirmations: 3,
      emitter: {
        emitContractEvent: (frame) => emittedEvents.push(frame),
        emitContractEventUpdated: (frame) => emittedUpdates.push(frame),
      },
    });
  });

  it('emits initial pending frame and transitions to confirmed as ledgers advance', () => {
    const published = feed.publishEvent({
      family: 'escrow',
      eventName: 'escrow_funded',
      deliveryId: 'delivery-1',
      proof: { ledger: 100, txHash: 'tx-100', contractId: 'C1' },
      payload: { deliveryId: 'delivery-1', amount: 50, asset: 'XLM' },
    });

    expect(published).not.toBeNull();
    expect(emittedEvents).toHaveLength(1);
    expect(emittedEvents[0].version).toBe(SOCKET_EVENT_CONTRACT_VERSION);
    expect(emittedEvents[0].confirmation).toEqual({
      confirmations: 1,
      requiredConfirmations: 3,
      verdict: 'pending',
    });

    // Advance by 1 ledger -> confirmations = 2 (still pending)
    const step1 = feed.advanceLedger(101);
    expect(step1).toHaveLength(1);
    expect(step1[0].confirmation).toEqual({
      confirmations: 2,
      requiredConfirmations: 3,
      verdict: 'pending',
    });

    // Advance by 1 more ledger -> confirmations = 3 (confirmed)
    const step2 = feed.advanceLedger(102);
    expect(step2).toHaveLength(1);
    expect(step2[0].confirmation).toEqual({
      confirmations: 3,
      requiredConfirmations: 3,
      verdict: 'confirmed',
    });
    expect(emittedUpdates).toHaveLength(2);
    expect(emittedUpdates[0].eventId).toBe(published!.eventId);
    expect(emittedUpdates[1].eventId).toBe(published!.eventId);

    // Subsequent ledger advances must not re-emit already-confirmed events
    const step3 = feed.advanceLedger(105);
    expect(step3).toHaveLength(0);
    expect(emittedUpdates).toHaveLength(2);
  });

  it('deduplicates repeated publishEvent calls using stable eventId', () => {
    const proof = { ledger: 200, txHash: 'tx-200', contractId: 'C1' };
    const expectedId = buildStableEventId('escrow_funded', proof);

    const first = feed.publishEvent({
      family: 'escrow',
      eventName: 'escrow_funded',
      deliveryId: 'delivery-2',
      proof,
      payload: { deliveryId: 'delivery-2', amount: 25, asset: 'USDC' },
    });

    const duplicate = feed.publishEvent({
      family: 'escrow',
      eventName: 'escrow_funded',
      deliveryId: 'delivery-2',
      proof,
      payload: { deliveryId: 'delivery-2', amount: 25, asset: 'USDC' },
    });

    expect(first?.eventId).toBe(expectedId);
    expect(duplicate).toBeNull();
    expect(emittedEvents).toHaveLength(1);
  });

  it('preserves ascending ledger order for batches and confirmation updates', () => {
    feed.publishBatch([
      {
        family: 'delivery',
        eventName: 'delivery_status_updated',
        deliveryId: 'delivery-3',
        proof: { ledger: 302, txHash: 'tx-302' },
        payload: { delivery_id: 'delivery-3', status: 'completed' },
      },
      {
        family: 'escrow',
        eventName: 'escrow_funded',
        deliveryId: 'delivery-3',
        proof: { ledger: 300, txHash: 'tx-300' },
        payload: { deliveryId: 'delivery-3', amount: 75, asset: 'XLM' },
      },
      {
        family: 'delivery',
        eventName: 'delivery_created',
        deliveryId: 'delivery-3',
        proof: { ledger: 301, txHash: 'tx-301' },
        payload: { delivery_id: 'delivery-3', contract_id: 'C1' },
      },
    ]);

    expect(emittedEvents.map((e) => e.proof.ledger)).toEqual([300, 301, 302]);

    const updates = feed.advanceLedger(303);
    expect(updates.map((u) => u.proof.ledger)).toEqual([300, 301, 302]);
  });
});

describe('EventFeedService Cursor-Based Replay (Issue #404)', () => {
  const sampleStoredEvents: StoredReplayEvent[] = [
    {
      eventType: 'escrow',
      transactionHash: 'tx-500-1',
      ledgerSequence: 500,
      contractId: 'C1',
      eventData: {
        eventName: 'escrow_funded',
        deliveryId: 'del-500-1',
        payload: { deliveryId: 'del-500-1', amount: 10, asset: 'XLM' },
      },
      createdAt: new Date('2026-01-01T00:00:01Z'),
    },
    {
      eventType: 'delivery',
      transactionHash: 'tx-500-2',
      ledgerSequence: 500,
      contractId: 'C2',
      eventData: {
        eventName: 'delivery_created',
        deliveryId: 'del-500-2',
        payload: { delivery_id: 'del-500-2', contract_id: 'C2' },
      },
      createdAt: new Date('2026-01-01T00:00:02Z'),
    },
    {
      eventType: 'delivery',
      transactionHash: 'tx-501-1',
      ledgerSequence: 501,
      contractId: 'C2',
      eventData: {
        eventName: 'delivery_status_updated',
        deliveryId: 'del-500-2',
        payload: { delivery_id: 'del-500-2', status: 'in_progress' },
      },
      createdAt: new Date('2026-01-01T00:00:03Z'),
    },
    {
      eventType: 'dispute',
      transactionHash: 'tx-502-1',
      ledgerSequence: 502,
      contractId: 'C3',
      eventData: {
        eventName: 'dispute_opened',
        deliveryId: 'del-500-2',
        payload: { disputeId: 'disp-1', deliveryId: 'del-500-2', ledgerSequence: 502 },
      },
      createdAt: new Date('2026-01-01T00:00:04Z'),
    },
  ];

  it('issues opaque cursors and replays missed events in order with bounded pagination', async () => {
    const feed = new EventFeedService({
      cursorSecret: 'test-cursor-secret',
      cursorMaxAgeMs: 60_000,
      defaultReplayLimit: 2,
      maxReplayLimit: 5,
      replaySource: {
        fetchEventsAfter: async (ledger, limit) =>
          sampleStoredEvents.filter((e) => e.ledgerSequence >= ledger).slice(0, limit),
      },
    });

    const nowMs = Date.now();
    const initial = feed.issueCursor({ ledger: 500, eventIndex: 1, issuedAt: nowMs });
    expect(initial.cursor).toContain('.');

    // Page 1 (limit 2): should skip (500, 1) and return (500, 2) and (501, 1)
    const page1 = await feed.replayFromCursor(initial.cursor, { limit: 2, nowMs });
    expect(page1.success).toBe(true);
    expect(page1.hasMore).toBe(true);
    expect(page1.frames.map((f) => f.proof.txHash)).toEqual(['tx-500-2', 'tx-501-1']);
    expect(page1.lastLedger).toBe(501);
    expect(page1.lastEventIndex).toBe(1);
    expect(page1.nextCursor).not.toBeNull();

    // Page 2 using nextCursor: should return (502, 1) and hasMore = false
    const page2 = await feed.replayFromCursor(page1.nextCursor!, { limit: 2, nowMs });
    expect(page2.success).toBe(true);
    expect(page2.hasMore).toBe(false);
    expect(page2.frames.map((f) => f.proof.txHash)).toEqual(['tx-502-1']);
  });

  it('rejects forged, malformed, and stale cursors', async () => {
    const feed = new EventFeedService({
      cursorSecret: 'test-cursor-secret',
      cursorMaxAgeMs: 1000,
      replaySource: {
        fetchEventsAfter: async () => [],
      },
    });

    const forged = await feed.replayFromCursor('eyJsZWRnZXIiOjEwMH0.tampered_sig');
    expect(forged.success).toBe(false);
    expect(forged.error?.code).toBe('FORGED_CURSOR');

    const malformed = await feed.replayFromCursor('not-a-valid-cursor');
    expect(malformed.success).toBe(false);
    expect(malformed.error?.code).toBe('INVALID_CURSOR');

    const oldCursor = feed.issueCursor({ ledger: 100, eventIndex: 1, issuedAt: 1000 });
    const staleByAge = await feed.replayFromCursor(oldCursor.cursor, { nowMs: 5000 });
    expect(staleByAge.success).toBe(false);
    expect(staleByAge.error?.code).toBe('STALE_CURSOR');

    const freshCursor = feed.issueCursor({ ledger: 10, eventIndex: 1, issuedAt: 5000 });
    const staleByLedger = await feed.replayFromCursor(freshCursor.cursor, {
      minRetainedLedger: 50,
      nowMs: 5100,
    });
    expect(staleByLedger.success).toBe(false);
    expect(staleByLedger.error?.code).toBe('STALE_CURSOR');
  });
});
