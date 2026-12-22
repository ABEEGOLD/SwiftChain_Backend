import { EventFeedService, buildStableEventId } from '../src/services/eventFeedService';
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
