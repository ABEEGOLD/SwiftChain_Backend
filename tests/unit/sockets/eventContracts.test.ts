import logger from '../../../src/config/logger';
import { EventFeedService } from '../../../src/services/eventFeedService';
import {
  ContractEventFrame,
  ContractEventUpdatedFrame,
  ContractSocketEventName,
  EVENT_FAMILIES,
  SOCKET_EVENT_CONTRACT_VERSION,
  SUPPORTED_CONTRACT_VERSIONS,
  getSocketEventContracts,
  isContractVersionCompatible,
  transitionContractFrameVersion,
  validateContractSocketFrame,
} from '../../../src/sockets/eventContracts';

jest.mock('../../../src/config/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

describe('Socket Event Payload Contract Conformance (Issue #401)', () => {
  let emittedEvents: ContractEventFrame[];
  let emittedUpdates: ContractEventUpdatedFrame[];
  let feed: EventFeedService;

  beforeEach(() => {
    jest.clearAllMocks();
    emittedEvents = [];
    emittedUpdates = [];
    feed = new EventFeedService({
      requiredConfirmations: 2,
      emitter: {
        emitContractEvent: (frame) => emittedEvents.push(frame),
        emitContractEventUpdated: (frame) => emittedUpdates.push(frame),
      },
    });
  });

  it('emits and validates every event family through EventFeedService with expected fields and version', () => {
    const familyInputs = [
      {
        family: 'escrow' as const,
        eventName: 'escrow_funded',
        deliveryId: 'del-escrow-1',
        proof: { ledger: 100, txHash: 'tx-escrow-funded', contractId: 'C_ESCROW' },
        payload: { deliveryId: 'del-escrow-1', amount: 100, asset: 'XLM' },
      },
      {
        family: 'escrow' as const,
        eventName: 'escrow_released',
        deliveryId: 'del-escrow-2',
        proof: { ledger: 101, txHash: 'tx-escrow-released', contractId: 'C_ESCROW' },
        payload: {
          escrowId: 'esc-2',
          amount: '1000000',
          asset: 'XLM',
          recipient: 'GRECIPIENT',
          transactionHash: 'tx-escrow-released',
          ledger: 101,
          timestamp: 1700000000,
        },
      },
      {
        family: 'escrow' as const,
        eventName: 'escrow_refunded',
        deliveryId: 'del-escrow-3',
        proof: { ledger: 102, txHash: 'tx-escrow-refunded', contractId: 'C_ESCROW' },
        payload: {
          escrowId: 'esc-3',
          amount: '500000',
          asset: 'USDC',
          recipient: 'GSENDER',
          transactionHash: 'tx-escrow-refunded',
          ledger: 102,
          timestamp: 1700000010,
        },
      },
      {
        family: 'delivery' as const,
        eventName: 'delivery_created',
        deliveryId: 'del-1',
        proof: { ledger: 103, txHash: 'tx-del-created', contractId: 'C_DELIVERY' },
        payload: { delivery_id: 'del-1', contract_id: 'C_DELIVERY' },
      },
      {
        family: 'delivery' as const,
        eventName: 'delivery_status_updated',
        deliveryId: 'del-2',
        proof: { ledger: 104, txHash: 'tx-del-status', contractId: 'C_DELIVERY' },
        payload: { delivery_id: 'del-2', status: 'completed' },
      },
      {
        family: 'dispute' as const,
        eventName: 'dispute_opened',
        deliveryId: 'del-3',
        proof: { ledger: 105, txHash: 'tx-disp-open', contractId: 'C_DISPUTE' },
        payload: { disputeId: 'disp-1', deliveryId: 'del-3', ledgerSequence: 105 },
      },
      {
        family: 'dispute' as const,
        eventName: 'dispute_resolved',
        deliveryId: 'del-3',
        proof: { ledger: 106, txHash: 'tx-disp-res', contractId: 'C_DISPUTE' },
        payload: { disputeId: 'disp-1', resolution: 'refunded', ledgerSequence: 106 },
      },
      {
        family: 'reputation' as const,
        eventName: 'reputation_increased',
        driverAddress: 'GDRIVER1',
        proof: { ledger: 107, txHash: 'tx-rep-inc', contractId: 'C_REP' },
        payload: { driverAddress: 'GDRIVER1', points: 10, ledgerSequence: 107 },
      },
      {
        family: 'reputation' as const,
        eventName: 'reputation_slashed',
        driverAddress: 'GDRIVER2',
        proof: { ledger: 108, txHash: 'tx-rep-slash', contractId: 'C_REP' },
        payload: { driverAddress: 'GDRIVER2', points: 5, ledgerSequence: 108 },
      },
    ];

    for (const input of familyInputs) {
      const frame = feed.publishEvent(input);
      expect(frame).not.toBeNull();
      expect(frame?.version).toBe(SOCKET_EVENT_CONTRACT_VERSION);
      expect(frame?.family).toBe(input.family);
      expect(frame?.eventName).toBe(input.eventName);

      const revalidated = validateContractSocketFrame(
        ContractSocketEventName.CONTRACT_EVENT,
        frame,
      );
      expect(revalidated.success).toBe(true);
    }

    expect(emittedEvents).toHaveLength(familyInputs.length);
    const coveredFamilies = new Set(emittedEvents.map((e) => e.family));
    expect([...coveredFamilies].sort()).toEqual([...EVENT_FAMILIES].sort());

    // Advance ledger and verify contract_event_updated conformance
    const updates = feed.advanceLedger(110);
    expect(updates.length).toBeGreaterThan(0);
    for (const update of updates) {
      const res = validateContractSocketFrame(
        ContractSocketEventName.CONTRACT_EVENT_UPDATED,
        update,
      );
      expect(res.success).toBe(true);
      expect(update.version).toBe(SOCKET_EVENT_CONTRACT_VERSION);
    }
    expect(emittedUpdates.length).toBe(updates.length);
  });

  it('logs structured warning and blocks emission for non-conforming payloads (fault injection)', () => {
    const malformed = feed.publishEvent({
      family: 'escrow',
      eventName: 'escrow_funded',
      deliveryId: 'del-bad',
      proof: { ledger: 200, txHash: 'tx-bad' },
      payload: { deliveryId: 'del-bad', amount: -50, asset: '' }, // invalid negative amount + empty asset
    });

    expect(malformed).toBeNull();
    expect(emittedEvents).toHaveLength(0);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Rejected non-conforming contract_event frame'),
      expect.objectContaining({
        eventName: ContractSocketEventName.CONTRACT_EVENT,
        issues: expect.arrayContaining([
          expect.objectContaining({ field: expect.any(String), message: expect.any(String) }),
        ]),
      }),
    );

    const badUpdate = validateContractSocketFrame(ContractSocketEventName.CONTRACT_EVENT_UPDATED, {
      version: 99,
      eventId: '',
    });
    expect(badUpdate.success).toBe(false);
    if (!badUpdate.success) {
      expect(badUpdate.issues.length).toBeGreaterThan(0);
    }
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Rejected non-conforming contract_event_updated frame'),
      expect.objectContaining({ eventName: ContractSocketEventName.CONTRACT_EVENT_UPDATED }),
    );
  });

  it('handles version transitions (v1 vs v2) and exposes contract descriptor', () => {
    const descriptor = getSocketEventContracts();
    expect(descriptor.version).toBe(SOCKET_EVENT_CONTRACT_VERSION);
    expect(descriptor.events[ContractSocketEventName.CONTRACT_EVENT].families).toEqual(
      EVENT_FAMILIES,
    );

    expect(SUPPORTED_CONTRACT_VERSIONS).toEqual([1, 2]);
    expect(isContractVersionCompatible(1)).toBe(true);
    expect(isContractVersionCompatible(2)).toBe(true);
    expect(isContractVersionCompatible(3)).toBe(false);

    const frame = feed.publishEvent({
      family: 'delivery',
      eventName: 'delivery_created',
      deliveryId: 'del-ver',
      proof: { ledger: 300, txHash: 'tx-ver' },
      payload: { delivery_id: 'del-ver', contract_id: 'C1' },
    });
    expect(frame).not.toBeNull();

    const v2Frame = transitionContractFrameVersion(frame!, 2);
    expect(v2Frame.version).toBe(2);
    expect(v2Frame.eventId).toBe(frame!.eventId);
    expect(v2Frame.eventName).toBe(frame!.eventName);

    const backToV1 = transitionContractFrameVersion(v2Frame, 1);
    expect(backToV1.version).toBe(1);
    expect(
      validateContractSocketFrame(ContractSocketEventName.CONTRACT_EVENT, backToV1).success,
    ).toBe(true);

    expect(() => transitionContractFrameVersion({ ...frame!, version: 99 }, 2)).toThrow(
      'Unsupported source contract version',
    );
    expect(() => transitionContractFrameVersion(frame!, 99 as never)).toThrow(
      'Unsupported target contract version',
    );
  });
});
