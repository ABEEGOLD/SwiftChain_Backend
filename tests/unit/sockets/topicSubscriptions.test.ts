import { TopicSubscriptionManager } from '../../../src/sockets/topicSubscriptions';
import {
  ContractEventFrame,
  SOCKET_EVENT_CONTRACT_VERSION,
} from '../../../src/sockets/eventContracts';

jest.mock('../../../src/config/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

describe('TopicSubscriptionManager (Issue #402)', () => {
  let manager: TopicSubscriptionManager;

  const makeFrame = (
    eventName: 'escrow_funded' | 'escrow_released',
    contractId?: string,
  ): ContractEventFrame => {
    if (eventName === 'escrow_funded') {
      return {
        version: SOCKET_EVENT_CONTRACT_VERSION,
        eventId: 'evt-1',
        family: 'escrow',
        eventName: 'escrow_funded',
        deliveryId: 'del-1',
        occurredAt: new Date().toISOString(),
        proof: { ledger: 10, txHash: 'tx-1', ...(contractId ? { contractId } : {}) },
        confirmation: { confirmations: 1, requiredConfirmations: 2, verdict: 'pending' },
        payload: { deliveryId: 'del-1', amount: 10, asset: 'XLM' },
      };
    }

    return {
      version: SOCKET_EVENT_CONTRACT_VERSION,
      eventId: 'evt-2',
      family: 'escrow',
      eventName: 'escrow_released',
      deliveryId: 'del-1',
      occurredAt: new Date().toISOString(),
      proof: { ledger: 11, txHash: 'tx-2', ...(contractId ? { contractId } : {}) },
      confirmation: { confirmations: 2, requiredConfirmations: 2, verdict: 'confirmed' },
      payload: {
        escrowId: 'esc-1',
        amount: '1000',
        asset: 'XLM',
        recipient: 'G1',
        transactionHash: 'tx-2',
        ledger: 11,
        timestamp: 1700000000,
      },
    };
  };

  beforeEach(() => {
    manager = new TopicSubscriptionManager(2);
  });

  it('allows full stream when socket has no topic subscriptions and filters once subscribed', () => {
    const frameA = makeFrame('escrow_released', 'C_A');
    const frameB = makeFrame('escrow_released', 'C_B');
    const frameFunded = makeFrame('escrow_funded', 'C_A');

    // Default: no topic filter -> matches all
    expect(manager.matchesTopicFilter('sock-1', frameA)).toBe(true);
    expect(manager.matchesTopicFilter('sock-1', frameB)).toBe(true);

    const ack = manager.subscribe('sock-1', {
      eventType: 'escrow_released',
      contractId: 'C_A',
    });

    expect(ack.success).toBe(true);
    expect(ack.errors).toHaveLength(0);
    expect(ack.subscriptions).toEqual([{ eventType: 'escrow_released', contractId: 'C_A' }]);

    expect(manager.matchesTopicFilter('sock-1', frameA)).toBe(true);
    expect(manager.matchesTopicFilter('sock-1', frameB)).toBe(false);
    expect(manager.matchesTopicFilter('sock-1', frameFunded)).toBe(false);
  });

  it('returns ACK errors for invalid topic specs and enforces per-connection topic budget', () => {
    const invalidAck = manager.subscribe('sock-2', [
      { eventType: 'unknown_event_type' },
      { eventType: 'escrow_funded', contractId: '   ' },
      { eventType: 'escrow_released', contractId: 'C1' },
    ]);

    expect(invalidAck.success).toBe(false);
    expect(invalidAck.errors).toHaveLength(2);
    expect(invalidAck.errors[0].code).toBe('INVALID_TOPIC_SPEC');
    expect(invalidAck.errors[1].code).toBe('INVALID_TOPIC_SPEC');
    expect(invalidAck.subscriptions).toEqual([{ eventType: 'escrow_released', contractId: 'C1' }]);

    // Add 2nd valid topic (budget is 2) and attempt 3rd
    const budgetAck = manager.subscribe('sock-2', {
      topics: [{ eventType: 'escrow_funded', contractId: 'C1' }, { eventType: 'delivery_created' }],
    });

    expect(budgetAck.success).toBe(false);
    expect(budgetAck.errors).toEqual([
      expect.objectContaining({
        index: 1,
        code: 'TOPIC_BUDGET_EXCEEDED',
      }),
    ]);
    expect(budgetAck.subscriptions).toHaveLength(2);
  });

  it('supports unsubscribe and clean socket cleanup', () => {
    manager.subscribe('sock-3', [
      { eventType: 'escrow_released', contractId: 'C1' },
      { eventType: 'escrow_funded' },
    ]);

    const unsubAck = manager.unsubscribe('sock-3', {
      eventType: 'escrow_released',
      contractId: 'C1',
    });
    expect(unsubAck.success).toBe(true);
    expect(unsubAck.subscriptions).toEqual([{ eventType: 'escrow_funded' }]);

    manager.clearSocket('sock-3');
    expect(manager.getSubscriptions('sock-3')).toEqual([]);
  });
});
