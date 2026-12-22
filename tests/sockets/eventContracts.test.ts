import {
  ContractSocketEventName,
  SOCKET_EVENT_CONTRACT_VERSION,
  getSocketEventContracts,
  validateContractSocketFrame,
} from '../../src/sockets/eventContracts';
import { DeliveryStatus } from '../../src/models/Delivery';

jest.mock('../../src/config/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

describe('Typed Socket Event Contracts (Issue #400)', () => {
  const baseProof = {
    ledger: 1200,
    txHash: 'abc123txhash',
    contractId: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
  };

  const baseConfirmation = {
    confirmations: 1,
    requiredConfirmations: 2,
    verdict: 'pending' as const,
  };

  it('validates conforming frames across all four event families', () => {
    const samples = [
      {
        version: SOCKET_EVENT_CONTRACT_VERSION,
        eventId: 'evt-escrow-1',
        family: 'escrow' as const,
        eventName: 'escrow_funded' as const,
        deliveryId: '507f1f77bcf86cd799439011',
        occurredAt: '2026-01-01T00:00:00.000Z',
        proof: baseProof,
        confirmation: baseConfirmation,
        payload: {
          deliveryId: '507f1f77bcf86cd799439011',
          amount: 100,
          asset: 'XLM',
        },
      },
      {
        version: SOCKET_EVENT_CONTRACT_VERSION,
        eventId: 'evt-delivery-1',
        family: 'delivery' as const,
        eventName: 'delivery_status_updated' as const,
        deliveryId: '507f1f77bcf86cd799439011',
        occurredAt: '2026-01-01T00:00:05.000Z',
        proof: { ...baseProof, ledger: 1201 },
        confirmation: baseConfirmation,
        payload: {
          delivery_id: '507f1f77bcf86cd799439011',
          status: DeliveryStatus.IN_PROGRESS,
        },
      },
      {
        version: SOCKET_EVENT_CONTRACT_VERSION,
        eventId: 'evt-dispute-1',
        family: 'dispute' as const,
        eventName: 'dispute_opened' as const,
        deliveryId: '507f1f77bcf86cd799439011',
        occurredAt: '2026-01-01T00:00:10.000Z',
        proof: { ...baseProof, ledger: 1202 },
        confirmation: baseConfirmation,
        payload: {
          disputeId: 'disp-1',
          deliveryId: '507f1f77bcf86cd799439011',
          ledgerSequence: 1202,
        },
      },
      {
        version: SOCKET_EVENT_CONTRACT_VERSION,
        eventId: 'evt-reputation-1',
        family: 'reputation' as const,
        eventName: 'reputation_increased' as const,
        driverAddress: 'GDRIVERADDRESS1234567890',
        occurredAt: '2026-01-01T00:00:15.000Z',
        proof: { ...baseProof, ledger: 1203 },
        confirmation: { confirmations: 2, requiredConfirmations: 2, verdict: 'confirmed' as const },
        payload: {
          driverAddress: 'GDRIVERADDRESS1234567890',
          points: 10,
          ledgerSequence: 1203,
        },
      },
    ];

    for (const sample of samples) {
      const result = validateContractSocketFrame(ContractSocketEventName.CONTRACT_EVENT, sample);
      expect(result.success).toBe(true);
    }
  });

  it('rejects non-conforming frames missing version or invalid family/payload', () => {
    const invalidVersion = validateContractSocketFrame(ContractSocketEventName.CONTRACT_EVENT, {
      version: 99,
      eventId: 'evt-bad',
      family: 'escrow',
      eventName: 'escrow_funded',
      occurredAt: '2026-01-01T00:00:00.000Z',
      proof: baseProof,
      confirmation: baseConfirmation,
      payload: { deliveryId: 'del-1', amount: 10, asset: 'XLM' },
    });
    expect(invalidVersion.success).toBe(false);

    const invalidPayload = validateContractSocketFrame(ContractSocketEventName.CONTRACT_EVENT, {
      version: SOCKET_EVENT_CONTRACT_VERSION,
      eventId: 'evt-bad-2',
      family: 'escrow',
      eventName: 'escrow_funded',
      occurredAt: '2026-01-01T00:00:00.000Z',
      proof: baseProof,
      confirmation: baseConfirmation,
      payload: { deliveryId: 'del-1', amount: -5, asset: 'XLM' },
    });
    expect(invalidPayload.success).toBe(false);
  });

  it('validates contract_event_updated frames and exposes contract descriptor', () => {
    const validUpdate = validateContractSocketFrame(
      ContractSocketEventName.CONTRACT_EVENT_UPDATED,
      {
        version: SOCKET_EVENT_CONTRACT_VERSION,
        eventId: 'evt-escrow-1',
        family: 'escrow',
        eventName: 'escrow_funded',
        deliveryId: '507f1f77bcf86cd799439011',
        proof: baseProof,
        confirmation: {
          confirmations: 2,
          requiredConfirmations: 2,
          verdict: 'confirmed',
        },
        updatedAt: '2026-01-01T00:00:10.000Z',
      },
    );
    expect(validUpdate.success).toBe(true);

    const descriptor = getSocketEventContracts();
    expect(descriptor.version).toBe(SOCKET_EVENT_CONTRACT_VERSION);
    expect(Object.keys(descriptor.events)).toEqual([
      ContractSocketEventName.CONTRACT_EVENT,
      ContractSocketEventName.CONTRACT_EVENT_UPDATED,
    ]);
    expect(descriptor.eventNamesByFamily.escrow).toContain('escrow_funded');
  });
});
